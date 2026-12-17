import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ADMISSION_HEADER, OWNER_HEADER, createAdmission } from '../src/authority.mjs';
import { startInfinitaryWorker } from '../src/infinitary-worker.mjs';
import { COMPONENT, healthz } from '../src/protocol.mjs';
import { key } from '../src/relay-config.mjs';
import { VOICE_TURN_SOURCE } from '../src/speech.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const AGENT = 'private-agent';
const OWNER = 'alice';
const DM = 'telegram:101';
const BOT = '8001';
const TOKEN = 'w'.repeat(40);
const PASSWORD = 'p'.repeat(40);
const OTHER_PASSWORD = 'q'.repeat(40);
const creds = generateKeyPairSync('ed25519');
const publicKeys = { test: creds.publicKey.export({ format: 'jwk' }) };
const admission = createAdmission({ publicKeys, privateKey: creds.privateKey });
const browserSession = key('web-session', OWNER, AGENT);
const dmSession = key('telegram', BOT, '101', '101', AGENT);
const workerHeaders = owner => ({ authorization: `Bearer ${TOKEN}`, [OWNER_HEADER]: owner });
const basic = (user, password) => `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;

async function request(base, path, init) {
  const res = await fetch(`${base}${path}`, { ...init, signal: AbortSignal.timeout(6000) });
  const text = await res.text();
  const type = res.headers.get('content-type');
  return { status: res.status, body: type?.includes('application/json') ? JSON.parse(text) : text };
}

function put(base, { owner = OWNER, clientId = 'client', sessionId = browserSession, text = '  private text  ', extra,
  scope = key('web', owner, AGENT, clientId), signed = {}, headers = {}, path = `/v1/turns/${scope}`, raw } = {}) {
  const token = admission.mint({ turn: scope, owner, agent: AGENT, input: text, ...signed });
  return request(base, path, { method: 'PUT', headers: {
    ...workerHeaders(owner), 'content-type': 'application/json', [ADMISSION_HEADER]: token, ...headers,
  }, body: raw ?? JSON.stringify({ clientId, sessionId, text, ...extra }) });
}

test('closed worker API requires an exact signed scoped submission and active owner on every read', async t => {
  const identity = { agent: AGENT, profile: '/synthetic/profile', owner: OWNER, telegram: { bot: BOT, user: '101' } };
  const calls = [];
  const turns = {
    submit: entry => {
      calls.push(['submit', entry]);
      return { status: entry.clientId === 'busy-fixture' ? 'busy' : 'pending' };
    },
    status: (owner, clientId) => { calls.push(['status', owner, clientId]); },
    history: owner => { calls.push(['history', owner]); return []; },
    close: () => { calls.push(['close']); },
  };
  const options = { identity, token: TOKEN, publicKeys, turns, owners: [OWNER, DM] };
  for (const invalid of [
    { owners: ['bob'] }, { owners: [OWNER, OWNER] }, { owners: ['101'] }, { token: 'short' },
    { token: 'x'.repeat(257) }, { publicKeys: {} },
    { publicKeys: { test: creds.privateKey.export({ format: 'jwk' }) } }, { port: -1 },
    { identity: { ...identity, profile: 'relative' } }, { identity: { ...identity, agent: 'device:wrong' } },
    { identity: { ...identity, telegram: { bot: '08001', user: '101' } } },
    { identity: { ...identity, telegram: { user: '101' } } },
  ]) await assert.rejects(startInfinitaryWorker({ ...options, ...invalid }));
  const worker = await startInfinitaryWorker(options);
  t.after(() => worker.close());
  const { url } = worker;
  assert.match(url, /^http:\/\/127\.0\.0\.1:[1-9]\d*$/);
  assert.deepEqual(await request(url, '/healthz'), { status: 200, body: healthz(COMPONENT.worker) });

  const refused = [
    [401, { headers: { authorization: 'Bearer wrong' } }],
    [403, { owner: 'bob' }],
    [403, { owner: '101' }],
    [403, { headers: { [OWNER_HEADER]: '' } }],
    [403, { headers: { [ADMISSION_HEADER]: '' } }],
    [403, { headers: { [ADMISSION_HEADER]: 'bogus' } }],
    [403, { signed: { input: 'private text' } }], // exact original whitespace is signed
    [403, { signed: { owner: DM } }],
    [403, { signed: { agent: 'another-agent' } }],
    [403, { signed: { turn: 'another-turn' } }],
    [403, { scope: 'client' }], // a valid signature does not enable legacy unscoped PUT
    [403, { sessionId: dmSession }],
    [403, { owner: DM, sessionId: key('telegram', '9001', '101', '101', AGENT) }],
    [403, { owner: DM, sessionId: key('telegram', BOT, '101', '102', AGENT) }],
    [403, { owner: DM, sessionId: browserSession }],
    [403, { owner: DM, sessionId: key('telegram-room', BOT, '-10042', AGENT) }],
    [409, { clientId: `inbox-answer-${'a'.repeat(64)}` }],
    [400, { raw: JSON.stringify({ sessionId: browserSession, text: 'private text' }) }],
    [400, { raw: Buffer.from([0xff]) }],
    [415, { headers: { 'content-type': 'text/plain' } }],
    [400, { headers: { 'x-manolo-approval': 'not-consent' } }],
    ...Object.entries({ room: {}, images: [], documents: [], continuation: true, evidence: true, runtimes: [],
      workSessions: false, owner: OWNER, agent: AGENT, approval: 'no', taskId: 'not-authorized' }).map(([field, value]) =>
      [400, { extra: { [field]: value } }]),
    ...['', ' \t\n ', '\ud800', 'text\u0000more', 'text\x1b[3m', ' \t/run', '\u200b/run', 'hidden [Manolo:id]', 'x'.repeat(4001),
      `${VOICE_TURN_SOURCE}transcription`, '[Continuity reference (synthetic)]\n\ntext'].map(text => [400, { text }]),
  ];
  for (const [status, attack] of refused) assert.equal((await put(url, attack)).status, status, JSON.stringify(attack));
  for (const path of ['/v1/turns/client?evidence=1', '/v1/turns/client?x=1', '/v1/conversations?owner=alice', '/v1/turns/client/live',
    '/v1/tasks', '/v1/inbox', '/v1/sessions', '/v1/turns/%63lient', '/v1/conversations/', '/v1/turns/client/scope']) {
    assert.equal((await request(url, path, { headers: workerHeaders(OWNER) })).status, 404, path);
  }
  for (const path of ['/v1/turns/client', '/v1/conversations']) {
    assert.equal((await request(url, path, { headers: { [OWNER_HEADER]: OWNER } })).status, 401);
    assert.equal((await request(url, path, { headers: workerHeaders('bob') })).status, 403);
  }
  assert.deepEqual(calls, [], 'refusals never reach the ledger');

  assert.deepEqual(await put(url), { status: 200, body: { status: 'pending' } });
  assert.deepEqual(await put(url, { owner: DM, sessionId: dmSession }), { status: 200, body: { status: 'pending' } });
  assert.deepEqual(await put(url, { clientId: 'busy-fixture' }), { status: 429, body: { error: 'worker busy' } });
  assert.equal((await request(url, '/v1/turns/client', { headers: workerHeaders(OWNER) })).status, 404);
  assert.deepEqual(await request(url, '/v1/conversations', { headers: workerHeaders(DM) }), { status: 200, body: { turns: [] } });
  assert.deepEqual(calls, [
    ['submit', { owner: OWNER, clientId: 'client', sessionId: browserSession, text: '  private text  ' }],
    ['submit', { owner: DM, clientId: 'client', sessionId: dmSession, text: '  private text  ' }],
    ['submit', { owner: OWNER, clientId: 'busy-fixture', sessionId: browserSession, text: '  private text  ' }],
    ['status', OWNER, 'client'], ['history', DM],
  ]);
  await worker.close();
  calls.length = 0;
  const restricted = await startInfinitaryWorker({ ...options, owners: [DM] });
  t.after(() => restricted.close());
  assert.equal((await put(restricted.url)).status, 403);
  assert.equal((await request(restricted.url, '/v1/turns/client', { headers: workerHeaders(OWNER) })).status, 403);
  assert.equal((await request(restricted.url, '/v1/conversations', { headers: workerHeaders(OWNER) })).status, 403);
  assert.deepEqual(calls, [], 'closing HTTP does not close turns; withdrawn grants cannot perform any operation');
});

function launch(t, file, env) {
  const child = spawn(process.execPath, [`src/${file}.mjs`], { cwd: ROOT,
    env: { PATH: '/usr/bin:/bin', TMPDIR: tmpdir(), NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE,
      NODE_NO_WARNINGS: '1', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { log += chunk; });
  const exited = once(child, 'close');
  t.after(async () => { child.kill('SIGKILL'); await exited; });
  return {
    async url(prefix) {
      const port = await until(() => {
        assert.equal(child.exitCode, null, log);
        return log.match(new RegExp(`^${prefix} listening on 127\\.0\\.0\\.1:(\\d+)$`, 'm'))?.[1];
      });
      return `http://127.0.0.1:${port}`;
    },
    log: () => log,
    exited,
    async stop() { child.kill('SIGTERM'); assert.deepEqual(await exited, [0, null], log); },
  };
}

async function until(check) {
  const deadline = Date.now() + 7000;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(50);
  }
  assert.fail('timed out waiting for isolated worker evidence');
}

async function syntheticHome(t) {
  const root = await mkdtemp(join(tmpdir(), 'manolo-infinitary-worker-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const profile = join(root, 'disposable-profile');
  const state = join(root, 'private-worker-state');
  const binary = join(root, 'synthetic-axi');
  await mkdir(profile, { mode: 0o700 });
  const profileAlias = join(root, 'profile-alias');
  await symlink(profile, profileAlias);
  await writeFile(binary, `#!${process.execPath}
const fs = require('node:fs');
const assert = require('node:assert/strict');
const path = require('node:path');
const profile = process.env.INFINITARY_DATA;
assert.equal(profile, ${JSON.stringify(profile)});
assert.equal(process.cwd(), ${JSON.stringify(state)});
for (const name of ['MANOLO_AGENT_TOKEN', 'INFINITARY_AXI_KEY', 'FM3000_AXI_KEY']) assert.equal(process.env[name], undefined);
const [operation, channel, ...args] = process.argv.slice(2);
assert.equal(operation, 'api');
assert.equal(args.pop(), '--json');
fs.appendFileSync(path.join(profile, 'synthetic-axi-calls'), channel + '\\n');
let value;
const sends = path.join(profile, 'synthetic-sends.ndjson');
const listed = () => fs.existsSync(sends) ? fs.readFileSync(sends, 'utf8').trim().split('\\n').map(JSON.parse) : [];
if (channel === 'inf:app:healthcheck') {
  assert.deepEqual(args, []);
  value = {ok: true, platform: 'linux', version: '0.8.20-alpha.208', protocolVersion: fs.existsSync(path.join(profile, 'wrong-wire')) ? '15.0.0' : '16.0.0'};
} else if (channel === 'inf:converse') {
  assert.equal(args.length, 2);
  assert.equal(args[0], '--input');
  const [message, ...extra] = JSON.parse(fs.readFileSync(args[1], 'utf8'));
  assert.deepEqual(extra, []);
  assert.match(message, /\\n\\n\\[manolo:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\\]$/);
  fs.appendFileSync(sends, JSON.stringify(message) + '\\n');
  value = {ok: true};
} else if (channel === 'inf:conversation:thread') {
  assert.deepEqual(args.map(JSON.parse), [{limit: 30}]);
  const evidence = path.join(profile, 'complete-through');
  const completed = fs.existsSync(evidence) ? Number(fs.readFileSync(evidence, 'utf8')) : 0;
  value = {more: false, rounds: listed().map((you, i) => ({
    kind: 'message', id: 'round-' + i, at: i + 1, you, through: 'command',
    reply: i >= completed ? null : i === 0
      ? {eligibility: 'completed', text: 'short fallback', words: 'reply: browser synthetic input\\nkept line break'}
      : {eligibility: 'completed', text: 'reply: ' + you.split('\\n\\n')[0]},
  })).reverse()};
} else throw new Error('Unsupported synthetic command');
console.log(JSON.stringify({channel, value}));
`, { mode: 0o700 });
  return { root, profile, state, binary, env: {
    MANOLO_AGENT_ID: AGENT, MANOLO_AGENT_TOKEN: TOKEN, MANOLO_ADMISSION_PUBLIC_KEYS: JSON.stringify(publicKeys),
    MANOLO_INFINITARY_OWNER: OWNER, MANOLO_TELEGRAM_BOT_ID: BOT, MANOLO_INFINITARY_TELEGRAM_USER: '101',
    MANOLO_OWNERS: `${OWNER},${DM}`, MANOLO_DATA_DIR: state, INFINITARY_DATA: profileAlias, INFINITARY_AXI: binary, PORT: '0',
  }, async calls() {
    try { return (await readFile(join(profile, 'synthetic-axi-calls'), 'utf8')).trim().split('\n'); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  }, async sends() {
    try { return (await readFile(join(profile, 'synthetic-sends.ndjson'), 'utf8')).trim().split('\n').map(JSON.parse); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  } };
}

async function fakeTelegram(t) {
  const sent = [];
  const updates = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const call = req.url.split('/').at(-1);
    const result = call === 'getUpdates' ? updates.filter(row => row.update_id >= data.offset)
      : call === 'sendMessage' ? (sent.push(data), { message_id: 50 + sent.length }) : true;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, result }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return { url: `http://127.0.0.1:${server.address().port}`, sent, push(updateId, user, chat, type, text) {
    updates.push({ update_id: updateId, message: { message_id: updateId, from: { id: user, is_bot: false }, chat: { id: chat, type }, text } });
  } };
}

test('real relay advertises the exact Infinitary owner only and rejects contradictory opt-in settings', { timeout: 15_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'manolo-infinitary-relay-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, 'relay.json');
  const url = 'http://127.0.0.1:1';
  await writeFile(config, JSON.stringify({
    agents: {
      [AGENT]: { url, tokenEnv: 'TEST_WORKER_TOKEN' },
      pi: { url, tokenEnv: 'TEST_PI_TOKEN' },
      unowned: { url, tokenEnv: 'TEST_UNOWNED_TOKEN' },
    },
    owners: { [OWNER]: { agent: AGENT, passwordEnv: 'TEST_PASSWORD' }, bob: { agent: 'pi', passwordEnv: 'TEST_OTHER_PASSWORD' } },
    routes: [], inbox: [],
  }));
  const env = {
    MANOLO_RELAY_CONFIG: config, PORT: '0', MANOLO_INTERNAL_PORT: '0',
    MANOLO_ADMISSION_KID: 'test', MANOLO_ADMISSION_PRIVATE_KEY: JSON.stringify(creds.privateKey.export({ format: 'jwk' })),
    TEST_WORKER_TOKEN: TOKEN, TEST_PI_TOKEN: 'b'.repeat(40), TEST_UNOWNED_TOKEN: 'u'.repeat(40),
    TEST_PASSWORD: PASSWORD, TEST_OTHER_PASSWORD: OTHER_PASSWORD,
  };
  const ownerHeaders = { authorization: basic(OWNER, PASSWORD) };
  const piHeaders = { authorization: basic('bob', OTHER_PASSWORD) };
  const ownerSession = { user: OWNER, agent: AGENT, via: 'basic', browser: false };
  const piSession = { user: 'bob', agent: 'pi', via: 'basic', browser: false };
  const defaultRelay = launch(t, 'relay', { ...env, MANOLO_DATA_DIR: join(root, 'default') });
  const defaultUrl = await defaultRelay.url('web');
  assert.deepEqual(await request(defaultUrl, '/api/session?workspace=infinitary', { headers: ownerHeaders }),
    { status: 200, body: ownerSession }, 'query cannot opt in and the default session contract is unchanged');
  await defaultRelay.stop();

  const optIn = { ...env, MANOLO_INFINITARY_AGENT: AGENT };
  const enabled = launch(t, 'relay', { ...optIn, MANOLO_DATA_DIR: join(root, 'enabled'),
    MANOLO_WORK_SESSION_AGENT: 'pi', MANOLO_BROWSER_URLS: JSON.stringify({ unowned: url }) });
  const enabledUrl = await enabled.url('web');
  assert.deepEqual(await request(enabledUrl, '/api/session', { headers: ownerHeaders }),
    { status: 200, body: { ...ownerSession, workspace: 'infinitary' } });
  assert.deepEqual(await request(enabledUrl, `/api/session?agent=${AGENT}&workspace=infinitary`, { headers: piHeaders }),
    { status: 200, body: piSession });
  for (const headers of [{}, { [OWNER_HEADER]: OWNER }, { authorization: `Bearer ${TOKEN}` },
    { authorization: basic(OWNER, OTHER_PASSWORD) }]) {
    assert.deepEqual(await request(enabledUrl, '/api/session', { headers }),
      { status: 401, body: { error: 'Sign in as an owner' } });
  }
  assert.deepEqual(await request(enabledUrl, '/api/session', { method: 'POST', headers: { ...ownerHeaders, 'x-manolo-request': '1' } }),
    { status: 404, body: { error: 'Request rejected' } });
  await enabled.stop();

  const invalid = [
    { MANOLO_INFINITARY_AGENT: '' }, { MANOLO_INFINITARY_AGENT: ` ${AGENT}` }, { MANOLO_INFINITARY_AGENT: AGENT.toUpperCase() },
    { MANOLO_INFINITARY_AGENT: 'unknown' }, { MANOLO_INFINITARY_AGENT: 'unowned' },
    { MANOLO_RUNTIME_AGENT: AGENT }, { MANOLO_WORK_SESSION_AGENT: `pi, ${AGENT}` },
    { MANOLO_BROWSER_URLS: JSON.stringify({ [AGENT]: url }) },
  ];
  for (const [index, overrides] of invalid.entries()) {
    const relay = launch(t, 'relay', { ...optIn, ...overrides, MANOLO_DATA_DIR: join(root, `invalid-${index}`) });
    assert.deepEqual(await Promise.race([relay.exited, relay.url('web')]), [1, null], JSON.stringify(overrides));
    assert.match(relay.log(), /Error: MANOLO_INFINITARY_AGENT /);
    assert.doesNotMatch(relay.log(), /listening on/);
    await assert.rejects(stat(join(root, `invalid-${index}`)), { code: 'ENOENT' });
  }
});

test('real mixed relay binds private chat requests to the signed-in cookie owner', { timeout: 15_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'manolo-private-chat-identity-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const header = 'x-manolo-private-chat';
  const deliveries = [];
  const downstream = createServer(async (req, res) => {
    for await (const _ of req) { /* drain the synthetic payload */ }
    if (req.url !== '/healthz') deliveries.push([req.method, req.url, req.headers[OWNER_HEADER], req.headers[header]]);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(req.url === '/healthz' ? healthz(COMPONENT.worker)
      : req.url === '/v1/conversations' ? { turns: [] } : { status: 'pending' }));
  });
  downstream.listen(0, '127.0.0.1');
  await once(downstream, 'listening');
  t.after(() => new Promise(resolve => { downstream.close(resolve); downstream.closeAllConnections(); }));
  const url = `http://127.0.0.1:${downstream.address().port}`;
  const config = join(root, 'relay.json');
  await writeFile(config, JSON.stringify({
    agents: { [AGENT]: { url, tokenEnv: 'TEST_WORKER_TOKEN' }, pi: { url, tokenEnv: 'TEST_PI_TOKEN' } },
    owners: { [OWNER]: { agent: AGENT, passwordEnv: 'TEST_PASSWORD' }, bob: { agent: 'pi', passwordEnv: 'TEST_OTHER_PASSWORD' } },
    routes: [], inbox: [],
  }));
  const env = {
    MANOLO_RELAY_CONFIG: config, PORT: '0', MANOLO_INTERNAL_PORT: '0', MANOLO_COOKIE_SECURE: '0',
    MANOLO_ADMISSION_KID: 'test', MANOLO_ADMISSION_PRIVATE_KEY: JSON.stringify(creds.privateKey.export({ format: 'jwk' })),
    TEST_WORKER_TOKEN: TOKEN, TEST_PI_TOKEN: 'b'.repeat(40), TEST_PASSWORD: PASSWORD, TEST_OTHER_PASSWORD: OTHER_PASSWORD,
  };
  const mixed = launch(t, 'relay', { ...env, MANOLO_DATA_DIR: join(root, 'mixed'), MANOLO_INFINITARY_AGENT: AGENT });
  const relayUrl = await mixed.url('web');
  // Both tabs share this cookie; only the private tab retains Alice's original session identity.
  let cookie;
  async function signIn(base, username, password) {
    const login = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(6000),
      headers: cookie ? { cookie } : {}, body: new URLSearchParams({ username, password }) });
    assert.equal(login.status, 303);
    cookie = login.headers.get('set-cookie').split(';')[0];
    await login.text();
  }
  const get = (path, headers = {}, base = relayUrl) => request(base, path, { headers: { cookie, ...headers } });
  const post = (id, headers = {}) => request(relayUrl, '/api/turns', { method: 'POST', headers: {
    cookie, 'content-type': 'application/json', 'x-manolo-request': '1', ...headers,
  }, body: JSON.stringify({ id, text: 'synthetic input' }) });
  const logout = headers => fetch(`${relayUrl}/logout`, { method: 'POST', headers: {
    cookie, 'x-manolo-request': '1', ...headers,
  }, signal: AbortSignal.timeout(6000) });
  const denied = { status: 401, body: { error: 'Sign in as an owner' } };

  await signIn(relayUrl, OWNER, PASSWORD);
  const aliceCookie = cookie;
  const alice = (await get('/api/session')).body;
  assert.deepEqual(alice, { user: OWNER, agent: AGENT, via: 'cookie', browser: false, workspace: 'infinitary' });
  const exact = { [header]: JSON.stringify([alice.user, alice.agent]) };
  assert.deepEqual(await get('/api/turns', { ...exact, cookie: '' }), denied, 'header is not a credential');
  assert.deepEqual(await get('/api/turns', exact), { status: 200, body: { turns: [] } });
  assert.deepEqual(await get('/api/turns/exact', exact), { status: 200, body: { status: 'pending' } });
  assert.deepEqual(await post('exact', exact), { status: 200, body: { status: 'pending', activity: 'queued' } });
  assert.deepEqual(deliveries.splice(0), [
    ['GET', '/v1/conversations', OWNER, undefined], ['GET', '/v1/turns/exact', OWNER, undefined],
    ['PUT', `/v1/turns/${key('web', OWNER, AGENT, 'exact')}`, OWNER, undefined],
  ], 'only relay-established identity is forwarded');

  await signIn(relayUrl, 'bob', OTHER_PASSWORD);
  const bobCookie = cookie;
  assert.notEqual(bobCookie, aliceCookie);
  const bob = { user: 'bob', agent: 'pi', via: 'cookie', browser: false };
  assert.deepEqual(await get('/api/session'), { status: 200, body: bob });
  assert.deepEqual(await get('/api/turns', exact), denied, 'stale Alice tab cannot read the new owner’s history');
  assert.deepEqual(await get('/api/turns/exact', exact), denied);
  assert.deepEqual(await post('stale', exact), denied);
  const staleLogout = await logout(exact);
  assert.equal(staleLogout.status, 401);
  assert.equal(staleLogout.headers.get('set-cookie'), null);
  assert.deepEqual(await staleLogout.json(), denied.body);
  assert.deepEqual(await get('/api/session'), { status: 200, body: bob }, 'stale logout cannot revoke Bob');
  assert.deepEqual(await get('/api/turns', { [header]: JSON.stringify([bob.user, bob.agent]) }), denied,
    'an exact identity does not opt a Pi workspace in');
  assert.deepEqual(deliveries, [], 'refused reads and sends never reach either worker');
  assert.deepEqual(await get('/api/turns'), { status: 200, body: { turns: [] } });
  assert.deepEqual(await post('normal'), { status: 200, body: { status: 'pending', activity: 'queued' } });
  assert.deepEqual(deliveries.splice(0), [
    ['GET', '/v1/conversations', 'bob', undefined], ['PUT', `/v1/turns/${key('web', 'bob', 'pi', 'normal')}`, 'bob', undefined],
  ]);

  cookie = aliceCookie;
  for (const mismatch of ['', JSON.stringify(['bob', alice.agent]), JSON.stringify([alice.user, 'pi']),
    `["${alice.user}", "${alice.agent}"]`]) {
    assert.deepEqual(await get('/api/turns', { [header]: mismatch }), denied, 'header must match byte for byte');
  }
  assert.deepEqual(deliveries, []);
  const exactLogout = await logout(exact);
  assert.equal(exactLogout.status, 200);
  assert.deepEqual(await exactLogout.json(), { ok: true });
  assert.deepEqual(await get('/api/session'), denied, 'exact logout revokes the authenticated cookie');
  assert.deepEqual(await get('/api/session', { cookie: bobCookie }), { status: 200, body: bob });
  await mixed.stop();

  const optOut = launch(t, 'relay', { ...env, MANOLO_DATA_DIR: join(root, 'opt-out') });
  const optOutUrl = await optOut.url('web');
  cookie = undefined;
  await signIn(optOutUrl, OWNER, PASSWORD);
  assert.deepEqual(await get('/api/turns', exact, optOutUrl), denied, 'matching identity cannot enable Private chat on an opt-out relay');
  assert.deepEqual(deliveries, []);
  await optOut.stop();

  const proxy = launch(t, 'relay', { ...env, MANOLO_DATA_DIR: join(root, 'proxy'), MANOLO_PROXY_AUTH_HEADER: header });
  assert.deepEqual(await proxy.exited, [1, null]);
  assert.match(proxy.log(), /MANOLO_PROXY_AUTH_HEADER cannot use the Private chat precondition/);
});

test('real relay serializes overlapping web and linked DM turns across worker restart', { timeout: 25_000 }, async t => {
  const home = await syntheticHome(t);
  const worker = launch(t, 'infinitary-worker', home.env);
  const workerUrl = await worker.url('infinitary worker');
  assert.deepEqual(await home.calls(), ['inf:app:healthcheck'], 'openAxi alone checks startup health');
  assert.equal((await stat(home.state)).mode & 0o777, 0o700);
  const telegram = await fakeTelegram(t);
  const config = join(home.root, 'relay.json');
  await writeFile(config, JSON.stringify({
    agents: { [AGENT]: { url: workerUrl, tokenEnv: 'TEST_WORKER_TOKEN' } },
    owners: { [OWNER]: { agent: AGENT, passwordEnv: 'TEST_PASSWORD' } },
    routes: [{ transport: 'telegram', userId: '101', chatId: '101', agent: AGENT }], inbox: [],
  }));
  const relay = launch(t, 'relay', {
    MANOLO_RELAY_CONFIG: config, MANOLO_DATA_DIR: join(home.root, 'relay-state'), PORT: '0', MANOLO_INTERNAL_PORT: '0',
    MANOLO_ADMISSION_KID: 'test', MANOLO_ADMISSION_PRIVATE_KEY: JSON.stringify(creds.privateKey.export({ format: 'jwk' })),
    TEST_WORKER_TOKEN: TOKEN, TEST_PASSWORD: PASSWORD,
    MANOLO_INFINITARY_AGENT: AGENT, MANOLO_COOKIE_SECURE: '0',
    MANOLO_TELEGRAM_TOKEN: `${BOT}:synthetic`, MANOLO_TELEGRAM_BASE_URL: telegram.url,
  });
  const relayUrl = await relay.url('web');
  const login = await fetch(`${relayUrl}/login`, { method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(6000),
    body: new URLSearchParams({ username: OWNER, password: PASSWORD }) });
  assert.equal(login.status, 303);
  const auth = { cookie: login.headers.get('set-cookie').split(';')[0] };
  await login.text();
  assert.deepEqual(await request(relayUrl, '/api/session', { headers: auth }),
    { status: 200, body: { user: OWNER, agent: AGENT, via: 'cookie', browser: false, workspace: 'infinitary' } });
  assert.deepEqual(await home.calls(), ['inf:app:healthcheck'], 'session advertisement does not probe the worker');
  const post = (id, text, auth) => request(relayUrl, '/api/turns', { method: 'POST', headers: {
    'content-type': 'application/json', 'x-manolo-request': '1', ...auth,
  }, body: JSON.stringify({ id, text }) });
  const read = path => request(relayUrl, path, { headers: auth });
  assert.equal((await post('bad', 'asserted only', { [OWNER_HEADER]: OWNER })).status, 401);
  assert.equal((await post('bad', 'another browser owner', { authorization: basic('bob', OTHER_PASSWORD), [OWNER_HEADER]: OWNER })).status, 401);
  assert.equal((await post('bad', '  /stop', auth)).status, 400);
  assert.deepEqual(await home.sends(), []);

  const original = '  browser synthetic input  ';
  assert.deepEqual(await post('browser-id', original, auth), { status: 200, body: { status: 'pending', activity: 'queued' } });
  await until(async () => (await home.sends()).length === 1);
  assert.deepEqual(await read('/api/turns/browser-id'), { status: 200, body: { status: 'pending' } }, 'ACK is not completion');
  assert.deepEqual(await post('browser-id', original, auth), { status: 200, body: { status: 'pending', activity: 'queued' } });
  assert.equal((await post('browser-id', original.trim(), auth)).status, 409);
  assert.equal((await read('/api/turns/browser-id?evidence=1')).status, 404);

  const completeThrough = join(home.profile, 'complete-through');
  const browserReply = 'reply: browser synthetic input\nkept line break';
  const dmId = key(dmSession, 3);
  // Exact stock evidence exists, but an overlapping submission cannot settle the original owner's row.
  await writeFile(completeThrough, '1');
  const callsBeforeOverlap = await home.calls();
  assert.equal((await post('never-reserved', 'overlap from web', auth)).status, 429);
  assert.equal((await read('/api/turns/never-reserved')).status, 404);
  telegram.push(1, 202, 202, 'private', 'wrong DM');
  telegram.push(2, 101, -10042, 'supergroup', 'wrong room');
  telegram.push(3, 101, 101, 'private', 'DM synthetic input');
  const relayDB = new DatabaseSync(join(home.root, 'relay-state', 'relay.sqlite'), { readOnly: true });
  try {
    const job = relayDB.prepare('SELECT state, attempts FROM telegram_jobs WHERE turn_id = ?');
    await until(() => job.get(dmId)?.attempts > 0);
    assert.equal(job.get(dmId).state, 'submit', '429 retained the DM job for pre-admission retry');
  } finally { relayDB.close(); }
  assert.equal((await request(workerUrl, `/v1/turns/${dmId}`, { headers: workerHeaders(DM) })).status, 404);
  assert.deepEqual(await home.calls(), callsBeforeOverlap, 'refused keys do not send or reconcile the original');
  assert.deepEqual(telegram.sent, []);

  await worker.stop();
  const recovery = launch(t, 'infinitary-worker', { ...home.env, PORT: new URL(workerUrl).port });
  assert.equal(await recovery.url('infinitary worker'), workerUrl);
  assert.deepEqual(await post('browser-id', original, auth), { status: 200, body: { status: 'pending', activity: 'queued' } });
  assert.equal((await post('never-reserved', 'overlap from web', auth)).status, 429, 'pending fence survived worker restart');
  assert.equal((await home.sends()).length, 1, 'restart and identical admission do not resubmit');

  const wrongWirePath = join(home.profile, 'wrong-wire');
  await writeFile(wrongWirePath, 'yes');
  const callsBeforeSkew = (await home.calls()).length;
  assert.deepEqual(await read('/api/turns/browser-id'), { status: 200, body: { status: 'pending' } });
  assert.deepEqual((await home.calls()).slice(callsBeforeSkew), ['inf:app:healthcheck'], 'skew refuses the evidence read');
  await rm(wrongWirePath);
  const browser = await read('/api/turns/browser-id');
  assert.equal(browser.status, 200);
  assert.equal(browser.body.status, 'done');
  assert.equal(browser.body.text, browserReply);

  await until(async () => (await home.sends()).length === 2);
  assert.deepEqual((await home.sends()).map(message => message.split('\n\n')[0]), ['browser synthetic input', 'DM synthetic input']);
  assert.deepEqual(telegram.sent, [], 'DM is not delivered before its own completed evidence');
  await writeFile(completeThrough, '2');
  await until(() => telegram.sent.length > 0);
  assert.deepEqual(telegram.sent.map(msg => [msg.chat_id, msg.text]), [['101', 'reply: DM synthetic input']]);
  assert.equal((await read(`/api/turns/${dmId}`)).status, 404);
  assert.equal((await request(workerUrl, '/v1/turns/browser-id', { headers: workerHeaders(DM) })).status, 404);
  const history = (await read('/api/turns')).body.turns;
  assert.deepEqual(history.map(({ id, text, status, reply }) => ({ id, text, status, reply })), [
    { id: 'browser-id', text: original, status: 'done', reply: browserReply },
  ]);
  const dmHistory = await request(workerUrl, '/v1/conversations', { headers: workerHeaders(DM) });
  assert.deepEqual(dmHistory.body.turns.map(({ id, reply }) => [id, reply]), [[dmId, 'reply: DM synthetic input']]);
  assert.deepEqual(await request(relayUrl, '/logout', { method: 'POST', headers: { ...auth, 'x-manolo-request': '1' } }),
    { status: 200, body: { ok: true } });
  for (const path of ['/api/session', '/api/turns', '/api/turns/browser-id']) {
    assert.deepEqual(await read(path), { status: 401, body: { error: 'Sign in as an owner' } });
  }
  assert.equal((await post('after-logout', 'synthetic input after logout', auth)).status, 401);
  await relay.stop();
  await recovery.stop();
  assert.doesNotMatch(worker.log() + recovery.log() + relay.log(), /synthetic input|\[manolo:|private-worker-state|disposable-profile/);

  const restarted = launch(t, 'infinitary-worker', { ...home.env, MANOLO_OWNERS: DM });
  const restartedUrl = await restarted.url('infinitary worker');
  assert.equal((await request(restartedUrl, '/v1/turns/browser-id', { headers: workerHeaders(OWNER) })).status, 403);
  assert.equal((await request(restartedUrl, '/v1/conversations', { headers: workerHeaders(OWNER) })).status, 403);
  assert.equal((await put(restartedUrl, { clientId: 'browser-id', text: original })).status, 403);
  assert.deepEqual(await request(restartedUrl, `/v1/turns/${dmId}`, { headers: workerHeaders(DM) }),
    { status: 200, body: { status: 'done', text: 'reply: DM synthetic input' } });
  assert.equal((await put(restartedUrl, { owner: DM, clientId: dmId, sessionId: dmSession, text: 'DM synthetic input' })).body.status, 'done');
  await restarted.stop();
  assert.equal((await home.sends()).length, 2, 'restart and repeat admission did not send a third message');

  const wrongBinding = launch(t, 'infinitary-worker', { ...home.env, MANOLO_INFINITARY_OWNER: 'bob', MANOLO_OWNERS: 'bob' });
  assert.deepEqual(await wrongBinding.exited, [1, null]);
  assert.equal(wrongBinding.log(), 'Infinitary worker startup failed\n');
  assert.equal((await home.sends()).length, 2);
});

test('CLI fails closed with crew keys, wrong stock wire, incomplete linkage, or unsafe state', { timeout: 15_000 }, async t => {
  const home = await syntheticHome(t);
  for (const name of ['INFINITARY_AXI_KEY', 'FM3000_AXI_KEY']) {
    const crew = launch(t, 'infinitary-worker', { ...home.env, [name]: 'synthetic-crew-key' });
    assert.deepEqual(await crew.exited, [1, null]);
    assert.equal(crew.log(), 'Infinitary worker startup failed\n');
  }
  assert.deepEqual(await home.calls(), [], 'crew shells cannot invoke AXI even for health');
  await assert.rejects(stat(home.state), { code: 'ENOENT' });
  await writeFile(join(home.profile, 'wrong-wire'), 'yes');
  const wrongWire = launch(t, 'infinitary-worker', home.env);
  assert.deepEqual(await wrongWire.exited, [1, null]);
  assert.equal(wrongWire.log(), 'Infinitary worker startup failed\n');

  const linked = { ...home.env };
  delete linked.MANOLO_INFINITARY_TELEGRAM_USER;
  const incomplete = launch(t, 'infinitary-worker', linked);
  assert.deepEqual(await incomplete.exited, [1, null]);
  assert.equal(incomplete.log(), 'Infinitary worker startup failed\n');
  const nested = join(home.profile, 'must-not-create');
  const misplaced = launch(t, 'infinitary-worker', { ...home.env, MANOLO_DATA_DIR: nested });
  assert.deepEqual(await misplaced.exited, [1, null]);
  assert.equal(misplaced.log(), 'Infinitary worker startup failed\n');
  await assert.rejects(stat(nested), { code: 'ENOENT' });
  assert.deepEqual(await home.sends(), []);
});
