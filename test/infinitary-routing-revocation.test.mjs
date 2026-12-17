import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { connectBridge } from '../pilots/infinitary/bridge.mjs';
import { startRoutingFixture } from '../pilots/infinitary/routing.mjs';

const reply = (agent, tag) => ({ text: `PILOT207 reply ${agent} ${tag}`, eligibility: 'completed' });
const delivery = tag => ({ chatId: '-1001', text: reply('family', tag).text });
const roomUpdate = (id, user, tag) => ({ update_id: id, message: {
  message_id: id, from: { id: user, is_bot: false }, chat: { id: -1001, type: 'supergroup' },
  date: 1_700_000_000, text: `PILOT207 route ${tag}`,
} });

async function stockHome(root, agent) {
  const data = join(root, `${agent}-home`);
  const state = join(root, `${agent}-journal`);
  await Promise.all([mkdir(data, { mode: 0o700 }), mkdir(state, { mode: 0o700 })]);
  const rounds = [];
  const attempts = [];
  const reads = [];
  const captain = new RegExp(`^PILOT207 quick question \\[route207:${agent}:([a-z0-9][a-z0-9-]{0,31})\\]: ` +
    'What is 2 \\+ 2\\?\\n\\n\\[bridge207:[a-f0-9-]{36}\\]$');
  const native = await connectBridge({ data, state, binary: '/fixture/infinitary-axi', async call(_binary, [verb, channel, input]) {
    assert.equal(verb, 'api');
    const result = value => ({ channel, value });
    if (channel === 'inf:app:healthcheck') return result({ version: '0.8.20-alpha.208', protocolVersion: '16.0.0' });
    if (channel === 'inf:converse') {
      const you = JSON.parse(input);
      const match = captain.exec(you);
      assert.equal(match?.[0], you);
      const tag = match[1];
      rounds.unshift({ id: tag, kind: 'message', through: 'command', at: rounds.length + 1, you,
        reply: tag === 'alice-pending' ? null : reply(agent, tag) });
      return result({ ok: true });
    }
    assert.equal(channel, 'inf:conversation:thread');
    return result({ rounds, more: false });
  } });
  const bridge = { ...native,
    async send(id, text) { attempts.push(id); return native.send(id, text); },
    async status(id) { const result = await native.status(id); reads.push(result); return result; },
  };
  return { bridge, native, rounds, attempts, reads };
}

test('removing a family member on relay restart stops her pending reply and committed queued turn', async t => {
  for (const revoked of [false, true]) {
    await t.test(revoked ? 'Alice revoked' : 'unchanged membership control', { timeout: 30_000 }, async t => {
      const root = await mkdtemp(join(tmpdir(), 'pilot207-revoke-'));
      let fixture;
      t.after(async () => {
        try { await fixture?.close(); } finally { await rm(root, { recursive: true, force: true }); }
      });
      const homes = await Promise.all(['dm-a', 'dm-b', 'family'].map(agent => stockHome(root, agent)));
      const [a, b, family] = homes;
      const bridges = { 'dm-a': a.bridge, 'dm-b': b.bridge, family: family.bridge };
      fixture = await startRoutingFixture(root, { bridges });
      await fixture.update(roomUpdate(1, 101, 'alice-pending'));
      await t.waitFor(() => assert.equal(family.reads[0]?.status, 'awaiting-reply'), { timeout: 8_000 });
      const pendingId = family.reads[0].id;
      assert.equal(family.reads[0].round.id, 'alice-pending');
      // The next getUpdates offset acknowledges committed ingest, not dispatch. Keep the FIFO head pending.
      await fixture.update(roomUpdate(2, 101, 'alice-queued'));
      await fixture.close();
      assert.deepEqual(family.attempts, [pendingId]);
      assert.deepEqual(fixture.deliveries, []);
      family.rounds[0].reply = reply('family', 'alice-pending');
      assert.equal((await family.native.status(pendingId)).status, 'reply-observed');
      family.reads.length = 0;

      fixture = await startRoutingFixture(root, { bridges, revoked });
      await fixture.update(roomUpdate(3, 202, 'bob-barrier'));
      // Bob uses the same room FIFO; his delivery cannot run ahead of either older job.
      await t.waitFor(() => assert.ok(fixture.deliveries.some(({ text }) => text === delivery('bob-barrier').text)),
        { timeout: 10_000 });
      const expected = revoked ? ['bob-barrier'] : ['alice-pending', 'alice-queued', 'bob-barrier'];
      assert.deepEqual(fixture.deliveries, expected.map(delivery));
      assert.deepEqual(family.rounds.map(({ id }) => id).reverse(),
        revoked ? ['alice-pending', 'bob-barrier'] : expected);
      assert.equal(family.attempts.length, revoked ? 2 : 3, 'no replay of the pending send');
      assert.equal(family.reads.some(({ id }) => id === pendingId), !revoked, 'no reconciliation on behalf of revoked Alice');
      assert.deepEqual([...a.attempts, ...b.attempts], []);
    });
  }
});
