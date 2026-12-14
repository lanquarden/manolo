// Isolated #102 first-, second- and third-acceptance pilot: fork branches beside a live Conversation.
//
// Proves, with real @earendil-works/pi-durable forks over SQLite:
//   - a branch is created only at the exact placed entry of its originating turn; queued input fails closed;
//   - the association between originating turn, placed entry, fork and execution is durable across reopen;
//   - two branches and a new main-line turn run concurrently, and cancelling one leaves the others untouched;
//   - a duplicate completion publishes exactly one host-recorded trace link;
//   - cancellation racing publication has one outcome: no publication, or one retained publication;
//   - the real evaluateOutcomeConditions() gates a routine review with zero model calls, and routes one scoped
//     exception for a rejected review, deduplicated by qualified work and outcome revision across restart;
//   - the handoff from a branch request to a durable, usable receipt is timed apart from the branch's work and adds no
//     classification call;
//   - a branch takes one of the real #99 execution slots through the store's own durable branch reservation: reserved
//     before submit under the branch execution and exact request identity, bound to the admitted submission, released only
//     by Pi's confirmed terminal evidence; a Task waits behind it, an unbound reservation survives a restart, and a local
//     cancellation or an uncertain submission keeps the slot. No Task is fabricated and no second scheduler is added;
//   - the trace a branch publishes is opened from an already-authorized Conversation through the real
//     `src/tool-transcript.mjs` `conversationTranscript()` with the process's redactor, resolved from the durable
//     association and Pi's own fork record rather than from the pointer, and re-authorized after the read. A wrong
//     Conversation, a copied or forged pointer, an uncommitted outcome, a changed grant and the inherited private prefix
//     each yield a refusal with no identity and no row, after a restart too.
//   - the isolated #96 hang scenarios beside it: one hung quick branch is cancelled while a genuinely live healthy
//     sibling keeps running and then completes on its own slot, and an undelivered hang notice is monitored only by
//     measuring what a pass changed - no production hang monitor, escalation ladder or branch dispatch exists.
//
// It reuses the pod's `manolo.task-execution` document family, Pi's `ConversationTranscript` reader and the real
// `openTaskStore` capacity policy. It does not touch a worker, relay, route, chart or the root package.
// Everything is temporary and opt-in:
//
//   node pilots/fork/pilot.mjs [--json] [--keep]

import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import { createModels, fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai'
import { getCurrentSystemPrompt, getCurrentTools } from '@earendil-works/pi-ai/utils/transcript'
import {
  AgentDoc,
  ConversationTranscript,
  Harness,
  UserEntry,
  configure,
  createRegistry,
  defineDocFamily,
  defineEntry,
  defineExtension,
  defineTool,
} from '@earendil-works/pi-durable'
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node'
import { PLAN_VERSION, REVIEW_VERDICTS, REVIEW_VERDICT_UNSTATED, evaluateOutcomeConditions } from '../../src/plan-declaration.mjs'
import { openTaskStore } from '../../src/task-store.mjs'
import { conversationTranscript } from '../../src/tool-transcript.mjs'
import { runHangRecoveryScenarios } from './hang-recovery.mjs'

const args = new Set(process.argv.slice(2))
const keep = args.has('--keep')
const asJson = args.has('--json')

const PARENT_MODEL = { provider: 'manolo-pilot', modelId: 'pilot-parent' }
const BRANCH_MODEL = { provider: 'manolo-pilot', modelId: 'pilot-branch' }
const PARENT_RULES = 'PARENT-RULES-MARKER: answer routine requests in the main Conversation.'
const BRANCH_RULES = 'BRANCH-RULES-MARKER: this is a bounded quick branch with no inherited tools, memory or approval.'
const WAIT_MS = 10_000

// The pod's existing execution document family. The branch association is one record in this family, not a new
// execution table; a TaskExecution key is the Task ID in production and the branch ID here.
const TaskExecution = defineDocFamily({
  kind: 'manolo.task-execution',
  scope: 'session',
  version: 1,
  family: true,
  initial: () => ({}),
  checkpointWhen: () => true,
})

// A host-recorded trace link, appended to the originating Conversation. It carries no model message, so it is
// bookkeeping and never a branch instruction.
const BranchTrace = defineEntry('manolo.branch-trace')

// The second acceptance criterion's durable dedupe record. One document per qualified work plus outcome revision;
// the document stores the exception entry the first delivery committed, so a replay returns it instead of appending.
const PlanExceptionDelivery = defineDocFamily({
  kind: 'manolo.plan-exception-delivery',
  scope: 'session',
  version: 1,
  family: true,
  initial: () => ({}),
  checkpointWhen: () => true,
})

// A scoped exception routed to the originating Conversation. Host-recorded, no model message, and report-only.
const PlanException = defineEntry('manolo.plan-exception')

// The fourth acceptance's access grant, one per branch. A trace entry is a pointer, not a credential: it names no reader
// and grants nothing, so who may open the branch is a separate host decision, committed with the publication and re-read
// on every open. Revoking it is a second host decision that takes effect on the next read.
const BranchTraceAccess = defineDocFamily({
  kind: 'manolo.branch-trace-access',
  scope: 'session',
  version: 1,
  family: true,
  initial: () => ({}),
  checkpointWhen: () => true,
})

// Prototype identity of the reader the host authorized. It is never read from an entry or a link.
const PILOT_READER = 'pilot:owner'
const OTHER_READER = 'pilot:stranger'
// A stand-in for a worker secret, mirrored the way `redactSecrets()` in `src/worker.mjs` builds one: the raw text and its
// JSON-escaped form, because a tool argument or result may carry the secret inside JSON.
const TRACE_SECRET = 'sk-pilot-trace-secret-8842'

// No automatic replanning. A rejected gate reports; it never starts another branch, plan or model turn by itself.
const AUTOMATIC_REPLAN_BUDGET = 0
const ROUTINE_STEP = Object.freeze({
  key: 'integration',
  needs: Object.freeze(['review-1']),
  requires: Object.freeze({ 'review-1.verdict': Object.freeze(['go', 'go_with_nits']) }),
})
const PLAN_DIGEST = sha({ version: PLAN_VERSION, step: ROUTINE_STEP })

const parentTool = defineTool({
  name: 'parent_secret',
  callers: ['model'],
  replay: 'safe',
  description: 'A parent-only tool. It must never be offered in a fork branch.',
  parameters: { type: 'object', properties: {}, additionalProperties: false },
  execute: async () => ({ output: [{ type: 'text', text: 'parent-only-result' }] }),
})

const parentExtension = defineExtension({
  name: 'pilot-parent-only',
  tools: [parentTool],
})

const results = []
const scratch = []
const metrics = {
  modelCalls: 0,
  branchHandoffMs: {},
  handoffReceiptMs: {},
  branchWorkMs: {},
  capacity: {},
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

function sha(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

async function until(predicate, label, timeoutMs = WAIT_MS) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await predicate()
    if (value) return value
    await sleep(10)
  }
  throw new Error(`Timed out waiting for: ${label}`)
}

function abortable(promise, signal) {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('aborted'))
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error('aborted'))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

function lastUserText(messages) {
  const last = messages.findLast(message => message.role === 'user')
  if (typeof last?.content === 'string') return last.content
  return (last?.content ?? []).filter(block => block.type === 'text').map(block => block.text).join('\n')
}

function markerOf(text) {
  return /^(ROOT|MAIN|BRANCH):[A-Z0-9_-]+/.exec(text)?.[0] ?? 'UNKNOWN'
}

function createProvider({ gates = new Map(), toolCalls = new Map(), slowDurations = new Map(), getClock } = {}) {
  const faux = fauxProvider({
    provider: 'manolo-pilot',
    models: [
      { id: 'pilot-parent', name: 'pilot-parent', reasoning: false, input: ['text'] },
      { id: 'pilot-branch', name: 'pilot-branch', reasoning: false, input: ['text'] },
    ],
  })
  const provider = { ...faux.provider }
  const calls = []
  const entered = new Set()
  const aborted = new Set()
  const reviewVerdicts = new Map()
  const answers = new Map()

  const respond = async (transcript, options, _state, model) => {
    const text = lastUserText(transcript.messages)
    const marker = markerOf(text)
    const tools = getCurrentTools(transcript.messages).map(tool => tool.name)
    const prompt = getCurrentSystemPrompt(transcript.messages)
    calls.push({ marker, model: model.id, tools, prompt })
    metrics.modelCalls += 1
    entered.add(marker)
    const gate = gates.get(marker)
    if (gate) {
      try {
        await abortable(gate.promise, options?.signal)
      } catch (error) {
        if (options?.signal?.aborted) aborted.add(marker)
        throw error
      }
    }
    const timestamp = getClock ? getClock() : Date.now()
    const slowMs = slowDurations.get(marker)
    const scripted = toolCalls.get(marker)
    if (Array.isArray(scripted) && scripted.length > 0) {
      const step = scripted.shift()
      const msg = typeof step === 'function' ? step(timestamp) : step
      if (slowMs !== undefined && msg.durationMs === undefined) msg.durationMs = slowMs
      return msg
    }
    const answer = answers.get(marker)
    if (answer) {
      const msg = fauxAssistantMessage(answer, { timestamp })
      if (slowMs !== undefined) msg.durationMs = slowMs
      return msg
    }
    const verdict = reviewVerdicts.get(marker)
    if (verdict) {
      const msg = fauxAssistantMessage(
        `${marker} review complete\n\n\`\`\`json\n${JSON.stringify({ kind: 'manolo.review', verdict })}\n\`\`\``,
        { timestamp },
      )
      if (slowMs !== undefined) msg.durationMs = slowMs
      return msg
    }
    const msg = fauxAssistantMessage(`${marker} answer`, { timestamp })
    if (slowMs !== undefined) msg.durationMs = slowMs
    return msg
  }

  for (const method of ['stream', 'streamSimple']) {
    provider[method] = (model, transcript, options) => {
      faux.appendResponses([respond])
      return faux.provider[method](model, transcript, options)
    }
  }
  return { provider, calls, entered, aborted, gates, reviewVerdicts, answers }
}

async function openHarness(file, provider, { extraExtensions = [], now } = {}) {
  const models = createModels()
  models.setProvider(provider)
  const registry = createRegistry()
  registry.install(parentExtension)
  for (const ext of extraExtensions) registry.install(ext)
  const harness = await Harness.open(
    await openNodeSqliteStorage(file),
    { models, registry, ...(now !== undefined && { now }) },
    context,
  )
  harness.resume()
  return harness
}

async function newParent(harness, { init } = {}) {
  return harness.createConversation({
    ownership: { kind: 'ownerless' },
    agent: {
      model: PARENT_MODEL,
      instructions: PARENT_RULES,
      extensions: { add: [parentExtension] },
      tools: [parentTool],
      modelTools: [parentTool],
      compaction: { enabled: false },
    },
    ...(init ? { init } : {}),
  }, context)
}

async function submissionStatus(harness, submissionId) {
  const handle = await harness.submission(submissionId, context)
  if (!handle) throw new Error(`Submission ${submissionId} is unavailable`)
  return handle.status(context)
}

async function waitSubmission(harness, submissionId) {
  const handle = await harness.submission(submissionId, context)
  if (!handle) throw new Error(`Submission ${submissionId} is unavailable`)
  return handle.wait(context)
}

async function conversationCount(harness) {
  return harness.commit(tx => tx.scanConversations({}, 100), context).then(page => page.items.length)
}

// Create a branch at the exact entry that placed `originRequestId`. A queued input is not a usable origin: the call
// returns `queued` and creates no conversation, no fork and no execution document. The fork, its agent configuration and
// the association record are written in one commit, and that commit re-reads the same submission and entry, so a
// placement race cannot silently move the fork to a later entry.
async function createBranch(harness, parent, { originRequestId, key, label, branchTools = [], branchExtensions = [], maxTurns = 3 }) {
  const started = Date.now()
  const branchId = sha(['manolo.branch', parent.id, originRequestId, key])
  const existing = await harness.snapshot(TaskExecution, branchId, context)
  if (existing?.forkConversationId !== undefined) {
    return { status: 'existing', branchId, record: existing, conversation: await harness.conversation(existing.forkConversationId, context) }
  }
  const branchAgent = {
    model: BRANCH_MODEL,
    extensions: { remove: [parentExtension], ...(branchExtensions.length > 0 && { add: branchExtensions }) },
    tools: branchTools,
    modelTools: branchTools,
    instructions: BRANCH_RULES,
    maxTurns,
    compaction: { enabled: false },
  }
  const executionId = sha(['manolo.branch.execution', branchId])
  const created = await harness.commit(async tx => {
    const current = await tx.submissionByRequest(parent.id, originRequestId)
    if (!current) throw new Error('Originating submission is missing')
    if (current.type !== 'input') throw new Error('Originating submission is not input')
    if (current.status === 'queued' || current.entry === undefined) return { status: 'queued' }
    const originEntry = current.entry
    const doc = await tx.doc(TaskExecution, branchId, null)
    if (doc.forkConversationId !== undefined) return { status: 'existing', conversationId: doc.forkConversationId, originEntry }
    const fork = await tx.forkConversation(parent.id, originEntry, { ownership: { kind: 'ownerless' } })
    await configure(tx, fork.id, branchAgent)
    Object.assign(doc, {
      branchId,
      executionId,
      document: 'branch',
      label,
      origin: { conversationId: parent.id, turnRequestId: originRequestId, entryId: originEntry },
      forkEntryId: originEntry,
      forkConversationId: fork.id,
      authority: {
        blueprint: 'pilot-branch-probe',
        memoryScope: `branch:${branchId}`,
        tools: [],
        permissions: [],
        inheritedFromParent: false,
      },
      status: 'forked',
      createdAt: Date.now(),
    })
    return { status: 'created', conversationId: fork.id, originEntry }
  }, context)
  if (created.status === 'queued') return { status: 'queued', branchId }
  const conversation = await harness.conversation(created.conversationId, context)
  metrics.branchHandoffMs[label] = Date.now() - started
  return {
    status: created.status, branchId, executionId, conversation, originEntry: created.originEntry,
    record: await harness.snapshot(TaskExecution, branchId, context),
  }
}

async function submitBranch(harness, branch, { prompt, label }) {
  const started = Date.now()
  const requestId = `branch:${label}:${branch.branchId}`
  const submissionId = await harness.commit(async tx => {
    const record = await tx.doc(TaskExecution, branch.branchId, null)
    if (record.forkConversationId !== branch.conversation.id) throw new Error('Branch conversation mismatch')
    if (record.cancellation !== undefined) throw new Error('Branch is cancelled')
    record.submissionId ??= await branch.conversation.admit(tx, {
      type: 'input', content: prompt, requestId, whenBusy: 'reject',
    })
    record.status = 'running'
    return record.submissionId
  }, context)
  return { submissionId, requestId, started }
}

async function markBranch(harness, branchId, patch) {
  return harness.commit(async tx => {
    const record = await tx.doc(TaskExecution, branchId, null)
    if (record.branchId === undefined) throw new Error('Branch record is missing')
    Object.assign(record, patch)
    return { ...record }
  }, context)
}

// The caller's receipt for one branch handoff, read back from a fresh commit the way a caller would read it: the
// branch's own submission plus the association the fork committed. It is assembled from two independent durable reads -
// the execution document and the submission - so a receipt cannot be a promise the ledger did not keep. Reading it
// costs no model call, which is what makes it the acknowledgement rather than a turn.
async function readBranchReceipt(harness, { branchId, conversationId, requestId }) {
  return harness.commit(async tx => {
    const record = await tx.doc(TaskExecution, branchId, null)
    if (record.branchId === undefined) return { usable: false, reason: 'no_record' }
    const submission = await tx.submissionByRequest(conversationId, requestId)
    if (!submission) return { usable: false, reason: 'no_submission' }
    return {
      usable: record.forkConversationId === conversationId && record.submissionId === submission.id &&
        record.origin?.entryId === record.forkEntryId && submission.entry !== undefined,
      branchId,
      executionId: record.executionId,
      requestId,
      submissionId: submission.id,
      submissionStatus: submission.status,
      placedEntryId: submission.entry,
      originEntryId: record.origin?.entryId,
      originTurnRequestId: record.origin?.turnRequestId,
      forkConversationId: record.forkConversationId,
    }
  }, context)
}

// The pod's real Task ledger (`src/task-store.mjs`) on its own temporary SQLite file, opened with the #99 capacity
// option. This is the shared-admission side: filing, claiming, the waiting derivation, cancellation and the confirmed
// stop are the real policy, and a fork branch takes one of the same slots through the store's own branch reservations
// rather than a fabricated Task. The store's shape is reused unchanged, so a branch here is exactly what a worker would
// reserve - the pilot only supplies the branch execution and the Pi request identity.
function openCapacityLedger(dir, { maxRunningTasks, maxRunningTasksByProfile } = {}) {
  const db = new DatabaseSync(join(dir, 'tasks.sqlite'))
  const store = openTaskStore(db, { maxRunningTasks, ...(maxRunningTasksByProfile && { maxRunningTasksByProfile }) })
  const scope = 'pilot-private'
  const base = { owner: 'pilot:owner', agent: 'pilot:agent', scope, originTurnId: 'turn-capacity' }
  return {
    maxRunningTasks,
    file(title, key) {
      return store.create({ ...base, title, input: `${title} input`, key })
    },
    claim(now = Date.now()) {
      return store.claim(now)
    },
    view(id) {
      return store.get(scope, id)
    },
    // The policy's own reservation count: one slot per Task row with `slot_held=1` plus one per live branch reservation,
    // the two halves every capacity decision reads in the same immediate transaction.
    reserved() {
      return db.prepare(`SELECT (SELECT COUNT(*) FROM task_ledger WHERE slot_held=1) +
        (SELECT COUNT(*) FROM branch_reservations WHERE settled_at IS NULL) AS n`).get().n
    },
    reserveBranch({ branchExecutionId, requestId, profileId, now = Date.now() }) {
      return store.reserveBranch({ branchExecutionId, requestId, ...(profileId && { profileId }), now })
    },
    bindBranchSubmission({ branchExecutionId, requestId, submissionId, now = Date.now() }) {
      return store.bindBranchSubmission({ branchExecutionId, requestId, submissionId, now })
    },
    settleBranchReservation({ branchExecutionId, requestId, evidence, now = Date.now() }) {
      return store.settleBranchReservation({ branchExecutionId, requestId, ...(evidence !== undefined && { evidence }), now })
    },
    branchReservation(branchExecutionId) {
      return store.branchReservation(branchExecutionId)
    },
    pendingBranchReservations() {
      return store.pendingBranchReservations()
    },
    cancel(id, now) {
      return store.cancel(scope, id, now)
    },
    discharge(taskId, reason, now) {
      return store.dischargeAbort({ taskId, reason, now })
    },
    close() {
      db.close()
    },
  }
}

// A branch admission through the real reservation path: the slot is reserved under the branch's stable execution and the
// exact Pi request identity *before* the submit, and the exact submission is bound once Pi admits it. Only a *fresh*
// reservation submits. A duplicate is the row already on file - bound (its receipt) or pending (reconcile that exact
// request before binding) - and a settled one is never admitted, so neither can launch a second run. A refused
// reservation means the branch was never submitted at all.
async function submitReservedBranch(harness, ledger, branch, { prompt, label, profileId }) {
  const requestId = `branch:${label}:${branch.branchId}`
  const branchExecutionId = branch.executionId
  const reserved = ledger.reserveBranch({ branchExecutionId, requestId, ...(profileId && { profileId }) })
  if (!reserved.admitted || reserved.submit !== true) return { requestId, branchExecutionId, reserved }
  const run = await submitBranch(harness, branch, { prompt, label })
  if (run.requestId !== requestId) throw new Error('The submitted request identity moved after the reservation')
  const bound = ledger.bindBranchSubmission({ branchExecutionId, requestId, submissionId: run.submissionId })
  return { ...run, branchExecutionId, reserved, bound }
}

// Pi's own terminal submission evidence for one exact submission, or `undefined` while the submission is still placed.
function terminalEvidence(submissionId, status) {
  return status === 'done' || status === 'unanswered' ? { kind: 'submission', submissionId, status } : undefined
}

async function cancelBranch(harness, branchId, { beforeCommit } = {}) {
  if (beforeCommit) await beforeCommit()
  return harness.commit(async tx => {
    const record = await tx.doc(TaskExecution, branchId, null)
    if (record.branchId === undefined) throw new Error('Branch record is missing')
    record.cancellation ??= { at: Date.now(), reason: 'cancelled by owner' }
    record.status = 'cancelled'
    return { publicationRetained: record.publication !== undefined, publication: record.publication }
  }, context)
}

// The only publication path in this pilot. One operation key per (branch, outcome revision); a replay after a crash
// returns the entry the first call committed instead of appending another trace link. The host's access grant is written
// in the same commit as the entry, so a trace link can never exist without the grant that decides who may open it.
async function publishBranch(harness, { branchId, outcomeRevision, summary, reader = PILOT_READER, beforeCommit }) {
  if (beforeCommit) await beforeCommit()
  const key = sha(['manolo.branch.publication', branchId, String(outcomeRevision)])
  return harness.commit(async tx => {
    const record = await tx.doc(TaskExecution, branchId, null)
    if (record.branchId === undefined) throw new Error('Branch record is missing')
    if (record.publication?.key === key) {
      return { traceEntryId: record.publication.traceEntryId, conversationId: record.publication.traceConversationId, deduplicated: true }
    }
    if (record.publication !== undefined) throw new Error('Branch already published with another outcome revision')
    if (record.cancellation !== undefined) throw new Error('Branch is cancelled')
    const submission = await tx.submission(record.submissionId)
    if (submission?.type !== 'input' || submission.status !== 'done') throw new Error('Branch is not complete')
    const entry = await tx.appendEntry(BranchTrace, record.origin.conversationId, {
      data: {
        branchId,
        executionId: record.executionId,
        originTurnId: record.origin.turnRequestId,
        originEntryId: record.origin.entryId,
        traceConversationId: record.forkConversationId,
        outcomeRevision: String(outcomeRevision),
        summary,
      },
    })
    record.publication = {
      key,
      outcomeRevision: String(outcomeRevision),
      traceEntryId: entry.id,
      traceConversationId: record.forkConversationId,
      summary,
      publishedAt: Date.now(),
    }
    const access = await tx.doc(BranchTraceAccess, branchId, null)
    Object.assign(access, {
      branchId,
      originConversationId: record.origin.conversationId,
      reader,
      revision: 1,
      grantedAt: Date.now(),
    })
    record.status = 'published'
    return { traceEntryId: entry.id, conversationId: entry.conversationId, deduplicated: false }
  }, context)
}

// The process's own redactor, in the shape `redactSecrets()` builds one: every rendering below goes through it before a
// single character leaves the worker.
function pilotRedact(text) {
  const raw = String(text ?? '')
  const escaped = JSON.stringify(TRACE_SECRET).slice(1, -1)
  return raw.split(TRACE_SECRET).join('[redacted]').split(escaped).join('[redacted]')
}

// The branch page a renderer reads, exactly the way the Task detail reads one (`src/task-tools.mjs`): the newest committed
// entries in descending order, with Pi's own `next` cursor as the truncation flag. `conversationTranscript()` bounds that
// page again on every read, so a long branch is only ever partly visible and says so.
const TRACE_PAGE = 50

function tracePage(conversation) {
  return conversation.entries({ order: 'descending' }, TRACE_PAGE, undefined, context)
}

// A revocation is one host decision, durable in the same record the open path reads. It changes nothing about the branch,
// its trace entry or the origin Conversation: only who may open it.
async function revokeBranchTraceAccess(harness, branchId) {
  return harness.commit(async tx => {
    const access = await tx.doc(BranchTraceAccess, branchId, null)
    if (access.branchId === undefined) throw new Error('Trace access grant is missing')
    access.revokedAt ??= Date.now()
    access.revision = (access.revision ?? 1) + 1
    return { branchId, revokedAt: access.revokedAt, revision: access.revision }
  }, context)
}

// Resolve one host-recorded trace entry to the exact branch it names, from a Conversation the host has already authorized.
//
// Nothing the entry (or a link built from it) says is taken as authority. The origin is the handle's own ID, the reader is
// the host's, and every other identity is re-read from the durable association and required to agree with the entry *and*
// with Pi's own fork record: the allocation document, the publication, the fork point and the execution. A wrong
// Conversation, a copied entry, an entry naming something else, a branch with no committed outcome and a reader who is not
// the granted one are all refusals that return no identity and no text.
async function resolveBranchTrace(harness, origin, { entryId, reader }) {
  return harness.commit(async tx => {
    if (entryId === undefined || entryId === null) return { opened: false, reason: 'no_trace_entry' }
    const entry = await tx.entry(BranchTrace, entryId)
    // The entry has to be committed *in this authorized Conversation*. An ID alone is not a place.
    if (!entry || entry.conversationId !== origin.id) return { opened: false, reason: 'no_trace_entry' }
    const data = entry.data ?? {}
    if (typeof data.branchId !== 'string' || typeof data.executionId !== 'string') {
      return { opened: false, reason: 'no_association' }
    }
    const record = await tx.doc(TaskExecution, data.branchId, null)
    if (record.branchId === undefined) return { opened: false, reason: 'no_association' }
    const originEntry = record.origin?.entryId
    if (record.executionId !== data.executionId ||
      record.forkConversationId !== data.traceConversationId ||
      record.origin?.conversationId !== origin.id ||
      record.origin?.turnRequestId !== data.originTurnId ||
      originEntry !== data.originEntryId ||
      record.forkEntryId !== originEntry) return { opened: false, reason: 'association_mismatch' }
    // Pi's own fork record, not the document's claim: this branch really is a fork of this Conversation at this entry.
    const fork = await tx.conversation(record.forkConversationId)
    if (fork?.parent?.conversationId !== origin.id || fork.parent.at !== originEntry) {
      return { opened: false, reason: 'fork_mismatch' }
    }
    const publication = record.publication
    if (publication === undefined) return { opened: false, reason: 'uncommitted_outcome' }
    if (publication.traceEntryId !== entry.id ||
      publication.traceConversationId !== record.forkConversationId ||
      String(publication.outcomeRevision) !== String(data.outcomeRevision)) {
      return { opened: false, reason: 'publication_mismatch' }
    }
    const access = await tx.doc(BranchTraceAccess, record.branchId, null)
    if (typeof access.reader !== 'string' || access.reader.trim().length === 0 ||
      typeof reader !== 'string' || reader.trim().length === 0 ||
      access.branchId === undefined || access.revokedAt !== undefined ||
      access.originConversationId !== origin.id || access.reader !== reader) {
      return { opened: false, reason: 'access_denied' }
    }
    return {
      opened: true,
      branchId: record.branchId,
      executionId: record.executionId,
      forkConversationId: record.forkConversationId,
      forkParent: fork.parent,
      originEntryId: originEntry,
      turnRequestId: record.origin.turnRequestId,
      outcomeRevision: String(publication.outcomeRevision),
      summary: publication.summary,
    }
  }, context)
}

// Open the trace: resolve, render the branch through the real `src/tool-transcript.mjs` reader with the process's redactor,
// then re-read the authorization so a revocation committed while the render was in flight discards it. A refusal never
// reads the branch at all, so a wrong Conversation, a forged pointer or an ungranted reader cannot receive a single row.
async function openBranchTrace(harness, origin, { entryId, reader, redact = pilotRedact, beforeRender }) {
  const resolved = await resolveBranchTrace(harness, origin, { entryId, reader })
  if (!resolved.opened) return resolved
  if (beforeRender) await beforeRender()
  const conversation = await harness.conversation(resolved.forkConversationId, context)
  if (!conversation) return { opened: false, reason: 'fork_unavailable' }
  const rendered = conversationTranscript(await tracePage(conversation), redact)
  const confirmed = await resolveBranchTrace(harness, origin, { entryId, reader })
  if (!confirmed.opened) return { opened: false, reason: 'access_changed' }
  return { ...resolved, rendered }
}

// Qualified work is what an exception is about. Board, plan instance and step are the explicit work identity, and the
// originating place is the scope it is reported to. Two plan instances at the same origin with an identical structure
// and revision are still different work and must not collide in the dedupe scope.
function qualifyPlanWork({ board, planInstanceKey, stepKey, conversationId, originRequestId, originEntryId }) {
  return sha(['manolo.plan.work', board, planInstanceKey, stepKey, conversationId, originRequestId, originEntryId])
}

// The verdict is read from the branch's persisted settled answer entry, never from the prompt or a latest turn. Only a
// fenced `manolo.review` block with an allowlisted verdict counts; a missing, malformed or unknown verdict is unstated.
const REVIEW_BLOCK = /```json\s*([\s\S]*?)```/

function verdictOfReviewText(text) {
  const match = REVIEW_BLOCK.exec(text)
  if (!match) return REVIEW_VERDICT_UNSTATED
  let payload
  try {
    payload = JSON.parse(match[1])
  } catch {
    return REVIEW_VERDICT_UNSTATED
  }
  if (payload?.kind !== 'manolo.review' || typeof payload.verdict !== 'string') return REVIEW_VERDICT_UNSTATED
  return REVIEW_VERDICTS.includes(payload.verdict) ? payload.verdict : REVIEW_VERDICT_UNSTATED
}

async function settledReviewVerdict(conversation, answerEntryId) {
  const entries = await readTranscript(conversation)
  const answer = entries.find(entry => entry.id === answerEntryId)
  if (!answer) throw new Error(`Settled answer entry ${answerEntryId} is missing`)
  return verdictOfReviewText(entryText(answer))
}

function rejectionHolds(evaluation) {
  return evaluation.ok === false && evaluation.released === false &&
    evaluation.exception?.kind === 'scoped_outcome_exception'
}

// Route a rejected gate to its originating Conversation exactly once per (qualified work, outcome revision). The
// exception is a plain report: it carries no authority, cannot release the gate and starts no automatic replan.
async function deliverScopedException(harness, {
  board, planInstanceKey, conversationId, originRequestId, originEntryId, planDigest, stepKey, evaluation, outcomeRevision,
}) {
  if (evaluation?.ok !== false || evaluation.exception === null) return { status: 'no-exception' }
  const exception = evaluation.exception
  if (exception.kind !== 'scoped_outcome_exception') throw new Error('Not a scoped outcome exception')
  const qualifiedWork = qualifyPlanWork({
    board, planInstanceKey, stepKey, conversationId, originRequestId, originEntryId,
  })
  const revision = String(outcomeRevision)
  const dedupeKey = sha(['manolo.plan.exception', qualifiedWork, revision])
  const deliveryId = sha(['manolo.plan.exception.delivery', dedupeKey])
  return harness.commit(async tx => {
    const submission = await tx.submissionByRequest(conversationId, originRequestId)
    if (!submission) throw new Error('Originating submission is missing')
    if (submission.status === 'queued' || submission.entry !== originEntryId) {
      throw new Error('Originating entry is not the placed entry')
    }
    const record = await tx.doc(PlanExceptionDelivery, deliveryId, null)
    if (record.entryId !== undefined) {
      if (record.exceptionId !== exception.id) {
        throw new Error('Conflicting exception descriptor for the same work and revision')
      }
      record.deliveries = (record.deliveries ?? 1) + 1
      return {
        status: 'deduplicated', entryId: record.entryId, qualifiedWork, dedupeKey,
        outcomeRevision: revision, exceptionId: exception.id, deliveries: record.deliveries,
      }
    }
    const entry = await tx.appendEntry(PlanException, conversationId, {
      data: {
        deliveryId,
        dedupeKey,
        qualifiedWork,
        board,
        planInstanceKey,
        planDigest,
        planVersion: PLAN_VERSION,
        outcomeRevision: revision,
        origin: { conversationId, turnRequestId: originRequestId, entryId: originEntryId },
        exception: {
          id: exception.id,
          kind: exception.kind,
          stepKey: exception.stepKey,
          code: evaluation.code,
          blockingKeys: [...exception.blockingKeys],
          reasons: exception.reasons.map(reason => ({
            targetKey: reason.targetKey, condition: reason.condition, code: reason.code, observed: reason.observed,
          })),
          terminal: false,
          releaseIntegration: false,
          grantsMergeAuthority: false,
          grantsDeployAuthority: false,
        },
        authority: { merge: false, deploy: false },
        replan: { automaticReplans: 0, budget: AUTOMATIC_REPLAN_BUDGET, reportOnly: true },
        deliveredAt: Date.now(),
      },
    })
    Object.assign(record, {
      deliveryId,
      dedupeKey,
      qualifiedWork,
      board,
      planInstanceKey,
      planDigest,
      outcomeRevision: revision,
      conversationId,
      entryId: entry.id,
      exceptionId: exception.id,
      automaticReplans: 0,
      replanBudget: AUTOMATIC_REPLAN_BUDGET,
      deliveries: 1,
      deliveredAt: Date.now(),
    })
    return {
      status: 'created', entryId: entry.id, qualifiedWork, dedupeKey, outcomeRevision: revision,
      exceptionId: exception.id, deliveries: 1,
    }
  }, context)
}

async function readTranscript(conversation) {
  const transcript = new ConversationTranscript(
    (query, limit, ctx) => conversation.entries(query, limit, undefined, ctx),
    { pageSize: 100 },
  )
  const watch = await conversation.watch(context)
  let view = transcript.merge(watch.value)
  await watch.stop()
  while (view.items[0]?.kind === 'earlier') view = await transcript.loadEarlier(context)
  return view.items.filter(item => item.kind === 'entry').map(item => item.entry)
}

function entryText(entry) {
  const message = entry.model?.[0]
  if (!message) return ''
  if (typeof message.content === 'string') return message.content
  return (message.content ?? []).filter(block => block.type === 'text').map(block => block.text).join('')
}

async function traceCount(harness, parent) {
  const entries = await readTranscript(parent)
  return entries.filter(entry => entry.kind === BranchTrace.kind).length
}

async function committedEntries(conversation) {
  const page = await conversation.entries({}, 100, undefined, context)
  return page.items
}

async function planExceptionCount(_harness, conversation) {
  return (await committedEntries(conversation)).filter(entry => entry.kind === PlanException.kind).length
}

async function scratchDir(name) {
  const dir = await mkdtemp(join(tmpdir(), `manolo-fork-${name}-`))
  scratch.push(dir)
  return dir
}

function publicationGate() {
  const signal = deferred()
  const entered = deferred()
  return {
    beforeCommit: async () => { entered.resolve(); await signal.promise },
    entered: entered.promise,
    release: signal.resolve,
  }
}

async function concurrentScenario() {
  const dir = await scratchDir('concurrent')
  const provider = createProvider()
  const harness = await openHarness(join(dir, 'pi.sqlite'), provider.provider)
  try {
    const parent = await newParent(harness)
    const before = await conversationCount(harness)

    const slowGate = deferred()
    provider.gates.set('MAIN:SLOW', slowGate)
    const slow = await parent.submit({ type: 'input', content: 'MAIN:SLOW', requestId: 'turn-slow' }, context)
    await until(() => provider.entered.has('MAIN:SLOW'), 'the slow main run to start')
    const queued = await parent.submit({ type: 'input', content: 'MAIN:QUEUED', requestId: 'turn-queued' }, context)
    const queuedStatus = await submissionStatus(harness, queued.id)
    check('origin', 'input submitted behind a busy Conversation is queued', queuedStatus.status === 'queued', queuedStatus.status)

    const refused = await createBranch(harness, parent, { originRequestId: 'turn-queued', key: 'queued-probe', label: 'queued-probe' })
    check('origin', 'a queued originating input fails closed instead of forking at a latest entry', refused.status === 'queued', refused.status)
    check('origin', 'the refused branch created no execution document', await harness.snapshot(TaskExecution, refused.branchId, context) === undefined)
    check('origin', 'the refused branch created no conversation or fork', await conversationCount(harness) === before, `${before} -> ${await conversationCount(harness)}`)

    slowGate.resolve()
    await slow.wait(context)
    await queued.wait(context)
    const placed = await harness.commit(tx => tx.submissionByRequest(parent.id, 'turn-queued'), context)
    check('origin', 'the queued input becomes done with its own placed user entry', placed?.status === 'done' && placed.entry !== undefined, placed?.status)

    // A distinctive settled turn after the origin and before any fork. A branch forked at the latest entry instead of
    // the placed origin would inherit this turn and its answer; the exact fork must not.
    const later = await parent.submit({ type: 'input', content: 'MAIN:LATER', requestId: 'turn-later' }, context)
    const laterSettled = await later.wait(context)
    const parentBeforeFork = await readTranscript(parent)
    const originAt = parentBeforeFork.findIndex(entry => entry.id === placed.entry)
    const originPrefix = parentBeforeFork.slice(0, originAt + 1)
    const laterAt = parentBeforeFork.findIndex(entry => entry.id === laterSettled.entry)
    const laterAnswerAt = parentBeforeFork.findIndex(entry => entry.id === laterSettled.answer)
    check('origin', 'the parent settles a distinctive later turn after the origin and before any fork',
      laterSettled.status === 'done' && originAt >= 0 && laterAt > originAt && laterAnswerAt > originAt,
      `${laterSettled.status} origin ${originAt}, later ${laterAt}, answer ${laterAnswerAt}`)

    const branchA = await createBranch(harness, parent, { originRequestId: 'turn-queued', key: 'A', label: 'A' })
    const branchB = await createBranch(harness, parent, { originRequestId: 'turn-queued', key: 'B', label: 'B' })
    check('origin', 'two branches fork at the exact placed entry of the originating turn',
      branchA.status === 'created' && branchB.status === 'created' && branchA.originEntry === placed.entry && branchB.originEntry === placed.entry,
      `${branchA.status}/${branchB.status} entry ${placed.entry}`)
    check('association', 'each branch has its own conversation and execution identity',
      branchA.conversation.id !== branchB.conversation.id && branchA.executionId !== branchB.executionId,
      `${branchA.conversation.id} / ${branchB.conversation.id}`)
    const storedA = await harness.snapshot(TaskExecution, branchA.branchId, context)
    check('association', 'the durable record names originating turn, placed entry, fork and execution',
      storedA?.origin?.turnRequestId === 'turn-queued' && storedA?.origin?.entryId === placed.entry &&
      storedA?.forkConversationId === branchA.conversation.id && storedA?.executionId === branchA.executionId)

    const agentA = await harness.snapshot(AgentDoc, branchA.conversation.id, context)
    check('authority', 'the branch is configured with no inherited tools', Array.isArray(agentA?.tools) && agentA.tools.length === 0, JSON.stringify(agentA?.tools))
    check('authority', 'the parent extension is removed from the branch', agentA?.extensions?.remove?.includes(parentExtension.name) === true, JSON.stringify(agentA?.extensions))
    check('authority', 'the branch pins its own model and instructions', agentA?.model?.modelId === BRANCH_MODEL.modelId && agentA?.instructions === BRANCH_RULES)

    const gateA = deferred()
    const gateB = deferred()
    provider.gates.set('BRANCH:A', gateA)
    provider.gates.set('BRANCH:B', gateB)
    const runA = await submitBranch(harness, branchA, { prompt: 'BRANCH:A do the quick work', label: 'A' })
    const runB = await submitBranch(harness, branchB, { prompt: 'BRANCH:B do the quick work', label: 'B' })
    await until(() => provider.entered.has('BRANCH:A') && provider.entered.has('BRANCH:B'), 'both branches to start')

    const main = await parent.submit({ type: 'input', content: 'MAIN:AFTER', requestId: 'turn-after' }, context)
    const mainSettled = await main.wait(context)
    check('concurrency', 'a new main-line turn completes while both branches are still running', mainSettled.status === 'done', mainSettled.status)
    check('concurrency', 'both branches were independently placed and running', (await submissionStatus(harness, runA.submissionId)).status === 'placed' &&
      (await submissionStatus(harness, runB.submissionId)).status === 'placed')
    const parentCalls = provider.calls.filter(call => call.marker.startsWith('MAIN:'))
    const branchCalls = provider.calls.filter(call => call.marker.startsWith('BRANCH:'))
    check('authority', 'the parent request still carries its own tool and prompt', parentCalls.some(call => call.tools.includes(parentTool.name)) &&
      parentCalls.some(call => call.prompt.includes(PARENT_RULES)))
    check('authority', 'branch requests carry no parent tool, no parent rules and the branch model',
      branchCalls.length === 2 && branchCalls.every(call => call.tools.length === 0 && !call.prompt.includes('PARENT-RULES-MARKER') &&
        call.model === BRANCH_MODEL.modelId && call.prompt.includes(BRANCH_RULES)), JSON.stringify(branchCalls))

    await cancelBranch(harness, branchB.branchId)
    await branchB.conversation.abort(context)
    const settledB = await waitSubmission(harness, runB.submissionId)
    const recordB = await harness.snapshot(TaskExecution, branchB.branchId, context)
    check('isolation', 'cancelling one branch ends that branch', settledB.status === 'unanswered' && settledB.reason !== undefined, `${settledB.status}/${settledB.reason}`)
    check('isolation', 'the cancelled branch records cancellation', recordB?.cancellation !== undefined && recordB?.status === 'cancelled')
    check('isolation', 'the other branch is still running after the cancellation', (await submissionStatus(harness, runA.submissionId)).status === 'placed')

    gateA.resolve()
    const settledA = await waitSubmission(harness, runA.submissionId)
    metrics.branchWorkMs[runA.requestId] = Date.now() - runA.started
    check('isolation', 'the untouched branch still completes after the other one is cancelled', settledA.status === 'done', settledA.status)
    check('isolation', 'the main-line turn is still complete', (await submissionStatus(harness, main.id)).status === 'done')
    await markBranch(harness, branchA.branchId, { status: 'completed', answerEntryId: settledA.answer })
    await markBranch(harness, branchB.branchId, { status: 'cancelled' })

    const parentEntries = await readTranscript(parent)
    const transcriptA = await readTranscript(branchA.conversation)
    const transcriptB = await readTranscript(branchB.conversation)
    const parentIds = new Set(parentBeforeFork.map(entry => entry.id))
    const inheritedA = transcriptA.filter(entry => parentIds.has(entry.id))
    const inheritedIds = inheritedA.map(entry => entry.id)
    const expectedIds = originPrefix.map(entry => entry.id)
    check('transcript', 'the branch inherited exactly the parent prefix through the placed entry',
      JSON.stringify(inheritedIds) === JSON.stringify(expectedIds) && inheritedIds.at(-1) === placed.entry,
      `${JSON.stringify(inheritedIds)} expected ${JSON.stringify(expectedIds)}`)
    const laterTexts = parentBeforeFork.slice(originAt + 1).map(entryText).filter(text => text.length > 0)
    check('transcript', 'the later settled parent turn and answer are absent from the branch',
      laterTexts.length > 0 && !transcriptA.some(entry => laterTexts.some(text => entryText(entry).includes(text))),
      JSON.stringify(laterTexts))
    check('transcript', 'the parent still retains the later turn and its answer',
      parentEntries.some(entry => entryText(entry).includes('MAIN:LATER')) &&
      parentEntries.some(entry => entryText(entry).includes('MAIN:LATER answer')))
    check('transcript', 'branch A keeps its own work and not branch B work',
      transcriptA.some(entry => entryText(entry).includes('BRANCH:A')) && !transcriptA.some(entry => entryText(entry).includes('BRANCH:B')))
    check('transcript', 'branch B never received an answer', !transcriptB.some(entry => entryText(entry).includes('BRANCH:B answer')))
    check('transcript', 'the main transcript keeps the main turn and no branch content',
      parentEntries.some(entry => entryText(entry).includes('MAIN:AFTER')) && !parentEntries.some(entry => entryText(entry).includes('BRANCH:')))

    const callCountBefore = provider.calls.length
    const finalA = await harness.snapshot(TaskExecution, branchA.branchId, context)
    check('association', 'the completed branch record still names its exact origin and execution',
      finalA?.origin?.entryId === placed.entry && finalA?.executionId === branchA.executionId && finalA?.status === 'completed')
    check('routing', 'no extra classification or supervisory model call was made for a branch',
      provider.calls.length === callCountBefore, `${callCountBefore} -> ${provider.calls.length}`)
  } finally {
    await harness.close(context)
  }
}

async function restartAndPublicationScenario() {
  const dir = await scratchDir('restart')
  const file = join(dir, 'pi.sqlite')
  const firstProvider = createProvider()
  let harness = await openHarness(file, firstProvider.provider)
  let parent
  let branch
  let run
  try {
    parent = await newParent(harness)
    const origin = await parent.submit({ type: 'input', content: 'ROOT:RESTART', requestId: 'turn-restart' }, context)
    await origin.wait(context)
    branch = await createBranch(harness, parent, { originRequestId: 'turn-restart', key: 'restart', label: 'restart' })
    run = await submitBranch(harness, branch, { prompt: 'BRANCH:RESTART finish once', label: 'restart' })
    const settled = await waitSubmission(harness, run.submissionId)
    metrics.branchWorkMs[run.requestId] = Date.now() - run.started
    check('restart', 'the branch answer is durable before the host closes', settled.status === 'done')
  } finally {
    await harness.close(context)
  }

  const secondProvider = createProvider()
  harness = await openHarness(file, secondProvider.provider)
  try {
    const stored = await harness.snapshot(TaskExecution, branch.branchId, context)
    check('restart', 'the association survives a process restart',
      stored?.forkConversationId === branch.conversation.id && stored?.origin?.turnRequestId === 'turn-restart' &&
      stored?.origin?.entryId === branch.originEntry && stored?.executionId === branch.executionId)
    const reopenedParent = await harness.conversation(parent.id, context)
    const reopenedBranch = await harness.conversation(branch.conversation.id, context)
    const branchEntries = await readTranscript(reopenedBranch)
    check('restart', 'the branch transcript and answer survive the restart',
      branchEntries.some(entry => entryText(entry).includes('BRANCH:RESTART answer')))

    const [first, second] = await Promise.all([
      publishBranch(harness, { branchId: branch.branchId, outcomeRevision: 1, summary: 'quick branch finished' }),
      publishBranch(harness, { branchId: branch.branchId, outcomeRevision: 1, summary: 'quick branch finished' }),
    ])
    check('publication', 'two duplicate completions publish one trace link',
      first.traceEntryId === second.traceEntryId && (first.deduplicated === true || second.deduplicated === true),
      `${first.traceEntryId}/${second.traceEntryId} ${first.deduplicated}/${second.deduplicated}`)
    check('publication', 'the originating Conversation holds exactly one host-recorded trace entry',
      await traceCount(harness, reopenedParent) === 1)
    const entries = await readTranscript(reopenedParent)
    const trace = entries.find(entry => entry.kind === BranchTrace.kind)
    check('publication', 'the trace entry is a link to the branch and its originating turn',
      trace?.data?.traceConversationId === branch.conversation.id && trace?.data?.originEntryId === branch.originEntry &&
      trace?.data?.executionId === branch.executionId && trace?.data?.summary === 'quick branch finished', JSON.stringify(trace?.data))
    check('publication', 'the branch trace is readable from the Conversation transcript', trace !== undefined)
    const opened = await harness.conversation(trace.data.traceConversationId, context)
    check('publication', 'the trace link opens the separate branch transcript', opened !== undefined &&
      (await readTranscript(opened)).some(entry => entryText(entry).includes('BRANCH:RESTART answer')))
  } finally {
    await harness.close(context)
  }

  const thirdProvider = createProvider()
  harness = await openHarness(file, thirdProvider.provider)
  try {
    const replay = await publishBranch(harness, { branchId: branch.branchId, outcomeRevision: 1, summary: 'quick branch finished' })
    const reopenedParent = await harness.conversation(parent.id, context)
    check('publication', 'a replayed publication after another restart returns the first trace link',
      replay.deduplicated === true && await traceCount(harness, reopenedParent) === 1)
    check('publication', 'the replay adds no model or supervisory call', thirdProvider.calls.length === 0, thirdProvider.calls.length)
  } finally {
    await harness.close(context)
  }
}

async function quickBranch(harness, provider, parent, label) {
  const origin = await parent.submit({ type: 'input', content: `ROOT:${label}`, requestId: `turn-${label}` }, context)
  await origin.wait(context)
  const branch = await createBranch(harness, parent, { originRequestId: `turn-${label}`, key: label, label })
  const run = await submitBranch(harness, branch, { prompt: `BRANCH:${label} work`, label })
  const settled = await waitSubmission(harness, run.submissionId)
  metrics.branchWorkMs[run.requestId] = Date.now() - run.started
  if (settled.status !== 'done') throw new Error(`Quick branch ${label} did not finish`)
  return { parent, branch, run, settled }
}

async function cancellationRaceScenario() {
  const dir = await scratchDir('races')
  const provider = createProvider()
  const harness = await openHarness(join(dir, 'pi.sqlite'), provider.provider)
  try {
    // Cancellation commits while publication is waiting to commit: the branch is cancelled, no trace is written.
    const parentCancel = await newParent(harness)
    const cancelled = await quickBranch(harness, provider, parentCancel, 'CANCELWINS')
    const publishGate = publicationGate()
    const pendingPublish = publishBranch(harness, {
      branchId: cancelled.branch.branchId,
      outcomeRevision: 1,
      summary: 'cancelled before publication',
      beforeCommit: publishGate.beforeCommit,
    })
    await publishGate.entered
    const cancellation = await cancelBranch(harness, cancelled.branch.branchId)
    publishGate.release()
    let refused = false
    try {
      await pendingPublish
    } catch (error) {
      refused = /cancelled/i.test(String(error?.message ?? error))
    }
    const afterCancel = await harness.snapshot(TaskExecution, cancelled.branch.branchId, context)
    check('race', 'cancellation racing publication stops the pending publication', refused && cancellation.publicationRetained === false, String(refused))
    check('race', 'the cancelled race leaves no trace entry and no publication',
      afterCancel?.publication === undefined && await traceCount(harness, parentCancel) === 0)

    // Publication commits first; cancellation afterwards cannot undo the trace link or publish a second one.
    const parentPublish = await newParent(harness)
    const published = await quickBranch(harness, provider, parentPublish, 'PUBLISHWINS')
    const cancelGate = publicationGate()
    const pendingCancel = cancelBranch(harness, published.branch.branchId, { beforeCommit: cancelGate.beforeCommit })
    await cancelGate.entered
    const publication = await publishBranch(harness, {
      branchId: published.branch.branchId, outcomeRevision: 1, summary: 'published before cancellation',
    })
    cancelGate.release()
    const cancelResult = await pendingCancel
    const afterPublish = await harness.snapshot(TaskExecution, published.branch.branchId, context)
    check('race', 'a committed publication survives the cancellation that follows it',
      cancelResult.publicationRetained === true && afterPublish?.publication?.traceEntryId === publication.traceEntryId &&
      await traceCount(harness, parentPublish) === 1)
    const replay = await publishBranch(harness, {
      branchId: published.branch.branchId, outcomeRevision: 1, summary: 'published before cancellation',
    })
    check('race', 'cancellation after publication does not create a duplicate trace',
      replay.deduplicated === true && replay.traceEntryId === publication.traceEntryId && await traceCount(harness, parentPublish) === 1)
  } finally {
    await harness.close(context)
  }
}

// #102 second acceptance: a routine gate costs no inference, a rejected review routes exactly one scoped exception,
// the dedupe is durable and scoped by qualified work plus outcome revision, replanning is bounded at zero, and the
// exception grants no authority, cannot release the gate and carries no private branch history.
async function outcomeGateScenario() {
  const dir = await scratchDir('outcome-gate')
  const file = join(dir, 'pi.sqlite')
  const firstProvider = createProvider()
  let harness = await openHarness(file, firstProvider.provider)
  let routineParent
  let rejectParent
  let rejectBranch
  let rejectRun
  let originEntry
  let firstEvaluation
  let firstDelivery
  try {
    // Routine review: a real branch settles a structured `go` answer, and the real deterministic gate releases the
    // edge. No exception is written and the gate evaluation adds no model call.
    routineParent = await newParent(harness)
    const routineOrigin = await routineParent.submit({ type: 'input', content: 'ROOT:PLAN-ROUTINE', requestId: 'turn-plan-routine' }, context)
    await routineOrigin.wait(context)
    const routinePlaced = await harness.commit(tx => tx.submissionByRequest(routineParent.id, 'turn-plan-routine'), context)
    firstProvider.reviewVerdicts.set('BRANCH:REVIEW-GO', 'go')
    const goBranch = await createBranch(harness, routineParent, { originRequestId: 'turn-plan-routine', key: 'review-go', label: 'review-go' })
    const goRun = await submitBranch(harness, goBranch, { prompt: 'BRANCH:REVIEW-GO review the change', label: 'review-go' })
    const goSettled = await waitSubmission(harness, goRun.submissionId)
    const goVerdict = await settledReviewVerdict(goBranch.conversation, goSettled.answer)
    check('plan', 'a completed branch settles the structured review verdict read from its answer entry',
      goSettled.status === 'done' && goVerdict === 'go', `${goSettled.status}/${goVerdict}`)
    const beforeRoutineCalls = firstProvider.calls.length
    const routine = evaluateOutcomeConditions(ROUTINE_STEP, { 'review-1': { status: 'done', verdict: goVerdict } })
    const routineRefused = await deliverScopedException(harness, {
      board: 'board-a',
      planInstanceKey: 'plan-a',
      conversationId: routineParent.id,
      originRequestId: 'turn-plan-routine',
      originEntryId: routinePlaced.entry,
      planDigest: PLAN_DIGEST,
      stepKey: ROUTINE_STEP.key,
      evaluation: routine,
      outcomeRevision: 1,
    })
    check('plan', 'a routine successful review releases the plan edge with no exception',
      routine.ok === true && routine.released === true && routine.exception === null)
    check('plan', 'a routine successful plan edge adds zero model calls',
      firstProvider.calls.length === beforeRoutineCalls,
      `${beforeRoutineCalls} -> ${firstProvider.calls.length}`)
    check('plan', 'a routine gate emits no exception entry',
      routineRefused.status === 'no-exception' && await planExceptionCount(harness, routineParent) === 0,
      routineRefused.status)
    check('plan', 'replacing the settled answer with go falsifies the rejection check',
      rejectionHolds(routine) === false)
    const unknownVerdict = verdictOfReviewText('```json\n{"kind":"manolo.review","verdict":"looks-fine"}\n```')
    const unstatedGate = evaluateOutcomeConditions(ROUTINE_STEP, { 'review-1': { status: 'done', verdict: unknownVerdict } })
    check('plan', 'an unrecognized verdict becomes unstated and blocks the edge',
      unknownVerdict === REVIEW_VERDICT_UNSTATED && rejectionHolds(unstatedGate), unknownVerdict)

    // Rejected review: the no_go verdict is read from the branch's persisted settled answer entry, not a constant.
    rejectParent = await newParent(harness)
    const rejectOrigin = await rejectParent.submit({ type: 'input', content: 'ROOT:PLAN-REJECT', requestId: 'turn-plan-reject' }, context)
    await rejectOrigin.wait(context)
    const rejectPlaced = await harness.commit(tx => tx.submissionByRequest(rejectParent.id, 'turn-plan-reject'), context)
    originEntry = rejectPlaced.entry
    firstProvider.reviewVerdicts.set('BRANCH:REVIEW-NO-GO', 'no_go')
    rejectBranch = await createBranch(harness, rejectParent, { originRequestId: 'turn-plan-reject', key: 'review-no-go', label: 'review-no-go' })
    rejectRun = await submitBranch(harness, rejectBranch, { prompt: 'BRANCH:REVIEW-NO-GO review the change', label: 'review-no-go' })
    const rejectSettled = await waitSubmission(harness, rejectRun.submissionId)
    await markBranch(harness, rejectBranch.branchId, { status: 'completed', answerEntryId: rejectSettled.answer })
    const rejectVerdict = await settledReviewVerdict(rejectBranch.conversation, rejectSettled.answer)
    check('plan', 'the rejected review verdict comes from the persisted settled answer entry',
      rejectSettled.status === 'done' && rejectVerdict === 'no_go', `${rejectSettled.status}/${rejectVerdict}`)

    firstEvaluation = evaluateOutcomeConditions(ROUTINE_STEP, { 'review-1': { status: 'done', verdict: rejectVerdict } })
    check('plan', 'the no_go answer blocks the edge while the go answer releases it',
      rejectionHolds(routine) === false && rejectionHolds(firstEvaluation) === true, firstEvaluation.code)

    const beforeExceptionCalls = firstProvider.calls.length
    const beforeExceptionConversations = await conversationCount(harness)
    const deliver = (revision, evaluation = firstEvaluation, scope = { board: 'board-a', planInstanceKey: 'plan-a' }) =>
      deliverScopedException(harness, {
        board: scope.board,
        planInstanceKey: scope.planInstanceKey,
        conversationId: rejectParent.id,
        originRequestId: 'turn-plan-reject',
        originEntryId: originEntry,
        planDigest: PLAN_DIGEST,
        stepKey: ROUTINE_STEP.key,
        evaluation,
        outcomeRevision: revision,
      })
    const [deliveryOne, deliveryTwo] = await Promise.all([deliver(1), deliver(1)])
    firstDelivery = deliveryOne.status === 'created' ? deliveryOne : deliveryTwo
    check('exception', 'a rejected review routes exactly one exception to the originating Conversation',
      await planExceptionCount(harness, rejectParent) === 1 && firstDelivery.status === 'created')
    check('exception', 'duplicate delivery of the same work and revision commits one entry',
      deliveryOne.entryId === deliveryTwo.entryId &&
      [deliveryOne.status, deliveryTwo.status].includes('deduplicated'),
      `${deliveryOne.entryId}/${deliveryTwo.entryId} ${deliveryOne.status}/${deliveryTwo.status}`)

    const entries = await committedEntries(rejectParent)
    const exceptionEntry = entries.find(entry => entry.kind === PlanException.kind)
    check('exception', 'the exception is anchored to the exact originating placed entry',
      exceptionEntry?.data?.origin?.conversationId === rejectParent.id &&
      exceptionEntry?.data?.origin?.turnRequestId === 'turn-plan-reject' &&
      exceptionEntry?.data?.origin?.entryId === originEntry &&
      exceptionEntry?.data?.exception?.id === firstEvaluation.exception.id,
      JSON.stringify(exceptionEntry?.data?.origin))
    check('exception', 'the host exception entry carries no model message and no private review text',
      exceptionEntry?.model === undefined &&
      !JSON.stringify(exceptionEntry?.data).includes('review complete') &&
      !JSON.stringify(exceptionEntry?.data).includes('manolo.review') &&
      !JSON.stringify(exceptionEntry?.data).includes('REVIEW-NO-GO'))

    const conflicting = evaluateOutcomeConditions(ROUTINE_STEP, { 'review-1': { status: 'failed', verdict: 'no_go' } })
    let conflict
    try {
      await deliver(1, conflicting)
    } catch (error) {
      conflict = error
    }
    check('exception', 'a conflicting descriptor for the same work and revision is rejected',
      /Conflicting exception descriptor/.test(String(conflict?.message)) &&
      await planExceptionCount(harness, rejectParent) === 1,
      String(conflict?.message))

    const planTwo = await deliver(1, firstEvaluation, { board: 'board-a', planInstanceKey: 'plan-b' })
    const afterPlanTwo = await planExceptionCount(harness, rejectParent)
    const boardTwo = await deliver(1, firstEvaluation, { board: 'board-b', planInstanceKey: 'plan-a' })
    check('collision', 'two plan instances at the same conversation, turn and revision do not collide',
      planTwo.exceptionId === firstEvaluation.exception.id && planTwo.status === 'created' &&
      planTwo.entryId !== firstDelivery.entryId && planTwo.qualifiedWork !== firstDelivery.qualifiedWork &&
      afterPlanTwo === 2,
      `${firstDelivery.entryId}/${planTwo.entryId} count ${afterPlanTwo} work ${planTwo.qualifiedWork === firstDelivery.qualifiedWork}`)
    check('collision', 'the same plan instance on another board is distinct work',
      boardTwo.status === 'created' && boardTwo.entryId !== firstDelivery.entryId &&
      boardTwo.entryId !== planTwo.entryId && await planExceptionCount(harness, rejectParent) === 3)

    const reread = evaluateOutcomeConditions(ROUTINE_STEP, { 'review-1': { status: 'done', verdict: 'no_go' } })
    check('boundary', 'the exception does not override the gate or release the edge',
      reread.ok === false && reread.released === false && reread.exception.id === firstEvaluation.exception.id &&
      exceptionEntry?.data?.exception?.releaseIntegration === false)
    check('boundary', 'the exception grants no merge or deploy authority',
      exceptionEntry?.data?.authority?.merge === false && exceptionEntry?.data?.authority?.deploy === false &&
      exceptionEntry?.data?.exception?.grantsMergeAuthority === false &&
      exceptionEntry?.data?.exception?.grantsDeployAuthority === false)
    check('boundary', 'the exception is report-only with an explicit zero automatic replan budget',
      exceptionEntry?.data?.replan?.reportOnly === true &&
      exceptionEntry?.data?.replan?.automaticReplans === 0 &&
      exceptionEntry?.data?.replan?.budget === AUTOMATIC_REPLAN_BUDGET && AUTOMATIC_REPLAN_BUDGET === 0)
    check('boundary', 'the exception path starts no branch, plan or model call',
      firstProvider.calls.length === beforeExceptionCalls &&
      await conversationCount(harness) === beforeExceptionConversations &&
      (await submissionStatus(harness, rejectRun.submissionId)).status === 'done',
      `${beforeExceptionCalls} -> ${firstProvider.calls.length}`)
  } finally {
    await harness.close(context)
  }

  // Restart: the dedupe record is durable, a revision change is a new exception, and a replayed delivery cannot bring
  // a conflicting descriptor back through the same work and revision.
  const secondProvider = createProvider()
  harness = await openHarness(file, secondProvider.provider)
  try {
    const reopenedRejectParent = await harness.conversation(rejectParent.id, context)
    const reopenDeliver = (revision, evaluation = firstEvaluation, scope = { board: 'board-a', planInstanceKey: 'plan-a' }) =>
      deliverScopedException(harness, {
        board: scope.board,
        planInstanceKey: scope.planInstanceKey,
        conversationId: rejectParent.id,
        originRequestId: 'turn-plan-reject',
        originEntryId: originEntry,
        planDigest: PLAN_DIGEST,
        stepKey: ROUTINE_STEP.key,
        evaluation,
        outcomeRevision: revision,
      })
    const replay = await reopenDeliver(1)
    check('restart', 'a replayed delivery after restart returns the committed exception entry',
      replay.status === 'deduplicated' && replay.entryId === firstDelivery.entryId &&
      await planExceptionCount(harness, reopenedRejectParent) === 3)
    check('restart', 'the restarted replay adds no model call', secondProvider.calls.length === 0, secondProvider.calls.length)

    const conflictAfterRestart = await reopenDeliver(1, evaluateOutcomeConditions(ROUTINE_STEP, {
      'review-1': { status: 'failed', verdict: 'no_go' },
    })).then(() => undefined, error => error)
    check('restart', 'a restarted replay with a conflicting descriptor is rejected',
      /Conflicting exception descriptor/.test(String(conflictAfterRestart?.message)) &&
      await planExceptionCount(harness, reopenedRejectParent) === 3)

    const revisionTwo = await reopenDeliver(2)
    check('exception', 'a new outcome revision for the same work is a second, distinct exception',
      revisionTwo.status === 'created' && revisionTwo.entryId !== firstDelivery.entryId &&
      await planExceptionCount(harness, reopenedRejectParent) === 4)
    const replayOne = await reopenDeliver(1)
    check('exception', 'the earlier revision still deduplicates after a later revision exists',
      replayOne.status === 'deduplicated' && replayOne.entryId === firstDelivery.entryId &&
      await planExceptionCount(harness, reopenedRejectParent) === 4)
  } finally {
    await harness.close(context)
  }
}

// #102 third acceptance, first half: the handoff from a branch request to a durable, usable receipt is timed
// separately from the branch's work. The branch's model call is held open, so the caller's receipt is observed while the
// work is still blocked, and every model call the handoff path made before that acknowledgement is counted.
async function handoffReceiptScenario() {
  const dir = await scratchDir('handoff')
  const file = join(dir, 'pi.sqlite')
  const provider = createProvider()
  let harness = await openHarness(file, provider.provider)
  let branch
  let run
  let receipt
  try {
    const parent = await newParent(harness)
    const origin = await parent.submit({ type: 'input', content: 'ROOT:HANDOFF', requestId: 'turn-handoff' }, context)
    await origin.wait(context)

    // The branch's own work is blocked on this gate for the whole handoff, so a receipt returned early cannot be hiding a
    // completed turn. Check the actual submission before releasing the provider.
    const workGate = deferred()
    provider.gates.set('BRANCH:HANDOFF', workGate)

    const callsBeforeRequest = provider.calls.length
    const requestAt = Date.now()
    branch = await createBranch(harness, parent, { originRequestId: 'turn-handoff', key: 'handoff', label: 'handoff' })
    run = await submitBranch(harness, branch, { prompt: 'BRANCH:HANDOFF do the bounded quick work', label: 'handoff' })
    receipt = await readBranchReceipt(harness, {
      branchId: branch.branchId, conversationId: branch.conversation.id, requestId: run.requestId,
    })
    const receiptAt = Date.now()
    metrics.handoffReceiptMs.handoff = receiptAt - requestAt
    // Sampled at the acknowledgement itself, before anything else can run: the receipt is what the caller was given, so
    // this is the call count that acknowledgement can be charged with.
    const callsAtReceipt = provider.calls.length
    const callsAddedBeforeReceipt = provider.calls.slice(callsBeforeRequest)

    // The work is provably still live: its model call has entered the provider, the gate it waits on is still held and
    // the submission is still `placed`. A second fresh read is bracketed only now, once the work call is already entered
    // and gated, so no concurrent call can be mistaken for one the read made.
    await until(() => provider.entered.has('BRANCH:HANDOFF'), 'the branch work to start')
    const placedWhileGated = await submissionStatus(harness, run.submissionId)
    const callsBeforeSecondRead = provider.calls.length
    const reread = await readBranchReceipt(harness, {
      branchId: branch.branchId, conversationId: branch.conversation.id, requestId: run.requestId,
    })
    const callsAfterSecondRead = provider.calls.length

    check('handoff', 'the caller holds a usable receipt while the branch work is still blocked',
      receipt.usable === true && receipt.submissionStatus === 'placed' && receipt.placedEntryId !== undefined &&
      placedWhileGated.status === 'placed',
      `${receipt.submissionStatus} placed entry ${receipt.placedEntryId}, work still ${placedWhileGated.status}`)
    check('handoff', 'the receipt agrees with the durable branch association',
      receipt.submissionId === run.submissionId && receipt.requestId === run.requestId &&
      receipt.executionId === branch.executionId && receipt.originEntryId === branch.originEntry &&
      receipt.forkConversationId === branch.conversation.id && receipt.originTurnRequestId === 'turn-handoff',
      `${receipt.requestId} -> ${receipt.submissionId}`)
    check('handoff', 'acknowledging the handoff added no classification call: the only new call is the branch work itself',
      callsAddedBeforeReceipt.length <= 1 && callsAddedBeforeReceipt.every(call => call.marker === 'BRANCH:HANDOFF'),
      `${callsBeforeRequest} -> ${callsAtReceipt} ${JSON.stringify(callsAddedBeforeReceipt.map(call => call.marker))}`)
    check('handoff', 'a second fresh read while the work is still gated returns the identical receipt and adds no model call',
      JSON.stringify(reread) === JSON.stringify(receipt) && callsAfterSecondRead === callsBeforeSecondRead,
      `${callsBeforeSecondRead} -> ${callsAfterSecondRead}, identical ${JSON.stringify(reread) === JSON.stringify(receipt)}`)

    workGate.resolve()
    const settled = await waitSubmission(harness, run.submissionId)
    const settledAt = Date.now()
    metrics.branchWorkMs[run.requestId] = settledAt - run.started
    const workCalls = provider.calls.filter(call => call.marker === 'BRANCH:HANDOFF')
    // The ordering is causal, not a comparison of two durations that start at different points: the receipt was read
    // while the submission was `placed` and the work was gated, and settlement exists only after the gate was released.
    check('handoff', 'the receipt was obtained while the work was gated, and settlement followed only after release',
      receipt.submissionStatus === 'placed' && placedWhileGated.status === 'placed' && settled.status === 'done',
      `receipt ${metrics.handoffReceiptMs.handoff} ms at ${placedWhileGated.status}/gated, ` +
      `work ${metrics.branchWorkMs[run.requestId]} ms to ${settled.status}`)
    check('handoff', 'the branch work itself is one model call and the handoff added none',
      settled.status === 'done' && workCalls.length === 1 && provider.calls.length === callsBeforeRequest + 1,
      `${workCalls.length} work calls, ${provider.calls.length - callsBeforeRequest} added`)
  } finally {
    await harness.close(context)
  }

  // Restart: the receipt a caller was handed still resolves to the same work, with no model call.
  const secondProvider = createProvider()
  harness = await openHarness(file, secondProvider.provider)
  try {
    const reopened = await readBranchReceipt(harness, {
      branchId: branch.branchId, conversationId: branch.conversation.id, requestId: run.requestId,
    })
    check('handoff', 'the receipt re-reads identically after a restart',
      reopened.usable === true && reopened.submissionId === receipt.submissionId &&
      reopened.placedEntryId === receipt.placedEntryId && reopened.executionId === receipt.executionId &&
      reopened.originEntryId === receipt.originEntryId && reopened.submissionStatus === 'done',
      `${reopened.submissionStatus} ${reopened.submissionId}`)
    check('handoff', 'the restarted receipt read makes no model call', secondProvider.calls.length === 0, secondProvider.calls.length)
  } finally {
    await harness.close(context)
  }
}

// #102 fourth acceptance: open the resulting trace from the Conversation, through the real transcript reader, and prove
// what cannot be opened. The trace entry is a pointer the host wrote, not a credential and not a place. The branch is
// resolved from the durable association and Pi's own fork record, rendered by the real `conversationTranscript()` with the
// process's redactor, and re-authorized after the read, so a revocation committed mid-read discards the render. A wrong
// Conversation, a copied or forged pointer, an uncommitted outcome, a changed grant and the inherited private prefix each
// end in a refusal that carries no identity and no row. No route, Task, Board projection or link-supplied identity is
// invented here.
async function traceNavigationScenario() {
  const dir = await scratchDir('trace')
  const file = join(dir, 'pi.sqlite')
  const provider = createProvider()
  let harness = await openHarness(file, provider.provider)
  let parent
  let traceEntry
  let accessTraceId
  let branch
  let accessBranch
  let unpublished
  let beforeRestart
  try {
    parent = await newParent(harness)
    const origin = await parent.submit({ type: 'input', content: 'ROOT:TRACE', requestId: 'turn-trace' }, context)
    await origin.wait(context)
    const placed = await harness.commit(tx => tx.submissionByRequest(parent.id, 'turn-trace'), context)
    // A private parent turn settled after the fork point: inherited by nothing, published by nothing, absent from every
    // entry the trace path returns and from every row it renders.
    const later = await parent.submit({ type: 'input', content: 'MAIN:PRIVATE-AFTER', requestId: 'turn-trace-later' }, context)
    await later.wait(context)

    provider.answers.set('BRANCH:TRACE', `${TRACE_SECRET} BRANCH:TRACE branch body ${'y'.repeat(20_000)}`)
    provider.answers.set('BRANCH:TRACE-ACCESS', 'BRANCH:TRACE-ACCESS answer')
    provider.answers.set('BRANCH:TRACE-UNPUBLISHED', 'BRANCH:TRACE-UNPUBLISHED answer')

    branch = await createBranch(harness, parent, { originRequestId: 'turn-trace', key: 'trace', label: 'trace' })
    const run = await submitBranch(harness, branch, { prompt: 'BRANCH:TRACE finish the quick work', label: 'trace' })
    const settled = await waitSubmission(harness, run.submissionId)
    await markBranch(harness, branch.branchId, { status: 'completed', answerEntryId: settled.answer })
    check('trace', 'the branch settles one long answer that contains a worker-style secret',
      settled.status === 'done' &&
      (await readTranscript(branch.conversation)).some(entry => entryText(entry).includes(TRACE_SECRET)))

    accessBranch = await createBranch(harness, parent, { originRequestId: 'turn-trace', key: 'trace-access', label: 'trace-access' })
    const accessRun = await submitBranch(harness, accessBranch, { prompt: 'BRANCH:TRACE-ACCESS bounded work', label: 'trace-access' })
    const accessSettled = await waitSubmission(harness, accessRun.submissionId)
    await markBranch(harness, accessBranch.branchId, { status: 'completed', answerEntryId: accessSettled.answer })

    // A branch whose work is settled and marked complete but whose outcome was never committed. No publication exists, so
    // the pointer the checks below forge for it has nothing to bind to.
    unpublished = await createBranch(harness, parent, { originRequestId: 'turn-trace', key: 'trace-unpublished', label: 'trace-unpublished' })
    const unpublishedRun = await submitBranch(harness, unpublished, { prompt: 'BRANCH:TRACE-UNPUBLISHED bounded work', label: 'trace-unpublished' })
    const unpublishedSettled = await waitSubmission(harness, unpublishedRun.submissionId)
    await markBranch(harness, unpublished.branchId, { status: 'completed', answerEntryId: unpublishedSettled.answer })

    const publication = await publishBranch(harness, { branchId: branch.branchId, outcomeRevision: 1, summary: 'quick trace branch finished' })
    traceEntry = (await committedEntries(parent)).find(entry => entry.id === publication.traceEntryId)
    check('trace', 'the origin holds one host-recorded pointer, with no model message',
      traceEntry?.kind === BranchTrace.kind && traceEntry?.model === undefined && await traceCount(harness, parent) === 1)
    check('trace', 'the pointer carries no branch body, no secret and no reader identity',
      !JSON.stringify(traceEntry.data).includes(TRACE_SECRET) &&
      !JSON.stringify(traceEntry.data).includes('branch body') &&
      !JSON.stringify(traceEntry.data).includes('MAIN:PRIVATE-AFTER') &&
      traceEntry.data.reader === undefined && traceEntry.data.access === undefined)
    // Nothing the publication committed into the origin carries the branch's own text either: the private history stays in
    // the branch and the origin gets a pointer.
    check('trace', 'publishing left no branch text in the originating Conversation',
      (await committedEntries(parent)).every(entry => !entryText(entry).includes(TRACE_SECRET) &&
        !entryText(entry).includes('branch body')))

    const conversationsBeforeOpen = await conversationCount(harness)
    const callsBeforeOpen = provider.calls.length
    const opened = await openBranchTrace(harness, parent, { entryId: traceEntry.id, reader: PILOT_READER })
    check('trace', 'the authorized origin resolves its pointer to the exact branch, turn, placed entry and execution',
      opened.opened === true && opened.branchId === branch.branchId && opened.executionId === branch.executionId &&
      opened.forkConversationId === branch.conversation.id && opened.originEntryId === placed.entry &&
      opened.forkParent?.conversationId === parent.id && opened.forkParent?.at === placed.entry &&
      opened.turnRequestId === 'turn-trace' && opened.outcomeRevision === '1' &&
      opened.summary === 'quick trace branch finished',
      JSON.stringify({ ...opened, rendered: undefined }))
    check('trace', 'the branch result is rendered as transcript rows, not as raw entry text or a history dump',
      opened.rendered.entries.length > 0 &&
      opened.rendered.entries.every(row => typeof row.role === 'string' && typeof row.text === 'string' && row.entryId !== undefined) &&
      opened.rendered.entries.some(row => row.role === 'assistant'))
    // The open path is the pod's own projection, not a second renderer: the same page read directly gives the same bytes.
    check('trace', 'the delivered result is exactly the real conversationTranscript() projection of the branch page',
      JSON.stringify(conversationTranscript(await tracePage(branch.conversation), pilotRedact)) ===
      JSON.stringify(opened.rendered), `${opened.rendered.entries.length} rows`)
    const renderedText = opened.rendered.entries.map(row => row.text).join('\n')
    check('trace', 'the rendered result is redacted while the stored entry still holds the secret',
      renderedText.includes('[redacted]') && !renderedText.includes(TRACE_SECRET))
    const longRow = opened.rendered.entries.find(row => row.role === 'assistant' && row.text.includes('[redacted]'))
    check('storage', 'the reader bounds one row instead of publishing the whole branch answer',
      longRow !== undefined && longRow.text.length === 16_001 && longRow.text.endsWith('…'),
      `${longRow?.text.length} chars`)
    check('trace', 'opening the trace invents no Conversation and makes no model call',
      await conversationCount(harness) === conversationsBeforeOpen && provider.calls.length === callsBeforeOpen,
      `${conversationsBeforeOpen} -> ${await conversationCount(harness)}, ${callsBeforeOpen} -> ${provider.calls.length}`)

    // The inherited prefix is the origin's own history, so the render may only re-show entries the authorized origin
    // already holds up to the placed entry - never the later private turn, and never the pointer itself.
    const originEntries = await readTranscript(parent)
    const originAt = originEntries.findIndex(entry => entry.id === placed.entry)
    const allowed = new Set(originEntries.slice(0, originAt + 1).map(entry => entry.id))
    const originIds = new Set(originEntries.map(entry => entry.id))
    const renderedIds = opened.rendered.entries.map(row => row.entryId)
    const inheritedRendered = renderedIds.filter(id => originIds.has(id))
    check('leak', 'the inherited prefix renders exactly the origin entries through the placed entry and nothing later',
      inheritedRendered.length > 0 && inheritedRendered.every(id => allowed.has(id)) &&
      !renderedIds.includes(traceEntry.id) && !renderedText.includes('MAIN:PRIVATE-AFTER'),
      JSON.stringify(inheritedRendered))

    // A wrong Conversation: the same entry ID resolved against another authorized origin. The entry is not committed
    // there, so the refusal carries no branch identity and no summary.
    const otherParent = await newParent(harness)
    const wrongOrigin = await openBranchTrace(harness, otherParent, { entryId: traceEntry.id, reader: PILOT_READER })
    check('leak', 'a different Conversation cannot open the pointer, and learns no branch identity',
      wrongOrigin.opened === false && wrongOrigin.reason === 'no_trace_entry' && wrongOrigin.rendered === undefined &&
      !JSON.stringify(wrongOrigin).includes(branch.conversation.id) &&
      !JSON.stringify(wrongOrigin).includes('quick trace branch finished'),
      JSON.stringify(wrongOrigin))

    const claim = (conversationId, data) =>
      harness.commit(tx => tx.appendEntry(BranchTrace, conversationId, { data }), context)
    // A copied pointer: the same data appended to another Conversation, and again inside the right Conversation.
    const copiedEntry = await claim(otherParent.id, traceEntry.data)
    const copied = await openBranchTrace(harness, otherParent, { entryId: copiedEntry.id, reader: PILOT_READER })
    const duplicatedEntry = await claim(parent.id, traceEntry.data)
    const duplicated = await openBranchTrace(harness, parent, { entryId: duplicatedEntry.id, reader: PILOT_READER })
    check('leak', 'a copied pointer opens nothing, in another Conversation or beside the real one',
      copied.opened === false && copied.reason === 'association_mismatch' && copied.rendered === undefined &&
      duplicated.opened === false && duplicated.reason === 'publication_mismatch' && duplicated.rendered === undefined,
      `${copied.reason}/${duplicated.reason}`)

    // A forged pointer: right conversation and right branch name, wrong execution, wrong fork, or no association at all.
    const forgedExecution = await claim(parent.id, { ...traceEntry.data, executionId: 'sha-forged' })
    const forgedFork = await claim(parent.id, { ...traceEntry.data, traceConversationId: otherParent.id })
    const forgedAbsent = await claim(parent.id, { ...traceEntry.data, branchId: 'branch-that-does-not-exist' })
    const forged = await Promise.all([forgedExecution, forgedFork, forgedAbsent].map(entry =>
      openBranchTrace(harness, parent, { entryId: entry.id, reader: PILOT_READER })))
    check('leak', 'a forged pointer opens nothing: execution, fork and association are each re-read',
      forged.every(result => result.opened === false && result.rendered === undefined) &&
      forged[0].reason === 'association_mismatch' && forged[1].reason === 'association_mismatch' &&
      forged[2].reason === 'no_association',
      forged.map(result => result.reason).join('/'))

    // An uncommitted outcome: a pointer whose identities are exactly right, for a branch that never published.
    const unpublishedClaim = await claim(parent.id, {
      branchId: unpublished.branchId,
      executionId: unpublished.executionId,
      originTurnId: 'turn-trace',
      originEntryId: unpublished.originEntry,
      traceConversationId: unpublished.conversation.id,
      outcomeRevision: '1',
      summary: 'never committed',
    })
    const uncommitted = await openBranchTrace(harness, parent, { entryId: unpublishedClaim.id, reader: PILOT_READER })
    check('leak', 'a pointer to a completed branch with no committed outcome opens nothing',
      uncommitted.opened === false && uncommitted.reason === 'uncommitted_outcome' && uncommitted.rendered === undefined,
      JSON.stringify(uncommitted))

    // A changed grant: the reader is the host's, never the entry's, and revocation is re-read on open.
    const stranger = await openBranchTrace(harness, parent, { entryId: traceEntry.id, reader: OTHER_READER })
    check('leak', 'another reader at the same authorized origin and pointer is refused and sees no branch identity',
      stranger.opened === false && stranger.reason === 'access_denied' && stranger.rendered === undefined &&
      !JSON.stringify(stranger).includes(branch.conversation.id), JSON.stringify(stranger))
    check('leak', 'identifiers supplied by a caller are ignored: only the durable association and the grant decide',
      (await openBranchTrace(harness, parent, {
        entryId: traceEntry.id, reader: PILOT_READER, branchId: 'sha-forged', executionId: 'sha-forged',
        forkConversationId: otherParent.id,
      })).branchId === branch.branchId)

    // Storage: the reader's own bound, demonstrated once the branch grows past it.
    await harness.commit(async tx => {
      for (let index = 0; index < 130; index += 1) {
        await tx.appendEntry(UserEntry, branch.conversation.id, { model: [{ role: 'user', content: `HOST:FILLER ${index}` }] })
      }
    }, context)
    const bounded = await openBranchTrace(harness, parent, { entryId: traceEntry.id, reader: PILOT_READER })
    check('storage', 'a long branch renders only the page a renderer reads, says it was truncated, and loses the older work',
      bounded.opened === true && bounded.rendered.truncated === true &&
      bounded.rendered.entries.length === TRACE_PAGE &&
      bounded.rendered.entries.at(-1).text === 'HOST:FILLER 129' &&
      !bounded.rendered.entries.some(row => row.text.includes('[redacted]')),
      `${bounded.rendered?.entries?.length} rows, truncated ${bounded.rendered?.truncated}, ` +
      `newest ${bounded.rendered?.entries.at(-1)?.text}`)
    beforeRestart = { ...bounded, rendered: bounded.rendered }

    // The access probe: a granted branch, then the same branch after the host revokes the grant.
    const accessPublication = await publishBranch(harness, {
      branchId: accessBranch.branchId, outcomeRevision: 1, summary: 'access probe finished',
    })
    accessTraceId = accessPublication.traceEntryId
    const accessOpened = await openBranchTrace(harness, parent, { entryId: accessTraceId, reader: PILOT_READER })
    const accessStranger = await openBranchTrace(harness, parent, { entryId: accessTraceId, reader: OTHER_READER })
    check('leak', 'one branch is open to its granted reader and closed to another, from the same origin',
      accessOpened.opened === true && accessStranger.opened === false && accessStranger.reason === 'access_denied')

    const revocationGate = publicationGate()
    const midOpen = openBranchTrace(harness, parent, {
      entryId: accessTraceId, reader: PILOT_READER, beforeRender: revocationGate.beforeCommit,
    })
    await revocationGate.entered
    const revocation = await revokeBranchTraceAccess(harness, accessBranch.branchId)
    revocationGate.release()
    const afterRevocation = await midOpen
    check('leak', 'a revocation committed while the read is in flight discards the render',
      revocation.revision === 2 && afterRevocation.opened === false && afterRevocation.reason === 'access_changed' &&
      afterRevocation.rendered === undefined, JSON.stringify(afterRevocation))
    const revokedAgain = await openBranchTrace(harness, parent, { entryId: accessTraceId, reader: PILOT_READER })
    check('leak', 'after revocation the granted reader is refused on every later open',
      revokedAgain.opened === false && revokedAgain.reason === 'access_denied' && revokedAgain.rendered === undefined)
    check('leak', 'the revoked branch and its trace entry still exist untouched: only the grant changed',
      await harness.snapshot(TaskExecution, accessBranch.branchId, context).then(record => record?.status === 'published') &&
      (await committedEntries(parent)).some(entry => entry.id === accessTraceId))
  } finally {
    await harness.close(context)
  }

  const secondProvider = createProvider()
  harness = await openHarness(file, secondProvider.provider)
  try {
    const reopenedParent = await harness.conversation(parent.id, context)
    const reopened = await openBranchTrace(harness, reopenedParent, { entryId: traceEntry.id, reader: PILOT_READER })
    check('restart', 'the pointer re-resolves to the same turn, entry, fork, execution and rendered result after a restart',
      reopened.opened === true && reopened.branchId === beforeRestart.branchId &&
      reopened.executionId === beforeRestart.executionId &&
      reopened.forkConversationId === beforeRestart.forkConversationId &&
      reopened.originEntryId === beforeRestart.originEntryId &&
      reopened.outcomeRevision === beforeRestart.outcomeRevision && reopened.summary === beforeRestart.summary &&
      JSON.stringify(reopened.rendered) === JSON.stringify(beforeRestart.rendered),
      `${reopened.branchId} rows ${reopened.rendered?.entries?.length}`)
    check('restart', 're-opening the trace after a restart makes no model call',
      secondProvider.calls.length === 0, secondProvider.calls.length)
    const revokedAfterRestart = await openBranchTrace(harness, reopenedParent, { entryId: accessTraceId, reader: PILOT_READER })
    check('restart', 'the revocation is durable: the revoked pointer stays closed after the restart',
      revokedAfterRestart.opened === false && revokedAfterRestart.reason === 'access_denied')
  } finally {
    await harness.close(context)
  }
}

// #102 third acceptance, second half: branches obey #99. The ledger is the real `openTaskStore` with one slot, and a fork
// branch now takes one of those slots through the store's own durable reservation - before the submit, under the branch's
// stable execution and the exact Pi request identity - so the full worker refuses the branch without inventing a Task, and
// the branch holds the slot against the next Task claim. The interactive main-line turn still runs, because interactive
// turns never queue behind this bound. A slot returns only when Pi confirms the exact bound submission ended; a local
// cancellation, an expiry, a wrong submission or a live status keeps it. The run also reopens the ledger to prove an
// unbound reservation survives a restart, keeps its slot, and is named for reconciliation.
async function capacityScenario() {
  const dir = await scratchDir('capacity')
  const provider = createProvider()
  const harness = await openHarness(join(dir, 'pi.sqlite'), provider.provider)
  const ledger = openCapacityLedger(dir, { maxRunningTasks: 1 })
  try {
    // Private work first, unchanged: the Task half of the policy still claims, waits, cancels and confirms on its own.
    const firstWork = ledger.file('Fix the billing webhook', 'capacity-first')
    const secondWork = ledger.file('Rotate the staging secret', 'capacity-second')
    const callsBeforeLedger = provider.calls.length
    const claimedFirst = ledger.claim()
    const refusedSecond = ledger.claim()
    check('capacity', 'the real #99 ledger claims its one slot and refuses the next claim',
      claimedFirst?.id === firstWork.id && claimedFirst?.slot_held === 1 && refusedSecond === undefined &&
      ledger.reserved() === 1, `claimed ${claimedFirst?.id ?? 'none'}, refused ${String(refusedSecond)}`)
    check('capacity', 'the waiting private Task names the capacity that holds it back',
      ledger.view(secondWork.id)?.waiting?.reason === 'capacity' &&
      ledger.view(secondWork.id)?.waiting?.used === 1 && ledger.view(secondWork.id)?.waiting?.limit === 1,
      JSON.stringify(ledger.view(secondWork.id)?.waiting))
    const cancelledFirst = ledger.cancel(firstWork.id)
    check('capacity', 'cancelling the running Task keeps its slot while the stop is unconfirmed',
      cancelledFirst.abortPending === true && ledger.view(firstWork.id)?.abortPending === true &&
      ledger.reserved() === 1 && ledger.view(secondWork.id)?.waiting?.reason === 'capacity',
      `reserved ${ledger.reserved()}, abortPending ${cancelledFirst.abortPending}`)
    check('capacity', 'the cancelled-but-unconfirmed slot admits no claim',
      ledger.claim() === undefined && ledger.reserved() === 1, `reserved ${ledger.reserved()}`)
    const stopConfirmed = ledger.discharge(firstWork.id, 'settled')
    const reservedAfterConfirm = ledger.reserved()
    const claimedSecond = ledger.claim()
    check('capacity', 'the confirmed stop returns the slot, and only then does the waiting Task claim it',
      stopConfirmed === true && reservedAfterConfirm === 0 && claimedSecond?.id === secondWork.id && ledger.reserved() === 1,
      `confirmed ${String(stopConfirmed)}, reserved ${reservedAfterConfirm} -> ${ledger.reserved()}`)
    check('capacity', 'the whole private-work capacity sequence made no model call',
      provider.calls.length === callsBeforeLedger, `${callsBeforeLedger} -> ${provider.calls.length}`)
    // Free the Task slot on the ledger's own terms so the branch can be the one that holds it.
    ledger.cancel(secondWork.id)
    ledger.discharge(secondWork.id, 'settled')

    // A fork branch reserves the worker's only slot before Pi is asked, then runs under that reservation.
    const parent = await newParent(harness)
    const root = await parent.submit({ type: 'input', content: 'ROOT:CAPACITY', requestId: 'turn-capacity-root' }, context)
    await root.wait(context)
    const branchGate = deferred()
    provider.gates.set('BRANCH:CAPACITY', branchGate)
    const branch = await createBranch(harness, parent, { originRequestId: 'turn-capacity-root', key: 'capacity', label: 'capacity' })
    const run = await submitReservedBranch(harness, ledger, branch, { prompt: 'BRANCH:CAPACITY bounded work', label: 'capacity' })
    await until(() => provider.entered.has('BRANCH:CAPACITY'), 'the branch work to start')
    check('capacity', 'the branch reserves the worker slot before submit and binds the exact submission after admission',
      run.reserved.admitted === true && run.bound.bound === true &&
      ledger.branchReservation(branch.executionId)?.submissionId === String(run.submissionId) &&
      ledger.branchReservation(branch.executionId)?.state === 'bound' && ledger.reserved() === 1,
      `reserved ${JSON.stringify(run.reserved.reservation?.state)}, bound ${run.bound.bound}, total ${ledger.reserved()}`)

    // A full worker refuses another branch before it is submitted, and creates no Task to say so.
    const refusedExecution = sha(['manolo.branch.execution', 'capacity-refused'])
    const refusedBranch = ledger.reserveBranch({ branchExecutionId: refusedExecution, requestId: 'branch:refused:1' })
    check('capacity', 'a full worker refuses a second branch before submit, with no Task created for either',
      refusedBranch.admitted === false && refusedBranch.reason === 'capacity' &&
      ledger.branchReservation(refusedExecution) === undefined && ledger.reserved() === 1,
      `${refusedBranch.reason} used ${refusedBranch.used}/${refusedBranch.limit}`)

    // The branch holds its slot against Tasks, and the waiting note names the same count the refusal used.
    const thirdWork = ledger.file('Reindex the docs volume', 'capacity-third')
    const waitingNote = ledger.view(thirdWork.id)?.waiting
    check('capacity', 'the branch holds the slot against the private Task, and the Task names the branch-held capacity',
      ledger.claim() === undefined && waitingNote?.reason === 'capacity' && waitingNote?.used === 1 && waitingNote?.limit === 1,
      `claim refused, Task waits on ${JSON.stringify(waitingNote)}`)
    metrics.capacity = {
      maxRunningTasks: ledger.maxRunningTasks,
      reservedWhileBranchRan: ledger.reserved(),
      waitingReason: waitingNote?.reason,
      branchChargedToLedger: true,
      refusedBranchWithoutTask: refusedBranch.reason,
    }

    // A duplicate request returns the row already on file instead of submitting again: the bound one carries the receipt,
    // and no model call or second admission is added.
    const callsBeforeReplay = provider.calls.length
    const replayRun = await submitReservedBranch(harness, ledger, branch, {
      prompt: 'BRANCH:CAPACITY bounded work', label: 'capacity',
    })
    check('capacity', 'a duplicate bound request returns its receipt and submits nothing',
      replayRun.reserved.admitted === true && replayRun.reserved.replay === true &&
      replayRun.reserved.submit === false &&
      replayRun.reserved.reservation.submissionId === String(run.submissionId) &&
      replayRun.submissionId === undefined && provider.calls.length === callsBeforeReplay &&
      (await submissionStatus(harness, run.submissionId)).status === 'placed',
      `same ${replayRun.reserved.reservation.submissionId}, ${provider.calls.length - callsBeforeReplay} added calls`)

    // Nothing local settles the slot: no evidence, another submission, a live status or a cancellation request all keep it.
    const uncertain = [
      ['no evidence', undefined],
      ['another submission', { kind: 'submission', submissionId: 'not-this-submission', status: 'done' }],
      ['a live submission', { kind: 'submission', submissionId: run.submissionId, status: 'placed' }],
      ['a cancellation request', { kind: 'cancelled' }],
    ].map(([label, evidence]) => {
      const outcome = ledger.settleBranchReservation({
        branchExecutionId: branch.executionId, requestId: run.requestId, evidence,
      })
      return `${label}: ${outcome.released ? 'released' : outcome.reason}`
    })
    check('capacity', 'an uncertain submission keeps its slot through every settlement that is not Pi-conferred evidence',
      uncertain.every(entry => !entry.includes(': released')) &&
      ledger.reserved() === 1 && ledger.claim() === undefined, uncertain.join('; '))

    // The interactive main-line turn still runs while the branch holds the only slot.
    const main = await parent.submit({ type: 'input', content: 'MAIN:CAPACITY stay interactive', requestId: 'turn-capacity-main' }, context)
    const mainSettled = await main.wait(context)
    check('capacity', 'the interactive main-line turn completes while the branch holds the worker slot',
      mainSettled.status === 'done' && ledger.reserved() === 1, `${mainSettled.status}, reserved ${ledger.reserved()}`)

    // Pi finishes the exact bound submission: only that evidence returns the slot, and the waiting Task takes it.
    branchGate.resolve()
    const branchSettled = await waitSubmission(harness, run.submissionId)
    const evidence = terminalEvidence(run.submissionId, branchSettled.status)
    const released = ledger.settleBranchReservation({
      branchExecutionId: branch.executionId, requestId: run.requestId, evidence,
    })
    const claimedThird = ledger.claim()
    check('capacity', 'the confirmed terminal submission returns the branch slot, and only then does the Task claim',
      branchSettled.status === 'done' && released.released === true &&
      ledger.branchReservation(branch.executionId)?.state === 'settled' &&
      claimedThird?.id === thirdWork.id, `${branchSettled.status}, released ${released.released}, claimed ${claimedThird?.id}`)

    // Cancelling a branch is not evidence its execution stopped: the slot stays until Pi's own terminal answer.
    ledger.cancel(thirdWork.id)
    ledger.discharge(thirdWork.id, 'settled')
    const abortBranch = await createBranch(harness, parent, {
      originRequestId: 'turn-capacity-root', key: 'capacity-abort', label: 'capacity-abort',
    })
    const abortGate = deferred()
    provider.gates.set('BRANCH:CAPACITY-ABORT', abortGate)
    const abortRun = await submitReservedBranch(harness, ledger, abortBranch, {
      prompt: 'BRANCH:CAPACITY-ABORT long work', label: 'capacity-abort',
    })
    await until(() => provider.entered.has('BRANCH:CAPACITY-ABORT'), 'the second branch work to start')
    await cancelBranch(harness, abortBranch.branchId)
    await abortBranch.conversation.abort(context)
    const afterCancellation = ledger.settleBranchReservation({
      branchExecutionId: abortBranch.executionId, requestId: abortRun.requestId, evidence: { kind: 'cancelled' },
    })
    const abortedSettled = await waitSubmission(harness, abortRun.submissionId)
    const abortConfirmed = ledger.settleBranchReservation({
      branchExecutionId: abortBranch.executionId, requestId: abortRun.requestId,
      evidence: terminalEvidence(abortRun.submissionId, abortedSettled.status),
    })
    check('capacity', 'cancelling a branch does not release its slot; Pi’s confirmed stopped submission does',
      afterCancellation.released === false && abortedSettled.status === 'unanswered' &&
      abortConfirmed.released === true && ledger.reserved() === 0,
      `cancel kept ${afterCancellation.reason}, Pi ${abortedSettled.status}/${abortedSettled.reason}, released ${abortConfirmed.released}`)

    // A settled `not_admitted` request has already spent its identity. A replay must never be admitted, because admitting
    // it would launch a submission while holding no slot. The worker is filled by a Task first, and Pi is asked afterwards
    // for the exact request: no submission and no model call may exist under it.
    const settledBranch = await createBranch(harness, parent, {
      originRequestId: 'turn-capacity-root', key: 'capacity-settled-replay', label: 'capacity-settled',
    })
    const settledRequestId = `branch:capacity-settled:${settledBranch.branchId}`
    const settledReservation = ledger.reserveBranch({
      branchExecutionId: settledBranch.executionId, requestId: settledRequestId,
    })
    const settledNotAdmitted = ledger.settleBranchReservation({
      branchExecutionId: settledBranch.executionId, requestId: settledRequestId,
      evidence: { kind: 'not_admitted', requestId: settledRequestId },
    })
    const holdWork = ledger.file('Hold the slot for the settled replay', 'capacity-settled-hold')
    const heldTask = ledger.claim()
    const conversationsBeforeSettledReplay = await conversationCount(harness)
    const callsBeforeSettledReplay = provider.calls.length
    const settledReplayRun = await submitReservedBranch(harness, ledger, settledBranch, {
      prompt: 'BRANCH:CAPACITY-SETTLED must never run', label: 'capacity-settled',
    })
    const submissionForSettled = await harness.commit(
      tx => tx.submissionByRequest(settledBranch.conversation.id, settledRequestId), context)
    check('capacity', 'a settled not_admitted replay is refused while the worker is full and launches no Pi submission',
      settledReservation.submit === true && settledNotAdmitted.released === true &&
      settledReplayRun.reserved.admitted === false && settledReplayRun.reserved.reason === 'settled' &&
      settledReplayRun.reserved.submit === false && settledReplayRun.submissionId === undefined &&
      submissionForSettled === undefined &&
      provider.calls.length === callsBeforeSettledReplay &&
      await conversationCount(harness) === conversationsBeforeSettledReplay && heldTask?.id === holdWork.id,
      `replay ${settledReplayRun.reserved.reason}, submission ${submissionForSettled === undefined ? 'none' : 'found'}, ` +
      `${provider.calls.length - callsBeforeSettledReplay} added calls`)
    // Free the held slot on the ledger's own terms for the restart paths.
    ledger.cancel(holdWork.id)
    ledger.discharge(holdWork.id, 'settled')

    // Restart: an unbound reservation is an unknown that keeps its slot across a reopen and is named for reconciliation.
    const restartDir = await scratchDir('capacity-restart')
    const restartLedger = openCapacityLedger(restartDir, { maxRunningTasks: 1 })
    const restartWork = restartLedger.file('Restart the capacity probe', 'capacity-restart')
    restartLedger.reserveBranch({ branchExecutionId: 'branch-restart-execution', requestId: 'branch:restart:1' })
    restartLedger.close()
    let reopened = openCapacityLedger(restartDir, { maxRunningTasks: 1 })
    let boundReopen
    let restartGate
    let restartBranch
    let restartRun
    try {
      const pending = reopened.pendingBranchReservations()
      check('capacity', 'an unbound reservation survives a restart, keeps its slot, and is named for reconciliation',
        pending.length === 1 && pending[0].requestId === 'branch:restart:1' &&
        reopened.claim() === undefined && reopened.reserved() === 1,
        `${pending.length} pending, reserved ${reopened.reserved()}`)
      const pendingReplay = reopened.reserveBranch({
        branchExecutionId: 'branch-restart-execution', requestId: 'branch:restart:1',
      })
      check('capacity', 'a pending duplicate replays the row and is told not to submit',
        pendingReplay.admitted === true && pendingReplay.replay === true && pendingReplay.submit === false &&
        pendingReplay.reason === 'pending' && pendingReplay.reservation.id === pending[0].id,
        `submit ${pendingReplay.submit}, ${pendingReplay.reason}`)
      check('capacity', 'the restarted worker still refuses a second branch beside the pending one',
        reopened.reserveBranch({ branchExecutionId: 'branch-restart-2', requestId: 'branch:restart:2' }).reason === 'capacity')
      const notAdmitted = reopened.settleBranchReservation({
        branchExecutionId: 'branch-restart-execution', requestId: 'branch:restart:1',
        evidence: { kind: 'not_admitted', requestId: 'branch:restart:1' },
      })
      const claimedRestart = reopened.claim()
      check('capacity', 'a definite non-admission for the exact request returns the restarted slot',
        notAdmitted.released === true && reopened.reserved() === 1 && claimedRestart?.id === restartWork.id,
        `released ${notAdmitted.released}, claimed ${claimedRestart?.id ?? 'none'}`)

      // A real bound reservation, taken and admitted against Pi, then reopened: the restart read must enumerate it and an
      // unknown answer must keep its slot until Pi's exact terminal status releases it.
      reopened.cancel(restartWork.id)
      reopened.discharge(restartWork.id, 'settled')
      restartBranch = await createBranch(harness, parent, {
        originRequestId: 'turn-capacity-root', key: 'capacity-restart-bound', label: 'capacity-restart',
      })
      restartGate = deferred()
      provider.gates.set('BRANCH:CAPACITY-RESTART', restartGate)
      restartRun = await submitReservedBranch(harness, reopened, restartBranch, {
        prompt: 'BRANCH:CAPACITY-RESTART bounded work', label: 'capacity-restart',
      })
      await until(() => provider.entered.has('BRANCH:CAPACITY-RESTART'), 'the restarted bound branch to start')
      reopened.close()
      reopened = undefined
      boundReopen = openCapacityLedger(restartDir, { maxRunningTasks: 1 })
      const boundPending = boundReopen.pendingBranchReservations()
      const unknown = boundReopen.settleBranchReservation({
        branchExecutionId: restartBranch.executionId, requestId: restartRun.requestId,
        evidence: { kind: 'submission', submissionId: restartRun.submissionId, status: 'placed' },
      })
      check('capacity', 'a bound reservation survives a restart, is enumerated, and an unknown answer keeps its slot',
        boundPending.length === 1 && boundPending[0].state === 'bound' &&
        boundPending[0].submissionId === String(restartRun.submissionId) &&
        unknown.released === false && unknown.reason === 'not_terminal' &&
        boundReopen.reserved() === 1 && boundReopen.claim() === undefined,
        `${boundPending.length} live/${boundPending[0]?.state}, unknown ${unknown.reason}, reserved ${boundReopen.reserved()}`)
      restartGate.resolve()
      const restartSettled = await waitSubmission(harness, restartRun.submissionId)
      const restartReleased = boundReopen.settleBranchReservation({
        branchExecutionId: restartBranch.executionId, requestId: restartRun.requestId,
        evidence: terminalEvidence(restartRun.submissionId, restartSettled.status),
      })
      check('capacity', 'Pi’s exact terminal status releases the restarted bound reservation',
        restartSettled.status === 'done' && restartReleased.released === true &&
        boundReopen.pendingBranchReservations().length === 0 && boundReopen.reserved() === 0,
        `${restartSettled.status}, released ${restartReleased.released}`)
    } finally {
      reopened?.close()
      boundReopen?.close()
    }
  } finally {
    ledger.close()
    await harness.close(context)
  }
}

await scenario('queued origin, two concurrent branches, isolated cancellation', concurrentScenario)
await scenario('restart and idempotent publication', restartAndPublicationScenario)
await scenario('cancellation racing publication', cancellationRaceScenario)
await scenario('routine and rejected outcome gates with one durable scoped exception', outcomeGateScenario)
await scenario('handoff receipt timed apart from branch work', handoffReceiptScenario)
await scenario('trace opened from the Conversation through the real transcript reader', traceNavigationScenario)
await scenario('fork branch beside the real #99 capacity policy', capacityScenario)
await runHangRecoveryScenarios({
  check,
  scenario,
  scratchDir,
  deferred,
  until,
  createProvider,
  openHarness,
  newParent,
  createBranch,
  submitReservedBranch,
  terminalEvidence,
  openBranchTrace,
  readTranscript,
  committedEntries,
  submissionStatus,
  waitSubmission,
  entryText,
  pilotRedact,
  sha,
  TaskExecution,
  BranchTrace,
  BranchTraceAccess,
  PARENT_RULES,
  parentTool,
  PILOT_READER,
  OTHER_READER,
  TRACE_SECRET,
})

if (!keep) {
  await Promise.all(scratch.map(dir => rm(dir, { recursive: true, force: true })))
}

const failed = results.filter(result => !result.ok)
const summary = {
  checks: results.length,
  passed: results.length - failed.length,
  failed: failed.length,
  modelCalls: metrics.modelCalls,
  branchHandoffMs: metrics.branchHandoffMs,
  handoffReceiptMs: metrics.handoffReceiptMs,
  branchWorkMs: metrics.branchWorkMs,
  capacity: metrics.capacity,
  ...(keep && { kept: scratch }),
  ...(failed.length > 0 && { failures: failed }),
}

if (asJson) {
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`)
} else {
  for (const result of results) {
    process.stdout.write(`${result.ok ? 'PASS' : 'FAIL'} [${result.scope}] ${result.name}${result.detail ? ` - ${result.detail}` : ''}\n`)
  }
  process.stdout.write(`\n${summary.passed}/${summary.checks} checks passed, ${summary.failed} failed; ` +
    `${summary.modelCalls} model calls; branch handoff ${JSON.stringify(summary.branchHandoffMs)} ms; ` +
    `receipt ${JSON.stringify(summary.handoffReceiptMs)} ms; ` +
    `branch work ${JSON.stringify(summary.branchWorkMs)} ms; ` +
    `#99 capacity ${JSON.stringify(summary.capacity)}\n`)
  if (keep) process.stdout.write(`Kept temporary state: ${scratch.join(', ')}\n`)
}

if (failed.length > 0) process.exitCode = 1
