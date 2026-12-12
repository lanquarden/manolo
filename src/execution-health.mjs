import { createHash } from 'node:crypto';

// #96, the repetition slice: a read-only projection of real retained Pi operations and outcomes. Nothing here writes a
// ledger, claims a slot, admits a run, calls a model, dispatches a tool or sends a wake. It answers one question from
// evidence Pi already committed: did this execution do the same normalized operation and get the same normalized outcome
// often enough, consecutively, to be worth a person's attention?
//
// The operation is the tool call (name plus a canonical digest of its arguments). The outcome is the tool result (its
// error flag, content and structured diagnostics, with timing excluded). Both are reduced to SHA-256 fingerprints, so the
// report can name a repetition without carrying the arguments, the result text, a path or an Inbox body. A candidate is an
// observation, not a notice: `executionHealthReport` records that no wake was sent and nothing was cancelled.

// The two thresholds #96 starts with. They carry no magnitude word, so they are named in the limit inventory's explicit
// INCLUDE list and classified there; the value is a judgment about when a repetition is worth showing, not a provider or
// transport fact. A threshold crossing produces one candidate per streak, never a notice per repeated operation.
export const REPEAT_FAILURE_THRESHOLD = 3;
export const REPEAT_SUCCESS_THRESHOLD = 10;

export const EXECUTION_HEALTH_SCHEMA = 'manolo.execution-health/v1';
export const REPETITION_CANDIDATE = 'repetition-candidate';

const sha256 = text => createHash('sha256').update(text).digest('hex');
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// A content block is the only place an operation or an outcome can be read from. A malformed shape is not an empty
// successful result: treating it as `[]` would merge materially different errors into one outcome and could mint a streak
// out of corrupt records. Unknown block types stay readable (they are hashed as JSON), but every block must name its type,
// and the types this diagnostic knows must carry the fields that give them meaning.
function validContent(content) {
  if (!Array.isArray(content)) return false;
  return content.every(block => {
    if (!isObject(block) || typeof block.type !== 'string' || block.type === '') return false;
    if (block.type === 'text') return typeof block.text === 'string';
    if (block.type === 'image') return typeof block.data === 'string' && typeof block.mimeType === 'string';
    if (block.type === 'thinking') return typeof block.thinking === 'string';
    return true;
  });
}

// `arguments` is the normalized identity of a call. A call the harness could not parse carries `argumentsError`; treating
// that as the same `null` argument as every other unparsed call would collapse distinct operations into one streak.
function validArguments(block) {
  return block.argumentsError === undefined && isObject(block.arguments);
}

function validDiagnostics(data) {
  if (data === undefined || data === null) return true;
  if (!isObject(data)) return false;
  const diagnostics = data.diagnostics;
  if (diagnostics === undefined) return true;
  return Array.isArray(diagnostics) && diagnostics.every(diagnostic => isObject(diagnostic));
}

// JSON with object keys sorted at every depth, so two argument objects that differ only in key order are the same
// operation. `undefined` becomes `null` instead of disappearing, because a dropped key would merge two different calls.
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  }
  return value === undefined ? null : value;
}

export function fingerprint(value) {
  return sha256(JSON.stringify(canonical(value)));
}

function resultFingerprint(message, diagnostics) {
  return fingerprint({
    isError: message.isError === true,
    content: Array.isArray(message.content) ? message.content : [],
    diagnostics: Array.isArray(diagnostics) ? diagnostics : [],
  });
}

// Read one execution's retained entries - oldest first - into completed operations. A tool call is paired with the result
// entry that names its ID; the operation is placed where its outcome was committed, which is the order Pi retained. A call
// with no result yet is pending (a parked or running run), not an outcome. A call that was left without a result while
// later entries exist, a result with no call, or a block that cannot be read is a gap: the sequence may be incomplete and
// the caller is told so instead of receiving a clean answer it cannot support.
export function operationsFromEntries(entries) {
  const ordered = [];
  let unreadable = 0;
  const seenIds = new Set();
  for (const entry of entries) {
    if (!Number.isSafeInteger(entry?.id)) { unreadable += 1; continue; }
    // A duplicated entry ID is not a second operation: counting it twice could mint a streak out of one committed result.
    if (seenIds.has(entry.id)) { unreadable += 1; continue; }
    seenIds.add(entry.id);
    ordered.push(entry);
  }
  ordered.sort((left, right) => left.id - right.id);
  const pending = new Map();
  const operations = [];
  let orphanResults = 0;

  for (const entry of ordered) {
    const messages = Array.isArray(entry.model) ? entry.model : [];
    if ((entry.kind === 'pi.assistant' || entry.kind === 'pi.tool-result') &&
        (!Array.isArray(entry.model) || entry.model.length === 0)) {
      unreadable += 1;
      continue;
    }
    for (const message of messages) {
      if (!isObject(message)) {
        unreadable += 1;
        continue;
      }
      // An operation is only read from the entry kind that owns that role. A tool call inside some other record is not a
      // committed operation, and a known entry carrying the wrong role is corrupt: both make the history incomplete rather
      // than contributing a plausible-looking step.
      if (entry.kind === 'pi.assistant' && message.role !== 'assistant') { unreadable += 1; continue; }
      if (entry.kind === 'pi.tool-result' && message.role !== 'toolResult') { unreadable += 1; continue; }
      if (message.role === 'assistant' && entry.kind !== 'pi.assistant') { unreadable += 1; continue; }
      if (message.role === 'toolResult' && entry.kind !== 'pi.tool-result') { unreadable += 1; continue; }

      if (message.role === 'assistant') {
        if (!validContent(message.content)) { unreadable += 1; continue; }
        for (const block of message.content) {
          if (block.type !== 'toolCall') continue;
          if (typeof block.id !== 'string' || block.id === '' || typeof block.name !== 'string' || block.name === '' ||
              !validArguments(block)) {
            unreadable += 1;
            continue;
          }
          if (pending.has(block.id)) {
            // A reused call ID cannot be paired twice; losing one silently would let a corrupt record look like a streak.
            unreadable += 1;
            continue;
          }
          pending.set(block.id, {
            entryId: entry.id,
            tool: block.name,
            arguments: fingerprint(block.arguments),
          });
        }
        continue;
      }
      if (message.role !== 'toolResult') continue;
      if (typeof message.toolCallId !== 'string' || message.toolCallId === '') {
        unreadable += 1;
        continue;
      }
      const call = pending.get(message.toolCallId);
      if (!call) {
        orphanResults += 1;
        continue;
      }
      // The result names the tool the call named. When it names a different one - or names something that is not a name at
      // all - the two records contradict each other: pairing them would read one tool's outcome as another tool's and could
      // mint a streak out of inconsistent evidence. A result that omits the name claims nothing (legacy results and the
      // existing unit fixtures carry no `toolName`), so only an explicit contradiction is unreadable.
      if (message.toolName !== undefined && message.toolName !== call.tool) {
        pending.delete(message.toolCallId);
        unreadable += 1;
        continue;
      }
      if (typeof message.isError !== 'boolean' || !validContent(message.content) || !validDiagnostics(entry.data)) {
        // The result exists but cannot be read as an outcome. Drop the pairing so it is not reported as a missing result, and
        // mark the history incomplete instead of guessing an outcome.
        pending.delete(message.toolCallId);
        unreadable += 1;
        continue;
      }
      pending.delete(message.toolCallId);
      operations.push({
        entryId: entry.id,
        callEntryId: call.entryId,
        tool: call.tool,
        arguments: call.arguments,
        outcome: {
          status: message.isError ? 'failed' : 'ok',
          result: resultFingerprint(message, entry.data?.diagnostics),
        },
      });
    }
  }

  const lastEntryId = ordered.at(-1)?.id;
  const missingResults = [...pending.values()].filter(call => lastEntryId !== undefined && call.entryId < lastEntryId).length;
  return {
    operations,
    entries: ordered.length,
    firstEntryId: ordered[0]?.id,
    lastEntryId,
    pendingCalls: pending.size - missingResults,
    missingResults,
    orphanResults,
    unreadable,
  };
}

// A candidate's ID is the durable identity of the crossing: the execution, the normalized pair, and the result entry where
// the streak reached its threshold. Replaying the same history, or restarting and reading the same retained entries again,
// yields the same ID; a later streak of the same pair yields a new one because it crosses at a different entry.
export function repetitionCandidateId(executionId, signature, entryId) {
  return sha256(JSON.stringify([EXECUTION_HEALTH_SCHEMA, executionId, signature, entryId]));
}

function historyOf(scanned, declaredComplete, reason) {
  const issues = [];
  if (declaredComplete === false) issues.push(reason ?? 'the caller declared this history partial');
  if (scanned.missingResults > 0) {
    issues.push(`${scanned.missingResults} tool call(s) have no retained result while later entries exist`);
  }
  if (scanned.orphanResults > 0) issues.push(`${scanned.orphanResults} tool result(s) have no retained tool call`);
  if (scanned.unreadable > 0) issues.push(`${scanned.unreadable} retained entry or tool block could not be read as an operation`);
  return {
    complete: issues.length === 0,
    ...(issues.length > 0 && { reason: issues.join('; ') }),
  };
}

// One execution's report. A streak is consecutive completed operations with the same normalized operation and outcome. Any
// other completed operation resets it; a non-operation entry (a model answer, a compaction record) does not, because it
// changes neither the call nor the result. Exactly one candidate is emitted when a streak reaches its threshold, so
// twenty identical attempts still produce one candidate. Incomplete history is reported on the execution and on every
// candidate: an observed streak is still a fact, but its length and its position in the execution are not claimed as final.
export function detectRepetitions({ id, entries, complete = true, reason } = {}) {
  if (typeof id !== 'string' || id === '') throw new TypeError('every execution needs a stable id');
  if (!Array.isArray(entries)) throw new TypeError('an execution has no retained entries array');
  if (complete !== true && complete !== false) throw new TypeError('an execution must declare its history complete or not');
  if (reason !== undefined && typeof reason !== 'string') throw new TypeError('an execution history reason must be a string');
  const scanned = operationsFromEntries(entries);
  const history = historyOf(scanned, complete, reason);
  const candidates = [];
  let streak;

  for (const operation of scanned.operations) {
    const signature = fingerprint([
      operation.tool, operation.arguments, operation.outcome.status, operation.outcome.result,
    ]);
    const threshold = operation.outcome.status === 'failed' ? REPEAT_FAILURE_THRESHOLD : REPEAT_SUCCESS_THRESHOLD;
    if (streak?.signature === signature) {
      streak.length += 1;
      streak.lastEntryId = operation.entryId;
    } else {
      streak = {
        signature,
        threshold,
        length: 1,
        firstEntryId: operation.entryId,
        lastEntryId: operation.entryId,
      };
    }
    if (streak.length !== threshold) continue;
    candidates.push({
      kind: REPETITION_CANDIDATE,
      id: repetitionCandidateId(id, signature, operation.entryId),
      executionId: id,
      operation: { tool: operation.tool, arguments: operation.arguments },
      outcome: { status: operation.outcome.status, result: operation.outcome.result },
      streak: { threshold, length: threshold },
      evidence: { firstObservedEntryId: streak.firstEntryId, crossingEntryId: operation.entryId },
      history: history.complete ? 'complete' : 'incomplete',
      ...(history.reason !== undefined && { historyReason: history.reason }),
    });
  }

  return {
    executionId: id,
    entries: scanned.entries,
    ...(scanned.firstEntryId !== undefined && { firstEntryId: scanned.firstEntryId }),
    ...(scanned.lastEntryId !== undefined && { lastEntryId: scanned.lastEntryId }),
    operations: scanned.operations.length,
    pendingCalls: scanned.pendingCalls,
    history,
    candidates,
  };
}

// The whole report. It is deliberately one read-only pass over the evidence the caller supplies: there is no state file, no
// ledger row and no claim that a candidate was delivered, because nothing here can deliver one.
export function executionHealthReport(executions) {
  if (!Array.isArray(executions)) throw new TypeError('executions must be an array');
  for (const execution of executions) {
    if (typeof execution?.id !== 'string' || execution.id === '') throw new TypeError('every execution needs a stable id');
  }
  // Two records for one execution would duplicate every candidate identity while looking like two independent observations.
  if (new Set(executions.map(execution => execution.id)).size !== executions.length) {
    throw new TypeError('execution IDs must be unique');
  }
  const reports = executions.map(detectRepetitions);
  const candidates = reports.flatMap(report => report.candidates);
  return {
    schema: EXECUTION_HEALTH_SCHEMA,
    readOnly: true,
    wake: false,
    summary: {
      executions: reports.length,
      entries: reports.reduce((total, report) => total + report.entries, 0),
      operations: reports.reduce((total, report) => total + report.operations, 0),
      candidates: candidates.length,
      incompleteExecutions: reports.filter(report => !report.history.complete).length,
    },
    executions: reports,
    candidates,
  };
}
