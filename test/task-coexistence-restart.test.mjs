import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sealBlueprintSnapshot } from '../src/work-blueprints.mjs';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createTaskLedgerHarness } from '../fixtures/task-ledger-harness.mjs';
import { createTaskLoop } from '../src/task-loop.mjs';

// #106, second acceptance checkbox: *restart with old in-flight work, pending decisions and undelivered outcomes. No lost
// work, duplicate delivery, broadened authority or stranded obligation.*
//
// This is the local coexistence case, not a production Board migration. One real SQLite ledger file - opened, closed and
// reopened through `fixtures/task-ledger-harness.mjs` - holds four things that a migration would run beside:
//
//   * a legacy Orchestrator family: a parent bound to its own Pi session, one child that finished while the pod was down,
//     and one child parked on a person's answer;
//   * an undelivered root outcome owed to its Conversation (`dueConversationOutcomes`);
//   * an undelivered Inbox notice (the parked child's question), which is the one shape the notice partition leaves the
//     model;
//   * a declarative plan (#95) filed by a Conversation with a known edge: a root step and a dependent step.
//
// Recovery is driven through the real loop passes (`repairNotices`, `promoteWaits`, `reconcilePlans`,
// `pumpConversationOutcomes`) in the order `src/task-loop.mjs` uses, and through the real ledger writes a pod would make
// (claim, admission, answer, finish, settle). The executor boundary is not faked: this test holds no Pi, so the claim and
// admission steps are named explicitly. Record delivery attempts separately from receipts so that a duplicate send
// cannot hide behind an idempotent write.

const SCOPE = 'scope';
const OWNER = 'owner';
// The worker's agent identity is a principal, which is also what the plan declaration's actor pin requires.
const AGENT = 'pilot:user:owner';
const ORCHESTRATOR = sealBlueprintSnapshot({
  id: 'coordinator', role: 'task', description: 'private recipe', instructions: 'Delegate.',
  tools: ['create_task', 'wait_for_children', 'finish'], orchestrator: true,
});
const CONVERSATION = 4242;
const PLAN_CONVERSATION = 4343;
const CLAIM_LEASE_MS = 120_000;

// A catalog with no repository binding: the plan here schedules local work, so its steps can never be read as permission to
// merge, deploy or reach a remote.
function catalog() {
  return {
    blueprints: {
      impl: {
        description: 'Build a local slice',
        instructions: 'Build the local slice.',
        tools: ['read', 'write', 'edit', 'bash', 'finish'],
        profile: 'standard',
      },
      check: {
        description: 'Check a local slice',
        instructions: 'Check the local slice.',
        tools: ['read', 'bash', 'finish'],
        profile: 'standard',
      },
    },
    profiles: {
      standard: {
        id: 'standard', description: 'Standard profile', provider: 'manolo-coexist-test',
        model: 'coexist-model', thinkingLevel: 'low',
      },
    },
  };
}

// The real `filePlan` contract: catalog pins, an authorized principal, and consent. The declaration itself names no actor,
// so the pin resolves from the options and no step inherits another principal's profile.
function planOptions(now) {
  return {
    catalog: catalog(),
    owner: OWNER,
    agent: AGENT,
    originTurnId: 'turn-plan-origin',
    access: { authorized: true, principal: AGENT, board: 'private/plan', canPost: true, canLabel: true },
    consent: { granted: true, grantedBy: AGENT, board: 'private/plan' },
    identities: { agents: [AGENT], actors: [AGENT] },
    parentSessionId: String(PLAN_CONVERSATION),
    now,
  };
}

function planDeclaration() {
  return {
    board: 'private/plan',
    idempotencyKey: 'coexist-plan-1',
    tasks: [
      { key: 'build', blueprint: 'impl', assignment: 'Build the local slice' },
      { key: 'check', blueprint: 'check', assignment: 'Check the local slice', needs: ['build'] },
    ],
  };
}

// The pre-restart ledger. Every row is created by the store's own writers, in the order a pod would: claim and admit, start
// children, yield the parent on the child wait, let a child finish, file the plan. Nothing here is hand-written SQL.
async function seed(t) {
  const h = await createTaskLedgerHarness(t, { scope: SCOPE });
  const now = () => h.clock.now;
  let created = 0;
  const create = fields => h.store.create({
    owner: OWNER, agent: AGENT, scope: SCOPE, originTurnId: 'turn-root', title: 'task', input: 'work',
    key: `coexist-create-${++created}`, now: now(), ...fields,
  });
  const claimAndAdmit = (taskId, submissionId) => {
    const claimed = h.store.claim(now());
    assert.equal(claimed.id, taskId, 'the fixture claims the row it just created');
    assert.equal(h.store.recordAdmission({ taskId, executionId: claimed.execution_id, submissionId, now: now() }), true);
    return claimed.execution_id;
  };

  // The legacy Orchestrator parent: a Task with a pinned orchestrator Blueprint, bound to its own Pi conversation and
  // admitted under an exact submission.
  const parent = create({ title: 'release orchestration', finishRequired: true, blueprint: ORCHESTRATOR, blueprintSnapshot: ORCHESTRATOR });
  const parentExecution = claimAndAdmit(parent.id, 'sub-parent');
  assert.equal(h.store.bindTaskSession({ taskId: parent.id, executionId: parentExecution, sessionId: 'pi-parent', now: now() }), true);
  const parentSession = 'pi-parent';

  // Child 1 finishes while the pod is down: it is in flight at the crash, got its own conversation, and settles afterwards.
  const childFinished = create({
    title: 'in-flight child', finishRequired: false, parentSessionId: parentSession,
    parentExecution: { taskId: parent.id, executionId: parentExecution, submissionId: 'sub-parent' },
  });
  const finishedClaim = h.store.claim(now());
  assert.equal(finishedClaim.id, childFinished.id, 'the fixture claims child 1');
  const finishedExecution = finishedClaim.execution_id;
  assert.equal(h.store.bindTaskSession({ taskId: childFinished.id, executionId: finishedExecution, sessionId: 'pi-child-finished', now: now() }), true);
  assert.equal(h.store.recordAdmission({ taskId: childFinished.id, executionId: finishedExecution, submissionId: 'sub-child-finished', now: now() }), true);

  // Child 2 is the pending decision: it parked on a question and its answer is still open.
  const childParked = create({
    title: 'child with a question', finishRequired: false, parentSessionId: parentSession,
    parentExecution: { taskId: parent.id, executionId: parentExecution, submissionId: 'sub-parent' },
  });
  const parkedExecution = h.store.claim(now());
  assert.equal(parkedExecution.id, childParked.id, 'the fixture claims child 2');
  assert.equal(h.store.recordAdmission({ taskId: childParked.id, executionId: parkedExecution.execution_id, submissionId: 'sub-child-parked', now: now() }), true);
  const item = h.store.park({
    taskId: childParked.id, executionId: parkedExecution.execution_id, submissionId: 'sub-child-parked',
    kind: 'question', title: 'Which date should the release use?', body: 'Which date should the release use?',
    key: 'park-child', now: now(),
  });
  // The notice is the event the park wrote with the item, not a value the caller supplied.
  const itemSeq = h.events(childParked.id).find(event => event.item_id === item.itemId).seq;

  // The parent yields on the work it started, while nothing has finished yet: it parks, releasing its lease.
  const armed = h.store.waits.armChildWait({
    taskId: parent.id, executionId: parentExecution, submissionId: 'sub-parent', key: 'wait-for-children',
    now: now(), pendingEvent: args => h.store.parentEvents.pending(args),
  });
  assert.equal(armed.state, 'armed');
  const parkedParent = h.store.waits.completeChildWait({
    taskId: parent.id, executionId: parentExecution, submissionId: 'sub-parent',
    now: now(), pendingEvent: args => h.store.parentEvents.pending(args),
  });
  assert.equal(parkedParent.state, 'waiting');

  // The child finishes after the parent is parked, so its outcome event is owed when the pod comes back.
  h.store.settle({
    taskId: childFinished.id, executionId: finishedExecution, submissionId: 'sub-child-finished',
    outcome: 'done', summary: 'the child finished while the pod was down', key: 'settle-child', now: now(),
  });
  const childOutcomeSeq = h.events(childFinished.id).find(event => event.kind === 'outcome').seq;

  // A legacy root Task that finished before the crash still owes its Conversation one outcome.
  const root = create({ title: 'finished root', finishRequired: false, parentSessionId: String(CONVERSATION) });
  const rootExecution = claimAndAdmit(root.id, 'sub-root');
  h.store.settle({
    taskId: root.id, executionId: rootExecution, submissionId: 'sub-root',
    outcome: 'done', summary: 'the root finished', key: 'settle-root', now: now(),
  });
  const rootOutcomeSeq = h.events(root.id).find(event => event.kind === 'outcome').seq;

  // And the declarative plan is filed beside all of it, by a Conversation, with no parent execution.
  const filed = h.store.filePlan(SCOPE, planDeclaration(), planOptions(now()));
  const stepIds = Object.fromEntries(filed.steps.map(step => [step.key, step.taskId]));
  assert.deepEqual(filed.steps.map(step => [step.key, step.status]), [['build', 'queued'], ['check', 'waiting']]);

  return {
    h, parent: parent.id, parentExecution, parentSession,
    childFinished: childFinished.id, finishedExecution, childOutcomeSeq,
    childParked: childParked.id, parkedExecution: parkedExecution.execution_id, item, itemSeq,
    root: root.id, rootExecution, rootOutcomeSeq,
    planId: filed.planId, stepIds,
  };
}

// The passes `src/task-loop.mjs` runs at start, in its order, over a reopened ledger. The executor-facing passes
// (`reAbort`, `reattach`, `claimNew`) are not run: this test holds no Pi, so it claims and admits explicitly below instead of
// letting a fake dispatch invent a submission.
function recoveredLoop(h, attempts = []) {
  return createTaskLoop({
    store: h.store,
    tasks: {},
    intervalMs: 0,
    now: () => h.clock.now,
    conversationOutcome: async event => {
      attempts.push(event.seq);
      return {
        eventId: event.eventId,
        conversationId: event.conversationId,
        submissionId: `conversation-${event.seq}`,
      };
    },
  });
}

const script = fileURLToPath(new URL('../scripts/legacy-drain.mjs', import.meta.url));

function probe(path, expected) {
  const { status, stdout, stderr } = spawnSync(process.execPath, ['--no-warnings', script, ...(path ? [path] : [])],
    { encoding: 'utf8' });
  assert.equal(stderr, '');
  assert.equal(status, expected, stdout);
  assert.doesNotMatch(stdout, /private|pi-parent|coordinator|submission|release|owner|Tuesday|4242|[a-f0-9]{32}/);
  const report = JSON.parse(stdout);
  assert.equal(report.authorizesDeletion, false);
  assert.equal(report.status, ['none-observed', 'blocked', 'unavailable'][expected]);
  if (expected === 2) assert.deepEqual(report, { status: 'unavailable', authorizesDeletion: false });
  return report.blockers;
}

function snapshot(h, expected = 1) {
  const path = join(h.dir, 'private snapshot ' + readdirSync(h.dir).length);
  h.store.db.prepare('VACUUM INTO ?').run(path);
  const bytes = readFileSync(path);
  const files = readdirSync(h.dir);
  const counts = probe(path, expected);
  assert.deepEqual(readFileSync(path), bytes);
  assert.deepEqual(readdirSync(h.dir), files);
  return counts;
}

test('legacy names, legacy pins and unverifiable pins cannot establish absence', async t => {
  const h = await createTaskLedgerHarness(t);
  const legacy = sealBlueprintSnapshot({
    id: 'legacy', role: 'task', description: '', instructions: 'Build.', tools: null, legacy: true,
  });
  const implicit = sealBlueprintSnapshot({
    id: 'implicit', role: 'task', description: '', instructions: 'Build.', tools: null,
  });
  h.createTask({ key: 'implicit', blueprint: implicit, blueprintSnapshot: implicit });
  assert.equal(snapshot(h).activeLegacyPins, 1);
  h.createTask({ key: 'name', blueprint: { id: 'orchestrator', revision: 'old' } });
  h.createTask({ key: 'legacy', blueprint: legacy, blueprintSnapshot: legacy });
  h.createTask({ key: 'bad', blueprint: ORCHESTRATOR, blueprintSnapshot: { ...ORCHESTRATOR, instructions: 'changed' } });
  const result = snapshot(h);
  assert.equal(result.legacyNameHints, 1);
  assert.equal(result.activeLegacyPins, 2);
  assert.equal(result.activeOrchestrators, 1);
  assert.equal(result.unknownPins, 1);
});

test('abort debt survives retry and restart independently of exact Conversation delivery', async t => {
  const h = await createTaskLedgerHarness(t, { scope: SCOPE });
  const now = h.clock.now;
  const { id } = h.store.create({ owner: OWNER, agent: AGENT, scope: SCOPE, originTurnId: 'private',
    title: 'private', input: 'private', key: 'abort', parentSessionId: String(CONVERSATION), now });
  const executionId = h.store.claim(now).execution_id;
  h.store.recordAdmission({ taskId: id, executionId, submissionId: 'private', now });
  h.store.cancel(SCOPE, id, now);
  h.store.retryAbort({ taskId: id, now });
  h.die();
  h.restart();
  assert.deepEqual(h.store.dueAbort(now), []);
  await recoveredLoop(h).pumpConversationOutcomes();
  assert.equal(snapshot(h).aborts, 1);
  h.store.dischargeAbort({ taskId: id, reason: 'aborted', now });
  assert.equal(snapshot(h, 0).aborts, 0);

  // A pre-partition claim remains a separate obligation, even for an accepted Conversation outcome.
  h.store.db.prepare('INSERT INTO task_notice_claims(seq,turn,created_at,before_admission) VALUES(?,?,?,1)')
    .run(h.events(id)[0].seq, 'private', new Date(now).toISOString());
  assert.equal(snapshot(h).noticeClaims, 1);
  h.store.stampNotices({ seqs: [h.events(id)[0].seq], turn: 'private', turnId: 'private', submissionId: 'private', now });
  assert.equal(snapshot(h, 0).noticeClaims, 0);

  // Damage a previously negative snapshot one fact at a time.
  for (const sql of [
    "UPDATE task_conversation_receipts SET submission_id=''",
    "UPDATE task_conversation_receipts SET scope='private'",
    "UPDATE task_ledger SET blueprint_snapshot='{private'",
    "UPDATE task_ledger SET stop_confirmed_at=NULL",
    'DELETE FROM task_events',
    'DROP TABLE task_notice_claims',
    'DROP TABLE task_inbox_receipts',
    'ALTER TABLE task_events DROP COLUMN turn_id',
    'ALTER TABLE task_ledger DROP COLUMN execution_kind',
    "UPDATE task_ledger SET execution_kind='resume',resume_item_id=NULL",
    'ALTER TABLE task_child_waits DROP COLUMN wake_seq',
  ]) {
    const file = join(h.dir, 'private broken ' + readdirSync(h.dir).length);
    h.store.db.prepare('VACUUM INTO ?').run(file);
    const copy = new DatabaseSync(file);
    copy.exec(sql);
    copy.close();
    if (sql.includes('blueprint_snapshot')) assert.equal(probe(file, 1).unknownPins, 1);
    else probe(file, 2);
  }
});

test('missing, empty, corrupt and non-standalone input fails closed without creation or recovery', async t => {
  const h = await createTaskLedgerHarness(t);
  probe(undefined, 2);
  const file = join(h.dir, 'private');
  probe(file, 2);
  assert.ok(!readdirSync(h.dir).includes('private'));
  writeFileSync(file, 'private');
  probe(file, 2);
  snapshot(h, 2);
  h.createTask({ blueprint: ORCHESTRATOR, blueprintSnapshot: ORCHESTRATOR });
  const copy = join(h.dir, 'private copy');
  h.store.db.prepare('VACUUM INTO ?').run(copy);
  writeFileSync(copy + '-wal', 'private');
  probe(copy, 2);
  assert.equal(readFileSync(copy + '-wal', 'utf8'), 'private');
  const wal = join(h.dir, 'private wal');
  h.store.db.prepare('VACUUM INTO ?').run(wal);
  const db = new DatabaseSync(wal);
  db.exec('PRAGMA journal_mode=WAL');
  db.close();
  const files = readdirSync(h.dir);
  probe(wal, 2);
  assert.deepEqual(readdirSync(h.dir), files);
});

const parentReceipts = (h, seq) => h.store.db.prepare('SELECT * FROM task_parent_receipts WHERE seq=?').all(seq);
const conversationReceipts = (h, seq) => h.store.db.prepare('SELECT * FROM task_conversation_receipts WHERE seq=?').all(seq);

test('a restart over a legacy family, a pending answer, an undelivered outcome and a plan loses and repeats nothing', async t => {
  const f = await seed(t);
  const { h, parent, parentExecution, childParked, parkedExecution, item, itemSeq, rootOutcomeSeq, childOutcomeSeq, planId } = f;

  // --- crash and restart: the file is the only surviving state ------------------------------------------------
  h.die();
  h.restart();

  // No lost work: every row is still there, with the identity it held. The parent is parked on its child wait, the
  // finished child's outcome has no parent receipt, the parked child still holds its open question, and the plan still
  // names the exact Task ids it filed.
  assert.deepEqual(
    [h.row(parent).status, h.row(parent).execution_id, h.row(parent).task_session_id],
    ['waiting', parentExecution, f.parentSession],
  );
  assert.equal(h.store.waits.getChildWait(parent).state, 'waiting');
  assert.deepEqual(parentReceipts(h, childOutcomeSeq), []);
  assert.equal(h.row(f.childFinished).status, 'done');
  assert.deepEqual([h.row(childParked).status, h.row(childParked).execution_id, h.row(childParked).resume_item_id], ['waiting', parkedExecution, item.itemId]);
  assert.deepEqual(h.items(childParked).map(row => [row.id, row.status, row.delivered_at]), [[item.itemId, 'open', null]]);
  assert.deepEqual(h.store.getPlan(SCOPE, planId).steps.map(step => [step.key, step.taskId, step.status]), [
    ['build', f.stepIds.build, 'queued'],
    ['check', f.stepIds.check, 'waiting'],
  ]);

  // Undelivered, and each on exactly one path: the root outcome is owed to its Conversation and is not also offered to the
  // model; the parked child's question is the one notice the model path has; the finished child's outcome is a parent
  // event, not a notice, and not a Conversation outcome.
  assert.deepEqual(h.store.dueConversationOutcomes(h.clock.now).map(outcome => outcome.seq), [rootOutcomeSeq]);
  assert.deepEqual(h.store.pendingNotices(SCOPE).map(note => note.seq), [itemSeq]);
  assert.ok(!h.store.pendingNotices(SCOPE).some(note => note.seq === childOutcomeSeq));
  assert.ok(!h.store.dueConversationOutcomes(h.clock.now).some(outcome => outcome.taskId === f.childFinished));

  assert.deepEqual(snapshot(h), {
    activeOrchestrators: 1, activeUnpinned: 1, legacyNameHints: 0, activeLegacyPins: 0, unknownPins: 0,
    activeChildren: 1, armedWaits: 0, parkedWaits: 1, frozenWakes: 0,
    parentOutcomes: 1, conversationOutcomes: 1, notices: 1, noticeClaims: 0,
    openItems: 1, pendingResumes: 0, aborts: 0,
  });
  // Backoff hides an outcome from this pass, not from drain evidence.
  h.store.recordConversationOutcome({ seq: rootOutcomeSeq, sessionId: SCOPE, conversationId: CONVERSATION, now: h.clock.now });
  assert.deepEqual(h.store.dueConversationOutcomes(h.clock.now), []);
  assert.equal(snapshot(h).conversationOutcomes, 1);
  h.clock.advance(60_000);

  const attempts = [];
  const loop = recoveredLoop(h, attempts);

  // Startup's notice repair reads the turn authority; this ledger has no turn store, so it repairs nothing and asks Pi
  // nothing (`tasks` is empty and no admission lookup is reached).
  assert.equal(await loop.repairNotices(), 0);

  // Recovery step: promote a parked parent whose child finished. Exactly one wake, and it is the FIFO event the ledger
  // already held - never a fresh run, never a second child.
  assert.deepEqual(await loop.promoteWaits(), [
    { taskId: parent, executionId: parentExecution, wakeSeq: childOutcomeSeq },
  ]);
  assert.deepEqual(
    [h.row(parent).status, Number(h.row(parent).workflow_wake_seq), h.store.waits.getChildWait(parent).state],
    ['queued', childOutcomeSeq, 'woken'],
  );
  assert.deepEqual(await loop.promoteWaits(), [], 'a second pass wakes nothing');
  assert.deepEqual(h.items(childParked).map(row => row.status), ['open'], 'a child wait never wakes over a person\'s turn');

  // Recovery step: the plan reconciles with no transition yet, so no model turn and no duplicate step.
  assert.deepEqual(await loop.reconcilePlans(), { updated: 0, released: [], blocked: [] });

  // Recovery step: the root outcome is offered to its Conversation once. A replay answers its receipt, and a conflicting
  // submission is refused rather than recorded as a second delivery.
  const recorded = await loop.pumpConversationOutcomes();
  assert.deepEqual(recorded.map(entry => [entry.seq, entry.accepted]), [[rootOutcomeSeq, true]]);
  assert.deepEqual(h.store.dueConversationOutcomes(h.clock.now), []);
  assert.deepEqual(conversationReceipts(h, rootOutcomeSeq).map(row => row.submission_id), [`conversation-${rootOutcomeSeq}`]);
  const replay = h.store.recordConversationOutcome({
    seq: rootOutcomeSeq, sessionId: SCOPE, conversationId: CONVERSATION,
    submissionId: `conversation-${rootOutcomeSeq}`, now: h.clock.now,
  });
  assert.equal(replay.replay, true);
  assert.throws(() => h.store.recordConversationOutcome({
    seq: rootOutcomeSeq, sessionId: SCOPE, conversationId: CONVERSATION,
    submissionId: 'conversation-other', now: h.clock.now,
  }), { statusCode: 409 });
  assert.equal(conversationReceipts(h, rootOutcomeSeq).length, 1);

  // Recovery step: the undelivered notice is claimed for one turn only, and delivered by the admission that carried it.
  const claimed = h.store.claimNotices(SCOPE, { turn: 'turn-restarted', beforeAdmission: true, now: h.clock.now });
  const promoted = snapshot(h);
  assert.equal(promoted.noticeClaims, 1);
  assert.equal(promoted.notices, 1);
  assert.equal(promoted.conversationOutcomes, 0);
  assert.equal(promoted.frozenWakes, 1);
  assert.equal(promoted.parentOutcomes, 1);
  assert.deepEqual(claimed.map(note => note.seq), [itemSeq]);
  assert.deepEqual(h.store.claimNotices(SCOPE, { turn: 'turn-restarted', beforeAdmission: true }).map(note => note.seq), [itemSeq]);
  assert.deepEqual(h.store.claimNotices(SCOPE, { turn: 'turn-later', beforeAdmission: true }), [], 'a claimed notice is not offered twice');
  assert.equal(h.store.stampNotices({
    seqs: [itemSeq], submissionId: 'sub-notice', turnId: 'turn-restarted', turn: 'turn-restarted', now: h.clock.now,
  }), 1);
  assert.equal(h.store.stampNotices({
    seqs: [itemSeq], submissionId: 'sub-notice', turnId: 'turn-restarted', turn: 'turn-restarted', now: h.clock.now,
  }), 0, 'a replay stamps nothing');
  assert.deepEqual(h.store.pendingNotices(SCOPE), []);

  // Recovery step: claim the woken parent. The claim reuses its execution identity, and the admission that consumes the
  // frozen wake writes the parent receipt and the submission fence in one ledger transaction.
  const wakeSeq = Number(h.row(parent).workflow_wake_seq);
  const rewoken = h.store.claim(h.clock.now);
  assert.deepEqual([rewoken.id, rewoken.execution_id], [parent, parentExecution]);
  assert.equal(h.store.recordAdmission({
    taskId: parent, executionId: parentExecution, submissionId: 'sub-parent-wake', workflowWakeSeq: wakeSeq, now: h.clock.now,
  }), true);
  assert.deepEqual([h.row(parent).workflow_wake_seq, h.row(parent).admitted_submission_id], [null, 'sub-parent-wake']);
  assert.deepEqual(parentReceipts(h, childOutcomeSeq).map(row => [row.parent_task_id, row.submission_id]), [[parent, 'sub-parent-wake']]);
  assert.equal(h.store.parentEvents.pending({ taskId: parent, scope: SCOPE, executionId: parentExecution }), undefined);
  // A replay of the same admission repeats no receipt; a different submission is refused.
  assert.equal(h.store.recordAdmission({
    taskId: parent, executionId: parentExecution, submissionId: 'sub-parent-wake', workflowWakeSeq: wakeSeq, now: h.clock.now,
  }), true);
  assert.equal(parentReceipts(h, childOutcomeSeq).length, 1);
  assert.throws(() => h.store.recordAdmission({
    taskId: parent, executionId: parentExecution, submissionId: 'sub-foreign', workflowWakeSeq: wakeSeq, now: h.clock.now,
  }), { statusCode: 409 });
  assert.equal(h.row(parent).admitted_submission_id, 'sub-parent-wake');

  // The pending decision survives recovery: the answer resumes the same execution and delivers once, and the plan and the
  // parent are not touched by it.
  const answered = h.store.respond(SCOPE, item.itemId, 'Tuesday', h.clock.now);
  assert.deepEqual([answered.taskStatus, h.row(childParked).execution_id, h.row(childParked).resume_item_id], ['queued', parkedExecution, item.itemId]);
  const pending = snapshot(h);
  assert.equal(pending.pendingResumes, 1);
  assert.equal(pending.openItems + pending.frozenWakes + pending.notices + pending.parentOutcomes, 0);
  const resumed = h.store.claim(h.clock.now);
  assert.deepEqual([resumed.id, resumed.execution_id], [childParked, parkedExecution]);
  assert.equal(h.store.recordAdmission({
    taskId: childParked, executionId: parkedExecution, submissionId: 'sub-child-resume', itemId: item.itemId, now: h.clock.now,
  }), true);
  assert.deepEqual(h.items(childParked).map(row => [row.status, row.response, row.delivered_at !== null]), [['answered', 'Tuesday', true]]);
  assert.deepEqual([h.row(childParked).resume_item_id, h.row(childParked).execution_kind], [null, 'start']);
  assert.equal(h.row(parent).admitted_submission_id, 'sub-parent-wake');
  assert.deepEqual(h.store.getPlan(SCOPE, planId).steps.map(step => step.status), ['queued', 'waiting']);

  // The plan edge is deterministic: the root step's accepted finish and settle release the dependent step in the same
  // ledger write, with no extra row and no model turn.
  const build = h.store.claim(h.clock.now);
  assert.equal(build.id, f.stepIds.build);
  assert.equal(h.store.recordAdmission({
    taskId: build.id, executionId: build.execution_id, submissionId: 'sub-build', now: h.clock.now,
  }), true);
  h.store.acceptFinish({
    taskId: build.id, executionId: build.execution_id, submissionId: 'sub-build',
    summary: 'the local slice is built', key: 'finish-build', now: h.clock.now,
  });
  h.store.settle({
    taskId: build.id, executionId: build.execution_id, submissionId: 'sub-build',
    outcome: 'done', summary: 'the local slice is built', key: 'settle-build', now: h.clock.now,
  });
  const released = h.store.getPlan(SCOPE, planId);
  assert.deepEqual(released.steps.map(step => [step.key, step.taskId, step.status, step.gateState]), [
    ['build', f.stepIds.build, 'done', 'terminal'],
    ['check', f.stepIds.check, 'queued', 'released'],
  ]);
  assert.equal(h.store.db.prepare('SELECT count(*) AS n FROM task_plan_steps WHERE plan_id=?').get(planId).n, 2);
  assert.equal(h.store.db.prepare('SELECT count(*) AS n FROM task_ledger').get().n, 6, 'no step was duplicated');

  // The plan step's own outcome travels once, on its Conversation path.
  const buildOutcomeSeq = h.events(f.stepIds.build).find(event => event.kind === 'outcome').seq;
  const buildPumped = await loop.pumpConversationOutcomes();
  assert.deepEqual(buildPumped.map(entry => [entry.seq, entry.accepted]), [[buildOutcomeSeq, true]]);
  assert.equal(conversationReceipts(h, buildOutcomeSeq).length, 1);

  // The dependent step is claimable work, not a stranded obligation.
  const check = h.store.claim(h.clock.now);
  assert.equal(check.id, f.stepIds.check);
  assert.equal(h.store.recordAdmission({
    taskId: check.id, executionId: check.execution_id, submissionId: 'sub-check', now: h.clock.now,
  }), true);
  h.store.acceptFinish({
    taskId: check.id, executionId: check.execution_id, submissionId: 'sub-check',
    summary: 'the local slice checks out', key: 'finish-check', now: h.clock.now,
  });
  h.store.settle({
    taskId: check.id, executionId: check.execution_id, submissionId: 'sub-check',
    outcome: 'done', summary: 'the local slice checks out', key: 'settle-check', now: h.clock.now,
  });
  assert.deepEqual(h.store.getPlan(SCOPE, planId).steps.map(step => [step.key, step.status, step.gateState]), [
    ['build', 'done', 'terminal'],
    ['check', 'done', 'terminal'],
  ]);
  const checkOutcomeSeq = h.events(f.stepIds.check).find(event => event.kind === 'outcome').seq;
  const checkPumped = await loop.pumpConversationOutcomes();
  assert.deepEqual(checkPumped.map(entry => [entry.seq, entry.accepted]), [[checkOutcomeSeq, true]]);
  assert.equal(conversationReceipts(h, checkOutcomeSeq).length, 1);

  // --- another restart: nothing is lost, nothing is owed twice ------------------------------------------------
  const before = {
    tasks: h.store.db.prepare('SELECT count(*) AS n FROM task_ledger').get().n,
    steps: h.store.db.prepare('SELECT count(*) AS n FROM task_plan_steps').get().n,
    parentReceipts: parentReceipts(h, childOutcomeSeq).length,
    conversationReceipts: h.store.db.prepare('SELECT count(*) AS n FROM task_conversation_receipts').get().n,
  };
  h.die();
  h.restart();
  assert.deepEqual({
    tasks: h.store.db.prepare('SELECT count(*) AS n FROM task_ledger').get().n,
    steps: h.store.db.prepare('SELECT count(*) AS n FROM task_plan_steps').get().n,
    parentReceipts: parentReceipts(h, childOutcomeSeq).length,
    conversationReceipts: h.store.db.prepare('SELECT count(*) AS n FROM task_conversation_receipts').get().n,
  }, before);
  assert.deepEqual(h.store.pendingNotices(SCOPE), []);
  assert.deepEqual(h.store.dueConversationOutcomes(h.clock.now), []);
  assert.deepEqual(await recoveredLoop(h, attempts).pumpConversationOutcomes(), []);
  assert.deepEqual(attempts, [rootOutcomeSeq, buildOutcomeSeq, checkOutcomeSeq]);
  assert.deepEqual(h.store.dueIntents(h.clock.now), []);
  assert.deepEqual(h.store.dueAbort(h.clock.now), []);
  assert.equal(h.store.db.prepare('SELECT count(*) AS n FROM task_notice_claims').get().n, 0, 'the delivered notice left no claim behind');
  assert.equal(h.store.claim(h.clock.now), undefined, 'no queued work was resurrected');

  // A lease expiry is a question for Pi, never a verdict: each live execution is still owed exactly one read, and no
  // queued or duplicate row is produced for either of them.
  h.clock.advance(2 * CLAIM_LEASE_MS);
  assert.deepEqual(h.store.dueLease(h.clock.now).map(row => row.id).sort(), [childParked, parent].sort());
  assert.equal(h.store.claim(h.clock.now), undefined);

  // The second wake also needs an admission, then the legacy root (no Conversation id) owes a notice.
  const now = h.clock.now;
  const wait = {
    taskId: parent, executionId: parentExecution, submissionId: 'sub-parent-wake', key: 'wait-again',
    pendingEvent: args => h.store.parentEvents.pending(args), now,
  };
  h.store.waits.armChildWait(wait);
  assert.equal(snapshot(h).armedWaits, 1);
  h.store.settle({ taskId: childParked, executionId: parkedExecution, submissionId: 'sub-child-resume',
    outcome: 'done', summary: 'answered', key: 'settle-resumed', now });
  const queued = h.store.waits.completeChildWait(wait);
  assert.equal(h.store.claim(now).id, parent);
  const last = { taskId: parent, executionId: parentExecution, submissionId: 'last-wake', now };
  h.store.recordAdmission({ ...last, workflowWakeSeq: queued.wakeSeq });
  h.store.acceptFinish({ ...last, summary: 'complete', key: 'finish-parent' });
  h.store.settle({ ...last, outcome: 'done', summary: 'complete', key: 'settle-parent' });
  assert.equal(snapshot(h).notices, 1);
  const notices = h.store.claimNotices(SCOPE, { turn: 'final', beforeAdmission: true, now });
  h.store.stampNotices({ seqs: notices.map(n => n.seq), submissionId: 'last', turnId: 'final', turn: 'final', now });
  assert.ok(Object.values(snapshot(h, 0)).every(n => n === 0));

  // Fault injection only after the final restart assertions. Neither a foreign receipt nor
  // a projection stamp without a submission can turn an incomplete snapshot into evidence.
  h.store.db.exec("UPDATE task_parent_receipts SET parent_task_id='private'");
  snapshot(h, 2);
  h.store.db.prepare('UPDATE task_parent_receipts SET parent_task_id=?').run(parent);
  h.store.db.exec('UPDATE task_events SET submission_id=NULL WHERE delivered_at IS NOT NULL');
  snapshot(h, 2);
});

test('the coexisting plan and legacy family never widen authority or settle each other\'s obligations', async t => {
  const f = await seed(t);
  const { h, parent, parentExecution, childParked, item, planId } = f;

  h.die();
  h.restart();

  // Recover far enough that the parent holds a running, admitted execution again.
  const loop = recoveredLoop(h);
  await loop.repairNotices();
  await loop.promoteWaits();
  const rewoken = h.store.claim(h.clock.now);
  assert.equal(rewoken.id, parent);
  assert.equal(h.store.recordAdmission({
    taskId: parent, executionId: parentExecution, submissionId: 'sub-parent-wake',
    workflowWakeSeq: Number(h.row(parent).workflow_wake_seq), now: h.clock.now,
  }), true);

  const counts = () => ({
    plans: h.store.db.prepare('SELECT count(*) AS n FROM task_plans').get().n,
    steps: h.store.db.prepare('SELECT count(*) AS n FROM task_plan_steps').get().n,
    tasks: h.store.db.prepare('SELECT count(*) AS n FROM task_ledger').get().n,
  });
  const before = counts();

  // A plan is filed by a Conversation, never by a Task execution: a legacy parent cannot use plan filing to spawn work it
  // could not create through the child fence, and the refusal writes nothing.
  assert.throws(
    () => h.store.filePlan(SCOPE, { ...planDeclaration(), idempotencyKey: 'coexist-from-task' },
      { ...planOptions(h.clock.now), parentSessionId: f.parentSession }),
    (error) => error.statusCode === 409 && error.code === 'plan_parent_not_root',
  );
  assert.deepEqual(counts(), before);

  // A plan declaration cannot carry authority it was never given: the top-level and per-task field allowlists refuse an
  // unknown field before any Board task or ledger row is written.
  assert.throws(
    () => h.store.filePlan(SCOPE, { ...planDeclaration(), idempotencyKey: 'coexist-merge', authority: 'merge' },
      planOptions(h.clock.now)),
    (error) => error.code === 'unknown_plan_field' && error.refusal?.field === 'authority',
  );
  assert.throws(
    () => h.store.filePlan(SCOPE, {
      ...planDeclaration(), idempotencyKey: 'coexist-deploy',
      tasks: planDeclaration().tasks.map((task, index) => (index === 0 ? { ...task, deploy: true } : task)),
    }, planOptions(h.clock.now)),
    (error) => error.code === 'unknown_task_field' && error.refusal?.field === 'deploy',
  );
  assert.deepEqual(counts(), before);

  // A child of the legacy parent is still not an orchestrator, so the plan family cannot be reached through delegation.
  assert.throws(
    () => h.store.create({
      owner: OWNER, agent: AGENT, scope: SCOPE, originTurnId: 'turn-spoof', title: 'plan step as child', input: 'x',
      blueprintSnapshot: ORCHESTRATOR, key: 'coexist-orchestrator-child', now: h.clock.now,
      parentSessionId: f.parentSession,
      parentExecution: { taskId: parent, executionId: parentExecution, submissionId: 'sub-parent-wake' },
    }),
    { statusCode: 409, message: /cannot create another orchestrator Task/ },
  );

  // Approval evidence is the person's: an agent cannot answer the parked decision, and the offer stays open.
  assert.throws(
    () => h.store.respond(SCOPE, item.itemId, 'Tuesday', h.clock.now, { actor: AGENT, actorKind: 'agent' }),
    (error) => error.statusCode === 403 && error.code === 'self_approval_forbidden',
  );
  assert.deepEqual(h.items(childParked).map(row => [row.status, row.delivered_at]), [['open', null]]);
  assert.equal(h.store.openItems(SCOPE).length, 1);

  // A settlement names the submission this execution admitted; a plan outcome or a foreign submission cannot settle the
  // legacy parent.
  assert.throws(
    () => h.store.settle({
      taskId: parent, executionId: parentExecution, submissionId: 'sub-plan-build',
      outcome: 'done', summary: 'settled by another family', key: 'coexist-foreign-settle', now: h.clock.now,
    }),
    { statusCode: 409, message: /submission/ },
  );
  assert.equal(h.row(parent).status, 'running');

  // A plan step is filed by a Conversation, so it is not a child event of the legacy Orchestrator, and the legacy wake's
  // submission cannot settle it: the plan step has admitted nothing of its own.
  const build = h.store.claim(h.clock.now);
  assert.equal(build.id, f.stepIds.build);
  assert.notEqual(h.row(build.id).parent_session_id, f.parentSession);
  assert.throws(
    () => h.store.settle({
      taskId: build.id, executionId: build.execution_id, submissionId: 'sub-parent-wake',
      outcome: 'done', summary: 'settled from the legacy family', key: 'coexist-plan-settle', now: h.clock.now,
    }),
    { statusCode: 409, message: 'This execution has not admitted a submission yet' },
  );
  assert.deepEqual([h.row(build.id).status, h.row(build.id).admitted_submission_id], ['running', null]);
  assert.equal(h.store.recordAdmission({
    taskId: build.id, executionId: build.execution_id, submissionId: 'sub-build', now: h.clock.now,
  }), true);
  h.store.acceptFinish({
    taskId: build.id, executionId: build.execution_id, submissionId: 'sub-build',
    summary: 'built locally', key: 'finish-build', now: h.clock.now,
  });
  h.store.settle({
    taskId: build.id, executionId: build.execution_id, submissionId: 'sub-build',
    outcome: 'done', summary: 'built locally', key: 'settle-build', now: h.clock.now,
  });
  const buildOutcomeSeq = h.events(build.id).find(event => event.kind === 'outcome').seq;
  assert.equal(h.store.parentEvents.pending({ taskId: parent, scope: SCOPE, executionId: parentExecution }), undefined);
  assert.throws(
    () => h.store.parentEvents.read({ taskId: parent, scope: SCOPE, executionId: parentExecution, seq: buildOutcomeSeq }),
    { statusCode: 404 },
  );

  // The plan advanced its own deterministic edge and nothing else: the dependent step is queued, the parent still running,
  // and the plan still the only owner of its steps.
  assert.deepEqual(h.store.getPlan(SCOPE, planId).steps.map(step => [step.key, step.status, step.gateState]), [
    ['build', 'done', 'terminal'],
    ['check', 'queued', 'released'],
  ]);
  assert.equal(h.row(parent).status, 'running');
  assert.equal(h.store.db.prepare('SELECT count(*) AS n FROM task_ledger').get().n, before.tasks);
});
