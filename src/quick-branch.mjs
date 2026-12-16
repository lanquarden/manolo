// One owner-authorized second opinion per settled Web input. Only the worker holding the
// volume lock may drive this lane. No scheduler, model routing turn or Task is involved.
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { AssistantEntry, configure, UserEntry } from '@earendil-works/pi-durable';
import { BranchTrace, BranchTraceAccess, TaskExecution, digest, resolveEntry } from './branch-trace.mjs';
import { SLOW_INFERENCE_MS } from './execution-health.mjs';

const label = 'second-opinion';
const prompt = 'Give a concise independent second opinion on the preceding user request. State any limitations.';
const instructions = 'Private second opinion. Answer in text only. You have no tools, workspace, memory or authority to act.';
const execution = id => digest(['manolo.branch.execution', id]);
const branch = (reader, turn) => digest([label, reader, turn]);
const request = id => `branch:${label}:${id}`;
const unavailable = { state: 'unavailable' };

export function quickBranches({ harness, ledger, scope, model, thinkingLevel, redact, now = Date.now }) {
  // Pi and the ledger have different commits. Never inspect a pending slot for non-admission
  // while this process could still submit it. Only short storage operations, never model waits.
  let tail = Promise.resolve();
  function serial(fn) {
    const next = tail.then(fn);
    tail = next.catch(() => {});
    return next;
  }

  async function place(tx, turn, key) {
    const input = await tx.submission(turn.submissionId);
    if (!scope || turn.sessionId !== scope || turn.workSessions !== true || turn.isRoom !== false ||
        input?.type !== 'input' || input.requestId !== key || input.status !== 'done' ||
        input.conversationId !== turn.conversationId || !Number.isSafeInteger(input.entry)) return;
    const entry = await tx.entry(UserEntry, input.entry);
    if (entry && UserEntry.is(entry) && entry.conversationId === turn.conversationId) return input.entry;
  }

  async function serve(key, turn, decision) {
    const entryId = await harness.commit(tx => place(tx, turn, key), context);
    if (!entryId) return;
    const id = branch(scope, key);
    const executionId = execution(id);
    const requestId = request(id);
    const conversationId = turn.conversationId;
    const current = await harness.snapshot(TaskExecution, id, context);
    // Hash the same configuration Pi will receive. An old preview must not authorize
    // new capabilities or a different execution budget after a rollout.
    const configuration = {
      model, thinkingLevel: thinkingLevel ?? null, tools: [], modelTools: [], extensions: [],
      cwd: null, instructions, compaction: { enabled: false }, maxTurns: 1,
    };
    const policy = { version: 1, configuration, prompt, watchdogMs: SLOW_INFERENCE_MS };
    const approval = digest([executionId, conversationId, entryId, policy]);
    const preview = { state: 'ready', digest: approval, model: model.modelId };
    if (decision && decision.digest !== (decision.action === 'revoke' ? executionId : approval)) return;
    if (decision?.action === 'revoke') {
      if (!current?.submissionId) return;
      await harness.commit(async tx => {
        const grant = await tx.doc(BranchTraceAccess, id, null);
        if (grant.reader === scope && grant.branchId === id && grant.revokedAt === undefined) {
          grant.revokedAt = now();
          grant.revision++;
        }
      }, context);
      return unavailable;
    }
    if (current?.submissionId) return view(id, key, conversationId, entryId);
    if (ledger.branchReservation(executionId)) return { state: 'failed' };
    if (!decision) return preview;
    if (decision.action !== 'authorize') return;

    // An idle fork has no run. Persist its identity first so even a crash immediately
    // after reservation leaves an exact conversation in which to check the request.
    const forkId = await harness.commit(async tx => {
      const doc = await tx.doc(TaskExecution, id, null);
      if (doc.forkConversationId) return doc.forkConversationId;
      const fork = await tx.forkConversation(conversationId, entryId, { ownership: { kind: 'ownerless' } });
      Object.assign(doc, {
        document: 'branch', branchId: id, executionId, label, status: 'forked',
        origin: { conversationId, turnRequestId: key, entryId }, forkEntryId: entryId, forkConversationId: fork.id,
      });
      return fork.id;
    }, context);
    const fork = await harness.conversation(forkId, context);
    const identity = { branchExecutionId: executionId, requestId };
    const slot = ledger.reserveBranch(identity); // worker default model, charged to the default bucket
    if (!slot.submit) return ['capacity', 'profile'].includes(slot.reason) ? { state: 'busy' } : unavailable;
    try {
      await harness.commit(async tx => {
        const doc = await tx.doc(TaskExecution, id, null);
        const grant = await tx.doc(BranchTraceAccess, id, null);
        const edge = (await tx.conversation(forkId))?.parent;
        if (doc.status !== 'forked' || doc.executionId !== executionId || doc.submissionId !== undefined ||
            edge?.conversationId !== conversationId || edge.at !== entryId || Object.keys(grant).length ||
            await tx.submissionByRequest(forkId, requestId)) throw new Error('Branch conflict');
        await configure(tx, forkId, policy.configuration);
        const submissionId = await fork.admit(tx, { type: 'input', content: policy.prompt, requestId, whenBusy: 'reject' });
        Object.assign(doc, { submissionId, status: 'running', startedAt: now(), reader: scope, approval,
          watchdogMs: policy.watchdogMs });
        // Only this explicit signed decision writes a grant. No completion or replay can grant.
        Object.assign(grant, { branchId: id, reader: scope, originConversationId: conversationId,
          revision: 1, grantedAt: now(), approval });
      }, context);
    } finally {
      // A throw isn't proof of rejection. Re-read the exact request, just as on restart.
      await reconcile(slot.reservation);
    }
    return view(id, key, conversationId, entryId);
  }

  async function view(id, key, conversationId, entryId) {
    const record = await harness.snapshot(TaskExecution, id, context);
    const grant = await harness.snapshot(BranchTraceAccess, id, context);
    const executionId = execution(id);
    if (grant?.reader !== scope || grant.revokedAt !== undefined || grant.branchId !== id ||
        grant.originConversationId !== conversationId || !record?.approval || grant.approval !== record.approval ||
        record.executionId !== executionId || record.origin?.turnRequestId !== key ||
        record.origin.entryId !== entryId || record.origin.conversationId !== conversationId) return unavailable;
    const slot = ledger.branchReservation(executionId);
    if (slot?.submissionId !== String(record.submissionId) || slot.requestId !== request(id)) return unavailable;
    // Never reconstruct a receipt from a reservation alone, even on a duplicate GET.
    if (!record.publication) {
      const receipt = await harness.commit(tx => placedSubmission(tx, record, slot), context);
      if (!receipt || receipt.kind !== 'submission') return unavailable;
      return { state: record.status, executionId };
    }
    const pointer = record.publication.traceEntryId;
    const trace = await resolveEntry(harness, { id: conversationId, quickScope: scope }, pointer, scope);
    if (!trace.opened || trace.executionId !== executionId || trace.turnRequestId !== key) return unavailable;
    return { state: 'published', executionId, entryId: pointer, summary: redact(trace.summary).slice(0, 240) };
  }

  async function placedSubmission(tx, record, slot) {
    const { requestId } = slot;
    const forkId = record.forkConversationId;
    const fork = await tx.conversation(forkId);
    if (!fork?.parent || fork.parent.at !== record.forkEntryId || record.origin.entryId !== record.forkEntryId ||
        fork.parent.conversationId !== record.origin.conversationId) return;
    const input = await tx.submissionByRequest(forkId, requestId);
    if (!input && record.status === 'forked' && record.submissionId === undefined && slot.state === 'pending') {
      return { kind: 'not_admitted', requestId };
    }
    if (input?.type !== 'input' || input.conversationId !== forkId || input.requestId !== requestId ||
        input.id !== record.submissionId || !Number.isSafeInteger(input.entry) ||
        (slot.submissionId !== null && slot.submissionId !== String(input.id))) return;
    return { kind: 'submission', status: input.status, submissionId: input.id, answer: input.answer, entry: input.entry };
  }

  async function reconcile(slot) {
    const { branchExecutionId, requestId } = slot;
    const id = /^branch:second-opinion:([a-f0-9]{64})$/.exec(requestId)?.[1];
    if (!id || execution(id) !== branchExecutionId) return;
    const record = await harness.snapshot(TaskExecution, id, context);
    if (record?.branchId !== id || record.executionId !== branchExecutionId || record.label !== label) return;
    const forkId = record.forkConversationId;
    const result = await harness.commit(tx => placedSubmission(tx, record, slot), context);
    if (!result) return;
    const identity = { branchExecutionId, requestId };
    if (result.kind === 'submission') {
      if (!ledger.bindBranchSubmission({ ...identity, submissionId: result.submissionId }).bound) return;
      if (!['done', 'unanswered'].includes(result.status)) {
        // This is a one-generation, tool-free budget. Abort only this dedicated fork;
        // the next pass still needs terminal Pi evidence before returning its slot.
        if (record.status === 'cancelled' || now() - record.startedAt >= (record.watchdogMs ?? SLOW_INFERENCE_MS)) {
          await harness.commit(async tx => {
            (await tx.doc(TaskExecution, id, null)).status = 'cancelled';
          }, context);
          await (await harness.conversation(forkId, context)).abort(context);
        }
        return;
      }
      // Publish before release. If the worker dies between them, the existing
      // pointer survives and the still-live reservation drives the repair.
      await harness.commit(async tx => {
        const doc = await tx.doc(TaskExecution, id, null);
        if (doc.publication || doc.status !== 'running') return;
        const origin = record.origin;
        const grant = await tx.doc(BranchTraceAccess, id, null);
        const parentInput = await tx.submissionByRequest(origin.conversationId, origin.turnRequestId);
        const answer = result.status === 'done' && Number.isSafeInteger(result.answer) &&
          await tx.entry(AssistantEntry, result.answer);
        const message = answer?.model?.[0];
        if (parentInput?.type !== 'input' || parentInput.entry !== origin.entryId || parentInput.status !== 'done' ||
            !scope || scope !== doc.reader || branch(scope, origin.turnRequestId) !== id ||
            grant.reader !== scope || grant.branchId !== id || grant.originConversationId !== origin.conversationId ||
            grant.revokedAt !== undefined || !doc.approval || grant.approval !== doc.approval ||
            !answer || !AssistantEntry.is(answer) || answer.conversationId !== forkId || answer.id <= result.entry ||
            message?.role !== 'assistant' || message.stopReason !== 'stop') {
          doc.status = 'failed';
          return;
        }
        const text = message.content.filter(part => part.type === 'text').map(part => part.text).join('').trim();
        if (!text) { doc.status = 'failed'; return; }
        const summary = redact(text).slice(0, 240);
        const entry = await tx.appendEntry(BranchTrace, origin.conversationId, { data: {
          branchId: id, executionId: branchExecutionId, originTurnId: origin.turnRequestId,
          originEntryId: origin.entryId, traceConversationId: forkId, outcomeRevision: '1',
        } });
        doc.publication = {
          key: digest(['manolo.branch.publication', id, '1']), outcomeRevision: '1',
          traceEntryId: entry.id, traceConversationId: forkId, summary, publishedAt: now(),
        };
        doc.status = 'published';
      }, context);
    }
    ledger.settleBranchReservation({ ...identity, evidence: result });
  }

  return {
    serve: (...args) => serial(() => serve(...args)),
    sweep: () => serial(async () => {
      for (const slot of ledger.pendingBranchReservations()) {
        try { await reconcile(slot); }
        catch { console.error('Quick branch reconciliation deferred.'); }
      }
    }),
  };
}
