import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { KID, publicKeysJwk } from '../fixtures/admission.mjs';
import { PASSWORD, PRIMARY_TOKEN, basic, startRelay, until } from '../fixtures/workspace-freshness.mjs';
import { ADMISSION_HEADER, APPROVAL_HEADER, OWNER_HEADER, createAdmission } from '../src/authority.mjs';
import { COMPONENT, healthz } from '../src/protocol.mjs';

const path = '/api/turns/web-turn_1/board-dispatch';
const pin = { blueprint: 'impl', profile: 'standard', model: 'pilot-model' };
const view = {
  instance: 'a'.repeat(64), board: 'team', channel: 'private/plan', id: '32',
  agent: 'primary', actor: 'implementer', ...pin, catalogRevision: 'c'.repeat(64), revision: 'd'.repeat(64),
  input: 'Owner-only assignment', digest: 'e'.repeat(64), state: 'ready', taskId: null,
};
const running = { state: 'running', taskId: 'b'.repeat(32) };
const { publicKey } = generateKeyPairSync('ed25519');
const workerView = {
  ...view, assigned: 'pilot:user:ada+impl', url: 'http://127.0.0.1:1/api/board',
  keyHash: createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest('hex'),
};
const publisher = { actor: view.actor, agent: view.agent, publicKey: publicKey.export({ format: 'jwk' }).x, pins: [pin] };
const team = {
  url: workerView.url, channel: view.channel, blueprints: ['impl', 'review'], actors: { [workerView.assigned]: view.actor },
  readers: {
    owner: { principal: 'pilot:user:ada', tokenEnv: 'ADA_READER' },
    other: { principal: 'pilot:user:grace', tokenEnv: 'GRACE_READER' },
  },
  verification: { instance: view.instance, publishers: [publisher] },
};
const lab = { ...view, board: 'lab', instance: 'f'.repeat(64) };
const labWorker = { ...workerView, ...lab, url: 'http://127.0.0.1:2/api/board' };
const joined = {
  sharedBoards: {
    team,
    lab: {
      ...team, url: labWorker.url, verification: { instance: lab.instance, publishers: [publisher] },
      readers: { owner: { ...team.readers.owner, tokenEnv: 'LAB_READER' } },
    },
    spectator: {
      ...team, url: 'http://127.0.0.1:3/api/board',
      readers: { owner: { ...team.readers.other, tokenEnv: 'SPECTATOR_READER' } },
    },
  },
  env: { LAB_READER: 'z'.repeat(32), SPECTATOR_READER: 'w'.repeat(32) },
};
const other = { authorization: 'Basic ' + Buffer.from('other:' + 'q'.repeat(32)).toString('base64') };
const approve = { decision: 'approve', digest: view.digest };
const postHeaders = { 'x-manolo-request': '1', 'content-type': 'application/json' };
const spoof = { [OWNER_HEADER]: 'other', [APPROVAL_HEADER]: 'forged', [ADMISSION_HEADER]: 'forged', 'x-board-profile': 'admin' };

async function fixture(t, options = {}) {
  const state = { GET: workerView, POST: { ...workerView, ...running }, calls: [] };
  const server = createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/healthz') return res.end(JSON.stringify(healthz(COMPONENT.worker)));
    let body = '';
    for await (const chunk of req) body += chunk;
    state.calls.push({ method: req.method, path: req.url, headers: req.headers, body: body && JSON.parse(body) });
    await state.delay;
    res.writeHead(state.status ?? 200).end(JSON.stringify(state[req.method]));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}`;
  const { base } = await startRelay(t, {
    agents: { primary: url, secondary: url }, tokens: { secondary: 's'.repeat(32) },
    owners: { owner: { agent: 'primary', passwordEnv: 'OWNER_PASSWORD' }, other: { agent: 'secondary', passwordEnv: 'OTHER_PASSWORD' } },
    passwords: { OTHER_PASSWORD: 'q'.repeat(32) }, sharedBoards: { team }, ...options,
    env: { ADA_READER: 'x'.repeat(32), GRACE_READER: 'y'.repeat(32), ...options.env },
  });
  async function request(status, { route = path, auth = basic, body, method = body === undefined ? 'GET' : 'POST', headers = {} } = {}) {
    const response = await fetch(base + route, {
      method, headers: { ...auth, ...(body !== undefined && postHeaders), ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body), signal: AbortSignal.timeout(10_000),
    });
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    assert.equal(response.headers.get('cache-control'), 'no-store');
    if (status !== 200) {
      assert.deepEqual(Object.keys(result), ['error']);
      assert.doesNotMatch(JSON.stringify(result), /Owner-only|pilot:user:|127\.0\.0\.1|secret/);
    }
    return result;
  }
  return { base, state, request };
}

test('only the owner sees the closed view; approval is over a fresh worker digest on the same turn', async t => {
  const { base, state, request } = await fixture(t);
  assert.deepEqual(await request(200, { headers: spoof }), view);
  assert.deepEqual(await request(200, { body: approve, headers: { ...spoof, origin: base, 'sec-fetch-site': 'same-origin' } }),
    { ...view, ...running });
  assert.deepEqual(state.calls.map(call => call.method), ['GET', 'GET', 'POST']);
  for (const { method, path: target, headers, body } of state.calls) {
    assert.equal(target, '/v1/turns/web-turn_1/board-dispatch');
    assert.equal(headers.authorization, 'Bearer ' + PRIMARY_TOKEN);
    assert.equal(headers[OWNER_HEADER], 'owner');
    for (const key of [ADMISSION_HEADER, 'cookie', 'x-board-profile']) assert.equal(headers[key], undefined);
    if (method === 'GET') {
      assert.equal(headers[APPROVAL_HEADER], undefined);
      assert.equal(body, '');
    } else {
      assert.deepEqual(body, approve);
      createAdmission({ publicKeys: publicKeysJwk, kid: KID }).verifyApproval({
        token: headers[APPROVAL_HEADER], owner: 'owner', agent: 'primary', digest: view.digest, action: 'board.dispatch',
      });
    }
  }
  state.GET = { ...workerView, ...running, state: 'releasing' };
  assert.deepEqual(await request(200), { ...view, ...running, state: 'releasing' });
  state.GET = { ...workerView, digest: '1'.repeat(64) };
  await request(409, { body: approve });
  assert.deepEqual(state.calls.slice(4).map(call => call.method), ['GET']);
});

test('a qualified approval rechecks the selected assignment and returns its queued receipt', async t => {
  const { state, request } = await fixture(t, joined);
  const route = path + '/lab/32';
  state.GET = labWorker;
  state.POST = { ...labWorker, state: 'queued' };
  assert.deepEqual(await request(200, { route }), lab);
  assert.deepEqual(await request(200, { route, body: approve, headers: spoof }), { ...lab, state: 'queued' });
  assert.deepEqual(state.calls.map(call => call.method), ['GET', 'GET', 'POST']);
  for (const call of state.calls) {
    assert.equal(call.path, '/v1/turns/web-turn_1/board-dispatch/lab/32');
    assert.equal(call.headers[OWNER_HEADER], 'owner');
  }
  const post = state.calls[2];
  assert.deepEqual(post.body, approve);
  createAdmission({ publicKeys: publicKeysJwk, kid: KID }).verifyApproval({
    token: post.headers[APPROVAL_HEADER], owner: 'owner', agent: 'primary', digest: lab.digest, action: 'board.dispatch',
  });
  // The relay cannot infer a default from reader grants or retry a refusal on another route.
  state.status = 404;
  await request(404, { body: approve });
  await request(404, { route, body: approve });
  assert.deepEqual(state.calls.slice(3).map(call => call.path), [
    '/v1/turns/web-turn_1/board-dispatch', '/v1/turns/web-turn_1/board-dispatch/lab/32',
  ]);
});

test('a publisher on one Board cannot probe another; selectors are complete, canonical and path-only', async t => {
  const { state, request } = await fixture(t, joined);
  for (const body of [undefined, approve]) {
    for (const board of ['unknown', 'spectator']) await request(403, { route: `${path}/${board}/32`, body });
    for (const suffix of ['/', '/team', '/team/', '/Team/32', '/te%61m/32', '/team/0', '/team/032', '/team/-1',
      '/team/3.2', '/team/9007199254740992', '/team/32/extra']) await request(404, { route: path + suffix, body });
    await request(400, { route: path + '/team/32?board=lab', body });
  }
  await request(403, { route: path + '/team/32', body: approve, headers: { 'x-manolo-request': '' } });
  await request(400, { route: path + '/team/32', body: { ...approve, board: 'lab' } });
  assert.deepEqual(state.calls, []);
});

test('a crossed Board or root never supplies a preview, approval or receipt even with a matching digest', async t => {
  const { state, request } = await fixture(t, joined);
  const route = path + '/lab/32';
  for (const [response, status] of [
    [workerView, 503], // Same root ID and a valid grant, but for team.
    [{ ...labWorker, id: '33' }, 503],
    [{ ...labWorker, url: workerView.url }, 403],
  ]) {
    state.GET = response;
    await request(status, { route });
    await request(status, { route, body: approve });
    assert.deepEqual(state.calls.splice(0).map(call => call.method), ['GET', 'GET']);
    state.GET = labWorker;
    state.POST = { ...response, ...running };
    await request(status, { route, body: approve });
    assert.deepEqual(state.calls.splice(0).map(call => call.method), ['GET', 'POST']);
  }
});

test('no dispatch via Shared, agent credentials, cross-origin requests, caller routing or ambiguous approvals', async t => {
  const { state, request } = await fixture(t, { workAgents: ['primary'] });
  await request(401, { auth: { authorization: 'Bearer ' + PRIMARY_TOKEN, ...spoof } });
  await request(404, { auth: other });
  await request(404, { auth: other, body: approve });
  await request(405, { route: '/api/shared/team/tasks/32', body: approve });
  await request(405, { method: 'PUT', body: approve });
  await request(400, { route: path + '?agent=secondary' });
  await request(400, { route: path + '?board=team', body: approve });
  for (const headers of [{ 'x-manolo-request': '' }, { origin: 'https://other.invalid' }, { 'sec-fetch-site': 'same-site' }]) {
    await request(403, { body: approve, headers });
  }
  await request(415, { body: approve, headers: { 'content-type': 'text/plain' } });
  await request(413, { body: 'x'.repeat(1025) });
  for (const body of [
    '{', {}, { ...approve, decision: 'decline' }, { ...approve, digest: [view.digest] }, { ...approve, digest: 'F'.repeat(64) },
    { ...approve, agent: 'secondary' }, { ...approve, owner: 'other' }, { ...approve, id: '1' },
    `{"digest":"${view.digest}","decision":"decline","decisi\\u006fn":"approve"}`,
  ]) await request(400, { body });
  assert.deepEqual(state.calls, []);
});

test('a contributor, revoked reader, or unverified publisher cannot preview or approve', async t => {
  for (const options of [
    { sharedBoards: undefined }, { sharedBoards: { team: { ...team, readers: { other: team.readers.other } } } },
    { sharedBoards: { team: { ...team, verification: undefined } } },
    { sharedBoards: { team: { ...team, readers: { owner: team.readers.other } } } },
    { sharedBoards: { team: { ...team, verification: { ...team.verification, publishers: [{ ...publisher, agent: 'secondary' }] } } } },
  ]) {
    const { state, request } = await fixture(t, options);
    await request(403);
    await request(403, { body: approve });
    assert.deepEqual(state.calls, []);
  }
  const { state, request } = await fixture(t);
  await request(403, { auth: other, headers: { [OWNER_HEADER]: 'owner' } });
  await request(403, { auth: other, body: approve });
  assert.deepEqual(state.calls, []);
});

test('malformed or off-grant previews never sign, and changed receipts and worker errors reveal no hints', async t => {
  const { state, request } = await fixture(t);
  for (const patch of [
    { secret: 'private' }, { assigned: undefined }, { id: 2 }, { id: '0' }, { id: '02' }, { taskId: 'A'.repeat(32) },
    { catalogRevision: 'z'.repeat(64) }, { revision: [view.revision] }, { state: 'secret' }, { digest: 'bad' },
    { input: 'x'.repeat(4001) }, { input: '\u202e' }, { input: '\ud800' }, { model: ['pilot-model'] }, { actor: 'pilot:user:ada' },
  ]) {
    state.GET = { ...workerView, ...patch };
    await request(503, { body: approve });
  }
  for (const patch of [
    { url: workerView.url + '/other' }, { instance: '2'.repeat(64) }, { board: 'other' }, { channel: 'elsewhere' },
    { agent: 'secondary' }, { assigned: 'pilot:user:ada+review' }, { actor: 'other' }, { keyHash: '0'.repeat(64) },
    { blueprint: 'review' }, { profile: 'other' }, { model: 'other' },
  ]) {
    state.GET = { ...workerView, ...patch };
    await request(403);
    await request(403, { body: approve });
  }
  assert.ok(state.calls.every(call => call.method === 'GET' && !call.headers[APPROVAL_HEADER]));
  state.GET = workerView;
  for (const patch of [{ id: '34' }, { input: 'secret' }, { digest: '0'.repeat(64) }, { secret: true }, { taskId: 'url' }]) {
    state.POST = { ...workerView, ...running, ...patch };
    await request(503, { body: approve });
  }
  state.status = 409;
  state.GET = { code: 'secret', error: view.input };
  await request(409, { body: approve });
});

test('revoking the browser session during preview withholds the input and stops approval', async t => {
  const { base, state, request } = await fixture(t);
  for (const [route, body] of [[path], [path, approve], [path + '/team/32', approve]]) {
    const login = await fetch(base + '/login', {
      method: 'POST', redirect: 'manual', body: new URLSearchParams({ username: 'owner', password: PASSWORD }),
    });
    assert.equal(login.status, 303);
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const gate = Promise.withResolvers();
    state.delay = gate.promise;
    const before = state.calls.length;
    const pending = request(401, { route, body, auth: { cookie, ...basic } });
    try {
      await until(() => state.calls.length > before, 'worker preview', 3000);
      const logout = await fetch(base + '/logout', { method: 'POST', headers: { cookie, 'x-manolo-request': '1' } });
      assert.equal(logout.status, 200);
    } finally { gate.resolve(); }
    await pending;
  }
  assert.deepEqual(state.calls.map(call => call.method), ['GET', 'GET', 'GET']);
});
