// Isolated, sanitized slow-operation telemetry fixture for Manolo homes.
//
// Sources are limited to supported public APIs:
//  - Pi Roam v1 EntryRecord guards (ToolResultEntry / AssistantEntry) for
//    durable tool elapsed and measured provider request elapsed.
//  - @earendil-works/pi-telemetry's TelemetryStore.findTraces() for
//    pi.ai.request spans.
//
// No payloads, names, credentials, provider/model names, tool names, IDs,
// URLs, message content or error text are read into output. Queue-wait and
// channel-delivery latency have no supported timing API today; they are
// reported as explicit unavailable gaps, never inferred from proxy latency,
// supervisor stdio, send acceptance or wall-clock guesses.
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
export const PROVIDER_SPAN_BASIS = 'provider_request_elapsed_telemetry_span';
export const LATENCY_GAPS = Object.freeze({
  queueWait:
    'No supported API exposes durable submission admission and placement timestamps; queue wait is not inferred from entries, storage internals, proxy latency or supervisor stdio.',
  delivery:
    'No supported API exposes authenticated send and receipt timestamps for channel delivery; delivery latency is not inferred from proxy latency, supervisor stdio or local send acceptance.',
});
export const LATENCY_LIMITS = Object.freeze({
  maxEvents: 64,
  maxEventsCap: 512,
  maxWindowMs: 24 * 60 * 60 * 1000,
  maxEntriesPerScanCap: 4096,
  maxTracesCap: 500,
  maxSpansPerTraceCap: 256,
  counterCap: 1_000_000_000,
});

const DEFAULT_WINDOW_MS = 15 * 60 * 1000;
const DEFAULT_ENTRIES_PER_SCAN = 512;
const DEFAULT_TRACES_PER_SCAN = 100;
const DEFAULT_SPANS_PER_TRACE = 64;
const MAX_REASONABLE_TIMESTAMP = 8_640_000_000_000_000; // Number.MAX_SAFE_INTEGER ms is plenty; far future invalid.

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

function boundedDuration(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  const rounded = Math.round(value);
  if (!Number.isSafeInteger(rounded) || rounded > MAX_REASONABLE_TIMESTAMP) return null;
  return rounded;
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
    maxTraces = DEFAULT_TRACES_PER_SCAN,
    maxSpansPerTrace = DEFAULT_SPANS_PER_TRACE,
  } = options ?? {};
  if (
    enabled !== true ||
    typeof now !== 'function' ||
    !isPositiveInteger(thresholdMs, MAX_REASONABLE_TIMESTAMP) ||
    !isPositiveInteger(windowMs, LATENCY_LIMITS.maxWindowMs) ||
    !isPositiveInteger(maxEvents, LATENCY_LIMITS.maxEventsCap) ||
    !isPositiveInteger(maxEntriesPerScan, LATENCY_LIMITS.maxEntriesPerScanCap) ||
    !isPositiveInteger(maxTraces, LATENCY_LIMITS.maxTracesCap) ||
    !isPositiveInteger(maxSpansPerTrace, LATENCY_LIMITS.maxSpansPerTraceCap)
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
  let truncatedTraces = 0;
  let truncatedSpans = 0;
  let queryFailures = 0;
  let ignoredDeferredPolls = 0;
  let lastProviderScanEnd = null;

  function prune(at) {
    if (events.length === 0) return;
    events = events.filter(event => event.expiresAt > at);
  }

  function recordSample(category, durationMs, basis, observedAt) {
    const bucket = categories[category];
    bucket.observed = bump(bucket.observed);
    if (durationMs > bucket.maxMs) bucket.maxMs = durationMs;
    if (durationMs <= thresholdMs) return;
    bucket.overThreshold = bump(bucket.overThreshold);
    if (events.length >= maxEvents) {
      events.shift();
      droppedEvents = bump(droppedEvents);
    }
    events.push(Object.freeze({ category, durationMs, basis, expiresAt: observedAt + windowMs }));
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
      truncatedInputs: Object.freeze({
        entries: truncatedEntries,
        traces: truncatedTraces,
        spans: truncatedSpans,
      }),
      ignoredDeferredPolls,
      queryFailures,
      limits: Object.freeze({
        maxEvents,
        maxEntriesPerScan,
        maxTraces,
        maxSpansPerTrace,
      }),
    });
  }

  function observeTranscript(entries) {
    const at = timestampNow(now);
    prune(at);
    if (!Array.isArray(entries)) throw invalid();
    const skipped = Math.max(0, entries.length - maxEntriesPerScan);
    if (skipped) truncatedEntries = Math.min(LATENCY_LIMITS.counterCap, truncatedEntries + skipped);
    const selected = skipped ? entries.slice(skipped) : entries;
    for (const entry of selected) {
      if (!entry || typeof entry !== 'object') continue;
      if (ToolResultEntry.is(entry)) {
        const message = Array.isArray(entry.model) && entry.model.length === 1 ? entry.model[0] : undefined;
        if (!message || message.role !== 'toolResult') continue;
        const timestamp = message.timestamp;
        if (!Number.isFinite(timestamp) || timestamp < at - windowMs || timestamp > at + 5000) {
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
        recordSample('toolElapsed', bounded, TOOL_ELAPSED_BASIS, at);
      } else if (AssistantEntry.is(entry)) {
        const message = Array.isArray(entry.model) && entry.model.length === 1 ? entry.model[0] : undefined;
        if (!message || message.role !== 'assistant') continue;
        const timestamp = message.timestamp;
        if (!Number.isFinite(timestamp) || timestamp < at - windowMs || timestamp > at + 5000) {
          categories.providerRequest.stale = bump(categories.providerRequest.stale);
          continue;
        }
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
        recordSample('providerRequest', bounded, PROVIDER_MESSAGE_BASIS, at);
      }
    }
    return report();
  }

  async function observeTelemetry(store) {
    if (!store || typeof store.findTraces !== 'function') throw invalid();
    const at = timestampNow(now);
    prune(at);
    const startMin = at - windowMs;
    let page;
    try {
      page = await store.findTraces({
        name: 'pi.ai.request',
        startMin,
        startMax: at,
        limit: maxTraces,
      });
    } catch {
      queryFailures = bump(queryFailures);
      return report();
    }
    if (!page || !Array.isArray(page.traces)) {
      queryFailures = bump(queryFailures);
      return report();
    }
    if (page.traces.length > maxTraces) {
      truncatedTraces = Math.min(LATENCY_LIMITS.counterCap, truncatedTraces + page.traces.length - maxTraces);
    }
    const traces = page.traces.slice(0, maxTraces);
    const previousEnd = lastProviderScanEnd;
    let seenSpans = 0;
    for (const trace of traces) {
      if (!trace || !Array.isArray(trace.spans)) continue;
      if (trace.spans.length > maxSpansPerTrace) {
        truncatedSpans = Math.min(
          LATENCY_LIMITS.counterCap,
          truncatedSpans + trace.spans.length - maxSpansPerTrace,
        );
      }
      for (const span of trace.spans.slice(0, maxSpansPerTrace)) {
        if (++seenSpans > maxTraces * maxSpansPerTrace) {
          truncatedSpans = bump(truncatedSpans);
          break;
        }
        if (!span || typeof span !== 'object' || typeof span.name !== 'string') continue;
        const started = span.startedMs;
        const ended = span.endedMs;
        if (previousEnd !== null && Number.isFinite(ended) && ended <= previousEnd) continue;
        if (span.name === 'pi.ai.poll') {
          // A deferred poll is not the logical request lifetime.
          ignoredDeferredPolls = bump(ignoredDeferredPolls);
          continue;
        }
        if (span.name !== 'pi.ai.request') continue;
        if (!Number.isFinite(started) || !Number.isFinite(ended) ||
            started < 0 || ended < started || ended > MAX_REASONABLE_TIMESTAMP) {
          categories.providerRequest.invalidDuration = bump(categories.providerRequest.invalidDuration);
          continue;
        }
        const duration = boundedDuration(ended - started);
        if (duration === null) {
          categories.providerRequest.invalidDuration = bump(categories.providerRequest.invalidDuration);
          continue;
        }
        // Only span name and start/end are read. Provider/model/response IDs,
        // attributes, events, links and error text never enter telemetry.
        recordSample('providerRequest', duration, PROVIDER_SPAN_BASIS, at);
      }
    }
    lastProviderScanEnd = at;
    return report();
  }

  function reset() {
    categories.toolElapsed = emptyCategory(TOOL_ELAPSED_BASIS);
    categories.providerRequest = emptyCategory(PROVIDER_MESSAGE_BASIS);
    events = [];
    droppedEvents = 0;
    truncatedEntries = 0;
    truncatedTraces = 0;
    truncatedSpans = 0;
    queryFailures = 0;
    ignoredDeferredPolls = 0;
    lastProviderScanEnd = null;
    return report();
  }

  return Object.freeze({
    observeTranscript,
    observeTelemetry,
    report,
    reset,
  });
}
