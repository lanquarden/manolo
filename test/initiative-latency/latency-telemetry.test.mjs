import assert from 'node:assert/strict';
import test from 'node:test';
import { AssistantEntry, ToolResultEntry } from '@earendil-works/pi-roam/v1';
import {
  LATENCY_GAPS,
  LATENCY_LIMITS,
  PROVIDER_MESSAGE_BASIS,
  PROVIDER_SPAN_BASIS,
  SLOW_THRESHOLD_MS,
  TOOL_ELAPSED_BASIS,
  createLatencyTelemetry,
} from './latency-telemetry.mjs';

const SECRETS = [
  'secret-payload-text',
  'secret-tool-name',
  'secret-provider-name',
  'secret-model-name',
  'secret-response-id',
  'secret-error-message',
  'secret-entry-id',
  'secret-conversation-id',
  'secret-person-id',
];

function addForbiddenGetters(object, fields) {
  for (const [key, value] of Object.entries(fields)) {
    Object.defineProperty(object, key, {
      enumerable: true,
      get() { throw Error(`telemetry read forbidden field ${key}`); },
    });
  }
  return object;
}

function toolEntry({ durationMs, timestamp }) {
  const message = { role: 'toolResult', timestamp };
  if (durationMs !== undefined) Object.defineProperty(message, 'durationMs', { value: durationMs, enumerable: true });
  addForbiddenGetters(message, {
    toolName: 'secret-tool-name',
    toolCallId: 'secret-tool-call-id',
    content: 'secret-payload-text',
    details: 'secret-details',
    nestedCalls: 'secret-nested',
    isError: 'secret-error',
  });
  return addForbiddenGetters({ kind: ToolResultEntry.kind, model: [message] }, {
    id: 'secret-entry-id',
    conversationId: 'secret-conversation-id',
    byTaskId: 'secret-task-id',
    data: 'secret-data',
  });
}

function assistantEntry({ durationMs, timestamp }) {
  const message = { role: 'assistant', timestamp };
  if (durationMs !== undefined) Object.defineProperty(message, 'durationMs', { value: durationMs, enumerable: true });
  addForbiddenGetters(message, {
    content: 'secret-payload-text',
    usage: 'secret-usage',
    provider: 'secret-provider-name',
    model: 'secret-model-name',
    responseId: 'secret-response-id',
    errorMessage: 'secret-error-message',
    stopReason: 'secret-stop-reason',
  });
  return addForbiddenGetters({ kind: AssistantEntry.kind, model: [message] }, {
    id: 'secret-entry-id',
    conversationId: 'secret-conversation-id',
    byTaskId: 'secret-task-id',
    data: 'secret-data',
  });
}

function span(name, startedMs, endedMs) {
  return addForbiddenGetters({ name, startedMs, endedMs }, {
    id: 'secret-span-id',
    traceId: 'secret-trace-id',
    parentId: 'secret-parent-id',
    attributes: 'secret-attributes',
    events: 'secret-events',
    links: 'secret-links',
    status: 'secret-status',
  });
}

function telemetryStore(traces, queries = []) {
  const store = {
    async findTraces(query) {
      queries.push(query);
      return { traces };
    },
  };
  return { store, queries };
}

test('disabled by default; sanitized report labels durable tool elapsed and unavailable gaps precisely', () => {
  assert.throws(() => createLatencyTelemetry(), /unavailable/);
  for (const bad of [
    { enabled: true, thresholdMs: 0 },
    { enabled: true, windowMs: 0 },
    { enabled: true, maxEvents: 0 },
    { enabled: true, maxEvents: LATENCY_LIMITS.maxEventsCap + 1 },
    { enabled: true, maxEntriesPerScan: LATENCY_LIMITS.maxEntriesPerScanCap + 1 },
    { enabled: true, maxTraces: LATENCY_LIMITS.maxTracesCap + 1 },
    { enabled: true, maxSpansPerTrace: LATENCY_LIMITS.maxSpansPerTraceCap + 1 },
    { enabled: true, windowMs: LATENCY_LIMITS.maxWindowMs + 1 },
  ]) assert.throws(() => createLatencyTelemetry({ now: () => 1000, ...bad }), /unavailable/);

  const telemetry = createLatencyTelemetry({ enabled: true, now: () => 1_000_000 });
  const report = telemetry.report();
  assert.equal(report.thresholdMs, SLOW_THRESHOLD_MS);
  assert.equal(Object.isFrozen(report), true);
  assert.equal(report.categories.toolElapsed.basis, TOOL_ELAPSED_BASIS);
  assert.match(report.categories.toolElapsed.basis, /durable_elapsed_includes_parks_reruns_downtime/);
  assert.equal(report.categories.providerRequest.basis, PROVIDER_MESSAGE_BASIS);
  assert.deepEqual(report.categories.queueWait, { available: false, reason: LATENCY_GAPS.queueWait });
  assert.deepEqual(report.categories.delivery, { available: false, reason: LATENCY_GAPS.delivery });
  assert.match(report.categories.queueWait.reason, /No supported API exposes/);
  assert.match(report.categories.delivery.reason, /not inferred from proxy latency/);
  assert.deepEqual(report.samples, []);
});

test('transcript entries emit only >180s numeric samples and never read names, payloads or IDs', () => {
  let now = 10_000_000;
  const telemetry = createLatencyTelemetry({ enabled: true, now: () => now });
  const entries = [
    toolEntry({ durationMs: 180_000, timestamp: now }), // boundary is not >180s
    toolEntry({ durationMs: 180_001, timestamp: now }),
    toolEntry({ durationMs: 900_000, timestamp: now }),
    assistantEntry({ durationMs: 180_002, timestamp: now }),
    assistantEntry({ durationMs: 180_000, timestamp: now }),
    assistantEntry({ timestamp: now }), // legacy/deferred missing duration -> gap count, not guess
    toolEntry({ durationMs: 400_000, timestamp: now - 16 * 60 * 1000 }),
  ];
  const report = telemetry.observeTranscript(entries);
  assert.equal(report.categories.toolElapsed.observed, 3);
  assert.equal(report.categories.toolElapsed.overThreshold, 2);
  assert.equal(report.categories.toolElapsed.maxMs, 900_000);
  assert.equal(report.categories.toolElapsed.missingDuration, 0);
  assert.equal(report.categories.toolElapsed.stale, 1);
  assert.equal(report.categories.providerRequest.observed, 2);
  assert.equal(report.categories.providerRequest.overThreshold, 1);
  assert.equal(report.categories.providerRequest.maxMs, 180_002);
  assert.equal(report.categories.providerRequest.missingDuration, 1);
  assert.deepEqual(report.samples, [
    { category: 'toolElapsed', durationMs: 180_001, basis: TOOL_ELAPSED_BASIS },
    { category: 'toolElapsed', durationMs: 900_000, basis: TOOL_ELAPSED_BASIS },
    { category: 'providerRequest', durationMs: 180_002, basis: PROVIDER_MESSAGE_BASIS },
  ]);
  const serialized = JSON.stringify(report);
  for (const secret of SECRETS) assert.equal(serialized.includes(secret), false, secret);

  // Invalid/missing durations are counted but never become samples or errors.
  const second = telemetry.observeTranscript([
    toolEntry({ durationMs: -1, timestamp: now }),
    toolEntry({ durationMs: Number.NaN, timestamp: now }),
    toolEntry({ durationMs: 200_000, timestamp: now + 6000 }),
    assistantEntry({ durationMs: Infinity, timestamp: now }),
  ]);
  assert.equal(second.categories.toolElapsed.invalidDuration, 2);
  assert.equal(second.categories.toolElapsed.stale, 2);
  assert.equal(second.categories.providerRequest.invalidDuration, 1);
});

test('controlled clock expires samples but keeps bounded counters; maxEvents drops oldest with count', () => {
  let now = 50_000_000;
  const windowMs = 60_000;
  const telemetry = createLatencyTelemetry({
    enabled: true, now: () => now, windowMs, maxEvents: 2,
  });
  const report1 = telemetry.observeTranscript([
    toolEntry({ durationMs: 200_000, timestamp: now }),
    toolEntry({ durationMs: 250_000, timestamp: now }),
    toolEntry({ durationMs: 300_000, timestamp: now }),
  ]);
  assert.deepEqual(report1.samples.map(sample => sample.durationMs), [250_000, 300_000]);
  assert.equal(report1.droppedEvents, 1);
  assert.equal(report1.categories.toolElapsed.observed, 3);
  assert.equal(report1.categories.toolElapsed.overThreshold, 3);

  now += windowMs; // at exact window boundary sample expires (strictly > now retained)
  const expired = telemetry.report();
  assert.deepEqual(expired.samples, []);
  assert.equal(expired.categories.toolElapsed.observed, 3);
  assert.equal(expired.categories.toolElapsed.overThreshold, 3);

  now += 1;
  const report2 = telemetry.observeTranscript([assistantEntry({ durationMs: 190_000, timestamp: now })]);
  assert.deepEqual(report2.samples.map(sample => sample.category), ['providerRequest']);
  const reset = telemetry.reset();
  assert.deepEqual(reset.samples, []);
  assert.equal(reset.categories.toolElapsed.observed, 0);
  assert.equal(reset.categories.providerRequest.observed, 0);
});

test('transcript scans are bounded by maxEntriesPerScan and count skipped input', () => {
  const now = 70_000_000;
  const telemetry = createLatencyTelemetry({ enabled: true, now: () => now, maxEntriesPerScan: 2 });
  const entries = [
    toolEntry({ durationMs: 180_100, timestamp: now }),
    toolEntry({ durationMs: 180_200, timestamp: now }),
    toolEntry({ durationMs: 180_300, timestamp: now }),
    toolEntry({ durationMs: 180_400, timestamp: now }),
  ];
  const report = telemetry.observeTranscript(entries);
  assert.deepEqual(report.samples.map(sample => sample.durationMs), [180_300, 180_400]);
  assert.equal(report.truncatedInputs.entries, 2);
});

test('supported telemetry store spans yield provider requests without reading attributes, errors or IDs', async () => {
  let now = 100_000_000;
  const queries = [];
  const telemetry = createLatencyTelemetry({ enabled: true, now: () => now, maxTraces: 5, maxSpansPerTrace: 5 });
  const traces = [
    {
      get traceId() { throw Error('must not read trace id'); },
      get id() { throw Error('must not read trace id'); },
      spans: [
        span('pi.ai.request', now - 180_001, now),
        span('pi.ai.request', now - 180_000, now),
        span('pi.ai.poll', now - 500_000, now),
        span('other.span', now - 900_000, now),
      ],
    },
  ];
  const { store } = telemetryStore(traces, queries);
  const report = await telemetry.observeTelemetry(store);
  assert.deepEqual(queries, [{
    name: 'pi.ai.request', startMin: now - 15 * 60 * 1000, startMax: now, limit: 5,
  }]);
  assert.deepEqual(report.samples, [{
    category: 'providerRequest', durationMs: 180_001, basis: PROVIDER_SPAN_BASIS,
  }]);
  assert.equal(report.categories.providerRequest.observed, 2);
  assert.equal(report.categories.providerRequest.overThreshold, 1);
  assert.equal(report.ignoredDeferredPolls, 1);
  const serialized = JSON.stringify(report);
  for (const secret of SECRETS) assert.equal(serialized.includes(secret), false, secret);

  // Re-scanning the same controlled time does not double count old spans.
  const repeated = await telemetry.observeTelemetry(store);
  assert.equal(repeated.categories.providerRequest.observed, 2);
  assert.equal(repeated.ignoredDeferredPolls, 1);

  now += 1000;
  traces[0].spans.push(span('pi.ai.request', now - 200_000, now));
  const next = await telemetry.observeTelemetry(store);
  assert.equal(next.categories.providerRequest.observed, 3);
  assert.deepEqual(next.samples.at(-1).durationMs, 200_000);

  // Histogram-only/error stores fail soft into a bounded counter, never raw error text.
  const failing = createLatencyTelemetry({ enabled: true, now: () => now });
  const failed = await failing.observeTelemetry({
    async findTraces() { throw Error('secret-error-message'); },
  });
  assert.equal(failed.queryFailures, 1);
  assert.equal(JSON.stringify(failed).includes('secret-error-message'), false);
  assert.equal(JSON.stringify(failed).includes('runtime-secret'), false);
});

test('telemetry store span bounds and invalid durations are enforced without false samples', async () => {
  const now = 200_000_000;
  const telemetry = createLatencyTelemetry({ enabled: true, now: () => now, maxTraces: 2, maxSpansPerTrace: 2 });
  const many = [
    { spans: [span('pi.ai.request', now - 300_000, now), span('pi.ai.request', now - 200_000, now), span('pi.ai.request', now - 100_000, now)] },
    { spans: [span('pi.ai.request', now - 250_000, now)] },
    { spans: [span('pi.ai.request', now - 500_000, now)] },
  ];
  const { store } = telemetryStore(many);
  const bounded = await telemetry.observeTelemetry(store);
  assert.equal(bounded.categories.providerRequest.observed, 3);
  assert.equal(bounded.truncatedInputs.traces, 1);
  assert.equal(bounded.truncatedInputs.spans, 1);

  const invalid = createLatencyTelemetry({ enabled: true, now: () => now });
  const badTraces = [{
    spans: [
      span('pi.ai.request', now, now - 1),
      span('pi.ai.request', Number.NaN, now),
      span('pi.ai.request', now - 1_000, Number.POSITIVE_INFINITY),
    ],
  }];
  const bad = await invalid.observeTelemetry(telemetryStore(badTraces).store);
  assert.equal(bad.categories.providerRequest.invalidDuration, 3);
  assert.equal(bad.samples.length, 0);
});
