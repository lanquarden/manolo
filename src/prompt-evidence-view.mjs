// The authorized, redacted view of one execution's prompt evidence.
//
// `src/prompt-evidence.mjs` is the producer: it commits digests of the composition the worker actually handed the
// transport, a link per model request, and the two transport facts it can prove per attempt. This module is the reader
// half of #104 for that evidence, and nothing else: it turns one Conversation's retained document into the bounded document
// a detail surface renders, or into an explicit "unavailable" reading. It is a projection, not a second store - it reads
// the same durable document, never a transcript, and it writes nothing.
//
// Three properties are the whole contract, and each one is a decision rather than a validation:
//
//  - **Strictly the matching submission.** A link is projected only when the run it was prepared in carried a placed
//    submission the caller proves belongs to this execution. Everything else in the document - another run of the same
//    conversation, another execution's corrective or continuation, another owner's Task - is excluded, so a detail can
//    never show a composition the execution did not ask for. The caller's set is this execution's own admission plus the
//    identities its record retained when a corrective, a continuation or a wake replaced the current one inside that same
//    execution; this module never widens it. A document with no matching link is `not_recorded`, which is what an
//    execution from before this evidence existed and one whose document rolled out of its bound both read as: never an
//    empty list that could be mistaken for "there was nothing to send".
//  - **Allowlisted and bounded.** Every field is picked explicitly, clipped and counted; nothing is spread from the
//    durable document. No prompt text, section text, tool name or description, workspace path, provider payload,
//    credential, submission id, turn id or Pi generation id can cross this boundary - the document does not hold the text
//    in the first place, and this projection is the second barrier rather than the only one. The relay re-runs the same
//    `boundedPromptEvidence` on what the worker sent, so the browser-facing shape is enforced on both sides of the wire.
//  - **Unavailable is a reading, not an absence.** `availability` and `reason` are always present, so a surface can say
//    *why* it has nothing: no execution yet, no recorded submission, nothing retained (`legacy` when the execution is
//    already terminal), an unreadable durable read, or a document that did not validate. An unreadable or invalid read is
//    never reported as "nothing ran".
//
// The browser-facing shape, its version and its reading rules are documented once in `docs/prompt-evidence.md` and the
// runtime prompt budget is recorded on the link itself:
// it is projected here per request (`requests[i].budget`) through the same allowlist, and its absence is reported as
// unmeasured rather than as a zero.
import { PROMPT_EVIDENCE_BOUNDS } from './prompt-evidence.mjs';

/**
 * The version of this document, not of the durable evidence. A reader pins it; it moves only for a breaking change
 * (removing, renaming, retyping or narrowing a field). Additive optional keys do not move it.
 */
export const PROMPT_EVIDENCE_VIEW_VERSION = 1;

/**
 * The reading of one model request or one attempt. `refused` is the only value that says a provider was not asked;
 * `dispatched` says the provider object was entered and claims nothing about the answer; `unknown` is absence - not
 * observed, or written before the fact existed - and is never a pass. `refused+dispatched` is both facts recorded for the
 * same attempt, which the fold permits and this view does not collapse into either.
 */
export const PROMPT_EVIDENCE_READING = Object.freeze({
  unknown: 'unknown',
  refused: 'refused',
  dispatched: 'dispatched',
  both: 'refused+dispatched',
});

/**
 * Why an authorized read has no composition to show. `not_recorded` is the legacy reading when the execution is already
 * terminal; `unreadable` and `invalid` are this process's own failures and must never be drawn as "nothing ran".
 */
export const PROMPT_EVIDENCE_VIEW_REASON = Object.freeze({
  noExecution: 'no_execution',
  noSubmission: 'no_submission',
  notCurrent: 'not_current',
  notRecorded: 'not_recorded',
  unreadable: 'unreadable',
  invalid: 'invalid',
});

/**
 * Caps on the few free-form strings this projection carries: the model pin and the provider/model/API names it resolved to.
 * They are catalog values, not owner text, and a catalog that serves a longer name is truncated here rather than trusted.
 */
export const PROMPT_EVIDENCE_VIEW_LIMITS = Object.freeze({
  provider: 64,
  modelId: 128,
  api: 32,
  thinking: 32,
  evaluationModel: 160,
  evaluationBaseline: 160,
  evaluationDetail: 160,
  // The whole document, measured on what a caller sent *and* on what this module would answer. Every field is bounded on
  // its own, so the second check is a formality by construction; the first is not, because a worker from another build (or
  // a damaged document) can offer a field whose list is longer than the producer would ever write, and re-projecting it is
  // work nobody asked for. Both keep one detail answer far below the relay's 1 MiB cap, which a maximal execution
  // transcript already uses a large part of.
  bytes: 64 * 1024,
});

export const EVALUATION_TYPES = Object.freeze(['behavioral', 'host-replay']);
export const EVALUATION_STATUSES = Object.freeze(['pass', 'fail', 'unmeasured']);

const REASONS = Object.values(PROMPT_EVIDENCE_VIEW_REASON);
const HEX = /^[0-9a-f]{64}$/;
const digestOf = value => (typeof value === 'string' && HEX.test(value) ? value : undefined);
const safeCount = value => (Number.isSafeInteger(value) && value >= 0 ? value : undefined);
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
// A catalog value is display metadata, not sanitised text: control characters, bidi controls and unpaired surrogates are
// refused rather than clipped, because a pin that renders differently from what it says is worse than a pin with no value.
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]|\p{Bidi_Control}/u;
const clip = (value, limit) => (typeof value === 'string' && value.length > 0 && value.toWellFormed() === value
  && !UNSAFE.test(value) ? value.slice(0, limit) : undefined);
const cleanText = (value, limit) => (typeof value === 'string' ? clip(value.trim(), limit) : undefined);
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/;

function evaluationEpoch(value) {
  if (Number.isSafeInteger(value) && value > 0 && !Number.isNaN(new Date(value).getTime())) return value;
  if (typeof value === 'string' && ISO_TIMESTAMP.test(value) && !UNSAFE.test(value)) {
    const parsed = Date.parse(value);
    if (Number.isSafeInteger(parsed) && parsed > 0 && !Number.isNaN(new Date(parsed).getTime())) return parsed;
  }
  return undefined;
}

/**
 * Rebuild an optional evaluation reading from unknown input using the closed allowlist. Only `'behavioral'` and
 * `'host-replay'` types and `'pass'`/`'fail'`/`'unmeasured'` statuses are accepted; `model` is kept only for
 * `'behavioral'`, and anything malformed or unsafe is dropped.
 */
export function boundedEvaluation(value) {
  if (!isObject(value)) return undefined;
  if (!EVALUATION_TYPES.includes(value.type)) return undefined;
  if (!EVALUATION_STATUSES.includes(value.status)) return undefined;
  const scenarios = Number.isSafeInteger(value.scenarios) && value.scenarios > 0 ? value.scenarios : undefined;
  const model = value.type === 'behavioral'
    ? cleanText(value.model, PROMPT_EVIDENCE_VIEW_LIMITS.evaluationModel)
    : undefined;
  const baseline = cleanText(value.baseline, PROMPT_EVIDENCE_VIEW_LIMITS.evaluationBaseline);
  const at = evaluationEpoch(value.at);
  const detail = cleanText(value.detail, PROMPT_EVIDENCE_VIEW_LIMITS.evaluationDetail);
  return {
    type: value.type,
    status: value.status,
    ...(scenarios !== undefined && { scenarios }),
    ...(model !== undefined && { model }),
    ...(baseline !== undefined && { baseline }),
    ...(at !== undefined && { at }),
    ...(detail !== undefined && { detail }),
  };
}

/** The explicit "nothing to show, and here is why" document. `legacy` is only meaningful with `not_recorded`. */
export function promptEvidenceUnavailable(reason, { legacy = false } = {}) {
  const kept = REASONS.includes(reason) ? reason : PROMPT_EVIDENCE_VIEW_REASON.invalid;
  return {
    version: PROMPT_EVIDENCE_VIEW_VERSION,
    availability: 'unavailable',
    reason: kept,
    ...(legacy === true && kept === PROMPT_EVIDENCE_VIEW_REASON.notRecorded && { legacy: true }),
  };
}

/** One `{ sha256, bytes }` digest, or nothing. */
function boundedText(value) {
  const sha256 = digestOf(value?.sha256);
  const bytes = safeCount(value?.bytes);
  return sha256 === undefined || bytes === undefined ? undefined : { sha256, bytes };
}

/** One `{ sha256, count }` aggregate over what a bound left out, or nothing. */
function boundedOverflow(value) {
  const sha256 = digestOf(value?.sha256);
  const count = safeCount(value?.count);
  return sha256 === undefined || count === undefined ? undefined : { sha256, count };
}

const boundedTexts = (value, bound) => (Array.isArray(value) ? value.flatMap(entry => boundedText(entry) ?? []).slice(0, bound) : []);

const boundedDigests = (value, bound) => (Array.isArray(value) ? value.filter(entry => digestOf(entry) !== undefined).slice(0, bound) : []);

const boundedIndexes = value => (Array.isArray(value)
  ? [...new Set(value.filter(entry => Number.isSafeInteger(entry) && entry >= 0))].sort((left, right) => left - right) : []);

/** The model pin one request was prepared under. A provider/model pair is the minimum; the rest is optional. */
function boundedPin(value) {
  if (!isObject(value)) return undefined;
  const provider = clip(value.provider, PROMPT_EVIDENCE_VIEW_LIMITS.provider);
  const modelId = clip(value.modelId, PROMPT_EVIDENCE_VIEW_LIMITS.modelId);
  if (provider === undefined || modelId === undefined) return undefined;
  return {
    provider,
    modelId,
    ...(clip(value.api, PROMPT_EVIDENCE_VIEW_LIMITS.api) !== undefined && { api: value.api.slice(0, PROMPT_EVIDENCE_VIEW_LIMITS.api) }),
    ...(safeCount(value.contextWindow) !== undefined && { contextWindow: value.contextWindow }),
    ...(safeCount(value.maxTokens) !== undefined && { maxTokens: value.maxTokens }),
    ...(clip(value.thinking, PROMPT_EVIDENCE_VIEW_LIMITS.thinking) !== undefined && {
      thinking: value.thinking.slice(0, PROMPT_EVIDENCE_VIEW_LIMITS.thinking),
    }),
  };
}

/**
 * How one piece of the composition differs from the same piece of the previous one. Only stored digests are compared, so
 * this can never claim a layer changed on anything but the hashes themselves, and a truncated tail is covered by its
 * aggregate digest instead of by a count this view cannot know.
 */
function boundedDiff(value) {
  if (!isObject(value)) return undefined;
  const from = digestOf(value.from);
  if (from === undefined) return undefined;
  const part = entry => (entry === 'same' || entry === 'changed' ? entry : undefined);
  const list = entry => {
    if (!isObject(entry)) return undefined;
    const changed = boundedIndexes(entry.changed);
    const added = safeCount(entry.added);
    const removed = safeCount(entry.removed);
    // The tail is an aggregate when it is truncated, so a length difference is only reported when both sides kept it.
    return changed.length === 0 && added === undefined && removed === undefined
      ? undefined
      : { changed, ...(added !== undefined && { added }), ...(removed !== undefined && { removed }) };
  };
  const sections = list(value.sections);
  const tools = list(value.tools);
  return {
    from,
    prompt: part(value.prompt) ?? 'changed',
    base: part(value.base) ?? 'same',
    layers: part(value.layers) ?? 'same',
    ...(sections !== undefined && { sections }),
    ...(tools !== undefined && { tools }),
    ...(part(value.overflow) !== undefined && { overflow: part(value.overflow) }),
  };
}

/** One composition: its id, the prompt and tool fingerprints, the per-layer digests, and its diff when it is not first. */
function boundedComposition(value) {
  if (!isObject(value)) return [];
  const id = digestOf(value.id);
  const prompt = value.prompt;
  const tools = value.tools;
  if (id === undefined || !isObject(prompt) || !isObject(tools)) return [];
  const promptSha256 = digestOf(prompt.sha256);
  const promptBytes = safeCount(prompt.bytes);
  const base = boundedText(prompt.base);
  const layersSha256 = digestOf(prompt.layers?.sha256);
  const layersCount = safeCount(prompt.layers?.count);
  const toolsSha256 = digestOf(tools.sha256);
  const toolsCount = safeCount(tools.count);
  if ([promptSha256, promptBytes, base, layersSha256, layersCount, toolsSha256, toolsCount].includes(undefined)) return [];
  const promptOverflow = boundedOverflow(prompt.overflow);
  const toolsOverflow = boundedOverflow(tools.overflow);
  return [{
    id,
    prompt: {
      sha256: promptSha256,
      bytes: promptBytes,
      base,
      layers: { sha256: layersSha256, count: layersCount },
      sections: boundedTexts(prompt.sections, PROMPT_EVIDENCE_BOUNDS.sections),
      ...(promptOverflow !== undefined && { overflow: promptOverflow }),
    },
    tools: {
      sha256: toolsSha256,
      count: toolsCount,
      digests: boundedDigests(tools.digests, PROMPT_EVIDENCE_BOUNDS.tools),
      ...(toolsOverflow !== undefined && { overflow: toolsOverflow }),
    },
  }];
}

/** One attempt's two facts, as the vocabulary above reads them. */
function boundedAttempt(value) {
  if (!isObject(value)) return [];
  const attempt = safeCount(value.attempt);
  if (attempt === undefined || attempt < 1) return [];
  const refusedAt = safeCount(value.refusedAt);
  const dispatchedAt = safeCount(value.dispatchedAt);
  const reading = dispatchedAt !== undefined
    ? (refusedAt !== undefined ? PROMPT_EVIDENCE_READING.both : PROMPT_EVIDENCE_READING.dispatched)
    : (refusedAt !== undefined ? PROMPT_EVIDENCE_READING.refused : PROMPT_EVIDENCE_READING.unknown);
  return [{
    attempt,
    reading,
    ...(refusedAt !== undefined && { refusedAt }),
    ...(dispatchedAt !== undefined && { dispatchedAt }),
  }];
}

/**
 * The runtime budget one request was prepared under, as `src/prompt-evidence.mjs` records it on the link. It is estimated
 * from the served bytes and the live trim policy, never billed usage, and it is fixed-size. Absent means unmeasured - a
 * legacy link, an unknown catalog window, or a producer installed without the live policy - never a zero budget.
 *
 * The producer's own arithmetic (`usable = window - reserve`, `fixed = instructions + tools`,
 * `history = usable - fixed`) is re-checked here rather than trusted: a budget that does not add up is not forwarded as a
 * fact, because every reader of it is being asked to believe its numbers. `history` may be negative, which is the
 * overrun a surface must name rather than clamp.
 */
function boundedBudget(value) {
  if (!isObject(value) || value.estimated !== true) return undefined;
  const window = safeCount(value.window);
  const reserve = safeCount(value.reserve);
  const usable = safeCount(value.usable);
  const instructions = safeCount(value.instructions);
  const tools = safeCount(value.tools);
  const fixed = safeCount(value.fixed);
  // Negative history means the fixed layers alone exceed the input budget.
  const history = Number.isSafeInteger(value.history) ? value.history : undefined;
  if ([window, reserve, usable, instructions, tools, fixed, history].includes(undefined)) return undefined;
  if (usable !== window - reserve || fixed !== instructions + tools || history !== usable - fixed) return undefined;
  const trim = boundedTrim(value.trim);
  if (trim === undefined) return undefined;
  return { estimated: true, window, reserve, usable, instructions, tools, fixed, history, trim };
}

/** The trim policy that applies to this conversation, with the target it actually enforces. */
function boundedTrim(value) {
  if (!isObject(value)) return undefined;
  if (value.policy === 'context-cut') {
    const high = safeCount(value.high);
    const low = safeCount(value.low);
    return high === undefined || low === undefined || low >= high ? undefined : { policy: 'context-cut', high, low };
  }
  if (value.policy === 'pi-compaction') {
    const at = safeCount(value.at);
    // Pi subtracts backgroundTokens even on a narrow model, where the threshold can be negative.
    const background = Number.isSafeInteger(value.background) ? value.background : undefined;
    const keepRecent = safeCount(value.keepRecent);
    return [at, background, keepRecent].includes(undefined) || background > at
      ? undefined : { policy: 'pi-compaction', at, background, keepRecent };
  }
  return undefined;
}

/** One model request: the composition it carried, its pin, and what is known about its attempts. */
function boundedRequest(value) {
  if (!isObject(value)) return [];
  const composition = digestOf(value.composition);
  if (composition === undefined) return [];
  const attempts = (Array.isArray(value.attempts) ? value.attempts.flatMap(boundedAttempt) : [])
    .slice(-PROMPT_EVIDENCE_BOUNDS.attempts);
  const at = safeCount(value.at);
  const model = boundedPin(value.model);
  const budget = boundedBudget(value.budget);
  const diff = boundedDiff(value.diff);
  return [{
    composition,
    ...(at !== undefined && { at }),
    status: 'prepared',
    ...(model !== undefined && { model }),
    reading: requestReading(attempts),
    attempts,
    ...(budget !== undefined && { budget }),
    // A transition is a property of the request, not of the deduplicated composition: the same composition can be carried
    // again later, and only the request knows it followed a different one.
    ...(diff !== undefined && { diff }),
  }];
}

/**
 * Rebuild one evidence document from unknown input: the allowlist, the bounds and the version, in one place, so the worker
 * that produces it and the relay that forwards it cannot disagree. `undefined` means the value is not this document at all
 * and the caller decides what to do with that; in the worker it is reported as `invalid`, in the relay the field is
 * dropped and the detail around it still answers.
 */
export function boundedPromptEvidence(value) {
  if (!isObject(value) || value.version !== PROMPT_EVIDENCE_VIEW_VERSION) return undefined;
  if (Buffer.byteLength(JSON.stringify(value), 'utf8') > PROMPT_EVIDENCE_VIEW_LIMITS.bytes) return undefined;
  if (value.availability === 'unavailable') {
    const reason = REASONS.includes(value.reason) ? value.reason : undefined;
    if (reason === undefined) return undefined;
    return promptEvidenceUnavailable(reason, { legacy: value.legacy === true });
  }
  if (value.availability !== 'available') return undefined;
  const compositions = (Array.isArray(value.compositions) ? value.compositions.flatMap(boundedComposition) : [])
    .slice(-PROMPT_EVIDENCE_BOUNDS.records);
  const records = new Set(compositions.map(composition => composition.id));
  // A request that names a composition the document no longer holds is not shown: guessing which composition it carried
  // is exactly the claim this evidence exists to prevent.
  const requests = (Array.isArray(value.requests) ? value.requests.flatMap(boundedRequest) : [])
    .filter(request => records.has(request.composition))
    .slice(-PROMPT_EVIDENCE_BOUNDS.links);
  if (compositions.length === 0 || requests.length === 0) return undefined;
  const evaluation = boundedEvaluation(value.evaluation);
  const document = {
    version: PROMPT_EVIDENCE_VIEW_VERSION,
    availability: 'available',
    compositions,
    requests,
    ...(evaluation !== undefined && { evaluation }),
  };
  // The bounds above make this a formality; it stays because the relay's 1 MiB answer cap is shared with an execution
  // transcript that already uses a large part of it, and an additive detail must never be what pushes a detail over.
  if (Buffer.byteLength(JSON.stringify(document), 'utf8') > PROMPT_EVIDENCE_VIEW_LIMITS.bytes) return undefined;
  return document;
}

/**
 * Attach a matched evaluation reading to an available evidence view through the same bounded wire allowlist. Never
 * attaches an evaluation to an `unavailable` document, and falls back to the view unchanged if the result does not fit.
 */
export function attachPromptEvaluation(view, evaluation) {
  if (!isObject(view) || view.availability !== 'available') return view;
  const bounded = boundedEvaluation(evaluation);
  if (bounded === undefined) return view;
  return boundedPromptEvidence({ ...view, evaluation: bounded }) ?? view;
}

/**
 * The two compositions a diff is between, as the shape `boundedDiff` reads. Only digests are compared, and a list that is
 * truncated on either side reports no `added`/`removed`: the aggregate digest of the tail is the honest fact there.
 */
function compositionDiff(from, to) {
  const same = (left, right) => left === right;
  const list = (left, right, leftOverflow, rightOverflow) => {
    const length = Math.min(left.length, right.length);
    const changed = [];
    for (let index = 0; index < length; index += 1) if (!same(left[index].sha256, right[index].sha256)) changed.push(index);
    // A count is only reported when neither side hid a tail behind its aggregate digest.
    const truncated = leftOverflow !== undefined || rightOverflow !== undefined;
    return {
      changed,
      ...(!truncated && { added: Math.max(0, right.length - left.length), removed: Math.max(0, left.length - right.length) }),
    };
  };
  const overflowSame = (left, right) => (left === undefined && right === undefined) || (left !== undefined && right !== undefined && left.sha256 === right.sha256);
  return {
    from: from.id,
    prompt: same(from.prompt.sha256, to.prompt.sha256) ? 'same' : 'changed',
    base: same(from.prompt.base.sha256, to.prompt.base.sha256) ? 'same' : 'changed',
    layers: same(from.prompt.layers.sha256, to.prompt.layers.sha256) ? 'same' : 'changed',
    sections: list(from.prompt.sections, to.prompt.sections, from.prompt.overflow, to.prompt.overflow),
    tools: list(from.tools.digests.map(sha256 => ({ sha256 })), to.tools.digests.map(sha256 => ({ sha256 })),
      from.tools.overflow, to.tools.overflow),
    ...(!overflowSame(from.prompt.overflow, to.prompt.overflow) || !overflowSame(from.tools.overflow, to.tools.overflow)
      ? { overflow: 'changed' } : { overflow: 'same' }),
  };
}

/** The reading of one request over its own attempts: a recorded dispatch outranks a refusal, and absence is `unknown`. */
function requestReading(attempts) {
  if (attempts.some(attempt => attempt.dispatchedAt !== undefined)) return PROMPT_EVIDENCE_READING.dispatched;
  if (attempts.some(attempt => attempt.refusedAt !== undefined)) return PROMPT_EVIDENCE_READING.refused;
  return PROMPT_EVIDENCE_READING.unknown;
}

const submissionText = value => (typeof value === 'string' || typeof value === 'number' ? String(value) : undefined);

/**
 * The stored record as this document reads it. The stored composition names its base layer `content`; this view calls the
 * same digest `base`, because that is what a reader compares it with (the split is base plus sections). Nothing else is
 * renamed and nothing is added: the rename happens here, once, so `boundedPromptEvidence` has one shape to enforce.
 */
function compositionOf(record) {
  const prompt = record?.prompt;
  return {
    id: record?.id,
    prompt: {
      sha256: prompt?.sha256,
      bytes: prompt?.bytes,
      base: prompt?.content,
      layers: prompt?.layers,
      sections: prompt?.sections,
      ...(prompt?.overflow !== undefined && { overflow: prompt.overflow }),
    },
    tools: record?.tools,
  };
}

/**
 * Project one Conversation's retained evidence for one execution. `submissions` are the placed submissions this execution is
 * allowed to show - a Task execution's own admitted submission and the ones its record retained when a corrective, a
 * continuation or a wake replaced it inside the same execution, or a turn's own submission - and a link is projected only
 * when the run it belongs to carried one of them. `legacy` is the caller's knowledge that the execution is already
 * terminal, so `not_recorded` can be named as the legacy/eviction reading rather than as an execution that has not asked
 * yet.
 */
export function promptEvidenceView({ doc, submissions, legacy = false } = {}) {
  const wanted = new Set((Array.isArray(submissions) ? submissions : []).map(submissionText).filter(value => value !== undefined));
  const links = Array.isArray(doc?.links) ? doc.links : [];
  const records = new Map((Array.isArray(doc?.records) ? doc.records : [])
    .flatMap(record => (digestOf(record?.id) === undefined ? [] : [[record.id, record]])));
  const matched = links
    .filter(link => Array.isArray(link?.inputs) && wanted.size > 0 && link.inputs.some(input => wanted.has(String(input))))
    .map(link => ({ link, record: records.get(link.record) }))
    // A link whose record is gone is not shown: it would be a request with no composition, and this document never dangles.
    .filter(entry => entry.record !== undefined)
    .sort((left, right) => (left.link.at ?? 0) - (right.link.at ?? 0) || String(left.link.record).localeCompare(String(right.link.record)));
  if (matched.length === 0) return promptEvidenceUnavailable(PROMPT_EVIDENCE_VIEW_REASON.notRecorded, { legacy });
  const compositions = [];
  const seen = new Set();
  for (const { record } of matched) {
    if (seen.has(record.id)) continue;
    seen.add(record.id);
    compositions.push(compositionOf(record));
  }
  const value = boundedPromptEvidence({
    version: PROMPT_EVIDENCE_VIEW_VERSION,
    availability: 'available',
    compositions,
    requests: matched.map(({ link }) => ({
      composition: link.record,
      at: link.at,
      status: 'prepared',
      model: link.model,
      budget: link.budget,
      attempts: (Array.isArray(link.attempts) ? link.attempts : []).flatMap(attempt => {
        const entry = boundedAttempt({
          attempt: attempt?.attempt,
          refusedAt: attempt?.refused?.at,
          dispatchedAt: attempt?.dispatched?.at,
        })[0];
        return entry === undefined ? [] : [entry];
      }).slice(-PROMPT_EVIDENCE_BOUNDS.attempts),
    })),
  });
  // Rebuilt through the same validator the relay runs, so the producer cannot emit a shape the consumer would drop.
  if (value === undefined) return promptEvidenceUnavailable(PROMPT_EVIDENCE_VIEW_REASON.invalid);
  const byComposition = new Map(value.compositions.map(composition => [composition.id, composition]));
  // The transition belongs to the request: consecutive requests *of this execution* are compared, so a return to an earlier
  // composition after a changed one is a transition the execution really made. Deduplicating compositions first would lose
  // that return, and the record order in the durable document is most-recently-used, never chronological.
  const requests = value.requests.map((request, index) => {
    const current = byComposition.get(request.composition);
    const previous = index === 0 ? undefined : byComposition.get(value.requests[index - 1].composition);
    if (previous === undefined || current === undefined || previous.id === current.id) return request;
    const diff = boundedDiff(compositionDiff(previous, current));
    return diff === undefined ? request : { ...request, diff };
  });
  return boundedPromptEvidence({ ...value, requests }) ?? value;
}
