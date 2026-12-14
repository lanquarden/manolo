// Slice 8 (#96): Quick-branch confirmed-hang cancellation & report + undelivered-notice non-escalation.
//
// Isolated prototype inside `pilots/fork/`. Drives:
//   - real Pi Durable `Harness` + `openNodeSqliteStorage` (with an injectable clock `now` so Pi records real durations);
//   - real `src/execution-health.mjs` (`detectTiming`, `detectRepetitions`, `HUNG_TOOL_MS`, `SLOW_INFERENCE_MS`,
//     `WHOLE_TURN_BACKSTOP_MS`, `REPEAT_FAILURE_THRESHOLD`);
//   - real `src/task-store.mjs` (`openTaskStore` with `#99` worker + per-profile reservations);
//   - real `src/tool-transcript.mjs` (`conversationTranscript`) + `BranchTraceAccess` grant checks.
//
// Proves:
//   1. Legitimate long tools (e.g. 30 min = 1,800,000 ms) stay distinct from confirmed hangs (`findings: []`) and
//      complete without cancellation; `detectRepetitions()` stays distinct from timing hangs and flags 3 identical
//      failing operations (`REPEAT_FAILURE_THRESHOLD`).
//   2. A quick branch hitting a confirmed hang (`hung-tool`, `slow-inference`, or `whole-turn-backstop`) is cancelled via
//      Pi's abort signal while a genuinely live healthy sibling branch keeps running in the same worker, and only the
//      hung branch's `#99` worker/profile reservation leaves `branch_reservations` - on Pi's own terminal evidence, not
//      on the cancellation. The sibling then completes with its own answer and releases its own slot; the parent
//      Conversation keeps serving turns before, during and after. ONE concise redacted host-only report plus authorized
//      trace link are committed idempotently (concurrent replay and SQLite restart).
//   3. While a parent Conversation has an undelivered hang notice (no Conversation submission receipt), repeated monitor
//      passes across advancing time and SQLite restarts persist ONLY the check itself: `monitorChecks` and
//      `lastCheckedAt` advance while every identity and receipt field is unchanged, and the durable measurements show no
//      new report, trace, turn, model call, hold, Inbox row or reservation. A pass that finds a count without a receipt
//      reports the violation instead of erasing it, which is what makes the absence a finding rather than a tautology.
//      A valid post-notice parent Conversation submission receipt then stamps delivery (refusing wrong-conversation,
//      pre-notice and second-submission overwrite attempts) and that receipt survives a restart.
//
// Scope, honestly: this pilot is the only implementation of any of this. There is no production escalation ladder, no
// production hang monitor and no production branch dispatch, so nothing here is evidence about a running ladder. The
// `escalation` block the report entry carries is the pilot's own serialized refusal, and the zero rows it also checks in
// the real `openTaskStore` SQLite are evidence that this path wrote no hold, Inbox offer or re-admission row - not that
// some other component was observed refraining.

import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai'
import { defineDocFamily, defineEntry, defineExtension, defineTool } from '@earendil-works/pi-durable'
import {
  HUNG_TOOL_MS,
  REPEAT_FAILURE_THRESHOLD,
  SLOW_INFERENCE_MS,
  WHOLE_TURN_BACKSTOP_MS,
  detectRepetitions,
  detectTiming,
} from '../../src/execution-health.mjs'
import { openTaskStore } from '../../src/task-store.mjs'

export const BranchHangReport = defineEntry('manolo.branch-hang-report')

export const BranchNoticeState = defineDocFamily({
  kind: 'manolo.branch-notice',
  scope: 'session',
  version: 1,
  family: true,
  initial: () => ({}),
  checkpointWhen: () => true,
})

const CONFIRMED_HANG_FINDINGS = new Set(['hung-tool', 'slow-inference', 'whole-turn-backstop'])

export function branchNoticeId(sha, branchId, outcomeRevision = 1) {
  return sha(['manolo.branch.notice', branchId, String(outcomeRevision)])
}

// Every table the real `openTaskStore` creates, so "no extra effect" is a comparison of two measurements of the same
// durable database rather than a constant a check asserts about itself. The names are this list; nothing is interpolated
// from a caller.
const LEDGER_TABLES = [
  'task_ledger',
  'task_inbox_items',
  'task_inbox_receipts',
  'task_preview_assets',
  'task_progress',
  'task_operations',
  'task_steers',
  'task_events',
  'task_parent_receipts',
  'task_conversation_receipts',
  'task_notice_claims',
  'branch_reservations',
  'task_plans',
  'task_plan_steps',
]

// The durable facts a hang path could add to the ledger if it grew a ladder: rows, held slots, hold epochs, hold codes,
// Inbox rows and live reservations. Read, never written.
export function inspectPilotLedger(ledgerDb, { branchExecutionId } = {}) {
  const count = sql => ledgerDb.prepare(sql).get().n
  return {
    rows: Object.fromEntries(LEDGER_TABLES.map(table => [table, count(`SELECT COUNT(*) AS n FROM ${table}`)])),
    heldSlots: count('SELECT COUNT(*) AS n FROM task_ledger WHERE slot_held=1'),
    holdEpochs: count('SELECT COALESCE(MAX(hold_epoch),0) AS n FROM task_ledger'),
    taskHolds: count('SELECT COUNT(*) AS n FROM task_ledger WHERE hold_code IS NOT NULL'),
    inboxOffers: count('SELECT COUNT(*) AS n FROM task_inbox_items'),
    liveReservations: count('SELECT COUNT(*) AS n FROM branch_reservations WHERE settled_at IS NULL'),
    ...(branchExecutionId !== undefined && {
      branchReservations: ledgerDb.prepare(
        'SELECT COUNT(*) AS n FROM branch_reservations WHERE branch_execution_id = ?',
      ).get(branchExecutionId).n,
      branchTasks: ledgerDb.prepare('SELECT COUNT(*) AS n FROM task_ledger WHERE id = ?').get(branchExecutionId).n,
    }),
  }
}

// A conversation as a comparable value: every committed entry by identity, kind and whether it carries a model message,
// plus the newest entry. Two of these are equal only when nothing was appended in between.
export async function conversationFold(conversation, limit = 200) {
  const page = await conversation.entries({}, limit, undefined, context)
  const entries = page.items
    .map(entry => `${entry.id}:${entry.kind}:${entry.model === undefined ? 'host' : 'model'}`)
    .sort()
  return { count: entries.length, entries, truncated: page.next !== undefined }
}

// The notice as a comparable value: everything a monitor pass must leave alone.
export function noticeIdentity(notice) {
  if (notice === undefined) return undefined
  return {
    noticeId: notice.noticeId,
    branchId: notice.branchId,
    executionId: notice.executionId,
    originConversationId: notice.originConversationId,
    reportEntryId: notice.reportEntryId,
    traceEntryId: notice.traceEntryId,
    findingKind: notice.findingKind,
    summary: notice.summary,
    reportOnly: notice.reportOnly,
    delivered: notice.delivered,
    deliveredAt: notice.deliveredAt,
    deliverySubmissionId: notice.deliverySubmissionId,
    deliveryTurnRequestId: notice.deliveryTurnRequestId,
    deliveryReceiptId: notice.deliveryReceiptId,
    ignoredCount: notice.ignoredCount,
    escalationCount: notice.escalationCount,
    createdAt: notice.createdAt,
  }
}

// The text a branch entry actually contributed, so a check can name the sibling's own answer instead of matching a
// serialized transcript that also contains the prompt.
export function entryModelText(entries) {
  return entries.flatMap(entry => (entry.model ?? []).map(message => {
    if (typeof message.content === 'string') return message.content
    return (message.content ?? []).filter(block => block.type === 'text').map(block => block.text).join('')
  })).join('\n')
}

export function evaluateQuickBranchHealth({ branchId, entries, asOf }) {
  const executionId = `branch:${branchId}`
  const timing = detectTiming({ id: executionId, entries, ...(asOf !== undefined && { asOf }) })
  const repetition = detectRepetitions({ id: executionId, entries })
  const hangFindings = timing.findings.filter(finding => CONFIRMED_HANG_FINDINGS.has(finding.kind))
  return {
    branchId,
    timing,
    repetition,
    confirmedHang: hangFindings.length > 0,
    primaryFinding: hangFindings[0] ?? null,
    findings: timing.findings,
    candidates: repetition.candidates,
  }
}

export async function cancelConfirmedHungBranch({
  harness,
  ledger,
  branch,
  submissionId,
  requestId,
  finding,
  now = () => Date.now(),
  TaskExecution,
  terminalEvidence,
  waitSubmission,
}) {
  const at = now()
  await harness.commit(async tx => {
    const record = await tx.doc(TaskExecution, branch.branchId, null)
    if (record.branchId === undefined) throw new Error('Branch record is missing')
    record.cancellation ??= {
      at,
      reason: `confirmed_hang:${finding.kind}`,
      findingKind: finding.kind,
      thresholdMs: finding.thresholdMs,
    }
    record.status = 'cancelled'
  }, context)

  // Local abort request alone must NOT release the #99 slot before Pi confirms the stop.
  const premature = ledger.settleBranchReservation({
    branchExecutionId: branch.executionId,
    requestId,
    evidence: { kind: 'cancelled' },
    now: at,
  })

  await branch.conversation.abort(context)
  const settled = await waitSubmission(harness, submissionId)
  const released = ledger.settleBranchReservation({
    branchExecutionId: branch.executionId,
    requestId,
    evidence: terminalEvidence(submissionId, settled.status),
    now: now(),
  })

  return {
    cancelled: true,
    prematureReleased: premature.released,
    prematureReason: premature.reason,
    settled,
    reservationReleased: released.released,
  }
}

function conciseHangSummary(finding, redact) {
  const kindLabel = finding.kind === 'hung-tool'
    ? `hung tool (${finding.evidence?.tool ?? 'tool'}, waited ${Math.round((finding.evidence?.waitingMs ?? finding.thresholdMs) / 60_000)}m)`
    : finding.kind === 'slow-inference'
      ? `slow inference (longest ${Math.round((finding.evidence?.longestMs ?? finding.thresholdMs) / 60_000)}m)`
      : `open turn exceeded whole-turn-backstop (${Math.round((finding.evidence?.elapsedMs ?? finding.thresholdMs) / 60_000)}m)`
  return redact(`Quick branch cancelled after confirmed ${kindLabel}; report-only (no hold or escalation ladder).`)
}

export async function reportHungBranch(harness, {
  branchId,
  finding,
  outcomeRevision = 1,
  reader,
  redact,
  now = () => Date.now(),
  TaskExecution,
  BranchTrace,
  BranchTraceAccess,
  sha,
}) {
  if (!finding || !CONFIRMED_HANG_FINDINGS.has(finding.kind)) {
    throw new Error('reportHungBranch requires a confirmed hang finding')
  }
  if (typeof reader !== 'string' || reader.trim().length === 0) {
    throw new TypeError('reportHungBranch requires a non-empty reader identity')
  }
  const revision = String(outcomeRevision)
  const key = sha(['manolo.branch.hang-report', branchId, revision])
  const noticeId = branchNoticeId(sha, branchId, outcomeRevision)
  const summary = conciseHangSummary(finding, redact)
  const reportedAt = now()

  return harness.commit(async tx => {
    const record = await tx.doc(TaskExecution, branchId, null)
    if (record.branchId === undefined) throw new Error('Branch record is missing')
    if (record.cancellation === undefined) throw new Error('Hung branch must be cancelled before reporting')
    const submission = await tx.submission(record.submissionId)
    if (!submission || submission.status !== 'unanswered') {
      throw new Error(`Hung branch submission is not terminal unanswered (${submission?.status ?? 'missing'})`)
    }
    if (record.hangReport?.key === key) {
      return {
        deduplicated: true,
        reportEntryId: record.hangReport.reportEntryId,
        traceEntryId: record.hangReport.traceEntryId,
        noticeId: record.hangReport.noticeId,
        summary: record.hangReport.summary,
      }
    }
    if (record.hangReport !== undefined) {
      throw new Error('Branch hang already reported under another outcome revision')
    }

    const traceEntry = await tx.appendEntry(BranchTrace, record.origin.conversationId, {
      data: {
        branchId,
        executionId: record.executionId,
        originTurnId: record.origin.turnRequestId,
        originEntryId: record.origin.entryId,
        traceConversationId: record.forkConversationId,
        outcomeRevision: revision,
        summary,
      },
    })

    const access = await tx.doc(BranchTraceAccess, branchId, null)
    Object.assign(access, {
      branchId,
      originConversationId: record.origin.conversationId,
      reader,
      revision: 1,
      grantedAt: reportedAt,
    })

    record.publication = {
      key: sha(['manolo.branch.publication', branchId, revision]),
      outcomeRevision: revision,
      traceEntryId: traceEntry.id,
      traceConversationId: record.forkConversationId,
      summary,
      publishedAt: reportedAt,
    }

    const escalation = {
      ladderStarted: false,
      holdEpochs: 0,
      taskHolds: 0,
      inboxOffers: 0,
      correctiveReadmissions: 0,
      automaticReplans: 0,
    }

    const reportEntry = await tx.appendEntry(BranchHangReport, record.origin.conversationId, {
      data: {
        branchId,
        executionId: record.executionId,
        originTurnRequestId: record.origin.turnRequestId,
        originEntryId: record.origin.entryId,
        traceEntryId: traceEntry.id,
        traceConversationId: record.forkConversationId,
        outcomeRevision: revision,
        findingKind: finding.kind,
        thresholdMs: finding.thresholdMs,
        summary,
        reportOnly: true,
        escalation,
        reportedAt,
      },
    })

    const notice = await tx.doc(BranchNoticeState, noticeId, null)
    Object.assign(notice, {
      noticeId,
      branchId,
      executionId: record.executionId,
      originConversationId: record.origin.conversationId,
      reportEntryId: reportEntry.id,
      traceEntryId: traceEntry.id,
      findingKind: finding.kind,
      summary,
      reportOnly: true,
      delivered: false,
      deliveredAt: null,
      deliverySubmissionId: null,
      deliveryTurnRequestId: null,
      deliveryReceiptId: null,
      ignoredCount: 0,
      escalationCount: 0,
      monitorChecks: 0,
      lastCheckedAt: null,
      createdAt: reportedAt,
    })

    record.hangReport = {
      key,
      outcomeRevision: revision,
      reportEntryId: reportEntry.id,
      traceEntryId: traceEntry.id,
      noticeId,
      findingKind: finding.kind,
      summary,
      reportedAt,
    }

    return {
      deduplicated: false,
      reportEntryId: reportEntry.id,
      traceEntryId: traceEntry.id,
      noticeId,
      summary,
    }
  }, context)
}

// One monitor pass. It writes exactly one thing - that the pass happened - and reports what it found. It does not clear
// counters: an undelivered notice with a count on it is a violation to be reported, because erasing the count would erase
// the only durable evidence that something counted an undelivered notice. `violations` is how a caller tells "nothing
// counted this" apart from "this cannot tell".
export async function monitorUndeliveredHangNotice(harness, {
  branchId,
  outcomeRevision = 1,
  entries,
  asOf,
  now = () => Date.now(),
  sha,
}) {
  const health = entries ? evaluateQuickBranchHealth({ branchId, entries, asOf }) : undefined
  const noticeId = branchNoticeId(sha, branchId, outcomeRevision)
  const checkedAt = now()
  return harness.commit(async tx => {
    const notice = await tx.doc(BranchNoticeState, noticeId, null)
    if (notice.noticeId === undefined) throw new Error(`Notice ${noticeId} is missing`)
    const observed = {
      delivered: notice.delivered === true,
      ignoredCount: notice.ignoredCount ?? 0,
      escalationCount: notice.escalationCount ?? 0,
      deliverySubmissionId: notice.deliverySubmissionId ?? null,
      deliveryReceiptId: notice.deliveryReceiptId ?? null,
    }
    const violations = []
    if (observed.delivered !== true && (observed.ignoredCount !== 0 || observed.escalationCount !== 0)) {
      violations.push('counted_without_receipt')
    }
    if (observed.delivered === true && observed.deliveryReceiptId === null) {
      violations.push('delivered_without_receipt')
    }
    notice.monitorChecks = (notice.monitorChecks ?? 0) + 1
    notice.lastCheckedAt = checkedAt
    return {
      noticeId: notice.noticeId,
      ...observed,
      violations,
      monitorChecks: notice.monitorChecks,
      lastCheckedAt: notice.lastCheckedAt,
      emittedDuplicate: false,
      healthConfirmedHang: health?.confirmedHang ?? null,
    }
  }, context)
}

export async function stampHangNoticeDelivery(harness, {
  branchId,
  outcomeRevision = 1,
  conversationId,
  submissionId,
  turnRequestId,
  now = () => Date.now(),
  sha,
}) {
  const noticeId = branchNoticeId(sha, branchId, outcomeRevision)
  const deliveredAt = now()
  return harness.commit(async tx => {
    const notice = await tx.doc(BranchNoticeState, noticeId, null)
    if (notice.noticeId === undefined) throw new Error(`Notice ${noticeId} is missing`)
    // Check origin conversation BEFORE checking `delivered === true`, so a wrong-conversation replay never returns
    // `alreadyDelivered: true`.
    if (conversationId === undefined || conversationId !== notice.originConversationId) {
      return {
        stamped: false,
        reason: 'wrong_conversation',
        delivered: notice.delivered === true,
        ignoredCount: notice.ignoredCount,
        escalationCount: notice.escalationCount,
      }
    }
    if (submissionId === undefined || submissionId === null) {
      return {
        stamped: false,
        reason: 'receipt_invalid',
        delivered: notice.delivered === true,
        ignoredCount: notice.ignoredCount,
        escalationCount: notice.escalationCount,
      }
    }
    const submission = await tx.submission(submissionId)
    if (!submission || submission.conversationId !== conversationId ||
      (submission.status !== 'placed' && submission.status !== 'done')) {
      return {
        stamped: false,
        reason: 'receipt_invalid',
        delivered: notice.delivered === true,
        ignoredCount: notice.ignoredCount,
        escalationCount: notice.escalationCount,
      }
    }
    if (submission.requestId !== undefined && turnRequestId !== undefined && turnRequestId !== submission.requestId) {
      return {
        stamped: false,
        reason: 'receipt_invalid',
        delivered: notice.delivered === true,
        ignoredCount: notice.ignoredCount,
        escalationCount: notice.escalationCount,
      }
    }
    if (submission.requestId === undefined && turnRequestId !== undefined) {
      return {
        stamped: false,
        reason: 'receipt_invalid',
        delivered: notice.delivered === true,
        ignoredCount: notice.ignoredCount,
        escalationCount: notice.escalationCount,
      }
    }
    // Reject pre-notice submissions: the receipt must represent a turn placed strictly AFTER the hang report entry.
    if (submission.entry === undefined || submission.entry <= notice.reportEntryId) {
      return {
        stamped: false,
        reason: 'pre_notice_submission',
        delivered: notice.delivered === true,
        ignoredCount: notice.ignoredCount,
        escalationCount: notice.escalationCount,
      }
    }
    if (notice.delivered === true) {
      if (String(submission.id) === notice.deliverySubmissionId &&
        (turnRequestId === undefined || turnRequestId === notice.deliveryTurnRequestId)) {
        return {
          stamped: true,
          alreadyDelivered: true,
          delivered: true,
          deliverySubmissionId: notice.deliverySubmissionId,
          deliveryReceiptId: notice.deliveryReceiptId,
          ignoredCount: notice.ignoredCount,
          escalationCount: notice.escalationCount,
        }
      }
      // Once stamped, a different submission can never overwrite the original delivery receipt.
      return {
        stamped: false,
        reason: 'already_delivered_by_other',
        delivered: true,
        deliverySubmissionId: notice.deliverySubmissionId,
        deliveryReceiptId: notice.deliveryReceiptId,
        ignoredCount: notice.ignoredCount,
        escalationCount: notice.escalationCount,
      }
    }
    const receiptId = sha(['manolo.notice.receipt', noticeId, String(submission.id), conversationId])
    notice.delivered = true
    notice.deliveredAt = deliveredAt
    notice.deliverySubmissionId = String(submission.id)
    notice.deliveryTurnRequestId = turnRequestId ?? submission.requestId ?? null
    notice.deliveryReceiptId = receiptId
    return {
      stamped: true,
      alreadyDelivered: false,
      delivered: true,
      deliverySubmissionId: notice.deliverySubmissionId,
      deliveryReceiptId: receiptId,
      ignoredCount: notice.ignoredCount,
      escalationCount: notice.escalationCount,
    }
  }, context)
}

function createProbeExtension({ getClock, probeGates, probeSignals, probeEntered, toolName = 'branch_probe', failTargets = new Set() }) {
  const makeTool = name => defineTool({
    name,
    callers: ['model'],
    replay: 'safe',
    description: 'Branch-only diagnostic probe for hang vs legitimate long tool simulation.',
    parameters: {
      type: 'object',
      properties: { target: { type: 'string' } },
      required: ['target'],
      additionalProperties: false,
    },
    async execute(args, _api, callContext) {
      probeEntered.add(args.target)
      const gate = probeGates.get(args.target)
      if (gate) {
        await new Promise((resolve, reject) => {
          const signal = callContext?.abortSignal
          if (signal?.aborted) {
            probeSignals.set(args.target, true)
            reject(signal.reason ?? new Error('aborted'))
            return
          }
          const onAbort = () => {
            probeSignals.set(args.target, true)
            reject(signal.reason ?? new Error('aborted'))
          }
          signal?.addEventListener('abort', onAbort, { once: true })
          gate.promise.then(
            value => {
              signal?.removeEventListener('abort', onAbort)
              resolve(value)
            },
            err => {
              signal?.removeEventListener('abort', onAbort)
              reject(err)
            },
          )
        })
      }
      if (failTargets.has(args.target)) {
        return { output: [{ type: 'text', text: 'constant probe failure' }], isError: true }
      }
      return { output: [{ type: 'text', text: `${name} ok at ${getClock()}` }], isError: false }
    },
  })
  const tool = makeTool(toolName)
  const extraTool = toolName === 'branch_probe' ? undefined : makeTool('branch_probe')
  const tools = extraTool ? [tool, extraTool] : [tool]
  return {
    tool,
    extraTool,
    tools,
    extension: defineExtension({ name: 'pilot-branch-probe', tools }),
  }
}

export async function runHangRecoveryScenarios(shared) {
  const {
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
    waitSubmission,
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
  } = shared

  await scenario('quick-branch confirmed hung tool cancels, releases #99 slot, preserves legit long tool and zero ladder', async () => {
    const dir = await scratchDir('hang-tool')
    const piFile = join(dir, 'pi.sqlite')
    const tasksFile = join(dir, 'tasks.sqlite')
    let clock = Date.now() + 10_000
    const getClock = () => clock
    const probeGates = new Map()
    const probeSignals = new Map()
    const probeEntered = new Set()
    const failTargets = new Set(['repeat-fail'])
    const secretToolName = `branch_probe_${TRACE_SECRET}`
    const { tool: secretProbeTool, extraTool: plainProbeTool, tools: probeTools, extension: branchProbeExtension } = createProbeExtension({
      getClock, probeGates, probeSignals, probeEntered, toolName: secretToolName, failTargets,
    })

    const toolCalls = new Map()
    const provider = createProvider({ toolCalls, getClock })
    let harness
    let ledgerDb
    let store

    try {
      harness = await openHarness(piFile, provider.provider, {
        extraExtensions: [branchProbeExtension],
        now: getClock,
      })
      ledgerDb = new DatabaseSync(tasksFile)
      store = openTaskStore(ledgerDb, { maxRunningTasks: 3, maxRunningTasksByProfile: { default: 2, sibling: 1 } })
      const ledger = {
        file: (title, key) => store.create({ owner: 'pilot:owner', agent: 'pilot:agent', scope: 'pilot-private', originTurnId: 'turn-hang', title, input: `${title} input`, key }),
        claim: (now = getClock()) => store.claim(now),
        view: id => store.get('pilot-private', id),
        reserved: () => ledgerDb.prepare('SELECT (SELECT COUNT(*) FROM task_ledger WHERE slot_held=1) + (SELECT COUNT(*) FROM branch_reservations WHERE settled_at IS NULL) AS n').get().n,
        reserveBranch: opts => store.reserveBranch({ now: getClock(), ...opts }),
        bindBranchSubmission: opts => store.bindBranchSubmission({ now: getClock(), ...opts }),
        settleBranchReservation: opts => store.settleBranchReservation({ now: getClock(), ...opts }),
        branchReservation: execId => store.branchReservation(execId),
      }

      const parent = await newParent(harness)
      const rootTurn = await parent.submit({ type: 'input', content: 'ROOT:HANG-TOOL', requestId: 'turn-hang-root' }, context)
      const rootSettled = await rootTurn.wait(context)
      check('hang', 'parent turn settles before forking concurrent quick branches', rootSettled.status === 'done', rootSettled.status)

      const legitTarget = 'legit-30m'
      const hungTarget = `hung-${TRACE_SECRET}`
      const legitGate = deferred()
      const hungGate = deferred()
      probeGates.set(legitTarget, legitGate)
      probeGates.set(hungTarget, hungGate)

      toolCalls.set('BRANCH:LEGIT_LONG', [
        () => {
          const msg = fauxAssistantMessage([fauxToolCall('branch_probe', { target: legitTarget })], {
            stopReason: 'toolUse',
            timestamp: clock,
          })
          clock += 100
          return msg
        },
        () => fauxAssistantMessage('BRANCH:LEGIT_LONG finished cleanly', { timestamp: clock }),
      ])
      toolCalls.set('BRANCH:HUNG_TOOL', [
        () => {
          const msg = fauxAssistantMessage([fauxToolCall(secretToolName, { target: hungTarget })], {
            stopReason: 'toolUse',
            timestamp: clock,
          })
          clock += 100
          return msg
        },
      ])

      const legitBranch = await createBranch(harness, parent, {
        originRequestId: 'turn-hang-root',
        key: 'legit-long',
        label: 'legit-long',
        branchTools: [plainProbeTool],
        branchExtensions: [branchProbeExtension],
      })
      const hungBranch = await createBranch(harness, parent, {
        originRequestId: 'turn-hang-root',
        key: 'hung-tool',
        label: 'hung-tool',
        branchTools: [secretProbeTool],
        branchExtensions: [branchProbeExtension],
      })

      const legitRun = await submitReservedBranch(harness, ledger, legitBranch, {
        prompt: 'BRANCH:LEGIT_LONG run 30m tool',
        label: 'legit-long',
        profileId: 'default',
      })
      const hungRun = await submitReservedBranch(harness, ledger, hungBranch, {
        prompt: 'BRANCH:HUNG_TOOL run stuck tool',
        label: 'hung-tool',
        profileId: 'default',
      })
      await until(() => probeEntered.has(legitTarget) && probeEntered.has(hungTarget), 'both branch probes to start')

      // Capacity: 2/2 profile slots used by branches (default profile limit 2 within total 3), so a 3rd default-profile
      // branch is refused with `profile`, and a Task under `default` waits on profile capacity.
      const excessBranch = ledger.reserveBranch({
        branchExecutionId: sha(['manolo.branch.execution', 'hang-excess']),
        requestId: 'branch:hang-excess:1',
        profileId: 'default',
      })
      const waitingTask = ledger.file('Wait behind concurrent branches', 'hang-waiting-task')
      check('hang', 'both quick branches hold #99 profile slots and refuse excess work before submit',
        legitRun.bound.bound === true && hungRun.bound.bound === true && ledger.reserved() === 2 &&
        excessBranch.admitted === false && excessBranch.reason === 'profile' &&
        ledger.claim() === undefined && ledger.view(waitingTask.id)?.waiting?.reason === 'profile',
        `reserved ${ledger.reserved()}, excess ${excessBranch.reason}`)

      // Authority isolation: branch requests carry branch probe tools but never parentTool or PARENT_RULES.
      const branchCalls = provider.calls.filter(c => c.marker.startsWith('BRANCH:'))
      check('hang', 'branch probe requests never inherit parent tool or parent rules',
        branchCalls.every(c => c.tools.some(t => probeTools.some(pt => pt.name === t)) &&
          !c.tools.includes(parentTool.name) && !c.prompt.includes(PARENT_RULES)))

      // Parent stays completely interactive while both branches hold all #99 slots.
      const mainDuring = await parent.submit({ type: 'input', content: 'MAIN:DURING-HANG', requestId: 'turn-during-hang' }, context)
      const mainDuringSettled = await mainDuring.wait(context)
      check('hang', 'parent Conversation stays intact and serves turns while branches run', mainDuringSettled.status === 'done')

      // A healthy sibling branch is admitted on its own profile bucket and then parked inside a real tool call. It stays
      // there - genuinely in flight, not a finished turn being re-read - until this scenario resumes it after the hung
      // branch is already gone. Capacity still admits it: 2 default slots used, worker total 3.
      const siblingTarget = 'sibling-healthy'
      const siblingGate = deferred()
      probeGates.set(siblingTarget, siblingGate)
      toolCalls.set('BRANCH:SIBLING_HEALTHY', [
        () => fauxAssistantMessage([fauxToolCall('branch_probe', { target: siblingTarget })], {
          stopReason: 'toolUse',
          timestamp: clock,
        }),
        () => fauxAssistantMessage('BRANCH:SIBLING_HEALTHY finished on its own slot', { timestamp: clock }),
      ])
      const siblingBranch = await createBranch(harness, parent, {
        originRequestId: 'turn-hang-root',
        key: 'sibling-healthy',
        label: 'sibling-healthy',
        branchTools: [plainProbeTool],
        branchExtensions: [branchProbeExtension],
      })
      const siblingRun = await submitReservedBranch(harness, ledger, siblingBranch, {
        prompt: 'BRANCH:SIBLING_HEALTHY hold a diagnostic tool open',
        label: 'sibling-healthy',
        profileId: 'sibling',
      })
      await until(() => probeEntered.has(siblingTarget), 'healthy sibling probe to start')
      const siblingStatus = async () => (await harness.submission(siblingRun.submissionId, context)).status(context).then(record => record.status)
      check('hang', 'a healthy sibling branch holds its own profile slot while both quick branches still run',
        siblingRun.bound.bound === true && ledger.reserved() === 3 &&
        ledger.branchReservation(siblingBranch.executionId)?.state === 'bound' &&
        await siblingStatus() === 'placed',
        `reserved ${ledger.reserved()}, sibling ${ledger.branchReservation(siblingBranch.executionId)?.state}`)

      // No observation instant -> unknown, never invents a clock or cancels.
      const noClockHealth = evaluateQuickBranchHealth({
        branchId: hungBranch.branchId,
        entries: await readTranscript(hungBranch.conversation),
      })
      check('hang', 'omitting asOf leaves pending wait unknown with zero findings',
        noClockHealth.confirmedHang === false && noClockHealth.timing.pending[0]?.status === 'unknown')

      // Advance clock 30 minutes (1,800,000 ms, worker bash ceiling): neither branch is hung!
      clock += 30 * 60_000
      const legitMidHealth = evaluateQuickBranchHealth({
        branchId: legitBranch.branchId,
        entries: await readTranscript(legitBranch.conversation),
        asOf: clock,
      })
      const hungMidHealth = evaluateQuickBranchHealth({
        branchId: hungBranch.branchId,
        entries: await readTranscript(hungBranch.conversation),
        asOf: clock,
      })
      const siblingMidHealth = evaluateQuickBranchHealth({
        branchId: siblingBranch.branchId,
        entries: await readTranscript(siblingBranch.conversation),
        asOf: clock,
      })
      check('hang', 'at 30m both pending tools are observed, not hung, with zero findings',
        legitMidHealth.confirmedHang === false && legitMidHealth.timing.pending[0]?.status === 'observed' &&
        hungMidHealth.confirmedHang === false && hungMidHealth.timing.pending[0]?.status === 'observed' &&
        siblingMidHealth.confirmedHang === false && siblingMidHealth.timing.pending[0]?.status === 'observed',
        `legit ${legitMidHealth.timing.pending[0]?.status}, hung ${hungMidHealth.timing.pending[0]?.status}, sibling ${siblingMidHealth.timing.pending[0]?.status}`)

      // Legitimate 30m tool completes cleanly and Pi records >= 1,800,000 ms durationMs!
      legitGate.resolve()
      const legitSettled = await waitSubmission(harness, legitRun.submissionId)
      const legitFinalHealth = evaluateQuickBranchHealth({
        branchId: legitBranch.branchId,
        entries: await readTranscript(legitBranch.conversation),
        asOf: clock,
      })
      const legitRelease = ledger.settleBranchReservation({
        branchExecutionId: legitBranch.executionId,
        requestId: legitRun.requestId,
        evidence: terminalEvidence(legitRun.submissionId, legitSettled.status),
      })
      check('hang', 'legitimate 30m tool finishes with Pi-measured duration and zero hang findings',
        legitSettled.status === 'done' && legitFinalHealth.confirmedHang === false &&
        legitFinalHealth.timing.tools.longest.durationMs >= 1_800_000 && legitRelease.released === true && ledger.reserved() === 2,
        `longest ${legitFinalHealth.timing.tools.longest.durationMs}ms, reserved ${ledger.reserved()}`)

      // Advance hungBranch to 1 ms below HUNG_TOOL_MS (60m), then exact HUNG_TOOL_MS.
      const hungEntries = await readTranscript(hungBranch.conversation)
      const hungCallStart = hungMidHealth.timing.pending[0].startedAt
      const belowThreshold = evaluateQuickBranchHealth({
        branchId: hungBranch.branchId,
        entries: hungEntries,
        asOf: hungCallStart + HUNG_TOOL_MS - 1,
      })
      clock = hungCallStart + HUNG_TOOL_MS
      const atThreshold = evaluateQuickBranchHealth({
        branchId: hungBranch.branchId,
        entries: hungEntries,
        asOf: clock,
      })
      const siblingAtThreshold = evaluateQuickBranchHealth({
        branchId: siblingBranch.branchId,
        entries: await readTranscript(siblingBranch.conversation),
        asOf: clock,
      })
      check('hang', 'detectTiming keeps 1ms below HUNG_TOOL_MS unconfirmed and confirms hung-tool at exact threshold',
        belowThreshold.confirmedHang === false && belowThreshold.timing.pending[0]?.status === 'observed' &&
        atThreshold.confirmedHang === true && atThreshold.primaryFinding?.kind === 'hung-tool' &&
        atThreshold.timing.pending[0]?.status === 'hung' && atThreshold.candidates.length === 0 &&
        siblingAtThreshold.confirmedHang === false &&
        siblingAtThreshold.timing.pending[0]?.status === 'observed',
        `below ${belowThreshold.timing.pending[0]?.status}, at ${atThreshold.primaryFinding?.kind}, rep ${atThreshold.candidates.length}, sibling ${siblingAtThreshold.timing.pending[0]?.status}`)

      // Cancel ONLY the hung branch, verify AbortSignal fired, release #99 reservation only on Pi terminal evidence.
      const cancellation = await cancelConfirmedHungBranch({
        harness,
        ledger,
        branch: hungBranch,
        submissionId: hungRun.submissionId,
        requestId: hungRun.requestId,
        finding: atThreshold.primaryFinding,
        now: getClock,
        TaskExecution,
        terminalEvidence,
        waitSubmission,
      })
      // The healthy sibling is still in flight at this instant: this is the concurrency the cancellation has to leave alone.
      const siblingDuringCancel = await siblingStatus()
      const siblingReservationDuringCancel = ledger.branchReservation(siblingBranch.executionId)
      const siblingRecordDuringCancel = await harness.snapshot(TaskExecution, siblingBranch.branchId, context)
      check('hang', 'confirmed hang cancels only the hung branch while a healthy sibling is still live in the same worker',
        cancellation.cancelled === true && probeSignals.get(hungTarget) === true &&
        probeSignals.get(legitTarget) !== true && probeSignals.get(siblingTarget) !== true &&
        cancellation.prematureReleased === false &&
        cancellation.settled.status === 'unanswered' && cancellation.reservationReleased === true &&
        siblingDuringCancel === 'placed' && siblingReservationDuringCancel.state === 'bound' &&
        siblingReservationDuringCancel.settledAt === null && siblingRecordDuringCancel.cancellation === undefined &&
        ledger.reserved() === 1,
        `abort hung ${probeSignals.get(hungTarget)}, sibling ${siblingDuringCancel}/${siblingReservationDuringCancel.state}, premature ${cancellation.prematureReleased}, reserved ${ledger.reserved()}`)
      const claimedAfterCancel = ledger.claim()
      const siblingAfterClaim = await siblingStatus()
      check('hang', 'the slot the hung branch returned is claimable while the sibling keeps its own reservation',
        claimedAfterCancel?.id === waitingTask.id && siblingAfterClaim === 'placed' && ledger.reserved() === 2,
        `claimed ${claimedAfterCancel?.id}, sibling ${siblingAfterClaim}, reserved ${ledger.reserved()}`)
      // Discharge waitingTask cleanly so the remaining holder is the sibling alone.
      store.cancel('pilot-private', waitingTask.id, getClock())
      store.dischargeAbort({ taskId: waitingTask.id, reason: 'settled', now: getClock() })
      check('hang', 'the hung branch leaks no #99 slot: only the still-live sibling holds one',
        ledger.reserved() === 1 && await siblingStatus() === 'placed', `reserved ${ledger.reserved()}`)

      // Parent remains healthy after branch cancellation.
      const mainAfter = await parent.submit({ type: 'input', content: 'MAIN:AFTER-CANCEL', requestId: 'turn-after-cancel' }, context)
      const mainAfterSettled = await mainAfter.wait(context)
      check('hang', 'parent Conversation serves new turns after hung branch cancellation', mainAfterSettled.status === 'done')

      // The sibling was never touched. It now finishes on its own and returns its own slot on Pi's terminal evidence.
      const siblingCallsBefore = provider.calls.length
      siblingGate.resolve()
      const siblingSettled = await waitSubmission(harness, siblingRun.submissionId)
      const siblingEntries = await readTranscript(siblingBranch.conversation)
      const siblingRelease = ledger.settleBranchReservation({
        branchExecutionId: siblingBranch.executionId,
        requestId: siblingRun.requestId,
        evidence: terminalEvidence(siblingRun.submissionId, siblingSettled.status),
      })
      const siblingRecord = await harness.snapshot(TaskExecution, siblingBranch.branchId, context)
      check('hang', 'the concurrent healthy sibling completes with its own answer and returns its own slot',
        siblingSettled.status === 'done' && siblingRelease.released === true &&
        siblingRecord.status !== 'cancelled' && siblingRecord.cancellation === undefined &&
        entryModelText(siblingEntries).includes('SIBLING_HEALTHY finished on its own slot') &&
        !entryModelText(siblingEntries).includes('HUNG_TOOL') && ledger.reserved() === 0 &&
        provider.calls.length - siblingCallsBefore >= 1,
        `sibling ${siblingSettled.status}, released ${siblingRelease.released}, reserved ${ledger.reserved()}`)
      const mainAfterSibling = await parent.submit({ type: 'input', content: 'MAIN:AFTER-SIBLING', requestId: 'turn-after-sibling' }, context)
      const mainAfterSiblingSettled = await mainAfterSibling.wait(context)
      check('hang', 'parent Conversation still serves turns after the hung branch is gone and the sibling finished',
        mainAfterSiblingSettled.status === 'done')

      // Missing/empty reader must fail closed before writing BranchTraceAccess.
      const emptyReaderErr = await reportHungBranch(harness, {
        branchId: hungBranch.branchId,
        finding: atThreshold.primaryFinding,
        outcomeRevision: 1,
        reader: '',
        redact: pilotRedact,
        now: getClock,
        TaskExecution,
        BranchTrace,
        BranchTraceAccess,
        sha,
      }).then(() => undefined, err => err)
      const missingReaderErr = await reportHungBranch(harness, {
        branchId: hungBranch.branchId,
        finding: atThreshold.primaryFinding,
        outcomeRevision: 1,
        reader: undefined,
        redact: pilotRedact,
        now: getClock,
        TaskExecution,
        BranchTrace,
        BranchTraceAccess,
        sha,
      }).then(() => undefined, err => err)
      check('hang', 'reportHungBranch refuses missing or empty reader without writing BranchTraceAccess',
        emptyReaderErr instanceof TypeError && missingReaderErr instanceof TypeError &&
        await harness.snapshot(BranchTraceAccess, hungBranch.branchId, context) === undefined)

      // Emit ONE concise report-only summary + authorized trace link (concurrent idempotency!).
      const callsBeforeReport = provider.calls.length
      const [rep1, rep2] = await Promise.all([
        reportHungBranch(harness, {
          branchId: hungBranch.branchId,
          finding: atThreshold.primaryFinding,
          outcomeRevision: 1,
          reader: PILOT_READER,
          redact: pilotRedact,
          now: getClock,
          TaskExecution,
          BranchTrace,
          BranchTraceAccess,
          sha,
        }),
        reportHungBranch(harness, {
          branchId: hungBranch.branchId,
          finding: atThreshold.primaryFinding,
          outcomeRevision: 1,
          reader: PILOT_READER,
          redact: pilotRedact,
          now: getClock,
          TaskExecution,
          BranchTrace,
          BranchTraceAccess,
          sha,
        }),
      ])
      const hungReport = rep1.deduplicated === false ? rep1 : rep2
      const parentEntries = await committedEntries(parent)
      const hangReports = parentEntries.filter(e => e.kind === BranchHangReport.kind)
      const branchTraces = parentEntries.filter(e => e.kind === BranchTrace.kind)
      check('hang', 'concurrent hang report emits exactly one report entry and one trace entry with zero model calls',
        rep1.reportEntryId === rep2.reportEntryId && rep1.traceEntryId === rep2.traceEntryId &&
        [rep1.deduplicated, rep2.deduplicated].includes(true) &&
        hangReports.length === 1 && branchTraces.length === 1 && provider.calls.length === callsBeforeReport,
        `reports ${hangReports.length}, traces ${branchTraces.length}, calls ${provider.calls.length - callsBeforeReport}`)

      const reportData = hangReports[0].data
      check('hang', 'report entry is host-only, actively redacted, report-only, and starts zero formal escalation ladder',
        hangReports[0].model === undefined && reportData.reportOnly === true &&
        reportData.summary.includes('[redacted]') && !JSON.stringify(reportData).includes(TRACE_SECRET) &&
        reportData.escalation?.ladderStarted === false && reportData.escalation?.holdEpochs === 0 &&
        reportData.escalation?.taskHolds === 0 && reportData.escalation?.inboxOffers === 0 &&
        reportData.escalation?.correctiveReadmissions === 0 && reportData.escalation?.automaticReplans === 0,
        reportData.summary)

      // Authorized trace link opens hung branch via real conversationTranscript() with active redaction; stranger & empty reader refused.
      const authorizedOpen = await openBranchTrace(harness, parent, { entryId: hungReport.traceEntryId, reader: PILOT_READER })
      const strangerOpen = await openBranchTrace(harness, parent, { entryId: hungReport.traceEntryId, reader: OTHER_READER })
      const emptyReaderOpen = await openBranchTrace(harness, parent, { entryId: hungReport.traceEntryId, reader: '' })
      check('hang', 'authorized trace link opens redacted hung branch transcript and refuses unauthorized or empty reader',
        authorizedOpen.opened === true &&
        JSON.stringify(authorizedOpen.rendered).includes('[redacted]') &&
        !JSON.stringify(authorizedOpen.rendered).includes(TRACE_SECRET) &&
        strangerOpen.opened === false && strangerOpen.reason === 'access_denied' &&
        emptyReaderOpen.opened === false && emptyReaderOpen.reason === 'access_denied',
        `auth ${authorizedOpen.opened}, stranger ${strangerOpen.reason}, empty ${emptyReaderOpen.reason}`)

      // Verify detectRepetitions() works distinctly on a branch with 3 identical failing probe calls (no timing hang).
      toolCalls.set('BRANCH:REPEAT_FAIL', [
        () => fauxAssistantMessage([fauxToolCall('branch_probe', { target: 'repeat-fail' })], { stopReason: 'toolUse', timestamp: clock }),
        () => fauxAssistantMessage([fauxToolCall('branch_probe', { target: 'repeat-fail' })], { stopReason: 'toolUse', timestamp: clock }),
        () => fauxAssistantMessage([fauxToolCall('branch_probe', { target: 'repeat-fail' })], { stopReason: 'toolUse', timestamp: clock }),
        () => fauxAssistantMessage('BRANCH:REPEAT_FAIL stopped after failures', { timestamp: clock }),
      ])
      const repeatBranch = await createBranch(harness, parent, {
        originRequestId: 'turn-hang-root',
        key: 'repeat-fail',
        label: 'repeat-fail',
        branchTools: [plainProbeTool],
        branchExtensions: [branchProbeExtension],
        maxTurns: 5,
      })
      const repeatRun = await submitReservedBranch(harness, ledger, repeatBranch, {
        prompt: 'BRANCH:REPEAT_FAIL run failing probes',
        label: 'repeat-fail',
        profileId: 'default',
      })
      const repeatSettled = await waitSubmission(harness, repeatRun.submissionId)
      ledger.settleBranchReservation({
        branchExecutionId: repeatBranch.executionId,
        requestId: repeatRun.requestId,
        evidence: terminalEvidence(repeatRun.submissionId, repeatSettled.status),
      })
      const repeatHealth = evaluateQuickBranchHealth({
        branchId: repeatBranch.branchId,
        entries: await readTranscript(repeatBranch.conversation),
        asOf: clock,
      })
      check('hang', 'detectRepetitions flags 3 identical failed calls distinctly with zero timing hang findings',
        repeatSettled.status === 'done' && repeatHealth.confirmedHang === false &&
        repeatHealth.findings.length === 0 && repeatHealth.candidates.length === 1 &&
        repeatHealth.candidates[0].operation.tool === 'branch_probe' &&
        repeatHealth.candidates[0].outcome.status === 'failed' &&
        repeatHealth.candidates[0].streak.length === REPEAT_FAILURE_THRESHOLD,
        `candidates ${repeatHealth.candidates.length}, streak ${repeatHealth.candidates[0]?.streak?.length}`)

      // Read the real ledger's own rows: what this path wrote, measured in SQLite rather than asserted about itself. The
      // waiting Task's own row and its event are this scenario's deliberate setup; nothing here is a hang effect.
      const ledgerState = inspectPilotLedger(ledgerDb, { branchExecutionId: hungBranch.executionId })
      check('hang', 'the hang path wrote no hold, Inbox, steer, plan or re-admission row to the real ledger',
        ledgerState.holdEpochs === 0 && ledgerState.taskHolds === 0 && ledgerState.heldSlots === 0 &&
        ledgerState.inboxOffers === 0 && ledgerState.liveReservations === 0 &&
        ledgerState.rows.task_inbox_items === 0 && ledgerState.rows.task_inbox_receipts === 0 &&
        ledgerState.rows.task_steers === 0 && ledgerState.rows.task_notice_claims === 0 &&
        ledgerState.rows.task_conversation_receipts === 0 && ledgerState.rows.task_parent_receipts === 0 &&
        ledgerState.rows.task_plans === 0 && ledgerState.rows.task_plan_steps === 0 &&
        ledgerState.rows.branch_reservations === 4 &&
        ledgerState.branchReservations === 1 && ledgerState.branchTasks === 0,
        JSON.stringify(ledgerState))

      // Close and reopen SQLite Harness to verify replay idempotency across restart.
      await harness.close(context)
      harness = undefined
      const secondProvider = createProvider({ getClock })
      harness = await openHarness(piFile, secondProvider.provider, {
        extraExtensions: [branchProbeExtension],
        now: getClock,
      })
      const replayReport = await reportHungBranch(harness, {
        branchId: hungBranch.branchId,
        finding: atThreshold.primaryFinding,
        outcomeRevision: 1,
        reader: PILOT_READER,
        redact: pilotRedact,
        now: getClock,
        TaskExecution,
        BranchTrace,
        BranchTraceAccess,
        sha,
      })
      const reopenedParent = await harness.conversation(parent.id, context)
      const afterRestartReports = (await committedEntries(reopenedParent)).filter(e => e.kind === BranchHangReport.kind)
      check('hang', 'hang report replay after SQLite restart deduplicates to the first entry with zero model calls',
        replayReport.deduplicated === true && replayReport.reportEntryId === hungReport.reportEntryId &&
        afterRestartReports.length === 1 && secondProvider.calls.length === 0)
    } finally {
      for (const gate of probeGates.values()) gate.resolve()
      try { ledgerDb?.close() } catch { /* already closed */ }
      if (harness) await harness.close(context).catch(() => {})
    }
  })

  await scenario('whole-turn-backstop & slow-inference cancel + undelivered notices never count as ignored before receipt', async () => {
    const dir = await scratchDir('hang-undelivered')
    const piFile = join(dir, 'pi.sqlite')
    const tasksFile = join(dir, 'tasks.sqlite')
    let clock = Date.now() + 10_000
    const getClock = () => clock

    const gates = new Map()
    const slowDurations = new Map()
    const toolCalls = new Map()
    const provider = createProvider({ gates, slowDurations, toolCalls, getClock })
    let harness
    let ledgerDb
    let store

    try {
      harness = await openHarness(piFile, provider.provider, { now: getClock })
      ledgerDb = new DatabaseSync(tasksFile)
      store = openTaskStore(ledgerDb, { maxRunningTasks: 1, maxRunningTasksByProfile: { default: 1 } })
      const ledger = {
        reserved: () => ledgerDb.prepare('SELECT (SELECT COUNT(*) FROM task_ledger WHERE slot_held=1) + (SELECT COUNT(*) FROM branch_reservations WHERE settled_at IS NULL) AS n').get().n,
        reserveBranch: opts => store.reserveBranch({ now: getClock(), ...opts }),
        bindBranchSubmission: opts => store.bindBranchSubmission({ now: getClock(), ...opts }),
        settleBranchReservation: opts => store.settleBranchReservation({ now: getClock(), ...opts }),
      }

      const parent = await newParent(harness)
      const otherParent = await newParent(harness)
      const rootTurn = await parent.submit({ type: 'input', content: 'ROOT:SLOW-INF', requestId: 'turn-slow-root' }, context)
      await rootTurn.wait(context)

      // 1) Confirm detectTiming catches SLOW_INFERENCE_MS (10m) on a slow assistant response while keeping turns distinct.
      const slowBranch = await createBranch(harness, parent, {
        originRequestId: 'turn-slow-root',
        key: 'slow-inf-finding',
        label: 'slow-inf-finding',
      })
      slowDurations.set('BRANCH:SLOW_INF', SLOW_INFERENCE_MS)
      const slowRun = await submitReservedBranch(harness, ledger, slowBranch, {
        prompt: 'BRANCH:SLOW_INF complete slowly',
        label: 'slow-inf-finding',
        profileId: 'default',
      })
      const slowSettled = await waitSubmission(harness, slowRun.submissionId)
      const slowHealth = evaluateQuickBranchHealth({
        branchId: slowBranch.branchId,
        entries: await readTranscript(slowBranch.conversation),
        asOf: clock,
      })
      ledger.settleBranchReservation({
        branchExecutionId: slowBranch.executionId,
        requestId: slowRun.requestId,
        evidence: terminalEvidence(slowRun.submissionId, slowSettled.status),
      })
      check('hang', 'detectTiming detects slow-inference at exact SLOW_INFERENCE_MS threshold',
        slowSettled.status === 'done' && slowHealth.confirmedHang === true &&
        slowHealth.primaryFinding?.kind === 'slow-inference' &&
        slowHealth.timing.inference.longestMs >= SLOW_INFERENCE_MS,
        `kind ${slowHealth.primaryFinding?.kind}, longest ${slowHealth.timing.inference.longestMs}ms`)

      // 2) Live in-flight open turn blocked in provider (no assistant entry committed yet) crossing WHOLE_TURN_BACKSTOP_MS.
      const stuckBranch = await createBranch(harness, parent, {
        originRequestId: 'turn-slow-root',
        key: 'whole-turn-backstop-branch',
        label: 'whole-turn-backstop',
      })
      const streamGate = deferred()
      gates.set('BRANCH:UNINTERRUPTED_BACKSTOP', streamGate)
      const stuckRun = await submitReservedBranch(harness, ledger, stuckBranch, {
        prompt: 'BRANCH:UNINTERRUPTED_BACKSTOP hang inside open turn',
        label: 'whole-turn-backstop',
        profileId: 'default',
      })
      await until(() => provider.entered.has('BRANCH:UNINTERRUPTED_BACKSTOP'), 'in-flight open turn to enter provider')

      // Advance 30 minutes: open turn, whole-turn-backstop not crossed yet.
      clock += 30 * 60_000
      const stuckEntries = await readTranscript(stuckBranch.conversation)
      const midInfHealth = evaluateQuickBranchHealth({
        branchId: stuckBranch.branchId,
        entries: stuckEntries,
        asOf: clock,
      })
      check('hang', 'in-flight open turn at 30m does not prematurely trigger whole-turn-backstop',
        midInfHealth.confirmedHang === false && midInfHealth.timing.turn.last?.open === true &&
        midInfHealth.timing.turn.last?.backstop === false)

      // Advance to WHOLE_TURN_BACKSTOP_MS (2 hours) from turn start: confirmed whole-turn-backstop hang!
      const turnStartedAt = midInfHealth.timing.turn.last.startedAt
      clock = turnStartedAt + WHOLE_TURN_BACKSTOP_MS
      const backstopHealth = evaluateQuickBranchHealth({
        branchId: stuckBranch.branchId,
        entries: stuckEntries,
        asOf: clock,
      })
      check('hang', 'in-flight open turn crossing WHOLE_TURN_BACKSTOP_MS confirms whole-turn-backstop hang',
        backstopHealth.confirmedHang === true && backstopHealth.primaryFinding?.kind === 'whole-turn-backstop',
        `${backstopHealth.primaryFinding?.kind} elapsed ${backstopHealth.timing.turn.last?.elapsedMs}`)

      const stuckCancel = await cancelConfirmedHungBranch({
        harness,
        ledger,
        branch: stuckBranch,
        submissionId: stuckRun.submissionId,
        requestId: stuckRun.requestId,
        finding: backstopHealth.primaryFinding,
        now: getClock,
        TaskExecution,
        terminalEvidence,
        waitSubmission,
      })
      const streamAborted = provider.aborted.has('BRANCH:UNINTERRUPTED_BACKSTOP') &&
        stuckCancel.settled.status === 'unanswered' && stuckCancel.settled.reason === 'aborted'
      check('hang', 'cancelling whole-turn-backstop hang aborts stream signal, settles aborted, and releases #99 slot',
        streamAborted && stuckCancel.reservationReleased === true && ledger.reserved() === 0,
        `signalAborted ${provider.aborted.has('BRANCH:UNINTERRUPTED_BACKSTOP')}, ${stuckCancel.settled.status}/${stuckCancel.settled.reason}, reserved ${ledger.reserved()}`)

      // Report creates an UNDIVERED hang notice on parent Conversation.
      const report = await reportHungBranch(harness, {
        branchId: stuckBranch.branchId,
        finding: backstopHealth.primaryFinding,
        outcomeRevision: 1,
        reader: PILOT_READER,
        redact: pilotRedact,
        now: getClock,
        TaskExecution,
        BranchTrace,
        BranchTraceAccess,
        sha,
      })

      // Attempting to stamp delivery with a forged, wrong-conversation, nonexistent, or pre-notice submission receipt must refuse.
      const otherTurn = await otherParent.submit({ type: 'input', content: 'MAIN:OTHER-CONV', requestId: 'turn-other-conv' }, context)
      await otherTurn.wait(context)

      const providers = [provider]
      const callCount = () => providers.reduce((total, entry) => total + entry.calls.length, 0)
      let opened = { parent, other: otherParent, stuck: stuckBranch.conversation }
      const noticeId = branchNoticeId(sha, stuckBranch.branchId, 1)
      const readNotice = () => harness.snapshot(BranchNoticeState, noticeId, context)
      // Two measurements of the same durable state. A monitor pass may move `monitorChecks` and `lastCheckedAt`; every
      // other field, row, entry, submission and model call here has to be identical afterwards, or the pass had an effect
      // nobody asked for. These are reads of the real store and the real ledger, not constants a check compares to itself.
      const durableView = async () => ({
        notice: noticeIdentity(await readNotice()),
        ledger: inspectPilotLedger(ledgerDb, { branchExecutionId: stuckBranch.executionId }),
        parent: await conversationFold(opened.parent),
        branch: await conversationFold(opened.stuck),
        branchSubmission: await harness.submission(stuckRun.submissionId, context)
          .then(handle => handle.status(context).then(record => `${record.id}:${record.status}`)),
        calls: callCount(),
      })
      const view0 = await durableView()

      clock += 60 * 60_000
      const at1 = clock
      const check1 = await monitorUndeliveredHangNotice(harness, {
        branchId: stuckBranch.branchId,
        entries: await readTranscript(opened.stuck),
        asOf: clock,
        now: getClock,
        sha,
      })
      clock += 3 * 60 * 60_000
      const at2 = clock
      const check2 = await monitorUndeliveredHangNotice(harness, {
        branchId: stuckBranch.branchId,
        entries: await readTranscript(opened.stuck),
        asOf: clock,
        now: getClock,
        sha,
      })
      const rawAfterTwo = await readNotice()
      const view1 = await durableView()
      const kindsIn = fold => fold.entries.reduce((counts, entry) => {
        const kind = entry.split(':')[1]
        counts[kind] = (counts[kind] ?? 0) + 1
        return counts
      }, {})
      check('notice', 'two monitor passes persist only the check itself, with no extra report, trace, turn, call, hold, Inbox or ledger row',
        check1.violations.length === 0 && check2.violations.length === 0 &&
        check1.delivered === false && check2.delivered === false &&
        check1.monitorChecks === 1 && check2.monitorChecks === 2 &&
        rawAfterTwo.monitorChecks === 2 && rawAfterTwo.lastCheckedAt === at2 &&
        JSON.stringify(view1.notice) === JSON.stringify(view0.notice) &&
        view1.notice.delivered === false && view1.notice.deliveryReceiptId === null &&
        JSON.stringify(view1.ledger) === JSON.stringify(view0.ledger) &&
        JSON.stringify(view1.parent) === JSON.stringify(view0.parent) &&
        JSON.stringify(view1.branch) === JSON.stringify(view0.branch) &&
        view1.branchSubmission === view0.branchSubmission &&
        kindsIn(view1.parent)[BranchHangReport.kind] === 1 && kindsIn(view1.parent)[BranchTrace.kind] === 1 &&
        view1.calls === view0.calls &&
        view1.ledger.rows.task_inbox_items === 0 && view1.ledger.holdEpochs === 0 &&
        view1.ledger.liveReservations === 0,
        `checks ${rawAfterTwo.monitorChecks} at ${rawAfterTwo.lastCheckedAt === at2}, reports ${kindsIn(view1.parent)[BranchHangReport.kind]}, calls ${view1.calls - view0.calls}, ${JSON.stringify(view1.ledger.rows)}`)

      // Negative control: a notice that does carry a count with no receipt must be REPORTED, not erased. Without this the
      // "nothing counted it" check above would be indistinguishable from a monitor that cannot see counts at all.
      const controlBranchId = 'control-counted-without-receipt'
      const controlNoticeId = branchNoticeId(sha, controlBranchId, 1)
      await harness.commit(async tx => {
        const notice = await tx.doc(BranchNoticeState, controlNoticeId, null)
        Object.assign(notice, {
          noticeId: controlNoticeId,
          branchId: controlBranchId,
          originConversationId: parent.id,
          delivered: false,
          deliveredAt: null,
          deliverySubmissionId: null,
          deliveryReceiptId: null,
          ignoredCount: 2,
          escalationCount: 1,
          monitorChecks: 0,
          lastCheckedAt: null,
        })
      }, context)
      const controlPass = await monitorUndeliveredHangNotice(harness, {
        branchId: controlBranchId,
        now: getClock,
        sha,
      })
      const controlAfter = await harness.snapshot(BranchNoticeState, controlNoticeId, context)
      check('notice', 'a persisted count with no receipt is reported by the monitor and left on disk, not zeroed',
        controlPass.violations.includes('counted_without_receipt') &&
        controlPass.ignoredCount === 2 && controlPass.escalationCount === 1 &&
        controlAfter.ignoredCount === 2 && controlAfter.escalationCount === 1 &&
        controlAfter.monitorChecks === 1 && controlAfter.delivered === false,
        `violations ${controlPass.violations.join(',')}, persisted ${controlAfter.ignoredCount}/${controlAfter.escalationCount}`)

      const wrongConvStamp = await stampHangNoticeDelivery(harness, {
        branchId: stuckBranch.branchId,
        conversationId: otherParent.id,
        submissionId: otherTurn.id,
        now: getClock,
        sha,
      })
      const forgedStamp = await stampHangNoticeDelivery(harness, {
        branchId: stuckBranch.branchId,
        conversationId: parent.id,
        submissionId: otherTurn.id,
        now: getClock,
        sha,
      })
      const missingStamp = await stampHangNoticeDelivery(harness, {
        branchId: stuckBranch.branchId,
        conversationId: parent.id,
        submissionId: 999_999,
        now: getClock,
        sha,
      })
      const preNoticeStamp = await stampHangNoticeDelivery(harness, {
        branchId: stuckBranch.branchId,
        conversationId: parent.id,
        submissionId: rootTurn.id,
        turnRequestId: 'turn-slow-root',
        now: getClock,
        sha,
      })
      check('notice', 'wrong-conversation, nonexistent, and pre-notice submissions cannot stamp notice delivered',
        wrongConvStamp.stamped === false && wrongConvStamp.reason === 'wrong_conversation' &&
        forgedStamp.stamped === false && forgedStamp.reason === 'receipt_invalid' &&
        missingStamp.stamped === false && missingStamp.reason === 'receipt_invalid' &&
        preNoticeStamp.stamped === false && preNoticeStamp.reason === 'pre_notice_submission' &&
        preNoticeStamp.delivered === false && (preNoticeStamp.deliveryReceiptId ?? null) === null &&
        noticeIdentity(await readNotice()).delivered === false,
        `${wrongConvStamp.reason}/${forgedStamp.reason}/${preNoticeStamp.reason}`)

      // Restart Harness while the notice is STILL undelivered: the check counter and identity must come back from disk.
      await harness.close(context)
      harness = undefined
      const secondProvider = createProvider({ getClock })
      providers.push(secondProvider)
      harness = await openHarness(piFile, secondProvider.provider, { now: getClock })
      opened = {
        parent: await harness.conversation(parent.id, context),
        other: await harness.conversation(otherParent.id, context),
        stuck: await harness.conversation(stuckBranch.conversation.id, context),
      }
      const rawAfterRestart = await readNotice()
      const view2 = await durableView()
      check('notice', 'the undelivered notice and every measured effect come back identical after a SQLite restart',
        rawAfterRestart.monitorChecks === 2 && rawAfterRestart.lastCheckedAt === at2 &&
        check1.lastCheckedAt === at1 &&
        JSON.stringify(view2.notice) === JSON.stringify(view0.notice) &&
        view2.notice.delivered === false && view2.notice.deliverySubmissionId === null &&
        JSON.stringify(view2.ledger) === JSON.stringify(view0.ledger) &&
        JSON.stringify(view2.parent) === JSON.stringify(view0.parent) &&
        JSON.stringify(view2.branch) === JSON.stringify(view0.branch) &&
        view2.branchSubmission === view0.branchSubmission && view2.calls === view0.calls &&
        secondProvider.calls.length === 0,
        `checks ${rawAfterRestart.monitorChecks} at ${rawAfterRestart.lastCheckedAt === at2}, calls ${view2.calls - view0.calls}`)

      clock += 2 * 60 * 60_000
      const at3 = clock
      const check3 = await monitorUndeliveredHangNotice(harness, {
        branchId: stuckBranch.branchId,
        entries: await readTranscript(opened.stuck),
        asOf: clock,
        now: getClock,
        sha,
      })
      const rawAfterThree = await readNotice()
      const view3 = await durableView()
      check('notice', 'a third pass after the restart adds nothing but the check, and no duplicate report or trace',
        check3.monitorChecks === 3 && check3.violations.length === 0 && check3.delivered === false &&
        rawAfterThree.lastCheckedAt === at3 &&
        JSON.stringify(view3.notice) === JSON.stringify(view0.notice) &&
        JSON.stringify(view3.ledger) === JSON.stringify(view0.ledger) &&
        JSON.stringify(view3.parent) === JSON.stringify(view0.parent) &&
        JSON.stringify(view3.branch) === JSON.stringify(view0.branch) &&
        view3.branchSubmission === view0.branchSubmission && view3.calls === view0.calls &&
        kindsIn(view3.parent)[BranchHangReport.kind] === 1 && kindsIn(view3.parent)[BranchTrace.kind] === 1 &&
        view3.ledger.rows.task_inbox_items === 0 && view3.ledger.rows.task_notice_claims === 0 &&
        view3.ledger.holdEpochs === 0 && view3.ledger.taskHolds === 0 && view3.ledger.liveReservations === 0,
        `checks ${check3.monitorChecks}, reports ${kindsIn(view3.parent)[BranchHangReport.kind]}, ledger ${JSON.stringify(view3.ledger.rows)}`)

      // Now parent Conversation admits a real post-notice turn and stamps the notice delivered with its submission receipt.
      const deliverTurn = await opened.parent.submit({
        type: 'input',
        content: 'MAIN:CONSUME-NOTICE',
        requestId: 'turn-consume-hang-notice',
      }, context)
      const deliverSettled = await deliverTurn.wait(context)

      const badRequestIdStamp = await stampHangNoticeDelivery(harness, {
        branchId: stuckBranch.branchId,
        conversationId: opened.parent.id,
        submissionId: deliverTurn.id,
        turnRequestId: 'wrong-request-id',
        now: getClock,
        sha,
      })
      const stamped = await stampHangNoticeDelivery(harness, {
        branchId: stuckBranch.branchId,
        conversationId: opened.parent.id,
        submissionId: deliverTurn.id,
        turnRequestId: 'turn-consume-hang-notice',
        now: getClock,
        sha,
      })
      const replayStamp = await stampHangNoticeDelivery(harness, {
        branchId: stuckBranch.branchId,
        conversationId: opened.parent.id,
        submissionId: deliverTurn.id,
        turnRequestId: 'turn-consume-hang-notice',
        now: getClock,
        sha,
      })

      // After delivery is stamped: wrong-conversation replay is STILL rejected, and a second valid post-notice
      // submission on parent CANNOT overwrite the already-stamped delivery receipt!
      const wrongConvAfterDelivery = await stampHangNoticeDelivery(harness, {
        branchId: stuckBranch.branchId,
        conversationId: opened.other.id,
        submissionId: deliverTurn.id,
        turnRequestId: 'turn-consume-hang-notice',
        now: getClock,
        sha,
      })
      const secondTurn = await opened.parent.submit({
        type: 'input',
        content: 'MAIN:SECOND-POST-NOTICE',
        requestId: 'turn-second-post-notice',
      }, context)
      await secondTurn.wait(context)
      const overwriteAttempt = await stampHangNoticeDelivery(harness, {
        branchId: stuckBranch.branchId,
        conversationId: opened.parent.id,
        submissionId: secondTurn.id,
        turnRequestId: 'turn-second-post-notice',
        now: getClock,
        sha,
      })

      const checkAfterDelivery = await monitorUndeliveredHangNotice(harness, {
        branchId: stuckBranch.branchId,
        entries: await readTranscript(opened.stuck),
        asOf: clock,
        now: getClock,
        sha,
      })
      const ledgerAfterDelivery = inspectPilotLedger(ledgerDb, { branchExecutionId: stuckBranch.executionId })
      check('notice', 'valid parent Conversation submission receipt proves delivery idempotently and rejects mismatch/wrong-conv/overwrite',
        deliverSettled.status === 'done' &&
        badRequestIdStamp.stamped === false && badRequestIdStamp.reason === 'receipt_invalid' &&
        stamped.stamped === true && stamped.delivered === true &&
        stamped.deliverySubmissionId === String(deliverTurn.id) && typeof stamped.deliveryReceiptId === 'string' &&
        replayStamp.alreadyDelivered === true && replayStamp.deliveryReceiptId === stamped.deliveryReceiptId &&
        wrongConvAfterDelivery.stamped === false && wrongConvAfterDelivery.reason === 'wrong_conversation' &&
        overwriteAttempt.stamped === false && overwriteAttempt.reason === 'already_delivered_by_other' &&
        overwriteAttempt.deliverySubmissionId === stamped.deliverySubmissionId &&
        overwriteAttempt.deliveryReceiptId === stamped.deliveryReceiptId &&
        checkAfterDelivery.delivered === true && checkAfterDelivery.ignoredCount === 0 &&
        checkAfterDelivery.escalationCount === 0 && checkAfterDelivery.monitorChecks === 4 &&
        (await committedEntries(opened.parent)).filter(e => e.kind === BranchHangReport.kind).length === 1 &&
        ledgerAfterDelivery.holdEpochs === 0 && ledgerAfterDelivery.taskHolds === 0 &&
        ledgerAfterDelivery.inboxOffers === 0 && ledgerAfterDelivery.liveReservations === 0,
        `receipt ${stamped.deliveryReceiptId?.slice(0, 12)}, wrongConv ${wrongConvAfterDelivery.reason}, overwrite ${overwriteAttempt.reason}, reportId ${report.reportEntryId}`)

      // The receipt itself has to be durable: restart again and re-read the notice, then run one more pass.
      const receiptBeforeRestart = noticeIdentity(await readNotice())
      await harness.close(context)
      harness = undefined
      const thirdProvider = createProvider({ getClock })
      providers.push(thirdProvider)
      harness = await openHarness(piFile, thirdProvider.provider, { now: getClock })
      opened = {
        parent: await harness.conversation(parent.id, context),
        other: await harness.conversation(otherParent.id, context),
        stuck: await harness.conversation(stuckBranch.conversation.id, context),
      }
      const receiptAfterRestart = noticeIdentity(await readNotice())
      clock += 15 * 60_000
      const at5 = clock
      const check5 = await monitorUndeliveredHangNotice(harness, {
        branchId: stuckBranch.branchId,
        entries: await readTranscript(opened.stuck),
        asOf: clock,
        now: getClock,
        sha,
      })
      const rawAfterReceiptRestart = await readNotice()
      const view5 = await durableView()
      check('notice', 'the delivery receipt survives a restart and a later pass advances only the check counter',
        JSON.stringify(receiptAfterRestart) === JSON.stringify(receiptBeforeRestart) &&
        receiptAfterRestart.delivered === true &&
        receiptAfterRestart.deliverySubmissionId === String(deliverTurn.id) &&
        typeof receiptAfterRestart.deliveryReceiptId === 'string' &&
        typeof receiptAfterRestart.deliveredAt === 'number' &&
        check5.delivered === true && check5.violations.length === 0 && check5.monitorChecks === 5 &&
        rawAfterReceiptRestart.lastCheckedAt === at5 &&
        rawAfterReceiptRestart.deliveryReceiptId === receiptAfterRestart.deliveryReceiptId &&
        rawAfterReceiptRestart.deliveredAt === receiptAfterRestart.deliveredAt &&
        view5.notice.ignoredCount === 0 && view5.notice.escalationCount === 0 &&
        (await harness.snapshot(BranchNoticeState, noticeId, context)).ignoredCount === 0 &&
        thirdProvider.calls.length === 0 &&
        kindsIn(view5.parent)[BranchHangReport.kind] === 1 &&
        JSON.stringify(view5.ledger) === JSON.stringify(ledgerAfterDelivery),
        `receipt ${receiptAfterRestart.deliveryReceiptId?.slice(0, 12)} at ${receiptAfterRestart.deliveredAt === receiptBeforeRestart.deliveredAt}, checks ${check5.monitorChecks}, calls ${thirdProvider.calls.length}`)
    } finally {
      for (const gate of gates.values()) gate.resolve()
      try { ledgerDb?.close() } catch { /* already closed */ }
      if (harness) await harness.close(context).catch(() => {})
    }
  })
}
