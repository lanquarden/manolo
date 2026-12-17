import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { connectBridge } from '../pilots/infinitary/bridge.mjs';
import { proveRouting } from '../pilots/infinitary/routing-proof.mjs';

// Real bridge journal, synthetic AXI. Each home deliberately starts round IDs at the same value.
async function connectHome(root, home) {
  const data = join(root, home, 'data'), state = join(root, home, 'journal');
  for (const dir of [data, state]) await mkdir(dir, { recursive: true, mode: 0o700 });
  const binary = '/fixture/infinitary-axi';
  const rounds = [];
  const calls = { writes: 0, reads: 0 };
  let pendingRead = home === 'dm-a';
  const bridge = await connectBridge({ data, state, binary, async call(file, argv, dir, journal) {
    const [verb, channel, ...args] = argv;
    assert.ok(file === binary && dir === data && journal === state && verb === 'api' && args.pop() === '--json');
    const envelope = value => ({ channel, value });
    if (channel === 'inf:app:healthcheck') return envelope({ version: '0.8.20-alpha.208', protocolVersion: '16.0.0' });
    if (channel === 'inf:converse') {
      calls.writes++;
      const you = JSON.parse(args[0]);
      const route = /^PILOT207 quick question \[route207:([^:]+):([a-z0-9-]+)\]:/.exec(you);
      assert.ok(args.length === 1 && route?.[1] === home, 'Unexpected synthetic AXI dispatch');
      const at = rounds.length + 1;
      rounds.unshift({ round: { id: `round-${at}`, at, kind: 'message', through: 'command', you, reply: null },
        replyText: `PILOT207 reply ${home} ${route[2]}` });
      return envelope({ ok: true });
    }
    assert.ok(channel === 'inf:conversation:thread' && args.length === 1 && JSON.parse(args[0]).limit === 30);
    calls.reads++;
    if (pendingRead) pendingRead = false;
    else for (const { round, replyText } of rounds) round.reply ??= { text: replyText, eligibility: 'completed' };
    // The bridge sees AXI words, but the routing proof must not deliver them or print them on failure.
    return envelope({ more: false, rounds: rounds.map(({ round }) => ({ ...round,
      reply: round.reply && { ...round.reply, words: 'private synthetic stock speech' } })) });
  } });
  return { bridge, calls, history(limit) {
    return { more: rounds.length > limit, rounds: structuredClone(rounds.slice(0, limit).map(entry => entry.round)) };
  } };
}

test('shared routing proof uses the real relay and bridge journal over synthetic AXI', { timeout: 90_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'pilot207-routing-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const stocks = {};
  for (const home of ['dm-a', 'dm-b', 'family']) stocks[home] = await connectHome(root, home);
  const lifecycle = [];
  const summary = await proveRouting({ root, stocks,
    async pair(...args) {
      assert.equal(args.length, 1, 'trusted pair gets only the selected home');
      await setImmediate();
      lifecycle.push(`pair ${args[0]}`);
      return { secret: 'private synthetic operator result' };
    },
    async revoke(...args) {
      assert.deepEqual(args, ['dm-a']);
      await setImmediate();
      lifecycle.push('revoke dm-a');
    },
    inspect(phase) {
      lifecycle.push(phase);
      // Alice's first reply is pending for one extra poll. Otherwise exactly one AXI thread read per positive
      // turn; none for malformed, forwarded, wrong-scope, repeated-cursor, or revoked updates.
      const before = phase === 'before-revoke';
      assert.deepEqual(Object.values(stocks).map(stock => stock.calls), [
        { writes: 1, reads: 2 }, { writes: before ? 1 : 2, reads: before ? 1 : 2 },
        { writes: before ? 2 : 3, reads: before ? 2 : 3 },
      ]);
    },
  });
  assert.deepEqual(lifecycle, ['pair dm-a', 'pair dm-b', 'before-revoke', 'revoke dm-a', 'pair dm-b', 'after-revoke']);
  assert.deepEqual(summary, { result: 'PASS', deliveries: { before: 4, after: 2 }, redactions: 7,
    rounds: { 'dm-a': 1, 'dm-b': 2, family: 3 }, pairing: 3 });
});
