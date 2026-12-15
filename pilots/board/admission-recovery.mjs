// The opt-in fault-injection run for Slice C (#100):
//
//   1. Boundary 1 — Claim -> admission reconciliation (all 4 crash windows, deterministic Pi requestId,
//      and #99 maxRunningTasks capacity sovereignty);
//   2. Boundary 2 — Live Pi fencing through real Board lease expiry (30 s), worker-ownership refusal
//      (no cross-worker session hijack), stale submission fence + Board claim_lost, clean abort of
//      epoch 1 without touching epoch 2, and finish-vs-cancel race;
//   3. Boundary 3 — Delivery receipt reconciliation (lost acknowledgement repair from Pi submission
//      proof, refusing Board Inbox alone as delivery proof) and Board outage exposure (503 +
//      unreachable preserving verified local outcomes and exposing explicit safe operator choices).
//
// Standalone opt-in pilot script (no `*.test.mjs`, not part of `npm run check` or `npm run pilot`).
// Drives real `@vercel/board` 0.75.0 over loopback HTTP, real `openTaskStore` (`src/task-store.mjs`),
// and real `@earendil-works/pi-durable` (`Harness`, `openNodeSqliteStorage`, `fauxProvider`).
//
//   node admission-recovery.mjs [--json] [--keep]
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai'
import { Harness, configure, createRegistry, defineDocFamily, defineExtension, defineTool } from '@earendil-works/pi-durable'
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node'
import { openTaskStore } from '../../src/task-store.mjs'
import { TASK_UPDATE_KIND, taskUpdateContent, taskUpdateEntry, taskUpdateOutcome } from '../../src/task-update.mjs'
import {
  admissionOperationId,
  boardAdmissionRequestId,
  deliveryOperationId,
  openAdmissionReceipts,
  reconcileBoardOutage,
  reconcileClaimAdmission,
  reconcileDelivery,
  reconcileLostClaim,
} from './admission-receipts.mjs'
import { newTokens, startBoard } from './server.mjs'

const args = new Set(process.argv.slice(2))
const keep = args.has('--keep')
const asJson = args.has('--json')

const BOARD = 'pilot-board:private-plan'
const CHANNEL = 'private/plan'
// Board actors are not Manolo principals. Each pod's ledger names its browser owner.
const ADA = 'pilot:user:ada'
const GRACE = 'pilot:user:grace'
const SCOPE_ADA = 'pilot:scope:ada'
const SCOPE_GRACE = 'pilot:scope:grace'

const TaskExecution = defineDocFamily({
  kind: 'manolo.task-execution', scope: 'session', version: 1, family: true, initial: () => ({}), checkpointWhen: () => true,
})

const results = []
const scratch = []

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
  const dir = await mkdtemp(join(tmpdir(), `manolo-board-admission-${name}-`))
  scratch.push(dir)
  return dir
}

async function until(predicate, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await predicate()
    if (value) return value
    await sleep(10)
  }
  throw new Error(`Timed out waiting for: ${label}`)
}

async function sqliteBytes(file) {
  const parts = []
  for (const name of [file, `${file}-wal`, `${file}-shm`]) {
    if (existsSync(name)) parts.push(await readFile(name, 'latin1'))
  }
  return parts.join('\n')
}

function connectBoard(running, counter = { posts: 0, completes: 0, claims: 0, renews: 0, reads: 0 }) {
  const call = async (who, method, path, body) => {
    if (method === 'GET') counter.reads += 1
    if (method === 'POST') {
      counter.posts += 1
      if (String(path).includes('/complete')) counter.completes += 1
      if (String(path).includes('/claim')) counter.claims += 1
      if (String(path).includes('/renew')) counter.renews += 1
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
    async readEvents(who = 'ada') {
      const answer = await call(who, 'GET', `/events?channel=${CHANNEL}&after=0`)
      return answer.json?.events ?? []
    },
  }
}

async function setupChannel(call) {
  await call('ada', 'POST', '/grants', { principals: [{ kind: 'everyone' }], can: { [`${CHANNEL}/`]: [] } })
  await call('ada', 'POST', '/grants', { principals: [{ kind: 'user', userId: 'ada' }], can: { [`${CHANNEL}/`]: 'all' } })
  await call('ada', 'POST', '/grants', { principals: [{ kind: 'user', userId: 'grace' }], can: { [`${CHANNEL}/`]: ['read', 'post', 'label'] } })
  await call('ada', 'POST', '/channels', { path: CHANNEL })
}

const leaseMeta = (claim, actor) => ({ epoch: claim.epoch, actor, until: claim.until })

/**
 * Opens an isolated Manolo worker pod (`tasks.sqlite` + `pi.sqlite` + `receipts.sqlite`) backed by
 * real `openTaskStore`, real `Harness` (`openNodeSqliteStorage`), and `fauxProvider`.
 */
async function openWorkerPod(dir, { maxRunningTasks, holdGate = null, onHoldEntered = null } = {}) {
  const tasksPath = join(dir, 'tasks.sqlite')
  const piPath = join(dir, 'pi.sqlite')
  const receiptsPath = join(dir, 'receipts.sqlite')

  const modelCalls = []
  const faux = fauxProvider({
    provider: 'manolo-pilot',
    models: [{ id: 'pilot-model', name: 'pilot-model', reasoning: false, input: ['text'] }],
  })
  const provider = { ...faux.provider }
  const respond = async ({ messages }) => {
    const last = messages.findLast((m) => m.role === 'user')
    const text = typeof last?.content === 'string'
      ? last.content
      : (last?.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('\n')
    const hasToolResult = messages.some((m) => m.role === 'toolResult')
    if (text.includes('HOLD_LIVE') && !hasToolResult) {
      return fauxAssistantMessage(fauxToolCall('hold', {}), { stopReason: 'toolUse' })
    }
    return fauxAssistantMessage(`Processed: ${text.slice(0, 80)}`)
  }
  for (const method of ['stream', 'streamSimple']) {
    provider[method] = (...args) => {
      modelCalls.push(Date.now())
      faux.appendResponses([respond])
      return faux.provider[method](...args)
    }
  }
  const models = createModels()
  models.setProvider(provider)

  const registry = createRegistry()
  const extension = defineExtension({
    name: 'pilot-admission-tools',
    tools: [
      defineTool({
        name: 'hold',
        callers: ['model'],
        replay: 'unsafe',
        description: 'Hold execution in flight until released or aborted',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        execute: async (_args, _api, toolCtx) => {
          onHoldEntered?.()
          if (!holdGate) return { output: [{ type: 'text', text: 'released' }] }
          return await new Promise((resolve) => {
            if (toolCtx?.abortSignal?.aborted) {
              resolve({ output: [{ type: 'text', text: 'aborted' }], isError: true })
              return
            }
            const onAbort = () => resolve({ output: [{ type: 'text', text: 'aborted' }], isError: true })
            toolCtx?.abortSignal?.addEventListener('abort', onAbort, { once: true })
            holdGate.promise.then(() => {
              toolCtx?.abortSignal?.removeEventListener('abort', onAbort)
              resolve({ output: [{ type: 'text', text: 'released' }] })
            })
          })
        },
      }),
    ],
  })
  registry.install(extension)

  const pod = {
    dir,
    tasksPath,
    piPath,
    receiptsPath,
    modelCalls,
    models,
    model: { provider: 'manolo-pilot', modelId: 'pilot-model' },
    registry,
    extension,
    tasksDb: undefined,
    localStore: undefined,
    harness: undefined,
    receipts: undefined,
    async open() {
      this.tasksDb = new DatabaseSync(tasksPath)
      this.localStore = openTaskStore(this.tasksDb, maxRunningTasks === undefined ? {} : { maxRunningTasks })
      this.harness = await Harness.open(await openNodeSqliteStorage(piPath), { models: this.models, registry: this.registry }, context)
      this.harness.resume()
      this.receipts = openAdmissionReceipts(receiptsPath)
      return this
    },
    async close() {
      this.receipts?.close()
      this.receipts = undefined
      if (this.harness) {
        await this.harness.close(context).catch(() => {})
        this.harness = undefined
      }
      this.tasksDb?.close()
      this.tasksDb = undefined
      this.localStore = undefined
    },
  }
  return pod.open()
}

function makeEnsureConversation(pod, { withHoldTool = false } = {}) {
  return async ({ localTask, executionId }) => {
    const existing = await pod.harness.snapshot(TaskExecution, localTask.id, context)
    if (existing?.executionId === executionId && existing.conversationId !== undefined) {
      return existing.conversationId
    }
    if (localTask.task_session_id) return Number(localTask.task_session_id)
    return await pod.harness.commit(async (tx) => {
      const { id } = await tx.createConversation({ ownership: { kind: 'ownerless' } })
      await configure(tx, id, {
        model: pod.model,
        instructions: 'Execute the claimed Board task safely.',
        ...(withHoldTool ? { extensions: { add: [pod.extension] }, tools: pod.extension.tools, modelTools: pod.extension.tools } : {}),
      })
      Object.assign(await tx.doc(TaskExecution, localTask.id, null), {
        taskId: localTask.id,
        executionId,
        conversationId: id,
      })
      return id
    }, context)
  }
}

async function createAndClaimBoardTask(client, who = 'ada', text = 'run task', lease = 300) {
  const created = await client.call('ada', 'POST', '/tasks', { channel: CHANNEL, text })
  const taskId = created.json.task.id
  const claimed = await client.call(who, 'POST', `/tasks/${taskId}/claim`, { lease })
  return { taskId, claim: claimed.json.claim }
}

// ---------------------------------------------------------------------------
// Boundary 1: Claim -> admission reconciliation across all 4 crash windows
// ---------------------------------------------------------------------------
async function boundary1CrashWindows() {
  const scope = 'b1-crash-windows'
  const boardDir = await scratchDir('b1-board')
  const tokens = newTokens(['ada', 'grace', 'mallory'])
  const running = await startBoard({ dir: boardDir, tokens })

  try {
    const client = connectBoard(running)
    await setupChannel(client.call)

    const windows = [
      { label: 'after-board-claim', fault: null, preCrashBeforeLocal: true },
      { label: 'after-local-claim', fault: 'after-local-claim' },
      { label: 'after-begin-admission', fault: 'after-begin-admission' },
      { label: 'after-pi-admit', fault: 'after-pi-admit' },
      { label: 'after-record-admission', fault: 'after-record-admission' },
    ]

    for (const win of windows) {
      const podDir = await scratchDir(`b1-${win.label}`)
      let pod = await openWorkerPod(podDir)
      try {
        const { taskId: boardTaskId, claim } = await createAndClaimBoardTask(client, 'ada', `b1: ${win.label}`)
        const meta = leaseMeta(claim, ADA)
        const expectedReqId = boardAdmissionRequestId({ boardId: BOARD, boardTaskId, claimEpoch: claim.epoch })
        const receipt = pod.receipts.prepareAdmission({
          boardId: BOARD,
          boardTaskId,
          claimEpoch: claim.epoch,
          actor: ADA,
          workerId: 'worker-ada',
        })
        const opId = receipt.operation_id

        check(scope, `${win.label}: deterministic requestId binds (board, task, epoch)`, receipt.request_id === expectedReqId, receipt.request_id)

        const ensureLocalTask = ({ boardTask }) => pod.localStore.create({
          owner: 'ada',
          agent: 'ada',
          scope: SCOPE_ADA,
          originTurnId: `board:${boardTask.id}:epoch:${claim.epoch}`,
          title: `Board ${boardTask.id}`,
          input: `Work Board task ${boardTask.id}`,
          key: `board-create:${BOARD}:${boardTask.id}:${claim.epoch}`,
        })

        let preCrashModelCalls = 0
        if (win.preCrashBeforeLocal) {
          // Crash right after POST /tasks/:id/claim, before local store.claim() + beginAdmission()!
          check(scope, `${win.label}: before recovery, local ledger has no claimed Task`, pod.localStore.list(SCOPE_ADA).length === 0)
          preCrashModelCalls = pod.modelCalls.length
          await pod.close()
        } else {
          let crashed = false
          try {
            await reconcileClaimAdmission(pod.receipts, opId, {
              boardId: BOARD,
              actor: ADA,
              workerId: 'worker-ada',
              lease: meta,
              readBoardTask: () => client.readTask(boardTaskId),
              localStore: pod.localStore,
              harness: pod.harness,
              context,
              ensureLocalTask,
              ensureConversation: makeEnsureConversation(pod),
              fault: win.fault,
            })
          } catch (error) {
            if (String(error.message).startsWith('fault:')) crashed = true
            else throw error
          }
          check(scope, `${win.label}: injected crash fired cleanly`, crashed)
          preCrashModelCalls = pod.modelCalls.length
          await pod.close()
        }

        // Cold restart on the exact same SQLite files (`tasks.sqlite`, `pi.sqlite`, `receipts.sqlite`).
        pod = await openWorkerPod(podDir)
        const survivedReceipt = pod.receipts.readAdmission(opId)
        const expectedPreState = win.preCrashBeforeLocal ? 'prepared' : 'admitting'
        check(scope, `${win.label}: receipt survives crash in ${expectedPreState} without live lock`, survivedReceipt.state === expectedPreState && !pod.receipts.inFlightAdmission(opId), survivedReceipt.state)

        // Capture any pre-recovery local executionId / Pi submissionId if already created.
        const beforeExecId = survivedReceipt.execution_id
        let beforeSubId = null
        if (survivedReceipt.conversation_id) {
          const foundSub = await pod.harness.commit(
            (tx) => tx.submissionByRequest(Number(survivedReceipt.conversation_id), expectedReqId),
            context,
          )
          beforeSubId = foundSub?.id ?? null
        }

        const recovered = await reconcileClaimAdmission(pod.receipts, opId, {
          boardId: BOARD,
          actor: ADA,
          workerId: 'worker-ada',
          lease: meta,
          readBoardTask: () => client.readTask(boardTaskId),
          localStore: pod.localStore,
          harness: pod.harness,
          context,
          ensureLocalTask,
          ensureConversation: makeEnsureConversation(pod),
        })

        const finalLocal = pod.localStore.task(recovered.localTaskId)
        const finalReceipt = pod.receipts.readAdmission(opId)
        const piConv = await pod.harness.conversation(Number(finalReceipt.conversation_id), context)
        await piConv.waitForIdle(context)
        const piEntries = (await piConv.entries({ order: 'ascending' }, 100, undefined, context)).items
        const userInputs = piEntries.filter((e) => e.kind === 'pi.user')
        const totalModelCalls = preCrashModelCalls + pod.modelCalls.length

        check(scope, `${win.label}: recovery reaches admitted with local ledger bound`, recovered.state === 'admitted' && finalLocal?.admitted_submission_id === finalReceipt.submission_id && finalLocal.admission_pending === 0, `${recovered.state} sub=${finalReceipt.submission_id}`)
        check(scope, `${win.label}: exactly 1 local Task, 1 Pi user input, and 1 model run`, pod.localStore.list(SCOPE_ADA).length === 1 && userInputs.length === 1 && totalModelCalls === 1, `tasks=${pod.localStore.list(SCOPE_ADA).length} inputs=${userInputs.length} modelCalls=${totalModelCalls}`)
        if (beforeExecId) {
          check(scope, `${win.label}: preserved original executionId across crash`, finalLocal.execution_id === beforeExecId, finalLocal.execution_id)
        }
        if (beforeSubId !== null) {
          const expectedReason = win.fault === 'after-record-admission' ? 'reconciled-from-ledger' : 'reconciled-from-pi'
          check(scope, `${win.label}: reconciled to exact same Pi submissionId without starting a second run`, String(beforeSubId) === finalReceipt.submission_id && recovered.reason === expectedReason, `${beforeSubId} === ${finalReceipt.submission_id} (${recovered.reason})`)
        }

        // Re-reconcile after recovery: must be a pure no-op.
        const replay = await reconcileClaimAdmission(pod.receipts, opId, {
          boardId: BOARD,
          actor: ADA,
          workerId: 'worker-ada',
          lease: meta,
          readBoardTask: () => client.readTask(boardTaskId),
          localStore: pod.localStore,
          harness: pod.harness,
          context,
          ensureLocalTask,
          ensureConversation: makeEnsureConversation(pod),
        })
        check(scope, `${win.label}: replay after admitted is a no-op with zero new admissions`, replay.state === 'admitted' && replay.admitted === 0 && pod.receipts.listAdmissions().length === 1, `${replay.reason} admitted=${replay.admitted}`)

        const bytes = await sqliteBytes(pod.receiptsPath)
        check(scope, `${win.label}: no claim token leaked into receipt store`, !bytes.includes(claim.token))
      } finally {
        await pod.close()
      }
    }

    // Same-process exception-then-retry regression (no pod.close()): reservation must release on throw.
    const sameProcDir = await scratchDir('b1-same-proc-throw')
    const sameProcPod = await openWorkerPod(sameProcDir)
    try {
      const { taskId: spBoardId, claim: spClaim } = await createAndClaimBoardTask(client, 'ada', 'b1: same-process throw')
      const spRec = sameProcPod.receipts.prepareAdmission({
        boardId: BOARD, boardTaskId: spBoardId, claimEpoch: spClaim.epoch, actor: ADA, workerId: 'worker-ada',
      })
      const spEnsureLocal = ({ boardTask }) => sameProcPod.localStore.create({
        owner: 'ada', agent: 'ada', scope: SCOPE_ADA, originTurnId: `board:${boardTask.id}`,
        title: `Board ${boardTask.id}`, input: 'same-proc retry', key: `b1-sp:${boardTask.id}`,
      })
      let threw = false
      try {
        await reconcileClaimAdmission(sameProcPod.receipts, spRec.operation_id, {
          boardId: BOARD, actor: ADA, workerId: 'worker-ada', lease: leaseMeta(spClaim, ADA),
          readBoardTask: () => client.readTask(spBoardId),
          localStore: sameProcPod.localStore, harness: sameProcPod.harness, context,
          ensureLocalTask: spEnsureLocal,
          ensureConversation: async () => { throw new Error('simulated transient ensureConversation throw') },
        })
      } catch {
        threw = true
      }
      const afterThrowRow = sameProcPod.receipts.readAdmission(spRec.operation_id)
      const sameProcRetry = await reconcileClaimAdmission(sameProcPod.receipts, spRec.operation_id, {
        boardId: BOARD, actor: ADA, workerId: 'worker-ada', lease: leaseMeta(spClaim, ADA),
        readBoardTask: () => client.readTask(spBoardId),
        localStore: sameProcPod.localStore, harness: sameProcPod.harness, context,
        ensureLocalTask: spEnsureLocal,
        ensureConversation: makeEnsureConversation(sameProcPod),
      })
      await (await sameProcPod.harness.conversation(Number(sameProcRetry.conversationId), context)).waitForIdle(context)
      check(scope, 'same-process exception releases reservation so immediate retry recovers without wedging', threw && afterThrowRow.state === 'admitting' && !sameProcPod.receipts.inFlightAdmission(spRec.operation_id) && sameProcRetry.state === 'admitted' && sameProcPod.localStore.list(SCOPE_ADA).length === 1, `${afterThrowRow.state} -> ${sameProcRetry.state}`)
    } finally {
      await sameProcPod.close()
    }
  } finally {
    await running.close()
  }
}

// ---------------------------------------------------------------------------
// Boundary 1b: #99 maxRunningTasks capacity sovereignty
// ---------------------------------------------------------------------------
async function boundary1CapacitySovereignty() {
  const scope = 'b1-capacity'
  const boardDir = await scratchDir('b1-cap-board')
  const podDir = await scratchDir('b1-cap-pod')
  const running = await startBoard({ dir: boardDir, tokens: newTokens(['ada', 'grace', 'mallory']) })
  const pod = await openWorkerPod(podDir, { maxRunningTasks: 1 })

  try {
    const client = connectBoard(running)
    await setupChannel(client.call)

    // Occupy the single local #99 slot with Task 1 (running + admitted).
    const t1 = pod.localStore.create({
      owner: 'ada', agent: 'ada', scope: SCOPE_ADA, originTurnId: 'local-1', title: 'Local slot holder', input: 'occupy slot',
    })
    const c1 = pod.localStore.claim(Date.now())
    pod.localStore.beginAdmission({ taskId: c1.id, executionId: c1.execution_id, now: Date.now() })
    pod.localStore.recordAdmission({ taskId: c1.id, executionId: c1.execution_id, submissionId: 'local-sub-1', now: Date.now() })
    check(scope, 'local worker holds 1 running slot under maxRunningTasks=1', pod.localStore.task(t1.id).slot_held === 1)

    // Worker holds a real Board claim on Board Task 2, but #99 capacity is saturated.
    const { taskId: boardTaskId, claim } = await createAndClaimBoardTask(client, 'ada', 'b1: capacity gated')
    const receipt = pod.receipts.prepareAdmission({
      boardId: BOARD, boardTaskId, claimEpoch: claim.epoch, actor: ADA, workerId: 'worker-ada',
    })
    const opId = receipt.operation_id
    const ensureLocalTask = ({ boardTask }) => pod.localStore.create({
      owner: 'ada', agent: 'ada', scope: SCOPE_ADA, originTurnId: `board:${boardTask.id}`, title: `Board ${boardTask.id}`,
      input: 'Wait for #99 slot', key: `board-cap:${boardTask.id}`,
    })

    const deferred = await reconcileClaimAdmission(pod.receipts, opId, {
      boardId: BOARD, actor: ADA, workerId: 'worker-ada', lease: leaseMeta(claim, ADA),
      readBoardTask: () => client.readTask(boardTaskId),
      localStore: pod.localStore, harness: pod.harness, context, ensureLocalTask, ensureConversation: makeEnsureConversation(pod),
    })
    const piInspect = await pod.harness.inspect(context)
    const waitingView = pod.localStore.get(SCOPE_ADA, deferred.localTaskId)
    check(scope, 'Board claim defers cleanly when #99 maxRunningTasks is saturated', deferred.state === 'deferred-capacity' && deferred.reason === 'local-capacity-saturated' && deferred.admitted === 0, `${deferred.state} ${deferred.reason}`)
    check(scope, 'deferred task created zero orphan Pi submissions and shows capacity waiting note', piInspect.submissions.length === 0 && pod.modelCalls.length === 0 && waitingView?.waiting?.reason === 'capacity', `piSubs=${piInspect.submissions.length} waiting=${waitingView?.waiting?.reason}`)

    // Even if a caller forces the row to 'running' without a slot, beginAdmission still enforces #99.
    pod.localStore.db.prepare("UPDATE task_ledger SET status='running', execution_id='manualexec000000000000000000000001', slot_held=0 WHERE id=?").run(deferred.localTaskId)
    const beginRefused = pod.localStore.beginAdmission({ taskId: deferred.localTaskId, executionId: 'manualexec000000000000000000000001', now: Date.now() })
    check(scope, 'local beginAdmission also refuses when maxRunningTasks is saturated', beginRefused.allowed === false && beginRefused.reason === 'capacity', JSON.stringify(beginRefused))
    // Restore queued state so normal claim proceeds once Task 1 finishes.
    pod.localStore.db.prepare("UPDATE task_ledger SET status='queued', execution_id=NULL, next_at=0 WHERE id=?").run(deferred.localTaskId)

    // Free the local slot by finishing Task 1 cleanly.
    pod.localStore.acceptFinish({ taskId: c1.id, executionId: c1.execution_id, summary: 'done', key: 'fin-1', submissionId: 'local-sub-1', now: Date.now() })
    pod.localStore.settle({ taskId: c1.id, executionId: c1.execution_id, outcome: 'done', summary: 'done', key: 'settle-1', submissionId: 'local-sub-1', now: Date.now() })
    check(scope, 'finishing slot holder returns local slot_held=0', pod.localStore.task(t1.id).slot_held === 0)

    const admitted = await reconcileClaimAdmission(pod.receipts, opId, {
      boardId: BOARD, actor: ADA, workerId: 'worker-ada', lease: leaseMeta(claim, ADA),
      readBoardTask: () => client.readTask(boardTaskId),
      localStore: pod.localStore, harness: pod.harness, context, ensureLocalTask, ensureConversation: makeEnsureConversation(pod),
    })
    check(scope, 'once local slot frees, Board claim admits cleanly with one Pi submission', admitted.state === 'admitted' && admitted.admitted === 1 && pod.localStore.task(admitted.localTaskId).slot_held === 1, `${admitted.state} sub=${admitted.submissionId}`)
    const conv = await pod.harness.conversation(Number(admitted.conversationId), context)
    await conv.waitForIdle(context)
  } finally {
    await pod.close()
    await running.close()
  }
}

// ---------------------------------------------------------------------------
// Boundary 2: Live Pi fencing through real Board lease expiry, ownership & race
// ---------------------------------------------------------------------------
async function boundary2LiveFencingAndRace() {
  const scope = 'b2-live-fencing'
  const boardDir = await scratchDir('b2-board')
  const pod1Dir = await scratchDir('b2-pod-ada')
  const pod2Dir = await scratchDir('b2-pod-grace')
  const running = await startBoard({ dir: boardDir, tokens: newTokens(['ada', 'grace', 'mallory']) })

  const holdGate1 = Promise.withResolvers()
  const holdEntered1 = Promise.withResolvers()
  const pod1 = await openWorkerPod(pod1Dir, { holdGate: holdGate1, onHoldEntered: () => holdEntered1.resolve() })
  const pod2 = await openWorkerPod(pod2Dir)

  try {
    const client = connectBoard(running)
    await setupChannel(client.call)

    // 1. Worker 1 (ada, epoch 1) claims with a real 30s Board lease and starts a LIVE Pi submission.
    const { taskId: boardTaskId, claim: claim1 } = await createAndClaimBoardTask(client, 'ada', 'b2: live HOLD_LIVE task', 30)
    check(scope, 'worker 1 (ada) claims Board task at epoch 1 with 30s lease', claim1?.epoch === 1)

    const rec1 = pod1.receipts.prepareAdmission({
      boardId: BOARD, boardTaskId, claimEpoch: claim1.epoch, actor: ADA, workerId: 'worker-ada',
    })
    const ensureLocal1 = ({ boardTask }) => pod1.localStore.create({
      owner: 'ada', agent: 'ada', scope: SCOPE_ADA, originTurnId: `board:${boardTask.id}`, title: 'Worker 1 live task',
      input: 'HOLD_LIVE work in progress', key: `b2-ada:${boardTask.id}`,
    })
    const adm1 = await reconcileClaimAdmission(pod1.receipts, rec1.operation_id, {
      boardId: BOARD, actor: ADA, workerId: 'worker-ada', lease: leaseMeta(claim1, ADA),
      readBoardTask: () => client.readTask(boardTaskId),
      localStore: pod1.localStore, harness: pod1.harness, context,
      ensureLocalTask: ensureLocal1,
      ensureConversation: makeEnsureConversation(pod1, { withHoldTool: true }),
      admitPrompt: () => 'HOLD_LIVE execute epoch 1',
    })
    await holdEntered1.promise
    const sub1Before = await (await pod1.harness.submission(Number(adm1.submissionId), context)).status(context)
    check(scope, 'worker 1 Pi submission is genuinely live and in-flight inside hold tool', adm1.state === 'admitted' && sub1Before.status === 'placed', `status=${sub1Before.status}`)

    // Also prepare a separate parked local session owned by worker 1 to prove cross-worker hijack refusal.
    const { taskId: parkedBoardId, claim: parkedClaim1 } = await createAndClaimBoardTask(client, 'ada', 'b2: parked session task', 30)
    const parkedRec1 = pod1.receipts.prepareAdmission({
      boardId: BOARD, boardTaskId: parkedBoardId, claimEpoch: parkedClaim1.epoch, actor: ADA, workerId: 'worker-ada',
    })
    const parkedAdm1 = await reconcileClaimAdmission(pod1.receipts, parkedRec1.operation_id, {
      boardId: BOARD, actor: ADA, workerId: 'worker-ada', lease: leaseMeta(parkedClaim1, ADA),
      readBoardTask: () => client.readTask(parkedBoardId),
      localStore: pod1.localStore, harness: pod1.harness, context,
      ensureLocalTask: ({ boardTask }) => pod1.localStore.create({
        owner: 'ada', agent: 'ada', scope: SCOPE_ADA, originTurnId: `board:${boardTask.id}`, title: 'Worker 1 parked task',
        input: 'parked task', key: `b2-parked:${boardTask.id}`,
      }),
      ensureConversation: makeEnsureConversation(pod1),
    })
    await (await pod1.harness.conversation(Number(parkedAdm1.conversationId), context)).waitForIdle(context)
    pod1.localStore.park({
      taskId: parkedAdm1.localTaskId, executionId: parkedAdm1.executionId, kind: 'question',
      title: 'Need owner confirmation', body: 'Should worker 1 proceed?', key: 'park-1',
      submissionId: parkedAdm1.submissionId, now: Date.now(),
    })
    check(scope, 'worker 1 parked local session is in waiting state', pod1.localStore.task(parkedAdm1.localTaskId).status === 'waiting')

    // 2. Worker 1 disconnects without renewing; wait for real Board lease expiry (~30s).
    const earliestExpiry = Math.min(Date.parse(claim1.until), Date.parse(parkedClaim1.until))
    const latestExpiry = Math.max(Date.parse(claim1.until), Date.parse(parkedClaim1.until))
    const waitMs = Math.max(0, latestExpiry - Date.now()) + 1500
    await sleep(waitMs)

    const claim2 = (await client.call('grace', 'POST', `/tasks/${boardTaskId}/claim`, { lease: 300 })).json.claim
    const parkedClaim2 = (await client.call('grace', 'POST', `/tasks/${parkedBoardId}/claim`, { lease: 300 })).json.claim
    const eventsAfterExpiry = await client.readEvents('grace')
    const expiredEvents = eventsAfterExpiry.filter((e) => e.type === 'task.expired' && String(e.payload?.id) === String(boardTaskId))
    check(scope, 'after real Board lease expiry, worker 2 (grace) claims epoch 2 and Board emits task.expired', claim2?.epoch === 2 && parkedClaim2?.epoch === 2 && expiredEvents.length >= 1, `epoch=${claim2?.epoch} expiredEvents=${expiredEvents.length} waited=${Math.round((Date.now() - earliestExpiry) / 1000)}s`)

    // 3. Prove lease expiry alone does NOT prove worker 1's Pi submission stopped!
    const sub1DuringExpiry = await pod1.harness.submission(Number(adm1.submissionId), context)
    const sub1StatusDuringExpiry = await sub1DuringExpiry.status(context)
    const inspectDuringExpiry = await pod1.harness.inspect(context)
    check(scope, 'Board lease expiry alone did NOT stop worker 1 live Pi submission', sub1StatusDuringExpiry.status === 'placed' && inspectDuringExpiry.tasks.length >= 1, `piStatus=${sub1StatusDuringExpiry.status} liveTasks=${inspectDuringExpiry.tasks.length}`)

    // 4. Prove worker 1 stale epoch 1 settlement is fenced at BOTH boundaries:
    // (a) Local ledger submissionFence once withdrawn/superseded:
    pod1.localStore.block({
      taskId: adm1.localTaskId, executionId: adm1.executionId, reason: 'claim_lost',
      withdraw: true, expectedSubmissionId: adm1.submissionId, now: Date.now(),
    })
    let localFenceRejected = false
    try {
      pod1.localStore.acceptFinish({
        taskId: adm1.localTaskId, executionId: adm1.executionId, summary: 'stale finish',
        key: 'stale-fin-1', submissionId: adm1.submissionId, now: Date.now(),
      })
    } catch (error) {
      localFenceRejected = error.statusCode === 409
    }
    let localSettleRejected = false
    try {
      pod1.localStore.settle({
        taskId: adm1.localTaskId, executionId: adm1.executionId, outcome: 'done', summary: 'stale settle',
        key: 'stale-settle-1', submissionId: adm1.submissionId, now: Date.now(),
      })
    } catch (error) {
      localSettleRejected = error.statusCode === 409
    }
    check(scope, 'local ledger submissionFence rejects stale epoch 1 finish and settle with 409', localFenceRejected && localSettleRejected)

    // (b) Board claim_lost rejects stale epoch 1 completion:
    const staleBoardComplete = await client.call('ada', 'POST', `/tasks/${boardTaskId}/complete`, {
      epoch: claim1.epoch, token: claim1.token, result: 'stale epoch 1 result',
    })
    const boardWhileGrace = await client.readTask(boardTaskId, 'grace')
    check(scope, 'Board rejects stale epoch 1 completion with 409 claim_lost and leaves epoch 2 intact', staleBoardComplete.status === 409 && staleBoardComplete.json?.error?.code === 'claim_lost' && boardWhileGrace?.state === 'claimed' && boardWhileGrace?.epoch === 2 && boardWhileGrace?.claim?.actor === GRACE, `${staleBoardComplete.status} ${staleBoardComplete.json?.error?.code}`)

    // 5. Prove worker 2 CANNOT resume worker 1's parked local session just by claiming epoch 2:
    const hijackReceiptAttempt = await reconcileClaimAdmission(pod1.receipts, parkedRec1.operation_id, {
      boardId: BOARD, actor: GRACE, workerId: 'worker-grace', lease: leaseMeta(parkedClaim2, GRACE),
      readBoardTask: () => client.readTask(parkedBoardId, 'grace'),
      localStore: pod1.localStore, harness: pod1.harness, context,
      ensureLocalTask: () => pod1.localStore.task(parkedAdm1.localTaskId),
      ensureConversation: makeEnsureConversation(pod1),
    })
    let bindHijackRefused = false
    try {
      pod1.receipts.bindLocalExecution(parkedRec1.operation_id, {
        workerId: 'worker-grace', actor: GRACE, localTaskId: parkedAdm1.localTaskId,
      })
    } catch (error) {
      bindHijackRefused = error.message === 'worker-ownership-mismatch'
    }
    check(scope, 'worker 2 claiming epoch 2 is explicitly refused from resuming worker 1 parked local session', hijackReceiptAttempt.reason === 'worker-ownership-mismatch' && bindHijackRefused && pod1.localStore.task(parkedAdm1.localTaskId).status === 'waiting', `${hijackReceiptAttempt.reason}, bindRefused=${bindHijackRefused}`)

    // 6. Worker 2 starts its own independent epoch 2 execution in pod2.
    const rec2 = pod2.receipts.prepareAdmission({
      boardId: BOARD, boardTaskId, claimEpoch: claim2.epoch, actor: GRACE, workerId: 'worker-grace',
    })
    const adm2 = await reconcileClaimAdmission(pod2.receipts, rec2.operation_id, {
      boardId: BOARD, actor: GRACE, workerId: 'worker-grace', lease: leaseMeta(claim2, GRACE),
      readBoardTask: () => client.readTask(boardTaskId, 'grace'),
      localStore: pod2.localStore, harness: pod2.harness, context,
      ensureLocalTask: ({ boardTask }) => pod2.localStore.create({
        owner: 'grace', agent: 'grace', scope: SCOPE_GRACE, originTurnId: `board:${boardTask.id}:epoch2`,
        title: 'Worker 2 epoch 2 task', input: 'execute epoch 2 cleanly', key: `b2-grace:${boardTask.id}`,
      }),
      ensureConversation: makeEnsureConversation(pod2),
    })
    await (await pod2.harness.conversation(Number(adm2.conversationId), context)).waitForIdle(context)
    check(scope, 'worker 2 admits and runs its own independent epoch 2 execution', adm2.state === 'admitted' && adm2.admitted === 1)

    // 7. Worker 1 reconnects, reconciles lost Board claim, and aborts its stale epoch 1 Pi submission:
    const lostReconciled = await reconcileLostClaim(pod1.receipts, rec1.operation_id, {
      boardId: BOARD, actor: ADA, workerId: 'worker-ada',
      readBoardTask: () => client.readTask(boardTaskId),
      localStore: pod1.localStore, scope: SCOPE_ADA, harness: pod1.harness, context,
    })
    const local1AfterAbort = pod1.localStore.task(adm1.localTaskId)
    const pi1InspectAfterAbort = await pod1.harness.inspect(context)
    const board2StillClaimed = await client.readTask(boardTaskId, 'grace')
    const local2StillRunning = pod2.localStore.task(adm2.localTaskId)

    const persistedLostRow = pod1.receipts.readAdmission(rec1.operation_id)
    check(scope, 'reconciling and aborting worker 1 stale epoch 1 stops local task + Pi submission cleanly', lostReconciled.state === 'superseded' && lostReconciled.aborted === true && local1AfterAbort.status === 'cancelled' && local1AfterAbort.abort_pending === 0 && pi1InspectAfterAbort.submissions.length === 0, `${lostReconciled.state} cancel=${local1AfterAbort.status}`)
    check(scope, 'persisted superseded note in SQLite names authoritative epoch 2', persistedLostRow.state === 'superseded' && /superseded at epoch 2\b/.test(persistedLostRow.note ?? ''), persistedLostRow.note)
    check(scope, 'aborting worker 1 leaves worker 2 epoch 2 claim and execution completely untouched', board2StillClaimed?.state === 'claimed' && board2StillClaimed?.epoch === 2 && board2StillClaimed?.claim?.actor === GRACE && local2StillRunning?.status === 'running' && local2StillRunning?.admitted_submission_id === adm2.submissionId)

    // Guard regressions for reconcileLostClaim: active in-flight admission refused, and board-unreachable normalized.
    const { taskId: inflightBoardId, claim: inflightClaim } = await createAndClaimBoardTask(client, 'ada', 'b2: in-flight fence guard', 300)
    const inflightRec = pod1.receipts.prepareAdmission({
      boardId: BOARD, boardTaskId: inflightBoardId, claimEpoch: inflightClaim.epoch, actor: ADA, workerId: 'worker-ada',
    })
    const heldReserve = pod1.receipts.claimAdmission(inflightRec.operation_id, { workerId: 'worker-ada', actor: ADA })
    const lostWhileInFlight = await reconcileLostClaim(pod1.receipts, inflightRec.operation_id, {
      boardId: BOARD, actor: ADA, workerId: 'worker-ada',
      readBoardTask: () => client.readTask(inflightBoardId),
      localStore: pod1.localStore, scope: SCOPE_ADA, harness: pod1.harness, context,
    })
    pod1.receipts.releaseAdmissionReservation(inflightRec.operation_id, heldReserve)
    const lostUnreachable = await reconcileLostClaim(pod1.receipts, inflightRec.operation_id, {
      boardId: BOARD, actor: ADA, workerId: 'worker-ada',
      readBoardTask: async () => { throw new Error('board down during lost-claim read') },
      localStore: pod1.localStore, scope: SCOPE_ADA, harness: pod1.harness, context,
    })
    check(scope, 'reconcileLostClaim refuses active in-flight admission and normalizes board-unreachable shape', Boolean(heldReserve) && lostWhileInFlight.state === 'admitting' && lostWhileInFlight.reason === 'admission-in-flight' && lostWhileInFlight.aborted === false && lostUnreachable.state === 'unresolved' && lostUnreachable.reason === 'board-unreachable' && lostUnreachable.aborted === false && Array.isArray(lostUnreachable.operatorChoices), `${lostWhileInFlight.reason} / ${lostUnreachable.reason}`)

    // Worker 2 finishes and settles epoch 2 cleanly on both local ledger and Board.
    pod2.localStore.acceptFinish({
      taskId: adm2.localTaskId, executionId: adm2.executionId, summary: 'epoch 2 verified',
      key: 'fin-2', submissionId: adm2.submissionId, now: Date.now(),
    })
    pod2.localStore.settle({
      taskId: adm2.localTaskId, executionId: adm2.executionId, outcome: 'done', summary: 'epoch 2 verified',
      key: 'settle-2', submissionId: adm2.submissionId, now: Date.now(),
    })
    const boardComplete2 = await client.call('grace', 'POST', `/tasks/${boardTaskId}/complete`, {
      epoch: claim2.epoch, token: claim2.token, result: 'epoch 2 verified',
    })
    check(scope, 'worker 2 completes epoch 2 on the Board after worker 1 cleanup', boardComplete2.status === 200 && boardComplete2.json.task?.task?.state === 'completed')

    // 8. Racing cancellation with finish yields one winner and rejects the conflicting write cleanly:
    // (a) Local ledger race: finish wins -> cancel rejected 409; cancel wins -> settle rejected 409.
    const rTaskA = pod2.localStore.create({
      owner: 'grace', agent: 'grace', scope: SCOPE_GRACE, originTurnId: 'race-a', title: 'Race finish wins', input: 'race a',
    })
    const rClaimA = pod2.localStore.claim(Date.now())
    pod2.localStore.beginAdmission({ taskId: rClaimA.id, executionId: rClaimA.execution_id, now: Date.now() })
    pod2.localStore.recordAdmission({ taskId: rClaimA.id, executionId: rClaimA.execution_id, submissionId: 'race-sub-a', now: Date.now() })
    pod2.localStore.acceptFinish({ taskId: rClaimA.id, executionId: rClaimA.execution_id, summary: 'done first', key: 'race-fin-a', submissionId: 'race-sub-a', now: Date.now() })
    pod2.localStore.settle({ taskId: rClaimA.id, executionId: rClaimA.execution_id, outcome: 'done', summary: 'done first', key: 'race-set-a', submissionId: 'race-sub-a', now: Date.now() })
    let cancelAfterFinishRejected = false
    try {
      pod2.localStore.cancel(SCOPE_GRACE, rTaskA.id, Date.now())
    } catch (error) {
      cancelAfterFinishRejected = error.statusCode === 409
    }
    check(scope, 'local race (finish wins): cancel after terminal finish is rejected with 409', cancelAfterFinishRejected && pod2.localStore.task(rTaskA.id).status === 'done')

    const rTaskB = pod2.localStore.create({
      owner: 'grace', agent: 'grace', scope: SCOPE_GRACE, originTurnId: 'race-b', title: 'Race cancel wins', input: 'race b',
    })
    const rClaimB = pod2.localStore.claim(Date.now())
    pod2.localStore.beginAdmission({ taskId: rClaimB.id, executionId: rClaimB.execution_id, now: Date.now() })
    pod2.localStore.recordAdmission({ taskId: rClaimB.id, executionId: rClaimB.execution_id, submissionId: 'race-sub-b', now: Date.now() })
    const cancelWon = pod2.localStore.cancel(SCOPE_GRACE, rTaskB.id, Date.now())
    let settleAfterCancelRejected = false
    try {
      pod2.localStore.settle({ taskId: rClaimB.id, executionId: rClaimB.execution_id, outcome: 'done', summary: 'late finish', key: 'race-set-b', submissionId: 'race-sub-b', now: Date.now() })
    } catch (error) {
      settleAfterCancelRejected = error.statusCode === 409
    }
    check(scope, 'local race (cancel wins): settle after cancel is rejected with 409', cancelWon.task.status === 'cancelled' && settleAfterCancelRejected && pod2.localStore.task(rTaskB.id).status === 'cancelled')

    // (b) Real Board race: concurrent POST /complete and POST /cancel yield exactly one winner.
    const { taskId: raceBoardId, claim: raceClaim } = await createAndClaimBoardTask(client, 'ada', 'b2: race complete vs cancel', 300)
    const [raceComplete, raceCancel] = await Promise.all([
      client.call('ada', 'POST', `/tasks/${raceBoardId}/complete`, { epoch: raceClaim.epoch, token: raceClaim.token, result: 'race winner' }),
      client.call('ada', 'POST', `/tasks/${raceBoardId}/cancel`, { reason: 'race cancel' }),
    ])
    const winners = [raceComplete.status === 200, raceCancel.status === 200].filter(Boolean).length
    const loserRejected = (raceComplete.status === 200 && raceCancel.status === 409) || (raceCancel.status === 200 && raceComplete.status === 409)
    check(scope, 'real Board race between complete and cancel yields one winner and rejects the loser 409', winners === 1 && loserRejected, `complete=${raceComplete.status} cancel=${raceCancel.status}`)
  } finally {
    holdGate1.resolve()
    await pod1.close()
    await pod2.close()
    await running.close()
  }
}

// ---------------------------------------------------------------------------
// Boundary 3: Delivery receipt reconciliation & Board outage exposure
// ---------------------------------------------------------------------------
async function boundary3DeliveryAndOutage() {
  const scope = 'b3-delivery-outage'
  const boardDir = await scratchDir('b3-board')
  const podDir = await scratchDir('b3-pod')
  let running = await startBoard({ dir: boardDir, tokens: newTokens(['ada', 'grace', 'mallory']) })
  let pod = await openWorkerPod(podDir)

  try {
    const tokens = running.tokens
    let client = connectBoard(running)
    await setupChannel(client.call)

    // Create originating Pi Conversation (simulating owner's Chat conversation).
    const originConvId = await pod.harness.commit(async (tx) => {
      const { id } = await tx.createConversation({ ownership: { kind: 'ownerless' } })
      await configure(tx, id, { model: pod.model, instructions: 'Origin conversation.' })
      return id
    }, context)

    // Claim Board task & run local Task to verified terminal 'done', linked to originConvId.
    const { taskId: boardTaskId, claim } = await createAndClaimBoardTask(client, 'ada', 'b3: outcome delivery', 300)
    const admRec = pod.receipts.prepareAdmission({
      boardId: BOARD, boardTaskId, claimEpoch: claim.epoch, actor: ADA, workerId: 'worker-ada',
    })
    const adm = await reconcileClaimAdmission(pod.receipts, admRec.operation_id, {
      boardId: BOARD, actor: ADA, workerId: 'worker-ada', lease: leaseMeta(claim, ADA),
      readBoardTask: () => client.readTask(boardTaskId),
      localStore: pod.localStore, harness: pod.harness, context,
      ensureLocalTask: ({ boardTask }) => pod.localStore.create({
        owner: 'ada', agent: 'ada', scope: SCOPE_ADA, originTurnId: 'origin-turn-1',
        parentSessionId: String(originConvId),
        title: 'Root deliverable', input: `Deliver ${boardTask.id}`, key: `b3-create:${boardTask.id}`,
      }),
      ensureConversation: makeEnsureConversation(pod),
    })
    await (await pod.harness.conversation(Number(adm.conversationId), context)).waitForIdle(context)

    pod.localStore.acceptFinish({
      taskId: adm.localTaskId, executionId: adm.executionId, summary: 'Verified deliverable summary',
      key: 'b3-fin', submissionId: adm.submissionId, now: Date.now(),
    })
    pod.localStore.settle({
      taskId: adm.localTaskId, executionId: adm.executionId, outcome: 'done', summary: 'Verified deliverable summary',
      key: 'b3-set', submissionId: adm.submissionId, now: Date.now(),
    })

    const due = pod.localStore.dueConversationOutcomes(Date.now())
    check(scope, 'settled root Task produces one due conversation outcome', due.length === 1 && due[0].conversationId === originConvId, `due=${due.length} conv=${due[0]?.conversationId}`)
    const outcomeEvent = due[0]

    const delRec = pod.receipts.prepareDelivery({
      boardId: BOARD, boardTaskId, claimEpoch: claim.epoch, localTaskId: adm.localTaskId,
      eventSeq: outcomeEvent.seq, eventId: outcomeEvent.eventId, conversationId: String(originConvId),
    })

    // 1. Reading Board Inbox / Board message alone must NEVER count as delivery proof!
    await client.call('ada', 'POST', '/messages', { re: boardTaskId, text: 'Board inbox note: summary ready' })
    const boardInboxOnlyResult = await reconcileDelivery(pod.receipts, delRec.delivery_id, {
      boardId: BOARD, localStore: pod.localStore, harness: pod.harness, context,
      outcomeEvent, boardInboxOnly: true,
    })
    check(scope, 'reading Board Inbox alone is refused as delivery proof', boardInboxOnlyResult.state === 'unresolved' && boardInboxOnlyResult.reason === 'board-inbox-not-delivery-proof' && pod.localStore.dueConversationOutcomes(Date.now()).length === 1, `${boardInboxOnlyResult.reason}`)

    // 2. Inject lost acknowledgement AFTER Pi delivery admission (`conversation.admit`), BEFORE `recordConversationOutcome`.
    const deliverToPi = async (event) => {
      const originConv = await pod.harness.conversation(event.conversationId, context)
      const update = taskUpdateOutcome(event.outcome)
      const subId = await pod.harness.commit(
        (tx) => originConv.admit(tx, {
          type: 'input',
          content: taskUpdateContent(update),
          requestId: event.eventId,
          entry: taskUpdateEntry(event.eventId, update),
          whenBusy: 'steer',
          onAbort: 'keep',
        }),
        context,
      )
      return { submissionId: subId, admitted: 1 }
    }

    const lostAck = await reconcileDelivery(pod.receipts, delRec.delivery_id, {
      boardId: BOARD, localStore: pod.localStore, harness: pod.harness, context,
      outcomeEvent, deliverToPi, fault: 'lose-delivery-ack',
    })
    check(scope, 'lost acknowledgement after Pi admission stays unresolved and leaves task_conversation_receipts unrecorded', lostAck.state === 'unresolved' && lostAck.reason === 'delivery-ack-lost' && lostAck.admitted === 1 && pod.localStore.dueConversationOutcomes(Date.now()).length === 1, `${lostAck.reason}`)

    // Cold restart of worker pod before replaying delivery reconciliation.
    await pod.close()
    pod = await openWorkerPod(podDir)

    const repaired = await reconcileDelivery(pod.receipts, delRec.delivery_id, {
      boardId: BOARD, localStore: pod.localStore, harness: pod.harness, context,
      outcomeEvent, deliverToPi,
    })
    const originConv = await pod.harness.conversation(originConvId, context)
    await originConv.waitForIdle(context)
    const originEntries = (await originConv.entries({ order: 'ascending' }, 200, undefined, context)).items
    const updateEntries = originEntries.filter((e) => e.kind === TASK_UPDATE_KIND)
    const replayReceipt = pod.localStore.recordConversationOutcome({
      seq: outcomeEvent.seq, sessionId: outcomeEvent.sessionId, conversationId: originConvId, submissionId: repaired.submissionId,
    })
    const replayDelivery = await reconcileDelivery(pod.receipts, delRec.delivery_id, {
      boardId: BOARD, localStore: pod.localStore, harness: pod.harness, context, outcomeEvent, deliverToPi,
    })

    check(scope, 'replay repairs delivery from Pi submission proof with zero duplicate summaries', repaired.state === 'delivered' && repaired.reason === 'delivered-from-pi-proof' && repaired.admitted === 0 && updateEntries.length === 1, `admitted=${repaired.admitted} updateEntries=${updateEntries.length}`)
    check(scope, 'task_conversation_receipts records exact submission proof and settles queue', pod.localStore.dueConversationOutcomes(Date.now()).length === 0 && replayReceipt.replay === true && replayDelivery.reason === 'settled')

    // 3. Board outage exposure: HTTP 503 and server unreachable during renewal/completion.
    // (a) HTTP 503 during renewal/delivery:
    const outage503 = await reconcileBoardOutage(pod.receipts, admRec.operation_id, {
      boardId: BOARD, actor: ADA, workerId: 'worker-ada', localStore: pod.localStore,
      callBoard: async () => ({ status: 503, json: { error: { code: 'service_unavailable' } } }),
    })
    const localAfter503 = pod.localStore.task(adm.localTaskId)
    check(scope, 'Board 503 transitions to unresolved with safe operatorChoices and preserves verified local outcome', outage503.state === 'unresolved' && outage503.reason === 'board-503' && outage503.localPreserved === true && outage503.operatorChoices.includes('reconcile-on-recovery') && localAfter503.status === 'done', JSON.stringify(outage503.operatorChoices))

    // (b) Real Board unreachable (`running.close()`):
    await running.close()
    const unreachableProbe = await reconcileBoardOutage(pod.receipts, admRec.operation_id, {
      boardId: BOARD, actor: ADA, workerId: 'worker-ada', localStore: pod.localStore,
      callBoard: async () => await client.call('ada', 'POST', `/tasks/${boardTaskId}/renew`, { epoch: claim.epoch, token: claim.token, lease: 300 }),
    })
    const entriesDuringOutage = (await (await pod.harness.conversation(originConvId, context)).entries({ order: 'ascending' }, 200, undefined, context)).items
    check(scope, 'Board unreachable stays unresolved with explicit operatorChoices and replays zero local effects', unreachableProbe.state === 'unresolved' && unreachableProbe.reason === 'outage-preserved-local-outcome' && unreachableProbe.localPreserved === true && unreachableProbe.operatorChoices.includes('abandon-epoch-if-expired') && entriesDuringOutage.filter((e) => e.kind === TASK_UPDATE_KIND).length === 1, `${unreachableProbe.reason} choices=${unreachableProbe.operatorChoices.join(',')}`)

    // Restart Board on same dir (new ephemeral port); operator chooses 'reconcile-on-recovery'.
    running = await startBoard({ dir: boardDir, tokens })
    client = connectBoard(running)
    const recoveredBoard = await reconcileBoardOutage(pod.receipts, admRec.operation_id, {
      boardId: BOARD, actor: ADA, workerId: 'worker-ada', localStore: pod.localStore,
      callBoard: async () => await client.call('ada', 'POST', `/tasks/${boardTaskId}/complete`, {
        epoch: claim.epoch, token: claim.token, result: localAfter503.outcome,
      }),
    })
    const boardFinal = await client.readTask(boardTaskId)
    const originEntriesAfter = (await (await pod.harness.conversation(originConvId, context)).entries({ order: 'ascending' }, 200, undefined, context)).items
    check(scope, 'after Board restart, operator recovery completes Board once with zero local or summary replay', recoveredBoard.state === 'admitted' && recoveredBoard.response?.status === 200 && boardFinal?.state === 'completed' && originEntriesAfter.filter((e) => e.kind === TASK_UPDATE_KIND).length === 1, `board=${boardFinal?.state} summaries=${originEntriesAfter.filter((e) => e.kind === TASK_UPDATE_KIND).length}`)

    // Same-process delivery exception-then-retry regression (no pod.close()): reservation must release on throw.
    const spDeliveryTask = pod.localStore.create({
      owner: 'ada', agent: 'ada', scope: SCOPE_ADA, originTurnId: 'origin-turn-sp', parentSessionId: String(originConvId),
      title: 'Same-proc delivery throw', input: 'deliver throw test',
    })
    const spClaimed = pod.localStore.claim(Date.now())
    pod.localStore.beginAdmission({ taskId: spClaimed.id, executionId: spClaimed.execution_id, now: Date.now() })
    pod.localStore.recordAdmission({ taskId: spClaimed.id, executionId: spClaimed.execution_id, submissionId: 'sp-sub-1', now: Date.now() })
    pod.localStore.acceptFinish({ taskId: spClaimed.id, executionId: spClaimed.execution_id, summary: 'done sp', key: 'sp-fin', submissionId: 'sp-sub-1', now: Date.now() })
    pod.localStore.settle({ taskId: spClaimed.id, executionId: spClaimed.execution_id, outcome: 'done', summary: 'done sp', key: 'sp-set', submissionId: 'sp-sub-1', now: Date.now() })
    const spOutcome = pod.localStore.dueConversationOutcomes(Date.now())[0]
    const spDelRec = pod.receipts.prepareDelivery({
      boardId: BOARD, boardTaskId: 'sp-board-task', claimEpoch: 1, localTaskId: spDeliveryTask.id,
      eventSeq: spOutcome.seq, eventId: spOutcome.eventId, conversationId: String(originConvId),
    })
    let deliveryThrew = false
    try {
      await reconcileDelivery(pod.receipts, spDelRec.delivery_id, {
        boardId: BOARD, localStore: pod.localStore, harness: pod.harness, context,
        outcomeEvent: { ...spOutcome, sessionId: 'wrong-session-causes-409-throw' },
        deliverToPi,
      })
    } catch {
      deliveryThrew = true
    }
    const delRowAfterThrow = pod.receipts.readDelivery(spDelRec.delivery_id)
    const delRetry = await reconcileDelivery(pod.receipts, spDelRec.delivery_id, {
      boardId: BOARD, localStore: pod.localStore, harness: pod.harness, context,
      outcomeEvent: spOutcome,
      deliverToPi,
    })
    await (await pod.harness.conversation(originConvId, context)).waitForIdle(context)
    check(scope, 'reconcileDelivery exception releases in-process reservation so immediate same-process retry delivers cleanly', deliveryThrew && delRowAfterThrow.state === 'delivering' && !pod.receipts.inFlightDelivery(spDelRec.delivery_id) && delRetry.state === 'delivered' && delRetry.reason === 'delivered-from-pi-proof', `${delRowAfterThrow.state} -> ${delRetry.state} (${delRetry.reason})`)

    // Outage 409 claim_lost & 4xx refusal regression: unresolved NEVER promotes to admitted without 2xx + proof.
    const { taskId: out409BoardId, claim: out409Claim } = await createAndClaimBoardTask(client, 'ada', 'b3: 409 claim_lost outage', 300)
    const out409Rec = pod.receipts.prepareAdmission({
      boardId: BOARD, boardTaskId: out409BoardId, claimEpoch: out409Claim.epoch, actor: ADA, workerId: 'worker-ada',
    })
    const out409Adm = await reconcileClaimAdmission(pod.receipts, out409Rec.operation_id, {
      boardId: BOARD, actor: ADA, workerId: 'worker-ada', lease: leaseMeta(out409Claim, ADA),
      readBoardTask: () => client.readTask(out409BoardId),
      localStore: pod.localStore, harness: pod.harness, context,
      ensureLocalTask: ({ boardTask }) => pod.localStore.create({
        owner: 'ada', agent: 'ada', scope: SCOPE_ADA, originTurnId: `board:${boardTask.id}`,
        title: 'Outage 409 task', input: 'verify 409 gating', key: `b3-409:${boardTask.id}`,
      }),
      ensureConversation: makeEnsureConversation(pod),
    })
    await (await pod.harness.conversation(Number(out409Adm.conversationId), context)).waitForIdle(context)
    pod.localStore.acceptFinish({ taskId: out409Adm.localTaskId, executionId: out409Adm.executionId, summary: 'done 409', key: 'fin-409', submissionId: out409Adm.submissionId, now: Date.now() })
    pod.localStore.settle({ taskId: out409Adm.localTaskId, executionId: out409Adm.executionId, outcome: 'done', summary: 'done 409', key: 'set-409', submissionId: out409Adm.submissionId, now: Date.now() })

    const outDuring503 = await reconcileBoardOutage(pod.receipts, out409Rec.operation_id, {
      boardId: BOARD, actor: ADA, workerId: 'worker-ada', localStore: pod.localStore,
      callBoard: async () => ({ status: 503, json: { error: { code: 'service_unavailable' } } }),
    })
    const out403Refused = await reconcileBoardOutage(pod.receipts, out409Rec.operation_id, {
      boardId: BOARD, actor: ADA, workerId: 'worker-ada', localStore: pod.localStore,
      callBoard: async () => ({ status: 403, json: { error: { code: 'forbidden' } } }),
    })
    const out409ClaimLost = await reconcileBoardOutage(pod.receipts, out409Rec.operation_id, {
      boardId: BOARD, actor: ADA, workerId: 'worker-ada', localStore: pod.localStore,
      callBoard: async () => ({ status: 409, json: { error: { code: 'claim_lost' } } }),
    })
    const outAfterSettled = await reconcileBoardOutage(pod.receipts, out409Rec.operation_id, {
      boardId: BOARD, actor: ADA, workerId: 'worker-ada', localStore: pod.localStore,
      callBoard: async () => { throw new Error('should not callBoard on settled receipt') },
    })
    check(scope, 'reconcileBoardOutage refuses 403 and supersedes 409 claim_lost without promoting to admitted', outDuring503.state === 'unresolved' && out403Refused.state === 'unresolved' && out403Refused.reason === 'board-client-refused' && out409ClaimLost.state === 'superseded' && out409ClaimLost.reason === 'board-claim-lost' && out409ClaimLost.localPreserved === true && outAfterSettled.state === 'superseded' && outAfterSettled.reason === 'settled', `${out403Refused.state}:${out403Refused.reason} / ${out409ClaimLost.state}:${out409ClaimLost.reason} / ${outAfterSettled.reason}`)

    // 4. Untrusted thrown messages & closed vocabulary enforcement.
    const { taskId: guardBoardId, claim: guardClaim } = await createAndClaimBoardTask(client, 'ada', 'b3: untrusted guard', 300)
    const guardRec = pod.receipts.prepareAdmission({
      boardId: BOARD, boardTaskId: guardBoardId, claimEpoch: guardClaim.epoch, actor: ADA, workerId: 'worker-ada',
    })
    const untrustedOut = await reconcileClaimAdmission(pod.receipts, guardRec.operation_id, {
      boardId: BOARD, actor: ADA, workerId: 'worker-ada', lease: leaseMeta(guardClaim, ADA),
      readBoardTask: async () => { throw new Error('test-token-marker-secret') },
      localStore: pod.localStore, harness: pod.harness, context,
      ensureLocalTask: () => { throw new Error('unreachable') },
      ensureConversation: makeEnsureConversation(pod),
    })
    let unknownReasonRejected = false
    try {
      pod.receipts.recordAdmission(guardRec.operation_id, 'unresolved', { reason: 'test-token-marker-secret', workerId: 'worker-ada', actor: ADA })
    } catch {
      unknownReasonRejected = true
    }
    const bytes = await sqliteBytes(pod.receiptsPath)
    check(scope, 'untrusted thrown messages are mapped to closed reasons and never stored in receipt store', untrustedOut.state === 'unresolved' && untrustedOut.reason === 'board-unreachable' && unknownReasonRejected && !bytes.includes('test-token-marker-secret') && !String(untrustedOut.note).includes('test-token-marker-secret'))
    check(scope, 'no claim token ever reached receipt store across all boundaries', !bytes.includes(claim.token) && !bytes.includes(guardClaim.token))
  } finally {
    await pod.close()
    await running.close()
  }
}

try {
  await scenario('b1-crash-windows', boundary1CrashWindows)
  await scenario('b1-capacity', boundary1CapacitySovereignty)
  await scenario('b2-live-fencing', boundary2LiveFencingAndRace)
  await scenario('b3-delivery-outage', boundary3DeliveryAndOutage)
} finally {
  if (!keep) await Promise.all(scratch.map((dir) => rm(dir, { recursive: true, force: true })))
}

const failed = results.filter((result) => !result.ok)
if (asJson) {
  console.log(JSON.stringify({ passed: results.length - failed.length, failed: failed.length, results }, null, 2))
} else {
  for (const result of results) {
    console.log(`${result.ok ? 'PASS' : 'FAIL'}  ${result.scope.padEnd(20)} ${result.name}${result.detail ? `\n      ${result.detail}` : ''}`)
  }
  console.log(`\n${results.length - failed.length} passed, ${failed.length} failed${keep ? ' (temporary directories kept)' : ''}`)
}
if (failed.length > 0) process.exitCode = 1
