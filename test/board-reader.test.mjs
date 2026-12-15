import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { readBoard } from '../src/board-reader.mjs';
import { inspectBoard } from '../src/shared-board.mjs';

const channel = 'team-a/work_2';
const principal = 'pilot:user:alice';
const identity = { kind: 'person', principal, actor: principal, profile: null, can: { [channel]: ['read'] } };
const list = '/tasks?channel=team-a%2Fwork_2&state=all&limit=26';
const detail = '/messages/2';

async function board(t, respond) {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, headers: req.headers });
    res.setHeader('content-type', 'application/json');
    respond(req.url === '/api/board/me', res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  const url = `http://127.0.0.1:${server.address().port}/api/board`;
  return { requests, config: { url, channel, principal, token: 'test-secret' } };
}

function fails(promise, statusCode) {
  return assert.rejects(promise, error => {
    assert.equal(error.statusCode, statusCode);
    assert.equal(error.cause, undefined);
    assert.doesNotMatch(error.stack, /test-secret|private-body|127\.0\.0\.1|board:client/);
    return true;
  });
}

test('each resource read binds the exact actor and narrowed grant afresh under the configured prefix', async t => {
  const data = { value: 'café' };
  let revoked = false;
  const { config, requests } = await board(t, (me, res) => {
    if (revoked) return res.writeHead(401).end();
    res.end(JSON.stringify(me ? identity : data));
  });
  const filtered = `${list}&label=manolo.blueprint%3Dimpl&after=12`;
  const resources = [list, filtered, filtered.replace('state=all', 'state=claimed'), detail];
  for (const resource of resources) {
    assert.deepEqual(await readBoard({ ...config, headers: { cookie: 'private' } }, resource), data);
  }
  revoked = true;
  await fails(readBoard(config, detail), 403);
  assert.deepEqual(requests.map(r => r.url), [
    ...resources.flatMap(path => ['/api/board/me', `/api/board${path}`]), '/api/board/me',
  ]);
  for (const { method, headers } of requests) {
    assert.equal(method, 'GET');
    assert.equal(headers.authorization, 'Bearer test-secret');
    assert.equal(headers['x-board-can'], `${channel}=read`);
    assert.equal(headers.cookie, undefined);
  }
});

test('no resource request on missing, mismatched or broader binding', async t => {
  let binding;
  const { config, requests } = await board(t, (_, res) => res.end(JSON.stringify(binding)));
  for (const override of [
    { kind: 'service' }, { kind: undefined }, { principal: 'bob' }, { actor: 'bob' }, { profile: 'admin' }, { profile: undefined },
    { can: undefined }, { can: null }, { can: { other: ['read'] } },
    { can: { ...identity.can, other: ['read'] } }, { can: { [channel]: ['read', 'write'] } },
    { can: { [channel]: 'read' } }, { can: { [channel]: [] } },
  ]) {
    binding = { ...identity, ...override };
    await fails(readBoard(config, list), 403);
  }
  assert.ok(requests.every(r => r.url === '/api/board/me'));
});

test('reject arbitrary paths, malformed grants and noncanonical handles before network I/O', async t => {
  const { config, requests } = await board(t, (_, res) => res.end(JSON.stringify(identity)));
  for (const resource of [
    `${config.url}${detail}`, '//localhost/me', '/me', '/tasks/../me', '/messages/02', '/messages/0',
    '/messages/9007199254740992', '/messages/2?other', `${list}&after=01`, `${list}&after=9007199254740992`,
    `${list}&label=private`, `${list}&channel=other`, list.replace('team-a%2Fwork_2', 'other'), `${list}#fragment`,
    list.replace('state=all', 'state=open'), list.replace('state=all', 'state=Ready'),
    list.replace('state=all', 'state=%72eady'), list.replace('state=all', 'state=ready&state=failed'),
    list.replace('limit=26', 'limit=026'), list.replace('limit=26', 'limit=27'), `${list}&state=claimed`,
  ]) await fails(readBoard(config, resource), 503);
  for (const invalid of ['team/', 'team//a', 'team=write,other', 'A', 'a'.repeat(64)]) {
    await fails(readBoard({ ...config, channel: invalid }, detail), 503);
  }
  assert.deepEqual(requests, []);
});

test('Shared rejects even a lookahead row whose stored state differs from the requested state', async t => {
  const tasks = Array.from({ length: 26 }, (_, i) => ({
    message: { id: String(i + 1), channel, re: null, deleted: false, task: { state: 'ready', epoch: 1 } },
  }));
  const { config, requests } = await board(t, (me, res) => res.end(JSON.stringify(me ? identity : { tasks })));
  const grants = new Map([['team', { ...config, blueprints: [], actors: new Map() }]]);
  const read = () => inspectBoard(grants, '/api/shared/team/tasks', '?state=ready');
  assert.equal((await read()).next, '25');
  tasks.at(-1).message.task = { state: 'claimed', epoch: 1, claim: { until: '2000-01-01T00:00:00.000Z' } };
  await fails(read(), 503);
  assert.equal(requests.length, 4);
});

test('map failures without disclosing upstream errors or following redirects on either leg', async t => {
  let reply;
  const { config, requests } = await board(t, (me, res) => reply(me, res));
  for (const first of [true, false]) {
    for (const [status, expected] of [[401, 403], [403, 403], [404, first ? 503 : 404], [307, 503], [500, 503]]) {
      reply = (me, res) => {
        if (first === me) return res.writeHead(status, { location: '/private-body' }).end('private-body');
        res.end(JSON.stringify(identity));
      };
      await fails(readBoard(config, detail), expected);
    }
  }
  assert.ok(requests.every(r => r.url.startsWith('/api/board/')));
});

test('reject broken transport, malformed JSON, invalid UTF-8 and oversized chunked JSON', async t => {
  let reply;
  const { config } = await board(t, (me, res) => me ? res.end(JSON.stringify(identity)) : reply(res));
  for (reply of [
    res => res.destroy(),
    res => res.end('{private-body'),
    res => res.end(Buffer.from([34, 255, 34])),
    res => {
      res.write('"');
      res.write(Buffer.alloc(1024 * 1024, 97));
      res.end('"');
    },
  ]) await fails(readBoard(config, detail), 503);
});

test('bound a stalled response body', { timeout: 6000 }, async t => {
  const { config } = await board(t, (_, res) => res.write('{'));
  await fails(readBoard(config, list), 503);
});
