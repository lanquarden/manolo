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

// The timing slice's three bounds. They are read from Pi's own retained measurements (an assistant message's
// `timestamp` + `durationMs`, a tool result's `timestamp` + `durationMs`), never from a lease, a read clock or an
// invented event time. Each is a loose backstop, not a provider timeout:
//
// - inference: 10 minutes for one uninterrupted model request. A longer request is worth showing, but reasoning models
//   are legitimately slow and this never stops one.
// - tool: 60 minutes with no committed result. The worker's own bash ceiling is 1800 s, so a legitimate long command is
//   at most half of this; a call still outstanding after an hour is a hang candidate for a person to look at.
// - whole turn: 2 hours from the turn's own user message to its last committed evidence, so a turn that strings together
//   many legitimate operations still has a loose outer backstop. Parallel tools do not add to the inference clock; their
//   overlap is reported separately.
//
// None of these carries a magnitude word, so each is also named in the limit inventory's explicit INCLUDE list and
// classified there. A crossing is a read-only finding: it sends no wake, cancels nothing, holds nothing and takes no slot.
export const SLOW_INFERENCE_MS = 10 * 60_000;
export const HUNG_TOOL_MS = 60 * 60_000;
export const WHOLE_TURN_BACKSTOP_MS = 2 * 60 * 60_000;

export const EXECUTION_HEALTH_SCHEMA = 'manolo.execution-health/v1';
export const EXECUTION_TIMING_SCHEMA = 'manolo.execution-timing/v1';
export const REPETITION_CANDIDATE = 'repetition-candidate';

const sha256 = text => createHash('sha256').update(text).digest('hex');
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// Pi writes a Unix millisecond timestamp and a rounded, non-negative monotonic duration. Anything else - a string, a
// negative, a fraction, a sum that leaves the safe-integer range - is unknown, not a number to clamp or round into a
// plausible one. An unknown measurement is reported as unknown; no clock is invented to fill the gap.
const moment = value => (Number.isSafeInteger(value) && value > 0 ? value : undefined);
const durationOf = value => (Number.isSafeInteger(value) && value >= 0 ? value : undefined);
const endOf = (startedAt, durationMs) => (
  startedAt !== undefined && durationMs !== undefined && Number.isSafeInteger(startedAt + durationMs)
    ? startedAt + durationMs
    : undefined
);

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
// with no result yet is pending (a parked or running run), not an outcome. A result for another call in the same model
// round is a sibling, not later progress, so it does not turn a pending call into a missing one; only a later round - an
// assistant response, a user message or a context reset - does. A call left without a result after such a round, a result
// with no call, or a block that cannot be read is a gap: the sequence may be incomplete and the caller is told so instead
// of receiving a clean answer it cannot support.
const ROUND_BOUNDARIES = new Set(['pi.assistant', 'pi.user', 'pi.compaction', 'pi.reset']);

export function operationsFromEntries(entries) {
  const ordered = [];
  const requests = [];
  const turnStarts = [];
  let lastRoundBoundaryId;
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
    // The newest entry that can begin a later round. A tool result never is one, however many siblings it answers.
    if (ROUND_BOUNDARIES.has(entry.kind)) lastRoundBoundaryId = entry.id;
    if ((entry.kind === 'pi.assistant' || entry.kind === 'pi.tool-result') &&
        (!Array.isArray(entry.model) || entry.model.length === 0)) {
      unreadable += 1;
      continue;
    }
    // A user message is the only trustworthy turn boundary Pi retains. A compaction or reset entry also carries a user
    // message, but it continues an existing turn, so only `pi.user` starts one. An entry with no readable timestamp still
    // starts a turn and is reported with an unknown start, rather than being dropped and hiding a turn.
    if (entry.kind === 'pi.user') {
      for (const message of messages) {
        if (isObject(message) && message.role === 'user') turnStarts.push({ entryId: entry.id, startedAt: moment(message.timestamp) });
      }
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
        const startedAt = moment(message.timestamp);
        const durationMs = durationOf(message.durationMs);
        const endedAt = endOf(startedAt, durationMs);
        requests.push({
          entryId: entry.id,
          ...(startedAt !== undefined && { startedAt }),
          ...(durationMs !== undefined && { durationMs }),
          ...(endedAt !== undefined && { endedAt }),
          ...(typeof message.stopReason === 'string' && { stopReason: message.stopReason }),
        });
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
            callId: block.id,
            tool: block.name,
            arguments: fingerprint(block.arguments),
            // The response ended at this instant, so the call cannot have been issued before it. It is an upper bound on
            // how long the tool has run and a lower bound on how long it has been outstanding - the only start Pi's
            // retained entries can support. A response with no measured duration leaves it unknown.
            ...(endedAt !== undefined && { startedAt: endedAt }),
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
      const resultAt = moment(message.timestamp);
      const toolDurationMs = durationOf(message.durationMs);
      // Two committed timestamps can contradict each other. A result cannot be created before the response that issued the
      // call ended, and a measured runtime cannot begin before that call was issued. The entries are still paired - that is
      // how the caller sees the outcome - but the interval is not a trustworthy timing signal, so it is excluded rather
      // than used to claim an overlap. With no issue time to check against, only an interval before the epoch is impossible.
      let contradiction;
      if (call.startedAt !== undefined && resultAt !== undefined) {
        if (resultAt < call.startedAt) contradiction = 'result-precedes-call';
        else if (toolDurationMs !== undefined && resultAt - toolDurationMs < call.startedAt) contradiction = 'runtime-exceeds-elapsed';
      }
      if (contradiction === undefined && resultAt !== undefined && toolDurationMs !== undefined && resultAt - toolDurationMs < 0) {
        contradiction = 'negative-interval';
      }
      const toolStartedAt = contradiction === undefined && resultAt !== undefined && toolDurationMs !== undefined
        ? resultAt - toolDurationMs
        : undefined;
      operations.push({
        entryId: entry.id,
        callEntryId: call.entryId,
        tool: call.tool,
        arguments: call.arguments,
        outcome: {
          status: message.isError ? 'failed' : 'ok',
          result: resultFingerprint(message, entry.data?.diagnostics),
        },
        // Timing is kept beside the outcome, not inside it: the repetition fingerprint excludes timing, so an otherwise
        // identical operation with a different duration is still the same repetition. `durationMs` is Pi's own measured
        // tool runtime; `interval` exists only when both ends are trustworthy, which is what an overlap may be claimed on.
        timing: {
          ...(call.startedAt !== undefined && { callIssuedAt: call.startedAt }),
          ...(resultAt !== undefined && { resultAt }),
          ...(toolDurationMs !== undefined && { durationMs: toolDurationMs }),
          ...(toolStartedAt !== undefined && { interval: { start: toolStartedAt, end: resultAt } }),
          ...(contradiction !== undefined && { contradiction }),
        },
      });
    }
  }

  const lastEntryId = ordered.at(-1)?.id;
  const remaining = [...pending.values()];
  // A call is still pending only when no later round has begun. Comparing against the newest entry would call a call
  // missing merely because a sibling's result was committed after the assistant entry that issued both of them, which is
  // the normal shape of parallel tool use.
  const stillPending = remaining.filter(call => lastRoundBoundaryId === undefined || call.entryId >= lastRoundBoundaryId);
  const missingResults = remaining.length - stillPending.length;
  return {
    operations,
    entries: ordered.length,
    firstEntryId: ordered[0]?.id,
    lastEntryId,
    requests,
    turnStarts,
    pending: stillPending,
    pendingCalls: stillPending.length,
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

// One code per reason the sequence cannot be read as a whole. A caller that renders the history labels these rather than
// parsing `reason`, which is prose written for a human and may carry a caller-supplied sentence.
const HISTORY_ISSUES = Object.freeze({
  declaredPartial: 'declared-partial',
  missingResults: 'missing-results',
  orphanResults: 'orphan-results',
  unreadable: 'unreadable',
});

export const EXECUTION_HISTORY_ISSUES = Object.freeze(Object.values(HISTORY_ISSUES));

function historyOf(scanned, declaredComplete, reason) {
  const issues = [];
  const reasons = [];
  if (declaredComplete === false) {
    issues.push(HISTORY_ISSUES.declaredPartial);
    reasons.push(reason ?? 'the caller declared this history partial');
  }
  if (scanned.missingResults > 0) {
    issues.push(HISTORY_ISSUES.missingResults);
    reasons.push(`${scanned.missingResults} tool call(s) have no retained result while a later round exists`);
  }
  if (scanned.orphanResults > 0) {
    issues.push(HISTORY_ISSUES.orphanResults);
    reasons.push(`${scanned.orphanResults} tool result(s) have no retained tool call`);
  }
  if (scanned.unreadable > 0) {
    issues.push(HISTORY_ISSUES.unreadable);
    reasons.push(`${scanned.unreadable} retained entry or tool block could not be read as an operation`);
  }
  return {
    complete: issues.length === 0,
    issues,
    ...(reasons.length > 0 && { reason: reasons.join('; ') }),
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

// ---------------------------------------------------------------------------------------------------------------
// The timing slice.
//
// One execution's timing is a read-only projection of measurements Pi already committed: an assistant message's
// `timestamp` (request start) and `durationMs` (the response, measured with a monotonic clock), and a tool result's
// `timestamp` (result created) and `durationMs` (the tool's execution, also monotonic). It never derives a duration from
// entry IDs, a lease, a read clock or the difference between two event times that were not measured as a pair.
//
// Three clocks are kept apart on purpose:
//
//   inference   one uninterrupted model request. Its length is Pi's own `durationMs`; parallel tools do not pause it,
//               extend it or reset it, because they happen after the response ended and are not part of that request.
//   tools       each completed call's measured runtime. Overlap is reported by intersecting those measured intervals, so
//               two tools that legitimately ran in parallel show as overlap instead of inflating wall time or inference.
//   turn        from the turn's own `pi.user` message to its last committed evidence (or, for an open turn, to the
//               caller's explicit `asOf`). A renewed lease is not a progress event and an expired one is not an input: this
//               function receives entries only, so no lease change can start, reset or advance a clock here.
//
// A pending call with no result is a hang candidate only when the caller supplies an explicit observation time and the
// call's own response retained a measured end. Otherwise its waiting time is `unknown` with a reason; the report does not
// guess a start from a read clock, the newest entry or an unrelated timestamp.

function requestTiming(requests) {
  const known = requests.filter(request => request.durationMs !== undefined);
  const totalMs = known.reduce((total, request) => total + request.durationMs, 0);
  const longest = known.reduce((best, request) => (best === undefined || request.durationMs > best.durationMs ? request : best), undefined);
  const slow = known.filter(request => request.durationMs >= SLOW_INFERENCE_MS);
  return {
    // Counted separately from the tools: a long wall time made of many short inferences is not one long inference, and a
    // long tool run is not inference at all.
    requests: requests.length,
    known: known.length,
    unknown: requests.length - known.length,
    totalMs,
    longestMs: longest?.durationMs ?? null,
    ...(longest !== undefined && {
      longest: {
        entryId: longest.entryId,
        durationMs: longest.durationMs,
        ...(longest.startedAt !== undefined && { startedAt: longest.startedAt }),
        ...(longest.endedAt !== undefined && { endedAt: longest.endedAt }),
        ...(longest.stopReason !== undefined && { stopReason: longest.stopReason }),
      },
    }),
    slowRequests: slow.length,
    slow: slow.length > 0,
    thresholdMs: SLOW_INFERENCE_MS,
    ...(slow.length > 0 && {
      // Bounded: the count is the fact, and the longest request carries the evidence a reader can act on. There is no
      // per-request array that would grow with the execution.
      slowEvidence: {
        count: slow.length,
        longestMs: Math.max(...slow.map(request => request.durationMs)),
        firstEntryId: slow[0].entryId,
      },
    }),
  };
}

// Merge measured tool intervals. `totalMs` is the sum of measured runtimes; `wallMs` is the union, so when two calls ran in
// parallel the wall clock is shorter than the sum. Only intervals with both a measured duration and a result timestamp are
// merged. A completed call with no measured runtime is counted as unknown and is not silently treated as zero.
function toolTiming(operations) {
  const completed = operations.length;
  const contradictions = operations.filter(operation => operation.timing?.contradiction !== undefined);
  // Trusted means a measured runtime whose own timestamps did not contradict each other. A contradicted pair keeps its
  // outcome and its evidence, but cannot contribute to a wall, overlap or longest claim.
  const measured = operations.filter(operation => operation.timing?.durationMs !== undefined &&
    operation.timing.contradiction === undefined);
  const intervals = measured.flatMap(operation => (operation.timing.interval
    ? [{ start: operation.timing.interval.start, end: operation.timing.interval.end, tool: operation.tool,
        entryId: operation.entryId, durationMs: operation.timing.durationMs }]
    : []));
  const ordered = [...intervals].sort((left, right) => left.start - right.start || left.end - right.end);
  let wallMs = 0;
  let overlappingCalls = 0;
  let current;
  for (const interval of ordered) {
    if (current === undefined) {
      current = { ...interval };
      continue;
    }
    if (interval.start < current.end) {
      overlappingCalls += 1;
      current.end = Math.max(current.end, interval.end);
      continue;
    }
    wallMs += current.end - current.start;
    current = { ...interval };
  }
  if (current !== undefined) wallMs += current.end - current.start;
  const totalMs = measured.reduce((total, operation) => total + operation.timing.durationMs, 0);
  // Overlap is a claim about the intervals that can be placed on the clock. A measured runtime with no result timestamp
  // contributes to `totalMs` but not to this difference, so it cannot invent an overlap it was never part of.
  const intervalTotalMs = intervals.reduce((total, interval) => total + interval.durationMs, 0);
  const longest = measured.reduce((best, operation) => (best === undefined || operation.timing.durationMs > best.timing.durationMs
    ? operation
    : best), undefined);
  return {
    completed,
    known: measured.length,
    unknown: completed - measured.length - contradictions.length,
    contradictions: contradictions.length,
    ...(contradictions.length > 0 && {
      contradictionEvidence: { firstEntryId: contradictions[0].entryId, kind: contradictions[0].timing.contradiction },
    }),
    unplaced: measured.length - intervals.length,
    // Wall time and overlap are claims about the measured intervals only. When some completed calls have no measured
    // runtime they are lower bounds over what Pi retained, which is why `unknown` travels beside them.
    totalMs,
    intervalTotalMs,
    wallMs,
    overlapMs: Math.max(0, intervalTotalMs - wallMs),
    overlappingCalls,
    overlapping: overlappingCalls > 0,
    ...(longest !== undefined && {
      longest: {
        tool: longest.tool,
        entryId: longest.entryId,
        durationMs: longest.timing.durationMs,
        ...(longest.timing.interval !== undefined && {
          startedAt: longest.timing.interval.start,
          endedAt: longest.timing.interval.end,
        }),
      },
    }),
  };
}

function pendingTiming(pending, asOf) {
  return pending.map(call => {
    const base = { tool: call.tool, callId: call.callId, callEntryId: call.entryId };
    if (asOf === undefined) {
      return {
        ...base,
        startedAt: call.startedAt ?? null,
        waitingMs: null,
        status: 'unknown',
        reason: 'no observation time was supplied, so a pending call has no measured wait',
      };
    }
    if (call.startedAt === undefined) {
      return {
        ...base,
        startedAt: null,
        waitingMs: null,
        status: 'unknown',
        reason: 'the assistant response retained no measured duration, so the call has no trustworthy start',
      };
    }
    if (asOf < call.startedAt) {
      return {
        ...base,
        startedAt: call.startedAt,
        waitingMs: null,
        status: 'unknown',
        reason: 'the observation time precedes the call start',
      };
    }
    const waitingMs = asOf - call.startedAt;
    return {
      ...base,
      startedAt: call.startedAt,
      waitingMs,
      status: waitingMs >= HUNG_TOOL_MS ? 'hung' : 'observed',
      thresholdMs: HUNG_TOOL_MS,
    };
  });
}

function turnTiming(scanned, asOf) {
  const starts = scanned.turnStarts;
  if (starts.length === 0) {
    return { count: 0, last: null, reason: 'no retained user message marks a turn start' };
  }
  const start = starts.at(-1);
  const requests = scanned.requests.filter(request => request.entryId > start.entryId);
  const results = scanned.operations.filter(operation => operation.entryId > start.entryId);
  const lastRequest = requests.at(-1);
  // The turn is open when Pi has not committed a final assistant response: a call with no result, or a response whose
  // stop reason is still `toolUse`. An idle conversation with a finished last turn is not open just because time passed.
  const open = scanned.pending.length > 0 || lastRequest === undefined || lastRequest.stopReason === 'toolUse';
  const evidence = [
    ...requests.flatMap(request => (request.endedAt !== undefined ? [request.endedAt] : [])),
    ...results.flatMap(operation => (operation.timing?.resultAt !== undefined ? [operation.timing.resultAt] : [])),
  ];
  const lastEvidenceAt = evidence.length > 0 ? Math.max(...evidence) : undefined;
  const observedElapsedMs = start.startedAt !== undefined && lastEvidenceAt !== undefined && lastEvidenceAt >= start.startedAt
    ? lastEvidenceAt - start.startedAt
    : null;
  const openElapsedMs = open && asOf !== undefined && start.startedAt !== undefined && asOf >= start.startedAt &&
    (lastEvidenceAt === undefined || asOf >= lastEvidenceAt)
    ? asOf - start.startedAt
    : null;
  let elapsedMs = open ? openElapsedMs : observedElapsedMs;
  // Without an observation time an open turn still crosses the backstop if its committed evidence already has.
  if (open && elapsedMs === null && observedElapsedMs !== null) elapsedMs = observedElapsedMs;
  const backstop = elapsedMs === null ? (open ? null : false) : elapsedMs >= WHOLE_TURN_BACKSTOP_MS;
  let reason;
  if (start.startedAt === undefined) {
    reason = 'the turn user message retained no readable timestamp';
  } else if (open && asOf !== undefined && lastEvidenceAt !== undefined && asOf < lastEvidenceAt) {
    reason = 'the observation time precedes the last committed evidence';
  } else if (open && openElapsedMs === null && asOf === undefined) {
    reason = 'the turn is open and no observation time was supplied; elapsed is measured only to the last committed evidence';
  } else if (lastEvidenceAt === undefined) {
    reason = 'the turn has no committed model or tool timing';
  }
  return {
    count: starts.length,
    last: {
      startEntryId: start.entryId,
      startedAt: start.startedAt ?? null,
      open,
      lastEvidenceAt: lastEvidenceAt ?? null,
      observedElapsedMs,
      openElapsedMs,
      elapsedMs,
      backstop,
      thresholdMs: WHOLE_TURN_BACKSTOP_MS,
      ...(reason !== undefined && { reason }),
    },
  };
}

// One execution's timing. It is a pure read: no lease, no now() default, no cancellation, no hold and no wake. `asOf` is
// the caller's own observation time, required for any pending or open-turn elapsed claim.
export function detectTiming({ id, entries, complete = true, reason, asOf } = {}) {
  if (typeof id !== 'string' || id === '') throw new TypeError('every execution needs a stable id');
  if (!Array.isArray(entries)) throw new TypeError('an execution has no retained entries array');
  if (complete !== true && complete !== false) throw new TypeError('an execution must declare its history complete or not');
  if (reason !== undefined && typeof reason !== 'string') throw new TypeError('an execution history reason must be a string');
  if (asOf !== undefined && (typeof asOf !== 'number' || !Number.isSafeInteger(asOf) || asOf < 0)) {
    throw new TypeError('an observation time must be a non-negative integer of Unix milliseconds');
  }
  const scanned = operationsFromEntries(entries);
  const history = historyOf(scanned, complete, reason);
  const inference = requestTiming(scanned.requests);
  const tools = toolTiming(scanned.operations);
  const pending = pendingTiming(scanned.pending, asOf);
  const turn = turnTiming(scanned, asOf);
  const findings = [];

  if (inference.slow) {
    findings.push({
      kind: 'slow-inference',
      thresholdMs: SLOW_INFERENCE_MS,
      evidence: {
        requests: inference.slowRequests,
        longestMs: inference.slowEvidence.longestMs,
        firstEntryId: inference.slowEvidence.firstEntryId,
        ...(inference.longest !== undefined && { entryId: inference.longest.entryId }),
      },
    });
  }
  for (const call of pending) {
    if (call.status !== 'hung') continue;
    findings.push({
      kind: 'hung-tool',
      thresholdMs: HUNG_TOOL_MS,
      evidence: { tool: call.tool, callEntryId: call.callEntryId, startedAt: call.startedAt, waitingMs: call.waitingMs },
    });
  }
  if (turn.last?.backstop === true) {
    findings.push({
      kind: 'whole-turn-backstop',
      thresholdMs: WHOLE_TURN_BACKSTOP_MS,
      evidence: {
        startEntryId: turn.last.startEntryId,
        elapsedMs: turn.last.elapsedMs,
        open: turn.last.open,
        ...(turn.last.open && asOf !== undefined ? { asOf } : {}),
      },
    });
  }

  return {
    executionId: id,
    entries: scanned.entries,
    ...(scanned.firstEntryId !== undefined && { firstEntryId: scanned.firstEntryId }),
    ...(scanned.lastEntryId !== undefined && { lastEntryId: scanned.lastEntryId }),
    history,
    inference,
    tools,
    pending,
    turn,
    findings: findings.map(finding => ({ ...finding, executionId: id, history: history.complete ? 'complete' : 'incomplete' })),
    ...(history.complete ? {} : { historyReason: history.reason }),
  };
}

export function executionTimingReport(executions, { asOf } = {}) {
  if (!Array.isArray(executions)) throw new TypeError('executions must be an array');
  if (asOf !== undefined && (typeof asOf !== 'number' || !Number.isSafeInteger(asOf) || asOf < 0)) {
    throw new TypeError('an observation time must be a non-negative integer of Unix milliseconds');
  }
  for (const execution of executions) {
    if (typeof execution?.id !== 'string' || execution.id === '') throw new TypeError('every execution needs a stable id');
  }
  if (new Set(executions.map(execution => execution.id)).size !== executions.length) {
    throw new TypeError('execution IDs must be unique');
  }
  const reports = executions.map(execution => detectTiming({ ...execution, asOf }));
  const findings = reports.flatMap(report => report.findings);
  return {
    schema: EXECUTION_TIMING_SCHEMA,
    readOnly: true,
    wake: false,
    cancellation: false,
    leaseInput: false,
    observation: asOf === undefined
      ? { asOf: null, reason: 'no observation time supplied; pending and open-turn elapsed are unknown' }
      : { asOf },
    summary: {
      executions: reports.length,
      entries: reports.reduce((total, report) => total + report.entries, 0),
      requests: reports.reduce((total, report) => total + report.inference.requests, 0),
      unknownRequests: reports.reduce((total, report) => total + report.inference.unknown, 0),
      slowInferenceExecutions: reports.filter(report => report.inference.slow).length,
      completedTools: reports.reduce((total, report) => total + report.tools.completed, 0),
      unknownToolRuntimes: reports.reduce((total, report) => total + report.tools.unknown, 0),
      contradictedToolTimings: reports.reduce((total, report) => total + report.tools.contradictions, 0),
      overlappingExecutions: reports.filter(report => report.tools.overlapping).length,
      pendingCalls: reports.reduce((total, report) => total + report.pending.length, 0),
      hungTools: reports.reduce((total, report) => total + report.pending.filter(call => call.status === 'hung').length, 0),
      backstopExecutions: reports.filter(report => report.findings.some(finding => finding.kind === 'whole-turn-backstop')).length,
      incompleteExecutions: reports.filter(report => !report.history.complete).length,
      findings: findings.length,
    },
    executions: reports,
    findings,
  };
}
