// Isolated, sanitized slow-operation telemetry fixture for Manolo homes.
//
// Supported source: Pi Roam v1 public EntryRecord guards (ToolResultEntry and
// AssistantEntry) from AgentConversation.entries()/ConversationView. No
// payloads, names, credentials, provider/model/tool names, URLs, IDs or error
// text enter the report.
//
// Queue wait and channel delivery have no supported timing API and are
// reported as unavailable gaps. Provider latency is taken only from the
// public AssistantMessage monotonic durationMs; the TelemetryStore query path
// was intentionally removed because TraceQuery.name/startMin match the
// earliest span of a trace, page.cursor is not fully represented here, and an
// arbitrary trace limit can silently miss nested pi.ai.request spans.
import { AssistantEntry, ToolResultEntry } from '@earendil-works/pi-roam/v1';

export const SLOW_THRESHOLD_MS = 180_000;
export const LATENCY_CATEGORIES = Object.freeze([
  'toolElapsed',
  'queueWait',
  'providerRequest',
  'delivery',
]);
export const TOOL_ELAPSED_BASIS = 'durable_elapsed_includes_parks_reruns_downtime';
export const PROVIDER_MESSAGE_BASIS = 'provider_request_elapsed_monotonic_message';
export const LATENCY_GAPS = Object.freeze({
  queueWait:
    'No supported API exposes durable submission admission and placement timestamps; queue wait is not inferred from entries, storage internals, proxy latency or supervisor stdio.',
  delivery:
    'No supported API exposes authenticated send and receipt timestamps for channel delivery; delivery latency is not inferred from proxy latency, supervisor stdio or local send acceptance.',
  providerTelemetryStore:
    'TelemetryStore.findTraces queries filter by earliest trace span and cursor/limit semantics can omit nested pi.ai.request spans; provider latency is sourced only from public AssistantEntry durationMs.',
});
export const LATENCY_LIMITS = Object.freeze({
  maxEvents: 64,
  maxEventsCap: 512,
  maxWindowMs: 24 * 60 * 60 * 1000,
  maxEntriesPerScanCap: 4096,
  counterCap: 1_000_000_000,
});

const DEFAULT_WINDOW_MS = 15 * 60 * 1000;
const DEFAULT_ENTRIES_PER_SCAN = 512;
const MAX_REASONABLE_TIMESTAMP = Number.MAX_SAFE_INTEGER;
const CLOCK_SKEW_MS = 5000;

function invalid() {
  return Error('Latency telemetry unavailable');
}

function isPositiveInteger(value, max) {
  return Number.isSafeInteger(value) && value >= 1 && value <= max;
}

function timestampNow(now) {
  const value = now();
  if (!Number.isSafeInteger(value) || value < 0) throw invalid();
  return value;
}

// Keep fractional monotonic durations exact: 180000.25ms is slower than
// 180000ms and must not be rounded down to a non-slow integer.
function boundedDuration(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  if (value > MAX_REASONABLE_TIMESTAMP) return null;
  return value === 0 ? 0 : value;
}

function emptyCategory(basis) {
  return {
    available: true,
    basis,
    observed: 0,
    overThreshold: 0,
    maxMs: 0,
    missingDuration: 0,
    invalidDuration: 0,
    stale: 0,
  };
}

function bump(counter) {
  return Math.min(LATENCY_LIMITS.counterCap, counter + 1);
}

export function createLatencyTelemetry(options = {}) {
  const {
    enabled = false,
    now = Date.now,
    thresholdMs = SLOW_THRESHOLD_MS,
    windowMs = DEFAULT_WINDOW_MS,
    maxEvents = LATENCY_LIMITS.maxEvents,
    maxEntriesPerScan = DEFAULT_ENTRIES_PER_SCAN,
  } = options ?? {};
  if (
    enabled !== true ||
    typeof now !== 'function' ||
    !isPositiveInteger(thresholdMs, MAX_REASONABLE_TIMESTAMP) ||
    !isPositiveInteger(windowMs, LATENCY_LIMITS.maxWindowMs) ||
    !isPositiveInteger(maxEvents, LATENCY_LIMITS.maxEventsCap) ||
    !isPositiveInteger(maxEntriesPerScan, LATENCY_LIMITS.maxEntriesPerScanCap)
  ) {
    throw invalid();
  }

  const categories = {
    toolElapsed: emptyCategory(TOOL_ELAPSED_BASIS),
    providerRequest: emptyCategory(PROVIDER_MESSAGE_BASIS),
    queueWait: Object.freeze({ available: false, reason: LATENCY_GAPS.queueWait }),
    delivery: Object.freeze({ available: false, reason: LATENCY_GAPS.delivery }),
  };
  let events = [];
  let droppedEvents = 0;
  let truncatedEntries = 0;

  function prune(at) {
    if (events.length === 0) return;
    events = events.filter(event => event.expiresAt > at);
  }

  function recordSample(category, durationMs, basis, completedAt) {
    const bucket = categories[category];
    bucket.observed = bump(bucket.observed);
    if (durationMs > bucket.maxMs) bucket.maxMs = durationMs;
    if (!(durationMs > thresholdMs)) return;
    bucket.overThreshold = bump(bucket.overThreshold);
    if (events.length >= maxEvents) {
      events.shift();
      droppedEvents = bump(droppedEvents);
    }
    events.push(Object.freeze({ category, durationMs, basis, expiresAt: completedAt + windowMs }));
  }

  function report() {
    prune(timestampNow(now));
    const copy = category => {
      if (!category.available) return { available: false, reason: category.reason };
      return {
        available: true,
        basis: category.basis,
        observed: category.observed,
        overThreshold: category.overThreshold,
        maxMs: category.maxMs,
        missingDuration: category.missingDuration,
        invalidDuration: category.invalidDuration,
        stale: category.stale,
      };
    };
    return Object.freeze({
      thresholdMs,
      windowMs,
      categories: Object.freeze({
        toolElapsed: copy(categories.toolElapsed),
        providerRequest: copy(categories.providerRequest),
        queueWait: copy(categories.queueWait),
        delivery: copy(categories.delivery),
      }),
      samples: Object.freeze(events.map(({ category, durationMs, basis }) =>
        Object.freeze({ category, durationMs, basis }))),
      droppedEvents,
      truncatedInputs: Object.freeze({ entries: truncatedEntries }),
      limits: Object.freeze({ maxEvents, maxEntriesPerScan }),
    });
  }

  function observeTranscript(entries) {
    const at = timestampNow(now);
    prune(at);
    if (!Array.isArray(entries)) throw invalid();
    const skipped = Math.max(0, entries.length - maxEntriesPerScan);
    if (skipped) truncatedEntries = Math.min(LATENCY_LIMITS.counterCap, truncatedEntries + skipped);
    const selected = skipped ? entries.slice(skipped) : entries;
    const windowStart = at - windowMs;
    for (const entry of selected) {
      if (!entry || typeof entry !== 'object') continue;
      if (ToolResultEntry.is(entry)) {
        const message = Array.isArray(entry.model) && entry.model.length === 1 ? entry.model[0] : undefined;
        if (!message || message.role !== 'toolResult') continue;
        // ToolResultMessage.timestamp is result creation (completion) time.
        const completedAt = message.timestamp;
        if (!Number.isFinite(completedAt) || completedAt <= windowStart || completedAt > at + CLOCK_SKEW_MS) {
          categories.toolElapsed.stale = bump(categories.toolElapsed.stale);
          continue;
        }
        const duration = message.durationMs;
        if (duration === undefined) {
          categories.toolElapsed.missingDuration = bump(categories.toolElapsed.missingDuration);
          continue;
        }
        const bounded = boundedDuration(duration);
        if (bounded === null) {
          categories.toolElapsed.invalidDuration = bump(categories.toolElapsed.invalidDuration);
          continue;
        }
        // durationMs is Durable's elapsed from task start to settle, including
        // parks, reruns and downtime; it is not active execution time only.
        recordSample('toolElapsed', bounded, TOOL_ELAPSED_BASIS, completedAt);
      } else if (AssistantEntry.is(entry)) {
        const message = Array.isArray(entry.model) && entry.model.length === 1 ? entry.model[0] : undefined;
        if (!message || message.role !== 'assistant') continue;
        const startedAt = message.timestamp;
        const duration = message.durationMs;
        if (duration === undefined) {
          // Legacy or deferred-fetched responses have no measured duration;
          // never substitute proxy, queue or wall-clock guesses.
          categories.providerRequest.missingDuration = bump(categories.providerRequest.missingDuration);
          continue;
        }
        const bounded = boundedDuration(duration);
        if (bounded === null) {
          categories.providerRequest.invalidDuration = bump(categories.providerRequest.invalidDuration);
          continue;
        }
        // AssistantMessage.timestamp is request start; completion is start +
        // monotonic duration. A long response that started before the window
        // but completed inside it is still a recent completed observation.
        const completedAt = startedAt + bounded;
        if (!Number.isFinite(startedAt) || !Number.isFinite(completedAt) ||
            completedAt <= windowStart || completedAt > at + CLOCK_SKEW_MS) {
          categories.providerRequest.stale = bump(categories.providerRequest.stale);
          continue;
        }
        recordSample('providerRequest', bounded, PROVIDER_MESSAGE_BASIS, completedAt);
      }
    }
    return report();
  }

  function reset() {
    categories.toolElapsed = emptyCategory(TOOL_ELAPSED_BASIS);
    categories.providerRequest = emptyCategory(PROVIDER_MESSAGE_BASIS);
    events = [];
    droppedEvents = 0;
    truncatedEntries = 0;
    return report();
  }

  return Object.freeze({ observeTranscript, report, reset });
}
