// The fourth isolated #100 slice, and the #92 decision boundary in it: **decision -> unblock -> resume**.
//
// What it is: one durable SQLite receipt per decision operation, written *after* the pod's own Task ledger
// has admitted exactly one response and *before* anything is written to the Board, plus a reconciliation
// policy that lifts the Board's hold at most once and a resume gate that stays shut until the exact local
// receipt and the Board's own unblock evidence agree. It is pilot-only: no worker, scheduler, projection,
// workspace or chart imports it, and nothing here dispatches work or admits an execution.
//
// What it is not: a second copy of the decision. The Task ledger's own `task_inbox_receipts` row is the
// consent. This receipt records *this pod's own operation* - which exact ledger receipt, offer revision,
// Board task and hold epoch it is reconciling - and what it later proved. A receipt row never carries a
// claim token, a response body, an offer body or an untrusted error string.
//
// Two identities, both immutable:
//
//   decisionCommitment = sha256(canonical({v, kind, taskId, itemId, offerRevision, receiptId, status,
//                                             actor, actorKind, choiceId, response}))
//   operationId        = sha256(canonical({v, board, boardTask, task, item, receipt, offer}))
//
// `board` is a stable caller-supplied identifier, never the Board's URL: the loopback port changes when
// the service restarts, and an operation whose identity moved with the port could not be reconciled.
//
// A first-wins decision is the ledger's, not this module's. `reconcile` therefore recomputes the decision
// commitment from the ledger's current receipt before every read or write. If the item is still open, was
// fenced by a newer offer, was answered by someone else, or the ledger's receipt no longer matches this
// operation's exact commitment, nothing is sent.
//
// The Board `task.unblocked` event is the effect, and it is attributable: it names the reconciler actor and
// the task's epoch in the message it carries. One event is `published`; two are `unblock-ambiguous`; one
// by someone else is `unblock-foreign`; one that happened before this operation's receipt was prepared is
// `unblock-predates-decision`. An unblocked task with no readable event is `unblock-unattributed`. None of
// those is repaired by writing again.
//
// Text is not consent, and an unblock is not consent. A thread reply changes nothing here; a Board unblock
// without a matching ledger receipt can never satisfy the resume gate.
import { createHash, randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const IDENTITY_VERSION = 1

/** The Board hold kind and reason this pilot owns. A hold with any other text is never lifted. */
export const HOLD_KIND = 'awaiting-decision'

/** The exact, closed hold reason: the item and its immutable offer revision, nothing else. */
export function holdReasonFor(itemId, offerRevision) {
  if (typeof itemId !== 'string' || itemId.length === 0) throw new Error('a hold needs an item id')
  if (typeof offerRevision !== 'string' || offerRevision.length === 0) throw new Error('a hold needs an offer revision')
  return `pilot-offer ${itemId} rev ${offerRevision}`
}

/** Receipt states. `publishing` is durable before the unblock is sent, so a crash mid-write is visible. */
export const DECISION_STATES = ['prepared', 'publishing', 'published', 'unresolved', 'superseded']
const SETTLED = new Set(['published', 'superseded'])
// Monotone: a settled receipt never moves again, and `publishing` is only ever left for a conclusion.
const ALLOWED = {
  prepared: new Set(['publishing', 'published', 'unresolved', 'superseded']),
  unresolved: new Set(['publishing', 'published', 'unresolved', 'superseded']),
  publishing: new Set(['published', 'unresolved', 'superseded']),
  published: new Set(),
  superseded: new Set(),
}

// The closed reason vocabulary. Notes are fixed templates whose only interpolated values are validated
// integers and this helper's own closed state names, so a Board field or a thrown message cannot reach a
// receipt, a note or a log line.
const NOTES = {
  settled: ({ state }) => `already ${state}; nothing was read or written`,
  'no-operation': () => 'no decision operation was found for this id; nothing was read or written',
  'board-identity-missing': () => 'no stable board identifier was supplied, so this operation cannot be bound; nothing was read or written',
  'board-identity-mismatch': () => 'the supplied board identifier is not the one this receipt binds; nothing was read or written',
  'decision-receipt-missing': () => "the Task ledger holds no decision receipt for this item, so a reply or a Board state cannot stand in for consent; nothing was written",
  'decision-receipt-mismatch': () => "the Task ledger's current receipt is not this operation's exact decision commitment; nothing was written",
  'board-unreachable': () => 'the board could not be read; no write was sent and this receipt stays repairable',
  'task-identity-mismatch': () => 'the authoritative read is not the board task this receipt binds; nothing was written',
  'hold-mismatch': () => "the board task is held for something other than this exact offer, so this operation will not lift it; nothing was written",
  'hold-epoch-mismatch': ({ epoch }) => `the board task is at epoch ${epoch}, not the hold epoch this receipt binds; nothing was written`,
  'hold-still-present': () => 'the board still holds the task, so there is no unblock to reconcile; nothing was written',
  'unblock-foreign': () => 'the hold was lifted by an actor other than this operation, so this operation claims no effect; nothing was written',
  'unblock-ambiguous': () => 'the board records more than one unblock of this task, so this operation claims no single effect; nothing was written',
  'unblock-unattributed': () => "the board task is not held, but no readable task.unblocked event proves who lifted it; nothing was written",
  'unblock-epoch-mismatch': ({ epoch }) => `the unblock record is at epoch ${epoch}, not the hold epoch this receipt binds; nothing was written`,
  'unblock-predates-decision': () => 'the only unblock record predates this decision receipt, so an unblock alone is not consent and is not claimed as this effect; nothing was written',
  'publish-in-flight': () => "another reconcile holds this receipt's publication reservation; this call sent nothing",
  'unblock-outcome-unknown': () => 'the unblock attempt ended without a usable outcome, so an effect may already be committed. This receipt keeps the unknown outcome and sends nothing more; the next reconcile reads the board first',
  'board-refused': () => 'the board refused the unblock; nothing is claimed as published',
  'accepted-unverified': () => 'the board accepted the write but neither the task read nor its event stream confirms this exact unblock, so the outcome is unverified',
  'proved-by-read': ({ epoch }) => `proved by reading: exactly one task.unblocked names this operation's reconciler at hold epoch ${epoch}, and no write was sent`,
  'proved-by-unblock': ({ epoch }) => `exactly one task.unblocked names this operation's reconciler at hold epoch ${epoch}`,
  'resume-before-reconcile': ({ state }) => `the decision receipt is ${state}, not published; the resume gate stays shut`,
  'task-not-queued': () => 'the Task ledger is no longer queued to resume this exact item, so this operation admits nothing',
  'already-resumed': () => 'this operation already admitted its one resume; nothing was admitted again',
  resumed: () => 'the exact decision was reconciled and the parked Task resumed once',
}

const noteFor = (reason, values = {}) => NOTES[reason](values)
const hex = (text) => createHash('sha256').update(text, 'utf8').digest('hex')
const iso = (now) => new Date(now).toISOString()
const isText = (value) => typeof value === 'string' && value.length > 0
const isEpoch = (value) => Number.isInteger(value) && value >= 1

const requiredText = (value, what) => {
  if (!isText(value)) throw new Error(`a decision operation needs ${what}`)
  return value
}

/** The commitment binds the exact ledger receipt and the exact offer it answered. Nothing else goes in. */
export function decisionCommitment(decision) {
  return hex(JSON.stringify({
    v: IDENTITY_VERSION,
    kind: 'inbox-decision',
    taskId: decision.taskId,
    itemId: decision.itemId,
    offerRevision: decision.offerRevision,
    receiptId: decision.receiptId,
    status: decision.status,
    actor: decision.actor,
    actorKind: decision.actorKind,
    choiceId: decision.choiceId ?? null,
    response: decision.response ?? null,
  }))
}

/** The stable operation identity. `board` is a caller-supplied name, never a URL or a port. */
export function decisionOperationIdentity({ board, boardTaskId, taskId, itemId, receiptId, offerRevision }) {
  requiredText(board, 'a stable board identifier (not a URL)')
  return hex(JSON.stringify({
    v: IDENTITY_VERSION,
    board,
    boardTask: String(boardTaskId),
    task: String(taskId),
    item: String(itemId),
    receipt: String(receiptId),
    offer: String(offerRevision),
  }))
}

/**
 * The ledger's item view is the authority, and its shape is not the receipt's: `itemView` puts the
 * lifecycle on the item (`status`, `response`) and the receipt facts under `decision`. Reading a status
 * off `decision` yields `undefined`, so this projection - not each caller - owns that mapping.
 */
export function decisionFromItem(item, { taskId, itemId }) {
  if (!item?.decision) return null
  return {
    taskId, itemId, status: item.status, actor: item.decision.actor, actorKind: item.decision.actorKind,
    choiceId: item.decision.choiceId, response: item.response ?? null,
    receiptId: item.decision.receiptId, offerRevision: item.decision.offerRevision,
  }
}

/**
 * Live publication reservations, keyed by receipt file. Each entry holds `{ ops: Set<operationId>, handles }`
 * so every open handle on the same file in one process shares the live set, closing one handle only drops
 * the operations it claimed (`owned`), and the entry is removed only when the last handle closes.
 * It is deliberately not a cross-process lock: nothing here infers death from elapsed time.
 */
const liveReservations = new Map()

/**
 * Opens the decision receipt store at `file` - its own SQLite file, never the Board's `local.db` and never
 * the Task ledger. Every write is one transaction. The file is pilot state: a previous revision's file must
 * be recreated rather than migrated.
 */
export function openDecisionReceipts(file) {
  const db = new DatabaseSync(file)
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA synchronous = FULL')
  db.exec(`CREATE TABLE IF NOT EXISTS decision_operations (
    operation_id TEXT PRIMARY KEY NOT NULL,
    board TEXT NOT NULL,
    board_task_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    item_id TEXT NOT NULL,
    receipt_id TEXT NOT NULL,
    offer_revision TEXT NOT NULL,
    actor TEXT NOT NULL,
    actor_kind TEXT NOT NULL,
    status TEXT NOT NULL,
    choice_id TEXT,
    decision_commitment TEXT NOT NULL,
    reconciler TEXT NOT NULL,
    board_epoch INTEGER NOT NULL CHECK (board_epoch >= 1),
    state TEXT NOT NULL CHECK (state IN ('prepared','publishing','published','unresolved','superseded')),
    reason TEXT,
    note TEXT,
    reserve TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`)
  // One ledger receipt answers one offer, so it is one operation per board task. A second prepare with
  // different fields is refused rather than silently becoming a second operation.
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS decision_operations_receipt ON decision_operations(board, board_task_id, receipt_id, offer_revision)')
  // Append-only: what was attempted, when, and why. No row ever holds a claim token or an untrusted string.
  db.exec(`CREATE TABLE IF NOT EXISTS decision_attempts (
    seq INTEGER PRIMARY KEY,
    operation_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    outcome TEXT NOT NULL,
    reason TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`)
  db.exec('CREATE INDEX IF NOT EXISTS decision_attempts_operation ON decision_attempts(operation_id, seq)')
  // The one resume: a primary key on the operation is what makes a repeated gate call admit nothing.
  db.exec(`CREATE TABLE IF NOT EXISTS decision_resumes (
    operation_id TEXT PRIMARY KEY NOT NULL,
    task_id TEXT NOT NULL,
    item_id TEXT NOT NULL,
    receipt_id TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`)
  const table = 'decision_operations'
  const getOperation = db.prepare(`SELECT * FROM ${table} WHERE operation_id=?`)
  const getByReceipt = db.prepare(`SELECT * FROM ${table} WHERE board=? AND board_task_id=? AND receipt_id=? AND offer_revision=?`)
  const insertOperation = db.prepare(`INSERT INTO ${table}
    (operation_id,board,board_task_id,task_id,item_id,receipt_id,offer_revision,actor,actor_kind,status,choice_id,
     decision_commitment,reconciler,board_epoch,state,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'prepared',?,?)`)
  const addAttempt = db.prepare(`INSERT INTO decision_attempts(operation_id,kind,outcome,reason,created_at) VALUES(?,?,?,?,?)`)
  const reserve = db.prepare(`UPDATE ${table} SET state='publishing', reason=NULL, note=NULL, reserve=?, updated_at=?
    WHERE operation_id=? AND state IN ('prepared','unresolved')`)
  const settleRow = db.prepare(`UPDATE ${table} SET state=?, reason=?, note=?, reserve=NULL, updated_at=?
    WHERE operation_id=? AND reserve IS ?`)
  const listRows = db.prepare(`SELECT * FROM ${table} ORDER BY created_at, operation_id`)
  const attempts = db.prepare('SELECT kind,outcome,reason,created_at FROM decision_attempts WHERE operation_id=? ORDER BY seq')
  const resumeRow = db.prepare('SELECT * FROM decision_resumes WHERE operation_id=?')
  const insertResume = db.prepare(`INSERT OR IGNORE INTO decision_resumes(operation_id,task_id,item_id,receipt_id,created_at)
    VALUES(?,?,?,?,?)`)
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
  const view = (row) => row === undefined ? undefined : {
    operationId: row.operation_id,
    board: row.board,
    boardTaskId: row.board_task_id,
    taskId: row.task_id,
    itemId: row.item_id,
    receiptId: row.receipt_id,
    offerRevision: row.offer_revision,
    actor: row.actor,
    actorKind: row.actor_kind,
    status: row.status,
    choiceId: row.choice_id ?? undefined,
    decisionCommitment: row.decision_commitment,
    reconciler: row.reconciler,
    boardEpoch: row.board_epoch,
    state: row.state,
    reason: row.reason ?? undefined,
    note: row.note ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
  const record = (operationId, kind, outcome, reason, now) => addAttempt.run(operationId, kind, outcome, reason, iso(now))

  return {
    db,
    /** Commit intent for one exact ledger decision. The receipt is durable before any Board effect. */
    prepare({ board, boardTaskId, taskId, itemId, decision, reconciler, boardEpoch, now = Date.now() }) {
      requiredText(board, 'a stable board identifier')
      requiredText(String(boardTaskId ?? ''), 'a board task id')
      requiredText(String(taskId ?? ''), 'a ledger task id')
      requiredText(String(itemId ?? ''), 'an inbox item id')
      requiredText(reconciler, 'a reconciler actor')
      if (!isEpoch(boardEpoch)) throw new Error('a decision operation needs the positive hold epoch')
      if (!decision || typeof decision !== 'object') throw new Error('a decision operation needs the exact ledger receipt')
      for (const field of ['taskId', 'itemId', 'receiptId', 'offerRevision', 'status', 'actor', 'actorKind']) {
        requiredText(decision[field], `the ledger receipt's ${field}`)
      }
      if (String(decision.taskId) !== String(taskId) || String(decision.itemId) !== String(itemId)) {
        throw new Error('the ledger receipt does not belong to this task and item')
      }
      if (decision.status !== 'answered' && decision.status !== 'declined') {
        throw new Error('a decision operation needs an answered or declined receipt')
      }
      if (decision.actorKind !== 'human' && decision.actorKind !== 'agent') {
        throw new Error('a decision operation needs a human or agent actor')
      }
      const operationId = decisionOperationIdentity({ board, boardTaskId, taskId, itemId, receiptId: decision.receiptId, offerRevision: decision.offerRevision })
      const commitment = decisionCommitment(decision)
      const previous = getOperation.get(operationId)
      if (previous) {
        if (previous.decision_commitment !== commitment) throw Object.assign(new Error('Decision operation already prepared with another commitment'), { statusCode: 409 })
        return view(previous)
      }
      const sameReceipt = getByReceipt.get(board, String(boardTaskId), decision.receiptId, decision.offerRevision)
      if (sameReceipt) throw Object.assign(new Error('This ledger receipt already owns a decision operation'), { statusCode: 409 })
      const createdAt = iso(now)
      try {
        insertOperation.run(operationId, board, String(boardTaskId), String(taskId), String(itemId), decision.receiptId,
          decision.offerRevision, decision.actor, decision.actorKind, decision.status, decision.choiceId ?? null,
          commitment, reconciler, boardEpoch, createdAt, createdAt)
      } catch (error) {
        const raced = getOperation.get(operationId)
        if (raced && raced.decision_commitment === commitment) return view(raced)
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
    /** Reserve the one publication attempt. Returns the token, or null while another attempt holds it. */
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
      record(operationId, 'publish', 'reserved', 'reserved', now)
      return token
    },
    /** Conclude a reserved attempt. Only the reservation's own token can leave `publishing`; a crash marker
     * whose reservation is not live in this process may be repaired by reading. */
    settle(operationId, token, { state, reason, epoch, now = Date.now() }) {
      const existing = getOperation.get(operationId)
      if (!existing) return undefined
      if (!DECISION_STATES.includes(state)) throw new Error('unknown decision receipt state')
      if (!ALLOWED[existing.state].has(state)) throw new Error(`a ${existing.state} receipt cannot become ${state}`)
      if (existing.state === 'publishing') {
        if (token === undefined) {
          if (live.has(operationId)) throw new Error('a live publication attempt cannot be settled without its reservation')
        } else if (existing.reserve !== token) throw new Error('the publication reservation is not this attempt')
      } else if (token !== undefined) throw new Error('a receipt that is not publishing takes no reservation')
      const note = noteFor(reason, { state, epoch: epoch ?? existing.board_epoch })
      settleRow.run(state, reason, note, iso(now), operationId, existing.reserve ?? null)
      live.delete(operationId)
      owned.delete(operationId)
      record(operationId, 'settle', state, reason, now)
      return view(getOperation.get(operationId))
    },
    /** The one resume this operation may admit. The primary key makes a second call admit nothing. */
    resumeOnce(operationId, { taskId, itemId, receiptId, now = Date.now() }) {
      const changed = insertResume.run(operationId, String(taskId), String(itemId), String(receiptId), iso(now))
      if (changed.changes === 1) record(operationId, 'resume', 'admitted', 'resumed', now)
      return changed.changes === 1
    },
    resumed(operationId) {
      return resumeRow.get(operationId) !== undefined
    },
    /** Whether a publication reservation for this operation is live in this process. */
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

const out = (store, operationId, state, reason, extra = {}) => {
  const { epoch = 0, posted = 0 } = extra
  return { operationId, state, reason, note: noteFor(reason, { state, epoch }), posted }
}

/** The ledger's current decision is the authority; recompute it rather than trusting a stored copy. */
function decisionMatches(record, decision) {
  if (!decision || typeof decision !== 'object') return false
  if (String(decision.taskId) !== String(record.taskId)) return false
  if (String(decision.itemId) !== String(record.itemId)) return false
  if (decision.receiptId !== record.receiptId) return false
  if (decision.offerRevision !== record.offerRevision) return false
  if ((decision.choiceId ?? null) !== (record.choiceId ?? null)) return false
  return decisionCommitment(decision) === record.decisionCommitment
}

/**
 * The Board's own unblock evidence. Exactly one `task.unblocked` for this task, by this operation's
 * reconciler, at the hold epoch this receipt binds, and not older than the decision receipt itself.
 */
function unblockEvidence(events, record) {
  const list = (Array.isArray(events) ? events : [])
    .filter(event => event?.type === 'task.unblocked' && String(event?.payload?.id) === String(record.boardTaskId))
  if (list.length === 0) return { ok: false, reason: 'unblock-unattributed' }
  if (list.length > 1) return { ok: false, reason: 'unblock-ambiguous' }
  const event = list[0]
  if (event.payload?.by?.actor !== record.reconciler) return { ok: false, reason: 'unblock-foreign' }
  const epoch = event.message?.task?.epoch
  if (Number(epoch) !== record.boardEpoch) return { ok: false, reason: 'unblock-epoch-mismatch', epoch: Number(epoch) || 0 }
  const at = Date.parse(event.createdAt)
  const prepared = Date.parse(record.createdAt)
  if (!Number.isFinite(at) || !Number.isFinite(prepared) || at < prepared) return { ok: false, reason: 'unblock-predates-decision' }
  return { ok: true }
}

/**
 * Reconcile one decision operation. It reads the ledger's current receipt, then the Board task, then its
 * events; it writes at most one unblock, only under a durable reservation and only to the exact hold this
 * receipt names. Every call returns a closed state and reason, never an untrusted string.
 */
export async function reconcile(store, operationId, { board, readTask, readEvents, readDecision, unblock } = {}) {
  const record = store.read(operationId)
  if (!record) return out(store, operationId, 'missing', 'no-operation')
  if (!isText(board)) return out(store, operationId, record.state, 'board-identity-missing')
  if (board !== record.board) return out(store, operationId, record.state, 'board-identity-mismatch')
  if (SETTLED.has(record.state)) return out(store, operationId, record.state, 'settled')

  let decision
  try { decision = await readDecision?.() } catch { decision = undefined }
  if (!decision) return out(store, operationId, record.state, 'decision-receipt-missing')
  if (!decisionMatches(record, decision)) return out(store, operationId, record.state, 'decision-receipt-mismatch')

  let task
  try { task = await readTask?.(record.boardTaskId) } catch { task = undefined }
  if (!task) return out(store, operationId, record.state, 'board-unreachable')
  if (String(task.id) !== String(record.boardTaskId)) return out(store, operationId, record.state, 'task-identity-mismatch')

  if (!task.blocked) {
    if (record.state === 'publishing' && store.inFlight(operationId)) {
      return out(store, operationId, 'publishing', 'publish-in-flight')
    }
    let events
    try { events = await readEvents?.() } catch { return out(store, operationId, record.state, 'board-unreachable') }
    const proof = unblockEvidence(events, record)
    if (!proof.ok) {
      store.settle(operationId, undefined, { state: 'unresolved', reason: proof.reason, epoch: proof.epoch ?? record.boardEpoch })
      return out(store, operationId, 'unresolved', proof.reason, { epoch: proof.epoch ?? record.boardEpoch })
    }
    store.settle(operationId, undefined, { state: 'published', reason: 'proved-by-read' })
    return out(store, operationId, 'published', 'proved-by-read', { epoch: record.boardEpoch })
  }

  if (task.blocked.kind !== HOLD_KIND) return out(store, operationId, record.state, 'hold-mismatch')
  if (task.blocked.reason !== holdReasonFor(record.itemId, record.offerRevision)) return out(store, operationId, record.state, 'hold-mismatch')
  if (Number(task.epoch) !== record.boardEpoch) return out(store, operationId, record.state, 'hold-epoch-mismatch', { epoch: Number(task.epoch) || 0 })

  if (record.state === 'publishing') {
    if (store.inFlight(operationId)) return out(store, operationId, 'publishing', 'publish-in-flight')
    const current = store.read(operationId)
    if (current && SETTLED.has(current.state)) return out(store, operationId, current.state, 'settled')
    if (current?.state === 'publishing') {
      store.settle(operationId, undefined, { state: 'unresolved', reason: 'unblock-outcome-unknown' })
    }
  }

  const token = store.claim(operationId)
  if (!token) return out(store, operationId, store.read(operationId).state, 'publish-in-flight')

  let answer
  try {
    answer = await unblock?.(record)
  } catch {
    store.settle(operationId, token, { state: 'unresolved', reason: 'unblock-outcome-unknown' })
    return out(store, operationId, 'unresolved', 'unblock-outcome-unknown', { epoch: record.boardEpoch, posted: 1 })
  }
  if (!answer || answer.status >= 400) {
    store.settle(operationId, token, { state: 'unresolved', reason: 'board-refused' })
    return out(store, operationId, 'unresolved', 'board-refused', { epoch: record.boardEpoch, posted: 1 })
  }
  let after
  let events
  try {
    after = await readTask?.(record.boardTaskId)
    events = await readEvents?.()
  } catch {
    store.settle(operationId, token, { state: 'unresolved', reason: 'accepted-unverified' })
    return out(store, operationId, 'unresolved', 'accepted-unverified', { epoch: record.boardEpoch, posted: 1 })
  }
  const proof = after && !after.blocked && String(after.id) === String(record.boardTaskId)
    ? unblockEvidence(events, record)
    : { ok: false, reason: 'accepted-unverified' }
  if (!proof.ok) {
    store.settle(operationId, token, { state: 'unresolved', reason: proof.reason ?? 'accepted-unverified', epoch: proof.epoch ?? record.boardEpoch })
    return out(store, operationId, 'unresolved', proof.reason ?? 'accepted-unverified', { epoch: record.boardEpoch, posted: 1 })
  }
  store.settle(operationId, token, { state: 'published', reason: 'proved-by-unblock' })
  return out(store, operationId, 'published', 'proved-by-unblock', { epoch: record.boardEpoch, posted: 1 })
}

/**
 * The resume gate. It is shut unless the receipt is `published`, the ledger's exact decision still matches,
 * the Task is still queued to resume this item, and the Board's own event stream still proves exactly one
 * unblock by the reconciler at the hold epoch. Only then does it admit one resume, keyed by the operation.
 */
export async function resumeOnce(store, operationId, { board, readTask, readEvents, readDecision, readQueue, admit } = {}) {
  const record = store.read(operationId)
  if (!record) return out(store, operationId, 'missing', 'no-operation')
  if (!isText(board)) return out(store, operationId, record.state, 'board-identity-missing')
  if (board !== record.board) return out(store, operationId, record.state, 'board-identity-mismatch')
  if (record.state !== 'published') return out(store, operationId, record.state, 'resume-before-reconcile')
  if (store.resumed(operationId)) return out(store, operationId, record.state, 'already-resumed')

  let decision
  try { decision = await readDecision?.() } catch { decision = undefined }
  if (!decision) return out(store, operationId, record.state, 'decision-receipt-missing')
  if (!decisionMatches(record, decision)) return out(store, operationId, record.state, 'decision-receipt-mismatch')

  let task
  try { task = await readTask?.(record.boardTaskId) } catch { task = undefined }
  if (!task) return out(store, operationId, record.state, 'board-unreachable')
  if (String(task.id) !== String(record.boardTaskId)) return out(store, operationId, record.state, 'task-identity-mismatch')
  if (task.blocked) return out(store, operationId, record.state, 'hold-still-present')
  let events
  try { events = await readEvents?.() } catch { return out(store, operationId, record.state, 'board-unreachable') }
  const proof = unblockEvidence(events, record)
  if (!proof.ok) return out(store, operationId, record.state, proof.reason, { epoch: proof.epoch ?? record.boardEpoch })

  let queue
  try { queue = await readQueue?.() } catch { queue = undefined }
  if (!queue || queue.status !== 'queued' || String(queue.resumeItemId) !== String(record.itemId)) {
    return out(store, operationId, record.state, 'task-not-queued')
  }
  if (!store.resumeOnce(operationId, { taskId: record.taskId, itemId: record.itemId, receiptId: record.receiptId })) {
    return out(store, operationId, record.state, 'already-resumed')
  }
  try { await admit?.(record) } catch { /* the resume row is the durable intent; the effect is retried under it */ }
  return out(store, operationId, record.state, 'resumed')
}
