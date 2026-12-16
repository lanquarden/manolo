import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { planFilingDigest } from '../src/plan-declaration.mjs';
import { fileSharedBatch, readSharedPlanGrant } from '../src/shared-plan.mjs';
import { matchesAssignment } from '../src/board-transport.mjs';
import { openBoardDispatch } from '../src/board-dispatch.mjs';
import { openTaskStore } from '../src/task-store.mjs';
import { fixture } from './helpers/plan-decision-fixture.mjs';

const principal = 'pilot:user:ada';
const profile = 'impl';
const actor = principal + '+' + profile;
const channel = 'team/work';
const board = 'shared/team';
const target = { principal, profile, channel, board, exclusiveWriter: true, owner: 'owner-a', agent: 'primary',
  url: 'https://board.invalid', instance: 'a'.repeat(64), allowedBlueprints: ['impl'], maxTasks: 3 };
const token = 'B'.repeat(40);
const env = { MANOLO_TASK_SLOTS: '1', MANOLO_SHARED_PLAN_GRANT: JSON.stringify(target), MANOLO_SHARED_PLAN_TOKEN: token };
const plan = { ...target, board: 'private/plan', planAgent: principal };
const grant = readSharedPlanGrant(env, plan);

test('shared plans are opt-in, narrower than the private ceiling and separate from joined dispatch', () => {
  assert.equal(readSharedPlanGrant({}, plan), undefined);
  for (const override of [{ exclusiveWriter: false }, { exclusiveWriter: undefined }, { owner: 'another' }, { agent: 'other' }, { principal: 'pilot:user:grace' },
    { url: 'http://board.invalid' }, { channel: 'a,b' }, { board: 'private/plan' }, { maxTasks: 4 },
    { allowedBlueprints: ['impl', 'another'] }, { revision: 'x' }]) {
    assert.throws(() => readSharedPlanGrant({ ...env,
      MANOLO_SHARED_PLAN_GRANT: JSON.stringify({ ...target, ...override }) }, plan));
  }
  assert.throws(() => readSharedPlanGrant(env));
  assert.throws(() => readSharedPlanGrant({ ...env, MANOLO_TASK_SLOTS: '' }, plan));
  assert.throws(() => readSharedPlanGrant({ ...env, MANOLO_AGENT_TOKEN: token }, plan));
  const root = { ...target, board: 'team', profile: 'other', token: 'A'.repeat(40) };
  assert.ok(readSharedPlanGrant(env, plan, { assignments: [root] }));
  for (const change of [{ token }, { profile }, { board: 'other' }, { instance: 'b'.repeat(64) }]) {
    assert.throws(() => readSharedPlanGrant(env, plan, { assignments: [{ ...root, ...change }] }));
  }
});

function setup(t) {
  const { authority, input, answer } = fixture();
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let dispatch;
  const ledger = openTaskStore(db, { planAuthority: authority, maxRunningTasks: 1,
    boardAdmission: (link, task) => dispatch?.canAdmit(link, task), boardQueue: () => dispatch?.queue });
  function connect(transportFor, sharedPlan = grant) {
    dispatch?.stop();
    dispatch = openBoardDispatch({ ledger, sharedPlan, planScope: input.scope, transportFor, evidence: async () => true });
    return dispatch;
  }
  const { declaration, options } = input;
  declaration.board = options.access.board = options.consent.board = board;
  options.sharedTarget = grant.target;
  options.channel = channel;
  options.actor = actor;
  options.finishRequired = true;
  declaration.tasks.push({ key: 'review', assignment: 'review', blueprint: 'impl', needs: ['impl-1'],
    inputs: { reviewOf: 'impl-1.handoff' } },
  { key: 'integrate', assignment: 'prepare', blueprint: 'impl', needs: ['review'],
    requires: { 'review.verdict': ['go', 'go_with_nits'] } });
  function offer() {
    const { digest } = planFilingDigest(input);
    const signature = authority.admission.mintApproval({ owner: authority.owner, agent: authority.agent,
      digest, action: 'plan.offer' });
    const saved = ledger.offerSignedPlan(input, signature);
    return { signed: answer(saved), decline: answer(saved, 'decline'), signature };
  }
  return { ledger, db, input, offer, connect };
}

function transport(t) {
  const replies = [];
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push({ url, init });
    return Response.json(replies.shift());
  });
  const me = { kind: 'agent', principal, profile, actor, can: { [channel]: ['read', 'post', 'label'] } };
  const rows = { tasks: ['1','2','3'].map((id, i) => ({
    channel, id, re: null, deleted: false, text: 'Worker-local plan: step-' + id,
    labels: { 'manolo.blueprint': 'another' },
    task: { owner: principal, by: actor, for: actor, state: i ? 'waiting' : 'ready', epoch: 0,
      claim: null, needs: i ? [String(i)] : [] },
  })) };
  return { calls, replies, me, rows };
}

test('a shared decline creates no reservation or work and cannot become approval', t => {
  const { ledger, db, offer } = setup(t);
  const { signed, decline } = offer();
  assert.equal(ledger.decidePlan(decline).planId, null);
  assert.throws(() => ledger.decidePlan(signed), { statusCode: 409 });
  assert.equal(db.prepare('SELECT * FROM shared_plan_filings').get(), undefined);
  assert.equal(db.prepare('SELECT * FROM task_ledger').get(), undefined);
});

test('wrong action, conflicting payload, forged linkage and malformed batch evidence cannot create work', async t => {
  const { ledger, db, input, offer } = setup(t);
  const { calls, replies, me, rows } = transport(t);
  const { signed, decline, signature } = offer();
  assert.throws(() => ledger.decidePlan({ ...signed, token: signature }), { statusCode: 403 });
  assert.equal(db.prepare('SELECT * FROM shared_plan_filings').get(), undefined);
  const { shared } = ledger.decidePlan(signed);
  assert.throws(() => ledger.decidePlan(decline), { statusCode: 409 });
  assert.throws(() => ledger.decidePlan(signed, { request: shared.batch.request, ids: ['1','2','3'] }));
  replies.push({ ...me, actor: principal });
  await assert.rejects(fileSharedBatch(grant, shared), { statusCode: 403 });
  assert.equal(calls.length, 1);
  for (const change of [{ channel: 'other' }, { deleted: true }, { id: '1' }, { text: 'edited' },
    { task: { ...rows.tasks[1].task, needs: [] } }, { task: { ...rows.tasks[1].task, state: 'ready' } }]) {
    const bad = structuredClone(rows);
    Object.assign(bad.tasks[1], change);
    replies.push(me, rows, bad);
    await assert.rejects(fileSharedBatch(grant, shared), { statusCode: 409 });
  }
  input.offerId = 'new-offer';
  input.declaration.tasks[0].assignment = 'changed work';
  assert.throws(() => ledger.decidePlan(offer().signed), { statusCode: 409 });
  assert.equal(db.prepare('SELECT * FROM task_ledger').get(), undefined);
  assert.equal(db.prepare('SELECT * FROM shared_plan_links').get(), undefined);
});

test('shared reviews require matching repositories and only bound positive verdict gates', t => {
  const { input } = setup(t);
  const [source, review, integration] = input.declaration.tasks;
  const digest = () => planFilingDigest(input);
  assert.ok(digest().ok);
  source.catalogRevision = 'a'.repeat(64);
  source.blueprintRevision = 'b'.repeat(64);
  assert.equal(digest().code, 'blueprint_revision_mismatch');
  delete source.blueprintRevision;
  integration.requires['review.verdict'].push('no_go');
  assert.equal(digest().code, 'shared_verdict_invalid');
  integration.requires['review.verdict'].pop();
  delete review.inputs;
  assert.equal(digest().code, 'shared_verdict_invalid');
  review.inputs = { reviewOf: 'impl-1.handoff' };
  const recipes = input.options.catalog.blueprints;
  recipes.other = { ...recipes.impl, repository: { remote: 'another/repo', base: 'main' } };
  source.blueprint = 'other';
  assert.equal(digest().code, 'shared_repository_mismatch');
});

async function filed(t) {
  const f = setup(t);
  const { ledger, input, offer } = f;
  const { replies, me, rows } = transport(t);
  const { signed } = offer();
  const { shared } = ledger.decidePlan(signed);
  replies.push(me, rows, rows);
  const receipt = await fileSharedBatch(grant, shared);
  const result = ledger.decidePlan(signed, receipt);
  assert.deepEqual(ledger.decidePlan(signed), result);
  const steps = () => ledger.getPlan(input.scope, result.planId).steps;
  // No dispatch wired, even a direct claim must not see a private Task.
  assert.equal(ledger.claim(input.options.now), undefined);
  const calls = [];
  const controls = { confirmed: false, released: false };
  const dispatch = f.connect(({ id }) => {
    const message = rows.tasks[Number(id) - 1];
    const { task } = message;
    return {
      read: async () => structuredClone(message),
      claim: async (secret, before) => {
        if (!before()) return;
        calls.push(['claim', id, secret]);
        const until = Date.now() + 60_000;
        Object.assign(task, { state: 'claimed', epoch: 1, claim: { until: new Date(until).toISOString(), actor } });
        if (controls.drop) throw new Error('lost');
        return { token: secret, epoch: 1, until };
      },
      complete: async (_, result) => {
        calls.push(['complete', id, result]);
        Object.assign(task, { state: 'completed', claim: null, result });
      },
      release: async lease => {
        calls.push(['release', id, lease.token]);
        Object.assign(task, { state: 'ready', claim: null });
        throw new Error('lost release');
      },
      confirmed: async () => controls.confirmed,
      released: async () => controls.released,
    };
  });
  return { ...f, dispatch, controls, calls, steps, rows };
}

test('a shared plan stop binds the private pin through restart and reacquisition', async t => {
  const { ledger, dispatch, input, rows, calls, connect } = await filed(t);
  const now = input.options.now;
  ledger.claim(now);
  await dispatch.queue.idle();
  const task = ledger.claim(now);
  const attempt = { taskId: task.id, executionId: task.execution_id, submissionId: '121', now };
  ledger.recordAdmission(attempt);
  const { hold } = ledger.hold({ ...attempt, code: 'unexpected_stop_hold' });
  const root = rows.tasks[0];
  const actions = [];
  const cold = connect(() => ({
    read: async () => structuredClone(root),
    block: async (_, stop, current) => {
      assert.ok(current());
      actions.push('block');
      Object.assign(root.task, { state: 'blocked', claim: null, blocked: { kind: stop.kind, reason: stop.reason } });
    },
    inspectHold: async (_, released) => released ? '3' : '2',
    unblock: async (_, reserve) => {
      assert.ok(reserve());
      actions.push('unblock');
      Object.assign(root.task, { state: 'ready', blocked: null });
    },
    claim: async (secret, before, stop) => {
      assert.equal(stop.unblock_cursor, '3');
      assert.notEqual(secret, calls[0][2]);
      assert.ok(before());
      const until = Date.now() + 60_000;
      actions.push('claim');
      Object.assign(root.task, { state: 'claimed', epoch: 2, claim: { until: new Date(until).toISOString(), actor } });
      return { epoch: 2, token: secret, until };
    },
  }));
  await cold.reconcile();
  await cold.reconcile();
  assert.deepEqual(actions, ['block']);
  assert.equal(cold.taskState(target.owner, task.id), 'held');
  assert.equal(cold.taskState('another', task.id), undefined);
  ledger.releaseHold({ scope: input.scope, taskId: task.id, holdEpoch: hold.epoch, now });
  await cold.reconcile();
  await cold.reconcile();
  assert.equal(ledger.claim(now), undefined);
  await cold.queue.idle();
  assert.deepEqual(actions, ['block', 'unblock', 'claim']);
  assert.equal(ledger.claim(now).execution_id, task.execution_id);
});

test('a plan root must keep its exact author and resolved dependency set', t => {
  const { rows } = transport(t);
  const root = rows.tasks[2];
  root.task.needs = ['2', '1'];
  const binding = { ...target, id: '3', input: root.text, assigned: actor, planNeeds: ['1', '2'] };
  assert.ok(matchesAssignment(binding, root));
  for (const change of [{ needs: [] }, { needs: ['1', '1'] }, { needs: ['1', '4'] }, { by: principal }]) {
    assert.equal(matchesAssignment(binding, { ...root, task: { ...root.task, ...change } }), false);
  }
});

test('outage during preflight owes no POST and legacy links never enter the private queue', async t => {
  const { ledger, db, input, connect } = await filed(t);
  let reads = 0;
  const dispatch = connect(() => ({ claim: async () => { reads++; throw new Error('offline'); } }));
  assert.equal(ledger.claim(input.options.now), undefined);
  await dispatch.queue.idle();
  assert.equal(reads, 1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM board_dispatch WHERE lease IS NOT NULL').get().n, 0);
  dispatch.stop();
  db.exec('DELETE FROM board_dispatch');
  const cold = openTaskStore(db, { maxRunningTasks: 1 });
  assert.equal(cold.claim(input.options.now), undefined);
});

test('a shared claim waits for a slot and a changed grant cannot recover it', async t => {
  const { ledger, input, steps, calls, dispatch, connect } = await filed(t);
  const now = input.options.now;
  const branch = { branchExecutionId: 'private', requestId: 'branch', profileId: 'standard', now };
  assert.ok(ledger.reserveBranch(branch).admitted);
  assert.equal(ledger.claim(now), undefined);
  await dispatch.reconcile();
  assert.deepEqual(calls, []);
  assert.ok(ledger.settleBranchReservation({ ...branch, evidence: { kind: 'not_admitted', requestId: 'branch' } }).released);
  assert.equal(ledger.claim(now), undefined);
  await dispatch.queue.idle();
  assert.equal(calls.length, 1);
  connect(() => assert.fail('no foreign recovery'), { ...grant, token: 'C'.repeat(40) });
  assert.equal(ledger.claim(now), undefined);
  assert.equal(steps()[0].status, 'cancelled');
});

test('cancel after uncertain claim: no new claim, no release receipt without attributed proof', async t => {
  const { ledger, db, input, steps, calls, controls, dispatch } = await filed(t);
  const now = input.options.now;
  const taskId = steps()[0].taskId;
  const state = () => db.prepare('SELECT state FROM board_dispatch WHERE task_id=?').get(taskId).state;
  controls.drop = true;
  ledger.claim(now);
  await dispatch.queue.idle();
  assert.equal(calls.length, 1);
  ledger.cancel(input.scope, taskId, now + 1);
  await dispatch.reconcile();
  await dispatch.reconcile();
  await dispatch.reconcile();
  assert.deepEqual(calls.map(c => c[0]), ['claim', 'release']);
  assert.equal(calls[0][2], calls[1][2]);
  assert.equal(state(), 'linked');
  controls.released = true;
  await dispatch.reconcile();
  assert.equal(state(), 'released');
  assert.equal(ledger.claim(now + 2), undefined);
  assert.equal(steps()[1].gateState, 'blocked_dependency');
});

test('a raced generation with a lost claim response never admits, renews or releases the later claim', async t => {
  const { ledger, rows, connect, input, steps } = await filed(t);
  const root = rows.tasks[0];
  const mutations = [];
  globalThis.fetch.mock.mockImplementation(async (url, init) => {
    if (url.endsWith('/me')) return Response.json({ kind: 'agent', principal, profile, actor,
      can: { [channel]: init.headers['x-board-can'].split('=')[1].split(',') } });
    if (url.includes('/messages/')) return Response.json({ message: root });
    mutations.push(url.split('/').at(-1));
    // Violate the exclusive writer condition between preflight and receipt.
    // 0.75.0 has no epoch precondition on claim. A lost response cannot tell
    // us whether this is our own claim or someone else's.
    Object.assign(root.task, { state: 'claimed', epoch: 2,
      claim: { actor, until: new Date(Date.now() + 60_000).toISOString() } });
    throw new Error('lost');
  });
  const first = connect();
  const now = input.options.now;
  assert.equal(ledger.claim(now), undefined);
  await first.queue.idle();
  const cold = connect();
  assert.equal(ledger.claim(now), undefined);
  await cold.queue.idle();
  await cold.reconcile();
  const row = steps()[0];
  assert.equal(cold.taskState(target.owner, row.taskId), 'conflict');
  assert.equal(row.status, 'cancelled');
  assert.equal(ledger.task(row.taskId).execution_id, null);
  assert.equal(ledger.claim(now), undefined);
  assert.deepEqual(mutations, ['claim']);
});

test('a later epoch after claim cancels the local root and never releases the new generation', async t => {
  const { ledger, input, steps, calls, dispatch, rows } = await filed(t);
  ledger.claim(input.options.now);
  await dispatch.queue.idle();
  rows.tasks[0].task.epoch++;
  await dispatch.reconcile();
  assert.equal(ledger.claim(input.options.now), undefined);
  assert.equal(steps()[0].status, 'cancelled');
  assert.deepEqual(calls.map(c => c[0]), ['claim']);
});

for (const verdict of ['go', 'no_go', 'unstated']) {
  test('shared bindings use local finish evidence only: ' + verdict, async t => {
    const { ledger, input, steps, dispatch, controls, calls } = await filed(t);
    async function finish(index, details) {
      const now = input.options.now + index * 10;
      assert.equal(ledger.claim(now), undefined);
      await dispatch.queue.idle();
      const task = ledger.claim(now);
      assert.equal(task.id, steps()[index].taskId);
      assert.equal(task.blueprint_id, 'impl');
      const context = { taskId: task.id, executionId: task.execution_id, submissionId: 'sub-' + task.id };
      ledger.recordAdmission({ ...context, now: now + 1 });
      ledger.acceptFinish({ ...context, now: now + 2, key: 'finish-' + task.id, summary: 'done', ...details });
      ledger.settle({ ...context, now: now + 3, key: 'settle-' + task.id, outcome: 'done', summary: 'done' });
      controls.confirmed = false;
      await dispatch.reconcile();
      await dispatch.reconcile();
      ledger.reconcilePlanSteps({ now: now + 4 });
      assert.equal(steps()[index + 1].status, 'waiting');
      assert.equal(ledger.claim(now + 4), undefined);
      assert.equal(dispatch.queue.idle(), undefined);
      assert.match(calls.at(-1)[2], /^manolo\.shared\.finish\.v1:[a-f0-9]{64}$/);
      controls.confirmed = true;
      await dispatch.reconcile();
      ledger.reconcilePlanSteps({ now: now + 5 });
    }
    assert.equal(steps()[1].status, 'waiting');
    const evidence = { repository: 'lanquarden/manolo', base: 'a'.repeat(40), commit: 'b'.repeat(40) };
    await finish(0, { evidence });
    assert.equal(steps()[1].boundHandoff.commit, evidence.commit);
    assert.equal(steps()[1].boundHandoff.base, evidence.base);
    await finish(1, verdict === 'unstated' ? {} : { verdict });
    assert.equal(steps()[2].status, verdict === 'go' ? 'queued' : 'waiting');
    if (verdict !== 'go') {
      assert.equal(steps()[2].gateState, 'blocked_condition');
      assert.equal(ledger.claim(input.options.now + 100), undefined);
    }
  });
}
