import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  createFairRotator,
  executionKey,
  localTaskKey,
  openFairnessLedger,
} from '../pilots/board/board-fairness.mjs'

// The #99 two-Board fairness policy, proved without a Board, without Pi and without a clock: capacity comes
// before any Board read, the worker's own queue comes before a shared Board, the rotation serves both Boards,
// and a Board claim never outlives the slot it was taken for. Every interleaving is decided by the scripted
// fakes below, so each case is the same on every run.

const A = 'pilot-board-a'
const B = 'pilot-board-b'

function fakeBoard(boardId, script = []) {
  const board = {
    boardId,
    reads: 0,
    claims: 0,
    releases: 0,
    claimed: [],
    eligible: [],
    claimRefused: false,
    claimsWithoutEpoch: false,
    async readEligible() {
      board.reads += 1
      const step = script.shift()
      if (step === 'outage') throw new Error('board unreachable')
      if (step === 'unreadable') return undefined
      if (Array.isArray(step)) return step.map((boardTaskId) => ({ boardTaskId }))
      return board.eligible.map((boardTaskId) => ({ boardTaskId }))
    },
    async claimTask(boardTaskId) {
      board.claims += 1
      if (board.claimRefused) return { ok: false, status: 409 }
      const claim = board.claimsWithoutEpoch ? {} : { epoch: board.claimed.length + 1, token: `token-${board.claimed.length + 1}` }
      board.claimed.push(boardTaskId)
      return { ok: true, status: 200, claim }
    },
    async releaseTask(boardTaskId, claim) {
      board.releases += 1
      return { ok: claim?.token !== undefined, status: 200 }
    },
  }
  return board
}

function fakeWorker({ free = 2, queued = [], fileId } = {}) {
  const worker = {
    free,
    limit: free,
    used: 0,
    rows: new Map(),
    claimed: [],
    filed: [],
    files: 0,
    claimRefuses: false,
    capacity() {
      return { free: worker.free, used: worker.used, limit: worker.limit }
    },
    queuedHead() {
      return queued[0]
    },
    claim() {
      if (worker.claimRefuses || worker.free <= 0) return undefined
      const next = queued.shift() ?? worker.filed.shift()
      if (next === undefined) return undefined
      worker.free -= 1
      worker.used += 1
      worker.claimed.push(next.id)
      return { id: next.id, execution_id: next.executionId ?? `exec-${next.id}` }
    },
    file({ key }) {
      worker.files += 1
      const existing = worker.rows.get(key)
      if (existing) return existing
      const row = { id: fileId ?? `local-${worker.rows.size + 1}`, key }
      worker.rows.set(key, row)
      worker.filed.push(row)
      return row
    },
  }
  return worker
}

async function withLedger(body) {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-board-fairness-test-'))
  const ledger = openFairnessLedger(join(dir, 'fairness.sqlite'))
  try {
    return await body(ledger, dir)
  } finally {
    ledger.close()
    await rm(dir, { recursive: true, force: true })
  }
}

test('a qualified key names its Board, so the same task id on two Boards is never one obligation', () => {
  const shared = { boardTaskId: '7' }
  assert.notEqual(localTaskKey({ boardId: A, ...shared }), localTaskKey({ boardId: B, ...shared }))
  assert.notEqual(executionKey({ boardId: A, ...shared, claimEpoch: 1 }), executionKey({ boardId: B, ...shared, claimEpoch: 1 }))
  // A released claim comes back as a new epoch of the same obligation: the execution identity moves, the local one does not.
  assert.equal(localTaskKey({ boardId: A, ...shared }), localTaskKey({ boardId: A, ...shared }))
  assert.notEqual(executionKey({ boardId: A, ...shared, claimEpoch: 1 }), executionKey({ boardId: A, ...shared, claimEpoch: 2 }))
  assert.match(localTaskKey({ boardId: A, ...shared }), /^board-task:pilot-board-a:7$/)
  assert.match(executionKey({ boardId: A, ...shared, claimEpoch: 3 }), /^board-exec:pilot-board-a:7:3$/)
  // A value that would make the key ambiguous, or an epoch that is not a claim, is refused rather than encoded.
  for (const bad of [{ boardId: 'a:b', boardTaskId: '7' }, { boardId: '', boardTaskId: '7' }, { boardId: A, boardTaskId: ' 7' }, { boardId: A, boardTaskId: 7 }]) {
    assert.throws(() => localTaskKey(bad), TypeError)
  }
  for (const badEpoch of [0, -1, 1.5, '1', Number.NaN]) {
    assert.throws(() => executionKey({ boardId: A, boardTaskId: '7', claimEpoch: badEpoch }), TypeError)
  }
})

test('a full worker admits nothing and reads no Board at all', async () => {
  await withLedger(async (ledger) => {
    const boardA = fakeBoard(A, [['1']])
    const boardB = fakeBoard(B, [['1']])
    const worker = fakeWorker({ free: 0 })
    const rotator = createFairRotator({ boards: [boardA, boardB], worker, ledger })
    const outcome = await rotator.step()
    assert.equal(outcome.status, 'capacity')
    assert.equal(outcome.boardReads, 0)
    assert.equal(outcome.boardClaims, 0)
    // The invariant, stated as the counters a Board would have seen: no idle claim while capacity is full,
    // even though both Boards have eligible work waiting.
    assert.equal(boardA.reads, 0)
    assert.equal(boardA.claims, 0)
    assert.equal(boardB.reads, 0)
    assert.equal(boardB.claims, 0)
    assert.equal(worker.files, 0)
    assert.equal(worker.claimed.length, 0)
    assert.deepEqual(outcome.turns, [])
  })
})

test('sustained load advances both Boards in a strict rotation, one claim per step', async () => {
  await withLedger(async (ledger) => {
    const boardA = fakeBoard(A, [])
    const boardB = fakeBoard(B, [])
    boardA.eligible = ['1', '2', '3', '4']
    boardB.eligible = ['1', '2', '3', '4']
    const worker = fakeWorker({ free: 3 })
    const rotator = createFairRotator({ boards: [boardA, boardB], worker, ledger })

    const served = []
    for (let step = 0; step < 8; step += 1) {
      // A claimed obligation is finished between steps, so the slot count is the only limit, not the queue.
      worker.free = 3
      worker.used = 0
      const outcome = await rotator.step()
      assert.equal(outcome.status, 'claimed', `step ${step}`)
      assert.equal(outcome.source, 'board')
      assert.equal(outcome.boardClaims, 1, 'one claim per step, never a batch of idle claims')
      served.push(outcome.boardId)
      assert.equal(ledger.filed(outcome.qualifiedKey === undefined ? '' : localTaskKey({ boardId: outcome.boardId, boardTaskId: outcome.boardTaskId })).local_task_id, outcome.localTaskId)
    }
    // Strict alternation: neither Board waits behind the other for a turn, and every obligation is served once.
    assert.deepEqual(served, [A, B, A, B, A, B, A, B])
    assert.equal(new Set(worker.rows.keys()).size, 8, 'eight obligations, eight distinct local keys')
    assert.equal(boardA.claimed.length, 4)
    assert.equal(boardB.claimed.length, 4)
    assert.equal(ledger.board(A).claims, 4)
    assert.equal(ledger.board(B).claims, 4)
    assert.equal(ledger.board(A).releases + ledger.board(B).releases, 0)
  })
})

test('one Board with nothing eligible does not cost the other its turn, and an outage is skipped in the same step', async () => {
  await withLedger(async (ledger) => {
    const boardA = fakeBoard(A, [])
    const boardB = fakeBoard(B, [])
    boardA.eligible = []
    boardB.eligible = ['9']
    const worker = fakeWorker({ free: 2 })
    const rotator = createFairRotator({ boards: [boardA, boardB], worker, ledger })
    const first = await rotator.step()
    assert.equal(first.boardId, B)
    assert.deepEqual(first.turns.map((turn) => turn.outcome), ['empty', 'eligible'])
    assert.equal(boardA.claims, 0)

    // Now A is unreachable and B has the next obligation: the step still serves B, and A's outage is recorded
    // rather than thrown at the caller.
    const outageA = fakeBoard(A, ['outage'])
    const boardB2 = fakeBoard(B, [])
    boardB2.eligible = ['10']
    const worker2 = fakeWorker({ free: 2 })
    const rotator2 = createFairRotator({ boards: [outageA, boardB2], worker: worker2, ledger })
    const second = await rotator2.step()
    assert.equal(second.status, 'claimed')
    assert.equal(second.boardId, B)
    assert.deepEqual(second.turns.map((turn) => turn.outcome), ['outage', 'eligible'])
    assert.equal(ledger.board(A).outages, 1)
    assert.equal(outageA.claims, 0)

    // Both Boards unreachable is reported as an outage, not as "nothing to do".
    const deadA = fakeBoard(A, ['outage'])
    const deadB = fakeBoard(B, ['outage'])
    const rotator3 = createFairRotator({ boards: [deadA, deadB], worker: fakeWorker({ free: 2 }), ledger })
    const third = await rotator3.step()
    assert.equal(third.status, 'outage')
    assert.equal(third.boardClaims, 0)
  })
})

test('the worker-served local queue comes before a shared Board, so private work is not starved by rotation', async () => {
  await withLedger(async (ledger) => {
    const boardA = fakeBoard(A, [['1']])
    // A private Task is already queued on the worker while the Board also has eligible work.
    const worker = fakeWorker({ free: 2, queued: [{ id: 'local-private', executionId: 'exec-private', key: 'private-obligation' }], fileId: 'unused' })
    worker.rows.set('private-obligation', { id: 'local-private', key: 'private-obligation' })
    const rotator = createFairRotator({ boards: [boardA], worker, ledger })
    const outcome = await rotator.step()
    assert.equal(outcome.status, 'claimed')
    assert.equal(outcome.source, 'local')
    assert.equal(outcome.localTaskId, 'local-private')
    assert.equal(outcome.boardReads, 0, 'the Board is not even read while local work is queued')
    assert.equal(boardA.claims, 0)
  })
})

test('a local capacity refusal after the Board claim hands the lead back exactly once', async () => {
  await withLedger(async (ledger) => {
    const boardA = fakeBoard(A, [['1']])
    const worker = fakeWorker({ free: 1 })
    const rotator = createFairRotator({ boards: [boardA], worker, ledger })
    // The Board grants the claim, then the local ledger refuses the slot (another handle took it first).
    worker.claimRefuses = true
    const outcome = await rotator.step()
    assert.equal(outcome.status, 'capacity')
    assert.equal(outcome.boardClaims, 1)
    assert.deepEqual(outcome.released, { boardId: A, boardTaskId: '1', ok: true })
    assert.equal(boardA.claims, 1)
    assert.equal(boardA.releases, 1, 'one claim, one release - no idle Board claim is left behind')
    const localKey = localTaskKey({ boardId: A, boardTaskId: '1' })
    assert.equal(worker.rows.size, 1, 'the local row is filed and stays queued for the next step, not duplicated')
    assert.equal(ledger.filed(localKey).local_key, localKey)
    assert.equal(ledger.released(localKey), true, 'a handed-back lead is marked, so the row is not runnable locally')
    assert.equal(ledger.board(A).releases, 1)
    assert.equal(worker.claimed.length, 0)

    // The released obligation is offered to the Board again - and the same Board task at a new epoch files the
    // same local key, so one obligation is one Task however many leads it took.
    worker.claimRefuses = false
    boardA.eligible = ['1']
    const retry = await rotator.step()
    assert.equal(retry.status, 'claimed')
    assert.equal(retry.source, 'board')
    assert.equal(retry.epoch, 2)
    assert.equal(retry.qualifiedKey, executionKey({ boardId: A, boardTaskId: '1', claimEpoch: 2 }))
    assert.equal(worker.rows.size, 1, 'the retry reuses the one local Task')
    assert.equal(ledger.released(localKey), false, 'the new lead makes the obligation runnable again')
  })
})

test('a queued row that wins the slot displaces the Board claim instead of idling on it', async () => {
  await withLedger(async (ledger) => {
    const boardA = fakeBoard(A, [['1']])
    const worker = fakeWorker({ free: 2 })
    const rotator = createFairRotator({ boards: [boardA], worker, ledger })
    // Between the capacity check and the local claim, another local obligation becomes claimable.
    const queued = { id: 'local-other', key: 'other' }
    const originalFile = worker.file
    worker.file = (args) => {
      const row = originalFile(args)
      worker.filed.unshift(queued)
      return row
    }
    const outcome = await rotator.step()
    assert.equal(outcome.status, 'claimed')
    assert.equal(outcome.source, 'displaced')
    assert.equal(outcome.localTaskId, 'local-other')
    assert.equal(boardA.releases, 1, 'the Board claim is released because it has no execution on this worker')
    assert.equal(boardA.claims, 1)
    assert.equal(ledger.released(localTaskKey({ boardId: A, boardTaskId: '1' })), true)
  })
})

test('an obligation already filed is not claimed again, and an unreadable claim is released', async () => {
  await withLedger(async (ledger) => {
    const boardA = fakeBoard(A, [['7']])
    const boardB = fakeBoard(B, [['7']])
    const worker = fakeWorker({ free: 2, fileId: 'local-seven' })
    const rotator = createFairRotator({ boards: [boardA, boardB], worker, ledger })
    assert.equal((await rotator.step()).boardId, A)
    assert.equal(worker.rows.size, 1)
    // Each step finishes its obligation first, so the slot count is not what stops the next one.
    worker.free = 2
    assert.equal((await rotator.step()).boardId, B)
    assert.equal(worker.rows.size, 2)
    // Both are known now: a third step has nothing new to claim on either Board.
    worker.free = 2
    const idle = await rotator.step()
    assert.equal(idle.status, 'idle')
    assert.equal(boardA.claims, 1)
    assert.equal(boardB.claims, 1)

    // A Board that answers a claim without a readable epoch is refused and released, never adopted.
    const oddBoard = fakeBoard(A, [['8']])
    oddBoard.claimsWithoutEpoch = true
    const rotator2 = createFairRotator({ boards: [oddBoard], worker: fakeWorker({ free: 2 }), ledger })
    const refused = await rotator2.step()
    assert.equal(refused.status, 'idle')
    assert.deepEqual(refused.turns.map((turn) => turn.outcome), ['claim-unreadable'])
    assert.equal(oddBoard.releases, 1)
  })
})

test('the cursor and the counters survive a reopen, so a restart resumes the rotation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-board-fairness-reopen-'))
  const file = join(dir, 'fairness.sqlite')
  try {
    const first = openFairnessLedger(file)
    const boardA = fakeBoard(A, [])
    const boardB = fakeBoard(B, [])
    boardA.eligible = ['1', '2']
    boardB.eligible = ['1', '2']
    const worker = fakeWorker({ free: 2 })
    const rotator = createFairRotator({ boards: [boardA, boardB], worker, ledger: first })
    assert.equal((await rotator.step()).boardId, A)
    const before = first.snapshot([A, B])
    first.close()

    const reopened = openFairnessLedger(file)
    try {
      const after = reopened.snapshot([A, B])
      assert.deepEqual(after, before)
      assert.equal(after.cursor, 1, 'B is next, as it was before the restart')
      assert.equal(after.filings.length, 1)
      // A new handle on the same Board task knows it is already filed; the rotation starts at B and claims B's.
      const worker2 = fakeWorker({ free: 2 })
      for (const filing of after.filings) worker2.rows.set(filing.local_key, { id: filing.local_task_id, key: filing.local_key })
      const rotator2 = createFairRotator({ boards: [boardA, boardB], worker: worker2, ledger: reopened })
      const resumed = await rotator2.step()
      assert.equal(resumed.boardId, B)
      assert.equal(reopened.board(A).claims, 1, 'A is not claimed a second time for the same obligation')
      assert.equal(reopened.board(B).claims, 1)
    } finally {
      reopened.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('the rotator refuses a shape it cannot reason about', () => {
  assert.throws(() => createFairRotator({ boards: [], worker: fakeWorker(), ledger: {} }), TypeError)
  assert.throws(() => createFairRotator({ boards: [fakeBoard(A), fakeBoard(A)], worker: fakeWorker(), ledger: {} }), TypeError)
  assert.throws(() => createFairRotator({ boards: [{ boardId: 'a:b', readEligible() {}, claimTask() {}, releaseTask() {} }], worker: fakeWorker(), ledger: {} }), TypeError)
  assert.throws(() => createFairRotator({ boards: [fakeBoard(A)], worker: {}, ledger: {} }), TypeError)
  assert.throws(() => createFairRotator({ boards: [fakeBoard(A)], worker: fakeWorker(), ledger: {} }), TypeError)
  assert.throws(() => createFairRotator({ boards: [fakeBoard(A)], worker: fakeWorker(), ledger: {} }), TypeError)
})
