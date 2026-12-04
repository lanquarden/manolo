import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { openTaskStore } from '../src/task-store.mjs';

// Parent outcomes at the ledger boundary. The fixture is the real store: a parent launches a child through the same
// `create`/`claim`/`recordAdmission` path the runtime uses, the child reaches a terminal through an existing producer
// (`settle`, `cancel`), and the resulting `task_events` row is read and consumed through `parentEvents`. No producer is
// reworked and no second event row is written - only the receipt that records which wake received it.

const T0 = 1_700_000_000_000;
const ORCHESTRATOR = { id: 'orchestrator', revision: 'r1', orchestrator: true };
const WORKER = { id: 'worker', revision: 'r1' };

function fixture(db = new DatabaseSync(':memory:')) {
  const store = openTaskStore(db);
  let count = 0;
  const raw = id => store.db.prepare('SELECT * FROM task_ledger WHERE id=?').get(id);
  const eventSeq = childId => store.db.prepare(
    "SELECT seq FROM task_events WHERE task_id=? AND kind='outcome' ORDER BY seq DESC LIMIT 1").get(childId)?.seq;
  const receiptRows = seq => store.db.prepare('SELECT * FROM task_parent_receipts WHERE seq=?').all(seq);

  const parent = ({ snapshot = ORCHESTRATOR, submission = 'sub-parent', now = T0 } = {}) => {
    const task = store.create({
      owner: 'owner', agent: 'agent', scope: 'scope', originTurnId: 'turn-root', title: 'parent', input: 'parent',
      blueprintSnapshot: snapshot, parentSessionId: `conversation-${++count}`, key: `create-${count}`, now,
    });
    const claimed = store.claim(now);
    assert.equal(claimed.id, task.id, 'the fixture claims the row it just created');
    const session = `pi-${task.id}`;
    assert.equal(store.bindTaskSession({ taskId: task.id, executionId: claimed.execution_id, sessionId: session, now }), true);
    assert.equal(store.recordAdmission({ taskId: task.id, executionId: claimed.execution_id, submissionId: submission, now }), true);
    return { taskId: task.id, executionId: claimed.execution_id, submission, session, scope: 'scope' };
  };

  const child = (owner, { title = 'child', now = T0 } = {}) => {
    const created = store.create({
      owner: 'owner', agent: 'agent', scope: 'scope', originTurnId: 'turn-root', title, input: 'child input',
      blueprintSnapshot: WORKER, parentSessionId: owner.session, key: `child-${++count}`, now,
      parentExecution: { taskId: owner.taskId, executionId: owner.executionId, submissionId: owner.submission },
    });
    const claimed = store.claim(now);
    assert.equal(claimed.id, created.id, 'the fixture claims the child it just created');
    const submission = `sub-child-${created.id}`;
    assert.equal(store.recordAdmission({
      taskId: created.id, executionId: claimed.execution_id, submissionId: submission, now,
    }), true);
    return { taskId: created.id, executionId: claimed.execution_id, submission };
  };

  const finish = (task, { outcome = 'done', summary = 'child finished', now = T0 } = {}) => {
    if (outcome === 'done') {
      assert.equal(store.acceptFinish({
        taskId: task.taskId, executionId: task.executionId, summary, key: `finish-${task.taskId}`, submissionId: task.submission, now,
      }).accepted, true);
    }
    assert.equal(store.settle({
      taskId: task.taskId, executionId: task.executionId, outcome, summary,
      key: `settle-${task.taskId}`, submissionId: task.submission, now,
    }).status, outcome);
    return eventSeq(task.taskId);
  };

  const lookup = args => store.parentEvents.pending(args);

  // Drive one real wake: the parent yields, the frozen FIFO head is selected, the same execution is claimed again.
  const wake = (owner, now = T0) => {
    // The subscribed submission is the one the row currently holds: a previous wake's admission replaced it.
    const submissionId = raw(owner.taskId).admitted_submission_id;
    assert.equal(store.waits.armChildWait({
      ...owner, submissionId, key: `wait-${owner.taskId}-${now}`, now, pendingEvent: lookup,
    }).state, 'armed');
    const woken = store.waits.completeChildWait({ ...owner, submissionId, now, pendingEvent: lookup });
    assert.equal(woken.state, 'queued');
    assert.equal(store.claim(now).id, owner.taskId);
    return woken.wakeSeq;
  };

  return { store, raw, eventSeq, receiptRows, parent, child, finish, wake };
}

const rejects = (run, pattern) => assert.throws(run, error => pattern.test(error.message));

test('each terminal child path leaves one pending parent event across a reopen', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'manolo-parent-events-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'ledger.db');
  const first = fixture(new DatabaseSync(path));

  const successOwner = first.parent();
  const success = first.child(successOwner, { title: 'success child' });
  const successSeq = first.finish(success, { summary: 'the successful summary' });

  const failOwner = first.parent();
  const failed = first.child(failOwner, { title: 'failed child' });
  const failSeq = first.finish(failed, { outcome: 'failed', summary: 'the failure summary' });

  const cancelOwner = first.parent();
  const cancelled = first.child(cancelOwner, { title: 'cancelled child' });
  assert.equal(first.store.cancel('scope', cancelled.taskId, T0).task.status, 'cancelled');
  const cancelSeq = first.eventSeq(cancelled.taskId);

  for (const [owner, seq] of [[successOwner, successSeq], [failOwner, failSeq], [cancelOwner, cancelSeq]]) {
    assert.deepEqual(first.store.parentEvents.pending({ ...owner, now: T0 }), { seq });
  }

  first.store.db.close();
  const reopened = openTaskStore(new DatabaseSync(path));
  assert.deepEqual(reopened.parentEvents.pending({ ...successOwner, now: T0 }), { seq: successSeq });
  assert.deepEqual(reopened.parentEvents.read({ ...successOwner, seq: successSeq, now: T0 }), {
    seq: successSeq, taskId: success.taskId, status: 'done', title: 'success child',
    summary: 'the successful summary', review: null, handoff: null,
  });
  assert.equal(reopened.parentEvents.read({ ...failOwner, seq: failSeq, now: T0 }).summary, 'the failure summary');
  assert.equal(reopened.parentEvents.read({ ...cancelOwner, seq: cancelSeq, now: T0 }).status, 'cancelled');
  assert.equal(reopened.db.prepare('SELECT count(*) AS count FROM task_parent_receipts').get().count, 0,
    'a read consumes nothing');
});

test('pending is the first unconsumed event and every receipt consumes exactly one', () => {
  const { store, raw, parent, child, finish, wake, eventSeq, receiptRows } = fixture();
  const owner = parent();
  const firstChild = child(owner, { title: 'first' });
  const secondChild = child(owner, { title: 'second' });
  const firstSeq = finish(firstChild, { summary: 'first done' });
  const secondSeq = finish(secondChild, { summary: 'second done' });

  assert.ok(firstSeq < secondSeq);
  assert.deepEqual(store.parentEvents.pending({ ...owner }), { seq: firstSeq });

  const firstWake = wake(owner, T0);
  assert.equal(firstWake, firstSeq, 'the wake is the FIFO head, not the newest event');
  assert.equal(raw(owner.taskId).workflow_wake_seq, firstSeq);
  assert.equal(store.recordAdmission({
    taskId: owner.taskId, executionId: owner.executionId, submissionId: 'sub-wake-1', workflowWakeSeq: firstSeq, now: T0 + 1,
  }), true);

  assert.deepEqual(store.parentEvents.pending({ ...owner, now: T0 + 1 }), { seq: secondSeq });
  const secondWake = wake(owner, T0 + 2);
  assert.equal(secondWake, secondSeq);
  assert.equal(store.recordAdmission({
    taskId: owner.taskId, executionId: owner.executionId, submissionId: 'sub-wake-2', workflowWakeSeq: secondSeq, now: T0 + 3,
  }), true);
  assert.equal(store.parentEvents.pending({ ...owner, now: T0 + 3 }), undefined);
  assert.equal(receiptRows(firstSeq).length, 1);
  assert.equal(receiptRows(secondSeq).length, 1);
});

test('scope and execution identity mismatches refuse without exposing another parent', () => {
  const { store, parent, child, finish } = fixture();
  const owner = parent();
  const other = parent();
  const seq = finish(child(owner));

  rejects(() => store.parentEvents.pending({ taskId: owner.taskId, scope: 'other-scope', executionId: owner.executionId }),
    /Task not found/);
  rejects(() => store.parentEvents.pending({ taskId: owner.taskId, scope: 'scope', executionId: 'execution-other' }),
    /no longer current/);
  rejects(() => store.parentEvents.read({ taskId: owner.taskId, scope: 'other-scope', seq }), /Task not found/);
  rejects(() => store.parentEvents.read({ ...owner, executionId: 'execution-other', seq }), /no longer current/);
  rejects(() => store.parentEvents.read({ ...other, seq }), /Parent event not found/);
  rejects(() => store.parentEvents.read({ ...owner, seq: 999_999 }), /Parent event not found/);
  assert.deepEqual(store.parentEvents.pending({ ...owner }), { seq });
});

test('the wake admission records the receipt, the submission fence and the cleared wake together', () => {
  const { store, raw, parent, child, finish, wake, receiptRows } = fixture();
  const owner = parent();
  const task = child(owner, { title: 'terminal child' });
  const seq = finish(task, { summary: 'delivered summary' });

  assert.equal(wake(owner), seq);
  const claimed = raw(owner.taskId);
  assert.deepEqual([claimed.status, claimed.admitted_submission_id, claimed.workflow_wake_seq], ['running', null, seq]);
  const noticeBefore = store.db.prepare('SELECT delivered_at FROM task_events WHERE seq=?').get(seq).delivered_at;
  assert.equal(noticeBefore, null);

  assert.equal(store.recordAdmission({
    taskId: owner.taskId, executionId: owner.executionId, submissionId: 'sub-wake', workflowWakeSeq: seq, now: T0 + 1,
  }), true);
  const admitted = raw(owner.taskId);
  assert.deepEqual([admitted.admitted_submission_id, admitted.workflow_wake_seq], ['sub-wake', null]);
  const [receipt] = receiptRows(seq);
  assert.deepEqual(
    [receipt.parent_task_id, receipt.child_task_id, receipt.submission_id, receipt.created_at],
    [owner.taskId, task.taskId, 'sub-wake', new Date(T0 + 1).toISOString()],
  );
  assert.equal(store.db.prepare('SELECT delivered_at FROM task_events WHERE seq=?').get(seq).delivered_at, null,
    'the owner chat notice is never stamped by a parent receipt');
  assert.equal(store.parentEvents.pending({ ...owner }), undefined);
  assert.deepEqual(store.parentEvents.read({ ...owner, seq }), {
    seq, taskId: task.taskId, status: 'done', title: 'terminal child', summary: 'delivered summary',
    review: null, handoff: null,
  });
});

test('a replayed admission writes no second receipt; a different submission or wake is refused', () => {
  const { store, raw, parent, child, finish, wake, receiptRows } = fixture();
  const owner = parent();
  const seq = finish(child(owner));

  wake(owner);
  assert.equal(store.recordAdmission({
    taskId: owner.taskId, executionId: owner.executionId, submissionId: 'sub-wake', workflowWakeSeq: seq, now: T0 + 1,
  }), true);
  // The same admission, replayed after the frozen wake was cleared.
  assert.equal(store.recordAdmission({
    taskId: owner.taskId, executionId: owner.executionId, submissionId: 'sub-wake', workflowWakeSeq: seq, now: T0 + 2,
  }), true);
  assert.equal(receiptRows(seq).length, 1);
  assert.equal(raw(owner.taskId).workflow_wake_seq, null);

  rejects(() => store.recordAdmission({
    taskId: owner.taskId, executionId: owner.executionId, submissionId: 'sub-other', workflowWakeSeq: seq, now: T0 + 3,
  }), /another submission/);
  assert.equal(raw(owner.taskId).admitted_submission_id, 'sub-wake', 'the refusal rolls its fence back');

  // A wake that is not the frozen one cannot be the first acknowledgement.
  const second = fixture();
  const other = second.parent();
  const otherSeq = second.finish(second.child(other));
  second.wake(other);
  second.store.db.prepare('UPDATE task_ledger SET workflow_wake_seq=? WHERE id=?').run(otherSeq + 100, other.taskId);
  rejects(() => second.store.recordAdmission({
    taskId: other.taskId, executionId: other.executionId, submissionId: 'sub-wake', workflowWakeSeq: otherSeq, now: T0 + 1,
  }), /not the wake/);
  assert.equal(second.raw(other.taskId).admitted_submission_id, null);
  assert.equal(second.receiptRows(otherSeq).length, 0);
});

test('a root or another parent\'s terminal never resolves as this parent\'s child event', () => {
  const { store, eventSeq, parent, child, finish } = fixture();
  const owner = parent();
  const seq = finish(child(owner));

  // A root Task's own terminal event is not a child event, even though it lives in the same events table.
  const root = store.create({
    owner: 'owner', agent: 'agent', scope: 'scope', originTurnId: 'turn-root', title: 'root', input: 'root',
    blueprintSnapshot: WORKER, parentSessionId: 'conversation-root', key: 'root-create', now: T0,
  });
  assert.equal(store.claim(T0).id, root.id);
  assert.equal(store.recordAdmission({
    taskId: root.id, executionId: store.task(root.id).execution_id, submissionId: 'sub-root', now: T0,
  }), true);
  const rootExecution = store.task(root.id).execution_id;
  store.acceptFinish({ taskId: root.id, executionId: rootExecution, summary: 'root done', key: 'root-finish', submissionId: 'sub-root', now: T0 });
  store.settle({ taskId: root.id, executionId: rootExecution, outcome: 'done', summary: 'root done', key: 'root-settle', submissionId: 'sub-root', now: T0 });
  const rootSeq = eventSeq(root.id);

  rejects(() => store.parentEvents.read({ ...owner, seq: rootSeq }), /Parent event not found/);
  assert.deepEqual(store.parentEvents.pending({ ...owner }), { seq });

  // A Task whose Pi conversation is not this parent's session cannot be offered, even when it is a terminal Task.
  const stranger = parent();
  const strangerSeq = finish(child(stranger));
  rejects(() => store.parentEvents.read({ ...owner, seq: strangerSeq }), /Parent event not found/);
  assert.deepEqual(store.parentEvents.pending({ ...owner }), { seq });
});
