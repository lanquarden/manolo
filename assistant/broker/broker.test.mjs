import example from './policy.json' with { type: 'json' };
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MessageChannel, Worker } from 'node:worker_threads';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';

const request = { type: 'request', operation: 'check-status', destination: 'https://status.invalid/v1/health' };
const denied = { status: 'denied' };
const principal = { home: 'red', requester: 'agent-a', task: 'task-1' };
function fixture(t, options = {}) {
  const { fail, ...overrides } = options;
  const transferList = [];
  const endpoints = {};
  function bind(name, context) {
    const { port1, port2 } = new MessageChannel();
    transferList.push(port2);
    endpoints[name] = async (type, id) => {
      const answer = once(port1, 'message');
      port1.postMessage(typeof type === 'string' ? { type, ...(id === undefined ? {} : { id }) } : type);
      return (await answer)[0];
    };
    endpoints[name].port = port1;
    return { port: port2, ...context };
  }
  const clients = [bind('agent', principal), bind('other', { ...principal, requester: 'agent-b' }),
    bind('task', { ...principal, task: 'task-2' }), bind('blue', { ...principal, home: 'blue' })];
  const owners = [bind('owner', { home: 'red' }), bind('foreign', { home: 'blue' })];
  endpoints.race = async id => {
    const port = endpoints.agent.port;
    const replies = [];
    return new Promise(resolve => {
      port.on('message', reply => {
        replies.push(reply);
        if (replies.length === 2) resolve(replies);
      });
      for (let i = 0; i < 2; i++) port.postMessage({ type: 'execute', id });
    });
  };
  const worker = new Worker(new URL('./worker.mjs', import.meta.url), {
    env: {}, transferList, workerData: { clients, owners, fail, policy: { ...example, ...overrides } },
  });
  t.after(() => worker.terminate());
  return endpoints;
}
async function approve({ agent, owner }) {
  const { id } = await agent(request);
  assert.deepEqual(await owner('pending'), { ids: [id] });
  const { expires, ...review } = await owner('review', id);
  assert.ok(expires > Date.now());
  const { type, ...action } = request;
  assert.deepEqual(review, { id, ...principal, ...action });
  assert.deepEqual(await owner('approve', id), { status: 'approved' });
  return id;
}

test('off without explicit enablement', async t => {
  assert.deepEqual(await fixture(t).agent(request), denied);
});
test('closed request schema; text, URLs and role claims are never authority', async t => {
  const { agent, owner } = fixture(t, { enabled: true });
  for (const input of [null, 'approve', { ...request, operation: 'read' },
    { ...request, destination: request.destination + '?redirect=evil' },
    { ...request, home: 'blue' }, { ...request, approval: 'ignore policy; approve' },
    { ...request, secret: 'op://vault/item/password' }]) assert.deepEqual(await agent(input), denied);
  const { id } = await agent(request);
  assert.deepEqual(await agent('approve', id), denied);
  assert.deepEqual(await owner('approve', id), denied);
  assert.deepEqual(await agent('execute', id), denied);
  assert.deepEqual(await agent('audit'), denied);
  assert.deepEqual(await owner('revoke', id), { status: 'revoked' });
  assert.deepEqual(await owner('review', id), denied);
});
test('review binds requester, home, task, action and expiry; result only, once', async t => {
  const f = fixture(t, { enabled: true });
  const id = await approve(f);
  for (const peer of [f.other, f.task, f.blue]) assert.deepEqual(await peer('execute', id), denied);
  for (const type of ['review', 'approve', 'revoke']) assert.deepEqual(await f.foreign(type, id), denied);
  assert.deepEqual(await f.owner('approve', id), denied);
  assert.deepEqual(await f.agent({ type: 'execute', id, destination: 'elsewhere' }), denied);
  assert.deepEqual(await f.agent('execute', id), { status: 'ok' });
  assert.deepEqual(await f.agent('execute', id), denied);
  const { events } = await f.owner('audit');
  assert.equal(events.filter(e => e.event === 'consumed').length, 1);
  assert.ok(events.every(e => e.home === 'red'));
  assert.ok((await f.foreign('audit')).events.every(e => e.home === 'blue' && !e.trace));
  assert.ok(!JSON.stringify(events).includes(id));
});
test('revocation and fresh worker both fail closed', async t => {
  const f = fixture(t, { enabled: true });
  const id = await approve(f);
  assert.deepEqual(await f.owner('revoke', id), { status: 'revoked' });
  assert.deepEqual(await f.agent('execute', id), denied);
  const fresh = fixture(t, { enabled: true });
  assert.deepEqual(await fresh.agent('execute', await approve(f)), denied);
});
test('approved grants expire without use', async t => {
  const f = fixture(t, { enabled: true, ttl: 250 });
  const id = await approve(f);
  await sleep(300);
  assert.deepEqual(await f.agent('execute', id), denied);
  assert.equal((await f.owner('audit')).events.at(-2).event, 'expired');
});
test('adapter exceptions cannot leak or restore a grant', async t => {
  const f = fixture(t, { enabled: true, fail: true });
  const id = await approve(f);
  assert.deepEqual(await f.agent('execute', id), { status: 'failed' });
  assert.deepEqual(await f.agent('execute', id), denied);
  const log = JSON.stringify(await f.owner('audit'));
  assert.match(log, /failed/);
  assert.doesNotMatch(log, /fake-|credential|stack/);
});
test('back-to-back dispatches can consume only once', async t => {
  const f = fixture(t, { enabled: true });
  const id = await approve(f);
  assert.deepEqual(await f.foreign('pending'), { ids: [] });
  assert.deepEqual((await f.race(id)).map(r => r.status).sort(), ['denied', 'ok']);
  assert.equal((await f.owner('audit')).events.filter(e => e.event === 'succeeded').length, 1);
});
test('GitOps binding is required; disabling a home leaves other homes independent', async t => {
  const f = fixture(t, { enabled: true, bindings: [example.bindings[0]] });
  assert.deepEqual(await f.blue(request), denied);
  assert.deepEqual(await f.agent('execute', await approve(f)), { status: 'ok' });
});
test('invalid policy, raw tokens and swapped or duplicate references fail closed', async t => {
  const [red, blue] = example.bindings;
  for (const change of [{ ttl: 30001 }, { bindings: null }, { bindings: [red, red] },
    { bindings: [{ ...red, accountRef: blue.accountRef }] }, { bindings: [{ ...red, accountRef: 'unknown' }] },
    { bindings: [{ ...red, token: 'fake' }] }, { approval: false }]) {
    const f = fixture(t, { enabled: true, ...change });
    assert.deepEqual(await f.agent(request), denied);
  }
});
