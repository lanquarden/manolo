import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  OUTCOME_KINDS,
  OUTCOME_OPERATOR_ACTIONS,
  OUTCOME_REASONS,
  OUTCOME_STATES,
  cancelReasonFor,
  ledgerOutcomeFromTask,
  openCancelFinishReceipts,
  operatorChoicesFor,
  outcomeCommitment,
  outcomeOperationIdentity,
  publishedTextFor,
  reconcileOutcome,
} from '../pilots/board/cancel-finish-receipts.mjs'

const BOARD = 'pilot-board:test-cancel-finish'
const BOARD_TASK = 'board-task-100'
const TASK = 'task-100'
const EXEC = 'exec-100'
const SUB = 'sub-100'
const RECONCILER = 'pilot:user:ada'
const COMMIT_SHA = 'a'.repeat(40)
const BASE_SHA = 'b'.repeat(40)
const CLAIM_GEN = 1
const BOARD_EPOCH = 1

const ledgerOutcome = (overrides = {}) => ({
  taskId: TASK,
  executionId: EXEC,
  submissionId: SUB,
  outcomeKind: 'finish',
  status: 'done',
  commitSha: COMMIT_SHA,
  baseSha: BASE_SHA,
  externalEffectCommitted: true,
  abortPending: false,
  claimGeneration: CLAIM_GEN,
  boardEpoch: BOARD_EPOCH,
  ...overrides,
})

const openBoardTask = (overrides = {}) => ({
  id: BOARD_TASK,
  state: 'claimed',
  epoch: BOARD_EPOCH,
  claim: { actor: RECONCILER, until: '2099-01-01T00:00:00.000Z' },
  ...overrides,
})

const completedEvent = (opId, overrides = {}) => ({
  type: 'task.completed',
  payload: {
    id: BOARD_TASK,
    epoch: BOARD_EPOCH,
    result: publishedTextFor(opId, COMMIT_SHA, BASE_SHA),
    by: { actor: RECONCILER },
  },
  message: { task: { epoch: BOARD_EPOCH } },
  createdAt: '2099-01-01T00:00:00.000Z',
  ...overrides,
})

const canceledEvent = (opId, { commitSha = null, externalEffectCommitted = false, ...overrides } = {}) => ({
  type: 'task.canceled',
  payload: {
    id: BOARD_TASK,
    reason: cancelReasonFor(opId, { commitSha, externalEffectCommitted }),
    by: { actor: RECONCILER },
  },
  message: { task: { epoch: BOARD_EPOCH } },
  createdAt: '2099-01-01T00:00:00.000Z',
  ...overrides,
})

async function makeStore(t, prepareOverrides) {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-cancel-finish-test-'))
  const file = join(dir, 'outcomes.sqlite')
  const receipts = openCancelFinishReceipts(file)
  t.after(async () => {
    receipts.close()
    await rm(dir, { recursive: true, force: true })
  })
  const prepared = receipts.prepare({
    board: BOARD,
    boardTaskId: BOARD_TASK,
    taskId: TASK,
    executionId: EXEC,
    submissionId: SUB,
    outcomeKind: 'finish',
    commitSha: COMMIT_SHA,
    baseSha: BASE_SHA,
    externalEffectCommitted: true,
    claimGeneration: CLAIM_GEN,
    boardEpoch: BOARD_EPOCH,
    reconciler: RECONCILER,
    ...prepareOverrides,
  })
  return { receipts, file, dir, prepared, operationId: prepared.operationId }
}

test('outcomeOperationIdentity and outcomeCommitment reject URLs, branch tips, and bind exact commit/base/epoch', () => {
  const baseId = { board: BOARD, boardTaskId: BOARD_TASK, taskId: TASK, executionId: EXEC, outcomeKind: 'finish' }
  assert.equal(outcomeOperationIdentity(baseId), outcomeOperationIdentity({ ...baseId }))
  assert.notEqual(outcomeOperationIdentity(baseId), outcomeOperationIdentity({ ...baseId, outcomeKind: 'cancel' }))
  assert.notEqual(outcomeOperationIdentity(baseId), outcomeOperationIdentity({ ...baseId, board: 'pilot-board:other' }))
  assert.notEqual(outcomeOperationIdentity(baseId), outcomeOperationIdentity({ ...baseId, executionId: 'exec-2' }))
  assert.throws(() => outcomeOperationIdentity({ ...baseId, board: 'http://127.0.0.1:43123/api/board' }), /URL or port/)
  assert.throws(() => outcomeOperationIdentity({ ...baseId, board: 'localhost:8080' }), /URL or port/)
  assert.throws(() => outcomeOperationIdentity({ ...baseId, outcomeKind: 'failed' }), /finish or cancel/)

  const baseCommit = {
    taskId: TASK,
    executionId: EXEC,
    submissionId: SUB,
    outcomeKind: 'finish',
    commitSha: COMMIT_SHA,
    baseSha: BASE_SHA,
    externalEffectCommitted: true,
    claimGeneration: CLAIM_GEN,
    boardEpoch: BOARD_EPOCH,
  }
  assert.equal(outcomeCommitment(baseCommit), outcomeCommitment({ ...baseCommit }))
  assert.notEqual(outcomeCommitment(baseCommit), outcomeCommitment({ ...baseCommit, commitSha: 'c'.repeat(40) }))
  assert.notEqual(outcomeCommitment(baseCommit), outcomeCommitment({ ...baseCommit, baseSha: 'd'.repeat(40) }))
  assert.notEqual(outcomeCommitment(baseCommit), outcomeCommitment({ ...baseCommit, claimGeneration: 2 }))
  assert.notEqual(outcomeCommitment(baseCommit), outcomeCommitment({ ...baseCommit, boardEpoch: 2 }))
  assert.notEqual(outcomeCommitment(baseCommit), outcomeCommitment({ ...baseCommit, externalEffectCommitted: false }))

  // Branch tip or short SHA rejected ("A review binds an exact commit and base")
  assert.throws(() => outcomeCommitment({ ...baseCommit, commitSha: 'refs/heads/main' }), /hex commit hash/)
  assert.throws(() => outcomeCommitment({ ...baseCommit, baseSha: 'main' }), /hex commit hash/)
  assert.throws(() => outcomeCommitment({ ...baseCommit, commitSha: 'abc1234' }), /hex commit hash/)
  assert.throws(() => outcomeCommitment({ ...baseCommit, commitSha: null }), /exact hex commitSha/)
  assert.throws(() => outcomeCommitment({ ...baseCommit, baseSha: null }), /exact hex baseSha/)

  // Cancel with externalEffectCommitted: true requires commitSha; false allows null commit/base
  assert.throws(() => outcomeCommitment({ ...baseCommit, outcomeKind: 'cancel', commitSha: null, externalEffectCommitted: true }), /exact hex commitSha/)
  const cleanCancel = outcomeCommitment({
    taskId: TASK,
    executionId: EXEC,
    submissionId: null,
    outcomeKind: 'cancel',
    commitSha: null,
    baseSha: null,
    externalEffectCommitted: false,
    claimGeneration: 1,
    boardEpoch: 1,
  })
  assert.match(cleanCancel, /^[0-9a-f]{64}$/)
})

test('single-winner UNIQUE enforcement: finish vs cancel and cancel vs finish both reject 409 and record both in outcome_attempts', async (t) => {
  // 1. Finish wins -> Cancel rejected 409, both visible in outcome_attempts
  {
    const { receipts, operationId: finishId } = await makeStore(t)
    const cancelId = outcomeOperationIdentity({ board: BOARD, boardTaskId: BOARD_TASK, taskId: TASK, executionId: EXEC, outcomeKind: 'cancel' })

    // Idempotent replay succeeds
    const replay = receipts.prepare({
      board: BOARD, boardTaskId: BOARD_TASK, taskId: TASK, executionId: EXEC,
      submissionId: SUB, outcomeKind: 'finish', commitSha: COMMIT_SHA, baseSha: BASE_SHA,
      externalEffectCommitted: true, claimGeneration: CLAIM_GEN, boardEpoch: BOARD_EPOCH, reconciler: RECONCILER,
    })
    assert.equal(replay.operationId, finishId)

    // Opposing cancel rejected with 409 outcome-conflict
    assert.throws(() => receipts.prepare({
      board: BOARD, boardTaskId: BOARD_TASK, taskId: TASK, executionId: EXEC,
      submissionId: SUB, outcomeKind: 'cancel', commitSha: COMMIT_SHA, baseSha: BASE_SHA,
      externalEffectCommitted: true, claimGeneration: CLAIM_GEN, boardEpoch: BOARD_EPOCH, reconciler: RECONCILER,
    }), (err) => err.statusCode === 409 && err.code === 'outcome-conflict' && err.winnerOperationId === finishId)

    // Reconcile on the losing cancel operationId also fails closed 409 and sends 0 writes
    let published = 0
    const resCancel = await reconcileOutcome(receipts, cancelId, {
      board: BOARD,
      boardTaskId: BOARD_TASK,
      taskId: TASK,
      executionId: EXEC,
      outcomeKind: 'cancel',
      externalEffectCommitted: true,
      readTask: async () => openBoardTask(),
      readEvents: async () => [],
      readLedgerOutcome: async () => ledgerOutcome(),
      publishOutcome: async () => { published += 1; return { status: 200 } },
    })
    assert.equal(resCancel.statusCode, 409)
    assert.equal(resCancel.reason, 'outcome-conflict')
    assert.equal(resCancel.posted, 0)
    assert.equal(published, 0)

    const allAttempts = receipts.attemptsFor({ board: BOARD, boardTaskId: BOARD_TASK, taskId: TASK, executionId: EXEC })
    assert.ok(allAttempts.some((a) => a.outcomeKind === 'finish' && a.outcome === 'prepared'))
    assert.ok(allAttempts.some((a) => a.outcomeKind === 'cancel' && a.outcome === 'rejected' && a.reason === 'outcome-conflict'))
    assert.equal(receipts.attempts(cancelId).length, 2) // prepare rejected + reconcile rejected
  }

  // 2. Cancel wins -> Finish rejected 409, both visible in outcome_attempts
  {
    const { receipts, operationId: cancelId } = await makeStore(t, {
      outcomeKind: 'cancel',
      externalEffectCommitted: true,
    })
    assert.throws(() => receipts.prepare({
      board: BOARD, boardTaskId: BOARD_TASK, taskId: TASK, executionId: EXEC,
      submissionId: SUB, outcomeKind: 'finish', commitSha: COMMIT_SHA, baseSha: BASE_SHA,
      externalEffectCommitted: true, claimGeneration: CLAIM_GEN, boardEpoch: BOARD_EPOCH, reconciler: RECONCILER,
    }), (err) => err.statusCode === 409 && err.code === 'outcome-conflict' && err.winnerOperationId === cancelId)

    const allAttempts = receipts.attemptsFor({ board: BOARD, boardTaskId: BOARD_TASK, taskId: TASK, executionId: EXEC })
    assert.ok(allAttempts.some((a) => a.outcomeKind === 'cancel' && a.outcome === 'prepared'))
    assert.ok(allAttempts.some((a) => a.outcomeKind === 'finish' && a.outcome === 'rejected' && a.reason === 'outcome-conflict'))
  }
})

test('cancel with externalEffectCommitted preserves external commit & abortPending visibility across reconciliation', async (t) => {
  const { receipts, file, operationId } = await makeStore(t, {
    outcomeKind: 'cancel',
    externalEffectCommitted: true,
    commitSha: COMMIT_SHA,
    baseSha: BASE_SHA,
  })
  const state = { task: openBoardTask(), events: [], cancels: 0 }
  const res = await reconcileOutcome(receipts, operationId, {
    board: BOARD,
    readTask: async () => ({ ...state.task }),
    readEvents: async () => [...state.events],
    readLedgerOutcome: async () => ledgerOutcomeFromTask(
      { id: TASK, status: 'cancelled', abortPending: true },
      { executionId: EXEC, submissionId: SUB, commitSha: COMMIT_SHA, baseSha: BASE_SHA, externalEffectCommitted: true, claimGeneration: CLAIM_GEN, boardEpoch: BOARD_EPOCH },
    ),
    publishOutcome: async (_rec, { cancelReason }) => {
      state.cancels += 1
      assert.equal(cancelReason, cancelReasonFor(operationId, { commitSha: COMMIT_SHA, externalEffectCommitted: true }))
      state.task = openBoardTask({ state: 'canceled', reason: cancelReason })
      state.events = [canceledEvent(operationId, { commitSha: COMMIT_SHA, externalEffectCommitted: true })]
      return { status: 200 }
    },
  })
  assert.equal(res.state, 'published')
  assert.equal(res.reason, 'proved-by-write')
  assert.equal(res.posted, 1)
  assert.equal(res.externalEffectCommitted, true)
  assert.equal(res.abortPending, true)
  assert.equal(res.commitSha, COMMIT_SHA)
  assert.equal(state.cancels, 1)

  receipts.close()
  const reopened = openCancelFinishReceipts(file)
  t.after(() => reopened.close())
  const row = reopened.read(operationId)
  assert.equal(row.state, 'published')
  assert.equal(row.externalEffectCommitted, true)
  assert.equal(row.commitSha, COMMIT_SHA)
})

test('closed operatorChoices omit unsafe actions while publishing and persist observed_board_epoch consistently', async (t) => {
  const opId = 'e'.repeat(64)
  for (const reason of OUTCOME_REASONS) {
    const pubChoices = operatorChoicesFor({
      state: 'publishing',
      reason,
      operationId: opId,
      outcomeKind: 'finish',
      externalEffectCommitted: true,
      claimGeneration: 1,
      boardEpoch: 2,
    })
    assert.equal(pubChoices.some((c) => c.action === 'keep-ledger-outcome'), false)
    assert.equal(pubChoices.some((c) => c.action === 'reclaim-board-task'), false)
    for (const c of pubChoices) assert.ok(OUTCOME_OPERATOR_ACTIONS.includes(c.action))
  }
  assert.ok(OUTCOME_STATES.includes('superseded'))
  assert.ok(OUTCOME_KINDS.includes('cancel'))

  // Cancel with externalEffectCommitted exposes verify-external-effect on unresolved outcomes
  const extChoices = operatorChoicesFor({
    state: 'unresolved',
    reason: 'board-unreachable',
    operationId: opId,
    outcomeKind: 'cancel',
    externalEffectCommitted: true,
    claimGeneration: 1,
    boardEpoch: 1,
  })
  assert.ok(extChoices.some((c) => c.action === 'verify-external-effect'))

  // Persisted store.read().operatorChoices agrees with reconcileOutcome().operatorChoices on epoch mismatch / claim-lost / board conflict
  {
    const { receipts, file, operationId } = await makeStore(t)
    const res = await reconcileOutcome(receipts, operationId, {
      board: BOARD,
      readTask: async () => openBoardTask({ state: 'claimed', epoch: 5 }),
      readEvents: async () => [],
      readLedgerOutcome: async () => ledgerOutcome(),
      publishOutcome: async () => { throw new Error('must not publish on claim-lost') },
    })
    assert.equal(res.state, 'unresolved')
    assert.equal(res.reason, 'claim-lost')
    assert.equal(res.operatorChoices[0].boardEpoch, 5)
    assert.deepEqual(receipts.read(operationId).operatorChoices, res.operatorChoices)

    receipts.close()
    const reopened = openCancelFinishReceipts(file)
    t.after(() => reopened.close())
    assert.deepEqual(reopened.read(operationId).operatorChoices, res.operatorChoices)
    assert.equal(reopened.read(operationId).observedBoardEpoch, 5)
  }
})

test('Board conflict, foreign settlement, claim-lost, outage, and opposing ledger outcome fail closed with 0 writes', async (t) => {
  const cases = [
    {
      name: 'outcome-conflict-on-board (finish vs canceled)',
      prepare: { outcomeKind: 'finish' },
      ledger: () => ledgerOutcome({ outcomeKind: 'finish', status: 'done' }),
      task: () => openBoardTask({ state: 'canceled', epoch: 1 }),
      events: () => [],
      expectedState: 'unresolved',
      expectedStatusCode: 409,
      expectedAction: 'inspect-board-outcome',
    },
    {
      name: 'outcome-conflict-on-board (cancel vs completed)',
      prepare: { outcomeKind: 'cancel' },
      ledger: () => ledgerOutcome({ outcomeKind: 'cancel', status: 'cancelled' }),
      task: () => openBoardTask({ state: 'completed', epoch: 1 }),
      events: () => [],
      expectedState: 'unresolved',
      expectedStatusCode: 409,
      expectedAction: 'inspect-board-outcome',
    },
    {
      name: 'outcome-foreign',
      prepare: { outcomeKind: 'finish' },
      ledger: () => ledgerOutcome({ outcomeKind: 'finish', status: 'done' }),
      task: (opId) => openBoardTask({ state: 'completed', epoch: 1, result: publishedTextFor(opId, COMMIT_SHA, BASE_SHA) }),
      events: (opId) => [completedEvent(opId, { payload: { id: BOARD_TASK, epoch: 1, result: publishedTextFor(opId, COMMIT_SHA, BASE_SHA), by: { actor: 'pilot:user:grace' } } })],
      expectedState: 'unresolved',
      expectedAction: 'inspect-board-outcome',
    },
    {
      name: 'claim-lost',
      prepare: { outcomeKind: 'finish' },
      ledger: () => ledgerOutcome({ outcomeKind: 'finish', status: 'done' }),
      task: () => openBoardTask({ state: 'ready', claim: null, epoch: 1 }),
      events: () => [],
      expectedState: 'unresolved',
      expectedAction: 'reclaim-board-task',
    },
    {
      name: 'board-unreachable',
      prepare: { outcomeKind: 'finish' },
      ledger: () => ledgerOutcome({ outcomeKind: 'finish', status: 'done' }),
      task: () => { throw new Error('ECONNREFUSED secret_token_123') },
      events: () => [],
      expectedState: 'unresolved',
      expectedAction: 'retry-reconcile',
    },
  ]

  for (const c of cases) {
    const { receipts, operationId } = await makeStore(t, c.prepare)
    let writes = 0
    const res = await reconcileOutcome(receipts, operationId, {
      board: BOARD,
      readTask: async () => c.task(operationId),
      readEvents: async () => c.events(operationId),
      readLedgerOutcome: async () => c.ledger(),
      publishOutcome: async () => { writes += 1; return { status: 200 } },
    })
    assert.equal(res.state, c.expectedState, c.name)
    assert.equal(res.reason, c.name.split(' ')[0], c.name)
    if (c.expectedStatusCode) assert.equal(res.statusCode, c.expectedStatusCode, c.name)
    assert.equal(res.posted, 0, c.name)
    assert.equal(writes, 0, c.name)
    assert.ok(res.operatorChoices.some((ch) => ch.action === c.expectedAction), c.name)
    assert.ok(!JSON.stringify(res).includes('secret_token_123'), c.name)
  }

  // Ledger superseded by opposing outcome after finish was prepared -> settles superseded (409 outcome-conflict) with 0 writes
  {
    const { receipts, operationId } = await makeStore(t, { outcomeKind: 'finish' })
    let writes = 0
    const res = await reconcileOutcome(receipts, operationId, {
      board: BOARD,
      readTask: async () => openBoardTask(),
      readEvents: async () => [],
      readLedgerOutcome: async () => ledgerOutcome({ outcomeKind: 'cancel', status: 'cancelled', abortPending: true }),
      publishOutcome: async () => { writes += 1; return { status: 200 } },
    })
    assert.equal(res.state, 'superseded')
    assert.equal(res.reason, 'outcome-conflict')
    assert.equal(res.statusCode, 409)
    assert.equal(res.posted, 0)
    assert.equal(writes, 0)
  }
})

test('stale publishing crash recovery handles both open Board and already-settled Board cleanly, and lost ack isolates secrets', async (t) => {
  // 1. Stale publishing crash marker when Board already settled -> proved-by-read, 0 writes
  {
    const { receipts, file, operationId } = await makeStore(t)
    const token = receipts.claim(operationId)
    assert.equal(typeof token, 'string')
    receipts.close()

    const reopened = openCancelFinishReceipts(file)
    t.after(() => reopened.close())
    assert.equal(reopened.read(operationId).state, 'publishing')
    assert.equal(reopened.inFlight(operationId), false)

    const res = await reconcileOutcome(reopened, operationId, {
      board: BOARD,
      readTask: async () => openBoardTask({
        state: 'completed',
        result: publishedTextFor(operationId, COMMIT_SHA, BASE_SHA),
      }),
      readEvents: async () => [completedEvent(operationId)],
      readLedgerOutcome: async () => ledgerOutcome(),
      publishOutcome: async () => { throw new Error('must recover by read with 0 writes') },
    })
    assert.equal(res.state, 'published')
    assert.equal(res.reason, 'proved-by-read')
    assert.equal(res.posted, 0)
  }

  // 2. Stale publishing crash marker when Board is still open -> cleans marker and publishes once
  {
    const { receipts, file, operationId } = await makeStore(t)
    receipts.claim(operationId)
    receipts.close()

    const reopened = openCancelFinishReceipts(file)
    t.after(() => reopened.close())
    const state = { task: openBoardTask(), events: [], writes: 0 }
    const res = await reconcileOutcome(reopened, operationId, {
      board: BOARD,
      readTask: async () => ({ ...state.task }),
      readEvents: async () => [...state.events],
      readLedgerOutcome: async () => ledgerOutcome(),
      publishOutcome: async (_rec, { resultText }) => {
        state.writes += 1
        state.task = openBoardTask({ state: 'completed', result: resultText })
        state.events = [completedEvent(operationId)]
        return { status: 200 }
      },
    })
    assert.equal(res.state, 'published')
    assert.equal(res.reason, 'proved-by-write')
    assert.equal(res.posted, 1)
    assert.equal(state.writes, 1)
  }

  // 3. Lost ack after Board commit + secret isolation
  {
    const { receipts, file, operationId } = await makeStore(t)
    const secret = 'TOP-SECRET-TOKEN-100-RACE'
    const state = { task: openBoardTask(), events: [] }
    const lost = await reconcileOutcome(receipts, operationId, {
      board: BOARD,
      readTask: async () => ({ ...state.task }),
      readEvents: async () => [...state.events],
      readLedgerOutcome: async () => ledgerOutcome(),
      publishOutcome: async (_rec, { resultText }) => {
        state.task = openBoardTask({ state: 'completed', result: resultText })
        state.events = [completedEvent(operationId)]
        throw new Error(`lost ack: ${secret}`)
      },
    })
    assert.equal(lost.state, 'unresolved')
    assert.equal(lost.reason, 'outcome-publish-unknown')
    assert.equal(lost.posted, 1)

    const repaired = await reconcileOutcome(receipts, operationId, {
      board: BOARD,
      readTask: async () => ({ ...state.task }),
      readEvents: async () => [...state.events],
      readLedgerOutcome: async () => ledgerOutcome(),
      publishOutcome: async () => { throw new Error('must not duplicate write') },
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

test('multi-handle close() isolation and concurrent Promise.all prepare/reconcile races', async (t) => {
  // 1. Multi-handle close() preserves live reservation of handle A
  {
    const { receipts: handleA, file, operationId } = await makeStore(t)
    const handleB = openCancelFinishReceipts(file)
    t.after(() => handleB.close())

    const token = handleA.claim(operationId)
    assert.equal(typeof token, 'string')
    handleB.close()
    assert.equal(handleA.inFlight(operationId), true)

    const handleC = openCancelFinishReceipts(file)
    t.after(() => handleC.close())
    const raced = await reconcileOutcome(handleC, operationId, {
      board: BOARD,
      readTask: async () => openBoardTask(),
      readEvents: async () => [],
      readLedgerOutcome: async () => ledgerOutcome(),
      publishOutcome: async () => { throw new Error('must not write while another handle holds reservation') },
    })
    assert.equal(raced.state, 'publishing')
    assert.equal(raced.reason, 'publish-in-flight')
    assert.equal(raced.posted, 0)

    const settled = handleA.settle(operationId, token, { state: 'published', reason: 'proved-by-write' })
    assert.equal(settled.state, 'published')
    assert.equal(handleC.inFlight(operationId), false)
  }

  // 2. Concurrent Promise.all reconcileOutcome when Board is open -> 1 write + publish-in-flight
  {
    const { receipts, operationId } = await makeStore(t)
    const state = { task: openBoardTask(), events: [], writes: 0 }
    let releaseWrite
    const gate = new Promise((resolve) => { releaseWrite = resolve })
    const p1 = reconcileOutcome(receipts, operationId, {
      board: BOARD,
      readTask: async () => ({ ...state.task }),
      readEvents: async () => [...state.events],
      readLedgerOutcome: async () => ledgerOutcome(),
      publishOutcome: async (_rec, { resultText }) => {
        await gate
        state.writes += 1
        state.task = openBoardTask({ state: 'completed', result: resultText })
        state.events = [completedEvent(operationId)]
        return { status: 200 }
      },
    })
    const p2 = reconcileOutcome(receipts, operationId, {
      board: BOARD,
      readTask: async () => ({ ...state.task }),
      readEvents: async () => [...state.events],
      readLedgerOutcome: async () => ledgerOutcome(),
      publishOutcome: async () => { state.writes += 1; return { status: 200 } },
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    releaseWrite()
    const [r1, r2] = await Promise.all([p1, p2])
    assert.equal(state.writes, 1)
    assert.equal(r1.state, 'published')
    assert.equal(r2.reason, 'publish-in-flight')
    assert.equal(r2.posted, 0)
  }

  // 3. Concurrent Promise.all prepare across two handles racing finish vs cancel -> 1 wins, 1 throws 409
  {
    const dir = await mkdtemp(join(tmpdir(), 'manolo-cf-race-prepare-'))
    const file = join(dir, 'outcomes.sqlite')
    const h1 = openCancelFinishReceipts(file)
    const h2 = openCancelFinishReceipts(file)
    t.after(async () => {
      h1.close()
      h2.close()
      await rm(dir, { recursive: true, force: true })
    })

    const results = await Promise.allSettled([
      Promise.resolve().then(() => h1.prepare({
        board: BOARD, boardTaskId: BOARD_TASK, taskId: TASK, executionId: EXEC,
        submissionId: SUB, outcomeKind: 'finish', commitSha: COMMIT_SHA, baseSha: BASE_SHA,
        externalEffectCommitted: true, claimGeneration: 1, boardEpoch: 1, reconciler: RECONCILER,
      })),
      Promise.resolve().then(() => h2.prepare({
        board: BOARD, boardTaskId: BOARD_TASK, taskId: TASK, executionId: EXEC,
        submissionId: SUB, outcomeKind: 'cancel', commitSha: COMMIT_SHA, baseSha: BASE_SHA,
        externalEffectCommitted: true, claimGeneration: 1, boardEpoch: 1, reconciler: RECONCILER,
      })),
    ])
    const fulfilled = results.filter((r) => r.status === 'fulfilled')
    const rejected = results.filter((r) => r.status === 'rejected')
    assert.equal(fulfilled.length, 1)
    assert.equal(rejected.length, 1)
    assert.equal(rejected[0].reason.statusCode, 409)
    assert.equal(rejected[0].reason.code, 'outcome-conflict')
    const attempts = h1.attemptsFor({ board: BOARD, boardTaskId: BOARD_TASK, taskId: TASK, executionId: EXEC })
    assert.equal(attempts.length, 2)
  }
})

test('cancelEvidence rejects task.epoch and event.message.task.epoch mismatches with outcome-epoch-mismatch', async (t) => {
  // 1. task.epoch !== record.boardEpoch
  {
    const { receipts, operationId } = await makeStore(t, {
      outcomeKind: 'cancel',
      externalEffectCommitted: false,
      commitSha: null,
      baseSha: null,
      boardEpoch: 1,
    })
    const res = await reconcileOutcome(receipts, operationId, {
      board: BOARD,
      readTask: async () => openBoardTask({
        state: 'canceled',
        epoch: 3,
        reason: cancelReasonFor(operationId, { externalEffectCommitted: false }),
      }),
      readEvents: async () => [canceledEvent(operationId, { message: { task: { epoch: 3 } } })],
      readLedgerOutcome: async () => ledgerOutcome({
        outcomeKind: 'cancel',
        status: 'cancelled',
        commitSha: null,
        baseSha: null,
        externalEffectCommitted: false,
        boardEpoch: 1,
      }),
      publishOutcome: async () => { throw new Error('must not publish on epoch mismatch') },
    })
    assert.equal(res.state, 'unresolved')
    assert.equal(res.reason, 'outcome-epoch-mismatch')
    assert.equal(res.posted, 0)
    assert.equal(res.operatorChoices[0].boardEpoch, 3)
    assert.deepEqual(receipts.read(operationId).operatorChoices, res.operatorChoices)
  }

  // 2. task.epoch matches, but event.message.task.epoch disagrees
  {
    const { receipts, operationId } = await makeStore(t, {
      outcomeKind: 'cancel',
      externalEffectCommitted: false,
      commitSha: null,
      baseSha: null,
      boardEpoch: 1,
    })
    const res = await reconcileOutcome(receipts, operationId, {
      board: BOARD,
      readTask: async () => openBoardTask({
        state: 'canceled',
        epoch: 1,
        reason: cancelReasonFor(operationId, { externalEffectCommitted: false }),
      }),
      readEvents: async () => [canceledEvent(operationId, { message: { task: { epoch: 4 } } })],
      readLedgerOutcome: async () => ledgerOutcome({
        outcomeKind: 'cancel',
        status: 'cancelled',
        commitSha: null,
        baseSha: null,
        externalEffectCommitted: false,
        boardEpoch: 1,
      }),
      publishOutcome: async () => { throw new Error('must not publish') },
    })
    assert.equal(res.state, 'unresolved')
    assert.equal(res.reason, 'outcome-epoch-mismatch')
    assert.equal(res.operatorChoices[0].boardEpoch, 4)
    assert.deepEqual(receipts.read(operationId).operatorChoices, res.operatorChoices)
  }
})

test('prior-cycle events (at < prepared) are ignored without false outcome-ambiguous, while predate-only fails closed', async (t) => {
  // 1. Finish: prior-cycle completed event (at=1000) + post-prepare completed event (at=6000) -> proved-by-read
  {
    const { receipts, operationId } = await makeStore(t, { now: 5000 })
    const res = await reconcileOutcome(receipts, operationId, {
      board: BOARD,
      readTask: async () => openBoardTask({
        state: 'completed',
        epoch: 1,
        result: publishedTextFor(operationId, COMMIT_SHA, BASE_SHA),
      }),
      readEvents: async () => [
        completedEvent(operationId, { createdAt: new Date(1000).toISOString() }),
        completedEvent(operationId, { createdAt: new Date(6000).toISOString() }),
      ],
      readLedgerOutcome: async () => ledgerOutcome(),
      publishOutcome: async () => { throw new Error('must recover by read') },
      now: 7000,
    })
    assert.equal(res.state, 'published')
    assert.equal(res.reason, 'proved-by-read')
    assert.equal(res.posted, 0)
  }

  // 2. Cancel: prior-cycle canceled event (at=1000) + post-prepare canceled event (at=6000) -> proved-by-read
  {
    const { receipts, operationId } = await makeStore(t, {
      outcomeKind: 'cancel',
      externalEffectCommitted: false,
      commitSha: null,
      baseSha: null,
      now: 5000,
    })
    const res = await reconcileOutcome(receipts, operationId, {
      board: BOARD,
      readTask: async () => openBoardTask({
        state: 'canceled',
        epoch: 1,
        reason: cancelReasonFor(operationId, { externalEffectCommitted: false }),
      }),
      readEvents: async () => [
        canceledEvent(operationId, { createdAt: new Date(1000).toISOString() }),
        canceledEvent(operationId, { createdAt: new Date(6000).toISOString() }),
      ],
      readLedgerOutcome: async () => ledgerOutcome({
        outcomeKind: 'cancel',
        status: 'cancelled',
        commitSha: null,
        baseSha: null,
        externalEffectCommitted: false,
      }),
      publishOutcome: async () => { throw new Error('must recover by read') },
      now: 7000,
    })
    assert.equal(res.state, 'published')
    assert.equal(res.reason, 'proved-by-read')
    assert.equal(res.posted, 0)
  }

  // 3. Only predating event -> fails closed with outcome-predates-settlement; two post-prepare events -> outcome-ambiguous
  {
    const { receipts, operationId } = await makeStore(t, { now: 5000 })
    const predates = await reconcileOutcome(receipts, operationId, {
      board: BOARD,
      readTask: async () => openBoardTask({
        state: 'completed',
        epoch: 1,
        result: publishedTextFor(operationId, COMMIT_SHA, BASE_SHA),
      }),
      readEvents: async () => [completedEvent(operationId, { createdAt: new Date(1000).toISOString() })],
      readLedgerOutcome: async () => ledgerOutcome(),
      publishOutcome: async () => { throw new Error('must not publish') },
      now: 7000,
    })
    assert.equal(predates.state, 'unresolved')
    assert.equal(predates.reason, 'outcome-predates-settlement')

    const ambig = await reconcileOutcome(receipts, operationId, {
      board: BOARD,
      readTask: async () => openBoardTask({
        state: 'completed',
        epoch: 1,
        result: publishedTextFor(operationId, COMMIT_SHA, BASE_SHA),
      }),
      readEvents: async () => [
        completedEvent(operationId, { createdAt: new Date(6000).toISOString() }),
        completedEvent(operationId, { createdAt: new Date(6500).toISOString() }),
      ],
      readLedgerOutcome: async () => ledgerOutcome(),
      publishOutcome: async () => { throw new Error('must not publish') },
      now: 7000,
    })
    assert.equal(ambig.state, 'unresolved')
    assert.equal(ambig.reason, 'outcome-ambiguous')
  }
})

test('retry failure after prior observedBoardEpoch mismatch keeps reconcileOutcome().operatorChoices identical to store.read().operatorChoices', async (t) => {
  const { receipts, file, operationId } = await makeStore(t, { boardEpoch: 1 })

  // Step 1: First reconcile observes epoch 5 -> claim-lost, observedBoardEpoch = 5
  const first = await reconcileOutcome(receipts, operationId, {
    board: BOARD,
    readTask: async () => openBoardTask({ state: 'claimed', epoch: 5 }),
    readEvents: async () => [],
    readLedgerOutcome: async () => ledgerOutcome({ boardEpoch: 1 }),
    publishOutcome: async () => { throw new Error('must not publish on claim-lost') },
  })
  assert.equal(first.reason, 'claim-lost')
  assert.equal(first.operatorChoices[0].boardEpoch, 5)
  assert.deepEqual(receipts.read(operationId).operatorChoices, first.operatorChoices)

  // Step 2: Retry sees valid claim at epoch 1, reserves, and publishOutcome throws (outcome-publish-unknown)
  // Both reconcileOutcome() and store.read() MUST agree on boardEpoch: 1 (not stale observedBoardEpoch: 5!).
  const second = await reconcileOutcome(receipts, operationId, {
    board: BOARD,
    readTask: async () => openBoardTask({ state: 'claimed', epoch: 1 }),
    readEvents: async () => [],
    readLedgerOutcome: async () => ledgerOutcome({ boardEpoch: 1 }),
    publishOutcome: async () => { throw new Error('network lost') },
  })
  assert.equal(second.state, 'unresolved')
  assert.equal(second.reason, 'outcome-publish-unknown')
  assert.equal(second.operatorChoices[0].boardEpoch, 1)
  assert.deepEqual(receipts.read(operationId).operatorChoices, second.operatorChoices)

  receipts.close()
  const reopened = openCancelFinishReceipts(file)
  t.after(() => reopened.close())
  assert.deepEqual(reopened.read(operationId).operatorChoices, second.operatorChoices)
})
