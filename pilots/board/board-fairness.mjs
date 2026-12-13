// The isolated #99 two-Board fairness helper: one worker's admission policy across its private queue and
// several joined Boards.
//
// What it is: a pilot-only, clock-free decision procedure plus the durable state it needs. `step()` answers
// one question - *which obligation may this worker admit right now* - and it answers three ways, in this
// order: capacity first (a full worker reads nothing and claims nothing), then the worker's own queued
// private work, then a strict rotation across the joined Boards. The Board claim is leadership, not a slot:
// the slot is the local Task ledger's (`src/task-store.mjs`, #99 `slot_held`), so a Board that is busy,
// slow or unreachable can never take capacity from another Board.
//
// What it is not: a scheduler, a dispatcher, a production code path or a second copy of Board state. Nothing
// under `src/`, `web/` or `deploy/` imports this file, `openTaskStore` does not know it exists, and it
// changes no Board row by itself - every Board read, claim and release is a caller-supplied closure.
//
// Two identities, both qualified by the *caller's stable board identifier* (never the loopback URL, which
// changes on every restart):
//
//   localKey     = board-task:<board>:<task>          one local Task per shared obligation
//   executionKey = board-exec:<board>:<task>:<epoch>  one execution per claim epoch
//
// The local key is deliberately epoch-free: a released claim comes back as a new epoch of the *same* work,
// and re-filing it as a second Task would be the duplicate execution #99 is about. The execution key names
// the epoch, because that is what a Board claim and its result are scoped by.
//
// Fair rotation is a cursor, not a preference: after a served Board the cursor moves to the next one, and a
// Board that answers "nothing eligible" or "unreachable" is skipped inside the *same* step so one Board's
// silence (or outage) cannot block the other. The cursor and the per-Board counters are durable, so a
// restart resumes the rotation where it stopped instead of restarting at the first Board.
import { DatabaseSync } from 'node:sqlite'

/** A caller-supplied board identifier: colon-free so a qualified key stays splittable. */
const IDENTIFIER = /^[A-Za-z0-9_.@-]{1,64}$/

// The outcomes a Board read can record. A closed set, because these are counted, not read as prose.
export const BOARD_OUTCOMES = Object.freeze([
  'eligible', 'empty', 'outage', 'unreadable', 'claim-refused', 'claim-unreadable',
  'released-no-capacity', 'released-displaced',
])

function identifier(value, what) {
  if (typeof value !== 'string' || !IDENTIFIER.test(value)) throw new TypeError(`${what} must be a colon-free identifier`)
  return value
}

function epoch(value) {
  if (!Number.isSafeInteger(value) || value < 1) throw new TypeError('claimEpoch must be a positive integer')
  return value
}

/**
 * The stable local identity of one shared obligation: the same Board task on two Boards is two obligations,
 * and the same obligation re-claimed at a new epoch is still one. This is the key a Task filing replays on.
 */
export function localTaskKey({ boardId, boardTaskId }) {
  return `board-task:${identifier(boardId, 'boardId')}:${identifier(boardTaskId, 'boardTaskId')}`
}

/** The one execution identity: the local obligation, its Board, and the claim epoch it was admitted under. */
export function executionKey({ boardId, boardTaskId, claimEpoch }) {
  return `board-exec:${identifier(boardId, 'boardId')}:${identifier(boardTaskId, 'boardTaskId')}:${epoch(claimEpoch)}`
}

/**
 * The fairness path's own durable state, on its own SQLite file - never the Board's `local.db` and never the
 * Task ledger. It records only this pod's own decisions: which Board is next, what each Board was asked and
 * answered, and which obligation key became which local Task. Every method takes the values it writes.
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
      last_outcome TEXT
    );
    CREATE TABLE IF NOT EXISTS board_filings (
      local_key TEXT PRIMARY KEY,
      board_id TEXT NOT NULL,
      board_task_id TEXT NOT NULL,
      local_task_id TEXT NOT NULL,
      execution_key TEXT,
      claimed_epoch INTEGER,
      released INTEGER NOT NULL DEFAULT 0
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
  const insertFiling = db.prepare(`INSERT INTO board_filings (local_key, board_id, board_task_id, local_task_id, execution_key, claimed_epoch, released)
    VALUES (?, ?, ?, ?, ?, ?, 0) ON CONFLICT(local_key) DO UPDATE SET
      local_task_id=excluded.local_task_id,
      execution_key=COALESCE(excluded.execution_key, board_filings.execution_key),
      claimed_epoch=COALESCE(excluded.claimed_epoch, board_filings.claimed_epoch),
      released=0`)
  const filingByKey = db.prepare('SELECT * FROM board_filings WHERE local_key=?')
  const markReleasedRow = db.prepare('UPDATE board_filings SET released=1 WHERE local_key=?')
  const allFilings = db.prepare('SELECT * FROM board_filings ORDER BY local_key LIMIT 5000')
  const keyByTask = db.prepare('SELECT local_key FROM board_filings WHERE local_task_id=? LIMIT 1')
  const allTurns = db.prepare('SELECT * FROM board_turns ORDER BY board_id LIMIT 500')
  const oneBoard = db.prepare('SELECT * FROM board_turns WHERE board_id=?')
  let closed = false

  const touch = (boardId) => {
    identifier(boardId, 'boardId')
    ensureBoard.run(boardId)
  }
  const note = (boardId, value, statement) => {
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
      if (!BOARD_OUTCOMES.includes(value)) throw new TypeError('unknown board outcome')
      note(boardId, value, releaseCount)
    },
    recordFiling({ localKey, boardId, boardTaskId, localTaskId, executionKey: key = null, epoch: claimedEpoch = null }) {
      insertFiling.run(localKey, identifier(boardId, 'boardId'), identifier(boardTaskId, 'boardTaskId'),
        String(localTaskId), key, claimedEpoch === null ? null : epoch(claimedEpoch))
    },
    filed(localKey) {
      return filingByKey.get(localKey)
    },
    // A lead that had to be handed back. The local Task stays filed - one obligation, one Task - but it is not
    // runnable on this worker until a *new* Board claim has admitted it, and the Board may offer it again.
    released(localKey) {
      if (typeof localKey !== 'string') return false
      return filingByKey.get(localKey)?.released === 1
    },
    markReleased(localKey) {
      markReleasedRow.run(localKey)
    },
    // The rotation's eligibility filter: an obligation with a live filing is skipped, a released one is offered
    // to the Board again.
    blocked(localKey) {
      if (typeof localKey !== 'string') return false
      const filing = filingByKey.get(localKey)
      return filing !== undefined && filing.released !== 1
    },
    filings() {
      return allFilings.all().map((row) => ({ ...row }))
    },
    // The reverse read the queue needs: a queued local Task may be a Board obligation whose lead was handed back.
    keyForTask(localTaskId) {
      return keyByTask.get(String(localTaskId))?.local_key
    },
    board(boardId) {
      const row = oneBoard.get(boardId)
      return row === undefined ? { board_id: boardId, turns: 0, claims: 0, outages: 0, releases: 0 } : { ...row }
    },
    // One read of everything this file holds, for a recovery comparison and for the run's evidence.
    snapshot(boardIds = undefined) {
      const boards = allTurns.all().map((row) => ({ ...row }))
      return {
        cursorBoard: readMeta.get('cursor_board')?.value ?? null,
        ...(boardIds === undefined ? {} : { cursor: this.cursor(boardIds) }),
        boards,
        filings: this.filings(),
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
 *   {'capacity'}                     nothing admitted, and *no* Board was read or claimed
 *   {'claimed', source:'local'}      the worker's own queued work, served before any Board
 *   {'claimed', source:'board'}      one obligation from one Board, claimed and admitted under its epoch
 *   {'claimed', source:'displaced'}  a queued local Task took the slot instead; the Board claim was released
 *   {'capacity', released}           the local claim refused after the Board claim; released, nothing running
 *   {'idle'} / {'outage'}            no Board had eligible work / every Board read failed
 *
 * The order is the policy: capacity before anything, local before shared, and a strict rotation over the
 * joined Boards so sustained load advances all of them.
 */
export function createFairRotator({ boards, worker, ledger } = {}) {
  if (!Array.isArray(boards) || boards.length === 0) throw new TypeError('createFairRotator needs at least one board')
  const names = new Set()
  for (const board of boards) {
    if (typeof board?.boardId !== 'string' || typeof board.readEligible !== 'function' || typeof board.claimTask !== 'function'
      || typeof board.releaseTask !== 'function') throw new TypeError('a board needs boardId, readEligible, claimTask and releaseTask')
    identifier(board.boardId, 'boardId')
    if (names.has(board.boardId)) throw new TypeError('board identifiers must be distinct')
    names.add(board.boardId)
  }
  if (typeof worker?.capacity !== 'function' || typeof worker?.queuedHead !== 'function' || typeof worker?.claim !== 'function'
    || typeof worker?.file !== 'function') {
    throw new TypeError('a worker needs capacity, queuedHead, claim and file')
  }
  if (typeof ledger?.cursor !== 'function' || typeof ledger?.noteTurn !== 'function' || typeof ledger?.recordFiling !== 'function') {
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

  return {
    async step() {
      // 1. Capacity before any read. A full worker has nothing to learn from a Board, and an idle claim is
      //    work held on somebody else's ledger that this worker cannot start.
      const capacity = worker.capacity()
      if (!capacity || !Number.isSafeInteger(capacity.free) || capacity.free <= 0) {
        return { status: 'capacity', free: 0, used: capacity?.used ?? null, limit: capacity?.limit ?? null, boardReads: 0, boardClaims: 0, turns: [] }
      }
      const turns = []

      // 2. The worker's own queue first. Private or owner-filed work is not behind a shared Board's rotation;
      //    an obligation whose Board lead was handed back is not runnable here and waits for a new claim.
      const head = worker.queuedHead()
      if (head !== undefined && ledger.released(head.key) !== true) {
        const claimed = worker.claim()
        if (!claimed) return { status: 'capacity', free: 0, used: capacity.used, limit: capacity.limit, boardReads: 0, boardClaims: 0, turns }
        return { status: 'claimed', source: 'local', localTaskId: claimed.id, executionId: claimed.execution_id, boardReads: 0, boardClaims: 0, turns }
      }

      // 3. One rotation, at most one claim. A Board that is empty, unreachable or refuses is skipped inside this
      //    same step, so the next Board still gets served.
      const start = ledger.cursor(boardIds)
      let unreadable = 0
      for (let offset = 0; offset < boards.length; offset += 1) {
        const board = boards[(start + offset) % boards.length]
        ledger.noteTurn(board.boardId)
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
          && ledger.blocked(localTaskKey({ boardId: board.boardId, boardTaskId: task.boardTaskId })) !== true)
        if (!candidate) {
          ledger.noteOutcome(board.boardId, 'empty')
          turns.push({ boardId: board.boardId, outcome: 'empty' })
          continue
        }
        ledger.noteOutcome(board.boardId, 'eligible')
        turns.push({ boardId: board.boardId, outcome: 'eligible' })

        const boardClaim = await board.claimTask(candidate.boardTaskId)
        if (boardClaim?.ok !== true) {
          ledger.noteOutcome(board.boardId, 'claim-refused')
          turns[turns.length - 1] = { boardId: board.boardId, outcome: 'claim-refused' }
          continue
        }
        const claimedEpoch = boardClaim.claim?.epoch
        const claim = boardClaim.claim
        if (!Number.isSafeInteger(claimedEpoch) || claimedEpoch < 1 || claim === undefined) {
          const ok = await releaseQuietly(board, candidate.boardTaskId, claim)
          ledger.noteOutcome(board.boardId, 'claim-unreadable')
          if (ok) ledger.noteRelease(board.boardId, 'claim-unreadable')
          turns[turns.length - 1] = { boardId: board.boardId, outcome: 'claim-unreadable' }
          continue
        }

        const localKey = localTaskKey({ boardId: board.boardId, boardTaskId: candidate.boardTaskId })
        const key = executionKey({ boardId: board.boardId, boardTaskId: candidate.boardTaskId, claimEpoch: claimedEpoch })
        const row = worker.file({ key: localKey, boardId: board.boardId, boardTaskId: candidate.boardTaskId, epoch: claimedEpoch })
        // Recorded as soon as the obligation has a local Task, before the slot is settled: a released claim still
        // leaves this local row, and the durable filing is what keeps a later epoch from filing a second one.
        ledger.recordFiling({ localKey, boardId: board.boardId, boardTaskId: candidate.boardTaskId, localTaskId: row.id })
        const local = worker.claim()

        // The Board claim must not outlive the slot it was taken for. A local refusal, or a queued row that got
        // there first, hands the lead back to the Board immediately.
        if (!local) {
          const released = await releaseQuietly(board, candidate.boardTaskId, claim)
          ledger.markReleased(localKey)
          ledger.noteOutcome(board.boardId, 'released-no-capacity')
          if (released) ledger.noteRelease(board.boardId, 'released-no-capacity')
          return { status: 'capacity', free: 0, used: capacity.used, limit: capacity.limit, boardReads: turns.length, boardClaims: 1, turns, released: { boardId: board.boardId, boardTaskId: candidate.boardTaskId, ok: released } }
        }
        if (local.id !== row.id) {
          const released = await releaseQuietly(board, candidate.boardTaskId, claim)
          ledger.markReleased(localKey)
          ledger.noteOutcome(board.boardId, 'released-displaced')
          if (released) ledger.noteRelease(board.boardId, 'released-displaced')
          return { status: 'claimed', source: 'displaced', localTaskId: local.id, executionId: local.execution_id, boardReads: turns.length, boardClaims: 1, turns, released: { boardId: board.boardId, boardTaskId: candidate.boardTaskId, ok: released } }
        }

        ledger.recordFiling({ localKey, boardId: board.boardId, boardTaskId: candidate.boardTaskId, localTaskId: local.id, executionKey: key, epoch: claimedEpoch })
        ledger.noteClaim(board.boardId)
        ledger.setCursor(boardIds[(start + offset + 1) % boardIds.length])
        return {
          status: 'claimed', source: 'board', boardId: board.boardId, boardTaskId: candidate.boardTaskId,
          epoch: claimedEpoch, qualifiedKey: key, localTaskId: local.id, executionId: local.execution_id,
          boardReads: turns.length, boardClaims: 1, turns,
        }
      }
      return { status: unreadable === boards.length ? 'outage' : 'idle', boardReads: turns.length, boardClaims: 0, turns }
    },
  }
}
