// The second isolated #100 slice: the **filing -> linking** boundary, crash after the Board task is
// filed and before the pod records which task it filed.
//
// What it is: one durable SQLite receipt per filing operation, written *before* anything is sent, plus a
// narrow reconciliation policy that repairs a crash in that window with the Board's own native
// idempotency. The idempotency key is derived from the operation and qualified by the filing principal;
// the Board accepts that key only from that principal, and `GET /posts/:id` reads back the exact post (and
// therefore the task) the key landed. So the two facts this helper needs are both the Board's:
//
//   1. what was intended - the receipt's committed channel, text and assignment target;
//   2. what the Board actually kept under this operation's key - read by the key, never inferred from
//      matching text.
//
// What it is not: a second copy of Board state. A receipt records this pod's own intent, the key it used,
// and - once proved - the task id and assignment it linked. The Board stays the authority for the task,
// its text, owner, assignment and every later change. Nothing here dispatches work, admits an execution,
// claims a Board task, publishes a result or reads a Board row as authority for a Manolo Task.
//
// Three identities, all immutable:
//
//   payloadCommitment = sha256(canonical({v, channel, text, assignTo}))
//   filingId          = sha256(canonical({v, board, obligation, principal, payloadCommitment}))
//   idempotencyKey    = key:<principal>:<32 hex from filingId>
//
// `board` is a stable caller-supplied identifier, never the Board's URL: the pilot's board binds a new
// ephemeral loopback port on every start, and an operation that moved with the port could not be
// reconciled after a restart. `principal` is the Board principal that files and owns the task - the same
// principal the Board binds a `key:` id to - so a receipt cannot be replayed by, or as, another person.
//
// Text is not authorship. The Board's own replay is by key and place, not by bytes: this pinned version
// answers a repeated `POST /tasks` under the same key with the task the first request made, even when the
// second request's text differs. The helper therefore never trusts a replay's text. It compares the filed
// task against the receipt's committed payload, owner and assignment, and refuses to link anything else.
// A Board task edited or reassigned between filing and linking is a conflict for an operator, not a
// silent link.
//
// A filing attempt is a *reservation*, not a flag. `filing` is written with an opaque reservation token
// before a request is sent, and every store handle opened on the same file in one process shares a
// registry of live tokens, so a second reconcile cannot file over a live attempt. A `filing` marker whose
// token is not live in this process is an interrupted attempt - a crash - and it is repaired by reading
// the Board first. Nothing here reads a clock to decide that a writer is dead: an old reservation is not
// a dead one, and a second *process* cannot take over a live one (see the pilot README's limitation).

// Nothing untrusted is stored or returned. Reasons come from the closed vocabulary below, notes are
// fixed templates whose only interpolated values are validated integers, and no error message, Board
// error code or Board field is ever written to a receipt, an attempt row or a caller's output. A thrown
// message can carry anything, including a secret.
import { createHash, randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/** Bumped when the canonical input to an identity changes; old receipts then keep their own identity. */
const IDENTITY_VERSION = 1

/**
 * Receipt states. `filing` is written durably *before* a request is sent, so a crash mid-write is visible
 * as an interrupted attempt rather than as a clean receipt. `linked` and `conflict` are terminal: a
 * linked operation never moves again, and a conflict is never retried behind an operator's back.
 */
export const FILING_STATES = ['prepared', 'filing', 'linked', 'conflict', 'unresolved']
const SETTLED = new Set(['linked', 'conflict'])
// Monotone: `filing` is only ever left for a conclusion, and neither terminal state moves.
const ALLOWED = {
  prepared: new Set(['filing', 'linked', 'conflict', 'unresolved']),
  unresolved: new Set(['filing', 'linked', 'conflict', 'unresolved']),
  filing: new Set(['linked', 'conflict', 'unresolved']),
  linked: new Set(),
  conflict: new Set(),
}

/**
 * The closed reason vocabulary. Every note is a fixed template; the only values interpolated are
 * validated integers, so a Board field, an error code or a thrown message cannot reach a receipt or a log.
 */
const NOTES = {
  settled: () => 'already settled; nothing was read or written',
  'board-identity-missing': () => 'no stable board identifier was supplied, so this operation cannot be bound to its board; nothing was read or written',
  'board-identity-mismatch': () => 'the supplied board identifier is not the one this receipt binds; nothing was read or written',
  'principal-missing': () => 'no filing principal was supplied, so the qualified key cannot be checked; nothing was read or written',
  'principal-mismatch': () => 'the supplied principal is not the one this receipt filed as; the Board binds a key to its principal, so nothing was read or written',
  'no-reader': () => 'no Board proof reader was supplied, so nothing can be established; nothing was written',
  'no-evidence-reader': () => 'no channel reader was supplied, so the one filed task cannot be established; nothing was written',
  'no-writer': () => 'no filing writer was supplied, so nothing can be sent; nothing was written',
  'board-unreachable': () => 'the Board could not be read; nothing was sent and this receipt stays repairable',
  'proof-unavailable': () => "the Board did not answer the read under this operation's key, so nothing was linked; the next reconcile reads the key again",
  'proof-unreadable': () => "the Board's answer under this operation's key had no readable post, so nothing was linked; the next reconcile reads the key again",
  'filing-unproven': () => "the Board accepted a filing but its own post under this operation's key does not show that accepted task, so the write cannot be proved; nothing was linked and no further filing is sent",
  'duplicate-task-link': () => 'another filing on this board already linked this Board task, so this operation links nothing',
  'filing-in-flight': () => "another reconcile holds this receipt's filing reservation; this call sent nothing",
  'filing-outcome-unknown': () => 'the filing attempt ended without a usable outcome, so a task may already exist. This receipt records the unknown outcome and sends nothing more; the next reconcile reads the Board by the key before deciding',
  'channel-mismatch': () => 'the post under this operation\'s key is in another channel than the one committed; nothing was linked and nothing more will be',
  'payload-mismatch': () => 'the post under this operation\'s key does not carry this operation\'s committed text. The key was used for another write, so this operation links nothing and will not retry',
  'owner-mismatch': () => 'the post under this operation\'s key is owned by another principal than the one this receipt filed as; nothing was linked',
  'assignment-mismatch': () => 'the task under this operation\'s key carries another assignment than the one committed. The Board lets an owner reassign, so the window cannot be resolved by guessing; nothing was linked',
  'idempotency-conflict': () => 'the Board refused the key as already used for a different write; nothing was linked and nothing more will be sent',
  'board-refused': () => 'the Board refused the filing; nothing is claimed as linked, and no blind retry follows',
  'evidence-unavailable': () => 'the Board post under this operation\'s key is the committed write, but the channel could not be read to establish that it is the one filed task. Nothing was linked; the next reconcile reads again',
  'evidence-missing': () => 'the Board post under this operation\'s key is not among the channel\'s tasks, so the shared record does not show the task this receipt would link; nothing was linked',
  'evidence-mismatch': () => 'the Board post under this operation\'s key and the channel\'s one matching task disagree on identity; nothing was linked',
  'evidence-unreadable': () => 'the channel read carried a task this helper cannot read, so it cannot exclude the one filed task; nothing was linked and the next reconcile reads again',
  'ambiguous-evidence': () => 'the channel holds more than one task with this operation\'s exact committed text and owner. The key names this operation\'s own post, but the shared record cannot tell the obligation which assignment it meant, so nothing was linked',
  linked: () => 'the Board post under this operation\'s key carries the committed payload and owner, the channel shows exactly that one task, and its assignment was recorded with the link',
}

const isText = (value) => typeof value === 'string' && value.length > 0
const isIdentifier = (value, max = 128) => typeof value === 'string' && value.length > 0 && value.length <= max
const sha256 = (value) => createHash('sha256').update(value, 'utf8').digest('hex')
const iso = (now) => new Date(now).toISOString()

/**
 * The exact bytes one filing commits. Channel and text are the root post; `assignTo` is the requested
 * assignment target (`for`), which the Board requires to be the owner's own actor or one of its profiles.
 */
export function filePayload({ channel, text, assignTo = null }) {
  if (!isIdentifier(channel, 2048)) throw new Error('a filing needs a channel')
  if (typeof text !== 'string' || text.length === 0 || text.length > 10000) throw new Error('a filing needs text of 1 to 10000 characters')
  if (assignTo !== null && !isIdentifier(assignTo, 300)) throw new Error('a filing assignment target must be null or a short string')
  return { channel, text, assignTo }
}

/** The immutable commitment to one filing request's exact bytes. */
export function payloadCommitment(payload) {
  const { channel, text, assignTo } = filePayload(payload)
  return sha256(JSON.stringify(['filing-payload', IDENTITY_VERSION, channel, text, assignTo]))
}

/** The operation identity: one stable obligation on one stable board, filed by one qualified principal. */
export function filingIdentity({ board, obligation, principal, commitment }) {
  if (!isIdentifier(board, 2048)) throw new Error('a filing operation needs a stable board identifier')
  if (!isIdentifier(obligation, 300)) throw new Error('a filing operation needs an obligation')
  if (!isIdentifier(principal, 300)) throw new Error('a filing operation needs a principal')
  if (!/^[0-9a-f]{64}$/.test(String(commitment))) throw new Error('a filing operation needs a payload commitment')
  return sha256(JSON.stringify(['filing-operation', IDENTITY_VERSION, board, obligation, principal, commitment]))
}

/**
 * The upstream native idempotency key, in the one shape the Board accepts for a caller-supplied key:
 * `key:<principal>:<32 hex>`. The Board takes it only from that principal, so the key itself qualifies
 * identity; a foreign principal is refused by the Board, and the receipt refuses it first.
 */
export function nativeIdempotencyKey({ principal, filingId }) {
  if (!isIdentifier(principal, 150)) throw new Error('a filing idempotency key needs a principal')
  if (!/^[0-9a-f]{64}$/.test(String(filingId))) throw new Error('a filing idempotency key needs a filing identity')
  return `key:${principal}:${sha256(`manolo-filing\u001f${filingId}`).slice(0, 32)}`
}

/**
 * One open receipt store. A handle tracks the reservations this process holds; `close` drops them, as a
 * process exit would, and leaves the durable `filing` marker behind.
 */
export function openFilingReceipts(file) {
  const db = new DatabaseSync(file)
  db.exec('PRAGMA journal_mode = WAL')
  db.exec(`CREATE TABLE IF NOT EXISTS filing_operations (
    filing_id TEXT PRIMARY KEY,
    board TEXT NOT NULL,
    obligation TEXT NOT NULL,
    principal TEXT NOT NULL,
    channel TEXT NOT NULL,
    text TEXT NOT NULL,
    assign_to TEXT,
    payload_commitment TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('prepared','filing','linked','conflict','unresolved')),
    reason TEXT,
    note TEXT,
    reserve TEXT,
    task_id TEXT,
    task_assignment TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`)
  // One obligation is filed once on one board, by one principal, with one payload. A second prepare with
  // other bytes, another principal or another obligation id is refused rather than becoming a second filing.
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS filing_operations_obligation ON filing_operations(board, obligation)')
  // A native key names one write. One receipt per key, always.
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS filing_operations_key ON filing_operations(board, idempotency_key)')
  // One Board task is linked by at most one filing on this board, ever. Two obligations that were both
  // mis-filed under another key must not both claim the same shared task; the index makes that durable.
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS filing_operations_linked_task ON filing_operations(board, task_id)
    WHERE state='linked' AND task_id IS NOT NULL`)
  // Append-only: what was attempted, when, and why. This is the "no blind retries" record - an attempt is
  // written before the request it describes is trusted, and no row ever holds a claim token or an
  // untrusted string.
  db.exec(`CREATE TABLE IF NOT EXISTS filing_attempts (
    seq INTEGER PRIMARY KEY,
    filing_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    outcome TEXT NOT NULL,
    reason TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`)
  db.exec('CREATE INDEX IF NOT EXISTS filing_attempts_operation ON filing_attempts(filing_id, seq)')

  const getOperation = db.prepare('SELECT * FROM filing_operations WHERE filing_id=?')
  const getByObligation = db.prepare('SELECT filing_id FROM filing_operations WHERE board=? AND obligation=?')
  const getByKey = db.prepare('SELECT filing_id FROM filing_operations WHERE board=? AND idempotency_key=?')
  const getLinkedTask = db.prepare("SELECT filing_id FROM filing_operations WHERE board=? AND task_id=? AND state='linked' AND filing_id<>?")
  const insertOperation = db.prepare(`INSERT INTO filing_operations(filing_id, board, obligation, principal, channel, text,
    assign_to, payload_commitment, idempotency_key, state, reason, note, created_at, updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,'prepared','prepared',NULL,?,?)`)
  const updateState = db.prepare('UPDATE filing_operations SET state=?, reason=?, note=?, reserve=NULL, task_id=COALESCE(?, task_id), task_assignment=COALESCE(?, task_assignment), updated_at=? WHERE filing_id=?')
  const claimFiling = db.prepare(`UPDATE filing_operations SET state='filing', reason='filing', note=?, reserve=?, updated_at=?
    WHERE filing_id=? AND state IN ('prepared','filing','unresolved')`)
  const insertAttempt = db.prepare('INSERT INTO filing_attempts(filing_id, kind, outcome, reason, created_at) VALUES(?,?,?,?,?)')
  const selectAttempts = db.prepare('SELECT seq, filing_id, kind, outcome, reason, created_at FROM filing_attempts WHERE filing_id=? ORDER BY seq')
  const selectAll = db.prepare('SELECT * FROM filing_operations ORDER BY created_at, filing_id')

  const key = resolve(file)
  if (!liveReservations.has(key)) liveReservations.set(key, { tokens: new Map(), handles: 0 })
  const shared = liveReservations.get(key)
  shared.handles += 1
  const live = shared.tokens
  const owned = new Set()
  let closed = false

  const releaseOwned = () => {
    for (const filingId of owned) live.delete(filingId)
    owned.clear()
  }
  const attempt = (filingId, kind, outcome, reason, now) => {
    insertAttempt.run(filingId, kind, outcome, String(reason).slice(0, 600), iso(now))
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
     * Commits one filing operation to disk *before* any request. A replay with the same bytes returns the
     * receipt already recorded - the same operation, not a second one. The same board and obligation with
     * other bytes, another principal or another key is refused.
     */
    prepare({ board, principal, obligation, channel, text, assignTo = null, now = Date.now() }) {
      const payload = filePayload({ channel, text, assignTo })
      if (!isIdentifier(principal, 300)) throw new Error('a filing operation needs a principal')
      const commitment = payloadCommitment(payload)
      const filingId = filingIdentity({ board, obligation, principal, commitment })
      const idempotencyKey = nativeIdempotencyKey({ principal, filingId })
      const existing = getOperation.get(filingId)
      if (existing) {
        if (existing.payload_commitment !== commitment) throw new Error('that filing identity is already recorded with another commitment')
        if (existing.principal !== principal) throw new Error('that filing identity is already recorded for another principal')
        return existing
      }
      const obligationTaken = getByObligation.get(board, obligation)
      if (obligationTaken) throw new Error('that obligation is already filed on this board')
      const keyTaken = getByKey.get(board, idempotencyKey)
      if (keyTaken) throw new Error('that idempotency key is already recorded on this board')
      const at = iso(now)
      transaction(() => {
        insertOperation.run(filingId, board, String(obligation), principal, payload.channel, payload.text, payload.assignTo, commitment, idempotencyKey, at, at)
        attempt(filingId, 'prepare', 'recorded', `prepared ${commitment}; committed to the receipt store before any request`, now)
      })
      return getOperation.get(filingId)
    },
    read(filingId) {
      return getOperation.get(filingId)
    },
    list() {
      return selectAll.all()
    },
    attempts(filingId) {
      return selectAttempts.all(filingId)
    },
    /**
     * Durably reserves the one filing attempt for this operation, returning the reservation token (or
     * `false` when a live attempt already holds it). The CAS is the only way into `filing`, and the token
     * it returns is the only way out for a live attempt.
     */
    claimFiling(filingId, { now = Date.now(), note = NOTES['filing-in-flight']() } = {}) {
      return transaction(() => {
        const current = getOperation.get(filingId)
        if (!current || SETTLED.has(current.state)) return false
        if (live.has(filingId)) return false
        const reserve = randomUUID()
        const result = claimFiling.run(note, reserve, iso(now), filingId)
        if (result.changes !== 1) return false
        live.set(filingId, reserve)
        owned.add(filingId)
        attempt(filingId, current.state === 'filing' ? 'replay' : 'file', 'in-flight', 'filing attempt reserved before sending', now)
        return reserve
      })
    },
    /** Whether a live attempt holds this operation's reservation, over the whole file in this process. */
    inFlight(filingId) {
      return live.has(filingId)
    },
    /**
     * Whether another receipt on this board already linked this Board task. A link names one shared task
     * for one obligation; the durable partial index refuses a second, and this read refuses it first.
     */
    taskLinked(board, taskId, exceptFilingId = '') {
      if (!isIdentifier(String(taskId))) return false
      return Boolean(getLinkedTask.get(String(board), String(taskId), String(exceptFilingId)))
    },
    /**
     * Records a conclusion with a closed reason code and a fixed-template note. `reserve` is the token
     * `claimFiling` returned, held only by the attempt that took it. A call that cannot present the live
     * reservation is refused by returning `false` and writing nothing; a marker with no live reservation
     * is an interrupted attempt and any caller may conclude it, but only after reading.
     */
    record(filingId, state, { reason = state, note, kind = 'reconcile', outcome = state, taskId = null, assignment = null, now = Date.now(), reserve } = {}) {
      if (!FILING_STATES.includes(state)) throw new Error('unknown filing state')
      if (!Object.hasOwn(NOTES, reason) && reason !== state) throw new Error('unknown reason code')
      return transaction(() => {
        const current = getOperation.get(filingId)
        if (!current) throw new Error('no such filing operation')
        if (!ALLOWED[current.state].has(state)) throw new Error('illegal filing transition')
        if (current.state === 'filing' && live.has(filingId)) {
          if (reserve === undefined || reserve !== current.reserve || live.get(filingId) !== current.reserve) return false
        }
        if (reserve !== undefined && current.reserve !== null && reserve !== current.reserve) return false
        updateState.run(state, reason, String(note ?? '').slice(0, 600), taskId === null ? null : String(taskId), assignment === null ? null : String(assignment), iso(now), filingId)
        attempt(filingId, kind, outcome, `${reason}: ${String(note ?? '').slice(0, 500)}`, now)
        if (state !== 'filing') {
          live.delete(filingId)
          owned.delete(filingId)
        }
        return getOperation.get(filingId)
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

/** The live reservations of every open handle in this process, keyed by the resolved receipt file. */
const liveReservations = new Map()

/**
 * A filed task as the two Board routes show it, reduced to the fields a link is allowed to trust.
 *
 * Fields are checked by type, not coerced: an id is an identifier string because a link names it and is
 * compared against the channel's own id, and text, channel and owner are strings because the commitment
 * compares them by value. A post that does not carry them in those shapes is unreadable - `null` - which
 * is repairable, never a conflict against a commitment that was never actually compared.
 */
function filedTaskOf(message) {
  if (!message || typeof message !== 'object') return null
  const { id, channel, text } = message
  const owner = message.task?.owner
  const assignee = message.task?.for ?? null
  if (!isIdentifier(id) || typeof channel !== 'string' || typeof text !== 'string') return null
  if (typeof owner !== 'string' || !isIdentifier(owner, 300)) return null
  if (assignee !== null && typeof assignee !== 'string') return null
  return { id, channel, text, owner, assignee }
}

/**
 * Which committed field the Board's filed task contradicts, as a closed reason, or null when it carries the
 * committed filing. `assignTo` is compared too: the Board lets an owner reassign after filing, so a change
 * in this window is a conflict for an operator rather than something this helper guesses around.
 */
function filedRefusal(record, filed) {
  if (!filed || !isIdentifier(filed.id)) return 'unreadable'
  if (filed.channel !== record.channel) return 'channel-mismatch'
  if (filed.text !== record.text) return 'payload-mismatch'
  if (filed.owner !== record.principal) return 'owner-mismatch'
  if (filed.assignee !== (record.assign_to ?? null)) return 'assignment-mismatch'
  return null
}

/**
 * The one channel task with this operation's exact committed text and owner, as a closed verdict:
 * `malformed`, `missing`, `ambiguous` or `one`. The matched task's assignment comes back too: the channel
 * read happens after the filing, so it is the latest evidence and a reassignment since the write is a
 * conflict, not something to record from the earlier post.
 *
 * Every listed entry is read through `filedTaskOf`, so an entry that is not a task with typed fields is
 * `malformed` rather than silently filtered out of the comparison. A channel this helper cannot fully read
 * cannot exclude the one filed task, and 'no entry matched' against unreadable entries would be a conflict
 * the Board never justified.
 */
function evidenceOf(listed, record) {
  const tasks = []
  for (const entry of listed) {
    const task = filedTaskOf(entry?.message)
    if (!task) return { verdict: 'malformed' }
    tasks.push(task)
  }
  const exact = tasks.filter((task) => task.text === record.text
    && task.channel === record.channel
    && task.owner === record.principal)
  if (exact.length === 0) return { verdict: 'missing' }
  if (exact.length > 1) return { verdict: 'ambiguous' }
  return { verdict: 'one', id: exact[0].id, assignee: exact[0].assignee }
}

/**
 * Reconciles one filing operation. It reads the Board by the operation's own native key first, and writes
 * at most once. Rules, in order:
 *
 *   - a settled receipt does nothing at all: no read, no write;
 *   - the board identity and the qualified principal bind before any read, so a receipt cannot be
 *     reconciled against another board or replayed as another person;
 *   - an unreadable Board is `unresolved` with no write, so an outage cannot become a filing;
 *   - a post under this operation's key is the Board's own replay proof: it is linked only if its channel,
 *     text, owner and assignment equal the receipt's committed ones, and the channel shows exactly that
 *     one task. A mismatch is a terminal conflict, never a retry and never a second task;
 *   - no post under the key means nothing has landed yet (or the write never left), so the committed bytes
 *     are filed once, under the same key, only after a durable CAS reserves the attempt;
 *   - an accepted write is not its own proof: the key is read again, and only the post that key holds can
 *     be linked. A write the key does not show is `filing-unproven`, not a link and not a retry;
 *   - a request whose outcome is unknown leaves the receipt `unresolved` and sends nothing more; the next
 *     reconcile reads the key before deciding, which is what makes a lost acknowledgement repairable
 *     without a second effect;
 *   - a read the Board does not answer (an outage, a transient status or a malformed body) is `unresolved`,
 *     never an absence and never a conflict: only the key's own 404 says nothing was filed;
 *   - an unreadable channel after a successful filing leaves the receipt `unresolved` too: the exact
 *     post is proved, the one filed task is not, and linking waits for a read. A channel entry that is not
 *     a task with typed fields is unreadable in the same way, never a conflict;
 *   - only a receipt that has read and proved both links and the two ids are the same identifier string,
 *     and it records the task id and the assignment the channel showed at that moment, never the
 *     assignment from an earlier post;
 *   - a Board task is linked by at most one filing on a board, so two obligations mis-filed under the same
 *     wrong key cannot both claim the shared task.
 *
 * `file(record)` is the caller's closure and holds the principal's token in its own process memory; it must
 * send exactly `record.channel`, `record.text`, `record.assign_to` and `record.idempotency_key`. The helper
 * verifies what the Board kept, so a closure that sends anything else ends in a conflict, not a link. The
 * returned object carries a closed `reason` and a fixed-template `note`, never a Board field or a thrown
 * message.
 */
export async function reconcileFiling(store, filingId, { board, principal, readFiled, readChannel, file, now = Date.now() } = {}) {
  const record = store.read(filingId)
  if (!record) throw new Error('no such filing operation')
  const result = (state, reason, posted = 0, taskId = null) => ({ filingId, state, reason, posted, taskId, note: NOTES[reason]() })
  if (SETTLED.has(record.state)) return result(record.state, 'settled', 0, record.state === 'linked' ? record.task_id : null)
  if (record.state === 'filing' && store.inFlight(filingId)) return result('filing', 'filing-in-flight')
  // Identity binds before any read: a missing or foreign board identity could otherwise link this
  // operation to another board's task, and another principal could replay it under a key the Board would
  // refuse but which this helper must never even send.
  if (!isIdentifier(board, 2048)) return result('unresolved', 'board-identity-missing')
  if (board !== record.board) return result('unresolved', 'board-identity-mismatch')
  if (!isText(principal)) return result('unresolved', 'principal-missing')
  if (principal !== record.principal) return result('unresolved', 'principal-mismatch')
  if (typeof readFiled !== 'function') return result('unresolved', 'no-reader')
  if (typeof readChannel !== 'function') return result('unresolved', 'no-evidence-reader')
  if (typeof file !== 'function') return result('unresolved', 'no-writer')

  // The token a successful CAS returns. Only the attempt that holds it may conclude this receipt.
  let reserve
  const settle = (state, reason, { kind = 'reconcile', outcome = reason, posted = 0, taskId = null, assignment = null } = {}) => {
    let recorded
    try {
      recorded = store.record(filingId, state, { reason, note: NOTES[reason](), kind, outcome, taskId, assignment, now, reserve })
    } catch (error) {
      // This call read the receipt before another reconcile settled it. Settling is monotone, so the only
      // honest answer is the one the receipt already holds; anything else is a real illegal transition.
      const current = store.read(filingId)
      if (current && SETTLED.has(current.state)) return result(current.state, 'settled', 0, current.task_id ?? null)
      // The durable partial index refused this link because another receipt already named the task. The
      // channel showed one task; this obligation still links nothing, and an operator sees why.
      if (state === 'linked' && store.taskLinked(record.board, taskId, filingId)) {
        return settle('conflict', 'duplicate-task-link', { kind, outcome: 'conflict', posted })
      }
      throw error
    }
    if (recorded === false) return result('filing', 'filing-in-flight')
    return result(state, reason, posted, taskId)
  }

  // 1. The Board's own answer under this operation's key. This is the replay proof, not a text search.
  let proof
  try {
    proof = await readFiled()
  } catch {
    return settle('unresolved', 'board-unreachable', { outcome: 'unreachable' })
  }
  const proofStatus = Number(proof?.status)
  if (!Number.isInteger(proofStatus)) return settle('unresolved', 'proof-unreadable', { outcome: 'unreadable' })
  if (proofStatus >= 200 && proofStatus < 300) {
    const filed = filedTaskOf(proof.json?.message)
    const refusal = filedRefusal(record, filed)
    // A proof with no readable post is repairable; a proved post that contradicts the commitment is not.
    if (refusal === 'unreadable') return settle('unresolved', 'proof-unreadable', { outcome: 'unreadable' })
    if (refusal) return settle('conflict', refusal, { outcome: 'conflict' })
    return proveAndLink(filed, 0)
  }
  if (proofStatus !== 404) {
    // A read that is not 2xx and not 404 is not an answer about the post: a 5xx, a throttled or timed-out
    // read, or a 4xx refusal of the read itself. None of them proves absence, so none may become a filing
    // or a terminal conflict.
    return settle('unresolved', 'proof-unavailable', { outcome: 'unavailable' })
  }

  // 2. Nothing under the key: file the committed bytes once, under the same key, after the durable CAS.
  reserve = store.claimFiling(filingId, { now })
  if (!reserve) return result('filing', 'filing-in-flight')
  let answer
  try {
    answer = await file(record)
  } catch {
    return settle('unresolved', 'filing-outcome-unknown', { kind: 'file', outcome: 'unknown', posted: 1 })
  }
  const status = Number(answer?.status)
  if (!Number.isInteger(status)) return settle('unresolved', 'filing-outcome-unknown', { kind: 'file', outcome: 'unknown', posted: 1 })
  // A server failure, a timeout or a throttle is not an answer about the write. Keep the receipt
  // repairable and let the next reconcile read the key before deciding; only the read can prove a task.
  if (status >= 500 || status === 408 || status === 429) return settle('unresolved', 'filing-outcome-unknown', { kind: 'file', outcome: 'unknown', posted: 1 })
  if (status === 409) return settle('conflict', 'idempotency-conflict', { kind: 'file', outcome: 'conflict', posted: 1 })
  if (status < 200 || status >= 300) return settle('conflict', 'board-refused', { kind: 'file', outcome: 'refused', posted: 1 })
  const filed = filedTaskOf(answer.json?.task)
  const refusal = filedRefusal(record, filed)
  if (refusal === 'unreadable') return settle('unresolved', 'filing-outcome-unknown', { kind: 'file', outcome: 'unknown', posted: 1 })
  if (refusal) return settle('conflict', refusal, { kind: 'file', outcome: 'conflict', posted: 1 })

  // 3. The accepted write is not trusted as its own proof. Read the key once more: a closure that sent
  // another key, or a Board that kept something else, must not produce a link. Only a post this key holds
  // is linked, and it must be the task the write answered with.
  let verified
  try {
    verified = await readFiled()
  } catch {
    return settle('unresolved', 'proof-unavailable', { kind: 'file', outcome: 'unavailable', posted: 1 })
  }
  const verifiedStatus = Number(verified?.status)
  if (!Number.isInteger(verifiedStatus)) return settle('unresolved', 'proof-unavailable', { kind: 'file', outcome: 'unavailable', posted: 1 })
  if (verifiedStatus === 404) return settle('conflict', 'filing-unproven', { kind: 'file', outcome: 'conflict', posted: 1 })
  if (verifiedStatus < 200 || verifiedStatus >= 300) return settle('unresolved', 'proof-unavailable', { kind: 'file', outcome: 'unavailable', posted: 1 })
  const proved = filedTaskOf(verified.json?.message)
  const provedRefusal = filedRefusal(record, proved)
  if (provedRefusal === 'unreadable') return settle('unresolved', 'proof-unreadable', { kind: 'file', outcome: 'unreadable', posted: 1 })
  if (provedRefusal) return settle('conflict', provedRefusal, { kind: 'file', outcome: 'conflict', posted: 1 })
  if (proved.id !== filed.id) return settle('conflict', 'filing-unproven', { kind: 'file', outcome: 'conflict', posted: 1 })
  return proveAndLink(proved, 1)

  /** Reads the channel and links only when it shows exactly the one task the filed post names. */
  async function proveAndLink(filed, posted) {
    const kind = posted === 0 ? 'proof' : 'file'
    let listed
    try {
      listed = await readChannel()
    } catch {
      return settle('unresolved', 'evidence-unavailable', { kind, outcome: 'unlinked', posted, taskId: null })
    }
    // A reader that returned no list at all is an unavailable read, not a channel with no tasks.
    if (!Array.isArray(listed)) return settle('unresolved', 'evidence-unavailable', { kind, outcome: 'unlinked', posted, taskId: null })
    const evidence = evidenceOf(listed, record)
    if (evidence.verdict === 'malformed') return settle('unresolved', 'evidence-unreadable', { kind, outcome: 'unlinked', posted, taskId: null })
    if (evidence.verdict === 'missing') return settle('conflict', 'evidence-missing', { kind, outcome: 'conflict', posted })
    if (evidence.verdict === 'ambiguous') return settle('conflict', 'ambiguous-evidence', { kind, outcome: 'conflict', posted })
    if (evidence.id !== filed.id) return settle('conflict', 'evidence-mismatch', { kind, outcome: 'conflict', posted })
    // The channel read is the latest evidence. An assignment changed since the post is a conflict for an
    // operator, and the link never records the earlier assignment as if it still held.
    if (evidence.assignee !== (record.assign_to ?? null)) return settle('conflict', 'assignment-mismatch', { kind, outcome: 'conflict', posted })
    if (store.taskLinked(record.board, evidence.id, filingId)) return settle('conflict', 'duplicate-task-link', { kind, outcome: 'conflict', posted })
    return settle('linked', 'linked', { kind, outcome: 'linked', posted, taskId: String(evidence.id), assignment: evidence.assignee })
  }
}
