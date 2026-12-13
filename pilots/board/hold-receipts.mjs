// The isolated #96/#100 hold-recovery receipt slice: **hold -> release -> unblock -> #99 admission gate**.
//
// What it is: one durable SQLite receipt per owner-authorized hold-release operation, written *after*
// the pod's own Task ledger has recorded `releaseHold` (incrementing `hold_epoch` and keeping
// `slot_held=0`) and *before* anything is written to the Board. `reconcileHoldRelease` reconciles the
// Board `execution-hold` at most once and exposes closed, structured `operatorChoices` on any Board
// outage, lost acknowledgement, foreign/ambiguous unblock, or epoch mismatch — never silent infinite
// retries. `admitAfterRelease` enforces the #99 capacity gate, live-Pi fencing, and single-admission
// primary-key guard before admitting one replacement execution.
//
// What it is not: a second scheduler, a replacement for `src/task-store.mjs`, or a production runtime
// path. No file under `src/`, `web/`, or `deploy/` imports it, and a receipt row never stores a claim
// token, raw thrown error message, or untrusted Board field.
//
// Two identities, both immutable:
//
//   holdCommitment = sha256(canonical({v, kind: 'hold-release', taskId, executionId, holdEpoch,
//                                       failureClass, releaseActor, releaseReason}))
//   operationId    = sha256(canonical({v, board, boardTask, task, execution, holdEpoch}))
//
// `board` is a stable caller-supplied identifier, never the Board's URL or port: the loopback port
// changes across restarts, and an operation whose identity moved with the port could not be reconciled.
import { createHash, randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const IDENTITY_VERSION = 1

/** The Board hold kind this slice owns. A hold of any other kind is never lifted. */
export const HOLD_KIND = 'execution-hold'

/** Receipt states. `publishing` is durable before the unblock is sent, so a crash mid-write is visible. */
export const HOLD_STATES = Object.freeze([
  'prepared',
  'publishing',
  'published',
  'unresolved',
  'superseded',
  'cancelled',
])

const SETTLED = new Set(['published', 'superseded', 'cancelled'])

// Monotone: a settled receipt never moves again, and `publishing` is only ever left for a conclusion.
const ALLOWED = {
  prepared: new Set(['publishing', 'published', 'unresolved', 'superseded', 'cancelled']),
  unresolved: new Set(['publishing', 'published', 'unresolved', 'superseded', 'cancelled']),
  publishing: new Set(['published', 'unresolved', 'superseded']),
  published: new Set(),
  superseded: new Set(),
  cancelled: new Set(),
}

/** Closed vocabulary of safe operator actions exposed on unresolved, outage, fenced, or deferred outcomes. */
export const HOLD_OPERATOR_ACTIONS = Object.freeze([
  'retry-reconcile',
  'inspect-board-hold',
  'keep-held',
  'cancel-obligation',
  'wait-for-capacity',
  'verify-prior-execution',
  'abort-prior-execution',
])

const CHOICE_LABELS = Object.freeze({
  'retry-reconcile': 'Retry Board hold reconciliation (reads Board state first)',
  'inspect-board-hold': 'Inspect the Board hold and task.unblocked event stream before proceeding',
  'keep-held': 'Keep the obligation held with zero execution slots consumed',
  'cancel-obligation': 'Cancel the local obligation and close the hold-release operation',
  'wait-for-capacity': 'Keep queued in the local ledger until a #99 execution slot frees',
  'verify-prior-execution': 'Verify whether the prior Pi submission is still running',
  'abort-prior-execution': 'Abort the prior Pi submission before admitting a replacement',
})

const CHOICES_BY_REASON = Object.freeze({
  'board-unreachable': ['retry-reconcile', 'keep-held', 'cancel-obligation'],
  'unblock-outcome-unknown': ['retry-reconcile', 'inspect-board-hold', 'keep-held'],
  'accepted-unverified': ['retry-reconcile', 'inspect-board-hold', 'keep-held'],
  'board-refused': ['inspect-board-hold', 'keep-held', 'cancel-obligation'],
  'unblock-foreign': ['inspect-board-hold', 'keep-held', 'cancel-obligation'],
  'unblock-ambiguous': ['inspect-board-hold', 'keep-held', 'cancel-obligation'],
  'unblock-unattributed': ['inspect-board-hold', 'keep-held', 'cancel-obligation'],
  'unblock-epoch-mismatch': ['inspect-board-hold', 'keep-held', 'cancel-obligation'],
  'unblock-predates-release': ['inspect-board-hold', 'keep-held', 'cancel-obligation'],
  'hold-mismatch': ['inspect-board-hold', 'keep-held', 'cancel-obligation'],
  'hold-epoch-mismatch': ['inspect-board-hold', 'keep-held', 'cancel-obligation'],
  'hold-still-present': ['retry-reconcile', 'keep-held', 'cancel-obligation'],
  'hold-release-missing': ['keep-held', 'cancel-obligation'],
  'hold-release-mismatch': ['inspect-board-hold', 'keep-held', 'cancel-obligation'],
  'task-identity-mismatch': ['inspect-board-hold', 'keep-held'],
  'board-identity-missing': ['inspect-board-hold', 'keep-held'],
  'board-identity-mismatch': ['inspect-board-hold', 'keep-held'],
  'capacity-full': ['wait-for-capacity', 'keep-held', 'cancel-obligation'],
  'prior-execution-live': ['verify-prior-execution', 'abort-prior-execution', 'keep-held'],
  'task-not-queued': ['inspect-board-hold', 'cancel-obligation'],
  'admit-before-reconcile': ['retry-reconcile', 'inspect-board-hold', 'keep-held'],
  'admission-refused': ['verify-prior-execution', 'inspect-board-hold', 'keep-held'],
  'admission-outcome-unknown': ['verify-prior-execution', 'inspect-board-hold', 'keep-held'],
})

// Closed reason vocabulary. Notes are fixed templates interpolating only validated integers and closed
// state names, so no Board field or thrown message can ever reach a receipt, note, choice, or log line.
const NOTES = {
  prepared: ({ epoch }) => `hold-release operation prepared for hold epoch ${epoch} before any Board write`,
  settled: ({ state }) => `already ${state}; nothing was read or written`,
  cancelled: () => 'hold-release operation cancelled by operator; nothing will be unblocked or admitted',
  'no-operation': () => 'no hold-release operation was found for this id; nothing was read or written',
  'board-identity-missing': () => 'no stable board identifier was supplied, so this operation cannot be bound; nothing was read or written',
  'board-identity-mismatch': () => 'the supplied board identifier is not the one this receipt binds; nothing was read or written',
  'hold-release-missing': () => 'the Task ledger records no matching releaseHold for this obligation; nothing was written and no execution can admit',
  'hold-release-mismatch': () => 'the Task ledger release does not match this operation commitment; nothing was written',
  'board-unreachable': () => 'the Board could not be read; no write was sent, private local work stays unblocked, and explicit operator choices are exposed',
  'task-identity-mismatch': () => 'the authoritative read is not the Board task this receipt binds; nothing was written',
  'hold-mismatch': () => 'the Board task is held for something other than this exact execution hold; this operation will not lift it',
  'hold-epoch-mismatch': ({ epoch }) => `the Board task is at epoch ${epoch}, not the Board epoch this receipt binds; nothing was written`,
  'hold-still-present': () => 'the Board still holds the task, so no replacement admission may proceed',
  'unblock-foreign': () => 'the hold was lifted by an actor other than this operation reconciler, so this operation claims no effect',
  'unblock-ambiguous': () => 'the Board records more than one unblock of this task, so this operation claims no single effect',
  'unblock-unattributed': () => 'the Board task is not held, but no readable task.unblocked event proves who lifted it',
  'unblock-epoch-mismatch': ({ epoch }) => `the unblock record is at epoch ${epoch}, not the Board epoch this receipt binds`,
  'unblock-predates-release': () => 'the only unblock record predates this hold-release receipt, so it cannot authorize this release',
  'publish-in-flight': () => 'another reconcile holds this receipt publication reservation; this call sent nothing',
  'admit-in-flight': () => 'another admission check holds this operation admission guard; this call admitted nothing',
  'unblock-outcome-unknown': () => 'the unblock attempt ended without a usable outcome, so an effect may already be committed; the next reconcile reads the Board first',
  'board-refused': () => 'the Board refused the unblock; nothing is claimed as published',
  'accepted-unverified': () => 'the Board accepted the write but neither the task read nor its event stream confirms this exact unblock',
  'proved-by-read': ({ epoch }) => `proved by reading: exactly one task.unblocked names this reconciler at Board epoch ${epoch}, and no write was sent`,
  'proved-by-unblock': ({ epoch }) => `exactly one task.unblocked names this reconciler at Board epoch ${epoch}`,
  'admit-before-reconcile': ({ state }) => `the hold-release receipt is ${state}, not published; the #99 admission gate stays shut`,
  'prior-execution-live': () => 'the prior Pi submission is still live; lease expiry is not death, so replacement admission is fenced',
  'capacity-full': () => 'local #99 capacity is full; the obligation stays cleanly queued with zero slots leaked and no duplicate unblock',
  'task-not-queued': () => 'the Task ledger is no longer queued at this exact hold epoch and execution identity; nothing was admitted',
  'already-admitted': () => 'this hold-release operation already admitted its one replacement execution; nothing was admitted again',
  'admission-refused': () => 'local replacement admission was refused without starting an execution; the admission guard was released',
  'admission-outcome-unknown': () => 'replacement admission ended without a usable outcome, so an execution may already be placed; kept fail-closed until verified',
  admitted: () => 'hold release reconciled on the Board, prior execution inactive, #99 capacity available, and one execution admitted',
}

export const HOLD_REASONS = Object.freeze(Object.keys(NOTES))

const noteFor = (reason, values = {}) => NOTES[reason](values)
const hex = (text) => createHash('sha256').update(text, 'utf8').digest('hex')
const iso = (now) => new Date(now).toISOString()
const isText = (value) => typeof value === 'string' && value.length > 0
const isEpoch = (value) => Number.isInteger(value) && value >= 1
const isSha256Hex = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
const FAILURE_CLASS = /^[a-z][a-z0-9_]{0,39}$/
const URL_OR_HOSTPORT = /^(?:https?:\/\/|ws:\/\/|wss:\/\/)|:\/\/|\b(?:localhost|127\.0\.0\.1|0\.0\.0\.0):\d+\b/i

function requiredText(value, what) {
  if (!isText(value)) throw new Error(`a hold-release operation needs ${what}`)
  return value
}

function stableBoardId(board) {
  requiredText(board, 'a stable board identifier (not a URL)')
  if (URL_OR_HOSTPORT.test(board)) {
    throw new Error('a hold-release operation board identifier must never be a URL or port')
  }
  return board
}

function validateFailureClass(failureClass) {
  if (typeof failureClass !== 'string' || !FAILURE_CLASS.test(failureClass)) {
    throw new Error('a hold-release operation needs a valid failureClass token')
  }
  return failureClass
}

/** Exact closed Board hold reason owned by this slice. A hold with any other text is never lifted. */
export function holdReasonFor(taskId, executionId, failureClass) {
  requiredText(String(taskId ?? ''), 'a ledger task id')
  requiredText(String(executionId ?? ''), 'an execution id')
  const fc = validateFailureClass(failureClass)
  return `pilot-exec-hold ${taskId} exec ${executionId} class ${fc}`
}

/** Immutable commitment binding the local releaseHold facts. */
export function holdCommitment({ taskId, executionId, holdEpoch, failureClass, releaseActor, releaseReason }) {
  requiredText(String(taskId ?? ''), 'a ledger task id')
  requiredText(String(executionId ?? ''), 'an execution id')
  if (!isEpoch(holdEpoch)) throw new Error('a hold commitment needs a positive integer holdEpoch')
  const fc = validateFailureClass(failureClass)
  requiredText(releaseActor, 'a releaseActor')
  requiredText(releaseReason, 'a releaseReason')
  return hex(JSON.stringify({
    v: IDENTITY_VERSION,
    kind: 'hold-release',
    taskId: String(taskId),
    executionId: String(executionId),
    holdEpoch,
    failureClass: fc,
    releaseActor: String(releaseActor),
    releaseReason: String(releaseReason),
  }))
}

/** Stable operation identity. `board` is a caller-supplied stable identifier, never a URL or port. */
export function holdReleaseOperationIdentity({ board, boardTaskId, taskId, executionId, holdEpoch }) {
  stableBoardId(board)
  requiredText(String(boardTaskId ?? ''), 'a board task id')
  requiredText(String(taskId ?? ''), 'a ledger task id')
  requiredText(String(executionId ?? ''), 'an execution id')
  if (!isEpoch(holdEpoch)) throw new Error('a hold-release operation needs a positive integer holdEpoch')
  return hex(JSON.stringify({
    v: IDENTITY_VERSION,
    board,
    boardTask: String(boardTaskId),
    task: String(taskId),
    execution: String(executionId),
    holdEpoch,
  }))
}

/**
 * Closed, structured operator choices for any unresolved, outage, fenced, or capacity-deferred
 * hold-release outcome, bound to exact `(operationId, holdEpoch, boardEpoch)` with zero untrusted text.
 */
export function operatorChoicesFor(result) {
  const state = result?.state
  if (state === 'cancelled' || state === 'superseded') return []
  let actions
  if (state === 'publishing') {
    if (result?.reason === 'board-unreachable') {
      actions = ['retry-reconcile', 'inspect-board-hold']
    } else {
      const base = CHOICES_BY_REASON[result?.reason]
      actions = base ? base.filter((action) => action !== 'cancel-obligation') : undefined
    }
  } else {
    actions = CHOICES_BY_REASON[result?.reason]
  }
  if (!actions || actions.length === 0) return []
  const operationId = isSha256Hex(result?.operationId) ? result.operationId : null
  const holdEpoch = isEpoch(result?.holdEpoch) ? result.holdEpoch : null
  const boardEpoch = isEpoch(result?.boardEpoch) ? result.boardEpoch : null
  return actions.map((action) => ({
    action,
    label: CHOICE_LABELS[action],
    operationId,
    holdEpoch,
    boardEpoch,
  }))
}

/**
 * Live publication & admission reservations, keyed by resolved receipt file path. Closing one handle
 * only releases the operations that handle claimed (`owned`), preserving reservations held by other
 * live handles on the same file until the last handle closes.
 */
const liveReservations = new Map()

/**
 * Opens the isolated SQLite hold-release receipt store at `file`. Never the Board's `local.db` and
 * never the Task ledger.
 */
export function openHoldReceipts(file) {
  const db = new DatabaseSync(file)
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA synchronous = FULL')
  db.exec('PRAGMA busy_timeout = 5000')
  db.exec(`CREATE TABLE IF NOT EXISTS hold_operations (
    operation_id TEXT PRIMARY KEY NOT NULL,
    board TEXT NOT NULL,
    board_task_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    execution_id TEXT NOT NULL,
    hold_epoch INTEGER NOT NULL CHECK (hold_epoch >= 1),
    failure_class TEXT NOT NULL,
    release_actor TEXT NOT NULL,
    hold_commitment TEXT NOT NULL,
    reconciler TEXT NOT NULL,
    board_epoch INTEGER NOT NULL CHECK (board_epoch >= 1),
    observed_board_epoch INTEGER,
    state TEXT NOT NULL CHECK (state IN ('prepared','publishing','published','unresolved','superseded','cancelled')),
    reason TEXT,
    note TEXT,
    operator_choices TEXT,
    reserve TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`)
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS hold_operations_release ON hold_operations(board, board_task_id, task_id, hold_epoch)')

  db.exec(`CREATE TABLE IF NOT EXISTS hold_attempts (
    seq INTEGER PRIMARY KEY,
    operation_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    outcome TEXT NOT NULL,
    reason TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`)
  db.exec('CREATE INDEX IF NOT EXISTS hold_attempts_operation ON hold_attempts(operation_id, seq)')

  // Primary-key single-admission guard: repeated calls to admitAfterRelease admit at most once.
  db.exec(`CREATE TABLE IF NOT EXISTS hold_admissions (
    operation_id TEXT PRIMARY KEY NOT NULL,
    task_id TEXT NOT NULL,
    execution_id TEXT NOT NULL,
    hold_epoch INTEGER NOT NULL CHECK (hold_epoch >= 1),
    created_at TEXT NOT NULL
  )`)

  const table = 'hold_operations'
  const getOperation = db.prepare(`SELECT * FROM ${table} WHERE operation_id=?`)
  const getByRelease = db.prepare(`SELECT * FROM ${table} WHERE board=? AND board_task_id=? AND task_id=? AND hold_epoch=?`)
  const insertOperation = db.prepare(`INSERT INTO ${table}
    (operation_id,board,board_task_id,task_id,execution_id,hold_epoch,failure_class,release_actor,
     hold_commitment,reconciler,board_epoch,state,reason,note,operator_choices,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,'prepared','prepared',?,NULL,?,?)`)
  const addAttempt = db.prepare('INSERT INTO hold_attempts(operation_id,kind,outcome,reason,created_at) VALUES(?,?,?,?,?)')
  const reserve = db.prepare(`UPDATE ${table} SET state='publishing', reason=NULL, note=NULL, operator_choices=NULL, observed_board_epoch=NULL, reserve=?, updated_at=?
    WHERE operation_id=? AND state IN ('prepared','unresolved')`)
  const markUnresolved = db.prepare(`UPDATE ${table} SET state='unresolved', reason=?, note=?, operator_choices=?, observed_board_epoch=?, updated_at=?
    WHERE operation_id=? AND state IN ('prepared','unresolved')`)
  const settleRow = db.prepare(`UPDATE ${table} SET state=?, reason=?, note=?, operator_choices=?, observed_board_epoch=?, reserve=NULL, updated_at=?
    WHERE operation_id=? AND reserve IS ?`)
  const cancelRow = db.prepare(`UPDATE ${table} SET state='cancelled', reason='cancelled', note=?, operator_choices=NULL, observed_board_epoch=NULL, reserve=NULL, updated_at=?
    WHERE operation_id=? AND state IN ('prepared','unresolved')`)
  const listRows = db.prepare(`SELECT * FROM ${table} ORDER BY created_at, operation_id`)
  const attempts = db.prepare('SELECT kind,outcome,reason,created_at FROM hold_attempts WHERE operation_id=? ORDER BY seq')
  const admissionRow = db.prepare('SELECT * FROM hold_admissions WHERE operation_id=?')
  const insertAdmission = db.prepare(`INSERT OR IGNORE INTO hold_admissions(operation_id,task_id,execution_id,hold_epoch,created_at)
    VALUES(?,?,?,?,?)`)
  const deleteAdmission = db.prepare('DELETE FROM hold_admissions WHERE operation_id=?')

  const key = resolve(file)
  let entry = liveReservations.get(key)
  if (!entry) {
    entry = { ops: new Set(), admitting: new Set(), handles: 0 }
    liveReservations.set(key, entry)
  }
  entry.handles += 1
  const live = entry.ops
  const admitting = entry.admitting
  const owned = new Set()
  const ownedAdmitting = new Set()
  let closed = false

  const storedChoicesFor = (state, reason, operationId, holdEpoch, boardEpoch) => {
    const structured = operatorChoicesFor({ state, reason, operationId, holdEpoch, boardEpoch })
    return structured.length > 0 ? JSON.stringify(structured.map((choice) => choice.action)) : null
  }

  const parseStoredActions = (raw) => {
    if (!raw) return null
    try {
      const parsed = JSON.parse(raw)
      if (!Array.isArray(parsed)) return null
      return parsed.filter((action) => HOLD_OPERATOR_ACTIONS.includes(action))
    } catch {
      return null
    }
  }

  const view = (row) => {
    if (row === undefined) return undefined
    const choiceBoardEpoch = isEpoch(row.observed_board_epoch) ? row.observed_board_epoch : row.board_epoch
    const persistedActions = parseStoredActions(row.operator_choices)
    let choices = []
    if (row.state !== 'cancelled' && row.state !== 'superseded') {
      if (persistedActions && persistedActions.length > 0) {
        const filtered = row.state === 'publishing'
          ? persistedActions.filter((action) => action !== 'cancel-obligation')
          : persistedActions
        choices = filtered.map((action) => ({
          action,
          label: CHOICE_LABELS[action],
          operationId: isSha256Hex(row.operation_id) ? row.operation_id : null,
          holdEpoch: isEpoch(row.hold_epoch) ? row.hold_epoch : null,
          boardEpoch: isEpoch(choiceBoardEpoch) ? choiceBoardEpoch : null,
        }))
      } else if (row.reason) {
        choices = operatorChoicesFor({
          state: row.state,
          reason: row.reason,
          operationId: row.operation_id,
          holdEpoch: row.hold_epoch,
          boardEpoch: choiceBoardEpoch,
        })
      }
    }
    return {
      operationId: row.operation_id,
      board: row.board,
      boardTaskId: row.board_task_id,
      taskId: row.task_id,
      executionId: row.execution_id,
      holdEpoch: row.hold_epoch,
      failureClass: row.failure_class,
      releaseActor: row.release_actor,
      holdCommitment: row.hold_commitment,
      reconciler: row.reconciler,
      boardEpoch: row.board_epoch,
      ...(isEpoch(row.observed_board_epoch) ? { observedBoardEpoch: row.observed_board_epoch } : {}),
      state: row.state,
      reason: row.reason ?? undefined,
      note: row.note ?? undefined,
      operatorChoices: choices,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  const record = (operationId, kind, outcome, reason, now) => {
    if (!Object.hasOwn(NOTES, reason)) throw new Error('unknown hold-release reason code')
    addAttempt.run(operationId, kind, outcome, reason, iso(now))
  }

  return {
    db,

    /** Commit intent for one owner-authorized hold release. Durable before any Board read/write. */
    prepare({ board, boardTaskId, taskId, executionId, holdEpoch, failureClass, releaseActor, releaseReason, reconciler, boardEpoch, now = Date.now() }) {
      stableBoardId(board)
      requiredText(String(boardTaskId ?? ''), 'a board task id')
      requiredText(String(taskId ?? ''), 'a ledger task id')
      requiredText(String(executionId ?? ''), 'an execution id')
      if (!isEpoch(holdEpoch)) throw new Error('a hold-release operation needs a positive integer holdEpoch')
      const fc = validateFailureClass(failureClass)
      requiredText(releaseActor, 'a releaseActor')
      requiredText(releaseReason, 'a releaseReason')
      requiredText(reconciler, 'a reconciler actor')
      if (!isEpoch(boardEpoch)) throw new Error('a hold-release operation needs a positive integer boardEpoch')

      const operationId = holdReleaseOperationIdentity({ board, boardTaskId, taskId, executionId, holdEpoch })
      const commitment = holdCommitment({ taskId, executionId, holdEpoch, failureClass: fc, releaseActor, releaseReason })
      const previous = getOperation.get(operationId)
      if (previous) {
        if (previous.hold_commitment !== commitment) {
          throw Object.assign(new Error('Hold-release operation already prepared with another commitment'), { statusCode: 409 })
        }
        return view(previous)
      }
      const sameRelease = getByRelease.get(board, String(boardTaskId), String(taskId), holdEpoch)
      if (sameRelease) {
        throw Object.assign(new Error('This hold epoch already owns a hold-release operation on this Board task'), { statusCode: 409 })
      }
      const createdAt = iso(now)
      const note = noteFor('prepared', { epoch: holdEpoch })
      try {
        insertOperation.run(
          operationId, board, String(boardTaskId), String(taskId), String(executionId),
          holdEpoch, fc, String(releaseActor), commitment, String(reconciler), boardEpoch,
          note, createdAt, createdAt,
        )
      } catch (error) {
        const raced = getOperation.get(operationId)
        if (raced && raced.hold_commitment === commitment) return view(raced)
        throw error
      }
      record(operationId, 'prepare', 'prepared', 'prepared', now)
      return view(getOperation.get(operationId))
    },

    read(operationId) {
      return view(getOperation.get(operationId))
    },

    list() {
      return listRows.all().map(view)
    },

    attempts(operationId) {
      return attempts.all(operationId)
    },

    /** Reserve the one publication attempt. Returns an opaque token, or null if another attempt holds it. */
    claim(operationId, now = Date.now()) {
      if (closed) return null
      const existing = getOperation.get(operationId)
      if (!existing || !ALLOWED[existing.state]?.has('publishing')) return null
      if (live.has(operationId)) return null
      const token = randomUUID()
      const changed = reserve.run(token, iso(now), operationId)
      if (changed.changes !== 1) return null
      live.add(operationId)
      owned.add(operationId)
      record(operationId, 'publish', 'reserved', 'proved-by-unblock', now)
      return token
    },

    /** Record an outage or pre-write check failure cleanly into `unresolved` without claiming `publishing`. */
    recordUnresolved(operationId, { reason, epoch, now = Date.now() }) {
      const existing = getOperation.get(operationId)
      if (!existing) return undefined
      if (!Object.hasOwn(NOTES, reason)) throw new Error('unknown hold-release reason code')
      if (existing.state !== 'prepared' && existing.state !== 'unresolved') return view(existing)
      if (live.has(operationId)) return view(existing)
      const effectiveEpoch = isEpoch(epoch) ? epoch : existing.board_epoch
      const note = noteFor(reason, { state: 'unresolved', epoch: effectiveEpoch })
      const choicesJson = storedChoicesFor('unresolved', reason, operationId, existing.hold_epoch, effectiveEpoch)
      markUnresolved.run(reason, note, choicesJson, effectiveEpoch, iso(now), operationId)
      record(operationId, 'reconcile', 'unresolved', reason, now)
      return view(getOperation.get(operationId))
    },

    /**
     * Conclude a reserved attempt. Only the reservation's own token can leave a live `publishing` row;
     * a crash marker whose reservation is not live in this process may be repaired by reading.
     */
    settle(operationId, token, { state, reason, epoch, now = Date.now() }) {
      const existing = getOperation.get(operationId)
      if (!existing) return undefined
      if (!HOLD_STATES.includes(state)) throw new Error('unknown hold-release receipt state')
      if (!Object.hasOwn(NOTES, reason)) throw new Error('unknown hold-release reason code')
      if (!ALLOWED[existing.state].has(state)) throw new Error(`a ${existing.state} receipt cannot become ${state}`)
      if (existing.state === 'publishing') {
        if (token === undefined) {
          if (live.has(operationId)) throw new Error('a live publication attempt cannot be settled without its reservation')
        } else if (existing.reserve !== token) {
          throw new Error('the publication reservation is not this attempt')
        }
      } else if (token !== undefined) {
        throw new Error('a receipt that is not publishing takes no reservation')
      }
      const effectiveEpoch = isEpoch(epoch) ? epoch : existing.board_epoch
      const note = noteFor(reason, { state, epoch: effectiveEpoch })
      const choicesJson = state === 'unresolved'
        ? storedChoicesFor(state, reason, operationId, existing.hold_epoch, effectiveEpoch)
        : null
      settleRow.run(state, reason, note, choicesJson, state === 'unresolved' ? effectiveEpoch : null, iso(now), operationId, existing.reserve ?? null)
      live.delete(operationId)
      owned.delete(operationId)
      record(operationId, 'settle', state, reason, now)
      return view(getOperation.get(operationId))
    },

    /** Operator `cancel-obligation`: terminates a `prepared` or `unresolved` hold-release operation. */
    cancel(operationId, { now = Date.now() } = {}) {
      const existing = getOperation.get(operationId)
      if (!existing) return undefined
      if (existing.state === 'cancelled') return view(existing)
      if (existing.state === 'publishing' && live.has(operationId)) {
        throw new Error('a live publication attempt cannot be cancelled')
      }
      if (!ALLOWED[existing.state]?.has('cancelled')) {
        throw new Error(`a ${existing.state} receipt cannot become cancelled`)
      }
      const changed = cancelRow.run(noteFor('cancelled'), iso(now), operationId)
      if (changed.changes !== 1) return view(getOperation.get(operationId))
      record(operationId, 'cancel', 'cancelled', 'cancelled', now)
      return view(getOperation.get(operationId))
    },

    enterAdmit(operationId) {
      if (closed || admitting.has(operationId)) return false
      admitting.add(operationId)
      ownedAdmitting.add(operationId)
      return true
    },

    leaveAdmit(operationId) {
      if (!ownedAdmitting.has(operationId)) return
      ownedAdmitting.delete(operationId)
      admitting.delete(operationId)
    },

    /** Primary-key single-admission guard. Returns true at most once unless explicitly rolled back on definite non-admission. */
    admitOnce(operationId, { taskId, executionId, holdEpoch, now = Date.now() }) {
      const changed = insertAdmission.run(operationId, String(taskId), String(executionId), holdEpoch, iso(now))
      if (changed.changes === 1) record(operationId, 'admit', 'admitted', 'admitted', now)
      return changed.changes === 1
    },

    /** Rolls back `hold_admissions` ONLY on definite non-admission (`capacity-full` or explicit refusal). */
    rollbackAdmission(operationId, { reason = 'capacity-full', outcome = 'deferred', now = Date.now() } = {}) {
      if (!Object.hasOwn(NOTES, reason)) throw new Error('unknown hold-release reason code')
      const changed = deleteAdmission.run(operationId)
      if (changed.changes === 1) record(operationId, 'admit', outcome, reason, now)
    },

    rollbackCapacityDeferral(operationId, { now = Date.now() } = {}) {
      const changed = deleteAdmission.run(operationId)
      if (changed.changes === 1) record(operationId, 'admit', 'deferred', 'capacity-full', now)
    },

    recordAdmissionAttempt(operationId, { outcome = 'unknown', reason = 'admission-outcome-unknown', now = Date.now() } = {}) {
      record(operationId, 'admit', outcome, reason, now)
    },

    admitted(operationId) {
      return admissionRow.get(operationId) !== undefined
    },

    inFlight(operationId) {
      return live.has(operationId)
    },

    inFlightAdmit(operationId) {
      return admitting.has(operationId)
    },

    close() {
      if (closed) return
      closed = true
      for (const opId of owned) live.delete(opId)
      for (const opId of ownedAdmitting) admitting.delete(opId)
      owned.clear()
      ownedAdmitting.clear()
      entry.handles -= 1
      if (entry.handles === 0 && live.size === 0 && admitting.size === 0) liveReservations.delete(key)
      try { db.close() } catch { /* already closed */ }
    },
  }
}

const out = (operationId, state, reason, record, extra = {}) => {
  const holdEpoch = extra.holdEpoch ?? record?.holdEpoch ?? null
  const boardEpoch = extra.boardEpoch ?? record?.boardEpoch ?? null
  const epoch = extra.epoch ?? boardEpoch ?? 0
  const posted = extra.posted ?? 0
  const admitted = extra.admitted ?? 0
  return {
    operationId,
    state,
    reason,
    note: noteFor(reason, { state, epoch }),
    posted,
    admitted,
    operatorChoices: operatorChoicesFor({ state, reason, operationId, holdEpoch, boardEpoch }),
  }
}

/** Verify the local ledger release still matches this operation's immutable commitment. */
function releaseMatches(record, release) {
  if (!release || typeof release !== 'object') return false
  if (String(release.taskId ?? '') !== String(record.taskId)) return false
  if (String(release.executionId ?? '') !== String(record.executionId)) return false
  if (Number(release.holdEpoch) !== record.holdEpoch) return false
  if (release.failureClass !== record.failureClass) return false
  if (String(release.releaseActor ?? '') !== String(record.releaseActor)) return false
  try {
    return holdCommitment(release) === record.holdCommitment
  } catch {
    return false
  }
}

/**
 * The Board's own unblock evidence: for multi-cycle holds on the same Board task, evaluate events at
 * the bound `record.boardEpoch` first so prior hold cycles do not cause false `unblock-ambiguous`.
 */
function unblockEvidence(events, record) {
  const all = (Array.isArray(events) ? events : [])
    .filter((event) => event?.type === 'task.unblocked' && String(event?.payload?.id) === String(record.boardTaskId))
  if (all.length === 0) return { ok: false, reason: 'unblock-unattributed' }

  const atBoundEpoch = all.filter((event) => Number(event?.message?.task?.epoch) === record.boardEpoch)
  if (atBoundEpoch.length > 1) return { ok: false, reason: 'unblock-ambiguous' }
  if (atBoundEpoch.length === 1) {
    const event = atBoundEpoch[0]
    if (event.payload?.by?.actor !== record.reconciler) return { ok: false, reason: 'unblock-foreign' }
    const at = Date.parse(event.createdAt)
    const prepared = Date.parse(record.createdAt)
    if (!Number.isFinite(at) || !Number.isFinite(prepared) || at < prepared) {
      return { ok: false, reason: 'unblock-predates-release' }
    }
    return { ok: true }
  }

  const prepared = Date.parse(record.createdAt)
  const recent = all.filter((event) => {
    const at = Date.parse(event?.createdAt)
    return Number.isFinite(at) && Number.isFinite(prepared) && at >= prepared
  })
  if (recent.length > 1) return { ok: false, reason: 'unblock-ambiguous' }
  if (recent.length === 1) {
    const epoch = Number(recent[0]?.message?.task?.epoch) || 0
    return { ok: false, reason: 'unblock-epoch-mismatch', epoch }
  }
  return { ok: false, reason: 'unblock-predates-release' }
}

/**
 * Reconcile one hold-release operation against the local ledger release and the Board.
 * Reads local release first, then Board task, then Board events; writes at most one unblock under a
 * durable reservation token, and only to the exact `execution-hold` this receipt names.
 */
export async function reconcileHoldRelease(store, operationId, { board, readTask, readEvents, readRelease, unblock, now = Date.now() } = {}) {
  const recheck = () => {
    const latest = store.read(operationId)
    if (!latest) return { done: true, result: out(operationId, 'missing', 'no-operation', null) }
    if (SETTLED.has(latest.state)) return { done: true, result: out(operationId, latest.state, 'settled', latest) }
    return { done: false, latest }
  }

  const initial = recheck()
  if (initial.done) return initial.result
  const record = initial.latest
  if (!isText(board) || URL_OR_HOSTPORT.test(board)) return out(operationId, record.state, 'board-identity-missing', record)
  if (board !== record.board) return out(operationId, record.state, 'board-identity-mismatch', record)

  let release
  try { release = await readRelease?.() } catch { release = undefined }
  const afterRelease = recheck()
  if (afterRelease.done) return afterRelease.result
  const curAfterRelease = afterRelease.latest
  if (!release) return out(operationId, curAfterRelease.state, 'hold-release-missing', curAfterRelease)
  if (!releaseMatches(curAfterRelease, release)) return out(operationId, curAfterRelease.state, 'hold-release-mismatch', curAfterRelease)

  let task
  try { task = await readTask?.(curAfterRelease.boardTaskId) } catch { task = undefined }
  const afterTask = recheck()
  if (afterTask.done) return afterTask.result
  const current = afterTask.latest
  if (current.state === 'publishing' && store.inFlight(operationId)) {
    return out(operationId, 'publishing', 'publish-in-flight', current)
  }
  if (!task) {
    if (current.state === 'publishing') {
      return out(operationId, 'publishing', 'board-unreachable', current)
    }
    const updated = store.recordUnresolved(operationId, { reason: 'board-unreachable', now })
    return out(operationId, updated?.state ?? current.state, 'board-unreachable', updated ?? current)
  }
  if (String(task.id) !== String(current.boardTaskId)) {
    return out(operationId, current.state, 'task-identity-mismatch', current)
  }

  if (!task.blocked) {
    let events
    try { events = await readEvents?.() } catch {
      const onErr = recheck()
      if (onErr.done) return onErr.result
      const latestErr = onErr.latest
      if (latestErr.state === 'publishing' && store.inFlight(operationId)) {
        return out(operationId, 'publishing', 'publish-in-flight', latestErr)
      }
      if (latestErr.state === 'publishing') {
        return out(operationId, 'publishing', 'board-unreachable', latestErr)
      }
      const updated = store.recordUnresolved(operationId, { reason: 'board-unreachable', now })
      return out(operationId, updated?.state ?? latestErr.state, 'board-unreachable', updated ?? latestErr)
    }
    const afterEvents = recheck()
    if (afterEvents.done) return afterEvents.result
    const latest = afterEvents.latest
    if (latest.state === 'publishing' && store.inFlight(operationId)) {
      return out(operationId, 'publishing', 'publish-in-flight', latest)
    }
    const proof = unblockEvidence(events, latest)
    if (!proof.ok) {
      const effectiveEpoch = isEpoch(proof.epoch) ? proof.epoch : latest.boardEpoch
      store.settle(operationId, undefined, { state: 'unresolved', reason: proof.reason, epoch: effectiveEpoch, now })
      return out(operationId, 'unresolved', proof.reason, latest, { epoch: effectiveEpoch, boardEpoch: effectiveEpoch })
    }
    store.settle(operationId, undefined, { state: 'published', reason: 'proved-by-read', now })
    return out(operationId, 'published', 'proved-by-read', latest)
  }

  let expectedReason
  try {
    expectedReason = holdReasonFor(current.taskId, current.executionId, current.failureClass)
  } catch {
    return out(operationId, current.state, 'hold-mismatch', current)
  }
  if (task.blocked.kind !== HOLD_KIND || task.blocked.reason !== expectedReason) {
    store.settle(operationId, undefined, { state: 'unresolved', reason: 'hold-mismatch', now })
    return out(operationId, 'unresolved', 'hold-mismatch', current)
  }
  if (Number(task.epoch) !== current.boardEpoch) {
    const observedEpoch = Number(task.epoch) || 0
    const effectiveEpoch = isEpoch(observedEpoch) ? observedEpoch : current.boardEpoch
    store.settle(operationId, undefined, { state: 'unresolved', reason: 'hold-epoch-mismatch', epoch: effectiveEpoch, now })
    return out(operationId, 'unresolved', 'hold-epoch-mismatch', current, { epoch: observedEpoch, boardEpoch: effectiveEpoch })
  }

  // Stale `publishing` crash recovery when `task.blocked` is still intact: settle the crash marker
  // when no live reservation exists in this process, then proceed to re-claim and unblock once.
  if (current.state === 'publishing') {
    store.settle(operationId, undefined, { state: 'unresolved', reason: 'unblock-outcome-unknown', now })
  }

  const token = store.claim(operationId, now)
  if (!token) {
    const raced = recheck()
    if (raced.done) return raced.result
    return out(operationId, raced.latest.state, 'publish-in-flight', raced.latest)
  }

  let answer
  try {
    answer = await unblock?.(current)
  } catch {
    store.settle(operationId, token, { state: 'unresolved', reason: 'unblock-outcome-unknown', now })
    return out(operationId, 'unresolved', 'unblock-outcome-unknown', current, { posted: 1 })
  }
  if (!answer || answer.status >= 400) {
    store.settle(operationId, token, { state: 'unresolved', reason: 'board-refused', now })
    return out(operationId, 'unresolved', 'board-refused', current, { posted: 1 })
  }

  let after
  let events
  try {
    after = await readTask?.(current.boardTaskId)
    events = await readEvents?.()
  } catch {
    store.settle(operationId, token, { state: 'unresolved', reason: 'accepted-unverified', now })
    return out(operationId, 'unresolved', 'accepted-unverified', current, { posted: 1 })
  }
  const proof = after && !after.blocked && String(after.id) === String(current.boardTaskId)
    ? unblockEvidence(events, current)
    : { ok: false, reason: 'accepted-unverified' }
  if (!proof.ok) {
    const reason = proof.reason ?? 'accepted-unverified'
    const effectiveEpoch = isEpoch(proof.epoch) ? proof.epoch : current.boardEpoch
    store.settle(operationId, token, { state: 'unresolved', reason, epoch: effectiveEpoch, now })
    return out(operationId, 'unresolved', reason, current, { epoch: effectiveEpoch, boardEpoch: effectiveEpoch, posted: 1 })
  }

  store.settle(operationId, token, { state: 'published', reason: 'proved-by-unblock', now })
  return out(operationId, 'published', 'proved-by-unblock', current, { posted: 1 })
}

/**
 * Explicit #99 capacity-gated admission step after a Board hold release:
 *   a. verifies the hold-release receipt is `published` and Board evidence still holds,
 *   b. verifies no live Pi execution from the prior attempt is still running (`!piRunning`),
 *   c. verifies #99 capacity slot availability before admitting (`capacity-full` keeps queued with 0 slot leak),
 *   d. enforces primary-key single-admission guard (`hold_admissions`) so repeated calls admit at most once.
 */
export async function admitAfterRelease(store, operationId, {
  board,
  readTask,
  readEvents,
  readRelease,
  readQueue,
  isPiRunning,
  hasCapacity,
  admit,
  now = Date.now(),
} = {}) {
  const record = store.read(operationId)
  if (!record) return out(operationId, 'missing', 'no-operation', null)
  if (!isText(board) || URL_OR_HOSTPORT.test(board)) return out(operationId, record.state, 'board-identity-missing', record)
  if (board !== record.board) return out(operationId, record.state, 'board-identity-mismatch', record)
  if (SETTLED.has(record.state) && record.state !== 'published') return out(operationId, record.state, 'settled', record)
  if (record.state !== 'published') return out(operationId, record.state, 'admit-before-reconcile', record)
  if (store.admitted(operationId)) return out(operationId, record.state, 'already-admitted', record)
  if (!store.enterAdmit(operationId)) return out(operationId, record.state, 'admit-in-flight', record)

  try {
    if (store.admitted(operationId)) return out(operationId, record.state, 'already-admitted', record)

    let release
    try { release = await readRelease?.() } catch { release = undefined }
    if (!release) return out(operationId, record.state, 'hold-release-missing', record)
    if (!releaseMatches(record, release)) return out(operationId, record.state, 'hold-release-mismatch', record)

    let task
    try { task = await readTask?.(record.boardTaskId) } catch { task = undefined }
    if (!task) return out(operationId, record.state, 'board-unreachable', record)
    if (String(task.id) !== String(record.boardTaskId)) return out(operationId, record.state, 'task-identity-mismatch', record)
    if (task.blocked) return out(operationId, record.state, 'hold-still-present', record)

    let events
    try { events = await readEvents?.() } catch { return out(operationId, record.state, 'board-unreachable', record) }
    const proof = unblockEvidence(events, record)
    if (!proof.ok) {
      const effectiveEpoch = isEpoch(proof.epoch) ? proof.epoch : record.boardEpoch
      return out(operationId, record.state, proof.reason, record, { epoch: effectiveEpoch, boardEpoch: effectiveEpoch })
    }

    let queue
    try { queue = await readQueue?.() } catch { queue = undefined }
    if (!queue || queue.status !== 'queued' || queue.holdCode || Number(queue.holdEpoch) !== record.holdEpoch
      || String(queue.executionId ?? '') !== String(record.executionId)) {
      return out(operationId, record.state, 'task-not-queued', record)
    }

    // Lease expiry is never evidence of death: fence admission whenever the prior Pi submission may be live.
    let piRunning = true
    try {
      piRunning = Boolean(await isPiRunning?.(record))
    } catch {
      piRunning = true
    }
    if (piRunning) {
      return out(operationId, record.state, 'prior-execution-live', record)
    }

    if (typeof hasCapacity === 'function') {
      let cap
      try { cap = await hasCapacity(record) } catch { cap = false }
      const available = typeof cap === 'boolean'
        ? cap
        : (cap && typeof cap === 'object' ? (cap.available ?? (typeof cap.free === 'number' ? cap.free > 0 : false)) : false)
      if (!available) {
        return out(operationId, record.state, 'capacity-full', record)
      }
    }

    if (!store.admitOnce(operationId, {
      taskId: record.taskId, executionId: record.executionId, holdEpoch: record.holdEpoch, now,
    })) {
      return out(operationId, record.state, 'already-admitted', record)
    }

    let answer
    try {
      answer = await admit?.(record)
    } catch {
      // Keep hold_admissions PK row on unknown failure so a potentially committed execution is never duplicated.
      store.recordAdmissionAttempt(operationId, { outcome: 'unknown', reason: 'admission-outcome-unknown', now })
      return out(operationId, record.state, 'admission-outcome-unknown', record, { admitted: 0 })
    }
    if (answer && typeof answer === 'object' && answer.admitted === false) {
      if (answer.reason === 'capacity-full') {
        store.rollbackAdmission(operationId, { reason: 'capacity-full', outcome: 'deferred', now })
        return out(operationId, record.state, 'capacity-full', record, { admitted: 0 })
      }
      store.rollbackAdmission(operationId, { reason: 'admission-refused', outcome: 'refused', now })
      return out(operationId, record.state, 'admission-refused', record, { admitted: 0 })
    }
    return out(operationId, record.state, 'admitted', record, { admitted: 1 })
  } finally {
    store.leaveAdmit(operationId)
  }
}
