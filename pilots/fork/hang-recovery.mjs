// Slice 8 (#96): Quick-branch confirmed-hang cancellation & report + undelivered-notice non-escalation.
//
// Isolated prototype inside `pilots/fork/`. Drives:
//   - real Pi Durable `Harness` + `openNodeSqliteStorage` (with an injectable clock `now` so Pi records real durations);
//   - real `src/execution-health.mjs` (`detectTiming`, `detectRepetitions`, `HUNG_TOOL_MS`, `SLOW_INFERENCE_MS`,
//     `WHOLE_TURN_BACKSTOP_MS`);
//   - real `src/task-store.mjs` (`openTaskStore` with `#99` worker + per-profile reservations);
//   - real `src/tool-transcript.mjs` (`conversationTranscript`) + `BranchTraceAccess` grant checks.
//
// Proves:
//   1. Legitimate long tools (e.g. 30 min = 1,800,000 ms) stay distinct from confirmed hangs (`findings: []`) and
//      complete without cancellation.
//   2. A quick branch hitting a confirmed hang (`hung-tool`, `slow-inference`, or `whole-turn-backstop`) cancels ONLY
//      the hung branch via Pi's abort signal, releases its `#99` shared worker/profile reservation (`0` slots leaked),
//      leaves the parent Conversation intact and serving turns, and emits ONE concise report-only summary + authorized
//      trace link (idempotent across concurrent replay and SQLite restart) with ZERO formal escalation ladder steps
//      (0 hold epochs, 0 Task holds, 0 Inbox offers, 0 corrective re-admissions).
//   3. While a parent Conversation has an undelivered hang notice (not yet stamped by a Conversation submission receipt),
//      re-checking health or re-running the monitor NEVER counts the undelivered notice as ignored, NEVER increments
//      escalation counts, and NEVER emits duplicate notices — even across advancing time and SQLite reopen — until a
//      valid parent Conversation submission receipt proves delivery.

import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai'
import { defineDocFamily, defineEntry, defineExtension, defineTool } from '@earendil-works/pi-durable'
import {
  HUNG_TOOL_MS,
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
      : `open turn exceeded backstop (${Math.round((finding.evidence?.elapsedMs ?? finding.thresholdMs) / 60_000)}m)`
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
  const revision = String(outcomeRevision)
  const key = sha(['manolo.branch.hang-report', branchId, revision])
  const noticeId = sha(['manolo.branch.notice', branchId, revision])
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

export async function monitorUndeliveredHangNotice(harness, {
  branchId,
  outcomeRevision = 1,
  entries,
  asOf,
  now = () => Date.now(),
  sha,
}) {
  const health = entries ? evaluateQuickBranchHealth({ branchId, entries, asOf }) : undefined
  const noticeId = sha(['manolo.branch.notice', branchId, String(outcomeRevision)])
  const checkedAt = now()
  return harness.commit(async tx => {
    const notice = await tx.doc(BranchNoticeState, noticeId, null)
    if (notice.noticeId === undefined) throw new Error(`Notice ${noticeId} is missing`)
    notice.monitorChecks = (notice.monitorChecks ?? 0) + 1
    notice.lastCheckedAt = checkedAt
    // Invariant: an undelivered notice (no Conversation submission receipt) is NEVER counted as ignored and NEVER
    // escalates. Quick branches stay report-only after delivery too, so escalationCount remains 0 either way.
    if (notice.delivered !== true) {
      notice.ignoredCount = 0
      notice.escalationCount = 0
    }
    return {
      noticeId: notice.noticeId,
      delivered: notice.delivered === true,
      ignoredCount: notice.ignoredCount,
      escalationCount: notice.escalationCount,
      monitorChecks: notice.monitorChecks,
      deliverySubmissionId: notice.deliverySubmissionId ?? null,
      deliveryReceiptId: notice.deliveryReceiptId ?? null,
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
  const noticeId = sha(['manolo.branch.notice', branchId, String(outcomeRevision)])
  const deliveredAt = now()
  return harness.commit(async tx => {
    const notice = await tx.doc(BranchNoticeState, noticeId, null)
    if (notice.noticeId === undefined) throw new Error(`Notice ${noticeId} is missing`)
    if (notice.delivered === true && notice.deliverySubmissionId === String(submissionId)) {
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
    if (submissionId === undefined || submissionId === null) {
      return { stamped: false, reason: 'receipt_invalid', delivered: notice.delivered === true }
    }
    const submission = await tx.submission(submissionId)
    if (!submission || submission.conversationId !== conversationId ||
      conversationId !== notice.originConversationId ||
      (submission.status !== 'placed' && submission.status !== 'done')) {
      return {
        stamped: false,
        reason: 'receipt_invalid',
        delivered: notice.delivered === true,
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

function inspectFormalEscalationState(ledgerDb, branchExecutionId) {
  const holdEpochs = ledgerDb.prepare('SELECT COALESCE(MAX(hold_epoch), 0) AS n FROM task_ledger').get().n
  const taskHolds = ledgerDb.prepare('SELECT COUNT(*) AS n FROM task_ledger WHERE hold_code IS NOT NULL').get().n
  const inboxOffers = ledgerDb.prepare('SELECT COUNT(*) AS n FROM task_inbox_items').get().n
  const liveReservations = ledgerDb.prepare('SELECT COUNT(*) AS n FROM branch_reservations WHERE settled_at IS NULL').get().n
  const branchReservations = ledgerDb.prepare(
    'SELECT COUNT(*) AS n FROM branch_reservations WHERE branch_execution_id = ?',
  ).get(branchExecutionId).n
  const branchTasks = ledgerDb.prepare('SELECT COUNT(*) AS n FROM task_ledger WHERE id = ?').get(branchExecutionId).n
  return { holdEpochs, taskHolds, inboxOffers, liveReservations, branchReservations, branchTasks }
}

function createProbeExtension({ getClock, probeGates, probeSignals, probeEntered }) {
  const tool = defineTool({
    name: 'branch_probe',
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
      return { output: [{ type: 'text', text: `branch_probe ok at ${getClock()}` }], isError: false }
    },
  })
  return {
    tool,
    extension: defineExtension({ name: 'pilot-branch-probe', tools: [tool] }),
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
    const { tool: branchProbeTool, extension: branchProbeExtension } = createProbeExtension({
      getClock, probeGates, probeSignals, probeEntered,
    })

    const toolCalls = new Map()
    const provider = createProvider({ toolCalls, getClock })
    let harness = await openHarness(piFile, provider.provider, {
      extraExtensions: [branchProbeExtension],
      now: getClock,
    })
    const ledgerDb = new DatabaseSync(tasksFile)
    const store = openTaskStore(ledgerDb, { maxRunningTasks: 3, maxRunningTasksByProfile: { default: 2 } })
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

    let parent
    let hungBranch
    let hungReport
    let legitBranch
    try {
      parent = await newParent(harness)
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
          const msg = fauxAssistantMessage([fauxToolCall('branch_probe', { target: hungTarget })], {
            stopReason: 'toolUse',
            timestamp: clock,
          })
          clock += 100
          return msg
        },
      ])

      legitBranch = await createBranch(harness, parent, {
        originRequestId: 'turn-hang-root',
        key: 'legit-long',
        label: 'legit-long',
        branchTools: [branchProbeTool],
        branchExtensions: [branchProbeExtension],
      })
      hungBranch = await createBranch(harness, parent, {
        originRequestId: 'turn-hang-root',
        key: 'hung-tool',
        label: 'hung-tool',
        branchTools: [branchProbeTool],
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

      // Authority isolation: branch requests carry branch_probe but never parentTool or PARENT_RULES.
      const branchCalls = provider.calls.filter(c => c.marker.startsWith('BRANCH:'))
      check('hang', 'branch probe requests never inherit parent tool or parent rules',
        branchCalls.every(c => c.tools.includes('branch_probe') && !c.tools.includes(parentTool.name) && !c.prompt.includes(PARENT_RULES)))

      // Parent stays completely interactive while both branches hold all #99 slots.
      const mainDuring = await parent.submit({ type: 'input', content: 'MAIN:DURING-HANG', requestId: 'turn-during-hang' }, context)
      const mainDuringSettled = await mainDuring.wait(context)
      check('hang', 'parent Conversation stays intact and serves turns while branches run', mainDuringSettled.status === 'done')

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
      check('hang', 'at 30m both pending tools are observed, not hung, with zero findings',
        legitMidHealth.confirmedHang === false && legitMidHealth.timing.pending[0]?.status === 'observed' &&
        hungMidHealth.confirmedHang === false && hungMidHealth.timing.pending[0]?.status === 'observed')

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
        legitFinalHealth.timing.tools.longest.durationMs >= 1_800_000 && legitRelease.released === true && ledger.reserved() === 1,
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
      check('hang', 'detectTiming keeps 1ms below HUNG_TOOL_MS unconfirmed and confirms hung-tool at exact threshold',
        belowThreshold.confirmedHang === false && belowThreshold.timing.pending[0]?.status === 'observed' &&
        atThreshold.confirmedHang === true && atThreshold.primaryFinding?.kind === 'hung-tool' &&
        atThreshold.timing.pending[0]?.status === 'hung',
        `below ${belowThreshold.timing.pending[0]?.status}, at ${atThreshold.primaryFinding?.kind}`)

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
      const claimedAfterCancel = ledger.claim()
      check('hang', 'confirmed hang cancels ONLY hung branch via abortSignal and releases #99 slot on Pi terminal stop',
        cancellation.cancelled === true && probeSignals.get(hungTarget) === true &&
        probeSignals.get(legitTarget) !== true && cancellation.prematureReleased === false &&
        cancellation.settled.status === 'unanswered' && cancellation.reservationReleased === true &&
        ledger.reserved() === 1 && claimedAfterCancel?.id === waitingTask.id,
        `abortSignal ${probeSignals.get(hungTarget)}, premature ${cancellation.prematureReleased}, claimed ${claimedAfterCancel?.id}`)
      // Discharge waitingTask cleanly so we verify 0 total leaked slots at the end.
      store.cancel('pilot-private', waitingTask.id, getClock())
      store.dischargeAbort({ taskId: waitingTask.id, reason: 'settled', now: getClock() })
      check('hang', 'zero #99 slots leaked after hung branch cancellation', ledger.reserved() === 0, `reserved ${ledger.reserved()}`)

      // Parent remains healthy after branch cancellation.
      const mainAfter = await parent.submit({ type: 'input', content: 'MAIN:AFTER-CANCEL', requestId: 'turn-after-cancel' }, context)
      const mainAfterSettled = await mainAfter.wait(context)
      check('hang', 'parent Conversation serves new turns after hung branch cancellation', mainAfterSettled.status === 'done')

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
      hungReport = rep1.deduplicated === false ? rep1 : rep2
      const parentEntries = await committedEntries(parent)
      const hangReports = parentEntries.filter(e => e.kind === BranchHangReport.kind)
      const branchTraces = parentEntries.filter(e => e.kind === BranchTrace.kind)
      check('hang', 'concurrent hang report emits exactly one report entry and one trace entry with zero model calls',
        rep1.reportEntryId === rep2.reportEntryId && rep1.traceEntryId === rep2.traceEntryId &&
        [rep1.deduplicated, rep2.deduplicated].includes(true) &&
        hangReports.length === 1 && branchTraces.length === 1 && provider.calls.length === callsBeforeReport,
        `reports ${hangReports.length}, traces ${branchTraces.length}, calls ${provider.calls.length - callsBeforeReport}`)

      const reportData = hangReports[0].data
      check('hang', 'report entry is host-only, redacted, report-only, and starts zero formal escalation ladder',
        hangReports[0].model === undefined && reportData.reportOnly === true &&
        !JSON.stringify(reportData).includes(TRACE_SECRET) &&
        reportData.escalation?.ladderStarted === false && reportData.escalation?.holdEpochs === 0 &&
        reportData.escalation?.taskHolds === 0 && reportData.escalation?.inboxOffers === 0 &&
        reportData.escalation?.correctiveReadmissions === 0 && reportData.escalation?.automaticReplans === 0)

      // Authorized trace link opens hung branch via real conversationTranscript() with redaction; stranger refused.
      const authorizedOpen = await openBranchTrace(harness, parent, { entryId: hungReport.traceEntryId, reader: PILOT_READER })
      const strangerOpen = await openBranchTrace(harness, parent, { entryId: hungReport.traceEntryId, reader: OTHER_READER })
      check('hang', 'authorized trace link opens redacted hung branch transcript and refuses unauthorized reader',
        authorizedOpen.opened === true && strangerOpen.opened === false && strangerOpen.reason === 'access_denied' &&
        !JSON.stringify(authorizedOpen.rendered).includes(TRACE_SECRET),
        `auth ${authorizedOpen.opened}, stranger ${strangerOpen.reason}`)

      // Verify zero formal escalation ladder rows directly against real openTaskStore SQLite DB.
      const escalationState = inspectFormalEscalationState(ledgerDb, hungBranch.executionId)
      check('hang', 'real openTaskStore confirms zero hold epochs, zero Task holds, zero Inbox offers, zero re-admissions',
        escalationState.holdEpochs === 0 && escalationState.taskHolds === 0 && escalationState.inboxOffers === 0 &&
        escalationState.liveReservations === 0 && escalationState.branchReservations === 1 && escalationState.branchTasks === 0,
        JSON.stringify(escalationState))

      // Close and reopen SQLite Harness to verify replay idempotency across restart.
      await harness.close(context)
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
      try { ledgerDb.close() } catch { /* already closed */ }
      await harness.close(context).catch(() => {})
    }
  })

  await scenario('uninterrupted slow inference cancels + undelivered notices never count as ignored before receipt', async () => {
    const dir = await scratchDir('hang-undelivered')
    const piFile = join(dir, 'pi.sqlite')
    const tasksFile = join(dir, 'tasks.sqlite')
    let clock = Date.now() + 10_000
    const getClock = () => clock

    const gates = new Map()
    const slowDurations = new Map()
    const toolCalls = new Map()
    const provider = createProvider({ gates, slowDurations, toolCalls, getClock })
    let harness = await openHarness(piFile, provider.provider, { now: getClock })
    const ledgerDb = new DatabaseSync(tasksFile)
    const store = openTaskStore(ledgerDb, { maxRunningTasks: 1, maxRunningTasksByProfile: { default: 1 } })
    const ledger = {
      reserved: () => ledgerDb.prepare('SELECT (SELECT COUNT(*) FROM task_ledger WHERE slot_held=1) + (SELECT COUNT(*) FROM branch_reservations WHERE settled_at IS NULL) AS n').get().n,
      reserveBranch: opts => store.reserveBranch({ now: getClock(), ...opts }),
      bindBranchSubmission: opts => store.bindBranchSubmission({ now: getClock(), ...opts }),
      settleBranchReservation: opts => store.settleBranchReservation({ now: getClock(), ...opts }),
    }

    try {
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

      // 2) Live uninterrupted slow inference (in-flight stream blocked, no assistant entry committed yet).
      const stuckBranch = await createBranch(harness, parent, {
        originRequestId: 'turn-slow-root',
        key: 'uninterrupted-slow',
        label: 'uninterrupted-slow',
      })
      const streamGate = deferred()
      gates.set('BRANCH:UNINTERRUPTED_SLOW', streamGate)
      const stuckRun = await submitReservedBranch(harness, ledger, stuckBranch, {
        prompt: 'BRANCH:UNINTERRUPTED_SLOW hang inside inference',
        label: 'uninterrupted-slow',
        profileId: 'default',
      })
      await until(() => provider.entered.has('BRANCH:UNINTERRUPTED_SLOW'), 'uninterrupted slow inference to enter provider')

      // Advance 30 minutes: open turn, backstop not crossed yet.
      clock += 30 * 60_000
      const stuckEntries = await readTranscript(stuckBranch.conversation)
      const midInfHealth = evaluateQuickBranchHealth({
        branchId: stuckBranch.branchId,
        entries: stuckEntries,
        asOf: clock,
      })
      check('hang', 'in-flight inference at 30m does not prematurely trigger whole-turn backstop',
        midInfHealth.confirmedHang === false && midInfHealth.timing.turn.last?.open === true &&
        midInfHealth.timing.turn.last?.backstop === false)

      // Advance to WHOLE_TURN_BACKSTOP_MS (2 hours) from turn start: confirmed hang!
      const turnStartedAt = midInfHealth.timing.turn.last.startedAt
      clock = turnStartedAt + WHOLE_TURN_BACKSTOP_MS
      const backstopHealth = evaluateQuickBranchHealth({
        branchId: stuckBranch.branchId,
        entries: stuckEntries,
        asOf: clock,
      })
      check('hang', 'uninterrupted inference crossing WHOLE_TURN_BACKSTOP_MS confirms hang',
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
      const streamAborted = provider.aborted.has('BRANCH:UNINTERRUPTED_SLOW') &&
        stuckCancel.settled.status === 'unanswered' && stuckCancel.settled.reason === 'aborted'
      check('hang', 'cancelling uninterrupted slow inference aborts stream signal, settles aborted, and releases #99 slot',
        streamAborted && stuckCancel.reservationReleased === true && ledger.reserved() === 0,
        `signalAborted ${provider.aborted.has('BRANCH:UNINTERRUPTED_SLOW')}, ${stuckCancel.settled.status}/${stuckCancel.settled.reason}, reserved ${ledger.reserved()}`)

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

      // Attempting to stamp delivery with a forged or wrong-conversation submission receipt must refuse.
      const otherTurn = await otherParent.submit({ type: 'input', content: 'MAIN:OTHER-CONV', requestId: 'turn-other-conv' }, context)
      await otherTurn.wait(context)
      const callsBeforeMonitor = provider.calls.length
      clock += 60 * 60_000
      const check1 = await monitorUndeliveredHangNotice(harness, {
        branchId: stuckBranch.branchId,
        entries: await readTranscript(stuckBranch.conversation),
        asOf: clock,
        now: getClock,
        sha,
      })
      clock += 3 * 60 * 60_000
      const check2 = await monitorUndeliveredHangNotice(harness, {
        branchId: stuckBranch.branchId,
        entries: await readTranscript(stuckBranch.conversation),
        asOf: clock,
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
      check('notice', 'wrong-conversation or nonexistent submission receipt cannot stamp notice delivered',
        forgedStamp.stamped === false && forgedStamp.reason === 'receipt_invalid' &&
        missingStamp.stamped === false && missingStamp.reason === 'receipt_invalid' &&
        forgedStamp.delivered === false && forgedStamp.ignoredCount === 0)

      // Restart Harness while notice is STILL undelivered and re-run monitor a 3rd time.
      await harness.close(context)
      const secondProvider = createProvider({ getClock })
      harness = await openHarness(piFile, secondProvider.provider, { now: getClock })
      const reopenedParent = await harness.conversation(parent.id, context)
      const reopenedStuck = await harness.conversation(stuckBranch.conversation.id, context)
      clock += 2 * 60 * 60_000
      const check3 = await monitorUndeliveredHangNotice(harness, {
        branchId: stuckBranch.branchId,
        entries: await readTranscript(reopenedStuck),
        asOf: clock,
        now: getClock,
        sha,
      })

      const reportsBeforeReceipt = (await committedEntries(reopenedParent)).filter(e => e.kind === BranchHangReport.kind)
      const escalationBeforeReceipt = inspectFormalEscalationState(ledgerDb, stuckBranch.executionId)
      check('notice', 'undelivered notice stays ignoredCount=0, escalationCount=0, and emits no duplicates across monitor re-checks and restart',
        check1.delivered === false && check2.delivered === false && check3.delivered === false &&
        check1.ignoredCount === 0 && check2.ignoredCount === 0 && check3.ignoredCount === 0 &&
        check1.escalationCount === 0 && check2.escalationCount === 0 && check3.escalationCount === 0 &&
        check3.monitorChecks === 3 && reportsBeforeReceipt.length === 1 &&
        provider.calls.length === callsBeforeMonitor && secondProvider.calls.length === 0 &&
        escalationBeforeReceipt.holdEpochs === 0 && escalationBeforeReceipt.taskHolds === 0 &&
        escalationBeforeReceipt.inboxOffers === 0,
        `checks ${check3.monitorChecks}, ignored ${check3.ignoredCount}, reports ${reportsBeforeReceipt.length}`)

      // Now parent Conversation admits a real turn and stamps the notice delivered with its submission receipt.
      const deliverTurn = await reopenedParent.submit({
        type: 'input',
        content: 'MAIN:CONSUME-NOTICE',
        requestId: 'turn-consume-hang-notice',
      }, context)
      const deliverSettled = await deliverTurn.wait(context)
      const stamped = await stampHangNoticeDelivery(harness, {
        branchId: stuckBranch.branchId,
        conversationId: reopenedParent.id,
        submissionId: deliverTurn.id,
        turnRequestId: 'turn-consume-hang-notice',
        now: getClock,
        sha,
      })
      const replayStamp = await stampHangNoticeDelivery(harness, {
        branchId: stuckBranch.branchId,
        conversationId: reopenedParent.id,
        submissionId: deliverTurn.id,
        turnRequestId: 'turn-consume-hang-notice',
        now: getClock,
        sha,
      })
      const checkAfterDelivery = await monitorUndeliveredHangNotice(harness, {
        branchId: stuckBranch.branchId,
        entries: await readTranscript(reopenedStuck),
        asOf: clock,
        now: getClock,
        sha,
      })
      const escalationAfterDelivery = inspectFormalEscalationState(ledgerDb, stuckBranch.executionId)
      check('notice', 'valid parent Conversation submission receipt proves delivery idempotently with zero escalation',
        deliverSettled.status === 'done' && stamped.stamped === true && stamped.delivered === true &&
        stamped.deliverySubmissionId === String(deliverTurn.id) && typeof stamped.deliveryReceiptId === 'string' &&
        replayStamp.alreadyDelivered === true && replayStamp.deliveryReceiptId === stamped.deliveryReceiptId &&
        checkAfterDelivery.delivered === true && checkAfterDelivery.ignoredCount === 0 &&
        checkAfterDelivery.escalationCount === 0 && checkAfterDelivery.monitorChecks === 4 &&
        (await committedEntries(reopenedParent)).filter(e => e.kind === BranchHangReport.kind).length === 1 &&
        escalationAfterDelivery.holdEpochs === 0 && escalationAfterDelivery.taskHolds === 0 &&
        escalationAfterDelivery.inboxOffers === 0 && escalationAfterDelivery.liveReservations === 0,
        `receipt ${stamped.deliveryReceiptId?.slice(0, 12)}, checks ${checkAfterDelivery.monitorChecks}, reportId ${report.reportEntryId}`)
    } finally {
      for (const gate of gates.values()) gate.resolve()
      try { ledgerDb.close() } catch { /* already closed */ }
      await harness.close(context).catch(() => {})
    }
  })
}
