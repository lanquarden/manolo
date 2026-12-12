import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAssistantMessageEventStream, fauxAssistantMessage, isRetryableAssistantError } from '@earendil-works/pi-ai';
import {
  classifyGenerationFailure, cooldownUntil, cooldownUntilFrom, coolsProfile, GENERATION_FAILURE_KINDS,
  GENERATION_RETRY_POLICY, MAX_QUOTA_COOLDOWN_MS, MIN_QUOTA_COOLDOWN_MS, QUOTA_COOLDOWN_MS,
  retryableInterruptionMessage, TERMINAL_CAPACITY_MARKER, TERMINAL_KINDS, terminalFailureMessage,
  withRetryableInterruptions,
} from '../src/model-retry.mjs';

// The kinds that are a fact about admission: a deadline the profile waits out. Every other kind is a fact about one
// failure, and none of them cools anything.
const COOLING = ['capacity_cooldown', 'quota_exhausted'];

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
  // Exactly two kinds are an admission fact, and both of them are - the three new ones are not, whatever they cost.
  assert.deepEqual(GENERATION_FAILURE_KINDS.filter(coolsProfile), COOLING);
  assert.deepEqual(GENERATION_FAILURE_KINDS.filter(kind => kind !== 'transient' && kind !== 'unknown'),
    ['capacity_cooldown', 'quota_exhausted', 'provider_refusal', 'auth', 'context_overflow', 'permanent'],
    'a failure repeating cannot change is not retried');
  // A provider that says it will not answer this content is a different fact from a bad credential or a full window: the
  // same request gets the same refusal, so it is named and never retried. The wording is the provider's *decision*: a
  // safety/moderation/policy block, a refusal of generation, or the finish reason it reports for one.
  for (const text of ['400: content_filter', '{"error":{"code":"content_filter"}}', 'the model declined to answer',
    'blocked by our safety system', 'the response was flagged by the moderation policy', 'content policy violation',
    'content_policy_violation', 'Output blocked by content filtering policy', 'The response was blocked due to safety',
    'your prompt was flagged as potentially violating our usage policy', 'Google prompt blocked: SAFETY',
    'Provider stopped with: sensitive']) {
    assert.equal(classifyGenerationFailure(text).kind, 'provider_refusal', text);
  }
  // Credentials, permissions and a route the account may not use: repeatable never, fixed in the profile instead.
  for (const text of ['401 Unauthorized: invalid api key', 'Incorrect API key provided', 'permission denied for this model',
    'insufficient permissions for this model', 'The API key does not exist', '403 Forbidden', 'invalid x-api-key',
    'API key not valid. Please pass a valid API key.', 'authentication_error', 'the access token is expired',
    '401: Missing authentication credentials', '401: Authentication token expired']) {
    assert.equal(classifyGenerationFailure(text).kind, 'auth', text);
  }
  // The request did not fit, read by the *same* predicate pi-durable uses to decide an attempt is compacted rather than
  // repeated, so the name and the action cannot disagree.
  for (const text of ['context window exceeded', "This model's maximum context length is 200000 tokens",
    'context_length_exceeded', 'too many tokens in the prompt',
    'prompt is too long: reduce the length of the messages', 'Prompt exceeds max length',
    'Provider finish_reason: model_context_window_exceeded']) {
    assert.equal(classifyGenerationFailure(text).kind, 'context_overflow', text);
  }
  // What is left in `permanent` is configuration that names no credential, content or window.
  for (const text of ['model_not_found', 'the model does not exist', 'invalid_request_error: unsupported parameter']) {
    assert.equal(classifyGenerationFailure(text).kind, 'permanent', text);
  }
  // Every kind is one of the closed set, and every kind but `transient` spends no attempt.
  for (const text of ['', 'unknown text', OBSERVED, '429: insufficient_quota', '429 model_cooldown',
    '401 Unauthorized: invalid api key', 'context window exceeded', '400: content_filter', 'model_not_found']) {
    const classified = classifyGenerationFailure(text);
    assert.ok(GENERATION_FAILURE_KINDS.includes(classified.kind), `${text} -> ${classified.kind}`);
    assert.equal(classified.retryable, classified.kind === 'transient', `${text} -> ${classified.kind}`);
  }
  // Unrecognized text makes no claim and repeats nothing.
  assert.deepEqual(classifyGenerationFailure('the provider said something nobody has seen before'), { kind: 'unknown', retryable: false });
  assert.deepEqual(classifyGenerationFailure(''), { kind: 'unknown', retryable: false });
  assert.deepEqual(classifyGenerationFailure(undefined), { kind: 'unknown', retryable: false });
});

test('the precedence is fixed, so one sentence containing two facts names the one with a remedy', () => {
  // A gateway relaying two provider states at once. The order is the classifier's own (see `classifyGenerationFailure`):
  // the window the model is in, then the allowance, then what the provider decided about the content, then who may ask,
  // then how much fits, then configuration, then transport - the first fact that names a *remedy* is the kind recorded.
  const mixed = [
    ['429 model_cooldown: context window exceeded for this request', 'capacity_cooldown'],
    ['insufficient_quota: invalid api key', 'quota_exhausted'],
    // A gateway's 403 is frequently a guardrail block, not a bad key: the content refusal is the narrower fact.
    ['403 Forbidden: blocked by our safety system', 'provider_refusal'],
    // And a gateway that copies a 401 around an overflow is still first about who may ask.
    ['401 Unauthorized: context length exceeded', 'auth'],
    // A `moderation` in a sentence about a credential is the *name of a service*, not a decision about the content.
    ['401 Unauthorized: invalid API key for moderation endpoint', 'auth'],
    ['400 context_length_exceeded: the model_not_found route also failed', 'context_overflow'],
    ['model_not_found: content_filter', 'provider_refusal'],
    // Transport comes last, as it already did: a recognized transient phrase does not outrank a permanent one.
    ['Stream ended without finish_reason; the model does not exist', 'permanent'],
    ['429 Too Many Requests: please retry your request', 'transient'],
    ['read ECONNRESET while cooling down until 2026-12-09T20:00:00Z', 'capacity_cooldown'],
  ];
  for (const [text, kind] of mixed) assert.equal(classifyGenerationFailure(text).kind, kind, text);
  // And a mixed sentence never cools a profile unless the cooldown or quota fact is the one it named.
  for (const [text, kind] of mixed) assert.equal(coolsProfile(kind), COOLING.includes(kind), text);
});

test('an availability failure vetoes the specific kinds, because a subsystem name is not a decision', () => {
  // The words the specific kinds are built from are also the names of services and units. Each sentence below names one
  // inside an availability failure, so the transport list settles it - as it would have before this classifier existed -
  // and no refusal, credential, overflow or configuration kind is invented from the mention.
  for (const text of [
    '503 moderation service overloaded',
    '503 moderation service unavailable',
    '503 Service Unavailable: cannot determine context window',
    '503 safety service temporarily unavailable',
    '429 Too Many Requests: content filter service overloaded',
    '429 rate limit: too many tokens per minute',
    '429 Too Many Requests: maximum tokens per minute exceeded',
  ]) {
    const classified = classifyGenerationFailure(text);
    assert.deepEqual(classified, { kind: 'transient', retryable: true, recognizedBy: 'pi-ai' }, text);
  }
});

test('a 5xx is a status only where the sentence presents one', () => {
  // A real status is matched: after a status marker, with its reason phrase, or with a status colon. Each still vetoes the
  // specific kinds, which is the whole reason the availability branch exists.
  for (const text of ['503 Service Unavailable', '500 Internal Server Error', '502 Bad Gateway', '504 Gateway Timeout',
    'HTTP 503 from upstream', 'status: 503', '{"status":500}', 'status_code=502', 'error code 504', '500: content_filter',
    '500 Internal Server Error: content_filter']) {
    assert.deepEqual(classifyGenerationFailure(text), { kind: 'transient', retryable: true, recognizedBy: 'pi-ai' }, text);
  }
  // A number that is a duration or a count is not a status, and must not veto the fact the sentence does name. Each of
  // these was read as available-but-busy by the old bare `\b5(?:00|02|03|04|20|24|25)\b`, so every one was retried as load
  // - a bad key three times, a refused prompt three times, a missing model three times.
  for (const [text, kind] of [
    ['429 Unauthorized: invalid API key, retry after 500 seconds', 'auth'],
    ['429 content policy violation: retry in 500 ms', 'provider_refusal'],
    ['429: model_not_found, retry in 500 ms', 'permanent'],
    ['429 context_length_exceeded, retry in 500 ms', 'context_overflow'],
    ['400 content_filter, retry after 500 ms', 'provider_refusal'],
    ['403 Forbidden: blocked by our safety system, retry after 502 seconds', 'provider_refusal'],
  ]) {
    assert.deepEqual(classifyGenerationFailure(text), { kind, retryable: false }, text);
  }
  // And with nothing else in the sentence, a duration is still only the 429 throttle the sentence leads with.
  assert.deepEqual(classifyGenerationFailure('429 Too Many Requests: retry after 500 seconds'),
    { kind: 'transient', retryable: true, recognizedBy: 'pi-ai' });
});

test('generic provider words do not become a classification', () => {
  // Ordinary transport wording that contains a word the new kinds are built from. `connection refused` is a dropped
  // connection pi-ai retries, and reading it as a provider refusal would stop a retry that would have answered.
  for (const text of ['read ECONNREFUSED', 'connect ECONNREFUSED 1.2.3.4:443', 'connection refused by upstream',
    'socket hang up', 'upstream connect error or disconnect/reset before headers', 'the request timed out']) {
    assert.equal(classifyGenerationFailure(text).kind, 'transient', text);
  }
  // A bare status code is not a credential fact either: only the provider's own words are read.
  for (const text of ['403', '401', 'a request to the provider was blocked by a proxy', 'the tool was refused permission',
    'the authorized reviewer approved it', 'the author rewrote the section', 'token', 'quota', 'no capacity was left',
    'the content of the file was large', 'moderation', 'the safety review completed', 'content of the report']) {
    assert.equal(classifyGenerationFailure(text).kind, 'unknown', text);
  }
  // A malformed wrapper around the gateway's own dropped-stream sentence is still that sentence: the wrapper word is not
  // a configuration failure, and the retry it earns is the whole point of the module.
  const malformed = `malformed upstream response: ${OBSERVED}`;
  assert.deepEqual(classifyGenerationFailure(malformed), { kind: 'transient', retryable: true, recognizedBy: 'manolo' });
});

test('a classification carries the kind and never the sentence it was read from', () => {
  // The result is what a ledger column and a live projection copy, so it has to be a category and nothing else - a
  // provider's text can quote a key fragment or a customer's content, and classifying it must not carry that along.
  const secret = '401 Unauthorized: invalid api key sk-live-0123456789abcdef for customer acme';
  const classified = classifyGenerationFailure(secret);
  assert.deepEqual(Object.keys(classified).sort(), ['kind', 'retryable']);
  assert.equal(classified.kind, 'auth');
  assert.doesNotMatch(JSON.stringify(classified), /sk-live|acme|Unauthorized/u);
  // Every kind is a token the ledger's `failure_code` column accepts (`src/task-store.mjs`).
  for (const kind of GENERATION_FAILURE_KINDS) assert.match(kind, /^[a-z][a-z0-9_]{0,39}$/u);
  // The one field that is added at all names the classifier, not the provider's text.
  assert.deepEqual(classifyGenerationFailure(OBSERVED), { kind: 'transient', retryable: true, recognizedBy: 'manolo' });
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

test('a terminal failure is marked for the layer that owns the retry, and the marker never changes its kind', () => {
  const message = text => ({ ...fauxAssistantMessage('partial', { stopReason: 'error', errorMessage: text }) });
  const cooldown = `429 model_cooldown: the model is cooling down until 2026-12-10T00:00:00Z`;
  // The blocker this exists for: the retry is decided by pi-durable's generation task through pi-ai's classifier, and a
  // `429 model_cooldown` is an ordinary 429 to that classifier - so the submission spent its budget inside a window the
  // provider had already closed. The message is the one input both layers read, so the refusal is made terminal there.
  assert.equal(isRetryableAssistantError(message(cooldown)), true, 'the text the durable layer retries');
  const marked = terminalFailureMessage(message(cooldown));
  assert.ok(marked.errorMessage.endsWith(TERMINAL_CAPACITY_MARKER));
  assert.equal(isRetryableAssistantError(marked), false, 'and the same text, once marked, is not retried');
  // The kind is unchanged by the marker - the provider's own words still lead, and the cooldown deadline is still read - so
  // the profile is cooled exactly as before and only the retry decision moved.
  assert.equal(classifyGenerationFailure(marked.errorMessage).kind, 'capacity_cooldown');
  assert.equal(cooldownUntil(marked.errorMessage, 0), Date.parse('2026-12-10T00:00:00Z'));
  // Idempotent: a second pass leaves one marker.
  assert.equal(terminalFailureMessage(marked).errorMessage, marked.errorMessage);

  // An exhausted quota pi-ai already refuses is not touched: the sentence stays the provider's own.
  for (const text of ['429: {"error":{"code":"insufficient_quota"}}', 'quota exceeded for this billing period']) {
    const untouched = message(text);
    assert.equal(terminalFailureMessage(untouched).errorMessage, text);
  }
  // The one gap left in pi-ai's list on the quota kind - wording it does not recognize - is closed by the same marker.
  const usage = message('429 usage limit reached for this account');
  assert.equal(classifyGenerationFailure(usage.errorMessage).kind, 'quota_exhausted');
  assert.equal(isRetryableAssistantError(usage), true, 'pi-ai does not know this wording');
  assert.equal(isRetryableAssistantError(terminalFailureMessage(usage)), false);
  assert.equal(classifyGenerationFailure(terminalFailureMessage(message('429 usage limit reached')).errorMessage).kind,
    'quota_exhausted', 'and the kind does not move either');
  // Load is still load: a bare throttle is retried and gets no marker, and neither does a failure nobody recognizes.
  for (const text of ['429 Too Many Requests: rate limit exceeded, retry after 1s', OBSERVED, 'a failure nobody has seen']) {
    assert.equal(terminalFailureMessage(message(text)).errorMessage, text);
  }
  // A non-error message, and one with no text, are left exactly as they are.
  const done = fauxAssistantMessage('answer');
  assert.deepEqual(terminalFailureMessage(done), done);
  assert.deepEqual(terminalFailureMessage(undefined), undefined);

  // The same asymmetry is true of every other kind this module calls terminal: a gateway that wraps a credential failure or
  // a refusal in `Provider returned error` matches pi-ai's transient list, so an unmarked sentence spends the whole budget
  // on answers that cannot change. Each is marked once, and the kind still comes from the provider's own words.
  for (const [text, kind] of [
    ['Provider returned error: insufficient permissions for this model', 'auth'],
    ['Provider returned error: blocked by our safety system', 'provider_refusal'],
    ['Provider returned error: the model does not exist', 'permanent'],
  ]) {
    const wrapped = message(text);
    assert.equal(isRetryableAssistantError(wrapped), true, `${text}: the wrapper is what pi-ai retries`);
    const terminal = terminalFailureMessage(wrapped);
    assert.equal(isRetryableAssistantError(terminal), false, text);
    assert.equal(classifyGenerationFailure(terminal.errorMessage).kind, kind, text);
    assert.equal(terminalFailureMessage(terminal).errorMessage, terminal.errorMessage, `${text}: one marker only`);
  }
  // A context overflow needs no marker: the durable layer never retries one (it compacts instead), so an annotation would
  // only be text in a failure nobody decided from. Unknown makes no claim, so its attempt stays pi-ai's own.
  assert.deepEqual(TERMINAL_KINDS, ['capacity_cooldown', 'quota_exhausted', 'provider_refusal', 'auth', 'permanent']);
  for (const text of ['Prompt exceeds max length', 'a failure nobody has seen', OBSERVED]) {
    assert.equal(terminalFailureMessage(message(text)).errorMessage, text);
  }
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
