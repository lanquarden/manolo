import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import {
  ADMISSION_HEADER, APPROVAL_HEADER, DEVICE_GET, DEVICE_HEADER, DEVICE_SUBMIT, createAdmission,
} from '../src/authority.mjs';
import { createDeviceIngress, createRuntimeIngress } from '../src/relay-proxy.mjs';
import { PROTOCOL_VERSION } from '../src/protocol.mjs';
import { key } from '../src/relay-config.mjs';
import { enrolDigest, revokeDigest } from '../src/runtime-action.mjs';
import { KID, authority, privateKeyJwk, publicKeysJwk } from '../fixtures/admission.mjs';

// Stage 5a of slice S1: the relay stops answering the device and runtime surfaces and forwards them (design §3, §10/S1).
// What is proven here is the part the relay still decides - the device ceiling, which agent a route may name, which owner
// a pairing approval belongs to and what that approval is bound to - and the part it must not decide: the worker's own
// answer, forwarded unchanged, and a 503 when there is no worker rather than a silent success.
//
// Everything is driven through a real HTTP listener and the real modules, so the shapes checked here are the ones a device
// and a companion see. `forward` is a stand-in only because the worker is a different process in production.

const agentId = 'primary';
const issuer = 'fixture-issuer';
const audience = 'manolo-device-api';
const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const devicePair = generateKeyPairSync('ed25519');
const seconds = () => Math.floor(Date.now() / 1000);
const json = (value, status = 200) => ({ status, headers: new Headers({ 'content-type': 'application/json; charset=utf-8' }), body: Buffer.from(JSON.stringify(value)) });
const refusal = statusCode => Object.assign(new Error('Request rejected'), { statusCode });

async function endpoint(t, handler) {
  const server = createServer((req, res) => {
    void handler(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'refused' }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return `http://127.0.0.1:${server.address().port}`;
}

function deviceConfig() {
  return {
    issuer,
    audience,
    keys: [{ ...devicePair.publicKey.export({ format: 'jwk' }), kid: 'fixture' }],
    grants: { tablet: { [agentId]: ['submit', 'get'] }, laptop: { [agentId]: ['get'] } },
  };
}

// The two minters the relay wires in production: a device assertion from the same authority that signs admission, and a
// submission's admission bound to the relay-scoped turn key the worker files the row under.
const mint = claims => authority.mintDevice(claims);
const admit = ({ owner, agent, clientId, input }) => authority.mint({ turn: key('web', owner, agent, clientId), owner, agent, input });

const jwt = (sub = 'tablet', claims = {}, header = {}, signer = devicePair.privateKey) => {
  const message = `${b64({ alg: 'EdDSA', kid: 'fixture', ...header })}` +
    `.${b64({ iss: issuer, aud: audience, sub, exp: seconds() + 60, ...claims })}`;
  return `Bearer ${message}.${sign(null, Buffer.from(message), signer).toString('base64url')}`;
};

const send = async (base, path, { method = 'POST', headers = {}, body } = {}) => {
  const response = await fetch(base + path, {
    method, redirect: 'error', signal: AbortSignal.timeout(5000),
    headers: { ...(body !== undefined && { 'content-type': 'application/json' }), ...headers },
    ...(body !== undefined && { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
  const type = response.headers.get('content-type') ?? '';
  return { code: response.status, headers: response.headers, body: type.startsWith('application/json') ? await response.json() : undefined };
};

test('the device ingress forwards an assertion of what it admitted, never the device credential', { timeout: 15_000 }, async t => {
  const calls = [];
  const ingress = createDeviceIngress({
    device: deviceConfig(),
    agents: new Map([[agentId, { url: 'http://127.0.0.1:1', token: 'unused' }]]),
    forward: async (agent, request) => {
      calls.push({ agent, ...request });
      return json({ status: 'pending' });
    },
    mint, admit,
  });
  const base = await endpoint(t, ingress);

  const authorization = jwt();
  assert.deepEqual((await send(base, `/v1/agents/${agentId}/turns`, { headers: { authorization }, body: { id: 't1', text: 'Hi' } })).body,
    { status: 'pending' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].agent, agentId);
  // The path, the method and the body cross unchanged: the worker is what interprets a device submission.
  assert.equal(calls[0].path, `/v1/agents/${agentId}/turns`);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].contentType, 'application/json');
  assert.deepEqual(JSON.parse(calls[0].body.toString('utf8')), { id: 't1', text: 'Hi' });
  // The credential does not cross. What does is a signature only this process can make, naming one subject, one agent, one
  // operation and one turn - so a pod holds nothing it could replay at another agent where the subject has a grant.
  assert.equal(calls[0].authorization, undefined);
  assert.equal(calls[0].headers[DEVICE_HEADER].includes(authorization.slice('Bearer '.length)), false);
  const assertion = authority.verifyDevice({
    token: calls[0].headers[DEVICE_HEADER], action: DEVICE_SUBMIT, agent: agentId, turnId: 't1',
  });
  assert.equal(assertion.subject, 'tablet');
  assert.equal(assertion.owner, 'device:tablet');
  // A submission also carries the admission token a privileged operation inside that turn presents, bound to the same
  // relay-scoped key the worker files the row under - so a device turn executes like any other.
  assert.equal(authority.verify({
    token: calls[0].headers[ADMISSION_HEADER], turn: key('web', 'device:tablet', agentId, 't1'), agent: agentId, input: 'Hi',
  }).owner, 'device:tablet');

  // A read carries no body, no admission, and an assertion bound to the turn in its route.
  assert.equal((await send(base, `/v1/agents/${agentId}/turns/t1`, { method: 'GET', headers: { authorization } })).code, 200);
  assert.equal(calls[1].path, `/v1/agents/${agentId}/turns/t1`);
  assert.equal(calls[1].method, 'GET');
  assert.equal(calls[1].body, undefined);
  assert.equal(calls[1].headers[ADMISSION_HEADER], undefined);
  assert.equal(authority.verifyDevice({
    token: calls[1].headers[DEVICE_HEADER], action: DEVICE_GET, agent: agentId, turnId: 't1',
  }).subject, 'tablet');

  // The ingress is still the ceiling: a token it cannot verify never reaches a pod, and an agent this relay is not
  // configured for is not a route at all.
  const refused = await send(base, `/v1/agents/${agentId}/turns`, { headers: { authorization: 'Bearer opaque' }, body: { id: 't', text: 'no' } });
  assert.equal(refused.code, 401);
  assert.equal(refused.headers.get('www-authenticate'), 'Bearer realm="Manolo Device API"');
  assert.equal((await send(base, `/v1/agents/canary/turns`, { headers: { authorization }, body: { id: 't', text: 'no' } })).code, 404);
  // A grant is per subject and per action, and it is read from config, never from a claim.
  assert.equal((await send(base, `/v1/agents/${agentId}/turns`, { headers: { authorization: jwt('laptop') }, body: { id: 't', text: 'no' } })).code, 403);
  // A submission the relay cannot read is one it cannot sign for: nothing is minted and nothing is forwarded.
  for (const body of [{}, { id: 't' }, { id: '../t', text: 'hi' }, { id: 't', text: '' }, { id: 't', text: 5 }, 'null']) {
    assert.equal((await send(base, `/v1/agents/${agentId}/turns`, { headers: { authorization }, body })).code, 400, JSON.stringify(body));
  }
  assert.equal(calls.length, 2);

  // A worker that cannot be reached is a 503 in the Device API's own vocabulary, never an empty success.
  const unreachable = createDeviceIngress({
    device: deviceConfig(),
    agents: new Map([[agentId, { url: 'http://127.0.0.1:1', token: 'unused' }]]),
    forward: async () => { throw new Error('connection refused'); },
    mint, admit,
  });
  const down = await endpoint(t, unreachable);
  const failed = await send(down, `/v1/agents/${agentId}/turns`, { headers: { authorization }, body: { id: 't2', text: 'down' } });
  assert.equal(failed.code, 503);
  assert.deepEqual(failed.body, { error: 'service_unavailable' });
});

// A refusal *about* the worker is not the relay's own refusal, and it carries what a caller needs to act on. A version skew
// is the one the proxy can meet on any hop: `forward` throws it with the worker's own status and body, and collapsing that
// into a generic 503 told a device and a companion nothing they could fix.
test('a worker\'s structured refusal crosses the device and companion paths unchanged', { timeout: 15_000 }, async t => {
  const skew = Object.assign(new Error('Request rejected'), {
    statusCode: 503, body: { error: 'protocol_skew', protocol: PROTOCOL_VERSION, worker: PROTOCOL_VERSION + 1 },
  });
  const ingress = createDeviceIngress({
    device: deviceConfig(),
    agents: new Map([[agentId, { url: 'http://127.0.0.1:1', token: 'unused' }]]),
    forward: async () => { throw skew; },
    mint, admit,
  });
  const base = await endpoint(t, ingress);
  const refused = await send(base, `/v1/agents/${agentId}/turns`, { headers: { authorization: jwt() }, body: { id: 't1', text: 'Hi' } });
  assert.equal(refused.code, 503);
  assert.deepEqual(refused.body, { error: 'protocol_skew', protocol: PROTOCOL_VERSION, worker: PROTOCOL_VERSION + 1 });

  // The companion's own origin, which a pre-existing companion already points at, keeps the same refusal.
  const companion = await runtime(t, { forward: async () => { throw skew; } });
  const polled = await send(companion.base, '/v1/runtime/poll', { headers: { authorization: `Bearer ${'k'.repeat(43)}` }, body: {} });
  assert.equal(polled.code, 503);
  assert.deepEqual(polled.body, { error: 'protocol_skew', protocol: PROTOCOL_VERSION, worker: PROTOCOL_VERSION + 1 });
});

test('the ingress verifies the device credential itself, before anything is minted or forwarded', { timeout: 15_000 }, async t => {
  const calls = [];
  const ingress = createDeviceIngress({
    device: deviceConfig(),
    agents: new Map([[agentId, { url: 'http://127.0.0.1:1', token: 'unused' }]]),
    forward: async (agent, request) => {
      calls.push({ agent, ...request });
      return json({ status: 'pending' });
    },
    mint, admit,
  });
  const base = await endpoint(t, ingress);
  const stranger = generateKeyPairSync('ed25519');
  // Every rule `src/device-auth.mjs` enforces, exercised where the credential is actually verified. A device token is
  // checked against configured values only: the issuer, the audience, a published kid, and a signature over the exact
  // `header.payload` bytes.
  const cases = {
    missing: undefined,
    basic: 'Basic dGVzdDp0ZXN0',
    opaque: 'Bearer opaque-token',
    combined: `${jwt()}, ${jwt()}`,
    padded: `${jwt()}=`,
    wrongIssuer: jwt('tablet', { iss: 'elsewhere' }),
    wrongAudience: jwt('tablet', { aud: `${audience}-other` }),
    invalidAudienceArray: jwt('tablet', { aud: [audience, 5] }),
    expired: jwt('tablet', { exp: seconds() }),
    futureNbf: jwt('tablet', { nbf: seconds() + 300 }),
    wrongKey: jwt('tablet', {}, {}, stranger.privateKey),
    unknownKey: jwt('tablet', {}, { kid: 'undeclared' }),
    wrongAlg: jwt('tablet', {}, { alg: 'HS256' }),
    jku: jwt('tablet', {}, { jku: 'https://unused.invalid/jwks' }),
    invalidSubject: jwt('tablet/other'),
    noExpiry: jwt('tablet', { exp: undefined }),
  };
  for (const [name, authorization] of Object.entries(cases)) {
    const result = await send(base, `/v1/agents/${agentId}/turns`, {
      headers: { ...(authorization !== undefined && { authorization }), cookie: 'session=ignored' }, body: { id: 'turn_1', text: 'Hello' },
    });
    assert.equal(result.code, 401, name);
    assert.equal(result.headers.get('www-authenticate'), 'Bearer realm="Manolo Device API"', name);
  }
  assert.equal(calls.length, 0, 'nothing is minted for, or forwarded to, a caller the ingress cannot authenticate');
});

test('a worker cannot serve a document on the shell origin', { timeout: 15_000 }, async t => {
  let answer;
  const ingress = createDeviceIngress({
    device: deviceConfig(),
    agents: new Map([[agentId, { url: 'http://127.0.0.1:1', token: 'unused' }]]),
    forward: async () => answer,
    mint, admit,
  });
  const base = await endpoint(t, ingress);
  const authorization = jwt();
  const read = async (declared, body = '<script>alert(1)</script>') => {
    answer = {
      status: 200,
      headers: new Headers({ ...(declared !== undefined && { 'content-type': declared }), 'cache-control': 'no-store' }),
      body: Buffer.from(body),
    };
    return send(base, `/v1/agents/${agentId}/turns/t1`, { method: 'GET', headers: { authorization } });
  };
  // The allowlist is the relay's, not the worker's: a type is served only if it is one of these, in this spelling. A
  // worker that answers `text/html` - or an image type the shell does not render as an image, or no type at all - gets an
  // opaque download instead, which is the only shape in which its bytes cannot become a document on this origin.
  const allowed = new Map([
    ['application/json', 'application/json; charset=utf-8'],
    ['application/json; charset=utf-8', 'application/json; charset=utf-8'],
    ['APPLICATION/JSON; charset=UTF-8', 'application/json; charset=utf-8'],
    ['image/png', 'image/png'],
    ['image/jpeg', 'image/jpeg'],
    ['image/webp', 'image/webp'],
    ['image/gif', 'image/gif'],
    ['application/octet-stream', 'application/octet-stream'],
  ]);
  for (const [declared, served] of allowed) {
    const response = await read(declared, served === 'application/json; charset=utf-8' ? '{"ok":true}' : 'image bytes');
    assert.equal(response.code, 200);
    assert.equal(response.headers.get('content-type'), served, declared);
    assert.equal(response.headers.get('content-disposition'), null, declared);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff', declared);
  }
  for (const declared of ['text/html', 'text/html; charset=utf-8', 'APPLICATION/XHTML+XML', 'image/svg+xml', 'text/javascript',
    'text/plain', 'application/json; charset=utf-16', 'application/json; boundary=x', '', undefined]) {
    const response = await read(declared);
    assert.equal(response.code, 200, String(declared));
    assert.equal(response.headers.get('content-type'), 'application/octet-stream', String(declared));
    assert.equal(response.headers.get('content-disposition'), 'attachment', String(declared));
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff', String(declared));
  }
  // The bytes are still forwarded: this is a download, not a rewrite of what the worker said.
  answer = { status: 200, headers: new Headers({ 'content-type': 'text/html' }), body: Buffer.from('<script>alert(1)</script>') };
  const raw = await fetch(`${base}/v1/agents/${agentId}/turns/t1`, { method: 'GET', headers: { authorization } });
  assert.equal(await raw.text(), '<script>alert(1)</script>');
});

// The runtime ingress, with the owner routes mounted the way the relay mounts them: after the session has been resolved.
async function runtime(t, { forward, allowed = ['owner'] }) {
  const mints = [];
  const calls = [];
  const ingress = createRuntimeIngress({
    agent: agentId,
    forward: async (agent, request) => {
      calls.push({ agent, ...request });
      return forward(agent, request);
    },
    mint: claims => {
      mints.push(claims);
      return authority.mintApproval(claims);
    },
    ownerAllowed: name => allowed.includes(name),
  });
  const base = await endpoint(t, (req, res) => ingress.device(req, res, req.url.split('?')[0]));
  const ownerBase = await endpoint(t, async (req, res) => {
    try {
      await ingress.owner(req, res, req.url.split('?')[0], req.headers['x-test-owner']);
    } catch (error) {
      const status = Number.isInteger(error?.statusCode) ? error.statusCode : 500;
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'refused' }));
    }
  });
  return { ingress, base, ownerBase, mints, calls, device: ingress.device };
}

const asOwner = name => ({ 'x-test-owner': name });

test('a pairing approval belongs to the owner who minted the code and to the exact material', { timeout: 15_000 }, async t => {
  const key = 'k'.repeat(43);
  const name = 'beast-test';
  const { base, ownerBase, mints, calls } = await runtime(t, {
    forward: async (agent, request) => {
      if (request.path === '/api/runtimes/enroll') return json({ code: 'c'.repeat(43), expires: Date.now() + 60_000 });
      if (request.path === '/v1/runtime/enroll') return json({ id: '0c0c0c0c-0000-0000-0000-000000000000', name });
      return json({ job: null });
    },
  });

  // The owner asks for a pairing; the worker mints the code and the relay remembers whose it is.
  assert.equal((await send(ownerBase, '/api/runtimes/enroll', { headers: asOwner('owner'), body: {} })).code, 200);
  assert.equal(mints.length, 0, 'asking for a code is not an approval');

  // The companion spends it. The approval names the owner who asked, this agent, and the pairing material byte for byte -
  // which is what lets the worker prove the owner sanctioned *this* device.
  const enrolled = await send(base, '/v1/runtime/enroll', { headers: { authorization: '' }, body: { code: 'c'.repeat(43), name, key } });
  assert.equal(enrolled.code, 200, JSON.stringify(enrolled.body));
  assert.equal(mints.length, 1);
  assert.deepEqual(mints[0], { owner: 'owner', agent: agentId, action: 'runtime.enrol', digest: enrolDigest({ agent: agentId, code: 'c'.repeat(43), name, key }) });
  const forwarded = calls.filter(call => call.path === '/v1/runtime/enroll').at(-1);
  // The token the worker receives is an approval for this owner, this agent and this exact material - which is the whole
  // check the worker makes, and the reason the digest has to be derived in one place.
  assert.equal(authority.verifyApproval({
    token: forwarded.headers[APPROVAL_HEADER], action: 'runtime.enrol', agent: agentId, owner: 'owner', digest: mints[0].digest,
  }).owner, 'owner');
  // The code is single use: it is spent, so a replay is refused here and never mints a second approval.
  assert.equal((await send(base, '/v1/runtime/enroll', { body: { code: 'c'.repeat(43), name, key } })).code, 401);
  assert.equal(mints.length, 1);
  // An unknown code cannot be completed at all, and nothing is forwarded.
  const before = calls.length;
  assert.equal((await send(base, '/v1/runtime/enroll', { body: { code: 'z'.repeat(43), name, key } })).code, 401);
  assert.equal(calls.length, before);

  // The approval is bound to the material: the same owner and code with another name is another digest, so a token
  // minted for one pairing cannot be spent on a second device.
  const other = await runtime(t, {
    forward: async (agent, request) => request.path === '/api/runtimes/enroll'
      ? json({ code: 'd'.repeat(43), expires: Date.now() + 60_000 }) : json({ ok: true }),
  });
  await send(other.ownerBase, '/api/runtimes/enroll', { headers: asOwner('owner'), body: {} });
  await send(other.base, '/v1/runtime/enroll', { body: { code: 'd'.repeat(43), name: 'second', key } });
  assert.notEqual(other.mints[0].digest, mints[0].digest);
  assert.throws(() => authority.verifyApproval({
    token: authority.mintApproval(other.mints[0]), action: 'runtime.enrol', agent: agentId,
    digest: enrolDigest({ agent: agentId, code: 'c'.repeat(43), name, key }),
  }), /Admission refused/);
});

test('an owner cannot mint an approval for another agent or for a different device', { timeout: 15_000 }, async t => {
  const id = '11111111-1111-1111-1111-111111111111';
  const elsewhere = '22222222-2222-2222-2222-222222222222';
  const { ownerBase, mints, calls } = await runtime(t, { forward: async () => json({ ok: true }) });

  // Another agent's owner is not this surface's owner: the relay refuses before it mints anything, so there is no token
  // for another agent's agent at all.
  assert.equal((await send(ownerBase, '/api/runtimes/enroll', { headers: asOwner('tester'), body: {} })).code, 404);
  assert.equal((await send(ownerBase, `/api/runtimes/${id}/revoke`, { headers: asOwner('tester'), body: {} })).code, 404);
  assert.equal(mints.length, 0);
  assert.equal(calls.length, 0);

  // A revocation is approved for exactly one device and this agent.
  assert.equal((await send(ownerBase, `/api/runtimes/${id}/revoke`, { headers: asOwner('owner'), body: {} })).code, 200);
  assert.deepEqual(mints, [{ owner: 'owner', agent: agentId, action: 'runtime.revoke', digest: revokeDigest({ agent: agentId, id }) }]);
  const token = authority.mintApproval(mints[0]);
  // The minted token verifies for the action it names, and for nothing else: not another device, not another agent.
  assert.equal(authority.verifyApproval({ token, action: 'runtime.revoke', agent: agentId, owner: 'owner', digest: revokeDigest({ agent: agentId, id }) }).owner, 'owner');
  for (const claim of [
    { action: 'runtime.revoke', agent: agentId, digest: revokeDigest({ agent: agentId, id: elsewhere }) },
    { action: 'runtime.revoke', agent: 'canary', digest: revokeDigest({ agent: agentId, id }) },
    { action: 'runtime.enrol', agent: agentId, digest: revokeDigest({ agent: agentId, id }) },
  ]) {
    assert.throws(() => authority.verifyApproval({ token, ...claim }), /Admission refused/, JSON.stringify(claim));
  }
  // The same body with a different route id is a different approval, which is why the worker recomputes the digest itself.
  await send(ownerBase, `/api/runtimes/${elsewhere}/revoke`, { headers: asOwner('owner'), body: {} });
  assert.notEqual(mints[1].digest, mints[0].digest);

  // A companion route with an unreachable worker is a 503, and the agent's own execute refuses an agent that is not this
  // one before anything is forwarded.
  const down = await runtime(t, { forward: async () => { throw new Error('connection refused'); } });
  assert.equal((await send(down.base, '/v1/runtime/poll', { headers: { authorization: `Bearer ${'k'.repeat(43)}` }, body: {} })).code, 503);
  const attempted = down.calls.length;
  await assert.rejects(() => down.ingress.execute(
    { headersDistinct: { 'content-type': ['application/json'] }, headers: { 'content-length': '2' }, iterator: async function* () { yield Buffer.from('{}'); } },
    { writeHead() {}, end() {}, destroyed: false }, 'canary',
  ), error => error.statusCode === 403);
  assert.equal(down.calls.length, attempted, 'another agent\'s token reaches no worker');
});

test('an execution is forwarded to the worker that verifies it, and a poll keeps the companion\'s own key', { timeout: 15_000 }, async t => {
  const key = 'k'.repeat(43);
  const { base, ingress, calls } = await runtime(t, {
    forward: async (agent, request) => request.path === '/v1/runtime/execute' ? json({ status: 'unavailable' }) : json({ job: null }),
  });
  const body = { turn: 'a'.repeat(64), target: 'beast-test', command: 'hostname', timeoutMs: 5000 };
  // The relay decides only which agent may ask. The admission token is the worker's to verify, so it crosses untouched.
  const request = { headersDistinct: { 'content-type': ['application/json'] }, headers: { 'content-length': String(JSON.stringify(body).length) }, iterator: async function* () { yield Buffer.from(JSON.stringify(body)); } };
  let answered;
  await ingress.execute(request, { writeHead(status, headers) { answered = { status, headers }; }, end(payload) { answered.body = JSON.parse(payload.toString('utf8')); }, destroyed: false }, agentId);
  assert.deepEqual(answered.body, { status: 'unavailable' });
  const executed = calls.at(-1);
  assert.equal(executed.path, '/v1/runtime/execute');
  assert.equal(executed.authorization, undefined, 'the relay sends its own worker token, never a caller-supplied one');
  assert.deepEqual(JSON.parse(executed.body.toString('utf8')), body);

  // A companion's long poll travels with the companion's own key, which the worker checks against its pairing record.
  await send(base, '/v1/runtime/poll', { headers: { authorization: `Bearer ${key}` }, body: {} });
  assert.equal(calls.at(-1).authorization, `Bearer ${key}`);
  assert.equal(calls.at(-1).path, '/v1/runtime/poll');

  // The runtime origin serves the three companion routes and nothing else.
  assert.equal((await send(base, '/v1/runtime/execute', { body: {} })).code, 404);
});

test('the relay proxy modules refuse a config that could not verify anything', () => {
  // Construction is where trusted configuration is checked, exactly as it was on the surfaces this replaced.
  assert.throws(() => createDeviceIngress({
    device: { ...deviceConfig(), keys: [] }, agents: new Map(), forward: async () => json({}), mint, admit,
  }), TypeError);
  assert.throws(() => createDeviceIngress({
    device: { ...deviceConfig(), grants: { tablet: { [agentId]: ['scan'] } } }, agents: new Map(), forward: async () => json({}), mint, admit,
  }), TypeError);
  // A device ingress that cannot mint what crosses the hop could only forward the credential, which is what stage 6 removed.
  for (const missing of [{ mint: undefined }, { admit: undefined }]) {
    assert.throws(() => createDeviceIngress({
      device: deviceConfig(), agents: new Map(), forward: async () => json({}), mint, admit, ...missing,
    }), TypeError, JSON.stringify(Object.keys(missing)));
  }
  assert.throws(() => createRuntimeIngress({ agent: 'not an agent', forward: async () => json({}), mint: () => 'x', ownerAllowed: () => true }), TypeError);
  assert.throws(() => createRuntimeIngress({ agent: agentId, forward: async () => json({}), mint: () => 'x' }), TypeError);
  // The public key set the fixture publishes is a verifying set; the signing key is not a public key.
  assert.throws(() => createDeviceIngress({
    device: { ...deviceConfig(), keys: [{ ...privateKeyJwk, kid: KID }] }, agents: new Map(), forward: async () => json({}), mint, admit,
  }), TypeError);
  assert.equal(typeof createAdmission({ publicKeys: publicKeysJwk }).verify, 'function');
});
