import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTaskLedgerHarness } from '../fixtures/task-ledger-harness.mjs';

// The six crash tests of design §4 and §7, one per transition, in the shape §7 requires: **commit, die, restart, assert**.
// They drive `openTaskStore` directly through `fixtures/task-ledger-harness.mjs` - no relay, no worker, no HTTP - so a
// green test here is a claim about what the ledger's own file proves after the process died, not about a value the test
// happened to keep in memory. Each test names the recovery step it performs, because the recovery loop is the caller's
// job today (the relay's `runTasks`) and the pod's job in S2b; keeping the step explicit stops the harness from quietly
// proving a rule the design does not have.
//
// Nothing here is `test.todo`: S2a-1 already landed the columns that make these transitions durable, so every one of the
// six is behaviour today's code actually has. The one piece S2a could not prove is the submission *identity* itself
// (§11 D1a) - the wire carries an admission ordinal, never a submission id - and T4 tests the half that exists: the
// fail-closed refusal, in the window a claim opens.
//
// Read every `h.pi.calls` assertion here as a *guard*, not as evidence. No production code touches `pi` yet: each of these
// tests asserts `[]` because nothing in the store asks the pod anything today, and T6's recorded aborts are the calls the
// test itself made through the fake. They are kept - and must stay - because S2b makes recovery an actual conversation
// (re-abort, reconcile intents, reattach), and these lines are what will fail the moment that conversation asks the wrong
// question or asks it before the tombstone is durable. Until S2b lands, a green `[]` proves only that the store did not
// move; it is not evidence about recovery.

// `CLAIM_LEASE_MS` and `delay(1)` as `task-store.mjs` defines them. They are duplicated rather than exported because a
// test that imported the lease could not notice the lease changing; the assertions below are about the ledger's own
// values being visibly expired, not about a number.
const CLAIM_LEASE_MS = 120_000;
const SECOND_BACKOFF_MS = 2_000;

// The fence's own refusal, message included, from `settle` in `src/task-store.mjs`. A 409 on the same row can also mean an
// expired execution, or - on a row that owes a finish - that no finish was accepted, so matching only `statusCode` lets an
// unrelated conflict satisfy the assertion while a broken fence goes unnoticed. Naming the message keeps every refusal
// below attributable to the fence itself.
const FENCE_REFUSAL = { statusCode: 409, message: 'This settlement does not name the submission this execution admitted' };

// The row a real Task has: a finish is required and the pinned snapshots are recorded. Any test that is *about* the finish
// receipt must use this shape, because a legacy row can reach `done` without one.
const requiresFinish = {
  finishRequired: true,
  blueprint: { id: 'release', revision: 'r7' },
  blueprintSnapshot: { id: 'release', revision: 'r7', repository: { remote: 'https://github.com/acme/repo.git' } },
  profile: { id: 'engineer', model: 'claude' },
};

// T1 - claim to admission. The claim is one transaction: the row is `running` with an execution identity and a durable
// dispatch intent. A death before admission therefore cannot lose the work, and cannot be repaired by minting a second
// execution either: the intent names the first one and nothing else may claim the row.
test('T1 a claim that died before admission re-drives the same execution and never mints a second', async t => {
  const h = await createTaskLedgerHarness(t);
  const taskId = h.createTask();
  // commit
  const claimed = h.claim();
  assert.deepEqual([claimed.status, claimed.dispatch_pending, claimed.admitted_submission_id], ['running', 1, null]);
  const executionId = claimed.execution_id;
  assert.equal(claimed.claim_expires, h.clock.now + CLAIM_LEASE_MS);

  // die
  h.die();

  // restart
  h.restart();

  // The intent survived: the row is still running, still owes its dispatch, and still names the execution it minted.
  const owed = h.store.dueDispatch(h.clock.now);
  assert.deepEqual(owed.map(row => [row.id, row.execution_id, row.dispatch_pending, row.next_at]), [[taskId, executionId, 1, 0]]);

  // Nothing mints a second identity: the scheduler only ever claims `queued`, and this row is not eligible again.
  assert.equal(h.store.claim(h.clock.now), undefined);
  assert.equal(h.row(taskId).execution_id, executionId);

  // A retry of the re-drive keeps the same identity through its backoff instead of starting over.
  assert.equal(h.store.retryDispatch(taskId, executionId, h.clock.now), 'pending');
  assert.deepEqual(h.store.dueDispatch(h.clock.now), []);
  h.clock.advance(SECOND_BACKOFF_MS);
  assert.equal(h.store.dueDispatch(h.clock.now)[0].execution_id, executionId);

  // Recovery asked Pi nothing at all: there is no submission identity in the ledger yet, so there is nothing to ask
  // about and nothing to abort. S2b's reconcile step 3 re-drives on this same recorded identity.
  assert.deepEqual(h.pi.calls, []);
});

// T2 - park to answer. A parked Task is waiting for a person, so the lease must not govern it: an expiry that reclaimed
// the row would fail a Task precisely for being patient. The commit is item open + `waiting` + lease released.
test('T2 a parked Task survives a restart as waiting with its item open and is never reclaimed', async t => {
  const h = await createTaskLedgerHarness(t);
  const taskId = h.createTask();
  const claimed = h.claim();
  // commit
  const parked = h.store.park({ taskId, executionId: claimed.execution_id, kind: 'question', prompt: 'which date?', key: 'park', now: h.clock.now });
  assert.deepEqual([h.row(taskId).status, h.row(taskId).claim_expires], ['waiting', null]);

  // die
  h.die();

  // restart
  h.restart();

  assert.equal(h.row(taskId).status, 'waiting');
  assert.equal(h.row(taskId).execution_id, claimed.execution_id);
  assert.deepEqual(h.items(taskId).map(item => [item.id, item.status]), [[parked.itemId, 'open']]);
  assert.equal(h.store.openItems(h.scope).length, 1, 'the person still sees the question');

  // Far past the lease the claim recorded, and long past any backoff: nothing may take the row over.
  h.clock.advance(30 * CLAIM_LEASE_MS);
  assert.deepEqual(h.store.dueDispatch(h.clock.now), [], 'a parked Task owes no dispatch');
  assert.deepEqual(h.store.dueStop(h.clock.now), [], 'a parked Task owes no abort');
  assert.equal(h.store.claim(h.clock.now), undefined, 'a parked Task is not claimable work');
  assert.deepEqual([h.row(taskId).status, h.row(taskId).claim_expires], ['waiting', null]);

  // The answer is still the one transition, and it resumes the execution the park belonged to.
  h.store.respond(h.scope, parked.itemId, 'Tuesday', h.clock.now);
  assert.equal(h.store.claim(h.clock.now).execution_id, claimed.execution_id);
  assert.deepEqual(h.pi.calls, []);
});

// T3 - answer to admission. The answer closes the item and queues the SAME execution for a resume in one transaction, so
// a death after the answer can only re-drive the child that already exists. A second item here would mean a second child.
test('T3 an answered Task restarts onto the same execution and opens no second item', async t => {
  const h = await createTaskLedgerHarness(t);
  const taskId = h.createTask();
  const claimed = h.claim();
  const parked = h.store.park({ taskId, executionId: claimed.execution_id, kind: 'question', prompt: 'which date?', key: 'park', now: h.clock.now });
  // commit
  const answered = h.store.respond(h.scope, parked.itemId, 'Tuesday', h.clock.now);
  assert.equal(answered.taskStatus, 'queued');
  assert.equal(h.row(taskId).resume_item_id, parked.itemId);

  // die
  h.die();

  // restart
  h.restart();

  // The intent to deliver the answer is durable, and it names the item and the execution.
  assert.deepEqual(
    [h.row(taskId).status, h.row(taskId).execution_kind, h.row(taskId).resume_item_id, h.row(taskId).execution_id],
    ['queued', 'resume', parked.itemId, claimed.execution_id],
  );
  assert.deepEqual(h.items(taskId).map(item => [item.id, item.status, item.response]), [[parked.itemId, 'answered', 'Tuesday']]);

  // Re-driving is a claim of the same execution, never a new child, and it never opens a second item for one answer.
  const resumed = h.claim(h.clock.now);
  assert.equal(resumed.execution_id, claimed.execution_id);
  assert.equal(h.items(taskId).length, 1);
  assert.equal(h.store.resumeDelivered({
    taskId, executionId: claimed.execution_id, itemId: parked.itemId, epoch: resumed.dispatch_epoch, now: h.clock.now,
  }), true);
  assert.equal(h.items(taskId).length, 1, 'delivering the answer opens nothing');
  assert.equal(h.row(taskId).resume_item_id, null, 'the delivered resume slot is cleared, so no empty resume is scheduled later');

  // A replay of the same answer is the recorded receipt; a different answer is refused rather than added.
  assert.deepEqual(h.store.respond(h.scope, parked.itemId, 'Tuesday', h.clock.now), answered);
  assert.throws(() => h.store.respond(h.scope, parked.itemId, 'Wednesday', h.clock.now), { statusCode: 409 });
  assert.deepEqual(h.pi.calls, []);
});

// T4 - execution to result, the fence. §11 D1 makes the fence exact and D1a says the identity cannot be recorded while the
// wire exists, so S2a's job is to make the window safe in advance: a claim clears the column, and the ledger must refuse
// every named settlement while it is NULL instead of reading an absent identity as "no constraint". The recorded side is
// tested too, because a fence that only ever says no is not a fence.
test('T4 the settlement fence refuses a submission the ledger did not admit, and NULL refuses everything', async t => {
  const h = await createTaskLedgerHarness(t);
  const taskId = h.createTask();
  const claimed = h.claim();
  const executionId = claimed.execution_id;
  assert.equal(h.row(taskId).admitted_submission_id, null);

  // The D1a window: a claim has opened it, so the identity of the submission about to be admitted is unknown here and a
  // settlement that names one cannot be attributed to it.
  assert.throws(() => h.store.settle({
    taskId, executionId, outcome: 'done', summary: 'from a submission nobody recorded', key: 'd1a-window', submissionId: 'submission-1',
    now: h.clock.now,
  }), FENCE_REFUSAL);
  assert.equal(h.row(taskId).status, 'running', 'a refused settlement changes nothing');

  // The identity S2b will record: it survives the death, and after the restart it is the fence.
  h.store.db.prepare('UPDATE tasks SET admitted_submission_id=? WHERE id=?').run('submission-1', taskId);
  h.die();
  h.restart();
  assert.equal(h.row(taskId).admitted_submission_id, 'submission-1');
  assert.throws(() => h.store.settle({
    taskId, executionId, outcome: 'done', summary: 'from another submission', key: 'other-submission', submissionId: 'submission-2',
    now: h.clock.now,
  }), FENCE_REFUSAL);
  assert.throws(() => h.store.settle({
    taskId, executionId, outcome: 'done', summary: 'unnamed', key: 'unnamed-submission', now: h.clock.now,
  }), FENCE_REFUSAL, 'a row with a recorded identity refuses silence, not only a mismatch');
  assert.equal(h.row(taskId).status, 'running');
  assert.deepEqual(h.store.settle({
    taskId, executionId, outcome: 'done', summary: 'the admitted one', key: 'admitted-submission', submissionId: 'submission-1',
    now: h.clock.now,
  }), { status: 'done' });

  // And a fresh claim clears the identity before anything is admitted, so the window is fail-closed after a crash too.
  // The realistic way a queued row carries an old identity is a parked Task whose answer requeued it: `respond` does not
  // know about submissions, so only the next claim can close the window.
  const second = await createTaskLedgerHarness(t);
  const secondId = second.createTask();
  const firstClaim = second.claim();
  second.store.db.prepare('UPDATE tasks SET admitted_submission_id=? WHERE id=?').run('submission-1', secondId);
  const secondParked = second.store.park({
    taskId: secondId, executionId: firstClaim.execution_id, kind: 'question', prompt: 'more?', key: 'park', now: second.clock.now,
  });
  second.store.respond(second.scope, secondParked.itemId, 'yes', second.clock.now);
  second.die();
  second.restart();
  assert.equal(second.row(secondId).admitted_submission_id, 'submission-1', 'the queued row still carries the old identity');
  const reclaimed = second.store.claim(second.clock.now);
  assert.equal(reclaimed.execution_id, firstClaim.execution_id, 'a resume keeps the execution, so the fence must not keep the old submission');
  assert.equal(second.row(secondId).admitted_submission_id, null, 'a claim clears the identity it is about to replace');
  assert.throws(() => second.store.settle({
    taskId: secondId, executionId: reclaimed.execution_id, outcome: 'done', summary: 'a stale submission', key: 'stale', submissionId: 'submission-1',
    now: second.clock.now,
  }), FENCE_REFUSAL, 'the submission of the execution the claim replaced never settles the new one');

  // Pi was asked nothing: the fence is the ledger's own read, and deciding to ask happens in S2b.
  assert.deepEqual([...h.pi.calls, ...second.pi.calls], []);
});

// T5 - result to finish. `finish_accepted_at` is the durable terminal boundary, and the finish receipt is the recovery
// path: a death between acceptance and settlement is repaired from that receipt, never by failing the Task.
//
// Both rows here have the shape a real Task has - a finish is required and the pinned snapshots are recorded - and that is
// what makes the test a proof. A legacy row (`finish_required = 0`, no snapshots) may settle `done` through
// `legacyBareFinal` in `settle`, so the same assertions would pass with the receipt path deleted, and the test would be
// proving the legacy fallback instead of the receipt. With a finish required, a `done` settlement can only land because
// `acceptFinish` recorded the acceptance first; delete that call and both halves below fail.
test('T5 an accepted finish survives a death and settles from its receipt instead of failing', async t => {
  const h = await createTaskLedgerHarness(t);
  const taskId = h.createTask(requiresFinish);
  const claimed = h.claim();
  // commit
  h.store.acceptFinish({ taskId, executionId: claimed.execution_id, summary: 'all green', key: 'finish', now: h.clock.now });
  assert.equal(h.row(taskId).finish_accepted_at, new Date(h.clock.now).toISOString());

  // die
  h.die();
  h.restart();

  // The retry of an obligation that was in flight at the crash settles from the receipt. The outcome comes from the
  // record, not from the caller: no summary is passed here at all.
  assert.equal(h.store.retryDispatch(taskId, claimed.execution_id, h.clock.now), 'settled');
  assert.deepEqual([h.row(taskId).status, h.row(taskId).outcome, h.row(taskId).failure], ['done', 'all green', null]);

  // The settlement that was owed also lands after the restart, so a crash in either order ends the same way. It lands
  // only because the receipt is there: an identical settle *before* the finish is accepted is refused, and it is refused
  // by the finish rule rather than by the legacy path quietly succeeding.
  const second = await createTaskLedgerHarness(t);
  const secondId = second.createTask(requiresFinish);
  const secondClaim = second.claim();
  assert.throws(() => second.store.settle({
    taskId: secondId, executionId: secondClaim.execution_id, outcome: 'done', summary: 'before any finish', key: 'too-early',
    now: second.clock.now,
  }), { statusCode: 409, message: 'Finish is required before a Task can succeed' });
  assert.equal(second.row(secondId).status, 'running', 'the refused settle changed nothing');
  second.store.acceptFinish({ taskId: secondId, executionId: secondClaim.execution_id, summary: 'also green', key: 'finish', now: second.clock.now });
  second.die();
  second.restart();
  assert.deepEqual(second.store.settle({
    taskId: secondId, executionId: secondClaim.execution_id, outcome: 'done', summary: 'a retried settle', key: 'settle', now: second.clock.now,
  }), { status: 'done' });
  // The receipt is what the row kept across the death, and the restart did not lose it.
  assert.deepEqual(
    [second.row(secondId).status, second.row(secondId).finish_summary, second.row(secondId).outcome],
    ['done', 'also green', 'a retried settle'],
  );

  assert.deepEqual([...h.pi.calls, ...second.pi.calls], []);
});

// T6 - cancel to abort. The tombstone commits first by design, and `abort_pending` is the debt it leaves behind. A restart
// finds the debt and re-aborts it; a confirmed stop discharges it, and a second cancel is harmless because the decision
// was already taken and recorded.
//
// What this proves is narrower than "the debt outlives the attempt counter". The retry ladder still gates `dueStop` on
// `stop_attempts < MAX_STOP_ATTEMPTS`, so this test advances one backoff and shows the debt is still owed and still due
// after it - it does not show the debt surfacing once the ladder has exhausted; at 60 attempts `dueStop` returns nothing
// while `abort_pending` stays 1. Making the debt visible (and dischargeable) when the ladder gives up, rather than only on
// confirmation, is S2b's job. What is proved here is the part S2a owns: the debt survives a restart and is discharged on
// a confirmed stop.
test('T6 a cancelled Task restarts owing its abort, is re-aborted, and a confirmed stop discharges the debt', async t => {
  const h = await createTaskLedgerHarness(t);
  const taskId = h.createTask();
  const claimed = h.claim();
  h.pi.place('conv', 'submission-1');

  // commit: the tombstone and the debt in one transaction, before anything is asked of Pi.
  const cancelled = h.store.cancel(h.scope, taskId, h.clock.now);
  assert.deepEqual([cancelled.task.status, cancelled.task.abortPending, cancelled.task.stopPending], ['cancelled', true, true]);
  assert.equal(h.row(taskId).execution_id, claimed.execution_id, 'the row remembers what has to be aborted');
  assert.equal(h.events(taskId).filter(event => event.kind === 'outcome').length, 1, 'the cancellation is a committed fact');
  assert.deepEqual(h.pi.calls, [], 'nothing is asked of Pi before the tombstone is durable');

  // die
  h.die();

  // restart: step 2 of §5, re-abort first, is what this loop stands in for.
  h.restart();
  const owed = h.store.dueStop(h.clock.now);
  assert.deepEqual(owed.map(row => [row.id, row.execution_id, row.abort_pending]), [[taskId, claimed.execution_id, 1]]);
  // The tombstone is also what keeps the row out of the scheduler: a cancelled Task is never claimable again, however
  // long the restart takes.
  assert.equal(h.store.claim(h.clock.now), undefined, 'a cancelled row is not work');

  // Pi still holds the submission: the debt stays owed and is not quietly dropped.
  assert.equal(h.pi.abort({ conversationId: 'conv', submissionId: 'submission-1' }), 'already_placed');
  h.store.retryStop(taskId, h.clock.now);
  assert.deepEqual(h.store.dueStop(h.clock.now), [], 'the retry is behind its backoff');
  assert.equal(h.row(taskId).abort_pending, 1);
  h.clock.advance(SECOND_BACKOFF_MS);
  assert.equal(h.store.dueStop(h.clock.now).length, 1, 'the debt is due again after one backoff, and was never in doubt');

  // A confirmed abort discharges it.
  h.pi.answer('submission-1', 'aborted');
  assert.equal(h.pi.abort({ conversationId: 'conv', submissionId: 'submission-1' }), 'aborted');
  assert.equal(h.store.ackStop(taskId, h.clock.now), true);
  assert.deepEqual([h.row(taskId).stop_pending, h.row(taskId).abort_pending], [0, 0]);
  assert.deepEqual(h.store.dueStop(h.clock.now), []);

  // A second cancel is harmless: the decision stands, the discharged debt does not come back, and no third abort is owed.
  const again = h.store.cancel(h.scope, taskId, h.clock.now);
  assert.deepEqual([again.task.status, again.task.abortPending, again.task.stopPending], ['cancelled', false, false]);
  assert.deepEqual([h.row(taskId).stop_pending, h.row(taskId).abort_pending], [0, 0]);
  assert.deepEqual(h.store.dueStop(h.clock.now), []);
  assert.deepEqual(h.pi.asked('abort').map(call => call.answer), ['already_placed', 'aborted']);
});
