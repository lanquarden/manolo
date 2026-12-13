// The third isolated #100 slice: **claim -> admission reconciliation**, **live Pi fencing through
// stale Board lease**, and **delivery receipt reconciliation / Board outage exposure**.
//
// It is standalone pilot code, not wired into the Manolo worker, scheduler, Board projection, or any
// runtime path. It composes with the real `openTaskStore` (`src/task-store.mjs`, including #99
// `maxRunningTasks`), real `@earendil-works/pi-durable` (`Harness`), and real `@vercel/board` 0.75.0
// over loopback HTTP.
//
// Three invariants govern this helper:
//
//   1. Durable pre-admission binding + deterministic Pi `requestId`:
//      Before admitting to Pi, the receipt store binds `(boardId, boardTaskId, claimEpoch, actor,
//      workerId, localTaskId, executionId, requestId)` in its own SQLite file. `requestId` is derived
//      deterministically from `(boardId, boardTaskId, claimEpoch)` so a crash between Pi's
//      `conversation.admit()` and `store.recordAdmission()` reconciles to the exact same Pi
//      submission rather than starting a second run. Holding a Board claim never bypasses #99
//      `maxRunningTasks` capacity.
//
//   2. Live Pi fencing and worker-ownership sovereignty:
//      Board lease expiry alone does not prove a Pi submission stopped. Stale epoch writes are fenced
//      at both the local ledger (`submissionFence`) and the Board (`409 claim_lost`), and a new
//      claimant (`epoch 2`) is refused from resuming or hijacking the previous worker's parked local
//      session (`worker-ownership-mismatch`). Reconciling/aborting epoch 1's stale submission leaves
//      epoch 2's claim and execution completely untouched.
//
//   3. Delivery receipt proof + outage exposure:
//      Reading a Board Inbox or Board message alone is never delivery proof; delivery receipts settle
//      only from Pi's durable submission identity (`task_conversation_receipts`). Board outages (503 /
//      unreachable) preserve verified local outcomes without replaying completed side effects and expose
//      `unresolved` with explicit safe operator choices rather than silent indefinite retries.
//
// Security discipline: no Board claim token, untrusted error message, or Board field is ever stored in
// SQLite or returned in a note. Every reason and operator choice comes from a closed vocabulary, and
// every note is a fixed template interpolating only validated integers and closed state names.
import { createHash, randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const IDENTITY_VERSION = 1

export const ADMISSION_STATES = Object.freeze([
  'prepared',
  'admitting',
  'admitted',
  'deferred-capacity',
  'superseded',
  'aborted',
  'unresolved',
])

export const DELIVERY_STATES = Object.freeze([
  'prepared',
  'delivering',
  'delivered',
  'unresolved',
  'superseded',
])

export const SAFE_OPERATOR_CHOICES = Object.freeze([
  'inspect-board-state',
  'reconcile-on-recovery',
  'verify-pi-submission',
  'abandon-epoch-if-expired',
  'abort-stale-submission',
  'confirm-delivery-via-pi',
])

const ADMISSION_SETTLED = new Set(['superseded', 'aborted'])
const DELIVERY_SETTLED = new Set(['delivered', 'superseded'])

const ADMISSION_ALLOWED = {
  prepared: new Set(['admitting', 'deferred-capacity', 'superseded', 'aborted', 'unresolved']),
  'deferred-capacity': new Set(['admitting', 'deferred-capacity', 'superseded', 'aborted', 'unresolved']),
  admitting: new Set(['admitted', 'deferred-capacity', 'superseded', 'aborted', 'unresolved']),
  unresolved: new Set(['admitting', 'admitted', 'deferred-capacity', 'superseded', 'aborted', 'unresolved']),
  admitted: new Set(['superseded', 'aborted', 'unresolved']),
  superseded: new Set(),
  aborted: new Set(),
}

const DELIVERY_ALLOWED = {
  prepared: new Set(['delivering', 'delivered', 'unresolved', 'superseded']),
  unresolved: new Set(['delivering', 'delivered', 'unresolved', 'superseded']),
  delivering: new Set(['delivered', 'unresolved', 'superseded']),
  delivered: new Set(),
  superseded: new Set(),
}

const NOTES = {
  prepared: ({ epoch }) => `admission receipt prepared for claim epoch ${epoch} before any Pi admission`,
  'delivery-prepared': ({ epoch }) => `delivery receipt prepared for claim epoch ${epoch} before any Conversation admission`,
  admitting: ({ epoch }) => `admission attempt reserved for claim epoch ${epoch}`,
  delivering: ({ epoch }) => `delivery attempt reserved for claim epoch ${epoch}`,
  settled: ({ state }) => `already ${state}; nothing was admitted or written`,
  'already-admitted': ({ epoch }) => `claim epoch ${epoch} is already admitted and verified against local ledger and Pi submission`,
  admitted: ({ epoch }) => `claim epoch ${epoch} bound to local execution and reconciled to one Pi submission`,
  'reconciled-from-pi': ({ epoch }) => `interrupted admission for claim epoch ${epoch} reconciled to existing Pi submission with zero duplicate runs`,
  'reconciled-from-ledger': ({ epoch }) => `admission receipt for claim epoch ${epoch} repaired from local ledger submission proof`,
  'interrupted-admission': () => 'an earlier admission attempt was interrupted; recovery reads local ledger and Pi before admitting',
  'interrupted-delivery': () => 'an earlier delivery attempt was interrupted; recovery reads Pi submission proof before admitting',
  'admission-in-flight': () => 'another reconcile holds this admission reservation; nothing was sent',
  'delivery-in-flight': () => 'another reconcile holds this delivery reservation; nothing was sent',
  'board-identity-missing': () => 'no stable board identifier was supplied; nothing was read or admitted',
  'board-identity-mismatch': () => 'the supplied board identifier does not match this receipt; nothing was read or admitted',
  'worker-ownership-mismatch': () => 'refused cross-worker operation: only the owning actor and worker may bind, admit, or resume this local session',
  'no-board-reader': () => 'no authoritative Board reader was supplied; nothing was admitted',
  'board-unreachable': () => 'the Board could not be reached; verified local state is preserved and operator choices are exposed',
  'board-503': () => 'the Board answered 503 during renewal or delivery; verified local state is preserved without replaying side effects',
  'board-claim-lost': ({ epoch }) => `the Board refused epoch ${epoch} with claim_lost; local verified state is preserved and this epoch is superseded`,
  'board-client-refused': ({ epoch }) => `the Board refused the request for epoch ${epoch}; kept unresolved without claiming completion`,
  'board-empty': () => 'the Board returned no task; nothing was admitted',
  'task-identity-mismatch': () => 'the authoritative Board task id does not match this receipt; nothing was admitted',
  'task-epoch-unreadable': () => 'the authoritative Board task carries no readable claim epoch; nothing was admitted',
  'lease-invalid': () => 'the supplied claim lease metadata is missing, malformed, or expired; nothing was admitted',
  'claim-not-held': ({ epoch, taskEpoch }) => `Board claim epoch ${epoch} is no longer held (authoritative epoch ${taskEpoch}); stale work cannot admit`,
  'claim-superseded': ({ epoch, taskEpoch }) => `Board claim epoch ${epoch} was superseded at epoch ${taskEpoch}; stale local submission fenced and aborted`,
  'local-capacity-saturated': ({ epoch }) => `local #99 maxRunningTasks capacity is saturated; Board claim epoch ${epoch} deferred without creating an orphan Pi submission`,
  'local-task-cancelled': () => 'the local Task was cancelled; admission stopped and no Pi submission was placed',
  'local-task-terminal': () => 'the local Task is already terminal; nothing was admitted',
  'local-admission-refused': () => 'the local ledger refused beginAdmission; no Pi submission was placed',
  'pi-submission-missing': () => 'Pi returned no submission proof for the recorded identity; kept unresolved for operator inspection',
  'pi-admit-failed': () => 'Pi admission failed before a submission proof was observed; kept unresolved for read-first recovery',
  'ledger-record-failed': () => 'Pi submission landed but recording into the local ledger failed; kept repairable under the same deterministic requestId',
  'board-inbox-not-delivery-proof': () => 'reading a Board Inbox message alone is not delivery proof; delivery requires Pi submission proof and task_conversation_receipts',
  'delivery-ack-lost': () => 'Pi delivery admission landed before local receipt acknowledgement; replay repairs from Pi submission proof with zero duplicates',
  'delivered-from-pi-proof': () => 'delivery verified by Pi submission proof and committed in task_conversation_receipts with zero duplicates',
  delivered: () => 'outcome delivered once to the originating Pi Conversation and recorded in task_conversation_receipts',
  aborted: ({ epoch }) => `stale local execution and Pi submission for claim epoch ${epoch} were aborted cleanly`,
  'outage-preserved-local-outcome': () => 'Board is unavailable, while verified local Task outcome and Conversation receipt remain intact without replay',
}

const noteFor = (reason, values = {}) => NOTES[reason](values)
const sha256 = (value) => createHash('sha256').update(value, 'utf8').digest('hex')
const iso = (now) => new Date(now).toISOString()
const isText = (value) => typeof value === 'string' && value.length > 0
const isIdentifier = (value, max = 256) => typeof value === 'string' && value.length > 0 && value.length <= max
const isEpoch = (value) => Number.isInteger(value) && value >= 1
const isSeq = (value) => Number.isSafeInteger(value) && value >= 1

function instant(value) {
  if (typeof value !== 'string') return null
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

function validateChoices(choices) {
  if (choices === null || choices === undefined) return null
  if (!Array.isArray(choices)) throw new Error('operatorChoices must be an array')
  const normalized = []
  for (const choice of choices) {
    if (!SAFE_OPERATOR_CHOICES.includes(choice)) throw new Error('unknown safe operator choice')
    if (!normalized.includes(choice)) normalized.push(choice)
  }
  return normalized.length > 0 ? JSON.stringify(normalized) : null
}

function parseChoices(raw) {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((choice) => SAFE_OPERATOR_CHOICES.includes(choice)) : []
  } catch {
    return []
  }
}

/**
 * Deterministic Pi `requestId` derived strictly from `(boardId, boardTaskId, claimEpoch)`.
 * Stable across restarts and ephemeral Board ports, and bound to one epoch on one Board task.
 */
export function boardAdmissionRequestId({ boardId, boardTaskId, claimEpoch }) {
  if (!isIdentifier(boardId, 512)) throw new Error('a requestId needs a stable boardId')
  if (!isIdentifier(String(boardTaskId ?? ''), 256)) throw new Error('a requestId needs a boardTaskId')
  if (!isEpoch(claimEpoch)) throw new Error('a requestId needs a positive integer claimEpoch')
  return `pilot-admit:${sha256(JSON.stringify(['board-admission-request', IDENTITY_VERSION, boardId, String(boardTaskId), claimEpoch])).slice(0, 32)}`
}

/** Stable immutable identity for a claim-to-admission receipt. */
export function admissionOperationId({ boardId, boardTaskId, claimEpoch, actor }) {
  if (!isIdentifier(boardId, 512)) throw new Error('an admission receipt needs a stable boardId')
  if (!isIdentifier(String(boardTaskId ?? ''), 256)) throw new Error('an admission receipt needs a boardTaskId')
  if (!isEpoch(claimEpoch)) throw new Error('an admission receipt needs a positive integer claimEpoch')
  if (!isIdentifier(actor, 300)) throw new Error('an admission receipt needs an actor')
  return sha256(JSON.stringify(['board-admission-op', IDENTITY_VERSION, boardId, String(boardTaskId), claimEpoch, actor]))
}

/** Stable immutable identity for a terminal outcome delivery receipt. */
export function deliveryOperationId({ boardId, boardTaskId, claimEpoch, eventSeq, eventId }) {
  if (!isIdentifier(boardId, 512)) throw new Error('a delivery receipt needs a stable boardId')
  if (!isIdentifier(String(boardTaskId ?? ''), 256)) throw new Error('a delivery receipt needs a boardTaskId')
  if (!isEpoch(claimEpoch)) throw new Error('a delivery receipt needs a positive integer claimEpoch')
  if (!isSeq(eventSeq)) throw new Error('a delivery receipt needs a positive eventSeq')
  if (!isIdentifier(eventId, 256)) throw new Error('a delivery receipt needs an eventId')
  return sha256(JSON.stringify(['board-delivery-op', IDENTITY_VERSION, boardId, String(boardTaskId), claimEpoch, eventSeq, eventId]))
}

const liveReservations = new Map()

/**
 * Opens the isolated SQLite receipt store for Slice C at `file`. Never the Board's `local.db`,
 * never the Task ledger (`tasks.sqlite`), and never Pi's storage (`pi.sqlite`).
 */
export function openAdmissionReceipts(file) {
  const db = new DatabaseSync(file)
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA synchronous = FULL')
  db.exec('PRAGMA busy_timeout = 5000')
  db.exec(`CREATE TABLE IF NOT EXISTS admission_operations (
    operation_id TEXT PRIMARY KEY NOT NULL,
    board_id TEXT NOT NULL,
    board_task_id TEXT NOT NULL,
    claim_epoch INTEGER NOT NULL CHECK (claim_epoch >= 1),
    actor TEXT NOT NULL,
    worker_id TEXT NOT NULL,
    local_task_id TEXT,
    execution_id TEXT,
    conversation_id TEXT,
    request_id TEXT NOT NULL,
    submission_id TEXT,
    state TEXT NOT NULL CHECK (state IN ('prepared','admitting','admitted','deferred-capacity','superseded','aborted','unresolved')),
    reason TEXT,
    note TEXT,
    operator_choices TEXT,
    reserve TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`)
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS admission_operations_epoch ON admission_operations(board_id, board_task_id, claim_epoch)')
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS admission_operations_request ON admission_operations(board_id, request_id)')

  db.exec(`CREATE TABLE IF NOT EXISTS delivery_operations (
    delivery_id TEXT PRIMARY KEY NOT NULL,
    board_id TEXT NOT NULL,
    board_task_id TEXT NOT NULL,
    claim_epoch INTEGER NOT NULL CHECK (claim_epoch >= 1),
    local_task_id TEXT NOT NULL,
    event_seq INTEGER NOT NULL CHECK (event_seq >= 1),
    event_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    submission_id TEXT,
    state TEXT NOT NULL CHECK (state IN ('prepared','delivering','delivered','unresolved','superseded')),
    reason TEXT,
    note TEXT,
    operator_choices TEXT,
    reserve TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`)
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS delivery_operations_event ON delivery_operations(board_id, event_seq, event_id)')

  db.exec(`CREATE TABLE IF NOT EXISTS admission_attempts (
    seq INTEGER PRIMARY KEY,
    kind_scope TEXT NOT NULL CHECK (kind_scope IN ('admission','delivery')),
    operation_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    outcome TEXT NOT NULL,
    reason TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`)
  db.exec('CREATE INDEX IF NOT EXISTS admission_attempts_op ON admission_attempts(kind_scope, operation_id, seq)')

  const getAdm = db.prepare('SELECT * FROM admission_operations WHERE operation_id=?')
  const getAdmByEpoch = db.prepare('SELECT * FROM admission_operations WHERE board_id=? AND board_task_id=? AND claim_epoch=?')
  const getAdmByRequest = db.prepare('SELECT * FROM admission_operations WHERE board_id=? AND request_id=?')
  const insertAdm = db.prepare(`INSERT INTO admission_operations(
    operation_id, board_id, board_task_id, claim_epoch, actor, worker_id,
    local_task_id, execution_id, conversation_id, request_id, submission_id,
    state, reason, note, operator_choices, created_at, updated_at
  ) VALUES(?,?,?,?,?,?,?,?,?,?,NULL,'prepared','prepared',?,NULL,?,?)`)
  const bindAdmLocal = db.prepare(`UPDATE admission_operations SET
    local_task_id=COALESCE(?, local_task_id),
    execution_id=COALESCE(?, execution_id),
    conversation_id=COALESCE(?, conversation_id),
    updated_at=?
    WHERE operation_id=?`)
  const claimAdm = db.prepare(`UPDATE admission_operations SET
    state='admitting', reason='admitting', note=?, operator_choices=NULL, reserve=?, updated_at=?
    WHERE operation_id=? AND state IN ('prepared','deferred-capacity','admitting','unresolved')`)
  const updateAdm = db.prepare(`UPDATE admission_operations SET
    state=?, reason=?, note=?, operator_choices=?, reserve=NULL,
    local_task_id=COALESCE(?, local_task_id),
    execution_id=COALESCE(?, execution_id),
    conversation_id=COALESCE(?, conversation_id),
    submission_id=COALESCE(?, submission_id),
    updated_at=?
    WHERE operation_id=?`)
  const listAdm = db.prepare('SELECT * FROM admission_operations ORDER BY created_at, operation_id')

  const getDel = db.prepare('SELECT * FROM delivery_operations WHERE delivery_id=?')
  const getDelByEvent = db.prepare('SELECT * FROM delivery_operations WHERE board_id=? AND event_seq=? AND event_id=?')
  const insertDel = db.prepare(`INSERT INTO delivery_operations(
    delivery_id, board_id, board_task_id, claim_epoch, local_task_id, event_seq, event_id, conversation_id,
    submission_id, state, reason, note, operator_choices, created_at, updated_at
  ) VALUES(?,?,?,?,?,?,?,?,NULL,'prepared','delivery-prepared',?,NULL,?,?)`)
  const claimDel = db.prepare(`UPDATE delivery_operations SET
    state='delivering', reason='delivering', note=?, operator_choices=NULL, reserve=?, updated_at=?
    WHERE delivery_id=? AND state IN ('prepared','delivering','unresolved')`)
  const updateDel = db.prepare(`UPDATE delivery_operations SET
    state=?, reason=?, note=?, operator_choices=?, reserve=NULL,
    submission_id=COALESCE(?, submission_id),
    updated_at=?
    WHERE delivery_id=?`)
  const listDel = db.prepare('SELECT * FROM delivery_operations ORDER BY created_at, delivery_id')

  const insertAttempt = db.prepare('INSERT INTO admission_attempts(kind_scope, operation_id, kind, outcome, reason, created_at) VALUES(?,?,?,?,?,?)')
  const selectAttempts = db.prepare('SELECT seq, kind_scope, operation_id, kind, outcome, reason, created_at FROM admission_attempts WHERE kind_scope=? AND operation_id=? ORDER BY seq')

  const key = resolve(file)
  if (!liveReservations.has(key)) liveReservations.set(key, { admission: new Map(), delivery: new Map(), handles: 0 })
  const shared = liveReservations.get(key)
  shared.handles += 1
  const ownedAdmission = new Set()
  const ownedDelivery = new Set()
  let closed = false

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

  const recordAttempt = (kindScope, operationId, kind, outcome, reason, now) => {
    insertAttempt.run(kindScope, operationId, kind, outcome, String(reason).slice(0, 600), iso(now))
  }

  return {
    /**
     * Commits an admission receipt before any Pi admission. Replaying with the same `(boardId,
     * boardTaskId, claimEpoch, actor, workerId)` returns the existing receipt; a conflicting epoch
     * actor or requestId is refused.
     */
    prepareAdmission({ boardId, boardTaskId, claimEpoch, actor, workerId = actor, localTaskId = null, executionId = null, conversationId = null, now = Date.now() }) {
      if (!isIdentifier(actor, 300) || !isIdentifier(workerId, 300)) throw new Error('an admission receipt needs actor and workerId')
      const requestId = boardAdmissionRequestId({ boardId, boardTaskId, claimEpoch })
      const operationId = admissionOperationId({ boardId, boardTaskId, claimEpoch, actor })
      return transaction(() => {
        const existing = getAdm.get(operationId)
        if (existing) {
          if (existing.actor !== actor || existing.worker_id !== workerId) throw new Error('admission receipt belongs to another actor or worker')
          if (existing.request_id !== requestId) throw new Error('admission receipt holds a different requestId')
          if (localTaskId !== null && existing.local_task_id !== null && existing.local_task_id !== String(localTaskId)) {
            throw new Error('admission receipt is already bound to another localTaskId')
          }
          if (executionId !== null && existing.execution_id !== null && existing.execution_id !== String(executionId)) {
            throw new Error('admission receipt is already bound to another executionId')
          }
          if (conversationId !== null && existing.conversation_id !== null && existing.conversation_id !== String(conversationId)) {
            throw new Error('admission receipt is already bound to another conversationId')
          }
          if ((localTaskId && !existing.local_task_id) || (executionId && !existing.execution_id) || (conversationId && !existing.conversation_id)) {
            bindAdmLocal.run(
              localTaskId === null ? null : String(localTaskId),
              executionId === null ? null : String(executionId),
              conversationId === null ? null : String(conversationId),
              iso(now),
              operationId,
            )
            return getAdm.get(operationId)
          }
          return existing
        }
        const epochTaken = getAdmByEpoch.get(boardId, String(boardTaskId), claimEpoch)
        if (epochTaken) throw new Error('this Board claim epoch already has an admission receipt')
        const reqTaken = getAdmByRequest.get(boardId, requestId)
        if (reqTaken) throw new Error('this deterministic requestId is already bound to another receipt')
        const at = iso(now)
        insertAdm.run(
          operationId, boardId, String(boardTaskId), claimEpoch, actor, workerId,
          localTaskId === null ? null : String(localTaskId),
          executionId === null ? null : String(executionId),
          conversationId === null ? null : String(conversationId),
          requestId,
          noteFor('prepared', { epoch: claimEpoch }),
          at, at,
        )
        recordAttempt('admission', operationId, 'prepare', 'recorded', 'prepared', now)
        return getAdm.get(operationId)
      })
    },

    /** Binds `(localTaskId, executionId, conversationId)` to an existing receipt, enforcing worker ownership. */
    bindLocalExecution(operationId, { workerId, actor, localTaskId = null, executionId = null, conversationId = null, now = Date.now() }) {
      return transaction(() => {
        const current = getAdm.get(operationId)
        if (!current) throw new Error('no such admission receipt')
        if (current.worker_id !== workerId || current.actor !== actor) {
          throw new Error('worker-ownership-mismatch')
        }
        if (localTaskId !== null && current.local_task_id !== null && current.local_task_id !== String(localTaskId)) {
          throw new Error('localTaskId mismatch on existing admission receipt')
        }
        if (executionId !== null && current.execution_id !== null && current.execution_id !== String(executionId)) {
          throw new Error('executionId mismatch on existing admission receipt')
        }
        if (conversationId !== null && current.conversation_id !== null && current.conversation_id !== String(conversationId)) {
          throw new Error('conversationId mismatch on existing admission receipt')
        }
        bindAdmLocal.run(
          localTaskId === null ? null : String(localTaskId),
          executionId === null ? null : String(executionId),
          conversationId === null ? null : String(conversationId),
          iso(now),
          operationId,
        )
        recordAttempt('admission', operationId, 'bind', 'recorded', 'bound-local-execution', now)
        return getAdm.get(operationId)
      })
    },

    claimAdmission(operationId, { workerId, actor, now = Date.now() }) {
      return transaction(() => {
        const current = getAdm.get(operationId)
        if (!current) throw new Error('no such admission receipt')
        if (current.worker_id !== workerId || current.actor !== actor) return { refused: 'worker-ownership-mismatch' }
        if (ADMISSION_SETTLED.has(current.state) || current.state === 'admitted') return false
        if (shared.admission.has(operationId)) return false
        const reserve = randomUUID()
        const result = claimAdm.run(noteFor('admitting', { epoch: current.claim_epoch }), reserve, iso(now), operationId)
        if (result.changes !== 1) return false
        shared.admission.set(operationId, reserve)
        ownedAdmission.add(operationId)
        recordAttempt('admission', operationId, 'admit', 'in-flight', 'admitting', now)
        return reserve
      })
    },

    inFlightAdmission(operationId) {
      return shared.admission.has(operationId)
    },

    /**
     * Acquires an exclusive in-process + durable reservation across any non-settled state
     * (including `admitted`) so fencing/outage checks cannot race with an in-flight admission.
     */
    claimFence(operationId, { workerId, actor, now = Date.now() }) {
      return transaction(() => {
        const current = getAdm.get(operationId)
        if (!current) throw new Error('no such admission receipt')
        if (current.worker_id !== workerId || current.actor !== actor) return { refused: 'worker-ownership-mismatch' }
        if (ADMISSION_SETTLED.has(current.state)) return { settled: current.state }
        if (shared.admission.has(operationId)) return false
        const reserve = randomUUID()
        const result = db.prepare(`UPDATE admission_operations SET reserve=?, updated_at=?
          WHERE operation_id=? AND state IN ('prepared','deferred-capacity','admitting','unresolved','admitted')`)
          .run(reserve, iso(now), operationId)
        if (result.changes !== 1) return false
        shared.admission.set(operationId, reserve)
        ownedAdmission.add(operationId)
        return reserve
      })
    },

    /**
     * Releases only this handle's matching in-process reservation if an operation exited via an
     * exception before settling. Durable `admitting` state stays behind for read-first recovery;
     * non-admitting rows also clear the transient `reserve` column.
     */
    releaseAdmissionReservation(operationId, reserve) {
      if (reserve === undefined || shared.admission.get(operationId) !== reserve) return false
      shared.admission.delete(operationId)
      ownedAdmission.delete(operationId)
      db.prepare(`UPDATE admission_operations SET reserve=NULL WHERE operation_id=? AND reserve=? AND state<>'admitting'`)
        .run(operationId, reserve)
      return true
    },

    recordAdmission(operationId, state, {
      reason = state,
      taskEpoch,
      workerId,
      actor,
      localTaskId = null,
      executionId = null,
      conversationId = null,
      submissionId = null,
      operatorChoices = null,
      kind = 'reconcile',
      outcome = state,
      now = Date.now(),
      reserve,
    } = {}) {
      if (!ADMISSION_STATES.includes(state)) throw new Error('unknown admission receipt state')
      if (!Object.hasOwn(NOTES, reason)) throw new Error('unknown admission reason code')
      const choicesJson = validateChoices(operatorChoices)
      return transaction(() => {
        const current = getAdm.get(operationId)
        if (!current) throw new Error('no such admission receipt')
        if (workerId !== undefined && current.worker_id !== workerId) return false
        if (actor !== undefined && current.actor !== actor) return false
        if (!ADMISSION_ALLOWED[current.state].has(state)) throw new Error('illegal admission receipt transition')
        if (current.state === 'admitting' && shared.admission.has(operationId)) {
          if (reserve === undefined || reserve !== current.reserve || shared.admission.get(operationId) !== current.reserve) return false
        }
        if (reserve !== undefined && current.reserve !== null && reserve !== current.reserve) return false
        if (localTaskId !== null && current.local_task_id !== null && current.local_task_id !== String(localTaskId)) {
          throw new Error('localTaskId mismatch on admission receipt')
        }
        if (executionId !== null && current.execution_id !== null && current.execution_id !== String(executionId)) {
          throw new Error('executionId mismatch on admission receipt')
        }
        if (submissionId !== null && current.submission_id !== null && current.submission_id !== String(submissionId)) {
          throw new Error('submissionId mismatch on admission receipt')
        }
        const authoritativeEpoch = isEpoch(taskEpoch) ? taskEpoch : current.claim_epoch
        const note = noteFor(reason, { state, epoch: current.claim_epoch, taskEpoch: authoritativeEpoch })
        updateAdm.run(
          state, reason, note, choicesJson,
          localTaskId === null ? null : String(localTaskId),
          executionId === null ? null : String(executionId),
          conversationId === null ? null : String(conversationId),
          submissionId === null ? null : String(submissionId),
          iso(now), operationId,
        )
        recordAttempt('admission', operationId, kind, outcome, reason, now)
        if (state !== 'admitting') {
          shared.admission.delete(operationId)
          ownedAdmission.delete(operationId)
        }
        return getAdm.get(operationId)
      })
    },

    readAdmission(operationId) {
      return getAdm.get(operationId)
    },

    findAdmissionByEpoch({ boardId, boardTaskId, claimEpoch }) {
      return getAdmByEpoch.get(boardId, String(boardTaskId), claimEpoch)
    },

    listAdmissions() {
      return listAdm.all()
    },

    prepareDelivery({ boardId, boardTaskId, claimEpoch, localTaskId, eventSeq, eventId, conversationId, now = Date.now() }) {
      if (!isIdentifier(localTaskId, 256)) throw new Error('a delivery receipt needs a localTaskId')
      if (!isIdentifier(String(conversationId ?? ''), 128)) throw new Error('a delivery receipt needs a conversationId')
      const deliveryId = deliveryOperationId({ boardId, boardTaskId, claimEpoch, eventSeq, eventId })
      return transaction(() => {
        const existing = getDel.get(deliveryId)
        if (existing) {
          if (existing.local_task_id !== localTaskId || existing.conversation_id !== String(conversationId)) {
            throw new Error('delivery receipt belongs to another task or conversation')
          }
          return existing
        }
        const byEvent = getDelByEvent.get(boardId, eventSeq, eventId)
        if (byEvent) throw new Error('this outcome event already holds a delivery receipt')
        const at = iso(now)
        insertDel.run(
          deliveryId, boardId, String(boardTaskId), claimEpoch, localTaskId, eventSeq, eventId, String(conversationId),
          noteFor('delivery-prepared', { epoch: claimEpoch }),
          at, at,
        )
        recordAttempt('delivery', deliveryId, 'prepare', 'recorded', 'delivery-prepared', now)
        return getDel.get(deliveryId)
      })
    },

    claimDelivery(deliveryId, { now = Date.now() } = {}) {
      return transaction(() => {
        const current = getDel.get(deliveryId)
        if (!current || DELIVERY_SETTLED.has(current.state)) return false
        if (shared.delivery.has(deliveryId)) return false
        const reserve = randomUUID()
        const result = claimDel.run(noteFor('delivering', { epoch: current.claim_epoch }), reserve, iso(now), deliveryId)
        if (result.changes !== 1) return false
        shared.delivery.set(deliveryId, reserve)
        ownedDelivery.add(deliveryId)
        recordAttempt('delivery', deliveryId, 'deliver', 'in-flight', 'delivering', now)
        return reserve
      })
    },

    inFlightDelivery(deliveryId) {
      return shared.delivery.has(deliveryId)
    },

    /** Releases only this handle's matching in-process delivery reservation on exception. */
    releaseDeliveryReservation(deliveryId, reserve) {
      if (reserve === undefined || shared.delivery.get(deliveryId) !== reserve) return false
      shared.delivery.delete(deliveryId)
      ownedDelivery.delete(deliveryId)
      return true
    },

    recordDelivery(deliveryId, state, {
      reason = state,
      submissionId = null,
      operatorChoices = null,
      kind = 'reconcile',
      outcome = state,
      now = Date.now(),
      reserve,
    } = {}) {
      if (!DELIVERY_STATES.includes(state)) throw new Error('unknown delivery receipt state')
      if (!Object.hasOwn(NOTES, reason)) throw new Error('unknown delivery reason code')
      const choicesJson = validateChoices(operatorChoices)
      return transaction(() => {
        const current = getDel.get(deliveryId)
        if (!current) throw new Error('no such delivery receipt')
        if (!DELIVERY_ALLOWED[current.state].has(state)) throw new Error('illegal delivery receipt transition')
        if (current.state === 'delivering' && shared.delivery.has(deliveryId)) {
          if (reserve === undefined || reserve !== current.reserve || shared.delivery.get(deliveryId) !== current.reserve) return false
        }
        if (reserve !== undefined && current.reserve !== null && reserve !== current.reserve) return false
        if (submissionId !== null && current.submission_id !== null && current.submission_id !== String(submissionId)) {
          throw new Error('submissionId mismatch on delivery receipt')
        }
        const note = noteFor(reason, { state, epoch: current.claim_epoch })
        updateDel.run(
          state, reason, note, choicesJson,
          submissionId === null ? null : String(submissionId),
          iso(now), deliveryId,
        )
        recordAttempt('delivery', deliveryId, kind, outcome, reason, now)
        if (state !== 'delivering') {
          shared.delivery.delete(deliveryId)
          ownedDelivery.delete(deliveryId)
        }
        return getDel.get(deliveryId)
      })
    },

    readDelivery(deliveryId) {
      return getDel.get(deliveryId)
    },

    listDeliveries() {
      return listDel.all()
    },

    attempts(operationId, kindScope = 'admission') {
      return selectAttempts.all(kindScope, operationId)
    },

    close() {
      if (closed) return
      closed = true
      for (const id of ownedAdmission) shared.admission.delete(id)
      for (const id of ownedDelivery) shared.delivery.delete(id)
      ownedAdmission.clear()
      ownedDelivery.clear()
      shared.handles -= 1
      if (shared.handles <= 0) liveReservations.delete(key)
      db.close()
    },
  }
}

function validateLeaseMeta(lease, record, task, now) {
  if (!lease || typeof lease !== 'object') return 'lease-invalid'
  if (!isEpoch(lease.epoch) || lease.epoch !== record.claim_epoch) return 'lease-invalid'
  if (!isText(lease.actor) || lease.actor !== record.actor) return 'lease-invalid'
  const until = instant(lease.until)
  if (until === null || until <= now) return 'lease-invalid'
  if (task.state !== 'claimed' || task.epoch !== record.claim_epoch) return 'claim-not-held'
  if (task.claim?.actor !== record.actor) return 'claim-not-held'
  const boardUntil = instant(task.claim?.until)
  if (boardUntil === null || boardUntil <= now) return 'lease-invalid'
  return null
}

/**
 * Reconciles one Board claim -> local Task admission -> Pi `conversation.admit()` ->
 * `localStore.recordAdmission()` without minting a second execution or a second Pi submission,
 * and without ever bypassing #99 `maxRunningTasks` capacity.
 *
 * Enforces explicit worker ownership: a foreign actor/worker holding a newer Board epoch is
 * refused (`worker-ownership-mismatch`) rather than allowed to hijack this worker's receipt or
 * parked local session.
 */
export async function reconcileClaimAdmission(store, operationId, {
  boardId,
  actor,
  workerId = actor,
  lease,
  readBoardTask,
  localStore,
  harness,
  context,
  ensureLocalTask,
  ensureConversation,
  admitPrompt,
  fault = null,
  now = Date.now(),
} = {}) {
  const record = store.readAdmission(operationId)
  if (!record) throw new Error('no such admission receipt')
  const reply = (state, reason, extra = {}) => ({
    operationId,
    state,
    reason,
    admitted: extra.admitted ?? 0,
    submissionId: extra.submissionId ?? record.submission_id ?? null,
    localTaskId: extra.localTaskId ?? record.local_task_id ?? null,
    executionId: extra.executionId ?? record.execution_id ?? null,
    requestId: record.request_id,
    operatorChoices: extra.operatorChoices ?? [],
    note: noteFor(reason, { state, epoch: record.claim_epoch, taskEpoch: extra.taskEpoch ?? record.claim_epoch }),
  })

  if (!isIdentifier(boardId, 512)) return reply(record.state, 'board-identity-missing')
  if (boardId !== record.board_id) return reply(record.state, 'board-identity-mismatch')
  if (actor !== record.actor || workerId !== record.worker_id) {
    return reply(record.state, 'worker-ownership-mismatch')
  }
  if (ADMISSION_SETTLED.has(record.state)) return reply(record.state, 'settled')
  if (record.state === 'admitted') {
    if (record.submission_id && harness) {
      const sub = await harness.submission(Number(record.submission_id), context).catch(() => undefined)
      if (!sub) {
        return reply('unresolved', 'pi-submission-missing', {
          operatorChoices: ['verify-pi-submission', 'abort-stale-submission'],
        })
      }
    }
    return reply('admitted', 'already-admitted')
  }
  if (record.state === 'admitting' && store.inFlightAdmission(operationId)) {
    return reply('admitting', 'admission-in-flight')
  }

  const interrupted = record.state === 'admitting'
  const reserve = store.claimAdmission(operationId, { workerId, actor, now })
  if (reserve?.refused === 'worker-ownership-mismatch') return reply(record.state, 'worker-ownership-mismatch')
  if (!reserve) return reply('admitting', 'admission-in-flight')

  const settle = (state, reason, extra = {}) => {
    const updated = store.recordAdmission(operationId, state, {
      reason,
      taskEpoch: extra.taskEpoch,
      workerId,
      actor,
      localTaskId: extra.localTaskId ?? null,
      executionId: extra.executionId ?? null,
      conversationId: extra.conversationId ?? null,
      submissionId: extra.submissionId ?? null,
      operatorChoices: extra.operatorChoices ?? null,
      kind: extra.kind ?? 'reconcile',
      outcome: extra.outcome ?? state,
      now,
      reserve,
    })
    if (updated === false) return reply('admitting', 'admission-in-flight')
    return {
      operationId,
      state: updated.state,
      reason,
      admitted: extra.admitted ?? 0,
      submissionId: updated.submission_id,
      localTaskId: updated.local_task_id,
      executionId: updated.execution_id,
      conversationId: updated.conversation_id,
      requestId: updated.request_id,
      operatorChoices: parseChoices(updated.operator_choices),
      note: updated.note,
    }
  }

  try {
    if (typeof readBoardTask !== 'function') {
      return settle('unresolved', 'no-board-reader', { operatorChoices: ['inspect-board-state'] })
    }

    let boardTask
    try {
      boardTask = await readBoardTask()
    } catch {
      return settle('unresolved', 'board-unreachable', {
        operatorChoices: ['inspect-board-state', 'reconcile-on-recovery', 'abandon-epoch-if-expired'],
      })
    }
    if (!boardTask || typeof boardTask !== 'object') {
      return settle('unresolved', 'board-empty', { operatorChoices: ['inspect-board-state'] })
    }
    if (String(boardTask.id) !== record.board_task_id) {
      return settle('unresolved', 'task-identity-mismatch', { operatorChoices: ['inspect-board-state'] })
    }
    if (!isEpoch(boardTask.epoch)) {
      return settle('unresolved', 'task-epoch-unreadable', { operatorChoices: ['inspect-board-state'] })
    }

    const leaseError = validateLeaseMeta(lease, record, boardTask, now)
    if (leaseError === 'claim-not-held') {
      return settle('superseded', 'claim-not-held', { taskEpoch: boardTask.epoch })
    }
    if (leaseError) {
      return settle('unresolved', leaseError, {
        operatorChoices: ['inspect-board-state', 'abandon-epoch-if-expired'],
      })
    }

    // Step (b): ensure local Task exists and hold a local execution + #99 capacity slot.
    let localTask = record.local_task_id ? localStore.task(record.local_task_id) : null
    if (!localTask) {
      const ensured = ensureLocalTask({ boardTask, record, now })
      localTask = localStore.task(ensured.id)
    }
    if (!localTask) {
      return settle('unresolved', 'local-admission-refused', { operatorChoices: ['inspect-board-state'] })
    }
    if (localTask.status === 'cancelled') {
      return settle('aborted', 'local-task-cancelled', { localTaskId: localTask.id })
    }
    if (localTask.status === 'done' || localTask.status === 'failed') {
      return settle('aborted', 'local-task-terminal', { localTaskId: localTask.id })
    }

    if (localTask.status === 'queued') {
      const claimed = localStore.claim(now)
      if (!claimed) {
        // #99 capacity sovereignty: never bypass maxRunningTasks, bind localTaskId and defer cleanly.
        return settle('deferred-capacity', 'local-capacity-saturated', {
          localTaskId: localTask.id,
          kind: 'capacity-check',
          outcome: 'deferred-capacity',
        })
      }
      localTask = localStore.task(localTask.id)
      if (!localTask || localTask.status !== 'running' || !localTask.execution_id) {
        // Another queued task took the slot; this task is still queued, so capacity for it is saturated.
        return settle('deferred-capacity', 'local-capacity-saturated', {
          localTaskId: localTask?.id ?? null,
          kind: 'capacity-check',
          outcome: 'deferred-capacity',
        })
      }
    }

    const executionId = localTask.execution_id
    store.bindLocalExecution(operationId, {
      workerId, actor, localTaskId: localTask.id, executionId, now,
    })
    if (fault === 'after-local-claim') {
      throw new Error('fault:crash-after-local-claim')
    }

    // Crash recovery after step (d): localStore.recordAdmission already persisted the submissionId.
    if (localTask.admitted_submission_id) {
      const existingSub = await harness.submission(Number(localTask.admitted_submission_id), context).catch(() => undefined)
      if (!existingSub) {
        return settle('unresolved', 'pi-submission-missing', {
          localTaskId: localTask.id,
          executionId,
          operatorChoices: ['verify-pi-submission', 'abort-stale-submission'],
        })
      }
      return settle('admitted', 'reconciled-from-ledger', {
        localTaskId: localTask.id,
        executionId,
        conversationId: localTask.task_session_id ?? record.conversation_id,
        submissionId: String(localTask.admitted_submission_id),
        outcome: 'admitted',
      })
    }

    // Open local admission window & check #99 capacity slot atomically.
    if ((localTask.admission_pending ?? 0) === 0) {
      const auth = localStore.beginAdmission({ taskId: localTask.id, executionId, now })
      if (!auth.allowed) {
        if (auth.reason === 'capacity') {
          return settle('deferred-capacity', 'local-capacity-saturated', {
            localTaskId: localTask.id,
            executionId,
            kind: 'capacity-check',
            outcome: 'deferred-capacity',
          })
        }
        if (auth.reason === 'cancelled') {
          return settle('aborted', 'local-task-cancelled', { localTaskId: localTask.id, executionId })
        }
        return settle('unresolved', 'local-admission-refused', {
          localTaskId: localTask.id,
          executionId,
          operatorChoices: ['inspect-board-state'],
        })
      }
    } else {
      const slot = localStore.acquireSlot({ taskId: localTask.id, executionId, now })
      if (!slot.held) {
        return settle('deferred-capacity', 'local-capacity-saturated', {
          localTaskId: localTask.id,
          executionId,
          kind: 'capacity-check',
          outcome: 'deferred-capacity',
        })
      }
    }

    if (fault === 'after-begin-admission') {
      throw new Error('fault:crash-after-begin-admission')
    }

    // Step (c): ensure deterministic conversation binding, then admit under deterministic requestId.
    const conversationId = await ensureConversation({ localTask, executionId, record })
    localStore.bindTaskSession({ taskId: localTask.id, executionId, sessionId: String(conversationId), now })
    store.bindLocalExecution(operationId, {
      workerId, actor, localTaskId: localTask.id, executionId, conversationId: String(conversationId), now,
    })
    if (fault === 'after-bind-session') {
      throw new Error('fault:crash-after-bind-session')
    }

    const conversation = await harness.conversation(Number(conversationId), context)
    if (!conversation) {
      return settle('unresolved', 'pi-admit-failed', {
        localTaskId: localTask.id,
        executionId,
        conversationId: String(conversationId),
        operatorChoices: ['reconcile-on-recovery', 'abort-stale-submission'],
      })
    }

    // Check whether Pi already holds a submission for this deterministic requestId (read-first on crash recovery).
    let priorSubmission = await harness.commit(
      (tx) => tx.submissionByRequest(Number(conversationId), record.request_id),
      context,
    ).catch(() => undefined)

    let submissionId = priorSubmission?.id
    let newlyAdmitted = 0
    if (submissionId === undefined) {
      try {
        const content = typeof admitPrompt === 'function'
          ? admitPrompt({ boardTask, localTask, record })
          : `Execute Board task ${record.board_task_id} at epoch ${record.claim_epoch}`
        submissionId = await harness.commit(
          (tx) => conversation.admit(tx, {
            type: 'input',
            content,
            requestId: record.request_id,
            whenBusy: 'reject',
          }),
          context,
        )
        newlyAdmitted = 1
      } catch {
        return settle('unresolved', 'pi-admit-failed', {
          localTaskId: localTask.id,
          executionId,
          conversationId: String(conversationId),
          operatorChoices: ['reconcile-on-recovery', 'verify-pi-submission'],
        })
      }
    }

    if (fault === 'after-pi-admit') {
      throw new Error('fault:crash-after-pi-admit')
    }

    // Step (d): record Pi submissionId into local Task ledger.
    const recorded = localStore.recordAdmission({
      taskId: localTask.id,
      executionId,
      submissionId: String(submissionId),
      clearBlock: true,
      now,
    })
    if (!recorded) {
      return settle('unresolved', 'ledger-record-failed', {
        localTaskId: localTask.id,
        executionId,
        conversationId: String(conversationId),
        operatorChoices: ['reconcile-on-recovery', 'verify-pi-submission'],
      })
    }

    if (fault === 'after-record-admission') {
      throw new Error('fault:crash-after-record-admission')
    }

    const reason = interrupted || priorSubmission !== undefined ? 'reconciled-from-pi' : 'admitted'
    return settle('admitted', reason, {
      localTaskId: localTask.id,
      executionId,
      conversationId: String(conversationId),
      submissionId: String(submissionId),
      admitted: newlyAdmitted,
      kind: 'admit',
      outcome: 'admitted',
    })
  } finally {
    store.releaseAdmissionReservation(operationId, reserve)
  }
}

/**
 * Reconciles a worker's reconnection after its Board lease expired or another worker took over:
 * reads the Board first, cancels/fences this worker's stale local execution and aborts its own
 * stale Pi submission, and marks the receipt `superseded` without touching the newer claimant.
 */
export async function reconcileLostClaim(store, operationId, {
  boardId,
  actor,
  workerId = actor,
  readBoardTask,
  localStore,
  scope,
  harness,
  context,
  now = Date.now(),
} = {}) {
  const record = store.readAdmission(operationId)
  if (!record) throw new Error('no such admission receipt')
  const reply = (state, reason, extra = {}) => ({
    operationId,
    state,
    reason,
    aborted: extra.aborted ?? false,
    ...(extra.operatorChoices !== undefined ? { operatorChoices: extra.operatorChoices } : {}),
    note: extra.note ?? noteFor(reason, {
      state,
      epoch: record.claim_epoch,
      taskEpoch: extra.taskEpoch ?? record.claim_epoch,
    }),
  })

  if (!isIdentifier(boardId, 512)) return reply(record.state, 'board-identity-missing')
  if (boardId !== record.board_id) return reply(record.state, 'board-identity-mismatch')
  if (actor !== record.actor || workerId !== record.worker_id) return reply(record.state, 'worker-ownership-mismatch')
  if (ADMISSION_SETTLED.has(record.state)) return reply(record.state, 'settled')
  if (record.state === 'admitting' && store.inFlightAdmission(operationId)) {
    return reply('admitting', 'admission-in-flight')
  }

  const reserve = store.claimFence(operationId, { workerId, actor, now })
  if (reserve?.refused === 'worker-ownership-mismatch') return reply(record.state, 'worker-ownership-mismatch')
  if (reserve?.settled) return reply(reserve.settled, 'settled')
  if (!reserve) return reply('admitting', 'admission-in-flight')

  try {
    let boardTask
    try {
      boardTask = await readBoardTask()
    } catch {
      const updated = store.recordAdmission(operationId, 'unresolved', {
        reason: 'board-unreachable',
        workerId,
        actor,
        operatorChoices: ['inspect-board-state', 'reconcile-on-recovery', 'abort-stale-submission'],
        now,
        reserve,
      })
      if (updated === false) return reply('admitting', 'admission-in-flight')
      return reply(updated.state, updated.reason, {
        operatorChoices: parseChoices(updated.operator_choices),
        note: updated.note,
      })
    }
    if (!boardTask || String(boardTask.id) !== record.board_task_id || !isEpoch(boardTask.epoch)) {
      return reply(record.state, 'task-identity-mismatch')
    }

    const expiredOrForeign = boardTask.epoch !== record.claim_epoch
      || boardTask.state !== 'claimed'
      || boardTask.claim?.actor !== record.actor
      || (instant(boardTask.claim?.until) ?? 0) <= now
    if (!expiredOrForeign) {
      return reply(record.state, 'already-admitted')
    }

    // Cancel local Task if non-terminal, withdraw/abort Pi submission, and discharge local abort debt.
    let abortedPi = false
    if (record.local_task_id && localStore) {
      const localTask = localStore.task(record.local_task_id)
      if (localTask && !['done', 'failed', 'cancelled'].includes(localTask.status)) {
        localStore.cancel(scope, localTask.id, now)
      }
    }
    if (harness && record.submission_id) {
      const sub = await harness.submission(Number(record.submission_id), context).catch(() => undefined)
      if (sub) {
        await sub.abort(context).catch(() => {})
        abortedPi = true
      }
    }
    if (harness && record.conversation_id) {
      const conv = await harness.conversation(Number(record.conversation_id), context).catch(() => undefined)
      if (conv) {
        await conv.abort(context).catch(() => {})
        abortedPi = true
      }
    }
    if (record.local_task_id && localStore) {
      const afterCancel = localStore.task(record.local_task_id)
      if (afterCancel?.status === 'cancelled' && afterCancel.abort_pending === 1) {
        localStore.dischargeAbort({ taskId: afterCancel.id, reason: 'aborted', now })
      }
    }

    const updated = store.recordAdmission(operationId, 'superseded', {
      reason: 'claim-superseded',
      taskEpoch: boardTask.epoch,
      workerId,
      actor,
      kind: 'fence',
      outcome: 'superseded',
      now,
      reserve,
    })
    if (updated === false) return reply('admitting', 'admission-in-flight')
    return reply(updated.state, updated.reason, {
      aborted: abortedPi,
      taskEpoch: boardTask.epoch,
      note: updated.note,
    })
  } finally {
    store.releaseAdmissionReservation(operationId, reserve)
  }
}

/**
 * Reconciles terminal outcome delivery to the originating Pi Conversation.
 *
 * Refuses to treat reading a Board Inbox message alone as delivery proof (`board-inbox-not-delivery-proof`).
 * Repairs a lost acknowledgement after Pi admission by reading Pi's durable `submissionByRequest` proof
 * and committing `localStore.recordConversationOutcome(...)` with zero duplicate summaries.
 */
export async function reconcileDelivery(store, deliveryId, {
  boardId,
  localStore,
  harness,
  context,
  outcomeEvent,
  boardInboxOnly = false,
  deliverToPi,
  fault = null,
  now = Date.now(),
} = {}) {
  const record = store.readDelivery(deliveryId)
  if (!record) throw new Error('no such delivery receipt')
  const reply = (state, reason, extra = {}) => ({
    deliveryId,
    state,
    reason,
    admitted: extra.admitted ?? 0,
    submissionId: extra.submissionId ?? record.submission_id ?? null,
    operatorChoices: extra.operatorChoices ?? [],
    note: noteFor(reason, { state, epoch: record.claim_epoch }),
  })

  if (!isIdentifier(boardId, 512)) return reply(record.state, 'board-identity-missing')
  if (boardId !== record.board_id) return reply(record.state, 'board-identity-mismatch')
  if (DELIVERY_SETTLED.has(record.state)) return reply(record.state, 'settled')
  if (record.state === 'delivering' && store.inFlightDelivery(deliveryId)) {
    return reply('delivering', 'delivery-in-flight')
  }

  const interrupted = record.state === 'delivering'
  const reserve = store.claimDelivery(deliveryId, { now })
  if (!reserve) return reply('delivering', 'delivery-in-flight')

  const settle = (state, reason, extra = {}) => {
    const updated = store.recordDelivery(deliveryId, state, {
      reason,
      submissionId: extra.submissionId ?? null,
      operatorChoices: extra.operatorChoices ?? null,
      kind: extra.kind ?? 'deliver',
      outcome: extra.outcome ?? state,
      now,
      reserve,
    })
    if (updated === false) return reply('delivering', 'delivery-in-flight')
    return {
      deliveryId,
      state: updated.state,
      reason,
      admitted: extra.admitted ?? 0,
      submissionId: updated.submission_id,
      operatorChoices: parseChoices(updated.operator_choices),
      note: updated.note,
    }
  }

  try {
    // Board Inbox visibility is NEVER delivery proof for a Manolo Conversation outcome.
    if (boardInboxOnly === true) {
      return settle('unresolved', 'board-inbox-not-delivery-proof', {
        operatorChoices: ['confirm-delivery-via-pi', 'verify-pi-submission'],
      })
    }

    // Read Pi's durable submission proof by deterministic requestId (eventId) first.
    const conversationId = Number(record.conversation_id)
    let existing = await harness.commit(
      (tx) => tx.submissionByRequest(conversationId, record.event_id),
      context,
    ).catch(() => undefined)

    let submissionId = existing?.id
    let admitted = 0
    if (submissionId === undefined) {
      if (interrupted) {
        // An interrupted delivery without Pi proof falls back to read-only unresolved unless caller explicitly drives delivery.
        if (typeof deliverToPi !== 'function') {
          return settle('unresolved', 'interrupted-delivery', {
            operatorChoices: ['confirm-delivery-via-pi', 'verify-pi-submission'],
          })
        }
      }
      if (typeof deliverToPi !== 'function') {
        return settle('unresolved', 'pi-submission-missing', {
          operatorChoices: ['confirm-delivery-via-pi', 'verify-pi-submission'],
        })
      }
      try {
        const answer = await deliverToPi(outcomeEvent, record)
        submissionId = answer?.submissionId
        admitted = answer?.admitted ?? 1
      } catch {
        return settle('unresolved', 'delivery-ack-lost', {
          operatorChoices: ['confirm-delivery-via-pi', 'verify-pi-submission'],
        })
      }
    }

    if (submissionId === undefined || submissionId === null || submissionId === '') {
      return settle('unresolved', 'pi-submission-missing', {
        operatorChoices: ['confirm-delivery-via-pi', 'verify-pi-submission'],
      })
    }

    if (fault === 'lose-delivery-ack') {
      // Leaves receipt in `delivering` (or moves to `unresolved`) WITHOUT recording task_conversation_receipts.
      return settle('unresolved', 'delivery-ack-lost', {
        admitted,
        operatorChoices: ['confirm-delivery-via-pi', 'verify-pi-submission'],
      })
    }

    // Commit into local Task ledger's task_conversation_receipts using the verified Pi submissionId.
    localStore.recordConversationOutcome({
      seq: record.event_seq,
      sessionId: outcomeEvent.sessionId,
      conversationId,
      submissionId: String(submissionId),
      now,
    })

    const reason = existing !== undefined ? 'delivered-from-pi-proof' : 'delivered'
    return settle('delivered', reason, {
      submissionId: String(submissionId),
      admitted,
      outcome: 'delivered',
    })
  } finally {
    store.releaseDeliveryReservation(deliveryId, reserve)
  }
}

/**
 * Exercises a Board renewal/completion outage (HTTP 503 or unreachable) on a Task that already has
 * a verified local outcome: preserves the local outcome without replaying it and exposes explicit
 * safe `operatorChoices` in `unresolved` state rather than retrying silently forever.
 */
export async function reconcileBoardOutage(store, operationId, {
  boardId,
  actor,
  workerId = actor,
  callBoard,
  localStore,
  now = Date.now(),
} = {}) {
  const record = store.readAdmission(operationId)
  if (!record) throw new Error('no such admission receipt')
  const localTask = record.local_task_id && localStore ? localStore.task(record.local_task_id) : null
  const localVerifiedDone = localTask?.status === 'done' && Boolean(localTask.finish_accepted_at)
  const reply = (state, reason, extra = {}) => ({
    operationId,
    state,
    reason,
    localPreserved: extra.localPreserved ?? localVerifiedDone,
    ...(extra.response !== undefined ? { response: extra.response } : {}),
    operatorChoices: extra.operatorChoices ?? [],
    note: extra.note ?? noteFor(reason, { state, epoch: record.claim_epoch }),
  })

  if (!isIdentifier(boardId, 512)) return reply(record.state, 'board-identity-missing', { localPreserved: false })
  if (boardId !== record.board_id) return reply(record.state, 'board-identity-mismatch', { localPreserved: false })
  if (actor !== record.actor || workerId !== record.worker_id) {
    return reply(record.state, 'worker-ownership-mismatch', { localPreserved: false })
  }
  if (ADMISSION_SETTLED.has(record.state)) return reply(record.state, 'settled')
  if (record.state === 'admitting' && store.inFlightAdmission(operationId)) {
    return reply('admitting', 'admission-in-flight')
  }

  const reserve = store.claimFence(operationId, { workerId, actor, now })
  if (reserve?.refused === 'worker-ownership-mismatch') return reply(record.state, 'worker-ownership-mismatch', { localPreserved: false })
  if (reserve?.settled) return reply(reserve.settled, 'settled')
  if (!reserve) return reply('admitting', 'admission-in-flight')

  try {
    let response
    try {
      response = await callBoard(record)
    } catch {
      const updated = store.recordAdmission(operationId, 'unresolved', {
        reason: localVerifiedDone ? 'outage-preserved-local-outcome' : 'board-unreachable',
        workerId,
        actor,
        operatorChoices: ['inspect-board-state', 'reconcile-on-recovery', 'abandon-epoch-if-expired'],
        kind: 'outage-probe',
        outcome: 'unresolved',
        now,
        reserve,
      })
      if (updated === false) return reply('admitting', 'admission-in-flight')
      return reply(updated.state, updated.reason, {
        operatorChoices: parseChoices(updated.operator_choices),
        note: updated.note,
      })
    }

    if (response?.status === 503 || (response?.status ?? 0) >= 500) {
      const updated = store.recordAdmission(operationId, 'unresolved', {
        reason: 'board-503',
        workerId,
        actor,
        operatorChoices: ['inspect-board-state', 'reconcile-on-recovery', 'abandon-epoch-if-expired'],
        kind: 'outage-probe',
        outcome: 'unresolved',
        now,
        reserve,
      })
      if (updated === false) return reply('admitting', 'admission-in-flight')
      return reply(updated.state, updated.reason, {
        operatorChoices: parseChoices(updated.operator_choices),
        note: updated.note,
      })
    }

    if (response?.status === 409 && response?.json?.error?.code === 'claim_lost') {
      const updated = store.recordAdmission(operationId, 'superseded', {
        reason: 'board-claim-lost',
        workerId,
        actor,
        kind: 'outage-probe',
        outcome: 'superseded',
        now,
        reserve,
      })
      if (updated === false) return reply('admitting', 'admission-in-flight')
      return reply(updated.state, updated.reason, {
        response,
        note: updated.note,
      })
    }

    const ok = response?.ok === true || (typeof response?.status === 'number' && response.status >= 200 && response.status < 300)
    if (!ok) {
      const updated = store.recordAdmission(operationId, 'unresolved', {
        reason: 'board-client-refused',
        workerId,
        actor,
        operatorChoices: ['inspect-board-state', 'abandon-epoch-if-expired'],
        kind: 'outage-probe',
        outcome: 'unresolved',
        now,
        reserve,
      })
      if (updated === false) return reply('admitting', 'admission-in-flight')
      return reply(updated.state, updated.reason, {
        response,
        operatorChoices: parseChoices(updated.operator_choices),
        note: updated.note,
      })
    }

    // 2xx answer alone is not enough to promote `unresolved` -> `admitted`; require verified local/Pi proof.
    const hasLocalProof = Boolean(localTask?.admitted_submission_id) && Boolean(record.submission_id)
    if (!hasLocalProof) {
      const updated = store.recordAdmission(operationId, 'unresolved', {
        reason: 'pi-submission-missing',
        workerId,
        actor,
        operatorChoices: ['verify-pi-submission', 'reconcile-on-recovery'],
        kind: 'outage-probe',
        outcome: 'unresolved',
        now,
        reserve,
      })
      if (updated === false) return reply('admitting', 'admission-in-flight')
      return reply(updated.state, updated.reason, {
        response,
        operatorChoices: parseChoices(updated.operator_choices),
        note: updated.note,
      })
    }

    if (record.state !== 'admitted') {
      const updated = store.recordAdmission(operationId, 'admitted', {
        reason: 'already-admitted',
        workerId,
        actor,
        kind: 'outage-recover',
        outcome: 'admitted',
        now,
        reserve,
      })
      if (updated === false) return reply('admitting', 'admission-in-flight')
      return reply(updated.state, 'already-admitted', { response, note: updated.note })
    }

    return reply(record.state, 'already-admitted', { response })
  } finally {
    store.releaseAdmissionReservation(operationId, reserve)
  }
}
