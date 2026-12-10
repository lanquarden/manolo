import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { MAX_QUOTA_COOLDOWN_MS, MIN_QUOTA_COOLDOWN_MS, QUOTA_COOLDOWN_MS, TERMINAL_CAPACITY_MARKER } from '../src/model-retry.mjs';
import { openTaskStore } from '../src/task-store.mjs';
import { PROBE_LEASE_MS } from '../src/profile-health.mjs';
import { installTasks } from '../src/task-tools.mjs';
import { createTaskLoop } from '../src/task-loop.mjs';
import { createWorkerModels } from '../src/worker-runtime.mjs';
import { sealBlueprintSnapshot } from '../src/work-blueprints.mjs';
import { createTaskPod } from '../fixtures/task-pod-harness.mjs';

// R1: the quota circuit breaker. A profile that has confirmed it will not answer until a deadline is *skipped*, not
// retried, and the skip is a ledger fact rather than a memory in one process. The cases below are the ones that decide
// whether the rule is safe, and they are grouped by what they can still break:
//
//   * `profile_health` itself - the clamps on write *and* on read, a past deadline, a corrupt or mis-scaled value, the
//     manual clear, and two writers of one ledger agreeing on one row. This is the plan's highest risk: a row that is
//     too far in the future stalls every admission on a profile while the ledger still looks healthy.
//   * the admission path, through the pod's real Task tools and a real Pi harness: a confirmed failure cools the profile,
//     the next admission on it is refused with a reason and a horizon, a different profile is untouched, the pinned
//     profile is never swapped, and an expired cooldown admits again.
//   * the negatives that protect the existing precision: a bare 429 throttle is still retried and cools nothing, and the
//     attempt budget stays finite and ends in a visible failure.
//   * the schema: additive, idempotent, and a ledger written before the table existed keeps every row it had.

const T0 = 1_700_000_000_000;
// Two named profiles, because the rule is per profile: one cools and the other must not. The ids are the fixture's own, so
// nothing here depends on a deployment's catalog.
const PROFILE = { id: 'review-profile', description: 'review probe', model: 'fixture', provider: 'manolo-fixture' };
const OTHER = { id: 'other-profile', description: 'second probe', model: 'fixture', provider: 'manolo-fixture' };
// The shape `create_task` resolves through: a configured profile names its model in `model.modelId`.
const configured = profile => ({
  id: profile.id, description: profile.description, model: { modelId: profile.model, provider: profile.provider },
});
const PROFILES = new Map([[PROFILE.id, configured(PROFILE)], [OTHER.id, configured(OTHER)]]);
// The model catalog a pod resolves a pinned profile against, as a real worker answers it.
const catalog = { getModel: (provider, modelId) => ({ id: modelId, provider, reasoning: false, input: ['text'] }) };

const iso = epoch => new Date(epoch).toISOString();
const until = async (check, label, ms = 15_000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(5);
  }
  assert.fail(`Timed out: ${label}`);
};
const terminal = (store, id) => until(() => {
  const task = store.get('scope', id);
  return ['done', 'failed', 'cancelled'].includes(task?.status) && task;
}, `terminal Task ${id}`);
const rows = store => store.db.prepare('SELECT count(*) AS n FROM task_ledger').get().n;
const cooldownRow = (store, profileId) => store.db.prepare('SELECT * FROM profile_health WHERE profile_id=?').get(profileId);

// --- the breaker's own state, without a Task ---------------------------------------------------------------

function ledger() {
  const store = openTaskStore(new DatabaseSync(':memory:'));
  return { store, close: () => store.db.close() };
}

test('a cooldown is clamped on write and on read, and a past deadline never blocks', () => {
  const { store, close } = ledger();
  try {
    // Too far in the future is not recorded as asked: the write clamp holds it to the ceiling.
    const far = store.profiles.cool({ profileId: PROFILE.id, until: T0 + 10 * 365 * 24 * 3_600_000, reason: 'probe', now: T0 });
    assert.equal(far.until, T0 + MAX_QUOTA_COOLDOWN_MS, 'a decade is stored as at most an hour');
    assert.equal(far.remainingMs, MAX_QUOTA_COOLDOWN_MS);
    assert.equal(cooldownRow(store, PROFILE.id).cooling_until, T0 + MAX_QUOTA_COOLDOWN_MS);

    // A deadline in the past never blocks, whoever wrote it: a row from before a restart, or one a reader left behind.
    store.db.prepare('UPDATE profile_health SET cooling_until=? WHERE profile_id=?').run(T0 - 1_000, PROFILE.id);
    assert.equal(store.profiles.cooling(PROFILE.id, T0), undefined, 'a past expiry is not a cooldown');

    // A row another build wrote - or somebody edited by hand - is clamped on *read* too, and pulled back once.
    store.db.prepare('UPDATE profile_health SET cooling_until=? WHERE profile_id=?')
      .run(T0 + 10 * 365 * 24 * 3_600_000, PROFILE.id);
    const read = store.profiles.cooling(PROFILE.id, T0);
    assert.equal(read.remainingMs, MAX_QUOTA_COOLDOWN_MS, 'a decade reads as the ceiling, never as a decade');
    assert.equal(cooldownRow(store, PROFILE.id).cooling_until, T0 + MAX_QUOTA_COOLDOWN_MS, 'and the row is corrected');
    assert.deepEqual(store.db.prepare('SELECT profile_id FROM profile_health').all().map(row => row.profile_id), [PROFILE.id],
      'one profile, one row');

    // Past the ceiling the same row no longer blocks: the clamp is a horizon, not a wall.
    assert.equal(store.profiles.cooling(PROFILE.id, T0 + MAX_QUOTA_COOLDOWN_MS + 1), undefined);
  } finally { close(); }
});

test('the standing length is a store setting, which is the one knob the breaker has', () => {
  const store = openTaskStore(new DatabaseSync(':memory:'), { quotaCooldownMs: 5 * 60_000 });
  try {
    // The standing length is what a failure that named no instant gets; a pod that sets it gets its own number.
    assert.equal(store.profiles.cool({ profileId: PROFILE.id, until: undefined, reason: 'probe', now: T0 }).remainingMs,
      5 * 60_000, 'a pod that sets its own cooldown gets it, still under the hour ceiling');
  } finally { store.db.close(); }
});

test('a corrupt or mis-scaled cooling_until never stalls admission', () => {
  const { store, close } = ledger();
  try {
    store.profiles.cool({ profileId: PROFILE.id, until: T0 + 60_000, reason: 'probe', now: T0 });
    // Text where a number belongs: not a cooldown anybody can read, so the profile is admitted and the row is removed -
    // a value this build cannot interpret must not be the reason work stops.
    store.db.prepare("UPDATE profile_health SET cooling_until='not-a-number' WHERE profile_id=?").run(PROFILE.id);
    assert.equal(store.profiles.cooling(PROFILE.id, T0), undefined);
    assert.equal(cooldownRow(store, PROFILE.id), undefined, 'the unreadable row is cleared, not left to poison the next read');

    // A seconds value is 1970 in milliseconds: the same non-blocking answer, and it also re-cools cleanly afterwards.
    store.profiles.cool({ profileId: PROFILE.id, until: T0 + 5 * 60_000, reason: 'probe', now: T0 });
    store.db.prepare('UPDATE profile_health SET cooling_until=? WHERE profile_id=?').run(Math.floor((T0 + 5 * 60_000) / 1_000), PROFILE.id);
    assert.equal(store.profiles.cooling(PROFILE.id, T0), undefined, 'a seconds value is not a millisecond deadline');
    assert.ok(store.profiles.cool({ profileId: PROFILE.id, until: T0 + 5 * 60_000, reason: 'again', now: T0 }).remainingMs > 0);

    // A write that is not a number at all falls back to the standing default rather than to a guess.
    const fallback = store.profiles.cool({ profileId: OTHER.id, until: 'later', reason: 'probe', now: T0 });
    assert.equal(fallback.until, T0 + QUOTA_COOLDOWN_MS);

    // A corrupt row that nobody has read yet does not swallow the next real cooldown: SQLite orders TEXT after every
    // INTEGER, so a "later of the two" upsert would keep the unreadable value for ever without this.
    store.db.prepare("UPDATE profile_health SET cooling_until='garbage' WHERE profile_id=?").run(OTHER.id);
    const rerecorded = store.profiles.cool({ profileId: OTHER.id, until: T0 + 10 * 60_000, reason: 'again', now: T0 });
    assert.equal(rerecorded.remainingMs, 10 * 60_000, 'the new deadline replaces the unreadable one');
  } finally { close(); }
});

test('a deadline SQLite cannot hand back as a number is unreadable, not fatal', () => {
  const { store, close } = ledger();
  try {
    store.profiles.cool({ profileId: PROFILE.id, until: T0 + 60_000, reason: 'probe', now: T0 });
    // Nanoseconds where milliseconds belong: an integer past the safe range. `node:sqlite` raises `ERR_OUT_OF_RANGE` when it
    // has to hand such a value back as a JavaScript number, so an unsafe read would turn every admission on this profile -
    // and every attempt to cool it again - into an exception instead of the "not a cooldown" answer this boundary owes.
    store.db.prepare('UPDATE profile_health SET cooling_until=? WHERE profile_id=?').run(1_700_000_060_000_000_000n, PROFILE.id);
    assert.equal(store.profiles.cooling(PROFILE.id, T0), undefined, 'an unreadable deadline is not a cooldown');
    assert.equal(cooldownRow(store, PROFILE.id), undefined, 'and the row is cleared, not left to poison every later read');
    // A real cooldown still lands afterwards, instead of being swallowed by a row nobody can read.
    assert.equal(store.profiles.cool({ profileId: PROFILE.id, until: T0 + 10 * 60_000, reason: 'again', now: T0 }).remainingMs,
      10 * 60_000, 'the profile cools again after the unreadable row is gone');
  } finally { close(); }
});

test('the cooldown a failure implies is written by the commit that records the failure', () => {
  const { store, close } = ledger();
  try {
    let makes = 0;
    const running = () => {
      const task = store.create({
        owner: 'owner', agent: 'agent', scope: 'scope', originTurnId: 'turn', title: 'fails', input: 'work',
        profile: PROFILE, key: `create-${++makes}`, now: T0,
      });
      const claimed = store.claim(T0);
      assert.equal(claimed.id, task.id);
      assert.equal(store.bindTaskSession({ taskId: task.id, executionId: claimed.execution_id, sessionId: `pi-${task.id}`, now: T0 }), true);
      assert.equal(store.recordAdmission({ taskId: task.id, executionId: claimed.execution_id, submissionId: `sub-${task.id}`, now: T0 }), true);
      return { taskId: task.id, executionId: claimed.execution_id, submissionId: `sub-${task.id}` };
    };
    const settleFailed = (task, key, cooldown, now) => store.settle({
      taskId: task.taskId, executionId: task.executionId, outcome: 'failed', summary: 'Model request failed: quota exceeded',
      key, submissionId: task.submissionId, now, failureCode: 'quota_exhausted', cooldown,
    });

    // One commit writes both facts: the failed row and the profile deadline nothing else has to remember to write.
    const first = running();
    const asked = T0 + 10 * 60_000;
    settleFailed(first, 'settle-1', { profileId: PROFILE.id, taskId: first.taskId, until: asked, reason: 'A model request failed: quota exceeded' }, T0 + 1);
    assert.equal(store.get('scope', first.taskId, T0 + 2).status, 'failed');
    assert.equal(cooldownRow(store, PROFILE.id).cooling_until, asked, 'the deadline landed with the failure');

    // A replay is answered by its receipt, so it cannot push a deadline it already set further out.
    settleFailed(first, 'settle-1', { profileId: PROFILE.id, taskId: first.taskId, until: asked + 3_600_000, reason: 'again' }, T0 + 60_000);
    assert.equal(cooldownRow(store, PROFILE.id).cooling_until, asked, 'a replayed settle never extends the cooldown');

    // The cooldown is the smaller of the two facts: a row nobody can write costs the cooldown and never the failure.
    store.db.exec("CREATE TRIGGER no_cooling BEFORE INSERT ON profile_health BEGIN SELECT RAISE(ABORT, 'injected'); END");
    const second = running();
    settleFailed(second, 'settle-2', { profileId: OTHER.id, taskId: second.taskId, until: T0 + 20 * 60_000, reason: 'probe' }, T0 + 100);
    assert.equal(store.get('scope', second.taskId, T0 + 200).status, 'failed', 'the Task keeps its visible failure');
    assert.equal(cooldownRow(store, OTHER.id), undefined, 'and no half-written cooldown is left behind');
    store.db.exec('DROP TRIGGER no_cooling');
  } finally { close(); }
});

test('a second observation never shortens a cooldown, and two ledgers agree on one row', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-cooldown-'));
  const path = join(dir, 'tasks.sqlite');
  const a = openTaskStore(new DatabaseSync(path));
  const b = openTaskStore(new DatabaseSync(path));
  try {
    a.profiles.cool({ profileId: PROFILE.id, until: T0 + 20 * 60_000, reason: 'first', now: T0 });
    // The second worker sees the first worker's row - the cooldown is the ledger's, not a process's.
    assert.equal(b.profiles.cooling(PROFILE.id, T0).until, T0 + 20 * 60_000);
    // A shorter observation is a no-op: it neither shortens the deadline nor overwrites the reason that set it.
    b.profiles.cool({ profileId: PROFILE.id, until: T0 + 60_000, reason: 'second', now: T0 });
    assert.deepEqual(
      [b.profiles.cooling(PROFILE.id, T0).until, cooldownRow(a, PROFILE.id).reason],
      [T0 + 20 * 60_000, 'first'],
    );
    // The later one extends it, and both handles read the same deadline.
    a.profiles.cool({ profileId: PROFILE.id, until: T0 + 40 * 60_000, reason: 'third', now: T0 });
    assert.equal(b.profiles.cooling(PROFILE.id, T0).until, T0 + 40 * 60_000);
    assert.equal(a.db.prepare('SELECT count(*) AS n FROM profile_health').get().n, 1, 'one profile has one row');

    // The supported manual clear restores admission, and is idempotent.
    assert.equal(b.profiles.clear(PROFILE.id), true);
    assert.equal(a.profiles.cooling(PROFILE.id, T0), undefined);
    assert.equal(b.profiles.clear(PROFILE.id), false);
    // The floor: a cooldown is never shorter than a minute, whatever the caller asks.
    assert.equal(a.profiles.cool({ profileId: PROFILE.id, until: T0 + 1, reason: 'probe', now: T0 }).remainingMs,
      MIN_QUOTA_COOLDOWN_MS);
  } finally {
    a.db.close();
    b.db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('the table is additive and idempotent, and a ledger written before it keeps every row', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-cooldown-'));
  const path = join(dir, 'tasks.sqlite');
  t.after(() => rm(dir, { recursive: true, force: true }));
  // A ledger this build wrote, and one Task in it.
  const first = openTaskStore(new DatabaseSync(path));
  const task = first.create({ owner: 'owner', agent: 'agent', scope: 'scope', originTurnId: 'turn', title: 'before', input: 'work', now: T0 });
  const before = first.db.prepare('SELECT * FROM task_ledger WHERE id=?').get(task.id);
  // What a build without the breaker looks like: the table is simply not there.
  first.db.exec('DROP TABLE profile_health');
  first.db.close();

  const reopened = openTaskStore(new DatabaseSync(path));
  try {
    assert.ok(reopened.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='profile_health'").get(),
      'opening a ledger from before the table gains it');
    assert.equal(reopened.db.prepare('SELECT count(*) AS n FROM profile_health').get().n, 0);
    assert.deepEqual(reopened.db.prepare('SELECT * FROM task_ledger WHERE id=?').get(task.id), before,
      'an existing Task row is untouched by the migration');
  } finally { reopened.db.close(); }
  // Re-opening twice is the same ledger: the migration is a no-op after the first pass.
  const twice = openTaskStore(new DatabaseSync(path));
  try {
    assert.equal(rows(twice), 1);
    assert.ok(twice.profiles.cool({ profileId: PROFILE.id, until: T0 + 60_000, reason: 'after', now: T0 }));
  } finally { twice.db.close(); }
});

// --- the half-open state: one probe at expiry -------------------------------------------------------------
// The measured failure this group exists for: a deadline that simply expired admitted *every* deferred Task at once, so
// three Tasks deferred on one profile produced three admissions in one tick. The lease is the fix, and these are the four
// properties it has to have - one winner, a failed probe extending the window, a successful probe closing it, and a lease
// whose holder died never wedging the breaker.

test('an expired cooldown admits exactly one probe, and the lease defers the rest', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-cooldown-'));
  const path = join(dir, 'tasks.sqlite');
  // Two workers on one database: the claim is the ledger's, so two processes cannot both win it.
  const a = openTaskStore(new DatabaseSync(path));
  const b = openTaskStore(new DatabaseSync(path));
  try {
    const expires = T0 + 10 * 60_000;
    a.profiles.cool({ profileId: PROFILE.id, until: expires, reason: 'probe', now: T0 });
    // Inside the window nobody is admitted, probe or not.
    assert.equal(a.profiles.admit(PROFILE.id, expires - 1, { holder: 'task-a' }).state, 'cooling');
    // At the expiry instant both workers ask at once - the shape that used to admit everything.
    const first = a.profiles.admit(PROFILE.id, expires, { holder: 'task-a' });
    const second = b.profiles.admit(PROFILE.id, expires, { holder: 'task-b' });
    assert.equal(first.state, 'probe', 'the first caller takes the one probe');
    assert.equal(second.state, 'cooling', 'and the second is deferred, as it was before the deadline');
    assert.equal(second.entry.probe.taskId, 'task-a', 'it waits on the probe that is actually in flight');
    assert.equal(second.entry.until, expires + PROBE_LEASE_MS, 'and on that lease, not on a deadline that has passed');
    assert.equal(second.entry.remainingMs, PROBE_LEASE_MS);
    // Every later caller sees the same lease, through the read the create gate uses as well.
    assert.equal(b.profiles.cooling(PROFILE.id, expires + 1_000).probe.taskId, 'task-a');
    assert.equal(a.profiles.admit(PROFILE.id, expires + 1_000, { holder: 'task-c' }).state, 'cooling');

    // A lease whose holder died is not a lock: past its expiry the next caller probes, and only that one.
    const afterLease = expires + PROBE_LEASE_MS + 1;
    assert.equal(a.profiles.admit(PROFILE.id, afterLease, { holder: 'task-c' }).state, 'probe');
    assert.equal(b.profiles.admit(PROFILE.id, afterLease, { holder: 'task-d' }).state, 'cooling',
      'the dead holder cost one lease, not the profile');
    // A healthy profile - no row at all - is admitted without a lease and without a write.
    assert.equal(b.profiles.admit(OTHER.id, afterLease, { holder: 'task-d' }).state, 'admitted');
    assert.equal(cooldownRow(b, OTHER.id), undefined, 'admission of an uncooled profile writes nothing');
  } finally {
    a.db.close();
    b.db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a probe that fails extends the window, and its answer is only the holder\'s to give', () => {
  const { store, close } = ledger();
  try {
    const expires = T0 + 10 * 60_000;
    store.profiles.cool({ profileId: PROFILE.id, until: expires, reason: 'first', now: T0 });
    assert.equal(store.profiles.admit(PROFILE.id, expires, { holder: 'task-a' }).state, 'probe');

    // A Task that does not hold the lease cannot answer for it: the guard is the holder, so a late settle from a Task whose
    // lease expired and was taken over changes nothing.
    assert.equal(store.profiles.settleProbe({ profileId: PROFILE.id, taskId: 'task-z', outcome: 'done', now: expires }), false);
    assert.ok(cooldownRow(store, PROFILE.id), 'the window is still the probe\'s');

    // The probe confirms the window is still closed: the cooldown write extends it, exactly as any failure does, and the
    // lease is released so the profile is deferred by a *deadline* again rather than by a probe nobody is running.
    store.profiles.cool({ profileId: PROFILE.id, until: expires + 20 * 60_000, reason: 'probe failed', now: expires + 1_000 });
    assert.equal(store.profiles.settleProbe({ profileId: PROFILE.id, taskId: 'task-a', outcome: 'failed', now: expires + 1_000 }), true);
    const deferred = store.profiles.admit(PROFILE.id, expires + 2_000, { holder: 'task-b' });
    assert.equal(deferred.state, 'cooling');
    assert.equal(deferred.entry.probe, undefined, 'no probe is in flight; the new deadline is what defers');
    assert.equal(deferred.entry.until, expires + 20 * 60_000, 'the window the failed probe extended');

    // And a probe that produced no answer about the provider releases only the lease: the next caller probes.
    assert.equal(store.profiles.admit(PROFILE.id, expires + 21 * 60_000, { holder: 'task-c' }).state, 'probe');
    assert.equal(store.profiles.settleProbe({ profileId: PROFILE.id, taskId: 'task-c', outcome: 'failed', now: expires + 21 * 60_000 }), true);
    assert.equal(store.profiles.admit(PROFILE.id, expires + 21 * 60_000, { holder: 'task-d' }).state, 'probe',
      'a probe that said nothing about capacity hands the one probe on');
  } finally { close(); }
});

test('a probe that succeeds clears the cooldown for everybody', () => {
  const { store, close } = ledger();
  try {
    const expires = T0 + 10 * 60_000;
    store.profiles.cool({ profileId: PROFILE.id, until: expires, reason: 'first', now: T0 });
    assert.equal(store.profiles.admit(PROFILE.id, expires, { holder: 'task-a' }).state, 'probe');
    assert.equal(store.profiles.settleProbe({ profileId: PROFILE.id, taskId: 'task-a', outcome: 'done', now: expires + 30_000 }), true);
    // No row, so no cooldown and no lease: every deferred Task is admitted, concurrently, exactly as before the failure.
    assert.equal(cooldownRow(store, PROFILE.id), undefined);
    assert.equal(store.profiles.cooling(PROFILE.id, expires + 31_000), undefined);
    assert.deepEqual(['a', 'b', 'c'].map(holder => store.profiles.admit(PROFILE.id, expires + 31_000, { holder }).state),
      ['admitted', 'admitted', 'admitted']);
  } finally { close(); }
});

test('the probe columns are added in place, so a ledger written before the half-open state keeps its rows', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-cooldown-'));
  const path = join(dir, 'tasks.sqlite');
  try {
    const first = openTaskStore(new DatabaseSync(path));
    first.profiles.cool({ profileId: PROFILE.id, until: T0 + 10 * 60_000, reason: 'before', now: T0 });
    // What a build without the probe looks like: the cooldown row exists, the two columns do not.
    first.db.exec('DROP TABLE profile_health');
    first.db.exec(`CREATE TABLE profile_health (profile_id TEXT PRIMARY KEY NOT NULL, cooling_until INTEGER NOT NULL,
      reason TEXT NOT NULL, task_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
    first.db.prepare('INSERT INTO profile_health VALUES (?,?,?,?,?,?)')
      .run(PROFILE.id, T0 + 10 * 60_000, 'before', null, iso(T0), iso(T0));
    first.db.close();

    const reopened = openTaskStore(new DatabaseSync(path));
    try {
      assert.equal(reopened.db.prepare('SELECT count(*) AS n FROM profile_health').get().n, 1, 'the cooldown survives the migration');
      // The migrated row is probeable exactly like a row this build wrote, and the lease lands in the new columns.
      assert.equal(reopened.profiles.admit(PROFILE.id, T0 + 10 * 60_000, { holder: 'task-a' }).state, 'probe');
      assert.equal(cooldownRow(reopened, PROFILE.id).probe_task_id, 'task-a');
    } finally { reopened.db.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

// --- the admission path, through the pod's real Task tools ------------------------------------------------

// One pod: a real ledger, the pod's Task module, a real Pi harness over the fixture provider, and the scheduler the worker
// runs. It mirrors the harness of `test/task-model-retry.test.mjs`, with the one addition this file needs: the model
// catalog and the named profiles a pinned assignment is resolved against, so a Task can be pinned to a profile by id.
const durable = name => import(pathToFileURL(join(import.meta.dirname, `../node_modules/@earendil-works/pi-durable/dist/${name}`)));
const { BACKGROUND_CONTEXT: context } = await import(pathToFileURL(join(import.meta.dirname, '../node_modules/@earendil-works/chord/dist/context/index.js')));
const { Harness, createRegistry } = await durable('index.js');
const { MemoryStorage } = await durable('storage/memory.js');

const TASK_TOOLS = ['report_progress', 'post_inbox', 'finish'];
const QUOTA = '429: {"error":{"code":"insufficient_quota","message":"You exceeded your current quota"}}';

async function fixtureRuntime() {
  const cfg = { mode: 'fixture', agentId: 'agent', relay: 'http://in-process.invalid' };
  const { models, model } = await createWorkerModels(cfg, {});
  const requests = [];
  const fixture = models.getProvider('manolo-fixture');
  const streamSimple = fixture.streamSimple;
  models.setProvider({ ...fixture, streamSimple: (...args) => { requests.push(Date.now()); return streamSimple(...args); } });
  return { cfg, models, model, requests };
}

// `clock` is a number a case can advance, for a path that needs no model retry; the pod runs on real time without one,
// which is what lets Pi's own sleeping retry wake itself (a frozen clock would freeze the deadline it waits for).
async function openPod(t, { retry, clock } = {}) {
  const { cfg, models, model, requests } = await fixtureRuntime();
  const registry = createRegistry();
  const store = openTaskStore(new DatabaseSync(':memory:'));
  const now = clock ? () => clock.now : () => Date.now();
  const tasks = installTasks(registry, {
    store, cfg, model, models, profiles: PROFILES, redact: text => text, now,
    scopeOfTurn: () => ({ owner: 'owner', scope: 'scope' }), scopeOfOwner: owner => ({ owner, scope: 'scope' }),
  });
  const harness = await Harness.open(new MemoryStorage(), {
    models, registry, now,
    settings: () => ({
      extensions: [], followUpMode: 'one-at-a-time', afterFailedRun: 'continue',
      retry: retry ?? { enabled: true, maxRetries: 3, baseDelayMs: 200, maxAgentDelayMs: 2_000 },
    }),
  }, context);
  tasks.attach(harness);
  const loop = createTaskLoop({ store, tasks, now, intervalMs: 0 });
  harness.resume();
  t.after(async () => { await harness.close(context); store.db.close(); });
  return { store, tasks, harness, loop, now, requests, clock: clock ?? { get now() { return Date.now(); } } };
}

// `profile` pins the value on the Task's own row (what `create_task` writes). `blueprintProfile` pins it on the Blueprint
// instead, the shape a Task created before the row-level pin existed carries - and the shape `resolvePinned` reads second.
async function startTask(pod, { title = 'probe', input, profile, blueprintProfile, tools = TASK_TOOLS }) {
  const snapshot = sealBlueprintSnapshot({
    id: 'general', role: 'task', description: 'probe', instructions: 'Probe the breaker.', tools, files: [],
    ...(blueprintProfile && { profile: blueprintProfile }),
  });
  const assignment = pod.store.create({
    owner: 'owner', agent: 'agent', scope: 'scope', originTurnId: 'turn', title, input,
    blueprint: { id: snapshot.id, revision: snapshot.revision }, blueprintSnapshot: snapshot, finishRequired: true,
    ...(profile && { profile }), now: pod.now(),
  });
  const claimed = pod.store.claim(pod.now());
  assert.equal(claimed.id, assignment.id);
  const dispatched = await pod.tasks.dispatch(claimed);
  return { id: assignment.id, outcome: dispatched.outcome, executionId: claimed.execution_id };
}

const skipEvents = (store, taskId) => store.db
  .prepare("SELECT * FROM task_events WHERE task_id=? AND kind='profile' ORDER BY seq").all(taskId);

// The authority `create_task` reads, which is the ledger's and Pi's own record of one admitted Task rather than a stub: an
// Orchestrator Task whose pinned Blueprint offers the tool, admitted through the pod's own dispatch.
const toolApi = (pod, conversationId, taskId) => ({ conversationId, taskId, commit: pod.harness.commit, now: () => pod.clock.now });

async function admittedOrchestrator(pod) {
  const pin = sealBlueprintSnapshot({
    id: 'orchestrator', role: 'task', description: 'Orchestrates', instructions: 'Delegate, then finish.',
    tools: ['create_task', 'finish'], files: [], orchestrator: true,
  });
  const taskId = pod.createTask({
    title: 'Parent', input: 'delegate', finishRequired: true,
    blueprintSnapshot: pin, blueprint: { id: pin.id, revision: pin.revision },
  });
  const claimed = pod.claim();
  assert.equal(claimed.id, taskId);
  assert.equal((await pod.dispatch(claimed)).outcome, 'admitted');
  return { taskId, executionId: claimed.execution_id, conversationId: pod.document(taskId).conversationId };
}

test('a confirmed quota failure cools the profile, and the next admission on it is skipped', async t => {
  const pod = await openPod(t, { clock: { now: T0 } });
  const first = await startTask(pod, { title: 'exhausted', input: `fixture:error:1|${QUOTA}`, profile: PROFILE });
  const failed = await terminal(pod.store, first.id);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.failureCode, 'quota_exhausted');
  assert.equal(pod.requests.length, 1, 'a confirmed exhausted quota is not retried');
  // The cooldown is written after the outcome is authoritative; read it through the same boundary admission reads.
  const cooled = await until(() => pod.store.profiles.cooling(PROFILE.id, pod.now()), 'the profile to cool');
  assert.ok(cooled.until > pod.now());
  assert.ok(cooled.remainingMs <= QUOTA_COOLDOWN_MS);
  assert.equal(cooled.taskId, first.id, 'the row names the Task whose failure set it');

  // The next Task pinned to that profile is not dispatched at all: refused, with a reason and a horizon on its own row.
  const before = pod.requests.length;
  const second = await startTask(pod, { title: 'skipped', input: 'fixture:finish', profile: PROFILE });
  assert.equal(second.outcome, 'blocked');
  assert.equal(pod.requests.length, before, 'no dispatch into a cooling profile');
  const blocked = pod.store.get('scope', second.id);
  assert.equal(blocked.status, 'running', 'a cooldown defers a Task; it never fails one');
  assert.match(blocked.blocked, new RegExp(`${PROFILE.id}`), 'the reason names the profile');
  assert.match(blocked.blocked, new RegExp(iso(cooled.until).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'and when it clears');
  assert.ok(pod.store.task(second.id).next_at > pod.now());
  // Exactly one skip event, which is how `task_events.kind='profile'` counts skipped dispatches.
  assert.equal(skipEvents(pod.store, second.id).length, 1);
  assert.match(skipEvents(pod.store, second.id)[0].text, /cooling down/);

  // A different profile is untouched: the breaker is per profile, never global.
  const third = await startTask(pod, { title: 'other profile', input: 'fixture:finish', profile: OTHER });
  assert.equal(third.outcome, 'admitted');
  await terminal(pod.store, third.id);
  assert.ok(pod.requests.length > before, 'a profile that is not cooling is dispatched exactly as before');
});

test('the profile a Task runs on is cooled whether its own row or its Blueprint pinned it', async t => {
  const pod = await openPod(t, { clock: { now: T0 } });
  // A Task whose profile comes from its Blueprint: there is no row-level pin, so the only answer to "which profile did this
  // run on" is the Blueprint's - the one admission itself refused on.
  const first = await startTask(pod, { title: 'blueprint pin', input: `fixture:error:1|${QUOTA}`, blueprintProfile: PROFILE });
  assert.equal((await terminal(pod.store, first.id)).status, 'failed');
  assert.equal(pod.store.task(first.id).profile_snapshot, null, 'this Task pins no profile of its own');
  assert.equal(pod.store.get('scope', first.id).profile, undefined);
  const cooled = await until(() => pod.store.profiles.cooling(PROFILE.id, pod.now()), 'the profile the Blueprint pinned to cool');
  assert.equal(cooled.taskId, first.id, 'the profile that failed is the profile that is cooled');
  // And the next admission on it is skipped, exactly as it is for a Task that pinned the profile itself.
  const before = pod.requests.length;
  const second = await startTask(pod, { title: 'skipped', input: 'fixture:finish', blueprintProfile: PROFILE });
  assert.equal(second.outcome, 'blocked');
  assert.equal(pod.requests.length, before, 'no dispatch into a cooling profile');
  assert.match(pod.store.get('scope', second.id).blocked, new RegExp(PROFILE.id));
});

test('a bare 429 throttle is still retried inside one submission, and cools nothing', async t => {
  const pod = await openPod(t, { retry: { enabled: true, maxRetries: 3, baseDelayMs: 50, maxAgentDelayMs: 200 } });
  const { id } = await startTask(pod, {
    title: 'throttled', input: `fixture:finish\nfixture:error:1|429 Too Many Requests: rate limit exceeded, retry after 1s`, profile: PROFILE,
  });
  const done = await terminal(pod.store, id);
  assert.equal(done.status, 'done', 'load is retried, not abstained from');
  assert.equal(pod.requests.length, 3, 'the throttled generation, the finish it then calls, and the turn that ends it');
  assert.equal(pod.store.profiles.cooling(PROFILE.id, pod.now()), undefined, 'a throttle is not an exhausted allowance');
  assert.equal(cooldownRow(pod.store, PROFILE.id), undefined);
});

test('a provider-named cooldown is not retried at all, and cools until the instant it names', async t => {
  const pod = await openPod(t, { retry: { enabled: true, maxRetries: 2, baseDelayMs: 20, maxAgentDelayMs: 100 } });
  // The measured blocker: a `429 model_cooldown` is an ordinary 429 to the layer that owns the retry, so the submission used
  // to spend its whole budget inside a window the provider had already closed (3 requests for a budget of 2 retries). The
  // refusal now carries the terminal marker, which is the one input that layer's classifier reads.
  const clears = Date.now() + 20 * 60_000;
  const message = `429 model_cooldown: the model is cooling down until ${iso(clears)}`;
  const { id } = await startTask(pod, { title: 'cooling', input: `fixture:error:all|${message}`, profile: PROFILE });
  const failed = await terminal(pod.store, id);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.failureCode, 'capacity_cooldown', 'the provider closed the window; the kind says so');
  assert.equal(pod.requests.length, 1, 'a confirmed capacity failure is not retried: one attempt, no budget spent');
  assert.match(failed.failure, /model_cooldown/, 'the sentence a reader sees still leads with the provider\'s own words');
  assert.ok(failed.failure.includes(TERMINAL_CAPACITY_MARKER), 'and carries the marker the durable layer treats as terminal');
  const cooled = await until(() => pod.store.profiles.cooling(PROFILE.id, pod.now()), 'the profile to cool');
  assert.equal(cooled.until, clears, 'the deadline the provider named is used as given, not the standing default');
  // And the next dispatch on that profile never leaves the pod.
  const before = pod.requests.length;
  assert.equal((await startTask(pod, { title: 'skipped', input: 'fixture:finish', profile: PROFILE })).outcome, 'blocked');
  assert.equal(pod.requests.length, before);
});

// --- one probe at expiry, through the pod's real dispatch -------------------------------------------------

test('three Tasks deferred on one profile are admitted one probe at a time after the deadline', async t => {
  const pod = await openPod(t, { clock: { now: T0 } });
  // The measured shape of the blocker: one cooling profile, three Tasks deferred on it, all admitted on the first tick
  // after the deadline. One of them probes; the other two keep waiting, and the pod sends exactly one request.
  const first = await startTask(pod, { title: 'exhausted', input: `fixture:error:1|${QUOTA}`, profile: PROFILE });
  await terminal(pod.store, first.id);
  const cooled = await until(() => pod.store.profiles.cooling(PROFILE.id, pod.now()), 'the profile to cool');
  const waiting = [];
  for (const title of ['waited one', 'waited two', 'waited three']) {
    const task = await startTask(pod, { title, input: 'fixture:finish', profile: PROFILE });
    assert.equal(task.outcome, 'blocked', `${title} is deferred inside the window`);
    waiting.push(task);
  }
  const before = pod.requests.length;
  // The deadline passes. All three are due at once - exactly the tick that used to admit all three - and they race for
  // the one probe.
  pod.clock.now = cooled.until + 1;
  const intents = pod.store.dueIntents(pod.now()).filter(intent => waiting.some(task => task.id === intent.id));
  assert.equal(intents.length, 3, 'all three are due');
  const outcomes = await Promise.all(intents.map(intent => pod.tasks.dispatch(intent)));
  assert.deepEqual(outcomes.map(outcome => outcome.outcome).sort(), ['admitted', 'blocked', 'blocked'],
    'one probe, two still deferred - never three admissions in one tick');
  const probing = waiting[intents.findIndex((intent, index) => outcomes[index].outcome === 'admitted')];
  assert.ok(probing, 'one Task was admitted through the probe');
  // The two that lost are told they are waiting on a probe, not on a deadline they could read.
  const losers = waiting.filter(task => task.id !== probing.id);
  for (const loser of losers) {
    assert.match(pod.store.get('scope', loser.id).blocked, /probe/);
    assert.equal(skipEvents(pod.store, loser.id).length, 2, 'one skip event per refused dispatch');
  }
  // The probe succeeds (its input is a plain finish), and that closes the window for everybody.
  await terminal(pod.store, probing.id);
  assert.equal(pod.store.profiles.cooling(PROFILE.id, pod.now()), undefined, 'a successful probe clears the cooldown');
  assert.equal(cooldownRow(pod.store, PROFILE.id), undefined);
  // The two losers kept a local backoff at the lease horizon they were told about; once it is reached they are admitted,
  // and nothing about the probe is left behind to defer them.
  pod.clock.now = pod.store.task(losers[0].id).next_at;
  for (const loser of losers) {
    const owed = pod.store.dueIntents(pod.now()).find(intent => intent.id === loser.id);
    assert.ok(owed, 'the deferred Task is due again');
    assert.equal((await pod.tasks.dispatch(owed)).outcome, 'admitted', 'and it runs on the profile the probe cleared');
    await terminal(pod.store, loser.id);
  }
});

test('a failed probe extends the window, and the Tasks behind it stay deferred', async t => {
  const pod = await openPod(t, { clock: { now: T0 } });
  const first = await startTask(pod, { title: 'exhausted', input: `fixture:error:1|${QUOTA}`, profile: PROFILE });
  await terminal(pod.store, first.id);
  const cooled = await until(() => pod.store.profiles.cooling(PROFILE.id, pod.now()), 'the profile to cool');
  const waiting = await startTask(pod, { title: 'waits', input: 'fixture:finish', profile: PROFILE });
  assert.equal(waiting.outcome, 'blocked');

  // The deadline passes and a Task probes it - and the probe confirms the window is still closed.
  pod.clock.now = cooled.until + 1;
  const probe = await startTask(pod, { title: 'probe', input: `fixture:error:1|${QUOTA}`, profile: PROFILE });
  assert.equal(probe.outcome, 'admitted', 'the expired cooldown admits exactly the one probe');
  const probeFailed = await terminal(pod.store, probe.id);
  assert.equal(probeFailed.failureCode, 'quota_exhausted');

  // The window is a *deadline* again, further out than the one that expired, and the Task that was already waiting is
  // still deferred by it - not by a lease nobody is holding.
  const extended = await until(() => {
    const entry = pod.store.profiles.cooling(PROFILE.id, pod.now());
    return entry && entry.until > cooled.until && !entry.probe && entry;
  }, 'the failed probe to extend the window');
  assert.ok(extended.until > cooled.until);
  assert.equal(cooldownRow(pod.store, PROFILE.id).probe_task_id, null, 'the failed probe released its lease');
  const before = pod.requests.length;
  const owed = pod.store.dueIntents(pod.now()).find(intent => intent.id === waiting.id);
  assert.equal((await pod.tasks.dispatch(owed)).outcome, 'blocked', 'the deferred Task waits for the new deadline');
  assert.equal(pod.requests.length, before, 'and nothing is dispatched into it');
});

test('a lease whose holder died is forfeit, so a crash cannot wedge the breaker', async t => {
  const pod = await openPod(t, { clock: { now: T0 } });
  const first = await startTask(pod, { title: 'exhausted', input: `fixture:error:1|${QUOTA}`, profile: PROFILE });
  await terminal(pod.store, first.id);
  const cooled = await until(() => pod.store.profiles.cooling(PROFILE.id, pod.now()), 'the profile to cool');

  // A process that takes the one probe and dies: the lease is taken, and no answer ever comes for it.
  pod.clock.now = cooled.until + 1;
  assert.equal(pod.store.profiles.admit(PROFILE.id, pod.now(), { holder: 'died-mid-probe' }).state, 'probe');
  assert.equal((await startTask(pod, { title: 'behind the dead probe', input: 'fixture:finish', profile: PROFILE })).outcome,
    'blocked', 'the dead holder\'s lease still defers everybody, briefly');

  // Past the lease the next dispatch probes, so the profile is never closed for ever by a crash.
  pod.clock.now = cooled.until + PROBE_LEASE_MS + 1;
  const after = await startTask(pod, { title: 'probes after the lease', input: 'fixture:finish', profile: PROFILE });
  assert.equal(after.outcome, 'admitted', 'the lease expired, so a later request can probe');
  await terminal(pod.store, after.id);
  assert.equal(cooldownRow(pod.store, PROFILE.id), undefined, 'and its success clears the window');
});

test('an expired cooldown admits again, and clearing it restores admission immediately', async t => {
  const pod = await openPod(t, { clock: { now: T0 } });
  const first = await startTask(pod, { title: 'exhausted', input: `fixture:error:1|${QUOTA}`, profile: PROFILE });
  await terminal(pod.store, first.id);
  const cooled = await until(() => pod.store.profiles.cooling(PROFILE.id, pod.now()), 'the profile to cool');

  // Inside the window: refused. Exactly the same Task row, same profile, so nothing was substituted while it waited.
  const blocked = await startTask(pod, { title: 'waits', input: 'fixture:finish', profile: PROFILE });
  assert.equal(blocked.outcome, 'blocked');
  assert.equal(pod.store.task(blocked.id).profile_snapshot, JSON.stringify(PROFILE));

  // Past the deadline the very same profile is admitted - the cooldown is a horizon, and it expires by itself.
  pod.clock.now = cooled.until + 1;
  const after = await startTask(pod, { title: 'resumed', input: 'fixture:finish', profile: PROFILE });
  assert.equal(after.outcome, 'admitted');
  await terminal(pod.store, after.id);

  // The same Task that was deferred is the one that resumes, and its reason goes with the cooldown: a running row that
  // still said "cooling down" would be counted as paused by the fleet read, and would report a state that has ended.
  assert.match(pod.store.get('scope', blocked.id).blocked, /cooling down/);
  const owed = pod.store.dueIntents(pod.now()).find(intent => intent.id === blocked.id);
  assert.ok(owed, 'the deferred Task still owes its admission');
  assert.equal((await pod.tasks.dispatch(owed)).outcome, 'admitted');
  const resumed = pod.store.get('scope', blocked.id);
  assert.deepEqual([resumed.status, 'blocked' in resumed], ['running', false], 'an admitted Task carries no stale reason');
  await terminal(pod.store, blocked.id);

  // And the manual clear is the other way back: no waiting, and admission is admitted again on the next Task.
  pod.clock.now = cooled.until + 1_000;
  pod.store.profiles.cool({ profileId: PROFILE.id, until: pod.now() + 30 * 60_000, reason: 'probe', now: pod.now() });
  assert.equal((await startTask(pod, { title: 'still cooling', input: 'fixture:finish', profile: PROFILE })).outcome, 'blocked');
  assert.equal(pod.store.profiles.clear(PROFILE.id), true);
  const cleared = await startTask(pod, { title: 'cleared', input: 'fixture:finish', profile: PROFILE });
  assert.equal(cleared.outcome, 'admitted');
});

test('the profile a Task pinned is never swapped for another one', async t => {
  const pod = await openPod(t, { clock: { now: T0 } });
  const first = await startTask(pod, { title: 'exhausted', input: `fixture:error:1|${QUOTA}`, profile: PROFILE });
  await terminal(pod.store, first.id);
  await until(() => pod.store.profiles.cooling(PROFILE.id, pod.now()), 'the profile to cool');

  const before = pod.requests.length;
  const second = await startTask(pod, { title: 'pinned', input: 'fixture:finish', profile: PROFILE });
  assert.equal(second.outcome, 'blocked');
  // Nothing was dispatched - to this profile or to any other - and the assignment still names the profile it was created
  // with. A reroute would show here as a request that ran on a different model.
  assert.equal(pod.requests.length, before);
  assert.deepEqual(JSON.parse(pod.store.task(second.id).profile_snapshot), PROFILE);
  assert.equal(pod.store.get('scope', second.id).profile.id, PROFILE.id);
  assert.equal(skipEvents(pod.store, second.id).length, 1, 'the skip is the ledger record of this dispatch');
  assert.deepEqual(skipEvents(pod.store, first.id), [], 'the Task that did reach a model is not recorded as skipped');
});

test('the attempt budget stays finite: an always-failing stream ends in a visible failure, and cools nothing', async t => {
  const pod = await openPod(t, { retry: { enabled: true, maxRetries: 1, baseDelayMs: 50, maxAgentDelayMs: 200 } });
  const { id } = await startTask(pod, {
    title: 'always failing', input: 'fixture:error:all|upstream stream closed before any chunk carried finish_reason', profile: PROFILE,
  });
  const failed = await terminal(pod.store, id);
  assert.equal(failed.status, 'failed', 'bounded, and never a silent retry loop');
  assert.equal(failed.failureCode, 'transient');
  assert.match(failed.failure, /Model request failed:/, 'the sentence a reader recognises survives');
  assert.equal(pod.requests.length, 2, 'one attempt plus exactly one retry: the budget is the setting, not a hang');
  assert.equal(pod.store.profiles.cooling(PROFILE.id, pod.now()), undefined,
    'a dropped stream is not a confirmed capacity failure, so it cools nothing');
});

test('create_task refuses a cooling profile, writes nothing, and still answers a replayed call', async t => {
  const pod = await createTaskPod(t, { profiles: PROFILES, models: catalog });
  const parent = await admittedOrchestrator(pod);
  const createTask = pod.tasks.orchestrator.tools.find(tool => tool.name === 'create_task');
  const api = toolApi(pod, parent.conversationId, 'create-1');
  // One create that lands, which is the receipt a replay of this call is answered with.
  const first = JSON.parse((await createTask.execute({ title: 'first', task: 'work', profile: PROFILE.id }, api, {})).output[0].text);
  assert.equal(first.status, 'queued');
  const created = rows(pod.store);

  pod.store.profiles.cool({ profileId: PROFILE.id, until: pod.clock.now + 10 * 60_000, reason: 'probe', now: pod.clock.now });
  await assert.rejects(
    () => createTask.execute({ title: 'second', task: 'work', profile: PROFILE.id }, toolApi(pod, parent.conversationId, 'create-2'), {}),
    error => {
      assert.match(error.message, new RegExp(`${PROFILE.id}`), 'the refusal names the profile');
      assert.match(error.message, new RegExp(iso(pod.clock.now + 10 * 60_000)), 'and when it clears');
      assert.match(error.message, new RegExp(OTHER.id), 'and offers the profiles that are not cooling');
      assert.match(error.message, /never swapped/, 'and says plainly that nothing was rerouted');
      return true;
    },
  );
  assert.equal(rows(pod.store), created, 'a refused create writes nothing');

  // The same call again is not a new create: it is the one its operation key already recorded, answered unchanged even
  // though the profile has cooled since. A breaker refuses new work; it never denies an answer the tool already gave.
  const replay = JSON.parse((await createTask.execute({ title: 'first', task: 'work', profile: PROFILE.id }, api, {})).output[0].text);
  assert.equal(replay.id, first.id, 'a replayed create answers the Task it created, not a cooldown refusal');
  assert.equal(rows(pod.store), created, 'and creates nothing a second time');
});

// --- two admissions of one execution ----------------------------------------------------------------------

test('two admissions of one execution cannot both be spent once the profile is cooling', async t => {
  const pod = await createTaskPod(t, { profiles: PROFILES, models: catalog });
  pod.store.profiles.cool({ profileId: PROFILE.id, until: pod.clock.now + 10 * 60_000, reason: 'probe', now: pod.clock.now });
  const id = pod.createTask({ title: 'pinned twice', input: 'work', profile: PROFILE });
  const claimed = pod.claim();
  assert.equal(claimed.id, id);

  const results = await Promise.all([pod.tasks.dispatch(claimed), pod.tasks.dispatch(claimed)]);
  assert.deepEqual(results.map(result => result.outcome), ['blocked', 'blocked']);
  assert.equal(pod.pi.admissions.length, 0, 'neither attempt reached Pi');
  assert.equal(pod.events(id).filter(event => event.kind === 'profile').length, 1,
    'one contiguous skip is one ledger event, not one per attempt');
  assert.equal(pod.row(id).status, 'running', 'the Task is deferred, never failed, and never rerouted');

  // Once the window closes, the scheduler admits it exactly once - the intent is the same one, and no budget was spent.
  pod.clock.advance(10 * 60_000 + 1);
  await pod.pump();
  assert.equal(pod.pi.admissions.length, 1);
  assert.equal(pod.row(id).status, 'running');
  assert.equal(pod.row(id).admitted_submission_id, 'submission-1');
});
