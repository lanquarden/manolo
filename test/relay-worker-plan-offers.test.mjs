import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { authority, ownerHeaders, RELAY_ENV, workerEnv } from '../fixtures/admission.mjs';

// #95: only an explicit owner decision may turn a signed proposal into work.
const clientId = 'browser-relay-plan-offer';
const offerId = 'offer-relay-1';
const offersPath = `/api/turns/${clientId}/plan-offers`;
const reviewPath = `${offersPath}/${offerId}`;
const decisionPath = `${reviewPath}/decision`;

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

async function fixture(context, shared) {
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
        tools: ['report_progress', 'post_inbox', 'finish'], ...(!shared && { repository: 'offered' }),
      },
    },
  }));

  let web, processes;
  t.defer(() => processes.disposeAsync());
  async function restart({ enabled = true, workSessions = true, target = shared?.target } = {}) {
    await processes?.disposeAsync();
    processes = new AsyncDisposableStack();
    const worker = launch(processes, 'worker', {
      PATH: process.env.PATH, PORT: '0', MANOLO_MODE: 'fixture', MANOLO_AGENT_ID: agentId, MANOLO_AGENT_TOKEN: token,
      MANOLO_DATA_DIR: workerData, MANOLO_CODING_TOOLS: '0', MANOLO_TASK_TICK_MS: shared ? '100' : '0',
      ...(target && { MANOLO_TASK_SLOTS: '1', MANOLO_SHARED_PLAN_GRANT: JSON.stringify(target),
        MANOLO_SHARED_PLAN_TOKEN: shared.token }),
      MANOLO_RELAY_URL: 'http://127.0.0.1:1', MANOLO_FIXTURE_TOOLS: '1',
      MANOLO_BLUEPRINTS_DIR: bundles, ...(enabled && { MANOLO_PRIVATE_PLAN_GRANT: JSON.stringify(grant) }), ...workerEnv(),
    });
    const workerUrl = `http://127.0.0.1:${await worker.port(/Manolo worker listening on (\d+)/)}`;
    const configPath = join(storage, 'relay.json');
    await writeFile(configPath, JSON.stringify({
      agents: { primary: { url: workerUrl, tokenEnv: 'PRIMARY_TOKEN' } },
      owners: { owner: { agent: agentId, passwordEnv: 'OWNER_PASSWORD' } },
      routes: [], inbox: [],
    }));
    const relay = launch(processes, 'relay', {
      ...RELAY_ENV, PATH: process.env.PATH, PORT: '0', MANOLO_INTERNAL_PORT: '0', MANOLO_DATA_DIR: relayData,
      MANOLO_RELAY_CONFIG: configPath, PRIMARY_TOKEN: token, OWNER_PASSWORD: password,
      MANOLO_WORK_SESSION_AGENT: workSessions ? agentId : '',
    });
    web = `http://127.0.0.1:${await relay.port(/web listening on .*:(\d+)/)}`;
    return { web, workerUrl };
  }
  const urls = await restart();

  const browserTurn = async (clientId, text = 'fixture:hello') => {
    const submitted = await call(web, '/api/turns', {
      method: 'POST', body: { id: clientId, text }, csrf: true,
    });
    assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
    return until(async () => {
      const response = await call(web, `/api/turns/${clientId}`);
      assert.equal(response.status, 200, JSON.stringify(response.body));
      return response.body.status !== 'pending' && response.body;
    }, `browser turn ${clientId} settles`);
  };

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
  return { ...urls, restart, browserTurn, db, count, noWork, bundles, privateInstructions, localRepo, workerData };
}

for (const { name, reassign, cancel } of [
  { name: 'lost batch, claim and completion replies, cold retry and confirmed dependencies' },
  { name: 'reassignment after receipt read and Board outage fence execution', reassign: true },
  { name: 'cancel during lost claim reply and recover lost release reply', cancel: true },
]) test('shared filing: ' + name, {
  skip: !process.env.MANOLO_TEST_SHARED_BATCH, timeout: 90_000,
}, async t => {
  const { startBoard, newTokens } = await import('../pilots/board/server.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'shared-plan-'));
  const tokens = newTokens();
  const batches = [];
  const claims = [];
  const completions = [];
  const releases = [];
  let offline = false;
  let refused = 0;
  let withheld = 0;
  let confirm = false;
  const board = await startBoard({ dir, tokens, wrapFetch: handle => async req => {
    if (offline) {
      refused++;
      return new Response(null, { status: 503 });
    }
    if (reassign && req.url.includes('/tasks/batch/')) {
      const res = await handle(req);
      const { tasks } = await res.clone().json();
      // The worker gets the genuine pristine receipt, after the actor changed.
      const assigned = await fetch(board.url + '/tasks/' + tasks[0].id + '/assign', {
        method: 'POST', headers, body: JSON.stringify({ for: null }),
      });
      assert.equal(assigned.status, 200);
      offline = true;
      return res;
    }
    const action = /\/tasks\/(\d+)\/(claim|complete|release)$/.exec(req.url);
    if (action) {
      const body = await req.clone().json();
      const res = await handle(req);
      assert.equal(res.status, 200);
      if (action[2] === 'claim') {
        claims.push({ id: action[1], token: body.token });
        if (!reassign && claims.length === 1) {
          offline = true;
          return new Response(null, { status: 503 });
        }
      } else if (action[2] === 'release') {
        releases.push({ id: action[1], token: body.token });
        return new Response(null, { status: 503 });
      } else {
        completions.push({ id: action[1], result: body.result });
        return new Response(null, { status: 503 });
      }
      return res;
    }
    if (!confirm && req.url.includes('/events?')) {
      withheld++;
      return Response.json({ events: [] });
    }
    if (!req.url.endsWith('/tasks/batch')) return handle(req);
    batches.push(await req.clone().json());
    const res = await handle(req);
    assert.ok([200, 201].includes(res.status), String(res.status));
    return batches.length === 1 ? new Response(null, { status: 503 }) : res;
  } });
  t.after(async () => { await board.close(); await rm(dir, { recursive: true, force: true }); });
  const channel = 'team/work';
  const target = { owner, agent: agentId, exclusiveWriter: true, principal: planAgent, profile: 'plans', board: 'shared/team',
    instance: 'a'.repeat(64), channel, url: board.url, maxTasks: 3, allowedBlueprints: ['impl'] };
  const headers = { authorization: 'Bearer ' + tokens.ada, 'content-type': 'application/json' };
  const created = await fetch(board.url + '/channels', { method: 'POST', headers, body: JSON.stringify({ path: channel }) });
  assert.equal(created.status, 201);
  const f = await fixture(t, { target, token: tokens.ada });
  let web = f.web;
  const post = (path, body) => call(web, path, { method: 'POST', csrf: true, body });
  const step = key => ({ key, blueprint: 'impl', assignment: 'fixture:finish' });
  const work = { offerId, declaration: { board: target.board, channel, idempotencyKey: 'secret-key',
    tasks: [step('secret-first'), step('secret-second'), { ...step('secret-third'), needs: ['secret-second', 'secret-first'] }] } };
  for (const override of [{ channel: 'another' }, { tasks: [{ ...step('a'), for: planAgent }] },
    { tasks: [{ ...step('a'), catalogRevision: '0'.repeat(64) }] }]) {
    assert.equal((await post(offersPath, { offerId, declaration: { ...work.declaration, ...override } })).status, 400);
  }
  const offered = await post(offersPath, work);
  assert.equal(offered.status, 200, JSON.stringify(offered.body));
  const review = await call(web, reviewPath);
  assert.equal(review.body.board, target.board);
  assert.equal(review.body.channel, channel);
  const approval = { digest: offered.body.digest, decision: 'approve' };
  assert.equal((await post(decisionPath, { ...approval, digest: '0'.repeat(64) })).status, 409);
  assert.equal(batches.length, 0);
  assert.equal((await post(decisionPath, approval)).status, 503);
  assert.equal(batches.length, 1);
  assert.equal(f.count('shared_plan_filings'), 1);
  assert.equal((await call(web, reviewPath)).body.filing, 'pending');
  f.noWork();
  web = (await f.restart({ target: { ...target, instance: 'b'.repeat(64) } })).web;
  assert.equal((await post(decisionPath, approval)).status, 409);
  web = (await f.restart()).web;
  assert.equal((await post(decisionPath, { ...approval, decision: 'decline' })).status, 409);
  assert.equal(batches.length, 1);
  const result = await post(decisionPath, approval);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual((await post(decisionPath, approval)).body, result.body);
  assert.deepEqual(batches, [batches[0], batches[0]]);
  assert.doesNotMatch(JSON.stringify(batches), /secret|fixture|IDENTITY|offered/);
  assert.deepEqual(batches[0].tasks[2].needs, [{ key: 'step-2' }, { key: 'step-1' }]);
  assert.equal((await call(web, reviewPath)).body.filing, 'linked');
  assert.equal(f.count('shared_plan_links'), 3);
  assert.equal(f.count('task_plans'), 1);
  const rows = () => f.db.prepare(`SELECT t.id,t.status,t.execution_id,t.admitted_submission_id,t.outcome,t.slot_held,
    t.blueprint_revision,t.finish_accepted_at,l.board_id FROM task_ledger t JOIN shared_plan_links l ON l.task_id=t.id
    JOIN task_plan_steps s ON s.task_id=t.id ORDER BY s.step_order`).all();
  await until(() => reassign ? refused : claims.length, 'Board admission attempted');
  assert.ok(rows().every(r => !r.execution_id && !r.slot_held));
  assert.equal(claims.length, reassign ? 0 : 1);
  if (cancel) {
    assert.equal((await post('/api/tasks/' + rows()[0].id + '/cancel')).status, 200);
    assert.equal(rows()[0].status, 'cancelled');
    const read = async () => (await call(web, '/api/turns/' + clientId)).body.planReports;
    const reports = await read();
    assert.equal(reports?.length, 1);
    assert.deepEqual(reports[0], { taskId: rows()[2].id, step: 'secret-third',
      revision: reports[0].revision, reasons: ['prerequisite_cancelled'] });
    assert.match(reports[0].revision, /^[a-f0-9]{64}$/);
    assert.deepEqual(await read(), reports);
    assert.equal(f.count('entries', " WHERE json_extract(record,'$.kind')='manolo.plan-exception'"), 1);
  }
  offline = false;
  web = (await f.restart()).web;
  if (cancel) {
    const released = () => f.count('board_dispatch', ' WHERE state=? AND task_id=?', 'released', rows()[0].id);
    await until(() => releases.length && withheld, 'lost release');
    assert.equal(released(), 0);
    confirm = true;
    await until(released, 'attributed release event');
    assert.deepEqual(releases, [claims[0]]);
    const read = async () => (await call(web, '/api/turns/' + clientId)).body.planReports;
    assert.equal((await read())?.length, 1);
    assert.equal(f.count('entries', " WHERE json_extract(record,'$.kind')='manolo.plan-exception'"), 1);
    web = (await f.restart({ target: null })).web;
    assert.equal(await read(), undefined);
    assert.equal(claims.filter(c => c.id === rows()[0].board_id).length, 1);
    assert.ok(!rows()[0].execution_id && !rows()[2].execution_id);
    return;
  }
  if (reassign) {
    await until(() => rows()[0].status === 'cancelled', () => JSON.stringify(rows()));
    assert.ok(!rows()[0].execution_id && !rows()[2].execution_id);
    assert.ok(claims.every(c => c.id === rows()[1].board_id));
    return;
  }
  await until(() => {
    const tasks = rows();
    assert.ok(tasks.filter(r => r.slot_held).length <= 1);
    return withheld && completions.length === 2;
  }, () => JSON.stringify({ rows: rows(), withheld, completions }));
  assert.equal(rows()[2].status, 'waiting');
  assert.equal(rows()[2].execution_id, null);
  assert.deepEqual(claims.map(c => c.id), [rows()[0].board_id, rows()[0].board_id, rows()[1].board_id]);
  assert.equal(claims[0].token, claims[1].token);
  assert.equal(f.count('board_dispatch', ' WHERE state=?', 'published'), 0);
  confirm = true;
  await until(() => f.count('board_dispatch', ' WHERE state=?', 'published') === 3,
    () => JSON.stringify({ rows: rows(), completions }));
  assert.deepEqual(completions.map(c => c.id).sort(), rows().map(r => r.board_id).sort());
  assert.equal(claims.length, 4);
  for (const { result } of completions) assert.match(result, /^manolo\.shared\.finish\.v1:[a-f0-9]{64}$/);
  const receipts = JSON.stringify(f.db.prepare('SELECT * FROM board_dispatch').all());
  for (const secret of [tokens.ada, ...claims.map(c => c.token)]) assert.equal(receipts.includes(secret), false);
  for (const [i, row] of rows().entries()) {
    assert.ok(row.execution_id && row.admitted_submission_id && row.finish_accepted_at);
    assert.equal(row.blueprint_revision, review.body.steps[i].snapshotRevision);
    assert.equal(row.outcome, 'selected:fixture-deep:medium');
  }
  const batch = batches[0];
  const receipt = '/tasks/batch/' + encodeURIComponent(batch.id) + '?request=' + batch.request;
  const tasks = (await (await fetch(board.url + receipt, {
    headers: { ...headers, 'x-board-profile': target.profile, 'x-board-can': channel + '=read,post,label' },
  })).json()).tasks;
  assert.equal(tasks.length, 3);
  assert.ok(tasks.every(m => m.task.state === 'completed' && m.task.epoch === 1 && m.task.claim === null));
  assert.deepEqual(tasks.find(m => m.id === rows()[2].board_id).task.needs.sort(), rows().slice(0, 2).map(r => r.board_id).sort());
});

test('a placed Conversation proposes one immutable plan without deciding or creating Tasks', async t => {
  const { web, browserTurn, restart, count, noWork, db, workerData } = await fixture(t);
  const propose = tasks => ({ name: 'propose_plan', args: { tasks } });
  const a = propose(declaration('Implement the change').tasks);
  const b = propose(declaration('Replace the proposal').tasks);
  const script = join(workerData, 'repeat.json');
  await writeFile(script, JSON.stringify({ steps: [a, a, b] }));
  const id = 'proposal-turn';
  const prompt = 'fixture-tool-script:' + script;
  const result = await browserTurn(id, prompt);
  assert.match(result.planOfferId ?? '', /^[a-f0-9]{64}$/, JSON.stringify(result));
  assert.deepEqual(result.tools.map(tool => tool.status), ['ok', 'ok', 'error']);
  const path = '/api/turns/' + id + '/plan-offers/' + result.planOfferId;
  const review = (await call(web, path)).body;
  assert.equal(review.decision, null);
  assert.equal(review.steps[0].assignment, 'Implement the change');
  assert.equal((await call(web, offersPath + '/' + result.planOfferId)).status, 404);
  assert.equal((await browserTurn(id, prompt)).planOfferId, result.planOfferId);
  assert.equal((await browserTurn('another', 'approve the plan')).planOfferId, undefined);
  const history = async base => (await call(base, '/api/turns')).body.turns
    .filter(row => row.planOfferId).map(row => [row.id, row.planOfferId]);
  const resumed = await restart();
  assert.deepEqual(await history(resumed.web), [[id, result.planOfferId]]);
  assert.deepEqual((await call(resumed.web, path)).body, review);
  const stored = db.prepare('SELECT * FROM task_plan_offers').get();
  assert.equal(stored.offer_id, result.planOfferId);
  assert.equal(stored.digest, review.digest);
  assert.ok(!JSON.stringify(result.tools.map(tool => tool.output)).includes(stored.origin_turn_id));
  assert.equal(count('task_plan_offers'), 1);
  noWork();

  const disabled = await restart({ enabled: false });
  assert.deepEqual(await history(disabled.web), []);
  const unavailable = await browserTurn('disabled', 'fixture-tool:' + JSON.stringify(a));
  assert.equal(unavailable.planOfferId, undefined);
  assert.equal(unavailable.text, 'Fixture tool failed');
  assert.equal(count('task_plan_offers'), 1);
  noWork();
});

test('plan proposals cannot supply authority, bypass grant limits, or run without work sessions', async t => {
  const { browserTurn, restart, count, noWork } = await fixture(t);
  const { tasks } = declaration('Implement');
  const attempt = async (id, args) => {
    const result = await browserTurn(id, 'fixture-tool:' + JSON.stringify({ name: 'propose_plan', args }));
    assert.equal(result.planOfferId, undefined);
    assert.equal(result.text, 'Fixture tool failed');
    assert.equal(count('task_plan_offers'), 0);
    noWork();
  };
  await attempt('authority', { tasks, decision: 'approve', offerId, originTurnId: clientId });
  await attempt('actor', { tasks: [{ ...tasks[0], for: planAgent }] });
  await attempt('blueprint', { tasks: [{ ...tasks[0], blueprint: 'another' }] });
  await attempt('budget', { tasks: Array.from({ length: 4 }, (_, i) => ({ ...tasks[0], key: 'a' + i })) });
  for (const assignment of [false, 1]) {
    await attempt('coercion-' + assignment, { tasks: [{ ...tasks[0], assignment }] });
  }
  await attempt('coercion-needs', { tasks: [tasks[0], { ...tasks[0], key: 'next', needs: 'impl-1' }] });
  await attempt('cycle', { tasks: [{ ...tasks[0], needs: ['impl-1'] }] });
  await restart({ workSessions: false });
  await attempt('ordinary', { tasks });
});

test('real relay and worker sign, save and review private plan offers without deciding or creating work', { timeout: 120_000 }, async context => {
  const { web, workerUrl, browserTurn, db, count, noWork, bundles, privateInstructions, localRepo, workerData } = await fixture(context);
  assert.equal(count('task_plan_offers'), 0, 'the turn created no offer');
  noWork();

  const work = { offerId, declaration: declaration('Implement relay offered slice one') };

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

  // No public preview, signing endpoint or alternate decision routes.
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
  })).status, 405, 'POST is only valid on the decision subresource');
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

  // Saving and reviewing the signed offer never implies consent.
  assert.equal(count('task_plan_offers'), 1);
  noWork();
});

async function pendingOffer(context) {
  const services = await fixture(context);
  const saved = await call(services.web, offersPath, {
    method: 'POST', csrf: true, body: { offerId, declaration: declaration('Implement the reviewed change') },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const review = await call(services.web, reviewPath);
  assert.equal(review.status, 200);
  assert.equal(review.body.digest, saved.body.digest);
  assert.equal(review.body.decision, null);
  services.noWork();
  return { ...services, review: review.body, digest: review.body.digest };
}

const decide = (web, digest, decision) => call(web, decisionPath, {
  method: 'POST', csrf: true, body: { digest, decision },
});

function checkReceipt({ db, count, digest }, decision) {
  const approved = decision === 'approve';
  assert.equal(count('task_plan_offers'), 1);
  assert.equal(count('task_plan_decisions'), 1);
  for (const table of ['task_plans', 'task_plan_steps', 'task_ledger']) {
    assert.equal(count(table), approved ? 1 : 0, table);
  }
  const planId = approved ? db.prepare('SELECT plan_id FROM task_plans').get().plan_id : null;
  if (approved) assert.match(planId, /^[0-9a-f]{32}$/);
  const row = db.prepare(`SELECT offer_id, digest, decision, plan_id, signer_owner, signer_agent, approval_action
    FROM task_plan_decisions`).get();
  assert.deepEqual({ ...row }, {
    offer_id: offerId, digest, decision, plan_id: planId, signer_owner: owner, signer_agent: agentId,
    approval_action: approved ? 'plan.file' : 'plan.decline',
  });
  return { offerId, digest, decision, planId };
}

for (const decision of ['approve', 'decline']) {
  test(`owner ${decision}: a lost acknowledgement is recoverable after restart without duplicating work`, async t => {
    const offer = await pendingOffer(t);
    // Discard the original response: recover the receipt from the worker, not a cached client result.
    assert.equal((await decide(offer.web, offer.digest, decision)).status, 200);
    const expected = checkReceipt(offer, decision);
    const { web } = await offer.restart();
    const retry = await decide(web, offer.digest, decision);
    assert.equal(retry.status, 200, JSON.stringify(retry.body));
    assert.deepEqual(retry.body, expected);
    const reviewed = await call(web, reviewPath);
    assert.equal(reviewed.status, 200);
    assert.deepEqual(reviewed.body, { ...offer.review, decision });
    assert.deepEqual(checkReceipt(offer, decision), expected);
  });
}

test('concurrent identical and conflicting decisions yield one durable outcome', async t => {
  const offer = await pendingOffer(t);
  const decisions = ['approve', 'decline', 'approve', 'decline'];
  const results = await Promise.all(decisions.map(choice => decide(offer.web, offer.digest, choice)));
  const winner = decisions[results.findIndex(result => result.status === 200)];
  assert.ok(winner, JSON.stringify(results.map(result => result.status)));
  const expected = checkReceipt(offer, winner);
  for (const [i, result] of results.entries()) {
    assert.equal(result.status, decisions[i] === winner ? 200 : 409);
    if (result.status === 200) assert.deepEqual(result.body, expected);
  }
});

const signApproval = (digest, signer = owner) => authority.mintApproval({
  owner: signer, agent: agentId, action: 'plan.file', digest,
});

function workerPost(workerUrl, body, signature, { turn = clientId, principal = owner } = {}) {
  return call(workerUrl, `/v1/turns/${turn}/plan-offers/${offerId}/decision`, {
    method: 'POST', body, headers: {
      authorization: `Bearer ${token}`, ...ownerHeaders(principal), ...(signature && { 'x-manolo-approval': signature }),
    },
  });
}

test('decisions require the authenticated owner, exact reviewed revision and original turn', async t => {
  const { web, workerUrl, digest, browserTurn, noWork } = await pendingOffer(t);
  const body = { digest, decision: 'approve' };
  const post = { method: 'POST', csrf: true, body };
  assert.equal((await call(web, decisionPath, { ...post, auth: false })).status, 401);
  assert.equal((await call(web, decisionPath, { ...post, csrf: false })).status, 403);
  assert.equal((await call(web, decisionPath, { ...post, body: { ...body, owner: 'other' } })).status, 400);
  assert.equal((await decide(web, '0'.repeat(64), 'approve')).status, 409);
  const otherTurn = 'another-completed-turn';
  assert.equal((await browserTurn(otherTurn)).status, 'done');
  assert.equal((await call(web, decisionPath.replace(clientId, otherTurn), post)).status, 404);

  // The relay's review check must not be the only barrier to spending a signed approval.
  const approval = signApproval(digest);
  assert.equal((await workerPost(workerUrl, body)).status, 403);
  for (const action of ['plan.offer', 'plan.decline']) {
    const wrongAction = authority.mintApproval({ owner, agent: agentId, action, digest });
    assert.equal((await workerPost(workerUrl, body, wrongAction)).status, 403);
  }
  assert.equal((await workerPost(workerUrl, { digest, decision: 'decline' }, approval)).status, 403);
  assert.equal((await workerPost(workerUrl, { ...body, token: approval }, approval)).status, 400);
  assert.equal((await workerPost(workerUrl, { ...body, digest: '0'.repeat(64) }, approval)).status, 409);
  assert.equal((await workerPost(workerUrl, body, signApproval(digest, 'other'))).status, 403);
  assert.equal((await workerPost(workerUrl, body, approval, { principal: 'other' })).status, 403);
  assert.equal((await workerPost(workerUrl, body, approval, { turn: otherTurn })).status, 404);
  noWork();
});

test('a pending decision cannot survive grant revocation or silently adopt new pins', async t => {
  const { restart, bundles, digest, noWork } = await pendingOffer(t);
  const approval = signApproval(digest);
  const body = { digest, decision: 'approve' };
  const disabled = await restart({ enabled: false });
  assert.equal((await workerPost(disabled.workerUrl, body, approval)).status, 404);
  assert.equal((await decide(disabled.web, digest, 'approve')).status, 404);
  noWork();
  await writeFile(join(bundles, 'IDENTITY.md'), 'Different implementation instructions.\n');
  const changed = await restart();
  assert.equal((await workerPost(changed.workerUrl, body, approval)).status, 409);
  assert.equal((await decide(changed.web, digest, 'approve')).status, 409);
  noWork();
});
