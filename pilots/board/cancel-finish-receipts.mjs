// The isolated #100 terminal outcome slice: **finish vs cancel -> Board publication**.
//
// What it is: one durable SQLite receipt store per terminal execution outcome (`finish` or `cancel`),
// written *after* the pod's own Task ledger has committed its terminal state (`done` or `cancelled`) and
// *before* anything is published to the Board. `outcome_operations` enforces an atomic single-winner
// UNIQUE constraint per `(board, board_task_id, task_id, execution_id)`, so once either `finish` or
// `cancel` wins locally, preparing or publishing the opposing outcome fails closed with `409`
// (`outcome-conflict`) while keeping both the winning outcome and every rejected conflicting attempt
// visible in `outcome_attempts`.
//
// What it is not: a second scheduler, a replacement for `src/task-store.mjs`, or a production runtime
// path. No file under `src/`, `web/`, or `deploy/` imports it, and a receipt row never stores a claim
// token, raw thrown error message, or untrusted Board field.
//
// Invariants enforced:
//   * "Cancellation stops progression. It cannot undo an effect already committed outside Manolo."
//   * "A review binds an exact commit and base." (`COMMIT_PATTERN` hex SHAs, never branch tips.)
//   * "A lease is not evidence of death."
//
// Two identities, both immutable:
//
//   outcomeCommitment  = sha256(canonical({v, kind: 'terminal-outcome', taskId, executionId,
//                                          submissionId, outcomeKind, commitSha, baseSha,
//                                          externalEffectCommitted, claimGeneration, boardEpoch}))
//   operationId        = sha256(canonical({v, board, boardTask, task, execution, outcomeKind}))
//
// `board` is a stable caller-supplied identifier, never the Board's URL or port: the loopback port
// changes across restarts, and an operation whose identity moved with the port could not be reconciled.
import { createHash, randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { parseOutcome } from '../../src/board-outcome.mjs'

const IDENTITY_VERSION = 1

export const OUTCOME_KINDS = Object.freeze(['finish', 'cancel'])

export const OUTCOME_STATES = Object.freeze([
  'prepared',
  'publishing',
  'published',
  'unresolved',
  'superseded',
])

const SETTLED = new Set(['published', 'superseded'])

// Monotone: a settled receipt never moves again, and `publishing` is only ever left for a conclusion.
const ALLOWED = {
  prepared: new Set(['publishing', 'published', 'unresolved', 'superseded']),
  unresolved: new Set(['publishing', 'published', 'unresolved', 'superseded']),
  publishing: new Set(['published', 'unresolved', 'superseded']),
  published: new Set(),
  superseded: new Set(),
}

/** Closed vocabulary of safe operator actions exposed on unresolved, outage, conflict, or claim-loss outcomes. */
export const OUTCOME_OPERATOR_ACTIONS = Object.freeze([
  'retry-reconcile',
  'inspect-board-outcome',
  'keep-ledger-outcome',
  'reclaim-board-task',
  'verify-external-effect',
])

const CHOICE_LABELS = Object.freeze({
  'retry-reconcile': 'Retry Board terminal outcome reconciliation (reads ledger and Board state first)',
  'inspect-board-outcome': 'Inspect the Board task state and event stream before proceeding',
  'keep-ledger-outcome': 'Keep the authoritative pod ledger terminal outcome without mutating the Board',
  'reclaim-board-task': 'Re-claim the Board task at a new claim generation before publishing the verified finish',
  'verify-external-effect': 'Verify the already-committed external git commit (cancellation cannot undo external effects)',
})

const CHOICES_BY_REASON = Object.freeze({
  'board-unreachable': ['retry-reconcile', 'keep-ledger-outcome'],
  'outcome-publish-unknown': ['retry-reconcile', 'inspect-board-outcome', 'keep-ledger-outcome'],
  'accepted-unverified': ['retry-reconcile', 'inspect-board-outcome', 'keep-ledger-outcome'],
  'board-refused': ['inspect-board-outcome', 'keep-ledger-outcome'],
  'outcome-conflict-on-board': ['inspect-board-outcome', 'keep-ledger-outcome'],
  'outcome-foreign': ['inspect-board-outcome', 'keep-ledger-outcome'],
  'outcome-ambiguous': ['inspect-board-outcome', 'keep-ledger-outcome'],
  'outcome-unattributed': ['inspect-board-outcome', 'keep-ledger-outcome'],
  'outcome-epoch-mismatch': ['inspect-board-outcome', 'keep-ledger-outcome'],
  'outcome-predates-settlement': ['inspect-board-outcome', 'keep-ledger-outcome'],
  'claim-lost': ['reclaim-board-task', 'inspect-board-outcome', 'keep-ledger-outcome'],
  'ledger-outcome-missing': ['inspect-board-outcome', 'keep-ledger-outcome'],
  'ledger-not-terminal': ['retry-reconcile', 'keep-ledger-outcome'],
  'ledger-commitment-mismatch': ['inspect-board-outcome', 'keep-ledger-outcome'],
  'task-identity-mismatch': ['inspect-board-outcome', 'keep-ledger-outcome'],
  'board-identity-missing': ['inspect-board-outcome', 'keep-ledger-outcome'],
  'board-identity-mismatch': ['inspect-board-outcome', 'keep-ledger-outcome'],
  'outcome-conflict': ['inspect-board-outcome', 'keep-ledger-outcome'],
})

// Closed reason vocabulary. Notes are fixed templates interpolating only validated integers and closed
// enum names, so no Board field, claim token, or thrown message can reach a receipt, note, or log line.
const NOTES = {
  prepared: ({ outcomeKind, epoch }) => `terminal ${outcomeKind} operation prepared at Board epoch ${epoch} before any Board write`,
  settled: ({ state }) => `already ${state}; nothing was read or written`,
  'no-operation': () => 'no outcome operation was found for this id; nothing was read or written',
  'board-identity-missing': () => 'no stable board identifier was supplied, so this operation cannot be bound; nothing was read or written',
  'board-identity-mismatch': () => 'the supplied board identifier is not the one this receipt binds; nothing was read or written',
  'ledger-outcome-missing': () => 'the Task ledger records no matching terminal outcome for this execution; nothing was written to the Board',
  'ledger-not-terminal': () => 'the Task ledger is not in a terminal state for this execution; nothing was written to the Board',
  'ledger-commitment-mismatch': () => 'the Task ledger outcome commitment does not match this operation; nothing was written to the Board',
  'outcome-conflict': ({ outcomeKind }) => `the opposing terminal outcome already won for this execution, so ${outcomeKind ?? 'the competing outcome'} was rejected (409) and nothing was written`,
  'board-unreachable': () => 'the Board could not be read; no write was sent, private local work stays unblocked, and explicit operator choices are exposed',
  'task-identity-mismatch': () => 'the authoritative read is not the Board task this receipt binds; nothing was written',
  'outcome-conflict-on-board': ({ outcomeKind }) => `the Board task is already settled in an opposing terminal state that conflicts with ${outcomeKind}; nothing was written`,
  'outcome-foreign': ({ epoch }) => `the Board task outcome at epoch ${epoch} was settled by another actor or with different bytes; this operation claims no effect`,
  'outcome-ambiguous': () => 'the Board records multiple conflicting terminal events for this task; this operation claims no single effect',
  'outcome-unattributed': () => 'the Board task is terminal, but no readable completion or cancellation event attributes it to this reconciler',
  'outcome-epoch-mismatch': ({ epoch }) => `the Board task is at epoch ${epoch}, not the Board epoch this receipt binds; nothing was written`,
  'outcome-predates-settlement': () => 'the only matching Board terminal event predates this outcome receipt, so it cannot settle this operation',
  'claim-lost': ({ epoch }) => `the Board claim at epoch ${epoch} was lost or expired before publication; nothing was published and a new claim is needed`,
  'publish-in-flight': () => 'another reconcile holds this receipt publication reservation; this call sent nothing',
  'outcome-publish-unknown': () => 'the outcome publication ended without a usable acknowledgement, so an effect may already be committed; the next reconcile reads the Board first',
  'board-refused': () => 'the Board refused the outcome write; nothing is claimed as published',
  'accepted-unverified': () => 'the Board accepted the write but neither the task read nor its event stream confirms this exact outcome',
  'proved-by-read': ({ outcomeKind, epoch }) => `proved by reading: Board confirms ${outcomeKind} by this reconciler at epoch ${epoch}, and no write was sent`,
  'proved-by-write': ({ outcomeKind, epoch }) => `Board confirmed ${outcomeKind} by this reconciler at epoch ${epoch}`,
}

export const OUTCOME_REASONS = Object.freeze(Object.keys(NOTES))

const noteFor = (reason, values = {}) => NOTES[reason](values)
const hex = (text) => createHash('sha256').update(text, 'utf8').digest('hex')
const iso = (now) => new Date(now).toISOString()
const isText = (value) => typeof value === 'string' && value.length > 0
const isEpoch = (value) => Number.isInteger(value) && value >= 1
const isSha256Hex = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
const COMMIT_PATTERN = /^[0-9a-f]{40,64}$/
const URL_OR_HOSTPORT = /^(?:https?:\/\/|ws:\/\/|wss:\/\/)|:\/\/|\b(?:localhost|127\.0\.0\.1|0\.0\.0\.0):\d+\b/i

function requiredText(value, what) {
  if (!isText(value)) throw new Error(`an outcome operation needs ${what}`)
  return value
}

function stableBoardId(board) {
  requiredText(board, 'a stable board identifier (not a URL)')
  if (URL_OR_HOSTPORT.test(board)) {
    throw new Error('an outcome operation board identifier must never be a URL or port')
  }
  return board
}

function validateOutcomeKind(outcomeKind) {
  if (!OUTCOME_KINDS.includes(outcomeKind)) {
    throw new Error('an outcome operation needs outcomeKind finish or cancel')
  }
  return outcomeKind
}

function validateCommitHash(value, what, { required = false } = {}) {
  if (value === null || value === undefined) {
    if (required) throw new Error(`an outcome commitment needs an exact hex ${what}`)
    return null
  }
  if (typeof value !== 'string' || !COMMIT_PATTERN.test(value)) {
    throw new Error(`an outcome commitment ${what} must be a 40-64 char lowercase hex commit hash`)
  }
  return value
}

/** Exact Board completion result text owned by this slice for verified `finish`. */
export function publishedTextFor(operationId, commitSha, baseSha) {
  if (!isSha256Hex(operationId)) throw new Error('publishedTextFor needs a valid operationId')
  validateCommitHash(commitSha, 'commitSha', { required: true })
  validateCommitHash(baseSha, 'baseSha', { required: true })
  return `pilot-finish commit=${commitSha} base=${baseSha} [pilot-op ${operationId}]`
}

/** Exact Board cancellation reason owned by this slice for `cancel`. */
export function cancelReasonFor(operationId, { commitSha = null, externalEffectCommitted = false } = {}) {
  if (!isSha256Hex(operationId)) throw new Error('cancelReasonFor needs a valid operationId')
  if (externalEffectCommitted) {
    validateCommitHash(commitSha, 'commitSha', { required: true })
    return `pilot-cancel external-commit=${commitSha} [pilot-op ${operationId}]`
  }
  return `pilot-cancel [pilot-op ${operationId}]`
}

/** Immutable commitment binding the exact local terminal outcome facts, commit/base SHAs, external effect, and claim/epoch. */
export function outcomeCommitment({
  taskId,
  executionId,
  submissionId = null,
  outcomeKind,
  commitSha = null,
  baseSha = null,
  externalEffectCommitted,
  claimGeneration,
  boardEpoch,
}) {
  requiredText(String(taskId ?? ''), 'a ledger task id')
  requiredText(String(executionId ?? ''), 'an execution id')
  validateOutcomeKind(outcomeKind)
  if (typeof externalEffectCommitted !== 'boolean') {
    throw new Error('an outcome commitment needs a boolean externalEffectCommitted')
  }
  if (!isEpoch(claimGeneration)) throw new Error('an outcome commitment needs a positive integer claimGeneration')
  if (!isEpoch(boardEpoch)) throw new Error('an outcome commitment needs a positive integer boardEpoch')

  const normalizedSubmission = outcomeKind === 'finish'
    ? requiredText(String(submissionId ?? ''), 'a submission id for finish')
    : (submissionId === null || submissionId === undefined ? null : requiredText(String(submissionId), 'a submission id'))

  const normalizedCommit = validateCommitHash(commitSha, 'commitSha', {
    required: outcomeKind === 'finish' || externalEffectCommitted === true,
  })
  const normalizedBase = validateCommitHash(baseSha, 'baseSha', {
    required: outcomeKind === 'finish',
  })

  return hex(JSON.stringify({
    v: IDENTITY_VERSION,
    kind: 'terminal-outcome',
    taskId: String(taskId),
    executionId: String(executionId),
    submissionId: normalizedSubmission,
    outcomeKind,
    commitSha: normalizedCommit,
    baseSha: normalizedBase,
    externalEffectCommitted,
    claimGeneration,
    boardEpoch,
  }))
}

/** Stable URL-independent operation identity for one terminal outcome (`finish` or `cancel`). */
export function outcomeOperationIdentity({ board, boardTaskId, taskId, executionId, outcomeKind }) {
  stableBoardId(board)
  requiredText(String(boardTaskId ?? ''), 'a board task id')
  requiredText(String(taskId ?? ''), 'a ledger task id')
  requiredText(String(executionId ?? ''), 'an execution id')
  validateOutcomeKind(outcomeKind)
  return hex(JSON.stringify({
    v: IDENTITY_VERSION,
    board,
    boardTask: String(boardTaskId),
    task: String(taskId),
    execution: String(executionId),
    outcomeKind,
  }))
}

/** Build a normalized ledger outcome descriptor from a `taskView` plus execution/commit/claim metadata. */
export function ledgerOutcomeFromTask(task, {
  executionId,
  submissionId = null,
  commitSha = null,
  baseSha = null,
  externalEffectCommitted = false,
  claimGeneration,
  boardEpoch,
} = {}) {
  if (!task || typeof task !== 'object') return null
  const outcomeKind = task.status === 'done'
    ? 'finish'
    : task.status === 'cancelled'
      ? 'cancel'
      : null
  return {
    taskId: String(task.id ?? ''),
    executionId: String(executionId ?? task.executionId ?? ''),
    submissionId: submissionId ?? null,
    status: task.status,
    outcomeKind,
    commitSha: commitSha ?? task.handoff?.commit ?? null,
    baseSha: baseSha ?? task.handoff?.base ?? null,
    externalEffectCommitted: Boolean(externalEffectCommitted),
    abortPending: task.status === 'cancelled' ? Boolean(task.abortPending) : false,
    claimGeneration,
    boardEpoch,
  }
}

/**
 * Closed, structured operator choices for unresolved, outage, conflict, or claim-loss outcomes,
 * bound to `(operationId, outcomeKind, claimGeneration, boardEpoch, externalEffectCommitted)`.
 * Unsafe destructive actions (`keep-ledger-outcome`, `reclaim-board-task`) are omitted while `publishing`.
 */
export function operatorChoicesFor(result) {
  const state = result?.state
  if (state === 'published' || state === 'superseded') return []
  const base = CHOICES_BY_REASON[result?.reason]
  if (!base || base.length === 0) return []

  let actions = [...base]
  if (result?.externalEffectCommitted === true && result?.outcomeKind === 'cancel' && !actions.includes('verify-external-effect')) {
    actions.push('verify-external-effect')
  }
  if (state === 'publishing') {
    if (result?.reason === 'board-unreachable') {
      actions = ['retry-reconcile', 'inspect-board-outcome']
      if (result?.externalEffectCommitted === true && result?.outcomeKind === 'cancel') {
        actions.push('verify-external-effect')
      }
    } else {
      actions = actions.filter((action) => action !== 'keep-ledger-outcome' && action !== 'reclaim-board-task')
    }
  }
  if (actions.length === 0) return []

  const operationId = isSha256Hex(result?.operationId) ? result.operationId : null
  const outcomeKind = OUTCOME_KINDS.includes(result?.outcomeKind) ? result.outcomeKind : null
  const externalEffectCommitted = Boolean(result?.externalEffectCommitted)
  const claimGeneration = isEpoch(result?.claimGeneration) ? result.claimGeneration : null
  const boardEpoch = isEpoch(result?.boardEpoch) ? result.boardEpoch : null
  return actions.map((action) => ({
    action,
    label: CHOICE_LABELS[action],
    operationId,
    outcomeKind,
    externalEffectCommitted,
    claimGeneration,
    boardEpoch,
  }))
}

/**
 * Refcounted live publication reservations keyed by resolved SQLite path. Closing one handle releases
 * only the operations that handle claimed (`owned`), preserving reservations held by other live
 * handles on the same file until the last handle closes.
 */
const liveReservations = new Map()

/**
 * Opens the isolated SQLite terminal-outcome receipt store at `file`. Never the Board's `local.db`
 * and never the pod's Task ledger (`tasks.sqlite`).
 */
export function openCancelFinishReceipts(file) {
  const db = new DatabaseSync(file)
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA synchronous = FULL')
  db.exec('PRAGMA busy_timeout = 5000')

  db.exec(`CREATE TABLE IF NOT EXISTS outcome_operations (
    operation_id TEXT PRIMARY KEY NOT NULL,
    board TEXT NOT NULL,
    board_task_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    execution_id TEXT NOT NULL,
    submission_id TEXT,
    outcome_kind TEXT NOT NULL CHECK (outcome_kind IN ('finish', 'cancel')),
    commit_sha TEXT,
    base_sha TEXT,
    external_effect_committed INTEGER NOT NULL CHECK (external_effect_committed IN (0, 1)),
    claim_generation INTEGER NOT NULL CHECK (claim_generation >= 1),
    board_epoch INTEGER NOT NULL CHECK (board_epoch >= 1),
    observed_board_epoch INTEGER,
    outcome_commitment TEXT NOT NULL,
    reconciler TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('prepared', 'publishing', 'published', 'unresolved', 'superseded')),
    reason TEXT,
    note TEXT,
    operator_choices TEXT,
    reserve TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`)
  // Existing unsigned pilot operations retain their original publication bytes.
  if (!db.prepare('PRAGMA table_info(outcome_operations)').all().some(column => column.name === 'signed_result')) {
    db.exec('ALTER TABLE outcome_operations ADD COLUMN signed_result TEXT')
  }
  // Atomic single-winner fence: at most ONE terminal outcome (`finish` OR `cancel`) per execution on a Board task.
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS outcome_operations_winner ON outcome_operations(board, board_task_id, task_id, execution_id)')

  db.exec(`CREATE TABLE IF NOT EXISTS outcome_attempts (
    seq INTEGER PRIMARY KEY,
    operation_id TEXT NOT NULL,
    attempted_operation_id TEXT NOT NULL,
    board TEXT NOT NULL,
    board_task_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    execution_id TEXT NOT NULL,
    outcome_kind TEXT NOT NULL CHECK (outcome_kind IN ('finish', 'cancel')),
    kind TEXT NOT NULL,
    outcome TEXT NOT NULL,
    reason TEXT NOT NULL,
    external_effect_committed INTEGER NOT NULL DEFAULT 0 CHECK (external_effect_committed IN (0, 1)),
    created_at TEXT NOT NULL
  )`)
  db.exec('CREATE INDEX IF NOT EXISTS outcome_attempts_operation ON outcome_attempts(operation_id, seq)')
  db.exec('CREATE INDEX IF NOT EXISTS outcome_attempts_attempted ON outcome_attempts(attempted_operation_id, seq)')
  db.exec('CREATE INDEX IF NOT EXISTS outcome_attempts_scope ON outcome_attempts(board, board_task_id, task_id, execution_id, seq)')

  const table = 'outcome_operations'
  const getOperation = db.prepare(`SELECT * FROM ${table} WHERE operation_id=?`)
  const getByScope = db.prepare(`SELECT * FROM ${table} WHERE board=? AND board_task_id=? AND task_id=? AND execution_id=?`)
  const insertOperation = db.prepare(`INSERT INTO ${table}
    (operation_id,board,board_task_id,task_id,execution_id,submission_id,outcome_kind,
     commit_sha,base_sha,external_effect_committed,claim_generation,board_epoch,
     outcome_commitment,reconciler,signed_result,state,reason,note,operator_choices,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'prepared','prepared',?,NULL,?,?)`)
  const addAttempt = db.prepare(`INSERT INTO outcome_attempts
    (operation_id,attempted_operation_id,board,board_task_id,task_id,execution_id,outcome_kind,kind,outcome,reason,external_effect_committed,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
  const reserve = db.prepare(`UPDATE ${table} SET state='publishing', reason=NULL, note=NULL, operator_choices=NULL, observed_board_epoch=NULL, reserve=?, updated_at=?
    WHERE operation_id=? AND state IN ('prepared','unresolved')`)
  const markUnresolved = db.prepare(`UPDATE ${table} SET state='unresolved', reason=?, note=?, operator_choices=?, observed_board_epoch=?, updated_at=?
    WHERE operation_id=? AND state IN ('prepared','unresolved')`)
  const settleRow = db.prepare(`UPDATE ${table} SET state=?, reason=?, note=?, operator_choices=?, observed_board_epoch=?, reserve=NULL, updated_at=?
    WHERE operation_id=? AND reserve IS ?`)
  const listRows = db.prepare(`SELECT * FROM ${table} ORDER BY created_at, operation_id`)
  const attemptsByOp = db.prepare(`SELECT operation_id,attempted_operation_id,outcome_kind,kind,outcome,reason,external_effect_committed,created_at
    FROM outcome_attempts WHERE operation_id=? OR attempted_operation_id=? ORDER BY seq`)
  const attemptsByScope = db.prepare(`SELECT operation_id,attempted_operation_id,outcome_kind,kind,outcome,reason,external_effect_committed,created_at
    FROM outcome_attempts WHERE board=? AND board_task_id=? AND task_id=? AND execution_id=? ORDER BY seq`)

  const key = resolve(file)
  let entry = liveReservations.get(key)
  if (!entry) {
    entry = { ops: new Set(), handles: 0 }
    liveReservations.set(key, entry)
  }
  entry.handles += 1
  const live = entry.ops
  const owned = new Set()
  let closed = false

  const transaction = (body) => {
    db.exec('BEGIN IMMEDIATE')
    try {
      const value = body()
      db.exec('COMMIT')
      return value
    } catch (error) {
      try { db.exec('ROLLBACK') } catch { /* ignore */ }
      throw error
    }
  }

  const storedChoicesFor = (state, reason, operationId, outcomeKind, externalEffectCommitted, claimGeneration, boardEpoch) => {
    const structured = operatorChoicesFor({
      state,
      reason,
      operationId,
      outcomeKind,
      externalEffectCommitted,
      claimGeneration,
      boardEpoch,
    })
    return structured.length > 0 ? JSON.stringify(structured.map((choice) => choice.action)) : null
  }

  const parseStoredActions = (raw) => {
    if (!raw) return null
    try {
      const parsed = JSON.parse(raw)
      if (!Array.isArray(parsed)) return null
      return parsed.filter((action) => OUTCOME_OPERATOR_ACTIONS.includes(action))
    } catch {
      return null
    }
  }

  const view = (row) => {
    if (row === undefined) return undefined
    const choiceBoardEpoch = isEpoch(row.observed_board_epoch) ? row.observed_board_epoch : row.board_epoch
    const externalEffectCommitted = row.external_effect_committed === 1
    const persistedActions = parseStoredActions(row.operator_choices)
    let choices = []
    if (row.state !== 'published' && row.state !== 'superseded') {
      if (persistedActions && persistedActions.length > 0) {
        const filtered = row.state === 'publishing'
          ? persistedActions.filter((action) => action !== 'keep-ledger-outcome' && action !== 'reclaim-board-task')
          : persistedActions
        choices = filtered.map((action) => ({
          action,
          label: CHOICE_LABELS[action],
          operationId: isSha256Hex(row.operation_id) ? row.operation_id : null,
          outcomeKind: OUTCOME_KINDS.includes(row.outcome_kind) ? row.outcome_kind : null,
          externalEffectCommitted,
          claimGeneration: isEpoch(row.claim_generation) ? row.claim_generation : null,
          boardEpoch: isEpoch(choiceBoardEpoch) ? choiceBoardEpoch : null,
        }))
      } else if (row.reason) {
        choices = operatorChoicesFor({
          state: row.state,
          reason: row.reason,
          operationId: row.operation_id,
          outcomeKind: row.outcome_kind,
          externalEffectCommitted,
          claimGeneration: row.claim_generation,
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
      submissionId: row.submission_id ?? null,
      outcomeKind: row.outcome_kind,
      commitSha: row.commit_sha ?? null,
      baseSha: row.base_sha ?? null,
      externalEffectCommitted,
      claimGeneration: row.claim_generation,
      boardEpoch: row.board_epoch,
      ...(isEpoch(row.observed_board_epoch) ? { observedBoardEpoch: row.observed_board_epoch } : {}),
      outcomeCommitment: row.outcome_commitment,
      ...(row.signed_result !== null && { signedResult: row.signed_result }),
      reconciler: row.reconciler,
      state: row.state,
      reason: row.reason ?? undefined,
      note: row.note ?? undefined,
      operatorChoices: choices,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  const recordAttemptRow = ({
    operationId,
    attemptedOperationId = operationId,
    board,
    boardTaskId,
    taskId,
    executionId,
    outcomeKind,
    kind,
    outcome,
    reason,
    externalEffectCommitted = false,
    now,
  }) => {
    if (!Object.hasOwn(NOTES, reason)) throw new Error('unknown outcome reason code')
    addAttempt.run(
      operationId,
      attemptedOperationId,
      board,
      String(boardTaskId),
      String(taskId),
      String(executionId),
      outcomeKind,
      kind,
      outcome,
      reason,
      externalEffectCommitted ? 1 : 0,
      iso(now),
    )
  }

  const mapAttempt = (row) => ({
    operationId: row.operation_id,
    attemptedOperationId: row.attempted_operation_id,
    outcomeKind: row.outcome_kind,
    kind: row.kind,
    outcome: row.outcome,
    reason: row.reason,
    externalEffectCommitted: row.external_effect_committed === 1,
    createdAt: row.created_at,
  })

  return {
    db,

    /**
     * Atomically claim the single terminal outcome winner slot for `(board, boardTaskId, taskId, executionId)`.
     * Idempotent replay with matching commitment returns the existing receipt.
     * Any opposing outcome (`finish` vs `cancel`) or differing commitment fails closed with `409`
     * (`code: 'outcome-conflict'`) while recording the rejected attempt in `outcome_attempts`.
     */
    prepare({
      board,
      boardTaskId,
      taskId,
      executionId,
      submissionId = null,
      outcomeKind,
      commitSha = null,
      baseSha = null,
      externalEffectCommitted = false,
      claimGeneration,
      boardEpoch,
      reconciler,
      signedResult = null,
      now = Date.now(),
    }) {
      stableBoardId(board)
      requiredText(String(boardTaskId ?? ''), 'a board task id')
      requiredText(String(taskId ?? ''), 'a ledger task id')
      requiredText(String(executionId ?? ''), 'an execution id')
      validateOutcomeKind(outcomeKind)
      requiredText(reconciler, 'a reconciler actor')
      if (!isEpoch(claimGeneration)) throw new Error('an outcome operation needs a positive integer claimGeneration')
      if (!isEpoch(boardEpoch)) throw new Error('an outcome operation needs a positive integer boardEpoch')

      const commitment = publicationCommitment(signedResult, {
        board, boardTaskId, reconciler,
        taskId,
        executionId,
        submissionId,
        outcomeKind,
        commitSha,
        baseSha,
        externalEffectCommitted,
        claimGeneration,
        boardEpoch,
      })
      const operationId = outcomeOperationIdentity({ board, boardTaskId, taskId, executionId, outcomeKind })
      const normalizedSubmission = outcomeKind === 'finish'
        ? String(submissionId)
        : (submissionId === null || submissionId === undefined ? null : String(submissionId))
      const normalizedCommit = commitSha ?? null
      const normalizedBase = baseSha ?? null

      const outcome = transaction(() => {
        const previous = getOperation.get(operationId)
        if (previous) {
          if (previous.outcome_commitment === commitment) {
            return { ok: true, row: previous }
          }
          recordAttemptRow({
            operationId: previous.operation_id,
            attemptedOperationId: operationId,
            board,
            boardTaskId,
            taskId,
            executionId,
            outcomeKind,
            kind: 'prepare',
            outcome: 'rejected',
            reason: 'outcome-conflict',
            externalEffectCommitted,
            now,
          })
          return {
            ok: false,
            winnerOperationId: previous.operation_id,
            winnerOutcomeKind: previous.outcome_kind,
            message: 'Outcome operation already prepared with another commitment',
          }
        }

        const winner = getByScope.get(board, String(boardTaskId), String(taskId), String(executionId))
        if (winner) {
          recordAttemptRow({
            operationId: winner.operation_id,
            attemptedOperationId: operationId,
            board,
            boardTaskId,
            taskId,
            executionId,
            outcomeKind,
            kind: 'prepare',
            outcome: 'rejected',
            reason: 'outcome-conflict',
            externalEffectCommitted,
            now,
          })
          return {
            ok: false,
            winnerOperationId: winner.operation_id,
            winnerOutcomeKind: winner.outcome_kind,
            message: 'Terminal outcome already claimed for this execution',
          }
        }

        const createdAt = iso(now)
        const note = noteFor('prepared', { outcomeKind, epoch: boardEpoch })
        insertOperation.run(
          operationId,
          board,
          String(boardTaskId),
          String(taskId),
          String(executionId),
          normalizedSubmission,
          outcomeKind,
          normalizedCommit,
          normalizedBase,
          externalEffectCommitted ? 1 : 0,
          claimGeneration,
          boardEpoch,
          commitment,
          String(reconciler),
          signedResult,
          note,
          createdAt,
          createdAt,
        )
        recordAttemptRow({
          operationId,
          attemptedOperationId: operationId,
          board,
          boardTaskId,
          taskId,
          executionId,
          outcomeKind,
          kind: 'prepare',
          outcome: 'prepared',
          reason: 'prepared',
          externalEffectCommitted,
          now,
        })
        return { ok: true, row: getOperation.get(operationId) }
      })

      if (!outcome.ok) {
        throw Object.assign(new Error(outcome.message), {
          statusCode: 409,
          code: 'outcome-conflict',
          winnerOperationId: outcome.winnerOperationId,
          winnerOutcomeKind: outcome.winnerOutcomeKind,
        })
      }
      return view(outcome.row)
    },

    read(operationId) {
      return view(getOperation.get(operationId))
    },

    findWinner({ board, boardTaskId, taskId, executionId }) {
      return view(getByScope.get(board, String(boardTaskId), String(taskId), String(executionId)))
    },

    list() {
      return listRows.all().map(view)
    },

    attempts(operationId) {
      return attemptsByOp.all(operationId, operationId).map(mapAttempt)
    },

    attemptsFor({ board, boardTaskId, taskId, executionId }) {
      return attemptsByScope.all(board, String(boardTaskId), String(taskId), String(executionId)).map(mapAttempt)
    },

    recordConflictAttempt({
      winnerOperationId,
      attemptedOperationId,
      board,
      boardTaskId,
      taskId,
      executionId,
      outcomeKind,
      externalEffectCommitted = false,
      kind = 'reconcile',
      reason = 'outcome-conflict',
      now = Date.now(),
    }) {
      validateOutcomeKind(outcomeKind)
      recordAttemptRow({
        operationId: winnerOperationId,
        attemptedOperationId: attemptedOperationId ?? winnerOperationId,
        board,
        boardTaskId,
        taskId,
        executionId,
        outcomeKind,
        kind,
        outcome: 'rejected',
        reason,
        externalEffectCommitted,
        now,
      })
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
      recordAttemptRow({
        operationId,
        attemptedOperationId: operationId,
        board: existing.board,
        boardTaskId: existing.board_task_id,
        taskId: existing.task_id,
        executionId: existing.execution_id,
        outcomeKind: existing.outcome_kind,
        kind: 'publish',
        outcome: 'reserved',
        reason: 'proved-by-write',
        externalEffectCommitted: existing.external_effect_committed === 1,
        now,
      })
      return token
    },

    /** Record an outage or pre-write check failure into `unresolved` without claiming `publishing`. */
    recordUnresolved(operationId, { reason, epoch, now = Date.now() }) {
      const existing = getOperation.get(operationId)
      if (!existing) return undefined
      if (!Object.hasOwn(NOTES, reason)) throw new Error('unknown outcome reason code')
      if (existing.state !== 'prepared' && existing.state !== 'unresolved') return view(existing)
      if (live.has(operationId)) return view(existing)
      const effectiveEpoch = isEpoch(epoch) ? epoch : existing.board_epoch
      const externalEffectCommitted = existing.external_effect_committed === 1
      const note = noteFor(reason, { state: 'unresolved', outcomeKind: existing.outcome_kind, epoch: effectiveEpoch })
      const choicesJson = storedChoicesFor(
        'unresolved',
        reason,
        operationId,
        existing.outcome_kind,
        externalEffectCommitted,
        existing.claim_generation,
        effectiveEpoch,
      )
      markUnresolved.run(reason, note, choicesJson, effectiveEpoch, iso(now), operationId)
      recordAttemptRow({
        operationId,
        attemptedOperationId: operationId,
        board: existing.board,
        boardTaskId: existing.board_task_id,
        taskId: existing.task_id,
        executionId: existing.execution_id,
        outcomeKind: existing.outcome_kind,
        kind: 'reconcile',
        outcome: 'unresolved',
        reason,
        externalEffectCommitted,
        now,
      })
      return view(getOperation.get(operationId))
    },

    /**
     * Conclude an attempt. Only the reservation's own token can leave a live `publishing` row;
     * a crash marker whose reservation is not live in this process may be repaired by reading.
     */
    settle(operationId, token, { state, reason, epoch, attemptKind = 'settle', attemptOutcome = state, now = Date.now() }) {
      const existing = getOperation.get(operationId)
      if (!existing) return undefined
      if (!OUTCOME_STATES.includes(state)) throw new Error('unknown outcome receipt state')
      if (!Object.hasOwn(NOTES, reason)) throw new Error('unknown outcome reason code')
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
      const externalEffectCommitted = existing.external_effect_committed === 1
      const note = noteFor(reason, { state, outcomeKind: existing.outcome_kind, epoch: effectiveEpoch })
      const choicesJson = state === 'unresolved'
        ? storedChoicesFor(
            state,
            reason,
            operationId,
            existing.outcome_kind,
            externalEffectCommitted,
            existing.claim_generation,
            effectiveEpoch,
          )
        : null
      settleRow.run(
        state,
        reason,
        note,
        choicesJson,
        state === 'unresolved' ? effectiveEpoch : null,
        iso(now),
        operationId,
        existing.reserve ?? null,
      )
      live.delete(operationId)
      owned.delete(operationId)
      recordAttemptRow({
        operationId,
        attemptedOperationId: operationId,
        board: existing.board,
        boardTaskId: existing.board_task_id,
        taskId: existing.task_id,
        executionId: existing.execution_id,
        outcomeKind: existing.outcome_kind,
        kind: attemptKind,
        outcome: attemptOutcome,
        reason,
        externalEffectCommitted,
        now,
      })
      return view(getOperation.get(operationId))
    },

    inFlight(operationId) {
      return live.has(operationId)
    },

    close() {
      if (closed) return
      closed = true
      for (const opId of owned) live.delete(opId)
      owned.clear()
      entry.handles -= 1
      if (entry.handles === 0 && live.size === 0) liveReservations.delete(key)
      try { db.close() } catch { /* already closed */ }
    },
  }
}

const out = (operationId, state, reason, record, extra = {}) => {
  const outcomeKind = extra.outcomeKind ?? record?.outcomeKind ?? null
  const externalEffectCommitted = extra.externalEffectCommitted ?? record?.externalEffectCommitted ?? false
  const claimGeneration = extra.claimGeneration ?? record?.claimGeneration ?? null
  const boardEpoch = extra.boardEpoch ?? record?.observedBoardEpoch ?? record?.boardEpoch ?? null
  const epoch = extra.epoch ?? boardEpoch ?? 0
  const posted = extra.posted ?? 0
  return {
    operationId,
    state,
    reason,
    note: noteFor(reason, { state, outcomeKind, epoch }),
    posted,
    ...(outcomeKind ? { outcomeKind } : {}),
    commitSha: record?.commitSha ?? null,
    baseSha: record?.baseSha ?? null,
    externalEffectCommitted: Boolean(externalEffectCommitted),
    ...(extra.abortPending !== undefined ? { abortPending: Boolean(extra.abortPending) } : {}),
    ...(extra.statusCode !== undefined ? { statusCode: extra.statusCode } : {}),
    ...(extra.winnerOperationId !== undefined ? { winnerOperationId: extra.winnerOperationId } : {}),
    ...(extra.winnerOutcomeKind !== undefined ? { winnerOutcomeKind: extra.winnerOutcomeKind } : {}),
    operatorChoices: operatorChoicesFor({
      state,
      reason,
      operationId,
      outcomeKind,
      externalEffectCommitted,
      claimGeneration,
      boardEpoch,
    }),
  }
}

// Bind the exact signed bytes to the winner, including across restart or key
// rotation. Never replace a signed finish with an unsigned legacy result.
export function publicFinishCommitment(facts) {
  return hex(JSON.stringify([outcomeOperationIdentity(facts), outcomeCommitment(facts), facts.reconciler]))
}

function publicationCommitment(result, facts) {
  if (result == null) return outcomeCommitment(facts)
  const commitment = publicFinishCommitment(facts)
  if (facts.outcomeKind !== 'finish' || parseOutcome(result)?.commitment !== commitment) {
    throw new Error('Public outcome does not bind this finish')
  }
  return hex(JSON.stringify([commitment, result]))
}

function finishText(record) {
  return record.signedResult ?? publishedTextFor(record.operationId, record.commitSha, record.baseSha)
}

/** Verify the local ledger outcome still matches this operation's immutable commitment. */
function outcomeMatches(record, ledger) {
  if (!ledger || typeof ledger !== 'object') return false
  if (String(ledger.taskId ?? '') !== String(record.taskId)) return false
  if (String(ledger.executionId ?? '') !== String(record.executionId)) return false
  if ((ledger.submissionId ?? null) !== (record.submissionId ?? null)) return false
  if (Boolean(ledger.externalEffectCommitted) !== Boolean(record.externalEffectCommitted)) return false
  if ((ledger.commitSha ?? null) !== (record.commitSha ?? null)) return false
  if ((ledger.baseSha ?? null) !== (record.baseSha ?? null)) return false
  if (Number(ledger.claimGeneration) !== record.claimGeneration) return false
  if (Number(ledger.boardEpoch) !== record.boardEpoch) return false
  try {
    return publicationCommitment(record.signedResult, {
      board: record.board, boardTaskId: record.boardTaskId, reconciler: record.reconciler,
      taskId: ledger.taskId,
      executionId: ledger.executionId,
      submissionId: ledger.submissionId ?? null,
      outcomeKind: record.outcomeKind,
      commitSha: ledger.commitSha ?? null,
      baseSha: ledger.baseSha ?? null,
      externalEffectCommitted: Boolean(ledger.externalEffectCommitted),
      claimGeneration: Number(ledger.claimGeneration),
      boardEpoch: Number(ledger.boardEpoch),
    }) === record.outcomeCommitment
  } catch {
    return false
  }
}

function finishEvidence(task, events, record) {
  let expectedResult
  try {
    expectedResult = finishText(record)
  } catch {
    return { ok: false, reason: 'outcome-foreign', epoch: record.boardEpoch }
  }
  const taskEpoch = Number(task.epoch) || 0
  if (taskEpoch !== record.boardEpoch) {
    return { ok: false, reason: 'outcome-foreign', epoch: isEpoch(taskEpoch) ? taskEpoch : record.boardEpoch }
  }
  if (task.result !== expectedResult || (record.signedResult && (task.for !== record.reconciler || task.claim !== null))) {
    return { ok: false, reason: 'outcome-foreign', epoch: taskEpoch }
  }
  const all = (Array.isArray(events) ? events : [])
    .filter((event) => event?.type === 'task.completed' && String(event?.payload?.id) === String(record.boardTaskId))
  if (all.length === 0) return { ok: false, reason: 'outcome-unattributed' }

  const prepared = Date.parse(record.createdAt)
  const postPrepare = all.filter((event) => {
    const at = Date.parse(event?.createdAt)
    return Number.isFinite(at) && Number.isFinite(prepared) && at >= prepared
  })
  if (postPrepare.length === 0) {
    return { ok: false, reason: 'outcome-predates-settlement', epoch: record.boardEpoch }
  }

  const atBoundEpoch = postPrepare.filter((event) => Number(event?.payload?.epoch ?? event?.message?.task?.epoch) === record.boardEpoch)
  if (atBoundEpoch.length > 1) return { ok: false, reason: 'outcome-ambiguous' }
  if (atBoundEpoch.length === 1) {
    const event = atBoundEpoch[0]
    if (event.payload?.by?.actor !== record.reconciler) return { ok: false, reason: 'outcome-foreign', epoch: record.boardEpoch }
    if (event.payload?.result !== expectedResult) return { ok: false, reason: 'outcome-foreign', epoch: record.boardEpoch }
    return { ok: true }
  }

  if (postPrepare.length > 1) return { ok: false, reason: 'outcome-ambiguous' }
  const epoch = Number(postPrepare[0]?.payload?.epoch ?? postPrepare[0]?.message?.task?.epoch) || 0
  return { ok: false, reason: 'outcome-epoch-mismatch', epoch: isEpoch(epoch) ? epoch : record.boardEpoch }
}

function cancelEvidence(task, events, record) {
  let expectedReason
  try {
    expectedReason = cancelReasonFor(record.operationId, {
      commitSha: record.commitSha,
      externalEffectCommitted: record.externalEffectCommitted,
    })
  } catch {
    return { ok: false, reason: 'outcome-foreign', epoch: record.boardEpoch }
  }
  const taskEpoch = Number(task.epoch) || 0
  if (taskEpoch !== record.boardEpoch) {
    return { ok: false, reason: 'outcome-epoch-mismatch', epoch: isEpoch(taskEpoch) ? taskEpoch : record.boardEpoch }
  }
  if (task.reason !== expectedReason) {
    return { ok: false, reason: 'outcome-foreign', epoch: taskEpoch }
  }
  const all = (Array.isArray(events) ? events : [])
    .filter((event) => event?.type === 'task.canceled' && String(event?.payload?.id) === String(record.boardTaskId))
  if (all.length === 0) return { ok: false, reason: 'outcome-unattributed' }

  const prepared = Date.parse(record.createdAt)
  const postPrepare = all.filter((event) => {
    const at = Date.parse(event?.createdAt)
    return Number.isFinite(at) && Number.isFinite(prepared) && at >= prepared
  })
  if (postPrepare.length === 0) {
    return { ok: false, reason: 'outcome-predates-settlement', epoch: taskEpoch }
  }

  const atBoundEpoch = postPrepare.filter((event) => {
    const eventEpoch = event?.message?.task?.epoch
    return eventEpoch === undefined || Number(eventEpoch) === record.boardEpoch
  })
  if (atBoundEpoch.length > 1) return { ok: false, reason: 'outcome-ambiguous' }
  if (atBoundEpoch.length === 1) {
    const event = atBoundEpoch[0]
    if (event.payload?.by?.actor !== record.reconciler) return { ok: false, reason: 'outcome-foreign', epoch: taskEpoch }
    if (event.payload?.reason !== expectedReason) return { ok: false, reason: 'outcome-foreign', epoch: taskEpoch }
    return { ok: true }
  }

  if (postPrepare.length > 1) return { ok: false, reason: 'outcome-ambiguous' }
  const eventEpoch = Number(postPrepare[0]?.message?.task?.epoch) || 0
  return { ok: false, reason: 'outcome-epoch-mismatch', epoch: isEpoch(eventEpoch) ? eventEpoch : taskEpoch }
}

/**
 * Reconcile one terminal outcome operation (`finish` or `cancel`) against the local ledger and the Board.
 * Recomputes authoritative ledger terminal state before every read or write, re-reads DB state after
 * every `await`, repairs stale `publishing` markers by reading first, and never sends conflicting writes.
 */
export async function reconcileOutcome(store, operationId, {
  board,
  boardTaskId,
  taskId,
  executionId,
  outcomeKind,
  externalEffectCommitted = false,
  readTask,
  readEvents,
  readLedgerOutcome,
  publishOutcome,
  now = Date.now(),
} = {}) {
  // Async reads can cross a restart or a second handle's write. Never let
  // a changed receipt supply publication bytes after a different one passed.
  let initialReceipt
  const recheck = () => {
    const latest = store.read(operationId)
    if (initialReceipt && latest && (latest.outcomeCommitment !== initialReceipt.outcomeCommitment
        || latest.board !== initialReceipt.board || latest.boardTaskId !== initialReceipt.boardTaskId
        || latest.reconciler !== initialReceipt.reconciler || !outcomeMatches(latest, initialReceipt))) {
      return { done: true, result: out(operationId, latest.state, 'ledger-commitment-mismatch', latest) }
    }
    if (!latest) {
      if (isText(board) && !URL_OR_HOSTPORT.test(board) && boardTaskId && taskId && executionId) {
        const winner = store.findWinner({ board, boardTaskId, taskId, executionId })
        if (winner && winner.operationId !== operationId) {
          if (OUTCOME_KINDS.includes(outcomeKind)) {
            store.recordConflictAttempt({
              winnerOperationId: winner.operationId,
              attemptedOperationId: operationId,
              board,
              boardTaskId,
              taskId,
              executionId,
              outcomeKind,
              externalEffectCommitted,
              kind: 'reconcile',
              reason: 'outcome-conflict',
              now,
            })
          }
          return {
            done: true,
            result: out(operationId, 'unresolved', 'outcome-conflict', winner, {
              outcomeKind: outcomeKind ?? winner.outcomeKind,
              externalEffectCommitted: Boolean(externalEffectCommitted),
              statusCode: 409,
              winnerOperationId: winner.operationId,
              winnerOutcomeKind: winner.outcomeKind,
            }),
          }
        }
      }
      return { done: true, result: out(operationId, 'missing', 'no-operation', null) }
    }
    if (SETTLED.has(latest.state)) {
      return { done: true, result: out(operationId, latest.state, 'settled', latest) }
    }
    return { done: false, latest }
  }

  const initial = recheck()
  if (initial.done) return initial.result
  const record = initial.latest
  initialReceipt = record
  if (!isText(board) || URL_OR_HOSTPORT.test(board)) {
    return out(operationId, record.state, 'board-identity-missing', record)
  }
  if (board !== record.board) {
    return out(operationId, record.state, 'board-identity-mismatch', record)
  }

  let ledger
  try { ledger = await readLedgerOutcome?.() } catch { ledger = undefined }
  const afterLedger = recheck()
  if (afterLedger.done) return afterLedger.result
  const curAfterLedger = afterLedger.latest
  if (!ledger) {
    return out(operationId, curAfterLedger.state, 'ledger-outcome-missing', curAfterLedger)
  }
  const ledgerKind = ledger.outcomeKind
    ?? (ledger.status === 'done' ? 'finish' : ledger.status === 'cancelled' ? 'cancel' : null)
  if (!ledgerKind) {
    return out(operationId, curAfterLedger.state, 'ledger-not-terminal', curAfterLedger)
  }
  const abortPending = curAfterLedger.outcomeKind === 'cancel' ? Boolean(ledger.abortPending) : false
  if (ledgerKind !== curAfterLedger.outcomeKind) {
    if (curAfterLedger.state === 'publishing' && store.inFlight(operationId)) {
      return out(operationId, 'publishing', 'publish-in-flight', curAfterLedger, { abortPending })
    }
    const settled = store.settle(operationId, undefined, {
      state: 'superseded',
      reason: 'outcome-conflict',
      attemptKind: 'reconcile',
      attemptOutcome: 'rejected',
      now,
    })
    return out(operationId, 'superseded', 'outcome-conflict', settled, { statusCode: 409, abortPending })
  }
  if (!outcomeMatches(curAfterLedger, ledger)) {
    return out(operationId, curAfterLedger.state, 'ledger-commitment-mismatch', curAfterLedger, { abortPending })
  }

  let task
  try { task = await readTask?.(curAfterLedger.boardTaskId) } catch { task = undefined }
  const afterTask = recheck()
  if (afterTask.done) return afterTask.result
  const current = afterTask.latest
  if (current.state === 'publishing' && store.inFlight(operationId)) {
    return out(operationId, 'publishing', 'publish-in-flight', current, { abortPending })
  }
  if (!task) {
    if (current.state === 'publishing') {
      return out(operationId, 'publishing', 'board-unreachable', current, { abortPending })
    }
    const updated = store.recordUnresolved(operationId, { reason: 'board-unreachable', now })
    return out(operationId, updated?.state ?? current.state, 'board-unreachable', updated ?? current, { abortPending })
  }
  if (String(task.id) !== String(current.boardTaskId)) {
    return out(operationId, current.state, 'task-identity-mismatch', current, { abortPending })
  }

  const observedEpoch = isEpoch(Number(task.epoch)) ? Number(task.epoch) : current.boardEpoch
  const isBoardTerminal = task.state === 'completed' || task.state === 'canceled' || task.state === 'failed'

  if (isBoardTerminal) {
    const conflictingBoard = (current.outcomeKind === 'finish' && task.state !== 'completed')
      || (current.outcomeKind === 'cancel' && task.state !== 'canceled')
    if (conflictingBoard) {
      const settled = store.settle(operationId, undefined, {
        state: 'unresolved',
        reason: 'outcome-conflict-on-board',
        epoch: observedEpoch,
        attemptKind: 'reconcile',
        attemptOutcome: 'rejected',
        now,
      })
      return out(operationId, 'unresolved', 'outcome-conflict-on-board', settled, {
        epoch: observedEpoch,
        boardEpoch: observedEpoch,
        statusCode: 409,
        abortPending,
      })
    }

    let events
    try { events = await readEvents?.() } catch {
      const onErr = recheck()
      if (onErr.done) return onErr.result
      const latestErr = onErr.latest
      if (latestErr.state === 'publishing' && store.inFlight(operationId)) {
        return out(operationId, 'publishing', 'publish-in-flight', latestErr, { abortPending })
      }
      if (latestErr.state === 'publishing') {
        return out(operationId, 'publishing', 'board-unreachable', latestErr, { abortPending })
      }
      const updated = store.recordUnresolved(operationId, { reason: 'board-unreachable', now })
      return out(operationId, updated?.state ?? latestErr.state, 'board-unreachable', updated ?? latestErr, { abortPending })
    }
    const afterEvents = recheck()
    if (afterEvents.done) return afterEvents.result
    const latest = afterEvents.latest
    if (latest.state === 'publishing' && store.inFlight(operationId)) {
      return out(operationId, 'publishing', 'publish-in-flight', latest, { abortPending })
    }

    const proof = latest.outcomeKind === 'finish'
      ? finishEvidence(task, events, latest)
      : cancelEvidence(task, events, latest)
    if (!proof.ok) {
      const effectiveEpoch = isEpoch(proof.epoch) ? proof.epoch : observedEpoch
      const settled = store.settle(operationId, undefined, { state: 'unresolved', reason: proof.reason, epoch: effectiveEpoch, now })
      return out(operationId, 'unresolved', proof.reason, settled, {
        epoch: effectiveEpoch,
        boardEpoch: effectiveEpoch,
        abortPending,
      })
    }
    const settled = store.settle(operationId, undefined, { state: 'published', reason: 'proved-by-read', now })
    return out(operationId, 'published', 'proved-by-read', settled, { abortPending })
  }

  // Board task is still open: verify claim/epoch preconditions before reserving publication.
  if (current.outcomeKind === 'finish') {
    const claimUntil = Date.parse(task.claim?.until)
    const validClaim = task.state === 'claimed'
      && task.claim
      && Number(task.epoch) === current.boardEpoch
      && task.claim.actor === current.reconciler
      && (!current.signedResult || task.for === current.reconciler)
      && Number.isFinite(claimUntil)
      && claimUntil > now
    if (!validClaim) {
      const settled = store.settle(operationId, undefined, { state: 'unresolved', reason: 'claim-lost', epoch: observedEpoch, now })
      return out(operationId, 'unresolved', 'claim-lost', settled, {
        epoch: observedEpoch,
        boardEpoch: observedEpoch,
        abortPending,
      })
    }
  } else if (Number(task.epoch) !== current.boardEpoch) {
    const settled = store.settle(operationId, undefined, { state: 'unresolved', reason: 'outcome-epoch-mismatch', epoch: observedEpoch, now })
    return out(operationId, 'unresolved', 'outcome-epoch-mismatch', settled, {
      epoch: observedEpoch,
      boardEpoch: observedEpoch,
      abortPending,
    })
  }

  // Stale `publishing` crash recovery when Board task is still open: settle the crash marker first, then claim once.
  if (current.state === 'publishing') {
    store.settle(operationId, undefined, { state: 'unresolved', reason: 'outcome-publish-unknown', now })
  }

  const token = store.claim(operationId, now)
  if (!token) {
    const raced = recheck()
    if (raced.done) return raced.result
    return out(operationId, raced.latest.state, 'publish-in-flight', raced.latest, { abortPending })
  }
  const claimedRecord = store.read(operationId)
  if (!claimedRecord || claimedRecord.outcomeCommitment !== current.outcomeCommitment
      || !outcomeMatches(claimedRecord, ledger)) {
    const stopped = store.settle(operationId, token, { state: 'unresolved', reason: 'ledger-commitment-mismatch', now })
    return out(operationId, 'unresolved', 'ledger-commitment-mismatch', stopped, { abortPending })
  }

  const payload = claimedRecord.outcomeKind === 'finish'
    ? { resultText: finishText(claimedRecord) }
    : {
        cancelReason: cancelReasonFor(claimedRecord.operationId, {
          commitSha: claimedRecord.commitSha,
          externalEffectCommitted: claimedRecord.externalEffectCommitted,
        }),
      }

  let answer
  try {
    answer = await publishOutcome?.(claimedRecord, payload)
  } catch {
    const settled = store.settle(operationId, token, { state: 'unresolved', reason: 'outcome-publish-unknown', now })
    return out(operationId, 'unresolved', 'outcome-publish-unknown', settled, { posted: 1, abortPending })
  }

  if (!answer || answer.status >= 400) {
    const code = answer?.json?.error?.code
    const reason = answer?.status === 409 && (code === 'claim_lost' || code === 'task_claimed')
      ? 'claim-lost'
      : answer?.status === 409 && code === 'task_finished'
        ? 'outcome-conflict-on-board'
        : 'board-refused'
    const settled = store.settle(operationId, token, { state: 'unresolved', reason, epoch: claimedRecord.boardEpoch, now })
    return out(operationId, 'unresolved', reason, settled, {
      posted: 1,
      abortPending,
      ...(reason === 'outcome-conflict-on-board' ? { statusCode: 409 } : {}),
    })
  }

  let after
  let events
  try {
    after = await readTask?.(claimedRecord.boardTaskId)
    events = await readEvents?.()
  } catch {
    const settled = store.settle(operationId, token, { state: 'unresolved', reason: 'accepted-unverified', now })
    return out(operationId, 'unresolved', 'accepted-unverified', settled, { posted: 1, abortPending })
  }

  const expectedState = claimedRecord.outcomeKind === 'finish' ? 'completed' : 'canceled'
  const proof = after && after.state === expectedState && String(after.id) === String(claimedRecord.boardTaskId)
    ? (claimedRecord.outcomeKind === 'finish' ? finishEvidence(after, events, claimedRecord) : cancelEvidence(after, events, claimedRecord))
    : { ok: false, reason: 'accepted-unverified' }

  if (!proof.ok) {
    const reason = proof.reason ?? 'accepted-unverified'
    const effectiveEpoch = isEpoch(proof.epoch) ? proof.epoch : claimedRecord.boardEpoch
    const settled = store.settle(operationId, token, { state: 'unresolved', reason, epoch: effectiveEpoch, now })
    return out(operationId, 'unresolved', reason, settled, {
      epoch: effectiveEpoch,
      boardEpoch: effectiveEpoch,
      posted: 1,
      abortPending,
    })
  }

  const settled = store.settle(operationId, token, { state: 'published', reason: 'proved-by-write', now })
  return out(operationId, 'published', 'proved-by-write', settled, { posted: 1, abortPending })
}
