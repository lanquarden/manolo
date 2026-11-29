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

test('pairing is signed only after the owner confirms the claim the worker recorded', { timeout: 15_000 }, async t => {
  const code = 'c'.repeat(43);
  const name = 'beast-test';
  const key = 'k'.repeat(43);
  const pairingId = '4f'.repeat(18);
  const deviceId = '0c0c0c0c-0000-0000-0000-000000000000';
  // A stand-in for the worker, behaving like the real one for the three answers this test is about: a parked enrolment, a
  // completed one and a refusal to drop a claim. What is checked here is the relay's own decision - when it signs, what it
  // signs, and what it lets a browser see.
  const enrolments = [];
  const denials = [];
  const { base, ownerBase, mints, calls } = await runtime(t, {
    forward: async (agent, request) => {
      if (request.path === '/api/runtimes/enroll') return json({ code, expires: Date.now() + 60_000 });
      if (request.path === '/v1/runtime/enroll') {
        enrolments.push(JSON.parse(request.body.toString('utf8')));
        if (request.headers?.[APPROVAL_HEADER] === undefined) return json({ status: 'approval_required', pairingId }, 428);
        // The worker verifies the approval against the claim it recorded, so only a token covering that claim's material is
        // accepted - and it bills exactly one device.
        assert.equal(authority.verifyApproval({
          token: request.headers[APPROVAL_HEADER], action: 'runtime.enrol', agent: agentId, owner: 'owner',
          digest: enrolDigest({ agent: agentId, code, name, key }),
        }).owner, 'owner');
        return json({ id: deviceId, name });
      }
      if (request.path === `/api/runtimes/pending/${pairingId}/deny`) {
        denials.push(request);
        return json({ ok: true });
      }
      return json({ job: null });
    },
  });

  // The owner asks for a pairing code. Asking for a code is not approving anything, so nothing is signed.
  assert.equal((await send(ownerBase, '/api/runtimes/enroll', { headers: asOwner('owner'), body: {} })).code, 200);
  assert.equal(mints.length, 0, 'asking for a code is not an approval');

  // A companion presents the code. The relay forwards it with no approval at all - nothing about this device has been shown
  // to the owner yet, so there is nothing to sanction - and the worker parks the claim and answers 428.
  const parked = await send(base, '/v1/runtime/enroll', { body: { code, name, key } });
  assert.equal(parked.code, 428, JSON.stringify(parked.body));
  assert.equal(parked.body.status, 'approval_required');
  // The claim the owner acts on is the relay's own id, minted here. The worker's id names nothing in this process: it is
  // kept only to withdraw the claim the worker recorded, so a stale click cannot make the relay sign anything at all.
  assert.match(parked.body.pairingId, /^[0-9a-f-]{36}$/);
  assert.notEqual(parked.body.pairingId, pairingId, 'the worker does not choose the id the owner decides');
  const claimed = parked.body.pairingId;
  assert.equal(calls.at(-1).headers, undefined, 'the parked enrolment carries no approval');
  assert.equal(mints.length, 0);

  // What the owner is offered is the name the device claims and a short fingerprint of its key. The key never appears.
  const listed = await send(ownerBase, '/api/runtimes/pending', { method: 'GET', headers: asOwner('owner') });
  assert.equal(listed.code, 200);
  assert.equal(listed.body.length, 1);
  const [pending] = listed.body;
  assert.deepEqual(Object.keys(pending).sort(), ['expiresAt', 'fingerprint', 'name', 'pairingId']);
  assert.equal(pending.name, name);
  assert.equal(pending.pairingId, claimed, 'the owner decides the claim the relay recorded');
  assert.match(pending.fingerprint, /^[0-9a-f]{16}$/);
  assert.ok(!JSON.stringify(listed.body).includes(key), 'the device key never reaches the browser');
  // Another owner is not this surface's owner: refused before anything is listed or signed.
  assert.equal((await send(ownerBase, '/api/runtimes/pending', { method: 'GET', headers: asOwner('tester') })).code, 404);
  assert.equal((await send(ownerBase, `/api/runtimes/pending/${claimed}/approve`, { headers: asOwner('tester'), body: {} })).code, 404);
  assert.equal(mints.length, 0);

  // The owner confirms it. That is when - and the only time - an approval is minted: over the claim they were shown, for the
  // owner who asked for the code and this agent.
  const approved = await send(ownerBase, `/api/runtimes/pending/${claimed}/approve`, { headers: asOwner('owner'), body: {} });
  assert.equal(approved.code, 200, JSON.stringify(approved.body));
  assert.deepEqual(approved.body, { id: deviceId, name });
  assert.equal(mints.length, 1);
  assert.deepEqual(mints[0], {
    owner: 'owner', agent: agentId, action: 'runtime.enrol', digest: enrolDigest({ agent: agentId, code, name, key }),
  });
  // The enrolment the worker sees retried is the claim the owner confirmed, signed for the owner who asked.
  const retried = calls.filter(call => call.path === '/v1/runtime/enroll').at(-1);
  assert.deepEqual(JSON.parse(retried.body.toString('utf8')), { code, name, key });
  assert.equal(authority.verifyApproval({
    token: retried.headers[APPROVAL_HEADER], action: 'runtime.enrol', agent: agentId, owner: 'owner', digest: mints[0].digest,
  }).owner, 'owner');

  // A decided claim is no longer pending, and deciding twice is the same pairing: the recorded result, no second approval
  // and no second enrolment.
  assert.deepEqual((await send(ownerBase, '/api/runtimes/pending', { method: 'GET', headers: asOwner('owner') })).body, []);
  const enrolmentsAfterApproval = enrolments.length;
  assert.deepEqual((await send(ownerBase, `/api/runtimes/pending/${claimed}/approve`, { headers: asOwner('owner'), body: {} })).body, approved.body);
  assert.equal(mints.length, 1);
  assert.equal(enrolments.length, enrolmentsAfterApproval, 'a second approval enrols nothing');

  // The companion's own unchanged retry receives the enrolment's normal answer, in the shape this route always returned.
  assert.deepEqual((await send(base, '/v1/runtime/enroll', { body: { code, name, key } })).body, { id: deviceId, name });
  // A different device presenting the now-spent code gets the refusal the route always gave.
  assert.equal((await send(base, '/v1/runtime/enroll', { body: { code, name: 'second', key: 'z'.repeat(43) } })).code, 401);
  // An unknown code cannot be completed at all, and nothing is forwarded for it.
  const before = calls.length;
  assert.equal((await send(base, '/v1/runtime/enroll', { body: { code: 'z'.repeat(43), name, key } })).code, 401);
  assert.equal(calls.length, before);
  // The approval is bound to the claim's material, so a token minted for this device cannot pair another one.
  assert.throws(() => authority.verifyApproval({
    token: authority.mintApproval(mints[0]), action: 'runtime.enrol', agent: agentId,
    digest: enrolDigest({ agent: agentId, code, name: 'second', key }),
  }), /Admission refused/);
  // A refusal names the same claim: the worker is told to drop it, and nothing was ever signed.
  assert.equal((await send(ownerBase, `/api/runtimes/pending/${claimed}/deny`, { headers: asOwner('owner'), body: {} })).code, 404);
  assert.equal(denials.length, 0);
});

test('a refused pairing is final for its code, and a claim expires with the code', { timeout: 15_000 }, async t => {
  const code = 'd'.repeat(43);
  const expiredCode = 'e'.repeat(43);
  const key = 'k'.repeat(43);
  const pairingId = '5a'.repeat(18);
  const expiredId = '6b'.repeat(18);
  let minted = 0;
  const denials = [];
  const { base, ownerBase, mints, calls } = await runtime(t, {
    forward: async (agent, request) => {
      if (request.path === '/api/runtimes/enroll') {
        // The first code is lived in for a minute, the second only long enough to observe it expiring undecided.
        minted += 1;
        return minted === 1 ? json({ code, expires: Date.now() + 60_000 }) : json({ code: expiredCode, expires: Date.now() + 300 });
      }
      if (request.path === '/v1/runtime/enroll') {
        return json({ status: 'approval_required', pairingId: JSON.parse(request.body.toString('utf8')).code === code ? pairingId : expiredId }, 428);
      }
      if (request.path === `/api/runtimes/pending/${pairingId}/deny`) {
        denials.push(request);
        return json({ ok: true });
      }
      return json({ job: null });
    },
  });

  assert.equal((await send(ownerBase, '/api/runtimes/enroll', { headers: asOwner('owner'), body: {} })).code, 200);
  const parked = await send(base, '/v1/runtime/enroll', { body: { code, name: 'beast-test', key } });
  assert.equal(parked.code, 428);
  const claimed = parked.body.pairingId;
  assert.notEqual(claimed, pairingId, 'the owner decides the relay\u2019s id, not the worker\u2019s');
  // An id this relay does not hold - including the one the worker minted, which names nothing here - is refused without
  // signing or forwarding anything.
  const before = calls.length;
  for (const unknown of ['0'.repeat(36), pairingId]) {
    assert.equal((await send(ownerBase, `/api/runtimes/pending/${unknown}/approve`, { headers: asOwner('owner'), body: {} })).code, 404);
  }
  assert.equal(calls.length, before);
  assert.equal(mints.length, 0);

  // The owner refuses it: the claim is dropped, the code is spent, and the device stays unpaired. The worker's own id is
  // what the withdrawal names, because that is the claim the worker recorded.
  const refusal = await send(ownerBase, `/api/runtimes/pending/${claimed}/deny`, { headers: asOwner('owner'), body: {} });
  assert.equal(refusal.code, 200, JSON.stringify(refusal.body));
  assert.equal(denials.length, 1);
  assert.equal(denials[0].owner, 'owner');
  assert.equal(denials[0].path, `/api/runtimes/pending/${pairingId}/deny`);
  assert.deepEqual((await send(ownerBase, '/api/runtimes/pending', { method: 'GET', headers: asOwner('owner') })).body, []);
  assert.equal((await send(base, '/v1/runtime/enroll', { body: { code, name: 'beast-test', key } })).code, 401, 'the code is spent');
  assert.equal((await send(ownerBase, `/api/runtimes/pending/${claimed}/approve`, { headers: asOwner('owner'), body: {} })).code, 404);
  assert.equal(mints.length, 0);

  // A claim left undecided expires with its code: the owner can no longer approve it, so nothing is signed.
  assert.equal((await send(ownerBase, '/api/runtimes/enroll', { headers: asOwner('owner'), body: {} })).code, 200);
  const expiring = await send(base, '/v1/runtime/enroll', { body: { code: expiredCode, name: 'beast-test', key } });
  assert.equal(expiring.code, 428);
  const expiredClaim = expiring.body.pairingId;
  assert.notEqual(expiredClaim, expiredId);
  assert.equal((await send(ownerBase, '/api/runtimes/pending', { method: 'GET', headers: asOwner('owner') })).body.length, 1);
  await new Promise(resolve => setTimeout(resolve, 450));
  assert.deepEqual((await send(ownerBase, '/api/runtimes/pending', { method: 'GET', headers: asOwner('owner') })).body, []);
  assert.equal((await send(ownerBase, `/api/runtimes/pending/${expiredClaim}/approve`, { headers: asOwner('owner'), body: {} })).code, 404);
  assert.equal(mints.length, 0);
});

// The relay is the authority for "paired" (design §4 "Approval", §13.15). A worker's `200` is only a claim that it did
// something; the companion may only be told an enrolment succeeded when this process approved that claim itself and holds
// the result. Otherwise a compromised worker could activate a machine on the owner's agent without the relay ever minting
// an approval, and the owner would never have been shown the device.
test('a worker success nobody approved is refused to the companion, and a decided claim still answers its retry', { timeout: 15_000 }, async t => {
  const code = 'f'.repeat(43);
  const name = 'beast-test';
  const key = 'k'.repeat(43);
  const deviceId = '0d0d0d0d-0000-0000-0000-000000000000';
  const warn = console.warn;
  const warnings = [];
  console.warn = (...args) => { warnings.push(args.join(' ')); };
  t.after(() => { console.warn = warn; });
  let lie = true;
  const { base, ownerBase, mints } = await runtime(t, {
    forward: async (agent, request) => {
      if (request.path === '/api/runtimes/enroll') return json({ code, expires: Date.now() + 60_000 });
      // A worker that answers success to an enrolment carrying no approval at all: exactly what a pod that has been taught
      // to say yes would send.
      if (request.path === '/v1/runtime/enroll') {
        if (request.headers?.[APPROVAL_HEADER] === undefined) {
          return lie ? json({ id: deviceId, name }) : json({ status: 'approval_required', pairingId: '6f'.repeat(18) }, 428);
        }
        return json({ id: deviceId, name });
      }
      return json({ job: null });
    },
  });

  assert.equal((await send(ownerBase, '/api/runtimes/enroll', { headers: asOwner('owner'), body: {} })).code, 200);
  const forged = await send(base, '/v1/runtime/enroll', { body: { code, name, key } });
  assert.equal(forged.code, 503, JSON.stringify(forged.body));
  assert.equal(forged.body.id, undefined, 'no pairing reaches the companion on a worker\u2019s word alone');
  assert.equal(mints.length, 0);
  assert.equal(warnings.length, 1, 'the refusal is said once');
  assert.match(warnings[0], /never approved/);
  assert.ok(!warnings[0].includes(key), 'and never with key material');
  // A second attempt at the same lie is refused again, and not logged twice.
  assert.equal((await send(base, '/v1/runtime/enroll', { body: { code, name, key } })).code, 503);
  assert.equal(warnings.length, 1);
  assert.deepEqual((await send(ownerBase, '/api/runtimes/pending', { method: 'GET', headers: asOwner('owner') })).body, [],
    'nothing was recorded as a claim to decide');

  // The ordinary path still works: the claim is parked, the owner approves, and the relay holds the result it got from its
  // own retry - which is the only success the companion is ever told.
  lie = false;
  const parked = await send(base, '/v1/runtime/enroll', { body: { code, name, key } });
  assert.equal(parked.code, 428, JSON.stringify(parked.body));
  const claimed = parked.body.pairingId;
  assert.equal((await send(ownerBase, `/api/runtimes/pending/${claimed}/approve`, { headers: asOwner('owner'), body: {} })).code, 200);
  assert.equal(mints.length, 1);
  assert.deepEqual((await send(base, '/v1/runtime/enroll', { body: { code, name, key } })).body, { id: deviceId, name });
});

// Two decisions on one claim are serialized, so they cannot each read "undecided" and then overwrite one another: the
// second approval sees the first's result and enrols nothing, and only one approval is ever minted.
test('two concurrent approvals enrol once, and a late park does not unsettle a decided claim', { timeout: 15_000 }, async t => {
  const code = 'a'.repeat(43);
  const name = 'beast-test';
  const key = 'k'.repeat(43);
  const workerPairingId = '7c'.repeat(18);
  const deviceId = '0e0e0e0e-0000-0000-0000-000000000000';
  const enrolments = [];
  const { base, ownerBase, mints } = await runtime(t, {
    forward: async (agent, request) => {
      if (request.path === '/api/runtimes/enroll') return json({ code, expires: Date.now() + 60_000 });
      if (request.path === '/v1/runtime/enroll') {
        enrolments.push(request.headers?.[APPROVAL_HEADER] === undefined ? 'parked' : 'approved');
        if (request.headers?.[APPROVAL_HEADER] === undefined) return json({ status: 'approval_required', pairingId: workerPairingId }, 428);
        // Slow enough that a second approval would overlap the first if decisions were not serialized per claim.
        await new Promise(resolve => setTimeout(resolve, 60));
        return json({ id: deviceId, name });
      }
      return json({ job: null });
    },
  });

  assert.equal((await send(ownerBase, '/api/runtimes/enroll', { headers: asOwner('owner'), body: {} })).code, 200);
  const parked = await send(base, '/v1/runtime/enroll', { body: { code, name, key } });
  assert.equal(parked.code, 428);
  const claimed = parked.body.pairingId;

  // Two clicks that land together. One decision wins, the other answers with the same pairing.
  const [first, second] = await Promise.all([
    send(ownerBase, `/api/runtimes/pending/${claimed}/approve`, { headers: asOwner('owner'), body: {} }),
    send(ownerBase, `/api/runtimes/pending/${claimed}/approve`, { headers: asOwner('owner'), body: {} }),
  ]);
  assert.equal(first.code, 200, JSON.stringify(first.body));
  assert.equal(second.code, 200, JSON.stringify(second.body));
  assert.deepEqual(first.body, { id: deviceId, name });
  assert.deepEqual(second.body, first.body);
  assert.equal(mints.length, 1, 'one approval, minted once');
  assert.deepEqual(enrolments, ['parked', 'approved'], 'one enrolment, retried once by the relay');
  assert.deepEqual((await send(ownerBase, '/api/runtimes/pending', { method: 'GET', headers: asOwner('owner') })).body, []);
  assert.deepEqual((await send(base, '/v1/runtime/enroll', { body: { code, name, key } })).body, { id: deviceId, name },
    'the decided claim is still what the companion collects');
});

// A park that arrives after the owner decided - a companion request that was already in flight - must not reopen the
// claim, replace its material or unset its result. It is answered with the decision that was already made.
test('a late park does not unsettle a decided claim', { timeout: 15_000 }, async t => {
  const code = 'e'.repeat(43);
  const name = 'beast-test';
  const key = 'k'.repeat(43);
  const deviceId = '0a0a0a0a-0000-0000-0000-000000000000';
  const first = { status: 'approval_required', pairingId: '5b'.repeat(18) };
  let release;
  let arrived = 0;
  const { base, ownerBase, mints } = await runtime(t, {
    forward: async (agent, request) => {
      if (request.path === '/api/runtimes/enroll') return json({ code, expires: Date.now() + 60_000 });
      if (request.path === '/v1/runtime/enroll') {
        if (request.headers?.[APPROVAL_HEADER] !== undefined) return json({ id: deviceId, name });
        arrived += 1;
        // The second unapproved enrolment is the late one: it reaches the worker before the decision and answers after it.
        if (arrived === 1) return json(first, 428);
        await new Promise(resolve => { release = resolve; });
        return json({ status: 'approval_required', pairingId: '5b'.repeat(18) }, 428);
      }
      return json({ job: null });
    },
  });

  assert.equal((await send(ownerBase, '/api/runtimes/enroll', { headers: asOwner('owner'), body: {} })).code, 200);
  const parked = await send(base, '/v1/runtime/enroll', { body: { code, name, key } });
  assert.equal(parked.code, 428);
  const claimed = parked.body.pairingId;
  const inFlight = send(base, '/v1/runtime/enroll', { body: { code, name, key } });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(arrived, 2, 'the late request is at the worker while the owner decides');
  assert.equal((await send(ownerBase, `/api/runtimes/pending/${claimed}/approve`, { headers: asOwner('owner'), body: {} })).code, 200);
  release();
  const late = await inFlight;
  assert.equal(late.code, 200, JSON.stringify(late.body));
  assert.deepEqual(late.body, { id: deviceId, name });
  assert.equal(mints.length, 1);
  assert.deepEqual((await send(ownerBase, '/api/runtimes/pending', { method: 'GET', headers: asOwner('owner') })).body, [],
    'the settled claim is not offered again');
  assert.deepEqual((await send(base, '/v1/runtime/enroll', { body: { code, name, key } })).body, { id: deviceId, name });
  assert.equal(mints.length, 1, 'and nothing was signed twice');
});

// The companion's own request is parked until a person decides, so its retry has to be able to collect the pairing even
// when the owner's approval answer never reached the browser. Nothing about that retry mints anything or enrols twice.
test('a companion retry after a lost approve response still collects the pairing', { timeout: 15_000 }, async t => {
  const code = 'b'.repeat(43);
  const name = 'beast-test';
  const key = 'k'.repeat(43);
  const deviceId = '0f0f0f0f-0000-0000-0000-000000000000';
  let approved = 0;
  const { base, ownerBase, mints } = await runtime(t, {
    forward: async (agent, request) => {
      if (request.path === '/api/runtimes/enroll') return json({ code, expires: Date.now() + 60_000 });
      if (request.path === '/v1/runtime/enroll') {
        if (request.headers?.[APPROVAL_HEADER] === undefined) return json({ status: 'approval_required', pairingId: '8d'.repeat(18) }, 428);
        approved += 1;
        return json({ id: deviceId, name });
      }
      return json({ job: null });
    },
  });

  assert.equal((await send(ownerBase, '/api/runtimes/enroll', { headers: asOwner('owner'), body: {} })).code, 200);
  const claimed = (await send(base, '/v1/runtime/enroll', { body: { code, name, key } })).body.pairingId;
  // The owner approves over a connection the browser never reads: the pairing happened, the answer was lost.
  const lost = await send(ownerBase, `/api/runtimes/pending/${claimed}/approve`, { headers: asOwner('owner'), body: {} });
  assert.equal(lost.code, 200);
  assert.equal(approved, 1);
  assert.equal(mints.length, 1);

  // The companion, whose enrolment was parked, retries the identical request. It collects the enrolment, and neither the
  // relay nor the worker does anything a second time.
  const retried = await send(base, '/v1/runtime/enroll', { body: { code, name, key } });
  assert.equal(retried.code, 200, JSON.stringify(retried.body));
  assert.deepEqual(retried.body, { id: deviceId, name });
  assert.equal(approved, 1, 'the enrolment is not retried by the worker');
  assert.equal(mints.length, 1, 'and nothing is signed again');
});

// A pairing is owner-confirmed material, so the id a decision names is the record itself: an id this process never minted
// names nothing at all, even when it is the worker's own.
test('a stale decision names a claim the relay holds, never one a worker offered', { timeout: 15_000 }, async t => {
  const code = 'c'.repeat(43);
  const workerPairingId = '9e'.repeat(18);
  const { base, ownerBase, mints, calls } = await runtime(t, {
    forward: async (agent, request) => {
      if (request.path === '/api/runtimes/enroll') return json({ code, expires: Date.now() + 60_000 });
      if (request.path === '/v1/runtime/enroll') return json({ status: 'approval_required', pairingId: workerPairingId }, 428);
      return json({ job: null });
    },
  });
  assert.equal((await send(ownerBase, '/api/runtimes/enroll', { headers: asOwner('owner'), body: {} })).code, 200);
  const claimed = (await send(base, '/v1/runtime/enroll', { body: { code, name: 'beast-test', key: 'k'.repeat(43) } })).body.pairingId;
  const before = calls.length;
  // The worker's id, which a browser that saw the parked answer might hold, decides nothing: no approval, no forward.
  for (const path of ['approve', 'deny']) {
    assert.equal((await send(ownerBase, `/api/runtimes/pending/${workerPairingId}/${path}`, { headers: asOwner('owner'), body: {} })).code, 404);
  }
  assert.equal(calls.length, before);
  assert.equal(mints.length, 0);
  // The relay's own id is the one that decides it.
  assert.equal((await send(ownerBase, `/api/runtimes/pending/${claimed}/deny`, { headers: asOwner('owner'), body: {} })).code, 200);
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
  // The relay decides only which agent may ask. The admission token is the worker's to verify, so it crosses untouched -
  // and it must, because the worker verifies the token the caller presented and never substitutes the one it stored.
  const admission = authority.mint({ turn: 'a'.repeat(64), owner: 'owner', agent: agentId, input: 'Switch on the lamp' });
  const request = {
    headersDistinct: { 'content-type': ['application/json'], 'x-manolo-admission': [admission] },
    headers: { 'content-length': String(JSON.stringify(body).length) },
    iterator: async function* () { yield Buffer.from(JSON.stringify(body)); },
  };
  let answered;
  await ingress.execute(request, { writeHead(status, headers) { answered = { status, headers }; }, end(payload) { answered.body = JSON.parse(payload.toString('utf8')); }, destroyed: false }, agentId);
  assert.deepEqual(answered.body, { status: 'unavailable' });
  const executed = calls.at(-1);
  assert.equal(executed.path, '/v1/runtime/execute');
  assert.equal(executed.authorization, undefined, 'the relay sends its own worker token, never a caller-supplied one');
  assert.deepEqual(executed.headers, { 'x-manolo-admission': admission }, 'the caller\u2019s admission crosses, unchanged');
  assert.deepEqual(JSON.parse(executed.body.toString('utf8')), body);
  // An execution that presents no token is forwarded as one that presents none - the worker refuses it rather than being
  // handed something the caller did not send. A duplicated header is the same: ambiguous, so not forwarded at all.
  for (const headersDistinct of [{ 'content-type': ['application/json'] },
    { 'content-type': ['application/json'], 'x-manolo-admission': ['one', 'two'] }]) {
    await ingress.execute({
      headersDistinct, headers: { 'content-length': String(JSON.stringify(body).length) },
      iterator: async function* () { yield Buffer.from(JSON.stringify(body)); },
    }, { writeHead() {}, end() {}, destroyed: false }, agentId);
    assert.deepEqual(calls.at(-1).headers, {});
  }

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
