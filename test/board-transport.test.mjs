import assert from 'node:assert/strict';
import test from 'node:test';
import { boardTransport } from '../src/board-transport.mjs';

const channel = 'team/work';
const principal = 'local:user:ada';
const profile = 'impl';
const actor = `${principal}+${profile}`;
const binding = { owner: principal, for: actor, needs: [] };
const config = { input: 'private-body', url: 'https://board.invalid/api/board', channel, principal, profile, id: '12', token: 'private-bearer' };
const root = { id: '12', channel, re: null, deleted: false, text: 'private-body', task: { ...binding, state: 'ready', epoch: 0, claim: null } };
const lease = { epoch: 1, token: 'p'.repeat(43), until: Date.now() + 120_000 };
const held = (until = lease.until) => ({ ...root, task: { ...binding, state: 'claimed', epoch: 1, claim: { actor, until: new Date(until).toISOString() } } });
const me = can => ({ kind: 'agent', principal, profile, actor, can: { [channel]: can } });
const read = me(['read']);
const write = me(['read', 'label']);
const result = 'verified';

function fixture(t) {
  const requests = [];
  const responses = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({ path: url.slice(config.url.length), ...options });
    const response = responses.shift();
    if (response instanceof Error) throw response;
    return response instanceof Response ? response : Response.json(response);
  });
  const transport = boardTransport(config);
  return { requests, responses, board: { ...transport, claim: () => transport.claim(lease.token) } };
}

function fails(promise, statusCode = 503) {
  return assert.rejects(promise, error => {
    assert.equal(error.statusCode, statusCode);
    assert.equal(error.cause, undefined);
    assert.doesNotMatch(error.stack, /private-|board\.invalid/);
    return true;
  });
}

test('fix the handle before I/O; no writes for foreign, malformed, deleted or reply roots', async t => {
  const { requests, responses, board } = fixture(t);
  for (const bad of [
    { url: 'http://board.invalid' }, { url: 'https://ada:private-bearer@board.invalid' }, { url: config.url + '?query' },
    { channel: 'team/' }, { channel: 'a=read,b' }, { profile: 'impl,other' }, { token: 'bad\nheader' },
    { id: 12 }, { id: '01' }, { id: '0' }, { id: '9007199254740992' }, { id: '12/claim' },
  ]) assert.throws(() => boardTransport({ ...config, ...bad }), { statusCode: 503 });
  for (const bad of [{ epoch: 0 }, { token: '' }, { until: Date.now() - 1 }]) await fails(board.renew({ ...lease, ...bad }), 409);
  await fails(board.complete(lease, 'x'.repeat(1001)));
  assert.equal(requests.length, 0);
  for (const bad of [{ id: 12 }, { id: '13' }, { channel: 'other' }, { re: '1' }, { deleted: true }, { task: null }]) {
    responses.push(write, { message: { ...root, ...bad } });
    await fails(board.claim());
  }
  responses.push(write, { message: { ...root, task: { ...root.task, epoch: 1 } } });
  await fails(board.claim(), 409);
  responses.push(write, { message: { ...held(), text: 'changed' } });
  await fails(board.complete(lease, result), 409);
  for (const bad of [{ epoch: 2 }, { claim: { ...held().task.claim, actor: principal } }]) {
    responses.push(write, { message: { ...root, task: { ...held().task, ...bad } } });
    await fails(board.release(lease), 409);
  }
  assert.ok(requests.every(r => r.method === 'GET'));
});

test('a queue winner that lost its slot or was cancelled during preflight never posts a claim', async t => {
  const { requests, responses } = fixture(t);
  responses.push(write, { message: root });
  let calls = 0;
  const answer = await boardTransport(config).claim(lease.token, () => {
    calls++;
    assert.equal(requests.length, 2);
    return false;
  });
  assert.equal(calls, 1);
  assert.equal(answer, undefined);
  assert.deepEqual(requests.map(r => r.method), ['GET', 'GET']);
});

test('every operation checks exact identity and capabilities before reading or writing', async t => {
  const { requests, responses, board } = fixture(t);
  for (const run of [board.read, board.claim, () => board.renew(lease), () => board.complete(lease, result),
    () => board.release(lease), () => board.confirmed(lease, result)]) {
    for (const bad of [{ kind: 'person' }, { principal: 'bob' }, { actor: principal }, { profile: null },
      { can: { [channel + '/']: ['read', 'label'] } }, { can: { [channel]: ['read', 'label', 'post'] } }]) {
      responses.push({ ...write, ...bad });
      await fails(run(), 403);
    }
  }
  responses.push(read, write);
  await fails(board.claim(), 403);
  await fails(board.read(), 403);
  assert.ok(requests.every(r => r.method === 'GET' && r.path === '/me'));
});

test('bind the returned lease to the claimed root; send only rotated proof and exact result', async t => {
  const { requests, responses, board } = fixture(t);
  const claim = { ...lease, until: held().task.claim.until };
  const next = { ...lease, until: lease.until + 1000, token: 'rotated' };
  responses.push(read, { message: root, replies: [held()] }, write, { message: root }, { task: held(), claim },
    write, { message: held() }, { task: held(next.until), token: next.token, until: held(next.until).task.claim.until },
    write, { message: held(next.until) }, { task: { ...root, task: { state: 'completed', claim: null, epoch: 1, result } } });
  assert.deepEqual(await board.read(), root);
  assert.deepEqual(await board.claim(), lease);
  assert.deepEqual(await board.renew(lease), next);
  await board.complete({ ...next, extra: 'private-body' }, result);
  assert.deepEqual(requests.filter(r => r.method === 'POST').map(r => [r.path, JSON.parse(r.body)]), [
    ['/tasks/12/claim', { token: lease.token, lease: 300 }], ['/tasks/12/renew', { epoch: 1, token: lease.token, lease: 300 }],
    ['/tasks/12/complete', { epoch: 1, token: next.token, result }],
  ]);
  for (const [i, request] of requests.entries()) {
    assert.equal(request.headers['x-board-profile'], profile);
    assert.equal(request.headers['x-board-can'], `${channel}=${i < 2 ? 'read' : 'read,label'}`);
    assert.equal(request.headers.authorization, `Bearer ${config.token}`);
    assert.equal(request.redirect, 'error');
    assert.ok(request.signal instanceof AbortSignal);
  }
});

test('no retry on malformed, conflicting or missing acknowledgements; sanitize every failure', async t => {
  const { requests, responses, board } = fixture(t);
  const claim = { ...lease, until: held().task.claim.until };
  const expired = held(0);
  for (const [answer, code] of [
    [{ task: held(), claim: { ...claim, epoch: 2 } }], [{ task: held(), claim: { ...claim, token: '' } }],
    [{ task: held(), claim: { ...claim, actor: principal } }], [{ task: held(), claim: { ...claim, until: 'bad' } }],
    [{ task: expired, claim: { ...claim, until: expired.task.claim.until } }, 409],
    [{ task: { ...held(), id: '13' }, claim }], [new Response('private-body', { status: 409 }), 409],
    [new Error('private-bearer private-proof')], [new Response('{private-body')], [new Response(' '.repeat(1024 * 1024) + '{}')],
  ]) {
    responses.push(write, { message: root }, answer);
    await fails(board.claim(), code);
    assert.equal(requests.splice(0).length, 3);
  }
});

test('release proof is read-only and cannot be supplied by an expiry, another actor or a later epoch', async t => {
  const { requests, responses, board } = fixture(t);
  const payload = { id: root.id, epoch: 1, by: { actor } };
  const event = { type: 'task.released', message: root, payload };
  for (const events of [[], [event, event], [{ ...event, type: 'task.expired' }],
    [{ ...event, payload: { ...payload, by: { actor: principal } } }],
    [{ ...event, payload: { ...payload, epoch: 2 } }]]) {
    responses.push(read, { events });
    assert.equal(await board.released(lease), false);
  }
  responses.push(read, { events: [event] });
  assert.equal(await board.released({ epoch: 1, until: 0 }), true);
  assert.ok(requests.every(r => r.method === 'GET' && r.headers['x-board-can'] === channel + '=read'));
});

test('confirmation requires one unambiguous exact completion, even after expiry; no mutation or broad feed', async t => {
  const { requests, responses, board } = fixture(t);
  const payload = { id: root.id, epoch: 1, by: { actor }, result };
  const event = { type: 'task.completed', message: root, payload };
  for (const events of [[], [event, event], [{ ...event, type: 'message.posted' }],
    [{ ...event, message: { ...root, channel: 'other' } }], [{ ...event, message: undefined }],
    ...[{ id: '13' }, { epoch: 2 }, { result: result + ' ' }, { by: { actor: principal } }, { by: { actor, profile: null } }]
      .map(change => [{ ...event, payload: { ...payload, ...change } }])]) {
    responses.push(read, { events });
    assert.equal(await board.confirmed(lease, result), false);
  }
  responses.push(read, { events: [event] });
  assert.equal(await board.confirmed({ epoch: 1, until: 0 }, result), true);
  assert.ok(requests.every(r => r.method === 'GET' && r.headers['x-board-can'] === `${channel}=read`
    && ['/me', '/events?channel=team%2Fwork&re=12&last=100'].includes(r.path)));
});
