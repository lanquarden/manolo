import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { connectBridge } from '../pilots/infinitary/bridge.mjs';
import { proveScheduling } from '../pilots/infinitary/scheduling-proof.mjs';

const marker = /\n\n\[bridge207:[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\](?![\s\S])/;
const personal = (home, tag, mask) => [
  [`PILOT207 quick question [route207:${home}:${tag}]: What is 2 + 2?`, `PILOT207 reply ${home} ${tag}`],
  [`PILOT207 availability ${home}`, `PILOT207 free ${home} ${mask}`],
];

async function mockStock(root, home, script, ledger) {
  const data = join(root, home, 'home'), state = join(root, home, 'journal'), binary = '/fixture/infinitary-axi';
  for (const dir of [data, state]) await mkdir(dir, { recursive: true, mode: 0o700 });
  const rounds = [];
  let healthy = false, unread = false;
  const bridge = await connectBridge({ data, state, binary, async call(file, argv, dir, journal) {
    const [verb, channel, ...args] = argv;
    function require(valid) {
      if (!valid) { ledger.denied++; throw new Error('Unexpected synthetic AXI call'); }
    }
    require(file === binary && dir === data && journal === state && verb === 'api' && args.pop() === '--json');
    const envelope = value => ({ channel, value });
    if (channel === 'inf:app:healthcheck') {
      require(!healthy && args.length === 0);
      healthy = true;
      ledger.health++;
      return envelope({ version: '0.8.20-alpha.208', protocolVersion: '16.0.0' });
    }
    require(healthy && args.length === 1);
    if (channel === 'inf:converse') {
      const you = JSON.parse(args[0]);
      const at = rounds.length + 1, pair = script[at - 1];
      require(!unread && pair && typeof you === 'string' && marker.test(you) && you.replace(marker, '') === pair[0]);
      ledger.writes.push(`${home}:${at}`);
      unread = true;
      rounds.unshift({ id: `round-${at}`, at, kind: 'message', through: 'command', you,
        reply: { text: pair[1], eligibility: 'completed' } });
      return envelope({ ok: true });
    }
    require(channel === 'inf:conversation:thread' && args[0] === '{"limit":30}' && unread);
    ledger.reads.push(`${home}:${rounds.length}`);
    unread = false;
    return envelope({ more: false, rounds: structuredClone(rounds) });
  } });
  return { bridge, history(limit) {
    return { more: rounds.length > limit, rounds: structuredClone(rounds.slice(0, limit)) };
  } };
}

async function mockStocks(t) {
  const root = await mkdtemp(join(tmpdir(), 'pilot207-scheduling-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const scripts = { 'dm-a': personal('dm-a', 'private-a', '1101'), 'dm-b': personal('dm-b', 'private-b', '0111'),
    family: [['PILOT207 weekends', 'PILOT207 request availability']] };
  const ledger = { denied: 0, health: 0, reads: [], writes: [] };
  const stocks = Object.fromEntries(await Promise.all(Object.entries(scripts).map(async ([home, script]) =>
    [home, await mockStock(root, home, script, ledger)])));
  return { root, stocks, ledger };
}

test('connected scheduling proof uses signed relay turns, owner Inbox reads and real bridge journals over synthetic AXI',
  { timeout: 90_000 }, async t => {
    const { root, stocks, ledger } = await mockStocks(t), phases = [];
    const summary = await proveScheduling({ root, stocks, inspect: phase => phases.push(phase) });
    assert.deepEqual(phases, ['before-restart', 'after-restart', 'after-revoke']);
    assert.deepEqual(summary, { result: 'PASS', shortlist: 1, notes: 4, rounds: { 'dm-a': 2, 'dm-b': 2, family: 1 } });
    assert.equal(ledger.denied, 0, 'No unexpected AXI operation, target or turn was attempted');
    assert.equal(ledger.health, 3);
    for (const calls of [ledger.writes, ledger.reads]) {
      assert.deepEqual(calls.slice(0, 3), ['dm-a:1', 'dm-b:1', 'family:1']);
      assert.deepEqual(calls.slice(3).sort(), ['dm-a:2', 'dm-b:2']);
    }
  });

test('scheduling proof rejects extra history text between the exact prompt and a valid marker',
  { timeout: 90_000 }, async t => {
    const { root, stocks } = await mockStocks(t);
    const history = stocks.family.history;
    stocks.family.history = limit => {
      const page = history(limit);
      // Alter only public history, not the bridge status or its journal evidence.
      page.rounds[0].you = page.rounds[0].you.replace(marker, ' (extra text)$&');
      return page;
    };
    await assert.rejects(proveScheduling({ root, stocks }), { message: 'Unexpected stock turn, marker or reply' });
  });
