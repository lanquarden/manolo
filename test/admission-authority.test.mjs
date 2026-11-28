// Stage 3a of slice S1: the relay mints owner admission and forwards it, and the suite's own fixture is the only key
// material either process sees. These tests drive real relay and worker processes, because what is being proven is the
// wire between them: a token minted at admission time, an owner the relay established itself, and a worker that refuses
// anything it cannot verify instead of the relay turning that refusal into a success.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync, sign } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ADMISSION_HEADER } from '../src/authority.mjs';
import { key } from '../src/relay-config.mjs';
import { OWNERS, RELAY_ENV, authority, ownerHeaders, publicKeysJwk, turnHeaders, workerEnv } from '../fixtures/admission.mjs';

const cwd = new URL('../', import.meta.url);
const workerPath = fileURLToPath(new URL('../src/worker.mjs', import.meta.url));
const agentId = 'primary';
const token = 'fixture-private-admission-bearer-000000';
const password = 'fixture-private-admission-password-0000';
const owner = 'owner';
const addr = port => `http://127.0.0.1:${port}`;
const basic = name => ({ authorization: `Basic ${Buffer.from(`${name}:${password}`).toString('base64')}` });
const mutation = { 'x-manolo-request': '1' };
const bearer = { authorization: `Bearer ${token}` };

async function until(check, label) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(40);
  }
  assert.fail(`Timed out: ${label}`);
}

async function root(t) {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-admission-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

// A worker verifies admission with the published public keys; a relay mints with the private half. Every process started
// here gets the fixture's half for its role, so a test's own key material never has to be threaded by hand.
function start(t, filename, env) {
  const role = filename === 'relay' ? RELAY_ENV : workerEnv();
  const child = spawn(process.execPath, [`src/${filename}.mjs`], {
    cwd, env: { PATH: process.env.PATH, ...role, ...env }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { log += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { log += chunk; });
  const closed = once(child, 'close');
  const stop = async (signal = 'SIGKILL') => {
    if (child.exitCode === null && child.signalCode === null) child.kill(signal);
    return closed;
  };
  t.after(() => stop());
  return {
    log: () => log, stop,
    async port(pattern) {
      return until(() => {
        assert.equal(child.exitCode, null, log);
        const port = pattern.exec(log)?.[1];
        return port && Number(port);
      }, `listener for ${filename}`);
    },
  };
}

// One relay config with a single browser owner. `name` changes the owner, which is how the "another owner" case is set up.
async function relayConfig(dir, workerUrl, name = owner) {
  const path = join(dir, `relay-${name}.json`);
  await writeFile(path, JSON.stringify({
    agents: { [agentId]: { url: workerUrl, tokenEnv: 'PRIMARY_TOKEN' } },
    owners: { [name]: { agent: agentId, passwordEnv: 'OWNER_PASSWORD' } },
    routes: [], inbox: [],
  }));
  return path;
}

async function relayAndWorker(t, dir) {
  const worker = start(t, 'worker', {
    MANOLO_DATA_DIR: join(dir, 'worker'), MANOLO_MODE: 'fixture', MANOLO_AGENT_ID: agentId,
    MANOLO_AGENT_TOKEN: token, PORT: '0',
  });
  const workerUrl = addr(await worker.port(/worker listening on (\d+)/));
  const launch = async name => {
    const config = await relayConfig(dir, workerUrl, name);
    const relay = start(t, 'relay', {
      MANOLO_RELAY_CONFIG: config, MANOLO_DATA_DIR: join(dir, 'relay'), PORT: '0', MANOLO_INTERNAL_PORT: '0',
      PRIMARY_TOKEN: token, OWNER_PASSWORD: password,
    });
    return { relay, web: addr(await relay.port(/web listening on .*:(\d+)/)) };
  };
  return { worker, workerUrl, launch };
}

const request = (url, path, { method = 'GET', headers = {}, body } = {}) => fetch(url + path, {
  method, headers: { ...headers, ...(body && { 'content-type': 'application/json' }) },
  body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  signal: AbortSignal.timeout(8000),
});

// The worker's own turn store, read straight from its volume: the owner on a row is the owner the relay asserted, which is
// what a relay-side assertion cannot show.
const turnRows = (dir, sql = 'SELECT owner, client_id, input, state FROM turns ORDER BY rowid') => {
  const db = new DatabaseSync(join(dir, 'worker', 'harness.sqlite'), { readOnly: true });
  try { return db.prepare(sql).all(); }
  finally { db.close(); }
};

test('the relay mints admission for a web submission and the worker admits the turn for the asserted owner', { timeout: 30_000 }, async t => {
  const dir = await root(t);
  const { launch } = await relayAndWorker(t, dir);
  const { web } = await launch(owner);
  const submitted = await request(web, '/api/turns', { method: 'POST', headers: { ...basic(owner), ...mutation }, body: { id: 'minted', text: 'fixture:minted' } });
  assert.equal(submitted.status, 200, await submitted.clone().text());
  const settled = await until(async () => {
    const turn = await request(web, '/api/turns/minted', { headers: basic(owner) });
    assert.equal(turn.status, 200);
    const body = await turn.json();
    return body.status === 'done' ? body : undefined;
  }, 'the worker to accept the minted admission');
  assert.equal(settled.text, 'Fixture: fixture:minted');
  // The row the worker wrote names the owner the relay asserted, so the token and the store agree on who was admitted.
  assert.deepEqual(turnRows(dir).map(({ owner: who, input, state }) => ({ who, input, state })),
    [{ who: owner, input: 'fixture:minted', state: 'done' }]);
});

test('a turn admitted for one owner is not readable by another owner', { timeout: 30_000 }, async t => {
  const dir = await root(t);
  const { launch, workerUrl } = await relayAndWorker(t, dir);
  const first = await launch(owner);
  const submitted = await request(first.web, '/api/turns', { method: 'POST', headers: { ...basic(owner), ...mutation }, body: { id: 'private', text: 'fixture:private' } });
  assert.equal(submitted.status, 200, await submitted.clone().text());
  await until(() => turnRows(dir).length > 0, 'the worker to admit the turn');
  await first.relay.stop();

  // The same relay volume and the same worker, re-configured for a different browser owner: the relay's own store is scoped
  // to the signed-in owner, so the earlier turn is simply not there.
  const second = await launch('other');
  assert.equal((await request(second.web, '/api/turns/private', { headers: basic('other') })).status, 404);
  assert.deepEqual(await (await request(second.web, '/api/turns', { headers: basic('other') })).json(), { turns: [] });

  // And the worker, which is the authority on the row, refuses the other owner directly. Reads name the turn the owner was
  // shown, which is the ID the relay now files the row under, so the same ID answers the owner who was admitted and 404 to
  // anybody else.
  const [{ client_id: admittedId }] = turnRows(dir);
  assert.equal((await request(workerUrl, `/v1/turns/${admittedId}`, { headers: { ...bearer, ...ownerHeaders('other') } })).status, 404);
  assert.equal((await request(workerUrl, `/v1/turns/${admittedId}`, { headers: { ...bearer, ...ownerHeaders(owner) } })).status, 200);
});

test('a browser turn is filed under the ID the browser generated, never the relay-scoped key it is admitted with', { timeout: 30_000 }, async t => {
  const dir = await root(t);
  const { launch, workerUrl } = await relayAndWorker(t, dir);
  const { web } = await launch(owner);
  const id = 'owner-chosen-id';
  const submitted = await request(web, '/api/turns', { method: 'POST', headers: { ...basic(owner), ...mutation }, body: { id, text: 'fixture:visible' } });
  assert.equal(submitted.status, 200, await submitted.clone().text());
  const settled = await until(async () => {
    const body = await (await request(web, `/api/turns/${id}`, { headers: basic(owner) })).json();
    return body.status === 'done' ? body : undefined;
  }, 'the turn to settle');

  // The admission is bound to, and Pi admits, the relay-scoped key; the row the worker keeps - and every read the browser
  // makes - names the ID the browser generated. Neither ID substitutes for the other.
  const scoped = key('web', owner, agentId, id);
  const [row] = turnRows(dir);
  assert.equal(row.client_id, id);
  assert.notEqual(row.client_id, scoped);
  assert.equal((await request(workerUrl, `/v1/turns/${scoped}`, { headers: { ...bearer, ...ownerHeaders(owner) } })).status, 404,
    'the relay-scoped key is not a turn the owner can address');

  const history = await (await request(web, '/api/turns', { headers: basic(owner) })).json();
  assert.deepEqual(history.turns.map(turn => turn.id), [id], 'history names the ID the browser regenerated from its own store');
  assert.equal(history.turns[0].text, 'fixture:visible');
  assert.equal(history.turns[0].reply, settled.text);
});

test('a device submission is admitted as device:<subject>, never as a browser owner', { timeout: 30_000 }, async t => {
  const dir = await root(t);
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const issuer = 'fixture-issuer';
  const audience = 'manolo-device-api';
  const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const devices = join(dir, 'devices.json');
  await writeFile(devices, JSON.stringify({
    issuer, audience, keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'fixture' }],
    grants: { tablet: { [agentId]: ['submit', 'get'] } },
  }));
  // Both processes hold the device config now: the relay as its ingress ceiling, the worker because the turn, the grant
  // and the JWKS it verifies are the agent's own state (design §2, §4).
  const worker = start(t, 'worker', {
    MANOLO_DATA_DIR: join(dir, 'worker'), MANOLO_MODE: 'fixture', MANOLO_AGENT_ID: agentId,
    MANOLO_AGENT_TOKEN: token, MANOLO_DEVICE_CONFIG: devices, PORT: '0',
  });
  const workerUrl = addr(await worker.port(/worker listening on (\d+)/));
  const relay = start(t, 'relay', {
    MANOLO_RELAY_CONFIG: await relayConfig(dir, workerUrl), MANOLO_DEVICE_CONFIG: devices,
    MANOLO_DATA_DIR: join(dir, 'relay'), PORT: '0', MANOLO_INTERNAL_PORT: '0', MANOLO_DEVICE_PORT: '0',
    PRIMARY_TOKEN: token, OWNER_PASSWORD: password,
  });
  await relay.port(/web listening on .*:(\d+)/);
  const web = addr(await relay.port(/web listening on .*:(\d+)/));
  const device = addr(await relay.port(/device.* listening on .*:(\d+)/i));
  const message = `${b64({ alg: 'EdDSA', kid: 'fixture' })}.${b64({ iss: issuer, aud: audience, sub: 'tablet', exp: Math.floor(Date.now() / 1000) + 60 })}`;
  const jwt = `Bearer ${message}.${sign(null, Buffer.from(message), privateKey).toString('base64url')}`;

  const submitted = await request(device, `/v1/agents/${agentId}/turns`, { method: 'POST', headers: { authorization: jwt }, body: { id: 'voice', text: 'fixture:from-tablet' } });
  assert.equal(submitted.status, 200, await submitted.clone().text());
  // The turn is the worker's, so it is read back there too: the same owner-scoped read the Device API serves, which is
  // also what settles the worker's projection of the turn.
  const settled = await until(async () => {
    const body = await (await request(device, `/v1/agents/${agentId}/turns/voice`, { headers: { authorization: jwt } })).json();
    return body.status === 'done' ? body : undefined;
  }, 'the device turn to settle');
  assert.equal(settled.text, 'Fixture: fixture:from-tablet');
  // No browser owner anywhere may read it: the device principal is not a browser session.
  assert.equal((await request(web, '/api/turns/voice', { headers: basic(owner) })).status, 404);
  assert.deepEqual((await (await request(web, '/api/turns', { headers: basic(owner) })).json()).turns, []);
  const rows = turnRows(dir);
  assert.deepEqual(rows.map(({ owner: who, input }) => ({ who, input })), [{ who: 'device:tablet', input: 'fixture:from-tablet' }]);
  assert.ok(OWNERS.includes('device:tablet'), 'the fixture owner list configures the device principal');
});

// A stand-in for the Telegram Bot API, enough for one private message: the relay polls, a turn is admitted, and the reply
// is delivered through the same queue a notification would use.
async function telegram(t) {
  const sent = [];
  let offset = 0;
  const mock = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const data = raw ? JSON.parse(raw) : {};
    res.setHeader('content-type', 'application/json');
    if (req.url.endsWith('/getUpdates')) {
      offset = data.offset ?? offset;
      const updates = offset <= 1
        ? [{ update_id: 1, message: { from: { id: 101, is_bot: false }, chat: { id: 101, type: 'private' }, text: 'how are you' } }]
        : [];
      return res.end(JSON.stringify({ ok: true, result: updates }));
    }
    if (req.url.endsWith('/sendMessage')) {
      sent.push(data);
      return res.end(JSON.stringify({ ok: true, result: { message_id: sent.length } }));
    }
    return res.end(JSON.stringify({ ok: true, result: true }));
  }).listen(0, '127.0.0.1');
  await once(mock, 'listening');
  t.after(() => { mock.closeAllConnections(); mock.close(); });
  return { base: addr(mock.address().port), sent };
}

test("a messaging turn's history is not a browser owner's, even when that owner is named after the user", { timeout: 40_000 }, async t => {
  const dir = await root(t);
  const telegramApi = await telegram(t);
  // The browser owner here is deliberately named `101`, the same string the transport uses for its user. That config is
  // legal - one browser owner per agent - and it used to be enough: a messaging turn belonged to the bare user id, which
  // is this owner's name, so this session could read a stranger's Telegram history.
  const worker = start(t, 'worker', {
    MANOLO_DATA_DIR: join(dir, 'worker'), MANOLO_MODE: 'fixture', MANOLO_AGENT_ID: agentId,
    MANOLO_AGENT_TOKEN: token, PORT: '0',
    // The worker's own list: the browser owner, and the transport principal the relay asserts for a message from 101.
    ...workerEnv(['101', 'telegram:101']),
  });
  const workerUrl = addr(await worker.port(/worker listening on (\d+)/));
  const config = join(dir, 'relay.json');
  await writeFile(config, JSON.stringify({
    agents: { [agentId]: { url: workerUrl, tokenEnv: 'PRIMARY_TOKEN' } },
    owners: { 101: { agent: agentId, passwordEnv: 'OWNER_PASSWORD' } },
    routes: [{ transport: 'telegram', userId: '101', chatId: '101', agent: agentId }], inbox: [],
  }));
  const relay = start(t, 'relay', {
    MANOLO_RELAY_CONFIG: config, MANOLO_DATA_DIR: join(dir, 'relay'), PORT: '0', MANOLO_INTERNAL_PORT: '0',
    PRIMARY_TOKEN: token, OWNER_PASSWORD: password,
    MANOLO_TELEGRAM_TOKEN: '123456:fixture-not-real', MANOLO_TELEGRAM_BASE_URL: telegramApi.base,
  });
  const web = addr(await relay.port(/web listening on .*:(\d+)/));
  await until(() => telegramApi.sent.length === 1, 'the messaging reply to be delivered');
  assert.equal(telegramApi.sent[0].text, 'Fixture: how are you');
  // The turn exists, under the transport principal, in the worker's own store.
  const rows = turnRows(dir);
  assert.deepEqual(rows.map(({ owner: who, input }) => ({ who, input })), [{ who: 'telegram:101', input: 'how are you' }]);
  // The worker's own answer about that turn names the transport principal, which is the scope it was filed in.
  const { client_id: clientId } = turnRows(dir, 'SELECT client_id FROM turns').at(0);
  const scoped = key('web', 'telegram:101', agentId, clientId);
  assert.deepEqual(await (await request(workerUrl, `/v1/turns/${scoped}/scope`, { headers: bearer })).json(),
    { owner: 'telegram:101', id: clientId });
  // The browser session named `101` reads its own history, and the messaging turn is not in it: a transport principal is
  // not a browser session, whatever either one is called.
  assert.deepEqual((await (await request(web, '/api/turns', { headers: basic('101') })).json()).turns, []);
});

test('the relay refuses to start without a usable signing key', { timeout: 20_000 }, async t => {
  const dir = await root(t);
  const config = await relayConfig(dir, 'http://127.0.0.1:1');
  const base = {
    PATH: process.env.PATH, MANOLO_RELAY_CONFIG: config, MANOLO_DATA_DIR: join(dir, 'relay'),
    PORT: '0', MANOLO_INTERNAL_PORT: '0', PRIMARY_TOKEN: token, OWNER_PASSWORD: password,
  };
  const starts = async env => {
    const merged = { ...base, ...env };
    for (const name of Object.keys(merged)) if (merged[name] === undefined) delete merged[name];
    const child = spawn(process.execPath, ['src/relay.mjs'], { cwd, env: merged, stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { log += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { log += chunk; });
    t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
    const [code] = await once(child, 'close');
    return { code, log };
  };
  const missingKey = await starts({ ...RELAY_ENV, MANOLO_ADMISSION_PRIVATE_KEY: undefined });
  assert.notEqual(missingKey.code, 0);
  assert.match(missingKey.log, /MANOLO_ADMISSION_PRIVATE_KEY/);
  const missingKid = await starts({ ...RELAY_ENV, MANOLO_ADMISSION_KID: undefined });
  assert.notEqual(missingKid.code, 0);
  assert.match(missingKid.log, /MANOLO_ADMISSION_KID/);
  const wrongKey = await starts({ ...RELAY_ENV, MANOLO_ADMISSION_PRIVATE_KEY: JSON.stringify(generateKeyPairSync('x25519').privateKey.export({ format: 'jwk' })) });
  assert.notEqual(wrongKey.code, 0);
  assert.match(wrongKey.log, /MANOLO_ADMISSION_PRIVATE_KEY is not a usable Ed25519 signing key/);
  // A malformed key is the same startup failure as a missing one: the relay must never run without a minter.
  const garbage = await starts({ ...RELAY_ENV, MANOLO_ADMISSION_PRIVATE_KEY: 'not-a-key' });
  assert.notEqual(garbage.code, 0);
  assert.match(garbage.log, /MANOLO_ADMISSION_PRIVATE_KEY is not a usable Ed25519 signing key/);
});

test('a worker refuses a tampered, mis-bound or foreignly signed token with 403', { timeout: 30_000 }, async t => {
  const dir = await root(t);
  const worker = start(t, 'worker', {
    MANOLO_DATA_DIR: join(dir, 'worker'), MANOLO_MODE: 'fixture', MANOLO_AGENT_ID: agentId,
    MANOLO_AGENT_TOKEN: token, PORT: '0',
  });
  const workerUrl = addr(await worker.port(/worker listening on (\d+)/));
  const text = 'fixture:refused';
  const forged = generateKeyPairSync('ed25519');
  const foreign = authority.mint({ turn: 'foreign', owner, agent: agentId, input: text });
  // Same kid, same payload, a signature the worker's published key did not make: only the signing half can admit.
  const foreignMint = (() => {
    const [kid, payload] = foreign.split('.');
    const signature = sign(null, Buffer.from(payload, 'base64url'), forged.privateKey).toString('base64url');
    return `${kid}.${payload}.${signature}`;
  })();
  const tampered = (() => {
    const token = turnHeaders({ turn: 'tampered', owner, agent: agentId, input: text })[ADMISSION_HEADER];
    const segments = token.split('.');
    const payload = Buffer.from(segments[1], 'base64url').toString('ascii').replace('owner=' + owner, 'owner=other');
    return `${segments[0]}.${Buffer.from(payload, 'ascii').toString('base64url')}.${segments[2]}`;
  })();
  const put = (id, headers) => request(workerUrl, `/v1/turns/${id}`, {
    method: 'PUT', headers: { ...bearer, ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: 'refused', text }),
  });
  const cases = [
    ['a token signed by a key the worker does not publish', 'foreign', { ...ownerHeaders(owner), [ADMISSION_HEADER]: foreignMint }],
    ['a payload changed after signing', 'tampered', { ...ownerHeaders(owner), [ADMISSION_HEADER]: tampered }],
    ['a token minted for another turn', 'other-turn', { ...ownerHeaders(owner), [ADMISSION_HEADER]: turnHeaders({ turn: 'elsewhere', owner, agent: agentId, input: text })[ADMISSION_HEADER] }],
    ['a token minted for another text', 'other-text', { ...ownerHeaders(owner), [ADMISSION_HEADER]: turnHeaders({ turn: 'other-text', owner, agent: agentId, input: 'something else' })[ADMISSION_HEADER] }],
    ['a token minted for another owner', 'other-owner', { ...ownerHeaders(owner), [ADMISSION_HEADER]: turnHeaders({ turn: 'other-owner', owner: 'other', agent: agentId, input: text })[ADMISSION_HEADER] }],
  ];
  for (const [label, id, headers] of cases) {
    const refused = await put(id, headers);
    assert.equal(refused.status, 403, `${label}: ${await refused.clone().text()}`);
    assert.deepEqual(await refused.json(), { error: 'admission refused' });
  }
  // Nothing was admitted by any of the refusals.
  assert.deepEqual(turnRows(dir), []);
  // The control: the same request with the token the fixture minted is admitted.
  assert.equal((await put('admitted', turnHeaders({ turn: 'admitted', owner, agent: agentId, input: text }))).status, 202);
});

test('a worker holds public keys only and refuses private material in its key set', { timeout: 20_000 }, async t => {
  const env = workerEnv();
  assert.deepEqual(Object.keys(env).sort(), ['MANOLO_ADMISSION_PUBLIC_KEYS', 'MANOLO_OWNERS']);
  const published = Object.values(JSON.parse(env.MANOLO_ADMISSION_PUBLIC_KEYS));
  assert.equal(published.length, Object.keys(publicKeysJwk).length);
  assert.ok(published.every(jwk => !Object.hasOwn(jwk, 'd')), 'a published key never carries the private scalar');
  assert.equal(JSON.stringify(env).includes('"d"'), false);

  // Configured with the relay's private JWK instead, the worker stops rather than verifying against signing material: a
  // pod that could sign would be able to admit any owner, which is the hole the asymmetric key exists to close.
  const dir = await root(t);
  const child = spawn(process.execPath, [workerPath], {
    env: {
      PATH: process.env.PATH, MANOLO_DATA_DIR: join(dir, 'worker'), MANOLO_MODE: 'fixture', MANOLO_AGENT_ID: agentId,
      MANOLO_AGENT_TOKEN: token, PORT: '0', MANOLO_OWNERS: OWNERS.join(','),
      MANOLO_ADMISSION_PUBLIC_KEYS: RELAY_ENV.MANOLO_ADMISSION_PRIVATE_KEY,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { log += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { log += chunk; });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  const [code] = await once(child, 'close');
  assert.notEqual(code, 0);
  assert.match(log, /MANOLO_ADMISSION_PUBLIC_KEYS/);
});

test('a worker that cannot verify a turn refuses the submission, never reporting a silent success', { timeout: 30_000 }, async t => {
  const dir = await root(t);
  // A worker pinned to keys the relay does not sign with: every admission it receives is genuinely unverifiable.
  const foreign = generateKeyPairSync('ed25519');
  const worker = start(t, 'worker', {
    MANOLO_DATA_DIR: join(dir, 'worker'), MANOLO_MODE: 'fixture', MANOLO_AGENT_ID: agentId,
    MANOLO_AGENT_TOKEN: token, PORT: '0',
    MANOLO_ADMISSION_PUBLIC_KEYS: JSON.stringify({ 'fixture-1': foreign.publicKey.export({ format: 'jwk' }) }),
  });
  const workerUrl = addr(await worker.port(/worker listening on (\d+)/));
  const config = await relayConfig(dir, workerUrl);
  const relay = start(t, 'relay', {
    MANOLO_RELAY_CONFIG: config, MANOLO_DATA_DIR: join(dir, 'relay'), PORT: '0', MANOLO_INTERNAL_PORT: '0',
    PRIMARY_TOKEN: token, OWNER_PASSWORD: password,
  });
  const web = addr(await relay.port(/web listening on .*:(\d+)/));
  // The relay holds no turn rows any more, so there is nothing to park and nothing to fail later: the worker's refusal is
  // the caller's answer, at once, and the browser keeps the ID it generated for the retry.
  const refused = await request(web, '/api/turns', { method: 'POST', headers: { ...basic(owner), ...mutation }, body: { id: 'refused', text: 'fixture:refused' } });
  assert.equal(refused.status, 403, await refused.clone().text());
  assert.deepEqual(await (await request(web, '/api/turns/refused', { headers: basic(owner) })).json(), { error: 'Request rejected' });
  assert.equal((await request(web, '/api/turns/refused', { headers: basic(owner) })).status, 404, 'a refused admission is never state');
  // And the worker wrote no row: a refused admission never becomes state.
  assert.deepEqual(turnRows(dir), []);
});
