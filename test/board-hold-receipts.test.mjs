import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  HOLD_KIND,
  HOLD_OPERATOR_ACTIONS,
  HOLD_REASONS,
  HOLD_STATES,
  admitAfterRelease,
  holdCommitment,
  holdReasonFor,
  holdReleaseOperationIdentity,
  openHoldReceipts,
  operatorChoicesFor,
  reconcileHoldRelease,
} from '../pilots/board/hold-receipts.mjs'

const BOARD = 'pilot-board:test-hold'
const BOARD_TASK = 'board-task-1'
const TASK = 'task-1'
const EXEC = 'exec-1'
const HOLD_EPOCH = 1
const BOARD_EPOCH = 1
const FAILURE_CLASS = 'provider_refusal'
const RELEASE_ACTOR = 'ada'
const RELEASE_REASON = 'owner-released-after-review'
const RECONCILER = 'pilot:user:ada'

const releaseRecord = (overrides = {}) => ({
  taskId: TASK,
  executionId: EXEC,
  holdEpoch: HOLD_EPOCH,
  failureClass: FAILURE_CLASS,
  releaseActor: RELEASE_ACTOR,
  releaseReason: RELEASE_REASON,
  ...overrides,
})

const boardTask = (overrides = {}) => ({
  id: BOARD_TASK,
  epoch: BOARD_EPOCH,
  blocked: { kind: HOLD_KIND, reason: holdReasonFor(TASK, EXEC, FAILURE_CLASS) },
  ...overrides,
})

const unblockEvent = (overrides = {}) => ({
  type: 'task.unblocked',
  payload: { id: BOARD_TASK, by: { actor: RECONCILER } },
  message: { task: { epoch: BOARD_EPOCH } },
  createdAt: '2099-01-01T00:00:00.000Z',
  ...overrides,
})

const attempts = (receipts, operationId) => receipts.attempts(operationId).map((entry) => `${entry.kind}:${entry.outcome}`)

async function store(t) {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-hold-test-'))
  const file = join(dir, 'holds.sqlite')
  const receipts = openHoldReceipts(file)
  t.after(async () => {
    receipts.close()
    await rm(dir, { recursive: true, force: true })
  })
  const prepared = receipts.prepare({
    board: BOARD,
    boardTaskId: BOARD_TASK,
    taskId: TASK,
    executionId: EXEC,
    holdEpoch: HOLD_EPOCH,
    failureClass: FAILURE_CLASS,
    releaseActor: RELEASE_ACTOR,
    releaseReason: RELEASE_REASON,
    reconciler: RECONCILER,
    boardEpoch: BOARD_EPOCH,
  })
  return { receipts, file, dir, prepared, operationId: prepared.operationId }
}

test('holdReleaseOperationIdentity never accepts URLs or ports and binds exact release identity', () => {
  const base = { board: BOARD, boardTaskId: BOARD_TASK, taskId: TASK, executionId: EXEC, holdEpoch: HOLD_EPOCH }
  assert.equal(holdReleaseOperationIdentity(base), holdReleaseOperationIdentity({ ...base }))
  assert.notEqual(holdReleaseOperationIdentity(base), holdReleaseOperationIdentity({ ...base, board: 'pilot-board:other' }))
  assert.notEqual(holdReleaseOperationIdentity(base), holdReleaseOperationIdentity({ ...base, boardTaskId: 'board-task-2' }))
  assert.notEqual(holdReleaseOperationIdentity(base), holdReleaseOperationIdentity({ ...base, executionId: 'exec-2' }))
  assert.notEqual(holdReleaseOperationIdentity(base), holdReleaseOperationIdentity({ ...base, holdEpoch: 2 }))
  assert.throws(() => holdReleaseOperationIdentity({ ...base, board: 'http://127.0.0.1:43123/api/board' }), /URL or port/)
  assert.throws(() => holdReleaseOperationIdentity({ ...base, board: 'localhost:8080' }), /URL or port/)
  assert.throws(() => holdReleaseOperationIdentity({ ...base, holdEpoch: 0 }), /positive integer/)

  const commit = holdCommitment(releaseRecord())
  assert.equal(commit, holdCommitment(releaseRecord()))
  assert.notEqual(commit, holdCommitment(releaseRecord({ failureClass: 'unexpected_stop' })))
  assert.notEqual(commit, holdCommitment(releaseRecord({ releaseActor: 'grace' })))
  assert.notEqual(commit, holdCommitment(releaseRecord({ releaseReason: 'different-reason' })))
  assert.notEqual(commit, holdCommitment(releaseRecord({ holdEpoch: 2 })))
})

test('prepared operation persists across reopen, replays idempotently, and refuses conflicting commitment with 409', async (t) => {
  const { receipts, file, operationId } = await store(t)
  assert.equal(receipts.read(operationId).state, 'prepared')
  assert.deepEqual(attempts(receipts, operationId), ['prepare:prepared'])

  const replay = receipts.prepare({
    board: BOARD, boardTaskId: BOARD_TASK, taskId: TASK, executionId: EXEC, holdEpoch: HOLD_EPOCH,
    failureClass: FAILURE_CLASS, releaseActor: RELEASE_ACTOR, releaseReason: RELEASE_REASON,
    reconciler: RECONCILER, boardEpoch: BOARD_EPOCH,
  })
  assert.equal(replay.operationId, operationId)

  assert.throws(() => receipts.prepare({
    board: BOARD, boardTaskId: BOARD_TASK, taskId: TASK, executionId: EXEC, holdEpoch: HOLD_EPOCH,
    failureClass: FAILURE_CLASS, releaseActor: 'grace', releaseReason: RELEASE_REASON,
    reconciler: RECONCILER, boardEpoch: BOARD_EPOCH,
  }), (error) => error.statusCode === 409)

  receipts.close()
  const reopened = openHoldReceipts(file)
  t.after(() => reopened.close())
  const row = reopened.read(operationId)
  assert.equal(row.state, 'prepared')
  assert.equal(row.holdCommitment, holdCommitment(releaseRecord()))
  assert.equal(reopened.list().length, 1)
})

test('closed vocabulary: operatorChoicesFor emits exact structured choices bound to operationId and epochs', () => {
  const opId = 'a'.repeat(64)
  for (const reason of [
    'board-unreachable',
    'unblock-outcome-unknown',
    'unblock-foreign',
    'unblock-ambiguous',
    'unblock-epoch-mismatch',
    'hold-mismatch',
    'capacity-full',
    'prior-execution-live',
    'hold-release-missing',
  ]) {
    const choices = operatorChoicesFor({ reason, operationId: opId, holdEpoch: 2, boardEpoch: 3 })
    assert.ok(choices.length >= 2, `${reason} should expose operator choices`)
    for (const choice of choices) {
      assert.ok(HOLD_OPERATOR_ACTIONS.includes(choice.action))
      assert.equal(typeof choice.label, 'string')
      assert.ok(choice.label.length > 0)
      assert.equal(choice.operationId, opId)
      assert.equal(choice.holdEpoch, 2)
      assert.equal(choice.boardEpoch, 3)
    }
  }
  assert.deepEqual(operatorChoicesFor({ reason: 'board-unreachable', operationId: opId, holdEpoch: 1, boardEpoch: 1 }).map((c) => c.action), [
    'retry-reconcile', 'keep-held', 'cancel-obligation',
  ])
  assert.deepEqual(operatorChoicesFor({ reason: 'capacity-full', operationId: opId, holdEpoch: 1, boardEpoch: 1 }).map((c) => c.action), [
    'wait-for-capacity', 'keep-held', 'cancel-obligation',
  ])
  assert.deepEqual(operatorChoicesFor({ reason: 'prior-execution-live', operationId: opId, holdEpoch: 1, boardEpoch: 1 }).map((c) => c.action), [
    'verify-prior-execution', 'abort-prior-execution', 'keep-held',
  ])
  assert.deepEqual(operatorChoicesFor({ reason: 'settled', operationId: opId, holdEpoch: 1, boardEpoch: 1 }), [])
  // Untrusted operationId cannot pass into operatorChoicesFor.
  const sanitized = operatorChoicesFor({ reason: 'board-unreachable', operationId: 'secret-token-leak', holdEpoch: 1, boardEpoch: 1 })
  assert.equal(sanitized[0].operationId, null)
  assert.ok(!JSON.stringify(sanitized).includes('secret-token-leak'))
  assert.ok(HOLD_STATES.includes('cancelled'))
  assert.ok(HOLD_REASONS.includes('capacity-full'))
})

test('reservation token enforces single writer and monotone transitions', async (t) => {
  const { receipts, operationId } = await store(t)
  const token = receipts.claim(operationId)
  assert.equal(typeof token, 'string')
  assert.equal(receipts.claim(operationId), null)
  assert.equal(receipts.inFlight(operationId), true)
  assert.throws(() => receipts.settle(operationId, 'wrong-token', { state: 'published', reason: 'proved-by-unblock' }), /reservation/)
  const settled = receipts.settle(operationId, token, { state: 'published', reason: 'proved-by-unblock' })
  assert.equal(settled.state, 'published')
  assert.equal(receipts.inFlight(operationId), false)
  assert.throws(() => receipts.settle(operationId, token, { state: 'unresolved', reason: 'board-refused' }), /cannot become/)
})

test('Board outage during reconcileHoldRelease fails closed with board-unreachable and operatorChoices without claiming publish', async (t) => {
  const { receipts, operationId } = await store(t)
  let unblocked = 0
  const duringOutage = await reconcileHoldRelease(receipts, operationId, {
    board: BOARD,
    readTask: async () => { throw new Error('ECONNREFUSED claim_secret_xyz') },
    readEvents: async () => [],
    readRelease: async () => releaseRecord(),
    unblock: async () => { unblocked += 1; return { status: 200 } },
  })
  assert.equal(duringOutage.state, 'unresolved')
  assert.equal(duringOutage.reason, 'board-unreachable')
  assert.equal(duringOutage.posted, 0)
  assert.equal(unblocked, 0)
  assert.deepEqual(duringOutage.operatorChoices.map((c) => c.action), ['retry-reconcile', 'keep-held', 'cancel-obligation'])
  assert.equal(duringOutage.operatorChoices[0].operationId, operationId)
  assert.equal(duringOutage.operatorChoices[0].holdEpoch, HOLD_EPOCH)
  assert.equal(duringOutage.operatorChoices[0].boardEpoch, BOARD_EPOCH)
  assert.ok(!JSON.stringify(duringOutage).includes('claim_secret_xyz'))
  assert.ok(!attempts(receipts, operationId).includes('publish:reserved'))

  // Persisted receipt also exposes operatorChoices and recovers cleanly once Board returns.
  const persisted = receipts.read(operationId)
  assert.equal(persisted.state, 'unresolved')
  assert.equal(persisted.reason, 'board-unreachable')
  assert.deepEqual(persisted.operatorChoices.map((c) => c.action), ['retry-reconcile', 'keep-held', 'cancel-obligation'])

  const state = { task: boardTask(), events: [] }
  const recovered = await reconcileHoldRelease(receipts, operationId, {
    board: BOARD,
    readTask: async () => ({ ...state.task }),
    readEvents: async () => [...state.events],
    readRelease: async () => releaseRecord(),
    unblock: async () => {
      unblocked += 1
      state.task = boardTask({ blocked: null })
      state.events = [unblockEvent()]
      return { status: 200 }
    },
  })
  assert.equal(recovered.state, 'published')
  assert.equal(recovered.reason, 'proved-by-unblock')
  assert.equal(recovered.posted, 1)
  assert.equal(unblocked, 1)
  assert.deepEqual(recovered.operatorChoices, [])
})

test('unblock-foreign, unblock-ambiguous, unblock-epoch-mismatch, hold-mismatch, and hold-release-missing fail closed with safe operatorChoices', async (t) => {
  const cases = [
    {
      name: 'unblock-foreign',
      readTask: async () => boardTask({ blocked: null }),
      readEvents: async () => [unblockEvent({ payload: { id: BOARD_TASK, by: { actor: 'pilot:user:grace' } } })],
      readRelease: async () => releaseRecord(),
      expectedState: 'unresolved',
      expectedAction: 'inspect-board-hold',
    },
    {
      name: 'unblock-ambiguous',
      readTask: async () => boardTask({ blocked: null }),
      readEvents: async () => [unblockEvent(), unblockEvent()],
      readRelease: async () => releaseRecord(),
      expectedState: 'unresolved',
      expectedAction: 'inspect-board-hold',
    },
    {
      name: 'unblock-epoch-mismatch',
      readTask: async () => boardTask({ blocked: null }),
      readEvents: async () => [unblockEvent({ message: { task: { epoch: 9 } } })],
      readRelease: async () => releaseRecord(),
      expectedState: 'unresolved',
      expectedAction: 'inspect-board-hold',
    },
    {
      name: 'hold-mismatch',
      readTask: async () => boardTask({ blocked: { kind: 'awaiting-decision', reason: 'other' } }),
      readEvents: async () => [],
      readRelease: async () => releaseRecord(),
      expectedState: 'unresolved',
      expectedAction: 'inspect-board-hold',
    },
    {
      name: 'hold-release-missing',
      readTask: async () => boardTask({ blocked: null }),
      readEvents: async () => [unblockEvent()],
      readRelease: async () => null,
      expectedState: 'prepared',
      expectedAction: 'keep-held',
    },
  ]

  for (const c of cases) {
    const { receipts, operationId } = await store(t)
    const res = await reconcileHoldRelease(receipts, operationId, {
      board: BOARD,
      readTask: c.readTask,
      readEvents: c.readEvents,
      readRelease: c.readRelease,
      unblock: async () => { throw new Error('must not write unblock') },
    })
    assert.equal(res.state, c.expectedState, c.name)
    assert.equal(res.reason, c.name, c.name)
    assert.equal(res.posted, 0, c.name)
    assert.ok(res.operatorChoices.some((choice) => choice.action === c.expectedAction), c.name)
  }
})

test('stale publishing crash marker recovers cleanly when task.blocked is still intact, and lost ack recovers by reading', async (t) => {
  // 1. Stale publishing crash marker with task.blocked still intact
  {
    const { receipts, file, operationId } = await store(t)
    const token = receipts.claim(operationId)
    assert.equal(typeof token, 'string')
    receipts.close()

    const reopened = openHoldReceipts(file)
    t.after(() => reopened.close())
    assert.equal(reopened.read(operationId).state, 'publishing')
    assert.equal(reopened.inFlight(operationId), false)

    const state = { task: boardTask(), events: [], unblocks: 0 }
    const res = await reconcileHoldRelease(reopened, operationId, {
      board: BOARD,
      readTask: async () => ({ ...state.task }),
      readEvents: async () => [...state.events],
      readRelease: async () => releaseRecord(),
      unblock: async () => {
        state.unblocks += 1
        state.task = boardTask({ blocked: null })
        state.events = [unblockEvent()]
        return { status: 200 }
      },
    })
    assert.equal(res.state, 'published')
    assert.equal(res.reason, 'proved-by-unblock')
    assert.equal(res.posted, 1)
    assert.equal(state.unblocks, 1)
  }

  // 2. Lost ack recovers by reading with 0 duplicate writes, and secret never reaches DB/WAL/notes
  {
    const { receipts, file, operationId } = await store(t)
    const secret = 'TOP-SECRET-CLAIM-TOKEN-96'
    const state = { task: boardTask(), events: [] }
    const lost = await reconcileHoldRelease(receipts, operationId, {
      board: BOARD,
      readTask: async () => ({ ...state.task }),
      readEvents: async () => [...state.events],
      readRelease: async () => releaseRecord(),
      unblock: async () => {
        state.task = boardTask({ blocked: null })
        state.events = [unblockEvent()]
        throw new Error(`network dropped after commit: ${secret}`)
      },
    })
    assert.equal(lost.state, 'unresolved')
    assert.equal(lost.reason, 'unblock-outcome-unknown')
    assert.equal(lost.posted, 1)
    assert.ok(lost.operatorChoices.some((c) => c.action === 'retry-reconcile'))

    const repaired = await reconcileHoldRelease(receipts, operationId, {
      board: BOARD,
      readTask: async () => ({ ...state.task }),
      readEvents: async () => [...state.events],
      readRelease: async () => releaseRecord(),
      unblock: async () => { throw new Error('must not double-unblock') },
    })
    assert.equal(repaired.state, 'published')
    assert.equal(repaired.reason, 'proved-by-read')
    assert.equal(repaired.posted, 0)

    const raw = await readFile(file, 'latin1')
    assert.equal(raw.includes(secret), false)
    assert.ok(!JSON.stringify(receipts.read(operationId)).includes(secret))
    assert.ok(!JSON.stringify(receipts.attempts(operationId)).includes(secret))
  }
})

test('closing a second handle preserves another handle live reservation until the owner settles and closes', async (t) => {
  const { receipts: handleA, file, operationId } = await store(t)
  const handleB = openHoldReceipts(file)
  t.after(() => handleB.close())

  const token = handleA.claim(operationId)
  assert.equal(typeof token, 'string')
  assert.equal(handleA.inFlight(operationId), true)

  handleB.close()
  assert.equal(handleA.inFlight(operationId), true)

  const handleC = openHoldReceipts(file)
  t.after(() => handleC.close())
  assert.equal(handleC.inFlight(operationId), true)

  const raced = await reconcileHoldRelease(handleC, operationId, {
    board: BOARD,
    readTask: async () => boardTask(),
    readEvents: async () => [],
    readRelease: async () => releaseRecord(),
    unblock: async () => { throw new Error('must not unblock while another handle holds reservation') },
  })
  assert.equal(raced.state, 'publishing')
  assert.equal(raced.reason, 'publish-in-flight')
  assert.equal(raced.posted, 0)

  const settled = handleA.settle(operationId, token, { state: 'published', reason: 'proved-by-unblock' })
  assert.equal(settled.state, 'published')
  assert.equal(handleA.inFlight(operationId), false)
  assert.equal(handleC.inFlight(operationId), false)
})

test('admitAfterRelease enforces published gate, !piRunning fence, #99 capacity deferral, and PK single-admission guard', async (t) => {
  const { receipts, operationId } = await store(t)
  const state = {
    task: boardTask(),
    events: [],
    queue: { status: 'queued', holdCode: null, holdEpoch: HOLD_EPOCH, executionId: EXEC },
    piRunning: true,
    capacityFree: false,
    admissions: 0,
  }
  const runAdmit = () => admitAfterRelease(receipts, operationId, {
    board: BOARD,
    readTask: async () => ({ ...state.task }),
    readEvents: async () => [...state.events],
    readRelease: async () => releaseRecord(),
    readQueue: async () => ({ ...state.queue }),
    isPiRunning: async () => state.piRunning,
    hasCapacity: async () => state.capacityFree,
    admit: async () => { state.admissions += 1 },
  })

  // (a) Before reconcile -> gate shut
  const before = await runAdmit()
  assert.equal(before.reason, 'admit-before-reconcile')
  assert.equal(before.admitted, 0)
  assert.ok(before.operatorChoices.some((c) => c.action === 'retry-reconcile'))

  // Reconcile once -> published
  await reconcileHoldRelease(receipts, operationId, {
    board: BOARD,
    readTask: async () => ({ ...state.task }),
    readEvents: async () => [...state.events],
    readRelease: async () => releaseRecord(),
    unblock: async () => {
      state.task = boardTask({ blocked: null })
      state.events = [unblockEvent()]
      return { status: 200 }
    },
  })

  // (b) Live Pi submission still running -> fenced even though Board hold lifted
  const fenced = await runAdmit()
  assert.equal(fenced.reason, 'prior-execution-live')
  assert.equal(fenced.admitted, 0)
  assert.equal(state.admissions, 0)
  assert.ok(fenced.operatorChoices.some((c) => c.action === 'verify-prior-execution'))

  // (c) Pi finished, but #99 capacity is full -> defers cleanly without losing release or double-unblocking
  state.piRunning = false
  const deferred = await runAdmit()
  assert.equal(deferred.state, 'published')
  assert.equal(deferred.reason, 'capacity-full')
  assert.equal(deferred.admitted, 0)
  assert.equal(state.admissions, 0)
  assert.deepEqual(deferred.operatorChoices.map((c) => c.action), ['wait-for-capacity', 'keep-held', 'cancel-obligation'])

  // (d) Capacity frees -> admits once, and repeated call returns already-admitted
  state.capacityFree = true
  const ok = await runAdmit()
  assert.equal(ok.reason, 'admitted')
  assert.equal(ok.admitted, 1)
  assert.equal(state.admissions, 1)

  const replay = await runAdmit()
  assert.equal(replay.reason, 'already-admitted')
  assert.equal(replay.admitted, 0)
  assert.equal(state.admissions, 1)
})

test('cancel-obligation settles prepared/unresolved operations terminally', async (t) => {
  const { receipts, operationId } = await store(t)
  const cancelled = receipts.cancel(operationId)
  assert.equal(cancelled.state, 'cancelled')
  assert.equal(cancelled.reason, 'cancelled')
  assert.deepEqual(cancelled.operatorChoices, [])

  const afterCancel = await reconcileHoldRelease(receipts, operationId, {
    board: BOARD,
    readTask: async () => { throw new Error('must not read Board after cancel') },
    readEvents: async () => [],
    readRelease: async () => releaseRecord(),
    unblock: async () => { throw new Error('must not unblock after cancel') },
  })
  assert.equal(afterCancel.state, 'cancelled')
  assert.equal(afterCancel.reason, 'settled')
  assert.equal(afterCancel.posted, 0)
})

test('late capacity-full deferral from admit() rolls back hold_admissions and concurrent admitAfterRelease returns admit-in-flight', async (t) => {
  const { receipts, operationId } = await store(t)
  const state = { task: boardTask(), events: [] }
  await reconcileHoldRelease(receipts, operationId, {
    board: BOARD,
    readTask: async () => ({ ...state.task }),
    readEvents: async () => [...state.events],
    readRelease: async () => releaseRecord(),
    unblock: async () => {
      state.task = boardTask({ blocked: null })
      state.events = [unblockEvent()]
      return { status: 200 }
    },
  })

  // Late capacity race inside admit(): must roll back hold_admissions so a later call admits once.
  const lateDefer = await admitAfterRelease(receipts, operationId, {
    board: BOARD,
    readTask: async () => ({ ...state.task }),
    readEvents: async () => [...state.events],
    readRelease: async () => releaseRecord(),
    readQueue: async () => ({ status: 'queued', holdCode: null, holdEpoch: HOLD_EPOCH, executionId: EXEC }),
    isPiRunning: async () => false,
    hasCapacity: async () => true,
    admit: async () => ({ admitted: false, reason: 'capacity-full' }),
  })
  assert.equal(lateDefer.reason, 'capacity-full')
  assert.equal(lateDefer.admitted, 0)
  assert.equal(receipts.admitted(operationId), false)

  // Concurrent admitAfterRelease while first is in-flight: second gets admit-in-flight and admits 0.
  let releaseGate
  const gate = new Promise((resolve) => { releaseGate = resolve })
  let admissions = 0
  const firstPromise = admitAfterRelease(receipts, operationId, {
    board: BOARD,
    readTask: async () => ({ ...state.task }),
    readEvents: async () => [...state.events],
    readRelease: async () => releaseRecord(),
    readQueue: async () => ({ status: 'queued', holdCode: null, holdEpoch: HOLD_EPOCH, executionId: EXEC }),
    isPiRunning: async () => false,
    hasCapacity: async () => true,
    admit: async () => {
      await gate
      admissions += 1
      return { admitted: true }
    },
  })
  const secondResult = await admitAfterRelease(receipts, operationId, {
    board: BOARD,
    readTask: async () => ({ ...state.task }),
    readEvents: async () => [...state.events],
    readRelease: async () => releaseRecord(),
    readQueue: async () => ({ status: 'queued', holdCode: null, holdEpoch: HOLD_EPOCH, executionId: EXEC }),
    isPiRunning: async () => false,
    hasCapacity: async () => true,
    admit: async () => { admissions += 1; return { admitted: true } },
  })
  assert.equal(secondResult.reason, 'admit-in-flight')
  assert.equal(secondResult.admitted, 0)
  releaseGate()
  const firstResult = await firstPromise
  assert.equal(firstResult.reason, 'admitted')
  assert.equal(firstResult.admitted, 1)
  assert.equal(admissions, 1)
  assert.equal(receipts.admitted(operationId), true)
})

test('board-refused, accepted-unverified, hold-epoch-mismatch, unblock-predates-release, and task-not-queued fail closed', async (t) => {
  // board-refused
  {
    const { receipts, operationId } = await store(t)
    const res = await reconcileHoldRelease(receipts, operationId, {
      board: BOARD,
      readTask: async () => boardTask(),
      readEvents: async () => [],
      readRelease: async () => releaseRecord(),
      unblock: async () => ({ status: 409 }),
    })
    assert.equal(res.state, 'unresolved')
    assert.equal(res.reason, 'board-refused')
    assert.ok(res.operatorChoices.some((c) => c.action === 'inspect-board-hold'))
  }
  // accepted-unverified (after read throws)
  {
    const { receipts, operationId } = await store(t)
    const res = await reconcileHoldRelease(receipts, operationId, {
      board: BOARD,
      readTask: (() => {
        let calls = 0
        return async () => {
          calls += 1
          if (calls === 1) return boardTask()
          throw new Error('post-write read failed')
        }
      })(),
      readEvents: async () => [],
      readRelease: async () => releaseRecord(),
      unblock: async () => ({ status: 200 }),
    })
    assert.equal(res.state, 'unresolved')
    assert.equal(res.reason, 'accepted-unverified')
    assert.ok(res.operatorChoices.some((c) => c.action === 'retry-reconcile'))
  }
  // hold-epoch-mismatch
  {
    const { receipts, operationId } = await store(t)
    const res = await reconcileHoldRelease(receipts, operationId, {
      board: BOARD,
      readTask: async () => boardTask({ epoch: 4 }),
      readEvents: async () => [],
      readRelease: async () => releaseRecord(),
      unblock: async () => { throw new Error('must not unblock') },
    })
    assert.equal(res.state, 'unresolved')
    assert.equal(res.reason, 'hold-epoch-mismatch')
    assert.equal(res.operatorChoices[0].boardEpoch, 4)
  }
  // unblock-predates-release
  {
    const { receipts, operationId } = await store(t)
    const res = await reconcileHoldRelease(receipts, operationId, {
      board: BOARD,
      readTask: async () => boardTask({ blocked: null }),
      readEvents: async () => [unblockEvent({ createdAt: '2000-01-01T00:00:00.000Z' })],
      readRelease: async () => releaseRecord(),
      unblock: async () => { throw new Error('must not unblock') },
    })
    assert.equal(res.state, 'unresolved')
    assert.equal(res.reason, 'unblock-predates-release')
  }
  // task-not-queued at admission gate
  {
    const { receipts, operationId } = await store(t)
    const state = { task: boardTask(), events: [] }
    await reconcileHoldRelease(receipts, operationId, {
      board: BOARD,
      readTask: async () => ({ ...state.task }),
      readEvents: async () => [...state.events],
      readRelease: async () => releaseRecord(),
      unblock: async () => {
        state.task = boardTask({ blocked: null })
        state.events = [unblockEvent()]
        return { status: 200 }
      },
    })
    const res = await admitAfterRelease(receipts, operationId, {
      board: BOARD,
      readTask: async () => ({ ...state.task }),
      readEvents: async () => [...state.events],
      readRelease: async () => releaseRecord(),
      readQueue: async () => ({ status: 'cancelled', holdCode: null, holdEpoch: HOLD_EPOCH, executionId: EXEC }),
      isPiRunning: async () => false,
      hasCapacity: async () => true,
      admit: async () => { throw new Error('must not admit cancelled task') },
    })
    assert.equal(res.reason, 'task-not-queued')
    assert.equal(res.admitted, 0)
    assert.ok(res.operatorChoices.some((c) => c.action === 'cancel-obligation'))
  }
})
