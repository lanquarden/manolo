import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { loadWorkBlueprints } from '../src/work-blueprints.mjs';
import { selectableWorkBlueprints } from '../src/work-sessions.mjs';
import { openTaskStore } from '../src/task-store.mjs';
import { createTaskPod } from '../fixtures/task-pod-harness.mjs';

// The Task boundary cases that are not about a transport. The eleven that were - a lost acknowledgement, an ambiguous 409, a
// dispatch gate answering during a delayed block report, a watcher installed across a restart - are deleted with the wire
// they proved (see `s2-test-classification.md`); their surviving half is the fence and the retirement rule, which are proved
// here on the ledger and on the pod's own task module.
//
// The distinction these tests keep is the one the whole slice turns on: an **observation** of a temporary condition on a live
// submission leaves that submission the authority to finish, while a **retirement** of a submission that has ended withdraws
// it, and only a newer admission may then settle the Task.

const T0 = 1_700_000_000_000;

function fixture(store, scope = 'scope') {
  const task = store.create({ owner: 'owner', agent: 'agent', scope, originTurnId: 'turn', title: 'demo', input: 'demo', key: `create-${Math.random()}`, now: T0 });
  const { execution_id: executionId } = store.claim(T0);
  store.recordAdmission({ taskId: task.id, executionId, submissionId: 'submission-1', now: T0 });
  return { taskId: task.id, executionId };
}

test('cancellation after an accepted finish is the explicit terminal decision and blocks a later success settle', () => {
  const store = openTaskStore(new DatabaseSync(':memory:'));
  try {
    const { taskId, executionId } = fixture(store);
    store.acceptFinish({ taskId, executionId, summary: 'accepted', key: 'finish-cancel', submissionId: 'submission-1' });
    const cancelled = store.cancel('scope', taskId, T0 + 1_000);
    assert.deepEqual([cancelled.task.status, cancelled.task.abortPending], ['cancelled', true]);
    assert.throws(() => store.settle({ taskId, executionId, outcome: 'done', summary: 'accepted', key: 'settle-after-cancel', submissionId: 'submission-1' }), {
      statusCode: 409, message: 'Task is already terminal',
    });
    assert.equal(store.get('scope', taskId).status, 'cancelled');
  } finally { store.db.close(); }
});

test('a restart reconciles an accepted finish whose local marker was lost', async t => {
  const pod = await createTaskPod(t);
  const taskId = pod.createTask({ title: 'finish', finishRequired: true });
  const claimed = pod.claim();
  const executionId = claimed.execution_id;
  await pod.dispatch(claimed);
  pod.store.acceptFinish({ taskId, executionId, summary: 'accepted before the crash', key: 'finish', submissionId: 'submission-1' });
  // The child's own record lost the marker: the process died between the ledger write and its own document.
  assert.equal(pod.document(taskId).finishAccepted, undefined);

  pod.die();
  pod.restart();
  pod.pi.settle('submission-1', { status: 'done' });
  pod.clock.advance(120_001);
  assert.equal((await pod.reattach(pod.store.dueLease(pod.clock.now)[0])).outcome, 'settled');
  await new Promise(resolve => setImmediate(resolve));

  // The ledger's accepted finish is the durable boundary: the watcher reconciles it and settles `done`, never `failed`.
  assert.deepEqual([pod.row(taskId).status, pod.row(taskId).outcome], ['done', 'accepted before the crash']);
  assert.deepEqual([pod.document(taskId).state, pod.document(taskId).finishAccepted], ['settled', true]);
});

test('a late Inbox acknowledgement cannot clear a newer response', () => {
  const store = openTaskStore(new DatabaseSync(':memory:'));
  try {
    const { taskId, executionId } = fixture(store);
    // The first answer is delivered and the Task is resumed, so the second answer belongs to a newer admission.
    const first = store.park({ taskId, executionId, kind: 'question', title: 'First?', body: 'First?', key: 'park-1', now: T0 + 1_000, submissionId: 'submission-1' });
    store.respond('scope', first.itemId, 'One', T0 + 2_000);
    const resumed = store.claim(T0 + 3_000);
    assert.equal(resumed.execution_kind, 'resume');
    store.recordAdmission({ taskId, executionId, submissionId: 'submission-2', itemId: first.itemId, now: T0 + 3_000 });
    const second = store.park({ taskId, executionId, kind: 'question', title: 'Second?', body: 'Second?', key: 'park-2', now: T0 + 4_000, submissionId: 'submission-2' });
    store.respond('scope', second.itemId, 'Two', T0 + 5_000);

    // A report of the *first* item's delivery, arriving after the second answer queued the Task, records nothing new: the
    // resume slot belongs to the second item now, and the first item's receipt is already a fact.
    const deliveredAt = store.inboxItem(first.itemId).delivered_at;
    store.recordAdmission({ taskId, executionId, submissionId: 'submission-3', itemId: first.itemId, now: T0 + 6_000 });
    assert.equal(store.inboxItem(first.itemId).delivered_at, deliveredAt, 'a receipt is recorded once');
    assert.equal(store.db.prepare('SELECT resume_item_id FROM task_ledger WHERE id=?').get(taskId).resume_item_id, second.itemId,
      'the late report never clears the newer response');
    // A different answer to the closed item is still refused rather than added.
    assert.throws(() => store.respond('scope', second.itemId, 'Three', T0 + 7_000), { statusCode: 409 });
  } finally { store.db.close(); }
});

test('a configured Task bundle cannot be selected as an ungoverned work-session child', () => {
  const legacy = loadWorkBlueprints(JSON.stringify({ review: { description: 'Review', instructions: 'Short.' } })).blueprints.get('review');
  const configured = { id: 'general', description: 'Task', role: 'task', legacy: false, revision: 'a'.repeat(64), tools: ['finish'] };
  const selectable = selectableWorkBlueprints(new Map([['review', legacy], ['general', configured]]));
  assert.deepEqual([...selectable.keys()], ['review']);
});

test('legacy text keeps its old revision and legacy executions finish without a workspace check', async t => {
  const id = 'review';
  const description = 'Review';
  const instructions = 'Review locally.';
  const legacy = loadWorkBlueprints(JSON.stringify({ [id]: { description, instructions } })).blueprints.get(id);
  assert.equal(legacy.revision, createHash('sha256').update(JSON.stringify([id, description, instructions])).digest('hex'));
  assert.equal(legacy.legacy, true);

  // A pre-upgrade execution has no recorded workspace: `finish` keeps its old protocol instead of inventing one, and a
  // missing workspace record is not an error. It is also a legacy row, so it may settle from its bare final.
  const pod = await createTaskPod(t);
  const taskId = pod.createTask({ title: 'legacy', finishRequired: false });
  const claimed = pod.claim();
  await pod.dispatch(claimed);
  delete pod.document(taskId).workspace;
  const api = { conversationId: pod.document(taskId).conversationId, commit: pod.harness.commit };
  const result = await pod.tasks.worker.tools.find(tool => tool.name === 'finish').execute({ summary: 'legacy done' }, api, {});
  assert.equal(result.isError, false, JSON.stringify(result));
  assert.equal(pod.store.meta(taskId).finishAccepted, true);
  assert.equal(pod.document(taskId).finishAccepted, true);
});

test('a settlement for a retired admission is refused, and the continuation that replaced it settles the Task', async t => {
  const pod = await createTaskPod(t);
  const taskId = pod.createTask({ title: 'retired' });
  const claimed = pod.claim();
  const executionId = claimed.execution_id;
  await pod.dispatch(claimed);
  const firstSubmission = pod.row(taskId).admitted_submission_id;

  // The submission ends while the workspace is gone: that is a retirement, so the ledger withdraws it and records the reason.
  pod.controls.workspaceLost = true;
  pod.pi.settle(firstSubmission, { status: 'unanswered' });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(pod.document(taskId).state, 'blocked');
  assert.equal(pod.store.meta(taskId).blocked, 'The Task worktree is missing.');

  // A settlement from the admission that has just been withdrawn cannot end the live Task: the fence is cleared, so both a
  // named and an unnamed report are refused.
  assert.throws(() => pod.store.settle({
    taskId, executionId, outcome: 'failed', summary: 'the retired one', key: 'stale-named', submissionId: firstSubmission, now: pod.clock.now,
  }), { statusCode: 409 });
  assert.throws(() => pod.store.settle({
    taskId, executionId, outcome: 'failed', summary: 'runless', key: 'stale-runless', now: pod.clock.now,
  }), { statusCode: 409 });
  assert.equal(pod.row(taskId).status, 'running');

  // The recovered workspace continues the same execution, and that continuation is what settles the Task.
  pod.controls.workspaceLost = false;
  const dispatch = await pod.dispatch({ ...pod.row(taskId) });
  assert.equal(dispatch.outcome, 'continued');
  const secondSubmission = pod.row(taskId).admitted_submission_id;
  assert.notEqual(secondSubmission, firstSubmission);
  pod.pi.settle(secondSubmission, { status: 'done' });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  // `finishRequired` defaults to false here, so the bare final is the legacy success path; the summary is the child's own
  // answer text, read from its own entry.
  assert.deepEqual([pod.row(taskId).status, pod.row(taskId).outcome], ['done', 'from the child']);
  assert.equal(pod.document(taskId).state, 'settled');
});

test('the fence settles an accepted finish, tells a withdrawal from an observation, and keeps legacy rows', () => {
  const store = openTaskStore(new DatabaseSync(':memory:'));
  try {
    // An accepted finish is the durable boundary, so its own settlement is accepted.
    const finished = fixture(store);
    store.acceptFinish({ taskId: finished.taskId, executionId: finished.executionId, summary: 'accepted', key: 'finish-admission', submissionId: 'submission-1' });
    assert.equal(store.meta(finished.taskId).finishAccepted, true);
    assert.deepEqual(store.settle({ taskId: finished.taskId, executionId: finished.executionId, outcome: 'done', summary: 'accepted', key: 'settle-admission', submissionId: 'submission-1' }), { status: 'done', submissionId: 'submission-1' });
    assert.equal(store.status(finished.taskId), 'done');

    // An observation reports a condition, not a retirement: the workspace is temporarily unavailable while the submission is
    // still live, so the run keeps the authority to settle once it is restored.
    const observed = fixture(store);
    assert.equal(store.block({ taskId: observed.taskId, executionId: observed.executionId, reason: 'The Task worktree is missing.', now: T0 + 1_000 }), true);
    assert.equal(store.db.prepare('SELECT admitted_submission_id FROM task_ledger WHERE id=?').get(observed.taskId).admitted_submission_id, 'submission-1',
      'an observation keeps the admission the fence names');
    assert.deepEqual(store.settle({ taskId: observed.taskId, executionId: observed.executionId, outcome: 'failed', summary: 'same admission', key: 'settle-observation', submissionId: 'submission-1' }), { status: 'failed', submissionId: 'submission-1' });

    // A retirement withdraws the admission that reported it: its settlement and its finish are refused, an unnamed result
    // cannot be attributed to the live one, and only a newer admission may end the Task.
    const retired = fixture(store);
    assert.equal(store.block({ taskId: retired.taskId, executionId: retired.executionId, reason: 'The Task worktree is missing.', withdraw: true, now: T0 + 1_000 }), true);
    assert.throws(() => store.settle({ taskId: retired.taskId, executionId: retired.executionId, outcome: 'failed', summary: 'stale', key: 'settle-fenced', submissionId: 'submission-1' }), { statusCode: 409 });
    assert.equal(store.status(retired.taskId), 'running');
    assert.throws(() => store.acceptFinish({ taskId: retired.taskId, executionId: retired.executionId, summary: 'stale finish', key: 'finish-fenced', submissionId: 'submission-1' }), { statusCode: 409 });
    assert.equal(store.meta(retired.taskId).finishAccepted, false);
    assert.throws(() => store.settle({ taskId: retired.taskId, executionId: retired.executionId, outcome: 'failed', summary: 'runless', key: 'settle-runless' }), { statusCode: 409 });
    assert.throws(() => store.acceptFinish({ taskId: retired.taskId, executionId: retired.executionId, summary: 'runless finish', key: 'finish-runless' }), { statusCode: 409 });
    assert.throws(() => store.park({ taskId: retired.taskId, executionId: retired.executionId, kind: 'question', title: 'again?', body: 'again?', key: 'park-runless' }), { statusCode: 409 });
    assert.throws(() => store.park({ taskId: retired.taskId, executionId: retired.executionId, kind: 'question', title: 'again?', body: 'again?', key: 'park-stale', submissionId: 'submission-1' }), { statusCode: 409 });

    // The superseded admission stays refused after the continuation is current, and the continuation settles from its own.
    assert.equal(store.recordAdmission({ taskId: retired.taskId, executionId: retired.executionId, submissionId: 'submission-2', clearBlock: true, now: T0 + 61_000 }), true);
    assert.throws(() => store.settle({ taskId: retired.taskId, executionId: retired.executionId, outcome: 'failed', summary: 'stale', key: 'settle-old-run', submissionId: 'submission-1' }), { statusCode: 409 });
    assert.deepEqual(store.settle({ taskId: retired.taskId, executionId: retired.executionId, outcome: 'failed', summary: 'newer admission', key: 'settle-new-run', submissionId: 'submission-2' }), { status: 'failed', submissionId: 'submission-2' });

    // A legacy row - no snapshots, no profile, no review binding, no pull request - still settles from a bare final and its
    // accepted finish, so an upgraded ledger never strands work that predates the protocol.
    const legacy = fixture(store);
    store.db.prepare('UPDATE task_ledger SET finish_required=0 WHERE id=?').run(legacy.taskId);
    assert.deepEqual(store.settle({ taskId: legacy.taskId, executionId: legacy.executionId, outcome: 'failed', summary: 'legacy final', key: 'settle-legacy', submissionId: 'submission-1' }), { status: 'failed', submissionId: 'submission-1' });
    const legacyFinish = fixture(store);
    assert.equal(store.acceptFinish({ taskId: legacyFinish.taskId, executionId: legacyFinish.executionId, summary: 'legacy finish', key: 'finish-legacy', submissionId: 'submission-1' }).accepted, true);
    assert.deepEqual(store.settle({ taskId: legacyFinish.taskId, executionId: legacyFinish.executionId, outcome: 'done', summary: 'legacy finish', key: 'settle-legacy-finish', submissionId: 'submission-1' }), { status: 'done', submissionId: 'submission-1' });
  } finally { store.db.close(); }
});

test('an observation of an unavailable workspace never retires the live run that later finishes', async t => {
  const pod = await createTaskPod(t, { finishRequired: true });
  const taskId = pod.createTask({ title: 'observed' });
  const claimed = pod.claim();
  const executionId = claimed.execution_id;
  await pod.dispatch(claimed);
  const submissionId = pod.row(taskId).admitted_submission_id;

  // The workspace is unavailable while the submission is live: that is an observation. It records a visible reason and a
  // retry, and it leaves the admission's authority exactly where it was.
  assert.equal(pod.store.block({ taskId, executionId, reason: 'The Task worktree is missing.', now: pod.clock.now + 1_000 }), true);
  assert.equal(pod.row(taskId).blocked_reason, 'The Task worktree is missing.');
  assert.equal(pod.row(taskId).admitted_submission_id, submissionId, 'the live admission keeps its identity');

  // The same live run finishes its work and calls finish: both are accepted for that admission.
  pod.store.acceptFinish({ taskId, executionId, summary: 'finished after the workspace came back', key: 'actual-finish', now: pod.clock.now + 2_000, submissionId });
  assert.equal(pod.store.meta(taskId).finishAccepted, true);
  pod.pi.settle(submissionId, { status: 'done' });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(pod.row(taskId).status, 'done');
  assert.equal(pod.row(taskId).outcome, 'finished after the workspace came back');
  assert.equal(pod.pi.admissions.length, 1, 'no continuation was invented for a live run');
});

test('a retirement still fences the run it ends, while an observation leaves the same run able to settle', () => {
  const store = openTaskStore(new DatabaseSync(':memory:'));
  try {
    // Two identical Tasks, one reported as an observation and one as a retirement. The only difference is what the worker
    // knew about the submission: a live one keeps its authority, an ended one is withdrawn.
    const observation = fixture(store);
    const retirement = fixture(store);
    for (const { taskId, executionId } of [observation, retirement]) {
      store.block({ taskId, executionId, reason: 'The Task worktree is missing.', withdraw: taskId === retirement.taskId, now: T0 + 1_000 });
    }
    const admittedOf = taskId => store.db.prepare('SELECT admitted_submission_id FROM task_ledger WHERE id=?').get(taskId).admitted_submission_id;
    assert.deepEqual([admittedOf(observation.taskId), admittedOf(retirement.taskId)], ['submission-1', null]);
    // The observation settles; the retirement is refused whatever shape the report has.
    assert.equal(store.settle({ taskId: observation.taskId, executionId: observation.executionId, outcome: 'failed', summary: 'still the same run', key: 'settle-live', submissionId: 'submission-1' }).status, 'failed');
    assert.throws(() => store.settle({ taskId: retirement.taskId, executionId: retirement.executionId, outcome: 'failed', summary: 'stale', key: 'settle-ended', submissionId: 'submission-1' }), { statusCode: 409 });
    assert.throws(() => store.settle({ taskId: retirement.taskId, executionId: retirement.executionId, outcome: 'failed', summary: 'runless', key: 'settle-ended-runless' }), { statusCode: 409 });
    // A retirement is still an obligation: the same execution is due for a continuation, and only that may end the Task.
    assert.deepEqual(store.dueIntents(T0 + 61_000).map(row => row.id), [retirement.taskId]);
    assert.equal(store.recordAdmission({ taskId: retirement.taskId, executionId: retirement.executionId, submissionId: 'submission-2', clearBlock: true, now: T0 + 62_000 }), true);
    assert.equal(store.settle({ taskId: retirement.taskId, executionId: retirement.executionId, outcome: 'failed', summary: 'the continuation', key: 'settle-continuation', submissionId: 'submission-2' }).status, 'failed');
  } finally { store.db.close(); }
});
