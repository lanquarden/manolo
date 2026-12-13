import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  attemptKey,
  createFairRotator,
  executionKey,
  obligationKey,
  openFairnessLedger,
} from '../pilots/board/board-fairness.mjs'

// The #99 two-Board fairness policy, proved without a Board, without Pi and without a clock: capacity comes
// before any Board read, the worker's own queue comes before a shared Board, the rotation serves both Boards,
// a Board claim never outlives the slot it was taken for, an attempt is cancelled in the ledger *before* its
// lead is handed back, and an unresolved claim is reported instead of executed or released. Every interleaving
// is decided by the scripted fakes below, so each case is the same on every run.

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
    claimThrows: false,
    onClaim: null,
    tasks: new Map(),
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
      board.onClaim?.(boardTaskId)
      if (board.claimThrows) {
        // A claimed request whose reply was lost: the Board committed, the caller never learns the token.
        if (board.claimThrows === 'after-commit') {
          board.claimed.push(boardTaskId)
          board.tasks.set(boardTaskId, { id: boardTaskId, state: 'claimed', epoch: board.claimed.length })
        }
        throw new Error('claim reply lost')
      }
      if (board.claimRefused) return { ok: false, status: 409 }
      const claim = board.claimsWithoutEpoch ? {} : { epoch: board.claimed.length + 1, token: `token-${board.claimed.length + 1}` }
      board.claimed.push(boardTaskId)
      board.tasks.set(boardTaskId, { id: boardTaskId, state: 'claimed', epoch: claim.epoch })
      return { ok: true, status: 200, claim }
    },
    async releaseTask(boardTaskId, claim) {
      board.releases += 1
      board.trace?.push('release')
      const ok = claim?.token !== undefined
      if (ok) board.tasks.set(boardTaskId, { id: boardTaskId, state: 'ready', epoch: 0 })
      return { ok, status: ok ? 200 : 0 }
    },
    async readTask(boardTaskId) {
      board.reads += 1
      return board.tasks.get(boardTaskId)
    },
  }
  return board
}

function fakeWorker({ free = 2, queued = [], ids = 0 } = {}) {
  const worker = {
    free,
    limit: free,
    used: 0,
    ids,
    rows: new Map(),
    runnable: [],
    claimed: [],
    cancelled: [],
    trace: [],
    claimRefuses: false,
    claimTarget: null,
    capacity() {
      return { free: worker.free, used: worker.used, limit: worker.limit }
    },
    queuedHead() {
      return queued[0]
    },
    claim() {
      if (worker.claimRefuses || worker.free <= 0) {
        worker.trace.push('claim-refused')
        return undefined
      }
      const index = worker.claimTarget === null
        ? worker.runnable.findIndex((row) => row.status === 'queued')
        : worker.runnable.findIndex((row) => row.id === worker.claimTarget)
      if (index === -1) {
        worker.trace.push('claim-refused')
        return undefined
      }
      const row = worker.runnable.splice(index, 1)[0]
      row.status = 'running'
      worker.free -= 1
      worker.used += 1
      worker.claimed.push(row.id)
      worker.trace.push('claim')
      return { id: row.id, execution_id: `exec-${row.id}` }
    },
    file({ key }) {
      worker.trace.push('file')
      const existing = worker.rows.get(key)
      if (existing) return existing
      const row = { id: `local-${(worker.ids += 1)}`, key, status: 'queued' }
      worker.rows.set(key, row)
      worker.runnable.push(row)
      return row
    },
    async abandon(taskId) {
      worker.trace.push('cancel')
      const row = worker.runnable.find((candidate) => candidate.id === taskId)
      if (row === undefined) return { ok: false }
      if (row.status !== 'queued') return { ok: false }
      row.status = 'cancelled'
      worker.cancelled.push(taskId)
      worker.runnable = worker.runnable.filter((candidate) => candidate !== row)
      return { ok: true, status: 'cancelled' }
    },
  }
  for (const entry of queued) worker.runnable.push({ id: entry.id, key: entry.key, status: 'queued' })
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

test('the three keys qualify by Board, attempt and claim epoch, and refuse an ambiguous value', () => {
  const shared = { boardTaskId: '7' }
  assert.notEqual(obligationKey({ boardId: A, ...shared }), obligationKey({ boardId: B, ...shared }))
  assert.match(obligationKey({ boardId: A, ...shared }), /^board-task:pilot-board-a:7$/)
  assert.match(attemptKey({ boardId: A, ...shared, attempt: 2 }), /^board-attempt:pilot-board-a:7:2$/)
  assert.match(executionKey({ boardId: A, ...shared, claimEpoch: 3 }), /^board-exec:pilot-board-a:7:3$/)
  assert.notEqual(attemptKey({ boardId: A, ...shared, attempt: 1 }), attemptKey({ boardId: A, ...shared, attempt: 2 }))
  for (const bad of [{ boardId: 'a:b', boardTaskId: '7' }, { boardId: '', boardTaskId: '7' }, { boardId: A, boardTaskId: ' 7' }, { boardId: A, boardTaskId: 7 }]) {
    assert.throws(() => obligationKey(bad), TypeError)
  }
  for (const badAttempt of [0, -1, 1.5, '1', Number.NaN]) {
    assert.throws(() => attemptKey({ boardId: A, boardTaskId: '7', attempt: badAttempt }), TypeError)
  }
  for (const badEpoch of [0, -1, 1.5, '1', Number.NaN]) {
    assert.throws(() => executionKey({ boardId: A, boardTaskId: '7', claimEpoch: badEpoch }), TypeError)
  }
})

test('a full worker admits nothing, reads no Board and files no local Task', async () => {
  await withLedger(async (ledger) => {
    const boardA = fakeBoard(A, [['1']])
    const boardB = fakeBoard(B, [['1']])
    // Capacity is every live reservation: here a branch reservation has taken the last slot, so no Task may run.
    const worker = fakeWorker({ free: 0 })
    const rotator = createFairRotator({ boards: [boardA, boardB], worker, ledger })
    const outcome = await rotator.step()
    assert.equal(outcome.status, 'capacity')
    assert.equal(outcome.boardReads, 0)
    assert.equal(outcome.boardClaims, 0)
    assert.deepEqual(outcome.turns, [])
    assert.equal(boardA.reads, 0)
    assert.equal(boardA.claims, 0)
    assert.equal(boardB.reads, 0)
    assert.equal(boardB.claims, 0)
    assert.equal(worker.trace.length, 0, 'nothing was filed, claimed or cancelled')
    assert.deepEqual(ledger.filings(), [])
  })
})

test('sustained load advances both Boards in a strict rotation, one claim and one attempt per step', async () => {
  await withLedger(async (ledger) => {
    const boardA = fakeBoard(A, [])
    const boardB = fakeBoard(B, [])
    boardA.eligible = ['1', '2', '3', '4']
    boardB.eligible = ['1', '2', '3', '4']
    const worker = fakeWorker({ free: 3 })
    const rotator = createFairRotator({ boards: [boardA, boardB], worker, ledger })

    const served = []
    for (let step = 0; step < 8; step += 1) {
      // Each admitted obligation is finished between steps, so the slot count is not what stops the next one.
      worker.free = 3
      worker.used = 0
      const outcome = await rotator.step()
      assert.equal(outcome.status, 'claimed', `step ${step}`)
      assert.equal(outcome.source, 'board')
      assert.equal(outcome.boardClaims, 1, 'one claim per step, never a batch of idle claims')
      served.push(outcome.boardId)
      const filing = ledger.filing(outcome.obligation)
      assert.equal(filing.state, 'admitted')
      assert.equal(filing.local_task_id, outcome.localTaskId)
      assert.equal(filing.claimed_epoch, outcome.epoch)
      assert.equal(filing.local_key, attemptKey({ boardId: outcome.boardId, boardTaskId: outcome.boardTaskId, attempt: 1 }))
    }
    assert.deepEqual(served, [A, B, A, B, A, B, A, B])
    assert.equal(worker.rows.size, 8, 'eight obligations, eight distinct attempt keys')
    assert.deepEqual(worker.cancelled, [], 'nothing was abandoned on the happy path')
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

    const outageA = fakeBoard(A, ['outage'])
    const boardB2 = fakeBoard(B, [])
    boardB2.eligible = ['10']
    const rotator2 = createFairRotator({ boards: [outageA, boardB2], worker: fakeWorker({ free: 2 }), ledger })
    const second = await rotator2.step()
    assert.equal(second.status, 'claimed')
    assert.equal(second.boardId, B)
    assert.deepEqual(second.turns.map((turn) => turn.outcome), ['outage', 'eligible'])
    assert.equal(ledger.board(A).outages, 1)
    assert.equal(outageA.claims, 0)

    const deadA = fakeBoard(A, ['outage'])
    const deadB = fakeBoard(B, ['outage'])
    const third = await createFairRotator({ boards: [deadA, deadB], worker: fakeWorker({ free: 2 }), ledger }).step()
    assert.equal(third.status, 'outage')
    assert.equal(third.boardClaims, 0)
  })
})

test('the worker-served local queue comes before a shared Board, and an abandoned attempt is never dispatched', async () => {
  await withLedger(async (ledger) => {
    const boardA = fakeBoard(A, [['1']])
    const worker = fakeWorker({ free: 2, queued: [{ id: 'local-private', executionId: 'exec-private' }] })
    const rotator = createFairRotator({ boards: [boardA], worker, ledger })
    const outcome = await rotator.step()
    assert.equal(outcome.status, 'claimed')
    assert.equal(outcome.source, 'local')
    assert.equal(outcome.localTaskId, 'local-private')
    assert.equal(outcome.boardReads, 0, 'the Board is not even read while local work is queued')
    assert.equal(boardA.claims, 0)
  })

  // An attempt the ledger already cancelled is never served as local work and never dispatched, even though the
  // obligation is claimable again on the Board.
  await withLedger(async (ledger) => {
    const obligation = obligationKey({ boardId: A, boardTaskId: '5' })
    ledger.beginAttempt({ obligation, boardId: A, boardTaskId: '5' })
    ledger.recordAttemptTask({ obligation, localTaskId: 'local-stale' })
    ledger.abandonAttempt(obligation)
    const worker = fakeWorker({ free: 2 })
    worker.runnable.push({ id: 'local-stale', key: attemptKey({ boardId: A, boardTaskId: '5', attempt: 1 }), status: 'cancelled' })
    const board = fakeBoard(A, [])
    board.eligible = ['5']
    const rotator = createFairRotator({ boards: [board], worker, ledger })
    const next = await rotator.step()
    assert.equal(next.status, 'claimed')
    assert.equal(next.source, 'board', 'the cancelled row is not served as local work')
    assert.notEqual(next.localTaskId, 'local-stale')
    assert.equal(worker.claimed.includes('local-stale'), false, 'the cancelled row is never dispatched')
    assert.equal(next.attempt, 2, 'a re-offered obligation is a new attempt')
  })

  // A cancellation that did not take stops admission: the row may still be claimable, so nothing is read, claimed or
  // dispatched until it is really terminal. This is the "safely stop and reconcile" half of the release rule.
  await withLedger(async (ledger) => {
    const obligation = obligationKey({ boardId: A, boardTaskId: '6' })
    ledger.beginAttempt({ obligation, boardId: A, boardTaskId: '6' })
    ledger.recordAttemptTask({ obligation, localTaskId: 'local-unstoppable' })
    ledger.abandonAttempt(obligation)
    ledger.noteAbandonPending({ obligation, boardId: A, boardTaskId: '6', localTaskId: 'local-unstoppable' })
    const worker = fakeWorker({ free: 2 })
    const stuck = { id: 'local-unstoppable', key: 'stuck', status: 'queued' }
    worker.runnable.push(stuck)
    worker.abandon = async () => ({ ok: false })
    const board = fakeBoard(A, [])
    board.eligible = ['6', '7']
    const rotator = createFairRotator({ boards: [board], worker, ledger })
    const blocked = await rotator.step()
    assert.equal(blocked.status, 'blocked')
    assert.deepEqual(blocked.pending, [obligation])
    assert.equal(blocked.boardReads, 0, 'a worker holding an uncancellable row reads no Board')
    assert.equal(blocked.boardClaims, 0)
    assert.equal(board.reads, 0)

    // The reconciliation retries the cancellation; once it takes, admission resumes from the rotation.
    worker.abandon = async (taskId) => {
      stuck.status = 'cancelled'
      worker.runnable = worker.runnable.filter((row) => row.id !== taskId)
      return { ok: true }
    }
    const reconciled = await rotator.reconcile()
    assert.deepEqual(reconciled.abandonPending, [])
    const resumed = await rotator.step()
    assert.equal(resumed.status, 'claimed')
    assert.equal(resumed.boardId, A)
    assert.deepEqual(worker.claimed, [resumed.localTaskId])
  })
})

test('a local capacity refusal cancels the attempt before releasing the lead, so no stale row stays claimable', async () => {
  await withLedger(async (ledger) => {
    const boardA = fakeBoard(A, [['1']])
    const worker = fakeWorker({ free: 1 })
    const rotator = createFairRotator({ boards: [boardA], worker, ledger })
    // The Board grants the claim, then the local ledger refuses the slot (another handle took it first).
    worker.claimRefuses = true
    const outcome = await rotator.step()
    assert.equal(outcome.status, 'released')
    assert.equal(outcome.reason, 'local-capacity')
    assert.equal(outcome.boardClaims, 1)
    assert.equal(outcome.boardReleases, 1)
    assert.equal(outcome.released, true)
    assert.deepEqual(outcome.cancelled, { ok: true, status: 'cancelled' })
    // The order is the fix: the Task is terminal before the lead goes back.
    assert.deepEqual(worker.trace, ['file', 'claim-refused', 'cancel'])
    assert.equal(boardA.claims, 1)
    assert.equal(boardA.releases, 1)
    assert.equal(worker.cancelled.length, 1)
    assert.equal(ledger.filing(outcome.obligation).state, 'abandoned')
    assert.equal(ledger.board(A).releases, 1)

    // A bare `store.claim()` after the release can never return the abandoned row: the fake worker's queue is empty
    // of it, which is what a terminal Task means in the real ledger.
    worker.claimRefuses = false
    assert.equal(worker.claim(), undefined)
    assert.equal(worker.claimed.length, 0, 'no stale dispatch, whatever the Board grants later')

    // The same obligation comes back as a new epoch and a new local Task attempt, not a replay of the cancelled one.
    worker.free = 1
    boardA.eligible = ['1']
    const retry = await rotator.step()
    assert.equal(retry.status, 'claimed')
    assert.equal(retry.source, 'board')
    assert.equal(retry.epoch, 2)
    assert.equal(retry.attempt, 2)
    assert.equal(retry.qualifiedKey, executionKey({ boardId: A, boardTaskId: '1', claimEpoch: 2 }))
    assert.equal(worker.rows.size, 2, 'a second attempt is a second local Task, never the cancelled one')
    assert.notEqual(retry.localTaskId, outcome.localTaskId)
    assert.equal(ledger.filing(outcome.obligation).claimed_epoch, 2)
  })
})

test('a queued row that wins the slot cancels this attempt and reports the displaced Task instead of idling', async () => {
  await withLedger(async (ledger) => {
    const boardA = fakeBoard(A, [['1']])
    const worker = fakeWorker({ free: 2 })
    const rotator = createFairRotator({ boards: [boardA], worker, ledger })
    // Between the capacity check and the local claim, another local obligation becomes claimable and takes the slot.
    const other = { id: 'local-other', key: 'other', status: 'queued' }
    worker.runnable.push(other)
    worker.claimTarget = 'local-other'
    const outcome = await rotator.step()
    assert.equal(outcome.status, 'claimed')
    assert.equal(outcome.source, 'displaced')
    assert.equal(outcome.localTaskId, 'local-other')
    assert.notEqual(outcome.displacedTaskId, 'local-other')
    assert.deepEqual(worker.cancelled, [outcome.displacedTaskId], 'this attempt is cancelled, the running Task is not')
    assert.equal(boardA.releases, 1, 'the lead is handed back because it has no execution on this worker')
    assert.equal(boardA.claims, 1)
    assert.equal(ledger.filing(outcome.obligation).state, 'abandoned')
  })
})

test('an attempt that started in another handle is not adopted: the lead is released without a local Task', async () => {
  await withLedger(async (ledger) => {
    const boardA = fakeBoard(A, [['1']])
    const worker = fakeWorker({ free: 2 })
    const rotator = createFairRotator({ boards: [boardA], worker, ledger })
    boardA.onClaim = () => {
      // A competing handle starts the attempt for this obligation between our eligibility read and our write.
      ledger.beginAttempt({ obligation: obligationKey({ boardId: A, boardTaskId: '1' }), boardId: A, boardTaskId: '1' })
      ledger.recordAttemptTask({ obligation: obligationKey({ boardId: A, boardTaskId: '1' }), localTaskId: 'local-other-handle' })
    }
    const outcome = await rotator.step()
    assert.equal(outcome.status, 'released')
    assert.equal(outcome.reason, 'attempt-in-flight')
    assert.equal(boardA.releases, 1)
    assert.equal(worker.rows.size, 0, 'no second local Task for one attempt')
    assert.equal(ledger.filing(outcome.obligation).local_task_id, 'local-other-handle')
  })
})

test('a claim whose reply was lost is reported, executed nowhere, released nowhere, and reconciled by reading', async () => {
  await withLedger(async (ledger) => {
    // 1. The request never reached the Board: the read afterwards says the task is still ready.
    const boardA = fakeBoard(A, [])
    boardA.eligible = ['1']
    boardA.claimThrows = true
    const worker = fakeWorker({ free: 2 })
    const rotator = createFairRotator({ boards: [boardA], worker, ledger })
    const uncertain = await rotator.step()
    assert.equal(uncertain.status, 'claim-uncertain')
    assert.equal(worker.trace.length, 0, 'no filing, no claim, no cancellation')
    assert.deepEqual(worker.rows.size, 0)
    assert.equal(boardA.releases, 0, 'an unnameable claim is not released')
    assert.equal(ledger.uncertainAll().length, 1)
    assert.equal(ledger.board(A).uncertain, 1)

    boardA.claimThrows = false
    boardA.tasks.set('1', { id: '1', state: 'ready', epoch: 0 })
    const reconciled = await rotator.reconcile()
    assert.deepEqual(reconciled.reconciled.map((entry) => entry.observed), ['ready'])
    assert.equal(ledger.uncertainAll().length, 0)
    assert.equal(ledger.abandonedLeads().length, 0)
    // The task was never claimed, so the next step claims it exactly once, as attempt 1.
    const claimed = await rotator.step()
    assert.equal(claimed.status, 'claimed')
    assert.equal(claimed.attempt, 1)
    assert.equal(boardA.claims, 2, 'one thrown claim and one real one, and only the real one filed a Task')
  })

  await withLedger(async (ledger) => {
    // 2. The request *did* commit and the reply was lost: the Board holds a lead this pod cannot name.
    const boardA = fakeBoard(A, [])
    boardA.eligible = ['1']
    boardA.claimThrows = 'after-commit'
    const worker = fakeWorker({ free: 2 })
    const rotator = createFairRotator({ boards: [boardA], worker, ledger })
    const uncertain = await rotator.step()
    assert.equal(uncertain.status, 'claim-uncertain')
    assert.equal(boardA.releases, 0)
    assert.equal(worker.rows.size, 0, 'a claim we cannot name never becomes a local execution')
    assert.equal(worker.claimed.length, 0)

    const reconciled = await rotator.reconcile()
    assert.deepEqual(reconciled.reconciled.map((entry) => entry.observed), ['claimed'])
    assert.equal(ledger.uncertainAll().length, 0)
    const leads = ledger.abandonedLeads()
    assert.equal(leads.length, 1)
    assert.equal(leads[0].claim_epoch, 1)
    assert.equal(leads[0].observed, 'claimed')
    assert.equal(boardA.releases, 0, 'reconciliation reports the lead; it does not pretend to release it')

    // An unreadable Board leaves the entry in place: an unanswered read is not evidence that nothing was claimed.
    boardA.readTask = async () => {
      throw new Error('unreachable')
    }
    ledger.noteUncertain({ obligation: obligationKey({ boardId: A, boardTaskId: '2' }), boardId: A, boardTaskId: '2' })
    const unread = await rotator.reconcile()
    assert.deepEqual(unread.reconciled.map((entry) => entry.observed), ['unreadable'])
    assert.equal(ledger.uncertainAll().length, 1, 'an unanswered read leaves the claim unresolved')
  })
})

test('the cursor, the counters, the attempts, the unresolved claim and the abandoned lead survive a reopen', async () => {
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
    first.noteUncertain({ obligation: obligationKey({ boardId: B, boardTaskId: '9' }), boardId: B, boardTaskId: '9' })
    const before = first.snapshot([A, B])
    first.close()

    const reopened = openFairnessLedger(file)
    try {
      const after = reopened.snapshot([A, B])
      assert.deepEqual(after, before)
      assert.equal(after.cursor, 1, 'B is next, as it was before the restart')
      assert.equal(after.filings.length, 1)
      assert.equal(after.uncertain.length, 1)
      // A is not claimed a second time for the same obligation; the rotation starts at B.
      const worker2 = fakeWorker({ free: 2 })
      const rotator2 = createFairRotator({ boards: [boardA, boardB], worker: worker2, ledger: reopened })
      const resumed = await rotator2.step()
      assert.equal(resumed.boardId, B)
      assert.equal(reopened.board(A).claims, 1)
      assert.equal(reopened.board(B).claims, 1)
    } finally {
      reopened.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a Board whose claim keeps failing is skipped per obligation and the rotation still serves the other one', async () => {
  await withLedger(async (ledger) => {
    // The worst case: the claim throws and the read afterwards says the task is still ready, so the failure repeats on
    // every turn and no durable state can settle it. A's task is never claimable-for-us, but B must still advance.
    const boardA = fakeBoard(A, [])
    const boardB = fakeBoard(B, [])
    boardA.eligible = ['1']
    boardB.eligible = ['1', '2', '3']
    boardA.claimThrows = true
    const worker = fakeWorker({ free: 2 })
    const rotator = createFairRotator({ boards: [boardA, boardB], worker, ledger })

    const served = []
    for (let step = 0; step < 3; step += 1) {
      worker.free = 2
      worker.used = 0
      const outcome = await rotator.step()
      // The lost reply on A does not end the step: A is passed over inside it and B is claimed in the same turn.
      assert.equal(outcome.status, 'claimed', `step ${step}`)
      assert.equal(outcome.boardId, B)
      assert.deepEqual(outcome.turns.map((turn) => `${turn.boardId}:${turn.outcome}`), [`${A}:claim-uncertain`, `${B}:eligible`])
      served.push(outcome.boardId)
      assert.equal(ledger.board(A).uncertain, step + 1, 'the repeated failure is counted, not hidden')
    }
    assert.deepEqual(served, [B, B, B], 'A failing three times costs B nothing')
    assert.equal(boardA.claims, 3, 'A is asked once per turn, never in a retry loop')
    assert.equal(boardA.claimed.length, 0)
    assert.equal(boardB.claimed.length, 3)
    assert.equal(ledger.board(A).claims, 0)
    assert.equal(ledger.board(B).claims, 3)
    assert.equal(ledger.uncertainAll().length, 1, 'one unresolved obligation, not one per failed turn')

    // A answers again: the rotation comes back to it and the task is claimed at its first local attempt.
    boardA.claimThrows = false
    boardA.tasks.set('1', { id: '1', state: 'ready', epoch: 0 })
    worker.free = 2
    worker.used = 0
    const recovered = await rotator.step()
    assert.equal(recovered.status, 'claimed')
    assert.equal(recovered.boardId, A)
    assert.equal(recovered.attempt, 1)
    assert.equal(ledger.uncertainAll().length, 0)
  })
})

test('an unresolved claim it cannot read back is skipped per obligation, so the same lost reply is not re-asked', async () => {
  await withLedger(async (ledger) => {
    const boardA = fakeBoard(A, [])
    boardA.eligible = ['1']
    boardA.claimThrows = true
    // The read that would resolve the claim is unanswered too, so the entry stays unresolved for the next turn.
    boardA.readTask = async () => {
      throw new Error('unreachable')
    }
    const worker = fakeWorker({ free: 2 })
    const rotator = createFairRotator({ boards: [boardA], worker, ledger })
    const first = await rotator.step()
    assert.equal(first.status, 'claim-uncertain')
    assert.equal(boardA.claims, 1)

    const second = await rotator.step()
    assert.equal(second.status, 'claim-uncertain', 'the open question is reported, not retried')
    assert.equal(second.boardClaims, 0, 'no claim request for an obligation whose claim is still unknown')
    assert.equal(second.unresolved, true)
    assert.deepEqual(second.turns.map((turn) => turn.outcome), ['claim-uncertain'])
    assert.equal(boardA.claims, 1, 'the Board is not asked the same question twice')
    assert.equal(ledger.uncertainAll().length, 1)
    assert.equal(worker.rows.size, 0, 'an unanswered claim never becomes a local execution')
  })
})

test('a failed or throwing cancellation keeps the lead: nothing is released until the local fence is closed', async () => {
  // 1. The capacity path: the Board grants the lead, the local slot is gone, and the ledger will not cancel the row.
  await withLedger(async (ledger) => {
    const boardA = fakeBoard(A, [['1']])
    const worker = fakeWorker({ free: 1 })
    const order = []
    worker.trace = order
    boardA.trace = order
    const realAbandon = worker.abandon
    const rotator = createFairRotator({ boards: [boardA], worker, ledger })
    worker.claimRefuses = true
    worker.abandon = async (taskId) => {
      order.push(`cancel:${taskId}`)
      return { ok: false, status: 'refused' }
    }
    const failed = await rotator.step()
    assert.equal(failed.status, 'abandon-failed')
    assert.equal(failed.released, false)
    assert.equal(failed.boardReleases, 0, 'a failed cancellation releases nothing')
    assert.equal(boardA.releases, 0)
    assert.equal(ledger.board(A).releases, 0)
    assert.equal(order.includes('release'), false, 'the lead was never handed back')
    assert.equal((await boardA.readTask(failed.boardTaskId)).state, 'claimed', 'the Board still holds this pod\'s lead')
    const pending = ledger.abandonPending()
    assert.equal(pending.length, 1)
    assert.equal(pending[0].claim_epoch, 1, 'the pending handback names the epoch it owes back')
    assert.equal(pending[0].reason, 'local-capacity')

    // Admission stops while the fence is open, and the row it could not stop is never dispatched.
    const blocked = await rotator.step()
    assert.equal(blocked.status, 'blocked')
    assert.equal(blocked.boardReads, 0)
    assert.equal(boardA.claims, 1)
    assert.equal(worker.claimed.length, 0)

    // A cancellation that throws is not a stopped Task either.
    order.length = 0
    worker.abandon = async (taskId) => {
      order.push(`cancel:${taskId}`)
      throw new Error('ledger refused the write')
    }
    const threw = await rotator.reconcile()
    assert.deepEqual(threw.abandonPending, [failed.obligation], 'a throwing cancellation keeps the pending record')
    assert.equal(boardA.releases, 0)
    assert.equal(order.includes('release'), false)

    // The fence closes on a later turn: cancel first, then - and only then - the Board release.
    order.length = 0
    worker.abandon = realAbandon
    const reconciled = await rotator.reconcile()
    assert.deepEqual(reconciled.abandonPending, [])
    assert.deepEqual(order, ['cancel', 'release'], 'the local Task is terminal before the lead goes back')
    assert.equal(boardA.releases, 1)
    assert.equal(ledger.board(A).releases, 1)
    assert.equal((await boardA.readTask(failed.boardTaskId)).state, 'ready')
    assert.equal(worker.cancelled.includes('local-1'), true)

    // The released obligation comes back as a new epoch and a new attempt.
    worker.claimRefuses = false
    worker.free = 1
    boardA.eligible = ['1']
    const retried = await rotator.step()
    assert.equal(retried.status, 'claimed')
    assert.equal(retried.epoch, 2)
    assert.equal(retried.attempt, 2)
    assert.notEqual(retried.localTaskId, failed.localTaskId)
  })

  // 2. The displacement path: a queued row wins the slot, and the attempt cannot be cancelled either.
  await withLedger(async (ledger) => {
    const boardA = fakeBoard(A, [['1']])
    const worker = fakeWorker({ free: 2 })
    const realAbandon = worker.abandon
    const rotator = createFairRotator({ boards: [boardA], worker, ledger })
    worker.runnable.push({ id: 'local-winner', key: 'winner', status: 'queued' })
    worker.claimTarget = 'local-winner'
    worker.abandon = async () => ({ ok: false, status: 'refused' })
    const failed = await rotator.step()
    assert.equal(failed.status, 'abandon-failed')
    assert.equal(failed.boardReleases, 0, 'a failed cancellation releases nothing')
    assert.equal(boardA.releases, 0)
    assert.equal((await boardA.readTask(failed.boardTaskId)).state, 'claimed')
    assert.equal(ledger.abandonPending().length, 1)
    assert.equal(ledger.abandonPending()[0].reason, 'displaced')
    assert.equal(worker.claimed.includes('local-winner'), true, 'the Task that won the slot is reported, not cancelled')

    worker.abandon = realAbandon
    const reconciled = await rotator.reconcile()
    assert.deepEqual(reconciled.abandonPending, [])
    assert.equal(boardA.releases, 1, 'the handback completes once the local fence is closed')
    assert.equal((await boardA.readTask(failed.boardTaskId)).state, 'ready')
    assert.deepEqual(worker.cancelled, [failed.localTaskId], 'only this attempt was cancelled')
  })

  // 3. A release whose reply was lost is reported as an unresolved lead and is never counted as a release.
  await withLedger(async (ledger) => {
    const boardA = fakeBoard(A, [['1']])
    boardA.releaseTask = async () => {
      throw new Error('release reply lost')
    }
    const worker = fakeWorker({ free: 1 })
    const rotator = createFairRotator({ boards: [boardA], worker, ledger })
    worker.claimRefuses = true
    const unknown = await rotator.step()
    assert.equal(unknown.status, 'release-unknown')
    assert.equal(unknown.released, false)
    assert.equal(unknown.boardReleases, 0, 'an unconfirmed release is not a release')
    assert.equal(ledger.board(A).releases, 0)
    assert.equal(ledger.board(A).last_outcome, 'release-uncertain')
    assert.equal(ledger.abandonPending().length, 0, 'the local fence was closed')
    assert.deepEqual(worker.cancelled, ['local-1'], 'the local Task really is terminal')
    const leads = ledger.abandonedLeads()
    assert.equal(leads.length, 1)
    assert.equal(leads[0].claim_epoch, 1)
    assert.equal(leads[0].observed, 'release-unknown')
  })
})

test('a lost release reply closes the pending handback without a second release, a replay or a stall', async () => {
  await withLedger(async (ledger) => {
    const boardA = fakeBoard(A, [['1']])
    const boardB = fakeBoard(B, [])
    boardA.eligible = []
    boardB.eligible = ['9']
    const worker = fakeWorker({ free: 1 })
    const realAbandon = worker.abandon
    const rotator = createFairRotator({ boards: [boardA, boardB], worker, ledger })

    // 1. The slot is gone and the ledger refuses to cancel: the lead is kept and nothing is released.
    worker.claimRefuses = true
    worker.abandon = async () => ({ ok: false, status: 'refused' })
    const failed = await rotator.step()
    assert.equal(failed.status, 'abandon-failed')
    assert.equal(boardA.releases, 0)
    const pending = ledger.abandonPending()
    assert.equal(pending.length, 1)
    assert.equal(pending[0].claim_epoch, 1)
    // The snapshot is evidence a caller prints: the claim token it would need is not in it.
    assert.equal(JSON.stringify(ledger.snapshot([A, B])).includes('token-1'), false, 'no claim token in the snapshot')

    // 2. The cancellation finally takes, then the release commits and its reply is lost on the way back. The local
    //    fence is closed and the lead is recorded as unresolved, so the pending record must go with it - otherwise
    //    every later turn retries a release the Board has already committed and admits nothing.
    worker.abandon = realAbandon
    let releaseAttempts = 0
    boardA.releaseTask = async () => {
      releaseAttempts += 1
      boardA.tasks.set('1', { id: '1', state: 'ready', epoch: 0 })
      throw new Error('release reply lost')
    }
    const reconciled = await rotator.reconcile()
    assert.deepEqual(reconciled.abandonPending, [], 'a closed local fence clears the pending handback')
    assert.equal(releaseAttempts, 1)
    assert.equal(ledger.board(A).releases, 0, 'an unconfirmed release is never counted')
    assert.equal(boardA.releases, 0)
    const leads = ledger.abandonedLeads()
    assert.equal(leads.length, 1, 'the lead is retained for reporting')
    assert.equal(leads[0].observed, 'release-unknown')
    assert.equal(leads[0].claim_epoch, 1, 'the former epoch is reported, never replayed')
    assert.deepEqual(worker.cancelled, [failed.localTaskId], 'the local Task is terminal')
    assert.deepEqual(worker.claimed, [], 'nothing was executed')
    assert.equal(ledger.filing(failed.obligation).state, 'abandoned')

    // 3. No stall and no repeated release: the next turn is not blocked, and the other Board advances.
    worker.claimRefuses = false
    const next = await rotator.step()
    assert.equal(next.status, 'claimed')
    assert.equal(next.boardId, B)
    assert.equal(releaseAttempts, 1, 'the lost release is never sent again')
    assert.equal(ledger.abandonPending().length, 0)

    // 4. The obligation comes back as a new epoch and a new attempt, never the abandoned one.
    worker.free = 1
    worker.used = 0
    boardA.eligible = ['1']
    const again = await rotator.step()
    assert.equal(again.status, 'claimed')
    assert.equal(again.boardId, A)
    assert.equal(again.epoch, 2)
    assert.equal(again.attempt, 2)
    assert.notEqual(again.localTaskId, failed.localTaskId)
    assert.equal(ledger.filing(failed.obligation).claimed_epoch, 2)
  })
})

test('the rotator refuses a shape it cannot reason about', () => {
  assert.throws(() => createFairRotator({ boards: [], worker: fakeWorker(), ledger: {} }), TypeError)
  assert.throws(() => createFairRotator({ boards: [fakeBoard(A), fakeBoard(A)], worker: fakeWorker(), ledger: {} }), TypeError)
  assert.throws(() => createFairRotator({ boards: [{ boardId: 'a:b', readEligible() {}, claimTask() {}, releaseTask() {}, readTask() {} }], worker: fakeWorker(), ledger: {} }), TypeError)
  assert.throws(() => createFairRotator({ boards: [{ boardId: A, readEligible() {}, claimTask() {}, releaseTask() {} }], worker: fakeWorker(), ledger: {} }), TypeError)
  assert.throws(() => createFairRotator({ boards: [fakeBoard(A)], worker: {}, ledger: {} }), TypeError)
  assert.throws(() => createFairRotator({ boards: [fakeBoard(A)], worker: { capacity() {}, queuedHead() {}, claim() {}, file() {} }, ledger: {} }), TypeError)
  assert.throws(() => createFairRotator({ boards: [fakeBoard(A)], worker: fakeWorker(), ledger: {} }), TypeError)
})
