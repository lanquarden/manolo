import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ADMISSION_HEADER, APPROVAL_HEADER, OWNER_HEADER, createAdmission } from '../src/authority.mjs';
import { KID, RELAY_ENV, publicKeysJwk } from '../fixtures/admission.mjs';

// #95 relay boundary for private plan offers: a real authenticated relay and a synthetic worker. Nothing here starts a
// real worker, touches a repository, or reaches beyond loopback; the signature is checked with the fixture public key.

const relayPath = fileURLToPath(new URL('../src/relay.mjs', import.meta.url));
const PASSWORD = 'p'.repeat(32);
const OTHER_PASSWORD = 'q'.repeat(32);
const TOKEN = 't'.repeat(32);
const PLAIN_TOKEN = 'u'.repeat(32);
const basic = (user, password) => ({ authorization: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}` });
const OWNER = basic('owner', PASSWORD);
const OTHER = basic('other', OTHER_PASSWORD);
const verifier = createAdmission({ publicKeys: publicKeysJwk, kid: KID });
const OFFER_ID = 'offer-relay-1';
const DIGEST = 'a'.repeat(64);
const OTHER_DIGEST = 'b'.repeat(64);

const work = {
  offerId: OFFER_ID,
  declaration: {
    board: 'private/plan',
    idempotencyKey: 'relay-offer-95',
    tasks: [{ key: 'impl-1', blueprint: 'impl', assignment: 'Implement the offered slice' }],
  },
};

const REVIEW_OFFER = 'offer-review-1';
const review = {
  offerId: REVIEW_OFFER,
  digest: DIGEST,
  board: 'private/plan',
  channel: 'private/plan',
  finishRequired: true,
  decision: null,
  steps: [{
    key: 'impl-1',
    assignment: 'Implement the offered slice',
    blueprint: 'impl',
    needs: [],
    inputs: {},
    requires: {},
    model: { profile: 'standard', model: 'fixture-deep', thinkingLevel: 'medium' },
    catalogRevision: 'c'.repeat(64),
    snapshotRevision: 'd'.repeat(64),
    tools: ['report_progress', 'post_inbox', 'finish'],
    repository: null,
  }],
};

async function until(check, label, timeout = 10_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(25);
  }
  assert.fail(`Timed out: ${label}`);
}

async function startWorker(t) {
  const seen = [];
  const state = {};
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const send = (status, payload) => {
      const text = JSON.stringify(payload);
      res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
      res.end(text);
    };
    if (url.pathname === '/healthz') return send(200, { status: 'ok', component: 'worker', protocol: 2 });
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw === '' ? undefined : JSON.parse(raw);
    const preview = /^\/v1\/turns\/([A-Za-z0-9_-]{1,128})\/plan-preview$/.exec(url.pathname);
    const offers = /^\/v1\/turns\/([A-Za-z0-9_-]{1,128})\/plan-offers$/.exec(url.pathname);
    const offer = /^\/v1\/turns\/([A-Za-z0-9_-]{1,128})\/plan-offers\/([A-Za-z0-9_-]{1,128})(\/decision)?$/.exec(url.pathname);
    const kind = req.method === 'POST' && preview ? 'preview'
      : req.method === 'POST' && offers ? 'offer'
      : req.method === 'POST' && offer?.[3] ? 'decision'
      : req.method === 'GET' && offer && !offer[3] ? 'review' : undefined;
    if (!kind) return send(404, { error: 'not_found' });
    const entry = {
      kind, method: req.method, path: url.pathname, headers: req.headers, raw, body,
      owner: req.headers[OWNER_HEADER], authorization: req.headers.authorization,
      approval: req.headers[APPROVAL_HEADER], admission: req.headers[ADMISSION_HEADER],
      clientId: (preview ?? offers ?? offer)[1], offerId: offer?.[2],
    };
    seen.push(entry);
    const configured = state[kind];
    const outcome = typeof configured === 'function' ? configured(entry)
      : configured ?? (kind === 'review' ? { status: 200, body: review }
        : { status: 200, body: { offerId: body.offerId, digest: DIGEST } });
    return send(outcome.status ?? 200, outcome.body);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { url: `http://127.0.0.1:${server.address().port}`, seen, state };
}

async function startRelay(t, workerUrl) {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-relay-plan-offers-'));
  const config = join(dir, 'relay.json');
  await writeFile(config, JSON.stringify({
    agents: {
      primary: { url: workerUrl, tokenEnv: 'PRIMARY_TOKEN' },
      plain: { url: workerUrl, tokenEnv: 'PLAIN_TOKEN' },
    },
    owners: {
      owner: { agent: 'primary', passwordEnv: 'OWNER_PASSWORD' },
      other: { agent: 'plain', passwordEnv: 'OTHER_PASSWORD' },
    },
    routes: [], inbox: [],
  }));
  const child = spawn(process.execPath, [relayPath], {
    cwd: fileURLToPath(new URL('../', import.meta.url)), stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH, ...RELAY_ENV, MANOLO_RELAY_CONFIG: config, MANOLO_DATA_DIR: dir,
      MANOLO_DEMO: '1', MANOLO_COOKIE_SECURE: '0', MANOLO_WORK_SESSION_AGENT: 'primary',
      PRIMARY_TOKEN: TOKEN, PLAIN_TOKEN, OWNER_PASSWORD: PASSWORD, OTHER_PASSWORD, PORT: '0', MANOLO_INTERNAL_PORT: '0',
    },
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await once(child, 'close');
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  let logs = '';
  child.stdout.on('data', chunk => { logs += chunk; });
  child.stderr.on('data', chunk => { logs += chunk; });
  const port = await until(() => {
    assert.equal(child.exitCode, null, logs);
    return /web listening on .*:(\d+)/.exec(logs)?.[1];
  }, 'relay listener');
  return `http://127.0.0.1:${port}`;
}

async function call(base, path, { method = 'GET', body, auth = OWNER, headers = {} } = {}) {
  const answer = await fetch(new URL(path, base), {
    method, redirect: 'manual', signal: AbortSignal.timeout(10_000),
    headers: { ...auth, ...(body !== undefined && { 'content-type': 'application/json' }), ...headers },
    ...(body !== undefined && { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
  const text = await answer.text();
  let parsed;
  try { parsed = text === '' ? undefined : JSON.parse(text); } catch { parsed = text; }
  return { status: answer.status, body: parsed, text };
}

const postOffer = (base, clientId, body, { auth = OWNER, headers = {} } = {}) => call(
  base, `/api/turns/${clientId}/plan-offers`,
  { method: 'POST', auth, body, headers: { 'x-manolo-request': '1', ...headers } },
);

const spoof = {
  [OWNER_HEADER]: 'other', [APPROVAL_HEADER]: 'forged-approval', [ADMISSION_HEADER]: 'forged-admission',
  cookie: 'manolo_session=forged',
};
const generic503 = result => {
  assert.equal(result.status, 503);
  assert.deepEqual(Object.keys(result.body), ['error']);
  assert.equal(/RAW_|forged|SECRET_MARKER/.test(result.text), false, 'errors carry no raw fields');
};

test('relay signs an explicit decision only after checking the exact current review and validates its receipt', async t => {
  const worker = await startWorker(t);
  const base = await startRelay(t, worker.url);
  const path = `/api/turns/browser-review/plan-offers/${REVIEW_OFFER}/decision`;
  const approve = { decision: 'approve', digest: DIGEST };
  const post = (body, options) => call(base, path, {
    method: 'POST', headers: { 'x-manolo-request': '1', ...spoof }, body, ...options,
  });
  assert.equal((await post(approve, { auth: OTHER })).status, 404);
  assert.equal((await post(approve, { headers: {} })).status, 403);
  assert.equal((await call(base, path)).status, 405);
  assert.equal((await post(approve, { headers: { 'x-manolo-request': '1', 'content-type': 'text/plain' } })).status, 415);
  assert.equal((await post('x'.repeat(1025))).status, 413);
  for (const body of [
    { digest: DIGEST }, { decision: 'approve' }, { ...approve, decision: 'yes' }, { ...approve, digest: [DIGEST] },
    { ...approve, token: 'forged' }, { ...approve, offerId: REVIEW_OFFER }, { ...approve, owner: 'other' },
    `{"digest":"${DIGEST}","decision":"decline","decisi\\u006fn":"approve"}`,
  ]) assert.equal((await post(body)).status, 400);
  assert.equal(worker.seen.length, 0);

  for (const [changes, status] of [
    [{ digest: OTHER_DIGEST }, 409], [{ decision: 'decline' }, 409],
    [{ offerId: OFFER_ID }, 503], [{ steps: [] }, 503],
  ]) {
    worker.state.review = { body: { ...review, ...changes } };
    assert.equal((await post(approve)).status, status);
  }
  assert.equal(worker.seen.length, 4);
  assert.ok(worker.seen.every(entry => entry.kind === 'review' && !entry.approval));

  for (const [decision, action, planId] of [['approve', 'plan.file', '1'.repeat(32)], ['decline', 'plan.decline', null]]) {
    const body = { decision, digest: DIGEST };
    const receipt = { ...body, offerId: REVIEW_OFFER, planId };
    worker.state.review = { body: review };
    worker.state.decision = { body: receipt };
    const response = await post(body);
    assert.equal(response.status, 200, response.text);
    assert.deepEqual(response.body, receipt);
    const [read, signed] = worker.seen.slice(-2);
    assert.equal(read.kind, 'review');
    assert.equal(read.approval, undefined);
    assert.equal(signed.path, path.replace('/api/', '/v1/'));
    assert.equal(signed.owner, 'owner');
    assert.equal(signed.admission, undefined);
    assert.deepEqual(signed.body, body);
    verifier.verifyApproval({ token: signed.approval, action, agent: 'primary', owner: 'owner', digest: DIGEST });
    for (const changes of [
      { token: 'RAW_SECRET' }, { offerId: OFFER_ID }, { digest: OTHER_DIGEST },
      { decision: decision === 'approve' ? 'decline' : 'approve' }, { planId: planId ? null : '1'.repeat(32) },
      { planId: 'RAW_PLAN' },
    ]) {
      worker.state.decision = { body: { ...receipt, ...changes } };
      generic503(await post(body));
    }
  }
});

test('relay private plan offers sign only plan.offer after an exact preview and project strict reviews', { timeout: 60_000 }, async t => {
  const worker = await startWorker(t);
  const base = await startRelay(t, worker.url);

  // Work sessions must be enabled on the agent and mutations need the request guard; neither reaches the worker.
  const refusedBefore = worker.seen.length;
  assert.equal((await postOffer(base, 'plain-turn', work, { auth: OTHER })).status, 404);
  assert.equal((await call(base, `/api/turns/plain-turn/plan-offers/${OFFER_ID}`, { auth: OTHER })).status, 404);
  assert.equal((await call(base, '/api/turns/browser-offer-1/plan-offers', {
    method: 'POST', body: work, headers: { 'content-type': 'application/json' },
  })).status, 403);
  const path = '/api/turns/browser-guard/plan-offers';
  assert.equal((await call(base, path)).status, 405);
  assert.equal((await call(base, path + '/' + OFFER_ID, { method: 'POST' })).status, 405);
  assert.equal((await postOffer(base, 'browser-guard', work, { headers: { 'content-type': 'text/plain' } })).status, 415);
  assert.equal((await postOffer(base, 'browser-guard', 'x'.repeat(256 * 1024 + 1))).status, 413);
  assert.equal((await postOffer(base, 'browser-guard', '{')).status, 400);
  for (const [label, bad] of [
    ['extra field', { ...work, token: 'RAW_BROWSER_MARKER' }],
    ['missing declaration', { offerId: OFFER_ID }],
    ['unsafe offer id', { ...work, offerId: 'offer/bad' }],
    ['non-object declaration', { ...work, declaration: 'RAW_DECLARATION_MARKER' }],
  ]) {
    const refused = await postOffer(base, 'browser-bad-input', bad);
    assert.equal(refused.status, 400, label);
    assert.equal(/RAW_|forged/.test(refused.text), false, `${label}: no raw field in error`);
  }
  assert.equal(worker.seen.length, refusedBefore, 'refused requests never reach the worker');

  // Happy path: preview, then one plan.offer signature over that exact digest and the identical body.
  const happyBefore = worker.seen.length;
  const saved = await postOffer(base, 'browser-offer-1', work, { headers: spoof });
  assert.equal(saved.status, 200, saved.text);
  assert.deepEqual(saved.body, { offerId: OFFER_ID, digest: DIGEST });
  assert.deepEqual(Object.keys(saved.body).sort(), ['digest', 'offerId']);
  const calls = worker.seen.slice(happyBefore);
  assert.deepEqual(calls.map(entry => [entry.method, entry.path, entry.kind]), [
    ['POST', '/v1/turns/browser-offer-1/plan-preview', 'preview'],
    ['POST', '/v1/turns/browser-offer-1/plan-offers', 'offer'],
  ]);
  for (const entry of calls) {
    assert.equal(entry.owner, 'owner', 'the established owner overrides the browser header');
    assert.equal(entry.authorization, `Bearer ${TOKEN}`);
    assert.equal(entry.admission, undefined, 'no browser admission header is forwarded');
    assert.equal(entry.headers.cookie, undefined, 'no browser cookie is forwarded');
    assert.deepEqual(entry.body, work);
  }
  assert.equal(calls[0].raw, calls[1].raw, 'preview and offer carry the identical proposal');
  assert.equal(calls[0].approval, undefined, 'preview is unsigned');
  assert.notEqual(calls[1].approval, 'forged-approval');
  assert.ok(!JSON.stringify(calls[1].headers).includes('forged'));
  const evidence = verifier.verifyApproval({
    token: calls[1].approval, action: 'plan.offer', agent: 'primary', owner: 'owner', digest: DIGEST,
  });
  assert.equal(evidence.action, 'plan.offer');
  assert.equal(evidence.owner, 'owner');
  assert.equal(saved.text.includes(calls[1].approval), false, 'the signature is never returned to the owner');

  // A preview that does not describe exactly the requested proposal is a 503 before any signed call.
  for (const [label, respond] of [
    ['wrong id', entry => ({ body: { offerId: 'offer-other', digest: DIGEST } })],
    ['extra keys', entry => ({ body: { offerId: entry.body.offerId, digest: DIGEST, token: 'RAW_PREVIEW_MARKER' } })],
    ['invalid digest', entry => ({ body: { offerId: entry.body.offerId, digest: 'G'.repeat(64) } })],
  ]) {
    worker.state.preview = respond;
    const before = worker.seen.length;
    const refused = await postOffer(base, 'browser-bad-preview', work);
    generic503(refused);
    const made = worker.seen.slice(before);
    assert.deepEqual(made.map(entry => entry.kind), ['preview'], `${label}: no signed call`);
    assert.equal(made[0].approval, undefined, `${label}: preview stayed unsigned`);
  }

  // A worker refusal of the preview is the caller's 4xx and still never signs an offer.
  for (const [status, code] of [[400, undefined], [403, 'plan_offer_refused'], [409, 'offer_revision_mismatch']]) {
    worker.state.preview = () => ({
      status, body: { error: 'RAW_PREVIEW_REFUSAL', ...(code && { code }), secret: 'SECRET_MARKER' },
    });
    const before = worker.seen.length;
    const refused = await postOffer(base, 'browser-refused-preview', work);
    assert.equal(refused.status, status);
    assert.equal(refused.text.includes('RAW_'), false);
    assert.equal(refused.text.includes('SECRET_MARKER'), false);
    assert.ok(Object.keys(refused.body).every(key => ['error', 'code'].includes(key)));
    assert.equal(refused.body.code, code);
    assert.deepEqual(worker.seen.slice(before).map(entry => entry.kind), ['preview']);
  }

  // A saved receipt must match the preview exactly; malformed, extra or changed receipts are 503s.
  worker.state.preview = undefined;
  for (const [label, respond] of [
    ['wrong id', entry => ({ body: { offerId: 'offer-other', digest: DIGEST } })],
    ['extra keys', entry => ({ body: { offerId: entry.body.offerId, digest: DIGEST, token: 'RAW_RECEIPT_MARKER' } })],
    ['invalid digest', entry => ({ body: { offerId: entry.body.offerId, digest: 'short' } })],
    ['mismatched digest', entry => ({ body: { offerId: entry.body.offerId, digest: OTHER_DIGEST } })],
  ]) {
    worker.state.offer = respond;
    const before = worker.seen.length;
    const refused = await postOffer(base, 'browser-bad-receipt', work);
    generic503(refused);
    const made = worker.seen.slice(before);
    assert.deepEqual(made.map(entry => entry.kind), ['preview', 'offer'], label);
    verifier.verifyApproval({
      token: made[1].approval, action: 'plan.offer', agent: 'primary', owner: 'owner', digest: DIGEST,
    });
    assert.equal(refused.text.includes(OTHER_DIGEST), false);
  }

  // Owner review is a read with the established owner and no browser approval; a query is refused before forwarding.
  const reviewPath = `/api/turns/browser-review/plan-offers/${REVIEW_OFFER}`;
  const queryBefore = worker.seen.length;
  assert.equal((await call(base, `${reviewPath}?extra=1`)).status, 400);
  assert.equal(worker.seen.length, queryBefore);
  const reviewBefore = worker.seen.length;
  const viewed = await call(base, reviewPath, { headers: spoof });
  assert.equal(viewed.status, 200, viewed.text);
  assert.deepEqual(viewed.body, review);
  const reviewCalls = worker.seen.slice(reviewBefore);
  assert.equal(reviewCalls.length, 1);
  assert.deepEqual([reviewCalls[0].method, reviewCalls[0].path, reviewCalls[0].kind],
    ['GET', `/v1/turns/browser-review/plan-offers/${REVIEW_OFFER}`, 'review']);
  assert.equal(reviewCalls[0].owner, 'owner');
  assert.equal(reviewCalls[0].authorization, `Bearer ${TOKEN}`);
  assert.equal(reviewCalls[0].approval, undefined);
  assert.equal(reviewCalls[0].admission, undefined);
  assert.equal(reviewCalls[0].headers.cookie, undefined);

  // Malformed, mismatched or extra worker review fields are refused 503 and never forwarded.
  for (const [label, payload] of [
    ['malformed steps', { offerId: REVIEW_OFFER, digest: DIGEST, steps: 'RAW_REVIEW_MARKER' }],
    ['missing fields', { offerId: REVIEW_OFFER }],
    ['wrong offer id', { ...review, offerId: 'offer-other' }],
    ['extra top level', { ...review, token: 'RAW_REVIEW_MARKER', instructions: 'SECRET_MARKER' }],
    ['extra step field', { ...review, steps: [{ ...review.steps[0], workspacePath: 'RAW_STEP_MARKER' }] }],
    ['extra model field', { ...review, steps: [{ ...review.steps[0], model: { ...review.steps[0].model, secret: 'RAW_MODEL_MARKER' } }] }],
  ]) {
    worker.state.review = () => ({ body: payload });
    const before = worker.seen.length;
    const refused = await call(base, reviewPath);
    generic503(refused);
    assert.equal(worker.seen.length, before + 1, `${label}: worker read once`);
    assert.equal(refused.text.includes('RAW_'), false);
    assert.equal(refused.text.includes('SECRET_MARKER'), false);
  }
});
