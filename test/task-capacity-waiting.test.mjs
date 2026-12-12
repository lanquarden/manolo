// #99, the visible half: why an eligible Task is not being admitted, and what releases it - derived from the admission
// policy the ledger actually applies, projected on the row, forwarded by the relay, and worded by the workspace.
//
// The cases decide whether the note is a fact or a decoration:
//
//   * the concrete numbers are the claim's own: `used` is the reservations `nextClaim` compares and `limit` is the bound
//     the worker was opened with, so a note can never disagree with the claim that refused;
//   * it is a derivation, never a record: a freed slot removes it without anybody writing anything, and an expired retry
//     horizon reduces it to the horizon alone - no stale refusal survives, and no hold is invented;
//   * the rows that must stay silent stay silent: a row holding a slot, an owner-facing block, a scheduled row, a parked
//     question, a terminal row, and every row when no capacity is configured;
//   * profile buckets are named by the bucket the map bounds (including `default`), never by another Task;
//   * a lowered bound is stated as it is (`used` may exceed `limit`) instead of repaired into a ratio;
//   * the delegated projection, the relay's row view and the workspace parser each drop a malformed note rather than
//     printing one nobody wrote, and a legacy row (no note at all) keeps none;
//   * nothing internal crosses: no Task id, title, owner or scope of the reservations appears in a note.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { RELAY_ENV } from '../fixtures/admission.mjs';
import { OWNER_WORKSPACE_LIMITS } from '../src/owner-workspace-contract.mjs';
import { taskListRow } from '../src/owner-workspace.mjs';
import { openTaskStore } from '../src/task-store.mjs';
import { TASKS_TOPIC } from '../src/workspace-events-contract.mjs';
import { createRevisionFeed, openRevisions } from '../src/workspace-revisions.mjs';
import { nextRefreshAt, parseTask, taskFactLines, taskMetaLines } from '../web/features/tasks/model.ts';

const T0 = 1_700_000_000_000;
const SCOPE = 'owner:agent';
const relayPath = fileURLToPath(new URL('../src/relay.mjs', import.meta.url));

function fixture(options = {}, db = new DatabaseSync(':memory:'), prefix = '') {
  const store = openTaskStore(db, options);
  let created = 0;
  let admitted = 0;
  const create = ({ title, profile, notBefore, scope = SCOPE, now } = {}) => {
    created += 1;
    return store.create({
      owner: 'owner', agent: 'agent', scope, originTurnId: 'turn-origin', title: title ?? `Task ${created}`,
      input: 'Do the work.', ...(profile !== undefined && { profile }),
      ...(notBefore !== undefined && { notBefore }), key: `${prefix}create-${created}`, now: now ?? T0 + created,
    });
  };
  // Claim and admit in one step: an admitted submission is what a finish names and what a live reservation is.
  const admit = (now = T0 + 100) => {
    const claimed = store.claim(now);
    assert.ok(claimed, 'the fixture expected a claim');
    const submissionId = `submission-${++admitted}`;
    assert.equal(store.recordAdmission({ taskId: claimed.id, executionId: claimed.execution_id, submissionId, now }), true);
    return { ...claimed, submissionId };
  };
  // The two writes an accepted finish needs: the accepted summary, then the settlement that ends the row and returns its
  // slot. Both are the ledger's own, so the release under test is the release a real finish performs.
  const finish = (task, now) => {
    created += 1;
    store.acceptFinish({
      taskId: task.id, executionId: task.execution_id, summary: 'done', key: `${prefix}finish-${created}`,
      submissionId: task.submissionId, now,
    });
    return store.settle({
      taskId: task.id, executionId: task.execution_id, outcome: 'done', summary: 'done',
      key: `${prefix}settle-${created}`, submissionId: task.submissionId, now: now + 1,
    });
  };
  const note = (id, now) => store.active(SCOPE, now).find(row => row.id === id)?.waiting;
  return { store, db, create, admit, finish, note };
}

const byTitle = (rows, title) => rows.find(row => row.title === title);

test('the note is the bound a claim compares: the reservations now, the limit the worker was opened with', () => {
  const { store, create, admit, finish, note } = fixture({ maxRunningTasks: 2 });
  try {
    const one = create({ title: 'One' });
    const two = create({ title: 'Two' });
    const three = create({ title: 'Three' });
    const runningOne = admit(T0 + 10);
    const runningTwo = admit(T0 + 20);
    assert.deepEqual([runningOne.id, runningTwo.id].sort(), [one.id, two.id].sort());

    // The queued Task states the whole bound it is behind. Neither running Task says anything: each holds one of the slots
    // the note is about, and a worker that is full because of the reader's own Task is not withholding anything from it.
    const full = store.active(SCOPE, T0 + 30);
    assert.deepEqual(byTitle(full, 'Three').waiting, { reason: 'capacity', used: 2, limit: 2 });
    assert.equal('waiting' in byTitle(full, 'One'), false);
    assert.equal('waiting' in byTitle(full, 'Two'), false);

    // A released slot removes the note with no write of its own, and the row the note described is the row the next claim
    // takes. Nothing was recorded at refusal time, so nothing has to be cleared at release time.
    finish(runningOne, T0 + 40);
    assert.equal(note(three.id, T0 + 50), undefined, 'a freed slot left a stale capacity note');
    assert.equal(store.claim(T0 + 60).id, three.id);
  } finally { store.db.close(); }
});

test('a profile bucket is named by the bucket the map bounds, and default covers unprofiled work', () => {
  const { store, create, admit, note } = fixture({ maxRunningTasksByProfile: { overall: 1, fast: 1, default: 1 } });
  try {
    const slow = create({ title: 'Slow', profile: { id: 'overall', model: 'm' } });
    const slowAgain = create({ title: 'Slow again', profile: { id: 'overall', model: 'm' } });
    const fast = create({ title: 'Fast', profile: { id: 'fast', model: 'm' } });
    const plain = create({ title: 'Unprofiled' });
    const admitted = admit(T0 + 10);
    assert.equal(admitted.id, slow.id);

    const rows = store.active(SCOPE, T0 + 20);
    // The same profile is full; the bucket is named. Other buckets are untouched, so a full profile does not hide work
    // that is not charged to it - and the unprofiled Task is charged to `default`, which has room.
    assert.deepEqual(byTitle(rows, 'Slow again').waiting,
      { reason: 'profile', profile: 'overall', used: 1, limit: 1 });
    assert.equal('waiting' in byTitle(rows, 'Fast'), false);
    assert.equal('waiting' in byTitle(rows, 'Unprofiled'), false);
    assert.equal(note(fast.id, T0 + 20), undefined);
    assert.equal(note(plain.id, T0 + 20), undefined);
  } finally { store.db.close(); }
});

test('a released slot with a horizon ahead states only the horizon, and never a bound that is no longer full', () => {
  const { store, create, admit, note } = fixture({ maxRunningTasks: 2 });
  try {
    const withdrawn = create({ title: 'Withdrawn' });
    const live = create({ title: 'Live' });
    const queued = create({ title: 'Queued' });
    const withdrawing = admit(T0 + 10);
    const living = admit(T0 + 20);
    assert.equal(withdrawing.id, withdrawn.id);
    assert.equal(living.id, live.id);
    assert.deepEqual(note(queued.id, T0 + 25), { reason: 'capacity', used: 2, limit: 2 });

    // Pi answered that the submission was never placed: the slot goes back now and the row carries a retry horizon. The
    // bound is no longer full, so the note drops the capacity claim and states the one thing the ledger still knows.
    assert.equal(store.reclaimResubmit({
      taskId: withdrawn.id, executionId: withdrawing.execution_id,
      expectedSubmissionId: withdrawing.submissionId, now: T0 + 30,
    }), true);
    assert.deepEqual(note(withdrawn.id, T0 + 40), { reason: 'retry', retryAt: new Date(T0 + 30 + 2_000).toISOString() });
    assert.equal(note(queued.id, T0 + 40), undefined, 'the freed slot still reported a capacity wait');

    // Past the horizon the note is gone too: it was a time, and the time has passed.
    assert.equal(note(withdrawn.id, T0 + 30 + 2_000), undefined);
  } finally { store.db.close(); }
});

test('a full bound and a horizon together state both, and the horizon is the deferral the refusal wrote', () => {
  const { store, create, admit, finish, note } = fixture({ maxRunningTasks: 2 });
  try {
    const withdrawn = create({ title: 'Withdrawn' });
    const live = create({ title: 'Live' });
    const queued = create({ title: 'Queued' });
    const withdrawing = admit(T0 + 10);
    const living = admit(T0 + 20);
    assert.equal(withdrawing.id, withdrawn.id);
    assert.equal(living.id, live.id);

    // Pi answered that the submission was never placed: the slot goes back now and the row carries the short horizon the
    // dispatch retries on. Both facts are on the row at once - it owes an admission, and the request that would place it
    // is deferred - so the note states the horizon beside the claim.
    assert.equal(store.reclaimResubmit({
      taskId: withdrawn.id, executionId: withdrawing.execution_id,
      expectedSubmissionId: withdrawing.submissionId, now: T0 + 30,
    }), true);
    const retryAt = new Date(T0 + 30 + 2_000).toISOString();
    assert.deepEqual(note(withdrawn.id, T0 + 40), { reason: 'retry', retryAt });

    // The room the withdrawal freed is taken by the queued row, so the bound is full again - and the note on the withdrawn
    // Task says both: the bound is what it is waiting for, and the horizon is when its dispatch will next look.
    assert.equal(store.claim(T0 + 50).id, queued.id);
    assert.deepEqual(note(withdrawn.id, T0 + 60), { reason: 'capacity', used: 2, limit: 2, retryAt });

    // One execution ending is the release: the capacity claim drops, and only the horizon - which is still ahead - stays.
    finish(living, T0 + 70);
    assert.deepEqual(note(withdrawn.id, T0 + 80), { reason: 'retry', retryAt });
    // Past the horizon the note is gone too: it was a time, and the time has passed.
    assert.equal(note(withdrawn.id, T0 + 30 + 2_000), undefined);
  } finally { store.db.close(); }
});

test('the rows the policy does not withhold stay silent, and a worker with no capacity says nothing at all', () => {
  const { store, create, admit, finish, note } = fixture({ maxRunningTasks: 1 });
  const legacy = fixture();
  try {
    const done = create({ title: 'Done' });
    const running = create({ title: 'Running' });
    const scheduled = create({ title: 'Scheduled', notBefore: T0 + 600_000 });
    const eligible = create({ title: 'Eligible' });
    // A terminal row first, so the running Task below is admitted second: the terminal row releases its slot and the
    // queued rows behind it state the bound as it stands.
    finish(admit(T0 + 10), T0 + 20);
    const admitted = admit(T0 + 30);
    assert.equal(admitted.id, running.id);
    assert.equal(store.get(SCOPE, done.id, T0 + 40).status, 'done');

    // A scheduled row waits for its `notBefore`, which is its own field: it is not behind the bound and must not be said
    // to be. A terminal row has no admission to wait for.
    assert.deepEqual(note(eligible.id, T0 + 40), { reason: 'capacity', used: 1, limit: 1 });
    assert.equal(note(scheduled.id, T0 + 40), undefined);
    assert.equal(note(done.id, T0 + 40), undefined);
    assert.equal(note(running.id, T0 + 40), undefined);

    // A parked question returns the slot at once and is waiting for a person, not for capacity: the queued row is due and
    // the parked Task states no hold of either kind.
    const { itemId } = store.park({
      taskId: running.id, executionId: admitted.execution_id, kind: 'question', title: 'Which branch?',
      body: { version: 1, markdown: 'Both branches are candidates.', images: [] }, key: 'park-1',
      submissionId: admitted.submissionId, now: T0 + 50,
    });
    assert.ok(itemId, 'the question did not open');
    assert.equal(note(eligible.id, T0 + 60), undefined, 'the released slot was still reported as a capacity wait');
    assert.equal('waiting' in store.active(SCOPE, T0 + 60).find(row => row.id === running.id), false);

    // The legacy claim - no capacity options - keeps exactly what it had: no note, on any row.
    const legacyOne = legacy.create({ title: 'Legacy one' });
    legacy.create({ title: 'Legacy two' });
    legacy.admit(T0 + 10);
    const legacyRows = legacy.store.active(SCOPE, T0 + 20);
    assert.equal(legacyRows.length, 2);
    assert.equal(legacyRows.some(row => 'waiting' in row), false, 'a worker with no bound invented a hold');
    assert.equal(legacy.store.maxRunningTasks, undefined);
    assert.equal('waiting' in legacy.store.get(SCOPE, legacyOne.id, T0 + 20), false);
  } finally { store.db.close(); legacy.store.db.close(); }
});

test('a lowered bound is stated as it is, and a note names counts and a bucket, never another Task', () => {
  const db = new DatabaseSync(':memory:');
  const raised = openTaskStore(db, { maxRunningTasks: 2 });
  try {
    const one = raised.create({
      owner: 'owner', agent: 'agent', scope: SCOPE, originTurnId: 'turn-origin', title: 'One', input: 'work',
      key: 'create-1', now: T0 + 1,
    });
    const two = raised.create({
      owner: 'owner', agent: 'agent', scope: 'another-owner:agent', originTurnId: 'turn-origin',
      title: 'A stranger’s Task', input: 'work', key: 'create-2', now: T0 + 2,
    });
    raised.create({
      owner: 'owner', agent: 'agent', scope: SCOPE, originTurnId: 'turn-origin', title: 'Queued', input: 'work',
      key: 'create-3', now: T0 + 3,
    });
    for (const [index, task] of [one, two].entries()) {
      const claimed = raised.claim(T0 + 10 + index);
      assert.equal(raised.recordAdmission({
        taskId: claimed.id, executionId: claimed.execution_id, submissionId: `submission-${index}`, now: T0 + 11,
      }), true);
    }
    // The bound is lowered under two live executions. They are left alone, and the queued row states both numbers rather
    // than a ratio that no longer holds: one of those slots is a stranger's Task, and not even its existence is named.
    const lowered = openTaskStore(db, { maxRunningTasks: 1 });
    const row = lowered.active(SCOPE, T0 + 30).find(entry => entry.title === 'Queued');
    assert.deepEqual(row.waiting, { reason: 'capacity', used: 2, limit: 1 });
    assert.deepEqual(Object.keys(row.waiting).sort(), ['limit', 'reason', 'used']);
    const serialized = JSON.stringify(row.waiting);
    assert.equal(serialized.includes(two.id), false);
    assert.equal(serialized.includes(two.title), false);
    assert.equal(serialized.includes('another-owner'), false);
  } finally { db.close(); }
});

test('the detail carries the same note as the list row, and an upgraded ledger derives it from its own reservations', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-capacity-waiting-'));
  try {
    const path = join(dir, 'ledger.db');
    // A worker that already runs one execution, opened again with a bound: the reservation is read from the row, so the
    // queued Task states the bound the reopened worker would apply. This is the restart and the legacy-ledger case in one:
    // `slot_held` is a row fact, and a row an older build left behind is charged exactly as this build charges its own.
    const before = fixture({}, new DatabaseSync(path), 'before-');
    const running = before.create({ title: 'Already running' });
    before.admit(T0 + 10);
    before.db.close();
    const reopened = fixture({ maxRunningTasks: 1 }, new DatabaseSync(path), 'after-');
    try {
      const queued = reopened.create({ title: 'Queued after restart' });
      assert.deepEqual(reopened.note(queued.id, T0 + 30), { reason: 'capacity', used: 1, limit: 1 });
      assert.deepEqual(reopened.store.get(SCOPE, queued.id, T0 + 30).waiting, reopened.note(queued.id, T0 + 30),
        'the detail and the list row disagree about the same Task');
      assert.equal(reopened.store.get(SCOPE, running.id, T0 + 30).waiting, undefined);
    } finally { reopened.db.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('the delegated row forwards the note field by field and drops a malformed one', () => {
  const base = {
    id: 'a'.repeat(32), title: 'Queued', status: 'queued', scheduled: false, createdAt: '2026-01-01T09:00:00.000Z',
  };
  const forwarded = taskListRow({ ...base, waiting: { reason: 'capacity', used: 3, limit: 4 } });
  assert.deepEqual(forwarded.waiting, { reason: 'capacity', used: 3, limit: 4 });
  assert.deepEqual(taskListRow({ ...base, waiting: { reason: 'profile', profile: 'fast', used: 1, limit: 1 } }).waiting,
    { reason: 'profile', profile: 'fast', used: 1, limit: 1 });
  const retryAt = new Date(T0).toISOString();
  assert.deepEqual(taskListRow({ ...base, waiting: { reason: 'retry', retryAt } }).waiting, { reason: 'retry', retryAt });

  // Nothing is repaired into existence: an unknown reason, an impossible count, a bucket that is not a profile id, a
  // timestamp that does not parse and a field that is not an object are each dropped whole - and the rest of the row
  // survives. A note that names a reason without the fields that reason claims is dropped too, not half-sent.
  for (const waiting of [
    { reason: 'hold' }, { reason: 'capacity', used: -1, limit: 0 }, { reason: 'capacity', used: 3 },
    { reason: 'profile', profile: 'Not A Profile', used: 1, limit: 1 }, { reason: 'profile', used: 1, limit: 1 },
    { reason: 'retry', retryAt: 'soon' }, { reason: 'retry' }, { reason: 'capacity', used: '3', limit: 4 },
    'capacity', null,
  ]) {
    const row = taskListRow({ ...base, waiting });
    assert.equal(row === undefined, false);
    assert.equal('waiting' in row, false, `${JSON.stringify(waiting)} was forwarded`);
  }
  // A row with no note at all (every older worker) keeps none rather than gaining an empty one.
  assert.equal('waiting' in taskListRow(base), false);
  // Lowering a bound must not hide previously admitted reservations, even on a large worker.
  const above = { reason: 'capacity', used: 1025, limit: 1 };
  assert.deepEqual(taskListRow({ ...base, waiting: above }).waiting, above);
});

test('the workspace words the note, and a note it cannot word produces no line', () => {
  const retryAt = new Date(T0).toISOString();
  const at = new Date(retryAt).toLocaleString();
  const capacity = parseTask({
    id: 'b'.repeat(32), title: 'Queued', status: 'queued', scheduled: false,
    createdAt: '2026-01-01T09:00:00.000Z', waiting: { reason: 'capacity', used: 4, limit: 4, retryAt },
  });
  const lines = taskFactLines(capacity);
  assert.ok(lines.some(line => line.includes('Waiting for an execution slot (4 of 4 in use); one is released when a running Task finishes or is stopped.')),
    lines.join('\n'));
  assert.ok(lines.some(line => line.includes(`The next admission attempt is at ${at}.`)), lines.join('\n'));
  assert.ok(taskMetaLines(capacity).some(line => line.includes('Waiting for an execution slot')), 'the full block lost the note');

  // A profile bucket is named, and the sentence says what releases the slot that bucket is short of.
  const profile = parseTask({
    id: 'c'.repeat(32), title: 'Queued', status: 'queued', scheduled: false,
    createdAt: '2026-01-01T09:00:00.000Z', waiting: { reason: 'profile', profile: 'reasoning', used: 1, limit: 1 },
  });
  assert.ok(taskFactLines(profile).some(line =>
    line.includes('Waiting for the reasoning profile slot (1 of 1 in use); one is released when a Task on that profile finishes or is stopped.')),
  taskFactLines(profile).join('\n'));

  // A lowered bound is two facts, not a broken ratio.
  const lowered = parseTask({
    id: 'd'.repeat(32), title: 'Queued', status: 'queued', scheduled: false,
    createdAt: '2026-01-01T09:00:00.000Z', waiting: { reason: 'capacity', used: 3, limit: 2 },
  });
  assert.ok(taskFactLines(lowered).some(line => line.includes('(3 in use, 2 allowed)')), taskFactLines(lowered).join('\n'));

  // A retry-only note names the time and nothing about a bound, because nothing about a bound is known.
  const retry = parseTask({
    id: 'e'.repeat(32), title: 'Running', status: 'running', scheduled: false,
    createdAt: '2026-01-01T09:00:00.000Z', waiting: { reason: 'retry', retryAt },
  });
  assert.deepEqual(taskFactLines(retry).filter(line => line.startsWith('The next admission attempt is at ')),
    [`The next admission attempt is at ${at}.`]);

  // A row with no note reads exactly as it did, and an unwordable one says nothing rather than guessing.
  assert.equal(taskFactLines(parseTask({ id: 'f'.repeat(32), title: 'Queued', status: 'queued', scheduled: false }))
    .some(line => line.includes('Waiting for an')), false);
  const unwordable = parseTask({
    id: '1'.repeat(32), title: 'Running', status: 'running', scheduled: false,
    createdAt: '2026-01-01T09:00:00.000Z', waiting: { reason: 'retry', retryAt: 'not-a-time' },
  });
  assert.equal('waiting' in unwordable, false, 'an unparseable retry time was kept as a wait');
});

// The note is worker-wide but a revision is per owner, so a claim that fills the bound and a retry that empties it are
// news to readers whose own rows did not move. Without that announcement a healthy stream (no polling) keeps showing the
// note the first read derived: Bob's wait would appear only on his next unrelated read, and Alice's horizon would keep
// naming a time nothing re-derived.
test('a reservation moving is announced to every owner whose row can carry a note, and a retry horizon is announced too', () => {
  const heard = [];
  const feed = createRevisionFeed({ epoch: 'epoch-000000001', now: () => T0 });
  feed.subscribe(({ scope, topics }) => heard.push({ scope, topics: [...topics] }));
  const store = openTaskStore(new DatabaseSync(':memory:'), { feed, maxRunningTasks: 1 });
  const tasks = owner => openRevisions(store.db).read(owner).tasks;
  try {
    const alice = store.create({
      owner: 'alice', agent: 'agent', scope: 'alice:agent', originTurnId: 'turn',
      title: 'Alice work', input: 'work', key: 'create-alice', now: T0 + 1,
    });
    const bob = store.create({
      owner: 'bob', agent: 'agent', scope: 'bob:agent', originTurnId: 'turn',
      title: 'Bob work', input: 'work', key: 'create-bob', now: T0 + 2,
    });
    const aliceBefore = tasks('alice');
    const bobBefore = tasks('bob');
    assert.equal(store.active('bob:agent', T0 + 5).find(row => row.id === bob.id).waiting, undefined,
      'a bound with room says nothing');

    // Alice's claim fills the worker's only slot. Her own row moves, and Bob's queued row now has a bound to explain: his
    // reader is told in the same commit, without Bob's row moving at all.
    const claimed = store.claim(T0 + 10);
    assert.equal(claimed.id, alice.id);
    assert.equal(tasks('alice'), aliceBefore + 1);
    assert.equal(tasks('bob'), bobBefore + 1, 'the owner whose row did not move was not told the bound filled');
    assert.deepEqual(heard.at(-1), { scope: 'bob', topics: [TASKS_TOPIC] });
    assert.deepEqual(store.active('bob:agent', T0 + 11).find(row => row.id === bob.id).waiting,
      { reason: 'capacity', used: 1, limit: 1 });

    // Pi answers that Alice's submission was never placed: the slot goes back and her row names a retry horizon. Both
    // owners read a different note - Alice the horizon, Bob the absence of a full bound - and both are told.
    const aliceAfterClaim = tasks('alice');
    const bobAfterClaim = tasks('bob');
    assert.equal(store.reclaimResubmit({
      taskId: alice.id, executionId: claimed.execution_id, now: T0 + 20,
    }), true);
    assert.equal(tasks('alice'), aliceAfterClaim + 1, 'the horizon was not announced to its own owner');
    assert.equal(tasks('bob'), bobAfterClaim + 1, 'the freed slot was not announced to the other waiting owner');
    assert.deepEqual(store.active('alice:agent', T0 + 21).find(row => row.id === alice.id).waiting,
      { reason: 'retry', retryAt: new Date(T0 + 20 + 2_000).toISOString() });
    assert.equal(store.active('bob:agent', T0 + 21).find(row => row.id === bob.id).waiting, undefined,
      'the freed slot still reported a capacity wait');

    // Past the horizon the derivation drops the note and no write happens: a read moves nothing, which is why the
    // workspace schedules the one read this fact needs (`nextRefreshAt`).
    const pastHorizon = tasks('alice');
    assert.equal(store.active('alice:agent', T0 + 20 + 2_000).find(row => row.id === alice.id).waiting, undefined);
    assert.equal(tasks('alice'), pastHorizon, 'a read moved a revision');
  } finally { store.db.close(); }
});

test('the workspace schedules one read for the earliest waiting horizon still ahead', () => {
  const row = retryAt => ({
    id: 'f'.repeat(32), title: 'Queued', status: 'queued', scheduled: false,
    ...(retryAt !== undefined && { waiting: { reason: 'retry', retryAt } }),
  });
  const early = new Date(T0 + 5_000).toISOString();
  const late = new Date(T0 + 60_000).toISOString();
  assert.equal(nextRefreshAt([row(late), row(early), row()]), T0 + 5_000);
  // A horizon this clock has passed is still a horizon: the pane reads once more and re-derives it, which is what a slow
  // read or a skewed clock needs. A time this build cannot parse is not one to wait for.
  assert.equal(nextRefreshAt([row(early)]), T0 + 5_000);
  assert.equal(nextRefreshAt([row('not-a-time')]), undefined);
  assert.equal(nextRefreshAt([]), undefined);
});

// A schedule is a field the ledger compares, not a state it enters: the instant a `notBefore` arrives nothing is written,
// yet the row stops being scheduled and the note the worker derives for it can appear. A pane that only waited for a
// `retryAt` would keep "Scheduled for ..." on screen past its own time - and would never show the bound the row then sits
// behind - until some unrelated read happened.
test('a scheduled row is read once when its own time arrives, because nothing is written when it does', () => {
  const store = openTaskStore(new DatabaseSync(':memory:'), { maxRunningTasks: 1 });
  const scope = 'bob:agent';
  const bobRevision = () => openRevisions(store.db).read('bob').tasks;
  try {
    const alice = store.create({
      owner: 'alice', agent: 'agent', scope: 'alice:agent', originTurnId: 'turn',
      title: 'Alice work', input: 'work', key: 'create-alice', now: T0 + 1,
    });
    const notBefore = T0 + 60_000;
    const bob = store.create({
      owner: 'bob', agent: 'agent', scope, originTurnId: 'turn',
      title: 'Bob later', input: 'work', key: 'create-bob', now: T0 + 2, notBefore,
    });
    // The worker's only slot is taken by Alice, so Bob's arrival is an eligible row behind a full bound.
    assert.equal(store.claim(T0 + 10).id, alice.id);
    const before = bobRevision();
    const scheduled = store.active(scope, T0 + 20).find(row => row.id === bob.id);
    assert.equal(scheduled.scheduled, true);
    assert.equal('waiting' in scheduled, false, 'a scheduled row was given a capacity note it does not carry');

    // The row as the browser holds it: the crossing is the one instant the pane can learn the new note from, and the row
    // itself names it. It is not a poll - the timer exists only while a visible row names a time.
    const shown = [parseTask(taskListRow(scheduled))];
    assert.equal(nextRefreshAt(shown), notBefore);

    // The instant passes. The worker derives a note and no longer calls the row scheduled, and nothing was committed.
    const arrived = store.active(scope, notBefore).find(row => row.id === bob.id);
    assert.equal(arrived.scheduled, false);
    assert.deepEqual(arrived.waiting, { reason: 'capacity', used: 1, limit: 1 });
    assert.equal(bobRevision(), before, 'a schedule crossing wrote a revision, so the read was not the only source');
  } finally { store.db.close(); }
});

// A reservation that is reassigned to another model profile keeps its slot but changes the bucket it is charged to, so
// another owner's note can change while `slot_held` stays 1. Announcing only slot movements leaves that owner reading a
// note the ledger has already dropped, because the stream never polls.
test('a held reservation reassigned to another bucket is announced, and one that stays put is not', () => {
  const heard = [];
  const feed = createRevisionFeed({ epoch: 'epoch-000000001', now: () => T0 });
  feed.subscribe(({ scope, topics }) => heard.push({ scope, topics: [...topics] }));
  const store = openTaskStore(new DatabaseSync(':memory:'), {
    feed, maxRunningTasks: 2, maxRunningTasksByProfile: { fast: 1, default: 1 },
  });
  const tasks = owner => openRevisions(store.db).read(owner).tasks;
  try {
    const alice = store.create({
      owner: 'alice', agent: 'agent', scope: 'alice:agent', originTurnId: 'turn',
      title: 'Alice work', input: 'work', key: 'create-alice', now: T0 + 1,
    });
    const bob = store.create({
      owner: 'bob', agent: 'agent', scope: 'bob:agent', originTurnId: 'turn',
      title: 'Bob work', input: 'work', key: 'create-bob', now: T0 + 2,
    });
    const claimed = store.claim(T0 + 10);
    assert.equal(claimed.id, alice.id);
    assert.equal(store.recordAdmission({
      taskId: alice.id, executionId: claimed.execution_id, submissionId: 'submission-1', now: T0 + 11,
    }), true);
    const bobNote = now => store.active('bob:agent', now).find(row => row.id === bob.id).waiting;
    assert.deepEqual(bobNote(T0 + 12), { reason: 'profile', profile: 'default', used: 1, limit: 1 });
    const bobBefore = tasks('bob');
    heard.length = 0;

    // The dispatch resolved Alice's row to `fast`: the same single slot, a different bucket. Bob's default bucket is no
    // longer full, and his reader is told in the same commit although no row of his moved.
    assert.deepEqual(store.acquireSlot({
      taskId: alice.id, executionId: claimed.execution_id, profileId: 'fast', now: T0 + 20,
    }), { held: true, profileId: 'fast' });
    assert.equal(tasks('bob'), bobBefore + 1, 'the owner whose bucket emptied was not told');
    assert.deepEqual(heard.at(-1), { scope: 'bob', topics: [TASKS_TOPIC] });
    assert.equal(bobNote(T0 + 21), undefined, 'the reassigned slot still charged its old bucket');

    // A re-taken slot that lands in the bucket it already charged moves no note, so it announces nothing: a revision
    // counts changes, not refusals to change.
    const bobAfter = tasks('bob');
    heard.length = 0;
    assert.deepEqual(store.acquireSlot({
      taskId: alice.id, executionId: claimed.execution_id, profileId: 'fast', now: T0 + 30,
    }), { held: true, profileId: 'fast' });
    assert.equal(tasks('bob'), bobAfter, 'a reregistration in the same bucket announced a change that did not happen');
    assert.deepEqual(heard, []);
  } finally { store.db.close(); }
});

test('a slot count the wire cannot explain is refused at the boundary, not applied silently', () => {
  const db = new DatabaseSync(':memory:');
  try {
    // The waiting note's counts cross two forwarding layers that cap them; a bound above that number could be applied but
    // never explained, so it is the wiring error a bad slot count already is.
    assert.throws(() => openTaskStore(db, { maxRunningTasks: OWNER_WORKSPACE_LIMITS.slots + 1 }), TypeError);
    assert.throws(() => openTaskStore(db, {
      maxRunningTasksByProfile: { fast: OWNER_WORKSPACE_LIMITS.slots + 1 },
    }), TypeError);
    const accepted = openTaskStore(db, { maxRunningTasks: OWNER_WORKSPACE_LIMITS.slots });
    assert.equal(accepted.maxRunningTasks, OWNER_WORKSPACE_LIMITS.slots);
  } finally { db.close(); }
});

// The relay's own door: a row's note crosses only when every field is what it claims, and the retained `/api/tasks` read
// (the relay's `taskRowView`, not the delegated passthrough) is where that gate lives.
async function startRelay(t, workerRoute) {
  const dataDir = await mkdtemp(join(tmpdir(), 'manolo-capacity-waiting-relay-'));
  const agent = createServer(workerRoute).listen(0, '127.0.0.1');
  await once(agent, 'listening');
  t.after(() => { agent.closeAllConnections(); agent.close(); });
  const config = join(dataDir, 'relay.json');
  await writeFile(config, JSON.stringify({
    agents: { primary: { url: `http://127.0.0.1:${agent.address().port}`, tokenEnv: 'PRIMARY_TOKEN' } },
    owners: { owner: { agent: 'primary', passwordEnv: 'OWNER_PASSWORD' } }, routes: [], inbox: [],
  }));
  const password = 'p'.repeat(32);
  const child = spawn(process.execPath, [relayPath], {
    cwd: fileURLToPath(new URL('../', import.meta.url)), stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH, ...RELAY_ENV, MANOLO_RELAY_CONFIG: config, MANOLO_DATA_DIR: dataDir,
      MANOLO_DEMO: '1', MANOLO_COOKIE_SECURE: '0', MANOLO_WORK_SESSION_AGENT: 'primary',
      PRIMARY_TOKEN: 't'.repeat(32), OWNER_PASSWORD: password, PORT: '0', MANOLO_INTERNAL_PORT: '0',
    },
  });
  t.after(async () => {
    child.kill('SIGKILL');
    await once(child, 'close');
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  let logs = '';
  child.stdout.on('data', chunk => { logs += chunk; });
  child.stderr.on('data', chunk => { logs += chunk; });
  for (let attempt = 0; attempt < 400; attempt += 1) {
    assert.equal(child.exitCode, null, logs);
    const port = /web listening on .*:(\d+)/.exec(logs)?.[1];
    if (port) return { base: `http://127.0.0.1:${port}`, authorization: `Basic ${Buffer.from(`owner:${password}`).toString('base64')}` };
    await sleep(25);
  }
  assert.fail(`Relay did not listen: ${logs}`);
}

test('the relay forwards a valid note on both Task reads and drops a malformed one', { timeout: 60_000 }, async (t) => {
  const waitingId = 'a'.repeat(32);
  const malformedId = 'b'.repeat(32);
  const retryAt = new Date(T0).toISOString();
  const row = (id, waiting) => ({
    id, title: id === waitingId ? 'Queued behind the bound' : 'Malformed note', status: 'queued', scheduled: false,
    createdAt: '2026-01-01T09:00:00.000Z', updatedAt: '2026-01-01T09:00:00.000Z', ...(waiting && { waiting }),
  });
  const valid = { reason: 'capacity', used: 1025, limit: 4, retryAt };
  // A note mixing a valid reason with an impossible bucket and time: it cannot prove its own reason, so it is dropped.
  const rejected = { reason: 'profile', profile: 'Not A Profile', used: 4, limit: 4, retryAt: 'soon' };
  const handler = (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    let payload;
    if (req.headers['x-manolo-owner'] === 'owner') {
      if (url.pathname === '/v1/tasks') {
        payload = { active: [row(waitingId, valid), row(malformedId, rejected)], history: [], blueprints: [] };
      } else if (url.pathname === `/v1/tasks/${waitingId}`) {
        payload = { task: { ...row(waitingId, valid), input: 'Do the work.', items: [], progress: [] }, transcript: [] };
      } else if (url.pathname === `/v1/tasks/${malformedId}`) {
        payload = { task: { ...row(malformedId, rejected), input: 'Do the work.', items: [], progress: [] }, transcript: [] };
      }
    }
    res.writeHead(payload ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload ?? { error: 'not_found' }));
  };
  const { base, authorization } = await startRelay(t, handler);
  const read = path => fetch(new URL(path, base), { headers: { authorization }, signal: AbortSignal.timeout(10_000) });

  // The list and the detail: one note per row, bounded to the fields it carried.
  const list = await (await read('/api/tasks')).json();
  assert.deepEqual(list.active.find(entry => entry.id === waitingId).waiting, valid);
  assert.equal('waiting' in list.active.find(entry => entry.id === malformedId), false,
    'a note that could not prove its reason crossed anyway');
  const detail = await (await read(`/api/tasks/${waitingId}`)).json();
  assert.deepEqual(detail.task.waiting, valid);
  // The workspace parses what crossed and words the same note the ledger derived.
  const parsed = parseTask(list.active.find(entry => entry.id === waitingId));
  assert.ok(taskFactLines(parsed).some(line => line.includes('Waiting for an execution slot (1025 in use, 4 allowed)')));
});
