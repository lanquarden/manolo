// The opt-in fault-injection run for the #100 **cancellation vs finish** terminal outcome race
// boundary. Standalone pilot script (no `*.test.mjs`, not part of `npm run check` or `npm run pilot`).
//
// Drives two real authorities over loopback HTTP and local SQLite:
//   * the pod's real Task ledger (`src/task-store.mjs`),
//   * the pinned `@vercel/board@0.75.0` over loopback HTTP (`POST /tasks/:id/complete`, `/cancel`).
//
//   node cancel-finish-recovery.mjs [--json] [--keep]
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'
import { openTaskStore } from '../../src/task-store.mjs'
import {
  OUTCOME_OPERATOR_ACTIONS,
  ledgerOutcomeFromTask,
  openCancelFinishReceipts,
  outcomeOperationIdentity,
  reconcileOutcome,
} from './cancel-finish-receipts.mjs'
import { newTokens, startBoard } from './server.mjs'

const args = new Set(process.argv.slice(2))
const keep = args.has('--keep')
const asJson = args.has('--json')

const CHANNEL = 'private/cancel-finish'
const BOARD = 'pilot-board:cancel-finish'
const ADA = 'pilot:user:ada'
const GRACE = 'pilot:user:grace'
const RECONCILER = ADA
const OWNER = 'ada'
const AGENT = 'pilot-agent'
const SCOPE = 'pilot-cancel-finish'

const COMMIT_1 = '1'.repeat(40)
const BASE_1 = 'a'.repeat(40)
const COMMIT_2 = '2'.repeat(40)
const BASE_2 = 'b'.repeat(40)
const COMMIT_3 = '3'.repeat(40)
const BASE_3 = 'c'.repeat(40)

const results = []
const scratch = []
const resources = []

function track(label, close, group = 'run') {
  const entry = { label, group, close, closed: false }
  resources.push(entry)
  return entry
}

async function closeTracked(group) {
  const failures = []
  for (const entry of [...resources].reverse()) {
    if (entry.closed || (group !== undefined && entry.group !== group)) continue
    entry.closed = true
    try {
      await entry.close()
    } catch (error) {
      failures.push(`${entry.label}: ${error?.name ?? 'Error'}`)
    }
  }
  return failures
}

const alive = (group) => resources.filter((entry) => !entry.closed && (group === undefined || entry.group === group))

function check(scope, name, ok, detail) {
  results.push({ scope, name, ok: Boolean(ok), ...(detail === undefined ? {} : { detail: String(detail).slice(0, 600) }) })
}

async function scenario(name, body) {
  try {
    await body()
  } catch (error) {
    check(name, 'scenario ran to the end', false, error.stack ?? error)
  }
}

async function scratchDir(name) {
  const dir = await mkdtemp(join(tmpdir(), `manolo-cancel-finish-${name}-`))
  scratch.push(dir)
  return dir
}

async function sqliteBytes(file) {
  const parts = []
  for (const name of [file, `${file}-wal`, `${file}-shm`]) {
    if (existsSync(name)) parts.push(await readFile(name, 'latin1'))
  }
  return parts.join('\n')
}

async function launchBoard({ dir, tokens, group = 'run' }) {
  let running
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      running = await startBoard({ dir, tokens })
      break
    } catch (error) {
      if (error?.code !== 'EADDRINUSE' || attempt === 4) throw error
      await sleep(10)
    }
  }
  track(`board ${running.url}`, () => running.close(), group)
  return running
}

function connect(getRunning) {
  const counter = { posts: 0, completes: 0, cancels: 0, reads: 0 }
  const call = async (who, method, path, body) => {
    const running = getRunning()
    if (method === 'GET') counter.reads += 1
    if (method === 'POST') {
      counter.posts += 1
      if (String(path).includes('/complete')) counter.completes += 1
      if (String(path).includes('/cancel')) counter.cancels += 1
    }
    const response = await fetch(`${running.url}${path}`, {
      method,
      headers: { authorization: `Bearer ${running.tokens[who]}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const text = await response.text()
    let json
    try {
      json = JSON.parse(text)
    } catch {
      json = { text }
    }
    return { status: response.status, json }
  }
  return {
    counter,
    call,
    async readTask(taskId, who = 'ada') {
      const answer = await call(who, 'GET', `/messages/${taskId}`)
      const message = answer.json?.message
      if (!message?.task) return undefined
      return { id: message.id, ...message.task }
    },
    async readEvents(who = 'ada', channel = CHANNEL) {
      const answer = await call(who, 'GET', `/events?channel=${channel}&after=0`)
      return answer.json?.events ?? []
    },
    async createClaimed({ text, channel = CHANNEL, actor = 'ada', lease = 300 }) {
      const created = await call('ada', 'POST', '/tasks', { channel, text })
      const task = created.json.task
      const claimed = await call(actor, 'POST', `/tasks/${task.id}/claim`, { lease })
      if (claimed.status !== 200) throw new Error(`the board did not claim the task: ${claimed.status}`)
      const claim = claimed.json.claim
      return { taskId: task.id, epoch: claim.epoch, token: claim.token, until: claim.until }
    },
    publishFinishAs(taskId, { epoch, token, who = 'ada', fault = 'none', secret = 'secret' }) {
      return async (_record, { resultText }) => {
        const answer = await call(who, 'POST', `/tasks/${taskId}/complete`, { epoch, token, result: resultText })
        if (fault === 'lose-ack') throw new Error(`reply lost after commit: ${secret}`)
        return answer
      }
    },
    publishCancelAs(taskId, { who = 'ada', fault = 'none', secret = 'secret' } = {}) {
      return async (_record, { cancelReason }) => {
        const answer = await call(who, 'POST', `/tasks/${taskId}/cancel`, { reason: cancelReason })
        if (fault === 'lose-ack') throw new Error(`reply lost after commit: ${secret}`)
        return answer
      }
    },
  }
}

async function setupChannel(call, channel = CHANNEL) {
  await call('ada', 'POST', '/grants', { principals: [{ kind: 'everyone' }], can: { [`${channel}/`]: [] } })
  await call('ada', 'POST', '/grants', { principals: [{ kind: 'user', userId: 'ada' }], can: { [`${channel}/`]: 'all' } })
  await call('ada', 'POST', '/grants', { principals: [{ kind: 'user', userId: 'grace' }], can: { [`${channel}/`]: ['read', 'post', 'label'] } })
  await call('ada', 'POST', '/channels', { path: channel })
}

const eventsOfType = (events, taskId, type) => (Array.isArray(events) ? events : [])
  .filter((event) => event?.type === type && String(event?.payload?.id) === String(taskId))

function openLedgerHandle(file, group = 'run') {
  const db = new DatabaseSync(file)
  const store = openTaskStore(db)
  let closed = false
  const handle = {
    db,
    store,
    get closed() { return closed },
    close() {
      if (closed) return
      closed = true
      try { db.close() } catch { /* already closed */ }
    },
  }
  track(`ledger ${file}`, handle.close, group)
  return handle
}

function openReceiptsHandle(file, group = 'run') {
  const receipts = openCancelFinishReceipts(file)
  track(`cancel-finish receipts ${file}`, () => receipts.close(), group)
  return receipts
}

function startRunningTask(ledger, { key, submissionId, now = Date.now() }) {
  const task = ledger.store.create({
    owner: OWNER,
    agent: AGENT,
    scope: SCOPE,
    originTurnId: `turn-${key}`,
    title: `Task ${key}`,
    input: `WORK ${key}`,
    key,
    now,
  })
  const claimed = ledger.store.claim(now)
  if (!claimed || claimed.id !== task.id) throw new Error('ledger failed to claim fresh task')
  ledger.store.beginAdmission({ taskId: task.id, executionId: claimed.execution_id, now: now + 1 })
  ledger.store.recordAdmission({ taskId: task.id, executionId: claimed.execution_id, submissionId, now: now + 2 })
  return { taskId: task.id, executionId: claimed.execution_id, submissionId }
}

// -------------------------------------------------------------------------------------------------
// Scenario 1: Finish wins race against Cancel
// Two concurrent handles race finish (with verified commit/base) and cancel against real Task ledger.
// -------------------------------------------------------------------------------------------------
async function scenarioFinishWinsRace(board) {
  const scope = 'finish-wins-race'
  const dir = await scratchDir('s1')
  const tasksFile = join(dir, 'tasks.sqlite')
  const receiptsFile = join(dir, 'outcomes.sqlite')
  const hFinish = openLedgerHandle(tasksFile)
  const hCancel = openLedgerHandle(tasksFile)
  const rFinish = openReceiptsHandle(receiptsFile)
  const rCancel = openReceiptsHandle(receiptsFile)
  const now = Date.now()

  const run = startRunningTask(hFinish, { key: 's1-task', submissionId: 's1-sub-1', now })
  const boardClaim = await board.createClaimed({ text: 's1 finish wins race' })

  // Concurrent race: finish commits first on the ledger, cancel arrives right behind and is refused 409.
  let finishErr
  let cancelErr
  const finishPromise = (async () => {
    try {
      hFinish.store.acceptFinish({
        taskId: run.taskId,
        executionId: run.executionId,
        submissionId: run.submissionId,
        summary: 'Verified handoff commit ready.',
        evidence: { commit: COMMIT_1, base: BASE_1 },
        key: 's1:finish',
        now: now + 10,
      })
      hFinish.store.settle({
        taskId: run.taskId,
        executionId: run.executionId,
        submissionId: run.submissionId,
        outcome: 'done',
        summary: 'Verified handoff commit ready.',
        key: 's1:done',
        now: now + 11,
      })
    } catch (error) {
      finishErr = error
    }
  })()

  const cancelPromise = (async () => {
    await Promise.resolve()
    try {
      hCancel.store.cancel(SCOPE, run.taskId, now + 12)
    } catch (error) {
      cancelErr = error
    }
  })()

  await Promise.all([finishPromise, cancelPromise])
  const taskView = hFinish.store.get(SCOPE, run.taskId)
  check(scope, 'finish wins ledger atomically and cancel is refused with 409',
    !finishErr && taskView?.status === 'done'
      && taskView?.handoff?.commit === COMMIT_1 && taskView?.handoff?.base === BASE_1
      && cancelErr?.statusCode === 409,
    `status=${taskView?.status}, cancelStatus=${cancelErr?.statusCode}`)

  // Prepare both competing outcomes in the receipt store: finish wins, cancel gets 409 outcome-conflict.
  const finishOp = rFinish.prepare({
    board: BOARD,
    boardTaskId: boardClaim.taskId,
    taskId: run.taskId,
    executionId: run.executionId,
    submissionId: run.submissionId,
    outcomeKind: 'finish',
    commitSha: COMMIT_1,
    baseSha: BASE_1,
    externalEffectCommitted: true,
    claimGeneration: 1,
    boardEpoch: boardClaim.epoch,
    reconciler: RECONCILER,
    now: Date.now(),
  })

  let cancelPrepareErr
  try {
    rCancel.prepare({
      board: BOARD,
      boardTaskId: boardClaim.taskId,
      taskId: run.taskId,
      executionId: run.executionId,
      submissionId: run.submissionId,
      outcomeKind: 'cancel',
      commitSha: COMMIT_1,
      baseSha: BASE_1,
      externalEffectCommitted: true,
      claimGeneration: 1,
      boardEpoch: boardClaim.epoch,
      reconciler: RECONCILER,
      now: Date.now(),
    })
  } catch (error) {
    cancelPrepareErr = error
  }

  const opCancelId = outcomeOperationIdentity({
    board: BOARD,
    boardTaskId: boardClaim.taskId,
    taskId: run.taskId,
    executionId: run.executionId,
    outcomeKind: 'cancel',
  })

  const completesBefore = board.counter.completes
  const cancelsBefore = board.counter.cancels

  const [resFinish, resCancel] = await Promise.all([
    reconcileOutcome(rFinish, finishOp.operationId, {
      board: BOARD,
      readTask: () => board.readTask(boardClaim.taskId),
      readEvents: () => board.readEvents(),
      readLedgerOutcome: async () => ledgerOutcomeFromTask(hFinish.store.get(SCOPE, run.taskId), {
        executionId: run.executionId,
        submissionId: run.submissionId,
        externalEffectCommitted: true,
        claimGeneration: 1,
        boardEpoch: boardClaim.epoch,
      }),
      publishOutcome: board.publishFinishAs(boardClaim.taskId, { epoch: boardClaim.epoch, token: boardClaim.token }),
      now: Date.now(),
    }),
    reconcileOutcome(rCancel, opCancelId, {
      board: BOARD,
      boardTaskId: boardClaim.taskId,
      taskId: run.taskId,
      executionId: run.executionId,
      outcomeKind: 'cancel',
      externalEffectCommitted: true,
      readTask: () => board.readTask(boardClaim.taskId),
      readEvents: () => board.readEvents(),
      readLedgerOutcome: async () => ledgerOutcomeFromTask(hCancel.store.get(SCOPE, run.taskId), {
        executionId: run.executionId,
        submissionId: run.submissionId,
        externalEffectCommitted: true,
        claimGeneration: 1,
        boardEpoch: boardClaim.epoch,
      }),
      publishOutcome: board.publishCancelAs(boardClaim.taskId),
      now: Date.now(),
    }),
  ])

  const boardAfter = await board.readTask(boardClaim.taskId)
  const eventsAfter = await board.readEvents()
  const attempts = rFinish.attemptsFor({
    board: BOARD,
    boardTaskId: boardClaim.taskId,
    taskId: run.taskId,
    executionId: run.executionId,
  })
  const hasWinningAttempt = attempts.some((a) => a.outcomeKind === 'finish' && a.outcome === 'published')
  const hasRejectedCancel = attempts.some((a) => a.outcomeKind === 'cancel' && a.outcome === 'rejected' && a.reason === 'outcome-conflict')

  check(scope, 'Board receives 1 completion write, conflicting cancel is rejected 409 with 0 cancel writes',
    resFinish.state === 'published' && resFinish.reason === 'proved-by-write' && resFinish.posted === 1
      && cancelPrepareErr?.statusCode === 409 && cancelPrepareErr?.code === 'outcome-conflict'
      && resCancel.statusCode === 409 && resCancel.reason === 'outcome-conflict' && resCancel.posted === 0
      && board.counter.completes - completesBefore === 1 && board.counter.cancels - cancelsBefore === 0
      && boardAfter?.state === 'completed'
      && eventsOfType(eventsAfter, boardClaim.taskId, 'task.completed').length === 1
      && eventsOfType(eventsAfter, boardClaim.taskId, 'task.canceled').length === 0,
    `finish=${resFinish.state}/${resFinish.reason}, cancel=${resCancel.statusCode}/${resCancel.reason}`)

  check(scope, 'outcome_attempts records BOTH winning finish and rejected cancel visibly',
    hasWinningAttempt && hasRejectedCancel,
    attempts.map((a) => `${a.outcomeKind}:${a.kind}:${a.outcome}:${a.reason}`).join(' | '))

  rFinish.close()
  rCancel.close()
  hFinish.close()
  hCancel.close()
}

// -------------------------------------------------------------------------------------------------
// Scenario 2: Cancel wins race against Finish, with already-committed external effect
// Honors: "Cancellation stops progression. It cannot undo an effect already committed outside Manolo."
// -------------------------------------------------------------------------------------------------
async function scenarioCancelWinsWithExternalCommit(board) {
  const scope = 'cancel-wins-external'
  const dir = await scratchDir('s2')
  const tasksFile = join(dir, 'tasks.sqlite')
  const receiptsFile = join(dir, 'outcomes.sqlite')
  const hCancel = openLedgerHandle(tasksFile)
  const hFinish = openLedgerHandle(tasksFile)
  const rCancel = openReceiptsHandle(receiptsFile)
  const rFinish = openReceiptsHandle(receiptsFile)
  const now = Date.now()

  const run = startRunningTask(hCancel, { key: 's2-task', submissionId: 's2-sub-1', now })
  const boardClaim = await board.createClaimed({ text: 's2 cancel wins with external commit' })

  // Cancel wins on the real Task ledger while an external git commit (COMMIT_2 on BASE_2) already happened.
  let cancelResult
  let finishErr
  const cancelPromise = (async () => {
    cancelResult = hCancel.store.cancel(SCOPE, run.taskId, now + 10)
  })()
  const finishPromise = (async () => {
    await Promise.resolve()
    try {
      hFinish.store.acceptFinish({
        taskId: run.taskId,
        executionId: run.executionId,
        submissionId: run.submissionId,
        summary: 'Late finish after cancel.',
        evidence: { commit: COMMIT_2, base: BASE_2 },
        key: 's2:finish',
        now: now + 12,
      })
    } catch (error) {
      finishErr = error
    }
  })()
  await Promise.all([cancelPromise, finishPromise])

  const ledgerAfterCancel = hCancel.store.get(SCOPE, run.taskId)
  check(scope, 'cancel wins ledger with abortPending=true and late acceptFinish is refused 409',
    cancelResult?.task?.status === 'cancelled' && cancelResult?.abortPending === true
      && ledgerAfterCancel?.status === 'cancelled' && ledgerAfterCancel?.abortPending === true
      && finishErr?.statusCode === 409,
    `status=${ledgerAfterCancel?.status}, abortPending=${ledgerAfterCancel?.abortPending}, finishErr=${finishErr?.statusCode}`)

  const cancelOp = rCancel.prepare({
    board: BOARD,
    boardTaskId: boardClaim.taskId,
    taskId: run.taskId,
    executionId: run.executionId,
    submissionId: run.submissionId,
    outcomeKind: 'cancel',
    commitSha: COMMIT_2,
    baseSha: BASE_2,
    externalEffectCommitted: true,
    claimGeneration: 1,
    boardEpoch: boardClaim.epoch,
    reconciler: RECONCILER,
    now: Date.now(),
  })

  let finishPrepareErr
  try {
    rFinish.prepare({
      board: BOARD,
      boardTaskId: boardClaim.taskId,
      taskId: run.taskId,
      executionId: run.executionId,
      submissionId: run.submissionId,
      outcomeKind: 'finish',
      commitSha: COMMIT_2,
      baseSha: BASE_2,
      externalEffectCommitted: true,
      claimGeneration: 1,
      boardEpoch: boardClaim.epoch,
      reconciler: RECONCILER,
      now: Date.now(),
    })
  } catch (error) {
    finishPrepareErr = error
  }

  const completesBefore = board.counter.completes
  const cancelsBefore = board.counter.cancels

  const resCancel = await reconcileOutcome(rCancel, cancelOp.operationId, {
    board: BOARD,
    readTask: () => board.readTask(boardClaim.taskId),
    readEvents: () => board.readEvents(),
    readLedgerOutcome: async () => ledgerOutcomeFromTask(hCancel.store.get(SCOPE, run.taskId), {
      executionId: run.executionId,
      submissionId: run.submissionId,
      commitSha: COMMIT_2,
      baseSha: BASE_2,
      externalEffectCommitted: true,
      claimGeneration: 1,
      boardEpoch: boardClaim.epoch,
    }),
    publishOutcome: board.publishCancelAs(boardClaim.taskId),
    now: Date.now(),
  })

  // Discharge abort debt after cancellation stop confirmed; externalEffectCommitted remains visible on receipt.
  const discharged = hCancel.store.dischargeAbort({ taskId: run.taskId, reason: 'aborted', now: now + 40 })
  const persistedReceipt = rCancel.read(cancelOp.operationId)
  const boardAfter = await board.readTask(boardClaim.taskId)
  const eventsAfter = await board.readEvents()
  const attempts = rCancel.attemptsFor({
    board: BOARD,
    boardTaskId: boardClaim.taskId,
    taskId: run.taskId,
    executionId: run.executionId,
  })

  check(scope, 'Board receives 1 cancel write, finish is rejected 409 (0 finish writes), and externalEffectCommitted + abortPending remain visible',
    resCancel.state === 'published' && resCancel.reason === 'proved-by-write' && resCancel.posted === 1
      && resCancel.externalEffectCommitted === true && resCancel.abortPending === true
      && resCancel.commitSha === COMMIT_2 && resCancel.baseSha === BASE_2
      && persistedReceipt?.externalEffectCommitted === true && persistedReceipt?.commitSha === COMMIT_2
      && finishPrepareErr?.statusCode === 409 && finishPrepareErr?.code === 'outcome-conflict'
      && board.counter.cancels - cancelsBefore === 1 && board.counter.completes - completesBefore === 0
      && boardAfter?.state === 'canceled'
      && String(boardAfter?.reason ?? '').includes(`external-commit=${COMMIT_2}`)
      && eventsOfType(eventsAfter, boardClaim.taskId, 'task.canceled').length === 1
      && eventsOfType(eventsAfter, boardClaim.taskId, 'task.completed').length === 0
      && discharged === true
      && attempts.some((a) => a.outcomeKind === 'cancel' && a.outcome === 'published' && a.externalEffectCommitted === true)
      && attempts.some((a) => a.outcomeKind === 'finish' && a.outcome === 'rejected' && a.reason === 'outcome-conflict'),
    `cancel=${resCancel.state}, ext=${resCancel.externalEffectCommitted}, abortPending=${resCancel.abortPending}`)

  rCancel.close()
  rFinish.close()
  hCancel.close()
  hFinish.close()
}

// -------------------------------------------------------------------------------------------------
// Scenario 3: Lost ack & crash mid-`publishing` during race
// -------------------------------------------------------------------------------------------------
async function scenarioCrashAndLostAck(board) {
  const scope = 'crash-and-lost-ack'

  // 3a. Crash mid-`publishing` before Board commit -> cleans stale marker, publishes 1 write.
  {
    const dir = await scratchDir('s3a')
    const tasksFile = join(dir, 'tasks.sqlite')
    const receiptsFile = join(dir, 'outcomes.sqlite')
    const ledger = openLedgerHandle(tasksFile)
    const receipts1 = openReceiptsHandle(receiptsFile)
    const now = Date.now()
    const run = startRunningTask(ledger, { key: 's3a-task', submissionId: 's3a-sub-1', now })
    ledger.store.acceptFinish({
      taskId: run.taskId, executionId: run.executionId, submissionId: run.submissionId,
      summary: '3a done', evidence: { commit: COMMIT_1, base: BASE_1 }, key: 's3a:fin', now: now + 5,
    })
    ledger.store.settle({
      taskId: run.taskId, executionId: run.executionId, submissionId: run.submissionId,
      outcome: 'done', summary: '3a done', key: 's3a:done', now: now + 6,
    })
    const boardClaim = await board.createClaimed({ text: 's3a crash mid publishing' })
    const op = receipts1.prepare({
      board: BOARD, boardTaskId: boardClaim.taskId, taskId: run.taskId, executionId: run.executionId,
      submissionId: run.submissionId, outcomeKind: 'finish', commitSha: COMMIT_1, baseSha: BASE_1,
      externalEffectCommitted: true, claimGeneration: 1, boardEpoch: boardClaim.epoch, reconciler: RECONCILER, now: Date.now(),
    })

    // Crash mid-`publishing` before Board write.
    receipts1.claim(op.operationId)
    receipts1.close()

    const receipts2 = openReceiptsHandle(receiptsFile)
    let competingCancelErr
    try {
      receipts2.prepare({
        board: BOARD, boardTaskId: boardClaim.taskId, taskId: run.taskId, executionId: run.executionId,
        submissionId: run.submissionId, outcomeKind: 'cancel', commitSha: COMMIT_1, baseSha: BASE_1,
        externalEffectCommitted: true, claimGeneration: 1, boardEpoch: boardClaim.epoch, reconciler: RECONCILER, now: Date.now(),
      })
    } catch (error) {
      competingCancelErr = error
    }

    const completesBefore = board.counter.completes
    const repaired = await reconcileOutcome(receipts2, op.operationId, {
      board: BOARD,
      readTask: () => board.readTask(boardClaim.taskId),
      readEvents: () => board.readEvents(),
      readLedgerOutcome: async () => ledgerOutcomeFromTask(ledger.store.get(SCOPE, run.taskId), {
        executionId: run.executionId, submissionId: run.submissionId, externalEffectCommitted: true, claimGeneration: 1, boardEpoch: boardClaim.epoch,
      }),
      publishOutcome: board.publishFinishAs(boardClaim.taskId, { epoch: boardClaim.epoch, token: boardClaim.token }),
      now: Date.now(),
    })

    check(scope, 'crash mid-publishing before Board commit recovers cleanly with 1 write and rejects competing cancel',
      repaired.state === 'published' && repaired.reason === 'proved-by-write' && repaired.posted === 1
        && board.counter.completes - completesBefore === 1
        && competingCancelErr?.statusCode === 409
        && eventsOfType(await board.readEvents(), boardClaim.taskId, 'task.completed').length === 1,
      `${repaired.state} ${repaired.reason}`)

    receipts2.close()
    ledger.close()
  }

  // 3b. Lost ack after Board commit -> recovers via `proved-by-read` (0 duplicate writes, 0 secret leaks).
  {
    const dir = await scratchDir('s3b')
    const tasksFile = join(dir, 'tasks.sqlite')
    const receiptsFile = join(dir, 'outcomes.sqlite')
    const secret = 'PILOT-SECRET-CANCEL-FINISH-100'
    const ledger = openLedgerHandle(tasksFile)
    const receipts1 = openReceiptsHandle(receiptsFile)
    const now = Date.now()
    const run = startRunningTask(ledger, { key: 's3b-task', submissionId: 's3b-sub-1', now })
    ledger.store.acceptFinish({
      taskId: run.taskId, executionId: run.executionId, submissionId: run.submissionId,
      summary: '3b done', evidence: { commit: COMMIT_3, base: BASE_3 }, key: 's3b:fin', now: now + 5,
    })
    ledger.store.settle({
      taskId: run.taskId, executionId: run.executionId, submissionId: run.submissionId,
      outcome: 'done', summary: '3b done', key: 's3b:done', now: now + 6,
    })
    const boardClaim = await board.createClaimed({ text: 's3b lost ack' })
    const op = receipts1.prepare({
      board: BOARD, boardTaskId: boardClaim.taskId, taskId: run.taskId, executionId: run.executionId,
      submissionId: run.submissionId, outcomeKind: 'finish', commitSha: COMMIT_3, baseSha: BASE_3,
      externalEffectCommitted: true, claimGeneration: 1, boardEpoch: boardClaim.epoch, reconciler: RECONCILER, now: Date.now(),
    })

    const lost = await reconcileOutcome(receipts1, op.operationId, {
      board: BOARD,
      readTask: () => board.readTask(boardClaim.taskId),
      readEvents: () => board.readEvents(),
      readLedgerOutcome: async () => ledgerOutcomeFromTask(ledger.store.get(SCOPE, run.taskId), {
        executionId: run.executionId, submissionId: run.submissionId, externalEffectCommitted: true, claimGeneration: 1, boardEpoch: boardClaim.epoch,
      }),
      publishOutcome: board.publishFinishAs(boardClaim.taskId, { epoch: boardClaim.epoch, token: boardClaim.token, fault: 'lose-ack', secret }),
      now: Date.now(),
    })
    receipts1.close()

    const receipts2 = openReceiptsHandle(receiptsFile)
    let competingErr
    try {
      receipts2.prepare({
        board: BOARD, boardTaskId: boardClaim.taskId, taskId: run.taskId, executionId: run.executionId,
        submissionId: run.submissionId, outcomeKind: 'cancel', commitSha: COMMIT_3, baseSha: BASE_3,
        externalEffectCommitted: true, claimGeneration: 1, boardEpoch: boardClaim.epoch, reconciler: RECONCILER, now: Date.now(),
      })
    } catch (error) {
      competingErr = error
    }

    const completesBefore = board.counter.completes
    const byRead = await reconcileOutcome(receipts2, op.operationId, {
      board: BOARD,
      readTask: () => board.readTask(boardClaim.taskId),
      readEvents: () => board.readEvents(),
      readLedgerOutcome: async () => ledgerOutcomeFromTask(ledger.store.get(SCOPE, run.taskId), {
        executionId: run.executionId, submissionId: run.submissionId, externalEffectCommitted: true, claimGeneration: 1, boardEpoch: boardClaim.epoch,
      }),
      publishOutcome: async () => { throw new Error('must not publish a duplicate completion') },
      now: Date.now(),
    })
    const rawBytes = await sqliteBytes(receiptsFile)

    check(scope, 'lost ack recovers via proved-by-read with 0 duplicate writes, 409 on competing cancel, and 0 secret leaks',
      lost.state === 'unresolved' && lost.reason === 'outcome-publish-unknown' && lost.posted === 1
        && byRead.state === 'published' && byRead.reason === 'proved-by-read' && byRead.posted === 0
        && board.counter.completes - completesBefore === 0
        && competingErr?.statusCode === 409
        && eventsOfType(await board.readEvents(), boardClaim.taskId, 'task.completed').length === 1
        && !rawBytes.includes(secret) && !JSON.stringify(lost).includes(secret),
      `${lost.reason} -> ${byRead.reason}`)

    receipts2.close()
    ledger.close()
  }
}

// -------------------------------------------------------------------------------------------------
// Scenario 4: Stale claim / Board conflict & outage operatorChoices
// -------------------------------------------------------------------------------------------------
async function scenarioConflictAndOutage() {
  const scope = 'conflict-and-outage'
  const boardDir = await scratchDir('s4-board')
  const podDir = await scratchDir('s4-pod')
  const tokens = newTokens(['ada', 'grace'])
  let running = await launchBoard({ dir: boardDir, tokens, group: 's4' })
  const port1 = new URL(running.url).port
  const client1 = connect(() => running)
  await setupChannel(client1.call)

  const tasksFile = join(podDir, 'tasks.sqlite')
  const receiptsFile = join(podDir, 'outcomes.sqlite')
  const ledger = openLedgerHandle(tasksFile, 's4')
  const receipts = openReceiptsHandle(receiptsFile, 's4')
  const now = Date.now()

  // 4a. Board outage during reconciliation -> board-unreachable + safe operatorChoices -> restart on new port -> recovers.
  const r4a = startRunningTask(ledger, { key: 's4a-task', submissionId: 's4a-sub', now })
  ledger.store.acceptFinish({
    taskId: r4a.taskId, executionId: r4a.executionId, submissionId: r4a.submissionId,
    summary: '4a done', evidence: { commit: COMMIT_1, base: BASE_1 }, key: 's4a:fin', now: now + 5,
  })
  ledger.store.settle({
    taskId: r4a.taskId, executionId: r4a.executionId, submissionId: r4a.submissionId,
    outcome: 'done', summary: '4a done', key: 's4a:done', now: now + 6,
  })
  const c4a = await client1.createClaimed({ text: 's4a outage task' })
  const op4a = receipts.prepare({
    board: BOARD, boardTaskId: c4a.taskId, taskId: r4a.taskId, executionId: r4a.executionId,
    submissionId: r4a.submissionId, outcomeKind: 'finish', commitSha: COMMIT_1, baseSha: BASE_1,
    externalEffectCommitted: true, claimGeneration: 1, boardEpoch: c4a.epoch, reconciler: RECONCILER, now: Date.now(),
  })

  // Also prepare 4b (Board already canceled vs local finish) and 4b-rev (Board already completed vs local cancel) and 4c (foreign claim & foreign completion) before closing.
  const r4b = startRunningTask(ledger, { key: 's4b-task', submissionId: 's4b-sub', now: now + 20 })
  ledger.store.acceptFinish({
    taskId: r4b.taskId, executionId: r4b.executionId, submissionId: r4b.submissionId,
    summary: '4b done', evidence: { commit: COMMIT_2, base: BASE_2 }, key: 's4b:fin', now: now + 25,
  })
  ledger.store.settle({
    taskId: r4b.taskId, executionId: r4b.executionId, submissionId: r4b.submissionId,
    outcome: 'done', summary: '4b done', key: 's4b:done', now: now + 26,
  })
  const c4b = await client1.createClaimed({ text: 's4b conflict on board' })
  await client1.call('ada', 'POST', `/tasks/${c4b.taskId}/cancel`, { reason: 'board-side-cancel' })
  const op4b = receipts.prepare({
    board: BOARD, boardTaskId: c4b.taskId, taskId: r4b.taskId, executionId: r4b.executionId,
    submissionId: r4b.submissionId, outcomeKind: 'finish', commitSha: COMMIT_2, baseSha: BASE_2,
    externalEffectCommitted: true, claimGeneration: 1, boardEpoch: c4b.epoch, reconciler: RECONCILER, now: Date.now(),
  })

  const r4bRev = startRunningTask(ledger, { key: 's4b-rev-task', submissionId: 's4b-rev-sub', now: now + 28 })
  ledger.store.cancel(SCOPE, r4bRev.taskId, now + 29)
  const c4bRev = await client1.createClaimed({ text: 's4b reverse conflict on board' })
  await client1.call('ada', 'POST', `/tasks/${c4bRev.taskId}/complete`, {
    epoch: c4bRev.epoch, token: c4bRev.token, result: 'board-side-completed',
  })
  const op4bRev = receipts.prepare({
    board: BOARD, boardTaskId: c4bRev.taskId, taskId: r4bRev.taskId, executionId: r4bRev.executionId,
    submissionId: r4bRev.submissionId, outcomeKind: 'cancel', commitSha: null, baseSha: null,
    externalEffectCommitted: false, claimGeneration: 1, boardEpoch: c4bRev.epoch, reconciler: RECONCILER, now: Date.now(),
  })

  // 4c. Co-owned channel where grace claims epoch 2 (claim-lost for ada epoch 1) and later completes (outcome-foreign).
  const SHARED_CH = 'private/cancel-finish-shared'
  await client1.call('ada', 'POST', '/grants', { principals: [{ kind: 'user', userId: 'ada' }], can: { [`${SHARED_CH}/`]: 'all' } })
  await client1.call('ada', 'POST', '/grants', { principals: [{ kind: 'user', userId: 'grace' }], can: { [`${SHARED_CH}/`]: ['read', 'post', 'label', 'task'] } })
  await client1.call('ada', 'POST', '/channels', { path: SHARED_CH })

  const r4c = startRunningTask(ledger, { key: 's4c-task', submissionId: 's4c-sub', now: now + 40 })
  ledger.store.acceptFinish({
    taskId: r4c.taskId, executionId: r4c.executionId, submissionId: r4c.submissionId,
    summary: '4c done', evidence: { commit: COMMIT_3, base: BASE_3 }, key: 's4c:fin', now: now + 45,
  })
  ledger.store.settle({
    taskId: r4c.taskId, executionId: r4c.executionId, submissionId: r4c.submissionId,
    outcome: 'done', summary: '4c done', key: 's4c:done', now: now + 46,
  })
  const c4c = await client1.createClaimed({ text: 's4c claim lost then foreign', channel: SHARED_CH, actor: 'ada' })
  // Ada releases and grace claims at epoch 2.
  await client1.call('ada', 'POST', `/tasks/${c4c.taskId}/release`, { epoch: c4c.epoch, token: c4c.token })
  const graceClaim = (await client1.call('grace', 'POST', `/tasks/${c4c.taskId}/claim`, { lease: 300 })).json.claim
  const op4c = receipts.prepare({
    board: BOARD, boardTaskId: c4c.taskId, taskId: r4c.taskId, executionId: r4c.executionId,
    submissionId: r4c.submissionId, outcomeKind: 'finish', commitSha: COMMIT_3, baseSha: BASE_3,
    externalEffectCommitted: true, claimGeneration: 1, boardEpoch: c4c.epoch, reconciler: RECONCILER, now: Date.now(),
  })

  // Outage!
  await running.close()

  const duringOutage = await reconcileOutcome(receipts, op4a.operationId, {
    board: BOARD,
    readTask: () => client1.readTask(c4a.taskId),
    readEvents: () => client1.readEvents(),
    readLedgerOutcome: async () => ledgerOutcomeFromTask(ledger.store.get(SCOPE, r4a.taskId), {
      executionId: r4a.executionId, submissionId: r4a.submissionId, externalEffectCommitted: true, claimGeneration: 1, boardEpoch: c4a.epoch,
    }),
    publishOutcome: async () => { throw new Error('must not publish during outage') },
    now: Date.now(),
  })
  const retryChoice = duringOutage.operatorChoices.find((c) => c.action === 'retry-reconcile')
  check(scope, 'Board outage fails closed with board-unreachable and operatorChoices matching store.read()',
    duringOutage.state === 'unresolved' && duringOutage.reason === 'board-unreachable' && duringOutage.posted === 0
      && retryChoice?.operationId === op4a.operationId
      && JSON.stringify(receipts.read(op4a.operationId).operatorChoices) === JSON.stringify(duringOutage.operatorChoices)
      && duringOutage.operatorChoices.every((c) => OUTCOME_OPERATOR_ACTIONS.includes(c.action)),
    `${duringOutage.state} ${duringOutage.reason}`)

  // Restart Board on a NEW ephemeral port.
  running = await launchBoard({ dir: boardDir, tokens, group: 's4' })
  const port2 = new URL(running.url).port
  const client2 = connect(() => running)

  const recovered = await reconcileOutcome(receipts, retryChoice.operationId, {
    board: BOARD,
    readTask: () => client2.readTask(c4a.taskId),
    readEvents: () => client2.readEvents(),
    readLedgerOutcome: async () => ledgerOutcomeFromTask(ledger.store.get(SCOPE, r4a.taskId), {
      executionId: r4a.executionId, submissionId: r4a.submissionId, externalEffectCommitted: true, claimGeneration: 1, boardEpoch: c4a.epoch,
    }),
    publishOutcome: client2.publishFinishAs(c4a.taskId, { epoch: c4a.epoch, token: c4a.token }),
    now: Date.now(),
  })
  check(scope, 'Board restarts on new port while operationId stays identical and retry-reconcile recovers with 1 write',
    port1 !== port2 && recovered.state === 'published' && recovered.reason === 'proved-by-write' && recovered.posted === 1,
    `port1=${port1}, port2=${port2}, ${recovered.state}/${recovered.reason}`)

  // Check 4b: conflicting Board terminal state (outcome-conflict-on-board) in both directions
  const completes4b = client2.counter.completes
  const cancels4b = client2.counter.cancels
  const res4b = await reconcileOutcome(receipts, op4b.operationId, {
    board: BOARD,
    readTask: () => client2.readTask(c4b.taskId),
    readEvents: () => client2.readEvents(),
    readLedgerOutcome: async () => ledgerOutcomeFromTask(ledger.store.get(SCOPE, r4b.taskId), {
      executionId: r4b.executionId, submissionId: r4b.submissionId, externalEffectCommitted: true, claimGeneration: 1, boardEpoch: c4b.epoch,
    }),
    publishOutcome: async () => { throw new Error('must not publish over canceled Board task') },
    now: Date.now(),
  })
  const res4bRev = await reconcileOutcome(receipts, op4bRev.operationId, {
    board: BOARD,
    readTask: () => client2.readTask(c4bRev.taskId),
    readEvents: () => client2.readEvents(),
    readLedgerOutcome: async () => ledgerOutcomeFromTask(ledger.store.get(SCOPE, r4bRev.taskId), {
      executionId: r4bRev.executionId, submissionId: r4bRev.submissionId, externalEffectCommitted: false, claimGeneration: 1, boardEpoch: c4bRev.epoch,
    }),
    publishOutcome: async () => { throw new Error('must not publish cancel over completed Board task') },
    now: Date.now(),
  })
  check(scope, 'conflicting Board terminal state fails closed with outcome-conflict-on-board (409) and 0 writes',
    res4b.state === 'unresolved' && res4b.reason === 'outcome-conflict-on-board'
      && res4b.statusCode === 409 && res4b.posted === 0
      && res4bRev.state === 'unresolved' && res4bRev.reason === 'outcome-conflict-on-board'
      && res4bRev.statusCode === 409 && res4bRev.posted === 0
      && client2.counter.completes === completes4b && client2.counter.cancels === cancels4b
      && JSON.stringify(receipts.read(op4b.operationId).operatorChoices) === JSON.stringify(res4b.operatorChoices)
      && JSON.stringify(receipts.read(op4bRev.operationId).operatorChoices) === JSON.stringify(res4bRev.operatorChoices)
      && res4b.operatorChoices.some((c) => c.action === 'inspect-board-outcome'),
    `${res4b.state} ${res4b.reason} / ${res4bRev.reason}`)

  // Check 4c-1: claim-lost at epoch 2 with observedBoardEpoch persisted
  const claimLostRes = await reconcileOutcome(receipts, op4c.operationId, {
    board: BOARD,
    readTask: () => client2.readTask(c4c.taskId),
    readEvents: () => client2.readEvents('ada', SHARED_CH),
    readLedgerOutcome: async () => ledgerOutcomeFromTask(ledger.store.get(SCOPE, r4c.taskId), {
      executionId: r4c.executionId, submissionId: r4c.submissionId, externalEffectCommitted: true, claimGeneration: 1, boardEpoch: c4c.epoch,
    }),
    publishOutcome: async () => { throw new Error('must not publish when claim lost') },
    now: Date.now(),
  })
  check(scope, 'lost claim at epoch 2 fails closed with claim-lost and matching operatorChoices',
    claimLostRes.state === 'unresolved' && claimLostRes.reason === 'claim-lost' && claimLostRes.posted === 0
      && receipts.read(op4c.operationId).observedBoardEpoch === 2
      && claimLostRes.operatorChoices.some((c) => c.action === 'reclaim-board-task')
      && JSON.stringify(receipts.read(op4c.operationId).operatorChoices) === JSON.stringify(claimLostRes.operatorChoices),
    `${claimLostRes.reason} epoch=${receipts.read(op4c.operationId).observedBoardEpoch}`)

  // Check 4c-2: grace completes on Board -> outcome-foreign with 0 writes
  await client2.call('grace', 'POST', `/tasks/${c4c.taskId}/complete`, {
    epoch: graceClaim.epoch, token: graceClaim.token, result: 'grace completed',
  })
  const foreignRes = await reconcileOutcome(receipts, op4c.operationId, {
    board: BOARD,
    readTask: () => client2.readTask(c4c.taskId),
    readEvents: () => client2.readEvents('ada', SHARED_CH),
    readLedgerOutcome: async () => ledgerOutcomeFromTask(ledger.store.get(SCOPE, r4c.taskId), {
      executionId: r4c.executionId, submissionId: r4c.submissionId, externalEffectCommitted: true, claimGeneration: 1, boardEpoch: c4c.epoch,
    }),
    publishOutcome: async () => { throw new Error('must not publish over foreign completion') },
    now: Date.now(),
  })
  check(scope, 'foreign actor completion fails closed with outcome-foreign and matching operatorChoices',
    foreignRes.state === 'unresolved' && foreignRes.reason === 'outcome-foreign' && foreignRes.posted === 0
      && receipts.read(op4c.operationId).observedBoardEpoch === 2
      && foreignRes.operatorChoices.some((c) => c.action === 'inspect-board-outcome')
      && JSON.stringify(receipts.read(op4c.operationId).operatorChoices) === JSON.stringify(foreignRes.operatorChoices),
    `${foreignRes.reason} epoch=${receipts.read(op4c.operationId).observedBoardEpoch}`)

  await closeTracked('s4')
}

// -------------------------------------------------------------------------------------------------
// Scenario 5: Injected-failure lifecycle cleanup
// -------------------------------------------------------------------------------------------------
async function scenarioInjectedFailure() {
  const scope = 'lifecycle'
  const group = 'injected-failure'
  const boardDir = await scratchDir('s5-board')
  const podDir = await scratchDir('s5-pod')
  const tokens = newTokens(['ada', 'grace'])
  let started
  let ledger
  let receiptsHandle
  let timer
  let ticks = 0
  let thrown
  let failures = []
  try {
    started = await launchBoard({ dir: boardDir, tokens, group })
    const caller = connect(() => started)
    ledger = openLedgerHandle(join(podDir, 'tasks.sqlite'), group)
    receiptsHandle = openReceiptsHandle(join(podDir, 'outcomes.sqlite'), group)
    timer = setInterval(() => { ticks += 1 }, 5)
    track('lifecycle interval', () => clearInterval(timer), group)
    await caller.call('ada', 'GET', `/channels/${CHANNEL}`)
    ledger.store.get(SCOPE, 'no-such-task')
    throw new Error('injected lifecycle failure')
  } catch (error) {
    thrown = error
  } finally {
    failures = await closeTracked(group)
  }
  const ledgerRefuses = (() => { try { ledger.store.get(SCOPE, 'no-such-task'); return false } catch { return true } })()
  const receiptsRefuse = (() => { try { receiptsHandle.list(); return false } catch { return true } })()
  const ticksAtCleanup = ticks
  await sleep(30)
  check(scope, 'injected failure is caught and finally cleanup runs with zero failures',
    thrown?.message === 'injected lifecycle failure' && failures.length === 0 && alive(group).length === 0,
    `${thrown?.message ?? 'no throw'}, ${failures.length} failure(s)`)
  check(scope, 'Board listener stopped cleanly', started.listening === false, `listening=${started.listening}`)
  check(scope, 'SQLite ledger and receipt handles are closed and refuse queries',
    ledger.closed === true && ledgerRefuses && receiptsRefuse,
    `ledgerClosed=${ledger.closed}, ledgerRefuses=${ledgerRefuses}, receiptsRefuse=${receiptsRefuse}`)
  check(scope, 'interval was cleared and cannot tick again',
    ticksAtCleanup === ticks, `ticksAfter=${ticks - ticksAtCleanup}`)
}

// -------------------------------------------------------------------------------------------------
// Run.
// -------------------------------------------------------------------------------------------------
const mainDir = await scratchDir('main-board')
const tokens = newTokens(['ada', 'grace'])
const running = await launchBoard({ dir: mainDir, tokens })
const board = connect(() => running)
try {
  await setupChannel(board.call)
  await scenario('finish-wins-race', () => scenarioFinishWinsRace(board))
  await scenario('cancel-wins-external', () => scenarioCancelWinsWithExternalCommit(board))
  await scenario('crash-and-lost-ack', () => scenarioCrashAndLostAck(board))
  await scenario('conflict-and-outage', scenarioConflictAndOutage)
  await scenario('lifecycle', scenarioInjectedFailure)
} finally {
  const cleanupFailures = await closeTracked()
  check('run', 'every Board listener, SQLite handle and timer opened is closed',
    cleanupFailures.length === 0 && alive().length === 0,
    cleanupFailures.join(', ') || 'none open')
  if (!keep) {
    for (const dir of scratch) await rm(dir, { recursive: true, force: true })
  }
}

await new Promise((resolve) => setImmediate(resolve))
const lingering = process.getActiveResourcesInfo().filter((name) => !['TTYWrap', 'PipeWrap', 'Immediate', 'TickObject', 'FSReqCallback'].includes(name))
check('run', 'no live event-loop resource remains after cleanup', lingering.length === 0, lingering.join(', ') || 'none')

const failed = results.filter((result) => !result.ok)
if (asJson) {
  console.log(JSON.stringify({ ok: failed.length === 0, checks: results.length, failed: failed.length, results }, null, 2))
} else {
  for (const result of results) {
    console.log(`${result.ok ? 'ok  ' : 'FAIL'} ${result.scope.padEnd(24)} ${result.name}${result.detail ? `  [${result.detail}]` : ''}`)
  }
  console.log(`\n${results.length} checks: ${results.length - failed.length} passed, ${failed.length} failed`)
  if (keep) console.log(`scratch kept: ${scratch.join(' ')}`)
}
process.exitCode = failed.length === 0 ? 0 : 1
