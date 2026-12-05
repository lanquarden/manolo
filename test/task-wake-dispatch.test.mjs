import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sealBlueprintSnapshot } from '../src/work-blueprints.mjs';
import { createTaskPod } from '../fixtures/task-pod-harness.mjs';

// The child-outcome wake, driven through the real pod: real `installTasks`, real ledger, real scheduler, Pi faked and no
// relay anywhere. A parent Orchestrator yields on a child it started, parks when its run settles, and is woken by the child's
// own terminal. The frozen sequence on the row is the whole authority: the wake reads exactly that event, admits one fresh
// submission into the session the execution already owns, and consumes the event in the same ledger write that records the
// admission. The two things these tests exist to prove are that the parked run is never replayed and that a receipt is never
// written for an admission that did not happen.

const orchestratorSnapshot = () => sealBlueprintSnapshot({
  id: 'orchestrator', role: 'task', description: 'Orchestrates Task work',
  instructions: 'Delegate the work, then wait for the children or finish.',
  tools: ['create_task', 'wait_for_children', 'finish'], files: [], orchestrator: true,
});
const workerSnapshot = () => sealBlueprintSnapshot({
  id: 'worker', role: 'task', description: 'Does the work', instructions: 'Work, then finish.',
  tools: ['finish', 'report_progress'], files: [],
});

const toolApi = (pod, conversationId, taskId) => ({ conversationId, taskId, commit: pod.harness.commit, now: () => pod.clock.now });
const flush = async () => { for (let i = 0; i < 8; i += 1) await new Promise(resolve => setImmediate(resolve)); };
const text = result => JSON.parse(result.output[0].text);
const receiptRows = (pod, seq) => pod.store.db.prepare('SELECT * FROM task_parent_receipts WHERE seq=?').all(seq);

// A parent Orchestrator, admitted, with one child Task it started still outstanding. Every write is the runtime's:
// `create`/`claim`/`dispatch` for both rows.
async function runningParent(pod, { childTitle = 'Child' } = {}) {
  const pin = orchestratorSnapshot();
  const taskId = pod.createTask({
    title: 'Parent', input: 'delegate the work', finishRequired: true,
    blueprintSnapshot: pin, blueprint: { id: pin.id, revision: pin.revision },
  });
  const claimed = pod.claim();
  assert.equal(claimed.id, taskId);
  assert.equal((await pod.dispatch(claimed)).outcome, 'admitted');
  const executionId = claimed.execution_id;
  const conversationId = pod.document(taskId).conversationId;
  const submissionId = pod.document(taskId).submissionId;

  // The child is created through the ledger's own delegation fence, from the parent's exact running admission.
  const child = pod.store.create({
    owner: 'owner', agent: 'agent', scope: pod.scope, originTurnId: 'turn', title: childTitle, input: 'child work',
    blueprintSnapshot: workerSnapshot(), key: `child-${childTitle}`, now: pod.clock.now,
    parentSessionId: conversationId,
    parentExecution: { taskId, executionId, submissionId },
  });
  const childClaimed = pod.claim();
  assert.equal(childClaimed.id, child.id);
  assert.equal((await pod.dispatch(childClaimed)).outcome, 'admitted');

  const childExecutionId = childClaimed.execution_id;
  const childSubmissionId = pod.document(child.id).submissionId;
  return { taskId, executionId, conversationId, submissionId, child, childExecutionId, childSubmissionId };
}

// The same parent, parked on its own yield: the wait arms while the run is live, and the watcher parks the row only after Pi
// reports that exact submission settled.
async function parkedParent(pod, options) {
  const parent = await runningParent(pod, options);
  // The yield itself: one live slot naming this Task's own call.
  pod.docs.set(`pi.live:${parent.conversationId}`, { tools: [{ taskId: 'wait-call' }] });
  const waiting = await pod.tasks.wait.execute({}, toolApi(pod, parent.conversationId, 'wait-call'), {});
  assert.equal(waiting.isError, false);
  assert.equal(text(waiting).children, 1, 'the wait is armed on the outstanding child');
  assert.equal(pod.store.waits.getChildWait(parent.taskId).state, 'armed');

  pod.pi.settle(parent.submissionId, { status: 'done' });
  await flush();
  assert.equal(pod.row(parent.taskId).status, 'waiting');
  assert.equal(pod.store.waits.getChildWait(parent.taskId).state, 'waiting');
  return parent;
}

// The child's terminal, through the same producers the worker uses: an accepted finish, then the settle that writes the one
// `outcome` event its parent reads.
function finishChild(pod, parent, { summary = 'the child summary', evidence } = {}) {
  const now = pod.clock.now;
  assert.equal(pod.store.acceptFinish({
    taskId: parent.child.id, executionId: parent.childExecutionId, summary, key: 'finish-child',
    submissionId: parent.childSubmissionId, ...(evidence !== undefined && { evidence }), now,
  }).accepted, true);
  assert.equal(pod.store.settle({
    taskId: parent.child.id, executionId: parent.childExecutionId, outcome: 'done', summary,
    key: 'settle-child', submissionId: parent.childSubmissionId, now,
  }).status, 'done');
  const event = pod.events(parent.child.id).find(row => row.kind === 'outcome');
  assert.ok(event, 'a terminal child leaves exactly one outcome event');
  return Number(event.seq);
}

test('a parked parent wakes on the FIFO child outcome in its own session, and the receipt is the admission', async t => {
  const pod = await createTaskPod(t);
  // The pod owns the whole wake path, so no transport is injected: the ledger's own scoped read and `recordAdmission` are it.
  assert.equal(pod.tasks.waitExtension?.name, 'manolo-task-wait');
  const parent = await parkedParent(pod);
  const seq = finishChild(pod, parent);
  assert.deepEqual(pod.store.parentEvents.pending({
    taskId: parent.taskId, scope: pod.scope, executionId: parent.executionId,
  }), { seq });
  // The scheduler's bounded promotion pass on its own: a parked parent with a pending outcome becomes a queued wake that
  // reuses the execution identity and freezes exactly that sequence.
  assert.deepEqual(await pod.loop.promoteWaits(), [{ taskId: parent.taskId, executionId: parent.executionId, wakeSeq: seq }]);
  const frozen = pod.row(parent.taskId);
  assert.deepEqual([frozen.status, Number(frozen.workflow_wake_seq)], ['queued', seq]);
  assert.equal(frozen.execution_id, parent.executionId, 'the wake reuses the execution identity');

  // One fresh read of exactly that event, counted at the boundary the dispatch really calls. The scheduler's own tick is what
  // promotes the parked row, claims the frozen wake and dispatches it, in that order.
  const reads = [];
  const realRead = pod.store.parentEvents.read;
  pod.store.parentEvents.read = args => { reads.push(args); return realRead(args); };
  const sessionsBefore = pod.pi.conversations.size;
  await pod.loop.tick();
  pod.store.parentEvents.read = realRead;

  assert.deepEqual(reads, [{ taskId: parent.taskId, scope: pod.scope, executionId: parent.executionId, seq }],
    'the wake reads its own event once');
  assert.equal(pod.pi.conversations.size, sessionsBefore, 'a wake never starts a conversation');

  // The admission is one fresh submission in the same session, under the stable wake requestId.
  const requestId = `task-${parent.taskId}-${parent.executionId}-wake-${seq}`;
  const wakeAdmissions = pod.pi.admissions.filter(admission => admission.requestId === requestId);
  assert.equal(wakeAdmissions.length, 1);
  assert.equal(wakeAdmissions[0].conversationId, parent.conversationId);
  assert.match(wakeAdmissions[0].content, /the child summary/);
  assert.match(wakeAdmissions[0].content, new RegExp(parent.child.id));
  assert.notEqual(wakeAdmissions[0].submissionId, parent.submissionId, 'the run that parked is never replayed');

  // Pi's record and the ledger agree: the same execution, a new submission, the wake it received, the run reset.
  const execution = pod.document(parent.taskId);
  assert.equal(execution.executionId, parent.executionId);
  assert.equal(execution.submissionId, wakeAdmissions[0].submissionId);
  assert.equal(execution.wakeSeq, seq);
  assert.equal(execution.state, 'running');
  const run = pod.docs.get(`manolo.task-run:${parent.conversationId}`);
  assert.deepEqual([run.state, run.yielded, run.itemId], ['running', undefined, undefined]);

  const row = pod.row(parent.taskId);
  assert.deepEqual([row.status, row.admitted_submission_id, row.workflow_wake_seq], ['running', execution.submissionId, null]);

  // Exactly one receipt, bound to that admission, and the event is consumed.
  const receipts = receiptRows(pod, seq);
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].parent_task_id, parent.taskId);
  assert.equal(String(receipts[0].submission_id), String(execution.submissionId));
  assert.equal(pod.store.parentEvents.pending({
    taskId: parent.taskId, scope: pod.scope, executionId: parent.executionId,
  }), undefined);

  // The same watcher owns the new run: a live submission with one waiter, exactly as an ordinary admission leaves it.
  await flush();
  assert.equal(pod.pi.submissions.get(execution.submissionId).waiters?.length, 1);

  // And the wake run is a normal run of this Task: it can delegate follow-up work or finish.
  pod.docs.set(`pi.live:${parent.conversationId}`, { tools: [{ taskId: 'follow-call' }] });
  const createTask = pod.tasks.orchestrator.tools.find(tool => tool.name === 'create_task');
  const follow = await createTask.execute({ title: 'Follow-up', task: 'next slice' },
    toolApi(pod, parent.conversationId, 'follow-call'), {});
  assert.equal(follow.isError, false, JSON.stringify(follow));
  assert.equal(pod.store.children(pod.scope, parent.conversationId).length, 2);
});

test('a cut between the Pi commit and the receipt is acknowledged by the retry, never re-admitted', async t => {
  const pod = await createTaskPod(t);
  const parent = await parkedParent(pod);
  const seq = finishChild(pod, parent);
  await pod.loop.promoteWaits();
  const woken = pod.claim();
  assert.equal(woken.id, parent.taskId);

  // The cut: Pi commits the wake admission and the ledger's acknowledgement never lands.
  const acknowledge = pod.store.recordAdmission.bind(pod.store);
  let attempts = 0;
  pod.store.recordAdmission = args => (attempts++ === 0 ? false : acknowledge(args));
  assert.equal((await pod.dispatch(woken)).outcome, 'retry');
  pod.store.recordAdmission = acknowledge;

  const requestId = `task-${parent.taskId}-${parent.executionId}-wake-${seq}`;
  assert.equal(pod.pi.admissions.filter(admission => admission.requestId === requestId).length, 1);
  const cut = pod.document(parent.taskId);
  const committed = cut.submissionId;
  assert.equal(cut.wakeSeq, seq, 'the wake is co-committed in Pi');
  const frozenRow = pod.row(parent.taskId);
  assert.deepEqual([frozenRow.admitted_submission_id, Number(frozenRow.workflow_wake_seq), frozenRow.admission_pending],
    [null, seq, 1], 'nothing was acknowledged and the freeze was not cleared');
  assert.deepEqual(receiptRows(pod, seq), [], 'no receipt was written for an admission the ledger did not record');

  // A restart: a new ledger handle, a new task module and a new loop on the same file. Pi is untouched, which is the state
  // the recovering process does not rebuild.
  pod.restart();
  const due = pod.store.dueIntents(pod.clock.now);
  assert.equal(due.length, 1);
  assert.equal(due[0].id, parent.taskId);
  assert.equal((await pod.dispatch(due[0])).outcome, 'attached');

  assert.equal(pod.pi.admissions.filter(admission => admission.requestId === requestId).length, 1,
    'the co-committed wake is acknowledged, not admitted a second time');
  const execution = pod.document(parent.taskId);
  assert.equal(execution.submissionId, committed);
  assert.equal(execution.executionId, parent.executionId);
  assert.equal(execution.wakeSeq, seq);
  const row = pod.row(parent.taskId);
  assert.deepEqual([row.status, row.admitted_submission_id, row.workflow_wake_seq, row.admission_pending],
    ['running', committed, null, 0]);
  const receipts = receiptRows(pod, seq);
  assert.equal(receipts.length, 1);
  assert.equal(String(receipts[0].submission_id), String(committed));
  assert.equal(pod.store.parentEvents.pending({
    taskId: parent.taskId, scope: pod.scope, executionId: parent.executionId,
  }), undefined);
  await flush();
  assert.equal(pod.pi.submissions.get(committed).waiters?.length, 1, 'the retry attaches the same watcher');
});

test('a wake carries the exact review and handoff provenance the ledger pinned for the child', async t => {
  const pod = await createTaskPod(t);
  const parent = await parkedParent(pod);
  // The fixtures the child's own finish and review binding would have written: the wake must hand them over exactly, bounded
  // and redacted, instead of a summary the parent cannot check.
  const commit = 'c'.repeat(40);
  const handoff = { commit, base: 'b'.repeat(40), branch: 'task-branch', handoff: 'fork' };
  const review = { sourceTaskId: parent.child.id, commit, baseSha: 'b'.repeat(40), handoff: 'fork' };
  pod.store.db.prepare('UPDATE task_ledger SET review_snapshot=? WHERE id=?').run(JSON.stringify(review), parent.child.id);
  finishChild(pod, parent, { summary: 'the reviewed commit', evidence: handoff });

  await pod.loop.tick();
  const wake = pod.pi.admissions.find(admission => /-wake-/.test(admission.requestId));
  assert.ok(wake, 'the tick delivered the wake');
  assert.match(wake.content, /Child status: done/);
  assert.match(wake.content, /Child outcome: the reviewed commit/);
  assert.match(wake.content, /Child handoff provenance: .*"commit":"c{40}"/);
  assert.match(wake.content, /Child review provenance: .*"sourceTaskId"/);
  assert.ok(wake.content.length <= 4000, 'the wake text stays inside the Task text bound');
});

test('an Inbox park keeps its wait: a pending child outcome never converts a person\'s turn into a wake', async t => {
  const pod = await createTaskPod(t);
  const parent = await runningParent(pod);
  // The parent takes a person's turn instead, which is the one waiting state a child event must never move.
  const asked = pod.store.park({
    taskId: parent.taskId, executionId: parent.executionId, kind: 'question', title: 'Which target?', body: 'Which target?',
    key: 'parent-question', submissionId: parent.submissionId, now: pod.clock.now,
  });
  assert.equal(pod.row(parent.taskId).status, 'waiting');
  assert.equal(pod.row(parent.taskId).resume_item_id, asked.itemId);
  const seq = finishChild(pod, parent);
  assert.deepEqual(pod.store.parentEvents.pending({
    taskId: parent.taskId, scope: pod.scope, executionId: parent.executionId,
  }), { seq });

  assert.deepEqual(await pod.loop.promoteWaits(), [], 'an Inbox park has no child-wait row to promote');
  const row = pod.row(parent.taskId);
  assert.deepEqual([row.status, row.resume_item_id, row.workflow_wake_seq, row.execution_kind],
    ['waiting', asked.itemId, null, 'resume']);
  assert.deepEqual(receiptRows(pod, seq), [], 'the child outcome stays owed until the person is done');
  assert.equal(pod.pi.admissions.filter(admission => /-wake-/.test(admission.requestId)).length, 0);
});

test('a freeze whose event no longer belongs to this parent is never acknowledged, and the Task stops', async t => {
  const pod = await createTaskPod(t);
  const parent = await parkedParent(pod);
  const seq = finishChild(pod, parent);
  await pod.loop.promoteWaits();
  assert.equal(Number(pod.row(parent.taskId).workflow_wake_seq), seq);

  // A hand-edited lineage: the child no longer names this parent's session, so the scoped read refuses the event. The wake
  // must not read it, admit a run for it, or stamp it received.
  pod.store.db.prepare('UPDATE task_ledger SET parent_session_id=? WHERE id=?').run('someone-else', parent.child.id);
  const woken = pod.claim();
  assert.equal(woken.id, parent.taskId);
  const dispatched = await pod.dispatch(woken);
  assert.equal(dispatched.outcome, 'failed');
  assert.equal(pod.row(parent.taskId).status, 'failed');
  assert.match(pod.row(parent.taskId).failure, /no longer available/);
  assert.deepEqual(receiptRows(pod, seq), []);
  assert.equal(pod.pi.admissions.filter(admission => /-wake-/.test(admission.requestId)).length, 0);
});

test('a cancellation between the freeze and the admission consumes nothing', async t => {
  const pod = await createTaskPod(t);
  const parent = await parkedParent(pod);
  const seq = finishChild(pod, parent);
  await pod.loop.promoteWaits();
  assert.equal(Number(pod.row(parent.taskId).workflow_wake_seq), seq);

  assert.equal(pod.store.cancel(pod.scope, parent.taskId, pod.clock.now).task.status, 'cancelled');
  const dispatched = await pod.dispatch(pod.store.task(parent.taskId));
  assert.equal(dispatched.outcome, 'cancelled');
  assert.equal(pod.pi.admissions.filter(admission => /-wake-/.test(admission.requestId)).length, 0,
    'nothing was admitted for a cancelled row');
  assert.deepEqual(receiptRows(pod, seq), [], 'a wake that never ran never acknowledges the event');
  assert.equal(pod.row(parent.taskId).status, 'cancelled');
});
