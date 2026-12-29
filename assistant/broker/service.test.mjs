import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { provision } from './peer.mjs';

const red = {
  home: 'red',
  owner: 'owner',
  project: 'project',
  grid: 'grid',
  session: 'agent',
  main: '1',
  generation: 'trial1',
  accountRef: 'broker-red-v1',
};
const policy = { enabled: true, ttl: 30000, bindings: [{ home: 'red', accountRef: red.accountRef }] };
const request = {
  type: 'request',
  operation: 'check-status',
  destination: 'https://status.invalid/v1/health',
};
const denied = { status: 'denied' };
async function fixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'broker-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let peer = await provision(dir, red, { policy, ...options });
  const db = new DatabaseSync(join(dir, 'ledger.sqlite'));
  t.after(async () => {
    await peer.close();
    db.close();
  });
  async function restart() {
    await peer.close();
    peer = await provision(dir, red, { policy });
    return peer;
  }
  return { peer, dir, db, restart, events: () => db.prepare('SELECT * FROM audit ORDER BY seq').all() };
}
async function approved({ agent, owner }) {
  const { id } = await agent(request);
  const { review } = await owner({ type: 'review' });
  assert.equal(JSON.parse(review).id, id);
  assert.deepEqual(await owner({ type: 'approve', review }), { status: 'approved' });
  return { type: 'execute', id };
}

test('closed channels and immutable review, independent home provision, durable revoke', async (t) => {
  const { peer, dir, restart, events } = await fixture(t);
  const { agent, owner } = peer;
  for (const frame of [
    { ...request, home: 'blue' },
    { ...request, destination: 'https://other.invalid' },
    { ...request, session: 'other' },
    { type: 'review' },
    { type: 'approve' },
    { type: 'audit' },
  ])
    assert.deepEqual(await agent(frame), denied);
  assert.deepEqual(await owner(request), denied);
  const { id } = await agent(request);
  const { review } = await owner({ type: 'review' });
  const view = JSON.parse(review);
  for (const key of Object.keys(view)) {
    assert.deepEqual(
      await owner({ type: 'approve', review: JSON.stringify({ ...view, [key]: 'wrong' }, null, 2) }),
      denied,
    );
  }
  assert.deepEqual(await agent({ type: 'approve', review }), denied);
  assert.deepEqual(await owner({ type: 'approve', review }), { status: 'approved' });
  assert.deepEqual(await owner({ type: 'revoke', review }), { status: 'revoked' });
  const fresh = await restart();
  assert.deepEqual(await fresh.agent({ type: 'execute', id }), denied);
  assert.ok(events().some((e) => e.event === 'revoked'));
  const blue = { ...red, home: 'blue', accountRef: 'broker-blue-v1' };
  await assert.rejects(
    provision(dir, blue, {
      policy: { ...policy, bindings: [{ home: 'blue', accountRef: blue.accountRef }] },
    }),
  );
  await assert.rejects(provision(dir, red, { policy: { ...policy, enabled: false } }));
  await assert.rejects(
    provision(dir, red, { policy: { ...policy, bindings: [{ home: 'red', accountRef: blue.accountRef }] } }),
  );
});

test('concurrent use, no credential, request id or response body in audit', async (t) => {
  const { peer, events, db } = await fixture(t);
  const execute = await approved(peer);
  const attempts = await Promise.allSettled([peer.agent(execute), peer.agent(execute)]);
  assert.equal(attempts.filter((r) => r.value?.status === 'ok').length, 1);
  assert.deepEqual(await peer.agent(execute), denied);
  assert.equal(db.prepare('SELECT count(*) n FROM spent').get().n, 1);
  assert.equal(events().filter((e) => e.event === 'consumed').length, 1);
  assert.doesNotMatch(JSON.stringify([events(), attempts]), new RegExp(`fake-|credential|${execute.id}`));
});
for (const inject of ['adapter', 'crash', 'audit', 'shutdown'])
  test(`never resume after ${inject}`, async (t) => {
    const { peer, db, restart, events } = await fixture(t, { inject });
    const execute = await approved(peer);
    if (inject === 'audit')
      db.exec(`CREATE TRIGGER broken BEFORE INSERT ON audit WHEN NEW.event='consumed'
    BEGIN SELECT RAISE(ABORT,'no audit'); END`);
    if (inject === 'adapter') assert.deepEqual(await peer.agent(execute), { status: 'failed' });
    else if (inject !== 'shutdown') await assert.rejects(peer.agent(execute), /unavailable/);
    const fresh = await restart();
    assert.deepEqual(await fresh.agent(execute), denied);
    assert.equal(
      db.prepare('SELECT count(*) n FROM spent').get().n,
      ['adapter', 'crash'].includes(inject) ? 1 : 0,
    );
    assert.doesNotMatch(JSON.stringify(events()), /fake-|credential|succeeded/);
  });

test('expiry and live foreign-home grants cannot authorize a dispatch', async (t) => {
  const redSite = await fixture(t, { policy: { ...policy, ttl: 600 } });
  const blueDir = mkdtempSync(join(tmpdir(), 'broker-blue-'));
  t.after(() => rmSync(blueDir, { recursive: true, force: true }));
  const blue = await provision(
    blueDir,
    { ...red, home: 'blue', accountRef: 'broker-blue-v1' },
    { policy: { ...policy, bindings: [{ home: 'blue', accountRef: 'broker-blue-v1' }] } },
  );
  t.after(() => blue.close());
  const foreign = await approved(blue);
  const allowed = await approved(redSite.peer);
  assert.deepEqual(await blue.agent(allowed), denied);
  assert.deepEqual(await redSite.peer.agent(foreign), denied);
  assert.deepEqual(await blue.agent(foreign), { status: 'ok' });
  await new Promise((resolve) => setTimeout(resolve, 650));
  assert.deepEqual(await redSite.peer.agent(allowed), denied);
  assert.ok(redSite.events().some((row) => row.event === 'expired'));
});
