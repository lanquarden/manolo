// Isolated Board pilot & #97 5-implementation benchmark for Slice D (#95).
//
// Exercises:
//   - real `@vercel/board` 0.75.0 (`./server.mjs`) over loopback HTTP;
//   - real `openTaskStore` (`../../src/task-store.mjs`) with #99 `maxRunningTasks: 2`
//     (strictly smaller than the 5 parallel implementations);
//   - real `@earendil-works/pi-durable` (`Harness`, `openNodeSqliteStorage`, `fauxProvider`);
//   - pure declarative plan validator/compiler & outcome gates (`../../src/plan-declaration.mjs`).
//
// Zero edits to `src/worker.mjs`, `src/relay.mjs`, or Helm charts, and NO shared dispatch enabled.
//
//   node plan-pilot.mjs [--json] [--keep]
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai'
import { Harness, configure, createRegistry, defineDocFamily, defineExtension, defineTool } from '@earendil-works/pi-durable'
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node'
import {
  MAX_PLAN_TASKS,
  PLAN_ASSIGNMENT_SCHEMA_NAME,
  PLAN_ASSIGNMENT_SCHEMA_VERSION,
  compilePlanBatch,
  evaluateDependencies,
  evaluateOutcomeConditions,
  materializeReviewBinding,
} from '../../src/plan-declaration.mjs'
import { openTaskStore } from '../../src/task-store.mjs'
import { assignmentDefinition } from './assignment-metadata.mjs'
import { newTokens, startBoard } from './server.mjs'

const args = new Set(process.argv.slice(2))
const keep = args.has('--keep')
const asJson = args.has('--json')

const BOARD = 'private/plan'
const CHANNEL = 'private/plan'
const REPOSITORY = 'lanquarden/manolo'
const BASE_BRANCH = 'main'
const BASE_SHA = '0'.repeat(40)
const ADA = 'pilot:user:ada'
const SCOPE_ADA = 'pilot:scope:ada'
const MAX_RUNNING = 2

const MARKERS = Object.freeze([
  'PRIVATE-PROMPT-MARKER',
  'PRIVATE-TOOL-MARKER',
  '/home/ada',
  'sk-secret',
])

const IDENTITIES = Object.freeze({
  agents: ['pilot:user:ada', 'pilot:user:grace'],
  actors: ['pilot:user:ada+impl', 'pilot:user:ada+review', 'pilot:user:ada+integrate', 'pilot:user:grace+impl'],
})

const CATALOG = Object.freeze({
  blueprints: {
    impl: {
      description: 'Implement a scoped change',
      instructions: 'Implement the slice cleanly. PRIVATE-PROMPT-MARKER',
      tools: ['read', 'write', 'edit', 'bash', 'finish', 'PRIVATE-TOOL-MARKER'],
      repository: { remote: REPOSITORY, base: BASE_BRANCH },
      workspace: '/home/ada/private/wt',
      profile: 'standard',
    },
    review: {
      description: 'Review an immutable commit handoff',
      instructions: 'Review the exact commit. PRIVATE-PROMPT-MARKER',
      tools: ['read', 'bash', 'finish'],
      profile: 'deep',
    },
    integrate: {
      description: 'Integrate verified slices',
      instructions: 'Check integrated state. PRIVATE-PROMPT-MARKER',
      tools: ['read', 'bash', 'finish'],
      profile: 'standard',
    },
  },
  profiles: {
    standard: { id: 'standard', description: 'Standard worker profile', provider: 'manolo-pilot', model: 'pilot-model', thinkingLevel: 'medium' },
    deep: { id: 'deep', description: 'Deep review profile', provider: 'manolo-pilot', model: 'pilot-review', thinkingLevel: 'high' },
  },
})

const PlanExecution = defineDocFamily({
  kind: 'manolo.plan-execution',
  scope: 'session',
  version: 1,
  family: true,
  initial: () => ({}),
  checkpointWhen: () => true,
})

const results = []
const scratch = []
const metrics = {
  supervisoryModelCalls: 0,
  workerModelCalls: 0,
  maxObservedRunning: 0,
  maxRunningTasks: MAX_RUNNING,
  totalPlanTasks: 11,
}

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
  const dir = await mkdtemp(join(tmpdir(), `manolo-board-plans-${name}-`))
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

function deferred() {
  let resolve
  const promise = new Promise((r) => { resolve = r })
  return { promise, resolve }
}

function connectBoard(running) {
  const counter = { batchPosts: 0, taskReads: 0, completes: 0, claims: 0 }
  const call = async (who, method, path, body, headers = {}) => {
    if (method === 'GET') counter.taskReads += 1
    if (method === 'POST') {
      if (path === '/tasks/batch') counter.batchPosts += 1
      if (String(path).includes('/complete')) counter.completes += 1
      if (String(path).includes('/claim')) counter.claims += 1
    }
    const response = await fetch(`${running.url}${path}`, {
      method,
      headers: { authorization: `Bearer ${running.tokens[who]}`, 'content-type': 'application/json', ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const text = await response.text()
    let json
    try { json = JSON.parse(text) } catch { json = { text } }
    return { status: response.status, json }
  }
  return {
    counter,
    call,
    async listAll(who = 'ada') {
      const res = await call(who, 'GET', `/tasks?channel=${CHANNEL}&state=all&limit=500`)
      return res.json?.tasks ?? []
    },
    async readTask(taskId, who = 'ada') {
      const res = await call(who, 'GET', `/messages/${taskId}`)
      const msg = res.json?.message
      if (!msg?.task) return undefined
      return { id: msg.id, ...msg.task, labels: msg.labels, blocks: msg.blocks }
    },
    async boardDump() {
      const msgs = await call('ada', 'GET', `/messages?channel=${CHANNEL}&limit=500`)
      const tasks = await call('ada', 'GET', `/tasks?channel=${CHANNEL}&state=all&limit=500`)
      return JSON.stringify([msgs.json, tasks.json])
    },
  }
}

async function setupChannel(call) {
  const g1 = await call('ada', 'POST', '/grants', { principals: [{ kind: 'user', userId: 'ada' }], can: { [`${CHANNEL}/`]: 'all' } })
  const g2 = await call('ada', 'POST', '/grants', { principals: [{ kind: 'user', userId: 'grace' }], can: { [`${CHANNEL}/`]: ['read', 'post', 'label'] } })
  const g3 = await call('ada', 'POST', '/grants', { principals: [{ kind: 'everyone' }], can: { [`${CHANNEL}/`]: [] } })
  const ch = await call('ada', 'POST', '/channels', { path: CHANNEL })
  const sc = await call('ada', 'POST', '/schemas', {
    name: PLAN_ASSIGNMENT_SCHEMA_NAME,
    version: PLAN_ASSIGNMENT_SCHEMA_VERSION,
    description: 'The #98 assignment metadata block pinned for a Task.',
    schema: assignmentDefinition(),
  })
  if (g1.status !== 200 || g2.status !== 200 || g3.status !== 200 || ch.status !== 201 || (sc.status !== 200 && sc.status !== 201)) {
    throw new Error(`setupChannel failed: grants=${g1.status}/${g2.status}/${g3.status}, channel=${ch.status}, schema=${sc.status}`)
  }
}

async function openWorkerPod(dir) {
  const tasksPath = join(dir, 'tasks.sqlite')
  const piPath = join(dir, 'pi.sqlite')
  const tasksDb = new DatabaseSync(tasksPath)
  const localStore = openTaskStore(tasksDb, { maxRunningTasks: MAX_RUNNING })

  const stepGates = new Map()
  const enteredSteps = new Set()

  const faux = fauxProvider({
    provider: 'manolo-pilot',
    models: [
      { id: 'pilot-model', name: 'pilot-model', reasoning: false, input: ['text'] },
      { id: 'pilot-review', name: 'pilot-review', reasoning: false, input: ['text'] },
    ],
  })
  const provider = { ...faux.provider }
  const respond = async ({ messages }) => {
    const last = messages.findLast((m) => m.role === 'user')
    const text = typeof last?.content === 'string'
      ? last.content
      : (last?.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('\n')
    const hasToolResult = messages.some((m) => m.role === 'toolResult')
    const match = /STEP:([a-z0-9_-]+)/.exec(text)
    const stepKey = match?.[1] ?? 'unknown'
    if (!hasToolResult && stepGates.has(stepKey)) {
      return fauxAssistantMessage(fauxToolCall('execute_step', { stepKey }), { stopReason: 'toolUse' })
    }
    return fauxAssistantMessage(`Completed ${stepKey}`)
  }
  for (const method of ['stream', 'streamSimple']) {
    provider[method] = (...fnArgs) => {
      metrics.workerModelCalls += 1
      faux.appendResponses([respond])
      return faux.provider[method](...fnArgs)
    }
  }

  const models = createModels()
  models.setProvider(provider)

  const registry = createRegistry()
  const extension = defineExtension({
    name: 'pilot-plan-worker-tools',
    tools: [
      defineTool({
        name: 'execute_step',
        callers: ['model'],
        replay: 'unsafe',
        description: 'Execute a bounded worker step',
        parameters: {
          type: 'object',
          properties: { stepKey: { type: 'string' } },
          required: ['stepKey'],
          additionalProperties: false,
        },
        execute: async ({ stepKey }) => {
          enteredSteps.add(stepKey)
          const gate = stepGates.get(stepKey)
          if (gate) await gate.promise
          return { output: [{ type: 'text', text: `step:${stepKey}:ok` }] }
        },
      }),
    ],
  })
  registry.install(extension)

  const harness = await Harness.open(await openNodeSqliteStorage(piPath), { models, registry }, context)
  harness.resume()

  function sampleRunning() {
    const countRow = tasksDb.prepare('SELECT COUNT(*) AS cnt FROM task_ledger WHERE slot_held = 1').get()
    const count = Number(countRow?.cnt ?? 0)
    if (count > metrics.maxObservedRunning) metrics.maxObservedRunning = count
    return count
  }

  async function runLocalStep({ stepKey, blueprint, profileId, assignment, review, modelId = 'pilot-model', gate = null, finishVerdict, evidence, onSettled }) {
    if (gate) stepGates.set(stepKey, gate)
    const created = localStore.create({
      owner: ADA,
      agent: ADA,
      scope: SCOPE_ADA,
      originTurnId: `plan-turn-${stepKey}`,
      title: stepKey,
      input: assignment,
      blueprint,
      profile: profileId,
      ...(review ? { review } : {}),
      key: `local-create-${stepKey}-${Date.now()}`,
      now: Date.now(),
    })

    const claimed = await until(async () => {
      const c = localStore.claim(Date.now())
      return c?.id === created.id ? c : (c ? (() => { throw new Error(`unexpected claim ${c.id}`) })() : null)
    }, `claim ${stepKey}`)

    sampleRunning()
    const adm = localStore.beginAdmission({ taskId: claimed.id, executionId: claimed.execution_id, profileId, now: Date.now() })
    if (!adm.allowed) throw new Error(`beginAdmission refused for ${stepKey}: ${adm.reason}`)

    const convId = await harness.commit(async (tx) => {
      const { id } = await tx.createConversation({ ownership: { kind: 'ownerless' } })
      await configure(tx, id, {
        model: { provider: 'manolo-pilot', modelId },
        instructions: 'Execute the assigned Task step.',
        extensions: { add: [extension] },
        tools: extension.tools,
        modelTools: extension.tools,
      })
      Object.assign(await tx.doc(PlanExecution, claimed.id, null), { taskId: claimed.id, executionId: claimed.execution_id, conversationId: id })
      return id
    }, context)

    const conv = await harness.conversation(convId, context)
    const submissionId = await harness.commit(async (tx) => {
      return await conv.admit(tx, {
        type: 'input',
        content: `STEP:${stepKey}\n${assignment}`,
        requestId: `pilot-plan-${stepKey}-${claimed.execution_id}`,
        whenBusy: 'reject',
      })
    }, context)

    localStore.recordAdmission({
      taskId: claimed.id,
      executionId: claimed.execution_id,
      submissionId: String(submissionId),
      now: Date.now(),
    })
    sampleRunning()

    await conv.waitForIdle(context)

    const accepted = localStore.acceptFinish({
      taskId: claimed.id,
      executionId: claimed.execution_id,
      summary: `Finished ${stepKey}`,
      ...(evidence ? { evidence } : {}),
      ...(finishVerdict !== undefined ? { verdict: finishVerdict } : {}),
      key: `finish-${stepKey}-${claimed.execution_id}`,
      submissionId: String(submissionId),
      now: Date.now(),
    })
    localStore.settle({
      taskId: claimed.id,
      executionId: claimed.execution_id,
      outcome: 'done',
      summary: `Settled ${stepKey}`,
      key: `settle-${stepKey}-${claimed.execution_id}`,
      submissionId: String(submissionId),
      now: Date.now(),
    })
    sampleRunning()
    await onSettled?.({ accepted, localTaskId: claimed.id })
    return { localTaskId: claimed.id, accepted }
  }

  return {
    tasksDb,
    localStore,
    harness,
    extension,
    stepGates,
    enteredSteps,
    sampleRunning,
    runLocalStep,
    async close() {
      await harness.close(context).catch(() => {})
      tasksDb.close()
    },
  }
}

function makeTrustedOptions(overrides = {}) {
  return {
    catalog: CATALOG,
    identities: IDENTITIES,
    access: { authorized: true, principal: ADA, board: BOARD, canPost: true, canLabel: true },
    consent: { granted: true, grantedBy: ADA, board: BOARD },
    agent: ADA,
    embedAssignmentBlock: true,
    ...overrides,
  }
}

function build97Plan(idempotencyKey = 'bench-97-v1') {
  const tasks = []
  for (let i = 1; i <= 5; i += 1) {
    tasks.push({
      key: `impl-${i}`,
      blueprint: 'impl',
      assignment: `Implement slice ${i} for #97 benchmark`,
      for: 'pilot:user:ada+impl',
    })
  }
  for (let i = 1; i <= 5; i += 1) {
    tasks.push({
      key: `review-${i}`,
      blueprint: 'review',
      assignment: `Review slice ${i} exact commit handoff`,
      for: 'pilot:user:ada+review',
      needs: [`impl-${i}`],
      inputs: { reviewOf: `impl-${i}.handoff` },
    })
  }
  tasks.push({
    key: 'integration',
    blueprint: 'integrate',
    assignment: 'Integrate all 5 verified slices',
    for: 'pilot:user:ada+integrate',
    needs: ['review-1', 'review-2', 'review-3', 'review-4', 'review-5'],
    requires: {
      'review-1.verdict': ['go', 'go_with_nits'],
      'review-2.verdict': ['go', 'go_with_nits'],
      'review-3.verdict': ['go', 'go_with_nits'],
      'review-4.verdict': ['go', 'go_with_nits'],
      'review-5.verdict': ['go', 'go_with_nits'],
    },
  })
  return { board: BOARD, idempotencyKey, tasks }
}

// ---------------------------------------------------------------------------
// Scenario 1: Invalid or unauthorized plans create 0 Board tasks
// ---------------------------------------------------------------------------
await scenario('s1-invalid-unauthorized-zero-tasks', async () => {
  const dir = await scratchDir('s1')
  const running = await startBoard({ dir, tokens: newTokens(['ada', 'grace', 'mallory']) })
  try {
    const client = connectBoard(running)
    await setupChannel(client.call)

    const oversized = {
      board: BOARD,
      idempotencyKey: 'too-big',
      tasks: Array.from({ length: MAX_PLAN_TASKS + 1 }, (_, i) => ({
        key: `t-${i + 1}`,
        blueprint: 'impl',
        assignment: `Task ${i + 1}`,
      })),
    }
    const cyclic = {
      board: BOARD,
      idempotencyKey: 'cycle',
      tasks: [
        { key: 'a', blueprint: 'impl', assignment: 'A', needs: ['b'] },
        { key: 'b', blueprint: 'impl', assignment: 'B', needs: ['a'] },
      ],
    }
    const unconsented = build97Plan('unconsented')
    const unauthorized = build97Plan('unauthorized')

    const r1 = compilePlanBatch(oversized, makeTrustedOptions())
    const r2 = compilePlanBatch(cyclic, makeTrustedOptions())
    const r3 = compilePlanBatch(unconsented, makeTrustedOptions({ consent: { granted: false, board: BOARD } }))
    const r4 = compilePlanBatch(unauthorized, makeTrustedOptions({ access: { authorized: false, board: BOARD } }))

    check('s1-refusals', 'oversized (>100), cyclic, unconsented, and unauthorized plans are refused before compilation',
      !r1.ok && r1.code === 'plan_too_large' && !r2.ok && r2.code === 'dependency_cycle'
      && !r3.ok && r3.code === 'plan_consent_denied' && !r4.ok && r4.code === 'board_access_denied',
      `${r1.code}/${r2.code}/${r3.code}/${r4.code}`)

    // Even if a non-member tries posting a compiled payload directly to the Board, Board refuses (403 without foreign key, 400 with ada's key).
    const validWithoutForeignKey = compilePlanBatch({
      board: BOARD,
      idempotencyKey: 'mallory-attempt',
      tasks: [{ key: 'm-1', blueprint: 'impl', assignment: 'Unauthorized write' }],
    }, makeTrustedOptions({ access: { authorized: true, principal: 'pilot:user:mallory', board: BOARD, canPost: true, canLabel: true }, identities: undefined }))
    const malloryPost = await client.call('mallory', 'POST', '/tasks/batch', validWithoutForeignKey.batch)
    const tasksOnBoard = await client.listAll('ada')
    check('s1-refusals', 'non-member batch write is refused 403 and total Board tasks created is 0',
      malloryPost.status === 403 && client.counter.batchPosts === 1 && tasksOnBoard.length === 0,
      `mallory=${malloryPost.status}, tasks=${tasksOnBoard.length}`)
  } finally {
    await running.close()
  }
})

// ---------------------------------------------------------------------------
// Scenario 2: Lost ack batch replay vs changed payload refusal on real Board
// ---------------------------------------------------------------------------
await scenario('s2-batch-idempotency-lost-ack', async () => {
  const dir = await scratchDir('s2')
  const running = await startBoard({ dir, tokens: newTokens(['ada', 'grace', 'mallory']) })
  try {
    const client = connectBoard(running)
    await setupChannel(client.call)

    const plan = build97Plan('lost-ack-key-1')
    const compiled = compilePlanBatch(plan, makeTrustedOptions())
    check('s2-idempotency', 'plan compiles cleanly with deterministic idempotency batchId & payloadDigest',
      compiled.ok && compiled.batch.tasks.length === 11, `${compiled.batchId}`)

    // 1. First POST commits on the Board, caller simulates dropping the response ("lost ack").
    const firstResponse = await client.call('ada', 'POST', '/tasks/batch', compiled.batch)
    const firstIds = (firstResponse.json?.tasks ?? []).map((t) => t.id)
    check('s2-idempotency', 'initial batch write lands 11 tasks on the Board',
      firstResponse.status === 200 || firstResponse.status === 201 ? firstIds.length === 11 : false,
      `status=${firstResponse.status}, count=${firstIds.length}`)

    // 2. Cold retry with identical key + identical payload replays to the exact same 11 tasks.
    const replayCompiled = compilePlanBatch(build97Plan('lost-ack-key-1'), makeTrustedOptions())
    const replayResponse = await client.call('ada', 'POST', '/tasks/batch', replayCompiled.batch)
    const replayIds = (replayResponse.json?.tasks ?? []).map((t) => t.id)
    const readBatch = await client.call('ada', 'GET', `/tasks/batch/${encodeURIComponent(compiled.batch.id)}?request=${encodeURIComponent(compiled.batch.request)}`)
    const readIds = (readBatch.json?.tasks ?? []).map((t) => t.id)
    const allTasksAfterReplay = await client.listAll('ada')
    check('s2-idempotency', 'lost-ack replay with identical key+payload returns exact same 11 task IDs with zero duplicates',
      (replayResponse.status === 200 || replayResponse.status === 201)
      && readBatch.status === 200
      && JSON.stringify(replayIds) === JSON.stringify(firstIds)
      && JSON.stringify(readIds) === JSON.stringify(firstIds)
      && allTasksAfterReplay.length === 11,
      `status=${replayResponse.status}, readBatch=${readBatch.status}, tasksOnBoard=${allTasksAfterReplay.length}`)

    // 3. Changed payload under the exact same key is refused both locally and by the Board (409 duplicate_id).
    const recorded = new Map([[compiled.idempotencyKey, { batchId: compiled.batchId, payloadDigest: compiled.payloadDigest }]])
    const mutatedPlan = build97Plan('lost-ack-key-1')
    mutatedPlan.tasks[0].assignment = 'Changed assignment under the same key'
    const localConflict = compilePlanBatch(mutatedPlan, makeTrustedOptions({ recordedBatches: recorded }))
    const unguardedMutated = compilePlanBatch(mutatedPlan, makeTrustedOptions())
    const boardConflict = await client.call('ada', 'POST', '/tasks/batch', unguardedMutated.batch)
    const allTasksAfterConflict = await client.listAll('ada')
    check('s2-idempotency', 'changed payload under same idempotencyKey is refused locally (409) and by Board (409 duplicate_id)',
      !localConflict.ok && localConflict.code === 'idempotency_payload_mismatch'
      && boardConflict.status === 409 && boardConflict.json?.error?.code === 'duplicate_id'
      && allTasksAfterConflict.length === 11,
      `local=${localConflict.code}, board=${boardConflict.status}:${boardConflict.json?.error?.code}, tasks=${allTasksAfterConflict.length}`)
  } finally {
    await running.close()
  }
})

// ---------------------------------------------------------------------------
// Scenario 3: #97 5-implementation benchmark end-to-end (11 tasks, maxRunning=2, 0 supervisory turns)
// ---------------------------------------------------------------------------
await scenario('s3-97-five-impl-benchmark', async () => {
  const dir = await scratchDir('s3')
  const boardDir = join(dir, 'board')
  const podDir = join(dir, 'pod')
  await mkdir(boardDir, { recursive: true })
  await mkdir(podDir, { recursive: true })
  const running = await startBoard({ dir: boardDir, tokens: newTokens(['ada', 'grace', 'mallory']) })
  const pod = await openWorkerPod(podDir)
  try {
    const client = connectBoard(running)
    await setupChannel(client.call)

    const plan = build97Plan('benchmark-97-run-1')
    const compiled = compilePlanBatch(plan, makeTrustedOptions())
    check('s3-benchmark', 'single #97 plan compiles 5 impl + 5 review + 1 integration = 11 tasks',
      compiled.ok && compiled.batch.tasks.length === 11, `tasks=${compiled.batch?.tasks?.length}`)

    const filed = await client.call('ada', 'POST', '/tasks/batch', compiled.batch)
    check('s3-benchmark', 'one POST /tasks/batch creates all 11 tasks atomically',
      (filed.status === 200 || filed.status === 201) && filed.json?.tasks?.length === 11,
      `status=${filed.status}, created=${filed.json?.tasks?.length}`)

    const boardIdByKey = new Map()
    for (let i = 0; i < compiled.batch.tasks.length; i += 1) {
      boardIdByKey.set(compiled.batch.tasks[i].key, filed.json.tasks[i].id)
    }

    // Verify initial Board state: 5 impl roots are ready, 5 reviews & 1 integration are waiting,
    // and each task root carries its #98 manolo.assignment@1 block and manolo.blueprint label.
    const initialBoardStates = {}
    let blocksPinned = 0
    for (const [key, id] of boardIdByKey) {
      const t = await client.readTask(id)
      initialBoardStates[key] = t.state
      const block = t.blocks?.[0]
      if (block?.schema === PLAN_ASSIGNMENT_SCHEMA_NAME
          && block?.version === PLAN_ASSIGNMENT_SCHEMA_VERSION
          && block?.data?.assignment?.blueprint === compiled.steps[key].blueprint
          && block?.data?.assignment?.catalogRevision === compiled.steps[key].catalogRevision
          && block?.data?.assignment?.revision === compiled.steps[key].revision
          && t.labels?.['manolo.blueprint'] === compiled.steps[key].blueprint) {
        blocksPinned += 1
      }
    }
    const implReadyCount = [1, 2, 3, 4, 5].filter((i) => initialBoardStates[`impl-${i}`] === 'ready').length
    const reviewWaitingCount = [1, 2, 3, 4, 5].filter((i) => initialBoardStates[`review-${i}`] === 'waiting').length
    check('s3-benchmark', 'Board starts with 5 ready roots, 5 waiting reviews, 1 waiting integration, and 11 #98 assignment blocks',
      implReadyCount === 5 && reviewWaitingCount === 5 && initialBoardStates.integration === 'waiting' && blocksPinned === 11,
      `ready=${implReadyCount}, waitingReviews=${reviewWaitingCount}, int=${initialBoardStates.integration}, pinnedBlocks=${blocksPinned}`)

    // Demonstrate #99 capacity sovereignty (maxRunningTasks=2 < 5 concurrent roots):
    // Queue all 5 impl tasks locally and run with gates on impl-1 and impl-2 first.
    const implGates = new Map([1, 2, 3, 4, 5].map((i) => [i, deferred()]))
    const implCommits = new Map([
      [1, '1'.repeat(40)],
      [2, '2'.repeat(40)],
      [3, '3'.repeat(40)], // v1 will get no_go
      [4, '4'.repeat(40)],
      [5, '5'.repeat(40)], // v1 will get unstated
    ])
    const handoffs = new Map()

    // Pre-create all 5 impl tasks in localStore to prove #99 capacity queueing notes when 5 roots are eligible.
    const localImplRows = []
    for (let i = 1; i <= 5; i += 1) {
      const row = pod.localStore.create({
        owner: ADA,
        agent: ADA,
        scope: SCOPE_ADA,
        originTurnId: 'plan-97-root',
        title: `impl-${i}`,
        input: compiled.steps[`impl-${i}`].assignment,
        blueprint: 'impl',
        profile: 'standard',
        key: `bench-impl-${i}`,
        now: Date.now() + i,
      })
      localImplRows.push({ i, row })
    }

    // Claim 2 slots -> 3rd claim returns undefined, and the remaining 3 queued rows report waiting.reason === 'capacity'.
    const claim1 = pod.localStore.claim(Date.now())
    const claim2 = pod.localStore.claim(Date.now())
    const claim3 = pod.localStore.claim(Date.now())
    pod.sampleRunning()
    const listedWhileFull = pod.localStore.list(SCOPE_ADA, { status: 'queued' }, Date.now())
    const capacityWaiting = listedWhileFull.filter((t) => t.waiting?.reason === 'capacity')
    check('s3-capacity', 'with maxRunningTasks=2 and 5 ready impl roots, 2 claim, 3rd claim returns null, and 3 report #99 capacity wait',
      Boolean(claim1 && claim2) && claim3 === undefined && capacityWaiting.length === 3 && metrics.maxObservedRunning === 2,
      `claimed=${Boolean(claim1)}/${Boolean(claim2)}, 3rd=${claim3}, capacityWaiting=${capacityWaiting.length}, maxRunning=${metrics.maxObservedRunning}`)

    // Helper to execute an already-claimed local row inside real Pi Durable & complete on Board.
    async function driveClaimedImpl(index, claimedRow) {
      const stepKey = `impl-${index}`
      const boardTaskId = boardIdByKey.get(stepKey)
      const boardClaim = await client.call('ada', 'POST', `/tasks/${boardTaskId}/claim`, { lease: 300 }, { 'x-board-profile': 'impl' })
      if (boardClaim.status !== 200) throw new Error(`Board claim failed for ${stepKey}: ${boardClaim.status} ${JSON.stringify(boardClaim.json)}`)

      const adm = pod.localStore.beginAdmission({ taskId: claimedRow.id, executionId: claimedRow.execution_id, profileId: 'standard', now: Date.now() })
      if (!adm.allowed) throw new Error(`beginAdmission refused for ${stepKey}`)

      pod.stepGates.set(stepKey, implGates.get(index))
      const convId = await pod.harness.commit(async (tx) => {
        const { id } = await tx.createConversation({ ownership: { kind: 'ownerless' } })
        await configure(tx, id, {
          model: { provider: 'manolo-pilot', modelId: 'pilot-model' },
          instructions: 'Execute impl slice.',
          extensions: { add: [pod.extension] },
          tools: pod.extension.tools,
          modelTools: pod.extension.tools,
        })
        Object.assign(await tx.doc(PlanExecution, claimedRow.id, null), { taskId: claimedRow.id, executionId: claimedRow.execution_id, conversationId: id })
        return id
      }, context)

      const conv = await pod.harness.conversation(convId, context)
      const subId = await pod.harness.commit(async (tx) => {
        return await conv.admit(tx, {
          type: 'input',
          content: `STEP:${stepKey}\n${compiled.steps[stepKey].assignment}`,
          requestId: `pilot-bench-${stepKey}-${claimedRow.execution_id}`,
          whenBusy: 'reject',
        })
      }, context)
      pod.localStore.recordAdmission({
        taskId: claimedRow.id,
        executionId: claimedRow.execution_id,
        submissionId: String(subId),
        now: Date.now(),
      })
      pod.sampleRunning()

      await until(async () => pod.enteredSteps.has(stepKey), `${stepKey} entered tool`)
      pod.sampleRunning()
      implGates.get(index).resolve()

      await conv.waitForIdle(context)

      const commit = implCommits.get(index)
      const evidence = { repository: REPOSITORY, base: BASE_SHA, commit }
      handoffs.set(stepKey, evidence)

      pod.localStore.acceptFinish({
        taskId: claimedRow.id,
        executionId: claimedRow.execution_id,
        summary: `Implemented ${stepKey} at ${commit}`,
        evidence,
        key: `finish-${stepKey}`,
        submissionId: String(subId),
        now: Date.now(),
      })
      pod.localStore.settle({
        taskId: claimedRow.id,
        executionId: claimedRow.execution_id,
        outcome: 'done',
        summary: `Done ${stepKey}`,
        key: `settle-${stepKey}`,
        submissionId: String(subId),
        now: Date.now(),
      })
      pod.sampleRunning()

      const completed = await client.call('ada', 'POST', `/tasks/${boardTaskId}/complete`, {
        epoch: boardClaim.json.claim.epoch,
        token: boardClaim.json.claim.token,
        result: `commit:${commit}`,
      }, { 'x-board-profile': 'impl' })
      if (completed.status !== 200) throw new Error(`Board complete failed for ${stepKey}: ${completed.status}`)
    }

    // Finish the first two active slots, then pump the remaining 3 impls at bounded concurrency <= 2.
    await Promise.all([
      driveClaimedImpl(1, claim1),
      driveClaimedImpl(2, claim2),
    ])
    for (const idx of [3, 4, 5]) {
      const next = pod.localStore.claim(Date.now())
      if (!next) throw new Error(`expected claim for impl-${idx}`)
      await driveClaimedImpl(idx, next)
    }

    // Verify all 5 review tasks became `ready` on the real Board with 0 supervisory model calls!
    const reviewStatesAfterImpl = {}
    for (let i = 1; i <= 5; i += 1) {
      reviewStatesAfterImpl[`review-${i}`] = (await client.readTask(boardIdByKey.get(`review-${i}`))).state
    }
    const depCheck = evaluateDependencies(compiled, {
      'impl-1': 'done', 'impl-2': 'done', 'impl-3': 'done', 'impl-4': 'done', 'impl-5': 'done',
      ...Object.fromEntries([1, 2, 3, 4, 5].map((i) => [`review-${i}`, 'queued'])),
      integration: 'queued',
    })
    check('s3-edges', 'all 5 reviews become ready on Board & via evaluateDependencies with 0 supervisory model calls',
      [1, 2, 3, 4, 5].every((i) => reviewStatesAfterImpl[`review-${i}`] === 'ready')
      && depCheck.ready.length === 5 && metrics.supervisoryModelCalls === 0,
      `boardStates=${JSON.stringify(reviewStatesAfterImpl)}, supervisoryCalls=${metrics.supervisoryModelCalls}`)

    // Run 5 exact-commit reviews: review-3 returns `no_go`, review-5 returns `unstated`.
    const recordedReviews = []
    const reviewVerdictsV1 = { 1: 'go', 2: 'go_with_nits', 3: 'no_go', 4: 'go', 5: undefined }
    const reviewOutcomes = {}

    for (let i = 1; i <= 5; i += 1) {
      const sourceKey = `impl-${i}`
      const reviewKey = `review-${i}`
      const handoff = handoffs.get(sourceKey)
      const binding = materializeReviewBinding({
        sourceKey,
        handoff,
        expectedRepository: { remote: REPOSITORY, baseSha: BASE_SHA },
        existingReviews: recordedReviews,
        observedBranchTip: handoff.commit,
      })
      if (!binding.ok) throw new Error(`materializeReviewBinding failed for ${reviewKey}: ${binding.code}`)

      const boardTaskId = boardIdByKey.get(reviewKey)
      const boardClaim = await client.call('ada', 'POST', `/tasks/${boardTaskId}/claim`, { lease: 300 }, { 'x-board-profile': 'review' })
      if (boardClaim.status !== 200) throw new Error(`Board claim failed for ${reviewKey}: ${boardClaim.status} ${JSON.stringify(boardClaim.json)}`)
      const verdict = reviewVerdictsV1[i]
      let recordedVerdict
      await pod.runLocalStep({
        stepKey: reviewKey,
        blueprint: 'review',
        profileId: 'deep',
        modelId: 'pilot-review',
        assignment: `${compiled.steps[reviewKey].assignment} (commit=${handoff.commit})`,
        review: { sourceTaskId: sourceKey, commit: handoff.commit, baseSha: BASE_SHA, handoff: REPOSITORY },
        finishVerdict: verdict,
        onSettled: async ({ accepted }) => {
          recordedVerdict = accepted.verdict
        },
      })
      await client.call('ada', 'POST', `/tasks/${boardTaskId}/complete`, {
        epoch: boardClaim.json.claim.epoch,
        token: boardClaim.json.claim.token,
        result: `verdict:${recordedVerdict}`,
      }, { 'x-board-profile': 'review' })
      recordedReviews.push({ sourceKey, commit: handoff.commit, status: 'done', verdict: recordedVerdict, reviewKey })
      reviewOutcomes[reviewKey] = { status: 'done', verdict: recordedVerdict }
    }

    // Even though Board `needs` marks `integration` `ready` when all 5 reviews complete,
    // Manolo's outcome gate MUST block integration on `no_go` and `unstated` with 1 scoped exception!
    const boardIntBeforeFix = await client.readTask(boardIdByKey.get('integration'))
    const gateBlocked = evaluateOutcomeConditions(compiled.steps.integration, reviewOutcomes)
    const gateBlockedReplay = evaluateOutcomeConditions(compiled.steps.integration, reviewOutcomes)
    check('s3-outcome-gate', 'negative (no_go) and unstated verdicts block integration with 1 deterministic scoped exception despite Board ready state',
      boardIntBeforeFix.state === 'ready'
      && !gateBlocked.ok
      && gateBlocked.released === false
      && gateBlocked.exception?.kind === 'scoped_outcome_exception'
      && gateBlocked.exception?.id === gateBlockedReplay.exception?.id
      && JSON.stringify(gateBlocked.exception?.blockingKeys) === JSON.stringify(['review-3', 'review-5'])
      && gateBlocked.exception?.releaseIntegration === false
      && gateBlocked.exception?.grantsMergeAuthority === false
      && gateBlocked.exception?.grantsDeployAuthority === false,
      `boardInt=${boardIntBeforeFix.state}, exc=${gateBlocked.exception?.id}, blocking=${gateBlocked.exception?.blockingKeys?.join(',')}`)

    // Corrected work on impl-3 and impl-5 produces NEW commits; replaying old commits is refused,
    // while new commits trigger fresh reviews that pass and release integration (with no merge/deploy authority).
    const c3Fixed = 'c'.repeat(40)
    const c5Fixed = 'e'.repeat(40)
    const replayOld3 = materializeReviewBinding({
      sourceKey: 'impl-3',
      handoff: handoffs.get('impl-3'),
      expectedRepository: REPOSITORY,
      existingReviews: recordedReviews,
      observedBranchTip: handoffs.get('impl-3').commit,
    })
    check('s3-remediation', 'replaying review on the old impl-3 commit fails closed (duplicate_review_replay)',
      !replayOld3.ok && replayOld3.code === 'duplicate_review_replay', replayOld3.code)

    for (const [idx, newCommit, newVerdict] of [[3, c3Fixed, 'go'], [5, c5Fixed, 'go_with_nits']]) {
      const sourceKey = `impl-${idx}`
      const reviewKey = `review-${idx}`
      const newHandoff = { repository: REPOSITORY, base: BASE_SHA, commit: newCommit }
      const freshBinding = materializeReviewBinding({
        sourceKey,
        handoff: newHandoff,
        expectedRepository: { remote: REPOSITORY, baseSha: BASE_SHA },
        existingReviews: recordedReviews,
        observedBranchTip: newCommit,
      })
      if (!freshBinding.ok) throw new Error(`fresh review binding failed for ${sourceKey}: ${freshBinding.code}`)
      let recordedVerdict
      await pod.runLocalStep({
        stepKey: `${reviewKey}-r2`,
        blueprint: 'review',
        profileId: 'deep',
        modelId: 'pilot-review',
        assignment: `Fresh review for ${sourceKey} commit ${newCommit}`,
        review: { sourceTaskId: sourceKey, commit: newCommit, baseSha: BASE_SHA, handoff: REPOSITORY },
        finishVerdict: newVerdict,
        onSettled: async ({ accepted }) => { recordedVerdict = accepted.verdict },
      })
      recordedReviews.push({ sourceKey, commit: newCommit, status: 'done', verdict: recordedVerdict, reviewKey: `${reviewKey}-r2` })
      reviewOutcomes[reviewKey] = { status: 'done', verdict: recordedVerdict }
    }

    const gateReleased = evaluateOutcomeConditions(compiled.steps.integration, reviewOutcomes)
    check('s3-remediation', 'fresh reviews on corrected commits release integration while granting zero merge/deploy authority',
      gateReleased.ok && gateReleased.released === true && gateReleased.exception === null
      && gateReleased.authority.merge === false && gateReleased.authority.deploy === false,
      JSON.stringify(gateReleased.authority))

    // Run integration in Pi Durable and complete on the Board.
    const intBoardId = boardIdByKey.get('integration')
    const intClaim = await client.call('ada', 'POST', `/tasks/${intBoardId}/claim`, { lease: 300 }, { 'x-board-profile': 'integrate' })
    if (intClaim.status !== 200) throw new Error(`Board claim failed for integration: ${intClaim.status} ${JSON.stringify(intClaim.json)}`)
    await pod.runLocalStep({
      stepKey: 'integration',
      blueprint: 'integrate',
      profileId: 'standard',
      assignment: compiled.steps.integration.assignment,
    })
    const intCompleted = await client.call('ada', 'POST', `/tasks/${intBoardId}/complete`, {
      epoch: intClaim.json.claim.epoch,
      token: intClaim.json.claim.token,
      result: 'integrated:ready-for-owner-merge-review',
    }, { 'x-board-profile': 'integrate' })
    const finalInt = await client.readTask(intBoardId)
    const dump = await client.boardDump()
    const leaked = MARKERS.filter((m) => dump.includes(m))

    check('s3-benchmark', 'integration completes cleanly on Board, maxObservedRunning<=2, supervisoryModelCalls===0, zero leaked markers',
      intCompleted.status === 200 && finalInt.state === 'completed'
      && metrics.maxObservedRunning <= MAX_RUNNING && metrics.maxObservedRunning === 2
      && metrics.supervisoryModelCalls === 0 && metrics.workerModelCalls >= 13 && leaked.length === 0,
      `maxRunning=${metrics.maxObservedRunning}/${MAX_RUNNING}, supervisory=${metrics.supervisoryModelCalls}, workerCalls=${metrics.workerModelCalls}, leaked=${leaked.length}`)
  } finally {
    await pod.close()
    await running.close()
  }
})

// ---------------------------------------------------------------------------
// Scenario 4: Missing handoff, moved tip, wrong repo, dedupe, and failed prerequisite on real Board
// ---------------------------------------------------------------------------
await scenario('s4-fail-closed-bindings-and-failed-prereq', async () => {
  const dir = await scratchDir('s4')
  const running = await startBoard({ dir, tokens: newTokens(['ada', 'grace', 'mallory']) })
  try {
    const client = connectBoard(running)
    await setupChannel(client.call)

    const c1 = 'a'.repeat(40)
    const c2 = 'b'.repeat(40)
    const rMissing = materializeReviewBinding({ sourceKey: 'impl-1', handoff: undefined, expectedRepository: REPOSITORY })
    const rMutableBase = materializeReviewBinding({
      sourceKey: 'impl-1',
      handoff: { repository: REPOSITORY, base: BASE_BRANCH, commit: c1 },
      expectedRepository: REPOSITORY,
    })
    const rMoved = materializeReviewBinding({
      sourceKey: 'impl-1',
      handoff: { repository: REPOSITORY, base: BASE_SHA, commit: c1 },
      expectedRepository: REPOSITORY,
      observedBranchTip: c2,
    })
    const rRepo = materializeReviewBinding({
      sourceKey: 'impl-1',
      handoff: { repository: 'other/fork', base: BASE_SHA, commit: c1 },
      expectedRepository: REPOSITORY,
    })
    const rDup = materializeReviewBinding({
      sourceKey: 'impl-1',
      handoff: { repository: REPOSITORY, base: BASE_SHA, commit: c1 },
      expectedRepository: REPOSITORY,
      existingReviews: [{ sourceKey: 'impl-1', commit: c1, status: 'done', verdict: 'go' }],
    })
    check('s4-bindings', 'missing handoff, mutable base branch, moved branch tip, wrong repository, and duplicate review replay all fail closed',
      rMissing.code === 'handoff_missing' && rMutableBase.code === 'invalid_handoff_base' && rMoved.code === 'branch_tip_moved'
      && rRepo.code === 'repository_mismatch' && rDup.code === 'duplicate_review_replay',
      `${rMissing.code}/${rMutableBase.code}/${rMoved.code}/${rRepo.code}/${rDup.code}`)

    // Real Board failed prerequisite keeps downstream waiting & unclaimable.
    const compiled = compilePlanBatch({
      board: BOARD,
      idempotencyKey: 'failed-prereq-plan',
      tasks: [
        { key: 'impl-1', blueprint: 'impl', assignment: 'Will fail', for: 'pilot:user:ada+impl' },
        { key: 'review-1', blueprint: 'review', assignment: 'Blocked review', for: 'pilot:user:ada+review', needs: ['impl-1'], inputs: { reviewOf: 'impl-1.handoff' } },
      ],
    }, makeTrustedOptions())
    const filed = await client.call('ada', 'POST', '/tasks/batch', compiled.batch)
    const implId = filed.json.tasks[0].id
    const revId = filed.json.tasks[1].id
    const claimed = await client.call('ada', 'POST', `/tasks/${implId}/claim`, { lease: 300 }, { 'x-board-profile': 'impl' })
    const failed = await client.call('ada', 'POST', `/tasks/${implId}/fail`, {
      epoch: claimed.json.claim.epoch,
      token: claimed.json.claim.token,
      reason: 'tests failed',
    }, { 'x-board-profile': 'impl' })
    const revAfterFail = await client.readTask(revId)
    const claimBlocked = await client.call('ada', 'POST', '/tasks/claim', { channel: CHANNEL })
    const depEval = evaluateDependencies(compiled, { 'impl-1': 'failed', 'review-1': 'waiting' })

    check('s4-failed-prereq', 'failed prerequisite on real Board leaves dependent waiting, unclaimable, and blocked by evaluateDependencies',
      failed.status === 200 && revAfterFail.state === 'waiting' && claimBlocked.json?.task === null
      && depEval.byKey['review-1'].released === false && depEval.byKey['review-1'].reason === 'prerequisite_failed',
      `fail=${failed.status}, revState=${revAfterFail.state}, claimReady=${claimBlocked.json?.task}, depReason=${depEval.byKey['review-1'].reason}`)
  } finally {
    await running.close()
  }
})

if (!keep) {
  for (const dir of scratch) await rm(dir, { recursive: true, force: true }).catch(() => {})
}

const passed = results.filter((r) => r.ok).length
const failed = results.filter((r) => !r.ok)

if (asJson) {
  console.log(JSON.stringify({ ok: failed.length === 0, passed, failed: failed.length, total: results.length, metrics, results }, null, 2))
} else {
  for (const r of results) {
    console.log(`${r.ok ? 'PASS' : 'FAIL'} [${r.scope}] ${r.name}${r.detail ? ` — ${r.detail}` : ''}`)
  }
  console.log(`\nplan-pilot: ${passed} passed, ${failed.length} failed (supervisoryModelCalls=${metrics.supervisoryModelCalls}, workerModelCalls=${metrics.workerModelCalls}, maxObservedRunning=${metrics.maxObservedRunning}/${metrics.maxRunningTasks}, totalPlanTasks=${metrics.totalPlanTasks})`)
}

if (failed.length > 0) process.exit(1)
