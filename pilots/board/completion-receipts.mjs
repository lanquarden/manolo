// The first isolated #100 slice: a narrow, pilot-only helper for the **lost completion acknowledgement**
// boundary (verified finish -> publication, and the reply that never came back).
//
// What it is: one durable SQLite receipt per completion operation, written *before* anything is
// published to the Board, plus a reconciliation policy that repairs a lost acknowledgement by reading the
// Board instead of posting again. It is not wired into the worker, the scheduler, the Board projection or
// any runtime path: nothing here dispatches work or admits an execution.
//
// What it is not: a second copy of Board state. A receipt records *this pod's own intent and its own
// outcome* - what exact bytes it committed to publish, under which operation, and what it later proved.
// The Board stays the authority for the task, its epoch, its result and who completed it.
//
// Two identities, both immutable:
//
//   resultCommitment = sha256(canonical({v, submission, body}))
//   operationId      = sha256(canonical({v, board, task, epoch, result}))
//
// The operation identity is scoped by exactly (board, task, claim epoch, submission/result commitment).
// The board is a stable caller-supplied identifier, never the Board's URL: a loopback port changes when the
// service restarts, and an operation that changed its identity across a restart could not be reconciled at
// all. The claim token is not part of the identity and never crosses this boundary: `reconcile` takes the
// claim's *public* metadata (`epoch`, `actor`, `until`), and publication is a caller-supplied closure that
// keeps the token in its own process memory.
//
// Text is not authorship. `publishedTextFor` appends an operation marker to the result body, so a Board
// result can be correlated byte-exactly with one operation - but a marker is copyable, so the marker alone
// never proves this pod wrote anything. `reconcile` therefore separates two questions:
//
//   1. Is the Board's authoritative result *at our epoch* byte-identical to our commitment?
//   2. Does the Board's own `task.completed` event for that epoch name our actor as the completer?
//
// Both are required for `published`. A matching result without a corroborating event is
// `published-unattributed`: the exact bytes are there, authorship is not established, and the note says so
// instead of guessing. A different epoch or different bytes is `superseded`, which never republishes.
//
// A publication is a *reservation*, not a flag. The durable `publishing` marker is written together with an
// opaque reservation token, and every store handle opened on the same receipt file in this process shares one
// registry of live tokens. Leaving `publishing` is a transaction that re-reads the row and requires the token
// that reserved it: a competitor's board failure, a competitor's lease refusal or a competitor's proof is
// refused without writing, so a non-publisher can never release a live attempt. Two overlapping reconcilers
// therefore still send exactly one write. A marker whose token is not live in this process is an interrupted
// attempt - a crash - and is repaired by reading only, as before. Nothing here reads a clock to decide that a
// writer is dead: an old reservation is not a dead one, and a second *process* cannot take over a live one
// (see the pilot README's limitation).

// Nothing untrusted is stored or returned. Reasons come from the closed vocabulary below, notes are fixed
// templates whose only interpolated values are validated integers (epochs, counts), and no error message,
// lease field or Board error code is ever written to a receipt, an attempt row or a caller's output. A
// thrown message can carry anything, including a secret.
import { createHash, randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/** Bumped when the canonical input to either identity changes; old receipts then keep their own identity. */
const IDENTITY_VERSION = 1

/**
 * The synthetic verified-result fixture. It is fixed bytes, not a Manolo execution: the pilot has no
 * runtime, so the "verified result" is pilot content whose only job is to be an immutable, committed-once
 * payload. It carries no timestamp, path, host or token, so its commitment is stable across runs.
 */
export const SYNTHETIC_RESULT_BODY = [
  'pilot verified result (synthetic fixture, not a Manolo execution)',
  'obligation: publish one verified result for one claimed Board task',
  'checks: 3/3 pilot recovery assertions for this operation passed',
  'evidence: pilots/board/recovery.mjs',
].join('\n')

/** The pilot's synthetic submission identity: what the fixture claims was admitted. Never a Pi submission id. */
export const SYNTHETIC_SUBMISSION = 'pilot-submission:verified-result:1'

/**
 * Receipt states. `publishing` is written durably *before* a publication is sent, so two reconcilers cannot
 * both publish and a crash mid-write is visible as an interrupted attempt rather than as a clean receipt.
 * `published` additionally requires the Board's own completion attribution.
 */
export const RECEIPT_STATES = ['prepared', 'publishing', 'published', 'published-unattributed', 'superseded', 'unresolved']
const SETTLED = new Set(['published', 'published-unattributed', 'superseded'])
// Monotone: a settled receipt never moves again, and `publishing` is only ever left for a conclusion.
const ALLOWED = {
  prepared: new Set(['publishing', 'published', 'published-unattributed', 'superseded', 'unresolved']),
  unresolved: new Set(['publishing', 'published', 'published-unattributed', 'superseded', 'unresolved']),
  publishing: new Set(['published', 'published-unattributed', 'superseded', 'unresolved']),
  published: new Set(),
  'published-unattributed': new Set(),
  superseded: new Set(),
}

/**
 * The closed reason vocabulary. Every note below is a fixed template; the only values interpolated are
 * validated integers and this helper's own closed state names, so a Board field, a lease field or a thrown
 * message cannot reach a receipt or a log.
 */
const NOTES = {
  settled: ({ state }) => `already ${state}; nothing was read or written`,
  'board-identity-missing': () => 'no stable board identifier was supplied, so this operation cannot be bound to its board; nothing was read or written',
  'board-identity-mismatch': () => 'the supplied board identifier is not the one this receipt binds; nothing was read or written',
  'no-reader': () => 'no authoritative reader was supplied, so nothing can be proved; nothing was written',
  'board-unreachable': () => 'the board could not be read; no write was sent and this receipt stays repairable',
  'board-empty': () => 'the board returned no task; nothing was read as authority and nothing was written',
  'task-identity-mismatch': () => 'the authoritative read is not the task this receipt binds; nothing was written',
  'task-epoch-unreadable': () => 'the authoritative task carries no readable claim epoch; nothing was written',
  'proved-by-read': ({ epoch }) => `exact correlation at epoch ${epoch}: the authoritative result is this operation's committed bytes and the board's completion event names this operation's actor`,
  'attribution-unavailable': () => "the board holds this operation's exact bytes at this operation's epoch, but no readable completion event attributes the write. No write was sent; the receipt records the uncertainty instead of claiming the effect",
  'attribution-ambiguous': () => "this operation's exact bytes appear at its epoch but the completion records do not agree on who wrote them; no write was sent",
  'attribution-conflict': () => "this operation's exact bytes are the authoritative result at its epoch, but the completion attribution names another actor, so this operation claims nothing; no write was sent",
  'publication-mismatch': () => 'the board answered the publication with a completion of another task, so this operation claims nothing: the attempt is recorded as unverified and nothing more is sent',
  'superseded-foreign-epoch': ({ epoch, taskEpoch }) => `a completion this operation did not publish is authoritative at epoch ${taskEpoch}, while this receipt binds epoch ${epoch}. No write was sent and none will be: identical text is not authorship`,
  'superseded-same-epoch-other-bytes': ({ epoch }) => `a different result settled this operation's epoch ${epoch}. No write was sent and none will be: this operation publishes only its own committed bytes`,
  'task-terminal-not-completed': () => 'the board task has ended in a state no completion of this operation settles; nothing was written',
  'interrupted-publication': () => 'an earlier publication attempt was interrupted before its outcome was recorded. This call only read the board and sent nothing; a later reconcile may publish again only from a confirmed read that this epoch is still open',
  'no-live-lease': ({ epoch }) => `this receipt binds epoch ${epoch} and holds no claim token, so publication needs the live claim of that epoch. A new claim is a new epoch and cannot publish this operation: leave the board's state as authority, or publish under the original claim if it is still held (#54 transfer)`,
  'lease-epoch-invalid': () => 'the supplied lease carries no positive integer epoch; nothing was written',
  'lease-epoch-mismatch': ({ epoch, leaseEpoch }) => `the supplied lease is epoch ${leaseEpoch} and this receipt binds epoch ${epoch}; a newer or older claim cannot publish this operation and nothing was written`,
  'task-epoch-mismatch': ({ epoch, taskEpoch }) => `the authoritative task is at epoch ${taskEpoch} and this receipt binds epoch ${epoch}; a foreign claim holds the task and nothing was written`,
  'lease-expiry-invalid': () => 'the supplied lease carries no readable expiry time; nothing was written',
  'lease-expired': () => 'the lease this operation would publish under has expired; a renewal comes before a publication, so nothing was written',
  'lease-actor-missing': () => 'the supplied lease names no actor, so it cannot be bound to this operation; nothing was written',
  'lease-actor-mismatch': () => 'the supplied lease belongs to another actor than this operation; nothing was written',
  'task-not-claimed': () => "the authoritative task holds no live claim of this operation's epoch; nothing was written",
  'claim-missing': () => "the authoritative task shows no claim at this operation's epoch; nothing was written",
  'claim-actor-mismatch': () => 'the authoritative claim is held by another actor than this operation; nothing was written',
  'claim-expiry-invalid': () => 'the authoritative claim carries no readable expiry; nothing was written',
  'claim-expired': () => 'the authoritative claim has expired; nothing was written',
  'publish-in-flight': () => 'another reconcile holds this receipt\'s publication reservation; this call sent nothing',
  'publication-outcome-unknown': () => 'the publication attempt ended without a usable outcome, so an effect may already be committed. This receipt records the unknown outcome and sends nothing more; the next reconcile reads the board before deciding',
  'board-refused': () => 'the board refused the publication; nothing is claimed as published, and a lost claim is not renewed behind this operation\'s back',
  'accepted-unverified': () => 'the board accepted the write but the authoritative read does not confirm this operation\'s bytes and attribution, so the outcome is recorded as unverified rather than assumed',
}

/** The note for a reason. Only validated integers and closed state names are ever interpolated. */
const noteFor = (reason, values = {}) => NOTES[reason](values)

const hex = (text) => createHash('sha256').update(text, 'utf8').digest('hex')
const iso = (now) => new Date(now).toISOString()
const isText = (value) => typeof value === 'string' && value.length > 0
const isEpoch = (value) => Number.isInteger(value) && value >= 1

/** A timestamp is usable only if it is a string that parses to a finite instant. `NaN` is not a date. */
function instant(value) {
  if (typeof value !== 'string') return null
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

/** The commitment binds the exact submission and the exact result bytes; nothing else goes in. */
export function resultCommitment(submission, body) {
  return hex(JSON.stringify({ v: IDENTITY_VERSION, kind: 'complete', submission, body }))
}

/** The stable operation identity: board, task, claim epoch, immutable submission/result commitment. */
export function operationIdentity({ board, taskId, epoch, resultCommitment: commitment }) {
  if (!isText(board)) throw new Error('an operation needs a stable board identifier (not a URL)')
  if (!isText(String(taskId ?? ''))) throw new Error('an operation needs a task identifier')
  if (!isEpoch(epoch)) throw new Error('an operation needs the positive integer claim epoch it publishes under')
  if (!isText(commitment)) throw new Error('an operation needs a submission/result commitment')
  return hex(JSON.stringify({ v: IDENTITY_VERSION, board, task: String(taskId), epoch, result: commitment }))
}

/** The exact bytes a publication carries: the immutable body plus this operation's correlation marker. */
export function publishedTextFor(body, operationId) {
  return `${body}\n\n[pilot-op ${operationId}]`
}

/**
 * Live publication reservations, keyed by the receipt file and then by operation. Two handles opened on the
 * same file in one process share this registry, so neither can mistake the other's live attempt for a
 * crashed one. It is deliberately not a cross-process lock: the durable marker carries no clock reading and
 * nothing here infers death from elapsed time.
 */
const liveReservations = new Map()

/**
 * Opens the receipt store at `file` - its own SQLite file, never the Board's `local.db` and never the
 * Task ledger's `harness.sqlite`. Every write is one transaction, so a receipt exists either fully or not
 * at all; a caller never touches the handle. The file is pilot state: a previous revision's file must be
 * recreated rather than migrated, because its state set did not include `publishing` and its rows carry no
 * publication reservation.
 */
export function openCompletionReceipts(file) {
  const db = new DatabaseSync(file)
  db.exec('PRAGMA journal_mode = WAL')
  // The receipt is only useful if it survives the crash the operation is about.
  db.exec('PRAGMA synchronous = FULL')
  db.exec(`CREATE TABLE IF NOT EXISTS completion_operations (
    operation_id TEXT PRIMARY KEY NOT NULL,
    board TEXT NOT NULL,
    task_id TEXT NOT NULL,
    epoch INTEGER NOT NULL CHECK (epoch >= 1),
    actor TEXT NOT NULL,
    submission TEXT NOT NULL,
    result_commitment TEXT NOT NULL,
    result_body TEXT NOT NULL,
    published_text TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('prepared','publishing','published','published-unattributed','superseded','unresolved')),
    reason TEXT,
    note TEXT,
    reserve TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`)
  // One claim epoch settles at most once, so one epoch holds at most one completion operation. A second
  // prepare with different bytes is refused rather than silently becoming a second operation.
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS completion_operations_epoch ON completion_operations(board, task_id, epoch)')
  // Append-only: what was attempted, when, and why. This is the "no blind retries" record - an attempt is
  // written before the effect it describes is trusted, and no row ever holds a claim token or an untrusted
  // string.
  db.exec(`CREATE TABLE IF NOT EXISTS completion_attempts (
    seq INTEGER PRIMARY KEY,
    operation_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    outcome TEXT NOT NULL,
    reason TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`)
  db.exec('CREATE INDEX IF NOT EXISTS completion_attempts_operation ON completion_attempts(operation_id, seq)')
  const getOperation = db.prepare('SELECT * FROM completion_operations WHERE operation_id=?')
  const getByEpoch = db.prepare('SELECT operation_id, result_commitment, actor FROM completion_operations WHERE board=? AND task_id=? AND epoch=?')
  const insertOperation = db.prepare(`INSERT INTO completion_operations(operation_id, board, task_id, epoch, actor, submission,
    result_commitment, result_body, published_text, state, reason, note, created_at, updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,'prepared','prepared',NULL,?,?)`)
  const updateState = db.prepare('UPDATE completion_operations SET state=?, reason=?, note=?, reserve=NULL, updated_at=? WHERE operation_id=?')
  const claimPublication = db.prepare(`UPDATE completion_operations SET state='publishing', reason='publishing', note=?, reserve=?, updated_at=?
    WHERE operation_id=? AND state IN ('prepared','unresolved')`)
  const insertAttempt = db.prepare('INSERT INTO completion_attempts(operation_id, kind, outcome, reason, created_at) VALUES(?,?,?,?,?)')
  const selectAttempts = db.prepare('SELECT seq, operation_id, kind, outcome, reason, created_at FROM completion_attempts WHERE operation_id=? ORDER BY seq')
  const selectAll = db.prepare('SELECT * FROM completion_operations ORDER BY created_at, operation_id')
  // The durable `publishing` marker cannot tell "a write is out right now" from "the process that held it
  // died", so the handles in this process also track their own live reservations. A reconcile never clears
  // another call's reservation; only an unowned marker is an interrupted attempt.
  const key = resolve(file)
  if (!liveReservations.has(key)) liveReservations.set(key, { tokens: new Map(), handles: 0 })
  const shared = liveReservations.get(key)
  shared.handles += 1
  const live = shared.tokens
  const owned = new Set()
  let closed = false

  /** Drops this handle's live reservations, as a process exit would. The durable marker stays behind. */
  const releaseOwned = () => {
    for (const operationId of owned) live.delete(operationId)
    owned.clear()
  }

  const attempt = (operationId, kind, outcome, reason, now) => {
    insertAttempt.run(operationId, kind, outcome, String(reason).slice(0, 600), iso(now))
  }
  const transaction = (body) => {
    db.exec('BEGIN IMMEDIATE')
    try {
      const value = body()
      db.exec('COMMIT')
      return value
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  return {
    /**
     * Commits one operation to disk *before* any publication attempt. A replay with the same bytes and the
     * same actor returns the receipt already recorded - the same operation, not a second one. The same epoch
     * with different bytes is refused: that would be a different operation settling a claim that may settle
     * once.
     */
    prepare({ board, actor, taskId, epoch, submission = SYNTHETIC_SUBMISSION, body = SYNTHETIC_RESULT_BODY, now = Date.now() }) {
      if (!isText(actor)) throw new Error('an operation needs the actor that publishes it')
      const commitment = resultCommitment(submission, body)
      const operationId = operationIdentity({ board, taskId, epoch, resultCommitment: commitment })
      const existing = getOperation.get(operationId)
      if (existing) {
        if (existing.result_commitment !== commitment) throw new Error('that operation key is already recorded with another commitment')
        if (existing.actor !== actor) throw new Error('that operation key is already recorded for another actor')
        return existing
      }
      const other = getByEpoch.get(board, String(taskId), epoch)
      if (other) throw new Error('that claim epoch already holds a completion operation')
      const at = iso(now)
      transaction(() => {
        insertOperation.run(operationId, board, String(taskId), epoch, actor, submission, commitment, body, publishedTextFor(body, operationId), at, at)
        attempt(operationId, 'prepare', 'recorded', `prepared ${commitment}; committed to the receipt store before any publication`, now)
      })
      return getOperation.get(operationId)
    },
    read(operationId) {
      return getOperation.get(operationId)
    },
    list() {
      return selectAll.all()
    },
    attempts(operationId) {
      return selectAttempts.all(operationId)
    },
    /**
     * Durably reserves the one publication attempt for this operation, returning the reservation token (or
     * `false` when another attempt already holds it). The CAS is the only way into `publishing`, and the
     * token it returns is the only way back out: a call that does not hold it cannot settle this receipt.
     */
    claimPublication(operationId, { now = Date.now(), note = NOTES['publish-in-flight']() } = {}) {
      return transaction(() => {
        const reserve = randomUUID()
        const result = claimPublication.run(note, reserve, iso(now), operationId)
        if (result.changes !== 1) return false
        live.set(operationId, reserve)
        owned.add(operationId)
        attempt(operationId, 'publish', 'in-flight', 'publication attempt reserved before sending', now)
        return reserve
      })
    },
    /**
     * Whether a live attempt holds this operation's reservation. The question is asked of the whole receipt
     * file in this process, not of one handle, so two handles on the same file agree about it.
     */
    inFlight(operationId) {
      return live.has(operationId)
    },
    /**
     * Records a conclusion with a closed reason code and a fixed-template note. Never takes a claim token.
     *
     * `reserve` is the token `claimPublication` returned, held only by the attempt that took it. The check
     * runs inside the writing transaction against the row as it is now, not as the caller read it earlier:
     * when the row is `publishing` under a live reservation, a call that cannot present that reservation is
     * refused by returning `false` and writing nothing. A marker with no live reservation in this process is
     * an interrupted attempt, and any caller may conclude it - by reading, never by publishing in that call.
     */
    record(operationId, state, { reason = state, note, kind = 'reconcile', outcome = state, now = Date.now(), reserve } = {}) {
      if (!RECEIPT_STATES.includes(state)) throw new Error('unknown receipt state')
      if (!Object.hasOwn(NOTES, reason) && reason !== state) throw new Error('unknown reason code')
      return transaction(() => {
        const current = getOperation.get(operationId)
        if (!current) throw new Error('no such completion operation')
        if (!ALLOWED[current.state].has(state)) throw new Error('illegal receipt transition')
        if (current.state === 'publishing') {
          // Only the attempt that reserved this publication may release it. The reservation's token is the
          // authority; the live registry says whether anybody is still trying to honour it.
          const active = live.has(operationId)
          if (active && (reserve === undefined || reserve !== current.reserve || live.get(operationId) !== current.reserve)) return false
          if (reserve !== undefined && current.reserve !== null && reserve !== current.reserve) return false
        }
        updateState.run(state, reason, String(note ?? '').slice(0, 600), iso(now), operationId)
        attempt(operationId, kind, outcome, `${reason}: ${String(note ?? '').slice(0, 500)}`, now)
        if (state !== 'publishing') {
          live.delete(operationId)
          owned.delete(operationId)
        }
        return getOperation.get(operationId)
      })
    },
    close() {
      if (closed) return
      closed = true
      releaseOwned()
      shared.handles -= 1
      if (shared.handles <= 0) liveReservations.delete(key)
      db.close()
    },
  }
}

/**
 * Who the Board's own event stream says completed this exact result at this exact epoch, as a closed code.
 * `unavailable` is a real answer - a compacted stream, a cursor that starts after the event, an unreadable
 * event route, or no reader at all all mean "authorship cannot be established", and the caller records
 * uncertainty rather than assuming it.
 */
async function attributionOf(readEvents, { taskId, epoch, publishedText, actor }) {
  if (typeof readEvents !== 'function') return 'unavailable'
  let events
  try {
    events = await readEvents()
  } catch {
    return 'unavailable'
  }
  const matching = (Array.isArray(events) ? events : []).filter((event) => event?.type === 'task.completed'
    && String(event?.payload?.id) === String(taskId)
    && event?.payload?.epoch === epoch
    && event?.payload?.result === publishedText)
  if (matching.length === 0) return 'unavailable'
  if (matching.length > 1) return 'ambiguous'
  return matching[0]?.payload?.by?.actor === actor ? 'ours' : 'other'
}

/**
 * Binds the caller's lease to this receipt and to the authoritative claim, and returns a closed reason code
 * when it cannot be bound. A lease is the claim's public metadata (`epoch`, `actor`, `until`); its token
 * stays in the caller's publish closure. Nothing here is stored.
 */
function leaseRefusal(lease, record, task, now) {
  if (!lease || typeof lease !== 'object') return 'no-live-lease'
  if (!isEpoch(lease.epoch)) return 'lease-epoch-invalid'
  if (lease.epoch !== record.epoch) return 'lease-epoch-mismatch'
  if (lease.epoch !== task.epoch) return 'task-epoch-mismatch'
  if (!isText(lease.actor)) return 'lease-actor-missing'
  if (lease.actor !== record.actor) return 'lease-actor-mismatch'
  const expiresAt = instant(lease.until)
  if (expiresAt === null) return 'lease-expiry-invalid'
  if (expiresAt <= now) return 'lease-expired'
  if (task.state !== 'claimed') return 'task-not-claimed'
  const claim = task.claim
  if (!claim || typeof claim !== 'object') return 'claim-missing'
  if (claim.actor !== record.actor) return 'claim-actor-mismatch'
  const claimExpiry = instant(claim.until)
  if (claimExpiry === null) return 'claim-expiry-invalid'
  if (claimExpiry <= now) return 'claim-expired'
  return null
}

/**
 * Reconciles one operation against the Board. It reads first and writes at most once, and only while this
 * process holds the live claim of *the epoch this receipt binds* - the receipt, the lease and the
 * authoritative task epoch must all be equal. Rules, in order:
 *
 *   - a settled receipt does nothing at all: no read, no write (no blind retry, no regression);
 *   - the supplied board identity, the authoritative task identity and the actor are bound before anything
 *     else, so a read of another task can never settle this operation;
 *   - an unreadable Board is `unresolved` with no write, so an outage cannot become a duplicate effect;
 *   - a completed task is repaired by proof, never by republishing: our exact bytes at our epoch plus the
 *     Board's completion attribution is `published`, our bytes without attribution is
 *     `published-unattributed`, anything else is `superseded`;
 *   - an open task publishes once, only after the lease is bound and validated (positive integer epoch
 *     equal to the receipt's and the task's, this operation's actor, a finite future expiry, and an
 *     authoritative claim that has not expired), and only after a durable CAS reserves the attempt;
 *   - a receipt left `publishing` by a crash is repaired by reading only: it never publishes in the same
 *     call;
 *   - a conclusion is one transaction over the row as it is *now*. While a live attempt holds this
 *     operation's reservation, a reconcile that does not hold it writes nothing at all - so a competitor's
 *     outage, its lease refusal or its proof cannot release the attempt that is still out;
 *   - a publication is only accepted when the Board's answer names *this* task, and is only `published`
 *     when the authoritative read and the Board's own attribution agree: a completion event that names
 *     another actor, or several that disagree, leaves the receipt `unresolved` rather than
 *     `published-unattributed`;
 *   - a publication whose reply was lost leaves the receipt `unresolved` and the effect unknown: the next
 *     reconcile reads the Board before deciding, which is what makes a lost acknowledgement repairable
 *     without a second effect.
 *
 * `publish(record)` is the caller's closure and holds the claim token in the caller's memory; the token
 * never crosses this boundary. The returned object carries a closed `reason` and a fixed-template `note`,
 * never a Board field, a lease field or a thrown message.
 */
export async function reconcile(store, operationId, { board, readTask, readEvents, lease, publish, now = Date.now() } = {}) {
  const record = store.read(operationId)
  if (!record) throw new Error('no such completion operation')
  const result = (state, reason, posted = 0, values = {}) => ({ operationId, state, reason, posted, note: noteFor(reason, { state, epoch: record.epoch, ...values }) })
  if (SETTLED.has(record.state)) return result(record.state, 'settled')
  // A live attempt by this process owns the receipt until it concludes. Another reconciler does nothing at
  // all here - not even a read - because settling would clear the reservation and let a third call send a
  // second write while the first is still out.
  if (record.state === 'publishing' && store.inFlight(operationId)) return result('publishing', 'publish-in-flight')
  // The token a successful CAS returns. Only the attempt that holds it may conclude this receipt.
  let reserve
  const settle = (state, reason, { kind = 'reconcile', outcome = reason, posted = 0, values = {} } = {}) => {
    let recorded
    try {
      recorded = store.record(operationId, state, { reason, note: noteFor(reason, { state, epoch: record.epoch, ...values }), kind, outcome, now, reserve })
    } catch (error) {
      // This call read the receipt before another reconcile settled it. Settling is monotone, so the only
      // honest answer is the one the receipt already holds; anything else is a real illegal transition and
      // is rethrown.
      const current = store.read(operationId)
      if (current && SETTLED.has(current.state)) return result(current.state, 'settled')
      throw error
    }
    // Refused: a live publication owns the receipt, so this call's conclusion - a competing refusal, an
    // outage or a proof - was not written and nothing is released.
    if (recorded === false) return result('publishing', 'publish-in-flight')
    return result(state, reason, posted, values)
  }

  // Identity binds before any read: a missing or foreign board identity could otherwise settle this
  // operation against another board's task.
  if (!isText(board)) return settle('unresolved', 'board-identity-missing', { outcome: 'refused' })
  if (board !== record.board) return settle('unresolved', 'board-identity-mismatch', { outcome: 'refused' })
  if (typeof readTask !== 'function') return settle('unresolved', 'no-reader', { outcome: 'refused' })

  // A crash mid-publication leaves this state with no live owner. It is repaired by reading only, never by
  // publishing in the same call.
  const interrupted = record.state === 'publishing'

  let task
  try {
    task = await readTask()
  } catch {
    return settle('unresolved', 'board-unreachable')
  }
  if (!task || typeof task !== 'object') return settle('unresolved', 'board-empty')
  if (String(task.id) !== record.task_id) return settle('unresolved', 'task-identity-mismatch', { outcome: 'refused' })
  if (!isEpoch(task.epoch)) return settle('unresolved', 'task-epoch-unreadable', { outcome: 'refused' })

  if (task.state === 'completed') {
    const epochMatches = task.epoch === record.epoch
    const textMatches = task.result === record.published_text
    if (!epochMatches) return settle('superseded', 'superseded-foreign-epoch', { values: { taskEpoch: task.epoch } })
    if (!textMatches) return settle('superseded', 'superseded-same-epoch-other-bytes')
    const attribution = await attributionOf(readEvents, { taskId: record.task_id, epoch: record.epoch, publishedText: record.published_text, actor: record.actor })
    if (attribution === 'ours') return settle('published', 'proved-by-read', { outcome: 'published' })
    if (attribution === 'unavailable') return settle('published-unattributed', 'attribution-unavailable', { outcome: 'published-unattributed' })
    return settle('unresolved', attribution === 'ambiguous' ? 'attribution-ambiguous' : 'attribution-conflict', { outcome: 'uncertain' })
  }
  if (task.state === 'failed' || task.state === 'canceled') return settle('unresolved', 'task-terminal-not-completed')

  if (interrupted) return settle('unresolved', 'interrupted-publication', { outcome: 'repaired-by-read' })

  const refusal = leaseRefusal(lease, record, task, now)
  if (refusal) {
    const values = refusal === 'lease-epoch-mismatch' || refusal === 'task-epoch-mismatch'
      ? { taskEpoch: task.epoch, leaseEpoch: isEpoch(lease?.epoch) ? lease.epoch : undefined }
      : {}
    return settle('unresolved', refusal, { outcome: 'refused', values })
  }

  // The durable CAS: concurrent or re-entered reconcilers cannot both send the one publication.
  reserve = store.claimPublication(operationId, { now })
  if (!reserve) return result('publishing', 'publish-in-flight')

  let answer
  try {
    answer = await publish(record)
  } catch {
    return settle('unresolved', 'publication-outcome-unknown', { kind: 'publish', outcome: 'unknown', posted: 1 })
  }
  // An accepted answer has to be *this* task's completion: an answer about another task says nothing about
  // this operation, so it is not treated as a refusal and not treated as a publication either.
  const answered = Boolean(answer) && answer.status >= 200 && answer.status < 300
  if (answered && answer.json?.task?.task?.id !== undefined && String(answer.json.task.task.id) !== String(record.task_id)) {
    return settle('unresolved', 'publication-mismatch', { kind: 'publish', outcome: 'unverified', posted: 1 })
  }
  const accepted = answered && answer.json?.task?.task?.state === 'completed'
  if (!accepted) return settle('unresolved', 'board-refused', { kind: 'publish', outcome: 'refused', posted: 1 })
  // The write was accepted, but a receipt is only proof after the authoritative read and the board's own
  // attribution agree - the same rule the lost-acknowledgement path uses.
  let after
  try {
    after = await readTask()
  } catch {
    return settle('unresolved', 'accepted-unverified', { kind: 'publish', outcome: 'unverified', posted: 1 })
  }
  if (String(after?.id) !== record.task_id || after?.state !== 'completed' || after?.epoch !== record.epoch || after?.result !== record.published_text) {
    return settle('unresolved', 'accepted-unverified', { kind: 'publish', outcome: 'unverified', posted: 1 })
  }
  const attribution = await attributionOf(readEvents, { taskId: record.task_id, epoch: record.epoch, publishedText: record.published_text, actor: record.actor })
  if (attribution === 'ours') return settle('published', 'proved-by-read', { kind: 'publish', outcome: 'published', posted: 1 })
  if (attribution === 'unavailable') return settle('published-unattributed', 'attribution-unavailable', { kind: 'publish', outcome: 'published-unattributed', posted: 1 })
  // A completion event naming another actor contradicts this operation's own accepted write. That is
  // unresolved, not published: the visible bytes match, authorship does not.
  return settle('unresolved', attribution === 'ambiguous' ? 'attribution-ambiguous' : 'attribution-conflict', { kind: 'publish', outcome: 'uncertain', posted: 1 })
}
