import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTaskLedgerHarness } from '../fixtures/task-ledger-harness.mjs';

// The six crash tests of design §4 and §5, one per transition, in the shape §7 requires: **commit, die, restart, assert**.
// They drive `openTaskStore` directly through `fixtures/task-ledger-harness.mjs` - no relay, no worker, no HTTP - so a green
// test here is a claim about what the ledger's own file proves after the process died, not about a value the test kept in
// memory.
//
// S2b changed what each transition *is* without changing what it owes. The relay's `dispatch_pending`/`dispatch_epoch` pair is
// gone: a claim now commits the execution identity and the obligation in one row read by `dueIntents`. The submission fence is
// exact, and it is cleared by the claim and recorded by the admission. The abort ladder's attempt counter is gone: the debt is
// discharged by reason. Each test names the recovery step it performs, because the ordering is the scheduler's
// (`src/task-loop.mjs`) and a harness that chose it would be the thing under test.

const CLAIM_LEASE_MS = 120_000;

// The row a real Task has: a finish is required and the pinned snapshots are recorded. Any test that is *about* the finish
// receipt must use this shape, because a legacy row can reach `done` without one.
const requiresFinish = {
  finishRequired: true,
  blueprint: { id: 'release', revision: 'r7' },
  blueprintSnapshot: { id: 'release', revision: 'r7', repository: { remote: 'https://github.com/acme/repo.git' } },
  profile: { id: 'engineer', model: 'claude' },
};

// T1 - claim to admission. The claim is one transaction: the row is `running` with an execution identity, a lease, and the
// admission it owes. A death before that admission therefore cannot lose the work, and cannot be repaired by minting a second
// execution either: the obligation names the first one and nothing else may claim the row.
test('T1 a claim that died before admission re-drives the same execution and never mints a second', async t => {
  const h = await createTaskLedgerHarness(t);
  const taskId = h.createTask();
  // commit
  const claimed = h.claim();
  assert.deepEqual([claimed.status, claimed.admitted_submission_id, claimed.attempts], ['running', null, 0]);
  const executionId = claimed.execution_id;
  assert.equal(claimed.claim_expires, h.clock.now + CLAIM_LEASE_MS);

  // die
  h.die();

  // restart
  h.restart();

  // The obligation survived: the row is still running, still owes one admission, and still names the execution it minted.
  const owed = h.store.dueIntents(h.clock.now);
  assert.deepEqual(owed.map(row => [row.id, row.execution_id, row.next_at]), [[taskId, executionId, 0]]);

  // Nothing mints a second identity: the scheduler only ever claims `queued`, and this row is not eligible again.
  assert.equal(h.store.claim(h.clock.now), undefined);
  assert.equal(h.row(taskId).execution_id, executionId);

  // The admission the recovering process makes records the identity it actually placed, and the obligation stops being due.
  assert.equal(h.store.recordAdmission({ taskId, executionId, submissionId: 'submission-1', now: h.clock.now }), true);
  assert.deepEqual(h.store.dueIntents(h.clock.now), []);
  assert.equal(h.row(taskId).admitted_submission_id, 'submission-1');

  // A transient refusal is a local backoff on the same obligation, never a new execution.
  const second = await createTaskLedgerHarness(t);
  const secondId = second.createTask();
  const secondClaim = second.claim();
  assert.equal(second.store.deferIntent({ taskId: secondId, executionId: secondClaim.execution_id, ms: 2_000, now: second.clock.now }), true);
  assert.deepEqual(second.store.dueIntents(second.clock.now), [], 'the backoff holds the admission back');
  assert.equal(second.store.dueIntents(second.clock.now + 2_000)[0].execution_id, secondClaim.execution_id);
  assert.equal(second.store.claim(second.clock.now + 2_000), undefined, 'an owed admission is never claimed again');

  // Recovery asked Pi nothing: there is no submission identity in the ledger yet, so there is nothing to ask about.
  assert.deepEqual([...h.pi.calls, ...second.pi.calls], []);
});

// T2 - park to answer. A parked Task is waiting for a person, so the lease must not govern it: an expiry that reclaimed the
// row would fail a Task precisely for being patient. The commit is item open + `waiting` + lease released.
test('T2 a parked Task survives a restart as waiting with its item open and is never reclaimed', async t => {
  const h = await createTaskLedgerHarness(t);
  const taskId = h.createTask();
  const claimed = h.claim();
  h.store.recordAdmission({ taskId, executionId: claimed.execution_id, submissionId: 'submission-1', now: h.clock.now });
  // commit
  const parked = h.store.park({ taskId, executionId: claimed.execution_id, kind: 'question', title: 'which date?', body: 'which date?', key: 'park', now: h.clock.now, submissionId: 'submission-1' });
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
  assert.deepEqual(h.store.dueIntents(h.clock.now), [], 'a parked Task owes no admission');
  assert.deepEqual(h.store.dueLease(h.clock.now), [], 'a parked Task has no live submission');
  assert.deepEqual(h.store.dueAbort(h.clock.now), [], 'a parked Task owes no abort');
  assert.equal(h.store.claim(h.clock.now), undefined, 'a parked Task is not claimable work');
  assert.deepEqual([h.row(taskId).status, h.row(taskId).claim_expires], ['waiting', null]);

  // The answer is still the one transition, and it resumes the execution the park belonged to.
  h.store.respond(h.scope, parked.itemId, 'Tuesday', h.clock.now);
  assert.equal(h.store.claim(h.clock.now).execution_id, claimed.execution_id);
  assert.deepEqual(h.pi.calls, []);
});

// T3 - answer to admission. The answer closes the item and queues the SAME execution for a resume in one transaction, so a
// death after the answer can only re-drive the child that already exists. A second item here would mean a second child.
test('T3 an answered Task restarts onto the same execution and opens no second item', async t => {
  const h = await createTaskLedgerHarness(t);
  const taskId = h.createTask();
  const claimed = h.claim();
  h.store.recordAdmission({ taskId, executionId: claimed.execution_id, submissionId: 'submission-1', now: h.clock.now });
  const parked = h.store.park({
    taskId, executionId: claimed.execution_id, kind: 'question', title: 'which date?', body: 'which date?', key: 'park', now: h.clock.now,
    submissionId: 'submission-1',
  });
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
  // The delivery is recorded by the admission that carried it - the item receipt and the cleared resume slot together.
  assert.equal(h.store.recordAdmission({
    taskId, executionId: claimed.execution_id, submissionId: 'submission-2', itemId: parked.itemId, now: h.clock.now,
  }), true);
  assert.equal(h.items(taskId).length, 1, 'delivering the answer opens nothing');
  assert.notEqual(h.items(taskId)[0].delivered_at, null, 'the answer reached the child');
  assert.equal(h.row(taskId).resume_item_id, null, 'the delivered resume slot is cleared, so no empty resume is scheduled later');

  // A replay of the same answer is the recorded receipt; a different answer is refused rather than added.
  assert.deepEqual(h.store.respond(h.scope, parked.itemId, 'Tuesday', h.clock.now), answered);
  assert.throws(() => h.store.respond(h.scope, parked.itemId, 'Wednesday', h.clock.now), { statusCode: 409 });
  assert.deepEqual(h.pi.calls, []);
});

// T4 - execution to result, the exact fence. The ledger owns the identity of the submission it admitted, and every fenced
// write must name exactly that one (§11 D1). The proof is exhaustive rather than a single refusal: there is no unnamed path
// through the fence, the window an admission opens refuses every kind of report, and a replayed receipt repeats no outward
// effect for a submission this execution never admitted.
test('T4 the exact fence refuses every unnamed and stale report, and the admission window fails closed', async t => {
  const h = await createTaskLedgerHarness(t);
  const taskId = h.createTask();
  const claimed = h.claim();
  const executionId = claimed.execution_id;
  assert.equal(h.row(taskId).admitted_submission_id, null);

  // The window a claim opens: nothing has been admitted, so the fence has no identity to compare against and refuses rather
  // than reading silence as agreement. This is the path that used to accept an unnamed settlement on a first-attempt row.
  assert.throws(() => h.store.settle({
    taskId, executionId, outcome: 'done', summary: 'named during the window', key: 'window-named', submissionId: 'submission-1',
    now: h.clock.now,
  }), { statusCode: 409, message: 'This execution has not admitted a submission yet' });
  assert.throws(() => h.store.settle({
    taskId, executionId, outcome: 'done', summary: 'unnamed during the window', key: 'window-unnamed', now: h.clock.now,
  }), { statusCode: 409, message: 'This execution has not admitted a submission yet' });
  // Neither is it a hole that another kind of write can climb through: a park and a finish are fenced by the same identity.
  assert.throws(() => h.store.park({
    taskId, executionId, kind: 'question', title: 'unnamed park', body: 'unnamed park', key: 'window-park', now: h.clock.now,
  }), { statusCode: 409, message: 'This execution has not admitted a submission yet' });
  assert.throws(() => h.store.acceptFinish({
    taskId, executionId, summary: 'unnamed finish', key: 'window-finish', now: h.clock.now,
  }), { statusCode: 409, message: 'This execution has not admitted a submission yet' });
  assert.equal(h.row(taskId).status, 'running', 'a refused write changes nothing');

  // The identity the admission records is the fence, and it survives the death.
  h.store.recordAdmission({ taskId, executionId, submissionId: 'submission-1', now: h.clock.now });
  h.die();
  h.restart();
  assert.equal(h.row(taskId).admitted_submission_id, 'submission-1');
  assert.throws(() => h.store.settle({
    taskId, executionId, outcome: 'done', summary: 'from another submission', key: 'other-submission', submissionId: 'submission-2',
    now: h.clock.now,
  }), { statusCode: 409, message: 'This settlement does not name the submission this execution admitted' });
  assert.throws(() => h.store.settle({
    taskId, executionId, outcome: 'done', summary: 'unnamed', key: 'unnamed-submission', now: h.clock.now,
  }), { statusCode: 409 }, 'a row with a recorded identity refuses silence, not only a mismatch');
  assert.equal(h.row(taskId).status, 'running');
  assert.deepEqual(h.store.settle({
    taskId, executionId, outcome: 'done', summary: 'the admitted one', key: 'admitted-submission', submissionId: 'submission-1',
    now: h.clock.now,
  }), { status: 'done', submissionId: 'submission-1' });

  // A corrective admission replaces the identity, and the replacement is a window: `beginAdmission` clears the old id before
  // Pi commits and marks the row, so nothing can settle against either submission while the new one is being placed.
  const second = await createTaskLedgerHarness(t);
  const secondId = second.createTask();
  const firstClaim = second.claim();
  second.store.recordAdmission({ taskId: secondId, executionId: firstClaim.execution_id, submissionId: 'submission-1', now: second.clock.now });
  assert.deepEqual(second.store.beginAdmission({ taskId: secondId, executionId: firstClaim.execution_id, now: second.clock.now }), { allowed: true });
  assert.deepEqual([second.row(secondId).admitted_submission_id, second.row(secondId).admission_pending], [null, 1]);
  assert.throws(() => second.store.settle({
    taskId: secondId, executionId: firstClaim.execution_id, outcome: 'done', summary: 'the one being replaced', key: 'replaced',
    submissionId: 'submission-1', now: second.clock.now,
  }), { statusCode: 409, message: 'An admission is in progress for this execution' });
  assert.throws(() => second.store.park({
    taskId: secondId, executionId: firstClaim.execution_id, kind: 'question', title: 'during the window', body: 'during the window', key: 'park-window',
    now: second.clock.now,
  }), { statusCode: 409, message: 'An admission is in progress for this execution' });
  // A death inside the window leaves it open and still failing closed; the re-drive re-opens nothing and records the identity
  // it placed, which is the only thing that closes the window.
  second.die();
  second.restart();
  assert.deepEqual([second.row(secondId).admitted_submission_id, second.row(secondId).admission_pending], [null, 1]);
  assert.deepEqual(second.store.dueIntents(second.clock.now).map(row => row.execution_id), [firstClaim.execution_id],
    'the owed admission is still due, so the crash is recoverable rather than stranded');
  assert.throws(() => second.store.settle({
    taskId: secondId, executionId: firstClaim.execution_id, outcome: 'done', summary: 'unnamed', key: 'still-closed', now: second.clock.now,
  }), { statusCode: 409, message: 'An admission is in progress for this execution' });
  assert.deepEqual(second.store.beginAdmission({ taskId: secondId, executionId: firstClaim.execution_id, now: second.clock.now }), { allowed: true });
  second.store.recordAdmission({ taskId: secondId, executionId: firstClaim.execution_id, submissionId: 'submission-2', now: second.clock.now });
  assert.deepEqual([second.row(secondId).admitted_submission_id, second.row(secondId).admission_pending], ['submission-2', 0]);
  assert.throws(() => second.store.settle({
    taskId: secondId, executionId: firstClaim.execution_id, outcome: 'done', summary: 'a stale submission', key: 'stale',
    submissionId: 'submission-1', now: second.clock.now,
  }), { statusCode: 409 }, 'the submission the admission replaced never settles the new one');
  assert.deepEqual(second.store.settle({
    taskId: secondId, executionId: firstClaim.execution_id, outcome: 'done', summary: 'the new one', key: 'fresh',
    submissionId: 'submission-2', now: second.clock.now,
  }), { status: 'done', submissionId: 'submission-2' });

  // A replayed settle is answered by its own receipt and repeats no outward effect. The identity that produced the receipt
  // is the only one it answers: another submission's replay is refused, so it neither consumes the receipt nor stamps the
  // delivery evidence it carries.
  const third = await createTaskLedgerHarness(t);
  const thirdId = third.createTask();
  const thirdClaim = third.claim();
  third.store.recordAdmission({ taskId: thirdId, executionId: thirdClaim.execution_id, submissionId: 'submission-1', now: third.clock.now });
  const item = third.store.park({
    taskId: thirdId, executionId: thirdClaim.execution_id, kind: 'question', title: 'which?', body: 'which?', key: 'park-replay',
    submissionId: 'submission-1', now: third.clock.now,
  });
  third.store.respond(third.scope, item.itemId, 'Tuesday', third.clock.now);
  third.store.claim(third.clock.now);
  third.store.recordAdmission({ taskId: thirdId, executionId: thirdClaim.execution_id, submissionId: 'submission-2', now: third.clock.now });
  assert.deepEqual(third.store.settle({
    taskId: thirdId, executionId: thirdClaim.execution_id, outcome: 'done', summary: 'settled once', key: 'replay-settle',
    submissionId: 'submission-2', now: third.clock.now,
  }), { status: 'done', submissionId: 'submission-2' });
  // The same operation key, replayed by a submission that never settled this execution: the receipt is not its to answer,
  // and the delivery evidence it carries is not stamped for it.
  assert.throws(() => third.store.settle({
    taskId: thirdId, executionId: thirdClaim.execution_id, outcome: 'done', summary: 'settled once', key: 'replay-settle',
    submissionId: 'submission-9', deliveredItems: [item.itemId], now: third.clock.now,
  }), { statusCode: 409, message: 'This settlement does not name the submission that produced its receipt' });
  assert.equal(third.store.inboxItem(item.itemId).delivered_at, null, 'a stale replay stamps no delivery');
  // The admitted submission's own replay does record evidence it could not send with the first attempt.
  assert.deepEqual(third.store.settle({
    taskId: thirdId, executionId: thirdClaim.execution_id, outcome: 'done', summary: 'settled once', key: 'replay-settle',
    submissionId: 'submission-2', deliveredItems: [item.itemId], now: third.clock.now + 1_000,
  }), { status: 'done', submissionId: 'submission-2' });
  assert.equal(third.store.inboxItem(item.itemId).delivered_at, new Date(third.clock.now + 1_000).toISOString());

  // Pi was asked nothing: the fence is the ledger's own read, and deciding to ask happens in the scheduler.
  assert.deepEqual([...h.pi.calls, ...second.pi.calls, ...third.pi.calls], []);
});

// T5 - result to finish. `finish_accepted_at` is the durable terminal boundary, and the finish receipt is the recovery path:
// a death between acceptance and settlement is repaired from that receipt, never by failing the Task.
//
// Both rows below have the shape a real Task has - a finish is required and the pinned snapshots are recorded - and that is
// what makes the test a proof. A legacy row (`finish_required = 0`, no snapshots) may settle `done` through `legacyBareFinal`
// in `settle`, so the same assertions would pass with the receipt path deleted.
test('T5 an accepted finish survives a death and settles from its receipt instead of failing', async t => {
  const h = await createTaskLedgerHarness(t);
  const taskId = h.createTask(requiresFinish);
  const claimed = h.claim();
  h.store.recordAdmission({ taskId, executionId: claimed.execution_id, submissionId: 'submission-1', now: h.clock.now });
  // commit
  h.store.acceptFinish({ taskId, executionId: claimed.execution_id, summary: 'all green', key: 'finish', now: h.clock.now, submissionId: 'submission-1' });
  assert.equal(h.row(taskId).finish_accepted_at, new Date(h.clock.now).toISOString());

  // die
  h.die();
  h.restart();

  // The settlement that was owed by the child lands after the restart, and it lands only because the receipt is there. It is
  // the same settlement the child would have retried: the ledger answers from the record, never by failing the Task.
  assert.throws(() => h.store.settle({
    taskId, executionId: claimed.execution_id, outcome: 'failed', summary: 'a late failure', key: 'late-failure',
    submissionId: 'submission-1', now: h.clock.now,
  }), { statusCode: 409, message: 'Finish was accepted; this Task cannot be recorded as failed' });
  assert.deepEqual(h.store.settle({
    taskId, executionId: claimed.execution_id, outcome: 'done', summary: 'a retried settle', key: 'settle',
    submissionId: 'submission-1', now: h.clock.now,
  }), { status: 'done', submissionId: 'submission-1' });
  assert.deepEqual([h.row(taskId).status, h.row(taskId).outcome, h.row(taskId).failure], ['done', 'a retried settle', null]);

  // A settlement that is offered before the finish is accepted is refused by the finish rule, not by the legacy path quietly
  // succeeding: with a finish required, `done` can only land through the receipt.
  const second = await createTaskLedgerHarness(t);
  const secondId = second.createTask(requiresFinish);
  const secondClaim = second.claim();
  second.store.recordAdmission({ taskId: secondId, executionId: secondClaim.execution_id, submissionId: 'submission-1', now: second.clock.now });
  assert.throws(() => second.store.settle({
    taskId: secondId, executionId: secondClaim.execution_id, outcome: 'done', summary: 'before any finish', key: 'too-early',
    submissionId: 'submission-1', now: second.clock.now,
  }), { statusCode: 409, message: 'Finish is required before a Task can succeed' });
  assert.equal(second.row(secondId).status, 'running', 'the refused settle changed nothing');
  second.store.acceptFinish({ taskId: secondId, executionId: secondClaim.execution_id, summary: 'also green', key: 'finish', now: second.clock.now, submissionId: 'submission-1' });
  second.die();
  second.restart();
  assert.deepEqual(second.store.settle({
    taskId: secondId, executionId: secondClaim.execution_id, outcome: 'done', summary: 'a retried settle', key: 'settle',
    submissionId: 'submission-1', now: second.clock.now,
  }), { status: 'done', submissionId: 'submission-1' });
  // The receipt is what the row kept across the death, and the restart did not lose it.
  assert.deepEqual(
    [second.row(secondId).status, second.row(secondId).finish_summary, second.row(secondId).outcome],
    ['done', 'also green', 'a retried settle'],
  );

  assert.deepEqual([...h.pi.calls, ...second.pi.calls], []);
});

// T6 - cancel to abort. The tombstone commits first by design, and `abort_pending` is the debt it leaves behind. A restart
// finds the debt due and re-aborts it; a completed abort discharges it, and a second cancel is harmless because the decision
// was already taken and recorded.
//
// The attempt counter is gone: the debt is due for as long as it is recorded and is discharged by reason (§11 D4), so no
// ladder can drop it. This test is the ledger's half of that. What discharges or keeps the debt - which Pi answer counts as
// definitive, and that a probe saying `already_placed` is *not* a discharge - is `abortTask`'s decision and is proved
// against the real one in `test/task-invariants.test.mjs` ("debt: a cancellation owes an abort until it is discharged by
// reason", and "a read error leaves the abort debt owed"). It is not asserted here against the fake, which would only prove
// the fake.
test('T6 a cancelled Task restarts with the abort debt due, and only a discharge pays it', async t => {
  const h = await createTaskLedgerHarness(t);
  const taskId = h.createTask();
  const claimed = h.claim();
  h.store.recordAdmission({ taskId, executionId: claimed.execution_id, submissionId: 'submission-1', now: h.clock.now });

  // commit: the tombstone and the debt in one transaction, before anything is asked of Pi.
  const cancelled = h.store.cancel(h.scope, taskId, h.clock.now);
  assert.deepEqual([cancelled.task.status, cancelled.task.abortPending], ['cancelled', true]);
  assert.equal(h.row(taskId).execution_id, claimed.execution_id, 'the row remembers what has to be aborted');
  assert.equal(h.row(taskId).admitted_submission_id, 'submission-1', 'and which submission that is');
  assert.equal(h.events(taskId).filter(event => event.kind === 'outcome').length, 1, 'the cancellation is a committed fact');
  assert.deepEqual(h.pi.calls, [], 'nothing is asked of Pi before the tombstone is durable');

  // die
  h.die();

  // restart: step 2 of §5, re-abort first, is what this loop stands in for.
  h.restart();
  const owed = h.store.dueAbort(h.clock.now);
  assert.deepEqual(owed.map(row => [row.id, row.execution_id, row.abort_pending]), [[taskId, claimed.execution_id, 1]]);
  // The tombstone is also what keeps the row out of the scheduler: a cancelled Task is never claimable again, however
  // long the restart takes.
  assert.equal(h.store.claim(h.clock.now), undefined, 'a cancelled row is not work');

  // A retry that could not complete the stop is a backoff, never a step towards giving up: the debt stays owed and comes due
  // again on its own horizon, however many times that repeats.
  h.store.retryAbort({ taskId, now: h.clock.now });
  assert.deepEqual(h.store.dueAbort(h.clock.now), [], 'the retry is behind its backoff');
  assert.equal(h.row(taskId).abort_pending, 1);
  h.clock.advance(2_000);
  assert.equal(h.store.dueAbort(h.clock.now).length, 1, 'the debt is due again, and would stay due indefinitely');

  // The abort completes: the debt is discharged with the reason that ended it.
  assert.equal(h.store.dischargeAbort({ taskId, reason: 'aborted', now: h.clock.now }), true);
  assert.deepEqual(h.store.dueAbort(h.clock.now), []);
  assert.deepEqual([h.row(taskId).abort_pending, h.row(taskId).stop_pending, h.row(taskId).abort_reason], [0, 0, 'aborted']);
  assert.notEqual(h.row(taskId).stop_confirmed_at, null);

  // A second cancel is harmless: the decision was taken, and the debt is already paid.
  const again = h.store.cancel(h.scope, taskId, h.clock.now);
  assert.deepEqual([again.task.status, again.task.abortPending], ['cancelled', false]);
});
