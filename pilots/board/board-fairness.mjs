// The isolated #99 two-Board fairness helper: one worker's admission policy across its private queue and
// several joined Boards.
//
// What it is: a pilot-only, clock-free decision procedure plus the durable state it needs. `step()` answers
// one question - *which obligation may this worker admit right now* - and it answers in this order: capacity
// first (a full worker reads nothing and claims nothing), then the worker's own queued private work, then a
// strict rotation across the joined Boards. The Board claim is leadership, not a slot: the slot belongs to
// the local Task ledger (`src/task-store.mjs`), and capacity is *every* live reservation it holds - Task rows
// with `slot_held=1` and unsettled `branch_reservations` (#155) alike.
//
// What it is not: a scheduler, a dispatcher, a production code path or a second copy of Board state. Nothing
// under `src/`, `web/` or `deploy/` imports this file, `openTaskStore` does not know it exists, and it
// changes no Board row by itself - every Board read, claim, release and Task write is a caller-supplied
// closure.
//
// Three identities, all qualified by the *caller's stable board identifier* (never the loopback URL, which
// changes on every restart):
//
//   obligationKey = board-task:<board>:<task>          one shared obligation
//   attemptKey    = board-attempt:<board>:<task>:<n>   one local Task filed for one admission attempt
//   executionKey  = board-exec:<board>:<task>:<epoch>  one Board claim epoch
//
// The obligation key is epoch-free and attempt-free, because that is what "the same work" means. The local
// Task key is per attempt, because a local Task is terminal once it is abandoned: reusing its key would
// replay a cancelled row instead of filing a new one, and reusing it silently would make a cancelled Task
// runnable again. An attempt exists only while it holds a Board lead, and an abandoned attempt is cancelled
// in the real ledger *before* the lead is handed back, so no stale queued row can ever be claimed - not by
// this policy, and not by a bare `store.claim()` either.
//
// Fair rotation is a cursor, not a preference: after a served Board the cursor moves to the next one, and a
// Board that answers "nothing eligible", "unreachable" or "my claim reply is lost" is skipped inside the
// *same* step so one Board's silence or one repeated failure cannot block the other. An obligation with an
// unresolved claim is skipped per obligation too, so the same lost reply is never re-asked on every turn.
// The cursor, the counters, the attempt state and any unresolved claim are durable, so a restart resumes
// where it stopped instead of restarting at the first Board.
import { DatabaseSync } from 'node:sqlite'

/** A caller-supplied board identifier: colon-free so a qualified key stays splittable. */
const IDENTIFIER = /^[A-Za-z0-9_.@-]{1,64}$/
/** A qualified key this module produced: only splittable forms are accepted back. */
const OBLIGATION = /^board-task:[A-Za-z0-9_.@-]{1,64}:[A-Za-z0-9_.@-]{1,64}$/

// The outcomes a Board turn can record. A closed set, because these are counted, not read as prose.
export const BOARD_OUTCOMES = Object.freeze([
  'eligible', 'empty', 'outage', 'unreadable', 'claim-refused', 'claim-uncertain',
  'released-local-capacity', 'released-displaced', 'release-uncertain', 'reconciled',
])

// One obligation's filing is in exactly one state: `filed` (a local Task exists, not admitted yet), `admitted`
// (it holds a Board lead and a worker slot), or `abandoned` (that local Task was cancelled and the lead was handed
// back, so the obligation is the Board's again). The column is written by the methods below and by nothing else.

function identifier(value, what) {
  if (typeof value !== 'string' || !IDENTIFIER.test(value)) throw new TypeError(`${what} must be a colon-free identifier`)
  return value
}

function obligationOf(value) {
  if (typeof value !== 'string' || !OBLIGATION.test(value)) throw new TypeError('obligation must be a qualified obligation key')
  return value
}

function positiveInteger(value, what) {
  if (!Number.isSafeInteger(value) || value < 1) throw new TypeError(`${what} must be a positive integer`)
  return value
}

/** The stable identity of one shared obligation: the same Board task on two Boards is two obligations. */
export function obligationKey({ boardId, boardTaskId }) {
  return `board-task:${identifier(boardId, 'boardId')}:${identifier(boardTaskId, 'boardTaskId')}`
}

/** One admission attempt's local Task identity. A new attempt is a new Task, never a replay of an abandoned one. */
export function attemptKey({ boardId, boardTaskId, attempt }) {
  return `board-attempt:${identifier(boardId, 'boardId')}:${identifier(boardTaskId, 'boardTaskId')}:${positiveInteger(attempt, 'attempt')}`
}

/** One execution identity: the Board task and the claim epoch it was admitted under. */
export function executionKey({ boardId, boardTaskId, claimEpoch }) {
  return `board-exec:${identifier(boardId, 'boardId')}:${identifier(boardTaskId, 'boardTaskId')}:${positiveInteger(claimEpoch, 'claimEpoch')}`
}

/**
 * The fairness path's own durable state, on its own SQLite file - never the Board's `local.db` and never the
 * Task ledger. It records only this pod's own decisions: which Board is next, what each Board was asked and
 * answered, which obligation became which local Task attempt, and which claim outcome is still unknown.
 */
export function openFairnessLedger(file) {
  if (typeof file !== 'string' || file.length === 0) throw new TypeError('openFairnessLedger needs a file path')
  const db = new DatabaseSync(file)
  db.exec(`
    CREATE TABLE IF NOT EXISTS fairness_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS board_turns (
      board_id TEXT PRIMARY KEY,
      turns INTEGER NOT NULL DEFAULT 0,
      claims INTEGER NOT NULL DEFAULT 0,
      outages INTEGER NOT NULL DEFAULT 0,
      releases INTEGER NOT NULL DEFAULT 0,
      uncertain INTEGER NOT NULL DEFAULT 0,
      last_outcome TEXT
    );
    CREATE TABLE IF NOT EXISTS board_filings (
      obligation_key TEXT PRIMARY KEY,
      board_id TEXT NOT NULL,
      board_task_id TEXT NOT NULL,
      attempt INTEGER NOT NULL DEFAULT 0,
      local_key TEXT,
      local_task_id TEXT,
      execution_key TEXT,
      claimed_epoch INTEGER,
      state TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS board_uncertain (
      obligation_key TEXT PRIMARY KEY,
      board_id TEXT NOT NULL,
      board_task_id TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS board_abandon_pending (
      obligation_key TEXT PRIMARY KEY,
      board_id TEXT NOT NULL,
      board_task_id TEXT NOT NULL,
      local_task_id TEXT NOT NULL,
      claim_epoch INTEGER,
      claim_token TEXT,
      reason TEXT
    );
    CREATE TABLE IF NOT EXISTS board_abandoned (
      obligation_key TEXT PRIMARY KEY,
      board_id TEXT NOT NULL,
      board_task_id TEXT NOT NULL,
      claim_epoch INTEGER,
      observed TEXT NOT NULL
    );
  `)
  const meta = db.prepare('INSERT INTO fairness_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
  const readMeta = db.prepare('SELECT value FROM fairness_meta WHERE key=?')
  const ensureBoard = db.prepare('INSERT OR IGNORE INTO board_turns (board_id) VALUES (?)')
  const turnCount = db.prepare('UPDATE board_turns SET turns=turns+1 WHERE board_id=?')
  const outcome = db.prepare('UPDATE board_turns SET last_outcome=? WHERE board_id=?')
  const claimCount = db.prepare('UPDATE board_turns SET claims=claims+1 WHERE board_id=?')
  const outageCount = db.prepare('UPDATE board_turns SET outages=outages+1 WHERE board_id=?')
  const releaseCount = db.prepare('UPDATE board_turns SET releases=releases+1 WHERE board_id=?')
  const uncertainCount = db.prepare('UPDATE board_turns SET uncertain=uncertain+1 WHERE board_id=?')
  const filingByKey = db.prepare('SELECT * FROM board_filings WHERE obligation_key=?')
  const filingByTask = db.prepare('SELECT * FROM board_filings WHERE local_task_id=? LIMIT 1')
  const allFilings = db.prepare('SELECT * FROM board_filings ORDER BY obligation_key LIMIT 5000')
  const insertObligation = db.prepare(`INSERT INTO board_filings
    (obligation_key, board_id, board_task_id, attempt, local_key, local_task_id, execution_key, claimed_epoch, state)
    VALUES (?, ?, ?, 0, NULL, NULL, NULL, NULL, 'filed') ON CONFLICT(obligation_key) DO NOTHING`)
  const nextAttempt = db.prepare(`UPDATE board_filings SET attempt=attempt+1, local_key=?, local_task_id=NULL,
    execution_key=NULL, claimed_epoch=NULL, state='filed' WHERE obligation_key=?`)
  const setFilingTask = db.prepare('UPDATE board_filings SET local_task_id=? WHERE obligation_key=?')
  const admitFiling = db.prepare(`UPDATE board_filings SET local_task_id=?, execution_key=?, claimed_epoch=?, state='admitted'
    WHERE obligation_key=?`)
  const abandonFiling = db.prepare("UPDATE board_filings SET state='abandoned' WHERE obligation_key=?")
  const readAttempt = db.prepare('SELECT attempt FROM board_filings WHERE obligation_key=?')
  const uncertainInsert = db.prepare(`INSERT INTO board_uncertain (obligation_key, board_id, board_task_id) VALUES (?, ?, ?)
    ON CONFLICT(obligation_key) DO UPDATE SET board_id=excluded.board_id, board_task_id=excluded.board_task_id`)
  const uncertainByBoard = db.prepare('SELECT * FROM board_uncertain WHERE board_id=? ORDER BY obligation_key LIMIT 64')
  const uncertainByKey = db.prepare('SELECT * FROM board_uncertain WHERE obligation_key=?')
  const uncertainClear = db.prepare('DELETE FROM board_uncertain WHERE obligation_key=?')
  const uncertainAll = db.prepare('SELECT * FROM board_uncertain ORDER BY obligation_key LIMIT 256')
  const pendingInsert = db.prepare(`INSERT INTO board_abandon_pending (obligation_key, board_id, board_task_id, local_task_id, claim_epoch, claim_token, reason)
    VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(obligation_key) DO UPDATE SET local_task_id=excluded.local_task_id,
      claim_epoch=excluded.claim_epoch, claim_token=excluded.claim_token, reason=excluded.reason`)
  const pendingAll = db.prepare('SELECT * FROM board_abandon_pending ORDER BY obligation_key LIMIT 256')
  const pendingClear = db.prepare('DELETE FROM board_abandon_pending WHERE obligation_key=?')
  const abandonedInsert = db.prepare(`INSERT INTO board_abandoned (obligation_key, board_id, board_task_id, claim_epoch, observed)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT(obligation_key) DO UPDATE SET claim_epoch=excluded.claim_epoch, observed=excluded.observed`)
  const abandonedAll = db.prepare('SELECT * FROM board_abandoned ORDER BY obligation_key LIMIT 256')
  const allTurns = db.prepare('SELECT * FROM board_turns ORDER BY board_id LIMIT 500')
  const oneBoard = db.prepare('SELECT * FROM board_turns WHERE board_id=?')
  let closed = false

  const touch = (boardId) => {
    identifier(boardId, 'boardId')
    ensureBoard.run(boardId)
  }
  const note = (boardId, value, statement) => {
    if (!BOARD_OUTCOMES.includes(value)) throw new TypeError('unknown board outcome')
    touch(boardId)
    statement.run(boardId)
    outcome.run(value, boardId)
  }

  return {
    // The Board to try first. The stored identifier, not an index: dropping or reordering a joined Board
    // must not silently point the cursor at a different one.
    cursor(boardIds) {
      const names = boardIds.map((boardId) => identifier(boardId, 'boardId'))
      const stored = readMeta.get('cursor_board')?.value
      const found = names.indexOf(stored)
      return found === -1 ? 0 : found
    },
    setCursor(boardId) {
      meta.run('cursor_board', identifier(boardId, 'boardId'))
    },
    noteTurn(boardId) {
      touch(boardId)
      turnCount.run(boardId)
    },
    noteOutcome(boardId, value) {
      if (!BOARD_OUTCOMES.includes(value)) throw new TypeError('unknown board outcome')
      touch(boardId)
      if (value === 'outage') outageCount.run(boardId)
      outcome.run(value, boardId)
    },
    noteClaim(boardId) {
      note(boardId, 'eligible', claimCount)
    },
    noteRelease(boardId, value) {
      note(boardId, value, releaseCount)
    },

    // ---- obligations and their local Task attempts ------------------------------------------------
    // An obligation may be claimed when it has no filing at all (never seen) or its last attempt was abandoned.
    // `filed` and `admitted` are live: the Board must not be asked for that obligation again.
    claimable(obligation) {
      if (typeof obligation !== 'string') return false
      const filing = filingByKey.get(obligation)
      return filing === undefined || filing.state === 'abandoned'
    },
    // Start one attempt: the attempt number and the local key it must be filed under. Refuses while an attempt is
    // live, so one obligation never has two runnable local Tasks.
    beginAttempt({ obligation, boardId, boardTaskId }) {
      obligationOf(obligation)
      insertObligation.run(obligation, identifier(boardId, 'boardId'), identifier(boardTaskId, 'boardTaskId'))
      const filing = filingByKey.get(obligation)
      if (filing.state !== 'abandoned' && filing.local_task_id !== null) return { started: false, filing: { ...filing } }
      const attempt = Number(readAttempt.get(obligation).attempt) + 1
      const localKey = attemptKey({ boardId, boardTaskId, attempt })
      nextAttempt.run(localKey, obligation)
      return { started: true, attempt, localKey }
    },
    recordAttemptTask({ obligation, localTaskId }) {
      setFilingTask.run(String(localTaskId), obligation)
    },
    admitAttempt({ obligation, localTaskId, executionKey: key, claimEpoch }) {
      admitFiling.run(String(localTaskId), key, positiveInteger(claimEpoch, 'claimEpoch'), obligation)
    },
    // The local Task was cancelled before it could run. The Board may offer the obligation again, and the next
    // attempt will be a *new* local Task: the abandoned one is terminal and can never be claimed.
    abandonAttempt(obligation) {
      abandonFiling.run(obligation)
    },
    filing(obligation) {
      return filingByKey.get(obligation)
    },
    filingForTask(localTaskId) {
      return filingByTask.get(String(localTaskId))
    },
    filings() {
      return allFilings.all().map((row) => ({ ...row }))
    },
    runnable(localTaskId) {
      const filing = filingByTask.get(String(localTaskId))
      return filing === undefined || filing.state !== 'abandoned'
    },

    // ---- claim uncertainty ------------------------------------------------------------------------
    // `claimTask` threw: the request may or may not have been committed by the Board. Nothing local is filed,
    // nothing is executed and nothing is released - a claim this pod cannot name is not one it can hand back.
    noteUncertain({ obligation, boardId, boardTaskId }) {
      touch(boardId)
      uncertainCount.run(boardId)
      outcome.run('claim-uncertain', boardId)
      uncertainInsert.run(obligation, boardId, boardTaskId)
    },
    uncertain(boardId) {
      return uncertainByBoard.all(boardId).map((row) => ({ ...row }))
    },
    uncertainFor(obligation) {
      return uncertainByKey.get(obligation)
    },
    uncertainAll() {
      return uncertainAll.all().map((row) => ({ ...row }))
    },
    clearUncertain(obligation) {
      uncertainClear.run(obligation)
    },
    // A cancellation that did not take. The row may still be claimable in the ledger, so the worker stops admitting
    // anything until it is cancelled or an operator resolves it: a lead with no cancellable Task is not a slot, and a
    // queued row nobody can stop is not work this policy may dispatch. The claim it holds is recorded with it, because
    // the lead is owed back to that epoch the moment the cancellation is confirmed - and never before.
    noteAbandonPending({ obligation, boardId, boardTaskId, localTaskId, claimEpoch = null, claimToken = null, reason = null }) {
      pendingInsert.run(obligation, boardId, boardTaskId, String(localTaskId),
        Number.isSafeInteger(claimEpoch) ? claimEpoch : null, claimToken === null ? null : String(claimToken), reason)
    },
    abandonPending() {
      return pendingAll.all().map((row) => ({ ...row }))
    },
    clearAbandonPending(obligation) {
      pendingClear.run(obligation)
    },
    noteAbandonedLead({ obligation, boardId, boardTaskId, claimEpoch = null, observed }) {
      abandonedInsert.run(obligation, boardId, boardTaskId, claimEpoch, observed)
    },
    abandonedLeads() {
      return abandonedAll.all().map((row) => ({ ...row }))
    },

    board(boardId) {
      const row = oneBoard.get(boardId)
      return row === undefined
        ? { board_id: boardId, turns: 0, claims: 0, outages: 0, releases: 0, uncertain: 0 }
        : { ...row }
    },
    // One read of everything this file holds, for a recovery comparison and for the run's evidence. The pending
    // handback is included without its claim token: the snapshot is printed, and the token is only ever used by the
    // retry that names the release.
    snapshot(boardIds = undefined) {
      return {
        cursorBoard: readMeta.get('cursor_board')?.value ?? null,
        ...(boardIds === undefined ? {} : { cursor: this.cursor(boardIds) }),
        boards: allTurns.all().map((row) => ({ ...row })),
        filings: this.filings(),
        uncertain: this.uncertainAll(),
        abandonPending: this.abandonPending().map(({ claim_token: _claimToken, ...entry }) => entry),
        abandonedLeads: this.abandonedLeads(),
      }
    },
    close() {
      if (closed) return
      closed = true
      db.close()
    },
  }
}

/**
 * One worker's admission loop, with every side effect injected. `step()` returns one closed outcome:
 *
 *   {'capacity'}                        nothing admitted, and *no* Board was read or claimed
 *   {'claimed', source:'local'}         the worker's own queued work, served before any Board
 *   {'claimed', source:'board'}         one obligation claimed on a Board and admitted under its epoch
 *   {'claimed', source:'displaced'}     a queued local Task took the slot; the Board lead was released, the
 *                                       aborted attempt cancelled, and the displaced Task reported as running
 *   {'released'}                        the local claim refused; the attempt was cancelled *before* the lead
 *                                       was handed back, and nothing is runnable
 *   {'release-unknown'}                 the local Task is terminal but the Board's release was not confirmed: the
 *                                       lead is reported with its epoch and no release is counted
 *   {'claim-uncertain'}                 the Board claim threw; no local Task, no execution, no release
 *   {'abandon-failed'} / {'blocked'}    the ledger would not cancel an attempt / one is still outstanding: admission
 *                                       stops until it is terminal instead of risking a stale dispatch
 *   {'idle'} / {'outage'}               no Board had eligible work / every Board read failed
 *
 * The order is the policy: capacity before anything, local before shared, at most one claim per step, and a
 * strict rotation over the joined Boards so sustained load advances all of them.
 */
export function createFairRotator({ boards, worker, ledger } = {}) {
  if (!Array.isArray(boards) || boards.length === 0) throw new TypeError('createFairRotator needs at least one board')
  const names = new Set()
  for (const board of boards) {
    if (typeof board?.boardId !== 'string' || typeof board.readEligible !== 'function' || typeof board.claimTask !== 'function'
      || typeof board.releaseTask !== 'function' || typeof board.readTask !== 'function') {
      throw new TypeError('a board needs boardId, readEligible, claimTask, releaseTask and readTask')
    }
    identifier(board.boardId, 'boardId')
    if (names.has(board.boardId)) throw new TypeError('board identifiers must be distinct')
    names.add(board.boardId)
  }
  if (typeof worker?.capacity !== 'function' || typeof worker?.queuedHead !== 'function' || typeof worker?.claim !== 'function'
    || typeof worker?.file !== 'function' || typeof worker?.abandon !== 'function') {
    throw new TypeError('a worker needs capacity, queuedHead, claim, file and abandon')
  }
  if (typeof ledger?.cursor !== 'function' || typeof ledger?.noteTurn !== 'function' || typeof ledger?.beginAttempt !== 'function') {
    throw new TypeError('createFairRotator needs the fairness ledger')
  }
  const boardIds = boards.map((board) => board.boardId)

  async function releaseQuietly(board, boardTaskId, claim) {
    try {
      const released = await board.releaseTask(boardTaskId, claim)
      return released?.ok === true
    } catch {
      return false
    }
  }

  // The local cancellation, or a definite "not cancelled": a ledger that throws has not stopped the Task, so it is
  // not evidence that the row is terminal.
  async function cancelQuietly(localTaskId) {
    try {
      return await worker.abandon(localTaskId)
    } catch (error) {
      return { ok: false, status: 'threw', error: String(error?.message ?? error) }
    }
  }

  // One handback, in the only order that is safe: the local Task is confirmed terminal *first*, so no later claim can
  // dispatch it, and only then is the lead named back to the Board. A cancellation that failed or threw keeps the lead,
  // keeps a pending record so admission stops, and reports - it never releases. A release that was not confirmed is
  // reported as an unresolved lead with its epoch, and is never counted as a release.
  async function handBack({ board, boardTaskId, claim, obligation, localTaskId, reason }) {
    const cancelled = await cancelQuietly(localTaskId)
    ledger.abandonAttempt(obligation)
    const claimEpoch = Number.isSafeInteger(claim?.epoch) && claim.epoch > 0 ? claim.epoch : null
    if (cancelled?.ok !== true) {
      ledger.noteAbandonPending({ obligation, boardId: board.boardId, boardTaskId, localTaskId, claimEpoch, claimToken: claim?.token ?? null, reason })
      return { cancelled, released: false, boardReleases: 0, pending: true }
    }
    const released = await releaseQuietly(board, boardTaskId, claim)
    if (released !== true) {
      ledger.noteOutcome(board.boardId, 'release-uncertain')
      ledger.noteAbandonedLead({ obligation, boardId: board.boardId, boardTaskId, claimEpoch, observed: 'release-unknown' })
      return { cancelled, released: false, boardReleases: 0, releaseUnknown: true }
    }
    ledger.noteRelease(board.boardId, reason === 'displaced' ? 'released-displaced' : 'released-local-capacity')
    return { cancelled, released: true, boardReleases: 1 }
  }

  // A pending handback is retried here, and it completes in the same safety order: cancel, confirm, and only then
  // release. `step()` and `reconcile()` both run this before they read a Board, so a Board is never read while a local
  // fence is still open. The record is cleared as soon as the local fence is closed and the outcome is durable: a
  // confirmed release, or an unconfirmed one already recorded as an unresolved lead. Keeping it in the second case would
  // re-send a release the Board may have committed on every turn and block every admission behind it.
  async function retryPendingAbandons() {
    for (const entry of ledger.abandonPending()) {
      const board = boards.find((candidate) => candidate.boardId === entry.board_id)
      if (board === undefined) continue
      if (entry.claim_epoch === null) {
        // A pending row that names no claim owes no Board handback - a real handback always records its epoch. Here
        // the local fence is the whole story: confirming the cancellation closes it.
        const cancelled = await cancelQuietly(entry.local_task_id)
        ledger.abandonAttempt(entry.obligation_key)
        if (cancelled?.ok === true) ledger.clearAbandonPending(entry.obligation_key)
        continue
      }
      const claim = { epoch: entry.claim_epoch, token: entry.claim_token ?? undefined }
      const handed = await handBack({
        board, boardTaskId: entry.board_task_id, claim, obligation: entry.obligation_key,
        localTaskId: entry.local_task_id, reason: entry.reason,
      })
      // `releaseUnknown` means the Task was confirmed terminal and the lead is already recorded as unresolved, so the
      // fence is closed even though no release is counted.
      if (handed.released === true || handed.releaseUnknown === true) ledger.clearAbandonPending(entry.obligation_key)
    }
    return ledger.abandonPending()
  }

  // Every unresolved claim, read back. A Board that cannot be read leaves the entry in place: an unanswered read
  // is not evidence that nothing was claimed. A Board that holds the lead is recorded as an abandoned lead -
  // this pod has no token for it, so it cannot release it and must report it rather than guess or execute.
  async function reconcileBoard(board) {
    const pending = ledger.uncertain(board.boardId)
    if (pending.length === 0) return []
    const reconciled = []
    for (const entry of pending) {
      let task
      try {
        task = await board.readTask(entry.board_task_id)
      } catch {
        reconciled.push({ obligation: entry.obligation_key, boardId: board.boardId, boardTaskId: entry.board_task_id, observed: 'unreadable' })
        continue
      }
      if (task === undefined) {
        ledger.clearUncertain(entry.obligation_key)
        reconciled.push({ obligation: entry.obligation_key, boardId: board.boardId, boardTaskId: entry.board_task_id, observed: 'missing' })
        continue
      }
      ledger.clearUncertain(entry.obligation_key)
      if (task.state === 'claimed') {
        ledger.noteAbandonedLead({
          obligation: entry.obligation_key, boardId: board.boardId, boardTaskId: entry.board_task_id,
          claimEpoch: Number.isSafeInteger(task.epoch) && task.epoch > 0 ? task.epoch : null,
          observed: 'claimed',
        })
      }
      ledger.noteOutcome(board.boardId, 'reconciled')
      reconciled.push({ obligation: entry.obligation_key, boardId: board.boardId, boardTaskId: entry.board_task_id, observed: String(task.state) })
    }
    return reconciled
  }

  return {
    // The recovery entry point: resolve every unresolved claim without executing anything. `step()` calls the
    // same read before it asks a Board for work, so a caller that never calls this still cannot double-claim.
    async reconcile() {
      const stillPending = await retryPendingAbandons()
      const reconciled = await Promise.all(boards.map((board) => reconcileBoard(board)))
      return { reconciled: reconciled.flat(), abandonPending: stillPending.map((entry) => entry.obligation_key) }
    },

    async step() {
      // 1. Capacity before any read - every live reservation, Task slots and unsettled branch reservations alike.
      const capacity = worker.capacity()
      if (!capacity || !Number.isSafeInteger(capacity.free) || capacity.free <= 0) {
        return { status: 'capacity', free: 0, used: capacity?.used ?? null, limit: capacity?.limit ?? null, boardReads: 0, boardClaims: 0, turns: [] }
      }
      const turns = []

      // 1b. A cancellation that failed stops admission: the abandoned row may still be claimable, so no Board is read
      //     and nothing is claimed until it is really terminal. That is the "safely stop" half of the release rule.
      const pending = await retryPendingAbandons()
      if (pending.length > 0) {
        return { status: 'blocked', reason: 'abandon-pending', pending: pending.map((entry) => entry.obligation_key), boardReads: 0, boardClaims: 0, turns }
      }

      // 2. The worker's own queue first. A local Task that belongs to an abandoned attempt is never runnable, and
      //    in the real ledger it is already cancelled - this guard is what makes that a property, not a hope.
      const head = worker.queuedHead()
      if (head !== undefined && ledger.runnable(head.id) === true) {
        const claimed = worker.claim()
        if (!claimed) return { status: 'capacity', free: 0, used: capacity.used, limit: capacity.limit, boardReads: 0, boardClaims: 0, turns }
        return { status: 'claimed', source: 'local', localTaskId: claimed.id, executionId: claimed.execution_id, boardReads: 0, boardClaims: 0, turns }
      }

      // 3. One rotation, at most one claim. A Board that is empty, unreachable or refuses is skipped inside this
      //    same step, so the next Board still gets served. A lost claim reply rotates too: the unresolved obligation is
      //    not asked for again on every turn, and the next Board gets this step.
      const start = ledger.cursor(boardIds)
      const next = (offset) => boardIds[(start + offset + 1) % boardIds.length]
      let unreadable = 0
      let uncertainTurn = null
      for (let offset = 0; offset < boards.length; offset += 1) {
        const board = boards[(start + offset) % boards.length]
        ledger.noteTurn(board.boardId)
        const reconciled = await reconcileBoard(board)
        let eligible
        try {
          eligible = await board.readEligible()
        } catch {
          ledger.noteOutcome(board.boardId, 'outage')
          turns.push({ boardId: board.boardId, outcome: 'outage' })
          unreadable += 1
          continue
        }
        if (!Array.isArray(eligible)) {
          ledger.noteOutcome(board.boardId, 'unreadable')
          turns.push({ boardId: board.boardId, outcome: 'unreadable' })
          unreadable += 1
          continue
        }
        const candidate = eligible.find((task) => typeof task?.boardTaskId === 'string'
          && ledger.uncertainFor(obligationKey({ boardId: board.boardId, boardTaskId: task.boardTaskId })) === undefined
          && ledger.claimable(obligationKey({ boardId: board.boardId, boardTaskId: task.boardTaskId })))
        if (!candidate) {
          // An obligation whose claim is still unresolved is skipped per obligation, not just by the cursor: asking the
          // same Board for it again cannot answer the open question, and would burn every turn on one lost reply. It is
          // still reported, so the caller sees why this Board was passed over.
          const unresolved = eligible.find((task) => typeof task?.boardTaskId === 'string'
            && ledger.uncertainFor(obligationKey({ boardId: board.boardId, boardTaskId: task.boardTaskId })) !== undefined)
          if (unresolved !== undefined) {
            ledger.noteOutcome(board.boardId, 'claim-uncertain')
            turns.push({ boardId: board.boardId, outcome: 'claim-uncertain' })
            uncertainTurn ??= {
              boardId: board.boardId,
              boardTaskId: unresolved.boardTaskId,
              obligation: obligationKey({ boardId: board.boardId, boardTaskId: unresolved.boardTaskId }),
              boardClaims: 0,
              unresolved: true,
            }
            ledger.setCursor(next(offset))
            continue
          }
          ledger.noteOutcome(board.boardId, 'empty')
          turns.push({ boardId: board.boardId, outcome: 'empty' })
          continue
        }
        ledger.noteOutcome(board.boardId, 'eligible')
        turns.push({ boardId: board.boardId, outcome: 'eligible' })

        const obligation = obligationKey({ boardId: board.boardId, boardTaskId: candidate.boardTaskId })
        let boardClaim
        try {
          boardClaim = await board.claimTask(candidate.boardTaskId)
        } catch {
          // The reply was lost: the request may or may not have been committed. Nothing local is filed and nothing
          // is released, because a claim this pod cannot name is not one it can hand back. It is reported, the
          // obligation is left unresolved, and the rotation moves past this Board so a repeated failure here cannot
          // starve the others.
          ledger.noteUncertain({ obligation, boardId: board.boardId, boardTaskId: candidate.boardTaskId })
          turns[turns.length - 1] = { boardId: board.boardId, outcome: 'claim-uncertain' }
          uncertainTurn ??= { boardId: board.boardId, boardTaskId: candidate.boardTaskId, obligation, boardClaims: 0 }
          ledger.setCursor(next(offset))
          continue
        }
        if (boardClaim?.ok !== true) {
          ledger.noteOutcome(board.boardId, 'claim-refused')
          turns[turns.length - 1] = { boardId: board.boardId, outcome: 'claim-refused' }
          continue
        }
        const claim = boardClaim.claim
        const claimedEpoch = claim?.epoch
        if (!Number.isSafeInteger(claimedEpoch) || claimedEpoch < 1 || claim === undefined) {
          // A granted claim with no readable epoch is an unknown, not a release: there is nothing to name in the
          // release call, and pretending it never happened would leave an idle lead behind a missing local slot.
          ledger.noteUncertain({ obligation, boardId: board.boardId, boardTaskId: candidate.boardTaskId })
          turns[turns.length - 1] = { boardId: board.boardId, outcome: 'claim-uncertain' }
          uncertainTurn ??= { boardId: board.boardId, boardTaskId: candidate.boardTaskId, obligation, boardClaims: 1 }
          ledger.setCursor(next(offset))
          continue
        }

        const attempt = ledger.beginAttempt({ obligation, boardId: board.boardId, boardTaskId: candidate.boardTaskId })
        if (!attempt.started) {
          // Another handle started an attempt for this obligation between the eligibility read and this write. The
          // Board lead is handed back without a local Task, because the attempt that exists is not this one - and it
          // is counted as a release only when the Board says it took it.
          const released = await releaseQuietly(board, candidate.boardTaskId, claim)
          if (released !== true) {
            ledger.noteOutcome(board.boardId, 'release-uncertain')
            ledger.noteAbandonedLead({ obligation, boardId: board.boardId, boardTaskId: candidate.boardTaskId, claimEpoch: claimedEpoch, observed: 'release-unknown' })
            return { status: 'release-unknown', reason: 'attempt-in-flight', boardId: board.boardId, boardTaskId: candidate.boardTaskId, obligation, boardReleases: 0, released: false, boardReads: turns.length, boardClaims: 1, turns }
          }
          ledger.noteRelease(board.boardId, 'released-displaced')
          return { status: 'released', reason: 'attempt-in-flight', boardId: board.boardId, boardTaskId: candidate.boardTaskId, obligation, boardReleases: 1, released }
        }

        const row = worker.file({ key: attempt.localKey, boardId: board.boardId, boardTaskId: candidate.boardTaskId, epoch: claimedEpoch, attempt: attempt.attempt })
        ledger.recordAttemptTask({ obligation, localTaskId: row.id })
        const local = worker.claim()

        // The Board claim must not outlive the slot it was taken for, and the local Task must not outlive the lead.
        // Cancel the Task first - in the real ledger that is terminal, so no later `claim()` can pick it up - and
        // only then hand the lead back. A cancellation that did not take keeps the lead: releasing it while the row
        // may still be claimable would leave an idle Board lead behind a dispatchable local Task.
        if (!local) {
          const handed = await handBack({ board, boardTaskId: candidate.boardTaskId, claim, obligation, localTaskId: row.id, reason: 'local-capacity' })
          if (handed.pending === true) {
            return {
              status: 'abandon-failed', boardId: board.boardId, boardTaskId: candidate.boardTaskId, obligation, localTaskId: row.id,
              epoch: claimedEpoch, attempt: attempt.attempt, cancelled: handed.cancelled, boardReleases: 0, released: false, boardReads: turns.length, boardClaims: 1, turns,
            }
          }
          if (handed.releaseUnknown === true) {
            return {
              status: 'release-unknown', reason: 'local-capacity', boardId: board.boardId, boardTaskId: candidate.boardTaskId, obligation,
              localTaskId: row.id, epoch: claimedEpoch, attempt: attempt.attempt, cancelled: handed.cancelled, boardReleases: 0, released: false, boardReads: turns.length, boardClaims: 1, turns,
            }
          }
          return {
            status: 'released', reason: 'local-capacity', boardId: board.boardId, boardTaskId: candidate.boardTaskId, obligation,
            localTaskId: row.id, cancelled: handed.cancelled, boardReleases: 1, released: true, boardReads: turns.length, boardClaims: 1, turns,
          }
        }
        if (local.id !== row.id) {
          const handed = await handBack({ board, boardTaskId: candidate.boardTaskId, claim, obligation, localTaskId: row.id, reason: 'displaced' })
          if (handed.pending === true) {
            return {
              status: 'abandon-failed', boardId: board.boardId, boardTaskId: candidate.boardTaskId, obligation, localTaskId: row.id,
              epoch: claimedEpoch, attempt: attempt.attempt, cancelled: handed.cancelled, boardReleases: 0, released: false, boardReads: turns.length, boardClaims: 1, turns,
            }
          }
          if (handed.releaseUnknown === true) {
            return {
              status: 'release-unknown', reason: 'displaced', boardId: board.boardId, boardTaskId: candidate.boardTaskId, obligation,
              localTaskId: row.id, epoch: claimedEpoch, attempt: attempt.attempt, cancelled: handed.cancelled, boardReleases: 0, released: false, boardReads: turns.length, boardClaims: 1, turns,
            }
          }
          return {
            status: 'claimed', source: 'displaced', boardId: board.boardId, boardTaskId: candidate.boardTaskId, obligation,
            localTaskId: local.id, executionId: local.execution_id, displacedTaskId: row.id, cancelled: handed.cancelled, boardReleases: 1, released: true,
            boardReads: turns.length, boardClaims: 1, turns, reconciled,
          }
        }

        ledger.admitAttempt({ obligation, localTaskId: local.id, executionKey: executionKey({ boardId: board.boardId, boardTaskId: candidate.boardTaskId, claimEpoch: claimedEpoch }), claimEpoch: claimedEpoch })
        ledger.noteClaim(board.boardId)
        ledger.setCursor(boardIds[(start + offset + 1) % boardIds.length])
        return {
          status: 'claimed', source: 'board', boardId: board.boardId, boardTaskId: candidate.boardTaskId, obligation,
          epoch: claimedEpoch, qualifiedKey: executionKey({ boardId: board.boardId, boardTaskId: candidate.boardTaskId, claimEpoch: claimedEpoch }),
          localTaskId: local.id, executionId: local.execution_id, attempt: attempt.attempt,
          boardReads: turns.length, boardClaims: 1, turns, reconciled,
        }
      }
      if (uncertainTurn !== null) {
        return { status: 'claim-uncertain', ...uncertainTurn, boardReads: turns.length, turns }
      }
      return { status: unreadable === boards.length ? 'outage' : 'idle', boardReads: turns.length, boardClaims: 0, turns }
    },
  }
}
