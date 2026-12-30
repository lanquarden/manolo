import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { fixture } from './fixture.mjs';

const denied = { status: 'denied' };
async function open(t, ttl = 30000) {
  const f = await fixture();
  t.after(async () => {
    await f.close();
    assert.doesNotMatch(f.logs, /sentinel-|Authorization|https:|stack/i);
  });
  f.write('policy.json', { ...f.policy, ttl });
  await f.start();
  const work = (message) => f.post('workload', message),
    owner = (message) => f.post('owner', message);
  async function intent() {
    const { id } = await work({ type: 'request' });
    assert.ok(id);
    const { review } = await work({ type: 'review' });
    assert.equal(JSON.parse(review).id, id);
    assert.deepEqual(await work({ type: 'intent', review }), { status: 'intent' });
    return { id, review };
  }
  async function approve() {
    const { id, review } = await intent();
    const { challenge } = await owner({ type: 'challenge', id });
    const decision = { type: 'approve', review, assertion: f.signChallenge(challenge) };
    assert.deepEqual(await owner(decision), { status: 'approved' });
    return { execute: { type: 'execute', id }, review, decision };
  }
  return { f, work, owner, intent, approve };
}

test('exact mTLS roles, origin, home, immutable approval, WebAuthn UV and no replay', async (t) => {
  const { f, work, owner, intent } = await open(t);
  const request = { type: 'request' };
  for (const [role, wrong] of [
    ['workload', 'owner'],
    ['owner', 'workload'],
    ['owner', 'none'],
  ])
    await assert.rejects(f.post(role, request, wrong));
  for (const k of Object.keys(f.scope))
    assert.deepEqual(await f.post('workload', request, 'workload', {}, { ...f.scope, [k]: 'wrong' }), denied);
  assert.deepEqual(await work({ ...request, destination: 'https://other.invalid' }), denied);
  const { id, review } = await intent();
  const frame = { type: 'challenge', id };
  for (const headers of [
    { origin: 'https://other.invalid' },
    { 'sec-fetch-site': 'cross-site' },
    { 'x-status-approval': 'wrong' },
  ])
    assert.deepEqual(await f.post('owner', frame, 'owner', headers), denied);
  assert.deepEqual(await work(frame), denied);
  assert.deepEqual(await owner({ type: 'challenge', id: id + 'x' }), denied);
  assert.deepEqual(await work({ type: 'execute', id }), denied);
  for (const opts of [
    { flags: 1 },
    { flags: 4 },
    { crossOrigin: true },
    { origin: 'https://other.invalid' },
    { rp: 'other.invalid' },
  ]) {
    const { challenge } = await owner(frame);
    assert.deepEqual(
      await owner({ type: 'approve', review, assertion: f.signChallenge(challenge, opts) }),
      denied,
    );
    assert.deepEqual(await owner({ type: 'approve', review, assertion: f.signChallenge(challenge) }), denied);
  }
  const first = await owner(frame);
  await owner(frame);
  assert.deepEqual(await owner({ type: 'approve', review, assertion: f.signChallenge(first.challenge) }), denied);
  const { challenge } = await owner(frame);
  const decision = { type: 'approve', review, assertion: f.signChallenge(challenge) };
  assert.deepEqual(await owner({ ...decision, review: review.replace('red', 'blue') }), denied);
  assert.deepEqual(await work(decision), denied);
  assert.deepEqual(await owner(decision), { status: 'approved' });
  assert.deepEqual(await owner(decision), denied);
  assert.equal(f.calls.connect, 0);
  const replies = await Promise.all([work({ type: 'execute', id }), work({ type: 'execute', id })]);
  assert.deepEqual(replies.map((r) => r.status).sort(), ['denied', 'ok']);
  assert.deepEqual(f.calls, { connect: 1, target: 1, correct: true });
  assert.equal(f.events().filter((e) => e.event === 'consumed').length, 1);
  assert.doesNotMatch(JSON.stringify(f.events()), new RegExp(`sentinel-|https:|${id}|${challenge}`));
  await f.start();
  assert.deepEqual(await work({ type: 'execute', id }), denied);
  assert.deepEqual(await owner(decision), denied);
});

test('denial, config drift, restart and audit failure all prevent pre-consumption I/O', async (t) => {
  const { f, work, owner, approve, intent } = await open(t);
  const { id, review } = await intent();
  const { challenge } = await owner({ type: 'challenge', id });
  assert.deepEqual(await work({ type: 'revoke', review }), { status: 'revoked' });
  assert.deepEqual(await owner({ type: 'approve', review, assertion: f.signChallenge(challenge) }), denied);
  const first = await approve();
  await f.start();
  assert.deepEqual(await work(first.execute), denied);
  const second = await approve();
  f.db.exec(
    `CREATE TRIGGER broken BEFORE INSERT ON audit WHEN NEW.event='consumed' BEGIN SELECT RAISE(ABORT,'audit'); END`,
  );
  assert.deepEqual(await work(second.execute), denied);
  f.db.exec('DROP TRIGGER broken');
  f.write('inventory.json', { ...f.inventory, version: 4 });
  assert.deepEqual(await work(second.execute), denied);
  await assert.rejects(f.start());
  assert.deepEqual(f.calls, { connect: 0, target: 0, correct: true });
});

test('FullItem verification, redirects and error bodies never leak or retry', async (t) => {
  const { f, work, approve } = await open(t);
  for (const change of [
    { state: 'ARCHIVED' },
    { state: 'DELETED' },
    { state: 'unknown' },
    { id: 'other' },
    { vault: { id: 'other' } },
    { version: 4 },
    { fields: [] },
    { fields: [{ type: 'STRING', id: 'password', value: 'sentinel-' }] },
    'duplicate',
    'redirect',
    'oversize',
  ]) {
    f.mocks.connect = (res, body) => {
      if (change === 'redirect')
        return res.writeHead(302, { location: f.scope.destination }).end('sentinel-redirect');
      if (change === 'duplicate') body.fields.push({ id: 'password', type: 'STRING', value: 'wrong' });
      if (change === 'oversize') body.title = 'x'.repeat(65537);
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ...body, ...change }));
    };
    const { execute } = await approve();
    assert.deepEqual(await work(execute), { status: 'failed' });
    assert.deepEqual(await work(execute), denied);
  }
  assert.equal(f.calls.target, 0);
  delete f.mocks.connect;
  f.mocks.target = (res) => res.writeHead(302, { location: f.inventory.connect }).end('sentinel-body');
  const { execute } = await approve();
  const count = f.calls.connect;
  assert.deepEqual(await work(execute), { status: 'failed' });
  assert.equal(f.calls.connect, count + 1);
  assert.equal(f.calls.target, 1);
  assert.doesNotMatch(JSON.stringify(f.events()), /sentinel-|https:/);
});

for (const scenario of ['revoke', 'expiry', 'drift', 'crash'])
  test(`durable consume then ${scenario} during Connect blocks target`, async (t) => {
    const { f, work, approve } = await open(t, scenario === 'expiry' ? 1200 : 30000);
    const { execute, review } = await approve();
    const delayed = Promise.withResolvers();
    f.mocks.connect = (res, body) =>
      delayed.resolve(() => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body)));
    const result = work(execute).catch(() => ({ status: 'closed' }));
    const release = await delayed.promise;
    assert.equal(f.events().at(-1).event, 'consumed');
    if (scenario === 'crash') await f.start();
    if (scenario === 'revoke') assert.deepEqual(await work({ type: 'revoke', review }), { status: 'revoked' });
    if (scenario === 'drift') f.write('policy.json', { ...f.policy, enabled: false });
    if (scenario === 'expiry') await delay(1250);
    release();
    assert.notEqual((await result).status, 'ok');
    assert.equal(f.calls.target, 0);
    assert.deepEqual(await work(execute), denied);
  });

test('closed provisioning, independent token and TLS server pins', async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  for (const policy of [
    { ...f.policy, enabled: false },
    { ...f.policy, ttl: 30001 },
    { ...f.policy, ownerPin: f.policy.workloadPin },
    { ...f.policy, scope: { ...f.scope, operation: 'read' } },
  ]) {
    f.write('policy.json', policy);
    await assert.rejects(f.start());
  }
  f.write('policy.json', f.policy);
  for (const inventory of [
    { ...f.inventory, vault: 'bad' },
    { ...f.inventory, item: 'a'.repeat(27) },
    { ...f.inventory, accountRef: 'foreign' },
    { ...f.inventory, destination: 'https://other.invalid/v1/health' },
  ]) {
    f.write('inventory.json', inventory);
    await assert.rejects(f.start());
  }
  f.write('inventory.json', { ...f.inventory, connectPin: '0'.repeat(64) });
  await f.start();
  for (let i = 0; i < 2; i++) {
    if (i === 1) f.write('connect.token', 'sentinel-replaced');
    const { id } = await f.post('workload', { type: 'request' });
    const { review } = await f.post('workload', { type: 'review' });
    await f.post('workload', { type: 'intent', review });
    const { challenge } = await f.post('owner', { type: 'challenge', id });
    assert.deepEqual(await f.post('owner', { type: 'approve', review, assertion: f.signChallenge(challenge) }), {
      status: 'approved',
    });
    assert.deepEqual(await f.post('workload', { type: 'execute', id }), { status: 'failed' });
  }
  assert.deepEqual(f.calls, { connect: 0, target: 0, correct: true });
});

for (const scenario of ['slow', 'lost', 'audit', 'expiry'])
  test(`after target fence: ${scenario} outcome retained, too late to cancel`, async (t) => {
    const { f, work, approve } = await open(t, scenario === 'expiry' ? 1200 : 30000);
    const { execute, review } = await approve();
    const delayed = Promise.withResolvers();
    f.mocks.target = (res) => delayed.resolve(res);
    const response = work(execute);
    const res = await delayed.promise;
    assert.equal(f.events().at(-1).event, 'dispatched');
    assert.deepEqual(await work({ type: 'revoke', review }), { status: 'too-late' });
    if (scenario === 'audit')
      f.db.exec(
        `CREATE TRIGGER broken AFTER INSERT ON audit WHEN NEW.event='succeeded' BEGIN SELECT RAISE(ABORT,'audit'); END`,
      );
    if (scenario === 'expiry') await delay(1250);
    assert.deepEqual(await work({ type: 'request' }), denied);
    if (scenario === 'lost') res.destroy();
    else res.writeHead(204).end();
    assert.deepEqual(await response, { status: scenario === 'slow' ? 'ok' : 'unknown' });
    if (scenario === 'audit') {
      // A foreign trigger is not the retained schema. Remove only the injected
      // fault in this disposable fixture before exercising crash recovery.
      await assert.rejects(f.start());
      f.db.exec('DROP TRIGGER broken');
      await f.start();
    }
    if (scenario !== 'slow') assert.deepEqual(await work({ type: 'request' }), denied);
    assert.ok(f.events().some((e) => e.event === (scenario === 'slow' ? 'succeeded' : 'unknown')));
    assert.deepEqual(await work(execute), denied);
    assert.equal(f.calls.target, 1);
  });
