import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { test } from 'node:test';
import { DEFAULT_PROFILE_BUCKET, openTaskStore } from '../src/task-store.mjs';

// #99, the branch half: a fork branch is a real Pi execution that is not a Task, and the pilot proved it was charged no
// slot at all. The store now reserves one for it beside `task_ledger`, keyed by the stable branch execution and the exact
// Pi request identity, before the submit. These cases are the ones that decide whether that reservation is real:
//
//   * a branch holds the worker's only slot against a Task claim, and the waiting note names it;
//   * a duplicate request replays its own row instead of launching a second run, and a conflicting identity is refused;
//   * the slot is returned only by Pi's exact confirmed terminal submission, never by an expiry, a cancellation request,
//     a different submission or a live status - an unbound request needs a definite non-admission;
//   * profile buckets charge a branch to the profile it was reserved for, under the same precedence as a Task;
//   * a Task claim and a branch admission on independent connections cannot both take the last slot;
//   * a pending reservation survives a restart, keeps its slot, and is offered to the restart reconciliation;
//   * a store opened without capacity options is unbounded exactly as before.

const T0 = 1_700_000_000_000;
const SCOPE = 'scope';

function fixture(options = {}, db = new DatabaseSync(':memory:')) {
  const store = openTaskStore(db, options);
  let created = 0;
  const key = label => `${label}-${++created}`;
  const create = ({ profile, blueprint, now = T0 + created } = {}) => store.create({
    owner: 'owner', agent: 'agent', scope: SCOPE, originTurnId: 'turn-origin',
    title: `Task ${created + 1}`, input: 'Do the work.',
    ...(profile !== undefined && { profile }),
    ...(blueprint !== undefined && { blueprintSnapshot: blueprint }),
    key: key('create'), now,
  });
  const reserve = (branchExecutionId, requestId, profileId, now = T0 + 100) =>
    store.reserveBranch({ branchExecutionId, requestId, ...(profileId !== undefined && { profileId }), now });
  const bind = (branchExecutionId, requestId, submissionId, now = T0 + 100) =>
    store.bindBranchSubmission({ branchExecutionId, requestId, submissionId, now });
  const settle = (branchExecutionId, requestId, evidence, now = T0 + 100) =>
    store.settleBranchReservation({ branchExecutionId, requestId, ...(evidence !== undefined && { evidence }), now });
  const reserved = () => store.db.prepare('SELECT count(*) AS n FROM branch_reservations WHERE settled_at IS NULL').get().n;
  return { store, db, create, reserve, bind, settle, reserved, key };
}

const taskBlueprint = (profileId, id = 'blueprint-task') => ({
  id, role: 'task', revision: 'r1', profile: { id: profileId, model: `${profileId}-model` },
});

test('a branch holds the worker slot against a Task claim and only confirmed evidence returns it', () => {
  const { store, db, create, reserve, settle, reserved } = fixture({ maxRunningTasks: 1 });
  try {
    const task = create();
    const branch = reserve('branch-exec-1', 'branch-request-1');
    assert.equal(branch.admitted, true);
    assert.equal(branch.replay, false);
    assert.equal(branch.reservation.state, 'pending');
    assert.equal(reserved(), 1);

    assert.equal(store.claim(T0 + 100), undefined, 'the branch took the only slot');
    assert.deepEqual(store.get(SCOPE, task.id, T0 + 100).waiting, { reason: 'capacity', used: 1, limit: 1 });
    assert.deepEqual(store.get(SCOPE, task.id, T0 + 100).waiting, store.get(SCOPE, task.id, T0 + 200).waiting,
      'the note is a derivation of the same reservations, not a recorded refusal');

    // Nothing local returns the slot: no evidence, an arbitrary reason, a cancellation request's status, a live one.
    for (const evidence of [
      undefined,
      { kind: 'cancelled' },
      { kind: 'submission', submissionId: 'branch-request-1', status: 'done' },
      { kind: 'not_admitted', requestId: 'another-request' },
    ]) {
      const outcome = settle('branch-exec-1', 'branch-request-1', evidence);
      assert.equal(outcome.released, false, `refused ${JSON.stringify(evidence)}`);
      assert.equal(reserved(), 1, 'the slot is still held');
    }

    // Pi confirms the exact request never became a submission: that is a definite unknown resolved, and the slot returns.
    const released = settle('branch-exec-1', 'branch-request-1', { kind: 'not_admitted', requestId: 'branch-request-1' });
    assert.equal(released.released, true);
    assert.equal(released.reservation.state, 'settled');
    assert.equal(released.reservation.settleReason, 'not_admitted');
    assert.equal(reserved(), 0);
    assert.equal(store.claim(T0 + 300).id, task.id, 'the freed slot admits the waiting Task');
  } finally { db.close(); }
});

test('a bound branch is released only by a confirmed terminal status for that exact submission', () => {
  const { db, reserve, bind, settle, reserved, create } = fixture({ maxRunningTasks: 1 });
  try {
    reserve('branch-exec-1', 'branch-request-1');
    const bound = bind('branch-exec-1', 'branch-request-1', 'submission-1');
    assert.equal(bound.bound, true);
    assert.equal(bound.reservation.state, 'bound');

    const refusals = [
      [{ kind: 'submission', submissionId: 'submission-2', status: 'done' }, 'mismatch'],
      [{ kind: 'submission', submissionId: 'submission-1', status: 'placed' }, 'not_terminal'],
      [{ kind: 'submission', submissionId: 'submission-1' }, 'not_terminal'],
      [{ kind: 'submission', submissionId: 'submission-1', status: 'cancelled' }, 'not_terminal'],
      [{ kind: 'not_admitted', requestId: 'branch-request-1' }, 'bound'],
    ];
    for (const [evidence, reason] of refusals) {
      const outcome = settle('branch-exec-1', 'branch-request-1', evidence);
      assert.equal(outcome.released, false, `refused ${JSON.stringify(evidence)}`);
      assert.equal(outcome.reason, reason);
      assert.equal(reserved(), 1);
    }

    const released = settle('branch-exec-1', 'branch-request-1',
      { kind: 'submission', submissionId: 'submission-1', status: 'unanswered' });
    assert.equal(released.released, true);
    assert.equal(released.reservation.state, 'settled');
    assert.equal(reserved(), 0);

    // A replay settles nothing twice, and the next branch may take the slot.
    assert.equal(settle('branch-exec-1', 'branch-request-1',
      { kind: 'submission', submissionId: 'submission-1', status: 'done' }).reason, 'settled');
    assert.equal(reserve('branch-exec-2', 'branch-request-2').admitted, true);
    assert.equal(reserved(), 1);
    assert.equal(create({ now: T0 + 400 }).id !== undefined, true);
  } finally { db.close(); }
});

test('a duplicate request replays its own reservation and a conflicting identity is refused', () => {
  const { store, db, reserve, bind, settle } = fixture({ maxRunningTasks: 1 });
  try {
    const first = reserve('branch-exec-1', 'branch-request-1');
    const replay = reserve('branch-exec-1', 'branch-request-1');
    assert.equal(replay.admitted, true);
    assert.equal(replay.replay, true);
    assert.equal(replay.reservation.id, first.reservation.id);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM branch_reservations').get().n, 1,
      'the duplicate wrote no second row, so it cannot launch a second run');

    assert.deepEqual(
      { admitted: reserve('branch-exec-1', 'branch-request-2').admitted, reason: reserve('branch-exec-1', 'branch-request-2').reason },
      { admitted: false, reason: 'conflict' }, 'one branch execution cannot hold two requests');
    assert.equal(reserve('branch-exec-2', 'branch-request-1').reason, 'conflict', 'one request cannot name two executions');

    // Binding binds once: the same submission replays, another one conflicts, silence is not an admission.
    assert.equal(bind('branch-exec-1', 'branch-request-1', 'submission-1').bound, true);
    assert.equal(bind('branch-exec-1', 'branch-request-1', 'submission-1').replay, true);
    assert.equal(bind('branch-exec-1', 'branch-request-1', 'submission-2').reason, 'conflict');
    assert.equal(bind('branch-exec-1', 'branch-request-1', undefined).reason, 'unknown');
    assert.equal(bind('branch-exec-2', 'branch-request-2', 'submission-3').reason, 'unknown');

    settle('branch-exec-1', 'branch-request-1', { kind: 'submission', submissionId: 'submission-1', status: 'done' });
    const afterSettlement = reserve('branch-exec-1', 'branch-request-1');
    assert.equal(afterSettlement.admitted, true);
    assert.equal(afterSettlement.replay, true);
    assert.equal(afterSettlement.reservation.state, 'settled', 'the caller is told the request already ran, not that it may run');
  } finally { db.close(); }
});

test('profile buckets: a full fast bucket refuses a fast branch, a default Task waits on the default bucket', () => {
  const { store, db, create, reserve, settle } = fixture({ maxRunningTasksByProfile: { fast: 1, default: 1 } });
  try {
    assert.equal(reserve('branch-exec-fast', 'branch-request-fast', 'fast').admitted, true);
    // An unprofiled Task is charged to `default`, which the branch did not fill.
    const plain = create();
    assert.equal(store.claim(T0 + 100)?.id, plain.id);
    // The `fast` bucket is full with the branch; a Task pinned to it is refused and its note names the bucket.
    const fastTask = create({ blueprint: taskBlueprint('fast'), now: T0 + 200 });
    assert.deepEqual(store.get(SCOPE, fastTask.id, T0 + 300).waiting,
      { reason: 'profile', profile: 'fast', used: 1, limit: 1 });
    assert.equal(db.prepare('SELECT slot_held FROM task_ledger WHERE id=?').get(plain.id).slot_held, 1);
    assert.equal(DEFAULT_PROFILE_BUCKET, 'default');
    settle('branch-exec-fast', 'branch-request-fast', { kind: 'not_admitted', requestId: 'branch-request-fast' });
    // The branch's bucket is what held the fast Task back, so confirming it never ran removes the note, and the slot the
    // plain Task holds is untouched.
    assert.equal(store.get(SCOPE, fastTask.id, T0 + 400).waiting?.reason, undefined);
    assert.equal(store.claim(T0 + 400)?.id, fastTask.id);
  } finally { db.close(); }
});

test('a cancelled Task keeps its slot from a branch until Pi confirms the stop', () => {
  const { store, db, create, reserve, reserved } = fixture({ maxRunningTasks: 1 });
  try {
    const task = create();
    const claimed = store.claim(T0 + 100);
    assert.equal(claimed.id, task.id);
    const cancelled = store.cancel(SCOPE, task.id, T0 + 200);
    assert.equal(cancelled.abortPending, true);
    // The cancellation request is not evidence the execution stopped, so it returns no slot to anyone.
    assert.equal(store.claim(T0 + 300), undefined);
    assert.equal(reserve('branch-exec-1', 'branch-request-1').reason, 'capacity');
    assert.equal(reserved(), 0);
    // Pi confirms the stop: the Task's slot returns and only then may the branch reserve it.
    assert.equal(store.dischargeAbort({ taskId: task.id, reason: 'settled', now: T0 + 400 }), true);
    assert.equal(reserve('branch-exec-1', 'branch-request-1').admitted, true);
    assert.equal(reserved(), 1);
    assert.equal(store.claim(T0 + 500), undefined, 'the branch now holds the slot the stop returned');
  } finally { db.close(); }
});

test('independent connections cannot let a Task claim and a branch admission both take the last slot', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-branch-capacity-'));
  try {
    const path = join(dir, 'harness.sqlite');
    const setup = fixture({ maxRunningTasks: 1 }, new DatabaseSync(path));
    setup.create();
    const source = `
      const { parentPort, workerData } = require('node:worker_threads');
      const { DatabaseSync } = require('node:sqlite');
      (async () => {
        const { openTaskStore } = await import(workerData.storeUrl);
        const store = openTaskStore(new DatabaseSync(workerData.path), workerData.options);
        parentPort.postMessage({ ready: true });
        parentPort.once('message', async () => {
          try {
            const taken = [];
            for (let round = 0; round < workerData.rounds; round += 1) {
              const result = workerData.kind === 'task'
                ? store.claim(workerData.now)
                : store.reserveBranch({
                  branchExecutionId: 'branch-exec-' + round, requestId: 'branch-request-' + round, now: workerData.now,
                });
              const admitted = workerData.kind === 'task' ? Boolean(result) : result.admitted;
              if (admitted) taken.push(workerData.kind + ':' + round);
              await new Promise(resolve => setImmediate(resolve));
            }
            store.db.close();
            parentPort.postMessage({ taken });
          } catch (error) {
            parentPort.postMessage({ error: String((error && error.stack) || error) });
          }
        });
      })().catch(error => parentPort.postMessage({ error: String((error && error.stack) || error) }));
    `;
    const open = kind => new Promise((resolve, reject) => {
      const worker = new Worker(source, {
        eval: true,
        workerData: {
          storeUrl: new URL('../src/task-store.mjs', import.meta.url).href,
          path, options: { maxRunningTasks: 1 }, now: T0 + 100, rounds: 12, kind,
        },
      });
      worker.once('error', reject);
      worker.once('exit', code => { if (code !== 0) reject(new Error(`worker exited ${code}`)); });
      worker.once('message', message => resolve({ worker, message }));
    });
    const opened = [];
    for (const kind of ['task', 'branch']) {
      const { worker, message } = await open(kind);
      assert.deepEqual(message, { ready: true });
      opened.push(worker);
    }
    const results = await Promise.all(opened.map(worker => new Promise((resolve, reject) => {
      worker.once('message', resolve);
      worker.once('error', reject);
      worker.postMessage('go');
    })));
    assert.deepEqual(results.filter(result => result.error !== undefined), []);
    const taken = results.flatMap(result => result.taken);
    assert.equal(taken.length, 1, `exactly one of the Task claim and the branch admission won: ${JSON.stringify(taken)}`);
    assert.equal(setup.db.prepare('SELECT count(*) AS n FROM task_ledger WHERE slot_held=1').get().n
      + setup.db.prepare('SELECT count(*) AS n FROM branch_reservations WHERE settled_at IS NULL').get().n, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a pending branch reservation survives a restart, keeps its slot, and is offered for reconciliation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-branch-restart-'));
  try {
    const path = join(dir, 'tasks.sqlite');
    const first = fixture({ maxRunningTasks: 1 }, new DatabaseSync(path));
    const task = first.create();
    first.reserve('branch-exec-1', 'branch-request-1');
    first.db.close();

    const restarted = fixture({ maxRunningTasks: 1 }, new DatabaseSync(path));
    try {
      const reopened = restarted.store.branchReservation('branch-exec-1')
      assert.deepEqual(
        { branchExecutionId: reopened.branchExecutionId, requestId: reopened.requestId, profileId: reopened.profileId,
          submissionId: reopened.submissionId, state: reopened.state, settledAt: reopened.settledAt },
        { branchExecutionId: 'branch-exec-1', requestId: 'branch-request-1', profileId: null,
          submissionId: null, state: 'pending', settledAt: null });
      assert.deepEqual(restarted.store.pendingBranchReservations().map(row => row.requestId), ['branch-request-1']);
      assert.equal(restarted.store.claim(T0 + 200), undefined, 'the restarted worker is still full');
      assert.deepEqual(restarted.store.get(SCOPE, task.id, T0 + 200).waiting, { reason: 'capacity', used: 1, limit: 1 });
      assert.equal(restarted.reserve('branch-exec-2', 'branch-request-2').reason, 'capacity');

      // The reconciliation asks Pi about the exact request. A definite non-admission is what releases the slot; an
      // unbound row is never settled by naming some submission.
      assert.equal(restarted.settle('branch-exec-1', 'branch-request-1',
        { kind: 'submission', submissionId: 'submission-1', status: 'done' }).reason, 'unbound');
      assert.equal(restarted.store.claim(T0 + 300), undefined, 'an unbound submission settles nothing');
      assert.equal(restarted.settle('branch-exec-1', 'branch-request-1',
        { kind: 'not_admitted', requestId: 'branch-request-1' }).released, true);
      assert.deepEqual(restarted.store.pendingBranchReservations(), []);
      assert.equal(restarted.store.claim(T0 + 400).id, task.id);
    } finally { restarted.db.close(); }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('without capacity options a branch reservation is unbounded and the legacy claim is unchanged', () => {
  const { store, db, create, reserve } = fixture();
  try {
    assert.equal(store.maxRunningTasks, undefined);
    for (let index = 0; index < 4; index += 1) {
      assert.equal(reserve(`branch-exec-${index}`, `branch-request-${index}`).admitted, true);
    }
    const tasks = Array.from({ length: 3 }, (_, index) => create({ now: T0 + index }));
    assert.deepEqual(tasks.map((_, index) => store.claim(T0 + 50 + index).id), tasks.map(task => task.id),
      'a branch reservation never becomes a bound nobody configured');
  } finally { db.close(); }
});
