import { createAssistantMessageEventStream, isContextOverflow, isRetryableAssistantError } from '@earendil-works/pi-ai';
import { observeDispatch } from './prompt-evidence.mjs';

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
// re-requests anything. It annotates a terminal message in the *direction* that layer's classifier reads, and only that
// message's own text - a dropped stream the list cannot know is annotated so Pi retries it, and a failure this module
// calls terminal is annotated so Pi does not (see `terminalFailureMessage`, below). Everything else is left exactly as the
// provider sent it, and a failure that stays unrecognized stays unrecognized.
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

// The provider saying, in its own words, that it will not answer *this content*: a safety/guardrail block, a moderation
// flag, a policy refusal, a recitation stop. It is not a transport failure and not a credential problem - the same request
// sent again gets the same refusal - so it is its own kind: the one a repeated-refusal count is read from once that exists,
// and in the meantime the fact that tells a reader no retry will answer.
//
// It deliberately does not match a bare `refused` or `blocked`, because both are ordinary transport words here:
// `connection refused`/`ECONNREFUSED` is a dropped connection pi-ai retries, and `blocked by the provider` names no
// decision. It does not match a bare `moderation`, `safety` or `content filter` either: those are also the *names of
// subsystems*, and a sentence like `503 moderation service unavailable` or `invalid API key for moderation endpoint`
// mentions one without the provider having decided anything about the content. So a refusal is only matched where a
// decision word sits beside it (blocked, flagged, violation, policy, filtered) or where the provider states the refusal
// itself (`declined to answer`, `prompt blocked: SAFETY`, `provider stopped with: sensitive`). It is tested before the
// credential words because a gateway's `403 Forbidden` is frequently a guardrail block rather than a bad key: the
// sentence's content is what names the remedy, and a status code alone never does (it is not matched anywhere here).
const PROVIDER_REFUSAL = /\bcontent[ _-]?filter(?:ing|ed)?\b|\bcontent[ _-]?polic(?:y|ies)(?:[ _-]?violation)?\b|\bsafety (?:system|polic(?:y|ies)|filter|guardrail)s?\b|\bmoderation (?:block|flag(?:ged|ging)?|filter(?:ing|ed)?|decision|refusals?|rejections?|polic(?:y|ies)|violation)\b|\bpolic(?:y|ies) violation\b|\bviolat(?:e|es|ed|ing) (?:our|the) (?:usage|content|safety) polic(?:y|ies)\b|\b(?:prompt|response|output|completion) (?:was |is )?blocked\b|\bblocked:?\s*(?:safety|sensitive|polic(?:y|ies)|content)\b|\bprovider stopped with:?\s*(?:sensitive|blocked|safety|polic(?:y|ies)|refusal|content)\b|\bflagged (?:by|as|for) (?:our |the )?(?:safety|moderation|content|polic(?:y|ies)|provider|guardrail)\b|\brecitation\b|\b(?:declined|refus(?:ed|es|al)) to (?:answer|respond|generate|complete|comply)\b|\bblocked (?:by|as|due to) (?:our |the )?(?:safety|moderation|content|polic(?:y|ies)|guardrail)s?\b/i;

// Who is allowed to ask at all: a rejected or missing credential, a token that expired, or a route the account may not use.
// These are the wording pi-ai on its own would mostly retry as load (`401`, `403`), and no retry can change them - the same
// request from the same credentials is refused again - so they are named rather than left in `permanent`. The patterns stay
// on credential nouns (`api key`, `token`, `credentials`) and on the provider's own status words; a bare `auth`, `key` or
// `token` would match unrelated prose, and `x-api-key` is spelled out because that is the header name a gateway rejects by.
const AUTH = /\b(?:invalid|incorrect|missing)[ _-]?(?:x[ _-]?)?api[ _-]?key\b|\bapi[ _-]?key (?:is )?(?:invalid|missing|required|expired|revoked|not valid|not set|unrecognized)\b|\bapi[ _-]?key (?:does not exist|not found|unknown)\b|\bno (?:api[ _-]?key|credentials)\b|\bunauthori[sz]ed\b|\bunauthenticated\b|\bmissing (?:authentication|auth)?[ _-]?credentials?\b|\b(?:authentication|auth)[ _-]?credentials?\b|\b(?:invalid|failed) authentication\b|\bauthentication[ _-]?(?:failed|failure|error|required|exception)\b|\b(?:authentication|auth|access|bearer|refresh)[ _-]?token (?:is )?(?:expired|invalid|revoked|missing)\b|\bpermission denied\b|\binsufficient (?:permissions?|scopes?)\b|\baccess denied\b|\bforbidden\b|\b(?:credentials?|bearer token|access token|token) (?:are|is) (?:invalid|expired|revoked|missing)\b|\bnot (?:signed|logged) in\b/i;

// An availability failure: the provider is up but cannot serve this request right now. Its wording is checked before the
// four specific kinds below, and what it does is *veto* them rather than name a kind - the sentence is then settled by the
// transport list (`isRetryableAssistantError`) exactly as it would have been without this classifier. The reason is that the
// words those kinds are built from are also the names of subsystems and units: `503 moderation service overloaded` is not a
// decision about the content, `503 Service Unavailable: cannot determine context window` is not a size problem, and
// `429 Too Many Requests: maximum tokens per minute exceeded` is a quota claim about *rate*, not about the window. In each
// the availability fact is the one that decides the attempt, and pi-ai already knows those words.
//
// A 5xx earns the veto only where the sentence presents it as a *status*: after a status marker (`HTTP 503`, `status: 500`,
// `status_code=502`, `"status":503`, `error code 504`), immediately before the reason phrase that belongs to it (`500
// Internal Server Error`, `503 Service Unavailable`, `504 Gateway Timeout`), or with a status colon after it (`500: ...`).
// A bare number is not a status: `retry after 500 seconds` and `retry in 500 ms` both contain `500`, and reading either as
// `503 Service Unavailable` vetoed the credential, refusal and configuration kinds the same sentence named - so
// `429 Unauthorized: invalid API key, retry after 500 seconds`, `429 content policy violation: retry in 500 ms` and
// `429: model_not_found, retry in 500 ms` were all retried as load. The statuses matched are the set pi-ai's own list
// retries (5xx plus Cloudflare's 520/524/525), so nothing this classifier does not recognize is invented here.
const SERVER_STATUS = String.raw`5(?:00|02|03|04|20|24|25)`;
const UNAVAILABILITY = new RegExp([
  String.raw`\b(?:http(?:/[0-9.]+)?|status(?:[ _-]?code)?|error[ _-]?code|response[ _-]?code)["']?\s*[:=]?\s*${SERVER_STATUS}\b`,
  String.raw`\b${SERVER_STATUS}\b\s*[-:]?\s*(?:internal server error|bad gateway|service unavailable|gateway time-?out|unknown error|a timeout occurred|ssl handshake failed)\b`,
  String.raw`\b${SERVER_STATUS}\s*:`,
  String.raw`\boverloaded\b`,
  String.raw`\bservers? (?:are )?(?:currently )?(?:too )?busy\b`,
  String.raw`\bhigh demand\b`,
  String.raw`\b(?:service|provider|upstream)[ _-]?(?:is |are )?(?:temporarily |currently )?unavailable\b`,
  String.raw`\btemporarily unavailable\b`,
  String.raw`\bat capacity\b`,
  String.raw`\badmission ceiling\b`,
  String.raw`\bexceeded request buffer limit\b`,
  String.raw`\bupstream_stream_read_error\b`,
  String.raw`\bupstream (?:connect|request failed)\b`,
].join('|'), 'i');

// A failure that repeating cannot change and that names no credential, content or window: the model or route does not exist,
// or a capability is not offered. Kept to what pi-ai does *not* already call transient or overflow, and to names rather than
// generic complaints - a bare `malformed` or `bad request` says nothing about which request was wrong, and a stream that
// arrives malformed still ends in the gateway sentence this module retries (`INTERRUPTED_STREAM`).
const PERMANENT = /\bmodel_not_found\b|\bdoes not exist\b|\bunknown model\b|\bunsupported (?:model|parameter|value|api)\b/i;

/**
 * Every kind `classifyGenerationFailure` can return, in the order the classifier tests them.
 *
 * It is a closed set of short snake_case tokens because two callers already treat one as an enum: the ledger records the
 * kind in `task_ledger.failure_code` (whose column shape is `/^[a-z][a-z0-9_]{0,39}$/`) so a failure can be counted
 * without reading the provider's sentence, and the live projection shows it beside the retrying attempt. It is a
 * *provider* classification and not a Task failure code: `src/task-store.mjs` owns the codes for the ways a Task itself
 * ends (`missing_finish`, `finish_rejected`, ...), and the two only meet in that one column.
 */
export const GENERATION_FAILURE_KINDS = Object.freeze([
  'capacity_cooldown', 'quota_exhausted', 'provider_refusal', 'auth', 'context_overflow', 'permanent', 'transient', 'unknown',
]);

// The annotations this module appends to a provider's sentence (`[manolo <kind>: ...]`). They are manolo's own statement
// about a failure, never evidence about it, so `classifyGenerationFailure` reads the sentence with them removed - a marker
// must not be able to change the kind it was written beside. That is what lets the terminal marker below use a phrase the
// classifier would otherwise read as a different kind.
const MANOLO_MARKER = /\[manolo [a-z][a-z0-9_]{0,39}: [^\]]*\]/g;
const MANOLO_MARKER_ONE = /\[manolo [a-z][a-z0-9_]{0,39}: [^\]]*\]/;
const unannotated = text => text.replace(MANOLO_MARKER, ' ').replace(/\s{2,}/g, ' ').trim();

/**
 * What one terminal model failure means for the attempt budget.
 *
 * - `transient`: a dropped stream, a timeout, or a temporary upstream failure. A bare 429 throttle is here too: its
 *   short `Retry-After` is evidence of load, not of an exhausted allowance, and Pi's own backoff (2s/4s/8s) already
 *   waits longer than any throttle window it would be told to respect.
 * - `quota_exhausted`: the account's allowance is confirmed gone until it resets. Not attempted.
 * - `capacity_cooldown`: the provider has put this model (and so this profile) in a cooldown, and usually said when it
 *   ends. The kind exists for the *next admission*, not for this one: the message is marked terminal for the layer that
 *   owns the retry (`TERMINAL_CAPACITY_MARKER`), so the submission spends none of its budget inside a window the provider
 *   has already closed, and the profile is skipped until it clears (`src/profile-health.mjs`) instead of being handed the
 *   next Task's dispatch.
 * - `provider_refusal`: the provider declined to answer this content - a safety block, a moderation flag, a policy refusal.
 *   Not attempted: the same content is refused again. It is a *decision about the request* rather than a transport fact, so
 *   it is the kind a later repeated-refusal check counts; naming it is all this classifier does.
 * - `auth`: rejected, missing or expired credentials, or a route this account may not use. Not attempted; the remedy is in
 *   the profile's configuration, not in the attempt budget.
 * - `context_overflow`: the request did not fit the model's window. Not attempted unchanged: a second identical request
 *   overflows identically, and the one safe recovery (shed context, ask once) belongs to the execution holding the
 *   conversation.
 * - `permanent`: a configuration failure that is none of the above - the model or route does not exist, or the request shape
 *   is not accepted. Not attempted.
 * - `unknown`: not recognized, so no claim about quota or transience is made and nothing is repeated.
 *
 * `recognizedBy` says who classified a *transient* failure: `pi-ai` when its own list already did, `manolo` when the
 * gateway wording above did. Only the second case is a message Pi has to be *told* about, in one direction or the other.
 * The result carries the kind and never the sentence it was read from, so a provider's text - which can quote a request, a
 * key fragment or a customer's content - is not copied into a ledger column or a live projection by classifying it.
 *
 * **Precedence is fixed and is the point of the order below**: the provider's own cooldown window, then a confirmed
 * exhausted allowance, then an availability failure (which vetoes the four specific kinds and is settled by the transport
 * list), then a content refusal, then credentials, then the request's size, then configuration, then transport. Two facts
 * can appear in one sentence (a gateway relaying `429 model_cooldown: context length exceeded`, a provider copying a `403
 * Forbidden` around a guardrail block, a proxy appending `insufficient_quota` to an auth error), and the first one that
 * names a *remedy* is the kind recorded. `context_overflow` is not a pattern of this file's own: it is `isContextOverflow`
 * from pi-ai, the same predicate `pi-durable` uses to decide that an attempt is compacted rather than repeated, so the name
 * and the action can never disagree. Manolo's own markers are stripped before any of this, so an annotation can never
 * change the kind it was appended beside.
 */
export function classifyGenerationFailure(errorMessage) {
  if (typeof errorMessage !== 'string') return { kind: 'unknown', retryable: false };
  const text = unannotated(errorMessage);
  if (!text.trim()) return { kind: 'unknown', retryable: false };
  // The provider's own cooldown wording is tested before the generic exhaustion list, and not the other way round: a
  // message that names a cooldown time says the *model* is closed until then, which is a narrower fact than "a quota
  // number was mentioned", and it is the fact the remedy follows from (wait, rather than buy).
  if (PROFILE_COOLDOWN.test(text)) return { kind: 'capacity_cooldown', retryable: false };
  if (EXHAUSTED_QUOTA.test(text)) return { kind: 'quota_exhausted', retryable: false };
  // An availability failure names a provider that cannot serve this request right now, and the subsystem or unit it mentions
  // is not a decision about the content, nor the size of the window. It is left to the transport list below.
  if (!UNAVAILABILITY.test(text)) {
    // The provider decided about the *content*: a narrower, and differently remedied, fact than who may ask or how much fits.
    if (PROVIDER_REFUSAL.test(text)) return { kind: 'provider_refusal', retryable: false };
    if (AUTH.test(text)) return { kind: 'auth', retryable: false };
    if (isContextOverflow({ stopReason: 'error', errorMessage: text })) return { kind: 'context_overflow', retryable: false };
    if (PERMANENT.test(text)) return { kind: 'permanent', retryable: false };
  }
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

/**
 * The marker manolo appends to a confirmed capacity failure so the *durable* layer stops retrying it, and why it is a
 * marker at all.
 *
 * The retry is not decided in this repository. `pi-durable`'s generation task decides it in one expression -
 * `@earendil-works/pi-durable/dist/harness/generation.js`: `retry = message.stopReason === "error" &&
 * isRetryableAssistantError(message) && policy.enabled && attempt <= policy.maxRetries` - and the only thing it consults is
 * `isRetryableAssistantError` from `pi-ai` (`dist/utils/retry.js`), which is two text patterns over `errorMessage`. There is
 * no veto hook, no error-code field, and no settings value this repository can set for one message: the message text is the
 * one input both layers read. So the repo makes the terminal message the shape that layer already refuses.
 *
 * `quota exceeded` is pi-ai's own generic word for an exhausted amount (its comment: "Generic quota/budget/billing
 * exhaustion"), and it is checked *before* its retryable patterns, which is what makes it win over the `429` in the
 * provider's sentence. The marker is labelled as manolo's and states the consequence, so the sentence a reader of the Task
 * sees still leads with the provider's own words and then explains why nothing was repeated.
 *
 * **Why this is not only about capacity any more.** The same asymmetry is true of every kind this module calls terminal: a
 * gateway that wraps a provider failure - `Provider returned error: blocked by our safety system` - matches pi-ai's
 * `provider returned error` phrase, so the durable layer spends the whole budget on answers that cannot change. The
 * classification and the attempt must agree, so a message is marked whenever this module says `retryable: false` *and*
 * pi-ai would have retried it - for a rejected credential, a content refusal, a refused route and a cooling window alike.
 * Two kinds are deliberately left alone: an `unknown` failure, where this module makes no claim and the attempt stays
 * pi-ai's own, and a `context_overflow`, which the durable layer never retries anyway because it compacts instead (the
 * reason `pi-durable`'s generation task reads `isContextOverflow` before its retry expression), so marking it would only
 * put an annotation in a failure text for no decision.
 *
 * Every marker therefore carries `quota exceeded`, because that is the only terminal vocabulary pi-ai has. The
 * classification is unaffected by a marker for a mechanical reason rather than a lucky ordering: the classifier reads the
 * sentence with manolo's markers removed (`unannotated`), so the kind stays whatever the provider's own words say - a
 * marked refusal is still a refusal, a marked credential failure is still `auth` - the cooldown deadline is still parsed
 * from the provider's own instant, and the profile is still cooled only for the two cooling kinds.
 *
 * Marking a message is one-way and idempotent, and only ever applied to a message pi-ai would retry *and* this module calls
 * terminal - an exhausted quota pi-ai already refuses, a throttle that is load, and an unrecognized failure are all left
 * exactly as the provider sent them.
 */
export const TERMINAL_CAPACITY_MARKER = '[manolo capacity_cooldown: quota exceeded; not retried before the named reset]';

// The kinds whose repetition cannot differ from their first attempt, and which therefore tell the durable layer to stop.
// `context_overflow` is absent because pi-durable already refuses to retry one (see the comment above); `unknown` is absent
// because this module makes no claim about it.
export const TERMINAL_KINDS = Object.freeze(['capacity_cooldown', 'quota_exhausted', 'provider_refusal', 'auth', 'permanent']);

const terminalMarker = kind => `[manolo ${kind}: not retried; repetition cannot help (quota exceeded is the retry layer's stop phrase)]`;

/**
 * The terminal message the durable layer classifies: unchanged unless this module says the failure cannot be retried and
 * pi-ai would have retried it, in which case one manolo marker is appended. The capacity kinds keep their own marker (it
 * names the reset the profile waits for); every other terminal kind says only that repetition cannot help. Unchanged for a
 * message that already carries a marker, so a second pass leaves one.
 */
export function terminalFailureMessage(message) {
  if (message?.stopReason !== 'error' || typeof message.errorMessage !== 'string') return message;
  if (MANOLO_MARKER_ONE.test(message.errorMessage)) return message;
  const classification = classifyGenerationFailure(message.errorMessage);
  if (classification.retryable || !TERMINAL_KINDS.includes(classification.kind)) return message;
  if (!isRetryableAssistantError({ stopReason: 'error', errorMessage: message.errorMessage })) return message;
  message.errorMessage = `${message.errorMessage} ${coolsProfile(classification.kind)
    ? TERMINAL_CAPACITY_MARKER : terminalMarker(classification.kind)}`;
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
          terminal = terminalFailureMessage(retryableInterruptionMessage(event.error));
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
 * The two kinds whose remedy is a profile cooldown: a confirmed exhausted allowance and the provider's own cooldown. Both
 * fail the generation on the spot - the message is made terminal for the layer that owns the retry when that layer would
 * otherwise retry it - and what they share is the *admission* consequence: the profile is skipped until its deadline.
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
    : (...args) => {
      // The one boundary every request enters a provider object at, so it is also where a prepared attempt's
      // `dispatched` fact is proven (see `src/prompt-evidence.mjs`). It reads only the ticket the transport adapter left
      // on this call's own options and writes nothing the request depends on: no ticket, no fact.
      observeDispatch(args[0], args[1], args[2]);
      return classifiedStream(provider[name](...args), args[0]);
    };
  return { ...provider, stream: wrap('stream'), streamSimple: wrap('streamSimple') };
}
