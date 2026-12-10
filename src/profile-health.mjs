// Which model profiles are cooling down, and until when. It is a boundary beside the ledger, built the same way
// `src/task-wait.mjs` is: one small table, `CREATE TABLE IF NOT EXISTS` inside an immediate transaction, a handful of methods
// (`cooling`, `admit`, `cool`, `settleProbe`, `clear`), and no new Task status, no new Task tool, and no second lifecycle. A
// cooling profile is not a Task state - it is a fact about a *profile*, shared by every Task that would use it. The extra
// exports are the same writes without their own transaction, because a Task's failure and the cooldown it implies - and a
// probe's answer and the Task outcome it produced - are one ledger commit.
//
// **Why the ledger and not the process.** The measured waste was 14 of 16 quota failures on one profile, 9 of them within
// an hour of an earlier one, and 10 dead in 15-34 s: three attempts at a window the provider had already closed. A
// per-process memo would forget it on every restart and could not be seen by the worker that dispatches next. So the
// cooldown is a row, written by whichever worker observed the failure, read by every admission, and queryable after the
// fact - which is also what makes the decision measurable instead of inferred.
//
// **The unit is epoch milliseconds**, the same as `task_ledger.next_at`, `not_before` and every other instant in this
// ledger, and `cooling()` compares it against the `now` the caller passes rather than reading a clock of its own - which
// is what lets a test own time. The risk this file exists to make impossible is stated in the plan as the highest of the
// change: one row whose `cooling_until` is in the wrong unit, or pasted from another year, stalling all admission on a
// profile while the ledger still looks healthy. So the value is clamped **twice**:
//
//   * on write, to `[now + a minute, now + maxCooldownMs]`, so no writer can record a deadline further than an hour out;
//   * on read, to `now + maxCooldownMs`, so a row written by another build - or edited by hand, which is how a bad
//     cooldown is cleared - cannot block admission past that ceiling either. A row that is not a safe integer (a value
//     stored as text, a float, a seconds value that is 1970 in milliseconds) is *not* a cooldown: it is removed and the
//     profile is admitted, because the failure that matters here is refusing work on a value nobody can interpret.
//
// A past deadline never blocks and needs no special case beyond the comparison: `cooling()` answers nothing unless
// `cooling_until > now`. An expired row is left where it is - the next failure overwrites it, and `clear()` deletes it.
//
// **The half-open state: one probe at expiry.** A deadline that simply expires admits *every* deferred Task at once - the
// measured shape was three Tasks deferred on one profile, three admissions on the first tick after the deadline, three
// attempts into a window nobody had checked yet. So an expired row is not closed and not open: it is *probeable*, and the
// admission gate asks `admit()` for the one decision that matters at that instant.
//
// The first caller after the deadline takes a **lease** on the profile - `probe_task_id` names the Task holding it and
// `probe_until` is when the lease is forfeit - inside `BEGIN IMMEDIATE`, with the claim itself filtered by
// `cooling_until <= now AND (probe_until IS NULL OR probe_until <= now)`. Two processes claiming at once serialise on the
// database: the first UPDATE changes one row, the second changes none, and the loser is told the profile is cooling (it
// reads the winner's lease and defers exactly as it deferred before). No in-memory flag, no second table, no lock.
//
// The lease is released by the probe's own answer, in the same ledger commit as that answer (`store.settle`): a `done`
// probe deletes the row - the window is open, admission is unconditional again - and a failed probe clears the lease and
// lets the cooldown write beside it extend the deadline, so every other deferred Task waits for the *new* deadline. A
// probe that ends any other way clears only the lease: it was not an answer about the profile, so the next caller probes.
//
// The lease length is the one risk this half-open state adds, and it is bounded two ways. It must outlive a probe's first
// request - the measured failures died in 15-34 s and a healthy first answer arrives in seconds - or a healthy profile
// would be probed twice for no reason. And it must not outlive a dead holder for long, because a process that takes the
// lease and dies wedges the profile until the lease expires; that is the closest this design gets to the failure the whole
// file is written against, so it is a *lease* and never a lock. Five minutes is both: longer than any attempt that could
// still be in flight, equal to the longest horizon the scheduler waits before looking at a Task again
// (`MAX_START_BACKOFF_MS` in `src/task-tools.mjs`), so a holder that died is re-probed within one scheduling horizon.
// It is one constant rather than a setting: an operator who shortens it would re-open the window sooner and an operator
// who lengthens it would pay more for a crash, and neither is a decision a deployment makes per pod.
//
// **Concurrency.** Two workers can observe the same cooldown at once, and the write is a single upsert inside
// `BEGIN IMMEDIATE`: the row either exists afterwards or was already further out. The update only applies when the new
// deadline is *later* than the stored one, so a second observer cannot shorten a cooldown the first one recorded, and
// two simultaneous observations of one burst produce one row and one deadline, never two. Nothing here spends a budget:
// the cooldown is a deadline, not a counter, so there is no budget to double-spend - the bounded retry budget that a
// Task can exhaust lives in `src/model-retry.mjs` and is the provider's own attempt count, not this table.
//
// **Clearing it.** `clear()` deletes the row, which is the supported manual get-out: the table is new, nothing else reads
// it, and `DELETE FROM profile_health` is the same operation. It is a write like any other and is announced nowhere,
// because a profile's cooling is not a Task row the owner can see move.

import { withImmediateTransaction } from './sqlite.mjs';
import { MAX_QUOTA_COOLDOWN_MS, MIN_QUOTA_COOLDOWN_MS, QUOTA_COOLDOWN_MS } from './model-retry.mjs';

const PROFILE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_REASON = 300;
const MAX_TASK_ID = 64;
const SAFE_MAX = BigInt(Number.MAX_SAFE_INTEGER);
const SAFE_MIN = BigInt(Number.MIN_SAFE_INTEGER);

// How long the one probe of an expired cooldown holds the profile (see the header for why five minutes, and why this is a
// constant and not a knob).
export const PROBE_LEASE_MS = 5 * 60_000;

// What a stored `cooling_until` means, read safely. The column is declared INTEGER, SQLite stores whatever it is given
// (INTEGER, REAL, TEXT) and `node:sqlite` **throws** `ERR_OUT_OF_RANGE` on an integer it cannot hand back as a JavaScript
// number - so a value pasted in nanoseconds, or a row written by another build, would otherwise turn every admission on
// that profile into an exception instead of the "not a cooldown" answer this file exists to give. A value that is not an
// integral millisecond instant this process can represent is `undefined`: unreadable, and never a reason to stop work.
function deadline(value) {
  if (typeof value === 'bigint') return value >= SAFE_MIN && value <= SAFE_MAX ? Number(value) : undefined;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  return undefined;
}

export function createProfileHealth({ db, cooldownMs = QUOTA_COOLDOWN_MS, maxCooldownMs = MAX_QUOTA_COOLDOWN_MS } = {}) {
  // A boundary's setting, not a Task's: one number for this pod, checked once so a caller cannot hand in a cooldown that
  // is longer than its own ceiling or shorter than nothing.
  if (!Number.isSafeInteger(cooldownMs) || cooldownMs < 1) throw new TypeError('cooldownMs must be a positive integer');
  if (!Number.isSafeInteger(maxCooldownMs) || maxCooldownMs < cooldownMs) {
    throw new TypeError('maxCooldownMs must be an integer of at least cooldownMs');
  }
  withImmediateTransaction(db, () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS profile_health (
        profile_id TEXT PRIMARY KEY NOT NULL,
        cooling_until INTEGER NOT NULL,
        reason TEXT NOT NULL,
        task_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    // The probe lease is a later column on a table that already shipped, added in place the way every later column of this
    // ledger is (`src/task-store.mjs`): a database written before the half-open state gains the two columns on the next
    // start, and a build without them ignores them, which is the rollback's behaviour.
    const columns = new Set(db.prepare('PRAGMA table_info(profile_health)').all().map(column => column.name));
    if (!columns.has('probe_task_id')) db.exec('ALTER TABLE profile_health ADD COLUMN probe_task_id TEXT');
    if (!columns.has('probe_until')) db.exec('ALTER TABLE profile_health ADD COLUMN probe_until INTEGER');
  });

  // Read integers as BigInt so a value outside the safe range is *returned* rather than throwing out of the statement,
  // and let `deadline()` decide what is readable. This is the only read of the column, so one setting covers it.
  const stored = db.prepare('SELECT * FROM profile_health WHERE profile_id=?');
  stored.setReadBigInts(true);
  // Later-of-the-two upsert: a re-observation extends a cooldown and never shortens it, and it carries the reason and the
  // Task that produced the later deadline. The `created_at` of the row is the first time this profile was cooled.
  const upsert = db.prepare(`INSERT INTO profile_health (profile_id, cooling_until, reason, task_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(profile_id) DO UPDATE SET cooling_until=excluded.cooling_until, reason=excluded.reason,
      task_id=excluded.task_id, updated_at=excluded.updated_at
    WHERE excluded.cooling_until > profile_health.cooling_until`);
  const remove = db.prepare('DELETE FROM profile_health WHERE profile_id=?');
  // The probe claim is one statement, so the decision and the write cannot be separated: the WHERE clause is what says the
  // cooldown has expired and no live lease is held, and a claim that matched nothing is a profile somebody else is probing.
  const claimProbe = db.prepare(`UPDATE profile_health SET probe_task_id=?, probe_until=?, updated_at=?
    WHERE profile_id=? AND cooling_until <= ? AND (probe_until IS NULL OR probe_until <= ?)`);
  // A probe's answer, guarded by the holder: a lease that expired and was taken over is not this Task's to release.
  const releaseProbe = db.prepare(`UPDATE profile_health SET probe_task_id=NULL, probe_until=NULL, updated_at=?
    WHERE profile_id=? AND probe_task_id=?`);
  const clearProbed = db.prepare('DELETE FROM profile_health WHERE profile_id=? AND probe_task_id=?');

  const iso = epoch => new Date(epoch).toISOString();
  const view = (record, until) => record && ({
    profileId: record.profile_id,
    until,
    reason: record.reason,
    ...(record.task_id && { taskId: record.task_id }),
    createdAt: record.created_at,
    updatedAt: record.updated_at,
  });

  function validProfileId(profileId) {
    if (typeof profileId !== 'string' || !PROFILE_ID.test(profileId)) {
      throw Object.assign(new TypeError('A profile id is required'), { statusCode: 400 });
    }
    return profileId;
  }

  // The write clamp. A non-finite `until` is not a deadline anybody meant, so the standing default is used for it rather
  // than a guess at what the caller intended; either way the row lands inside the ceiling. The floor is a minute: a
  // confirmed exhaustion whose failures took 15-34 s to die is never a sub-minute state, so a deadline shorter than that -
  // including the `Retry-After` such a message tends to carry, which is throttle wording - is raised to it.
  function clamp(until, now) {
    const floor = now + MIN_QUOTA_COOLDOWN_MS;
    const ceiling = now + maxCooldownMs;
    const value = Number(until);
    if (!Number.isSafeInteger(value)) return Math.min(now + Math.max(cooldownMs, 1), ceiling);
    return Math.min(Math.max(value, floor), ceiling);
  }

  // The read clamp, as a pure decision: what is true at `now`, and what the row would have to become for the ledger to
  // agree with it. It answers what is *true now*, so a stored deadline beyond the ceiling is reported as the ceiling and
  // pulled back to it once, after which the row is inside the clamp like any other. A row this process cannot read as a
  // millisecond instant is reported as *not cooling* and removed: a corrupt cooldown must never be the reason work stops.
  function evaluate(record, now) {
    if (!record) return {};
    const until = deadline(record.cooling_until);
    if (until === undefined) return { corrupt: true };
    const ceiling = now + maxCooldownMs;
    if (until > ceiling) return { entry: { ...view(record, ceiling), remainingMs: ceiling - now }, clampTo: ceiling };
    if (until <= now) {
      // Expired. A live lease is the one probe already in the window, and it is the only thing that defers anybody: a
      // caller reading this entry waits for the probe's answer or its expiry, whichever comes first.
      const lease = record.probe_until === null || record.probe_until === undefined
        ? undefined : deadline(record.probe_until);
      if (lease !== undefined && lease > now) {
        return {
          entry: {
            ...view(record, lease), remainingMs: lease - now,
            probe: { until: lease, ...(record.probe_task_id && { taskId: record.probe_task_id }) },
          },
        };
      }
      return {};
    }
    return { entry: { ...view(record, until), remainingMs: until - now } };
  }

  // The write that makes the ledger agree with the read clamp, when `evaluate` says it does not. It is a separate
  // transaction because the reader may already be inside one (`cool` is), and a nested BEGIN IMMEDIATE is an error
  // rather than a savepoint in this codebase.
  function repair(record, now, decision) {
    if (decision.corrupt) return withImmediateTransaction(db, () => remove.run(record.profile_id));
    if (decision.clampTo !== undefined) {
      // The comparison binds the value exactly as it was stored (BigInt included), so the corrective write can only land
      // on the row the read saw.
      return withImmediateTransaction(db, () => db.prepare(
        'UPDATE profile_health SET cooling_until=?, updated_at=? WHERE profile_id=? AND cooling_until=?')
        .run(decision.clampTo, iso(now), record.profile_id, record.cooling_until));
    }
    return undefined;
  }

  // The write itself, without a transaction of its own: the caller already owns one, which is what lets a Task's failure
  // and the cooldown it implies land in the same ledger commit (`src/task-store.mjs` `settle`). `cool` below is the same
  // write for callers that are not inside a transaction.
  function record({ profileId, until, reason, taskId, now = Date.now() }) {
    const id = validProfileId(profileId);
    const text = String(reason ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, MAX_REASON);
    if (!text) throw Object.assign(new TypeError('A cooldown needs a reason'), { statusCode: 400 });
    const target = typeof taskId === 'string' && taskId.length > 0 && taskId.length <= MAX_TASK_ID ? taskId : null;
    // A row this build cannot read as a millisecond instant is removed first. The upsert's own guard compares deadlines,
    // and SQLite orders TEXT after every INTEGER, so a corrupt value would otherwise win that comparison and refuse the
    // write for ever - the profile would stay "cooling" to nobody and "not cooling" to everyone. An integer past the
    // safe range is unreadable in the same way: `deadline` answers `undefined` for it.
    const current = stored.get(id);
    if (current && deadline(current.cooling_until) === undefined) remove.run(id);
    const coolingUntil = clamp(until, now);
    upsert.run(id, coolingUntil, text, target, iso(now), iso(now));
    // Read back rather than assume: the upsert keeps a later deadline, so the row may be further out than this call
    // asked for, and the caller is told what is actually stored.
    return evaluate(stored.get(id), now).entry;
  }

  // One read: what is true about this profile at `now`, and whether there is a row at all. The repair is the same one
  // `cooling` has always done, kept in one place so admission and the probe claim see one answer.
  function look(profileId, now) {
    const storedRow = stored.get(profileId);
    if (!storedRow) return { exists: false };
    const decision = evaluate(storedRow, now);
    if (decision.corrupt || decision.clampTo !== undefined) repair(storedRow, now, decision);
    return { exists: !decision.corrupt, entry: decision.entry };
  }

  // The probe's answer, written inside the ledger commit that records it (`src/task-store.mjs` `settle`): a successful
  // probe closes the window for everybody, and a probe that produced no answer hands the one probe to the next caller so
  // the profile is never left half-open with nobody probing it. Only the holder may do either.
  function settleProbe({ profileId, taskId, outcome, now = Date.now() }) {
    const id = validProfileId(profileId);
    const holder = typeof taskId === 'string' ? taskId.slice(0, MAX_TASK_ID) : '';
    return outcome === 'done'
      ? clearProbed.run(id, holder).changes === 1
      : releaseProbe.run(iso(now), id, holder).changes === 1;
  }

  return {
    // The read half of the admission gate: is this profile cooling at `now`, and for how much longer. A profile whose
    // cooldown has expired but whose one probe is still in flight answers with the *lease* - that is what defers the other
    // deferred Tasks until the probe reports or its lease is forfeit.
    cooling(profileId, now = Date.now()) {
      if (typeof profileId !== 'string' || !PROFILE_ID.test(profileId)) return undefined;
      return look(profileId, now).entry;
    },

    // The write half: the one decision an admission makes, taken atomically. `admitted` means the profile has no cooldown
    // at all; `probe` means this caller won the single lease on an expired one (and may therefore call the model);
    // `cooling` means it waits, with the entry naming the instant to look again.
    //
    // The read and the claim are two statements on purpose: a profile with no row - every dispatch of a healthy profile -
    // is answered without a write, and only an expired row is ever claimed. The claim's own WHERE clause is the decision,
    // so a second caller that read the same expired row wins nothing and is answered from the winner's lease.
    admit(profileId, now = Date.now(), { holder } = {}) {
      if (typeof profileId !== 'string' || !PROFILE_ID.test(profileId)) return { state: 'admitted' };
      const before = look(profileId, now);
      if (!before.exists) return { state: 'admitted' };
      if (before.entry) return { state: 'cooling', entry: before.entry };
      const leaseUntil = now + PROBE_LEASE_MS;
      const taken = withImmediateTransaction(db, () => claimProbe
        .run(typeof holder === 'string' ? holder.slice(0, MAX_TASK_ID) : '', leaseUntil, iso(now), profileId, now, now)
        .changes === 1);
      if (taken) return { state: 'probe', profileId, leaseUntil };
      // Somebody else claimed between the read and the write: answer with their lease, exactly as if this call had read it.
      const after = look(profileId, now);
      return after.entry ? { state: 'cooling', entry: after.entry } : { state: 'admitted' };
    },

    // Record a confirmed capacity failure. `until` is clamped here and the row is extended, never shortened, so the caller
    // may pass the instant the provider named, the standing default, or a value it is not sure about.
    cool(args) {
      return withImmediateTransaction(db, () => record(args));
    },

    // The same write for a caller that already holds the ledger's write transaction (the failure and its cooldown are one
    // commit). It is not the public way in - `cool` is - and every other caller must use that one.
    recordWithinTransaction: record,

    // The probe's answer for a caller that is *not* inside a transaction: an admission that took the lease and then
    // refused for a reason that says nothing about the provider hands it back instead of holding the profile for it.
    settleProbe(args) {
      return withImmediateTransaction(db, () => settleProbe(args));
    },

    // The same write inside the ledger's transaction, where a Task's own outcome and the probe it held are one commit.
    settleProbeWithinTransaction: settleProbe,

    // The supported manual clear, and the operation a rollout uses to undo a bad row.
    clear(profileId) {
      const id = validProfileId(profileId);
      return withImmediateTransaction(db, () => remove.run(id).changes === 1);
    },
  };
}
