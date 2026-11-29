import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync, sign } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { ADMISSION_HEADER, DEVICE_GET, DEVICE_HEADER, DEVICE_SUBMIT, OWNER_HEADER, createAdmission } from '../src/authority.mjs';
import { key } from '../src/relay-config.mjs';
import { RELAY_ENV, publicKeysJwk } from '../fixtures/admission.mjs';

const issuer = 'fixture-issuer';
const audience = 'manolo-device-api';
const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const token = 'opaque-fixture-worker-token-0000000000';
const password = 'opaque-fixture-owner-password-0000000000';

// The relay's schema, read from outside the relay process. This used to count rows in the relay's `web_turns` table; that
// table no longer exists, so "the relay holds no turn row" is now a property of the schema rather than a count of zero.
function assertNoTurnState(dir, when) {
  const db = new DatabaseSync(join(dir, 'relay.sqlite'), { readOnly: true });
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name);
    for (const table of ['web_turns', 'web_tool_images']) {
      assert.ok(!tables.includes(table), `${when}: relay schema still holds ${table}`);
    }
  } finally {
    db.close();
  }
}

test('a device turn is admitted by the worker, under its own owner, and never written to the relay store', { timeout: 15000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-device-integration-'));
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  // A stand-in for the agent's pod. What arrives is no longer the device's credential but the relay's assertion of what it
  // admitted, so this verifies it with the published admission keys - public material it could not mint with - and refuses
  // anything that names another subject, agent, operation or turn. The device bearer never reaches this process at all,
  // which is the property the whole hop exists for.
  const verifier = createAdmission({ publicKeys: publicKeysJwk });
  const assertionOf = (req, { action, turnId }) => {
    try {
      return verifier.verifyDevice({ token: req.headers[DEVICE_HEADER], action, agent: 'pilot', turnId });
    } catch {
      return undefined;
    }
  };
  const turns = new Map();
  const hops = [];
  const worker = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');
    const owner = req.headers[OWNER_HEADER];
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.url === '/v1/conversations') {
      // The browser's history is the worker's own projection, scoped to the owner the relay asserted.
      send(200, { turns: [...turns.values()].filter(turn => turn.owner === owner).map(turn => ({
        id: turn.clientId, text: turn.text, createdAt: new Date(0).toISOString(), status: 'done', reply: turn.reply,
      })) });
      return;
    }
    // The Device API's own routes, forwarded by the relay with an assertion of what the relay admitted.
    const device = /^\/v1\/agents\/([A-Za-z0-9_-]{1,128})\/turns(?:\/([A-Za-z0-9_-]{1,128}))?$/.exec(req.url);
    // What arrived on this hop, asserted after the flow: the device's own credential must never be one of these.
    hops.push({ authorization: req.headers.authorization, assertion: req.headers[DEVICE_HEADER] });
    if (device) {
      if (device[1] !== 'pilot') return send(403, { error: 'forbidden' });
      const body = req.method === 'POST' ? JSON.parse(raw) : undefined;
      // The assertion names the subject, this agent, the operation and the turn; a device bearer is not a credential here.
      const claims = assertionOf(req, {
        action: req.method === 'POST' ? DEVICE_SUBMIT : DEVICE_GET,
        turnId: req.method === 'POST' ? body.id : device[2],
      });
      if (!claims) return send(401, { error: 'unauthorized' });
      // The subject the relay authenticated is the principal, and its turn is filed under `device:<subject>` with the ID
      // the device chose as the client-visible one. A submission also carries the admission token for that same turn.
      if (req.method === 'POST') {
        const admitted = key('web', claims.owner, 'pilot', body.id);
        verifier.verify({ token: req.headers[ADMISSION_HEADER], turn: admitted, agent: 'pilot', input: body.text });
        turns.set(admitted, { owner: claims.owner, clientId: body.id, text: body.text, reply: 'device reply' });
        return send(200, { status: 'done', text: 'device reply' });
      }
      const found = turns.get(key('web', claims.owner, 'pilot', device[2]));
      if (!found) return send(404, { error: 'not_found' });
      return send(200, { status: 'done', text: found.reply });
    }
    // The browser's own turn read, scoped by the owner the relay asserted.
    const found = [...turns.entries()].find(([, turn]) => turn.owner === owner && turn.clientId === req.url.split('/').at(-1));
    if (!found) return send(404, { error: 'not found' });
    send(200, { status: 'done', text: found[1].reply });
  }).listen(0, '127.0.0.1');
  await once(worker, 'listening');
  t.after(() => { worker.closeAllConnections(); worker.close(); });
  const relayConfig = join(dir, 'relay.json');
  const devices = join(dir, 'devices.json');
  await writeFile(relayConfig, JSON.stringify({
    agents: { pilot: { url: `http://127.0.0.1:${worker.address().port}`, tokenEnv: 'TEST_TOKEN' } },
    owners: { owner: { agent: 'pilot', passwordEnv: 'TEST_PASSWORD' } }, routes: [], inbox: [],
  }));
  await writeFile(devices, JSON.stringify({ issuer, audience, keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'fixture' }],
    grants: { tablet: { pilot: ['submit', 'get'] }, laptop: { pilot: ['get'] } } }));
  const child = spawn(process.execPath, ['src/relay.mjs'], {
    cwd: new URL('../', import.meta.url), stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, ...RELAY_ENV, MANOLO_RELAY_CONFIG: relayConfig, MANOLO_DEVICE_CONFIG: devices, MANOLO_DATA_DIR: dir,
      PORT: '0', MANOLO_INTERNAL_PORT: '0', MANOLO_DEVICE_PORT: '0', TEST_TOKEN: token, TEST_PASSWORD: password },
  });
  const exited = once(child, 'close');
  t.after(async () => { child.kill('SIGKILL'); await exited; await rm(dir, { recursive: true, force: true }); });
  let logs = '';
  child.stdout.on('data', chunk => { logs += chunk; });
  child.stderr.on('data', chunk => { logs += chunk; });
  async function until(check) {
    for (let i = 0; i < 80; i++) {
      assert.equal(child.exitCode, null, logs);
      const result = await check();
      if (result) return result;
      await sleep(45);
    }
    assert.fail(logs);
  }
  const ports = await until(() => {
    const web = /web listening on .*:(\d+)/.exec(logs)?.[1];
    const device = /.*device.* listening on .*:(\d+)/i.exec(logs)?.[1];
    return web && device && { web, device };
  });
  const on = (role, path, authorization, body) => fetch(`http://127.0.0.1:${ports[role]}${path}`, {
    method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(1500),
    headers: { authorization, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body && { body: JSON.stringify(body) }),
  });
  const jwt = sub => {
    const msg = `${b64({ alg: 'EdDSA', kid: 'fixture' })}.${b64({ iss: issuer, aud: audience, sub, exp: Math.floor(Date.now() / 1000) + 60 })}`;
    return `Bearer ${msg}.${sign(null, Buffer.from(msg), privateKey).toString('base64url')}`;
  };
  const basic = `Basic ${Buffer.from(`owner:${password}`).toString('base64')}`;
  const submit = '/v1/agents/pilot/turns';
  assert.equal((await on('device', '/healthz', basic)).status, 401);
  assert.equal((await on('device', submit, basic, { id: 't1', text: 'no' })).status, 401);
  // A grant is per action: a `get`-only subject cannot submit.
  assert.equal((await on('device', submit, jwt('laptop'), { id: 't1', text: 'no' })).status, 403);
  const submitted = await on('device', submit, jwt('tablet'), { id: 't1', text: 'private question' });
  assert.equal(submitted.status, 200);
  assert.deepEqual(await submitted.json(), { status: 'done', text: 'device reply' });
  // The turn is the worker's, filed under the device owner, with the ID the device chose as its client-visible ID.
  const scoped = key('web', 'device:tablet', 'pilot', 't1');
  await until(() => turns.has(scoped));
  assert.deepEqual(turns.get(scoped), { owner: 'device:tablet', clientId: 't1', text: 'private question', reply: 'device reply' });
  // No relay turn row was written for a device submission, and none for the browser history either.
  assertNoTurnState(dir, 'after the worker admitted the device turn');
  assert.deepEqual(await (await on('device', submit + '/t1', jwt('tablet'))).json(), { status: 'done', text: 'device reply' });
  // A second device subject with the same ID is another owner's turn, not this one's.
  assert.equal((await on('device', submit + '/t1', jwt('laptop'))).status, 404);
  // Nor can a browser owner reach it by any path: the owner the relay asserts is its own, and the worker scopes to it.
  assert.equal((await on('web', '/api/turns', jwt('tablet'))).status, 401);
  assert.deepEqual(await (await on('web', '/api/turns', basic)).json(), { turns: [] });
  assert.equal((await on('web', '/api/turns/t1', basic)).status, 404);
  assertNoTurnState(dir, 'after the browser read its own history');
  // The device's credential never crossed to the pod, so a compromised pod holds nothing it could replay at another agent
  // where the same subject has a grant. What did cross is the relay's own worker token and an assertion of what it admitted.
  const deviceHops = hops.filter(hop => hop.assertion !== undefined);
  assert.equal(deviceHops.length, 3, 'one assertion per device request that reached the pod');
  for (const hop of deviceHops) assert.match(hop.authorization, /^Bearer opaque-fixture-worker-token/);
  for (const hop of hops) assert.equal((hop.assertion ?? '').includes(jwt('tablet').split('.')[2]), false);
  // With the worker gone there is no queue to park the turn in: the submission fails closed and still writes no row.
  await new Promise(resolve => { worker.closeAllConnections(); worker.close(resolve); });
  const unreachable = await on('device', submit, jwt('tablet'), { id: 't2', text: 'while the pod is down' });
  assert.equal(unreachable.status, 503);
  assert.deepEqual(await unreachable.json(), { error: 'service_unavailable' });
  assert.equal((await on('device', submit + '/t2', jwt('tablet'))).status, 503);
  assertNoTurnState(dir, 'after the pod was unreachable');
  assert.equal(turns.has(key('web', 'device:tablet', 'pilot', 't2')), false);
});
