import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createTaskPod } from '../fixtures/task-pod-harness.mjs';
import { openTurnStore } from '../src/turn-store.mjs';
import { attachNotices, selectNotices, stampCarried } from '../src/task-notices.mjs';

// The invariants of design §7, proved without the wire. Each one used to be provable only through the relay - a
// `delivered_at` the relay's injector stamped, a 409 the relay answered, a 404 from the wire - and each one now has a local
// proof against the pod's own ledger and the real task module. `fixtures/task-pod-harness.mjs` is the driver: a fake clock,
// a real ledger death and restart, and a Pi fake that records every admission it granted.
//
// The recovery cases at the end are driven through `pod.start()`, the loop's own startup order, rather than by calling the
// function under test: the recovery *order* is the protocol (design §5), so a test that names one step would prove the step
// and not the protocol. The obligations the relay's retry ladders used to carry - the claim lease, the reclaim decision, the
// abort debt - each have their own case because each answers a different question (may this settle, may this run again, is
// the stop still owed) and the design gives each its own rule (§4 T4, T6, §11 D4, D5).

const CLAIM_LEASE_MS = 120_000;

const insertEvent = (pod, taskId, text, at = '2023-11-14T22:13:20.000Z') => {
  pod.store.db.prepare(`INSERT INTO task_events(task_id,scope,kind,text,created_at) VALUES(?,?,'inbox',?,?)`)
    .run(taskId, pod.scope, text, at);
  return pod.store.db.prepare('SELECT seq FROM task_events ORDER BY seq DESC LIMIT 1').get().seq;
};

// 1. Notice once-only delivery, and selection serialised through the durable claim. The authority is `turn_notices`,
// written with the turn; the ledger's stamp is a projection of it; the claim is what stops two admissions of one
// conversation selecting the same sequence before either commits.
test('invariant 1: a Task notice is claimed by one turn, reaches exactly that turn, and is never selected twice', async t => {
  const pod = await createTaskPod(t);
  const turns = openTurnStore(pod.path);
  t.after(() => turns.db.close());
  const taskId = pod.createTask({ title: 'noticed' });
  assert.deepEqual(pod.events(taskId), [], 'a fresh Task has no notice of its own yet');
  const first = insertEvent(pod, taskId, 'first');
  const second = insertEvent(pod, taskId, 'second', '2023-11-14T22:13:21.000Z');
  const turnKey = turns.key({ owner: 'owner', agent: 'agent', id: 'turn-1' });

  // Turn 1 is offered both and claims both.
  const offered1 = selectNotices(pod.store, { beforeAdmission: true, workSessions: true, sessionId: pod.scope, turn: turnKey });
  assert.deepEqual(offered1.map(note => note.text), ['first', 'second']);
  // A second admission of the same conversation cannot select them: the claim is the durable receipt that serialises
  // selection, so the same sequence cannot reach two turns.
  assert.deepEqual(selectNotices(pod.store, { beforeAdmission: true, workSessions: true, sessionId: pod.scope, turn: 'other-turn' }), []);
  // A retry of the *same* turn re-offers exactly the frozen set, which is what makes a re-driven admission idempotent.
  assert.deepEqual(
    selectNotices(pod.store, { beforeAdmission: true, workSessions: true, sessionId: pod.scope, turn: turnKey }).map(note => note.seq),
    offered1.map(note => note.seq),
  );
  const body1 = attachNotices({ sessionId: pod.scope, text: 'hi' }, offered1);
  assert.deepEqual(body1.noticeIds, [first, second]);
  turns.admit({ owner: 'owner', agent: 'agent', clientId: 'turn-1', piTurn: 'turn-1', text: 'hi', notices: body1.noticeIds });
  assert.equal(stampCarried({
    ledger: pod.store, turns, owner: 'owner', agent: 'agent', clientId: 'turn-1', submissionId: 'submission-a', turn: turnKey,
  }), 2);
  assert.deepEqual(pod.store.noticeClaims(), [], 'the stamp releases the claim it paid for');

  // Turn 2 - a later admission of the same conversation - is offered nothing.
  assert.deepEqual(selectNotices(pod.store, { beforeAdmission: true, workSessions: true, sessionId: pod.scope, turn: 'later-turn' }), []);
  // A replay repeats nothing: the stamp is one-way and idempotent.
  assert.deepEqual(pod.store.pendingNotices(pod.scope), []);
  assert.equal(pod.store.stampNotices({ seqs: offered1.map(note => note.seq), submissionId: 'submission-b', turnId: 'turn-2' }), 0);
  // And the projection names the submission that carried each notice, not the conversation.
  const stamped = pod.store.db.prepare('SELECT seq, submission_id, turn_id FROM task_events ORDER BY seq').all();
  assert.deepEqual(stamped.map(row => row.submission_id), ['submission-a', 'submission-a']);
  assert.deepEqual(stamped.map(row => row.turn_id), ['turn-1', 'turn-1']);

  // A conversation with no admitted turn carries nothing: the delivered ones stay delivered even to another session.
  assert.deepEqual(selectNotices(pod.store, { beforeAdmission: true, workSessions: true, sessionId: 'other-scope', turn: 'x' }), []);
  // A turn that is not a work-session turn, and an admission that cannot name its turn, are offered nothing at all.
  insertEvent(pod, taskId, 'third', '2023-11-14T22:13:22.000Z');
  assert.deepEqual(selectNotices(pod.store, { beforeAdmission: true, workSessions: false, sessionId: pod.scope, turn: 'y' }), []);
  assert.deepEqual(selectNotices(pod.store, { beforeAdmission: true, workSessions: true, sessionId: pod.scope }), []);
  assert.equal(pod.store.pendingNotices(pod.scope).length, 1, 'a non-work-session turn consumes nothing');
  assert.deepEqual(pod.store.noticeClaims(), [], 'and it claims nothing');
});

// 2. Notices are bound to the submission, not to the conversation. The authority keys them by the turn the admission
// created, so a replayed admission of the *same* turn carries nothing new, and a different submission cannot consume
// another's notice.
test('invariant 2: a replayed admission stamps none of the notices it offers again', async t => {
  const pod = await createTaskPod(t);
  const turns = openTurnStore(pod.path);
  t.after(() => turns.db.close());
  const taskId = pod.createTask({ title: 'bound' });
  const only = insertEvent(pod, taskId, 'only');
  const turnKey = turns.key({ owner: 'owner', agent: 'agent', id: 'turn-1' });
  const offered = selectNotices(pod.store, { beforeAdmission: true, workSessions: true, sessionId: pod.scope, turn: turnKey });
  assert.equal(offered.length, 1);

  // The first admission creates the turn and stamps the notice for its submission.
  turns.admit({ owner: 'owner', agent: 'agent', clientId: 'turn-1', piTurn: 'turn-1', text: 'hi', notices: offered.map(n => n.seq) });
  assert.equal(stampCarried({
    ledger: pod.store, turns, owner: 'owner', agent: 'agent', clientId: 'turn-1', submissionId: 'submission-a', turn: turnKey,
  }), 1);

  // A replay of that same turn (Pi already held the submission) reports the same notices from the authority but stamps
  // nothing, because the projection already holds them and a notice is stamped only once.
  assert.deepEqual(turns.notices({ owner: 'owner', agent: 'agent', id: 'turn-1' }), [only]);
  assert.equal(stampCarried({
    ledger: pod.store, turns, owner: 'owner', agent: 'agent', clientId: 'turn-1', submissionId: 'submission-a', turn: turnKey,
  }), 0);

  // A different submission's admission cannot consume this notice: there is nothing left undelivered to select.
  assert.deepEqual(selectNotices(pod.store, { beforeAdmission: true, workSessions: true, sessionId: pod.scope, turn: 'turn-2-key' }), []);
  turns.admit({ owner: 'owner', agent: 'agent', clientId: 'turn-2', piTurn: 'turn-2', text: 'again', notices: [] });
  assert.equal(stampCarried({
    ledger: pod.store, turns, owner: 'owner', agent: 'agent', clientId: 'turn-2', submissionId: 'submission-b', turn: 'turn-2-key',
  }), 0);
  assert.equal(pod.store.db.prepare('SELECT count(*) AS n FROM task_events WHERE submission_id=?').get('submission-b').n, 0);
});

// 3. Delivery is never fabricated and never lost. A settle that carries no receipt records nothing; a settle that carries the
// child's own receipt records exactly that item. The delivery and the outcome never collapse into one fact.
test('invariant 3: a settlement records delivery from the child receipt and from nothing else', async t => {
  const pod = await createTaskPod(t);

  // A Task whose child parked and whose owner answered: the item is `answered`, not `delivered`.
  const taskId = pod.createTask({ title: 'delivery' });
  const claimed = pod.claim();
  const executionId = claimed.execution_id;
  await pod.dispatch(claimed);
  const item = pod.store.park({ taskId, executionId, kind: 'question', title: 'which?', body: 'which?', key: 'park-1', now: pod.clock.now, submissionId: 'submission-1' });
  pod.store.respond(pod.scope, item.itemId, 'Tuesday', pod.clock.now);
  assert.equal(pod.store.inboxItem(item.itemId).delivered_at, null);
  assert.equal(pod.store.inboxItem(item.itemId).status, 'answered');

  // The resume admission is a delivery, and it is the only thing that writes one: the receipt is the item the pod handed to
  // the child, not the fact that the Task moved.
  const resumed = pod.store.claim(pod.clock.now);
  assert.equal(resumed.execution_kind, 'resume');
  assert.equal(pod.store.inboxItem(item.itemId).delivered_at, null, 'a claim is not a delivery');
  pod.store.recordAdmission({ taskId, executionId, submissionId: 'submission-2', itemId: item.itemId, now: pod.clock.now });
  assert.equal(pod.store.inboxItem(item.itemId).delivered_at, new Date(pod.clock.now).toISOString());

  // A settlement that names no delivered item fabricates nothing, even while the answer it was owed is queued: a child
  // that finishes without ever consuming its park still owes nobody a delivery.
  const other = pod.createTask({ title: 'no fabrication' });
  const otherClaim = pod.claim();
  const otherExecution = otherClaim.execution_id;
  await pod.dispatch(otherClaim);
  const park = pod.store.park({ taskId: other, executionId: otherExecution, kind: 'report', title: 'review', body: 'review', key: 'park-2', now: pod.clock.now, submissionId: pod.row(other).admitted_submission_id });
  pod.store.respond(pod.scope, park.itemId, 'looks good', pod.clock.now);
  const queued = pod.store.claim(pod.clock.now);
  assert.deepEqual([queued.execution_kind, pod.row(other).status], ['resume', 'running']);
  pod.store.recordAdmission({ taskId: other, executionId: otherExecution, submissionId: 'submission-resumed', now: pod.clock.now });
  const settled = pod.store.settle({
    taskId: other, executionId: otherExecution, outcome: 'done', summary: 'bare final', key: 'settle-1',
    submissionId: 'submission-resumed', now: pod.clock.now,
  });
  assert.equal(settled.status, 'done');
  assert.equal(pod.store.inboxItem(park.itemId).delivered_at, null, 'a settle that carries no receipt fabricates nothing');

  // The settle that carries the child's receipt records exactly that item, and only that one. This is the second, idempotent
  // path: the ledger admitted the continuation before the answer was handed over, and the child's own receipt is the proof
  // that arrives with the outcome.
  const third = pod.createTask({ title: 'carried' });
  const thirdClaim = pod.claim();
  const thirdExecution = thirdClaim.execution_id;
  await pod.dispatch(thirdClaim);
  const carried = pod.store.park({ taskId: third, executionId: thirdExecution, kind: 'question', title: 'q', body: 'q', key: 'park-3', now: pod.clock.now, submissionId: pod.row(third).admitted_submission_id });
  pod.store.respond(pod.scope, carried.itemId, 'yes', pod.clock.now);
  const thirdResumed = pod.store.claim(pod.clock.now);
  assert.equal(thirdResumed.execution_id, thirdExecution);
  pod.store.recordAdmission({ taskId: third, executionId: thirdExecution, submissionId: 'submission-4', now: pod.clock.now });
  assert.equal(pod.store.inboxItem(carried.itemId).delivered_at, null, 'the admission alone still records nothing');
  pod.store.settle({
    taskId: third, executionId: thirdExecution, outcome: 'done', summary: 'carried', key: 'settle-2',
    submissionId: 'submission-4', deliveredItems: [carried.itemId], now: pod.clock.now + 1_000,
  });
  assert.equal(pod.store.inboxItem(carried.itemId).delivered_at, new Date(pod.clock.now + 1_000).toISOString());
  assert.equal(pod.store.inboxItem(park.itemId).delivered_at, null, 'no other item is touched');
});

// 4. A cancelled Task refuses a late admission, at the admission entry; and 5. a cancelled row is never claimed again. The
// tombstone is the ledger's own fact and is the first thing an admission reads, so an execution Pi still describes as
// running cannot admit behind a stop - which is the case Pi's own document cannot answer.
test('invariant 4 and 5: a cancelled Task is never claimed, and refuses an admission even while Pi says it is running', async t => {
  const pod = await createTaskPod(t);
  const taskId = pod.createTask({ title: 'cancelled' });
  const claimed = pod.claim();
  const executionId = claimed.execution_id;
  await pod.dispatch(claimed);
  assert.equal(pod.pi.admissions.length, 1);
  const cancelled = pod.store.cancel(pod.scope, taskId, pod.clock.now);
  assert.deepEqual([cancelled.task.status, cancelled.task.abortPending], ['cancelled', true]);
  // The durable record still describes a running execution: only the ledger knows about the stop, which is exactly why the
  // admission may not ask Pi.
  assert.equal(pod.document(taskId).state, 'running');

  // The claim side: nothing about the row is claimable or due again, however long the clock runs.
  pod.clock.advance(30 * CLAIM_LEASE_MS);
  assert.equal(pod.store.claim(pod.clock.now), undefined);
  assert.deepEqual(pod.store.dueIntents(pod.clock.now), [], 'a cancelled row owes no admission');
  assert.deepEqual(pod.store.dueLease(pod.clock.now), [], 'and no lease asks Pi about it');

  // The admission entry: the same ledger read that authorises an admission refuses this one, and it opens no window.
  assert.deepEqual(pod.store.admissionTarget({ taskId, executionId }), { allowed: false, reason: 'cancelled' });
  assert.deepEqual(pod.store.beginAdmission({ taskId, executionId, now: pod.clock.now }), { allowed: false, reason: 'cancelled' });
  assert.equal(pod.row(taskId).admission_pending, 0, 'a refused admission opens no window');
  assert.equal(pod.row(taskId).admitted_submission_id, 'submission-1', 'and clears no identity');

  // A stale dispatch is therefore refused before anything is admitted, and the abort debt it did not earn is not paid by the
  // refusal: the stop is still owed.
  const before = pod.pi.admissions.length;
  const outcome = await pod.dispatch({ ...pod.row(taskId) });
  assert.equal(outcome.outcome, 'cancelled');
  assert.equal(pod.pi.admissions.length, before, 'no submission is admitted behind a stop');
  assert.equal(pod.row(taskId).status, 'cancelled');
  assert.equal(pod.row(taskId).abort_pending, 1, 'a refused admission does not pay the abort debt');

  // The race itself, at the admission entry: the row was still running when this dispatch was authorised, and the tombstone
  // commits before the admission opens its window. The same read that opens the window is the one that refuses, so nothing
  // is admitted and Pi is never asked.
  const race = pod.createTask({ title: 'racing cancel' });
  const raceClaim = pod.claim();
  // The state a crash leaves: an execution record with no submission admitted yet, which is the path that would admit a
  // first submission under this identity.
  pod.docs.set(`manolo.task-execution:${race}`, {
    taskId: race, executionId: raceClaim.execution_id, conversationId: 'conversation-race', state: 'running',
  });
  pod.pi.addConversation('conversation-race');
  const admissions = pod.pi.admissions.length;
  const begin = pod.store.beginAdmission;
  pod.store.beginAdmission = args => {
    pod.store.cancel(pod.scope, race, pod.clock.now);
    return begin.call(pod.store, args);
  };
  try {
    assert.equal((await pod.dispatch({ ...pod.row(race) })).outcome, 'cancelled');
  } finally {
    pod.store.beginAdmission = begin;
  }
  assert.equal(pod.pi.admissions.length, admissions, 'the admission the tombstone beat is never made');
  assert.deepEqual([pod.row(race).status, pod.row(race).abort_pending], ['cancelled', 1]);
});

// 6. Progress history is read back through the pod's own views, which is the half of the old web test that had no local proof.
test('invariant 6: progress notes are readable from the detail and the list', async t => {
  const pod = await createTaskPod(t);
  const taskId = pod.createTask({ title: 'progress' });
  const claimed = pod.claim();
  pod.store.recordAdmission({ taskId, executionId: claimed.execution_id, submissionId: 'submission-1', now: pod.clock.now });
  pod.store.progress({ taskId, executionId: claimed.execution_id, note: 'first', key: 'p-1', submissionId: 'submission-1', now: pod.clock.now });
  pod.store.progress({ taskId, executionId: claimed.execution_id, note: 'second', key: 'p-2', submissionId: 'submission-1', now: pod.clock.now + 1 });
  const detail = pod.store.get(pod.scope, taskId);
  assert.deepEqual(detail.progress.map(note => note.note), ['second', 'first']);
  assert.equal(pod.store.list(pod.scope)[0].progress, 'second');
  assert.equal(pod.store.active(pod.scope)[0].progress, 'second');
});

// 6b. A progress note is a fenced write like every other one (design §11 D15). It names the submission it reports for, so
// an unnamed note cannot write, and its lease renewal cannot be used to keep an admission alive: by the time the renewal
// runs, the admission the note names is already recorded, never in flight.
test('progress: an unnamed note cannot write or renew while an admission is in flight', async t => {
  const pod = await createTaskPod(t);
  const taskId = pod.createTask({ title: 'progress fence' });
  const claimed = pod.claim();
  pod.store.recordAdmission({ taskId, executionId: claimed.execution_id, submissionId: 'submission-1', now: pod.clock.now });
  const leased = pod.store.task(taskId).claim_expires;
  // The admission window: the old identity is cleared, and the identity this admission will place is not recorded yet.
  assert.deepEqual(pod.store.beginAdmission({ taskId, executionId: claimed.execution_id, now: pod.clock.now }), { allowed: true });
  assert.deepEqual([pod.row(taskId).admitted_submission_id, pod.row(taskId).admission_pending], [null, 1]);
  // The reproduction: an unnamed note is refused, and so is one naming the submission being replaced. Neither writes a row
  // and neither moves the lease, so nothing keeps an admission that Pi may never have placed alive.
  assert.throws(
    () => pod.store.progress({ taskId, executionId: claimed.execution_id, note: 'anonymous', key: 'p-anon', now: pod.clock.now + 1_000 }),
    { statusCode: 409, message: 'An admission is in progress for this execution' },
  );
  assert.throws(
    () => pod.store.progress({
      taskId, executionId: claimed.execution_id, note: 'the replaced one', key: 'p-old', submissionId: 'submission-1',
      now: pod.clock.now + 1_000,
    }),
    { statusCode: 409, message: 'An admission is in progress for this execution' },
  );
  assert.equal(pod.store.task(taskId).claim_expires, leased, 'a refused note renews no lease');
  assert.deepEqual(pod.detail(taskId).progress, [], 'and it records nothing');
  // The admission that lands closes the window. Only its own submission may report, and its note renews the lease.
  assert.equal(pod.store.recordAdmission({ taskId, executionId: claimed.execution_id, submissionId: 'submission-2', now: pod.clock.now + 2_000 }), true);
  assert.deepEqual(pod.store.progress({
    taskId, executionId: claimed.execution_id, note: 'mine', key: 'p-mine', submissionId: 'submission-2', now: pod.clock.now + 3_000,
  }), { ok: true });
  assert.equal(pod.store.task(taskId).claim_expires, pod.clock.now + 3_000 + CLAIM_LEASE_MS);
  assert.deepEqual(pod.detail(taskId).progress.map(note => note.note), ['mine']);
  assert.throws(
    () => pod.store.progress({
      taskId, executionId: claimed.execution_id, note: 'not mine', key: 'p-other', submissionId: 'submission-1',
      now: pod.clock.now + 4_000,
    }),
    { statusCode: 409, message: 'This settlement does not name the submission this execution admitted' },
  );
  assert.deepEqual(pod.detail(taskId).progress.map(note => note.note), ['mine'], 'and the refused note wrote nothing either');
});

// 7. The accepted finish is the durable boundary: a death between acceptance and settlement is repaired from the receipt,
// never by failing the Task. This is the same proof T5 makes at the store; here it runs through the scheduler's own pass.
test('invariant 7: an accepted finish settles done from its receipt after a ledger restart', async t => {
  const pod = await createTaskPod(t);
  const taskId = pod.createTask({ finishRequired: true });
  const claimed = pod.claim();
  const executionId = claimed.execution_id;
  await pod.dispatch(claimed);
  pod.store.acceptFinish({ taskId, executionId, summary: 'all green', key: 'finish', now: pod.clock.now, submissionId: pod.row(taskId).admitted_submission_id });
  pod.die();
  pod.restart();
  // The child finished while the ledger was down. Its own result is what the reattach pass reads, and the settlement comes
  // from the ledger's receipt: nothing re-runs, and nothing is recorded as failed.
  pod.pi.settle('submission-1');
  pod.clock.advance(CLAIM_LEASE_MS + 1);
  const reclaim = await pod.reattach(pod.store.dueLease(pod.clock.now)[0]);
  assert.equal(reclaim.outcome, 'settled', 'Pi answered that the submission settled, so it is attached, not re-run');
  await new Promise(resolve => setImmediate(resolve));
  const row = pod.row(taskId);
  assert.deepEqual([row.status, row.outcome], ['done', 'all green']);
});

// 7b. A replayed settle is answered by its own receipt, never by the row it produced. The row is terminal and may since have
// recorded another identity; the receipt names the submission that settled, so a replay for anything else is refused - with
// the same NULL and in-flight refusals a fresh write makes - and stamps none of the evidence it carries.
test('settle replay: answered by its own receipt, refusing silence, an admission in flight, or another submission', async t => {
  const pod = await createTaskPod(t);
  const taskId = pod.createTask({ title: 'replayed settle' });
  const first = pod.claim();
  pod.store.recordAdmission({ taskId, executionId: first.execution_id, submissionId: 'submission-1', now: pod.clock.now });
  const parked = pod.store.park({
    taskId, executionId: first.execution_id, kind: 'question', title: 'Which?', body: 'Which?', key: 'i-1', submissionId: 'submission-1',
    now: pod.clock.now,
  });
  pod.store.respond(pod.scope, parked.itemId, 'That one', pod.clock.now);
  pod.clock.advance(1_000);
  pod.claim();
  pod.store.recordAdmission({ taskId, executionId: first.execution_id, submissionId: 'submission-2', now: pod.clock.now });
  const settle = args => pod.store.settle({
    taskId, executionId: first.execution_id, outcome: 'done', summary: 'done', key: 'settle-replay', now: pod.clock.now, ...args,
  });
  assert.deepEqual(settle({ submissionId: 'submission-2' }), { status: 'done', submissionId: 'submission-2' });
  assert.equal(pod.store.inboxItem(parked.itemId).delivered_at, null, 'the first attempt carried no evidence');

  // The row the settle produced is terminal and still names submission-2. A replay is answered by the receipt, so a
  // settlement that names another identity is refused even though the row would have accepted it.
  pod.store.db.prepare('UPDATE task_ledger SET admitted_submission_id=? WHERE id=?').run('submission-9', taskId);
  assert.throws(() => settle({ submissionId: 'submission-9', deliveredItems: [parked.itemId] }), {
    statusCode: 409, message: 'This settlement does not name the submission that produced its receipt',
  });
  assert.equal(pod.store.inboxItem(parked.itemId).delivered_at, null, 'and the evidence it carried is not stamped');
  // Silence is refused like a fresh write's, and so is a replay that arrives while an admission is in flight.
  assert.throws(() => settle({}), {
    statusCode: 409, message: 'This settlement does not name the submission that produced its receipt',
  });
  pod.store.db.prepare('UPDATE task_ledger SET admission_pending=1 WHERE id=?').run(taskId);
  assert.throws(() => settle({ submissionId: 'submission-2' }), {
    statusCode: 409, message: 'An admission is in progress for this execution',
  });
  pod.store.db.prepare('UPDATE task_ledger SET admission_pending=0 WHERE id=?').run(taskId);
  // The identity that produced the receipt is answered with the recorded receipt itself, and the evidence it now carries
  // is stamped for that identity.
  assert.deepEqual(settle({ submissionId: 'submission-2', deliveredItems: [parked.itemId] }), { status: 'done', submissionId: 'submission-2' });
  assert.equal(pod.store.inboxItem(parked.itemId).delivered_at, new Date(pod.clock.now).toISOString());
});

// 8. A lost execution is a stated failure and is never replaced by a fresh child. Two losses are distinct: the submission
// Pi no longer holds, and the execution record this pod no longer holds. Neither may mint a second child.
test('invariant 8: a lost submission fails with its reason and starts no replacement child', async t => {
  const pod = await createTaskPod(t);
  const taskId = pod.createTask({ title: 'lost' });
  const claimed = pod.claim();
  const executionId = claimed.execution_id;
  await pod.dispatch(claimed);
  assert.equal(pod.pi.admissions.length, 1);
  // Pi no longer holds the submission: the record is genuinely gone.
  pod.pi.submissions.delete('submission-1');
  pod.clock.advance(CLAIM_LEASE_MS + 1);
  const reclaim = await pod.reattach(pod.store.dueLease(pod.clock.now)[0]);
  assert.equal(reclaim.outcome, 'lost');
  const row = pod.row(taskId);
  assert.equal(row.status, 'failed');
  assert.match(row.failure, /no longer available/);
  assert.equal(pod.pi.admissions.length, 1, 'no replacement child is admitted');
  assert.equal(row.execution_id, executionId, 'the identity is kept, not rotated');
  // Nothing else is owed for a failed Task.
  assert.deepEqual(pod.store.dueIntents(pod.clock.now), []);
  assert.deepEqual(pod.store.dueLease(pod.clock.now), []);
});

// The other loss: an answered Task whose *execution record* is gone. The answer was queued for a child this pod can no longer
// name, so recovering by starting a fresh conversation would abandon the answer and leave it undelivered. For a resume, the
// recorded identity is the only thing that may be reattached - so its absence is a stated failure, and the owner's answer
// stays on the item.
test('invariant 8b: an answered Task whose execution record is gone fails instead of starting a second conversation', async t => {
  const pod = await createTaskPod(t);
  const taskId = pod.createTask({ title: 'answered, then lost' });
  const claimed = pod.claim();
  const executionId = claimed.execution_id;
  await pod.dispatch(claimed);
  const parked = pod.store.park({
    taskId, executionId, kind: 'question', title: 'which date?', body: 'which date?', key: 'park-lost', now: pod.clock.now,
    submissionId: pod.row(taskId).admitted_submission_id,
  });
  pod.store.respond(pod.scope, parked.itemId, 'Tuesday', pod.clock.now);
  const conversations = pod.pi.conversations.size;
  const admissions = pod.pi.admissions.length;
  // The execution record is gone; Pi holds no child this answer can be delivered to.
  pod.docs.delete(`manolo.task-execution:${taskId}`);
  pod.die();
  pod.restart();

  // Startup, in the loop's own order: the answer's claim is still queued, so the tick claims it and the resume is found
  // impossible.
  await pod.start();
  const row = pod.row(taskId);
  assert.equal(row.status, 'failed');
  assert.match(row.failure, /no longer available/);
  assert.equal(pod.store.inboxItem(parked.itemId).status, 'answered', 'the owner’s answer is kept, not discarded');
  assert.equal(pod.store.inboxItem(parked.itemId).response, 'Tuesday');
  assert.equal(pod.pi.conversations.size, conversations, 'no second conversation is minted for a lost execution');
  assert.equal(pod.pi.admissions.length, admissions, 'and no second submission is admitted');
});

test('startup restores every live watch without withdrawing queued work or renewing a fresh lease', async t => {
  const pod = await createTaskPod(t);
  const rows = [];
  for (let i = 0; i < 10; i++) {
    const id = pod.createTask();
    await pod.dispatch(pod.claim());
    rows.push(pod.row(id));
  }
  await new Promise(resolve => setImmediate(resolve));
  // Simulate process loss: no waiter survives, but Pi still holds each submission.
  for (const submission of pod.pi.submissions.values()) {
    submission.waiters = [];
    submission.state = 'queued';
  }
  pod.restart();
  pod.clock.advance(500);
  await pod.start();
  await new Promise(resolve => setImmediate(resolve));
  for (const row of rows) {
    const submission = pod.pi.submissions.get(row.admitted_submission_id);
    assert.equal(submission.waiters.length, 1, 'one new watcher even beyond the first batch');
    assert.equal(pod.row(row.id).claim_expires, row.claim_expires);
    pod.pi.settle(submission.id);
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(pod.pi.aborts, []);
  assert.equal(pod.pi.admissions.length, rows.length);
  for (const row of rows) assert.equal(pod.row(row.id).status, 'done');
  assert.deepEqual(pod.errors, []);
});

test('restart retries failed Pi reads before lease expiry, never a new admission or a stale watch', async t => {
  const pod = await createTaskPod(t);
  const id = pod.createTask();
  await pod.dispatch(pod.claim());
  await new Promise(resolve => setImmediate(resolve));
  const row = pod.row(id);
  const admitted = row.admitted_submission_id;
  pod.pi.submissions.get(admitted).waiters = [];
  pod.restart();
  let snapshots = 0;
  pod.controls.snapshotError = (kind, key) => kind === 'manolo.task-execution' && key === id && ++snapshots === 1;
  let opens = 0;
  pod.controls.submissionError = key => key === admitted && ++opens === 1;
  await pod.start();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(snapshots, 1);
  assert.equal(opens, 0, 'no hot retry on the immediate tick');
  pod.clock.advance(1000);
  await pod.loop.tick();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(opens, 1, 'a transient snapshot error must leave another watch due');
  assert.equal(pod.row(id).claim_expires, row.claim_expires);
  assert.equal(pod.row(id).status, 'running');
  pod.pi.settle(admitted);
  pod.clock.advance(1000);
  await pod.loop.tick();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(opens, 2);
  assert.equal(pod.row(id).status, 'done');
  assert.equal(pod.row(id).admitted_submission_id, admitted);
  assert.equal(pod.pi.admissions.length, 1);
  assert.deepEqual(pod.pi.aborts, []);
  assert.deepEqual(pod.errors, []);
});

test('a replaced admission drops a pending watch retry before another Pi read', async t => {
  const pod = await createTaskPod(t);
  const id = pod.createTask();
  const { execution_id: executionId } = pod.claim();
  let opens = 0;
  pod.controls.submissionError = () => { opens++; return true; };
  await pod.dispatch(pod.row(id));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(opens, 1);
  assert.equal(pod.store.recordAdmission({ taskId: id, executionId, submissionId: 'new', now: pod.clock.now }), true);
  pod.clock.advance(1000);
  await pod.loop.tick();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(opens, 1);
  assert.equal(pod.row(id).admitted_submission_id, 'new');
});

test('restart refuses a settled result from a different conversation even for the same submission ID', async t => {
  const pod = await createTaskPod(t);
  const id = pod.createTask();
  await pod.dispatch(pod.claim());
  await new Promise(resolve => setImmediate(resolve));
  const row = pod.row(id);
  const submission = pod.pi.submissions.get(row.admitted_submission_id);
  submission.waiters = [];
  submission.conversationId = 'another-session';
  pod.pi.settle(submission.id);
  pod.restart();
  await pod.start();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(pod.row(id).status, 'running');
  pod.clock.advance(CLAIM_LEASE_MS + 1);
  assert.equal((await pod.reattach()).outcome, 'retry');
  assert.equal(pod.row(id).claim_expires, row.claim_expires);
  assert.deepEqual(pod.pi.aborts, []);
});

test('lease recovery confirms missing Pi records without replacing the lost execution', async t => {
  const pod = await createTaskPod(t);
  const id = pod.createTask();
  await pod.dispatch(pod.claim());
  await new Promise(resolve => setImmediate(resolve));
  pod.docs.delete(`manolo.task-execution:${id}`);
  pod.pi.submissions.delete(pod.row(id).admitted_submission_id);
  pod.clock.advance(CLAIM_LEASE_MS + 1);
  assert.equal((await pod.reattach()).outcome, 'lost');
  assert.equal(pod.row(id).failure_code, 'worker_lost');
  assert.equal(pod.pi.admissions.length, 1);
});

test('lease recovery cannot adopt, probe or promote another Task, execution, session or submission', async t => {
  const pod = await createTaskPod(t);
  const id = pod.createTask();
  await pod.dispatch(pod.claim());
  const original = { ...pod.document(id) };
  pod.pi.place('other', original.conversationId);
  pod.clock.advance(CLAIM_LEASE_MS + 1);
  const [expired] = pod.store.dueLease(pod.clock.now);
  for (const change of [
    { submissionId: 'other' },
    { taskId: 'another-task' },
    { executionId: 'another-execution', state: 'blocked' },
    { conversationId: 'another-session' },
  ]) {
    Object.assign(pod.document(id), original, change);
    assert.equal((await pod.reattach(expired)).outcome, 'retry', JSON.stringify(change));
    assert.deepEqual(pod.row(id), expired);
  }
  assert.deepEqual(pod.pi.aborts, []);
  assert.equal(pod.pi.admissions.length, 1);
});

test('a lease read superseded while opening the Pi handle cannot withdraw the old queued input', async t => {
  const pod = await createTaskPod(t);
  const id = pod.createTask();
  await pod.dispatch(pod.claim());
  await new Promise(resolve => setImmediate(resolve));
  pod.clock.advance(CLAIM_LEASE_MS + 1);
  const [expired] = pod.store.dueLease(pod.clock.now);
  const original = pod.harness.submission;
  pod.harness.submission = async (key, ctx) => {
    const handle = await original(key, ctx);
    pod.pi.submissions.get(key).state = 'queued';
    pod.store.recordAdmission({ taskId: id, executionId: expired.execution_id, submissionId: 'new', now: pod.clock.now });
    return handle;
  };
  assert.equal((await pod.reattach(expired)).outcome, 'retry');
  assert.deepEqual(pod.pi.aborts, []);
  assert.equal(pod.row(id).admitted_submission_id, 'new');
});

for (const state of ['placed', 'queued']) {
  test(`lease recovery rechecks Pi after a slow status read of a ${state} submission`, async t => {
    const pod = await createTaskPod(t);
    const id = pod.createTask();
    await pod.dispatch(pod.claim());
    await new Promise(resolve => setImmediate(resolve));
    const before = pod.row(id);
    pod.pi.submissions.get(before.admitted_submission_id).state = state;
    const open = pod.harness.submission;
    pod.harness.submission = async (...args) => {
      const handle = await open(...args);
      const status = handle.status;
      handle.status = async () => {
        const result = await status();
        pod.document(id).submissionId = 'superseded';
        return result;
      };
      return handle;
    };
    pod.clock.advance(CLAIM_LEASE_MS + 1);
    assert.equal((await pod.reattach()).outcome, 'retry');
    assert.deepEqual(pod.pi.aborts, []);
    assert.deepEqual(pod.row(id), before);
  });
}

for (const fault of ['unavailable', 'foreign']) {
  test(`watcher checks the post-workspace execution fence when Pi is ${fault}`, async t => {
    const pod = await createTaskPod(t);
    const id = pod.createTask();
    await pod.dispatch(pod.claim());
    await new Promise(resolve => setImmediate(resolve));
    const key = pod.row(id).admitted_submission_id;
    pod.pi.submissions.get(key).waiters = [];
    pod.pi.settle(key);
    pod.restart();
    let reads = 0;
    pod.controls.snapshotError = (kind, taskId) => {
      // Attach, read after wait, then fence the asynchronous workspace check.
      if (kind === 'manolo.task-execution' && taskId === id && ++reads === 3) {
        if (fault === 'unavailable') return true;
        pod.document(id).conversationId = 'different';
      }
      return false;
    };
    await pod.start();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reads, 3);
    assert.equal(pod.row(id).status, 'running');
    pod.clock.advance(1000);
    await pod.loop.tick();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(pod.row(id).status, fault === 'unavailable' ? 'done' : 'running');
    assert.equal(pod.pi.admissions.length, 1);
  });
}

test('restart after a confirmed withdrawal reopens only that admission once', async t => {
  const pod = await createTaskPod(t);
  const id = pod.createTask();
  await pod.dispatch(pod.claim());
  await new Promise(resolve => setImmediate(resolve));
  const row = pod.row(id);
  pod.pi.submissions.get(row.admitted_submission_id).state = 'queued';
  pod.clock.advance(CLAIM_LEASE_MS + 1);
  pod.store.reclaimResubmit = () => { throw new Error('cut before ledger withdrawal'); };
  await assert.rejects(pod.reattach(), /cut before ledger withdrawal/);
  assert.equal(pod.document(id).withdrawnSubmissionId, row.admitted_submission_id);
  assert.equal(pod.document(id).submissionId, undefined);
  assert.equal(pod.row(id).admitted_submission_id, row.admitted_submission_id);
  pod.restart();
  await pod.start();
  pod.clock.advance(2000);
  await pod.loop.tick();
  assert.equal(pod.row(id).execution_id, row.execution_id);
  assert.equal(pod.row(id).admitted_submission_id, 'submission-2');
  assert.equal(pod.document(id).withdrawnSubmissionId, undefined);
  assert.equal(pod.pi.aborts.length, 1);
  assert.equal(pod.pi.admissions.length, 2);
});

// The claim lease: it answers "may this settle", never "did this die" (design §11 D5). An expired lease asks Pi, and Pi's
// `already_placed` renews the horizon for the live submission without admitting anything.
test('lease: an expired lease asks Pi, and a live submission is renewed without a second admission', async t => {
  const pod = await createTaskPod(t);
  const taskId = pod.createTask({ title: 'lease' });
  const claimed = pod.claim();
  await pod.dispatch(claimed);
  assert.equal(pod.row(taskId).admitted_submission_id, 'submission-1');
  const firstExpiry = pod.row(taskId).claim_expires;
  assert.equal(firstExpiry, pod.clock.now + CLAIM_LEASE_MS);

  // A slow execution is not a dead one: the lease expires, the tick asks, Pi still owns it, and the horizon moves.
  pod.clock.advance(CLAIM_LEASE_MS + 1);
  assert.equal(pod.store.dueLease(pod.clock.now).length, 1);
  const reattached = await pod.reattach(pod.store.dueLease(pod.clock.now)[0]);
  assert.equal(reattached.outcome, 'attached');
  assert.deepEqual(pod.pi.aborts.map(call => call.submissionId), ['submission-1'], 'the lease is resolved by asking Pi');
  assert.equal(pod.row(taskId).claim_expires, pod.clock.now + CLAIM_LEASE_MS);
  assert.equal(pod.row(taskId).admitted_submission_id, 'submission-1', 'the identity is unchanged');
  assert.equal(pod.pi.admissions.length, 1, 'nothing was re-admitted');
  assert.deepEqual(pod.store.dueIntents(pod.clock.now), []);

  // A settled submission is reattached too - the watcher settles it from its own result, never by re-running it.
  pod.pi.settle('submission-1');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(pod.row(taskId).status, 'done');
});

// The reclaim: only Pi's `aborted` answer may re-submit, and the new submission is a restart requestId. Everything else -
// `already_placed`, `settled`, or no record at all - is handled without minting a second run under the first requestId.
test('reclaim: only an aborted submission is re-submitted, under a restart requestId', async t => {
  const pod = await createTaskPod(t);
  const taskId = pod.createTask({ title: 'reclaim' });
  const claimed = pod.claim();
  const executionId = claimed.execution_id;
  await pod.dispatch(claimed);
  const firstRequest = pod.pi.admissions[0].requestId;
  assert.equal(firstRequest, `task-${taskId}-${executionId}`);

  // Pi reports that the submission was withdrawn before it was ever placed. That is the one answer that permits a retry.
  pod.pi.submissions.get('submission-1').state = 'queued';
  pod.clock.advance(CLAIM_LEASE_MS + 1);
  const reclaim = await pod.reattach(pod.store.dueLease(pod.clock.now)[0]);
  assert.equal(reclaim.outcome, 'resubmit');
  const row = pod.row(taskId);
  assert.deepEqual([row.status, row.attempts, row.admitted_submission_id], ['running', 1, null]);
  assert.equal(row.claim_expires, null, 'a withdrawn submission holds no lease');
  assert.deepEqual(pod.store.dueIntents(pod.clock.now), [], 'the retry sits behind its own backoff');

  pod.clock.advance(2_000);
  await pod.dispatch(pod.store.dueIntents(pod.clock.now)[0]);
  assert.equal(pod.pi.admissions.length, 2);
  assert.equal(pod.pi.admissions[1].requestId, `task-${taskId}-${executionId}-restart-1`);
  assert.notEqual(pod.pi.admissions[1].requestId, firstRequest);
  assert.equal(pod.row(taskId).admitted_submission_id, 'submission-2');
  // A named settlement from the submission that never ran is refused from the instant the fence was cleared.
  assert.throws(() => pod.store.settle({
    taskId, executionId, outcome: 'failed', summary: 'from the withdrawn one', key: 'settle-withdrawn',
    submissionId: 'submission-1', now: pod.clock.now,
  }), { statusCode: 409 });
});

// The abort debt's decision, against the real `abortTask`: it is discharged by reason, never by an attempt counter, never by
// a caught error, and never by a probe answer that is not a stop.
test('debt: a cancellation owes an abort until it is discharged by reason', async t => {
  const pod = await createTaskPod(t);
  const taskId = pod.createTask({ title: 'debt' });
  const claimed = pod.claim();
  await pod.dispatch(claimed);
  const cancelled = pod.store.cancel(pod.scope, taskId, pod.clock.now);
  assert.deepEqual([cancelled.task.abortPending, pod.pi.aborts.length], [true, 0]);
  assert.deepEqual(pod.store.dueAbort(pod.clock.now).map(row => row.id), [taskId]);

  // The probe says Pi still holds the submission, and the conversation's stop fails: `already_placed` is not a discharge, so
  // the debt stays owed and is retried behind a local backoff.
  const conversation = pod.pi.conversations.get('conversation-1');
  const realAbort = conversation.abort;
  conversation.abort = async () => { throw new Error('injected stop failure'); };
  const failed = await pod.abort(pod.store.task(taskId));
  assert.equal(failed.outcome, 'retry');
  assert.equal(pod.pi.aborts.at(-1).submissionId, 'submission-1', 'the recorded submission is what is probed');
  pod.store.retryAbort({ taskId, now: pod.clock.now });
  assert.equal(pod.row(taskId).abort_pending, 1, 'an unmet debt is never silently dropped');
  assert.deepEqual(pod.store.dueAbort(pod.clock.now), [], 'the retry is behind its backoff');
  pod.clock.advance(2_000);
  assert.equal(pod.store.dueAbort(pod.clock.now).length, 1);

  // The retry succeeds: the debt is discharged with the reason Pi effectively gave.
  conversation.abort = realAbort;
  const done = await pod.abort(pod.store.task(taskId));
  assert.deepEqual(done, { outcome: 'discharged', reason: 'aborted' });
  pod.store.dischargeAbort({ taskId, reason: done.reason, now: pod.clock.now });
  const row = pod.row(taskId);
  assert.deepEqual([row.abort_pending, row.abort_reason], [0, 'aborted']);
  assert.deepEqual(pod.store.dueAbort(pod.clock.now), []);

  // A conversation this harness does not hold is the definitive answer: it is discharged, not retried forever.
  const unmatched = pod.createTask({ title: 'never admitted' });
  pod.store.cancel(pod.scope, unmatched, pod.clock.now);
  pod.store.db.prepare('UPDATE task_ledger SET execution_id=? WHERE id=?').run('f'.repeat(32), unmatched);
  const moot = await pod.abort(pod.store.task(unmatched));
  assert.deepEqual([moot.outcome, moot.reason], ['discharged', 'never_admitted']);
});

// A read that errored is not a record that is gone. The debt is discharged only by a definitive answer, so both reads on the
// abort path have to tell the two apart - otherwise a transient harness failure records a stop that never happened.
test('debt: a read error leaves the abort debt owed and discharges nothing', async t => {
  const pod = await createTaskPod(t);
  const taskId = pod.createTask({ title: 'read error' });
  const claimed = pod.claim();
  await pod.dispatch(claimed);
  pod.store.cancel(pod.scope, taskId, pod.clock.now);
  assert.equal(pod.row(taskId).abort_pending, 1);

  // The execution record cannot be read inside the tombstone mutation.
  pod.controls.documentError = kind => kind === 'manolo.task-execution';
  assert.deepEqual(await pod.abort(pod.store.task(taskId)), { outcome: 'retry' });
  assert.deepEqual([pod.row(taskId).abort_pending, pod.row(taskId).abort_reason, pod.row(taskId).stop_confirmed_at], [1, null, null]);

  // The submission cannot be read: the conversation is still not aborted behind a debt recorded as paid.
  pod.controls.documentError = () => false;
  pod.controls.submissionError = () => true;
  assert.deepEqual(await pod.abort(pod.store.task(taskId)), { outcome: 'retry' });
  assert.equal(pod.row(taskId).abort_pending, 1);
  assert.equal(pod.pi.conversations.get('conversation-1').aborted, 0, 'nothing was recorded as stopped');

  // And with both reads healthy the same debt is paid, so the retries above were the only reason it was still owed.
  pod.controls.submissionError = () => false;
  assert.deepEqual(await pod.abort(pod.store.task(taskId)), { outcome: 'discharged', reason: 'aborted' });
});

test('a missing old submission cannot fail a replacement of the same execution', async t => {
  const pod = await createTaskPod(t);
  const taskId = pod.createTask();
  const { execution_id: executionId } = pod.claim();
  await pod.dispatch(pod.row(taskId));
  pod.clock.advance(CLAIM_LEASE_MS + 1);
  const [expired] = pod.store.dueLease(pod.clock.now);
  const original = pod.harness.submission;
  pod.harness.submission = async (id, ctx) => {
    if (id !== expired.admitted_submission_id) return original(id, ctx);
    // The ledger changes after the reclaim captured the old identity but before its absence is reported by Pi.
    pod.pi.place('replacement', pod.document(taskId).conversationId);
    pod.document(taskId).submissionId = 'replacement';
    assert.equal(pod.store.recordAdmission({ taskId, executionId, submissionId: 'replacement', now: pod.clock.now }), true);
    return undefined;
  };
  assert.equal((await pod.reattach(expired)).outcome, 'retry');
  assert.deepEqual([pod.row(taskId).status, pod.row(taskId).admitted_submission_id], ['running', 'replacement']);
});

// The same rule on the reclaim path: a submission read that threw is not a lost execution, so it must not fail the Task.
test('reclaim: a submission read error is retried, never read as a lost execution', async t => {
  const pod = await createTaskPod(t);
  const taskId = pod.createTask({ title: 'read error reclaim' });
  const claimed = pod.claim();
  await pod.dispatch(claimed);
  pod.clock.advance(CLAIM_LEASE_MS + 1);
  pod.controls.submissionError = id => id === 'submission-1';
  const reclaim = await pod.reattach(pod.store.dueLease(pod.clock.now)[0]);
  assert.equal(reclaim.outcome, 'retry');
  assert.deepEqual([pod.row(taskId).status, pod.row(taskId).failure], ['running', null]);
  pod.controls.submissionError = () => false;
  pod.pi.settle('submission-1');
  const again = await pod.reattach(pod.store.dueLease(pod.clock.now)[0]);
  assert.equal(again.outcome, 'settled', 'the same execution is still live once its record can be read');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(pod.row(taskId).status, 'done');
});

// A settlement is retried only for a lock. A refusal from the ledger is a decision: retrying it would re-send an answer the
// fence already rejected, which is what the deleted wire case "a refused versioned settlement is never retried without its
// admission" was the only proof of.
test('settle: a refusal from the ledger is not retried, and only a lock is', async t => {
  const drain = async () => { for (let i = 0; i < 8; i += 1) await new Promise(resolve => setImmediate(resolve)); };

  const refused = await createTaskPod(t);
  const taskId = refused.createTask({ title: 'refusal is a decision' });
  const claimed = refused.claim();
  await refused.dispatch(claimed);
  let calls = 0;
  refused.store.settle = () => {
    calls += 1;
    throw Object.assign(new Error('This settlement does not name the submission this execution admitted'), { statusCode: 409 });
  };
  refused.pi.settle('submission-1');
  await drain();
  assert.equal(calls, 1, 'a 409 is a decision, not a transient: it is not retried');
  assert.equal(refused.row(taskId).status, 'running', 'and the row is left for the lease pass to read again');

  // A lock is the one transient this loop retries, and it stops at its own small bound rather than looping forever.
  const locked = await createTaskPod(t);
  const lockedId = locked.createTask({ title: 'a lock is a transient' });
  const lockedClaim = locked.claim();
  await locked.dispatch(lockedClaim);
  let attempts = 0;
  locked.store.settle = () => {
    attempts += 1;
    throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
  };
  locked.pi.settle('submission-1');
  await drain();
  // The retry backoff is a real, short timer (50 ms then 250 ms), so this waits it out rather than pretending a lock
  // resolves in the same tick.
  await new Promise(resolve => setTimeout(resolve, 600));
  assert.ok(attempts >= 2, `a lock is retried (${attempts} attempts)`);
  assert.ok(attempts <= 3, `a lock is retried a bounded number of times (${attempts} attempts)`);
  assert.equal(locked.row(lockedId).status, 'running', 'and a settlement that never landed leaves the row for recovery');
});

// A block promoted in Pi but never stamped on the ledger row is repaired by startup. Left alone it is a row that stays
// `running` with a submission that has ended and no intent to continue it (design §8).
test('recovery: a promoted block with no ledger stamp is re-opened by startup and continued', async t => {
  const pod = await createTaskPod(t);
  const taskId = pod.createTask({ title: 'promoted block' });
  const claimed = pod.claim();
  await pod.dispatch(claimed);
  // Pi's record holds the promoted block; the ledger was never told.
  Object.assign(pod.document(taskId), { state: 'blocked', blockedReason: 'The Task worktree is missing.' });
  delete pod.document(taskId).blockIntent;
  pod.die();
  pod.restart();
  pod.clock.advance(CLAIM_LEASE_MS + 1);

  await pod.start();
  const row = pod.row(taskId);
  assert.equal(row.status, 'running');
  assert.equal(row.blocked_reason, 'The Task worktree is missing.', 'the block the owner should read is on the ledger row');
  assert.deepEqual([row.admitted_submission_id, row.admission_withdrawn], [null, 1], 'the ended submission holds no fence');
  assert.deepEqual(pod.store.dueIntents(pod.clock.now), [], 'the continuation sits behind its own backoff');

  // The continuation re-drives the same execution once the backoff expires - never a new conversation.
  pod.clock.advance(120_000);
  const due = pod.store.dueIntents(pod.clock.now)[0];
  assert.equal(due.execution_id, claimed.execution_id);
  assert.equal((await pod.dispatch(due)).outcome, 'continued');
  const after = pod.row(taskId);
  assert.equal(after.admitted_submission_id, 'submission-2');
  assert.equal(after.blocked_reason, null);
  assert.equal(pod.pi.conversations.size, 1, 'the continuation runs in the execution’s own conversation');
});

// The notice claim across the gap design §6 leaves open: Pi admits the turn, the process dies before the turn row commits.
// The claim is the durable receipt that names the notices the turn Pi holds was prompted with, so the repair stamps them
// for that submission instead of the next turn delivering them a second time. A claim whose turn was never admitted is
// released once it cannot still be in flight, so a notice is never stranded.
test('notices: a claim survives the crash between Pi admitting the turn and the turn row, and is repaired', async t => {
  const pod = await createTaskPod(t);
  const taskId = pod.createTask({ title: 'claimed' });
  const first = insertEvent(pod, taskId, 'carried by the turn Pi holds');
  const offered = selectNotices(pod.store, { beforeAdmission: true, workSessions: true, sessionId: pod.scope, turn: 'turn-1-key' });
  assert.deepEqual(offered.map(note => note.seq), [first]);
  // die before the turn row and its stamps exist
  pod.die();
  pod.restart();
  assert.deepEqual(pod.store.noticeClaimsFor('turn-1-key'), [first], 'the claim survived the death');
  assert.deepEqual(selectNotices(pod.store, { beforeAdmission: true, workSessions: true, sessionId: pod.scope, turn: 'turn-2-key' }), [],
    'and no other turn may select it while the claim stands');

  // Pi holds the turn: the repair finds the submission from Pi's own record and stamps the projection for that turn.
  pod.docs.set('manolo.turns:turn-1-key', { submissionId: 'submission-carried' });
  assert.equal(await pod.loop.repairNotices(), 1);
  const stamped = pod.store.db.prepare('SELECT delivered_at, turn_id, submission_id FROM task_events WHERE seq=?').get(first);
  assert.notEqual(stamped.delivered_at, null);
  assert.deepEqual([stamped.turn_id, stamped.submission_id], ['turn-1-key', 'submission-carried']);
  assert.deepEqual(pod.store.noticeClaims(), []);
  assert.deepEqual(selectNotices(pod.store, { beforeAdmission: true, workSessions: true, sessionId: pod.scope, turn: 'turn-2-key' }), [],
    'the next turn is not offered a notice that already reached one');

  // A claim whose turn Pi does not hold was never admitted. It is kept while it could still be in flight, and released once it
  // cannot be, so the notice is offered again rather than lost.
  const second = insertEvent(pod, taskId, 'never admitted', '2023-11-14T22:13:30.000Z');
  assert.deepEqual(selectNotices(pod.store, {
    beforeAdmission: true, workSessions: true, sessionId: pod.scope, turn: 'turn-3-key', now: pod.clock.now,
  }).map(note => note.seq), [second]);
  assert.equal(await pod.loop.repairNotices(), 0);
  assert.deepEqual(pod.store.noticeClaimsFor('turn-3-key'), [second], 'a young claim is not released under an in-flight admission');
  assert.deepEqual(selectNotices(pod.store, { beforeAdmission: true, workSessions: true, sessionId: pod.scope, turn: 'turn-4-key' }), []);
  pod.clock.advance(11 * 60_000);
  assert.equal(await pod.loop.repairNotices(), 0);
  assert.deepEqual(pod.store.noticeClaimsFor('turn-3-key'), [], 'a claim that can no longer be met is released');
  assert.deepEqual(
    selectNotices(pod.store, { beforeAdmission: true, workSessions: true, sessionId: pod.scope, turn: 'turn-4-key' }).map(note => note.seq),
    [second],
    'and the notice is owed to the conversation again',
  );
});

test('migrated notice claims repair an admitted turn and re-offer only the expired unadmitted claim', async t => {
  const pod = await createTaskPod(t);
  const taskId = pod.createTask();
  const carried = insertEvent(pod, taskId, 'carried before the upgrade');
  const abandoned = insertEvent(pod, taskId, 'never admitted before the upgrade');
  const clientId = 'held-before-upgrade';
  const scope = { owner: 'owner', agent: 'agent' };
  const turns = openTurnStore(pod.path);
  t.after(() => turns.db.close());
  const held = turns.key({ ...scope, id: clientId });
  const absent = turns.key({ ...scope, id: 'absent-before-upgrade' });
  turns.admit({ ...scope, clientId, text: 'hi', now: pod.clock.now });
  pod.die();

  // Restore the old claim schema. The turn row maps the derived key to Pi's ID, but there is no notice authority row.
  const old = new DatabaseSync(pod.path);
  try {
    old.exec('ALTER TABLE task_notice_claims DROP COLUMN before_admission; ALTER TABLE task_notice_claims DROP COLUMN pi_turn');
    const insert = old.prepare('INSERT INTO task_notice_claims(seq,turn,created_at) VALUES(?,?,?)');
    const at = new Date(pod.clock.now).toISOString();
    insert.run(carried, held, at);
    insert.run(abandoned, absent, at);
  } finally { old.close(); }
  pod.docs.set(`manolo.turns:${clientId}`, { submissionId: 4242 });
  pod.restart();
  pod.clock.advance(11 * 60_000);
  assert.equal(await pod.loop.repairNotices(), 1, 'the migrated claim is repairable, not expirable');
  const stamped = pod.store.db.prepare('SELECT submission_id, turn_id FROM task_events WHERE seq=?').get(carried);
  assert.deepEqual([stamped.submission_id, stamped.turn_id], ['4242', held]);
  assert.deepEqual(pod.store.noticeClaims(), []);
  assert.deepEqual(selectNotices(pod.store, {
    sessionId: pod.scope, workSessions: true, turn: 'after-upgrade', beforeAdmission: true, now: pod.clock.now,
  }).map(note => note.seq), [abandoned]);
});

test('startup stops on a Pi read error during legacy notice classification', async t => {
  const pod = await createTaskPod(t);
  const taskId = pod.createTask();
  const seq = insertEvent(pod, taskId, 'carried before restart');
  const turn = 'held-on-restart';
  pod.store.db.prepare('INSERT INTO task_notice_claims(seq,turn,created_at,before_admission) VALUES(?,?,?,-1)')
    .run(seq, turn, new Date(pod.clock.now).toISOString());
  pod.docs.set(`manolo.turns:${turn}`, { submissionId: 'submission-carried' });
  pod.restart();
  pod.clock.advance(11 * 60_000);
  pod.controls.snapshotError = (kind, id) => kind === 'manolo.turns' && id === turn;

  await assert.rejects(pod.start(), { message: 'injected snapshot read failure' });
  assert.equal(pod.store.db.prepare('SELECT before_admission FROM task_notice_claims WHERE seq=?').get(seq).before_admission, -1);
  assert.equal(pod.events(taskId)[0].delivered_at, null, 'the failed read made no delivery decision');
  assert.equal(pod.row(taskId).status, 'queued', 'the scheduler did not start');
  assert.deepEqual(pod.pi.admissions, []);

  pod.controls.snapshotError = () => false;
  await pod.start();
  assert.equal(pod.events(taskId).find(event => event.seq === seq).submission_id, 'submission-carried');
});

// The projection repair: a crash between admitting the turn that carried a notice and stamping the ledger is repaired from
// the authority at startup, instead of the notice being redelivered to the next turn.
test('the notice projection is repaired from the authority after a crash', async t => {
  const pod = await createTaskPod(t);
  const turns = openTurnStore(pod.path);
  t.after(() => turns.db.close());
  const taskId = pod.createTask({ title: 'repair' });
  insertEvent(pod, taskId, 'owed');
  const offered = selectNotices(pod.store, {
    beforeAdmission: true, workSessions: true, sessionId: pod.scope,
    turn: turns.key({ owner: 'owner', agent: 'agent', id: 'turn-1' }),
  });
  // The turn and its notices commit; the stamp never lands, because the process died between the two connections.
  turns.admit({ owner: 'owner', agent: 'agent', clientId: 'turn-1', piTurn: 'turn-1', text: 'hi', notices: offered.map(n => n.seq) });
  assert.deepEqual(pod.store.pendingNotices(pod.scope).map(note => note.text), ['owed']);
  // The authority names the stored turn; the projection resolves the actual Pi ID through its turn row.
  const owed = pod.store.unstampedNotices();
  assert.deepEqual(owed.map(row => row.seq), [offered[0].seq]);
  assert.equal(owed[0].pi_turn, 'turn-1');
  pod.docs.set('manolo.turns:turn-1', { submissionId: 'submission-carried' });

  // The repair reads the authority, resolves the submission from Pi's own record, and stamps the projection.
  const stamped = await pod.loop.repairNotices();
  assert.equal(stamped, 1);
  assert.deepEqual(pod.store.pendingNotices(pod.scope), []);
  assert.equal(pod.store.db.prepare('SELECT submission_id FROM task_events WHERE seq=?').get(offered[0].seq).submission_id, 'submission-carried');
  assert.equal(await pod.loop.repairNotices(), 0, 'a repaired projection is a no-op');

  // A turn whose submission cannot be named is left owed rather than stamped with a guess.
  insertEvent(pod, taskId, 'unnameable', '2023-11-14T22:13:22.000Z');
  const second = selectNotices(pod.store, {
    beforeAdmission: true, workSessions: true, sessionId: pod.scope,
    turn: turns.key({ owner: 'owner', agent: 'agent', id: 'turn-2' }),
  });
  turns.admit({ owner: 'owner', agent: 'agent', clientId: 'turn-2', piTurn: 'turn-2', text: 'again', notices: second.map(n => n.seq) });
  assert.equal(await pod.loop.repairNotices(), 0);
  assert.equal(pod.store.pendingNotices(pod.scope).length, 1);
});

// The identity is text at the boundary (design §11 D13). Pi's own record may hand a submission id back as a number; a repair
// that only accepted a string would find no submission, leave the notice owed and release the claim that reserved it, so the
// same notice reached a second turn.
test('notices: a numeric submission id from Pi is normalised, so the repair stamps instead of releasing the claim', async t => {
  const pod = await createTaskPod(t);
  const taskId = pod.createTask({ title: 'numeric' });
  const notice = insertEvent(pod, taskId, 'numeric identity');
  const turnKey = 'turn-numeric';
  assert.deepEqual(
    selectNotices(pod.store, { beforeAdmission: true, workSessions: true, sessionId: pod.scope, turn: turnKey }).map(n => n.seq),
    [notice],
  );
  pod.docs.set(`manolo.turns:${turnKey}`, { submissionId: 4242 });
  assert.equal((await pod.tasks.turnAdmission(turnKey)).submissionId, '4242', 'the boundary hands back one representation: text');
  pod.clock.advance(60_000);
  assert.equal(await pod.loop.repairNotices(), 1);
  const stamped = pod.store.db.prepare('SELECT delivered_at, turn_id, submission_id FROM task_events WHERE seq=?').get(notice);
  assert.notEqual(stamped.delivered_at, null, 'the notice is stamped, not released back to the conversation');
  assert.deepEqual([stamped.turn_id, stamped.submission_id], [turnKey, '4242'], 'and the projection records the text form');
  assert.deepEqual(pod.store.noticeClaimsFor(turnKey), [], 'the claim is paid, not stranded');
});

// A claim is bound to the turn it was made for: only a claim made before Pi held the turn names notices that turn was
// prompted with. A retry of an older turn therefore claims nothing, and a claim made after its turn was admitted is never
// stamped for it - otherwise a notice the turn never carried would be marked delivered and the conversation would never
// hear about it.
test('notices: a claim made for a turn Pi already holds is never selected, stamped or repaired', async t => {
  const pod = await createTaskPod(t);
  const turns = openTurnStore(pod.path);
  t.after(() => turns.db.close());
  const taskId = pod.createTask({ title: 'stale claim' });
  const notice = insertEvent(pod, taskId, 'after the turn was admitted');
  const turnKey = turns.key({ owner: 'owner', agent: 'agent', id: 'old-turn' });
  // Pi admitted this turn before the notice existed, so a retry of it was never prompted with anything selected now.
  pod.docs.set(`manolo.turns:${turnKey}`, { submissionId: 'submission-old' });
  assert.equal((await pod.tasks.turnAdmission(turnKey)).submissionId, 'submission-old');
  assert.deepEqual(selectNotices(pod.store, {
    workSessions: true, sessionId: pod.scope, turn: turnKey, beforeAdmission: false,
  }), [], 'a retry of a turn Pi holds claims nothing');
  assert.deepEqual(pod.store.noticeClaimsFor(turnKey), [], 'and binds nothing to it');
  assert.deepEqual(pod.store.pendingNotices(pod.scope).map(note => note.seq), [notice], 'the notice stays owed');

  // The claim an earlier build would have left behind - made after its turn was admitted - is the same fact written down.
  // The binding, not only the caller, refuses it: it is not the old turn's to answer, so a retry stamps nothing.
  pod.store.db.prepare('INSERT INTO task_notice_claims(seq, turn, created_at, before_admission) VALUES(?,?,?,0)')
    .run(notice, turnKey, new Date(pod.clock.now).toISOString());
  assert.deepEqual(pod.store.noticeClaimsFor(turnKey), [], 'an unbound claim is not the old turn’s to answer');
  assert.equal(stampCarried({
    ledger: pod.store, turns: { notices: () => [] }, owner: 'owner', agent: 'agent', clientId: 'old-turn',
    submissionId: 'submission-old', turn: turnKey, legacyReplay: true,
  }), 0, 'the older turn’s retry stamps no notice it did not carry');
  assert.deepEqual(pod.store.pendingNotices(pod.scope).map(note => note.seq), [notice]);
  pod.clock.advance(1_000);
  assert.equal(await pod.loop.repairNotices(), 0,
    'the repair does not answer a claim made after its turn was admitted');
  const undelivered = pod.store.db.prepare('SELECT delivered_at, submission_id FROM task_events WHERE seq=?').get(notice);
  assert.deepEqual([undelivered.delivered_at, undelivered.submission_id], [null, null]);
  // It cannot still be in flight either: once it is stale it is released, and the notice reaches the next turn exactly once.
  pod.clock.advance(11 * 60_000);
  assert.equal(await pod.loop.repairNotices(), 0);
  assert.deepEqual(pod.store.noticeClaimsFor(turnKey), [], 'the stale claim is released');
  assert.deepEqual(selectNotices(pod.store, {
    beforeAdmission: true, workSessions: true, sessionId: pod.scope, turn: turns.key({ owner: 'owner', agent: 'agent', id: 'next-turn' }),
  }).map(note => note.seq), [notice], 'and the notice is owed to the conversation again');
});
