import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { FAILURE_CODES, ORPHAN_DEADLINE_MS, openTaskStore } from '../src/task-store.mjs';
import { sealBlueprintSnapshot } from '../src/work-blueprints.mjs';
import { createTaskPod } from '../fixtures/task-pod-harness.mjs';

// R3: a failure is a *state*, not only a sentence, and a parent that ends without its children leaves a record of what it
// left. Three things are proved here, and the first two are what the column exists for:
//
//   1. every terminal path writes a category beside its reason, and a success writes none;
//   2. the three termination modes the ledger can tell apart stay distinct - a finish never called (`missing_finish`), a
//      finish attempted and refused (`finish_rejected`), and an execution the worker no longer had (`worker_lost`) - so a
//      count of one is never a count of another;
//   3. a parent that ends `failed` or `cancelled` with children writes exactly one `rollup` event carrying counts and child
//      ids (never a title, summary or failure text), cancels nothing, and `orphans()` reports the children it left live.
//
// The last case drives the real pod tools twice - once after a refused finish and once with no finish call at all - because
// the distinction between those two is a decision the watcher makes, not a value a test may assert into existence.

const T0 = 1_700_000_000_000;
const ORCHESTRATOR = { id: 'orchestrator', revision: 'r1', orchestrator: true };
const WORKER = { id: 'worker', revision: 'r1' };

function fixture() {
  const store = openTaskStore(new DatabaseSync(':memory:'), { maxActiveChildren: 8 });
  const raw = id => store.db.prepare('SELECT * FROM task_ledger WHERE id=?').get(id);
  const events = (id, kind) => store.db.prepare('SELECT * FROM task_events WHERE task_id=? AND kind=? ORDER BY seq').all(id, kind);
  let keys = 0;
  const key = label => `${label}-${++keys}`;
  // A parent that is running and admitted: the exact fence a child creation has to name.
  const orchestrator = ({ now = T0, scope = 'scope', snapshot = ORCHESTRATOR } = {}) => {
    const task = store.create({
      owner: 'owner', agent: 'agent', scope, originTurnId: 'turn-root', title: 'parent', input: 'parent',
      blueprintSnapshot: snapshot, parentSessionId: `conversation-${++keys}`, key: key('parent'), now,
    });
    const claimed = store.claim(now);
    assert.equal(claimed.id, task.id);
    const session = `pi-${task.id}`;
    assert.equal(store.bindTaskSession({ taskId: task.id, executionId: claimed.execution_id, sessionId: session, now }), true);
    assert.equal(store.recordAdmission({ taskId: task.id, executionId: claimed.execution_id, submissionId: 'sub-parent', now }), true);
    return { taskId: task.id, executionId: claimed.execution_id, submissionId: 'sub-parent', session, scope };
  };
  const child = (parent, { now = T0 + 1, title = 'child' } = {}) => store.create({
    owner: 'owner', agent: 'agent', scope: parent.scope, originTurnId: 'turn-root', title, input: 'child',
    blueprintSnapshot: WORKER, parentSessionId: parent.session, key: key('child'), now,
    parentExecution: { taskId: parent.taskId, executionId: parent.executionId, submissionId: parent.submissionId },
  });
  const settleParent = (parent, outcome, failureCode, now = T0 + 100) => store.settle({
    taskId: parent.taskId, executionId: parent.executionId, outcome, summary: `${outcome} it`,
    key: key('settle'), submissionId: parent.submissionId, now, ...(failureCode && { failureCode }),
  });
  return { store, raw, events, key, orchestrator, child, settleParent };
}

test('a failure writes its category beside its sentence, and a success writes none', () => {
  const { store, raw, key, orchestrator, settleParent } = fixture();
  try {
    const parent = orchestrator();
    settleParent(parent, 'failed', FAILURE_CODES.missingFinish);
    const row = raw(parent.taskId);
    assert.deepEqual([row.status, row.failure_code], ['failed', 'missing_finish']);
    assert.match(row.failure, /failed it/, 'the sentence a reader recognises is unchanged');
    // The view exposes the category, so a list or a detail shows it without reading the row.
    const view = store.get('scope', parent.taskId, T0 + 200);
    assert.deepEqual([view.failureCode, view.failure], ['missing_finish', 'failed it']);
    assert.equal(store.meta(parent.taskId).failureCode, 'missing_finish');

    // A done Task carries no code at all: the column is the failure's, not a second status.
    const second = orchestrator({ now: T0 + 300 });
    store.acceptFinish({
      taskId: second.taskId, executionId: second.executionId, summary: 'done', key: key('finish'),
      submissionId: second.submissionId, now: T0 + 310,
    });
    store.settle({
      taskId: second.taskId, executionId: second.executionId, outcome: 'done', summary: 'done', key: key('settle'),
      submissionId: second.submissionId, now: T0 + 320, failureCode: FAILURE_CODES.missingFinish,
    });
    assert.deepEqual([raw(second.taskId).failure_code, 'failureCode' in store.get('scope', second.taskId, T0 + 330)],
      [null, false], 'a success never records a failure category, whatever the caller passed');
  } finally { store.db.close(); }
});

test('a failure code is a closed token: an unknown shape is refused and writes nothing', () => {
  const { store, raw, key, orchestrator } = fixture();
  try {
    const parent = orchestrator();
    for (const failureCode of ['Missing Finish', 'missing-finish', 'missing finish', '', 'x'.repeat(41)]) {
      assert.throws(() => store.settle({
        taskId: parent.taskId, executionId: parent.executionId, outcome: 'failed', summary: 'no',
        key: key('settle'), submissionId: parent.submissionId, now: T0 + 100, failureCode,
      }), { statusCode: 400, message: 'A failure code must be a lower-case token' });
    }
    const row = raw(parent.taskId);
    assert.deepEqual([row.status, row.failure, row.failure_code], ['running', null, null], 'a refused settle changed nothing');
    // A code the ledger writes itself is accepted, and a model failure's classifier kind is one of them.
    assert.equal(store.meta(parent.taskId).failureCode, null);
    for (const code of Object.values(FAILURE_CODES).concat(['quota_exhausted', 'transient', 'permanent', 'unknown', 'another_execution_current'])) {
      assert.match(code, /^[a-z][a-z0-9_]{0,39}$/, `${code} is a token the column accepts`);
    }
  } finally { store.db.close(); }
});

test('never finished, finished-and-refused, and a dead worker are three different rows', () => {
  const { store, raw, key, orchestrator, settleParent } = fixture();
  try {
    // 1. The Task ended after its corrective turn without a finish: `missing_finish`.
    const never = orchestrator();
    settleParent(never, 'failed', FAILURE_CODES.missingFinish);
    // 2. Its finish was attempted and refused, and it ended anyway: `finish_rejected`.
    const refused = orchestrator({ now: T0 + 400 });
    settleParent(refused, 'failed', FAILURE_CODES.finishRejected, T0 + 500);
    // 3. The execution this row recorded was not the worker's any more: `worker_lost`, from the reclaim itself.
    const lost = orchestrator({ now: T0 + 600 });
    assert.equal(store.reclaimLost({ taskId: lost.taskId, executionId: lost.executionId, reason: 'The record is gone.', now: T0 + 700 }), true);
    // 4. An owner answer with no execution left to reach: `execution_lost`, and never `worker_lost`.
    const resumed = orchestrator({ now: T0 + 800 });
    const parked = store.park({
      taskId: resumed.taskId, executionId: resumed.executionId, kind: 'question', title: 'Which?', body: 'Which?',
      key: key('park'), now: T0 + 810, submissionId: resumed.submissionId,
    });
    store.respond('scope', parked.itemId, 'that one', T0 + 820);
    const reclaimed = store.claim(T0 + 830);
    assert.equal(reclaimed.id, resumed.taskId);
    store.recordAdmission({ taskId: resumed.taskId, executionId: resumed.executionId, submissionId: 'sub-resume', now: T0 + 830 });
    assert.equal(store.resumeUnavailable({
      taskId: resumed.taskId, executionId: resumed.executionId, itemId: parked.itemId,
      reason: 'The execution this answer was for is no longer available; the Task was stopped.', now: T0 + 840,
    }), true);
    // 5. A model failure records the classifier's own kind, verbatim.
    const quota = orchestrator({ now: T0 + 900 });
    settleParent(quota, 'failed', 'quota_exhausted', T0 + 910);
    // 6. A workspace the execution kept losing is its own category.
    const workspace = orchestrator({ now: T0 + 1_000 });
    assert.equal(store.reclaimLost({
      taskId: workspace.taskId, executionId: workspace.executionId, reason: 'The workspace was lost repeatedly.',
      failureCode: FAILURE_CODES.workspaceLost, now: T0 + 1_010,
    }), true);

    const codes = [never, refused, lost, resumed, quota, workspace].map(entry => raw(entry.taskId).failure_code);
    assert.deepEqual(codes,
      ['missing_finish', 'finish_rejected', 'worker_lost', 'execution_lost', 'quota_exhausted', 'workspace_lost']);
    assert.equal(new Set(codes).size, codes.length, 'no two termination modes collapse into one category');
  } finally { store.db.close(); }
});

test('a failed parent records one roll-up of what it left, and cancels nothing', () => {
  const { store, raw, events, orchestrator, child, settleParent } = fixture();
  try {
    const parent = orchestrator();
    // The titles are distinctive so the roll-up can be checked for *not* carrying them.
    const delivered = child(parent, { now: T0 + 10, title: 'published the handoff' });
    const live = child(parent, { now: T0 + 20, title: 'published the follow-up' });
    // One child finished and one was still queued when the parent died.
    const claimed = store.claim(T0 + 30);
    assert.equal(claimed.id, delivered.id);
    store.recordAdmission({ taskId: delivered.id, executionId: claimed.execution_id, submissionId: 'sub-delivered', now: T0 + 30 });
    store.acceptFinish({ taskId: delivered.id, executionId: claimed.execution_id, summary: 'delivered', key: 'delivered-finish', submissionId: 'sub-delivered', now: T0 + 40 });
    store.settle({ taskId: delivered.id, executionId: claimed.execution_id, outcome: 'done', summary: 'delivered', key: 'delivered-settle', submissionId: 'sub-delivered', now: T0 + 50 });

    settleParent(parent, 'failed', FAILURE_CODES.missingFinish, T0 + 100);
    const rollups = events(parent.taskId, 'rollup');
    assert.equal(rollups.length, 1, 'exactly one roll-up row per terminal parent');
    const recorded = JSON.parse(rollups[0].text);
    assert.deepEqual(
      [recorded.parent, recorded.children, recorded.delivered, recorded.live],
      ['failed', 2, 1, 1],
    );
    assert.deepEqual(recorded.counts, { queued: 1, done: 1 });
    assert.deepEqual(recorded.left, [{ id: live.id, status: 'queued' }]);
    // Counts and ids only: a roll-up is a routine read, so no title, summary or failure sentence travels in it.
    assert.deepEqual(Object.keys(recorded).sort(), ['children', 'counts', 'delivered', 'left', 'live', 'parent']);
    assert.doesNotMatch(rollups[0].text, /published|handoff/iu,
      'a child title or summary would be a copy of its content here');

    // The children are left exactly as they were: a child that is nearly done may still be the deliverable.
    assert.deepEqual([raw(delivered.id).status, raw(live.id).status], ['done', 'queued']);
    assert.deepEqual([raw(live.id).failure_code, raw(live.id).abort_pending], [null, 0]);

    // A second failure path cannot write a second roll-up: this row is already terminal, so a reclaim of it is refused and
    // the record it left stands as the one it wrote.
    assert.equal(store.reclaimLost({ taskId: parent.taskId, executionId: parent.executionId, reason: 'gone', now: T0 + 200 }), false);
    assert.equal(events(parent.taskId, 'rollup').length, 1);
  } finally { store.db.close(); }
});

test('a reclaimed execution and an undeliverable answer each roll up the children they left', () => {
  // The worker's execution is gone; the children it started are not, and they are what used to be forgotten.
  const lost = fixture();
  try {
    const parent = lost.orchestrator();
    const child = lost.child(parent, { now: T0 + 1 });
    assert.equal(lost.store.reclaimLost({ taskId: parent.taskId, executionId: parent.executionId, reason: 'gone', now: T0 + 10 }), true);
    const recorded = JSON.parse(lost.events(parent.taskId, 'rollup')[0].text);
    assert.deepEqual([recorded.parent, recorded.children, recorded.live, recorded.left[0].id],
      ['failed', 1, 1, child.id]);
    assert.deepEqual([lost.raw(child.id).status, lost.raw(parent.taskId).failure_code], ['queued', 'worker_lost']);
  } finally { lost.store.db.close(); }

  // An owner answer that no execution could reach: the same roll-up, its own reason on the row.
  const resumed = fixture();
  try {
    const parent = resumed.orchestrator();
    resumed.child(parent, { now: T0 + 1 });
    const parked = resumed.store.park({
      taskId: parent.taskId, executionId: parent.executionId, kind: 'question', title: 'Which?', body: 'Which?',
      key: 'resume-park', now: T0 + 10, submissionId: parent.submissionId,
    });
    resumed.store.respond(parent.scope, parked.itemId, 'that one', T0 + 20);
    resumed.store.claim(T0 + 30);
    resumed.store.recordAdmission({ taskId: parent.taskId, executionId: parent.executionId, submissionId: 'sub-resume', now: T0 + 30 });
    assert.equal(resumed.store.resumeUnavailable({
      taskId: parent.taskId, executionId: parent.executionId, itemId: parked.itemId, reason: 'no execution', now: T0 + 40,
    }), true);
    assert.equal(JSON.parse(resumed.events(parent.taskId, 'rollup')[0].text).live, 1);
    assert.equal(resumed.raw(parent.taskId).failure_code, 'execution_lost');
  } finally { resumed.store.db.close(); }
});

test('a cancelled parent records what it had delivered before the cascade stops the rest', () => {
  const { store, raw, events, orchestrator, child } = fixture();
  try {
    const parent = orchestrator();
    const done = child(parent, { now: T0 + 10 });
    const live = child(parent, { now: T0 + 20 });
    const claimed = store.claim(T0 + 30);
    assert.equal(claimed.id, done.id);
    store.recordAdmission({ taskId: done.id, executionId: claimed.execution_id, submissionId: 'sub-done', now: T0 + 30 });
    store.acceptFinish({ taskId: done.id, executionId: claimed.execution_id, summary: 'done', key: 'done-finish', submissionId: 'sub-done', now: T0 + 40 });
    store.settle({ taskId: done.id, executionId: claimed.execution_id, outcome: 'done', summary: 'done', key: 'done-settle', submissionId: 'sub-done', now: T0 + 50 });

    store.cancel('scope', parent.taskId, T0 + 100);
    // Written inside the tombstone's transaction and before the cascade, so it says what the parent had delivered rather
    // than a row of cancellations it caused.
    const recorded = JSON.parse(events(parent.taskId, 'rollup')[0].text);
    assert.deepEqual([recorded.parent, recorded.children, recorded.delivered, recorded.live], ['cancelled', 2, 1, 1]);
    assert.deepEqual([raw(live.id).status, raw(done.id).status], ['cancelled', 'done'],
      'the cascade still stops the live child and leaves the finished one');
  } finally { store.db.close(); }
});

test('a Task that never bound a conversation cannot be a parent, so it has nothing to roll up', () => {
  const { store, events } = fixture();
  try {
    const unbound = store.create({
      owner: 'owner', agent: 'agent', scope: 'scope', originTurnId: 'turn', title: 'legacy', input: 'legacy',
      key: 'legacy-row', now: T0,
    });
    const claimed = store.claim(T0);
    assert.equal(claimed.id, unbound.id);
    store.recordAdmission({ taskId: unbound.id, executionId: claimed.execution_id, submissionId: 'sub-legacy', now: T0 });
    store.settle({
      taskId: unbound.id, executionId: claimed.execution_id, outcome: 'failed', summary: 'legacy failed',
      key: 'legacy-settle', submissionId: 'sub-legacy', now: T0 + 10,
    });
    assert.deepEqual(events(unbound.id, 'rollup'), []);
    assert.deepEqual(store.orphans('scope', { now: T0 + 20 }), []);
  } finally { store.db.close(); }
});

test('a roll-up is a ledger record, not a notice in the conversation whose turn it is', () => {
  const { store, orchestrator, child, settleParent } = fixture();
  try {
    const parent = orchestrator();
    child(parent, { now: T0 + 10 });
    settleParent(parent, 'failed', FAILURE_CODES.missingFinish, T0 + 100);
    const kinds = store.pendingNotices('scope', 20).map(event => event.kind);
    assert.ok(kinds.includes('outcome'), 'the failure itself is still the notice the turn carries');
    assert.ok(!kinds.includes('rollup'), 'the roll-up is state a query reads, not a chat line');
    assert.deepEqual(store.notices('scope', 20).map(event => event.kind).filter(kind => kind === 'rollup'), []);
    // It is still in the ledger, which is the point: `SELECT ... WHERE kind='rollup'` is the aggregate the plan asks for.
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM task_events WHERE kind='rollup' AND task_id=?").get(parent.taskId).n, 1);
  } finally { store.db.close(); }
});

test('orphans() reports a live child of a parent that ended without it, past its deadline only when it is', () => {
  const { store, raw, orchestrator, child, settleParent } = fixture();
  try {
    const parent = orchestrator();
    const live = child(parent, { now: T0 + 10 });
    settleParent(parent, 'failed', FAILURE_CODES.workerLost, T0 + 100);
    const [orphan] = store.orphans('scope', { now: T0 + 200 });
    assert.deepEqual(
      [orphan.taskId, orphan.status, orphan.parentTaskId, orphan.parentStatus, orphan.parentFailureCode],
      [live.id, 'queued', parent.taskId, 'failed', 'worker_lost'],
    );
    assert.equal(orphan.pastDeadline, false, 'a child inside the deadline is still an orphan, just a fresh one');
    assert.deepEqual(store.orphans('scope', { now: T0 + 200, deadlineMs: 0 }).map(entry => entry.pastDeadline), [true]);
    // The deadline is the one the ledger documents, and it is a threshold for this read alone.
    const atDeadline = store.orphans('scope', { now: T0 + 100 + ORPHAN_DEADLINE_MS });
    const pastDeadline = store.orphans('scope', { now: T0 + 100 + ORPHAN_DEADLINE_MS + 1 });
    assert.deepEqual([atDeadline[0].pastDeadline, pastDeadline[0].pastDeadline], [false, true]);
    // The child's own row is untouched by having been read.
    assert.deepEqual([raw(live.id).status, raw(live.id).failure_code], ['queued', null]);
  } finally { store.db.close(); }
});

test('a done parent has no orphans, a cancelled one leaves none live, and the read is scoped', () => {
  const finished = fixture();
  try {
    const parent = finished.orchestrator();
    const onlyChild = finished.child(parent, { now: T0 + 10 });
    // A parent may not finish while a child is unfinished, so the child is stopped first: this case is about a parent that
    // ended `done`, not about the finish gate (which `test/task-lineage.test.mjs` owns).
    finished.store.cancel('scope', onlyChild.id, T0 + 15);
    finished.store.acceptFinish({
      taskId: parent.taskId, executionId: parent.executionId, summary: 'done', key: 'finished-finish',
      submissionId: parent.submissionId, now: T0 + 20,
    });
    finished.store.settle({
      taskId: parent.taskId, executionId: parent.executionId, outcome: 'done', summary: 'done',
      key: 'finished-settle', submissionId: parent.submissionId, now: T0 + 30,
    });
    assert.deepEqual(finished.store.orphans('scope', { now: T0 + 40 }), []);
  } finally { finished.store.db.close(); }

  const cancelled = fixture();
  try {
    const parent = cancelled.orchestrator();
    cancelled.child(parent, { now: T0 + 10 });
    cancelled.store.cancel('scope', parent.taskId, T0 + 20);
    assert.deepEqual(cancelled.store.orphans('scope', { now: T0 + 40 }), [],
      'a cancelled parent\'s children were stopped with it, so none of them is still live');
    // The read is scoped like every other one: another scope's parent names nothing here.
    const other = cancelled.orchestrator({ scope: 'other-scope', now: T0 + 50 });
    cancelled.child(other, { now: T0 + 60 });
    cancelled.store.reclaimLost({ taskId: other.taskId, executionId: other.executionId, reason: 'gone', now: T0 + 70 });
    assert.deepEqual(cancelled.store.orphans('scope', { now: T0 + 80 }), []);
    assert.equal(cancelled.store.orphans('other-scope', { now: T0 + 80 }).length, 1);
  } finally { cancelled.store.db.close(); }
});

test('a ledger written before the codes existed gains the column, keeps its rows, and migrates the same way twice', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-failure-codes-'));
  const path = join(dir, 'tasks.sqlite');
  const ids = (() => {
    const store = openTaskStore(new DatabaseSync(path));
    try {
      const task = store.create({ owner: 'owner', agent: 'agent', scope: 'scope', originTurnId: 'turn', title: 'older', input: 'older', key: 'older-create', now: T0 });
      const claimed = store.claim(T0);
      store.recordAdmission({ taskId: task.id, executionId: claimed.execution_id, submissionId: 'sub-older', now: T0 });
      store.settle({
        taskId: task.id, executionId: claimed.execution_id, outcome: 'failed', summary: 'older failure',
        key: 'older-settle', submissionId: 'sub-older', now: T0 + 10, failureCode: FAILURE_CODES.missingFinish,
      });
      return { task: task.id, settled: store.db.prepare('SELECT * FROM task_ledger WHERE id=?').get(task.id) };
    } finally { store.db.close(); }
  })();
  try {
    // A ledger from the build before this one: the column does not exist and its failed Task is already there.
    const legacy = new DatabaseSync(path);
    legacy.exec('ALTER TABLE task_ledger DROP COLUMN failure_code');
    assert.deepEqual(legacy.prepare('PRAGMA table_info(task_ledger)').all().some(column => column.name === 'failure_code'), false);
    legacy.close();

    for (const pass of [1, 2]) {
      const migrated = openTaskStore(new DatabaseSync(path));
      try {
        const columns = migrated.db.prepare('PRAGMA table_info(task_ledger)').all().map(column => column.name);
        assert.equal(columns.filter(name => name === 'failure_code').length, 1, `pass ${pass}: the column exists exactly once`);
        const row = migrated.db.prepare('SELECT * FROM task_ledger WHERE id=?').get(ids.task);
        // The row that predates the column reads NULL and is otherwise untouched: same sentence, same status, same receipt.
        assert.deepEqual([row.failure_code, row.status, row.failure], [null, 'failed', ids.settled.failure]);
        assert.equal('failureCode' in migrated.get('scope', ids.task, T0 + 20), false, `pass ${pass}: a NULL code shows nothing`);
        assert.equal(migrated.db.prepare('SELECT count(*) AS n FROM task_ledger').get().n, 1, `pass ${pass}: no row invented or lost`);
      } finally { migrated.db.close(); }
    }

    // And the column keeps working on the migrated ledger, which is what "existing rows unaffected" has to mean.
    const reopened = openTaskStore(new DatabaseSync(path));
    try {
      const fresh = reopened.create({ owner: 'owner', agent: 'agent', scope: 'scope', originTurnId: 'turn', title: 'newer', input: 'newer', key: 'newer-create', now: T0 + 30 });
      const claimed = reopened.claim(T0 + 30);
      assert.equal(claimed.id, fresh.id);
      reopened.recordAdmission({ taskId: fresh.id, executionId: claimed.execution_id, submissionId: 'sub-newer', now: T0 + 30 });
      reopened.settle({
        taskId: fresh.id, executionId: claimed.execution_id, outcome: 'failed', summary: 'newer failure',
        key: 'newer-settle', submissionId: 'sub-newer', now: T0 + 40, failureCode: FAILURE_CODES.finishRejected,
      });
      assert.deepEqual(reopened.db.prepare('SELECT failure_code FROM task_ledger WHERE id=?').get(fresh.id).failure_code, 'finish_rejected');
    } finally { reopened.db.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

// --- the decision itself, through the pod's own tools ---------------------------------------------------------------
//
// The codes above are values a caller passes; the two below are the watcher *deciding*. A Task whose finish the ledger
// refused and a Task that never called finish take the same failure path, so nothing but the recorded refusal can tell
// them apart - and that is exactly what these two runs prove.

const until = async (check, label, ms = 5_000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail(`Timed out: ${label}`);
};

const readyTransport = () => ({ pending: () => undefined, acknowledge: async () => ({ acknowledged: true }) });
const toolApi = (pod, conversationId, taskId) => ({ conversationId, taskId, commit: pod.harness.commit, now: () => pod.clock.now });

async function admittedOrchestrator(pod) {
  const pin = sealBlueprintSnapshot({
    id: 'orchestrator', role: 'task', description: 'Orchestrates', instructions: 'Delegate, then finish.',
    tools: ['create_task', 'finish'], files: [], orchestrator: true,
  });
  const taskId = pod.createTask({ title: 'Parent', input: 'delegate', finishRequired: true, blueprintSnapshot: pin, blueprint: { id: pin.id, revision: pin.revision } });
  const claimed = pod.claim();
  assert.equal(claimed.id, taskId);
  assert.equal((await pod.dispatch(claimed)).outcome, 'admitted');
  return { taskId, executionId: claimed.execution_id, conversationId: pod.document(taskId).conversationId };
}

// One run that ends with a bare final turn, serving the one corrective turn it earns and then ending again: the path that
// ends a Task without an accepted finish.
async function endWithoutFinish(pod, taskId, submissionId) {
  pod.pi.settle(submissionId, { status: 'done' });
  const corrective = await until(() => pod.pi.admissions.find(admission => /corrective-1$/.test(admission.requestId)), 'the corrective admission');
  pod.pi.settle(corrective.submissionId, { status: 'done' });
  return until(() => {
    const row = pod.row(taskId);
    return row.status === 'failed' && row;
  }, 'the Task to fail');
}

test('a finish the ledger refused fails as finish_rejected, and one never called fails as missing_finish', async t => {
  const pod = await createTaskPod(t, { parentEvents: readyTransport() });
  const parent = await admittedOrchestrator(pod);
  // Two live children, so the ledger has a reason to refuse the parent's finish.
  const createTask = pod.tasks.orchestrator.tools.find(tool => tool.name === 'create_task');
  for (const [index, title] of ['Child one', 'Child two'].entries()) {
    const created = await createTask.execute({ title, task: 'work' }, toolApi(pod, parent.conversationId, `child-call-${index}`), {});
    assert.equal(JSON.parse(created.output[0].text).status, 'queued');
  }
  const finish = pod.tasks.worker.tools.find(tool => tool.name === 'finish');
  const refused = await finish.execute({ summary: 'closing early' }, toolApi(pod, parent.conversationId, 'finish-call'), {});
  assert.equal(refused.isError, true);
  assert.equal(JSON.parse(refused.output[0].text).code, 'children_pending');
  // The refusal is durable state, not only a reply to the model.
  assert.deepEqual(pod.document(parent.taskId).finishRejected.code, 'children_pending');

  const failed = await endWithoutFinish(pod, parent.taskId, pod.document(parent.taskId).submissionId);
  assert.equal(failed.failure_code, 'finish_rejected');
  assert.match(failed.failure, /without calling its finish tool/, 'the sentence a reader recognises is unchanged');
  // What the parent left behind is recorded in the same transaction, and nothing was cancelled by it.
  const rollups = pod.events(parent.taskId).filter(event => event.kind === 'rollup');
  assert.equal(rollups.length, 1);
  const recorded = JSON.parse(rollups[0].text);
  assert.deepEqual([recorded.parent, recorded.children, recorded.live], ['failed', 2, 2]);
  assert.deepEqual(recorded.left.map(entry => entry.status), ['queued', 'queued']);
  assert.deepEqual(pod.store.children(pod.scope, parent.conversationId).map(task => task.status), ['queued', 'queued']);
  // The two live children are the orphans of this parent, and the read names them.
  assert.deepEqual(pod.store.orphans(pod.scope, { now: pod.clock.now + 60_000 }).map(entry => entry.parentFailureCode),
    ['finish_rejected', 'finish_rejected']);

  // The same path with no finish attempt at all: the same sentence, a different category.
  const plain = await createTaskPod(t);
  const plainId = plain.createTask({ title: 'Plain', input: 'work', finishRequired: true });
  const claimed = plain.claim();
  assert.equal(claimed.id, plainId);
  assert.equal((await plain.dispatch(claimed)).outcome, 'admitted');
  const never = await endWithoutFinish(plain, plainId, plain.row(plainId).admitted_submission_id);
  assert.equal(never.failure_code, 'missing_finish');
  assert.equal(never.failure, failed.failure, 'both endings share the sentence, so only the code separates them');
  assert.deepEqual(plain.events(plainId).filter(event => event.kind === 'rollup'), [], 'a Task with no children rolls nothing up');
  assert.equal(plain.document(plainId).finishRejected, undefined);
});
