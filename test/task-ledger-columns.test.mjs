import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { openTaskStore } from '../src/task-store.mjs';

// The ledger's own columns, after the scheduler moved into the pod (design §4/S2, §11 D1, D4, D5). Every assertion is about
// what the ledger writes: the submission fence, the claim lease and the abort debt. The columns the relay's wire needed -
// `dispatch_*`, `run_fence`, `admission_contract`, `stop_attempts`, `heartbeat_at` - are still *declared* so a row written by
// an earlier build reads, and nothing in this file may find a writer for them.

const LEASE = 120_000;
const T0 = 1_700_000_000_000;
const EXECUTION = (executionId, submissionId) => ({ executionId, submissionId });

function fixture(now = T0) {
  const store = openTaskStore(new DatabaseSync(':memory:'));
  const task = store.create({ owner: 'owner', agent: 'agent', scope: 'scope', originTurnId: 'turn', title: 'demo', input: 'demo', key: `create-${now}` });
  const ledger = () => store.db.prepare('SELECT * FROM task_ledger WHERE id=?').get(task.id);
  return { store, taskId: task.id, ledger };
}

test('a claim clears any recorded admission and opens a lease the admission itself renews', () => {
  const { store, taskId, ledger } = fixture();
  try {
    // A row that never left `queued` carries none of the three columns.
    assert.deepEqual([ledger().admitted_submission_id, ledger().claim_expires, ledger().abort_pending], [null, null, 0]);
    const created = store.get('scope', taskId, T0);
    assert.deepEqual([created.status, 'abortPending' in created], ['queued', false]);

    // A value left on the row by an earlier claim must not survive into the next one: the claim is what opens the window
    // design §11 D1 describes, where the submission about to be admitted is not yet known.
    store.db.prepare("UPDATE task_ledger SET admitted_submission_id='stale-submission', claim_expires=? WHERE id=?").run(T0 + 5, taskId);
    const claimed = store.claim(T0);
    assert.equal(claimed.id, taskId);
    assert.equal(ledger().admitted_submission_id, null, 'a claim never carries the previous submission identity forward');
    assert.equal(ledger().claim_expires, T0 + LEASE, 'the claim opens the lease');
    assert.deepEqual(store.dueIntents(T0).map(row => row.id), [taskId], 'the claim is the admission it owes');

    // The admission is what records the identity, in this process, and it renews the lease it now governs.
    assert.equal(store.recordAdmission({ taskId, executionId: claimed.execution_id, submissionId: 'submission-1', now: T0 + 30_000 }), true);
    assert.deepEqual([ledger().admitted_submission_id, ledger().claim_expires], ['submission-1', T0 + 30_000 + LEASE]);
    assert.deepEqual(store.dueIntents(T0 + 30_000), [], 'a recorded admission is no longer owed');
    // The scheduler's renewal (the replacement for the deleted heartbeat) moves it forward without touching the identity.
    assert.equal(store.reclaimReattach({ taskId, executionId: claimed.execution_id, now: T0 + 60_000 }), true);
    assert.deepEqual([ledger().admitted_submission_id, ledger().claim_expires], ['submission-1', T0 + 60_000 + LEASE]);
    // A progress note is the child's own liveness signal and renews it too - named by the same submission the fence holds,
    // because a renewal that could run without one would keep an admission in flight alive.
    store.progress({
      taskId, executionId: claimed.execution_id, note: 'halfway', key: 'progress-lease', submissionId: 'submission-1', now: T0 + 90_000,
    });
    assert.equal(ledger().claim_expires, T0 + 90_000 + LEASE);
    // The identity is exact: a named settlement for anything else is refused.
    assert.throws(() => store.settle({
      taskId, executionId: claimed.execution_id, outcome: 'failed', summary: 'not mine', key: 'settle-other',
      submissionId: 'submission-2', now: T0 + 100_000,
    }), { statusCode: 409 });
  } finally { store.db.close(); }
});

test('the admission records the submission identity, and nothing fabricates one from an ordinal', () => {
  const { store, taskId, ledger } = fixture();
  try {
    const claimed = store.claim(T0);
    // The identity only exists inside this process, so it is written by the admission and by nothing else. A row in the
    // window before any admission refuses every report, named or not: there is no submission to attribute one to.
    assert.equal(ledger().admitted_submission_id, null);
    assert.throws(() => store.settle({
      taskId, executionId: claimed.execution_id, outcome: 'failed', summary: 'during the window', key: 'settle-window',
      submissionId: 'submission-1', now: T0 + 500,
    }), { statusCode: 409, message: 'This execution has not admitted a submission yet' });
    assert.equal(store.recordAdmission({ taskId, executionId: claimed.execution_id, submissionId: 'submission-1', now: T0 + 1_000 }), true);
    assert.equal(ledger().admitted_submission_id, 'submission-1');
    // A continuation of the same execution moves the fence forward; the write is idempotent for the same identity.
    assert.equal(store.recordAdmission({ taskId, executionId: claimed.execution_id, submissionId: 'submission-2', now: T0 + 2_000 }), true);
    assert.equal(store.recordAdmission({ taskId, executionId: claimed.execution_id, submissionId: 'submission-2', now: T0 + 3_000 }), true);
    assert.equal(ledger().admitted_submission_id, 'submission-2');
    // A record for another execution is refused rather than applied to this one.
    assert.equal(store.recordAdmission({ taskId, executionId: 'f'.repeat(32), submissionId: 'submission-3', now: T0 + 4_000 }), false);
    assert.equal(ledger().admitted_submission_id, 'submission-2');
    // And the columns the wire needed are never written again.
    assert.deepEqual(
      [ledger().dispatch_pending, ledger().dispatch_epoch, ledger().dispatch_attempts, ledger().run_fence, ledger().admission_contract, ledger().heartbeat_at],
      [0, 0, 0, 0, 0, null],
    );
  } finally { store.db.close(); }
});

test('parking, settling and cancelling each release the lease', () => {
  const { store, taskId, ledger } = fixture();
  try {
    const claimed = store.claim(T0);
    store.recordAdmission({ taskId, executionId: claimed.execution_id, submissionId: 'submission-1', now: T0 });
    assert.equal(ledger().claim_expires, T0 + LEASE);

    // A parked Task is waiting for a person, and a person may take a day: nothing may treat that as an expired claim.
    store.park({ taskId, executionId: claimed.execution_id, kind: 'question', title: 'which date?', body: 'which date?', key: 'park-release', now: T0 + 1_000, submissionId: 'submission-1' });
    assert.deepEqual([ledger().status, ledger().claim_expires], ['waiting', null]);
    assert.deepEqual(store.dueLease(T0 + 30 * LEASE), [], 'a parked Task has no live submission to read back');

    const item = store.get('scope', taskId, T0 + 2_000).activeItem.id;
    store.respond('scope', item, 'Tuesday', T0 + 2_000);
    const resumed = store.claim(T0 + 3_000);
    assert.equal(ledger().claim_expires, T0 + 3_000 + LEASE, 'the resume opens its own lease');
    store.recordAdmission({ taskId, executionId: resumed.execution_id, submissionId: 'submission-2', now: T0 + 3_000 });
    store.acceptFinish({ taskId, executionId: resumed.execution_id, summary: 'done', key: 'finish-release', now: T0 + 4_000, submissionId: 'submission-2' });
    store.settle({ taskId, executionId: resumed.execution_id, outcome: 'done', summary: 'done', key: 'settle-release', submissionId: 'submission-2', now: T0 + 5_000 });
    assert.deepEqual([ledger().status, ledger().claim_expires], ['done', null]);

    // A cancelled claim releases it too, and records the abort it owes instead.
    const second = fixture(T0);
    try {
      second.store.claim(T0);
      second.store.cancel('scope', second.taskId, T0 + 1_000);
      assert.deepEqual([second.ledger().status, second.ledger().claim_expires], ['cancelled', null]);
    } finally { second.store.db.close(); }
  } finally { store.db.close(); }
});

test('cancel commits the abort it owes and the debt is discharged by reason', () => {
  const { store, taskId, ledger } = fixture();
  try {
    const claimed = store.claim(T0);
    store.recordAdmission({ taskId, executionId: claimed.execution_id, submissionId: 'submission-1', now: T0 });
    const cancelled = store.cancel('scope', taskId, T0 + 1_000);
    assert.deepEqual([cancelled.task.status, cancelled.task.abortPending], ['cancelled', true]);
    assert.equal(ledger().abort_pending, 1);
    assert.equal(ledger().admitted_submission_id, 'submission-1', 'the debt names the submission that has to be stopped');
    // The debt is durable before anything is asked of Pi, exactly as the tombstone is.
    assert.equal(store.dueAbort(T0 + 2_000).length, 1);

    // An abort that could not be completed leaves the debt in place, and a retry is a backoff rather than a budget.
    store.retryAbort({ taskId, now: T0 + 2_000 });
    assert.equal(ledger().abort_pending, 1);
    assert.equal(store.dueAbort(T0 + 2_000).length, 0, 'the retry is behind its own backoff');
    assert.equal(store.dueAbort(T0 + 4_000).length, 1);
    assert.equal(store.dischargeAbort({ taskId, reason: 'aborted', now: T0 + 5_000 }), true);
    assert.deepEqual([ledger().stop_pending, ledger().abort_pending, ledger().abort_reason], [0, 0, 'aborted']);
    assert.equal(ledger().stop_confirmed_at, new Date(T0 + 5_000).toISOString());
    assert.equal(store.get('scope', taskId, T0 + 6_000).abortPending, false);
    // A second discharge is a no-op: the debt was paid once.
    assert.equal(store.dischargeAbort({ taskId, reason: 'aborted', now: T0 + 7_000 }), false);

    // A Task cancelled before any execution existed owes no abort, because there is no conversation to abort.
    const never = fixture(T0);
    try {
      const result = never.store.cancel('scope', never.taskId, T0 + 1_000);
      assert.deepEqual([result.task.abortPending, never.ledger().abort_pending], [false, 0]);
    } finally { never.store.db.close(); }
  } finally { store.db.close(); }
});

test('a ledger from before this slice gains the columns in place and keeps its rows', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-ledger-migrate-'));
  const path = join(dir, 'tasks.sqlite');
  const task = (() => {
    const store = openTaskStore(new DatabaseSync(path));
    try {
      return store.create({ owner: 'owner', agent: 'agent', scope: 'scope', originTurnId: 'turn', title: 'demo', input: 'demo', key: 'create-migrate' }).id;
    } finally { store.db.close(); }
  })();
  try {
    // The shape of a ledger written by the relay before this slice: the columns do not exist and a Task already does.
    const legacy = new DatabaseSync(path);
    for (const column of ['admitted_submission_id', 'claim_expires', 'abort_pending', 'abort_reason', 'abort_attempts', 'attempts']) {
      legacy.exec(`ALTER TABLE task_ledger DROP COLUMN ${column}`);
    }
    legacy.exec('ALTER TABLE task_events DROP COLUMN submission_id');
    legacy.close();
    const migrated = openTaskStore(new DatabaseSync(path));
    try {
      const columns = new Set(migrated.db.prepare('PRAGMA table_info(task_ledger)').all().map(column => column.name));
      assert.deepEqual(['admitted_submission_id', 'claim_expires', 'abort_pending', 'abort_reason', 'abort_attempts', 'attempts'].filter(name => !columns.has(name)), []);
      const eventColumns = new Set(migrated.db.prepare('PRAGMA table_info(task_events)').all().map(column => column.name));
      assert.equal(eventColumns.has('submission_id'), true);
      const row = migrated.db.prepare('SELECT * FROM task_ledger WHERE id=?').get(task);
      assert.deepEqual([row.title, row.status, row.admitted_submission_id, row.claim_expires, row.abort_pending, row.attempts], ['demo', 'queued', null, null, 0, 0]);
    } finally { migrated.db.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('the recorded admission, lease and debt all survive a reopen of the store', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-ledger-columns-'));
  const path = join(dir, 'tasks.sqlite');
  const task = (() => {
    const store = openTaskStore(new DatabaseSync(path));
    try {
      const created = store.create({ owner: 'owner', agent: 'agent', scope: 'scope', originTurnId: 'turn', title: 'demo', input: 'demo', key: 'create-durable' });
      const claimed = store.claim(T0);
      store.recordAdmission({ taskId: created.id, executionId: claimed.execution_id, submissionId: 'submission-1', now: T0 });
      store.cancel('scope', created.id, T0 + 1_000);
      return created.id;
    } finally { store.db.close(); }
  })();
  try {
    // A restart is not a second migration, and a debt is not forgotten by one: the cancelled row is still owed its abort,
    // and the submission it names is still the one that has to be stopped.
    const reopened = openTaskStore(new DatabaseSync(path));
    try {
      const row = reopened.db.prepare('SELECT * FROM task_ledger WHERE id=?').get(task);
      assert.deepEqual([row.status, row.admitted_submission_id, row.claim_expires, row.abort_pending], ['cancelled', 'submission-1', null, 1]);
      assert.equal(reopened.get('scope', task, T0 + 2_000).abortPending, true);
      assert.equal(reopened.dueAbort(T0 + 2_000).length, 1, 'the debt is still there to be discharged');
      assert.equal(reopened.dischargeAbort({ taskId: task, reason: 'aborted', now: T0 + 3_000 }), true);
      assert.equal(reopened.db.prepare('SELECT abort_pending FROM task_ledger WHERE id=?').get(task).abort_pending, 0);
    } finally { reopened.db.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

void EXECUTION;
