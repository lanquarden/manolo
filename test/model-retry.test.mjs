import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAssistantMessageEventStream, fauxAssistantMessage, isRetryableAssistantError } from '@earendil-works/pi-ai';
import {
  classifyGenerationFailure, cooldownUntil, cooldownUntilFrom, coolsProfile, GENERATION_RETRY_POLICY,
  MAX_QUOTA_COOLDOWN_MS, MIN_QUOTA_COOLDOWN_MS, QUOTA_COOLDOWN_MS, retryableInterruptionMessage,
  TERMINAL_CAPACITY_MARKER, terminalCapacityMessage, withRetryableInterruptions,
} from '../src/model-retry.mjs';

// The classification one failed generation gets, and the one thing this worker adds to it: the gateway wording pi-ai's
// own list cannot know is annotated, so Pi's existing durable retry decides the attempt - and nothing else does. Every
// case here is about the decision, not about Pi, which is exercised through a real harness in task-model-retry.test.mjs.

const OBSERVED = 'upstream stream closed before any chunk carried finish_reason';
const RETRYABLE = `stream ended before a terminal response event: ${OBSERVED}`;

test('a failure is classified once, by what it says and before what Pi thinks', () => {
  // Dropped streams, timeouts and temporary upstream failures are the transient kind. pi-ai recognizes most of them; the
  // proxy's own sentence for a dropped upstream stream matches none of its patterns, which is the whole reason this module
  // exists.
  assert.equal(isRetryableAssistantError({ stopReason: 'error', errorMessage: OBSERVED }), false, 'the gap this fills');
  for (const text of [OBSERVED, 'upstream stream closed before the first chunk', 'Stream ended without finish_reason',
    'other side closed', 'read ECONNRESET', 'upstream_stream_read_error', 'The service is temporarily unavailable']) {
    const classified = classifyGenerationFailure(text);
    assert.equal(classified.kind, 'transient', text);
    assert.equal(classified.retryable, true, text);
  }
  // An ordinary 429 is load, not an exhausted allowance: a short Retry-After within Pi's own backoff is not evidence of
  // exhaustion, so it is retried.
  assert.deepEqual(classifyGenerationFailure('429 Too Many Requests: slow down'), { kind: 'transient', retryable: true, recognizedBy: 'pi-ai' });
  // A confirmed exhausted quota is not attempted at all, whatever else the text says.
  for (const text of ['429: {"error":{"code":"insufficient_quota"}}', 'Monthly usage limit reached', 'out of budget',
    'GoUsageLimitError: free tier exhausted', 'quota exceeded for this billing period']) {
    assert.equal(classifyGenerationFailure(text).kind, 'quota_exhausted', text);
  }
  // The provider saying the model itself is in a cooldown is its own kind: the same admission decision as an exhausted
  // quota (skip the profile), a different remedy (wait, rather than buy). It is matched narrowly, so the two messages that
  // mean *load* stay transient - they clear inside Pi's backoff, and cooling a profile for them would pause work on a
  // throttle.
  for (const text of ['429 model_cooldown: try later', 'the model is in cooldown', 'the upstream is cooling down until 12:00',
    'cooldown until 2026-12-09T20:00:00Z', 'model-cooldown (40s)']) {
    assert.equal(classifyGenerationFailure(text).kind, 'capacity_cooldown', text);
  }
  for (const text of ['429 Too Many Requests: rate limit exceeded, retry after 1s', '429 Too Many Requests: the model is at capacity']) {
    assert.equal(classifyGenerationFailure(text).kind, 'transient', text);
  }
  // Exactly two kinds are an admission fact, and both of them are.
  assert.deepEqual(['quota_exhausted', 'capacity_cooldown', 'transient', 'permanent', 'unknown'].filter(coolsProfile),
    ['quota_exhausted', 'capacity_cooldown']);
  // Neither is a failure repeating cannot change.
  for (const text of ['401 Unauthorized: invalid api key', 'permission denied for this model', 'model_not_found',
    'context window exceeded', '400: content_filter']) {
    assert.equal(classifyGenerationFailure(text).kind, 'permanent', text);
  }
  // Unrecognized text makes no claim and repeats nothing.
  assert.deepEqual(classifyGenerationFailure('the provider said something nobody has seen before'), { kind: 'unknown', retryable: false });
  assert.deepEqual(classifyGenerationFailure(''), { kind: 'unknown', retryable: false });
  assert.deepEqual(classifyGenerationFailure(undefined), { kind: 'unknown', retryable: false });
});

test('the retry policy is written down, so a dependency default cannot change it quietly', () => {
  assert.deepEqual({ ...GENERATION_RETRY_POLICY }, { enabled: true, maxRetries: 3, baseDelayMs: 2_000, maxAgentDelayMs: 60_000 });
});

test('a cooldown is the instant the provider named, the standing default when it named none, and never a minute short', () => {
  const now = 1_700_000_000_000;
  // What a provider actually says when it says anything: an ISO instant, a reset epoch, or seconds to wait.
  assert.equal(cooldownUntilFrom('cooling down until 2026-12-09T20:00:00Z', now), Date.parse('2026-12-09T20:00:00Z'));
  assert.equal(cooldownUntilFrom('reset at 1700003600', now), now + 3_600_000, 'epoch seconds are seconds');
  assert.equal(cooldownUntilFrom('reset at 1700003600000', now), now + 3_600_000, 'and epoch milliseconds are not');
  assert.equal(cooldownUntilFrom('retry after 90s', now), now + 90_000);
  // Nothing usable named: no deadline is invented from an unrelated number.
  assert.equal(cooldownUntilFrom('model_cooldown', now), undefined);
  assert.equal(cooldownUntilFrom('', now), undefined);
  assert.equal(cooldownUntil(undefined, now), now + QUOTA_COOLDOWN_MS);
  // The floor: a confirmed exhaustion is never shorter than a minute, whatever the text says - the Retry-After on such a
  // message is throttle wording, not a reset.
  assert.equal(cooldownUntil('429 insufficient_quota, retry after 1s', now), now + MIN_QUOTA_COOLDOWN_MS);
  // The ceiling is the ledger's, and it holds whatever the text named.
  assert.ok(MAX_QUOTA_COOLDOWN_MS >= QUOTA_COOLDOWN_MS);
});

test('only the gateway sentence pi-ai cannot know is annotated, and doing it twice changes nothing', () => {
  const message = text => ({ ...fauxAssistantMessage('partial', { stopReason: 'error', errorMessage: text }) });
  const interrupted = message(OBSERVED);
  assert.equal(retryableInterruptionMessage(interrupted).errorMessage, RETRYABLE);
  assert.equal(retryableInterruptionMessage(interrupted).errorMessage, RETRYABLE, 'idempotent');
  assert.equal(isRetryableAssistantError(interrupted), true);
  // Everything already recognized, refused, or unknown is left exactly as the provider sent it.
  for (const text of ['Stream ended without finish_reason', 'insufficient_quota', 'invalid api key', 'nobody has seen this']) {
    assert.equal(retryableInterruptionMessage(message(text)).errorMessage, text);
  }
  // A successful answer and a message with no text are not failures to annotate.
  const done = fauxAssistantMessage('answer');
  assert.deepEqual(retryableInterruptionMessage(done), done);
  assert.deepEqual(retryableInterruptionMessage(undefined), undefined);
});

test('a confirmed capacity failure is marked terminal for the layer that owns the retry', () => {
  const message = text => ({ ...fauxAssistantMessage('partial', { stopReason: 'error', errorMessage: text }) });
  const cooldown = `429 model_cooldown: the model is cooling down until 2026-12-10T00:00:00Z`;
  // The blocker this exists for: the retry is decided by pi-durable's generation task through pi-ai's classifier, and a
  // `429 model_cooldown` is an ordinary 429 to that classifier - so the submission spent its budget inside a window the
  // provider had already closed. The message is the one input both layers read, so the refusal is made terminal there.
  assert.equal(isRetryableAssistantError(message(cooldown)), true, 'the text the durable layer retries');
  const marked = terminalCapacityMessage(message(cooldown));
  assert.ok(marked.errorMessage.endsWith(TERMINAL_CAPACITY_MARKER));
  assert.equal(isRetryableAssistantError(marked), false, 'and the same text, once marked, is not retried');
  // The kind is unchanged by the marker - the provider's own words still lead, and the cooldown deadline is still read - so
  // the profile is cooled exactly as before and only the retry decision moved.
  assert.equal(classifyGenerationFailure(marked.errorMessage).kind, 'capacity_cooldown');
  assert.equal(cooldownUntil(marked.errorMessage, 0), Date.parse('2026-12-10T00:00:00Z'));
  // Idempotent: a second pass leaves one marker.
  assert.equal(terminalCapacityMessage(marked).errorMessage, marked.errorMessage);

  // An exhausted quota pi-ai already refuses is not touched: the sentence stays the provider's own.
  for (const text of ['429: {"error":{"code":"insufficient_quota"}}', 'quota exceeded for this billing period']) {
    const untouched = message(text);
    assert.equal(terminalCapacityMessage(untouched).errorMessage, text);
  }
  // The one gap left in pi-ai's list on the quota kind - wording it does not recognize - is closed by the same marker.
  const usage = message('429 usage limit reached for this account');
  assert.equal(classifyGenerationFailure(usage.errorMessage).kind, 'quota_exhausted');
  assert.equal(isRetryableAssistantError(usage), true, 'pi-ai does not know this wording');
  assert.equal(isRetryableAssistantError(terminalCapacityMessage(usage)), false);
  assert.equal(classifyGenerationFailure(terminalCapacityMessage(message('429 usage limit reached')).errorMessage).kind,
    'quota_exhausted', 'and the kind does not move either');
  // Load is still load: a bare throttle is retried and gets no marker, and neither does a failure nobody recognizes.
  for (const text of ['429 Too Many Requests: rate limit exceeded, retry after 1s', OBSERVED, 'a failure nobody has seen']) {
    assert.equal(terminalCapacityMessage(message(text)).errorMessage, text);
  }
  // A non-error message, and one with no text, are left exactly as they are.
  const done = fauxAssistantMessage('answer');
  assert.deepEqual(terminalCapacityMessage(done), done);
  assert.deepEqual(terminalCapacityMessage(undefined), undefined);
});

// A source stream a case can end however it likes.
function sourceOf(events) {
  const stream = createAssistantMessageEventStream();
  const error = events.find(event => event.type === 'error');
  const done = events.find(event => event.type === 'done');
  for (const event of events) stream.push(event);
  stream.end(error?.error ?? done?.message);
  return stream;
}
const terminal = async stream => {
  const events = [];
  for await (const event of stream) events.push(event);
  return { events, result: await stream.result() };
};

test('every terminal provider message of a wrapped provider passes the same classification', async () => {
  const error = fauxAssistantMessage('partial', { stopReason: 'error', errorMessage: OBSERVED });
  const interrupted = { ...fauxAssistantMessage('x'), provider: 'manolo-fixture', model: 'fixture' };
  const provider = {
    id: 'fixture', getModels: () => [interrupted], fetchDeferred: async () => interrupted,
    stream: () => sourceOf([{ type: 'error', reason: 'error', error }]),
    streamSimple: () => sourceOf([{ type: 'done', reason: 'stop', message: interrupted }]),
  };
  const wrapped = withRetryableInterruptions(provider);
  // The provider keeps everything that is not a generation stream, and its catalog is not copied.
  assert.equal(wrapped.id, 'fixture');
  assert.equal(wrapped.getModels, provider.getModels);
  assert.equal(wrapped.fetchDeferred, provider.fetchDeferred, 'a deferred poll is not a new attempt');

  const failed = await terminal(wrapped.stream(interrupted, { messages: [] }));
  assert.equal(failed.events[0].error.errorMessage, RETRYABLE);
  assert.equal(failed.result.errorMessage, RETRYABLE, 'the result Pi classifies is the annotated message');
  assert.equal(isRetryableAssistantError(failed.result), true);

  const answered = await terminal(wrapped.streamSimple(interrupted, { messages: [] }));
  assert.equal(answered.result, interrupted, 'an answer is passed through untouched');
});

test('a provider stream that throws still ends, so the submission is never held open', async () => {
  // A stream whose iteration throws is not a shape pi-ai's transports produce, but a wrapper that hung on it would hold a
  // Task's submission open forever - worse than reporting that the attempt failed.
  const broken = createAssistantMessageEventStream();
  broken[Symbol.asyncIterator] = async function* iterate() { throw new TypeError('unexpected end of stream'); };
  const wrapped = withRetryableInterruptions({ id: 'p', streamSimple: () => broken });
  const model = { api: 'faux', provider: 'p', id: 'm', cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  const { result } = await terminal(wrapped.streamSimple(model, { messages: [] }));
  assert.equal(result.stopReason, 'error');
  assert.match(result.errorMessage, /unexpected end of stream/);
  assert.equal(result.model, 'm');
});

test('a provider with no generation stream is left without one', () => {
  const wrapped = withRetryableInterruptions({ id: 'p', getModels: () => [] });
  assert.equal(wrapped.stream, undefined);
  assert.equal(wrapped.streamSimple, undefined);
});
