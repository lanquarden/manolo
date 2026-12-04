import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { conversationOutcomeEventId, openTaskStore } from '../src/task-store.mjs';

// Root Task outcomes at the ledger boundary (design §6). A *root* Task is one the owner asked for directly in a Conversation,
// so its `parent_session_id` is that Conversation's Pi id and no ledger row binds the identifier as a Task session. This
// fixture drives the real store: the terminal row comes from the producers that already write it (`settle`, `cancel`), and
// the storage under test is the read that offers the root to its Conversation and the receipt that records the Pi
// submission which delivered it. Nothing here injects an event, writes a notice or touches `delivered_at`: the owner's own
// chat notice and the notice-claim policy are exactly what they were.

const T0 = 1_700_000_000_000;
const ORCHESTRATOR = { id: 'orchestrator', revision: 'r1', orchestrator: true };

function fixture(db = new DatabaseSync(':memory:')) {
  const store = openTaskStore(db);
  let count = 0;
  const raw = id => store.db.prepare('SELECT * FROM task_ledger WHERE id=?').get(id);
  const eventSeq = id => store.db.prepare(
    "SELECT seq FROM task_events WHERE task_id=? AND kind='outcome' ORDER BY seq DESC LIMIT 1").get(id)?.seq;
  const receiptRows = seq => store.db.prepare('SELECT * FROM task_conversation_receipts WHERE seq=?').all(seq);

  // The owner asked for this Task in a Conversation: `conversation` is that Conversation's own Pi id, never a Task session.
  const root = ({ conversation = 7, title = 'root', scope = 'scope', snapshot, now = T0 } = {}) => {
    const created = store.create({
      owner: 'owner', agent: 'agent', scope, originTurnId: 'turn-root', title, input: 'root input',
      finishRequired: false, parentSessionId: conversation, key: `root-${++count}`, now,
      ...(snapshot && { blueprintSnapshot: snapshot }),
    });
    const claimed = store.claim(now);
    assert.equal(claimed.id, created.id, 'the fixture claims the row it just created');
    const submission = `sub-${created.id}`;
    assert.equal(store.recordAdmission({ taskId: created.id, executionId: claimed.execution_id, submissionId: submission, now }), true);
    return { taskId: created.id, executionId: claimed.execution_id, submission, scope };
  };

  // A Task's own Pi conversation, bound to it once: what a child names as its parent session.
  const bind = (task, now = T0) => {
    const session = `pi-${task.taskId}`;
    assert.equal(store.bindTaskSession({ taskId: task.taskId, executionId: task.executionId, sessionId: session, now }), true);
    return { ...task, session };
  };

  // A Task the parent launched through the fence the ledger verifies, so its `parent_session_id` is a Task's own session.
  const child = (parent, { title = 'child', now = T0 } = {}) => {
    const created = store.create({
      owner: 'owner', agent: 'agent', scope: parent.scope, originTurnId: 'turn-root', title, input: 'child input',
      finishRequired: false, parentSessionId: parent.session, key: `child-${++count}`, now,
      parentExecution: { taskId: parent.taskId, executionId: parent.executionId, submissionId: parent.submission },
    });
    const claimed = store.claim(now);
    assert.equal(claimed.id, created.id, 'the fixture claims the child it just created');
    const submission = `sub-${created.id}`;
    assert.equal(store.recordAdmission({
      taskId: created.id, executionId: claimed.execution_id, submissionId: submission, now,
    }), true);
    return { taskId: created.id, executionId: claimed.execution_id, submission, scope: parent.scope };
  };

  const finish = (task, { outcome = 'done', summary = 'root finished', now = T0 } = {}) => {
    assert.equal(store.settle({
      taskId: task.taskId, executionId: task.executionId, outcome, summary,
      key: `settle-${task.taskId}`, submissionId: task.submission, now,
    }).status, outcome);
    return eventSeq(task.taskId);
  };

  const cancel = (task, now = T0) => {
    assert.equal(store.cancel(task.scope, task.taskId, now).task.status, 'cancelled');
    return eventSeq(task.taskId);
  };

  return { store, raw, eventSeq, receiptRows, root, bind, child, finish, cancel };
}

const rejects = (run, pattern) => assert.throws(run, error => pattern.test(error.message));

test('only a directly delegated root is offered, with its scope, numeric Conversation and terminal outcome', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'manolo-conversation-outcomes-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { store, eventSeq, root, bind, child, finish, cancel } = fixture(new DatabaseSync(join(dir, 'ledger.db')));

  // A row that predates lineage: no parent session at all, so no Conversation asked for it.
  const legacy = root({ title: 'legacy root' });
  store.db.prepare('UPDATE task_ledger SET parent_session_id=NULL WHERE id=?').run(legacy.taskId);
  const legacySeq = finish(legacy);

  // A root whose parent identifier is not a Pi id can never be addressed to a Conversation. It is refused by the read rather
  // than being returned as an unusable head.
  const unaddressable = root({ conversation: 'conversation-1', title: 'unaddressable root' });
  const unaddressableSeq = finish(unaddressable);

  // A child of a root: its parent session is the parent Task's own Pi conversation, which the ledger binds.
  const parent = bind(root({ conversation: 7, title: 'orchestrator root', snapshot: ORCHESTRATOR }));
  const descendant = child(parent, { title: 'child of the orchestrator' });
  const childSeq = finish(descendant, { summary: 'child finished' });

  // The two roots a Conversation did ask for directly, one finished and one stopped.
  const done = root({ conversation: 42, title: 'review the ledger' });
  const doneSeq = finish(done, { summary: 'the ledger was reviewed' });
  const stopped = root({ conversation: 43, title: 'stopped work' });
  const cancelledSeq = cancel(stopped);

  const due = store.dueConversationOutcomes(T0, 8);
  assert.deepEqual(due, [
    {
      seq: doneSeq, sessionId: 'scope', conversationId: 42, eventId: `manolo.task-update:outcome:${doneSeq}`,
      outcome: { taskId: done.taskId, status: 'done', title: 'review the ledger', summary: 'the ledger was reviewed' },
    },
    {
      seq: cancelledSeq, sessionId: 'scope', conversationId: 43, eventId: `manolo.task-update:outcome:${cancelledSeq}`,
      outcome: { taskId: stopped.taskId, status: 'cancelled', title: 'stopped work' },
    },
  ], 'the legacy, unaddressable and descendant outcomes are refused, and the roots behind them are still offered');
  for (const seq of [legacySeq, unaddressableSeq, childSeq]) assert.ok(Number.isSafeInteger(seq), 'each refusal had an outcome to refuse');

  // The read consumes nothing: the receipts are still empty and the owner's notice projection is untouched.
  assert.equal(store.db.prepare('SELECT count(*) AS count FROM task_conversation_receipts').get().count, 0);
  assert.equal(store.db.prepare('SELECT count(*) AS count FROM task_events WHERE delivered_at IS NOT NULL').get().count, 0);

  // The event id is the ledger's own stable identity, and nothing else can be spelled through it.
  assert.equal(conversationOutcomeEventId(doneSeq), `manolo.task-update:outcome:${doneSeq}`);
  assert.throws(() => conversationOutcomeEventId('1'), TypeError);
  assert.throws(() => conversationOutcomeEventId(0), TypeError);

  // An outcome event whose Task is live again is not an update: the candidate is the *current* terminal status.
  store.db.prepare("UPDATE task_ledger SET status='running' WHERE id=?").run(done.taskId);
  assert.deepEqual(store.dueConversationOutcomes(T0, 8).map(item => item.seq), [cancelledSeq]);
  store.db.prepare("UPDATE task_ledger SET status='done' WHERE id=?").run(done.taskId);
  assert.deepEqual(store.dueConversationOutcomes(T0, 8).map(item => item.seq), [doneSeq, cancelledSeq]);

  // The bound is honoured, oldest first.
  assert.equal(store.dueConversationOutcomes(T0, 1).length, 1);
  const seqFor = id => eventSeq(id);
  assert.equal(store.dueConversationOutcomes(T0, 1)[0].seq, Math.min(seqFor(done.taskId), seqFor(stopped.taskId)));
});

test('a receipt exists only for the exact submission that accepted it, replays across a reopen, and refuses a conflict', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'manolo-conversation-receipts-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'ledger.db');
  const first = fixture(new DatabaseSync(path));
  const task = first.root({ conversation: 7, title: 'review the ledger' });
  const seq = first.finish(task, { summary: 'the ledger was reviewed' });
  assert.deepEqual(first.store.dueConversationOutcomes(T0, 8).map(item => item.seq), [seq]);

  // A session, a Conversation and a submission each have to be the ones the row records.
  rejects(() => first.store.recordConversationOutcome({ seq, sessionId: 'other', conversationId: 7, submissionId: 'sub-1', now: T0 }),
    /does not belong to this session/);
  rejects(() => first.store.recordConversationOutcome({ seq, sessionId: 'scope', conversationId: 8, submissionId: 'sub-1', now: T0 }),
    /not owed to this Conversation/);
  rejects(() => first.store.recordConversationOutcome({ seq, sessionId: 'scope', conversationId: 'seven', submissionId: 'sub-1', now: T0 }),
    /not owed to this Conversation/);
  assert.equal(first.receiptRows(seq).length, 0, 'a refused refusal writes nothing');

  const receipt = first.store.recordConversationOutcome({
    seq, sessionId: 'scope', conversationId: 7, submissionId: 'sub-accepted', now: T0,
  });
  assert.deepEqual(receipt, {
    seq, sessionId: 'scope', conversationId: 7, eventId: `manolo.task-update:outcome:${seq}`,
    accepted: true, submissionId: 'sub-accepted',
  });
  assert.deepEqual(first.store.dueConversationOutcomes(T0, 8), [], 'an accepted root is no longer offered');
  assert.deepEqual(first.receiptRows(seq).map(row => [row.scope, row.conversation_id, row.submission_id, row.created_at]),
    [['scope', '7', 'sub-accepted', new Date(T0).toISOString()]]);

  // A replay is answered by its own receipt, and is not a second write.
  assert.equal(first.store.recordConversationOutcome({
    seq, sessionId: 'scope', conversationId: 7, submissionId: 'sub-accepted', now: T0 + 5_000,
  }).replay, true);
  assert.equal(first.receiptRows(seq).length, 1);

  // The receipt survives the store closing, and the event stays consumed after the reopen.
  first.store.db.close();
  const reopened = fixture(new DatabaseSync(path)).store;
  assert.deepEqual(reopened.dueConversationOutcomes(T0, 8), []);
  assert.deepEqual(reopened.recordConversationOutcome({
    seq, sessionId: 'scope', conversationId: 7, submissionId: 'sub-accepted', now: T0 + 60_000,
  }), {
    seq, sessionId: 'scope', conversationId: 7, eventId: `manolo.task-update:outcome:${seq}`,
    accepted: true, replay: true, submissionId: 'sub-accepted',
  });
  rejects(() => reopened.recordConversationOutcome({ seq, sessionId: 'scope', conversationId: 7, submissionId: 'sub-other', now: T0 }),
    /already received/);
  rejects(() => reopened.recordConversationOutcome({ seq, sessionId: 'scope', conversationId: 9, submissionId: 'sub-accepted', now: T0 }),
    /already received/);
  assert.equal(reopened.db.prepare('SELECT count(*) AS count FROM task_conversation_receipts').get().count, 1);
  reopened.db.close();
});

test('a deferral holds one blocked root back without starving the roots behind it', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'manolo-conversation-deferrals-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { store, receiptRows, root, finish } = fixture(new DatabaseSync(join(dir, 'ledger.db')));

  const first = root({ conversation: 7, title: 'first root' });
  const firstSeq = finish(first);
  const second = root({ conversation: 8, title: 'second root' });
  const secondSeq = finish(second);
  assert.deepEqual(store.dueConversationOutcomes(T0, 8).map(item => item.seq), [firstSeq, secondSeq]);

  // The receiver could not accept the first root's update: its Conversation is unavailable. The call names no submission,
  // so no receipt is written - only the backoff that stops this root being offered again immediately.
  const deferred = store.recordConversationOutcome({ seq: firstSeq, sessionId: 'scope', conversationId: 7, now: T0 });
  assert.equal(deferred.accepted, false);
  assert.ok(deferred.nextAt > T0);
  assert.deepEqual(receiptRows(firstSeq).map(row => [row.submission_id, row.attempts, row.next_at]),
    [[null, 1, deferred.nextAt]], 'a deferral is not a receipt');
  assert.deepEqual(store.dueConversationOutcomes(T0, 8).map(item => item.seq), [secondSeq],
    'the blocked root cannot hide the one behind it');

  // A second refusal keeps backing off, still without a receipt.
  const again = store.recordConversationOutcome({ seq: firstSeq, sessionId: 'scope', conversationId: 7, now: T0 + 1_000 });
  assert.deepEqual(receiptRows(firstSeq).map(row => [row.submission_id, row.attempts]), [[null, 2]]);
  assert.ok(again.nextAt > T0 + 1_000);

  // Once the backoff has elapsed the root is offered again, behind the fresh candidates rather than ahead of them.
  const later = Math.max(again.nextAt, deferred.nextAt);
  assert.deepEqual(store.dueConversationOutcomes(later, 8).map(item => item.seq), [secondSeq, firstSeq]);

  // The acceptance completes the same row: one event keeps one receipt for its whole life.
  const accepted = store.recordConversationOutcome({
    seq: firstSeq, sessionId: 'scope', conversationId: 7, submissionId: 'sub-accepted', now: later,
  });
  assert.equal(accepted.accepted, true);
  assert.deepEqual(receiptRows(firstSeq).map(row => [row.submission_id, row.next_at]), [['sub-accepted', 0]]);
  assert.deepEqual(store.dueConversationOutcomes(later, 8).map(item => item.seq), [secondSeq],
    'only the root nothing has accepted is still offered');
});
