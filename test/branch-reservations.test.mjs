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
//   * a duplicate request returns its own row and never submits again - a pending one is reconciled with Pi before the
//     original is bound, a bound one returns the existing receipt, and a settled one is never admitted at all;
//   * a conflicting identity, or the same request under another profile, is refused without a write;
//   * one Pi submission binds exactly one reservation, before and after that reservation settled;
//   * the slot is returned only by Pi's exact confirmed terminal submission, never by an expiry, a cancellation request,
//     a different submission or a live status - an unbound request needs a definite non-admission;
//   * profile buckets charge a branch to the profile it was reserved for, under the same precedence as a Task;
//   * a Task claim and a branch admission on independent connections cannot both take the last slot, and two connections
//     reserving one request produce one fresh admission;
//   * a pending and a bound reservation survive a restart, keep their slots, and are offered to the restart reconciliation;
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
  const rows = () => store.db.prepare('SELECT count(*) AS n FROM branch_reservations').get().n;
  const row = id => store.db.prepare('SELECT * FROM task_ledger WHERE id=?').get(id);
  return { store, db, create, reserve, bind, settle, reserved, rows, row, key };
}

const taskBlueprint = (profileId, id = 'blueprint-task') => ({
  id, role: 'task', revision: 'r1', profile: { id: profileId, model: `${profileId}-model` },
});

// The fields a decision names. It keeps an assertion about "what the caller is told" from passing by accident when the
// decision also carries a whole reservation projection.
const decision = value => ({
  admitted: value.admitted, replay: value.replay, submit: value.submit, reason: value.reason, field: value.field,
});

test('a branch holds the worker slot against a Task claim and only confirmed evidence returns it', () => {
  const { store, db, create, reserve, settle, reserved } = fixture({ maxRunningTasks: 1 });
  try {
    const task = create();
    const branch = reserve('branch-exec-1', 'branch-request-1');
    assert.deepEqual(decision(branch), { admitted: true, replay: false, submit: true, reason: undefined, field: undefined });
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
  const { db, reserve, bind, settle, reserved } = fixture({ maxRunningTasks: 1 });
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
  } finally { db.close(); }
});

test('a duplicate request returns its own row and never submits again; conflicts are typed and write nothing', () => {
  const { db, reserve, bind, settle, reserved, rows } = fixture({ maxRunningTasks: 1 });
  try {
    const first = reserve('branch-exec-1', 'branch-request-1');
    assert.equal(first.submit, true);

    // A live pending duplicate is the same slot, not a second launch: the caller reconciles the original request with Pi.
    const pending = reserve('branch-exec-1', 'branch-request-1');
    assert.deepEqual(decision(pending), { admitted: true, replay: true, submit: false, reason: 'pending', field: undefined });
    assert.equal(pending.reservation.id, first.reservation.id);
    assert.equal(rows(), 1, 'the duplicate wrote no second row, so it cannot launch a second run');

    // The same request cannot move to another profile: the slot is charged to the profile it was reserved for.
    assert.deepEqual(decision(reserve('branch-exec-1', 'branch-request-1', 'fast')),
      { admitted: false, replay: undefined, submit: undefined, reason: 'conflict', field: 'profile' });
    assert.deepEqual(decision(reserve('branch-exec-1', 'branch-request-1', 'default')),
      { admitted: false, replay: undefined, submit: undefined, reason: 'conflict', field: 'profile' });
    // Either half of the key colliding with a different identity is a typed conflict, never an admission.
    assert.equal(reserve('branch-exec-1', 'branch-request-2').field, 'request');
    assert.equal(reserve('branch-exec-2', 'branch-request-1').field, 'execution');
    assert.equal(rows(), 1);

    // A bound duplicate returns the existing receipt (its submission) and tells the caller not to submit.
    assert.equal(bind('branch-exec-1', 'branch-request-1', 'submission-1').bound, true);
    const boundReplay = reserve('branch-exec-1', 'branch-request-1');
    assert.deepEqual(decision(boundReplay), { admitted: true, replay: true, submit: false, reason: undefined, field: undefined });
    assert.equal(boundReplay.reservation.submissionId, 'submission-1');
    assert.equal(boundReplay.reservation.state, 'bound');

    // Binding binds once: the same submission replays, another one conflicts, silence is not an admission.
    assert.equal(bind('branch-exec-1', 'branch-request-1', 'submission-1').replay, true);
    assert.equal(bind('branch-exec-1', 'branch-request-1', 'submission-2').reason, 'conflict');
    assert.equal(bind('branch-exec-1', 'branch-request-1', undefined).reason, 'unknown');
    assert.equal(bind('branch-exec-2', 'branch-request-2', 'submission-3').reason, 'unknown');

    settle('branch-exec-1', 'branch-request-1', { kind: 'submission', submissionId: 'submission-1', status: 'done' });
    const afterSettlement = reserve('branch-exec-1', 'branch-request-1');
    assert.deepEqual(decision(afterSettlement),
      { admitted: false, replay: true, submit: false, reason: 'settled', field: undefined },
      'a settled request already ran; it is never admitted again');
    assert.equal(afterSettlement.reservation.state, 'settled');
    assert.equal(reserved(), 0);
  } finally { db.close(); }
});

test('a settled not_admitted replay is refused even while the worker is full, so it cannot launch without a slot', () => {
  const { store, db, create, reserve, settle, reserved, rows, row } = fixture({ maxRunningTasks: 1 });
  try {
    reserve('branch-exec-1', 'branch-request-1');
    assert.equal(settle('branch-exec-1', 'branch-request-1',
      { kind: 'not_admitted', requestId: 'branch-request-1' }).released, true);
    // Fill the worker with a Task. The old replay would have been admitted and launched while holding nothing.
    const task = create();
    assert.equal(store.claim(T0 + 100).id, task.id);
    assert.equal(row(task.id).slot_held, 1, 'the Task now holds the worker slot');
    assert.equal(reserved(), 0, 'the settled branch holds nothing');

    const replay = reserve('branch-exec-1', 'branch-request-1');
    assert.deepEqual(decision(replay), { admitted: false, replay: true, submit: false, reason: 'settled', field: undefined });
    assert.equal(rows(), 1, 'a settled replay writes nothing');
    assert.equal(store.db.prepare('SELECT status FROM task_ledger WHERE id=?').get(task.id).status, 'running');
    // A genuinely new request is still refused by capacity: the settled replay gained no exception from being settled.
    assert.equal(reserve('branch-exec-2', 'branch-request-2').reason, 'capacity');
  } finally { db.close(); }
});

test('one Pi submission binds exactly one reservation, before and after that reservation settled', () => {
  const { db, reserve, bind, settle, reserved } = fixture({ maxRunningTasks: 2 });
  try {
    reserve('branch-exec-a', 'branch-request-a');
    reserve('branch-exec-b', 'branch-request-b');
    assert.equal(bind('branch-exec-a', 'branch-request-a', 'submission-1').bound, true);
    // The same identity on another reservation is a typed conflict, and the losing row keeps no submission.
    assert.deepEqual(
      { bound: bind('branch-exec-b', 'branch-request-b', 'submission-1').bound,
        reason: bind('branch-exec-b', 'branch-request-b', 'submission-1').reason,
        field: bind('branch-exec-b', 'branch-request-b', 'submission-1').field },
      { bound: false, reason: 'conflict', field: 'submission' });
    assert.equal(db.prepare('SELECT count(*) AS n FROM branch_reservations WHERE submission_id=?').get('submission-1').n, 1);
    assert.equal(db.prepare("SELECT submission_id FROM branch_reservations WHERE request_id='branch-request-b'").get().submission_id, null);

    // Settling the first does not free its Pi identity: a submission that already ran belongs to no later branch.
    settle('branch-exec-a', 'branch-request-a', { kind: 'submission', submissionId: 'submission-1', status: 'done' });
    const afterSettlement = bind('branch-exec-b', 'branch-request-b', 'submission-1');
    assert.deepEqual(
      { bound: afterSettlement.bound, reason: afterSettlement.reason, field: afterSettlement.field },
      { bound: false, reason: 'conflict', field: 'submission' });
    assert.equal(db.prepare("SELECT submission_id FROM branch_reservations WHERE request_id='branch-request-b'").get().submission_id, null);
    assert.equal(reserved(), 1, 'the second reservation still waits on its own submission');

    // Its own identity binds normally.
    assert.equal(bind('branch-exec-b', 'branch-request-b', 'submission-2').bound, true);
    assert.equal(reserved(), 1, 'the settled first row is not live; the bound second one is');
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
              const admitted = workerData.kind === 'task' ? Boolean(result) : result.submit === true;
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

test('two connections reserving one request produce one fresh admission and no second submission', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-branch-pending-race-'));
  try {
    const path = join(dir, 'harness.sqlite');
    const setup = fixture({ maxRunningTasks: 1 }, new DatabaseSync(path));
    const source = `
      const { parentPort, workerData } = require('node:worker_threads');
      const { DatabaseSync } = require('node:sqlite');
      (async () => {
        const { openTaskStore } = await import(workerData.storeUrl);
        const store = openTaskStore(new DatabaseSync(workerData.path), workerData.options);
        parentPort.postMessage({ ready: true });
        parentPort.once('message', async () => {
          try {
            const decision = store.reserveBranch({
              branchExecutionId: workerData.branchExecutionId, requestId: workerData.requestId, now: workerData.now,
            });
            store.db.close();
            parentPort.postMessage({
              admitted: decision.admitted, replay: decision.replay, submit: decision.submit,
              reason: decision.reason, id: decision.reservation?.id,
            });
          } catch (error) {
            parentPort.postMessage({ error: String((error && error.stack) || error) });
          }
        });
      })().catch(error => parentPort.postMessage({ error: String((error && error.stack) || error) }));
    `;
    const open = () => new Promise((resolve, reject) => {
      const worker = new Worker(source, {
        eval: true,
        workerData: {
          storeUrl: new URL('../src/task-store.mjs', import.meta.url).href, path,
          options: { maxRunningTasks: 1 }, now: T0 + 100,
          branchExecutionId: 'branch-exec-race', requestId: 'branch-request-race',
        },
      });
      worker.once('error', reject);
      worker.once('exit', code => { if (code !== 0) reject(new Error(`worker exited ${code}`)); });
      worker.once('message', message => resolve({ worker, message }));
    });
    const opened = [];
    for (let index = 0; index < 4; index += 1) {
      const { worker, message } = await open();
      assert.deepEqual(message, { ready: true });
      opened.push(worker);
    }
    const results = await Promise.all(opened.map(worker => new Promise((resolve, reject) => {
      worker.once('message', resolve);
      worker.once('error', reject);
      worker.postMessage('go');
    })));
    assert.deepEqual(results.filter(result => result.error !== undefined), []);
    assert.equal(results.filter(result => result.submit === true).length, 1, 'exactly one connection may submit');
    assert.equal(results.filter(result => result.admitted === true).length, 4, 'the rest replay the same row');
    assert.ok(results.filter(result => result.submit === false).every(result => result.replay === true));
    assert.equal(new Set(results.map(result => result.id)).size, 1, 'one row, one identity');
    assert.equal(setup.db.prepare('SELECT count(*) AS n FROM branch_reservations').get().n, 1);
    assert.equal(setup.db.prepare('SELECT count(*) AS n FROM branch_reservations WHERE settled_at IS NULL').get().n, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a pending and a bound reservation survive a restart, hold their slots, and are offered for reconciliation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-branch-restart-'));
  try {
    const path = join(dir, 'tasks.sqlite');
    const first = fixture({ maxRunningTasks: 1 }, new DatabaseSync(path));
    const task = first.create();
    first.reserve('branch-exec-pending', 'branch-request-pending');
    first.db.close();

    // Reopen 1: the unbound reservation is enumerated, holds the slot, and only a definite non-admission releases it.
    const pending = fixture({ maxRunningTasks: 1 }, new DatabaseSync(path));
    const reopenedPending = pending.store.pendingBranchReservations();
    assert.deepEqual(reopenedPending.map(row => [row.requestId, row.state, row.submissionId]),
      [['branch-request-pending', 'pending', null]]);
    assert.equal(pending.store.claim(T0 + 200), undefined, 'the restarted worker is still full');
    assert.equal(pending.reserve('branch-exec-2', 'branch-request-2').reason, 'capacity');
    assert.equal(pending.settle('branch-exec-pending', 'branch-request-pending',
      { kind: 'submission', submissionId: 'submission-1', status: 'done' }).reason, 'unbound');
    assert.equal(pending.store.pendingBranchReservations().length, 1, 'an unbound submission settles nothing');
    assert.equal(pending.store.claim(T0 + 300), undefined);
    assert.equal(pending.settle('branch-exec-pending', 'branch-request-pending',
      { kind: 'not_admitted', requestId: 'branch-request-pending' }).released, true);
    assert.deepEqual(pending.store.pendingBranchReservations(), []);
    assert.equal(pending.store.claim(T0 + 400).id, task.id);
    // Free the slot on the ledger's own terms, then bind a reservation that a later reopen will find.
    pending.store.cancel(SCOPE, task.id, T0 + 500);
    assert.equal(pending.store.dischargeAbort({ taskId: task.id, reason: 'settled', now: T0 + 600 }), true);
    pending.reserve('branch-exec-bound', 'branch-request-bound');
    assert.equal(pending.bind('branch-exec-bound', 'branch-request-bound', 'submission-bound').bound, true);
    pending.db.close();

    // Reopen 2: the bound reservation is enumerated too, and an unknown answer keeps its slot.
    const bound = fixture({ maxRunningTasks: 1 }, new DatabaseSync(path));
    try {
      const reopenedBound = bound.store.pendingBranchReservations();
      assert.deepEqual(reopenedBound.map(row => [row.requestId, row.state, row.submissionId]),
        [['branch-request-bound', 'bound', 'submission-bound']]);
      assert.equal(bound.store.claim(T0 + 700), undefined, 'a bound branch still holds the slot after a restart');
      for (const evidence of [
        undefined,
        { kind: 'submission', submissionId: 'another-submission', status: 'done' },
        { kind: 'submission', submissionId: 'submission-bound', status: 'placed' },
      ]) {
        assert.equal(bound.settle('branch-exec-bound', 'branch-request-bound', evidence).released, false,
          `refused ${JSON.stringify(evidence)}`);
        assert.equal(bound.store.pendingBranchReservations().length, 1, 'an unknown answer keeps the row live');
      }
      const released = bound.settle('branch-exec-bound', 'branch-request-bound',
        { kind: 'submission', submissionId: 'submission-bound', status: 'done' });
      assert.equal(released.released, true);
      assert.deepEqual(bound.store.pendingBranchReservations(), []);
      assert.equal(bound.reserve('branch-exec-next', 'branch-request-next').admitted, true,
        'the released slot is free for the next branch');
    } finally { bound.db.close(); }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('without capacity options a branch reservation is unbounded and the legacy claim is unchanged', () => {
  const { store, db, create, reserve, bind } = fixture();
  try {
    assert.equal(store.maxRunningTasks, undefined);
    for (let index = 0; index < 4; index += 1) {
      assert.equal(reserve(`branch-exec-${index}`, `branch-request-${index}`).admitted, true);
    }
    // The reconciliation read names every unsettled row, bound and pending alike, even with no capacity configured.
    assert.equal(bind('branch-exec-0', 'branch-request-0', 'submission-0').bound, true);
    assert.deepEqual(store.pendingBranchReservations().map(row => row.state).sort(), ['bound', 'pending', 'pending', 'pending']);
    const tasks = Array.from({ length: 3 }, (_, index) => create({ now: T0 + index }));
    assert.deepEqual(tasks.map((_, index) => store.claim(T0 + 50 + index).id), tasks.map(task => task.id),
      'a branch reservation never becomes a bound nobody configured');
  } finally { db.close(); }
});
