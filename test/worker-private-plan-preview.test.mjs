import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { APPROVAL_HEADER } from '../src/authority.mjs';
import { authority, ownerHeaders, turnHeaders, workerEnv } from '../fixtures/admission.mjs';

// #95 worker private plan preview: a real fixture worker, its real Pi Durable turn, blueprint catalog and SQLite ledger.
// The route computes a filing digest only; it writes no offer, plan, Task or decision and exposes no approval or signing route.

const workerPath = fileURLToPath(new URL('../src/worker.mjs', import.meta.url));
const token = 'fixture-private-plan-preview-token';
const agentId = 'primary';
const owner = 'owner';
const other = 'other';
const planAgent = 'pilot:user:ada';
const derive = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const sessionKey = turnOwner => derive('web-session', turnOwner, agentId);
const scopedTurn = (turnOwner, id) => derive('web', turnOwner, agentId, id);
const grant = {
  owner, agent: agentId, planAgent, board: 'private/plan',
  canPost: true, canLabel: true, maxTasks: 3, allowedBlueprints: ['impl'],
};

const declaration = assignment => ({
  board: 'private/plan',
  idempotencyKey: 'plan-preview-95',
  tasks: [{ key: 'impl-1', blueprint: 'impl', assignment }],
});

async function until(check, label, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(25);
  }
  assert.fail(`Timed out: ${label}`);
}

async function tempDir(t, prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.defer(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}

async function bundleDir(t) {
  const dir = await tempDir(t, 'manolo-plan-preview-bundle-');
  await writeFile(join(dir, 'IDENTITY.md'), 'You implement one scoped plan slice.\n');
  await writeFile(join(dir, 'manifest.json'), JSON.stringify({
    version: 1,
    profiles: {
      standard: { description: 'Standard implementation profile', model: 'fixture-deep', thinkingLevel: 'medium' },
    },
    blueprints: {
      impl: {
        description: 'Implementation Task', role: 'task', profile: 'standard', files: ['IDENTITY.md'],
        tools: ['report_progress', 'post_inbox', 'finish'],
      },
    },
  }));
  return dir;
}

function workerEnvFor(dataDir, bundles, extra = {}) {
  return {
    PATH: process.env.PATH,
    MANOLO_DATA_DIR: dataDir, MANOLO_MODE: 'fixture', MANOLO_AGENT_ID: agentId, MANOLO_AGENT_TOKEN: token,
    MANOLO_CODING_TOOLS: '0', MANOLO_TASK_TICK_MS: '0', MANOLO_BLUEPRINTS_DIR: bundles, PORT: '0',
    ...workerEnv(), ...extra,
  };
}

async function launch(t, dataDir, bundles, extra = {}) {
  const child = spawn(process.execPath, [workerPath], {
    env: workerEnvFor(dataDir, bundles, extra), stdio: ['ignore', 'pipe', 'pipe'], detached: true,
  });
  let log = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { log += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { log += chunk; });
  const closed = once(child, 'close');
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
    await closed;
  };
  t.defer(stop);
  const port = await until(() => {
    assert.equal(child.exitCode, null, log);
    return /Manolo worker listening on (\d+)/.exec(log)?.[1];
  }, 'worker listener');
  return { base: `http://127.0.0.1:${port}`, stop };
}

async function refuseStartup(t, dataDir, bundles, raw, label) {
  const child = spawn(process.execPath, [workerPath], {
    env: workerEnvFor(dataDir, bundles, { MANOLO_PRIVATE_PLAN_GRANT: raw }),
    stdio: ['ignore', 'pipe', 'pipe'], detached: true,
  });
  let log = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { log += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { log += chunk; });
  t.defer(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  const [code] = await once(child, 'close', { signal: AbortSignal.timeout(15_000) });
  assert.equal(code, 1, `${label}: worker must refuse startup\n${log}`);
  assert.match(log, /MANOLO_PRIVATE_PLAN_GRANT/, label);
  assert.doesNotMatch(log, /Manolo worker listening/, label);
}

async function putTurn(worker, turnOwner, id, { workSessions = true, sessionId = sessionKey(turnOwner), text = 'fixture:hello' } = {}) {
  const scoped = scopedTurn(turnOwner, id);
  const response = await fetch(`${worker.base}/v1/turns/${scoped}`, {
    method: 'PUT', signal: AbortSignal.timeout(10_000),
    headers: {
      authorization: `Bearer ${token}`, 'content-type': 'application/json',
      ...turnHeaders({ turn: scoped, owner: turnOwner, agent: agentId, input: text }),
    },
    body: JSON.stringify({ sessionId, clientId: id, text, workSessions }),
  });
  assert.ok([200, 202].includes(response.status), await response.clone().text());
  return scoped;
}

async function settledTurn(worker, turnOwner, id) {
  return until(async () => {
    const response = await fetch(`${worker.base}/v1/turns/${id}`, {
      headers: { authorization: `Bearer ${token}`, ...ownerHeaders(turnOwner) },
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(response.status, 200, await response.clone().text());
    const body = await response.json();
    return body.status !== 'pending' && body;
  }, `settled turn ${id}`);
}

async function getJson(worker, path, turnOwner = owner) {
  const response = await fetch(`${worker.base}${path}`, {
    headers: { authorization: `Bearer ${token}`, ...ownerHeaders(turnOwner) },
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(response.status, 200, await response.clone().text());
  return response.json();
}

async function preview(worker, id, body, { owner: asserted = owner, auth = true } = {}) {
  const response = await fetch(`${worker.base}/v1/turns/${id}/plan-preview`, {
    method: 'POST', signal: AbortSignal.timeout(10_000),
    headers: {
      'content-type': 'application/json', ...(asserted === undefined ? {} : ownerHeaders(asserted)),
      ...(auth ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

async function postOffer(worker, id, body, { owner: asserted = owner, auth = true, approval } = {}) {
  const response = await fetch(`${worker.base}/v1/turns/${id}/plan-offers`, {
    method: 'POST', signal: AbortSignal.timeout(10_000),
    headers: {
      'content-type': 'application/json', ...(asserted === undefined ? {} : ownerHeaders(asserted)),
      ...(auth ? { authorization: `Bearer ${token}` } : {}),
      ...(approval === undefined ? {} : { [APPROVAL_HEADER]: approval }),
    },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

async function getOffer(worker, id, offerId, { owner: asserted = owner, auth = true } = {}) {
  const response = await fetch(`${worker.base}/v1/turns/${id}/plan-offers/${offerId}`, {
    headers: {
      ...(asserted === undefined ? {} : ownerHeaders(asserted)),
      ...(auth ? { authorization: `Bearer ${token}` } : {}),
    },
    signal: AbortSignal.timeout(10_000),
  });
  return { status: response.status, body: await response.json() };
}

test('only the granted web Conversation can propose or see the link on a shared worker', async context => {
  const t = new AsyncDisposableStack();
  context.after(() => t.disposeAsync());
  const bundles = await bundleDir(t);
  const dataDir = await tempDir(t, 'manolo-plan-proposal-');
  const worker = await launch(t, dataDir, bundles, {
    ...workerEnv([owner, other]), MANOLO_PRIVATE_PLAN_GRANT: JSON.stringify(grant),
    MANOLO_RELAY_URL: 'http://127.0.0.1:1', MANOLO_FIXTURE_TOOLS: '1',
  });
  const db = new DatabaseSync(join(dataDir, 'harness.sqlite'), { readOnly: true });
  t.defer(() => db.close());
  const text = 'fixture-tool:' + JSON.stringify({
    name: 'propose_plan', args: { tasks: declaration('Prepare a patch').tasks },
  });
  const id = 'same-id';
  await putTurn(worker, owner, id, { text });
  const proposed = await settledTurn(worker, owner, id);
  assert.match(proposed.planOfferId, /^[0-9a-f]{64}$/);
  await putTurn(worker, other, id, { text });
  const refused = await settledTurn(worker, other, id);
  assert.equal(refused.planOfferId, undefined);
  assert.equal(refused.tools[0].diagnostics[0].code, 'tool_unavailable');
  assert.equal((await getJson(worker, '/v1/conversations', other)).turns[0].planOfferId, undefined);
  await putTurn(worker, owner, 'wrong-session', { text, sessionId: 'not-the-private-scope' });
  assert.equal((await settledTurn(worker, owner, 'wrong-session')).tools[0].diagnostics[0].code, 'tool_unavailable');
  assert.deepEqual(db.prepare('SELECT offer_id FROM task_plan_offers').all().map(row => row.offer_id), [proposed.planOfferId]);
  assert.equal(db.prepare('SELECT count(*) AS n FROM task_ledger').get().n, 0);
});

test('private plan preview computes exact digests for a placed work-session turn without writing ledger state', { timeout: 120_000 }, async context => {
  // Close SQLite handles and stop each worker before deleting its data directory.
  const t = new AsyncDisposableStack();
  context.after(() => t.disposeAsync());
  const bundles = await bundleDir(t);
  const dataDir = await tempDir(t, 'manolo-plan-preview-data-');
  const worker = await launch(t, dataDir, bundles, { MANOLO_PRIVATE_PLAN_GRANT: JSON.stringify(grant) });

  // The worker loaded the Task Blueprint and resolved its profile against the fixture model catalog.
  const catalog = await getJson(worker, '/v1/blueprints');
  const impl = catalog.blueprints.find(row => row.id === 'impl');
  assert.ok(impl?.available, JSON.stringify(catalog));
  assert.deepEqual(impl.profile, { id: 'standard', model: 'manolo-fixture/fixture-deep', thinkingLevel: 'medium' });
  assert.ok(catalog.profiles.some(row => row.id === 'standard' && row.available));

  // A modern browser work-session turn: stored key is the Pi turn ID and the session is the derived scope.
  const clientId = 'browser-plan-preview';
  const scoped = await putTurn(worker, owner, clientId);
  assert.equal((await settledTurn(worker, owner, clientId)).status, 'done');
  const db = new DatabaseSync(join(dataDir, 'harness.sqlite'), { readOnly: true });
  t.defer(() => db.close());
  const row = db.prepare('SELECT id,client_id,owner,agent,session_id,pi_turn FROM turns WHERE client_id=?').get(clientId);
  assert.deepEqual({ ...row }, {
    id: scoped, client_id: clientId, owner, agent: agentId,
    session_id: sessionKey(owner), pi_turn: scoped,
  });

  const valid = { offerId: 'offer-preview-1', declaration: declaration('Implement preview slice one') };
  const first = await preview(worker, clientId, valid);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.deepEqual(Object.keys(first.body).sort(), ['digest', 'offerId']);
  assert.equal(first.body.offerId, valid.offerId);
  assert.match(first.body.digest, /^[0-9a-f]{64}$/);

  const repeated = await preview(worker, clientId, valid);
  assert.equal(repeated.status, 200, JSON.stringify(repeated.body));
  assert.deepEqual(repeated.body, first.body);

  const changed = await preview(worker, clientId, {
    offerId: valid.offerId, declaration: declaration('Implement preview slice two'),
  });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  assert.equal(changed.body.offerId, valid.offerId);
  assert.match(changed.body.digest, /^[0-9a-f]{64}$/);
  assert.notEqual(changed.body.digest, first.body.digest, 'a changed assignment changes the digest');

  // Authentication, ownership, exact body shape and turn placement refusals.
  assert.equal((await preview(worker, clientId, valid, { auth: false })).status, 401, 'missing worker bearer');
  assert.equal((await preview(worker, clientId, valid, { owner: other })).status, 403, 'wrong asserted owner');
  assert.equal((await preview(worker, clientId, { ...valid, options: { owner: other } })).status, 400, 'caller options');
  assert.equal((await preview(worker, clientId, { ...valid, decision: 'approve', token: 'x' })).status, 400, 'no decision input');
  assert.equal((await preview(worker, 'never-admitted', valid)).status, 404, 'unknown turn');

  await putTurn(worker, other, 'foreign-turn');
  assert.equal((await settledTurn(worker, other, 'foreign-turn')).status, 'done');
  assert.equal((await preview(worker, 'foreign-turn', valid)).status, 404, 'foreign owner turn');

  await putTurn(worker, owner, 'plain-turn', {
    workSessions: false, sessionId: `${sessionKey(owner)}-plain`, text: 'fixture:hello',
  });
  assert.equal((await settledTurn(worker, owner, 'plain-turn')).status, 'done');
  assert.equal((await preview(worker, 'plain-turn', valid)).status, 403, 'non-work-session turn');

  // Preview is POST-only; decisions require a stored offer, not just a turn and preview digest.
  const invalidMethod = await fetch(`${worker.base}/v1/turns/${clientId}/plan-preview`, {
    headers: { authorization: `Bearer ${token}`, ...ownerHeaders(owner) }, signal: AbortSignal.timeout(10_000),
  });
  assert.equal(invalidMethod.status, 405);
  for (const suffix of ['plan-approve', 'plan-decision', 'plan-sign']) {
    const response = await fetch(`${worker.base}/v1/turns/${clientId}/${suffix}`, {
      method: 'POST', signal: AbortSignal.timeout(10_000),
      headers: { authorization: `Bearer ${token}`, ...ownerHeaders(owner), 'content-type': 'application/json' },
      body: JSON.stringify(valid),
    });
    assert.equal(response.status, 404, `unexpected ${suffix} route`);
  }

  // Every preview, including repeated and refused requests, wrote no offer, plan, Task or decision.
  for (const table of ['task_plan_offers', 'task_plan_decisions', 'task_plans', 'task_plan_steps', 'task_ledger']) {
    assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0, `${table} stays empty`);
  }

  // Reopen the same turn, first with the same pins, then changed instructions, then no grant.
  await worker.stop();
  const restart = await launch(t, dataDir, bundles, { MANOLO_PRIVATE_PLAN_GRANT: JSON.stringify(grant) });
  assert.deepEqual(await preview(restart, clientId, valid), first);
  await restart.stop();
  await writeFile(join(bundles, 'IDENTITY.md'), 'Different pinned instructions.\n');
  const updated = await launch(t, dataDir, bundles, { MANOLO_PRIVATE_PLAN_GRANT: JSON.stringify(grant) });
  const revised = await preview(updated, clientId, valid);
  assert.equal(revised.status, 200);
  assert.notEqual(revised.body.digest, first.body.digest);
  await updated.stop();
  const disabled = await launch(t, dataDir, bundles);
  assert.equal((await preview(disabled, clientId, valid)).status, 404, 'preview disabled without grant');

  // Malformed or mismatched configuration refuses startup instead of silently disabling or widening the grant.
  for (const [label, raw] of [
    ['invalid JSON', '{"owner":'],
    ['extra grant field', JSON.stringify({ ...grant, extra: true })],
    ['wrong worker agent', JSON.stringify({ ...grant, agent: 'secondary' })],
  ]) {
    const badDir = await tempDir(t, 'manolo-plan-preview-bad-');
    await refuseStartup(t, badDir, bundles, raw, label);
  }
});

test('private plan offers persist signed work once and project owner review without writing decisions or tasks', { timeout: 120_000 }, async context => {
  const t = new AsyncDisposableStack();
  context.after(() => t.disposeAsync());
  const bundles = await bundleDir(t);
  const privateInstructions = 'PRIVATE-OFFER-INSTRUCTIONS-95';
  const localRepo = '/private/offered-repository-95';
  await writeFile(join(bundles, 'IDENTITY.md'), `You implement one scoped plan slice. ${privateInstructions}\n`);
  await writeFile(join(bundles, 'manifest.json'), JSON.stringify({
    version: 1,
    profiles: {
      standard: { description: 'Standard implementation profile', model: 'fixture-deep', thinkingLevel: 'medium' },
    },
    repositories: { offered: { remote: localRepo, base: 'main' } },
    blueprints: {
      impl: {
        description: 'Implementation Task', role: 'task', profile: 'standard', files: ['IDENTITY.md'],
        tools: ['report_progress', 'post_inbox', 'finish'], repository: 'offered',
      },
    },
  }));
  const dataDir = await tempDir(t, 'manolo-plan-offer-data-');
  const worker = await launch(t, dataDir, bundles, { MANOLO_PRIVATE_PLAN_GRANT: JSON.stringify(grant) });
  const clientId = 'browser-plan-offer';
  await putTurn(worker, owner, clientId);
  assert.equal((await settledTurn(worker, owner, clientId)).status, 'done');
  const db = new DatabaseSync(join(dataDir, 'harness.sqlite'), { readOnly: true });
  t.defer(() => db.close());
  const count = (table, where = '', ...args) => db.prepare(`SELECT count(*) AS n FROM ${table}${where}`).get(...args).n;

  const offerId = 'offer-signed-1';
  const work = { offerId, declaration: declaration('Implement offered slice one') };
  const previewed = await preview(worker, clientId, work);
  assert.equal(previewed.status, 200, JSON.stringify(previewed.body));
  const digest = previewed.body.digest;
  const approval = authority.mintApproval({ owner, agent: agentId, action: 'plan.offer', digest });
  const persisted = await postOffer(worker, clientId, work, { approval });
  assert.equal(persisted.status, 200, JSON.stringify(persisted.body));
  assert.deepEqual(persisted.body, { offerId, digest });
  assert.deepEqual(await postOffer(worker, clientId, work, { approval }), persisted);
  assert.equal(count('task_plan_offers'), 1, 'repeat writes no second offer');
  assert.equal((await postOffer(worker, clientId, work)).status, 403, 'replay still requires authorization');

  // Signed offer creation requires a valid plan.offer approval from the configured owner and agent for this exact digest.
  const denied = { offerId: 'offer-unauthorized', declaration: declaration('Work with no valid approval') };
  const deniedPreview = await preview(worker, clientId, denied);
  assert.equal(deniedPreview.status, 200, JSON.stringify(deniedPreview.body));
  const deniedDigest = deniedPreview.body.digest;
  const validDeniedToken = authority.mintApproval({ owner, agent: agentId, action: 'plan.offer', digest: deniedDigest });
  const parts = validDeniedToken.split('.');
  const tampered = `${parts[0]}.${parts[1]}.${(parts[2][0] === 'A' ? 'B' : 'A') + parts[2].slice(1)}`;
  for (const [label, approvalToken] of [
    ['missing approval', undefined],
    ['tampered signature', tampered],
    ['wrong action', authority.mintApproval({ owner, agent: agentId, action: 'plan.decline', digest: deniedDigest })],
    ['wrong digest', authority.mintApproval({ owner, agent: agentId, action: 'plan.offer', digest: '0'.repeat(64) })],
    ['wrong signing owner', authority.mintApproval({ owner: other, agent: agentId, action: 'plan.offer', digest: deniedDigest })],
  ]) {
    const refused = await postOffer(worker, clientId, denied, approvalToken === undefined ? {} : { approval: approvalToken });
    assert.equal(refused.status, 403, `${label}: ${JSON.stringify(refused.body)}`);
  }
  assert.equal((await postOffer(worker, clientId, denied, { approval: validDeniedToken, owner: other })).status, 403, 'wrong asserted owner');
  assert.equal((await postOffer(worker, clientId, denied, { approval: validDeniedToken, auth: false })).status, 401, 'missing worker bearer');
  assert.equal((await postOffer(worker, clientId, { ...denied, options: { owner: other } }, { approval: validDeniedToken })).status, 400, 'caller options');
  assert.equal(count('task_plan_offers', ' WHERE offer_id=?', denied.offerId), 0, 'no unsigned offer persisted');

  // A validly signed different declaration under an existing offer id conflicts without rewriting the immutable offer.
  const changedWork = { offerId, declaration: declaration('Implement offered slice two') };
  const changedPreview = await preview(worker, clientId, changedWork);
  assert.equal(changedPreview.status, 200, JSON.stringify(changedPreview.body));
  assert.notEqual(changedPreview.body.digest, digest);
  const changedApproval = authority.mintApproval({
    owner, agent: agentId, action: 'plan.offer', digest: changedPreview.body.digest,
  });
  const conflict = await postOffer(worker, clientId, changedWork, { approval: changedApproval });
  assert.equal(conflict.status, 409, JSON.stringify(conflict.body));
  const stored = db.prepare('SELECT digest,declaration_json FROM task_plan_offers WHERE offer_id=?').get(offerId);
  assert.equal(stored.digest, digest);
  assert.equal(stored.declaration_json, JSON.stringify(work.declaration));

  // Owner review is an ordinary authenticated read: no approval header, no raw declaration/options or private material.
  const reviewed = await getOffer(worker, clientId, offerId);
  assert.equal(reviewed.status, 200, JSON.stringify(reviewed.body));
  const view = reviewed.body;
  assert.equal(view.offerId, offerId);
  assert.equal(view.digest, digest);
  assert.equal(view.board, 'private/plan');
  assert.equal(view.channel, 'private/plan');
  assert.ok(Array.isArray(view.steps));
  assert.equal(view.steps.length, 1);
  const [step] = view.steps;
  assert.equal(step.key, 'impl-1');
  assert.equal(step.assignment, work.declaration.tasks[0].assignment);
  assert.equal(step.blueprint, 'impl');
  assert.deepEqual(step.needs, []);
  assert.deepEqual(step.inputs, {});
  assert.deepEqual(step.requires, {});
  assert.deepEqual(step.model, { profile: 'standard', model: 'fixture-deep', thinkingLevel: 'medium' });
  for (const field of ['declaration', 'declaration_json', 'options', 'scope', 'parentSessionId', 'originTurnId', 'idempotencyKey', 'token']) {
    assert.equal(Object.hasOwn(view, field), false, `review omits ${field}`);
  }
  const serialized = JSON.stringify(view);
  for (const secret of [privateInstructions, localRepo, bundles, dataDir, 'IDENTITY.md', token, approval, validDeniedToken]) {
    assert.ok(!serialized.includes(secret), `review does not expose ${secret.slice(0, 32)}`);
  }
  assert.ok(!serialized.includes('plan-preview-95'), 'review does not expose raw declaration key');

  const otherTurn = 'browser-plan-offer-other-turn';
  await putTurn(worker, owner, otherTurn);
  assert.equal((await settledTurn(worker, owner, otherTurn)).status, 'done');
  assert.equal((await getOffer(worker, otherTurn, offerId)).status, 404, 'offer on another turn');
  assert.equal((await getOffer(worker, clientId, 'offer-unknown')).status, 404, 'unknown offer id');
  assert.equal((await getOffer(worker, clientId, offerId, { owner: other })).status, 403, 'wrong owner');
  assert.equal((await getOffer(worker, clientId, offerId, { auth: false })).status, 401, 'missing bearer');

  // Both route IDs are URL-safe; an unsafe turn id never reaches the handler and an unsafe offer id is never persisted.
  for (const path of [
    `/v1/turns/${clientId}/plan-offers/${offerId}.bad`,
    `/v1/turns/${clientId}/plan-offers/${encodeURIComponent(offerId + '/bad')}`,
    `/v1/turns/bad.turn/plan-offers/${offerId}`,
  ]) {
    const response = await fetch(`${worker.base}${path}`, {
      headers: { authorization: `Bearer ${token}`, ...ownerHeaders(owner) }, signal: AbortSignal.timeout(10_000),
    });
    assert.equal(response.status, 404, path);
  }
  const badTurn = await fetch(`${worker.base}/v1/turns/bad.turn/plan-offers`, {
    method: 'POST', signal: AbortSignal.timeout(10_000),
    headers: {
      authorization: `Bearer ${token}`, ...ownerHeaders(owner), 'content-type': 'application/json', [APPROVAL_HEADER]: approval,
    },
    body: JSON.stringify(work),
  });
  assert.equal(badTurn.status, 404, 'unsafe turn id');
  const unsafeWork = { offerId: 'offer/bad id', declaration: declaration('Unsafe offer id') };
  const unsafePreview = await preview(worker, clientId, unsafeWork);
  assert.equal(unsafePreview.status, 400, JSON.stringify(unsafePreview.body));
  const unsafePosted = await postOffer(worker, clientId, unsafeWork, { approval });
  assert.equal(unsafePosted.status, 400, JSON.stringify(unsafePosted.body));
  assert.equal(count('task_plan_offers', ' WHERE offer_id=?', unsafeWork.offerId), 0, 'unsafe offer id not persisted');

  // Offers survive a restart and still replay only with the signed approval for their exact digest.
  await worker.stop();
  const restarted = await launch(t, dataDir, bundles, { MANOLO_PRIVATE_PLAN_GRANT: JSON.stringify(grant) });
  assert.deepEqual(await getOffer(restarted, clientId, offerId), reviewed);
  assert.deepEqual(await postOffer(restarted, clientId, work, { approval }), persisted);

  // A changed catalog makes the stored digest stale, so review and re-offering both refuse.
  await restarted.stop();
  await writeFile(join(bundles, 'IDENTITY.md'), `Changed private instructions ${privateInstructions}-stale\n`);
  const stale = await launch(t, dataDir, bundles, { MANOLO_PRIVATE_PLAN_GRANT: JSON.stringify(grant) });
  const staleGet = await getOffer(stale, clientId, offerId);
  assert.equal(staleGet.status, 409, JSON.stringify(staleGet.body));
  const stalePost = await postOffer(stale, clientId, work, { approval });
  assert.equal(stalePost.status, 403, JSON.stringify(stalePost.body));

  // Restore the original pins to isolate grant revocation from the stale-catalog refusal.
  await stale.stop();
  await writeFile(join(bundles, 'IDENTITY.md'), `You implement one scoped plan slice. ${privateInstructions}\n`);
  const restricted = await launch(t, dataDir, bundles, {
    MANOLO_PRIVATE_PLAN_GRANT: JSON.stringify({ ...grant, allowedBlueprints: ['other'] }),
  });
  const restrictedGet = await getOffer(restricted, clientId, offerId);
  assert.ok(restrictedGet.status >= 400 && restrictedGet.status < 500, JSON.stringify(restrictedGet.body));
  const restrictedPost = await postOffer(restricted, clientId, work, { approval });
  assert.ok(restrictedPost.status >= 400 && restrictedPost.status < 500, JSON.stringify(restrictedPost.body));
  await restricted.stop();
  const disabled = await launch(t, dataDir, bundles);
  assert.equal((await getOffer(disabled, clientId, offerId)).status, 404, 'review disabled without grant');
  assert.equal((await postOffer(disabled, clientId, work, { approval })).status, 404, 'offers disabled without grant');

  // Only the one signed offer exists; decisions, plans, steps and Tasks stay empty.
  assert.equal(count('task_plan_offers'), 1);
  const rows = db.prepare('SELECT offer_id,digest,authority_owner,authority_agent FROM task_plan_offers').all();
  assert.deepEqual({ ...rows[0] }, { offer_id: offerId, digest, authority_owner: owner, authority_agent: agentId });
  for (const table of ['task_plan_decisions', 'task_plans', 'task_plan_steps', 'task_ledger']) {
    assert.equal(count(table), 0, `${table} stays empty`);
  }
});
