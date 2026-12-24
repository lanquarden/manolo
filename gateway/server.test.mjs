import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createHash, randomBytes } from 'node:crypto';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { adminBinding, createGateway } from './server.mjs';

const origin = 'https://manolo.lanquarden.com';
const host = new URL(origin).host;
const header = 'x-envoy-oidc-id-token';
const { publicKey, privateKey } = await generateKeyPair('RS256');
const jwks = createLocalJWKSet({ keys: [await exportJWK(publicKey)] });
const sign = (sub, claims = {}, key = privateKey) => new SignJWT({
  sub, aud: 'test', iss: 'https://accounts.google.com', email_verified: true,
  exp: Math.floor(Date.now() / 1000) + 60, ...claims,
}).setProtectedHeader({ alg: 'RS256' }).sign(key);
const alice = await sign('one'), bob = await sign('two');

async function fixture(t, adminSubject, adminId) {
  const requests = [], homes = [];
  async function listen(server) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.closeAllConnections(); server.close(); });
    return 'http://127.0.0.1:' + server.address().port;
  }
  for (const subject of ['one', 'two']) {
    const home = http.createServer((req, res) => {
      requests.push({ subject, path: req.url, headers: req.headers });
      if (req.url === '/__roam_proxy/readyz') return res.writeHead(subject === 'one' ? 200 : 503).end('private');
      if (req.url === '/__manolo/metrics') {
        if (subject === 'two') return res.writeHead(302, { location: '/__manolo/session' }).end('private');
        return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          roam: '1.11.0', versions: { 'manolo.home': '2.0.1', 'manolo.assistant': '<script>private', private: '1.0.0' },
          lastOK: false, reason: 'private', secret: 'private',
        }));
      }
      if (req.url === '/__manolo/admin-session') return res.end(JSON.stringify({ token: 'different.co-owner' }));
      if (req.url === '/broken') return res.writeHead(502).end();
      res.setHeader('set-cookie', 'leak=1');
      res.setHeader('x-secret', 'hidden');
      if (req.url === '/__manolo/session') return res.end(JSON.stringify({ token: subject + '.secret' }));
      if (req.url === '/_pi-roam/sign-out') return res.writeHead(204).end();
      res.setHeader('content-type', 'text/html');
      res.end(`<title>Pi Roam</title><script nonce="abc">start()</script>${subject}`);
    });
    home.on('upgrade', (req, socket) => {
      requests.push({ subject, path: req.url, headers: req.headers });
      const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Protocol: pi-roam\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      socket.on('error', () => socket.destroy());
      socket.pipe(socket);
    });
    homes.push({ subject, adminId: subject === 'two' ? adminId : undefined, upstream: await listen(home), secret: subject.repeat(12) });
  }
  const options = { origin, adminSubject, clientId: 'test', homes, jwks };
  const server = createGateway(options);
  const url = await listen(server);
  function call(path, jwt = alice, headers = {}, method = 'GET') {
    return new Promise((resolve, reject) => {
      const req = http.request(url, { path, method, headers: { host, [header]: jwt, ...headers } }, res => {
        let body = '';
        res.on('data', chunk => body += chunk);
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
      });
      req.on('upgrade', (_, socket) => { t.after(() => socket.destroy()); resolve(socket); });
      req.on('error', reject).end();
    });
  }
  async function login(jwt, cookie = '') {
    const result = await call('/__manolo/bootstrap', jwt, { cookie, origin, 'x-manolo-bootstrap': '1' }, 'POST');
    assert.equal(result.status, 200);
    const set = result.headers['set-cookie'][0];
    assert.match(set, /Secure; HttpOnly; SameSite=Lax/);
    return { cookie: set.split(';')[0], ...JSON.parse(result.body) };
  }
  const ws = (jwt, { cookie, token }, from = origin, address = host) => call('/chord', jwt, { host: address,
    cookie, origin: from, connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13',
    'sec-websocket-key': randomBytes(16).toString('base64'), 'sec-websocket-protocol': `pi-roam, pi.token.${token}`,
  });
  return { requests, homes, call, login, ws, server, options };
}

test('startup never prints a malformed routing secret', () => {
  const result = spawnSync(process.execPath, ['gateway/server.mjs'], {
    encoding: 'utf8', env: { MANOLO_HOMES: '[{"secret":"do-not-log",}]' },
  });
  assert.equal(result.status, 1);
  assert.equal(result.stderr.trim(), 'Invalid Manolo gateway configuration');
});

test('refuses ambiguous configuration, invalid identity and forged bootstrap; health is public', async t => {
  const { call, requests, options, homes } = await fixture(t);
  for (const field of ['subject', 'secret', 'upstream']) {
    assert.throws(() => createGateway({ ...options, homes: [homes[0], { ...homes[1], [field]: homes[0][field] }] }));
  }
  assert.equal((await call('/healthz', '')).status, 200);
  for (const claims of [{ iss: 'wrong' }, { aud: 'wrong' }, { exp: 1 }, { email_verified: 'true' }, { azp: 'wrong' }]) {
    assert.equal((await call('/', await sign('one', claims))).status, 401);
  }
  const fake = await generateKeyPair('RS256');
  for (const jwt of ['', [alice, bob], await sign('one', {}, fake.privateKey)]) assert.equal((await call('/', jwt)).status, 401);
  assert.equal((await call('/', await sign('unknown', { email: 'one' }))).status, 403);
  assert.equal((await call('/', alice, { host: 'evil' })).status, 403);
  for (const path of ['/__manolo/session', '/%5f_manolo/session', '/x/../__manolo/session', '/sw.js', '/_p4/sign-in/owner']) {
    assert.ok((await call(path, alice, { origin }, 'POST')).status >= 400);
  }
  assert.equal((await call('/asset', alice, { 'service-worker': 'script' })).status, 403);
  for (const from of ['', 'https://evil.test']) {
    assert.equal((await call('/__manolo/bootstrap', alice, { origin: from, 'x-manolo-bootstrap': '1' }, 'POST')).status, 403);
  }
  assert.equal(requests.length, 0);
});

test('enrollment reveals only the signed-in subject without granting access to a home', async t => {
  const { call, requests } = await fixture(t);
  const path = '/__manolo/identity';
  const unlisted = await sign('unlisted', { email: 'one' });
  const result = await call(path, unlisted);
  assert.equal(result.status, 200);
  assert.deepEqual(JSON.parse(result.body), { subject: 'unlisted' });
  assert.equal(result.headers['cache-control'], 'no-store');
  assert.equal(result.headers['set-cookie'], undefined);
  assert.equal((await call(path, '')).status, 401);
  assert.equal((await call(path, await sign('one', { aud: 'wrong' }))).status, 401);
  assert.equal((await call(path + '?user=one', unlisted)).status, 403);
  assert.equal((await call('/__manolo/bootstrap', unlisted, { origin, 'x-manolo-bootstrap': '1' }, 'POST')).status, 403);
  assert.equal(requests.length, 0);
});

test('landing, reload, distinct homes, private headers and logout', async t => {
  const { call, requests, homes, login } = await fixture(t);
  assert.match((await call('/')).body, /__manolo\/bootstrap/);
  assert.equal(requests.length, 0);
  const a = await login(alice, 'envoy=private');
  for (let i = 0; i < 2; i++) {
    const result = await call('/?app=pi.coding.app', alice, { cookie: a.cookie, 'x-manolo-key': 'forged', 'x-forwarded-proto': 'http', 'x-other': 'secret' });
    assert.match(result.body, /manolo.binding[\s\S]*start\(\).*one/);
    assert.equal(result.headers['set-cookie'], undefined);
    assert.equal(result.headers['x-secret'], undefined);
  }
  assert.equal(requests.filter(r => r.path === '/__manolo/session').length, 1);
  for (const { headers } of requests) {
    assert.equal(headers.host, host);
    assert.equal(headers['x-forwarded-proto'], 'https');
    assert.equal(headers['x-manolo-key'], homes[0].secret);
    for (const name of [header, 'cookie', 'x-other']) assert.equal(headers[name], undefined);
  }
  assert.match((await call('/', bob, { cookie: a.cookie })).body, /localStorage.clear/);
  const b = await login(bob, a.cookie);
  assert.equal(b.token, 'two.secret');
  assert.equal((await call('/asset', bob, { cookie: b.cookie, authorization: `Bearer ${a.token}` })).status, 401);
  const out = await call('/_pi-roam/sign-out', bob, { cookie: b.cookie, origin, authorization: `Bearer ${b.token}` }, 'POST');
  assert.equal(JSON.parse(out.body).leave, '/__manolo/logout');
  assert.equal(out.headers['clear-site-data'], undefined);
  const leave = await call('/__manolo/logout', bob);
  assert.match(leave.body, /localStorage.clear\(\).*oauth2\/logout/);
  assert.match(out.headers['set-cookie'][0], /Max-Age=0/);
  assert.equal(requests.at(-1).subject, 'two');
});

test('WS requires matching origin and owner; switch, revocation and JWT expiry end open tunnels', { timeout: 8000 }, async t => {
  const { ws, login, call, server, requests } = await fixture(t);
  const a = await login(alice);
  assert.equal((await ws(alice, a, 'https://evil.test')).status, 403);
  assert.equal((await ws(bob, a)).status, 401);
  const socket = await ws(alice, a);
  assert.equal(requests.at(-1).headers.cookie, undefined);
  assert.equal(requests.at(-1).headers[header], undefined);
  socket.write('hello');
  assert.equal((await once(socket, 'data'))[0].toString(), 'hello');
  const switched = once(socket, 'close');
  await call('/', bob, { cookie: a.cookie });
  await switched;
  const b = await login(bob);
  const active = await ws(bob, b);
  active.resume();
  const closed = once(active, 'close');
  server.revoke('two');
  await closed;
  assert.equal((await call('/', bob)).status, 403);
  const short = await ws(await sign('one', { exp: Math.floor(Date.now() / 1000) + 2 }), a);
  short.resume();
  await once(short, 'close');
});

test('overview disabled without a configured administrator', async t => {
  const { call, requests } = await fixture(t);
  assert.equal((await call('/__manolo/admin')).status, 403);
  assert.deepEqual(requests, []);
});

test('only the verified configured subject can read the fixed, filtered family snapshot', async t => {
  const { call, requests, login, server, homes } = await fixture(t, 'one');
  const path = '/__manolo/admin';
  const { cookie, token } = await login(alice);
  await call('/broken', alice, { cookie });
  requests.length = 0;
  const denied = await call(path, bob, { 'sec-fetch-dest': 'document' });
  assert.equal(denied.status, 403);
  assert.equal(denied.headers['clear-site-data'], undefined);
  assert.equal((await call(path, '')).status, 401);
  assert.equal((await call(path, await sign('one', { email_verified: false }))).status, 401);
  assert.equal((await call(path, await sign('two', { email: 'one', admin: true }), {
    cookie, authorization: `Bearer ${token}`, 'x-admin': 'one', 'x-forwarded-user': 'one',
  })).status, 403);
  assert.equal((await call(path, alice, { origin }, 'POST')).status, 405);
  assert.equal((await call(path + '?subject=two')).status, 404);
  assert.equal((await call('/__manolo/metrics', alice, { cookie })).status, 404);
  assert.deepEqual(requests, []);
  const { status, headers, body } = await call(path, alice, { cookie });
  assert.equal(status, 200);
  assert.equal(headers['cache-control'], 'no-store');
  assert.equal(headers['set-cookie'], undefined);
  for (const value of ['1 of 2 ready', 'Not ready', '1.11.0', 'manolo.home 2.0.1', 'Failed', 'Unavailable', 'HTTP 5xx errors</dt><dd>1']) assert.ok(body.includes(value), value);
  for (const value of ['private', token, cookie, ...homes.flatMap(h => [h.secret, h.upstream])]) assert.ok(!body.includes(value));
  assert.equal(requests.length, 4);
  for (const req of requests) {
    assert.ok(['/__manolo/metrics', '/__roam_proxy/readyz'].includes(req.path));
    assert.equal(req.headers['x-manolo-key'], req.path.endsWith('metrics') ? req.subject.repeat(12) : undefined);
    for (const name of [header, 'cookie', 'authorization']) assert.equal(req.headers[name], undefined);
  }
  server.revoke('one');
  assert.equal((await call(path)).status, 403);
});

test('isolated admin launch requires both actor and destination, never reuses owner HTTP or WS bindings', { timeout: 8000 }, async t => {
  const { call, requests, login, server, ws, homes, options } = await fixture(t, 'one', 'garden');
  const address = `garden.admin.${host}`;
  const from = `https://${address}`;
  const headers = { host: address, origin: from, 'x-manolo-bootstrap': '1' };
  const bootstrap = '/__manolo/bootstrap';
  for (const adminId of ['../test', 'bad.site', '', 'A']) {
    assert.throws(() => createGateway({ ...options, homes: [homes[0], { ...homes[1], adminId }] }));
  }
  assert.equal((await call('/', alice, { host: `unknown.admin.${host}` })).status, 403);
  assert.equal((await call('/', bob, { host: address })).status, 403);
  assert.equal((await call(bootstrap, bob, headers, 'POST')).status, 403);
  assert.equal((await call(bootstrap, alice, { ...headers, origin }, 'POST')).status, 403);
  assert.equal((await call('/__manolo/admin-session', alice, headers, 'POST')).status, 404);
  assert.equal(requests.length, 0);
  assert.ok((await call('/__manolo/admin')).body.includes(`href="${from}/"`));
  const original = await login(alice);
  const resident = await login(bob);
  assert.equal(original.token, 'one.secret');
  assert.equal(resident.token, 'two.secret');
  assert.equal((await call('/asset', alice, { host: address, cookie: resident.cookie })).status, 401);
  const launch = await call(bootstrap, alice, headers, 'POST');
  assert.equal(launch.status, 200);
  const delegated = { cookie: launch.headers['set-cookie'][0].split(';')[0], ...JSON.parse(launch.body) };
  assert.equal(delegated.token, 'different.co-owner');
  const request = requests.at(-1);
  assert.equal(request.subject, 'two');
  assert.equal(request.path, '/__manolo/admin-session');
  assert.equal(request.headers['x-manolo-binding'], adminBinding(homes[1], 'one'));
  assert.notEqual(adminBinding(homes[1], 'another'), adminBinding(homes[1], 'one'));
  assert.equal(request.headers[header], undefined);
  assert.equal((await call('/asset', bob, { cookie: delegated.cookie })).status, 401);
  assert.equal((await ws(bob, delegated, from, address)).status, 403);
  assert.equal((await ws(alice, resident, from, address)).status, 401);
  assert.equal((await ws(alice, delegated, origin, address)).status, 403);
  const socket = await ws(alice, delegated, from, address);
  socket.resume();
  const closed = once(socket, 'close');
  server.revoke('one');
  await closed;
  assert.equal((await call('/', alice, { host: address })).status, 403);
  assert.equal((await call('/asset', bob, { cookie: resident.cookie })).status, 200);
});
