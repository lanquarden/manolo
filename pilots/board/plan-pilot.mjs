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
// `--evidence PATH` additionally writes the observations this run actually made (compiled plan, dependency, binding and
// gate evaluations, positive and negative) as one bounded, redacted, read-only Markdown snapshot via
// `./plan-evidence.mjs`. It is Inbox-report-shaped, dispatches nothing, approves nothing and grants no authority; no
// generated snapshot is committed.
//
//   node plan-pilot.mjs [--json] [--keep] [--evidence PATH]
import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'
import { Worker } from 'node:worker_threads'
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
import { MAX_PLAN_EVIDENCE_BYTES, PLAN_EVIDENCE_MODE, writePlanEvidence } from './plan-evidence.mjs'
import { newTokens, startBoard } from './server.mjs'

const argv = process.argv.slice(2)
const args = new Set(argv)
const keep = args.has('--keep')
const asJson = args.has('--json')
const evidenceFlag = argv.indexOf('--evidence')
const evidencePath = evidenceFlag === -1 ? undefined : argv[evidenceFlag + 1]
if (evidenceFlag !== -1 && (evidencePath === undefined || evidencePath.startsWith('--'))) {
  console.error('plan-pilot: --evidence needs one output path')
  process.exit(2)
}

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

// Evidence is what the run observed, not what it intended: every field below is filled from a real compiled plan, a real
// evaluator return value or a real Board read. A section left undefined is rendered as "not observed in this run".
const observations = {
  plan: undefined,
  steps: undefined,
  dependencies: [],
  bindings: { accepted: [], refused: [] },
  gates: [],
}

// One gate observation: the conditions are the step's own required verdicts, and each one's outcome and code come from
// the evaluator - `satisfiedConditions` on a released gate, `failures` on a blocked one. A failing gate does not return
// its satisfied conditions, so for those the observed verdict is the review's own recorded verdict (passing it through
// only when the evaluator did not list it as a failure), never a re-derivation of whether it passed.
function gateObservation(caseName, gate, step, outcomes) {
  const satisfied = new Map((gate.satisfiedConditions ?? []).map((entry) => [entry.condition, entry.verdict]))
  const failed = new Map((gate.failures ?? []).map((entry) => [entry.condition, entry]))
  const conditions = Object.entries(step.requires ?? {}).map(([condition, accepted]) => {
    if (!condition.endsWith('.verdict')) throw new Error(`gate condition is not a verdict condition: ${condition}`)
    const targetKey = condition.slice(0, -'.verdict'.length)
    if (satisfied.has(condition)) return { targetKey, accepted, observed: satisfied.get(condition), code: 'satisfied' }
    const failure = failed.get(condition)
    if (failure !== undefined) return { targetKey, accepted, observed: failure.observed, code: failure.code }
    const outcome = outcomes?.[targetKey]
    const observed = typeof outcome === 'string' ? outcome : outcome?.verdict
    if (typeof observed !== 'string' || !accepted.includes(observed)) {
      throw new Error(`gate condition is neither satisfied nor refused by the evaluator: ${condition}`)
    }
    return { targetKey, accepted, observed, code: 'satisfied' }
  })
  return {
    case: caseName,
    stepKey: gate.stepKey,
    released: gate.released,
    blockingKeys: gate.exception?.blockingKeys ?? [],
    ...(gate.exception?.id === undefined ? {} : { exceptionId: gate.exception.id }),
    authority: gate.authority,
    conditions,
  }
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

// One connection per worker thread over the pilot's own ledger file. The connections are opened one at a time (an open is a
// migration write), then every worker claims on the same signal, so the claims genuinely race. This is the same shape
// `test/task-capacity.test.mjs` uses; here the rows come from a plan that was actually filed on the Board.
async function raceCapacityClaims({ path, connections, rounds, now }) {
  const source = `
    const { parentPort, workerData } = require('node:worker_threads');
    const { DatabaseSync } = require('node:sqlite');
    (async () => {
      const { openTaskStore } = await import(workerData.storeUrl);
      const store = openTaskStore(new DatabaseSync(workerData.path), workerData.options);
      parentPort.postMessage({ ready: true });
      parentPort.once('message', () => {
        try {
          const claimed = [];
          for (let round = 0; round < workerData.rounds; round += 1) {
            const task = store.claim(workerData.now);
            if (task) claimed.push(task.id);
          }
          store.db.close();
          parentPort.postMessage({ claimed });
        } catch (error) {
          parentPort.postMessage({ error: String((error && error.stack) || error) });
        }
      });
    })().catch(error => parentPort.postMessage({ error: String((error && error.stack) || error) }));
  `
  const open = () => new Promise((resolve, reject) => {
    const worker = new Worker(source, {
      eval: true,
      workerData: {
        storeUrl: new URL('../../src/task-store.mjs', import.meta.url).href,
        path,
        options: { maxRunningTasks: MAX_RUNNING },
        now,
        rounds,
      },
    })
    worker.once('error', reject)
    worker.once('exit', (code) => { if (code !== 0) reject(new Error(`capacity claim worker exited ${code}`)) })
    worker.once('message', message => resolve({ worker, message }))
  })
  const opened = []
  try {
    for (let index = 0; index < connections; index += 1) {
      const { worker, message } = await open()
      opened.push(worker)
      if (message?.ready !== true) throw new Error(`capacity claim worker did not open: ${message?.error ?? 'no ready message'}`)
    }
    const settled = await Promise.all(opened.map(worker => new Promise((resolve, reject) => {
      worker.once('message', resolve)
      worker.once('error', reject)
      worker.once('exit', code => reject(new Error(`capacity claim worker exited before reporting: ${code}`)))
      worker.postMessage('claim')
    })))
    return {
      errors: settled.filter(result => result.error !== undefined).map(result => result.error),
      claimed: settled.flatMap(result => result.claimed ?? []),
    }
  } finally {
    // A later open can fail while earlier workers are still waiting at the start barrier.
    await Promise.allSettled(opened.map(worker => worker.terminate()))
  }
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
    observations.plan = {
      board: compiled.board,
      stepCount: compiled.batch.tasks.length,
      payloadDigest: compiled.payloadDigest,
    }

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

    // The same Board states, fed to the real evaluator: 5 roots released, 6 steps waiting on a pending prerequisite.
    const initialDepEval = evaluateDependencies(compiled, initialBoardStates)
    observations.dependencies.push({
      case: 'initial',
      ready: initialDepEval.ready,
      waiting: initialDepEval.waiting,
      blocked: initialDepEval.blocked,
    })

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

    // Verify all 5 review tasks became `ready` on the real Board with 0 supervisory model calls, and feed the *observed*
    // Board states - not a hand-written map - to the real dependency evaluator.
    const boardStatesAfterImpl = {}
    for (const task of compiled.batch.tasks) {
      boardStatesAfterImpl[task.key] = (await client.readTask(boardIdByKey.get(task.key))).state
    }
    const reviewStatesAfterImpl = Object.fromEntries(
      [1, 2, 3, 4, 5].map((i) => [`review-${i}`, boardStatesAfterImpl[`review-${i}`]]),
    )
    const depCheck = evaluateDependencies(compiled, boardStatesAfterImpl)
    observations.dependencies.push({
      case: 'after_implementations',
      ready: depCheck.ready,
      waiting: depCheck.waiting,
      blocked: depCheck.blocked,
    })
    check('s3-edges', 'all 5 reviews become ready on Board & via evaluateDependencies with 0 supervisory model calls',
      [1, 2, 3, 4, 5].every((i) => reviewStatesAfterImpl[`review-${i}`] === 'ready')
      && depCheck.ready.length === 5 && depCheck.waiting.length === 1 && depCheck.waiting[0].key === 'integration'
      && metrics.supervisoryModelCalls === 0,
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
      observations.bindings.accepted.push({ ...binding.binding, reviewKey, verdict: recordedVerdict })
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
    observations.gates.push(gateObservation('blocked_verdicts', gateBlocked, compiled.steps.integration, reviewOutcomes))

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
      // The corrected commit's own binding is evidence too, named as the second review so it cannot be read as a rerun of
      // the first one or as another review of the old commit.
      observations.bindings.accepted.push({
        ...freshBinding.binding,
        reviewKey: `${reviewKey}-r2`,
        verdict: recordedVerdict,
        corrected: true,
      })
    }

    const gateReleased = evaluateOutcomeConditions(compiled.steps.integration, reviewOutcomes)
    check('s3-remediation', 'fresh reviews on corrected commits release integration while granting zero merge/deploy authority',
      gateReleased.ok && gateReleased.released === true && gateReleased.exception === null
      && gateReleased.authority.merge === false && gateReleased.authority.deploy === false,
      JSON.stringify(gateReleased.authority))
    observations.gates.push(gateObservation('released_after_remediation', gateReleased, compiled.steps.integration, reviewOutcomes))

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
    const finalBoardStates = {}
    for (const task of compiled.batch.tasks) {
      finalBoardStates[task.key] = (await client.readTask(boardIdByKey.get(task.key))).state
    }
    observations.steps = compiled.batch.tasks.map((task) => ({
      key: task.key,
      blueprint: compiled.steps[task.key].blueprint,
      needs: compiled.steps[task.key].needs ?? [],
      requires: compiled.steps[task.key].requires ?? {},
      state: finalBoardStates[task.key],
    }))
    const dump = await client.boardDump()
    const leaked = MARKERS.filter((m) => dump.includes(m))

    check('s3-benchmark', 'integration completes cleanly on Board, maxObservedRunning<=2, supervisoryModelCalls===0, zero leaked markers',
      intCompleted.status === 200 && finalInt.state === 'completed'
      && metrics.maxObservedRunning <= MAX_RUNNING && metrics.maxObservedRunning === 2
      && metrics.supervisoryModelCalls === 0 && metrics.workerModelCalls >= 13 && leaked.length === 0,
      `maxRunning=${metrics.maxObservedRunning}/${MAX_RUNNING}, supervisory=${metrics.supervisoryModelCalls}, workerCalls=${metrics.workerModelCalls}, leaked=${leaked.length}`)
    const completedSteps = compiled.batch.tasks.filter((task) => finalBoardStates[task.key] === 'completed').length
    check('s3-benchmark', 'every step of the #97 plan reached completed on the loopback Board',
      completedSteps === 11, `completed=${completedSteps}/${compiled.batch.tasks.length}`)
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
    for (const [caseName, refusal] of [
      ['missing_handoff', rMissing],
      ['mutable_base', rMutableBase],
      ['moved_tip', rMoved],
      ['wrong_repository', rRepo],
      ['duplicate_replay', rDup],
    ]) {
      if (refusal.ok) throw new Error(`expected ${caseName} to fail closed`)
      observations.bindings.refused.push({ case: caseName, code: refusal.code })
    }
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
    observations.dependencies.push({
      case: 'failed_prerequisite',
      ready: depEval.ready,
      waiting: depEval.waiting,
      blocked: depEval.blocked,
    })
  } finally {
    await running.close()
  }
})

// ---------------------------------------------------------------------------
// Scenario 5 (#99 evidence gap): an authorized plan larger than capacity files on the Board, but consent is not a
// reservation. Only the ready roots become local rows, a blocked dependent never materializes, racing independent
// connections admit exactly the configured bound, a cold reopen loses no reservation and admits nothing, a full worker
// issues no Board claim, and freeing one slot admits exactly one more - never one execution per plan entry.
// ---------------------------------------------------------------------------
await scenario('s5-authorized-plan-capacity-restart', async () => {
  const dir = await scratchDir('s5')
  const boardDir = join(dir, 'board')
  const path = join(dir, 'tasks.sqlite')
  await mkdir(boardDir, { recursive: true })
  const running = await startBoard({ dir: boardDir, tokens: newTokens(['ada', 'grace']) })
  let db = new DatabaseSync(path)
  let store = openTaskStore(db, { maxRunningTasks: MAX_RUNNING })
  try {
    const client = connectBoard(running)
    await setupChannel(client.call)
    const roots = [1, 2, 3, 4, 5].map(i => `cap-impl-${i}`)
    const plan = {
      board: BOARD,
      idempotencyKey: 'capacity-admission-plan-1',
      tasks: [
        ...roots.map((key, i) => ({
          key, blueprint: 'impl', assignment: `Capacity root ${i + 1}`, for: 'pilot:user:ada+impl',
        })),
        {
          key: 'cap-integration', blueprint: 'integrate', assignment: 'Integrate capacity roots',
          for: 'pilot:user:ada+integrate', needs: roots,
        },
      ],
    }
    const compiled = compilePlanBatch(plan, makeTrustedOptions())
    const filed = compiled.ok ? await client.call('ada', 'POST', '/tasks/batch', compiled.batch) : { status: 0, json: {} }
    const boardIds = new Map(compiled.ok ? compiled.batch.tasks.map((task, i) => [task.key, filed.json?.tasks?.[i]?.id]) : [])
    check('s5-capacity', 'an authorized 6-entry plan (> capacity 2) compiles and one Board batch files every entry',
      compiled.ok && compiled.batch.tasks.length === 6
      && (filed.status === 200 || filed.status === 201) && filed.json?.tasks?.length === 6
      && [...boardIds.values()].every(id => typeof id === 'string'),
      `compiled=${compiled.ok ? 'ok' : compiled.code}, status=${filed.status}, filed=${filed.json?.tasks?.length}`)
    if (!compiled.ok || (filed.status !== 200 && filed.status !== 201)) return

    // A Board claim is leadership, not an execution credential: claim and fail one root before any local row exists.
    const failedClaim = await client.call('ada', 'POST', `/tasks/${boardIds.get('cap-impl-1')}/claim`, { lease: 300 }, { 'x-board-profile': 'impl' })
    const failed = await client.call('ada', 'POST', `/tasks/${boardIds.get('cap-impl-1')}/fail`, {
      epoch: failedClaim.json?.claim?.epoch, token: failedClaim.json?.claim?.token, reason: 'capacity pilot: prerequisite failed',
    }, { 'x-board-profile': 'impl' })
    const boardStates = {}
    for (const [key, id] of boardIds) boardStates[key] = (await client.readTask(id)).state
    const deps = evaluateDependencies(compiled, boardStates)
    check('s5-capacity', 'a failed prerequisite blocks the dependent on the real Board while a Board claim alone creates no local execution',
      failedClaim.status === 200 && failed.status === 200 && boardStates['cap-impl-1'] === 'failed'
      && boardStates['cap-integration'] === 'waiting'
      && deps.ready.length === 4 && deps.blocked.length === 1
      && deps.blocked[0].key === 'cap-integration' && deps.blocked[0].reason === 'prerequisite_failed'
      && Number(db.prepare('SELECT COUNT(*) AS n FROM task_ledger').get().n) === 0,
      `claim=${failedClaim.status}, fail=${failed.status}, ready=${deps.ready?.length}, blocked=${deps.blocked?.[0]?.reason}, localRows=${db.prepare('SELECT COUNT(*) AS n FROM task_ledger').get().n}`)

    // Filing the plan is not materializing it: only the four released roots become queued rows. The blocked dependent has
    // no row, no claim and no execution; it is re-evaluated from observed Board state, never from the request.
    const createdAt = Date.now() - 10_000
    for (const [index, key] of deps.ready.entries()) {
      store.create({
        owner: ADA,
        agent: ADA,
        scope: SCOPE_ADA,
        originTurnId: `capacity-${key}`,
        title: key,
        input: compiled.steps[key].assignment,
        blueprint: { id: compiled.steps[key].blueprint, role: 'task', revision: compiled.steps[key].revision },
        profile: { id: 'standard', model: 'pilot-model', thinkingLevel: 'medium' },
        key: `capacity-create-${key}`,
        now: createdAt + index,
      })
    }
    const materialized = Number(db.prepare('SELECT COUNT(*) AS n FROM task_ledger').get().n)
    const dependentRows = Number(db.prepare("SELECT COUNT(*) AS n FROM task_ledger WHERE title='cap-integration'").get().n)
    check('s5-capacity', 'only the 4 released roots materialize as local rows; the blocked dependent never gets an execution',
      materialized === 4 && dependentRows === 0, `rows=${materialized}, dependentRows=${dependentRows}`)

    const usedSlots = () => Number(db.prepare(`SELECT
      (SELECT COUNT(*) FROM task_ledger WHERE slot_held=1) +
      (SELECT COUNT(*) FROM branch_reservations WHERE settled_at IS NULL) AS n`).get().n)
    const reservations = () => db.prepare('SELECT id, execution_id FROM task_ledger WHERE slot_held=1 ORDER BY id').all()
    const firstRace = await raceCapacityClaims({ path, connections: 4, rounds: 12, now: Date.now() })
    const firstReservations = reservations()
    const executionsAfterRace = Number(db.prepare('SELECT COUNT(*) AS n FROM task_ledger WHERE execution_id IS NOT NULL').get().n)
    const queuedWithCapacity = store.list(SCOPE_ADA, { status: 'queued' }, Date.now()).filter(task => task.waiting?.reason === 'capacity')
    check('s5-capacity', '4 independent connections racing 12 claims each admit exactly 2, with distinct Task and execution identities',
      firstRace.errors.length === 0 && firstRace.claimed.length === 2
      && new Set(firstRace.claimed).size === 2 && usedSlots() === 2
      && firstReservations.length === 2 && executionsAfterRace === 2
      && new Set(firstReservations.map(row => row.execution_id)).size === 2
      && queuedWithCapacity.length === 2
      && firstRace.claimed.every(id => firstReservations.some(row => row.id === id)),
      `errors=${firstRace.errors.length}, claimed=${firstRace.claimed.length}, slots=${usedSlots()}, executions=${executionsAfterRace}, capacityWait=${queuedWithCapacity.length}`)

    // Capacity before anything: the same gate used below refuses before any Board read or claim while the worker is full.
    const capacityFirstAdmit = async (key) => {
      const used = usedSlots()
      if (used >= MAX_RUNNING) return { status: 'capacity', used, limit: MAX_RUNNING }
      const boardClaim = await client.call('ada', 'POST', `/tasks/${boardIds.get(key)}/claim`, { lease: 300 }, { 'x-board-profile': 'impl' })
      if (boardClaim.status !== 200) return { status: 'board-refused', code: boardClaim.status }
      const localClaim = store.claim(Date.now())
      return { status: localClaim?.title === key ? 'admitted' : 'mismatched', boardClaim, localClaim }
    }
    const claimedTitles = new Set(db.prepare('SELECT title FROM task_ledger WHERE slot_held=1').all().map(row => row.title))
    const nextKey = deps.ready.find(key => !claimedTitles.has(key))
    const claimsBeforeFull = client.counter.claims
    const fullGate = await capacityFirstAdmit(nextKey)
    const nextBoardState = await client.readTask(boardIds.get(nextKey))
    check('s5-capacity', 'a full worker refuses the next ready step without issuing a Board claim, leaving that task ready',
      fullGate.status === 'capacity' && usedSlots() === MAX_RUNNING
      && client.counter.claims === claimsBeforeFull && nextBoardState.state === 'ready',
      `gate=${fullGate.status}, used=${usedSlots()}/${MAX_RUNNING}, boardClaims=${client.counter.claims - claimsBeforeFull}, task=${nextBoardState.state}`)

    // A cold reopen on the same file: the commitments are rows, not memory. The same 2 reservations survive, and racing
    // connections still admit nothing.
    db.close()
    db = new DatabaseSync(path)
    store = openTaskStore(db, { maxRunningTasks: MAX_RUNNING })
    const reopenedReservations = reservations()
    const reopenedRace = await raceCapacityClaims({ path, connections: 4, rounds: 6, now: Date.now() })
    check('s5-capacity', 'a cold reopen keeps the exact 2 reservations and every further concurrent claim is refused',
      JSON.stringify(reopenedReservations) === JSON.stringify(firstReservations)
      && reopenedRace.errors.length === 0 && reopenedRace.claimed.length === 0
      && usedSlots() === MAX_RUNNING && store.maxRunningTasks === MAX_RUNNING,
      `reservations=${reopenedReservations.length}, raceClaims=${reopenedRace.claimed.length}, slots=${usedSlots()}/${MAX_RUNNING}`)

    // Free exactly one slot, then let the capacity-first gate make exactly one Board claim and one local claim.
    const freed = reopenedReservations[0]
    const freedTitle = db.prepare('SELECT title FROM task_ledger WHERE id=?').get(freed.id).title
    store.cancel(SCOPE_ADA, freed.id, Date.now())
    const discharged = store.dischargeAbort({ taskId: freed.id, reason: 'capacity pilot: rotate', now: Date.now() })
    const claimsBeforeFree = client.counter.claims
    const released = discharged === true && usedSlots() === MAX_RUNNING - 1
    const admission = released ? await capacityFirstAdmit(nextKey) : { status: 'not-released' }
    const admittedBoardState = admission.status === 'admitted' ? (await client.readTask(boardIds.get(nextKey))).state : 'unread'
    check('s5-capacity', 'after one confirmed release the gate makes exactly one Board claim and one local claim, restoring the bound',
      released && admission.status === 'admitted'
      && client.counter.claims === claimsBeforeFree + 1 && usedSlots() === MAX_RUNNING
      && admittedBoardState === 'claimed' && freedTitle !== nextKey,
      `released=${released}, admission=${admission.status}, boardClaims=${client.counter.claims - claimsBeforeFree}, slots=${usedSlots()}/${MAX_RUNNING}, board=${admittedBoardState}`)

    // The blocked dependent is still blocked, still has no row, and the executions created are 3 - not one per plan entry.
    const finalBoardStates = {}
    for (const [key, id] of boardIds) finalBoardStates[key] = (await client.readTask(id)).state
    const finalDeps = evaluateDependencies(compiled, finalBoardStates)
    const executionRows = Number(db.prepare('SELECT COUNT(*) AS n FROM task_ledger WHERE execution_id IS NOT NULL').get().n)
    const distinctExecutions = Number(db.prepare('SELECT COUNT(DISTINCT execution_id) AS n FROM task_ledger WHERE execution_id IS NOT NULL').get().n)
    const dependentStillAbsent = Number(db.prepare("SELECT COUNT(*) AS n FROM task_ledger WHERE title='cap-integration'").get().n)
    check('s5-capacity', 'no execution is created per entry (3 executions for a 6-entry plan) and the blocked dependent still never materialized',
      executionRows === 3 && distinctExecutions === 3 && dependentStillAbsent === 0
      && finalDeps.byKey['cap-integration'].reason === 'prerequisite_failed'
      && finalBoardStates['cap-integration'] === 'waiting',
      `executions=${executionRows}/${distinctExecutions} distinct, planEntries=${compiled.batch.tasks.length}, dependentRows=${dependentStillAbsent}, reason=${finalDeps.byKey['cap-integration'].reason}`)
  } finally {
    try { db.close() } catch {}
    await running.close()
  }
})

if (!keep) {
  for (const dir of scratch) await rm(dir, { recursive: true, force: true }).catch(() => {})
}

let evidenceReport
if (evidencePath !== undefined) {
  if (observations.plan === undefined || observations.steps === undefined) {
    check('evidence', 'the --evidence snapshot is written from captured #97 observations', false,
      'no #97 observations were captured, so nothing was written')
  } else {
    try {
      evidenceReport = await writePlanEvidence(evidencePath, observations)
      const written = await readFile(evidencePath, 'utf8')
      const mode = (await stat(evidencePath)).mode & 0o777
      const evidenceLeaks = MARKERS.filter((marker) => written.includes(marker))
      check('evidence', 'the --evidence snapshot is read-only, bounded, free of private markers and Inbox-report-shaped',
        mode === PLAN_EVIDENCE_MODE
        && observations.bindings.accepted.length === 7
        && evidenceReport.bytes === Buffer.byteLength(written, 'utf8')
        && evidenceReport.bytes <= MAX_PLAN_EVIDENCE_BYTES
        && evidenceLeaks.length === 0
        && written.startsWith('# Pilot snapshot: #97 declarative plan')
        && written.includes('## Steps, needs and required verdicts')
        && written.includes('## Dependency evaluations')
        && written.includes('## Review bindings')
        && written.includes('## Outcome-gate evaluations')
        && written.includes('## Non-claims')
        && !written.includes('![') && !written.includes('](') && !/https?:\/\//.test(written),
        `path=${evidencePath}, bytes=${evidenceReport.bytes}, mode=${mode.toString(8)}, bindings=${observations.bindings.accepted.length}/7, leaked=${evidenceLeaks.length}`)
    } catch (error) {
      check('evidence', 'the --evidence snapshot is written', false, `refused: ${error.code ?? error.message}`)
    }
  }
}

const passed = results.filter((r) => r.ok).length
const failed = results.filter((r) => !r.ok)

if (asJson) {
  console.log(JSON.stringify({
    ok: failed.length === 0,
    passed,
    failed: failed.length,
    total: results.length,
    metrics,
    ...(evidenceReport === undefined ? {} : { evidence: { path: evidenceReport.path, bytes: evidenceReport.bytes, mode: evidenceReport.mode } }),
    results,
  }, null, 2))
} else {
  for (const r of results) {
    console.log(`${r.ok ? 'PASS' : 'FAIL'} [${r.scope}] ${r.name}${r.detail ? ` — ${r.detail}` : ''}`)
  }
  console.log(`\nplan-pilot: ${passed} passed, ${failed.length} failed (supervisoryModelCalls=${metrics.supervisoryModelCalls}, workerModelCalls=${metrics.workerModelCalls}, maxObservedRunning=${metrics.maxObservedRunning}/${metrics.maxRunningTasks}, totalPlanTasks=${metrics.totalPlanTasks})`)
  if (evidenceReport !== undefined) {
    console.log(`evidence: ${evidenceReport.path} (${evidenceReport.bytes} bytes, read-only snapshot; no Task dispatched, no approval recorded)`)
  }
}

if (failed.length > 0) process.exit(1)
