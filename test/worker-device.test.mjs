import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { ADMISSION_HEADER, APPROVAL_HEADER, DEVICE_GET, DEVICE_HEADER, DEVICE_SUBMIT, MAX_SKEW_MS, MAX_TTL_MS, OWNER_HEADER, createAdmission } from '../src/authority.mjs';
import { openTurnStore } from '../src/turn-store.mjs';
import { createWorkerDevice, enrolDigest, revokeDigest } from '../src/worker-device.mjs';
import { LiveDoc } from '@earendil-works/pi-durable';
import { installRuntimeTools, MAX_RUNTIME_SCOPES, RuntimeAccess, runtimeScopeOf, runtimeScopes } from '../src/worker-runtime.mjs';
import { fileURLToPath } from 'node:url';
import { KID, authority, authority as admission, privateKeyJwk, publicKeysJwk, workerEnv } from '../fixtures/admission.mjs';

const workerPath = fileURLToPath(new URL('../src/worker.mjs', import.meta.url));

// The Device API and runtime execution as the worker serves them: the same wire contracts the relay served, decided from
// the worker's own turn store. Everything here runs against the real module and a real turn store - the only stand-ins are
// the two Device API hooks and the companion, which are the process boundaries a test cannot bring up.
//
// A device credential is the relay ingress's to verify (stage 6), so what this surface accepts is the Ed25519 assertion the
// relay mints for one subject, one agent, one operation and one turn. A device bearer is not a credential here at all, and
// the tests below assert that rather than leaving it implicit.
const agentId = 'pilot';
const workerToken = 'fixture-worker-token-for-the-device-surface';
const issuer = 'fixture-issuer';
const audience = 'manolo-device-api';
const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const seconds = () => Math.floor(Date.now() / 1000);
const randomKey = () => randomBytes(32).toString('base64url');
// The key an admission for a device turn is bound to, derived the way the worker derives it: the relay scoped the turn as
// sha256(['web', 'device:<subject>', agent, clientId]) and the submission's token signs that key. The module is given the
// derivation rather than repeating it, so a test that mints must derive it the same way the worker does.
const turnKey = (subject, id) => createHash('sha256')
  .update(JSON.stringify(['web', `device:${subject}`, agentId, id])).digest('hex');
// A signed mint whose clock is already past its window: the signature is real and the token is still refused.
const stale = createAdmission({ privateKey: privateKeyJwk, publicKeys: publicKeysJwk, kid: KID, now: () => Date.now() - 120_000 });

// A browser-route read of a settled turn carries the token aggregate its worker recorded beside the state and text. The
// two assertions below are about the state; the aggregate has its own coverage in the turn store and turn-owner tests.
const withoutUsage = ({ usage, ...rest }) => rest;

async function until(check, label) {
  const deadline = Date.now() + 5000;
  do {
    const value = await check();
    if (value) return value;
    await sleep(15);
  } while (Date.now() < deadline);
  assert.fail(`Timed out waiting for ${label}`);
}

// One worker surface: a turn store on disk, the module on top of it, and an HTTP server wired the way the worker wires it
// - the Device API and the companion's poll before the worker token, an execution and the owner routes after it.
async function surface(t, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-worker-device-'));
  const store = openTurnStore(join(dir, 'harness.sqlite'));
  t.after(() => store.db.close());
  const keys = generateKeyPairSync('ed25519');
  const calls = [];
  const tokens = [];
  const deviceTurns = new Map();
  // The turn service's own answer, kept apart from the projection in the store: `piStates` is what an execution asks for
  // liveness, so a test can finish a turn in Pi (`finishInPi`) without any read refreshing the row — which is exactly the
  // case the projection trusted. A turn this double was never told about is answered `pending`, the live state it has while
  // its row exists.
  const piStates = new Map();
  const grant = {
    // The grant list is the worker's half of the device config. The issuer's keys and audience in the same file are the
    // relay's, and this surface neither reads nor needs them.
    grants: { tablet: { pilot: ['submit', 'get'] }, laptop: { pilot: ['get'] } },
    submit(subject, agent, id, text, { admission } = {}) {
      calls.push(['submit', subject, agent, id, text]);
      tokens.push(admission);
      deviceTurns.set(JSON.stringify([subject, agent, id]), { status: 'done', text });
      return { status: 'pending' };
    },
    get(subject, agent, id) {
      calls.push(['get', subject, agent, id]);
      return deviceTurns.get(JSON.stringify([subject, agent, id]));
    },
    ...options.device,
  };
  const create = () => createWorkerDevice({
    agent: agentId,
    owners: new Set(['alice', 'bob', 'device:tablet', 'device:laptop']),
    admission, store, db: store.db, runtime: true, pollMs: options.pollMs ?? 120, device: grant,
    turnKey, execEnabled: options.execEnabled ?? true,
    turnState: options.turnState ?? (async piTurn => piStates.get(piTurn) ?? 'pending'),
    // A test that needs the clock to move states it: a claim's lifetime is measured against this, and the module never
    // reads the wall clock by another route.
    ...(options.now && { now: options.now }),
  });
  let handler = create();
  const server = createServer(async (req, res) => {
    const path = req.url.split('?')[0];
    if (path === '/v1/runtime/execute' || path === '/api/runtimes' || path.startsWith('/api/runtimes/')) {
      if (req.headers.authorization !== `Bearer ${workerToken}`) {
        res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      if (await handler.internal(req, res, path, req.headers[OWNER_HEADER])) return;
    }
    if (await handler.anonymous(req, res, path)) return;
    res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'not_found' }));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const url = `http://127.0.0.1:${server.address().port}`;

  async function send(path, { method = 'POST', headers = {}, body, worker = false, signal } = {}) {
    const response = await fetch(url + path, {
      method, redirect: 'error', signal: signal ?? AbortSignal.timeout(6000),
      headers: {
        ...(worker && { authorization: `Bearer ${workerToken}` }),
        ...(body !== undefined && { 'content-type': 'application/json' }),
        ...headers,
      },
      ...(body !== undefined && { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    });
    const type = response.headers.get('content-type') ?? '';
    const payload = type.startsWith('application/json') ? await response.json() : Buffer.from(await response.arrayBuffer());
    return { code: response.status, headers: response.headers, body: payload };
  }

  return {
    url,
    store,
    calls,
    tokens,
    // The relay's device assertion: the only credential this surface accepts. Claims a test does not name are the happy
    // path's, so a case states exactly the one thing it changes.
    assertion({ sub = 'tablet', action = DEVICE_SUBMIT, turn = 'turn_1', mint = authority } = {}) {
      return { [DEVICE_HEADER]: mint.mintDevice({ owner: `device:${sub}`, agent: agentId, action, turnId: turn }) };
    },
    send,
    // A device JWT from this surface's issuer keys. Only the claims a test names are overridden.
    jwt(claims = {}, header = {}, signer = keys.privateKey) {
      const input = `${b64({ alg: 'EdDSA', kid: 'active', ...header })}.${b64({ iss: issuer, aud: audience, sub: 'tablet', exp: seconds() + 300, ...claims })}`;
      return `Bearer ${input}.${sign(null, Buffer.from(input), signer).toString('base64url')}`;
    },
    // The in-pod tool's entry point: the same module, called in this process, presenting the token it stored at admission.
    execute: args => handler.execute(args),
    // What a paired machine last reported about its own tooling, by target name. A poll refreshes it; nothing else does.
    rtk: name => handler.rtk(name),
    // What the turn service says about a submission, distinct from the row the store projects: a turn can be finished in Pi
    // with no read in between, so the row still says `submit`.
    finishInPi(piTurn, state = 'done') { piStates.set(piTurn, state); },
    // A restart is a new module instance on the same volume: devices survive, a pending enrolment does not.
    restart() { handler = create(); },
  };
}

function seedRow(store, { owner = 'alice', id, text, state = 'submit' }) {
  // The relay admits a turn with a token, so a fixture row carries the one its tests present: an execution spends the
  // token stored at admission and nothing else (design §4 "Runtime execution"), and a row admitted without one could not
  // execute at all. `admission` is what `store.admission()` reads back for this row.
  const admission = authority.mint({ turn: createdKey(owner, id), owner, agent: agentId, input: text });
  store.admit({ owner, agent: agentId, clientId: id, text, admission });
  const row = store.row({ owner, agent: agentId, id });
  if (state !== 'submit') store.advance({ id: row.id, state, output: state === 'done' ? 'Fixture reply' : null });
  return { ...store.row({ owner, agent: agentId, id }), admission };
}
// The relay-scoped key a browser turn is filed under, derived the way the relay mints it.
const createdKey = (owner, id) => createHash('sha256').update(JSON.stringify(['web', owner, agentId, id])).digest('hex');

// The whole pairing flow over the wire. The owner mints a code; a companion records a claim for it and the owner confirms
// that claim. Production splits those two requests (the relay shows the owner the claim's name and key fingerprint, then
// retries the enrolment with the approval); this helper presents both at once, which the worker accepts because the claim
// it records is derived from exactly the material the approval covers.
async function pair(api, { owner = 'alice', name = 'beast-test', key = randomKey() } = {}) {
  const minted = await api.send('/api/runtimes/enroll', { worker: true, headers: { [OWNER_HEADER]: owner }, body: {} });
  assert.equal(minted.code, 200, JSON.stringify(minted.body));
  const { code } = minted.body;
  const token = authority.mintApproval({
    owner, agent: agentId, action: 'runtime.enrol', digest: enrolDigest({ agent: agentId, code, name, key }),
  });
  const enrolled = await api.send('/v1/runtime/enroll', { headers: { [APPROVAL_HEADER]: token }, body: { code, name, key } });
  return { code, name, key, token, enrolled };
}

const online = async (api, name) => until(async () => {
  const response = await api.send('/api/runtimes', { method: 'GET', worker: true, headers: { [OWNER_HEADER]: 'alice' } });
  return response.code === 200 && response.body.runtimes.find(entry => entry.name === name && entry.online);
}, `${name} to be online`);

// A raw request, for the cases where the answer arrives before the body does.
function raw(port, path, headers, body, method = 'POST') {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers }, async res => {
      const chunks = [];
      for await (const chunk of res) chunks.push(chunk);
      resolve({ code: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('a device turn is submitted and read back under its own principal, and subjects never share an id', { timeout: 15_000 }, async t => {
  const api = await surface(t);
  const submitted = await api.send('/v1/agents/pilot/turns', {
    headers: api.assertion(), body: { id: 'turn_1', text: ' Héllo 🌍 ' },
  });
  assert.equal(submitted.code, 200, JSON.stringify(submitted.body));
  assert.deepEqual(submitted.body, { status: 'pending' });
  assert.equal(submitted.headers.get('cache-control'), 'no-store');
  assert.equal(submitted.headers.get('x-content-type-options'), 'nosniff');
  const read = await api.send('/v1/agents/pilot/turns/turn_1', {
    method: 'GET', headers: api.assertion({ action: DEVICE_GET, turn: 'turn_1' }),
  });
  assert.equal(read.code, 200);
  assert.deepEqual(read.body, { status: 'done', text: ' Héllo 🌍 ' });
  // A second subject asking for the same id is asking about its own turn, which it does not have.
  assert.equal((await api.send('/v1/agents/pilot/turns/turn_1', {
    method: 'GET', headers: api.assertion({ sub: 'laptop', action: DEVICE_GET, turn: 'turn_1' }),
  })).code, 404);
  assert.deepEqual(api.calls, [
    ['submit', 'tablet', 'pilot', 'turn_1', ' Héllo 🌍 '],
    ['get', 'tablet', 'pilot', 'turn_1'],
    ['get', 'laptop', 'pilot', 'turn_1'],
  ]);
  // The admission token the relay minted at its device ingress reaches the hook that stores the row, so a device turn can
  // execute like any other. Nothing else about the request is handed to the hook.
  assert.equal(api.tokens.length, 1);
  assert.equal(api.tokens[0], undefined, 'a submission without an admission token leaves the turn without that authority');
});

test('only the relay assertion enters: a device bearer is not a credential here at all', { timeout: 15_000 }, async t => {
  const api = await surface(t);
  const stranger = generateKeyPairSync('ed25519');
  const body = { id: 'turn_1', text: 'Hello' };
  const strangerJwt = (claims = {}, header = {}) => {
    const input = `${b64({ alg: 'EdDSA', kid: 'active', ...header })}.${b64({ iss: issuer, aud: audience, sub: 'tablet', exp: seconds() + 300, ...claims })}`;
    return `Bearer ${input}.${sign(null, Buffer.from(input), stranger.privateKey).toString('base64url')}`;
  };
  // Every shape a device credential can take is 401 on this surface - including a perfectly well formed JWT from the
  // issuer the operator configured, because verifying it is the relay's job and forwarding it was the replay hole: a
  // compromised worker held a bearer it could present at any other agent where the same subject had a grant.
  const cases = {
    missing: {},
    configuredIssuer: { authorization: api.jwt() },
    otherIssuer: { authorization: api.jwt({ iss: 'elsewhere' }) },
    strangerKey: { authorization: strangerJwt() },
    basic: { authorization: 'Basic dGVzdDp0ZXN0' },
    opaque: { authorization: 'Bearer opaque-token' },
    combined: { authorization: `${api.jwt()}, ${api.jwt()}` },
    cookie: { cookie: 'session=ignored' },
    // An assertion of another kind is not an assertion of this kind.
    wrongPurpose: { [DEVICE_HEADER]: authority.mint({ turn: 'turn_1', owner: 'device:tablet', agent: agentId, input: body.text }) },
    emptyAssertion: { [DEVICE_HEADER]: '' },
  };
  for (const [name, headers] of Object.entries(cases)) {
    const result = await api.send('/v1/agents/pilot/turns', { headers, body });
    assert.equal(result.code, 401, name);
    assert.equal(result.headers.get('www-authenticate'), 'Bearer realm="Manolo Device API"', name);
  }
  // A genuine assertion is bound to one subject, one agent, one operation and one turn, and the surface checks each.
  const tampered = (() => {
    const token = api.assertion()[DEVICE_HEADER];
    const [kid, payload, signature] = token.split('.');
    const claims = Buffer.from(payload, 'base64url').toString('ascii');
    const changed = claims.replace(`&agent=${agentId}&`, '&agent=canary&');
    assert.notEqual(changed, claims, 'the tampered payload really differs');
    return { [DEVICE_HEADER]: `${kid}.${Buffer.from(changed, 'ascii').toString('base64url')}.${signature}` };
  })();
  const bound = {
    anotherAgent: { [DEVICE_HEADER]: authority.mintDevice({ owner: 'device:tablet', agent: 'canary', action: DEVICE_SUBMIT, turnId: 'turn_1' }) },
    anotherTurn: { [DEVICE_HEADER]: authority.mintDevice({ owner: 'device:tablet', agent: agentId, action: DEVICE_SUBMIT, turnId: 'turn_2' }) },
    anotherOperation: api.assertion({ action: DEVICE_GET }),
    // Minted by a clock two minutes in the past with a one second window: the signature is real and the window is over.
    expired: { [DEVICE_HEADER]: stale.mintDevice({ owner: 'device:tablet', agent: agentId, action: DEVICE_SUBMIT, turnId: 'turn_1', ttlMs: 1000 }) },
    tampered,
  };
  for (const [name, headers] of Object.entries(bound)) {
    assert.equal((await api.send('/v1/agents/pilot/turns', { headers, body })).code, 401, name);
  }
  // The grant is per subject, per agent and per action, and it is this worker's own ceiling: a valid assertion the
  // operator's config does not grant is refused here even though the relay minted it.
  assert.equal((await api.send('/v1/agents/pilot/turns', {
    headers: api.assertion({ sub: 'laptop' }), body: { id: 'turn_1', text: 'no' },
  })).code, 403, 'a get-only subject cannot submit');
  assert.equal((await api.send('/v1/agents/pilot/turns/turn_1', {
    method: 'GET', headers: api.assertion({ sub: 'constructor', action: DEVICE_GET }),
  })).code, 403, 'a subject with no grant at all cannot read');
  // This listener serves one agent; a route for another agent is refused before any assertion is believed.
  assert.equal((await api.send('/v1/agents/canary/turns', {
    headers: api.assertion(), body: { id: 't', text: 'no' },
  })).code, 403);
  assert.deepEqual(api.calls, []);
});

test('device routes, methods and bodies are refused before either hook runs', { timeout: 15_000 }, async t => {
  const api = await surface(t);
  const headers = api.assertion();
  const root = '/v1/agents/pilot/turns';
  for (const path of [`${root}/`, `${root}?x=1`, '/v1/agents/%70ilot/turns']) {
    assert.equal((await api.send(path, { headers, body: { id: 't', text: 'hi' } })).code, 404, path);
  }
  // Sent verbatim rather than normalised by a client, a traversal is not a route either.
  const port = Number(new URL(api.url).port);
  assert.equal((await raw(port, '/v1/agents/pilot/../pilot/turns', {
    ...headers, 'content-type': 'application/json',
  }, JSON.stringify({ id: 't', text: 'hi' }))).code, 404);
  const wrongMethod = await api.send(root, { method: 'PUT', headers, body: { id: 't', text: 'hi' } });
  assert.equal(wrongMethod.code, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'POST');
  const readMethod = await api.send(`${root}/turn_1`, { method: 'POST', headers, body: {} });
  assert.equal(readMethod.code, 405);
  assert.equal(readMethod.headers.get('allow'), 'GET');
  assert.equal((await raw(port, `${root}/turn_1`, {
    ...headers, 'content-type': 'application/json', 'content-length': '1',
  }, 'x', 'GET')).code, 400, 'a read carries no body');
  assert.equal((await api.send(root, { headers: { ...headers, 'content-type': 'text/plain' }, body: '{}' })).code, 415);
  for (const body of ['', 'null', '{', '[]', JSON.stringify({ id: '../turn', text: 'hi' }), JSON.stringify({ id: 'x', text: ' ' }),
    JSON.stringify({ id: 'x', text: 'a'.repeat(4001) }), JSON.stringify({ id: 'x', text: 'ok', subject: 'laptop' }),
    Buffer.concat([Buffer.from('{"id":"x","text":"'), Buffer.from([0xc0, 0x80]), Buffer.from('"}')])]) {
    assert.equal((await api.send(root, { headers, body })).code, 400, String(body));
  }
  const oversized = 'a'.repeat(32 * 1024 + 1);
  assert.equal((await raw(port, root, {
    ...headers, 'content-type': 'application/json', 'content-length': oversized.length,
  }, oversized)).code, 413);
  assert.deepEqual(api.calls, []);
});

test('a submission presenting an admission token that does not verify is refused before anything is admitted', { timeout: 15_000 }, async t => {
  const api = await surface(t);
  const body = { id: 'turn_1', text: 'Hello' };
  const mint = (overrides = {}) => authority.mint({
    turn: turnKey('tablet', 'turn_1'), owner: 'device:tablet', agent: agentId, input: 'Hello', ...overrides,
  });
  // The token is verified here, before the hook - not stored and checked later. Each of these would previously have been
  // filed as a turn with "no runtime authority", which is a silent downgrade of a privileged claim.
  const refused = {
    anotherTurn: mint({ turn: turnKey('tablet', 'turn_2') }),
    anotherSubject: mint({ owner: 'device:laptop' }),
    anotherInput: mint({ input: 'Something else entirely' }),
    notAToken: 'not-a-token',
    tampered: `${mint().slice(0, -4)}AAAA`,
  };
  for (const [name, token] of Object.entries(refused)) {
    const answer = await api.send('/v1/agents/pilot/turns', { headers: { ...api.assertion(), [ADMISSION_HEADER]: token }, body });
    assert.equal(answer.code, 403, name);
    assert.deepEqual(answer.body, { error: 'forbidden' }, name);
  }
  assert.deepEqual(api.calls, [], 'nothing reached the hook, so nothing was admitted');
  assert.deepEqual(api.tokens, [], 'and no token was stored');

  // The token that does verify is the one handed to the hook, by value and unchanged - the relay's token, not a copy the
  // pod made up.
  const valid = mint();
  assert.equal((await api.send('/v1/agents/pilot/turns', { headers: { ...api.assertion(), [ADMISSION_HEADER]: valid }, body })).code, 200);
  assert.deepEqual(api.tokens, [valid]);
});

test('a presented token is the only one verified, and a request without one is refused rather than given the stored one', { timeout: 20_000 }, async t => {
  const api = await surface(t);
  const text = 'Open the garage';
  const id = 'garage';
  const scoped = createHash('sha256').update(JSON.stringify(['web', 'alice', agentId, id])).digest('hex');
  // The relay admitted this turn and the worker stored the token it minted. A from-scratch token, valid for this very turn,
  // and one that does not verify for it: the point is which of the two the route acts on when a caller presents one.
  const stored = authority.mint({ turn: scoped, owner: 'alice', agent: agentId, input: text });
  api.store.admit({ owner: 'alice', agent: agentId, clientId: id, piTurn: scoped, text, admission: stored });
  const row = api.store.row({ owner: 'alice', agent: agentId, id });
  assert.equal(row.id, scoped);
  const { key } = await pair(api);
  const polling = api.send('/v1/runtime/poll', { headers: { authorization: `Bearer ${key}` }, body: {} });
  await online(api, 'beast-test');

  // A caller that presents a token cannot have the stored one substituted for it: an unverifiable token is a refusal, even
  // though a perfectly valid stored token exists for this turn. Each of these would previously have dispatched.
  const invocation = { turn: scoped, target: 'beast-test', command: 'hostname', timeoutMs: 5000 };
  const refused = {
    anotherInput: authority.mint({ turn: scoped, owner: 'alice', agent: agentId, input: `${text} ` }),
    anotherOwner: authority.mint({ turn: scoped, owner: 'bob', agent: agentId, input: text }),
    notAToken: 'not-a-token',
  };
  for (const [name, token] of Object.entries(refused)) {
    const answer = await api.send('/v1/runtime/execute', { worker: true, headers: { [ADMISSION_HEADER]: token }, body: invocation });
    assert.equal(answer.code, 403, name);
    assert.deepEqual(answer.body, { error: 'request rejected' }, name);
  }
  // Nor is a request that presents nothing accepted: the HTTP route is a caller with a credential, and only the in-pod tool
  // has none. Answering it with the stored token would be the same confused deputy by another route.
  assert.equal((await api.send('/v1/runtime/execute', { worker: true, headers: {}, body: invocation })).code, 403);
  // Nothing above reached the paired device, which is what the waiting poll says.
  assert.deepEqual((await polling).body, { job: null });

  // The in-pod tool presents no header at all and is the one caller allowed the token stored with the row: it still works.
  const polling2 = api.send('/v1/runtime/poll', { headers: { authorization: `Bearer ${key}` }, body: {} });
  await online(api, 'beast-test');
  const executing = api.execute({ turn: scoped, target: 'beast-test', command: 'hostname', timeoutMs: 5000 });
  const { body: polled } = await polling2;
  assert.equal(polled.job.command, 'hostname');
  assert.equal((await api.send('/v1/runtime/result', {
    headers: { authorization: `Bearer ${key}` }, body: { id: polled.job.id, exitCode: 0, output: 'beast\n', timedOut: false },
  })).code, 200);
  assert.deepEqual(await executing, { status: 'completed', exitCode: 0, output: 'beast\n', timedOut: false });
});

// Execution authority is pinned to the admission that carried it (design §4 "Runtime execution"). A relay that re-mints on
// a replayed `PUT` can produce a token that verifies for this very turn at any time while it is still pending, so a token
// by itself no longer proves the admission it claims: only the one stored with the row does. That is also what lets a
// receipt be bounded by a single token window rather than by an unbounded supply of fresh authority.
test('only the token stored at admission authorises an execution, never one minted later for the same turn', { timeout: 20_000 }, async t => {
  const api = await surface(t);
  const text = 'Lock the door';
  const row = seedRow(api.store, { id: 'remint', text });
  const stored = row.admission;
  const { key } = await pair(api);
  const polling = api.send('/v1/runtime/poll', { headers: { authorization: `Bearer ${key}` }, body: {} });
  await online(api, 'beast-test');
  const invocation = { turn: row.id, target: 'beast-test', command: 'hostname', timeoutMs: 5000 };

  // A later mint for the same turn, owner, agent and input. It verifies on its own terms - a relay could mint it, and a
  // worker would accept its window, signature and claims - and it still authorises nothing, because it is not the token
  // this admission carried. Only the window differs, which is enough to tell the two apart.
  const reminted = authority.mint({ turn: row.id, owner: 'alice', agent: agentId, input: text, ttlMs: 60_000 });
  assert.notEqual(reminted, stored);
  assert.equal(authority.verify({ token: reminted, turn: row.id, agent: agentId, input: text }).owner, 'alice');
  const refused = await api.send('/v1/runtime/execute', {
    worker: true, headers: { [ADMISSION_HEADER]: reminted }, body: invocation,
  });
  assert.equal(refused.code, 403);
  assert.deepEqual(refused.body, { error: 'request rejected' });
  assert.deepEqual((await polling).body, { job: null }, 'nothing was dispatched on the strength of a later mint');

  // The admission's own token still works over the same route, for the same invocation.
  const polling2 = api.send('/v1/runtime/poll', { headers: { authorization: `Bearer ${key}` }, body: {} });
  await online(api, 'beast-test');
  const executing = api.send('/v1/runtime/execute', {
    worker: true, headers: { [ADMISSION_HEADER]: stored }, body: invocation,
  });
  const { body: polled } = await polling2;
  assert.equal(polled.job.command, 'hostname');
  assert.equal((await api.send('/v1/runtime/result', {
    headers: { authorization: `Bearer ${key}` }, body: { id: polled.job.id, exitCode: 0, output: 'locked\n', timedOut: false },
  })).code, 200);
  assert.deepEqual((await executing).body, { status: 'completed', exitCode: 0, output: 'locked\n', timedOut: false });
});

test('a live turn executes once on a paired runtime, and the invocation receipt refuses the replay', { timeout: 20_000 }, async t => {
  const api = await surface(t);
  const row = seedRow(api.store, { id: 'lamp', text: 'Switch on the lamp' });
  const token = row.admission;
  const { key, enrolled } = await pair(api);
  assert.equal(enrolled.code, 200, JSON.stringify(enrolled.body));
  assert.equal(enrolled.body.name, 'beast-test');

  const invocation = { turn: row.id, target: 'beast-test', command: 'hostname', timeoutMs: 5000 };
  const headers = { [ADMISSION_HEADER]: token };
  // Offline is neither a refusal nor a dispatch, so no receipt is written and a retry of the same command is safe.
  assert.deepEqual((await api.send('/v1/runtime/execute', { worker: true, headers, body: invocation })).body, { status: 'unavailable' });

  const polling = api.send('/v1/runtime/poll', { headers: { authorization: `Bearer ${key}` }, body: {} });
  await online(api, 'beast-test');
  const executing = api.send('/v1/runtime/execute', { worker: true, headers, body: invocation });
  const { body: polled } = await polling;
  assert.equal(polled.job.command, 'hostname');
  assert.equal(polled.job.timeoutMs, 5000);
  assert.equal((await api.send('/v1/runtime/result', {
    headers: { authorization: `Bearer ${key}` }, body: { id: polled.job.id, exitCode: 0, output: 'beast\n', timedOut: false },
  })).code, 200);
  assert.deepEqual((await executing).body, { status: 'completed', exitCode: 0, output: 'beast\n', timedOut: false });

  // The same turn, target, command, cwd and deadline is the same invocation: a replay inside the token's lifetime is
  // refused before it reaches the device, and a fresh poll proves the device was never asked twice.
  assert.equal((await api.send('/v1/runtime/execute', { worker: true, headers, body: invocation })).code, 409);
  assert.deepEqual((await api.send('/v1/runtime/poll', { headers: { authorization: `Bearer ${key}` }, body: {} })).body, { job: null });

  // A different command is a different invocation and is dispatched again.
  const polling2 = api.send('/v1/runtime/poll', { headers: { authorization: `Bearer ${key}` }, body: {} });
  await online(api, 'beast-test');
  const second = api.send('/v1/runtime/execute', { worker: true, headers, body: { ...invocation, command: 'uptime' } });
  const { body: polled2 } = await polling2;
  assert.equal(polled2.job.command, 'uptime');
  await api.send('/v1/runtime/result', {
    headers: { authorization: `Bearer ${key}` }, body: { id: polled2.job.id, exitCode: null, output: '', timedOut: true },
  });
  assert.deepEqual((await second).body, { status: 'completed', exitCode: null, output: '', timedOut: true });
});

test('an expired, foreign, unknown or completed turn never executes a command', { timeout: 20_000 }, async t => {
  const api = await surface(t);
  const live = seedRow(api.store, { id: 'live', text: 'Open the blinds' });
  const other = seedRow(api.store, { id: 'other', text: 'Someone else asked' });
  const done = seedRow(api.store, { id: 'finished', text: 'Already finished', state: 'done' });
  const { key } = await pair(api);
  const polling = api.send('/v1/runtime/poll', { headers: { authorization: `Bearer ${key}` }, body: {} });
  await online(api, 'beast-test');
  const tokens = {
    foreignOwner: authority.mint({ turn: live.id, owner: 'bob', agent: agentId, input: 'Open the blinds' }),
    wrongTurn: authority.mint({ turn: other.id, owner: 'alice', agent: agentId, input: 'Someone else asked' }),
    wrongAgent: authority.mint({ turn: live.id, owner: 'alice', agent: 'canary', input: 'Open the blinds' }),
    wrongInput: authority.mint({ turn: live.id, owner: 'alice', agent: agentId, input: 'Open the blinds ' }),
    // The token the finished turn was admitted with: refused by liveness, not by the token's identity.
    completed: done.admission,
    expired: stale.mint({ turn: live.id, owner: 'alice', agent: agentId, input: 'Open the blinds', ttlMs: 1000 }),
    // An approval is a different purpose and can never stand in for an admission.
    approval: authority.mintApproval({
      owner: 'alice', agent: agentId, action: 'runtime.enrol', digest: enrolDigest({ agent: agentId, code: 'x', name: 'y', key: 'z' }),
    }),
  };
  const send = token => api.send('/v1/runtime/execute', {
    worker: true, headers: { [ADMISSION_HEADER]: token }, body: { turn: live.id, target: 'beast-test', command: 'rm -rf ~/notes' },
  });
  assert.equal((await api.send('/v1/runtime/execute', {
    worker: true, headers: {}, body: { turn: live.id, target: 'beast-test', command: 'hostname' },
  })).code, 403, 'a missing token is refused');
  for (const [name, token] of Object.entries(tokens)) {
    assert.equal((await send(token)).code, 403, `${name} is refused`);
  }
  // A turn this worker does not hold is refused too, and every refusal above is the same 403 body.
  const unknown = await api.send('/v1/runtime/execute', {
    worker: true, headers: { [ADMISSION_HEADER]: tokens.wrongTurn },
    body: { turn: '0'.repeat(64), target: 'beast-test', command: 'hostname' },
  });
  assert.equal(unknown.code, 403);
  assert.deepEqual(unknown.body, { error: 'request rejected' });
  for (const body of [{}, { turn: live.id }, { turn: live.id, target: 'Beast', command: 'hostname' },
    { turn: live.id, target: 'beast-test', command: ' ' }, { turn: live.id, target: 'beast-test', command: 'x', timeoutMs: 10 },
    { turn: live.id, target: 'beast-test', command: 'x', extra: 1 }]) {
    assert.equal((await api.send('/v1/runtime/execute', {
      worker: true, headers: { [ADMISSION_HEADER]: tokens.foreignOwner }, body,
    })).code, 400, JSON.stringify(body));
  }
  // Nothing above reached the paired device: the poll it is holding has no job.
  assert.deepEqual((await polling).body, { job: null });
});

// Liveness is the turn service's answer, so an execution must refuse on anything that is not a live submission - including a
// lookup that fails, which is silence and never an assumption. Proven here at the unit level: the end-to-end case below
// covers a turn Pi finished without a read, and these are the two answers a service can give that are not `pending`.
test('an execution is refused when the turn service throws or answers anything but pending', { timeout: 20_000 }, async t => {
  const answers = {
    throwing: async () => { throw new Error('the turn service is unavailable'); },
    done: async () => 'done',
    queued: async () => 'queued',
    nothing: async () => undefined,
  };
  for (const [label, turnState] of Object.entries(answers)) {
    const api = await surface(t, { turnState });
    const row = seedRow(api.store, { id: `state-${label}`, text: 'Open the gate' });
    const { key } = await pair(api);
    const polling = api.send('/v1/runtime/poll', { headers: { authorization: `Bearer ${key}` }, body: {} });
    await online(api, 'beast-test');
    const answer = await api.send('/v1/runtime/execute', {
      worker: true, headers: { [ADMISSION_HEADER]: row.admission },
      body: { turn: row.id, target: 'beast-test', command: 'hostname', timeoutMs: 5000 },
    });
    assert.equal(answer.code, 403, label);
    assert.deepEqual((await polling).body, { job: null }, `${label} dispatched nothing`);
    // Nothing was dispatched, so no receipt was taken: a later attempt is not a replay of work that never happened.
    assert.equal(api.store.db.prepare('SELECT count(*) AS rows FROM runtime_receipts').get().rows, 0, label);
  }
});

// The receipt is what stops a replay, so it can only be dropped once no token could still authorise its invocation. The
// count bound this replaced evicted the oldest rows whenever the table grew past a fixed size, which could drop a receipt
// minutes inside its token's life - and then the same command could run twice on a paired machine. Age is now the only
// bound, and the two halves below are the two directions of that: traffic cannot evict a live receipt, and a receipt past
// the token window is pruned.
test('a receipt outlives any amount of traffic and is pruned by age only', { timeout: 30_000 }, async t => {
  const api = await surface(t);
  const row = seedRow(api.store, { id: 'receipts', text: 'Check the printer' });
  const token = row.admission;
  const { key } = await pair(api);
  const headers = { [ADMISSION_HEADER]: token };
  const receiptCount = () => api.store.db.prepare('SELECT count(*) AS rows FROM runtime_receipts').get().rows;
  const hasReceipt = digest => api.store.db.prepare('SELECT id FROM runtime_receipts WHERE digest=?').get(digest) !== undefined;
  const receipts = api.store.db.prepare('INSERT INTO runtime_receipts(id,turn,target,digest,created_at) VALUES(?,?,?,?,?)');
  // One round of an execution on the paired device: the poll is answered by this test, so the invocation completes.
  const runOnce = async command => {
    const polling = api.send('/v1/runtime/poll', { headers: { authorization: `Bearer ${key}` }, body: {} });
    await online(api, 'beast-test');
    const executing = api.send('/v1/runtime/execute', {
      worker: true, headers, body: { turn: row.id, target: 'beast-test', command, timeoutMs: 5000 },
    });
    const { body: polled } = await polling;
    assert.equal(polled.job.command, command);
    assert.equal((await api.send('/v1/runtime/result', {
      headers: { authorization: `Bearer ${key}` }, body: { id: polled.job.id, exitCode: 0, output: 'ok\n', timedOut: false },
    })).code, 200);
    assert.deepEqual((await executing).body, { status: 'completed', exitCode: 0, output: 'ok\n', timedOut: false });
  };
  // The receipt's identity, derived the way the module derives it from the invocation.
  const digestOf = command => createHash('sha256')
    .update(JSON.stringify(['manolo.runtime.execute', row.id, 'beast-test', command, null, 5000])).digest('hex');

  await runOnce('hostname');
  const first = digestOf('hostname');
  assert.ok(hasReceipt(first));

  // A busy worker: far more receipts than the old fixed bound allowed, all younger than the first one and all still inside
  // the token window. Under a count bound this traffic evicts the first receipt while its token still verifies.
  // Commit the fixture in one transaction: 5000 synchronous commits can block the event loop past HTTP keep-alive.
  const at = Date.now();
  api.store.db.exec('BEGIN');
  for (let index = 0; index < 5000; index += 1) {
    receipts.run(`filler-${index}`, row.id, 'beast-test', String(index).padStart(64, '0'), at);
  }
  api.store.db.exec('COMMIT');
  assert.ok(receiptCount() > 4096, 'more receipts than the removed count bound');
  // Any further invocation is a `takeReceipt` call, which is where the count bound used to evict the oldest rows.
  await runOnce('uptime');
  assert.ok(hasReceipt(first), 'the first invocation’s receipt survived the traffic');
  assert.equal((await api.send('/v1/runtime/execute', {
    worker: true, headers, body: { turn: row.id, target: 'beast-test', command: 'hostname', timeoutMs: 5000 },
  })).code, 409, 'and the invocation it protects is still refused as a replay');

  // The other direction: a receipt has to outlive the one token that could still authorise its invocation, which is a token
  // minted on the relay's clock and accepted on this one - a maximum lifetime with the widest skew at both ends. A receipt
  // just inside that window is kept even though it is older than the lifetime alone; past it, nothing could verify and it is
  // dropped by the next invocation.
  const window = MAX_TTL_MS + 2 * MAX_SKEW_MS;
  const young = 'd'.repeat(64);
  receipts.run('young', row.id, 'beast-test', young, at - (MAX_TTL_MS + MAX_SKEW_MS) - 1000);
  const expired = 'e'.repeat(64);
  receipts.run('expired', row.id, 'beast-test', expired, at - window - 1000);
  assert.ok(hasReceipt(young));
  assert.ok(hasReceipt(expired));
  await runOnce('whoami');
  assert.equal(hasReceipt(expired), false, 'an expired receipt is pruned by age');
  assert.ok(hasReceipt(young), 'a receipt inside the longest token window is not');
  assert.ok(hasReceipt(first), 'nor is one well inside it');
});

test('a command handed off ambiguously is never repeated to a reconnecting companion', { timeout: 20_000 }, async t => {
  const api = await surface(t);
  const row = seedRow(api.store, { id: 'handoff', text: 'Restart the printer' });
  const token = row.admission;
  const { key } = await pair(api);
  const polling = api.send('/v1/runtime/poll', { headers: { authorization: `Bearer ${key}` }, body: {} });
  await online(api, 'beast-test');

  // The caller goes away after the command was handed over, so the outcome is unknown: this is the ambiguous window.
  const abort = new AbortController();
  const executing = api.send('/v1/runtime/execute', {
    worker: true, headers: { [ADMISSION_HEADER]: token }, signal: abort.signal,
    body: { turn: row.id, target: 'beast-test', command: 'printer-restart', timeoutMs: 5000 },
  }).catch(error => error);
  const { body: polled } = await polling;
  assert.equal(polled.job.command, 'printer-restart');
  abort.abort();
  assert.ok((await executing) instanceof Error, 'the caller lost the answer, not the command');

  // A reconnecting companion is told the device is busy rather than handed the same command again.
  assert.equal((await api.send('/v1/runtime/poll', { headers: { authorization: `Bearer ${key}` }, body: {} })).code, 409);
  // The outstanding invocation can still be answered, which is what frees the device.
  assert.equal((await api.send('/v1/runtime/result', {
    headers: { authorization: `Bearer ${key}` }, body: { id: polled.job.id, exitCode: 0, output: '', timedOut: false },
  })).code, 200);
  // And an idle poll now has nothing to give, even though the caller never saw the first answer.
  assert.deepEqual((await api.send('/v1/runtime/poll', { headers: { authorization: `Bearer ${key}` }, body: {} })).body, { job: null });
});

test('a claim is the record the owner confirms, and an approval is only good for that claim', { timeout: 15_000 }, async t => {
  const api = await surface(t);
  const key = randomKey();
  const minted = await api.send('/api/runtimes/enroll', { worker: true, headers: { [OWNER_HEADER]: 'alice' }, body: {} });
  const { code } = minted.body;
  const digestFor = (name, deviceKey) => enrolDigest({ agent: agentId, code, name, key: deviceKey });
  const approvalFor = (name, deviceKey) => authority.mintApproval({
    owner: 'alice', agent: agentId, action: 'runtime.enrol', digest: digestFor(name, deviceKey),
  });

  // The first device to present a live code fixes the claim - its own name and key - and no approval exists anywhere yet.
  const first = await api.send('/v1/runtime/enroll', { body: { code, name: 'beast-test', key } });
  assert.equal(first.code, 428, JSON.stringify(first.body));
  assert.equal(first.body.status, 'approval_required');
  assert.match(first.body.pairingId, /^[0-9a-f-]{36}$/);
  // The same device asking again is answered with the same claim, so a retrying companion and a reloading workspace agree.
  assert.deepEqual((await api.send('/v1/runtime/enroll', { body: { code, name: 'beast-test', key } })).body, first.body);
  // A second device presenting the same code cannot take the claim over: the material the owner is looking at is fixed.
  const rival = randomKey();
  assert.equal((await api.send('/v1/runtime/enroll', { body: { code, name: 'other-device', key: rival } })).code, 409);
  // Nor can an approval - even one minted for the rival's material, and even one minted for the claim - enrol it: the
  // approval is verified against the claim the worker recorded, not against the body that arrived with it.
  for (const token of [approvalFor('other-device', rival), approvalFor('beast-test', key)]) {
    assert.equal((await api.send('/v1/runtime/enroll', {
      headers: { [APPROVAL_HEADER]: token }, body: { code, name: 'other-device', key: rival },
    })).code, 409);
  }
  // The approval for the recorded claim enrols it, once.
  const enrolled = await api.send('/v1/runtime/enroll', {
    headers: { [APPROVAL_HEADER]: approvalFor('beast-test', key) }, body: { code, name: 'beast-test', key },
  });
  assert.equal(enrolled.code, 200, JSON.stringify(enrolled.body));
  assert.equal(enrolled.body.name, 'beast-test');
  // Spent: the claim and the code are gone, so the same approval enrols nothing a second time.
  assert.equal((await api.send('/v1/runtime/enroll', {
    headers: { [APPROVAL_HEADER]: approvalFor('beast-test', key) }, body: { code, name: 'beast-test', key },
  })).code, 401);
  const list = await api.send('/api/runtimes', { method: 'GET', worker: true, headers: { [OWNER_HEADER]: 'alice' } });
  assert.deepEqual(list.body.runtimes.map(({ name }) => name), ['beast-test']);
});

test('the owner can refuse a claim, and refusing it spends the code', { timeout: 15_000 }, async t => {
  const api = await surface(t);
  const key = randomKey();
  const { code } = (await api.send('/api/runtimes/enroll', { worker: true, headers: { [OWNER_HEADER]: 'alice' }, body: {} })).body;
  const parked = await api.send('/v1/runtime/enroll', { body: { code, name: 'beast-test', key } });
  assert.equal(parked.code, 428);
  const deny = (id, owner) => api.send(`/api/runtimes/pending/${id}/deny`, { worker: true, headers: { [OWNER_HEADER]: owner }, body: {} });

  // An id nobody holds is refused, and so is a refusal asserted by an owner the code was not minted for.
  assert.equal((await deny('0'.repeat(36), 'alice')).code, 404);
  assert.equal((await deny(parked.body.pairingId, 'bob')).code, 404);
  assert.equal((await deny(parked.body.pairingId, 'alice')).code, 200);
  // Refusing is final for the claim and for the code: the same claim cannot be refused twice, the approval that would have
  // enrolled it now fails, and the code cannot be presented by another device either.
  assert.equal((await deny(parked.body.pairingId, 'alice')).code, 404);
  const approval = authority.mintApproval({
    owner: 'alice', agent: agentId, action: 'runtime.enrol', digest: enrolDigest({ agent: agentId, code, name: 'beast-test', key }),
  });
  assert.equal((await api.send('/v1/runtime/enroll', {
    headers: { [APPROVAL_HEADER]: approval }, body: { code, name: 'beast-test', key },
  })).code, 401);
  assert.equal((await api.send('/v1/runtime/enroll', { body: { code, name: 'other', key: randomKey() } })).code, 401);
  const list = await api.send('/api/runtimes', { method: 'GET', worker: true, headers: { [OWNER_HEADER]: 'alice' } });
  assert.deepEqual(list.body.runtimes, [], 'the refused device is not paired');
});

test('an expired claim cannot be approved, and it is forgotten rather than kept', { timeout: 15_000 }, async t => {
  let at = Date.now();
  const api = await surface(t, { now: () => at });
  const key = randomKey();
  const { code } = (await api.send('/api/runtimes/enroll', { worker: true, headers: { [OWNER_HEADER]: 'alice' }, body: {} })).body;
  const parked = await api.send('/v1/runtime/enroll', { body: { code, name: 'beast-test', key } });
  assert.equal(parked.code, 428);
  const approval = authority.mintApproval({
    owner: 'alice', agent: agentId, action: 'runtime.enrol', digest: enrolDigest({ agent: agentId, code, name: 'beast-test', key }),
  });
  // Past the code's own lifetime the claim is expired with it: the approval authorises material that is no longer pending.
  at += 10 * 60_000 + 1000;
  assert.equal((await api.send('/v1/runtime/enroll', {
    headers: { [APPROVAL_HEADER]: approval }, body: { code, name: 'beast-test', key },
  })).code, 401);
  assert.equal((await api.send(`/api/runtimes/pending/${parked.body.pairingId}/deny`, {
    worker: true, headers: { [OWNER_HEADER]: 'alice' }, body: {},
  })).code, 404);
  const list = await api.send('/api/runtimes', { method: 'GET', worker: true, headers: { [OWNER_HEADER]: 'alice' } });
  assert.deepEqual(list.body.runtimes, []);
});

test('a long poll with nothing to hand over answers an empty job inside its timeout', { timeout: 15_000 }, async t => {
  const api = await surface(t, { pollMs: 150 });
  const { key } = await pair(api);
  const started = Date.now();
  assert.deepEqual((await api.send('/v1/runtime/poll', { headers: { authorization: `Bearer ${key}` }, body: {} })).body, { job: null });
  assert.ok(Date.now() - started >= 100, 'the poll waits rather than answering immediately');
  // A poll is single-flight per device: a second one while the first is waiting is refused, not queued.
  const first = api.send('/v1/runtime/poll', { headers: { authorization: `Bearer ${key}` }, body: {} });
  await online(api, 'beast-test');
  assert.equal((await api.send('/v1/runtime/poll', { headers: { authorization: `Bearer ${key}` }, body: {} })).code, 409);
  assert.deepEqual((await first).body, { job: null });
});

test('a companion reports the RTK it found with each poll, and only a version is accepted', { timeout: 15_000 }, async t => {
  const api = await surface(t, { pollMs: 60 });
  const { key, name } = await pair(api);
  const poll = body => api.send('/v1/runtime/poll', { headers: { authorization: `Bearer ${key}` }, body });

  // A machine without RTK says nothing, and the pod therefore knows nothing to dispatch an RTK command to.
  assert.deepEqual((await poll({})).body, { job: null });
  assert.equal(api.rtk(name), undefined);

  assert.deepEqual((await poll({ rtk: '1.3.0' })).body, { job: null });
  assert.equal(api.rtk(name), '1.3.0');

  // The field is a version this worker can read, and a body it cannot read as a capability is refused before anything is
  // dispatched - and leaves the last report standing rather than clearing it.
  for (const body of [{ rtk: 'not a version' }, { rtk: 1 }, { other: '1.3.0' }]) {
    assert.equal((await poll(body)).code, 400, JSON.stringify(body));
  }
  assert.equal(api.rtk(name), '1.3.0');

  // A machine that loses RTK stops advertising by sending a bare poll.
  assert.deepEqual((await poll({})).body, { job: null });
  assert.equal(api.rtk(name), undefined);
  // An unknown target answers nothing at all, exactly as it does for execution.
  assert.equal(api.rtk('no-such-machine'), undefined);
});

test('pairing needs the owner approval of the exact fields, is single use, and does not survive a restart', { timeout: 20_000 }, async t => {
  const api = await surface(t);
  const key = randomKey();
  const minted = await api.send('/api/runtimes/enroll', { worker: true, headers: { [OWNER_HEADER]: 'alice' }, body: {} });
  assert.equal(minted.code, 200);
  const { code } = minted.body;
  const exact = enrolDigest({ agent: agentId, code, name: 'beast-test', key });
  const approval = ({ action = 'runtime.enrol', digest = exact, owner = 'alice', agent = agentId, mints = authority, ttlMs } = {}) =>
    mints.mintApproval({ owner, agent, action, digest, ...(ttlMs !== undefined && { ttlMs }) });

  // A pairing request with no approval is no longer refused: it is *parked*. Nothing about this device has reached the
  // owner, so there is nothing an owner could have sanctioned - the worker records the claim the owner will be shown and
  // answers 428 with the id their decision names (design §14.22). This is the assertion that used to demand a 403.
  const body = { code, name: 'beast-test', key };
  const unapproved = await api.send('/v1/runtime/enroll', { headers: {}, body });
  assert.equal(unapproved.code, 428, JSON.stringify(unapproved.body));
  assert.equal(unapproved.body.status, 'approval_required');
  assert.match(unapproved.body.pairingId, /^[0-9a-f-]{36}$/);

  // A malformed approval, the wrong purpose, another owner, another action and a different pairing request are all refused,
  // and none of them spends the code: the claim recorded above is still the one the owner can approve.
  const refusals = [
    { [APPROVAL_HEADER]: 'not-a-token' },
    { [APPROVAL_HEADER]: approval({ action: 'dashboard.publish' }) },
    { [APPROVAL_HEADER]: approval({ owner: 'mallory' }) },
    { [APPROVAL_HEADER]: approval({ action: 'runtime.revoke' }) },
    { [APPROVAL_HEADER]: approval({ digest: enrolDigest({ agent: agentId, code, name: 'other-name', key }) }) },
    { [APPROVAL_HEADER]: approval({ digest: enrolDigest({ agent: agentId, code, name: 'beast-test', key: randomKey() }) }) },
    { [APPROVAL_HEADER]: approval({ digest: '0'.repeat(64) }) },
    { [APPROVAL_HEADER]: approval({ agent: 'canary' }) },
    { [APPROVAL_HEADER]: approval({ mints: stale, ttlMs: 1000 }) },
    // An admission is not an approval, even for the same owner and the same agent.
    { [APPROVAL_HEADER]: authority.mint({ turn: 'turn-1', owner: 'alice', agent: agentId, input: 'pair' }) },
  ];
  for (const headers of refusals) {
    assert.equal((await api.send('/v1/runtime/enroll', { headers, body })).code, 403, JSON.stringify(headers));
  }

  const enrolled = await api.send('/v1/runtime/enroll', { headers: { [APPROVAL_HEADER]: approval() }, body });
  assert.equal(enrolled.code, 200, JSON.stringify(enrolled.body));
  assert.equal(enrolled.body.name, 'beast-test');
  // Single use: the code is spent, so the same pairing - approval and all - cannot pair a second device.
  assert.equal((await api.send('/v1/runtime/enroll', { headers: { [APPROVAL_HEADER]: approval() }, body })).code, 401);

  // A restart is a new process: the paired device is on the volume, the pending code is not. A pairing started before the
  // restart cannot be completed after it - the behaviour the relay had, kept deliberately (§10).
  const interrupted = await api.send('/api/runtimes/enroll', { worker: true, headers: { [OWNER_HEADER]: 'alice' }, body: {} });
  const pending = interrupted.body.code;
  const pendingKey = randomKey();
  const afterRestart = approval({ digest: enrolDigest({ agent: agentId, code: pending, name: 'stale', key: pendingKey }) });
  api.restart();
  assert.equal((await api.send('/v1/runtime/enroll', {
    headers: { [APPROVAL_HEADER]: afterRestart }, body: { code: pending, name: 'stale', key: pendingKey },
  })).code, 401);
  const list = await api.send('/api/runtimes', { method: 'GET', worker: true, headers: { [OWNER_HEADER]: 'alice' } });
  assert.deepEqual(list.body.runtimes, [{ id: enrolled.body.id, name: 'beast-test', online: false }]);

  // §10/S1: a pre-existing companion keeps working across a worker restart. The pairing is on the volume, so the key it
  // already holds still authenticates after the restart, it comes back online on the same route, and a valid admission
  // executes on it - no re-pairing and no new origin.
  const row = seedRow(api.store, { id: 'after-restart', text: 'Set the thermostat' });
  const token = row.admission;
  const polling = api.send('/v1/runtime/poll', { headers: { authorization: `Bearer ${key}` }, body: {} });
  await online(api, 'beast-test');
  const executing = api.send('/v1/runtime/execute', {
    worker: true, headers: { [ADMISSION_HEADER]: token },
    body: { turn: row.id, target: 'beast-test', command: 'hostname', timeoutMs: 5000 },
  });
  const { body: polled } = await polling;
  assert.equal(polled.job.command, 'hostname');
  assert.equal((await api.send('/v1/runtime/result', {
    headers: { authorization: `Bearer ${key}` }, body: { id: polled.job.id, exitCode: 0, output: 'beast\n', timedOut: false },
  })).code, 200);
  assert.deepEqual((await executing).body, { status: 'completed', exitCode: 0, output: 'beast\n', timedOut: false });
});

test('revocation is owner-approval bound and takes the device out of every surface', { timeout: 20_000 }, async t => {
  const api = await surface(t);
  const { key, enrolled } = await pair(api);
  const id = enrolled.body.id;
  const approve = (owner = 'alice', action = 'runtime.revoke', device = id) => authority.mintApproval({
    owner, agent: agentId, action, digest: revokeDigest({ agent: agentId, id: device }),
  });
  const revoke = headers => api.send(`/api/runtimes/${id}/revoke`, {
    worker: true, headers: { [OWNER_HEADER]: 'alice', ...headers }, body: {},
  });
  assert.equal((await revoke({})).code, 403, 'a revocation without an approval is refused');
  assert.equal((await revoke({ [APPROVAL_HEADER]: approve('alice', 'runtime.revoke', '00000000-0000-0000-0000-000000000000') })).code, 403,
    'an approval for another device is refused');
  assert.equal((await revoke({ [APPROVAL_HEADER]: approve('alice', 'runtime.enrol') })).code, 403,
    'an approval for pairing is not an approval to revoke');
  assert.equal((await revoke({ [APPROVAL_HEADER]: approve('mallory') })).code, 403,
    'an owner this worker does not serve cannot spend a valid approval');

  const polling = api.send('/v1/runtime/poll', { headers: { authorization: `Bearer ${key}` }, body: {} });
  await online(api, 'beast-test');
  assert.equal((await api.send(`/api/runtimes/${id}/revoke`, {
    worker: true, headers: { [OWNER_HEADER]: 'alice', [APPROVAL_HEADER]: approve() }, body: {},
  })).code, 200);
  // The waiting companion is released rather than left holding a device that no longer exists, and its key is dead.
  assert.deepEqual((await polling).body, { job: null });
  assert.equal((await api.send('/v1/runtime/poll', { headers: { authorization: `Bearer ${key}` }, body: {} })).code, 401);
  assert.deepEqual((await api.send('/api/runtimes', {
    method: 'GET', worker: true, headers: { [OWNER_HEADER]: 'alice' },
  })).body, { runtimes: [] });
  // §10/S1's "an unpairing is refused": once a device is unpaired nothing executes on it, and because an unknown target is
  // never dispatched no receipt is written - so repeating the same command is still `unavailable`, never a replay.
  const row = seedRow(api.store, { id: 'after-revoke', text: 'Water the plants' });
  const token = row.admission;
  const invocation = {
    worker: true, headers: { [ADMISSION_HEADER]: token },
    body: { turn: row.id, target: 'beast-test', command: 'hostname' },
  };
  assert.deepEqual((await api.send('/v1/runtime/execute', invocation)).body, { status: 'unavailable' });
  assert.deepEqual((await api.send('/v1/runtime/execute', invocation)).body, { status: 'unavailable' });
  assert.equal((await api.send('/v1/runtime/poll', { headers: { authorization: `Bearer ${key}` }, body: {} })).code, 401);
});

test('the owner routes belong to the relay-asserted owner, and a grant cannot name an action that does not exist', { timeout: 15_000 }, async t => {
  const api = await surface(t);
  for (const headers of [{}, { [OWNER_HEADER]: 'mallory' }, { [OWNER_HEADER]: 'not an owner!' }]) {
    assert.equal((await api.send('/api/runtimes', { method: 'GET', worker: true, headers })).code, 403);
    assert.equal((await api.send('/api/runtimes/enroll', { worker: true, headers })).code, 403);
  }
  // Construction is where trusted configuration is checked: a grant of an action this module cannot perform and a bare
  // hook are refused before a listener exists. The issuer's key set is no longer this module's to validate - a device
  // credential is verified by the relay ingress, whose own construction checks that key set
  // (`test/relay-proxy.test.mjs`) - so a config that carries one here is accepted and not read.
  const keys = [{ ...generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }), kid: 'active' }];
  const create = overrides => createWorkerDevice({
    agent: agentId, owners: new Set(['alice']), admission, runtime: false, turnKey,
    device: { grants: { tablet: { pilot: ['submit', 'get'] } }, submit() {}, get() {}, ...overrides },
  });
  assert.doesNotThrow(() => create({ grants: {} }), 'a device with no grants at all is a valid configuration');
  assert.doesNotThrow(() => create({ issuer, audience, keys }), 'the relay half of a shared device file is accepted');
  assert.throws(() => create({ grants: { tablet: { pilot: ['scan'] } } }), TypeError);
  assert.throws(() => create({ grants: { '*': { pilot: ['submit'] } } }), TypeError);
  assert.throws(() => create({ grants: { tablet: { '*': ['get'] } } }), TypeError);
  assert.throws(() => create({ grants: { tablet: { pilot: ['get', 'get'] } } }), TypeError);
  assert.throws(() => create({ submit: null }), TypeError);
  assert.throws(() => create({ get: undefined }), TypeError);
});

// Ported from the relay-side Device API test that this module replaced. The wire contract did not change when it moved
// into the worker, so these are the same assertions against the same behaviour - a caller learns that something failed,
// and never what the store behind the hook said or what it returned.
test('a device hook that fails or answers nonsense is a generic error, never a detail', { timeout: 15_000 }, async t => {
  const api = await surface(t, {
    device: {
      submit() { throw Object.assign(new Error('sensitive collision details'), { statusCode: 409 }); },
      get(_subject, _agent, id) {
        if (id === 'offline') throw Object.assign(new Error('sensitive upstream details'), { statusCode: 503 });
        if (id === 'broken') throw new Error('unexpected failure');
        return { status: 'invalid', text: 'private' };
      },
    },
  });
  const conflict = await api.send('/v1/agents/pilot/turns', { headers: api.assertion(), body: { id: 'turn_1', text: 'Hello' } });
  assert.equal(conflict.code, 409);
  assert.deepEqual(conflict.body, { error: 'turn_conflict' });
  const offline = await api.send('/v1/agents/pilot/turns/offline', {
    method: 'GET', headers: api.assertion({ action: DEVICE_GET, turn: 'offline' }),
  });
  assert.equal(offline.code, 503);
  assert.deepEqual(offline.body, { error: 'service_unavailable' });
  for (const id of ['broken', 'malformed']) {
    const response = await api.send(`/v1/agents/pilot/turns/${id}`, {
      method: 'GET', headers: api.assertion({ action: DEVICE_GET, turn: id }),
    });
    assert.equal(response.code, 500, id);
    assert.deepEqual(response.body, { error: 'internal_error' }, id);
  }
});

test('the in-pod runtime tool presents the token stored at admission, and a finished turn cannot use it', { timeout: 20_000 }, async t => {
  const api = await surface(t);
  const text = 'Switch on the lamp';
  const id = 'lamp';
  const scoped = createHash('sha256').update(JSON.stringify(['web', 'alice', agentId, id])).digest('hex');
  const token = authority.mint({ turn: scoped, owner: 'alice', agent: agentId, input: text });
  // The relay admitted the turn; the worker stored the token with the row it admitted, and the tool presents that token
  // rather than one of its own.
  api.store.admit({ owner: 'alice', agent: agentId, clientId: id, piTurn: scoped, text, admission: token });
  const row = api.store.row({ owner: 'alice', agent: agentId, id });
  assert.equal(row.id, scoped);
  assert.equal(api.store.admission({ owner: 'alice', agent: agentId, id }), token);

  // It is not part of any read: not the projection, not the history, not one history entry, not the scope lookup, and not
  // the raw row's client-facing projection.
  for (const read of [
    api.store.turn({ owner: 'alice', agent: agentId, id }),
    api.store.history({ owner: 'alice', agent: agentId }),
    api.store.entry({ owner: 'alice', agent: agentId, id }),
    api.store.scopeOf({ turnId: scoped }),
  ]) {
    assert.ok(!JSON.stringify(read).includes(token), JSON.stringify(read));
  }

  const { key } = await pair(api);
  const polling = api.send('/v1/runtime/poll', { headers: { authorization: `Bearer ${key}` }, body: {} });
  await online(api, 'beast-test');
  // Inside a live turn the tool executes, using nothing but the scope it was admitted under.
  const executing = api.execute({ turn: scoped, target: 'beast-test', command: 'hostname', timeoutMs: 5000 });
  const { body: polled } = await polling;
  assert.equal(polled.job.command, 'hostname');
  await api.send('/v1/runtime/result', {
    headers: { authorization: `Bearer ${key}` }, body: { id: polled.job.id, exitCode: 0, output: 'beast\n', timedOut: false },
  });
  assert.deepEqual(await executing, { status: 'completed', exitCode: 0, output: 'beast\n', timedOut: false });

  // A turn the relay admitted without a token has nothing to present, so it cannot execute even while it is running.
  api.store.admit({ owner: 'bob', agent: agentId, clientId: 'plain', text: 'No admission token' });
  const plain = api.store.row({ owner: 'bob', agent: agentId, id: 'plain' });
  await assert.rejects(() => api.execute({ turn: plain.id, target: 'beast-test', command: 'hostname', timeoutMs: 5000 }),
    error => error.statusCode === 403);

  // The turn finishes. The tool would still hold the token - it is not the tool's to lose - and it is refused anyway,
  // because the turn service says the submission is over, not because this worker's row happens to say so. A different
  // command, so the receipt is not the reason.
  api.store.advance({ id: row.id, state: 'done', output: 'done' });
  api.finishInPi(scoped);
  await assert.rejects(() => api.execute({ turn: scoped, target: 'beast-test', command: 'uptime', timeoutMs: 5000 }),
    error => error.statusCode === 403);
});

// The worker as it actually starts: one process, its own volume, the fixture model so a turn can be held still. What the
// unit tests above cannot show is that these routes are wired into the real listener and answered from the real store.
async function launchWorker(t, dir, env) {
  const child = spawn(process.execPath, [workerPath], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', chunk => { logs += chunk; });
  child.stderr.on('data', chunk => { logs += chunk; });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  const port = await until(() => {
    assert.equal(child.exitCode, null, logs);
    return /Manolo worker listening on (\d+)/.exec(logs)?.[1];
  }, 'the worker listener');
  const call = async (path, { method = 'GET', headers = {}, body } = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
      headers: { ...(body !== undefined && { 'content-type': 'application/json' }), ...headers },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    const type = response.headers.get('content-type') ?? '';
    return { code: response.status, body: type.startsWith('application/json') ? await response.json() : undefined };
  };
  const asWorker = owner => ({ authorization: `Bearer ${workerToken}`, ...(owner && { [OWNER_HEADER]: owner }) });
  return { call, asWorker, logs: () => logs };
}

const relayKey = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

test('the worker serves its own Device API, under the device principal and no other', { timeout: 30_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-worker-device-live-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configPath = join(dir, 'devices.json');
  // The grant list is this worker's ceiling. It is the whole of the device config the worker needs now that the credential
  // is verified at the relay ingress, and it is what a valid assertion is still checked against here.
  await writeFile(configPath, JSON.stringify({
    grants: { tablet: { [agentId]: ['submit', 'get'] }, laptop: { [agentId]: ['get'] } },
  }));
  const { call, asWorker } = await launchWorker(t, dir, {
    ...workerEnv(['owner', 'device:tablet', 'device:laptop']),
    MANOLO_DATA_DIR: join(dir, 'data'), MANOLO_MODE: 'fixture', MANOLO_AGENT_ID: agentId,
    MANOLO_AGENT_TOKEN: workerToken, MANOLO_DEVICE_CONFIG: configPath, PORT: '0',
  });
  // The relay's assertion, minted with the same published key set this worker verifies against.
  const assertion = ({ sub = 'tablet', action = DEVICE_SUBMIT, turn = 'd1' } = {}) => ({
    [DEVICE_HEADER]: authority.mintDevice({ owner: `device:${sub}`, agent: agentId, action, turnId: turn }),
  });

  // The worker admits the turn itself and files it under `device:<subject>` in the same store a browser turn goes to.
  const submitted = await call('/v1/agents/pilot/turns', {
    method: 'POST', headers: assertion(), body: { id: 'd1', text: 'Turn on the porch light' },
  });
  assert.equal(submitted.code, 200, JSON.stringify(submitted.body));
  const done = await until(async () => {
    const read = await call('/v1/agents/pilot/turns/d1', { headers: assertion({ action: DEVICE_GET }) });
    return read.code === 200 && read.body.status === 'done' ? read.body : undefined;
  }, 'the device turn to finish');
  assert.deepEqual(done, { status: 'done', text: 'Fixture: Turn on the porch light' });
  // A second subject with the same client ID has its own turn - here, none at all.
  assert.equal((await call('/v1/agents/pilot/turns/d1', { headers: assertion({ sub: 'laptop', action: DEVICE_GET }) })).code, 404);
  assert.deepEqual((await call('/v1/conversations', { headers: asWorker('device:tablet') })).body.turns
    .map(turn => [turn.id, turn.text, turn.status]), [['d1', 'Turn on the porch light', 'done']]);
  assert.deepEqual((await call('/v1/conversations', { headers: asWorker('device:laptop') })).body.turns, []);
  // The worker token is not a device credential, an assertion is not a worker credential, and a device turn is invisible
  // to the other principal.
  assert.equal((await call('/v1/agents/pilot/turns/d1', { headers: asWorker('device:tablet') })).code, 401);
  assert.equal((await call('/v1/conversations', { headers: assertion({ action: DEVICE_GET }) })).code, 401);
});

test('the worker executes on a paired runtime only while its own turn row says the turn is running', { timeout: 30_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-worker-device-live-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { call, asWorker, logs } = await launchWorker(t, dir, {
    ...workerEnv(['owner']),
    MANOLO_DATA_DIR: join(dir, 'data'), MANOLO_MODE: 'fixture', MANOLO_AGENT_ID: agentId,
    MANOLO_AGENT_TOKEN: workerToken, MANOLO_RUNTIME_AGENT: agentId, PORT: '0',
    // Command execution is gated off by default (design §13.16); this case exercises it, so it turns the gate on
    // explicitly. The default refusal is asserted in its own test below.
    MANOLO_RUNTIME_EXEC: 'on',
    // Long enough that the execution below arrives while Pi has not answered: the row, not the answer, is what admits it.
    MANOLO_FIXTURE_DELAY_MS: '1500',
  });
  const scoped = relayKey('web', 'owner', agentId, 'b1');
  const text = 'Switch on the lamp';
  const token = authority.mint({ turn: scoped, owner: 'owner', agent: agentId, input: text });
  const admitted = await call(`/v1/turns/${scoped}`, {
    method: 'PUT',
    headers: { ...asWorker('owner'), [ADMISSION_HEADER]: token },
    body: { sessionId: relayKey('web-session', 'owner', agentId), text, clientId: 'b1' },
  });
  assert.equal(admitted.code, 202, JSON.stringify(admitted.body));

  const code = (await call('/api/runtimes/enroll', { method: 'POST', headers: asWorker('owner'), body: {} })).body.code;
  const key = randomKey();
  assert.equal((await call('/v1/runtime/enroll', {
    method: 'POST',
    headers: { [APPROVAL_HEADER]: authority.mintApproval({
      owner: 'owner', agent: agentId, action: 'runtime.enrol', digest: enrolDigest({ agent: agentId, code, name: 'beast-test', key }),
    }) },
    body: { code, name: 'beast-test', key },
  })).code, 200);
  const polling = call('/v1/runtime/poll', { method: 'POST', headers: { authorization: `Bearer ${key}` }, body: {} });
  await until(async () => (await call('/api/runtimes', { headers: asWorker('owner') }))
    .body.runtimes.some(entry => entry.online), 'the paired runtime to be online');

  assert.equal((await call('/v1/runtime/execute', {
    method: 'POST', headers: { [ADMISSION_HEADER]: token },
    body: { turn: scoped, target: 'beast-test', command: 'hostname', timeoutMs: 5000 },
  })).code, 401, 'an execution is worker-authenticated');
  const executing = call('/v1/runtime/execute', {
    method: 'POST', headers: { ...asWorker(), [ADMISSION_HEADER]: token },
    body: { turn: scoped, target: 'beast-test', command: 'hostname', timeoutMs: 5000 },
  });
  const { body: polled } = await polling;
  assert.equal(polled.job.command, 'hostname');
  await call('/v1/runtime/result', {
    method: 'POST', headers: { authorization: `Bearer ${key}` },
    body: { id: polled.job.id, exitCode: 0, output: 'beast\n', timedOut: false },
  });
  assert.deepEqual((await executing).body, { status: 'completed', exitCode: 0, output: 'beast\n', timedOut: false });

  // The same invocation replayed inside the token's life is refused by its receipt, before the device is considered.
  assert.equal((await call('/v1/runtime/execute', {
    method: 'POST', headers: { ...asWorker(), [ADMISSION_HEADER]: token },
    body: { turn: scoped, target: 'beast-test', command: 'hostname', timeoutMs: 5000 },
  })).code, 409);

  // Once the turn is finished, the local row refuses a new command - a different one, so the receipt is not the reason.
  const finished = await until(async () => {
    const read = await call('/v1/turns/b1', { headers: asWorker('owner') });
    return read.code === 200 && read.body.status === 'done' ? read.body : undefined;
  }, 'the browser turn to finish');
  assert.deepEqual(withoutUsage(finished), { status: 'done', text: 'Fixture: Switch on the lamp' });
  // The admission token is what the in-pod tool presents, and it is not a turn field: no read of this turn, and no log
  // line, carries it.
  assert.ok(!JSON.stringify(finished).includes(token));
  assert.ok(!JSON.stringify((await call('/v1/conversations', { headers: asWorker('owner') })).body).includes(token));
  assert.ok(!logs().includes(token), 'the admission token never reaches a log line');
  assert.equal((await call('/v1/runtime/execute', {
    method: 'POST', headers: { ...asWorker(), [ADMISSION_HEADER]: token },
    body: { turn: scoped, target: 'beast-test', command: 'uptime', timeoutMs: 5000 },
  })).code, 403, 'a completed turn is refused by the local row');
});

// Stage 8, the deliberate gate (design §13.16, §14 row 20). Execution authority is not yet trusted to the pod, so command
// execution is off unless the operator turns it on - and a control that is off must say so. Enrolment, the long poll, the
// inventory and revocation are *not* gated: the surface is up, only a dispatch is refused.
test('command execution is gated off by default, and refuses instead of dispatching', { timeout: 20_000 }, async t => {
  const api = await surface(t, { execEnabled: false });
  const row = seedRow(api.store, { id: 'lamp', text: 'Switch on the lamp' });
  const token = row.admission;
  // Pairing still works with the gate off, which is the point: the rest of the runtime surface is untouched.
  const { key, enrolled } = await pair(api);
  assert.equal(enrolled.code, 200, JSON.stringify(enrolled.body));
  assert.equal((await api.send('/api/runtimes', { method: 'GET', worker: true, headers: { [OWNER_HEADER]: 'alice' } }))
    .body.runtimes.find(entry => entry.name === 'beast-test').online, false);

  // A poll is unanswered because nothing was handed to it: the refusal happens before any dispatch, not after.
  const polling = api.send('/v1/runtime/poll', { headers: { authorization: `Bearer ${key}` }, body: {} });
  await online(api, 'beast-test');
  const refused = await api.send('/v1/runtime/execute', {
    worker: true, headers: { [ADMISSION_HEADER]: token },
    body: { turn: row.id, target: 'beast-test', command: 'hostname', timeoutMs: 5000 },
  });
  assert.equal(refused.code, 503);
  assert.deepEqual(refused.body, { error: 'runtime_exec_disabled' });
  assert.deepEqual((await polling).body, { job: null }, 'the companion was never handed a command');

  // The in-pod entry point refuses in its own vocabulary, so the tool can say what happened rather than "outcome unknown".
  assert.deepEqual(await api.execute({ turn: row.id, target: 'beast-test', command: 'hostname', timeoutMs: 5000 }), { status: 'disabled' });

  // Nothing was recorded as a dispatch either: turning the gate on later is not a replay of a refused command.
  assert.equal(api.store.db.prepare('SELECT count(*) AS rows FROM runtime_receipts').get().rows, 0);
});

test('the in-pod tool reports a gated worker as disabled, never as an unknown outcome', { timeout: 15_000 }, async () => {
  let installed;
  const registry = { install(extension) { installed = extension; } };
  const tool = installRuntimeTools(registry, { execute: async () => ({ status: 'disabled' }) });
  assert.equal(installed.tools[0], tool);
  // The tool reads the scope of the submission its own run answers, so the double is what a tool call sees: the
  // conversation's live state (one placed input, this tool task's slot), the committed input record and its entry, and the
  // access that admission wrote for it.
  const api = {
    conversationId: 'conversation-1',
    taskId: 'task-1',
    snapshot: async (doc, conversationId, context) => {
      assert.equal(conversationId, 'conversation-1');
      assert.ok(context);
      return doc === LiveDoc
        ? { run: { inputs: ['submission-1'] }, tools: [{ taskId: 'task-1' }] }
        : doc === RuntimeAccess
          ? { slots: { 'submission-1': { submission: 'submission-1', turn: 'a'.repeat(64), targets: ['beast-test'] } } }
          : undefined;
    },
    commit: async run => run({
      submission: async id => id === 'submission-1'
        ? { id, conversationId: 'conversation-1', type: 'input', status: 'placed', requestId: 'turn-one', entry: 'entry-1' }
        : undefined,
      entry: async id => id === 'entry-1' ? { id, conversationId: 'conversation-1', kind: 'pi.user' } : undefined,
    }),
  };
  await assert.rejects(
    () => tool.execute({ target: 'beast-test', command: 'hostname' }, api, {}),
    /Runtime execution is disabled on this worker \(MANOLO_RUNTIME_EXEC\); no command was run\./,
  );
});

test('the worker starts with execution gated off unless MANOLO_RUNTIME_EXEC says otherwise', { timeout: 30_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-worker-device-gated-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // The real process, wired the way the chart wires it (no MANOLO_RUNTIME_EXEC): the default is the deployed default.
  const { call, asWorker } = await launchWorker(t, dir, {
    ...workerEnv(['owner']),
    MANOLO_DATA_DIR: join(dir, 'data'), MANOLO_MODE: 'fixture', MANOLO_AGENT_ID: agentId,
    MANOLO_AGENT_TOKEN: workerToken, MANOLO_RUNTIME_AGENT: agentId, PORT: '0',
  });
  const scoped = relayKey('web', 'owner', agentId, 'b1');
  const text = 'Switch on the lamp';
  const token = authority.mint({ turn: scoped, owner: 'owner', agent: agentId, input: text });
  assert.equal((await call(`/v1/turns/${scoped}`, {
    method: 'PUT',
    headers: { ...asWorker('owner'), [ADMISSION_HEADER]: token },
    body: { sessionId: relayKey('web-session', 'owner', agentId), text, clientId: 'b1' },
  })).code, 202);
  // The runtime surface is up: the owner can still mint a pairing code.
  assert.equal((await call('/api/runtimes/enroll', { method: 'POST', headers: asWorker('owner'), body: {} })).code, 200);
  // An execution is refused with the reason, and the worker keeps serving: the refusal is not a crash and not a hang.
  const refused = await call('/v1/runtime/execute', {
    method: 'POST', headers: { ...asWorker(), [ADMISSION_HEADER]: token },
    body: { turn: scoped, target: 'beast-test', command: 'hostname', timeoutMs: 5000 },
  });
  assert.equal(refused.code, 503);
  assert.deepEqual(refused.body, { error: 'runtime_exec_disabled' });
  assert.equal((await call('/healthz')).code, 200, 'the worker is still alive');
});

// Liveness is the turn service's answer, not this worker's projection row. The row is written when a read happens to
// refresh it, so a turn Pi has already finished can still say `submit`; the case below finishes a turn in Pi and never
// reads it, which is exactly the case that used to authorise a command.
test('a turn Pi has finished refuses an execution even though no read refreshed the row', { timeout: 30_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-worker-device-live-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { call, asWorker } = await launchWorker(t, dir, {
    ...workerEnv(['owner']),
    MANOLO_DATA_DIR: join(dir, 'data'), MANOLO_MODE: 'fixture', MANOLO_AGENT_ID: agentId,
    MANOLO_AGENT_TOKEN: workerToken, MANOLO_RUNTIME_AGENT: agentId, PORT: '0',
    MANOLO_RUNTIME_EXEC: 'on',
    // Long enough that the first execution arrives while Pi is still answering.
    MANOLO_FIXTURE_DELAY_MS: '1200',
  });
  const scoped = relayKey('web', 'owner', agentId, 'b1');
  const text = 'Switch on the lamp';
  const token = authority.mint({ turn: scoped, owner: 'owner', agent: agentId, input: text });
  assert.equal((await call(`/v1/turns/${scoped}`, {
    method: 'PUT',
    headers: { ...asWorker('owner'), [ADMISSION_HEADER]: token },
    body: { sessionId: relayKey('web-session', 'owner', agentId), text, clientId: 'b1' },
  })).code, 202);
  const execute = command => call('/v1/runtime/execute', {
    method: 'POST', headers: { ...asWorker(), [ADMISSION_HEADER]: token },
    body: { turn: scoped, target: 'beast-test', command, timeoutMs: 5000 },
  });
  // While Pi is still answering, the same route answers as a live turn does: no paired device named here, so the answer is
  // `unavailable` - not the refusal.
  assert.deepEqual((await execute('hostname')).body, { status: 'unavailable' });

  // Pi finishes the turn. Nothing reads it, so nothing refreshes the worker's row: the execution must be refused on the
  // turn service's answer rather than on the projection. A different command, so a receipt is not the reason.
  await sleep(2500);
  const refused = await execute('uptime');
  assert.equal(refused.code, 403, JSON.stringify(refused.body));

  // And the turn really had finished: reading it now says so, and the read is what would have refreshed the row the
  // refusal above could not rely on.
  assert.deepEqual(withoutUsage((await call('/v1/turns/b1', { headers: asWorker('owner') })).body),
    { status: 'done', text: 'Fixture: Switch on the lamp' });
});

// The runtime scope an admission writes belongs to the submission it created, not to the conversation: a follow-up turn
// admitted while a turn is running must not change what that turn's `runtime_exec` resolves. Turn A is admitted with
// `beast-test`, turn B with a runtime A was never offered, and A's tool still resolves `beast-test`.
test('a follow-up admission cannot change the runtime scope a running turn resolves', { timeout: 40_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-worker-device-scope-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { call, asWorker } = await launchWorker(t, dir, {
    ...workerEnv(['owner']),
    MANOLO_DATA_DIR: join(dir, 'data'), MANOLO_MODE: 'fixture', MANOLO_AGENT_ID: agentId,
    MANOLO_AGENT_TOKEN: workerToken, MANOLO_RUNTIME_AGENT: agentId, PORT: '0',
    MANOLO_RUNTIME_EXEC: 'on', MANOLO_FIXTURE_TOOLS: '1', MANOLO_RELAY_URL: 'http://127.0.0.1:1',
    // The window in which B is admitted, after A's admission and before A's model answers with its tool call.
    MANOLO_FIXTURE_DELAY_MS: '900',
  });
  const code = (await call('/api/runtimes/enroll', { method: 'POST', headers: asWorker('owner'), body: {} })).body.code;
  const key = randomKey();
  assert.equal((await call('/v1/runtime/enroll', {
    method: 'POST',
    headers: { [APPROVAL_HEADER]: authority.mintApproval({
      owner: 'owner', agent: agentId, action: 'runtime.enrol', digest: enrolDigest({ agent: agentId, code, name: 'beast-test', key }),
    }) },
    body: { code, name: 'beast-test', key },
  })).code, 200);
  const polling = call('/v1/runtime/poll', { method: 'POST', headers: { authorization: `Bearer ${key}` }, body: {} });
  await until(async () => (await call('/api/runtimes', { headers: asWorker('owner') }))
    .body.runtimes.some(entry => entry.online), 'the paired runtime to be online');

  const admit = (clientId, runtimes, text) => {
    const scoped = relayKey('web', 'owner', agentId, clientId);
    return call(`/v1/turns/${scoped}`, {
      method: 'PUT',
      headers: { ...asWorker('owner'), [ADMISSION_HEADER]: authority.mint({ turn: scoped, owner: 'owner', agent: agentId, input: text }) },
      body: { sessionId: relayKey('web-session', 'owner', agentId), text, clientId, runtimes },
    });
  };
  const aText = `fixture-tool:${JSON.stringify({ name: 'runtime_exec', args: { target: 'beast-test', command: 'hostname' } })}`;
  assert.equal((await admit('a', ['beast-test'], aText)).code, 202);
  // A follow-up submission on the same conversation while A is answering: a scope A was never offered.
  assert.equal((await admit('b', ['somewhere-else'], 'fixture:history')).code, 202);

  // A's tool resolved the runtime it was admitted with, which is only possible if B's admission did not overwrite it.
  const { body: polled } = await polling;
  assert.equal(polled.job.command, 'hostname');
  await call('/v1/runtime/result', {
    method: 'POST', headers: { authorization: `Bearer ${key}` },
    body: { id: polled.job.id, exitCode: 0, output: 'beast\n', timedOut: false },
  });
  const finished = await until(async () => {
    const read = await call('/v1/turns/a', { headers: asWorker('owner') });
    return read.code === 200 && read.body.status === 'done' ? read.body : undefined;
  }, 'turn A to finish');
  assert.equal(finished.text, 'Fixture tool succeeded');
  assert.match(finished.tools[0].output, /\[beast-test\]/);
  // B is its own turn, still queued or answering: admitting it did not replace A, and it never ran A's command.
  const b = await call('/v1/turns/b', { headers: asWorker('owner') });
  assert.equal(b.code, 200);
  assert.ok(['pending', 'done'].includes(b.body.status), JSON.stringify(b.body));
  assert.ok(!JSON.stringify(b.body).includes('beast-test'));
});

// The runtime scope document holds one slot per admission (design §1, §4). The bound exists so a conversation cannot grow
// it without limit, and the choice made at the bound is deliberate: **only a settled slot is ever evicted**. A live slot
// belongs to a turn that may still call `runtime_exec`, so dropping it would deny a running turn its authority; reaching
// the bound with every slot live refuses the *new* admission's scope instead, which denies an authority rather than taking
// one. Both answers fail closed; only one of them breaks work that is still running.
test('the runtime scope cap evicts only settled submissions and never a live one', () => {
  const turn = 'a'.repeat(64);
  const scope = submission => ({ submission, turn, targets: ['beast-test'] });
  const live = [];
  let slots;
  // Nine admissions: each is told which submissions the turn service still holds, and every one of them is live.
  for (let index = 0; index < MAX_RUNTIME_SCOPES; index += 1) {
    const submission = `submission-${index}`;
    live.push(submission);
    slots = runtimeScopes({ slots }, { submission, turn, targets: ['beast-test'], live });
    assert.ok(slots, `submission ${index} was admitted with a scope`);
    assert.deepEqual(runtimeScopeOf({ slots }, submission), scope(submission));
  }
  assert.equal(Object.keys(slots).length, MAX_RUNTIME_SCOPES);
  // The ninth. Every slot is live, so it is refused its own scope and no live turn is dropped for it.
  assert.equal(runtimeScopes({ slots }, { submission: 'submission-9', turn, targets: ['beast-test'], live }), undefined);
  const kept = { slots };
  assert.deepEqual(runtimeScopeOf(kept, live[0]), scope(live[0]), 'the oldest live slot still resolves');
  for (const submission of live) assert.deepEqual(runtimeScopeOf(kept, submission), scope(submission));
  assert.equal(runtimeScopeOf(kept, 'submission-9'), undefined);

  // A caller that cannot say what is live makes every slot live: an entry it does not recognise is not evidence that its
  // turn is finished, so nothing is evicted and the admission is refused.
  assert.equal(runtimeScopes({ slots }, { submission: 'submission-9', turn, targets: [] }), undefined);

  // With one slot settled, room is made by dropping *that* one - the oldest settled entry - and the live slots stay.
  const afterSettlement = runtimeScopes({ slots }, { submission: 'submission-9', turn, targets: [], live: live.slice(1) });
  assert.equal(runtimeScopeOf({ slots: afterSettlement }, live[0]), undefined, 'the settled slot is the one evicted');
  assert.deepEqual(runtimeScopeOf({ slots: afterSettlement }, live[1]), scope(live[1]));
  assert.deepEqual(runtimeScopeOf({ slots: afterSettlement }, live[7]), scope(live[7]));
  assert.deepEqual(runtimeScopeOf({ slots: afterSettlement }, 'submission-9'), { submission: 'submission-9', turn, targets: [] });

  // A document in the previous shape has no `slots`, so no read can place a submission in it and every call fails closed.
  assert.equal(runtimeScopeOf({ turn, targets: ['beast-test'] }, live[0]), undefined);
  assert.equal(runtimeScopeOf({}, live[0]), undefined);
  assert.equal(runtimeScopeOf(undefined, live[0]), undefined);
  // It is also not mistaken for a slot once a new admission writes: that admission gets its own entry and nothing else.
  const fromOld = runtimeScopes({ turn, targets: ['beast-test'] }, { submission: 'fresh', turn, targets: ['beast-test'], live: [] });
  assert.deepEqual(Object.keys(fromOld), ['fresh']);
});
