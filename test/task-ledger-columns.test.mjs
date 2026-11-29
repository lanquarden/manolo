import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { openTaskStore } from '../src/task-store.mjs';

// S2a-1 (design §13): three additive ledger columns are recorded here and decided on nowhere. Every assertion below is
// about what the ledger writes, never about behaviour that could change because of it. `admitted_submission_id` is the one
// anchor that could not be written from the relay: see the "acknowledgement" test for exactly where the identity stops.

const LEASE = 120_000;
const T0 = 1_700_000_000_000;

function fixture(now = T0) {
  const store = openTaskStore(new DatabaseSync(':memory:'));
  const task = store.create({ owner: 'owner', agent: 'agent', scope: 'scope', originTurnId: 'turn', title: 'demo', input: 'demo', key: `create-${now}` });
  const ledger = () => store.db.prepare('SELECT * FROM tasks WHERE id=?').get(task.id);
  return { store, taskId: task.id, ledger };
}

test('a claim clears any recorded admission and opens a lease the execution itself renews', () => {
  const { store, taskId, ledger } = fixture();
  try {
    // A row that never left `queued` carries none of the three columns.
    assert.deepEqual([ledger().admitted_submission_id, ledger().claim_expires, ledger().abort_pending], [null, null, 0]);
    const created = store.get('scope', taskId, T0);
    assert.deepEqual([created.status, 'abortPending' in created], ['queued', false]);

    // A value left on the row by an earlier claim must not survive into the next one: the claim is what opens the window
    // design §11 D1 describes, where the submission about to be admitted is not yet known.
    store.db.prepare("UPDATE tasks SET admitted_submission_id='stale-submission', claim_expires=? WHERE id=?").run(T0 + 5, taskId);
    const claimed = store.claim(T0);
    assert.equal(claimed.id, taskId);
    assert.equal(ledger().admitted_submission_id, null, 'a claim never carries the previous submission identity forward');
    assert.equal(ledger().claim_expires, T0 + LEASE, 'the claim opens the lease');

    // The worker's own report of a running execution is the existing liveness signal, and it moves the lease forward.
    assert.equal(store.heartbeat({ taskId, executionId: claimed.execution_id, now: T0 + 30_000 }), true);
    assert.equal(ledger().claim_expires, T0 + 30_000 + LEASE);
    store.progress({ taskId, executionId: claimed.execution_id, note: 'halfway', key: 'progress-lease', now: T0 + 60_000 });
    assert.equal(ledger().claim_expires, T0 + 60_000 + LEASE, 'progress renews the lease beside the heartbeat it records');
  } finally { store.db.close(); }
});

test('the dispatch acknowledgement names an admission ordinal, so no submission identity is fabricated into the ledger', () => {
  const { store, taskId, ledger } = fixture();
  try {
    const claimed = store.claim(T0);
    // This is the exact anchor that differs from the S2a plan: the worker's acknowledgement carries `run` - the admission
    // ordinal, 1 for the initial admission and one higher for each continuation - and never the id of the submission it
    // placed. The ledger therefore records the admission (run_fence, admission_contract) and leaves the submission column
    // NULL, which is the fail-closed state: nothing may settle against a submission this process was never told.
    assert.equal(store.ackDispatch(taskId, claimed.execution_id, claimed.dispatch_epoch, T0 + 1_000, 1), true);
    assert.deepEqual([ledger().run_fence, ledger().admission_contract], [1, 2]);
    assert.equal(ledger().admitted_submission_id, null, 'an ordinal is not an identity and is never written as one');

    // The same is true of a continuation delivery, which reports an admission the same way.
    store.park({ taskId, executionId: claimed.execution_id, kind: 'question', prompt: 'which date?', key: 'park-ack', now: T0 + 2_000, run: 2 });
    const answer = store.respond('scope', store.get('scope', taskId, T0 + 3_000).activeItem.id, 'Tuesday', T0 + 3_000);
    assert.equal(answer.taskStatus, 'queued');
    const resumed = store.claim(T0 + 4_000);
    assert.equal(resumed.execution_id, claimed.execution_id, 'a resume keeps the execution identity');
    assert.equal(store.resumeDelivered({ taskId, executionId: claimed.execution_id, itemId: answer.itemId, epoch: resumed.dispatch_epoch, now: T0 + 5_000, run: 3 }), true);
    assert.equal(ledger().admitted_submission_id, null);
  } finally { store.db.close(); }
});

test('parking, settling and cancelling each release the lease', () => {
  const { store, taskId, ledger } = fixture();
  try {
    const claimed = store.claim(T0);
    assert.equal(ledger().claim_expires, T0 + LEASE);

    // A parked Task is waiting for a person, and a person may take a day: nothing may treat that as an expired claim.
    store.park({ taskId, executionId: claimed.execution_id, kind: 'question', prompt: 'which date?', key: 'park-release', now: T0 + 1_000 });
    assert.deepEqual([ledger().status, ledger().claim_expires], ['waiting', null]);

    const item = store.get('scope', taskId, T0 + 2_000).activeItem.id;
    store.respond('scope', item, 'Tuesday', T0 + 2_000);
    const resumed = store.claim(T0 + 3_000);
    assert.equal(ledger().claim_expires, T0 + 3_000 + LEASE, 'the resume opens its own lease');
    store.acceptFinish({ taskId, executionId: resumed.execution_id, summary: 'done', key: 'finish-release', now: T0 + 4_000 });
    store.settle({ taskId, executionId: resumed.execution_id, outcome: 'done', summary: 'done', key: 'settle-release', now: T0 + 5_000 });
    assert.deepEqual([ledger().status, ledger().claim_expires], ['done', null]);

    // A cancelled claim releases it too, and records the abort it owes instead.
    const second = fixture(T0);
    try {
      const claim = second.store.claim(T0);
      second.store.cancel('scope', second.taskId, T0 + 1_000);
      assert.deepEqual([second.ledger().status, second.ledger().claim_expires], ['cancelled', null]);
    } finally { second.store.db.close(); }
  } finally { store.db.close(); }
});

test('cancel commits the abort it owes and a confirmed stop discharges it', () => {
  const { store, taskId, ledger } = fixture();
  try {
    const claimed = store.claim(T0);
    const cancelled = store.cancel('scope', taskId, T0 + 1_000);
    assert.deepEqual([cancelled.task.status, cancelled.task.stopPending, cancelled.task.abortPending], ['cancelled', true, true]);
    assert.equal(ledger().abort_pending, 1);
    // The debt is durable before anything is asked of the worker, exactly as the tombstone is.
    assert.equal(store.dueStop(T0 + 2_000).length, 1);

    // A stop that is not confirmed leaves the debt in place, however many attempts were spent.
    store.retryStop(taskId, T0 + 2_000);
    assert.equal(ledger().abort_pending, 1);
    assert.equal(store.ackStop(taskId, T0 + 3_000), true);
    assert.deepEqual([ledger().stop_pending, ledger().abort_pending], [0, 0]);
    assert.equal(ledger().stop_confirmed_at, new Date(T0 + 3_000).toISOString());
    assert.equal(store.get('scope', taskId, T0 + 4_000).abortPending, false);

    // A Task cancelled before any execution existed owes no abort, because there is no conversation to abort.
    const never = fixture(T0);
    try {
      const result = never.store.cancel('scope', never.taskId, T0 + 1_000);
      assert.deepEqual([result.task.stopPending, never.ledger().abort_pending], [false, 0]);
    } finally { never.store.db.close(); }
  } finally { store.db.close(); }
});

test('a ledger from before S2a gains the three columns in place and keeps its rows', async () => {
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
    for (const column of ['admitted_submission_id', 'claim_expires', 'abort_pending']) legacy.exec(`ALTER TABLE tasks DROP COLUMN ${column}`);
    legacy.close();
    const migrated = openTaskStore(new DatabaseSync(path));
    try {
      const columns = new Set(migrated.db.prepare('PRAGMA table_info(tasks)').all().map(column => column.name));
      assert.deepEqual(['admitted_submission_id', 'claim_expires', 'abort_pending'].filter(name => !columns.has(name)), []);
      const row = migrated.db.prepare('SELECT * FROM tasks WHERE id=?').get(task);
      assert.deepEqual([row.title, row.status, row.admitted_submission_id, row.claim_expires, row.abort_pending], ['demo', 'queued', null, null, 0]);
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
      store.claim(T0);
      store.cancel('scope', created.id, T0 + 1_000);
      return created.id;
    } finally { store.db.close(); }
  })();
  try {
    // A restart is not a second migration, and a debt is not forgotten by one: the cancelled row is still owed its abort.
    const reopened = openTaskStore(new DatabaseSync(path));
    try {
      const row = reopened.db.prepare('SELECT * FROM tasks WHERE id=?').get(task);
      assert.deepEqual([row.status, row.admitted_submission_id, row.claim_expires, row.abort_pending], ['cancelled', null, null, 1]);
      assert.equal(reopened.get('scope', task, T0 + 2_000).abortPending, true);
      assert.equal(reopened.dueStop(T0 + 2_000).length, 1, 'the debt is still there to be discharged');
      assert.equal(reopened.ackStop(task, T0 + 3_000), true);
      assert.equal(reopened.db.prepare('SELECT abort_pending FROM tasks WHERE id=?').get(task).abort_pending, 0);
    } finally { reopened.db.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});
