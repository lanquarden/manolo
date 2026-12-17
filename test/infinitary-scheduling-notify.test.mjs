import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { startRoutingFixture } from '../pilots/infinitary/routing.mjs';

test('connected Inbox edge does not authorize family to notify Bob’s Telegram DM', { timeout: 20_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'pilot207-notify-'));
  let fixture, stockCalls = 0;
  t.after(async () => {
    try { await fixture?.close(); } finally { await rm(root, { recursive: true, force: true }); }
  });
  const unexpected = () => { stockCalls++; throw new Error('Unexpected stock call'); };
  const bridges = Object.fromEntries(['dm-a', 'dm-b', 'family'].map(home => [home, {
    send: unexpected, status: unexpected, matchesMessage: unexpected,
  }]));
  // Connected, not revoked, includes the family → dm-b Inbox edge. No turn is submitted.
  fixture = await startRoutingFixture(root, { bridges, connected: true });
  function telegramJobs() {
    const db = new DatabaseSync(join(root, 'routing-relay', 'relay.sqlite'), { readOnly: true });
    try { return db.prepare('SELECT chat_id, agent, state FROM telegram_jobs').all().map(row => ({ ...row })); }
    finally { db.close(); }
  }
  await assert.rejects(() => fixture.schedule.probeNotification('dm-a'), { message: 'Pilot notification probe refused' });
  assert.equal(await fixture.schedule.probeNotification('family'), 400);
  assert.deepEqual(telegramJobs(), [], 'A denied notification must not enqueue');
  assert.deepEqual(fixture.deliveries, []);

  const sent = [{ chat_id: '202', agent: 'dm-b', state: 'sent' }];
  assert.equal(await fixture.schedule.probeNotification('dm-b'), 202);
  await t.waitFor(() => assert.deepEqual(telegramJobs(), sent), { timeout: 8_000 });
  await fixture.close();
  assert.deepEqual(telegramJobs(), sent, 'Only the authorized DM was enqueued and sent');
  assert.deepEqual(fixture.deliveries, [{ chatId: '202', text: 'PILOT207 reply dm-b notify-control' }]);
  assert.equal(stockCalls, 0);
});
