// #102's durable association and trace reader. Shared by the pilot and the authorized Web producer. A Task execution,
// a slot reservation, a delegated work session or a Chat turn alone is never evidence of a published fork.
import { createHash } from 'node:crypto';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { defineDocFamily, defineEntry } from '@earendil-works/pi-durable';
import { OWNER_WORKSPACE_LIMITS as LIMITS } from './owner-workspace-contract.mjs';
import { conversationTranscript } from './tool-transcript.mjs';

const family = kind => defineDocFamily({
  kind, scope: 'session', version: 1, family: true, initial: () => ({}), checkpointWhen: () => true,
});
export const TaskExecution = family('manolo.task-execution');
export const BranchTrace = defineEntry('manolo.branch-trace');
export const BranchTraceAccess = family('manolo.branch-trace-access');
export const TRACE_PAGE = LIMITS.branchEntries;

export function tracePage(conversation) {
  return conversation.entries({ order: 'descending' }, TRACE_PAGE, undefined, context);
}

// tx.doc creates a missing document on commit. Roll back that lookup rather than leaving empty records
// behind when a pointer names a missing association or grant.
class MissingTraceDocument extends Error {}

export async function resolveEntry(harness, origin, entryId, reader) {
  try {
    return await harness.commit(async tx =>
      resolveTrace(tx, origin, await tx.entry(BranchTrace, entryId), reader), context);
  } catch (error) {
    if (error instanceof MissingTraceDocument) return refused(error.message);
    throw error;
  }
}

const refused = reason => ({ opened: false, reason });
export const digest = parts => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

// A pointer grants nothing. Both the list and the detail check the same association, exact committed publication,
// Pi fork point and grant inside one transaction. Neither the origin nor the reader comes from a link.
async function resolveTrace(tx, origin, entry, reader) {
  if (!entry || entry.kind !== BranchTrace.kind || entry.conversationId !== origin.id || entry.model !== undefined) {
    return refused('no_trace_entry');
  }
  const data = entry.data ?? {};
  if (typeof data.branchId !== 'string' || !/^[a-f0-9]{64}$/.test(data.branchId)) return refused('no_association');
  const record = await tx.doc(TaskExecution, data.branchId, null);
  if (record.document !== 'branch' || record.branchId !== data.branchId) throw new MissingTraceDocument('no_association');
  const placed = record.origin?.entryId;
  if (record.executionId !== data.executionId || record.executionId !== digest(['manolo.branch.execution', data.branchId]) ||
      record.forkConversationId !== data.traceConversationId || !Number.isSafeInteger(record.forkConversationId) ||
      record.origin?.conversationId !== origin.id || record.origin.turnRequestId !== data.originTurnId ||
      typeof data.originTurnId !== 'string' || !Number.isSafeInteger(placed) ||
      placed !== data.originEntryId || record.forkEntryId !== placed) return refused('association_mismatch');

  const fork = await tx.conversation(record.forkConversationId);
  const input = await tx.submissionByRequest(origin.id, data.originTurnId);
  if (fork?.parent?.conversationId !== origin.id || fork.parent.at !== placed ||
      input?.type !== 'input' || input.entry !== placed) return refused('fork_mismatch');

  const publication = record.publication;
  if (!publication) return refused('uncommitted_outcome');
  if (publication.traceEntryId !== entry.id || publication.traceConversationId !== record.forkConversationId ||
      typeof publication.outcomeRevision !== 'string' || publication.outcomeRevision !== data.outcomeRevision ||
      publication.key !== digest(['manolo.branch.publication', record.branchId, publication.outcomeRevision])) {
    return refused('publication_mismatch');
  }
  const access = await tx.doc(BranchTraceAccess, record.branchId, null);
  if (access.branchId === undefined) throw new MissingTraceDocument('access_denied');
  if (typeof reader !== 'string' || !reader.trim() || access.reader !== reader || access.branchId !== record.branchId ||
      access.revokedAt !== undefined || access.originConversationId !== origin.id ||
      !Number.isSafeInteger(access.revision) || access.revision < 1) return refused('access_denied');

  if (record.label === 'second-opinion' && (origin.quickScope !== reader || record.reader !== reader ||
      !record.approval || record.approval !== access.approval)) return refused('access_denied');

  const submission = Number.isSafeInteger(record.submissionId) && await tx.submission(record.submissionId);
  if (submission?.type !== 'input' || submission.conversationId !== fork.id ||
      submission.requestId !== `branch:${record.label}:${record.branchId}` ||
      !['published', 'cancelled'].includes(record.status) ||
      !(submission.status === 'done' || (record.status === 'cancelled' && submission.status === 'unanswered'))) {
    return refused('association_mismatch');
  }
  return {
    opened: true, branchId: record.branchId, executionId: record.executionId,
    forkConversationId: record.forkConversationId, forkParent: fork.parent,
    originEntryId: placed, turnRequestId: data.originTurnId, outcomeRevision: publication.outcomeRevision,
    summary: publication.summary, status: record.status, publishedAt: publication.publishedAt, revision: access.revision,
  };
}

// Re-read the grant after rendering: a revocation while the page was in flight discards the entire result.
export async function openBranchTrace(harness, origin, { entryId, reader, redact, beforeRender }) {
  const resolve = () => resolveEntry(harness, origin, entryId, reader);
  const resolved = await resolve();
  if (!resolved.opened) return resolved;
  if (beforeRender) await beforeRender();
  const conversation = await harness.conversation(resolved.forkConversationId, context);
  if (!conversation || conversation.id !== resolved.forkConversationId) return refused('fork_unavailable');
  const page = await tracePage(conversation);
  // A fork can legitimately retain the private origin prefix, never a later turn or a sibling's entry.
  if (page.items.some(entry => entry.conversationId !== conversation.id &&
      !(entry.conversationId === origin.id && entry.id <= resolved.originEntryId))) return refused('fork_mismatch');
  const rendered = conversationTranscript(page, redact);
  const confirmed = await resolve();
  if (!confirmed.opened || confirmed.revision !== resolved.revision) return refused('access_changed');
  return { ...confirmed, rendered };
}

// Keep internal association and grant data off the wire. Cancellation after publication retains its pointer;
// the status shown is the branch record's, not a claim that the cancellation stopped the work.
function row(entryId, trace, redact) {
  const time = trace.publishedAt;
  return {
    entryId, executionId: trace.executionId, status: trace.status,
    publishedAt: Number.isSafeInteger(time) && time >= 0 && time <= 8.64e15 ? new Date(time).toISOString() : null,
    summary: typeof trace.summary === 'string' ? redact(trace.summary).slice(0, LIMITS.summary) : '',
  };
}

export async function branchActivity(harness, origin, reader, redact, { entryId, before }) {
  if (entryId !== undefined) {
    if (!origin) return;
    const trace = await openBranchTrace(harness, origin, { entryId, reader, redact });
    if (trace.opened) return { branch: row(entryId, trace, redact), ...trace.rendered };
    return;
  }
  if (!origin) return { branches: [] };
  // There is no trace index. Bound the work even on an empty page: never scan until enough matches turn up.
  if (before === 1) return { branches: [] };
  const page = await harness.commit(tx => tx.scanEntries({
    conversationId: origin.id, order: 'descending', ...(before && { maxEntryId: before - 1 }),
  }, LIMITS.branchEntries), context);
  const candidates = [];
  for (const entry of page.items) {
    if (entry.kind !== BranchTrace.kind) continue;
    const trace = await resolveEntry(harness, origin, entry.id, reader);
    if (trace.opened) candidates.push({ entry, revision: trace.revision });
  }
  // An early row's grant may have changed while later entries were resolved.
  // Read all visible rows under a single final authorization snapshot.
  const branches = candidates.length ? await harness.commit(async tx => {
    const rows = [];
    for (const { entry, revision } of candidates) {
      const current = await resolveTrace(tx, origin, entry, reader);
      if (current.opened && current.revision === revision) rows.push(row(entry.id, current, redact));
    }
    return rows;
  }, context) : [];
  return { branches, ...(page.next && { before: page.items.at(-1).id }) };
}
