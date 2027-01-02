import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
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

async function fixture(t, adminSubject, adminId, whatsappFixtures, whatsappSubject, whatsappControl) {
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
          roam: '1.11.0', versions: { 'manolo.home': '2.0.1', 'manolo.usage': '0.1.2', 'manolo.kurowire': '0.16.1', 'manolo.assistant': '<script>private', private: '1.0.0' },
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
  const options = { origin, adminSubject, whatsappSubject, whatsappFixtures, whatsappControl, clientId: 'test', homes, jwks };
  const server = createGateway(options);
  const url = await listen(server);
  function call(path, jwt = alice, headers = {}, method = 'GET', data) {
    return new Promise((resolve, reject) => {
      const req = http.request(url, { path, method, headers: { host, [header]: jwt, ...headers } }, res => {
        let body = '';
        res.on('data', chunk => body += chunk);
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
      });
      req.on('upgrade', (_, socket) => { t.after(() => socket.destroy()); resolve(socket); });
      req.on('error', reject).end(data);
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
  for (const value of ['1 of 2 ready', 'Not ready', '1.11.0', 'manolo.home 2.0.1', 'manolo.usage 0.1.2', 'manolo.kurowire 0.16.1', 'Failed', 'Unavailable', 'HTTP 5xx errors</dt><dd>1']) assert.ok(body.includes(value), value);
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

const panel = '/__manolo/admin/whatsapp';
const account = '101@s.whatsapp.net', other = '102@s.whatsapp.net';
const peer = '201@s.whatsapp.net', group = '301@g.us';
const event = { chat: peer, sender: peer, id: 'm1', text: 'private text', fromMe: false };
async function whatsapp(t, policy = 'adult', db = new DatabaseSync(':memory:')) {
  const a = [], b = [], sent = [];
  const rig = await fixture(t, 'one', 'garden', {
    db,
    accounts: [account, other].map(account => ({ account, senders: [peer], send: msg => sent.push(msg) })),
    destinations: [
      { id: 'a', subject: 'one', policy: 'adult', provision: () => (msg, reply) => a.push({ ...msg, reply }) },
      { id: 'b', subject: 'two', policy, provision: () => (msg, reply) => b.push({ ...msg, reply }) },
    ],
  });
  const review = async () => JSON.parse((await rig.call(panel)).body);
  const change = async ({ account, chat, revision }, action, home, jwt = alice, from = origin) =>
    (await rig.call(panel, jwt, { origin: from, 'content-type': 'application/json' }, 'POST',
      JSON.stringify({ account, chat, revision, action, home, instructions: 'Stay on topic.' }))).status;
  return { ...rig, a, b, sent, review, change, receive: rig.server.whatsappReceiver(account) };
}

test('WhatsApp disabled by default; verified platform admin only, no owner or sender override', async t => {
  assert.equal((await (await fixture(t, 'one')).call(panel)).status, 404);
  const { call, review, change, receive, requests, server } = await whatsapp(t, 'child');
  assert.throws(() => server.whatsappReceiver('unknown'));
  for (const override of [{ fromMe: true }, { sender: other }, { chat: group + ' ' }, { chat: other }, { chat: 'status@broadcast' }]) {
    assert.equal(receive({ ...event, ...override }), false);
  }
  assert.equal(receive({ ...event, chat: group }), false);
  assert.equal((await call(panel, '')).status, 401);
  assert.equal((await call(panel, alice, { host: `garden.admin.${host}` })).status, 404);
  assert.equal((await call(panel, bob, { 'x-admin': 'one' })).status, 403);
  const { homes, routes } = await review();
  assert.deepEqual(homes, ['a']);
  const [row] = routes;
  assert.deepEqual(routes, [{ account, chat: group, kind: 'group', state: 'pending', home: null, revision: row.revision }]);
  assert.equal(await change(row, 'assign', 'a', bob), 403);
  assert.equal(await change(row, 'assign', 'a', alice, 'https://evil.test'), 403);
  for (const id of ['b', 'unknown', '*']) assert.equal(await change(row, 'assign', id), 400);
  assert.equal(await change({ ...row, account: other }, 'assign', 'a'), 409);
  assert.deepEqual((await review()).routes, routes);
  assert.deepEqual(requests, []);
});

test('WhatsApp conflicts, fresh conversation per assignment, stale and duplicate replies fail closed', async t => {
  const { a, b, sent, receive, review, change, server } = await whatsapp(t);
  const row = async () => (await review()).routes[0];
  assert.equal(receive(event), false);
  const pending = await row();
  assert.deepEqual((await Promise.all(['a', 'b'].map(id => change(pending, 'assign', id)))).sort(), [204, 409]);
  const first = await row();
  const [old, next, target] = first.home === 'a' ? [a, b, 'b'] : [b, a, 'a'];
  assert.equal(await change(first, 'assign', target), 409);
  assert.equal(receive(event), false);
  const second = { ...event, id: 'm2' };
  assert.equal(receive(second), true);
  assert.equal(receive(second), false);
  assert.equal(receive({ ...event, id: 'm3' }), true);
  await new Promise(setImmediate);
  assert.equal(old.length, 2);
  assert.equal(old[0].conversation, old[1].conversation);
  assert.equal(next.length, 0);
  assert.equal(await change(first, 'reassign', target), 204);
  assert.equal(await change(first, 'unpair', null), 409);
  assert.equal(old[0].reply('late'), false);
  assert.equal(receive(second), false);
  assert.equal(receive({ ...event, id: 'm4', text: 'fresh' }), true);
  await new Promise(setImmediate);
  assert.notEqual(next[0].conversation, old[0].conversation);
  assert.deepEqual(next.map(x => x.text), ['fresh']);
  assert.equal(next[0].reply('ok'), true);
  assert.equal(next[0].reply('duplicate'), false);
  assert.equal(await change(await row(), 'unpair', null), 204);
  assert.equal(receive({ ...event, id: 'm5' }), false);
  assert.equal(await change(await row(), 'assign', first.home), 204);
  assert.equal(old[1].reply('ABA'), false);
  assert.equal(receive({ ...event, id: 'm6' }), true);
  await new Promise(setImmediate);
  assert.notEqual(old[2].conversation, old[0].conversation);
  server.revoke(first.home === 'a' ? 'one' : 'two');
  assert.equal(old[2].reply('revoked'), false);
  assert.equal(receive({ ...event, id: 'm7' }), false);
  assert.deepEqual(sent, [{ account, chat: peer, inReplyTo: 'm4', text: 'ok' }]);
});

test('WhatsApp group, DM and second account never share history or reply targets', async t => {
  const { a, b, sent, review, change, receive, server } = await whatsapp(t);
  const second = server.whatsappReceiver(other);
  const message = { ...event, chat: group, mentioned: true };
  receive(event); receive(message); second(message);
  const { routes } = await review();
  assert.equal(routes.length, 3);
  for (const row of routes) assert.equal(await change(row, 'assign', row.account === account ? 'a' : 'b'), 204);

  assert.equal(receive({ ...message, id: 'unknown', sender: other }), false);
  for (const [feed, msg] of [[receive, event], [receive, message], [second, message]]) {
    assert.equal(feed({ ...msg, id: 'same' }), true);
  }
  await new Promise(setImmediate);
  assert.equal(new Set([...a, ...b].map(x => x.conversation)).size, 3);
  assert.equal(a[1].reply({ chat: peer, text: 'redirect' }), false);
  a[1].reply('one'); b[0].reply('two');
  assert.deepEqual(sent, ['one', 'two'].map((text, i) => ({ account: i ? other : account, chat: group, inReplyTo: 'same', text })));
});

test('WhatsApp retained ledger fences retries and blocks a newly restricted home', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const first = await whatsapp(t, 'adult', db);
  first.receive(event);
  assert.equal(await first.change((await first.review()).routes[0], 'assign', 'b'), 204);
  const second = await whatsapp(t, 'child', db);
  const [blocked] = (await second.review()).routes;
  assert.equal(blocked.state, 'blocked');
  assert.equal(second.receive({ ...event, id: 'm2' }), false);
  assert.equal(await second.change(blocked, 'reassign', 'a'), 204);
  assert.equal(second.receive(event), false);
  assert.equal(second.receive({ ...event, id: 'm2' }), false);
  assert.equal(second.receive({ ...event, id: 'm3' }), true);
  assert.equal(second.b.length, 0);
});

test('WhatsApp Web: one identity, metadata discovery on add, session instructions and exact final reply', async t => {
  const { whatsappHome } = await import('../assistant/whatsapp.ts');
  const { Workspace } = await import('@earendil-works/pi-roam/v1');
  const { SessionControl } = await import('@earendil-works/pi-roam/v1/sessions');
  const sent = [], created = [], inputs = [], instructions = [];
  const socket = { user: { id: '101:3@s.whatsapp.net' }, ev: new EventEmitter(),
    async sendMessage(chat, body) { sent.push({ chat, body }); return { key: { remoteJid: chat, fromMe: true, id: `out${sent.length}` } }; } };
  const root = {
    get(type, { workspace, session }) {
      if (type === Workspace) return {
        granted: new Set(['present', 'make']),
        info: { value: { private: true, present: true, parent: 'wa',
          kind: workspace === 'wa' ? 'pi.coding.project' : 'pi.sessions.session' } },
        makeWorkspace(args) { created.push(args); return { workspace: 'private-' + created.length }; },
        makeThing(args) { instructions.push({ workspace, ...args }); },
      };
      assert.equal(type, SessionControl);
      return {
        send(input) { inputs.push({ session, ...input }); },
        answer() { return { state: 'idle', answers: [
          { author: { kind: 'person' }, text: 'not for WhatsApp' },
          { author: inputs.at(-1).author, text: inputs.length === 2 ? '[NO_REPLY]' : 'answer' },
        ] }; },
      };
    },
  };
  const { call } = await fixture(t, 'one', 'garden', { socket, db: new DatabaseSync(':memory:'),
    accounts: [{ account, senders: [peer] }], destinations: [{ id: 'a', subject: 'one', policy: 'adult',
      provision: whatsappHome('wa', work => work(root), () => true) }] });
  const dashboard = await call('/__manolo/admin');
  assert.match(dashboard.body, /WhatsApp chats/);
  assert.match(dashboard.headers['content-security-policy'], /connect-src 'self'/);
  assert.equal((await call('/__manolo/admin', bob)).status, 403);
  const review = async () => JSON.parse((await call(panel)).body).routes;
  const emit = (chat, id, type = 'notify') => socket.ev.emit('messages.upsert', { type, messages: [
    { key: { remoteJid: chat, fromMe: false, participant: peer, id }, message: { extendedTextMessage: { text: 'untrusted', contextInfo: { mentionedJid: [account] } } } },
  ] });
  const membership = action => socket.ev.emit('group-participants.update', { id: group, action, participants: [{ id: account }] });
  emit(peer, 'history', 'append');
  assert.deepEqual(await review(), []);
  membership('add');
  socket.ev.emit('groups.upsert', [{ id: group, subject: 'private', participants: [{ phoneNumber: account }] }]);
  emit('888@lid', 'unknown'); emit(peer, 'first');
  const rows = await review();
  assert.equal(rows.length, 3);
  assert.doesNotMatch(JSON.stringify(rows), /untrusted|private/);
  assert.equal(created.length, 0);
  for (const chat of [group, peer]) {
    const row = rows.find(row => row.chat === chat);
    const assign = text => call(panel, alice, { origin, 'content-type': 'application/json' }, 'POST',
      JSON.stringify({ ...row, home: 'a', action: 'assign', instructions: text }));
    assert.equal((await assign(' ')).status, 400);
    assert.equal((await assign('Rules for ' + chat)).status, 204);
    assert.ok(instructions.at(-1).input.text.endsWith('Rules for ' + chat));
    assert.deepEqual(created.at(-1).input, { shared: false });
  }
  emit(group, 'g1'); emit(group, 'g2'); emit(group, 'g2');
  await new Promise(setImmediate);
  emit(peer, 'first'); emit(peer, 'next');
  await new Promise(setImmediate);
  assert.deepEqual(inputs.map(i => i.session), ['private-1', 'private-1', 'private-2']);
  assert.ok(inputs.every(i => i.author.kind === 'plugin' && i.conversation === '1'));
  assert.deepEqual(sent, [group, peer].map(chat => ({ chat, body: { text: 'answer' } })));
  membership('remove'); membership('add');
  assert.equal((await review()).find(row => row.chat === group).state, 'pending');
  socket.user.id = other;
  emit(peer, 'switched');
  await new Promise(setImmediate);
  assert.equal(inputs.length, 3);
  assert.equal(socket.ev.listenerCount('messages.upsert'), 0);
});

test('WhatsApp unpair during provisioning wins; setup failure blocks without replay or fallback', async t => {
  const started = Promise.withResolvers(), complete = Promise.withResolvers();
  const { call, server } = await fixture(t, 'one', 'garden', {
    db: new DatabaseSync(':memory:'), accounts: [{ account, senders: [peer], send: assert.fail }],
    destinations: [{ id: 'a', subject: 'one', policy: 'adult', provision: async () => {
      started.resolve(); await complete.promise; return assert.fail;
    } }, { id: 'b', subject: 'two', policy: 'adult', provision: () => { throw Error('private'); } }],
  });
  const receive = server.whatsappReceiver(account);
  const row = async () => JSON.parse((await call(panel)).body).routes[0];
  const post = async (action, home) => call(panel, alice, { origin, 'content-type': 'application/json' }, 'POST',
    JSON.stringify({ ...await row(), home, action, instructions: 'Be brief.' }));
  receive(event);
  const assigning = post('assign', 'a');
  await started.promise;
  assert.equal(receive({ ...event, id: 'during' }), false);
  assert.equal((await post('unpair', null)).status, 204);
  complete.resolve();
  assert.equal((await assigning).status, 409);
  assert.equal((await row()).state, 'pending');
  assert.equal((await post('assign', 'b')).status, 502);
  assert.equal((await row()).state, 'blocked');
  assert.equal(receive({ ...event, id: 'after' }), false);
});

async function pairingFixture(t) {
  const socket = { ev: new EventEmitter() };
  const { call, server } = await fixture(t, 'one', 'garden', { pairingSocket: socket, accounts: [{ account: "15550100000@s.whatsapp.net", senders: [peer] }],
    destinations: [], db: new DatabaseSync(':memory:') });
  const path = panel + '/pair';
  const pair = (jwt = alice, from = origin, data) => call(path, jwt, { origin: from, 'x-manolo-pair': '1' }, 'POST', data);
  const review = async () => JSON.parse((await call(panel)).body);
  const update = event => socket.ev.emit('connection.update', event);
  return { socket, call, server, path, pair, review, update };
}

test('WhatsApp device pairing requires deliberate admin POST, configured phone and confirmed login', async t => {
  const { socket, call, server, path, pair, review, update } = await pairingFixture(t);
  assert.equal(server.whatsappReceiver, undefined);
  assert.equal((await pair()).status, 409);
  const payload = 'synthetic-private-qr,' + 'abc+/123='.repeat(25);
  update({ qr: payload });
  const page = await call('/__manolo/admin');
  assert.match(page.body, /Pair device/);
  assert.match(page.body, /Scan this QR with the WhatsApp camera/);
  assert.doesNotMatch(page.body, /synthetic-private-qr/);
  assert.equal((await review()).device, 'ready');
  assert.equal((await call(path)).status, 405);
  assert.equal((await pair(bob)).status, 403);
  assert.equal((await pair('')).status, 401);
  assert.equal((await pair(alice, 'https://other.invalid')).status, 403);
  assert.equal((await call(path, alice, { origin }, 'POST')).status, 400);
  assert.equal((await pair(alice, origin, 'alternative-number')).status, 400);

  const response = await pair();
  assert.equal(response.status, 200);
  assert.equal(response.headers['cache-control'], 'no-store');
  const { rows, displayMs } = JSON.parse(response.body);
  assert.ok(displayMs > 0 && displayMs <= 60000);
  assert.equal(await scan(rows), payload);
  assert.equal(socket.ev.listenerCount('messages.upsert'), 0);
  assert.deepEqual(await review(), { device: 'ready', homes: [], routes: [] });
  update({ qr: 'second-synthetic-challenge' });
  const replacement = JSON.parse((await pair()).body);
  assert.ok(replacement.displayMs <= 20000);
  assert.equal(await scan(replacement.rows), 'second-synthetic-challenge');
  update({ isNewLogin: true });
  assert.equal((await review()).device, 'reconnecting');
  assert.equal((await pair()).status, 409);
  socket.user = { id: '15550100000:2@s.whatsapp.net' };
  update({ connection: 'open' });
  assert.deepEqual(await review(), { device: 'linked', homes: [], routes: [] });
  assert.equal(socket.ev.listenerCount('messages.upsert'), 1);
  assert.equal((await pair()).status, 409);
});

// Run the dashboard painter against a pixel buffer and decode with an independent reader.
async function scan(rows) {
  const { drawQR } = await import('./whatsapp-admin.mjs');
  const { default: jsQR } = await import('jsqr');
  let pixels;
  const canvas = { getContext() {
    pixels = new Uint8ClampedArray(this.width * this.height * 4);
    return { fillRect(x, y, w, h) {
      for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) {
        const offset = (j * canvas.width + i) * 4;
        pixels.fill(this.fillStyle === 'black' ? 0 : 255, offset, offset + 3);
        pixels[offset + 3] = 255;
      }
    } };
  } };
  drawQR(canvas, rows);
  return jsQR(pixels, canvas.width, canvas.height)?.data;
}

test('WhatsApp QR rejects expired challenges, wrong phone and revoked admin', async t => {
  const { socket, server, pair, update, review } = await pairingFixture(t);
  const clock = t.mock.method(Date, 'now', () => now);
  let now = new Date().getTime();
  update({ qr: 'synthetic' });
  update({ qr: 'replacement' });
  now += 21000;
  assert.equal((await pair()).status, 409);
  clock.mock.restore();
  update({ qr: 'fresh' });
  assert.equal((await pair()).status, 200);
  socket.user = { id: other };
  update({ connection: 'open' });
  assert.equal((await review()).device, 'offline');
  assert.equal(socket.ev.listenerCount('messages.upsert'), 0);
  server.revoke('one');
  assert.equal((await pair()).status, 403);
});

test('WhatsApp Web requires current group membership and an explicit account mention', async t => {
  const socket = { user: { id: account }, ev: new EventEmitter() };
  const received = [];
  const { call } = await fixture(t, 'one', 'garden', { socket, db: new DatabaseSync(':memory:'),
    accounts: [{ account, senders: [peer] }], destinations: [{ id: 'a', subject: 'one', policy: 'adult',
      provision: () => msg => received.push(msg.text) }] });
  const emit = (id, mentionedJid) => socket.ev.emit('messages.upsert', { type: 'notify', messages: [{
    key: { remoteJid: group, participant: peer, fromMe: false, id },
    message: { extendedTextMessage: { text: id, contextInfo: { mentionedJid } } },
  }] });
  const routes = async () => JSON.parse((await call(panel)).body).routes;
  emit('before', [account]);
  assert.deepEqual(await routes(), []);
  socket.ev.emit('group-participants.update', { id: group, participants: [{ id: account }], action: 'add' });
  assert.equal((await call(panel, alice, { origin, 'content-type': 'application/json' }, 'POST',
    JSON.stringify({ ...(await routes())[0], home: 'a', action: 'assign', instructions: 'Group' }))).status, 204);
  emit('before', [account]); emit('silent'); emit('wrong', [other]); emit('yes', [account]);
  await new Promise(setImmediate);
  assert.deepEqual(received, ['yes']);
});

test('WhatsApp uncertain socket send fences queued work and survives disk reopen without replay', async t => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const dir = mkdtempSync((await import('node:os')).tmpdir() + '/wa-test-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { whatsappRouter } = await import('./whatsapp.mjs');
  const attempts = [];
  function start() {
    const db = new DatabaseSync(dir + '/ledger');
    const socket = { user: { id: account }, ev: new EventEmitter(), async sendMessage(chat, { text }) {
      attempts.push(text);
      return { key: { remoteJid: attempts.length === 1 ? group : chat, fromMe: true, id: 'reply' } };
    } };
    const router = whatsappRouter({ db, socket, accounts: [{ account, senders: [peer] }],
      destinations: [{ id: 'a', subject: 'one', policy: 'adult', provision: () => (msg, reply) => reply(msg.text) }],
    }, () => true);
    const row = () => router.review().routes[0];
    return { row, emit: id => socket.ev.emit('messages.upsert', { type: 'notify', messages: [{
      key: { remoteJid: peer, fromMe: false, id }, message: { conversation: id } }] }),
      change: action => router.change({ ...row(), action, instructions: 'DM', home: action === 'unpair' ? null : 'a' }, () => true),
      close() { router.close(); db.close(); } };
  }
  const first = start();
  first.emit('discover');
  assert.equal(await first.change('assign'), 204);
  first.emit('uncertain'); first.emit('queued');
  await new Promise(setImmediate);
  assert.deepEqual(attempts, ['uncertain']);
  assert.equal(first.row().state, 'blocked');
  first.close();
  const next = start();
  assert.equal(next.row().uncertain, 1);
  assert.equal(next.row().state, 'blocked');
  assert.equal(await next.change('unpair'), 204);
  assert.equal(await next.change('assign'), 204);
  next.emit('uncertain'); next.emit('queued'); next.emit('fresh');
  await new Promise(setImmediate);
  assert.deepEqual(attempts, ['uncertain', 'fresh']);
  assert.equal(next.row().uncertain, 1);
  next.close();
});

test('WhatsApp burst is bounded per assignment; overflow is not replayed', async t => {
  const { receive, change, review, a } = await whatsapp(t);
  receive(event);
  assert.equal(await change((await review()).routes[0], 'assign', 'a'), 204);
  for (let i = 0; i < 17; i++) assert.equal(receive({ ...event, id: `burst${i}` }), i < 16);
  await new Promise(setImmediate);
  assert.equal(a.length, 16);
  assert.equal(receive({ ...event, id: 'burst16' }), false);
  assert.equal(receive({ ...event, id: 'after' }), true);
});

test('WhatsApp-only operator can pair only preapproved chats, never open another home or configure instructions', async t => {
  const provisioned = [];
  const { call, server, requests } = await fixture(t, 'two', undefined, {
    db: new DatabaseSync(':memory:'), accounts: [{ account, senders: [peer], send: () => true }],
    approvedRoutes: [{ account, chat: peer, home: 'a' }],
    destinations: ['a','b'].map((id, i) => ({ id, subject: i ? 'two' : 'one', policy: 'adult',
      provision: options => { provisioned.push(options); return () => {}; } })),
  }, 'one');
  const receive = server.whatsappReceiver(account);
  receive({ ...event, chat: peer, sender: peer });
  receive({ ...event, chat: group, sender: peer });
  const page = await call('/__manolo/whatsapp');
  assert.equal(page.status, 200);
  assert.match(page.body, /WhatsApp pairing/);
  assert.doesNotMatch(page.body, /Family assistants|Open as admin|HTTP requests/);
  assert.equal((await call('/__manolo/admin')).status, 403);
  assert.equal((await call(panel, bob)).status, 403);
  assert.equal((await call('/__manolo/whatsapp', bob)).status, 403);
  const { routes, homes } = JSON.parse((await call(panel)).body);
  assert.deepEqual(homes, []);
  assert.deepEqual(routes.map(r => [r.chat, r.allowed]), [[peer,'a']]);
  const change = patch => call(panel, alice, { origin, 'content-type': 'application/json' }, 'POST',
    JSON.stringify({ ...routes[0], action: 'assign', home: 'a', instructions: 'override', ...patch }));
  for (const patch of [{ home: 'b' }, { chat: group }, { action: 'reassign' }]) assert.equal((await change(patch)).status, 403);
  assert.equal((await change({})).status, 204);
  assert.equal(provisioned.length, 1);
  assert.notEqual(provisioned[0].instructions, 'override');
  const row = JSON.parse((await call(panel)).body).routes[0];
  assert.equal((await change({ revision: row.revision, action: 'unpair', home: null })).status, 204);
  assert.deepEqual(requests, []);
  server.revoke('one');
  assert.equal((await call(panel)).status, 403);
});

test('WhatsApp-only operator, not platform admin, can request a device challenge; revocation wins', async t => {
  const socket = { ev: new EventEmitter() };
  const { call, server } = await fixture(t, 'two', undefined, {
    db: new DatabaseSync(':memory:'), pairingSocket: socket, accounts: [{ account: `${10**6}@s.whatsapp.net`, senders: [] }], destinations: [],
  }, 'one');
  socket.ev.emit('connection.update', { qr: 'synthetic-only' });
  const post = jwt => call(panel + '/pair', jwt, { origin, 'x-manolo-pair': '1' }, 'POST');
  assert.equal((await post(bob)).status, 403);
  assert.equal((await post(alice)).status, 200);
  server.revoke('one');
  assert.equal((await post(alice)).status, 403);
});

test('remote pairing controls require the verified operator, deny overrides and never create home sessions', async t => {
  const calls = [];
  const handle = 'a'.repeat(64);
  const { call, requests } = await fixture(t, undefined, undefined, undefined, 'one', async event => {
    calls.push(event);
    if (event.op === 'review') return { approvals: [], device: 'offline' };
    if (event.op === 'qr') return { status: 409 };
    return { changed: true };
  });
  assert.equal((await call(panel, bob)).status, 403);
  assert.equal((await call(panel + '/pair', bob, { origin, 'x-manolo-pair': '1' }, 'POST')).status, 403);
  assert.equal((await call('/__manolo/admin')).status, 403);
  assert.equal((await call('/__manolo/whatsapp')).status, 200);
  const change = data => call(panel, alice, { origin, 'content-type': 'application/json' }, 'POST', JSON.stringify(data));
  assert.equal((await change({ action: 'pair', handle, home: 'other' })).status, 400);
  assert.equal((await call(panel)).status, 200);
  assert.equal((await change({ action: 'pair', handle })).status, 204);
  assert.equal((await call(panel + '/pair', alice, { origin, 'x-manolo-pair': '1' }, 'POST')).status, 409);
  assert.deepEqual(calls.map(c => c.op), ['review', 'change', 'qr']);
  assert.deepEqual(requests, []);
});
