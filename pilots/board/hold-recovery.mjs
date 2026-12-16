// The opt-in fault-injection run for the #96/#100 **hold -> release -> unblock -> #99 admission gate**
// boundary. Standalone pilot script (no `*.test.mjs`, not part of `npm run check` or `npm run pilot`).
//
// Drives three real authorities:
//   * the pod's real Task ledger (`src/task-store.mjs`, with #99 `maxRunningTasks: 1`),
//   * the real Pi Durable Harness (`@earendil-works/pi-durable`, `Harness`, `openNodeSqliteStorage`),
//   * the pinned `@vercel/board@0.75.0` over loopback HTTP (`kind: 'execution-hold'`).
//
//   node hold-recovery.mjs [--json] [--keep]
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai'
import { Harness, configure, createRegistry, defineExtension, defineTool } from '@earendil-works/pi-durable'
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node'
import { executionHealthReport } from '../../src/execution-health.mjs'
import { openTaskStore } from '../../src/task-store.mjs'
import {
  HOLD_KIND,
  HOLD_OPERATOR_ACTIONS,
  admitAfterRelease,
  holdReasonFor,
  openHoldReceipts,
  reconcileHoldRelease,
} from './hold-receipts.mjs'
import { newTokens, startBoard } from './server.mjs'

const args = new Set(process.argv.slice(2))
const keep = args.has('--keep')
const asJson = args.has('--json')

const CHANNEL = 'private/hold'
const BOARD = 'pilot-board:private-hold'
const ADA = 'pilot:user:ada'
const GRACE = 'pilot:user:grace'
const RECONCILER = ADA
const OWNER = 'ada'
const AGENT = 'pilot-agent'
const SCOPE = 'pilot-hold-recovery'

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
  const dir = await mkdtemp(join(tmpdir(), `manolo-hold-${name}-`))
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

async function launchBoard({ dir, tokens, group = 'run' }) {
  const running = await startBoard({ dir, tokens })
  track(`board ${running.url}`, () => running.close(), group)
  return running
}

function connect(getRunning) {
  const counter = { posts: 0, unblocks: 0, blocks: 0, reads: 0 }
  const call = async (who, method, path, body) => {
    const running = getRunning()
    if (method === 'GET') counter.reads += 1
    if (method === 'POST') {
      counter.posts += 1
      if (String(path).includes('/unblock')) counter.unblocks += 1
      if (String(path).includes('/block')) counter.blocks += 1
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
    async createHeld({ text, reason, actor = 'ada' }) {
      const created = await call('ada', 'POST', '/tasks', { channel: CHANNEL, text })
      const task = created.json.task
      const claimed = await call(actor, 'POST', `/tasks/${task.id}/claim`, { lease: 300 })
      const claim = claimed.json.claim
      const blocked = await call(actor, 'POST', `/tasks/${task.id}/block`, {
        kind: HOLD_KIND, reason, epoch: claim.epoch, token: claim.token,
      })
      if (blocked.status !== 200) throw new Error(`the board did not hold the task: ${blocked.status}`)
      const held = await this.readTask(task.id)
      return { taskId: task.id, boardEpoch: held.epoch }
    },
    unblockAs(taskId, { who = 'ada', fault = 'none', secret = 'secret' } = {}) {
      return async () => {
        const answer = await call(who, 'POST', `/tasks/${taskId}/unblock`, {})
        if (fault === 'lose-ack') throw new Error(`reply lost after commit: ${secret}`)
        return answer
      }
    },
  }
}

async function setupChannel(call) {
  await call('ada', 'POST', '/grants', { principals: [{ kind: 'everyone' }], can: { [`${CHANNEL}/`]: [] } })
  await call('ada', 'POST', '/grants', { principals: [{ kind: 'user', userId: 'ada' }], can: { [`${CHANNEL}/`]: 'all' } })
  await call('ada', 'POST', '/grants', { principals: [{ kind: 'user', userId: 'grace' }], can: { [`${CHANNEL}/`]: ['read', 'post', 'label'] } })
  await call('ada', 'POST', '/channels', { path: CHANNEL })
}

const unblocksFor = (events, taskId) => (Array.isArray(events) ? events : [])
  .filter((event) => event?.type === 'task.unblocked' && String(event?.payload?.id) === String(taskId))

async function openPod(dir, { maxRunningTasks = 1, holdGate = null, onHoldEntered = null, group = 'run' } = {}) {
  const tasksFile = join(dir, 'tasks.sqlite')
  const piFile = join(dir, 'pi.sqlite')
  const receiptsFile = join(dir, 'holds.sqlite')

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
    const toolResults = messages.filter((m) => m.role === 'toolResult')
    if (text.includes('FAIL_PROBE_3X')) {
      if (toolResults.length < 3) {
        return fauxAssistantMessage(fauxToolCall('fail_probe', { target: 'endpoint-a' }), { stopReason: 'toolUse' })
      }
      return fauxAssistantMessage('Probe repeated three times and stalled.')
    }
    if (text.includes('LIVE_IN_FLIGHT') && toolResults.length === 0) {
      return fauxAssistantMessage(fauxToolCall('live_hold', {}), { stopReason: 'toolUse' })
    }
    return fauxAssistantMessage(`Completed: ${text.slice(0, 60)}`)
  }
  for (const method of ['stream', 'streamSimple']) {
    provider[method] = (...rest) => {
      modelCalls.push(Date.now())
      faux.appendResponses([respond])
      return faux.provider[method](...rest)
    }
  }
  const models = createModels()
  models.setProvider(provider)

  const registry = createRegistry()
  const extension = defineExtension({
    name: 'pilot-hold-tools',
    tools: [
      defineTool({
        name: 'fail_probe',
        callers: ['model'],
        replay: 'safe',
        description: 'Deterministic failing probe tool for repetition diagnostics',
        parameters: { type: 'object', properties: { target: { type: 'string' } }, additionalProperties: false },
        execute: async () => ({
          output: [{ type: 'text', text: 'error: safety refusal' }],
          isError: true,
        }),
      }),
      defineTool({
        name: 'live_hold',
        callers: ['model'],
        replay: 'unsafe',
        description: 'Hold Pi submission open until released or aborted',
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
    tasksFile,
    piFile,
    receiptsFile,
    modelCalls,
    models,
    model: { provider: 'manolo-pilot', modelId: 'pilot-model' },
    registry,
    extension,
    tasksDb: undefined,
    localStore: undefined,
    harness: undefined,
    receipts: undefined,
    closed: false,
    async open() {
      this.tasksDb = new DatabaseSync(tasksFile)
      this.localStore = openTaskStore(this.tasksDb, { maxRunningTasks })
      this.harness = await Harness.open(await openNodeSqliteStorage(piFile), { models: this.models, registry: this.registry }, context)
      this.harness.resume()
      this.receipts = openHoldReceipts(receiptsFile)
      this.closed = false
      return this
    },
    reopenReceipts() {
      this.receipts?.close()
      this.receipts = openHoldReceipts(receiptsFile)
      return this.receipts
    },
    async close() {
      if (this.closed) return
      this.closed = true
      this.receipts?.close()
      this.receipts = undefined
      if (this.harness) {
        await this.harness.close(context).catch(() => {})
        this.harness = undefined
      }
      try {
        this.tasksDb?.close()
      } catch {
        // already closed
      }
      this.tasksDb = undefined
      this.localStore = undefined
    },
  }
  track(`pod ${dir}`, () => pod.close(), group)
  await pod.open()
  return pod
}

function slotsUsed(tasksFile) {
  const db = new DatabaseSync(tasksFile, { readOnly: true })
  try {
    return Number(db.prepare('SELECT COUNT(*) AS n FROM task_ledger WHERE slot_held=1').get().n)
  } finally {
    db.close()
  }
}

function queueRowOf(tasksFile, taskId) {
  const db = new DatabaseSync(tasksFile, { readOnly: true })
  try {
    const row = db.prepare('SELECT id, status, execution_id, hold_code, hold_epoch, slot_held, admitted_submission_id, claim_expires FROM task_ledger WHERE id=?').get(taskId)
    return row
      ? {
          id: row.id,
          status: row.status,
          executionId: row.execution_id,
          holdCode: row.hold_code,
          holdEpoch: Number(row.hold_epoch ?? 0),
          slotHeld: Number(row.slot_held ?? 0),
          admittedSubmissionId: row.admitted_submission_id,
          claimExpires: row.claim_expires,
        }
      : undefined
  } finally {
    db.close()
  }
}

async function createConversationForTask(pod, taskId, executionId) {
  return await pod.harness.commit(async (tx) => {
    const { id } = await tx.createConversation({ ownership: { kind: 'ownerless' } })
    await configure(tx, id, {
      model: pod.model,
      instructions: 'Execute the pilot Task cleanly.',
      extensions: { add: [pod.extension] },
      tools: pod.extension.tools,
      modelTools: pod.extension.tools,
    })
    return id
  }, context).then((convId) => {
    pod.localStore.bindTaskSession({ taskId, executionId, sessionId: String(convId), now: Date.now() })
    return convId
  })
}

async function admitToPi(pod, { taskId, executionId, convId, prompt, requestId, now = Date.now() }) {
  const auth = pod.localStore.beginAdmission({ taskId, executionId, now })
  if (!auth.allowed) return { admitted: false, reason: auth.reason === 'capacity' ? 'capacity-full' : auth.reason }
  const conv = await pod.harness.conversation(convId, context)
  const subId = await pod.harness.commit((tx) => conv.admit(tx, {
    type: 'input',
    content: prompt,
    requestId,
    whenBusy: 'reject',
  }), context)
  pod.localStore.recordAdmission({ taskId, executionId, submissionId: String(subId), now })
  return { admitted: true, submissionId: String(subId) }
}

async function readConversationEntries(pod, convId) {
  const conv = await pod.harness.conversation(convId, context)
  const items = []
  let cursor
  while (true) {
    const page = await conv.entries({ order: 'ascending' }, 200, cursor, context)
    items.push(...page.items)
    if (!page.next) break
    cursor = page.next
  }
  return items
}

async function isPiSubmissionRunning(pod, submissionId) {
  if (!submissionId) return false
  const sub = await pod.harness.submission(Number(submissionId), context).catch(() => undefined)
  if (!sub) return false
  const st = await sub.status(context).catch(() => undefined)
  return Boolean(st && st.status !== 'done' && st.status !== 'unanswered')
}

async function waitSubmissionSettled(pod, submissionId, label) {
  await until(async () => !(await isPiSubmissionRunning(pod, submissionId)), label)
}

// -------------------------------------------------------------------------------------------------
// Scenario 1: Confirmed stall/hold places one Board hold (`execution-hold`), releases #99 slot
// (0 slots held), keeps local diagnostic evidence (`failureClass`, streak, attempts), never retries.
// -------------------------------------------------------------------------------------------------
async function scenarioHeldZeroSlots(board) {
  const scope = 'held-zero-slots'
  const dir = await scratchDir('s1')
  const pod = await openPod(dir, { maxRunningTasks: 1 })
  const now = Date.now()

  const task = pod.localStore.create({
    owner: OWNER, agent: AGENT, scope: SCOPE, originTurnId: 's1-turn',
    title: 'Stalled probe task', input: 'FAIL_PROBE_3X', key: 's1:task', now,
  })
  const claimed = pod.localStore.claim(now)
  const convId = await createConversationForTask(pod, task.id, claimed.execution_id)
  const adm = await admitToPi(pod, {
    taskId: task.id, executionId: claimed.execution_id, convId,
    prompt: 'FAIL_PROBE_3X', requestId: 's1-req-1', now,
  })
  await waitSubmissionSettled(pod, adm.submissionId, 's1 probe run settles')

  // Verify real retained execution-health streak evidence over Pi entries.
  const entries = await readConversationEntries(pod, convId)
  const health = executionHealthReport([{ id: `conversation:${convId}`, entries, complete: true }])
  const candidate = health.candidates[0]
  check(scope, 'real Pi retained entries retain repetition candidate streak 3/3',
    health.candidates.length === 1 && candidate?.operation?.tool === 'fail_probe'
      && candidate?.streak?.length === 3 && candidate?.streak?.threshold === 3,
    `candidates=${health.candidates.length}, streak=${candidate?.streak?.length}/${candidate?.streak?.threshold}`)

  // Place durable local hold and single Board `execution-hold`.
  pod.localStore.hold({
    taskId: task.id,
    executionId: claimed.execution_id,
    submissionId: adm.submissionId,
    code: 'repeated_refusal_hold',
    reason: 'Three identical safety refusals.',
    failureClass: 'provider_refusal',
    attempts: 3,
    key: 's1:hold',
    now: now + 100,
  })
  const heldBoard = await board.createHeld({
    text: 's1 held task',
    reason: holdReasonFor(task.id, claimed.execution_id, 'provider_refusal'),
  })

  const boardView = await board.readTask(heldBoard.taskId)
  const localView = pod.localStore.get(SCOPE, task.id)
  const row = queueRowOf(pod.tasksFile, task.id)
  check(scope, 'places one Board hold (kind: execution-hold) with closed reason',
    boardView?.blocked?.kind === HOLD_KIND && boardView?.blocked?.reason === holdReasonFor(task.id, claimed.execution_id, 'provider_refusal'),
    JSON.stringify(boardView?.blocked))
  check(scope, 'releases local #99 capacity slot (0 slots held) and keeps diagnostic evidence',
    row?.status === 'waiting' && row?.slotHeld === 0 && slotsUsed(pod.tasksFile) === 0
      && localView?.hold?.failureClass === 'provider_refusal' && localView?.hold?.attempts === 3,
    `status=${row?.status}, slotHeld=${row?.slotHeld}, failureClass=${localView?.hold?.failureClass}`)

  // Never silently retries while held, and another task can use the freed #99 slot.
  const follower = pod.localStore.create({
    owner: OWNER, agent: AGENT, scope: SCOPE, originTurnId: 's1-turn-2',
    title: 'Follower uses freed slot', input: 'DO_WORK', key: 's1:follower', now: now + 200,
  })
  const followerClaimed = pod.localStore.claim(now + 200)
  pod.localStore.beginAdmission({ taskId: follower.id, executionId: followerClaimed.execution_id, now: now + 205 })
  pod.localStore.recordAdmission({ taskId: follower.id, executionId: followerClaimed.execution_id, submissionId: 's1-follower-sub', now: now + 210 })
  check(scope, 'freed slot serves another task immediately while held task stays unretried',
    followerClaimed?.id === follower.id && slotsUsed(pod.tasksFile) === 1,
    `claimed=${followerClaimed?.id}`)
  pod.localStore.acceptFinish({
    taskId: follower.id, executionId: followerClaimed.execution_id, submissionId: 's1-follower-sub',
    summary: 'done', key: 's1:follower:finish', now: now + 290,
  })
  pod.localStore.settle({
    taskId: follower.id, executionId: followerClaimed.execution_id, submissionId: 's1-follower-sub',
    outcome: 'done', summary: 'done', key: 's1:follower:done', now: now + 300,
  })
  const modelCallsBeforeWait = pod.modelCalls.length
  const silentClaim = pod.localStore.claim(now + 400)
  check(scope, 'held task is never silently retried or claimed after slot frees',
    silentClaim === undefined && pod.modelCalls.length === modelCallsBeforeWait && queueRowOf(pod.tasksFile, task.id)?.status === 'waiting',
    `silentClaim=${silentClaim?.id ?? 'none'}`)
  await pod.close()
}

// -------------------------------------------------------------------------------------------------
// Scenario 2: Authorized owner releaseHold -> reconcile Board unblock -> #99 capacity gate full
// defers cleanly without losing release or double-unblocking -> slot frees -> admits exactly once.
// -------------------------------------------------------------------------------------------------
async function scenarioReleaseAndCapacity(board) {
  const scope = 'release-and-capacity'
  const dir = await scratchDir('s2')
  const pod = await openPod(dir, { maxRunningTasks: 1 })
  const now = Date.now()

  const task = pod.localStore.create({
    owner: OWNER, agent: AGENT, scope: SCOPE, originTurnId: 's2-turn',
    title: 'Held then released task', input: 'NORMAL_WORK', key: 's2:task', now,
  })
  const claimed = pod.localStore.claim(now)
  const convId = await createConversationForTask(pod, task.id, claimed.execution_id)
  const priorAdm = await admitToPi(pod, {
    taskId: task.id, executionId: claimed.execution_id, convId,
    prompt: 'FIRST_ATTEMPT', requestId: 's2-req-1', now,
  })
  await waitSubmissionSettled(pod, priorAdm.submissionId, 's2 prior submission settles')
  pod.localStore.hold({
    taskId: task.id, executionId: claimed.execution_id, submissionId: priorAdm.submissionId,
    code: 'repeated_refusal_hold', reason: 'Repeated refusal.', failureClass: 'provider_refusal',
    attempts: 3, key: 's2:hold', now: now + 50,
  })
  const heldBoard = await board.createHeld({
    text: 's2 held task',
    reason: holdReasonFor(task.id, claimed.execution_id, 'provider_refusal'),
  })

  // Blocker occupies the 1 #99 capacity slot.
  const blocker = pod.localStore.create({
    owner: OWNER, agent: AGENT, scope: SCOPE, originTurnId: 's2-blocker',
    title: 'Capacity blocker', input: 'BLOCK', key: 's2:blocker', now: now + 60,
  })
  const blockerClaimed = pod.localStore.claim(now + 60)
  pod.localStore.beginAdmission({ taskId: blocker.id, executionId: blockerClaimed.execution_id, now: now + 65 })
  pod.localStore.recordAdmission({ taskId: blocker.id, executionId: blockerClaimed.execution_id, submissionId: 's2-blocker-sub', now: now + 70 })

  // Authorized owner calls releaseHold on the local ledger.
  const released = pod.localStore.releaseHold({ taskId: task.id, scope: SCOPE, holdEpoch: pod.localStore.get(SCOPE, task.id).hold.epoch, now: now + 100 })
  const releaseMeta = {
    taskId: task.id,
    executionId: claimed.execution_id,
    holdEpoch: released.holdEpoch,
    failureClass: 'provider_refusal',
    releaseActor: OWNER,
    releaseReason: 'owner-reviewed-and-released',
  }
  const op = pod.receipts.prepare({
    board: BOARD,
    boardTaskId: heldBoard.taskId,
    ...releaseMeta,
    reconciler: RECONCILER,
    boardEpoch: heldBoard.boardEpoch,
    now: Date.now(),
  })

  const reconciled = await reconcileHoldRelease(pod.receipts, op.operationId, {
    board: BOARD,
    readTask: () => board.readTask(heldBoard.taskId),
    readEvents: () => board.readEvents(),
    readRelease: async () => releaseMeta,
    unblock: board.unblockAs(heldBoard.taskId),
    now: Date.now(),
  })
  check(scope, 'reconcileHoldRelease unblocks Board once and settles published',
    reconciled.state === 'published' && reconciled.reason === 'proved-by-unblock' && reconciled.posted === 1
      && unblocksFor(await board.readEvents(), heldBoard.taskId).length === 1,
    `${reconciled.state} ${reconciled.reason}`)

  // Capacity full -> admitAfterRelease defers cleanly without losing release or double-unblocking.
  let replacementAdmissions = 0
  const runAdmitGate = () => admitAfterRelease(pod.receipts, op.operationId, {
    board: BOARD,
    readTask: () => board.readTask(heldBoard.taskId),
    readEvents: () => board.readEvents(),
    readRelease: async () => releaseMeta,
    readQueue: async () => queueRowOf(pod.tasksFile, task.id),
    isPiRunning: async () => isPiSubmissionRunning(pod, priorAdm.submissionId),
    hasCapacity: async () => {
      const view = pod.localStore.get(SCOPE, task.id)
      return view?.waiting?.reason !== 'capacity' && slotsUsed(pod.tasksFile) < 1
    },
    admit: async () => {
      const nextClaim = pod.localStore.claim(Date.now())
      if (!nextClaim || nextClaim.id !== task.id) return { admitted: false, reason: 'capacity-full' }
      const adm = await admitToPi(pod, {
        taskId: task.id, executionId: nextClaim.execution_id, convId,
        prompt: 'RESUMED_AFTER_HOLD_RELEASE', requestId: `s2-req-epoch-${released.holdEpoch}`, now: Date.now(),
      })
      if (adm.admitted) replacementAdmissions += 1
      return adm
    },
    now: Date.now(),
  })

  const deferred = await runAdmitGate()
  const repeatReconcile = await reconcileHoldRelease(pod.receipts, op.operationId, {
    board: BOARD,
    readTask: () => board.readTask(heldBoard.taskId),
    readEvents: () => board.readEvents(),
    readRelease: async () => releaseMeta,
    unblock: async () => { throw new Error('must not double-unblock') },
  })
  const queuedView = pod.localStore.get(SCOPE, task.id)
  check(scope, '#99 capacity full defers cleanly with capacity-full, 0 slot leak, and 0 duplicate unblocks',
    deferred.reason === 'capacity-full' && deferred.admitted === 0
      && queuedView?.status === 'queued' && queuedView?.waiting?.reason === 'capacity'
      && queueRowOf(pod.tasksFile, task.id)?.slotHeld === 0
      && repeatReconcile.reason === 'settled' && repeatReconcile.posted === 0
      && deferred.operatorChoices.some((c) => c.action === 'wait-for-capacity'),
    `deferred=${deferred.reason}, waiting=${queuedView?.waiting?.reason}`)

  // Free the #99 slot -> admitAfterRelease admits exactly once!
  pod.localStore.acceptFinish({
    taskId: blocker.id, executionId: blockerClaimed.execution_id, submissionId: 's2-blocker-sub',
    summary: 'blocker finished', key: 's2:blocker:finish', now: Date.now(),
  })
  pod.localStore.settle({
    taskId: blocker.id, executionId: blockerClaimed.execution_id, submissionId: 's2-blocker-sub',
    outcome: 'done', summary: 'blocker finished', key: 's2:blocker:done', now: Date.now(),
  })
  const admitted = await runAdmitGate()
  const repeatedAdmit = await runAdmitGate()
  const runningRow = queueRowOf(pod.tasksFile, task.id)
  await waitSubmissionSettled(pod, runningRow.admittedSubmissionId, 's2 resumed submission finishes')
  check(scope, 'slot frees -> admits exactly once, repeated call is already-admitted',
    admitted.reason === 'admitted' && admitted.admitted === 1
      && repeatedAdmit.reason === 'already-admitted' && repeatedAdmit.admitted === 0
      && replacementAdmissions === 1 && runningRow?.slotHeld === 1
      && unblocksFor(await board.readEvents(), heldBoard.taskId).length === 1,
    `admitted=${admitted.reason}/${repeatedAdmit.reason}, count=${replacementAdmissions}`)
  await pod.close()
}

// -------------------------------------------------------------------------------------------------
// Scenario 3: Board outage during hold release -> fails closed with `board-unreachable` and
// explicit `operatorChoices` (private ledger continues unaffected) -> Board restarts on new port ->
// operator invokes `retry-reconcile` -> recovers cleanly with 1 unblock and 1 admission.
// -------------------------------------------------------------------------------------------------
async function scenarioOutageOperatorChoices() {
  const scope = 'outage-operator-choices'
  const boardDir = await scratchDir('s3-board')
  const podDir = await scratchDir('s3-pod')
  const tokens = newTokens(['ada', 'grace'])
  let running = await launchBoard({ dir: boardDir, tokens, group: 's3' })
  const port1 = new URL(running.url).port
  const client1 = connect(() => running)
  await setupChannel(client1.call)

  const pod = await openPod(podDir, { maxRunningTasks: 1, group: 's3' })
  const now = Date.now()
  const task = pod.localStore.create({
    owner: OWNER, agent: AGENT, scope: SCOPE, originTurnId: 's3-turn',
    title: 'Outage hold task', input: 'OUTAGE_WORK', key: 's3:task', now,
  })
  const claimed = pod.localStore.claim(now)
  const convId = await createConversationForTask(pod, task.id, claimed.execution_id)
  pod.localStore.beginAdmission({ taskId: task.id, executionId: claimed.execution_id, now: now + 5 })
  pod.localStore.recordAdmission({ taskId: task.id, executionId: claimed.execution_id, submissionId: 's3-sub-1', now: now + 8 })
  pod.localStore.hold({
    taskId: task.id, executionId: claimed.execution_id, submissionId: 's3-sub-1', code: 'unexpected_stop_hold',
    reason: 'Unexpected stop.', failureClass: 'unexpected_stop', attempts: 2, key: 's3:hold', now: now + 10,
  })
  const heldBoard = await client1.createHeld({
    text: 's3 held task',
    reason: holdReasonFor(task.id, claimed.execution_id, 'unexpected_stop'),
  })

  // Real Board outage!
  await running.close()

  // Private ledger work continues unaffected on the same pod while the Board is unreachable!
  const privateTask = pod.localStore.create({
    owner: OWNER, agent: AGENT, scope: SCOPE, originTurnId: 's3-priv',
    title: 'Private work during Board outage', input: 'PRIVATE', key: 's3:priv', now: Date.now(),
  })
  const privClaimed = pod.localStore.claim(Date.now())
  if (privClaimed?.id === privateTask.id) {
    pod.localStore.beginAdmission({ taskId: privateTask.id, executionId: privClaimed.execution_id, now: Date.now() })
    pod.localStore.recordAdmission({ taskId: privateTask.id, executionId: privClaimed.execution_id, submissionId: 's3-priv-sub', now: Date.now() })
    pod.localStore.acceptFinish({
      taskId: privateTask.id, executionId: privClaimed.execution_id, submissionId: 's3-priv-sub',
      summary: 'private completed during outage', key: 's3:priv:finish', now: Date.now(),
    })
    pod.localStore.settle({
      taskId: privateTask.id, executionId: privClaimed.execution_id, submissionId: 's3-priv-sub',
      outcome: 'done', summary: 'private completed during outage', key: 's3:priv:done', now: Date.now(),
    })
  }
  const privView = pod.localStore.get(SCOPE, privateTask.id)
  check(scope, 'private Task ledger work continues unaffected during Board outage',
    privClaimed?.id === privateTask.id && privView?.status === 'done',
    `private status=${privView?.status}`)

  const released = pod.localStore.releaseHold({ taskId: task.id, scope: SCOPE, holdEpoch: pod.localStore.get(SCOPE, task.id).hold.epoch, now: now + 20 })
  const releaseMeta = {
    taskId: task.id,
    executionId: claimed.execution_id,
    holdEpoch: released.holdEpoch,
    failureClass: 'unexpected_stop',
    releaseActor: OWNER,
    releaseReason: 'operator-release-before-outage',
  }
  const op = pod.receipts.prepare({
    board: BOARD,
    boardTaskId: heldBoard.taskId,
    ...releaseMeta,
    reconciler: RECONCILER,
    boardEpoch: heldBoard.boardEpoch,
    now: Date.now(),
  })

  const during = await reconcileHoldRelease(pod.receipts, op.operationId, {
    board: BOARD,
    readTask: () => client1.readTask(heldBoard.taskId),
    readEvents: () => client1.readEvents(),
    readRelease: async () => releaseMeta,
    unblock: async () => { throw new Error('must not unblock during outage') },
    now: Date.now(),
  })
  const gateDuringOutage = await admitAfterRelease(pod.receipts, op.operationId, {
    board: BOARD,
    readTask: () => client1.readTask(heldBoard.taskId),
    readEvents: () => client1.readEvents(),
    readRelease: async () => releaseMeta,
    readQueue: async () => queueRowOf(pod.tasksFile, task.id),
    isPiRunning: async () => false,
    hasCapacity: async () => slotsUsed(pod.tasksFile) < 1,
    admit: async () => { throw new Error('must not admit during outage') },
  })
  const retryChoice = during.operatorChoices.find((choice) => choice.action === 'retry-reconcile')
  check(scope, 'Board outage fails closed with board-unreachable and structured operatorChoices',
    during.state === 'unresolved' && during.reason === 'board-unreachable' && during.posted === 0
      && gateDuringOutage.reason === 'admit-before-reconcile' && gateDuringOutage.admitted === 0
      && retryChoice?.operationId === op.operationId
      && retryChoice?.holdEpoch === released.holdEpoch
      && retryChoice?.boardEpoch === heldBoard.boardEpoch
      && during.operatorChoices.every((c) => HOLD_OPERATOR_ACTIONS.includes(c.action)),
    `${during.state} ${during.reason}, choices=${during.operatorChoices.map((c) => c.action).join(',')}`)

  // Board restarts on a NEW ephemeral port over the same directory!
  running = await launchBoard({ dir: boardDir, tokens, group: 's3' })
  const port2 = new URL(running.url).port
  const client2 = connect(() => running)
  check(scope, 'restarted Board runs on a new port while operationId stays identical',
    port1 !== port2, `port1=${port1}, port2=${port2}`)

  // Operator invokes `retry-reconcile`.
  const recovered = await reconcileHoldRelease(pod.receipts, retryChoice.operationId, {
    board: BOARD,
    readTask: () => client2.readTask(heldBoard.taskId),
    readEvents: () => client2.readEvents(),
    readRelease: async () => releaseMeta,
    unblock: client2.unblockAs(heldBoard.taskId),
    now: Date.now(),
  })
  let admissions = 0
  const adm = await admitAfterRelease(pod.receipts, retryChoice.operationId, {
    board: BOARD,
    readTask: () => client2.readTask(heldBoard.taskId),
    readEvents: () => client2.readEvents(),
    readRelease: async () => releaseMeta,
    readQueue: async () => queueRowOf(pod.tasksFile, task.id),
    isPiRunning: async () => false,
    hasCapacity: async () => slotsUsed(pod.tasksFile) < 1,
    admit: async () => {
      const c = pod.localStore.claim(Date.now())
      if (!c || c.id !== task.id) return { admitted: false, reason: 'capacity-full' }
      const r = await admitToPi(pod, {
        taskId: task.id, executionId: c.execution_id, convId,
        prompt: 'RECOVERED_AFTER_OUTAGE', requestId: 's3-req-2', now: Date.now(),
      })
      if (r.admitted) admissions += 1
      return r
    },
    now: Date.now(),
  })
  const runningRow = queueRowOf(pod.tasksFile, task.id)
  if (runningRow?.admittedSubmissionId) {
    await waitSubmissionSettled(pod, runningRow.admittedSubmissionId, 's3 submission finishes')
  }
  check(scope, 'operator retry-reconcile recovers with 1 unblock and 1 admission',
    recovered.state === 'published' && recovered.reason === 'proved-by-unblock' && recovered.posted === 1
      && adm.reason === 'admitted' && adm.admitted === 1 && admissions === 1
      && unblocksFor(await client2.readEvents(), heldBoard.taskId).length === 1,
    `${recovered.state}, adm=${adm.reason}, unblocks=${unblocksFor(await client2.readEvents(), heldBoard.taskId).length}`)
  await closeTracked('s3')
}

// -------------------------------------------------------------------------------------------------
// Scenario 4: Crash mid-`publishing` and lost unblock ack -> recovers by reading Board events
// (`proved-by-read`, 0 duplicate writes) or cleans stale crash marker and completes with 1 unblock.
// -------------------------------------------------------------------------------------------------
async function scenarioCrashAndLostAck(board) {
  const scope = 'crash-and-lost-ack'

  // 4a. Crash mid-`publishing` while Board hold is still intact -> cleans stale marker, 1 unblock.
  {
    const dir = await scratchDir('s4a')
    const pod = await openPod(dir, { maxRunningTasks: 1 })
    const now = Date.now()
    const task = pod.localStore.create({
      owner: OWNER, agent: AGENT, scope: SCOPE, originTurnId: 's4a-turn',
      title: 'Crash mid publishing', input: 'WORK_4A', key: 's4a:task', now,
    })
    const claimed = pod.localStore.claim(now)
    const convId = await createConversationForTask(pod, task.id, claimed.execution_id)
    pod.localStore.beginAdmission({ taskId: task.id, executionId: claimed.execution_id, now: now + 5 })
    pod.localStore.recordAdmission({ taskId: task.id, executionId: claimed.execution_id, submissionId: 's4a-sub-1', now: now + 8 })
    pod.localStore.hold({
      taskId: task.id, executionId: claimed.execution_id, submissionId: 's4a-sub-1', code: 'context_overflow_hold',
      reason: 'Overflow.', failureClass: 'context_overflow', attempts: 2, key: 's4a:hold', now: now + 10,
    })
    const heldBoard = await board.createHeld({
      text: 's4a held',
      reason: holdReasonFor(task.id, claimed.execution_id, 'context_overflow'),
    })
    const released = pod.localStore.releaseHold({ taskId: task.id, scope: SCOPE, holdEpoch: pod.localStore.get(SCOPE, task.id).hold.epoch, now: now + 20 })
    const releaseMeta = {
      taskId: task.id, executionId: claimed.execution_id, holdEpoch: released.holdEpoch,
      failureClass: 'context_overflow', releaseActor: OWNER, releaseReason: 'trimmed-context',
    }
    const op = pod.receipts.prepare({
      board: BOARD, boardTaskId: heldBoard.taskId, ...releaseMeta,
      reconciler: RECONCILER, boardEpoch: heldBoard.boardEpoch, now: Date.now(),
    })
    // Simulate crash mid-`publishing` before HTTP write.
    pod.receipts.claim(op.operationId)
    pod.reopenReceipts()

    const repaired = await reconcileHoldRelease(pod.receipts, op.operationId, {
      board: BOARD,
      readTask: () => board.readTask(heldBoard.taskId),
      readEvents: () => board.readEvents(),
      readRelease: async () => releaseMeta,
      unblock: board.unblockAs(heldBoard.taskId),
      now: Date.now(),
    })
    const adm = await admitAfterRelease(pod.receipts, op.operationId, {
      board: BOARD,
      readTask: () => board.readTask(heldBoard.taskId),
      readEvents: () => board.readEvents(),
      readRelease: async () => releaseMeta,
      readQueue: async () => queueRowOf(pod.tasksFile, task.id),
      isPiRunning: async () => false,
      hasCapacity: async () => slotsUsed(pod.tasksFile) < 1,
      admit: async () => {
        const c = pod.localStore.claim(Date.now())
        return admitToPi(pod, { taskId: task.id, executionId: c.execution_id, convId, prompt: '4A', requestId: 's4a-req', now: Date.now() })
      },
    })
    const row4a = queueRowOf(pod.tasksFile, task.id)
    await waitSubmissionSettled(pod, row4a.admittedSubmissionId, 's4a submission finishes')
    check(scope, 'stale publishing crash marker with intact hold recovers cleanly with 1 unblock',
      repaired.state === 'published' && repaired.reason === 'proved-by-unblock' && repaired.posted === 1
        && adm.reason === 'admitted' && adm.admitted === 1
        && unblocksFor(await board.readEvents(), heldBoard.taskId).length === 1,
      `${repaired.state} ${repaired.reason}`)
    await pod.close()
  }

  // 4b. Lost unblock ack after Board commit -> recovers via `proved-by-read`, 0 duplicate writes, no secret leak.
  {
    const dir = await scratchDir('s4b')
    const pod = await openPod(dir, { maxRunningTasks: 1 })
    const now = Date.now()
    const secret = 'PILOT-SECRET-CLAIM-96'
    const task = pod.localStore.create({
      owner: OWNER, agent: AGENT, scope: SCOPE, originTurnId: 's4b-turn',
      title: 'Lost ack', input: 'WORK_4B', key: 's4b:task', now,
    })
    const claimed = pod.localStore.claim(now)
    const convId = await createConversationForTask(pod, task.id, claimed.execution_id)
    pod.localStore.beginAdmission({ taskId: task.id, executionId: claimed.execution_id, now: now + 5 })
    pod.localStore.recordAdmission({ taskId: task.id, executionId: claimed.execution_id, submissionId: 's4b-sub-1', now: now + 8 })
    pod.localStore.hold({
      taskId: task.id, executionId: claimed.execution_id, submissionId: 's4b-sub-1', code: 'repeated_refusal_hold',
      reason: 'Refusal.', failureClass: 'provider_refusal', attempts: 3, key: 's4b:hold', now: now + 10,
    })
    const heldBoard = await board.createHeld({
      text: 's4b held',
      reason: holdReasonFor(task.id, claimed.execution_id, 'provider_refusal'),
    })
    const released = pod.localStore.releaseHold({ taskId: task.id, scope: SCOPE, holdEpoch: pod.localStore.get(SCOPE, task.id).hold.epoch, now: now + 20 })
    const releaseMeta = {
      taskId: task.id, executionId: claimed.execution_id, holdEpoch: released.holdEpoch,
      failureClass: 'provider_refusal', releaseActor: OWNER, releaseReason: 'retry-after-fix',
    }
    const op = pod.receipts.prepare({
      board: BOARD, boardTaskId: heldBoard.taskId, ...releaseMeta,
      reconciler: RECONCILER, boardEpoch: heldBoard.boardEpoch, now: Date.now(),
    })

    const lost = await reconcileHoldRelease(pod.receipts, op.operationId, {
      board: BOARD,
      readTask: () => board.readTask(heldBoard.taskId),
      readEvents: () => board.readEvents(),
      readRelease: async () => releaseMeta,
      unblock: board.unblockAs(heldBoard.taskId, { fault: 'lose-ack', secret }),
      now: Date.now(),
    })
    pod.reopenReceipts()
    const byRead = await reconcileHoldRelease(pod.receipts, op.operationId, {
      board: BOARD,
      readTask: () => board.readTask(heldBoard.taskId),
      readEvents: () => board.readEvents(),
      readRelease: async () => releaseMeta,
      unblock: async () => { throw new Error('must not write a second unblock') },
      now: Date.now(),
    })
    const adm = await admitAfterRelease(pod.receipts, op.operationId, {
      board: BOARD,
      readTask: () => board.readTask(heldBoard.taskId),
      readEvents: () => board.readEvents(),
      readRelease: async () => releaseMeta,
      readQueue: async () => queueRowOf(pod.tasksFile, task.id),
      isPiRunning: async () => false,
      hasCapacity: async () => slotsUsed(pod.tasksFile) < 1,
      admit: async () => {
        const c = pod.localStore.claim(Date.now())
        return admitToPi(pod, { taskId: task.id, executionId: c.execution_id, convId, prompt: '4B', requestId: 's4b-req', now: Date.now() })
      },
    })
    const row4b = queueRowOf(pod.tasksFile, task.id)
    await waitSubmissionSettled(pod, row4b.admittedSubmissionId, 's4b submission finishes')
    const rawBytes = await sqliteBytes(pod.receiptsFile)
    check(scope, 'lost unblock ack recovers via proved-by-read with 0 duplicate writes and 0 secret leaks',
      lost.state === 'unresolved' && lost.reason === 'unblock-outcome-unknown' && lost.posted === 1
        && byRead.state === 'published' && byRead.reason === 'proved-by-read' && byRead.posted === 0
        && adm.reason === 'admitted' && adm.admitted === 1
        && unblocksFor(await board.readEvents(), heldBoard.taskId).length === 1
        && !rawBytes.includes(secret) && !JSON.stringify(lost).includes(secret),
      `${lost.reason} -> ${byRead.reason}, unblocks=1`)
    await pod.close()
  }
}

// -------------------------------------------------------------------------------------------------
// Scenario 5: Foreign/unauthorized unblock or Board unblock without local `releaseHold` -> fails
// closed (`unblock-foreign` / `hold-release-missing`), exposes safe `operatorChoices`, admits 0.
// -------------------------------------------------------------------------------------------------
async function scenarioForeignOrMissingRelease(board) {
  const scope = 'foreign-or-missing-release'
  const dir = await scratchDir('s5')
  const pod = await openPod(dir, { maxRunningTasks: 1 })
  const now = Date.now()

  // 5a. Board unblock without local `releaseHold` -> `hold-release-missing`, 0 admissions.
  const t5a = pod.localStore.create({
    owner: OWNER, agent: AGENT, scope: SCOPE, originTurnId: 's5a-turn',
    title: 'Missing local release', input: 'WORK_5A', key: 's5a:task', now,
  })
  const c5a = pod.localStore.claim(now)
  pod.localStore.beginAdmission({ taskId: t5a.id, executionId: c5a.execution_id, now: now + 5 })
  pod.localStore.recordAdmission({ taskId: t5a.id, executionId: c5a.execution_id, submissionId: 's5a-sub-1', now: now + 8 })
  pod.localStore.hold({
    taskId: t5a.id, executionId: c5a.execution_id, submissionId: 's5a-sub-1', code: 'repeated_refusal_hold',
    reason: 'Refusal.', failureClass: 'provider_refusal', attempts: 3, key: 's5a:hold', now: now + 10,
  })
  const b5a = await board.createHeld({
    text: 's5a held',
    reason: holdReasonFor(t5a.id, c5a.execution_id, 'provider_refusal'),
  })
  // Board unblocked directly without local `releaseHold`.
  await board.call('ada', 'POST', `/tasks/${b5a.taskId}/unblock`, {})
  const forgedOp = pod.receipts.prepare({
    board: BOARD, boardTaskId: b5a.taskId, taskId: t5a.id, executionId: c5a.execution_id,
    holdEpoch: 1, failureClass: 'provider_refusal', releaseActor: OWNER, releaseReason: 'forged',
    reconciler: RECONCILER, boardEpoch: b5a.boardEpoch, now: Date.now(),
  })
  const missingRec = await reconcileHoldRelease(pod.receipts, forgedOp.operationId, {
    board: BOARD,
    readTask: () => board.readTask(b5a.taskId),
    readEvents: () => board.readEvents(),
    readRelease: async () => null,
    unblock: async () => { throw new Error('must not unblock') },
  })
  let admissions = 0
  const missingAdmit = await admitAfterRelease(pod.receipts, forgedOp.operationId, {
    board: BOARD,
    readTask: () => board.readTask(b5a.taskId),
    readEvents: () => board.readEvents(),
    readRelease: async () => null,
    readQueue: async () => queueRowOf(pod.tasksFile, t5a.id),
    isPiRunning: async () => false,
    hasCapacity: async () => true,
    admit: async () => { admissions += 1 },
  })
  check(scope, 'Board unblock without local releaseHold fails closed (hold-release-missing), admits 0',
    missingRec.reason === 'hold-release-missing' && missingAdmit.reason === 'admit-before-reconcile'
      && admissions === 0 && missingRec.operatorChoices.some((c) => c.action === 'keep-held'),
    `${missingRec.reason} / ${missingAdmit.reason}`)

  // 5b. Non-owner unblock is 403 on Board, and foreign unblock actor is `unblock-foreign` with 0 admissions.
  const t5b = pod.localStore.create({
    owner: OWNER, agent: AGENT, scope: SCOPE, originTurnId: 's5b-turn',
    title: 'Foreign unblock', input: 'WORK_5B', key: 's5b:task', now: now + 20,
  })
  const c5b = pod.localStore.claim(now + 20)
  pod.localStore.beginAdmission({ taskId: t5b.id, executionId: c5b.execution_id, now: now + 25 })
  pod.localStore.recordAdmission({ taskId: t5b.id, executionId: c5b.execution_id, submissionId: 's5b-sub-1', now: now + 28 })
  pod.localStore.hold({
    taskId: t5b.id, executionId: c5b.execution_id, submissionId: 's5b-sub-1', code: 'repeated_refusal_hold',
    reason: 'Refusal.', failureClass: 'provider_refusal', attempts: 3, key: 's5b:hold', now: now + 30,
  })
  const b5bAda = await board.createHeld({
    text: 's5b ada held',
    reason: holdReasonFor(t5b.id, c5b.execution_id, 'provider_refusal'),
    actor: 'ada',
  })
  const graceTry = await board.call('grace', 'POST', `/tasks/${b5bAda.taskId}/unblock`, {})
  check(scope, 'Board refuses non-owner unblock with 403 task_not_owned',
    graceTry.status === 403 && graceTry.json?.error?.code === 'task_not_owned',
    `${graceTry.status} ${graceTry.json?.error?.code}`)

  // Foreign actor (`grace` granted task permission on a co-owned channel unblocks while receipt expects `ada`).
  const FOREIGN_CH = 'private/hold-foreign'
  await board.call('ada', 'POST', '/grants', { principals: [{ kind: 'user', userId: 'ada' }], can: { [`${FOREIGN_CH}/`]: 'all' } })
  await board.call('ada', 'POST', '/grants', { principals: [{ kind: 'user', userId: 'grace' }], can: { [`${FOREIGN_CH}/`]: ['read', 'post', 'label', 'task'] } })
  await board.call('ada', 'POST', '/channels', { path: FOREIGN_CH })
  const createdForeign = (await board.call('ada', 'POST', '/tasks', { channel: FOREIGN_CH, text: 's5b foreign actor' })).json.task
  const claimedForeign = (await board.call('grace', 'POST', `/tasks/${createdForeign.id}/claim`, { lease: 300 })).json.claim
  await board.call('grace', 'POST', `/tasks/${createdForeign.id}/block`, {
    kind: HOLD_KIND, reason: holdReasonFor(t5b.id, c5b.execution_id, 'provider_refusal'), epoch: claimedForeign.epoch, token: claimedForeign.token,
  })
  const b5bGrace = { taskId: createdForeign.id, boardEpoch: (await board.readTask(createdForeign.id)).epoch }
  const rel5b = pod.localStore.releaseHold({ taskId: t5b.id, scope: SCOPE, holdEpoch: pod.localStore.get(SCOPE, t5b.id).hold.epoch, now: now + 40 })
  const relMeta5b = {
    taskId: t5b.id, executionId: c5b.execution_id, holdEpoch: rel5b.holdEpoch,
    failureClass: 'provider_refusal', releaseActor: OWNER, releaseReason: 'owner-release',
  }
  const op5b = pod.receipts.prepare({
    board: BOARD, boardTaskId: b5bGrace.taskId, ...relMeta5b,
    reconciler: ADA, boardEpoch: b5bGrace.boardEpoch, now: Date.now(),
  })
  await board.call('grace', 'POST', `/tasks/${b5bGrace.taskId}/unblock`, {})
  const readForeignEvents = async () => (await board.call('ada', 'GET', `/events?channel=${FOREIGN_CH}&after=0`)).json?.events ?? []
  const foreignRec = await reconcileHoldRelease(pod.receipts, op5b.operationId, {
    board: BOARD,
    readTask: () => board.readTask(b5bGrace.taskId),
    readEvents: readForeignEvents,
    readRelease: async () => relMeta5b,
    unblock: async () => { throw new Error('must not unblock') },
  })
  const foreignAdmit = await admitAfterRelease(pod.receipts, op5b.operationId, {
    board: BOARD,
    readTask: () => board.readTask(b5bGrace.taskId),
    readEvents: readForeignEvents,
    readRelease: async () => relMeta5b,
    readQueue: async () => queueRowOf(pod.tasksFile, t5b.id),
    isPiRunning: async () => false,
    hasCapacity: async () => true,
    admit: async () => { admissions += 1 },
  })
  check(scope, 'foreign unblock fails closed (unblock-foreign), exposes safe operatorChoices, admits 0',
    foreignRec.state === 'unresolved' && foreignRec.reason === 'unblock-foreign'
      && foreignAdmit.reason === 'admit-before-reconcile' && admissions === 0
      && foreignRec.operatorChoices.some((c) => c.action === 'inspect-board-hold'),
    `${foreignRec.state} ${foreignRec.reason}`)
  await pod.close()
}

// -------------------------------------------------------------------------------------------------
// Scenario 6: Live Pi submission still running after lease expiry -> fences admission
// (`prior-execution-live`), never starts a duplicate execution even if Board hold was lifted.
// -------------------------------------------------------------------------------------------------
async function scenarioLivePiFence(board) {
  const scope = 'live-pi-fence'
  const dir = await scratchDir('s6')
  let releaseLiveTool
  const holdGate = { promise: new Promise((resolve) => { releaseLiveTool = resolve }) }
  let enteredCount = 0
  let markEntered
  const entered = new Promise((resolve) => { markEntered = resolve })

  const pod = await openPod(dir, {
    maxRunningTasks: 2,
    holdGate,
    onHoldEntered: () => { enteredCount += 1; markEntered?.() },
  })
  const now = Date.now()
  const task = pod.localStore.create({
    owner: OWNER, agent: AGENT, scope: SCOPE, originTurnId: 's6-turn',
    title: 'Live Pi fence task', input: 'LIVE_IN_FLIGHT', key: 's6:task', now,
  })
  const claimed = pod.localStore.claim(now)
  const convId = await createConversationForTask(pod, task.id, claimed.execution_id)
  const liveAdm = await admitToPi(pod, {
    taskId: task.id, executionId: claimed.execution_id, convId,
    prompt: 'LIVE_IN_FLIGHT', requestId: 's6-live-1', now,
  })
  await entered

  // Simulate expired local lease while Pi submission is genuinely still running.
  pod.tasksDb.prepare('UPDATE task_ledger SET claim_expires=? WHERE id=?').run(now - 60_000, task.id)
  const heldBoard = await board.createHeld({
    text: 's6 held',
    reason: holdReasonFor(task.id, claimed.execution_id, 'unexpected_stop'),
  })

  // Even if the hold was placed/released and Board hold lifted while Pi is still running:
  pod.localStore.hold({
    taskId: task.id, executionId: claimed.execution_id, submissionId: liveAdm.submissionId,
    code: 'unexpected_stop_hold', reason: 'Simulated stale lease fence.', failureClass: 'unexpected_stop',
    attempts: 1, key: 's6:hold', now: now + 10,
  })
  const rel = pod.localStore.releaseHold({ taskId: task.id, scope: SCOPE, holdEpoch: pod.localStore.get(SCOPE, task.id).hold.epoch, now: now + 20 })
  const relMeta = {
    taskId: task.id, executionId: claimed.execution_id, holdEpoch: rel.holdEpoch,
    failureClass: 'unexpected_stop', releaseActor: OWNER, releaseReason: 'premature-release-while-pi-live',
  }
  const op = pod.receipts.prepare({
    board: BOARD, boardTaskId: heldBoard.taskId, ...relMeta,
    reconciler: RECONCILER, boardEpoch: heldBoard.boardEpoch, now: Date.now(),
  })
  await reconcileHoldRelease(pod.receipts, op.operationId, {
    board: BOARD,
    readTask: () => board.readTask(heldBoard.taskId),
    readEvents: () => board.readEvents(),
    readRelease: async () => relMeta,
    unblock: board.unblockAs(heldBoard.taskId),
    now: Date.now(),
  })

  let replacementCount = 0
  const callsBeforeFence = pod.modelCalls.length
  const fenced = await admitAfterRelease(pod.receipts, op.operationId, {
    board: BOARD,
    readTask: () => board.readTask(heldBoard.taskId),
    readEvents: () => board.readEvents(),
    readRelease: async () => relMeta,
    readQueue: async () => queueRowOf(pod.tasksFile, task.id),
    isPiRunning: async () => isPiSubmissionRunning(pod, liveAdm.submissionId),
    hasCapacity: async () => true,
    admit: async () => { replacementCount += 1 },
  })
  check(scope, 'live Pi submission after lease expiry fences replacement admission (prior-execution-live)',
    fenced.reason === 'prior-execution-live' && fenced.admitted === 0
      && replacementCount === 0 && pod.modelCalls.length === callsBeforeFence
      && enteredCount === 1
      && fenced.operatorChoices.some((c) => c.action === 'verify-prior-execution'),
    `${fenced.reason}, calls=${pod.modelCalls.length - callsBeforeFence}`)

  // Let the live Pi submission finish cleanly -> now replacement admits once!
  releaseLiveTool()
  await until(async () => !(await isPiSubmissionRunning(pod, liveAdm.submissionId)), 's6 live Pi submission settles')
  const afterDone = await admitAfterRelease(pod.receipts, op.operationId, {
    board: BOARD,
    readTask: () => board.readTask(heldBoard.taskId),
    readEvents: () => board.readEvents(),
    readRelease: async () => relMeta,
    readQueue: async () => queueRowOf(pod.tasksFile, task.id),
    isPiRunning: async () => isPiSubmissionRunning(pod, liveAdm.submissionId),
    hasCapacity: async () => true,
    admit: async () => {
      const c = pod.localStore.claim(Date.now())
      const r = await admitToPi(pod, { taskId: task.id, executionId: c.execution_id, convId, prompt: 'AFTER_LIVE_DONE', requestId: 's6-live-2', now: Date.now() })
      if (r.admitted) replacementCount += 1
      return r
    },
  })
  const row6 = queueRowOf(pod.tasksFile, task.id)
  await waitSubmissionSettled(pod, row6.admittedSubmissionId, 's6 replacement submission finishes')
  check(scope, 'once prior Pi execution settles, admitAfterRelease admits exactly one replacement',
    afterDone.reason === 'admitted' && afterDone.admitted === 1 && replacementCount === 1,
    `${afterDone.reason}, replacements=${replacementCount}`)
  await pod.close()
}

// -------------------------------------------------------------------------------------------------
// Scenario 7: Injected-failure lifecycle check proving `finally` closes Board, SQLite, and timers.
// -------------------------------------------------------------------------------------------------
async function scenarioInjectedFailure() {
  const scope = 'lifecycle'
  const group = 'injected-failure'
  const boardDir = await scratchDir('s7-board')
  const podDir = await scratchDir('s7-pod')
  const tokens = newTokens(['ada', 'grace'])
  let started
  let pod
  let receiptsHandle
  let timer
  let ticks = 0
  let thrown
  let failures = []
  try {
    started = await launchBoard({ dir: boardDir, tokens, group })
    const caller = connect(() => started)
    pod = await openPod(podDir, { maxRunningTasks: 1, group })
    receiptsHandle = pod.receipts
    timer = setInterval(() => { ticks += 1 }, 5)
    track('lifecycle interval', () => clearInterval(timer), group)
    await caller.call('ada', 'GET', `/channels/${CHANNEL}`)
    pod.localStore.get(SCOPE, 'no-such-task')
    throw new Error('injected lifecycle failure')
  } catch (error) {
    thrown = error
  } finally {
    failures = await closeTracked(group)
  }
  const ledgerRefuses = (() => { try { pod.localStore.get(SCOPE, 'no-such-task'); return false } catch { return true } })()
  const receiptsRefuse = (() => { try { receiptsHandle.list(); return false } catch { return true } })()
  const ticksAtCleanup = ticks
  await sleep(30)
  check(scope, 'injected failure is caught and finally cleanup runs with zero failures',
    thrown?.message === 'injected lifecycle failure' && failures.length === 0 && alive(group).length === 0,
    `${thrown?.message ?? 'no throw'}, ${failures.length} failure(s)`)
  check(scope, 'Board listener stopped cleanly', started.listening === false, `listening=${started.listening}`)
  check(scope, 'SQLite ledger and receipt handles are closed and refuse queries',
    pod.closed === true && ledgerRefuses && receiptsRefuse,
    `podClosed=${pod.closed}, ledgerRefuses=${ledgerRefuses}`)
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
  await scenario('held-zero-slots', () => scenarioHeldZeroSlots(board))
  await scenario('release-and-capacity', () => scenarioReleaseAndCapacity(board))
  await scenario('outage-operator-choices', scenarioOutageOperatorChoices)
  await scenario('crash-and-lost-ack', () => scenarioCrashAndLostAck(board))
  await scenario('foreign-or-missing-release', () => scenarioForeignOrMissingRelease(board))
  await scenario('live-pi-fence', () => scenarioLivePiFence(board))
  await scenario('lifecycle', scenarioInjectedFailure)
} finally {
  const cleanupFailures = await closeTracked()
  check('run', 'every Board listener, SQLite handle, Pi Harness and timer opened is closed',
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
    console.log(`${result.ok ? 'ok  ' : 'FAIL'} ${result.scope.padEnd(28)} ${result.name}${result.detail ? `  [${result.detail}]` : ''}`)
  }
  console.log(`\n${results.length} checks: ${results.length - failed.length} passed, ${failed.length} failed`)
  if (keep) console.log(`scratch kept: ${scratch.join(' ')}`)
}
process.exitCode = failed.length === 0 ? 0 : 1
