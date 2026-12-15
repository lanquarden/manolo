import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, get as httpGet } from 'node:http';
import test from 'node:test';
import { basic, PASSWORD, until } from '../fixtures/workspace-freshness.mjs';
import { root, secret, sharedRelay } from '../fixtures/shared-board.mjs';

const path = '/api/shared/team/tasks';
const other = { authorization: 'Basic ' + Buffer.from('other:' + 'q'.repeat(32)).toString('base64') };
const headers = { ...basic, 'x-board-profile': 'admin', 'x-board-can': '*=all', 'x-manolo-owner': 'other', cookie: 'foreign=session' };

async function fixture(t) {
  const { base, state, token, logs } = await sharedRelay(t, {
    agents: { primary: 'http://127.0.0.1:1', secondary: 'http://127.0.0.1:2' },
    owners: { owner: { agent: 'primary', passwordEnv: 'OWNER_PASSWORD' }, other: { agent: 'secondary', passwordEnv: 'OTHER_PASSWORD' } },
    tokens: { secondary: 'z'.repeat(32) }, passwords: { OTHER_PASSWORD: 'q'.repeat(32) },
  });
  async function get(route, status = 200, init = {}) {
    const response = await fetch(base + route, { headers, ...init });
    const text = await response.text();
    assert.equal(response.status, status, route + ': ' + text.slice(0, 60));
    assert.equal(response.headers.get('cache-control'), 'no-store');
    if (status === 405) assert.equal(response.headers.get('allow'), 'GET');
    for (const marker of [secret, token, 'pilot:user:', 'private.invalid', 'private/plan']) {
      assert.equal(text.includes(marker) || logs().includes(marker), false, 'private field escaped the boundary');
    }
    return JSON.parse(text);
  }
  return { state, get };
}

test('noncanonical Shared paths are refused before routing, including upgrades', async t => {
  let workerCalls = 0;
  const worker = createServer((_, res) => { workerCalls++; res.writeHead(500).end(); });
  worker.listen(0, '127.0.0.1');
  await once(worker, 'listening');
  t.after(() => { worker.closeAllConnections(); worker.close(); });
  const { base, state } = await sharedRelay(t, { workAgents: ['primary'], workerUrl: 'http://127.0.0.1:' + worker.address().port });
  // Supply the original target: fetch would normalize it before it reached the relay.
  const status = (path, extra = {}) => new Promise((resolve, reject) => {
    httpGet(base, { path, headers: { ...basic, ...extra } }, res => {
      res.resume();
      resolve(res.statusCode);
    }).on('error', reject);
  });
  const results = [];
  for (const segment of ['..', '%2e%2e']) {
    const target = '/api/shared/' + segment + '/tasks';
    results.push(await status(target), await status(target, { connection: 'Upgrade', upgrade: 'websocket' }));
  }
  assert.equal(workerCalls, 0);
  assert.deepEqual(state.requests, []);
  assert.deepEqual(results, [400, 400, 400, 400]);
});

test('thread activity is a fresh same-root read of only recent public aliases and times', async t => {
  const { get, state } = await fixture(t);
  const route = path + '/2/thread';
  const root = state.rows[0];
  root.thread = secret;
  const reply = { channel: root.channel, thread: root.thread, re: root.id, deleted: false, text: secret,
    by: { actor: root.task.for, principal: secret }, links: [secret], blocks: [secret], task: { result: 'approved' } };
  const time = Date.UTC(2026, 0, 1);
  state.replies = Array.from({ length: 27 }, (_, i) => ({ ...reply, id: String(10 + i),
    createdAt: new Date(time + i).toISOString() }));
  state.replies[26].deleted = true;
  state.replies[25].by = { actor: secret };
  const { task } = await get(path + '/2');
  const expected = Array.from({ length: 25 }, (_, i) => ({ actor: i === 24 ? null : 'ada', at: time + i + 1 }));
  assert.deepEqual(await get(route), { board: 'team', task, replies: expected });
  assert.equal(state.requests.at(-2).pathname, '/api/board/me');
  assert.equal(state.requests.at(-1).pathname, '/api/board/messages/2');
  await get(route + '?after=2', 400);
  await get(route, 403, { headers: other });
  const first = state.replies[0];
  for (const patch of [{ channel: 'other' }, { re: '3' }, { thread: 'other' }, { deleted: 0 },
    { createdAt: secret }, { id: '2' }, { id: '11' }]) {
    state.replies[0] = { ...first, ...patch };
    await get(route, 503);
  }
  state.status = 403;
  await get(route, 403);
});

test('revoking the browser session while Board detail is in flight discards the result', async t => {
  const { base, state } = await sharedRelay(t);
  const login = await fetch(base + '/login', {
    method: 'POST', redirect: 'manual', body: new URLSearchParams({ username: 'owner', password: PASSWORD }),
  });
  assert.equal(login.status, 303);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const gate = Promise.withResolvers();
  state.delay = gate.promise;
  const pending = fetch(base + path + '/2', { headers: { cookie } });
  try {
    await until(() => state.requests.at(-1)?.pathname === '/api/board/messages/2', 'in-flight detail', 1800);
    const logout = await fetch(base + '/logout', { method: 'POST', headers: { cookie, 'x-manolo-request': '1' } });
    assert.equal(logout.status, 200);
  } finally { gate.resolve(); }
  const answer = await pending;
  assert.equal(answer.status, 401);
  assert.doesNotMatch(await answer.text(), /passed|team|ada/);
});

test('Shared discovery, list, detail and all mutations require the exact web owner and never switch agents', async t => {
  const { get, state } = await fixture(t);
  assert.deepEqual((await get('/api/session')).sharedBoards, ['team']);
  assert.equal((await get('/api/session', 200, { headers: other })).sharedBoards, undefined);
  for (const route of [path, path + '/2']) {
    await get(route, 401, { headers: {} });
    await get(route, 403, { headers: { ...other, 'x-manolo-owner': 'owner' } });
    await get(route.replace('/team/', '/secondary/'), 403);
    for (const method of ['POST', 'DELETE', 'PUT', 'PATCH']) await get(route, 405, { method });
  }
  for (const query of ['?owner=other', '?after=2&after=3', '?blueprint=', '?blueprint=impl&blueprint=impl',
    '?state=', '?state=open', '?state=all', '?state=Ready', '?state=unknown', '?state=ready&state=ready',
    '?state=ready%26channel%3Dprivate', '?state=claimed&owner=other', '?state=ready&blueprint=unknown',
    '?blueprint=impl%26channel%3Dprivate', '?blueprint=unknown', '?after=03', '?after=9007199254740992']) {
    await get(path + query, 400);
  }
  await get(path + '/2?details=1', 400);
  await get(path + '/2?state=completed', 400);
  for (const suffix of ['/02', '/2/trace', '/2%2ftrace', '/2/claim', '/2/decision', '/-2', '/9007199254740992']) {
    await get(path + suffix, 404);
  }
  assert.deepEqual(state.requests, []);
});

test('Shared reauthorizes each read, filters exact requested Blueprint, exposes only closed outcomes and aliases', async t => {
  const { get, state } = await fixture(t);
  const card = { id: '2', epoch: 1, blueprint: 'impl', state: 'completed', outcome: 'passed', assigned: 'ada', lead: null };
  assert.deepEqual(await get(path + '?blueprint=impl'), { board: 'team', blueprints: ['impl', 'review'], tasks: [card], next: null });
  assert.equal(state.requests.at(-1).query.label, 'manolo.blueprint=impl');
  assert.deepEqual(await get(path + '/2'), { board: 'team', task: card });
  assert.deepEqual(state.requests.map(r => r.pathname), ['/api/board/me', '/api/board/tasks', '/api/board/me', '/api/board/messages/2']);
  for (const r of state.requests) {
    assert.equal(r.method, 'GET');
    for (const header of ['cookie', 'x-board-profile', 'x-manolo-owner']) assert.equal(r.headers[header], undefined);
  }
  const row = state.rows[0];
  row.labels['manolo.blueprint'] = secret;
  Object.assign(row.task, { for: secret, state: 'claimed', claim: { actor: 'pilot:user:ada+impl', token: secret } });
  assert.deepEqual((await get(path + '/2')).task, { ...card, assigned: null, lead: 'ada', state: 'claimed', blueprint: null, outcome: null });
  Object.assign(row.task, { state: 'completed', claim: null, result: 'passed ' + secret });
  assert.equal((await get(path + '/2')).task.outcome, null);
  state.principal = 'pilot:user:other';
  await get(path, 403);
  assert.equal(state.requests.at(-1).pathname, '/api/board/me');
  state.principal = 'pilot:user:grace';
  for (const [status, code] of [[401, 403], [403, 403], [500, 503]]) {
    state.status = status;
    await get(path + '/2', code);
    await get(path, code);
  }
});

test('Shared filters one exact state together with Blueprint and cursor, or returns every state by default', async t => {
  const { get, state } = await fixture(t);
  const states = ['waiting', 'ready', 'claimed', 'blocked', 'completed', 'failed', 'canceled'];
  state.rows = states.map((value, i) => {
    const row = root(String(i + 1));
    row.task.state = value;
    return row;
  });
  assert.deepEqual((await get(path)).tasks.map(task => task.state), states);
  assert.equal(state.requests.at(-1).query.state, 'all');
  for (const value of states) {
    const { tasks } = await get(path + '?state=' + value);
    assert.deepEqual(tasks.map(task => task.state), [value]);
    assert.equal(state.requests.at(-1).query.state, value);
  }
  state.rows.push(root('8', 'review'), root('9'));
  const page = await get(path + '?after=5&state=completed&blueprint=impl');
  assert.deepEqual(page.tasks.map(task => task.id), ['9']);
  assert.deepEqual(state.requests.at(-1).query, {
    channel: 'private/plan', state: 'completed', limit: '26', label: 'manolo.blueprint=impl', after: '5',
  });
});

test('Shared projects known Board hold kinds only while blocked, without reasons or decisions', async t => {
  const { get, state } = await fixture(t);
  const { task } = state.rows[0];
  for (const kind of ['execution-hold', 'awaiting-decision', secret, null]) {
    task.blocked = { kind, reason: secret, item: secret };
    task.state = 'blocked';
    const detail = (await get(path + '/2')).task;
    assert.equal(detail.hold, kind && kind !== secret ? kind : undefined);
    assert.deepEqual((await get(path + '?state=blocked')).tasks, [detail]);
    task.state = 'ready';
    assert.equal((await get(path + '/2')).task.hold, undefined);
  }
});

test('Shared counts dependencies without exposing or following their IDs or links', async t => {
  const { get, state } = await fixture(t);
  const [first, second] = state.rows;
  first.task.needs = ['123456', '9007199254740991'];
  second.task.needs = [];
  const card = { id: '2', epoch: 1, blueprint: 'impl', state: 'completed', outcome: 'passed', assigned: 'ada', lead: null, needsCount: 2 };
  assert.deepEqual((await get(path)).tasks, [card, { ...card, id: '3', blueprint: 'review', needsCount: 0 }]);
  assert.deepEqual((await get(path + '/2')).task, card);
  assert.deepEqual(state.requests.map(r => r.pathname), ['/api/board/me', '/api/board/tasks', '/api/board/me', '/api/board/messages/2']);
});

test('Shared rejects malformed, duplicate or self dependencies in lists and detail', async t => {
  const { get, state } = await fixture(t);
  for (const needs of [null, {}, '1', [1], ['0'], ['01'], ['9007199254740992'], ['1', secret], ['1', '1'], ['2']]) {
    state.rows[0].task.needs = needs;
    await get(path, 503);
    await get(path + '/2', 503);
  }
});

test('Shared pages beyond 25 roots and denies foreign, deleted, substituted and malformed messages', async t => {
  const { get, state } = await fixture(t);
  state.rows = Array.from({ length: 26 }, (_, i) => root(String(i + 1)));
  const page = await get(path);
  assert.equal(page.tasks.length, 25);
  assert.equal(page.next, '25');
  const end = await get(path + '?after=25');
  assert.deepEqual(end.tasks.map(task => task.id), ['26']);
  assert.equal(end.next, null);
  for (const patch of [{ id: '3' }, { channel: 'private/other' }, { re: '3' }, { deleted: true }]) {
    state.substitute = { ...root('2'), ...patch };
    await get(path + '/2', 404);
  }
  state.substitute = undefined;
  await get(path + '/999', 404);
  for (const patch of [{ channel: 'private/other' }, { task: { state: secret } }, { id: '2/trace' }, { id: 2 }]) {
    state.rows = [{ ...root('2'), ...patch }];
    await get(path, 503);
  }
});
