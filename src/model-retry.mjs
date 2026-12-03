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

// A failure that repeating cannot change: credentials, configuration, or a request the provider will refuse again.
const PERMANENT = /invalid api key|incorrect api key|unauthorized|authentication|permission denied|forbidden|model_not_found|does not exist|context (?:length|window)|too many tokens|content_filter/i;

/**
 * What one terminal model failure means for the attempt budget.
 *
 * - `transient`: a dropped stream, a timeout, or a temporary upstream failure. A bare 429 throttle is here too: its
 *   short `Retry-After` is evidence of load, not of an exhausted allowance, and Pi's own backoff (2s/4s/8s) already
 *   waits longer than any throttle window it would be told to respect.
 * - `quota_exhausted`: the account's allowance is confirmed gone until it resets. Not attempted.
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
