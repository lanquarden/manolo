import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { createModels, fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai';
import { Harness, configure, createRegistry } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { createOwnerWorkspace } from '../src/owner-workspace.mjs';
import { OWNER_WORKSPACE_TASKS_PATH } from '../src/owner-workspace-contract.mjs';
import { boundedTaskPlan, digestOf } from '../src/plan-declaration.mjs';
import { createTaskLoop } from '../src/task-loop.mjs';
import { openTaskStore } from '../src/task-store.mjs';
import { verifyBlueprintSnapshot } from '../src/work-blueprints.mjs';
import { loadWorkBlueprints } from '../src/work-blueprints.mjs';
import { AGENT, basic, launchWorker, scopeOf, startRelay } from '../fixtures/workspace-freshness.mjs';

const T0 = 1_700_000_000_000;
const BASE_SHA = '0'.repeat(40);
const REPO = 'lanquarden/manolo';

const commitFor = (n) => String(n).repeat(40);

function makeCatalog() {
  const blueprints = {
    impl: {
      description: 'Implement a scoped change',
      instructions: 'Implement the slice cleanly.',
      tools: ['read', 'write', 'edit', 'bash', 'report_progress', 'post_inbox', 'finish'],
      repository: { remote: REPO, base: 'main' },
      profile: 'standard',
    },
    review: {
      description: 'Review an immutable commit handoff',
      instructions: 'Review the exact handed-off commit.',
      tools: ['read', 'bash', 'report_progress', 'post_inbox', 'finish'],
      repository: { remote: REPO, base: 'main' },
      profile: 'deep',
    },
    integrate: {
      description: 'Integrate verified slices',
      instructions: 'Integrate verified slices.',
      tools: ['read', 'bash', 'report_progress', 'post_inbox', 'finish'],
      profile: 'standard',
    },
  };
  const profiles = {
    standard: { id: 'standard', description: 'Standard profile', provider: 'manolo-plan-test', model: 'plan-model', thinkingLevel: 'medium' },
    deep: { id: 'deep', description: 'Deep review profile', provider: 'manolo-plan-test', model: 'plan-review', thinkingLevel: 'high' },
  };
  return { blueprints, profiles };
}

function catalogRevisionFor(catalog, id) {
  const recipe = catalog.blueprints[id];
  return digestOf({
    id,
    description: recipe.description ?? '',
    instructions: recipe.instructions ?? '',
    tools: recipe.tools ?? null,
    repository: recipe.repository ?? null,
    workspace: recipe.workspace ?? null,
    profile: typeof recipe.profile === 'string' ? recipe.profile : recipe.profile?.id ?? null,
  });
}

function planOptions(catalog, overrides = {}) {
  return {
    catalog,
    owner: 'owner',
    agent: 'pilot:user:owner',
    originTurnId: 'turn-plan-origin',
    access: { authorized: true, principal: 'pilot:user:owner', board: 'private/plan', canPost: true, canLabel: true },
    consent: { granted: true, grantedBy: 'pilot:user:owner', board: 'private/plan' },
    identities: {
      agents: ['pilot:user:owner'],
      actors: ['pilot:user:owner+impl', 'pilot:user:owner+review', 'pilot:user:owner+integrate'],
    },
    now: T0,
    ...overrides,
  };
}

function make97Plan(catalog, overrides = {}) {
  const implRev = catalogRevisionFor(catalog, 'impl');
  const reviewRev = catalogRevisionFor(catalog, 'review');
  const integrateRev = catalogRevisionFor(catalog, 'integrate');
  const tasks = [];
  for (let i = 1; i <= 5; i += 1) {
    tasks.push({
      key: `impl-${i}`,
      blueprint: 'impl',
      catalogRevision: implRev,
      assignment: `Implement module slice ${i}`,
      for: 'pilot:user:owner+impl',
    });
  }
  for (let i = 1; i <= 5; i += 1) {
    tasks.push({
      key: `review-${i}`,
      blueprint: 'review',
      catalogRevision: reviewRev,
      assignment: `Review module slice ${i}`,
      for: 'pilot:user:owner+review',
      needs: [`impl-${i}`],
      inputs: { reviewOf: `impl-${i}.handoff` },
    });
  }
  tasks.push({
    key: 'integration',
    blueprint: 'integrate',
    catalogRevision: integrateRev,
    assignment: 'Integrate verified slices 1..5',
    for: 'pilot:user:owner+integrate',
    needs: ['review-1', 'review-2', 'review-3', 'review-4', 'review-5'],
    requires: {
      'review-1.verdict': ['go', 'go_with_nits'],
      'review-2.verdict': ['go', 'go_with_nits'],
      'review-3.verdict': ['go', 'go_with_nits'],
      'review-4.verdict': ['go', 'go_with_nits'],
      'review-5.verdict': ['go', 'go_with_nits'],
    },
  });
  return {
    board: 'private/plan',
    idempotencyKey: 'plan-97-local-1',
    tasks,
    ...overrides,
  };
}

test('invalid, unauthorized, cyclic, or unpinned plans write zero rows atomically', () => {
  const db = new DatabaseSync(':memory:');
  const store = openTaskStore(db);
  const catalog = makeCatalog();
  const scope = scopeOf('owner');
  const countRows = () => ({
    plans: db.prepare('SELECT count(*) AS c FROM task_plans').get().c,
    steps: db.prepare('SELECT count(*) AS c FROM task_plan_steps').get().c,
    tasks: db.prepare('SELECT count(*) AS c FROM task_ledger').get().c,
  });

  // 1. Missing consent -> 403, 0 rows
  assert.throws(
    () => store.filePlan(scope, make97Plan(catalog), planOptions(catalog, { consent: { granted: false } })),
    (err) => err.statusCode === 403 && err.code === 'plan_consent_denied',
  );
  assert.deepEqual(countRows(), { plans: 0, steps: 0, tasks: 0 });

  // 2. Unknown blueprint -> 400, 0 rows
  assert.throws(
    () => store.filePlan(scope, {
      board: 'private/plan',
      idempotencyKey: 'bad-bp',
      tasks: [{ key: 'a', blueprint: 'missing-bp', assignment: 'Do work' }],
    }, planOptions(catalog)),
    (err) => err.code === 'unknown_blueprint',
  );
  assert.deepEqual(countRows(), { plans: 0, steps: 0, tasks: 0 });

  // 3. Revision mismatch -> 400, 0 rows
  assert.throws(
    () => store.filePlan(scope, {
      board: 'private/plan',
      idempotencyKey: 'bad-rev',
      tasks: [{ key: 'a', blueprint: 'impl', catalogRevision: 'f'.repeat(64), assignment: 'Do work' }],
    }, planOptions(catalog)),
    (err) => err.code === 'blueprint_revision_mismatch',
  );
  assert.deepEqual(countRows(), { plans: 0, steps: 0, tasks: 0 });

  // 4. Dependency cycle -> 400, 0 rows
  assert.throws(
    () => store.filePlan(scope, {
      board: 'private/plan',
      idempotencyKey: 'cycle-1',
      tasks: [
        { key: 'a', blueprint: 'impl', assignment: 'Step A', needs: ['b'] },
        { key: 'b', blueprint: 'impl', assignment: 'Step B', needs: ['a'] },
      ],
    }, planOptions(catalog)),
    (err) => err.code === 'dependency_cycle',
  );
  assert.deepEqual(countRows(), { plans: 0, steps: 0, tasks: 0 });

  // 5. Oversized plan (>100) -> 400, 0 rows
  const tooMany = Array.from({ length: 101 }, (_, idx) => ({
    key: `step-${idx + 1}`,
    blueprint: 'impl',
    assignment: `Task ${idx + 1}`,
  }));
  assert.throws(
    () => store.filePlan(scope, { board: 'private/plan', idempotencyKey: 'too-big', tasks: tooMany }, planOptions(catalog)),
    (err) => err.code === 'plan_too_large',
  );
  assert.deepEqual(countRows(), { plans: 0, steps: 0, tasks: 0 });

  // 6. Disallowed `requires` verdict (`unstated`) -> 400, 0 rows
  assert.throws(
    () => store.filePlan(scope, {
      board: 'private/plan',
      idempotencyKey: 'bad-verdict',
      tasks: [
        { key: 'r1', blueprint: 'review', assignment: 'Review' },
        { key: 'i1', blueprint: 'integrate', assignment: 'Int', needs: ['r1'], requires: { 'r1.verdict': ['unstated'] } },
      ],
    }, planOptions(catalog)),
    (err) => err.code === 'invalid_requires_value',
  );
  assert.deepEqual(countRows(), { plans: 0, steps: 0, tasks: 0 });
});

test('idempotent plan filing replays identically and 409-refuses payload mismatches', () => {
  const db = new DatabaseSync(':memory:');
  const store = openTaskStore(db);
  const catalog = makeCatalog();
  const scope = scopeOf('owner');
  const plan = make97Plan(catalog);

  const first = store.filePlan(scope, plan, planOptions(catalog));
  assert.equal(first.idempotentReplay, false);
  assert.equal(first.steps.length, 11);

  const replay = store.filePlan(scope, plan, planOptions(catalog));
  assert.equal(replay.idempotentReplay, true);
  assert.equal(replay.planId, first.planId);
  assert.deepEqual(replay.steps.map(s => s.taskId), first.steps.map(s => s.taskId));
  assert.equal(db.prepare('SELECT count(*) AS c FROM task_plans').get().c, 1);
  assert.equal(db.prepare('SELECT count(*) AS c FROM task_ledger').get().c, 11);

  // Same idempotencyKey with a modified assignment must refuse 409 without creating rows.
  const mutated = make97Plan(catalog);
  mutated.tasks[0].assignment = 'Mutated slice 1 assignment';
  assert.throws(
    () => store.filePlan(scope, mutated, planOptions(catalog)),
    (err) => err.statusCode === 409 && err.code === 'idempotency_payload_mismatch',
  );
  assert.equal(db.prepare('SELECT count(*) AS c FROM task_plans').get().c, 1);
  assert.equal(db.prepare('SELECT count(*) AS c FROM task_ledger').get().c, 11);
});

test('a plan is root-only: a Task parent execution or Task session is refused before any write, and a receipt never crosses parents', () => {
  const db = new DatabaseSync(':memory:');
  const store = openTaskStore(db);
  const catalog = makeCatalog();
  const scope = scopeOf('owner');
  const conversation = '4242';
  const counts = () => ({
    plans: db.prepare('SELECT count(*) AS c FROM task_plans').get().c,
    steps: db.prepare('SELECT count(*) AS c FROM task_plan_steps').get().c,
    tasks: db.prepare('SELECT count(*) AS c FROM task_ledger').get().c,
  });

  // A real Task of this Conversation, bound to its own Pi session the way the runtime binds one after the claim.
  const parent = store.create({
    owner: 'owner', agent: 'pilot:user:owner', scope, originTurnId: 'turn-parent', title: 'Parent task', input: 'parent',
    parentSessionId: conversation, key: 'fence-parent', now: T0,
  });
  const claimed = store.claim(T0 + 1);
  assert.equal(claimed.id, parent.id);
  const taskSession = `pi-${parent.id}`;
  assert.equal(store.bindTaskSession({ taskId: parent.id, executionId: claimed.execution_id, sessionId: taskSession, now: T0 + 2 }), true);
  const before = counts();

  const plan = make97Plan(catalog, { idempotencyKey: 'plan-root-only-1' });
  const refused = (err) => err.statusCode === 409 && err.code === 'plan_parent_not_root';
  const parentExecution = { taskId: parent.id, executionId: claimed.execution_id, submissionId: 'sub-parent' };

  // 1. Filing accepts no parent execution at all: it verifies no execution fence, so it must not be handed one to trust.
  assert.throws(() => store.filePlan(scope, plan, planOptions(catalog, { parentExecution })), refused);
  // 2. A Task's own session is refused, with or without the execution identity `create`'s parent fence would need.
  assert.throws(() => store.filePlan(scope, plan, planOptions(catalog, { parentSessionId: taskSession, parentExecution })), refused);
  assert.throws(() => store.filePlan(scope, plan, planOptions(catalog, { parentSessionId: taskSession })), refused);
  assert.deepEqual(counts(), before);

  // 3. A refused filing stores nothing and spends no operation key: the same declaration files from the Conversation.
  const filed = store.filePlan(scope, plan, planOptions(catalog, { parentSessionId: conversation }));
  assert.equal(filed.idempotentReplay, false);
  assert.equal(filed.steps.length, 11);
  assert.deepEqual(counts(), { plans: 1, steps: 11, tasks: before.tasks + 11 });
  // The Conversation provenance every step was filed from is preserved as the caller named it.
  assert.deepEqual(
    db.prepare(`SELECT DISTINCT parent_session_id AS session FROM task_ledger
      WHERE id IN (SELECT task_id FROM task_plan_steps)`).all().map(row => row.session),
    [conversation],
  );

  // 4. A normal retry from the same Conversation replays the same receipt.
  const replay = store.filePlan(scope, plan, planOptions(catalog, { parentSessionId: conversation }));
  assert.equal(replay.idempotentReplay, true);
  assert.equal(replay.planId, filed.planId);
  assert.deepEqual(replay.steps.map(s => s.taskId), filed.steps.map(s => s.taskId));

  // 5. Another parent - a different Conversation, or no parent at all - is refused rather than handed that receipt, and the
  //    refusal names only the key the caller already supplied. A Task session never reaches the receipt at all.
  const otherParent = (err) => err.statusCode === 409 && err.code === 'idempotency_parent_mismatch';
  for (const override of [{ parentSessionId: '777' }, {}, { parentSessionId: undefined }]) {
    assert.throws(() => store.filePlan(scope, plan, planOptions(catalog, override)), otherParent);
  }
  // A changed payload is not a way around the lineage gate: the parent is asked first, so the refusal still carries no plan
  // id and no digest of the plan this parent did not file.
  const mutated = make97Plan(catalog, { idempotencyKey: 'plan-root-only-1' });
  mutated.tasks[0].assignment = 'Mutated slice 1 assignment';
  for (const override of [{ parentSessionId: '777' }, {}]) {
    assert.throws(() => store.filePlan(scope, mutated, planOptions(catalog, override)), (err) => {
      assert.equal(err.statusCode, 409);
      assert.equal(err.code, 'idempotency_parent_mismatch');
      assert.equal(err.planId, undefined);
      assert.equal(err.expectedDigest, undefined);
      assert.equal(err.observedDigest, undefined);
      assert.ok(!JSON.stringify({ ...err, message: err.message }).includes(filed.planId), 'the refusal never names the plan');
      return true;
    });
  }
  // The parent that did file it keeps the answer a payload mismatch always gave: the plan id and both digests.
  assert.throws(() => store.filePlan(scope, mutated, planOptions(catalog, { parentSessionId: conversation })), (err) => {
    assert.equal(err.code, 'idempotency_payload_mismatch');
    assert.equal(err.planId, filed.planId);
    assert.equal(err.expectedDigest.length, 64);
    assert.equal(err.observedDigest.length, 64);
    assert.notEqual(err.expectedDigest, err.observedDigest);
    return true;
  });
  assert.throws(() => store.filePlan(scope, plan, planOptions(catalog, { parentSessionId: taskSession })), refused);
  assert.deepEqual(counts(), { plans: 1, steps: 11, tasks: before.tasks + 11 });

  // 5b. The declaration hash covers version, board, channel, key and the steps - not `originTurnId` and not the parent
  //     session. A replay from the same parent therefore still answers when the origin turn differs, and the recorded plan
  //     keeps the origin turn of the first filing rather than being rewritten.
  const originReplay = store.filePlan(scope, plan, planOptions(catalog, { parentSessionId: conversation, originTurnId: 'turn-plan-retry' }));
  assert.equal(originReplay.idempotentReplay, true);
  assert.equal(originReplay.planId, filed.planId);
  assert.equal(db.prepare('SELECT origin_turn_id AS turn FROM task_plans WHERE plan_id=?').get(filed.planId).turn, 'turn-plan-origin');

  // 6. A settled Task is still not a Conversation: its session is refused after the row is terminal, and nothing is written.
  store.cancel(scope, parent.id, T0 + 10);
  assert.equal(store.meta(parent.id).status, 'cancelled');
  assert.equal(db.prepare('SELECT task_session_id AS session FROM task_ledger WHERE id=?').get(parent.id).session, taskSession);
  assert.throws(
    () => store.filePlan(scope, make97Plan(catalog, { idempotencyKey: 'plan-root-only-2' }), planOptions(catalog, { parentSessionId: taskSession })),
    refused,
  );
  assert.deepEqual(counts(), { plans: 1, steps: 11, tasks: before.tasks + 11 });

  // 7. A plan whose recorded lineage is gone matches no parent - not even the one that filed it - instead of failing open on
  //    an empty set. The row is damaged by hand here, which is the only way a plan can lose its steps.
  db.prepare('DELETE FROM task_plan_steps WHERE plan_id=?').run(filed.planId);
  assert.throws(
    () => store.filePlan(scope, plan, planOptions(catalog, { parentSessionId: conversation })),
    otherParent,
  );
});

test('a plan idempotency receipt belongs to the owner and agent that filed it, before any payload disclosure', () => {
  const db = new DatabaseSync(':memory:');
  const store = openTaskStore(db);
  const catalog = makeCatalog();
  const scope = scopeOf('owner');
  const conversation = '4343';
  const counts = () => ({
    plans: db.prepare('SELECT count(*) AS c FROM task_plans').get().c,
    steps: db.prepare('SELECT count(*) AS c FROM task_plan_steps').get().c,
    tasks: db.prepare('SELECT count(*) AS c FROM task_ledger').get().c,
  });

  // A plan whose steps name no actor, so a caller with another agent identity still passes the declaration's own allowlist
  // checks: the only identity the store has left to compare is what it recorded.
  const declaration = () => ({
    board: 'private/plan',
    idempotencyKey: 'plan-identity-1',
    tasks: [
      { key: 'impl-1', blueprint: 'impl', assignment: 'Implement identity slice' },
      { key: 'review-1', blueprint: 'review', assignment: 'Review identity slice', needs: ['impl-1'], inputs: { reviewOf: 'impl-1.handoff' } },
    ],
  });
  const optionsFor = ({ owner = 'owner', agent = 'pilot:user:owner', ...rest } = {}) => planOptions(catalog, {
    parentSessionId: conversation,
    owner,
    agent,
    access: { authorized: true, principal: agent, board: 'private/plan', canPost: true, canLabel: true },
    consent: { granted: true, grantedBy: agent, board: 'private/plan' },
    identities: { agents: [agent], actors: [agent] },
    ...rest,
  });

  const filed = store.filePlan(scope, declaration(), optionsFor());
  assert.equal(filed.idempotentReplay, false);
  assert.deepEqual(counts(), { plans: 1, steps: 2, tasks: 2 });

  // Same scope, key and Conversation, another identity: the stored receipt is not that caller's to receive, and the
  // refusal names only the key the caller already supplied.
  const identityMismatch = (err) => {
    assert.equal(err.statusCode, 409);
    assert.equal(err.code, 'idempotency_identity_mismatch');
    assert.equal(err.idempotencyKey, 'plan-identity-1');
    assert.equal(err.planId, undefined);
    assert.equal(err.expectedDigest, undefined);
    assert.equal(err.observedDigest, undefined);
    assert.ok(!JSON.stringify({ ...err, message: err.message }).includes(filed.planId), 'the refusal never names the plan');
    return true;
  };
  const mutated = declaration();
  mutated.tasks[0].assignment = 'Mutated identity slice assignment';
  const otherIdentities = [
    { owner: 'intruder' },
    { agent: 'pilot:user:intruder' },
    { owner: 'intruder', agent: 'pilot:user:intruder' },
  ];
  for (const override of otherIdentities) {
    // Same payload: no receipt, no step task ids.
    assert.throws(() => store.filePlan(scope, declaration(), optionsFor(override)), identityMismatch);
    // Changed payload is no way to ask for the digest: the identity gate is asked before the payload comparison.
    assert.throws(() => store.filePlan(scope, mutated, optionsFor(override)), identityMismatch);
  }
  assert.deepEqual(counts(), { plans: 1, steps: 2, tasks: 2 });

  // The identity that filed it keeps its receipt across turns, and a changed payload from it keeps the answer a payload
  // mismatch always gave: the plan id and both digests.
  const originReplay = store.filePlan(scope, declaration(), optionsFor({ originTurnId: 'turn-plan-retry' }));
  assert.equal(originReplay.idempotentReplay, true);
  assert.equal(originReplay.planId, filed.planId);
  assert.deepEqual(originReplay.steps.map(step => step.taskId), filed.steps.map(step => step.taskId));
  assert.throws(() => store.filePlan(scope, mutated, optionsFor()), (err) => {
    assert.equal(err.code, 'idempotency_payload_mismatch');
    assert.equal(err.planId, filed.planId);
    assert.equal(err.expectedDigest.length, 64);
    assert.equal(err.observedDigest.length, 64);
    assert.notEqual(err.expectedDigest, err.observedDigest);
    return true;
  });
  const storedIdentity = db.prepare('SELECT owner, agent FROM task_plans WHERE plan_id=?').get(filed.planId);
  assert.deepEqual([storedIdentity.owner, storedIdentity.agent], ['owner', 'pilot:user:owner']);
  assert.deepEqual(counts(), { plans: 1, steps: 2, tasks: 2 });
});

test('5-impl + 5-review + integration #97 plan progresses deterministically under #99 concurrency with 0 supervisory model turns', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-plan-runtime-97-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const db = new DatabaseSync(join(dir, 'tasks.sqlite'));
  const store = openTaskStore(db, { maxRunningTasks: 2 });
  const catalog = makeCatalog();
  const scope = scopeOf('owner');

  const filed = store.filePlan(scope, make97Plan(catalog), planOptions(catalog));
  const byKey = new Map(filed.steps.map(s => [s.key, s]));

  // Roots start queued; dependent reviews & integration start waiting.
  for (let i = 1; i <= 5; i += 1) {
    assert.equal(byKey.get(`impl-${i}`).status, 'queued');
    assert.equal(byKey.get(`impl-${i}`).gateState, 'ready');
    assert.equal(byKey.get(`review-${i}`).status, 'waiting');
    assert.equal(byKey.get(`review-${i}`).gateState, 'waiting_dependencies');
    assert.equal(byKey.get(`review-${i}`).gateReason?.code, 'prerequisite_pending');
  }
  assert.equal(byKey.get('integration').status, 'waiting');
  assert.equal(byKey.get('integration').gateState, 'waiting_dependencies');

  // Wire real Pi Harness + fauxProvider for worker steps, with supervisoryModelCalls strictly 0.
  let supervisoryModelCalls = 0;
  let workerModelCalls = 0;
  let maxObservedRunning = 0;
  const stepByTaskId = new Map(filed.steps.map(s => [s.taskId, s.key]));

  const faux = fauxProvider({
    provider: 'manolo-plan-test',
    models: [
      { id: 'plan-model', name: 'plan-model', reasoning: false, input: ['text'] },
      { id: 'plan-review', name: 'plan-review', reasoning: false, input: ['text'] },
    ],
  });
  const provider = { ...faux.provider };
  for (const method of ['stream', 'streamSimple']) {
    provider[method] = (...fnArgs) => {
      workerModelCalls += 1;
      faux.appendResponses([() => fauxAssistantMessage('Step completed.')]);
      return faux.provider[method](...fnArgs);
    };
  }
  const models = createModels();
  models.setProvider(provider);
  const registry = createRegistry();
  const harness = await Harness.open(await openNodeSqliteStorage(join(dir, 'pi.sqlite')), { models, registry }, context);
  harness.resume();
  t.after(async () => { await harness.close(context).catch(() => {}); });

  const sampleRunning = () => {
    const count = Number(db.prepare('SELECT count(*) AS c FROM task_ledger WHERE slot_held = 1').get().c);
    if (count > maxObservedRunning) maxObservedRunning = count;
    return count;
  };

  let tickNow = T0 + 1000;
  const inflight = new Set();
  const tasksDriver = {
    async abort() { return { outcome: 'discharged', reason: 'not_found' }; },
    async reattach() { return { outcome: 'ok' }; },
    async turnAdmission() { return { exists: true }; },
    async dispatch(task) {
      sampleRunning();
      const stepKey = stepByTaskId.get(task.id);
      const convId = await harness.commit(async (tx) => {
        const { id } = await tx.createConversation({ ownership: { kind: 'ownerless' } });
        await configure(tx, id, {
          model: { provider: 'manolo-plan-test', modelId: stepKey.startsWith('review-') ? 'plan-review' : 'plan-model' },
          instructions: `Worker step ${stepKey}`,
        });
        return id;
      }, context);
      store.bindTaskSession({ taskId: task.id, executionId: task.execution_id, sessionId: convId, now: tickNow });
      const adm = store.beginAdmission({ taskId: task.id, executionId: task.execution_id, now: tickNow });
      if (!adm.allowed) return { outcome: adm.reason };
      const conv = await harness.conversation(convId, context);
      const submissionId = await harness.commit(async (tx) => {
        return conv.admit(tx, { type: 'input', content: task.input, requestId: `req-${task.id}`, whenBusy: 'reject' });
      }, context);
      store.recordAdmission({ taskId: task.id, executionId: task.execution_id, submissionId: String(submissionId), clearBlock: true, now: tickNow });
      sampleRunning();

      const settlePromise = conv.waitForIdle(context).then(() => {
        let evidence;
        let verdict;
        if (stepKey.startsWith('impl-')) {
          const idx = Number(stepKey.split('-')[1]);
          evidence = { repository: REPO, base: BASE_SHA, commit: commitFor(idx) };
        } else if (stepKey.startsWith('review-')) {
          const idx = Number(stepKey.split('-')[1]);
          // Verify review step received exact bound handoff before executing!
          const detail = store.get(scope, task.id);
          assert.equal(detail.review?.sourceTaskId, byKey.get(`impl-${idx}`).taskId);
          assert.equal(detail.review?.commit, commitFor(idx));
          assert.equal(detail.review?.baseSha, BASE_SHA);
          verdict = idx === 2 ? 'go_with_nits' : 'go';
        }
        store.acceptFinish({
          taskId: task.id,
          executionId: task.execution_id,
          submissionId: String(submissionId),
          summary: `Finished ${stepKey}`,
          ...(evidence && { evidence }),
          ...(verdict && { verdict }),
          key: `fin-${task.id}`,
          now: tickNow + 1,
        });
        store.settle({
          taskId: task.id,
          executionId: task.execution_id,
          submissionId: String(submissionId),
          outcome: 'done',
          summary: `Finished ${stepKey}`,
          key: `settle-${task.id}`,
          now: tickNow + 2,
        });
      });
      inflight.add(settlePromise);
      settlePromise.finally(() => inflight.delete(settlePromise));
      return { outcome: 'admitted' };
    },
  };

  const loop = createTaskLoop({
    store,
    tasks: tasksDriver,
    now: () => (tickNow += 100),
    intervalMs: 0,
    limit: 8,
  });

  // First tick admits exactly 2 of the 5 queued impl roots, leaving impl-3..5 queued with capacity waiting note.
  await loop.tick();
  assert.equal(maxObservedRunning, 2);
  const impl3Waiting = store.get(scope, byKey.get('impl-3').taskId);
  assert.equal(impl3Waiting.status, 'queued');
  assert.deepEqual(impl3Waiting.waiting, { reason: 'capacity', used: 2, limit: 2 });

  // Drive ticks as background runs settle until integration finishes — zero supervisory model calls!
  for (let round = 0; round < 20; round += 1) {
    if (inflight.size > 0) await Promise.all([...inflight]);
    await loop.tick();
    const current = store.getPlan(scope, filed.planId);
    if (current.steps.every(s => s.status === 'done')) break;
  }
  if (inflight.size > 0) await Promise.all([...inflight]);

  const finalPlan = store.getPlan(scope, filed.planId);
  assert.equal(supervisoryModelCalls, 0);
  assert.equal(workerModelCalls, 11);
  assert.ok(maxObservedRunning <= 2, `maxObservedRunning ${maxObservedRunning} exceeded maxRunningTasks=2`);
  for (const step of finalPlan.steps) {
    assert.equal(step.status, 'done', `${step.key} should be done`);
    assert.equal(step.gateState, 'terminal');
  }
  for (let i = 1; i <= 5; i += 1) {
    const rev = finalPlan.steps.find(s => s.key === `review-${i}`);
    assert.deepEqual(rev.boundHandoff, {
      sourceKey: `impl-${i}`,
      sourceTaskId: byKey.get(`impl-${i}`).taskId,
      repository: REPO,
      base: BASE_SHA,
      commit: commitFor(i),
    });
  }
});

test('fail-closed gates: missing_handoff, wrong_repository, no_go, unstated, failed/cancelled prerequisites', () => {
  const db = new DatabaseSync(':memory:');
  const store = openTaskStore(db);
  const catalog = makeCatalog();
  const scope = scopeOf('owner');

  const finishStep = (taskId, { evidence, verdict, now = T0 + 50 } = {}) => {
    const claimed = store.claim(now);
    assert.equal(claimed.id, taskId);
    store.recordAdmission({ taskId, executionId: claimed.execution_id, submissionId: `sub-${taskId}`, now: now + 1 });
    store.acceptFinish({
      taskId,
      executionId: claimed.execution_id,
      submissionId: `sub-${taskId}`,
      summary: 'done',
      ...(evidence !== undefined && { evidence }),
      ...(verdict !== undefined && { verdict }),
      key: `fin-${taskId}`,
      now: now + 2,
    });
    store.settle({
      taskId,
      executionId: claimed.execution_id,
      submissionId: `sub-${taskId}`,
      outcome: 'done',
      summary: 'done',
      key: `set-${taskId}`,
      now: now + 3,
    });
  };

  // Case A: missing_handoff
  const planMissing = store.filePlan(scope, {
    board: 'private/plan',
    idempotencyKey: 'missing-handoff',
    tasks: [
      { key: 'impl-1', blueprint: 'impl', assignment: 'Impl missing handoff' },
      { key: 'review-1', blueprint: 'review', assignment: 'Review 1', needs: ['impl-1'], inputs: { reviewOf: 'impl-1.handoff' } },
    ],
  }, planOptions(catalog));
  finishStep(planMissing.steps[0].taskId, { evidence: undefined });
  const afterMissing = store.getPlan(scope, planMissing.planId);
  const revMissing = afterMissing.steps.find(s => s.key === 'review-1');
  assert.equal(revMissing.status, 'waiting');
  assert.equal(revMissing.gateState, 'blocked_condition');
  assert.equal(revMissing.gateReason?.code, 'missing_handoff');

  // Case B: wrong_repository
  const planWrongRepo = store.filePlan(scope, {
    board: 'private/plan',
    idempotencyKey: 'wrong-repo',
    tasks: [
      { key: 'impl-1', blueprint: 'impl', assignment: 'Impl wrong repo' },
      { key: 'review-1', blueprint: 'review', assignment: 'Review wrong repo', needs: ['impl-1'], inputs: { reviewOf: 'impl-1.handoff' } },
    ],
  }, planOptions(catalog));
  finishStep(planWrongRepo.steps[0].taskId, {
    evidence: { repository: 'evil/other-repo', base: BASE_SHA, commit: commitFor(1) },
    now: T0 + 100,
  });
  const afterWrongRepo = store.getPlan(scope, planWrongRepo.planId);
  const revWrongRepo = afterWrongRepo.steps.find(s => s.key === 'review-1');
  assert.equal(revWrongRepo.status, 'waiting');
  assert.equal(revWrongRepo.gateState, 'blocked_condition');
  assert.equal(revWrongRepo.gateReason?.code, 'wrong_repository');

  // Case C: no_go and unstated verdicts block integration
  const planVerdicts = store.filePlan(scope, {
    board: 'private/plan',
    idempotencyKey: 'verdict-gates',
    tasks: [
      { key: 'impl-1', blueprint: 'impl', assignment: 'Impl 1' },
      { key: 'impl-2', blueprint: 'impl', assignment: 'Impl 2' },
      { key: 'review-1', blueprint: 'review', assignment: 'Review 1', needs: ['impl-1'], inputs: { reviewOf: 'impl-1.handoff' } },
      { key: 'review-2', blueprint: 'review', assignment: 'Review 2', needs: ['impl-2'], inputs: { reviewOf: 'impl-2.handoff' } },
      {
        key: 'integration',
        blueprint: 'integrate',
        assignment: 'Integrate',
        needs: ['review-1', 'review-2'],
        requires: { 'review-1.verdict': ['go', 'go_with_nits'], 'review-2.verdict': ['go', 'go_with_nits'] },
      },
    ],
  }, planOptions(catalog));
  finishStep(planVerdicts.steps[0].taskId, { evidence: { repository: REPO, base: BASE_SHA, commit: commitFor(1) }, now: T0 + 200 });
  finishStep(planVerdicts.steps[1].taskId, { evidence: { repository: REPO, base: BASE_SHA, commit: commitFor(2) }, now: T0 + 210 });
  finishStep(planVerdicts.steps[2].taskId, { verdict: 'no_go', now: T0 + 220 });
  finishStep(planVerdicts.steps[3].taskId, { verdict: undefined, now: T0 + 230 }); // recorded as unstated

  const afterVerdicts = store.getPlan(scope, planVerdicts.planId);
  const integration = afterVerdicts.steps.find(s => s.key === 'integration');
  assert.equal(integration.status, 'waiting');
  assert.equal(integration.gateState, 'blocked_condition');
  assert.equal(integration.gateReason?.code, 'outcome_conditions_failed');
  assert.deepEqual(integration.gateReason?.blockingKeys, ['review-1', 'review-2']);
  assert.deepEqual(integration.observedVerdicts, { 'review-1': 'no_go', 'review-2': 'unstated' });
  assert.deepEqual(integration.gateReason?.authority, { merge: false, deploy: false });

  // Case D: failed prerequisite blocks dependents (success-only edge)
  const planFail = store.filePlan(scope, {
    board: 'private/plan',
    idempotencyKey: 'failed-dep',
    tasks: [
      { key: 'impl-1', blueprint: 'impl', assignment: 'Impl fail' },
      { key: 'review-1', blueprint: 'review', assignment: 'Review fail', needs: ['impl-1'], inputs: { reviewOf: 'impl-1.handoff' } },
    ],
  }, planOptions(catalog));
  const failClaim = store.claim(T0 + 300);
  assert.equal(failClaim.id, planFail.steps[0].taskId);
  store.reclaimLost({ taskId: failClaim.id, executionId: failClaim.execution_id, reason: 'Worker crashed', now: T0 + 301 });
  const afterFail = store.getPlan(scope, planFail.planId);
  assert.equal(afterFail.steps[1].status, 'waiting');
  assert.equal(afterFail.steps[1].gateState, 'blocked_dependency');
  assert.equal(afterFail.steps[1].gateReason?.code, 'prerequisite_failed');

  // Case E: cancelled prerequisite blocks dependents
  const planCancel = store.filePlan(scope, {
    board: 'private/plan',
    idempotencyKey: 'cancelled-dep',
    tasks: [
      { key: 'impl-1', blueprint: 'impl', assignment: 'Impl cancel' },
      { key: 'review-1', blueprint: 'review', assignment: 'Review cancel', needs: ['impl-1'], inputs: { reviewOf: 'impl-1.handoff' } },
    ],
  }, planOptions(catalog));
  store.cancel(scope, planCancel.steps[0].taskId, T0 + 400);
  const afterCancel = store.getPlan(scope, planCancel.planId);
  assert.equal(afterCancel.steps[1].status, 'waiting');
  assert.equal(afterCancel.steps[1].gateState, 'blocked_dependency');
  assert.equal(afterCancel.steps[1].gateReason?.code, 'prerequisite_cancelled');
});

test('worker, delegated owner-workspace, and relay project authorized plan detail and enforce owner-scope isolation', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-plan-projection-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const db = new DatabaseSync(join(dir, 'harness.sqlite'));
  const store = openTaskStore(db);
  const catalog = makeCatalog();
  const ownerScope = scopeOf('owner');
  const otherScope = scopeOf('coowner');

  const plan = store.filePlan(ownerScope, {
    board: 'private/plan',
    idempotencyKey: 'proj-plan-1',
    tasks: [
      { key: 'impl-1', blueprint: 'impl', assignment: 'Implement step 1' },
      { key: 'review-1', blueprint: 'review', assignment: 'Review step 1', needs: ['impl-1'], inputs: { reviewOf: 'impl-1.handoff' } },
    ],
  }, planOptions(catalog));

  const standalone = store.create({
    owner: 'owner',
    agent: AGENT,
    scope: ownerScope,
    originTurnId: 'turn-standalone',
    title: 'Standalone legacy task',
    input: 'Standalone work',
    key: 'standalone-1',
    now: T0 + 10,
  });

  // Foreign owner's plan task must never leak to `owner`.
  const foreignPlan = store.filePlan(otherScope, {
    board: 'private/plan',
    idempotencyKey: 'foreign-plan-1',
    tasks: [{ key: 'impl-x', blueprint: 'impl', assignment: 'Foreign task' }],
  }, planOptions(catalog, {
    owner: 'coowner',
    access: { authorized: true, principal: 'pilot:user:owner', board: 'private/plan', canPost: true, canLabel: true },
  }));

  // Direct owner-workspace projection unit check
  const ownerWs = createOwnerWorkspace({
    ledger: store,
    inbox: { openCount: () => 0 },
    agentId: AGENT,
    sessionKey: ({ owner, agent }) => scopeOf(owner, agent),
  });
  const wsOwn = ownerWs.read({
    route: 'task-detail',
    params: { taskId: plan.steps[1].taskId },
    method: 'GET',
    query: new URLSearchParams(),
    owner: 'owner',
  });
  assert.equal(wsOwn.status, 200);
  assert.equal(wsOwn.body.task.plan?.planId, plan.planId);
  assert.equal(wsOwn.body.task.plan?.stepKey, 'review-1');

  assert.throws(
    () => ownerWs.read({
      route: 'task-detail',
      params: { taskId: foreignPlan.steps[0].taskId },
      method: 'GET',
      query: new URLSearchParams(),
      owner: 'owner',
    }),
    (err) => err.statusCode === 404,
  );

  // Close DB before launching real worker + relay over the same SQLite file.
  db.close();

  const worker = launchWorker(t, dir, { owners: ['owner', 'coowner'] });
  const workerUrl = await worker.url();
  const { base } = await startRelay(t, { workerUrl });

  // 1. Worker /v1/tasks/:id and /v2/owner-workspace/tasks/:id
  const workerAuth = { authorization: `Bearer ${'t'.repeat(32)}`, 'x-manolo-owner': 'owner' };
  const v1Res = await fetch(`${workerUrl}/v1/tasks/${plan.steps[1].taskId}`, { headers: workerAuth });
  assert.equal(v1Res.status, 200);
  const v1Json = await v1Res.json();
  assert.equal(v1Json.task.plan?.planId, plan.planId);
  assert.equal(v1Json.task.plan?.stepKey, 'review-1');

  const v2Res = await fetch(`${workerUrl}${OWNER_WORKSPACE_TASKS_PATH}/${plan.steps[1].taskId}`, { headers: workerAuth });
  assert.equal(v2Res.status, 200);
  const v2Json = await v2Res.json();
  assert.equal(v2Json.task.plan?.planId, plan.planId);
  assert.equal(v2Json.task.plan?.steps.length, 2);

  // Foreign task returns 404 on both worker routes
  assert.equal((await fetch(`${workerUrl}/v1/tasks/${foreignPlan.steps[0].taskId}`, { headers: workerAuth })).status, 404);
  assert.equal((await fetch(`${workerUrl}${OWNER_WORKSPACE_TASKS_PATH}/${foreignPlan.steps[0].taskId}`, { headers: workerAuth })).status, 404);

  // 2. Relay GET /api/tasks/:id
  const relayDetailRes = await fetch(`${base}/api/tasks/${plan.steps[1].taskId}`, { headers: basic });
  assert.equal(relayDetailRes.status, 200);
  const relayDetail = await relayDetailRes.json();
  assert.equal(relayDetail.task.plan?.planId, plan.planId);
  assert.equal(relayDetail.task.plan?.stepKey, 'review-1');
  assert.equal(relayDetail.task.plan?.steps[1].gateReason?.code, 'prerequisite_pending');

  // Standalone legacy task omits `plan`
  const standaloneRes = await fetch(`${base}/api/tasks/${standalone.id}`, { headers: basic });
  assert.equal(standaloneRes.status, 200);
  const standaloneJson = await standaloneRes.json();
  assert.equal(Object.hasOwn(standaloneJson.task, 'plan'), false);

  // Foreign task returns 404 through relay
  const foreignRes = await fetch(`${base}/api/tasks/${foreignPlan.steps[0].taskId}`, { headers: basic });
  assert.equal(foreignRes.status, 404);
});

test('loadWorkBlueprints bundles preserve policy fields, verify snapshots, support local handoff paths, and reject invalid/unpinned Blueprints', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-plan-blueprint-pin-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const bpDir = join(dir, 'blueprints');
  await mkdir(bpDir, { recursive: true });
  // Synthetic remote, never opened. TMPDIR may be under /home/, which the validator deliberately refuses.
  const localHandoffPath = '/var/lib/manolo-test/handoff/app.git';

  await writeFile(join(bpDir, 'coord.md'), 'Coordinate work cleanly.\n', 'utf8');
  await writeFile(join(bpDir, 'review.md'), 'Review handed-off commits.\n', 'utf8');
  await writeFile(join(bpDir, 'manifest.json'), JSON.stringify({
    version: 1,
    profiles: {
      standard: { description: 'Standard', provider: 'manolo-plan-test', model: 'plan-model', thinkingLevel: 'medium' },
    },
    repositories: {
      app: { remote: 'https://github.com/org/app.git', base: 'main', handoff: localHandoffPath },
    },
    blueprints: {
      coord: {
        role: 'task',
        description: 'Orchestrator coordinate blueprint',
        files: ['coord.md'],
        tools: ['read', 'report_progress', 'post_inbox', 'finish'],
        profile: 'standard',
        repository: 'app',
        orchestrator: true,
        memoryNamespace: 'manolo/coord',
      },
      review: {
        role: 'task',
        description: 'Review blueprint',
        files: ['review.md'],
        tools: ['read', 'bash', 'report_progress', 'post_inbox', 'finish'],
        profile: 'standard',
        repository: 'app',
      },
    },
  }), 'utf8');

  const loaded = loadWorkBlueprints(undefined, { dir: bpDir });
  const db = new DatabaseSync(join(dir, 'tasks.sqlite'));
  const store = openTaskStore(db);
  const scope = scopeOf('owner');

  const plan = store.filePlan(scope, {
    board: 'private/plan',
    idempotencyKey: 'bundle-local-handoff',
    tasks: [
      { key: 'coord-1', blueprint: 'coord', assignment: 'Coordinate slice' },
      { key: 'review-1', blueprint: 'review', assignment: 'Review slice', needs: ['coord-1'], inputs: { reviewOf: 'coord-1.handoff' } },
    ],
  }, planOptions({ blueprints: loaded.blueprints, profiles: loaded.profiles }));

  const coordTask = store.task(plan.steps[0].taskId);
  assert.ok(coordTask.blueprint_snapshot, 'blueprint_snapshot must be written');
  const coordSnap = verifyBlueprintSnapshot(JSON.parse(coordTask.blueprint_snapshot));
  assert.equal(coordSnap.orchestrator, true);
  assert.equal(coordSnap.memoryNamespace, 'manolo/coord');
  assert.equal(coordSnap.repository?.handoff, localHandoffPath);
  assert.equal(coordTask.blueprint_revision, coordSnap.revision);
  assert.equal(plan.steps[0].blueprintRevision, coordSnap.revision);

  const finishWithHandoff = (taskId, evidence, now) => {
    const claimed = store.claim(now);
    assert.equal(claimed.id, taskId);
    store.recordAdmission({ taskId, executionId: claimed.execution_id, submissionId: `sub-${taskId}`, now: now + 1 });
    store.acceptFinish({ taskId, executionId: claimed.execution_id, submissionId: `sub-${taskId}`, summary: 'done', evidence, key: `fin-${taskId}`, now: now + 2 });
    store.settle({ taskId, executionId: claimed.execution_id, submissionId: `sub-${taskId}`, outcome: 'done', summary: 'done', key: `set-${taskId}`, now: now + 3 });
  };

  // Matching local operator handoff path binds cleanly.
  finishWithHandoff(plan.steps[0].taskId, {
    handoff: localHandoffPath,
    base: BASE_SHA,
    commit: commitFor(7),
  }, T0);
  const updated = store.getPlan(scope, plan.planId);
  const rev = updated.steps.find(s => s.key === 'review-1');
  assert.equal(rev.status, 'queued');
  assert.equal(rev.gateState, 'released');
  assert.equal(rev.boundHandoff?.repository, localHandoffPath);
  assert.equal(rev.boundHandoff?.handoff, localHandoffPath);
  assert.equal(rev.boundHandoff?.commit, commitFor(7));

  // Finish released review-1 before filing the next plan on this store.
  finishWithHandoff(rev.taskId, undefined, T0 + 10);

  // Rogue unpinned local path fails closed.
  const roguePlan = store.filePlan(scope, {
    board: 'private/plan',
    idempotencyKey: 'rogue-local-handoff',
    tasks: [
      { key: 'coord-1', blueprint: 'coord', assignment: 'Coordinate rogue' },
      { key: 'review-1', blueprint: 'review', assignment: 'Review rogue', needs: ['coord-1'], inputs: { reviewOf: 'coord-1.handoff' } },
    ],
  }, planOptions({ blueprints: loaded.blueprints, profiles: loaded.profiles }));
  finishWithHandoff(roguePlan.steps[0].taskId, {
    handoff: '/tmp/rogue/repo.git',
    base: BASE_SHA,
    commit: commitFor(8),
  }, T0 + 100);
  const rogueAfter = store.getPlan(scope, roguePlan.planId);
  assert.equal(rogueAfter.steps[1].status, 'waiting');
  assert.equal(rogueAfter.steps[1].gateState, 'blocked_condition');
  assert.equal(rogueAfter.steps[1].gateReason?.code, 'wrong_repository');

  // Invalid catalog Blueprint (empty instructions) fails closed at filePlan time with 0 new rows.
  const beforePlans = db.prepare('SELECT COUNT(*) AS n FROM task_plans').get().n;
  const beforeTasks = db.prepare('SELECT COUNT(*) AS n FROM task_ledger').get().n;
  const badCatalog = makeCatalog();
  badCatalog.blueprints.broken = { description: 'Broken', instructions: '   ', tools: ['read'], profile: 'standard' };
  assert.throws(
    () => store.filePlan(scope, {
      board: 'private/plan',
      idempotencyKey: 'broken-bp',
      tasks: [{ key: 'step-1', blueprint: 'broken', assignment: 'Should fail closed' }],
    }, planOptions(badCatalog)),
    (err) => err.statusCode === 400 && err.code === 'invalid_blueprint',
  );
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM task_plans').get().n, beforePlans);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM task_ledger').get().n, beforeTasks);

  // Unpinned review Blueprint (no repository on either review or source Blueprint) fails closed.
  const unpinnedCatalog = {
    blueprints: {
      'impl-plain': { description: 'Impl without repo', instructions: 'Impl without repo', tools: ['read', 'finish'], profile: 'standard' },
      'review-plain': { description: 'Review without repo', instructions: 'Review without repo', tools: ['read', 'finish'], profile: 'standard' },
    },
    profiles: makeCatalog().profiles,
  };
  const unpinnedPlan = store.filePlan(scope, {
    board: 'private/plan',
    idempotencyKey: 'unpinned-review-repo',
    tasks: [
      { key: 'impl-1', blueprint: 'impl-plain', assignment: 'Impl without repo' },
      { key: 'review-1', blueprint: 'review-plain', assignment: 'Review without repo', needs: ['impl-1'], inputs: { reviewOf: 'impl-1.handoff' } },
    ],
  }, planOptions(unpinnedCatalog));
  finishWithHandoff(unpinnedPlan.steps[0].taskId, {
    repository: 'arbitrary/rogue-repo',
    base: BASE_SHA,
    commit: commitFor(9),
  }, T0 + 200);
  const unpinnedAfter = store.getPlan(scope, unpinnedPlan.planId);
  assert.equal(unpinnedAfter.steps[1].status, 'waiting');
  assert.equal(unpinnedAfter.steps[1].gateState, 'blocked_condition');
  assert.equal(unpinnedAfter.steps[1].gateReason?.code, 'missing_repository_binding');
});

test('16+ long needs preserve bounded gateReason through boundedTaskPlan and worker/relay projections', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-plan-long-needs-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const db = new DatabaseSync(join(dir, 'harness.sqlite'));
  const store = openTaskStore(db);
  const catalog = makeCatalog();
  const scope = scopeOf('owner');

  const needs = [];
  const tasks = [];
  for (let i = 1; i <= 16; i += 1) {
    const key = `long-dependency-step-name-${String(i).padStart(2, '0')}`;
    needs.push(key);
    tasks.push({ key, blueprint: 'impl', assignment: `Implement ${key}` });
  }
  tasks.push({ key: 'final-step', blueprint: 'integrate', assignment: 'Integrate all 16 dependencies', needs });

  const plan = store.filePlan(scope, {
    board: 'private/plan',
    idempotencyKey: 'long-needs-16',
    tasks,
  }, planOptions(catalog));

  const finalStep = plan.steps[plan.steps.length - 1];
  assert.equal(finalStep.gateReason?.code, 'prerequisite_pending');
  assert.ok(finalStep.gateReason.message.length <= 500);
  assert.ok(finalStep.gateReason.message.endsWith('…'));

  const bounded = boundedTaskPlan(plan);
  const boundedFinal = bounded.steps[bounded.steps.length - 1];
  assert.equal(boundedFinal.gateReason?.code, 'prerequisite_pending');
  assert.equal(boundedFinal.gateReason.blockingKeys?.length, 16);
  assert.ok(boundedFinal.gateReason.message.length <= 500);

  db.close();
  const worker = launchWorker(t, dir, { owners: ['owner'] });
  const workerUrl = await worker.url();
  const { base } = await startRelay(t, { workerUrl });
  const workerAuth = { authorization: `Bearer ${'t'.repeat(32)}`, 'x-manolo-owner': 'owner' };

  for (const url of [
    `${workerUrl}/v1/tasks/${finalStep.taskId}`,
    `${workerUrl}${OWNER_WORKSPACE_TASKS_PATH}/${finalStep.taskId}`,
  ]) {
    const res = await fetch(url, { headers: workerAuth });
    assert.equal(res.status, 200);
    const body = await res.json();
    const step = body.task.plan?.steps?.find(s => s.key === 'final-step');
    assert.equal(step?.gateReason?.code, 'prerequisite_pending');
    assert.ok(step.gateReason.message.length <= 500);
  }

  const relayRes = await fetch(`${base}/api/tasks/${finalStep.taskId}`, { headers: basic });
  assert.equal(relayRes.status, 200);
  const relayBody = await relayRes.json();
  const relayStep = relayBody.task.plan?.steps?.find(s => s.key === 'final-step');
  assert.equal(relayStep?.gateReason?.code, 'prerequisite_pending');
  assert.ok(relayStep.gateReason.message.length <= 500);
});

test('reconcilePlanSteps advances plans #33-#35 even behind 32 permanently blocked plans', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-plan-35-starvation-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const db = new DatabaseSync(join(dir, 'tasks.sqlite'));
  const store = openTaskStore(db);
  const catalog = makeCatalog();
  const scope = scopeOf('owner');

  const plans = [];
  for (let i = 0; i < 35; i += 1) {
    const p = store.filePlan(scope, {
      board: 'private/plan',
      idempotencyKey: `plan-${i}`,
      tasks: [
        { key: 'impl-1', blueprint: 'impl', assignment: `Impl ${i}` },
        { key: 'review-1', blueprint: 'review', assignment: `Review ${i}`, needs: ['impl-1'], inputs: { reviewOf: 'impl-1.handoff' } },
      ],
    }, planOptions(catalog, { now: T0 + i }));
    plans.push(p);
  }

  // First 32 plans become permanently blocked via cancelled prerequisites.
  for (let i = 0; i < 32; i += 1) {
    store.cancel(scope, plans[i].steps[0].taskId, T0 + 100 + i);
  }

  // Plans #33-#35 have completed roots (simulating pending reconciliation after restart/interruption).
  const evidence = JSON.stringify({ repository: REPO, base: BASE_SHA, commit: commitFor(5) });
  const markRootDone = db.prepare(`UPDATE task_ledger SET status='done', finish_summary='done', handoff_evidence=?, updated_at=? WHERE id=?`);
  for (let i = 32; i < 35; i += 1) {
    markRootDone.run(evidence, new Date(T0 + 200 + i).toISOString(), plans[i].steps[0].taskId);
  }

  const result = store.reconcilePlanSteps(T0 + 300);
  assert.equal(result.released.length, 3);
  for (let i = 32; i < 35; i += 1) {
    const after = store.getPlan(scope, plans[i].planId);
    assert.equal(after.steps[1].status, 'queued');
    assert.equal(after.steps[1].gateState, 'released');
  }
});
