import { MAX_TASK_NOTE } from './view-limits.mjs';
import {
  REPEAT_FAILURE_THRESHOLD,
  REPEAT_SUCCESS_THRESHOLD,
  SLOW_INFERENCE_MS,
  HUNG_TOOL_MS,
  WHOLE_TURN_BACKSTOP_MS,
  detectRepetitions,
  detectTiming,
} from './execution-health.mjs';

// #104, the execution-health half of the Task detail's one authorized read. This module does not detect anything: it hands
// the retained entries the Task detail already read to `src/execution-health.mjs` and projects the two reports into the
// bounded, allowlisted shape the workspace renders. There is no second transcript, no route, no state file and no lease.
//
// The projection is deliberately narrower than the diagnostic reports:
//
//   - no arguments, result text, diagnostics, paths or conversation ID crosses the wire; a candidate carries its tool name,
//     its outcome status, its streak and the two retained entry IDs a reader can find in the same transcript;
//   - a pending call carries its tool and its measured wait, never the command or its output;
//   - a tool name is the only free-form string, and it goes through the worker's own redactor before it is bounded: the
//     transcript row this projection sits beside is redacted, so a name the transcript hides must not survive here;
//   - a turn the page did not retain the start of is `open: null`, never closed: a missing boundary is not evidence that a
//     turn finished;
//   - an incomplete history is a list of codes, not the detector's prose, so a version skew cannot smuggle a sentence into
//     the workspace and the labels live with the view that draws them;
//   - every list is capped and the total travels beside it, so a bounded read never reads as the whole execution.

export const EXECUTION_HEALTH_VIEW_SCHEMA = 'manolo.execution-health-view/v1';
export const MAX_HEALTH_CANDIDATES = 5;
export const MAX_HEALTH_PENDING = 5;
export const MAX_HEALTH_FINDINGS = 5;
export const MAX_HEALTH_TOOL_NAME = 64;

// The largest instant a JavaScript `Date` can represent (8.64e15 ms). The workspace draws a retained timestamp with
// `toISOString()`, which throws outside this range, so a value beyond it is not a time this projection can carry. It is a
// wire bound, not a clock: the instant is emitted as absent instead of being clamped into a plausible-looking one.
export const MAX_HEALTH_TIMESTAMP = 8_640_000_000_000_000;

// The two codes this view adds to the detector's own history issues. They describe the *read*, not the execution: the
// workspace asked only for the newest page, or Pi handed back an entry that names a different conversation.
export const HEALTH_VIEW_HISTORY_ISSUES = Object.freeze(['page-truncated', 'foreign-execution']);
export const HEALTH_VIEW_HOLD_CODES = Object.freeze(['repeated_refusal_hold', 'unexpected_stop_hold', 'context_overflow_hold']);
export const HEALTH_VIEW_PERMITTED_ACTIONS = Object.freeze(['release_hold', 'cancel']);
const FAILURE_CLASS_TOKEN = /^[a-z][a-z0-9_]{0,39}$/;

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// An entry that names another conversation is not this execution's evidence. The detail read applies this same exclusion to
// the transcript rows it projects beside the health panel: a row a fork or a wiring mistake put on this page must not lend
// its tool name, its arguments or its result text to this execution either. An entry that names no conversation (a synthetic
// row, or one written before the field) claims nothing else and is kept.
export function foreignExecutionEntry(entry, conversationId) {
  return isObject(entry) && entry.conversationId !== undefined && entry.conversationId !== conversationId;
}

const count = value => (Number.isSafeInteger(value) && value >= 0 ? value : 0);
// Pi's entry IDs and its measured instants are both positive safe integers, but only an instant has to be a drawable date.
const moment = value => (Number.isSafeInteger(value) && value > 0 ? value : null);
const timestamp = value => (Number.isSafeInteger(value) && value > 0 && value <= MAX_HEALTH_TIMESTAMP ? value : null);
const duration = value => (Number.isSafeInteger(value) && value >= 0 ? value : null);
// The redactor is the process's own, the one the transcript beside this projection uses. A caller that supplies none gets
// the identity, which is what a synthetic fixture wants; the worker always supplies it.
const identity = text => text;

// A tool name is the only free-form string that crosses this projection. It is already visible on the transcript row it
// belongs to, so it is redacted and bounded rather than dropped: losing the name would make the evidence unreadable, and
// keeping the raw text would make this a second place a tool could write - or a second place a secret could leak.
function toolName(value, redact) {
  if (typeof value !== 'string' || value === '') return 'tool';
  const redacted = redact(value);
  const text = typeof redacted === 'string' ? redacted : String(redacted ?? '');
  return text.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, MAX_HEALTH_TOOL_NAME) || 'tool';
}

function candidateView(candidate, redact) {
  return {
    tool: toolName(candidate.operation.tool, redact),
    outcome: candidate.outcome.status,
    streak: count(candidate.streak.length),
    threshold: count(candidate.streak.threshold),
    firstEntryId: moment(candidate.evidence.firstObservedEntryId),
    crossingEntryId: moment(candidate.evidence.crossingEntryId),
    history: candidate.history,
  };
}

function pendingView(call, redact) {
  return {
    tool: toolName(call.tool, redact),
    waitingMs: duration(call.waitingMs),
    status: ['observed', 'hung', 'unknown'].includes(call.status) ? call.status : 'unknown',
    ...(Number.isSafeInteger(call.thresholdMs) && call.thresholdMs > 0 && { thresholdMs: call.thresholdMs }),
  };
}

function holdProjection(raw, redact) {
  if (!isObject(raw) || !HEALTH_VIEW_HOLD_CODES.includes(raw.code)) return undefined;
  if (typeof raw.failureClass !== 'string' || !FAILURE_CLASS_TOKEN.test(raw.failureClass)) return undefined;
  if (typeof raw.at !== 'string' || raw.at.length === 0 || raw.at.length > 40 || Number.isNaN(Date.parse(raw.at))) return undefined;
  if (!Number.isSafeInteger(raw.attempts) || raw.attempts < 0) return undefined;
  const rawReason = typeof raw.reason === 'string' ? raw.reason : '';
  const redacted = redact(rawReason);
  const text = typeof redacted === 'string' ? redacted : String(redacted ?? '');
  const reason = text.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, MAX_TASK_NOTE);
  if (!reason) return undefined;
  return {
    code: raw.code,
    reason,
    at: raw.at,
    failureClass: raw.failureClass,
    attempts: raw.attempts,
    ...(Number.isSafeInteger(raw.epoch) && raw.epoch >= 0 && { epoch: raw.epoch }),
  };
}

function permittedActionsProjection(raw, hasHold) {
  if (!hasHold || !Array.isArray(raw)) return undefined;
  const actions = [...new Set(raw.filter(action => typeof action === 'string' && HEALTH_VIEW_PERMITTED_ACTIONS.includes(action)))];
  return actions.length > 0 ? actions : undefined;
}

// `entries` is the detail's own retained page, in any order: the detector orders by Pi's entry IDs. `truncated` says the
// page did not hold every entry, which makes a streak observed on it a lower bound rather than the execution's whole
// history. `asOf` is the caller's explicit observation time; without one the pending and open-turn waits stay unknown
// instead of being measured against a clock this function would have to invent. `redact` is the worker's own secret
// redactor, applied to the one free-form field that crosses.
export function executionHealthView({ conversationId, entries, truncated = false, asOf, redact = identity, hold, permittedActions } = {}) {
  if (!Number.isSafeInteger(conversationId) || conversationId <= 0) {
    throw new TypeError('an execution health view needs a positive conversation ID');
  }
  if (!Array.isArray(entries)) throw new TypeError('an execution health view needs the retained entries array');
  if (typeof truncated !== 'boolean') throw new TypeError('an execution health view needs an explicit truncated flag');
  if (asOf !== undefined && (!Number.isSafeInteger(asOf) || asOf < 0)) {
    throw new TypeError('an observation time must be a non-negative integer of Unix milliseconds');
  }
  if (typeof redact !== 'function') throw new TypeError('a redactor must be a function');
  // A page that carries another conversation's entry is not this execution's evidence. Those entries are excluded from
  // the detection - a fork or a wiring mistake must not lend its tool name, wait or hung finding to this execution - and
  // the exclusion is stated rather than silent, so the read is marked partial instead of reading as a complete history.
  const foreign = entry => foreignExecutionEntry(entry, conversationId);
  const foreignEntries = entries.some(foreign);
  const evidence = foreignEntries ? entries.filter(entry => !foreign(entry)) : entries;
  const partial = truncated || foreignEntries;
  const issues = [
    ...(truncated ? ['page-truncated'] : []),
    ...(foreignEntries ? ['foreign-execution'] : []),
  ];
  const execution = {
    id: `conversation:${conversationId}`,
    entries: evidence,
    complete: !partial,
    ...(partial && { reason: truncated
      ? 'the detail read retained only the newest entries'
      : 'the detail read retained an entry from another conversation' }),
  };
  const repetition = detectRepetitions(execution);
  const timing = detectTiming({ ...execution, ...(asOf !== undefined && { asOf }) });
  const candidates = repetition.candidates.slice(-MAX_HEALTH_CANDIDATES)
    .map(candidate => candidateView(candidate, redact));
  const pending = timing.pending.slice(0, MAX_HEALTH_PENDING).map(call => pendingView(call, redact));
  const findings = timing.findings.slice(0, MAX_HEALTH_FINDINGS).map(finding => ({
    kind: finding.kind,
    thresholdMs: count(finding.thresholdMs),
  }));
  const normalizedHold = hold === undefined ? undefined : holdProjection(hold, redact);
  const normalizedActions = permittedActionsProjection(permittedActions, normalizedHold !== undefined);
  const historyIssues = [...new Set([...issues, ...repetition.history.issues])];
  const attention = repetition.candidates.length > 0 || timing.findings.length > 0 || normalizedHold !== undefined;
  const status = repetition.entries === 0
    ? 'unavailable'
    : !repetition.history.complete
      ? 'incomplete'
      : attention ? 'attention' : 'observed';

  return {
    schema: EXECUTION_HEALTH_VIEW_SCHEMA,
    status,
    observedAt: timestamp(asOf),
    entries: count(repetition.entries),
    operations: count(repetition.operations),
    firstEntryId: moment(repetition.firstEntryId),
    lastEntryId: moment(repetition.lastEntryId),
    lastEvidenceAt: timestamp(timing.turn.last?.lastEvidenceAt),
    history: {
      complete: repetition.history.complete,
      issues: historyIssues,
      truncated,
      foreignEntries,
    },
    repetition: {
      failureThreshold: REPEAT_FAILURE_THRESHOLD,
      successThreshold: REPEAT_SUCCESS_THRESHOLD,
      totalCandidates: repetition.candidates.length,
      candidates,
    },
    timing: {
      inference: {
        requests: count(timing.inference.requests),
        known: count(timing.inference.known),
        unknown: count(timing.inference.unknown),
        totalMs: count(timing.inference.totalMs),
        longestMs: duration(timing.inference.longestMs),
        slowRequests: count(timing.inference.slowRequests),
        thresholdMs: SLOW_INFERENCE_MS,
      },
      tools: {
        completed: count(timing.tools.completed),
        known: count(timing.tools.known),
        unknown: count(timing.tools.unknown),
        totalMs: count(timing.tools.totalMs),
        wallMs: count(timing.tools.wallMs),
        overlapMs: count(timing.tools.overlapMs),
        overlapping: timing.tools.overlapping === true,
      },
      pending,
      pendingTotal: timing.pending.length,
      turn: {
        // A page that did not retain the turn's own user message cannot say whether that turn is open or closed: a long
        // turn truncated at the detail's page bound is the usual way. That is `null`, not `false`, because a missing
        // boundary is not a closed turn.
        open: timing.turn.last === null ? null : timing.turn.last.open === true,
        elapsedMs: duration(timing.turn.last?.elapsedMs),
        lastEvidenceAt: timestamp(timing.turn.last?.lastEvidenceAt),
        backstop: timing.turn.last?.backstop === true,
        thresholdMs: WHOLE_TURN_BACKSTOP_MS,
      },
      findings,
      findingTotal: timing.findings.length,
      hungToolMs: HUNG_TOOL_MS,
    },
    ...(normalizedHold && { hold: normalizedHold }),
    ...(normalizedActions && { permittedActions: normalizedActions }),
  };
}
