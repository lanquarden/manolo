import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { ownerHeaders, RELAY_ENV, workerEnv } from '../fixtures/admission.mjs';

// #95 end-to-end private plan offers: a real relay and fixture worker. The relay previews, signs plan.offer
// and stores on the worker; no route decides, signs a filing or creates a Task.

const cwd = new URL('../', import.meta.url);
const token = 'w'.repeat(32);
const password = 'p'.repeat(32);
const owner = 'owner';
const agentId = 'primary';
const planAgent = 'pilot:user:ada';
const basic = `Basic ${Buffer.from(`${owner}:${password}`).toString('base64')}`;
const grant = {
  owner, agent: agentId, planAgent, board: 'private/plan',
  canPost: true, canLabel: true, maxTasks: 3, allowedBlueprints: ['impl'],
};
const declaration = assignment => ({
  board: 'private/plan',
  idempotencyKey: 'plan-relay-offer-95',
  tasks: [{ key: 'impl-1', blueprint: 'impl', assignment }],
});

async function until(check, label, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(25);
  }
  assert.fail(`Timed out: ${typeof label === 'function' ? label() : label}`);
}

function launch(t, role, env) {
  const child = spawn(process.execPath, [`src/${role}.mjs`], {
    cwd, env: { ...env }, stdio: ['ignore', 'pipe', 'pipe'], detached: true,
  });
  let log = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { log += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { log += chunk; });
  const closed = once(child, 'close');
  t.defer(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
    }
    await closed;
  });
  return {
    logs: () => log,
    async port(re) {
      return until(() => {
        assert.equal(child.exitCode, null, log);
        return re.exec(log)?.[1];
      }, `${role} listener`);
    },
  };
}

async function call(base, path, { method = 'GET', body, auth = true, csrf = false, headers = {} } = {}) {
  const response = await fetch(`${base}${path}`, {
    method, redirect: 'manual', signal: AbortSignal.timeout(10_000),
    headers: {
      ...(auth ? { authorization: basic } : {}),
      ...(body !== undefined && { 'content-type': 'application/json' }),
      ...(csrf && { 'x-manolo-request': '1' }),
      ...headers,
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  let parsed;
  try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = text; }
  return { status: response.status, body: parsed, headers: response.headers };
}

test('real relay and worker sign, save and review private plan offers without deciding or creating work', { timeout: 120_000 }, async context => {
  const t = new AsyncDisposableStack();
  context.after(() => t.disposeAsync());
  const storage = await mkdtemp(join(tmpdir(), 'manolo-relay-plan-offers-'));
  t.defer(() => rm(storage, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const workerData = join(storage, 'worker');
  const relayData = join(storage, 'relay');
  const bundles = join(storage, 'bundles');
  const privateInstructions = 'PRIVATE-RELAY-OFFER-INSTRUCTIONS-95';
  const localRepo = '/private/relay-offered-repository-95';
  await mkdir(bundles, { recursive: true });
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

  const worker = launch(t, 'worker', {
    PATH: process.env.PATH, PORT: '0', MANOLO_MODE: 'fixture', MANOLO_AGENT_ID: agentId, MANOLO_AGENT_TOKEN: token,
    MANOLO_DATA_DIR: workerData, MANOLO_CODING_TOOLS: '0', MANOLO_TASK_TICK_MS: '0',
    MANOLO_BLUEPRINTS_DIR: bundles, MANOLO_PRIVATE_PLAN_GRANT: JSON.stringify(grant), ...workerEnv(),
  });
  const workerUrl = `http://127.0.0.1:${await worker.port(/Manolo worker listening on (\d+)/)}`;
  const configPath = join(storage, 'relay.json');
  await writeFile(configPath, JSON.stringify({
    agents: { primary: { url: workerUrl, tokenEnv: 'PRIMARY_TOKEN' } },
    owners: { owner: { agent: agentId, passwordEnv: 'OWNER_PASSWORD' } },
    routes: [], inbox: [],
  }));
  const relay = launch(t, 'relay', {
    ...RELAY_ENV, PATH: process.env.PATH, PORT: '0', MANOLO_INTERNAL_PORT: '0', MANOLO_DATA_DIR: relayData,
    MANOLO_RELAY_CONFIG: configPath, PRIMARY_TOKEN: token, OWNER_PASSWORD: password,
    MANOLO_WORK_SESSION_AGENT: agentId,
  });
  const web = `http://127.0.0.1:${await relay.port(/web listening on .*:(\d+)/)}`;

  const browserTurn = async clientId => {
    const submitted = await call(web, '/api/turns', {
      method: 'POST', body: { id: clientId, text: 'fixture:hello' }, csrf: true,
    });
    assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
    return until(async () => {
      const response = await call(web, `/api/turns/${clientId}`);
      assert.equal(response.status, 200, JSON.stringify(response.body));
      return response.body.status !== 'pending' && response.body;
    }, `browser turn ${clientId} settles`);
  };

  const clientId = 'browser-relay-plan-offer';
  assert.equal((await browserTurn(clientId)).status, 'done');

  const db = new DatabaseSync(join(workerData, 'harness.sqlite'), { readOnly: true });
  t.defer(() => db.close());
  const count = (table, where = '', ...args) => db.prepare(`SELECT count(*) AS n FROM ${table}${where}`).get(...args).n;
  const noWork = () => {
    assert.equal(count('task_plan_decisions'), 0, 'no decision receipt');
    assert.equal(count('task_plans'), 0, 'no filed plan');
    assert.equal(count('task_plan_steps'), 0, 'no plan steps');
    assert.equal(count('task_ledger'), 0, 'no Tasks');
  };
  assert.equal(count('task_plan_offers'), 0, 'the turn created no offer');
  noWork();

  const offerId = 'offer-relay-1';
  const work = { offerId, declaration: declaration('Implement relay offered slice one') };
  const offersPath = `/api/turns/${clientId}/plan-offers`;

  // Authentication and CSRF are required before anything reaches the worker.
  assert.equal((await call(web, offersPath, { method: 'POST', body: work, auth: false, csrf: true })).status, 401);
  assert.equal((await call(web, offersPath, { method: 'POST', body: work })).status, 403);
  assert.equal((await call(web, offersPath, {
    method: 'POST', body: work, headers: { 'x-manolo-request': '0' },
  })).status, 403);
  // The body is exactly { offerId, declaration }; a caller-supplied digest or signing material is refused.
  for (const [label, body] of [
    ['caller digest', { ...work, digest: 'a'.repeat(64) }],
    ['caller signature', { ...work, token: 'not-a-signature' }],
    ['caller identity', { ...work, owner: 'other' }],
    ['missing declaration', { offerId }],
  ]) {
    assert.equal((await call(web, offersPath, { method: 'POST', body, csrf: true })).status, 400, label);
  }
  assert.equal(count('task_plan_offers'), 0, 'refused requests wrote no offer');
  noWork();

  // No browser preview, decision or signing route exists on the relay.
  for (const [method, path] of [
    ['GET', `/api/turns/${clientId}/plan-preview`],
    ['POST', `/api/turns/${clientId}/plan-preview`],
    ['POST', `/api/turns/${clientId}/plan-approve`],
    ['POST', `/api/turns/${clientId}/plan-decision`],
    ['POST', `/api/turns/${clientId}/plan-decisions`],
    ['POST', `/api/turns/${clientId}/plan-sign`],
    ['POST', `/api/turns/${clientId}/plan-offers/${offerId}/decide`],
  ]) {
    const body = method === 'POST'
      ? { ...work, digest: 'a'.repeat(64), decision: 'approve' } : undefined;
    const response = await call(web, path, { method, body, csrf: method === 'POST' });
    assert.equal(response.status, 404, `${method} ${path}`);
  }
  assert.equal((await call(web, `${offersPath}/${offerId}`, {
    method: 'POST', body: { offerId, digest: 'a'.repeat(64), decision: 'approve' }, csrf: true,
  })).status, 405, 'an offer is readable, never decided by POST');
  assert.equal(count('task_plan_offers'), 0, 'absent routes wrote no offer');
  noWork();

  // The relay previews, signs plan.offer and stores the immutable offer on the worker.
  const created = await call(web, offersPath, { method: 'POST', body: work, csrf: true });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.deepEqual(Object.keys(created.body).sort(), ['digest', 'offerId']);
  assert.equal(created.body.offerId, offerId);
  assert.match(created.body.digest, /^[0-9a-f]{64}$/);

  // Retry is idempotent. A valid-looking caller digest is still refused and cannot add an offer.
  const retried = await call(web, offersPath, { method: 'POST', body: work, csrf: true });
  assert.equal(retried.status, 200, JSON.stringify(retried.body));
  assert.deepEqual(retried.body, created.body);
  const calledDigest = await call(web, offersPath, {
    method: 'POST', body: { offerId: 'offer-caller-digest', declaration: work.declaration, digest: created.body.digest }, csrf: true,
  });
  assert.equal(calledDigest.status, 400);
  assert.equal(count('task_plan_offers'), 1, 'retry and refused digest leave one offer');

  // Different work under the same offer id conflicts and never replaces the stored declaration.
  const conflict = await call(web, offersPath, {
    method: 'POST', body: { offerId, declaration: declaration('Implement relay offered slice two') }, csrf: true,
  });
  assert.equal(conflict.status, 409, JSON.stringify(conflict.body));
  assert.equal(count('task_plan_offers'), 1);
  const stored = db.prepare('SELECT offer_id,digest,owner,agent,authority_owner,authority_agent,declaration_json FROM task_plan_offers').get();
  assert.deepEqual({ ...stored }, {
    offer_id: offerId, digest: created.body.digest, owner, agent: planAgent,
    authority_owner: owner, authority_agent: agentId, declaration_json: JSON.stringify(work.declaration),
  });
  noWork();

  // Owner review is the worker's projection, returned after the relay's schema check; no approval header is needed.
  const reviewed = await call(web, `${offersPath}/${offerId}`);
  assert.equal(reviewed.status, 200, JSON.stringify(reviewed.body));
  const direct = await fetch(`${workerUrl}/v1/turns/${clientId}/plan-offers/${offerId}`, {
    headers: { authorization: `Bearer ${token}`, ...ownerHeaders(owner) }, signal: AbortSignal.timeout(10_000),
  });
  assert.equal(direct.status, 200, await direct.clone().text());
  assert.deepEqual(reviewed.body, await direct.json(), 'relay returns the worker review unchanged');
  const view = reviewed.body;
  assert.equal(view.offerId, offerId);
  assert.equal(view.digest, created.body.digest);
  assert.equal(view.board, 'private/plan');
  assert.equal(view.channel, 'private/plan');
  assert.equal(view.decision, null);
  assert.equal(view.steps.length, 1);
  assert.equal(view.steps[0].key, 'impl-1');
  assert.equal(view.steps[0].assignment, work.declaration.tasks[0].assignment);
  assert.equal(view.steps[0].blueprint, 'impl');
  assert.deepEqual(view.steps[0].needs, []);
  assert.deepEqual(view.steps[0].inputs, {});
  assert.deepEqual(view.steps[0].requires, {});
  assert.deepEqual(view.steps[0].model, { profile: 'standard', model: 'fixture-deep', thinkingLevel: 'medium' });
  assert.equal(view.steps[0].repository, 'offered');
  for (const field of ['declaration', 'declaration_json', 'options', 'scope', 'parentSessionId', 'originTurnId', 'idempotencyKey', 'token']) {
    assert.equal(Object.hasOwn(view, field), false, `review omits ${field}`);
  }
  const serialized = JSON.stringify(view);
  for (const secret of [privateInstructions, localRepo, bundles, workerData, token, password, 'plan-relay-offer-95']) {
    assert.ok(!serialized.includes(secret), `review does not expose ${secret.slice(0, 40)}`);
  }

  // Review is addressed by the original turn and requires authentication.
  assert.equal((await call(web, `${offersPath}/${offerId}`, { auth: false })).status, 401);
  assert.equal((await call(web, `${offersPath}/${offerId}?owner=other`)).status, 400);
  assert.equal((await call(web, `${offersPath}/offer-unknown`)).status, 404);
  const otherTurn = 'browser-relay-plan-offer-other-turn';
  assert.equal((await browserTurn(otherTurn)).status, 'done');
  assert.equal((await call(web, `/api/turns/${otherTurn}/plan-offers/${offerId}`)).status, 404);

  // Still exactly one signed offer, and no decision, sign or preview request created work.
  assert.equal(count('task_plan_offers'), 1);
  noWork();
});
