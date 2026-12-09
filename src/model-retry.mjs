import { createAssistantMessageEventStream, isRetryableAssistantError } from '@earendil-works/pi-ai';

// Which model-generation failures earn another attempt, and how Pi is told about the ones it does not already know.
//
// Pi Durable already owns the retry itself: a failed generation commits a `retry` checkpoint holding the attempt and a
// deadline, `pi.live.generation.retry`/`attempt` project it, and the retry phase re-prepares the same run - so the new
// attempt is the same submission of the same conversation of the same Task execution, and a restart continues it from
// the checkpoint. `pi-ai` owns the decision of *which* failures are transient, in `isRetryableAssistantError`, and that
// decision is a text match on the provider's own error message.
//
// What that list cannot know is a gateway's own wording. The observed Task failure in this deployment was
// `upstream stream closed before any chunk carried finish_reason`, sent by the model proxy when its upstream dropped
// the stream before the first chunk that would have carried `finish_reason`. It names exactly the transient transport
// failure the list is for, but it matches none of its patterns, so the generation failed the Task on the first attempt
// instead of earning the second one that would have answered.
//
// So this module adds one classification pass at the model boundary and nothing else: it never sleeps, counts, or
// re-requests anything, and it only ever *annotates* a message that pi-ai's classifier already refuses, so the attempt
// stays inside Pi's budget instead of multiplying it. A failure that stays unrecognized is left alone.
//
// The policy Pi applies to a failed generation. Written out rather than left to the library default, so that a
// dependency bump cannot silently change how long a Task waits before it fails; Pi doubles `baseDelayMs` per attempt and
// caps it at `maxAgentDelayMs`, which gives 2s, 4s, 8s here. `retryDelayMs` in pi-ai has no jitter, so a test can assert
// the persisted deadline exactly.
export const GENERATION_RETRY_POLICY = Object.freeze({ enabled: true, maxRetries: 3, baseDelayMs: 2_000, maxAgentDelayMs: 60_000 });

// The phrase pi-ai's classifier reads as a stream that ended before its terminal event. It precedes the provider's own
// text rather than replacing it, so the Task's failure detail still names what the gateway said.
const RETRYABLE_INTERRUPTION = 'stream ended before a terminal response event';

// A gateway's wording for a stream that closed before it delivered a terminal event, beyond the phrasings pi-ai already
// knows ("Stream ended without finish_reason", "other side closed", "upstream_stream_read_error", ...). Each entry names
// an interrupted response and nothing else, so no quota, auth, context or configuration failure can match one.
const INTERRUPTED_STREAM = [
  /stream (?:was )?closed before any chunk (?:carried|reached) finish_reason/i,
  /upstream stream closed before (?:any|the first) chunk/i,
];

// Never a transient attempt, whatever else the text says. An exhausted allowance resets on its own schedule - hours or a
// billing change - and burning three attempts and a minute of backoff on it only delays the truth. The list is the one
// pi-ai refuses, plus the gateway codes this deployment's proxy relays; a bare "billing" is left to pi-ai's own refusal
// rather than read as a confirmed exhausted amount it does not name.
const EXHAUSTED_QUOTA = /insufficient_quota|quota exceeded|out of budget|exceeded your current quota|usage limit reached|GoUsageLimitError|FreeUsageLimitError|available balance/i;

// A gateway saying *this model is in a cooldown*: the model proxy's own state, rather than an account's exhausted
// allowance. It is the same admission decision as an exhausted quota and is deliberately not the same kind, because the
// two name different remedies and a reader of the ledger should be able to tell them apart - one is bought, the other waits.
//
// The wording is matched narrowly and on purpose. A bare `429 Too Many Requests` with a `Retry-After` stays `transient`
// (see above) and "the model is at capacity" stays transient too: those are load, they clear in seconds, and Pi's own
// backoff already covers them. What is matched here is a state the provider has already placed the profile in and
// already said when it ends - measured in this deployment as three `429 model_cooldown` failures in a row on one
// profile (2 s and 18 s apart), where every attempt inside the window was wasted and the next dispatch would have been too.
const PROFILE_COOLDOWN = /model[_ -]?cooldown|profile[_ -]?cooldown|\bmodel is in cooldown\b|\bcooling down until\b|\bcooldown (?:until|ends?|resets?)\b/i;

// A failure that repeating cannot change: credentials, configuration, or a request the provider will refuse again.
const PERMANENT = /invalid api key|incorrect api key|unauthorized|authentication|permission denied|forbidden|model_not_found|does not exist|context (?:length|window)|too many tokens|content_filter/i;

/**
 * What one terminal model failure means for the attempt budget.
 *
 * - `transient`: a dropped stream, a timeout, or a temporary upstream failure. A bare 429 throttle is here too: its
 *   short `Retry-After` is evidence of load, not of an exhausted allowance, and Pi's own backoff (2s/4s/8s) already
 *   waits longer than any throttle window it would be told to respect.
 * - `quota_exhausted`: the account's allowance is confirmed gone until it resets. Not attempted.
 * - `capacity_cooldown`: the provider has put this model (and so this profile) in a cooldown, and usually said when it
 *   ends. The kind exists for the *next admission*, not for this one: whatever is left of pi-ai's bounded budget still
 *   applies to this submission (a 429-shaped message is one its own list retries), and what this kind adds is that the
 *   profile is skipped until it clears (`src/profile-health.mjs`) instead of being handed the next Task's dispatch.
 * - `permanent`: credentials, configuration, or a refused request. Not attempted.
 * - `unknown`: not recognized, so no claim about quota or transience is made and nothing is repeated.
 *
 * `recognizedBy` says who classified it: `pi-ai` when its own list already did, `manolo` when the gateway wording above
 * did. Only the second case needs the message annotated for Pi to retry it.
 */
export function classifyGenerationFailure(errorMessage) {
  const text = typeof errorMessage === 'string' ? errorMessage : '';
  if (!text.trim()) return { kind: 'unknown', retryable: false };
  if (EXHAUSTED_QUOTA.test(text)) return { kind: 'quota_exhausted', retryable: false };
  if (PROFILE_COOLDOWN.test(text)) return { kind: 'capacity_cooldown', retryable: false };
  if (PERMANENT.test(text)) return { kind: 'permanent', retryable: false };
  if (isRetryableAssistantError({ stopReason: 'error', errorMessage: text })) {
    return { kind: 'transient', retryable: true, recognizedBy: 'pi-ai' };
  }
  if (INTERRUPTED_STREAM.some(pattern => pattern.test(text))) {
    return { kind: 'transient', retryable: true, recognizedBy: 'manolo' };
  }
  return { kind: 'unknown', retryable: false };
}

/**
 * The terminal message Pi classifies: unchanged unless the failure names an interrupted stream that only this module
 * recognizes. The annotation is idempotent - the annotated text matches pi-ai's own list, so a second pass leaves it.
 */
export function retryableInterruptionMessage(message) {
  if (message?.stopReason !== 'error' || typeof message.errorMessage !== 'string') return message;
  const classification = classifyGenerationFailure(message.errorMessage);
  if (!classification.retryable || classification.recognizedBy !== 'manolo') return message;
  message.errorMessage = `${RETRYABLE_INTERRUPTION}: ${message.errorMessage}`;
  return message;
}

// The message a stream that never delivered a terminal event is ended with. Without one, `result()` never resolves and
// the Task's submission stays open forever, which is worse than reporting that the attempt failed.
function failureMessage(model, errorMessage) {
  return {
    role: 'assistant', content: [], api: model?.api, provider: model?.provider, model: model?.id,
    usage: {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: model?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'error', errorMessage, timestamp: Date.now(),
  };
}

// Forward one provider stream, classifying its terminal message on the way through. Partials pass untouched: a failed
// attempt's streamed tool call stays a display-only partial, and Pi appends it as an aborted entry rather than running
// it, which is what keeps a side effect from happening twice. Every pi-ai transport ends with a `done` or `error` event;
// the two fallbacks below are for a stream that does not, because a stream that never ends would hold the Task's
// submission open.
function classifiedStream(source, model) {
  const target = createAssistantMessageEventStream();
  void (async () => {
    let terminal;
    try {
      for await (const event of source) {
        if (event.type === 'error') {
          terminal = retryableInterruptionMessage(event.error);
        } else if (event.type === 'done') {
          terminal = event.message;
        }
        target.push(event);
      }
      target.end(terminal ?? failureMessage(model, 'The model stream ended without a terminal event.'));
    } catch (error) {
      const message = failureMessage(model, `The model stream failed: ${error?.message ?? 'unknown error'}`);
      target.push({ type: 'error', reason: 'error', error: message });
      target.end(message);
    }
  })();
  return target;
}

/**
 * The two kinds whose remedy is a profile cooldown: a confirmed exhausted allowance (which pi-ai also refuses to retry)
 * and the provider's own cooldown (which pi-ai retries inside the bounded budget configured at the harness). What they
 * share is the *admission* consequence - the profile is skipped until its deadline - and nothing else is decided here.
 */
export const COOLING_KINDS = Object.freeze(['quota_exhausted', 'capacity_cooldown']);
export const coolsProfile = kind => COOLING_KINDS.includes(kind);

/**
 * How long a profile is skipped after a confirmed capacity failure that named no time, and the ceiling any cooldown is
 * clamped to. Thirty minutes is the shortest window the measured burst fits: nine of sixteen quota failures landed within
 * an hour of an earlier one, ten died in 15-34 s, and the next attempt after the burst succeeded. The ceiling exists
 * because `cooling_until` is a number written by one process and read by another: a clock that jumped, a pasted
 * millisecond value or a mis-scaled seconds value must cost at most one hour of one profile, never admission.
 */
export const QUOTA_COOLDOWN_MS = 30 * 60_000;
export const MAX_QUOTA_COOLDOWN_MS = 60 * 60_000;
// The other end of the same clamp. A confirmed exhaustion is never a sub-minute state: the failures it is read from took
// 15-34 s to die, so a cooldown shorter than a minute would re-admit the very next dispatch into the same closed window.
// It is the floor for a *stated* reset too, because the `Retry-After` such a message carries is throttle wording, not a
// reset, and it must not turn a confirmed exhaustion into one more attempt.
export const MIN_QUOTA_COOLDOWN_MS = 60_000;

/**
 * The instant a failure text names, if it names one: an ISO 8601 timestamp, a `reset`/`retry after` in seconds, or an
 * integer epoch in seconds or milliseconds. `undefined` when the text names nothing usable, so the caller falls back to
 * `QUOTA_COOLDOWN_MS` instead of inventing a deadline from an unrelated number.
 */
export function cooldownUntilFrom(errorMessage, now = Date.now()) {
  const text = typeof errorMessage === 'string' ? errorMessage : '';
  if (!text.trim()) return undefined;
  const iso = /\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d{1,3})?Z)\b/.exec(text);
  if (iso) {
    const parsed = Date.parse(iso[1]);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  const after = /retry[ _-]?after[:\s]+(\d{1,6})\s*(?:s|sec|secs|seconds)?\b/i.exec(text);
  if (after) {
    const seconds = Number(after[1]);
    if (Number.isSafeInteger(seconds) && seconds > 0) return now + seconds * 1_000;
  }
  const epoch = /\b(?:reset|resets|resetting|until)(?:\s+(?:at|time|on))?[:\s]+(\d{10,13})\b/i.exec(text);
  if (epoch) {
    const value = Number(epoch[1]);
    if (Number.isFinite(value) && value > 0) return epoch[1].length <= 10 ? value * 1_000 : value;
  }
  return undefined;
}

/**
 * How long to skip a profile for one confirmed capacity failure: the instant the provider named when it named a usable
 * one, the standing default when it named nothing, and never less than `MIN_QUOTA_COOLDOWN_MS`. The upper clamp is the
 * ledger's, applied on write and on read (`src/profile-health.mjs`), because a value that is too *long* is the one that
 * can stop admission.
 */
export function cooldownUntil(errorMessage, now = Date.now()) {
  const named = cooldownUntilFrom(errorMessage, now);
  return Math.max(named === undefined ? now + QUOTA_COOLDOWN_MS : named, now + MIN_QUOTA_COOLDOWN_MS);
}

/**
 * A provider whose generation stream classifies its terminal failure. Applied where a provider enters the model
 * catalog, so every model this worker can reach - the fixture, the model proxy, and an explicit API-key provider -
 * reports a dropped stream in the same words to Pi's retry decision. It wraps the stream and nothing else: polling a
 * deferred response, cancelling one, and the provider's catalog are the provider's own.
 */
export function withRetryableInterruptions(provider) {
  const wrap = name => typeof provider[name] !== 'function' ? provider[name]
    : (...args) => classifiedStream(provider[name](...args), args[0]);
  return { ...provider, stream: wrap('stream'), streamSimple: wrap('streamSimple') };
}
