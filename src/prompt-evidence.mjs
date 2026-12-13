// What the model was prepared to be sent, as content-addressed digests.
//
// A Blueprint snapshot, an operator instruction or a tool description does not by itself say what a request carried: Pi
// Durable composes one `pi.system` message out of the pinned agent sections, the conversation's instruction text and the
// tool declarations of the selected extensions, and patches it positionally as the conversation changes. This module
// records that composition - the replayed system prompt and the canonical tool declarations - as hashes only, once per
// distinct composition, and links every model request that used it. Two consequences follow, which is all #90 asks of it:
//
//   - A changed instruction or tool declaration is a different record, and the record it replaced is kept: a later request
//     that differs keeps both references, so a host regression can be told from a model that was given different text.
//   - An unchanged composition re-uses its record and adds a link, so a retry, a tool round, a restart or a replay of the
//     same request never duplicates the evidence and never mints a second identity for it.
//
// A record's identity is the composed *layers*, not only the bytes they render to. The base prompt content is digested
// whether or not it is empty, each section is digested in composition order, and that pair is the split: the same text as
// an empty base plus a section is a different record from that text as the base with no section, so a reused record always
// describes the composition the request carried, never the one it replaced. A persona-only change is attributable instead
// of moving only the whole prompt digest, and a layer or declaration beyond the stored bound is still covered by an
// aggregate digest of the tail - a change there never hides behind the count.
//
// A link is unique on the triple (generation, composition, model pin), not on the generation alone: a generation that is
// retried with different instructions, or under a different pinned model, carries two references rather than losing the
// first one. Its pin is the attempt's own committed checkpoint, not the conversation's live agent document, which a later
// admission may already have rewritten: the link names the model the composition was prepared under, and only a checkpoint
// that carries no pin falls back to the live document. Records are kept in most-recently-used order and a link is evicted
// together with the record it names, so the bounded document never keeps a reference to a composition it no longer holds.
//
// The observation is taken in Pi's own `beforeRequest` hook chain (`GenerationTask`), after every hook that can rewrite
// `messages`, because that is the value the transport is handed: `src/conversation-context-extension.mjs` (the context
// cut) returns the messages Pi derives from the `head` marker it committed, and this extension is installed after it, so
// it observes the post-cut request. Hooks run in the settings selection's order followed by the conversation's own
// `extensions.add` (`src/worker.mjs` adds Memini per turn, `src/task-tools.mjs` adds it for a Blueprint with a memory
// grant); Memini injects a recalled block into a *user* message, so the replayed system prompt and the tool declarations
// this module hashes are the ones the transport receives. That equality is asserted against the provider's own view of
// every case in `test/prompt-evidence.test.mjs` rather than assumed here.
//
// Prepared, and then the two transport facts that can be proven about the attempt. The record is committed before the
// attempt reaches the provider, so it says what the request was prepared with and never that a model read it: a crash
// between this commit and the transport, or a write that failed, leaves exactly one of two honest readings - `prepared`,
// or no evidence at all (`unmeasured`). Two boundaries can then prove one fact each about an attempt, and they are stored
// on the link as `attempts`, not as a new status or a new document:
//
//   - `refused`: the cut's own `Models` adapter answered the request with its overflow instead of forwarding it, so no
//     provider was asked. It is the cut's mark that says so (`refuses()`), and this module only names the event.
//   - `dispatched`: the provider object's stream was entered for that request, so the provider was asked. A request the
//     host `Models` adapter merely forwarded is *not* a dispatch - an unresolvable credential fails between the adapter
//     and the provider and enters nothing - and neither is an HTTP response, which only a per-transport hook could see and
//     several transports (bedrock, the fixture) do not offer. `received`, billing and `served` are not written at all:
//     entering the provider is the strongest fact universal to every API this worker can be configured with.
//
// Anything else is absence, and absence reads `unmeasured`: an attempt that was prepared and then neither refused nor
// dispatched (a credential failure, a crash, an attempt whose evidence commit failed), an attempt more than
// `attempts` retries back, and every attempt of a legacy link written before this fact existed. An aborted attempt is
// `dispatched` with no further fact: the terminal message is not observed here, so nothing is inferred from its absence.
//
// Binding an observation to the exact request. Hook A writes one ticket per attempt; the adapter takes it for the request
// it is about to forward (recomputing the composition and comparing the pinned provider and model, then deleting it, so a
// request that does not match can never be attributed to it) and hands the same ticket to the provider entry on that
// request's own `options`. The provider entry never looks anything up by content or by message identity, so two identical
// requests in flight, a retry, a compaction and a shared first message cannot be confused with each other; the message
// object is only the one-shot A-to-adapter channel, because Pi reuses it across every request in a Conversation and the
// adapter deletes it from its view as it is taken. That channel is owned by one installation (`createHandOff`), so another
// installation can neither take nor overwrite it, and two preparations that share one leading object while the first is
// still unclaimed fail closed: the object is poisoned and every attempt bound to it reads `unmeasured`, because the
// transport cannot tell which preparation it is serving and the composition and pin can be identical. Cloning the leading
// message to make the channel unique is not an option - `src/conversation-context-extension.mjs` keys its refusal mark on
// that identity, and a copy would let a refused preflight be sent.
//
// The document holds digests, never the bytes they cover: no prompt text, no section text, no section or tool name, no
// workspace path, no provider payload, no credential. The base layer, each section and each declaration are digested, so
// a diff is attributable to the layer that changed without storing a name that could carry a path or private content; a
// layer or declaration past the stored bound is covered by one aggregate digest of the tail, so truncation never makes a
// change unattributable. #104 owns the authorized view.
//
// The request's budget, as the six numbers #90 asks for: the window it is sent into, the output reserve held back, the
// tokens the replayed instructions and tool declarations spend on every request, the history that leaves promised, and the
// target the conversation's own trim policy enforces. It is derived from the *actual* post-cut request with Pi's own
// estimator, and the policy half is asked of the live cut installation (`conversationContextBudget()`, bound through
// `installPromptEvidence(registry, { budget })`) rather than copied from the offline report's fixtures: the marks reported
// are the ones a cut would act on, and a conversation the cut does not own reports Pi's compaction target instead. It is a
// function of the composition, the attempt's pinned model and that policy only - no attempt number and no live document -
// so a retry reuses the link's budget instead of rewriting it. Absence is honest: an unknown window, a read that failed or
// a producer installed without the policy leaves no `budget` field at all, which reads `unmeasured`.
//
// Pi's summarising compaction runs as a `CompactionTask` with its own system prompt and is not a generation request, so it
// is not fingerprinted here (the cut already declines it for the conversations this product owns).
import { createHash } from 'node:crypto';
import { BACKGROUND_CONTEXT as background } from '@earendil-works/chord/context';
import { estimateTextTokens } from '@earendil-works/pi-ai/utils/estimate';
import { getCurrentSystemMessage, getCurrentSystemPrompt, getCurrentTools, toToolDeclaration } from '@earendil-works/pi-ai/utils/transcript';
import { AgentDoc, DEFAULT_COMPACTION_POLICY, GenerationTask, LiveDoc, defineDoc, defineExtension, hook } from '@earendil-works/pi-durable';
import { ConversationContext } from './conversation-context-extension.mjs';
import { PROMPT_TRIM } from './prompt-budget.mjs';

export const PROMPT_EVIDENCE_EXTENSION = 'manolo-prompt-evidence';

/**
 * The closed vocabulary of an evidence link. Only `prepared` is written by this module. `served` stays reserved and is
 * never written - the transport facts are per attempt (`PROMPT_ATTEMPT_FACT`) because a link covers every attempt of one
 * generation - and `unmeasured` is the absence of a link, never an empty list read as a pass.
 */
export const PROMPT_EVIDENCE_STATUS = Object.freeze({
  prepared: 'prepared',
  served: 'served',
  unmeasured: 'unmeasured',
});

/**
 * The two transport facts this module can prove about one attempt, and the only vocabulary it writes besides `prepared`.
 * `refused` means the cut answered the request instead of sending it; `dispatched` means the provider object's stream was
 * entered. Both, either, or neither may be present on an attempt; neither is `unmeasured`.
 */
export const PROMPT_ATTEMPT_FACT = Object.freeze({
  refused: 'refused',
  dispatched: 'dispatched',
});

/**
 * One Conversation's prompt evidence. `records` is content-addressed, append-once per distinct composition and ordered
 * most-recently-used last; `links` names the model requests that used a record, keyed by Pi's own generation identity and
 * the composition and pin it was prepared with. A link may also carry `attempts`, the transport facts of that generation's
 * own attempts; a link written before this fact existed simply has none, and is read as prepared and otherwise unmeasured.
 * Latest-only, like the pod's other conversation state: a fork starts from the initial value, and Pi never rewinds this
 * with the agent.
 */
export const PromptEvidence = defineDoc({
  kind: 'manolo.prompt-evidence',
  scope: 'conversation',
  version: 1,
  history: 'latest',
  fork: 'initial',
  initial: () => ({ records: [], links: [] }),
  checkpointWhen: () => true,
});

// Bounds, so one long conversation cannot grow the document without limit. A composition changes when the pinned text or
// the tool declarations do, which is rare; the links are per model request and roll over oldest-first, and every link
// whose record rolled out is dropped with it. `tools` and `sections` bound the *stored* digests only: everything past
// them is still covered by one aggregate digest, so the bound shortens the record and never blinds it. `attempts` bounds
// the transport facts of one generation: Pi's own retry budget is four attempts, and a fact past the bound is absent
// rather than folded onto another attempt.
export const PROMPT_EVIDENCE_BOUNDS = Object.freeze({ records: 8, links: 32, tools: 32, sections: 32, inputs: 8, attempts: 8 });

const sha256 = value => createHash('sha256').update(value, 'utf8').digest('hex');

/**
 * JSON with object keys sorted and array order kept. Two declarations that differ only in the insertion order of a schema
 * object's keys are the same interface and hash equal; a reordered array - `required`, `enum`, `oneOf` - is a different
 * interface and does not.
 */
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map(name => `${JSON.stringify(name)}:${canonical(value[name])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export const canonicalJson = canonical;

const digest = value => sha256(canonical(value));

/** One digest for a piece of the composition: what changed, without storing the text or the name it was filed under. */
const textDigest = text => ({ sha256: sha256(text), bytes: Buffer.byteLength(text, 'utf8') });

/**
 * The rendered layers of the composition, in the order `getSystemMessageText` joins them: the base content first, then
 * each section value. Empty parts are not rendered, so they are not layers either.
 */
function compositionLayers(system) {
  const content = typeof system?.content === 'string' ? system.content : '';
  const sections = Object.values(system?.sections ?? {})
    .filter(text => typeof text === 'string' && text.length > 0);
  return { content, sections };
}

/**
 * Digests up to the stored bound, plus the aggregate digest of what the bound left out. The aggregate is what keeps a
 * change in the tail attributable: without it a binding layer or declaration past the bound moved the composition id and
 * the whole-prompt digest with no record of which part of the composition differed.
 */
function boundedDigests(all, bound) {
  if (all.length <= bound) return { kept: all };
  const rest = all.slice(bound);
  return { kept: all.slice(0, bound), overflow: { sha256: digest(rest), count: rest.length } };
}

/**
 * The composition of one request: the replayed system prompt and the canonical tool declarations, as an id and its
 * component digests. The prompt digest is over the exact bytes the transport renders - the layers joined in order, not a
 * JSON encoding of them. `toToolDeclaration` is Pi's own canonical form - it drops the executable and display-only fields
 * and the schema metadata keys and builds both sides with the same key order - and `digest` then sorts object keys at
 * every depth, so equal declarations hash equal and a changed description, parameter or name does not.
 *
 * The id covers the bytes *and* the split. The base digest is part of it even when the base is empty, so an empty base with
 * the text filed under a section is a different record from the same text as the base: without that, the same rendered
 * bytes would reuse the old record and keep describing the split that is no longer sent.
 */
export function promptFingerprint(messages) {
  const prompt = getCurrentSystemPrompt(messages);
  const system = getCurrentSystemMessage(messages);
  const declarations = getCurrentTools(messages).map(toToolDeclaration);
  const promptSha256 = sha256(prompt);
  const toolsSha256 = digest(declarations);
  const layers = compositionLayers(system);
  // The base layer is where the persona and worker rules are carried, and a section is one named part after it. Both are
  // digested, and the base is part of the split even when it is empty: an empty base with the text in a section is not the
  // same composition as that text as the base with no section, and only the rendered bytes would call them equal.
  const content = textDigest(layers.content);
  const layerDigests = layers.sections.map(sha256);
  const split = digest({ base: content.sha256, sections: layerDigests });
  const sections = boundedDigests(layers.sections.map(textDigest), PROMPT_EVIDENCE_BOUNDS.sections);
  const tools = boundedDigests(declarations.map(declaration => digest(declaration)), PROMPT_EVIDENCE_BOUNDS.tools);
  return {
    // The composition, and only the composition: a different model, revision or audience over the same bytes is the same
    // record, and the link says which one asked for it. A layer name is attribution, not identity - every provider API
    // renders the prompt with `getSystemMessageText`, which joins the layer values and never their names - so the layer
    // digests cover the text and the record stores no name that could carry a path.
    id: digest({ prompt: promptSha256, layers: split, tools: toolsSha256 }),
    prompt: {
      sha256: promptSha256,
      bytes: Buffer.byteLength(prompt, 'utf8'),
      // The base layer's own digest, empty or not: a persona-only change is attributable here even though it moves no
      // section digest, and an empty base is distinguishable from a base that carries the same text as a section.
      content,
      sections: sections.kept,
      ...(sections.overflow !== undefined && { overflow: sections.overflow }),
      // The split itself, independent of the rendered bytes: the same text under another set of layers is another
      // composition, so a reused record can never describe a split that the request did not carry.
      layers: { sha256: split, count: (content.bytes > 0 ? 1 : 0) + layerDigests.length },
    },
    tools: {
      sha256: toolsSha256,
      count: declarations.length,
      digests: tools.kept,
      ...(tools.overflow !== undefined && { overflow: tools.overflow }),
    },
  };
}

/** The provider/model/API and window one pinned reference resolved to, as the link records it. */
function modelPin(reference, thinking, models) {
  if (reference?.provider === undefined || reference?.modelId === undefined) return undefined;
  const resolved = models?.getModel(reference.provider, reference.modelId);
  return {
    provider: String(reference.provider),
    modelId: String(reference.modelId),
    ...(typeof resolved?.api === 'string' && { api: resolved.api }),
    ...(Number.isSafeInteger(resolved?.contextWindow) && { contextWindow: resolved.contextWindow }),
    ...(Number.isSafeInteger(resolved?.maxTokens) && { maxTokens: resolved.maxTokens }),
    ...(thinking !== undefined && thinking !== null && { thinking: String(thinking) }),
  };
}

/**
 * The pin this attempt was prepared under: its own committed generation checkpoint, which is what the request was built and
 * dispatched with. The conversation's live agent document is only a fallback for a record that carries no pin, because an
 * admission after preparation may already have rewritten it - reading it first is what could label a link with a model the
 * request was never prepared with. `attempt` is the checkpoint's own attempt number and has no fallback: a retry is a
 * different attempt, and a ticket that could not name one would attribute a transport fact to the wrong one.
 */
async function attemptPin(api, context) {
  const checkpoint = (await api.getTask(api.taskId, context))?.state?.checkpoint;
  const attempt = Number.isSafeInteger(checkpoint?.attempt) ? checkpoint.attempt : undefined;
  if (checkpoint?.model !== undefined) return { attempt, model: modelPin(checkpoint.model, checkpoint.thinkingLevel, api.models) };
  const agent = await api.snapshot(AgentDoc, api.conversationId, context);
  return { attempt, model: modelPin(agent?.model, agent?.thinkingLevel, api.models) };
}

const positive = value => Number.isSafeInteger(value) && value > 0;
const nonNegative = value => Number.isSafeInteger(value) && value >= 0;

/**
 * The budget of one prepared request: the window it is sent into, the output reserve held back, the tokens the replayed
 * instructions and the canonical tool declarations are paid on every request, the history that leaves promised, and the
 * target the conversation's own trim policy enforces. Every number is Pi's own estimate over the exact bytes the request
 * carries (`estimateTextTokens`, the same function the transport's accounting uses), never billed usage - which is why the
 * record says `estimated` instead of presenting a measurement.
 *
 * `model` is the attempt's pinned model - the checkpoint's own reference, never the live agent document - and `cut` is the
 * live cut installation's budget for it (`conversationContextBudget()`), supplied only when that installation owns this
 * conversation. Ownership is asked, not assumed: a Task execution, a room on a large model and every Conversation outside
 * 500k-1M keep Pi's compaction, so reporting the cut's marks for them would name a target nothing enforces.
 *
 * Honest absence, never zero: a pin with no window, an unusable reserve, or a non-integer measurement yields no budget at
 * all, and a reader must treat the missing field as unmeasured. `history` is not clamped - a composition whose fixed layers
 * already spend the usable input reports a negative promise, because that is what the request would carry.
 */
export function requestBudget(messages, { model, cut } = {}) {
  if (!Array.isArray(messages)) return undefined;
  const owned = cut?.eligible === true;
  const window = owned ? cut.window : model?.contextWindow;
  if (!positive(window)) return undefined;
  let reserve;
  let usable;
  let trim;
  if (owned) {
    // The cut's own accounting for the window it owns: the reserve it holds back and the marks it evicts at.
    reserve = cut.reserve;
    usable = cut.usable;
    if (!nonNegative(reserve) || !positive(usable) || !nonNegative(cut.high) || !nonNegative(cut.low)) return undefined;
    trim = { policy: PROMPT_TRIM.contextCut, high: cut.high, low: cut.low };
  }
  else {
    // Pi's summarizing compaction, which is what every conversation the cut does not own keeps. The reserve and the marks
    // are the resolved policy's own values, so this is the target Pi acts on rather than a second opinion about it.
    reserve = DEFAULT_COMPACTION_POLICY.reserveTokens;
    if (!nonNegative(reserve) || reserve >= window) return undefined;
    usable = window - reserve;
    const background = usable - DEFAULT_COMPACTION_POLICY.backgroundTokens;
    const keepRecent = DEFAULT_COMPACTION_POLICY.keepRecentTokens;
    if (!Number.isSafeInteger(background) || !nonNegative(keepRecent)) return undefined;
    trim = { policy: PROMPT_TRIM.piCompaction, at: usable, background, keepRecent };
  }
  // The numbers must be the policy's own consistent accounting, or nothing is claimed.
  if (!nonNegative(reserve) || !positive(usable) || usable !== window - reserve) return undefined;
  // Measured on the request the hook was handed, not on a fixture: the replayed system prompt Pi renders and the canonical
  // declarations Pi resolved. `fixed` is therefore exactly Pi's estimate for that system message (a test asserts it).
  const prompt = getCurrentSystemPrompt(messages);
  const declarations = getCurrentTools(messages).map(toToolDeclaration);
  const instructions = estimateTextTokens(prompt);
  const tools = declarations.length === 0 ? 0 : estimateTextTokens(JSON.stringify(declarations));
  const fixed = instructions + tools;
  const budget = {
    estimated: true,
    window,
    reserve,
    usable,
    instructions,
    tools,
    fixed,
    // What the composition leaves for the transcript. Negative is an overrun, not a zero: nothing clamps it.
    history: usable - fixed,
    trim,
  };
  const numeric = [budget.window, budget.reserve, budget.usable, budget.instructions, budget.tools, budget.fixed,
    budget.history, ...Object.values(budget.trim).filter(value => typeof value === 'number')];
  return numeric.every(Number.isSafeInteger) ? budget : undefined;
}

const identity = value => (value === undefined || value === null || value === '' ? undefined : String(value));

const samePin = (left, right) => canonical(left ?? null) === canonical(right ?? null);

/**
 * The provider and model a dispatch is bound by, taken from either the link's pin or the model object the transport holds.
 * The API is compared only when both sides carry one: a pin resolved from a catalog that no longer lists the model has no
 * API, and guessing it is what could match a link the request was not prepared under.
 */
const wireIdentity = model => {
  const provider = identity(model?.provider);
  const modelId = identity(model?.modelId ?? model?.id);
  if (provider === undefined || modelId === undefined) return undefined;
  return { provider, modelId, ...(model?.api !== undefined && { api: String(model.api) }) };
};

const sameWire = (left, right) => left !== undefined && right !== undefined
  && left.provider === right.provider && left.modelId === right.modelId
  && (left.api === undefined || right.api === undefined || left.api === right.api);

// The adapter-to-provider channel: one symbol on the request's own options object, which `Models` copies into the options
// it hands the provider. A request-specific object, so a provider entry can never read evidence written by another request.
const DISPATCH_TICKET = Symbol('manolo.prompt-evidence.dispatch');

/**
 * The prepared-request hand-off one installation owns. Hook A writes a ticket, the host `Models` adapter takes it once, and
 * the ticket then travels to the provider entry on the request's own options.
 *
 * The state is per installation and keyed on the leading message object, because Pi reuses one such object across every
 * request in a Conversation (measured in `test/prompt-evidence.test.mjs`). Two consequences are deliberate:
 *
 *   - **Owned, not global.** A second installation of this module in the same process has its own WeakMap, so it can
 *     neither take nor overwrite this installation's ticket. A shared leading object crossing installations therefore
 *     never carries a fact from one harness to another.
 *   - **Fail closed on a duplicate.** A live ticket still in the slot when another preparation writes means two attempts
 *     share one leading object, and the transport cannot tell which preparation a take belongs to - not from the
 *     composition, and not from the pin, which can be identical. The object is then poisoned for its lifetime: the ticket
 *     is dropped, no later preparation writes one, and no take names a fact. The alternative is naming the wrong attempt,
 *     which this evidence exists to make impossible. The cost is bounded to evidence - the attempt reads `unmeasured` -
 *     and never to dispatch.
 */
function createHandOff() {
  // Leading message object -> `{ ticket }` or `{ poisoned: true }`; weak, so it dies with the conversation.
  const handoff = new WeakMap();
  return {
    /** Write this attempt's ticket, unless the leading object already carries one or was ambiguous. */
    stamp(first, ticket) {
      const state = handoff.get(first);
      if (state === undefined) handoff.set(first, { ticket });
      else if (state.ticket === undefined) return;
      else handoff.set(first, { poisoned: true });
    },
    /** Take the ticket for the request about to be forwarded, once; nothing at all when the object is ambiguous. */
    take(first) {
      const state = handoff.get(first);
      if (state?.ticket === undefined) return undefined;
      handoff.delete(first);
      return state.ticket;
    },
  };
}

/**
 * Fold one observed request into a conversation's evidence and return the next `records` and `links`. Pure, so the hook's
 * commit and the unit tests share one rule:
 *
 *   - a link is unique on (generation taskId, composition, model pin); a repeat of the same three writes nothing, while a
 *     changed composition or pin under the same generation is a second link and keeps both references;
 *   - a reused composition moves to the end of `records` (most recently used), so it is not evicted behind newer but
 *     unused ones;
 *   - when a record rolls out of `records`, every link that names it rolls out too: a link never dangles;
 *   - `budget` is attached once, with the first preparation of that link: a retry writes nothing, so it cannot rewrite the
 *     numbers the request was prepared under. A legacy link (or one whose budget could not be derived) simply has none.
 */
export function appendPromptEvidence(current, { taskId, observed, model, inputs, first, budget, at }) {
  const records = Array.isArray(current?.records) ? current.records.slice() : [];
  const links = Array.isArray(current?.links) ? current.links.slice() : [];
  const generation = identity(taskId);
  if (generation === undefined) return { records, links };
  if (recorded(links, generation, observed.id, model)) return { records, links };
  const reused = records.findIndex(record => record.id === observed.id);
  const record = reused < 0 ? { ...observed, at } : records.splice(reused, 1)[0];
  records.push(record);
  const kept = records.slice(-PROMPT_EVIDENCE_BOUNDS.records);
  // A record that rolled out takes its links with it, so the bounded document never names a composition it dropped.
  const live = new Set(kept.map(entry => entry.id));
  const next = links.filter(link => live.has(link.record));
  const placed = Array.isArray(inputs) ? inputs : [];
  next.push({
    record: observed.id,
    taskId: generation,
    ...(placed.length > 0 && { inputs: placed }),
    ...(first !== undefined && { first }),
    ...(model !== undefined && { model }),
    // The six budget numbers, when this request's composition and trim policy could be accounted for at all.
    ...(budget !== undefined && { budget }),
    // Prepared: committed before the attempt is dispatched, and never a claim that a model read it.
    status: PROMPT_EVIDENCE_STATUS.prepared,
    at,
  });
  return { records: kept, links: next.slice(-PROMPT_EVIDENCE_BOUNDS.links) };
}

function recorded(links, taskId, record, model) {
  return Array.isArray(links)
    && links.some(link => link.taskId === taskId && link.record === record && samePin(link.model, model));
}

/**
 * Fold one transport fact into the attempt it belongs to and return the next `links`, or `undefined` when nothing changes.
 * Pure, so the two observers' commits and the unit tests share one rule:
 *
 *   - only an existing link is touched: a fact never creates a record or a link, so a late commit cannot resurrect an
 *     evicted one, and a link that is gone keeps its fact nowhere. Records are never rewritten here.
 *   - a link matches on its own generation, composition and provider/model, and only when exactly one does. Two links that
 *     differ only in a pin field this boundary cannot see are ambiguous, and an ambiguous fact is not written at all.
 *   - attempts are keyed by Pi's own attempt number, so a re-observation writes nothing and a retry adds one. The list is
 *     bounded and keeps the highest attempt numbers; a fact past the bound is absent, never folded into another attempt.
 */
export function appendAttemptFact(current, { taskId, record, model, attempt, fact, at }) {
  if (fact !== PROMPT_ATTEMPT_FACT.refused && fact !== PROMPT_ATTEMPT_FACT.dispatched) return undefined;
  const generation = identity(taskId);
  const composition = identity(record);
  if (generation === undefined || composition === undefined || model === undefined) return undefined;
  if (!Number.isSafeInteger(attempt) || attempt < 1) return undefined;
  const links = Array.isArray(current?.links) ? current.links : [];
  const matches = links.filter(link => link.taskId === generation && link.record === composition
    && sameWire(wireIdentity(link.model), model));
  if (matches.length !== 1) return undefined;
  const target = matches[0];
  const attempts = Array.isArray(target.attempts) ? target.attempts.map(entry => ({ ...entry })) : [];
  const index = attempts.findIndex(entry => entry?.attempt === attempt);
  const entry = index < 0 ? { attempt } : attempts[index];
  if (entry[fact] !== undefined) return undefined;
  entry[fact] = { at };
  if (index < 0) attempts.push(entry);
  else attempts[index] = entry;
  attempts.sort((left, right) => left.attempt - right.attempt);
  const kept = attempts.slice(-PROMPT_EVIDENCE_BOUNDS.attempts);
  return { links: links.map(link => (link === target ? { ...link, attempts: kept } : link)) };
}

/**
 * The transport adapter for one installation: it is composed outside the cut's own adapter, and it only observes. A ticket
 * is taken once, for the request it was prepared for - its composition re-computed and its pinned provider and model
 * compared, so a request the cut rewrote, another conversation's request, or a compaction can never be attributed to it.
 * A refused request is recorded from the cut's own mark and forwarded unchanged so the cut still answers it; a forwarded
 * request carries the ticket to the provider entry on this call's own options and is not itself a fact. The observation
 * may not throw or change a request: every failure leaves the attempt unmeasured, and the dispatch is forwarded exactly as
 * it arrived - including its leading message, whose identity is the cut's own refusal mark.
 */
function wrapTransport(models, handoff, { refuses } = {}) {
  const take = (model, request) => {
    const messages = request?.messages;
    if (!Array.isArray(messages) || messages.length === 0) return undefined;
    const ticket = handoff.take(messages[0]);
    if (ticket === undefined) return undefined;
    if (promptFingerprint(messages).id !== ticket.record) return undefined;
    if (!sameWire(ticket.wire, wireIdentity(model))) return undefined;
    return ticket;
  };
  return new Proxy(models, {
    get(target, property) {
      if (property !== 'streamSimple' && property !== 'stream' && property !== 'completeSimple') {
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      }
      return (model, request, options) => {
        let ticket;
        let refused = false;
        try {
          ticket = take(model, request);
          // The cut is the only authority on its own refusal; this adapter only names the event it already decided.
          refused = ticket !== undefined && refuses?.(request) === true;
        }
        catch {
          // A ticket that cannot be validated is no ticket: the dispatch is left exactly as it was.
          ticket = undefined;
        }
        // Forwarded only after the observation, so a throwing host is never asked twice.
        if (ticket === undefined) return target[property](model, request, options);
        if (refused) {
          void ticket.note(PROMPT_ATTEMPT_FACT.refused);
          return target[property](model, request, options);
        }
        return target[property](model, request, { ...options, [DISPATCH_TICKET]: ticket });
      };
    },
  });
}

/**
 * The provider entry: every provider this worker registers is wrapped by `withRetryableInterruptions`, so this is the one
 * place a request enters a provider object - after the credential resolved, after the adapter was chosen, and for the
 * fixture as well. It reads the ticket the transport adapter left on this call's own options, takes it once, and re-checks
 * the composition and the provider/model before naming the attempt `dispatched`. No ticket is no fact: a compaction, a
 * directly dispatched request and an attempt whose credential never resolved all leave the attempt unmeasured.
 */
export function observeDispatch(model, request, options) {
  try {
    const ticket = options?.[DISPATCH_TICKET];
    if (ticket === undefined) return;
    // Taken once, so a second entry point on the same options object cannot name the attempt twice. If the options object
    // cannot be written, the fold below is idempotent and the repeated fact is still the same fact.
    try { delete options[DISPATCH_TICKET]; } catch { /* the fact stays idempotent */ }
    if (!sameWire(ticket.wire, wireIdentity(model))) return;
    if (promptFingerprint(request?.messages ?? []).id !== ticket.record) return;
    void ticket.note(PROMPT_ATTEMPT_FACT.dispatched);
  }
  catch {
    // A fact that could not be recorded is absent, which is what `unmeasured` means - never a failure of the request.
  }
}

/**
 * Install the evidence hook in the worker's default selection. It carries no tool, writes nothing a request depends on,
 * and never changes the messages it is shown: every path out of it is `undefined`, so a failure is missing evidence and
 * never a different request. `budget` is the live cut installation's own budget function
 * (`installConversationContext().budget`); without it the composition is still fingerprinted, but no link claims a budget.
 */
export function installPromptEvidence(registry, { budget } = {}) {
  let harness;
  const handoff = createHandOff();

  /**
   * The budget of this request, from the live cut's own accounting when that installation owns the conversation. A
   * conversation it does not own keeps Pi's compaction, so the trim target reported is the one Pi actually enforces.
   * Absence is honest: no policy supplied, no catalog window, or a read that failed all leave the link without a budget,
   * and a failed derivation never costs the link itself.
   */
  async function requestBudgetFor(api, context, messages, model) {
    if (budget === undefined) return undefined;
    try {
      const owned = (await api.snapshot(ConversationContext, api.conversationId, context))?.cut === true;
      return requestBudget(messages, { model, cut: owned ? budget(model) : undefined });
    }
    catch {
      return undefined;
    }
  }

  /**
   * Commit one transport fact for one attempt through the background context: the two observers run off the task's own
   * line and have no hook API. The commit re-reads the document and folds into an existing link only, so a late write can
   * neither create a record nor bring an evicted one back, and a document that moved underneath it simply gets nothing.
   */
  async function noteTransportFact({ taskId, conversationId, record, wire, attempt, fact }) {
    if (!harness) return;
    try {
      await harness.commit(async tx => {
        const doc = await tx.doc(PromptEvidence, conversationId);
        // The fact's own time is the observer's clock: the two boundaries run off the task's line and have no hook API.
        const next = appendAttemptFact(doc, { taskId, record, model: wire, attempt, fact, at: Date.now() });
        if (next === undefined) return;
        doc.links = next.links;
      }, background);
    }
    catch {
      // The attempt stays unmeasured; the turn is unaffected.
    }
  }

  const extension = defineExtension({
    name: PROMPT_EVIDENCE_EXTENSION,
    hooks: [
      hook(GenerationTask, {
        async beforeRequest({ messages }, api, context) {
          if (!harness) return undefined;
          try {
            const taskId = identity(api.taskId);
            if (taskId === undefined) return undefined;
            // A hook's ordinary throw is reported and the request is sent as Pi rendered it, so nothing below may decide
            // anything about the request itself.
            const observed = promptFingerprint(messages);
            const { attempt, model } = await attemptPin(api, context);
            const wire = wireIdentity(model);
            // The ticket is written for every attempt that can name one, before the commit that may be skipped: a retry
            // reuses the link it already has, and the transport fact is still this attempt's own. A leading object that
            // already carries a ticket is a duplicate preparation, and the hand-off refuses both rather than guess.
            if (attempt !== undefined && wire !== undefined && Array.isArray(messages) && messages.length > 0) {
              const conversationId = api.conversationId;
              handoff.stamp(messages[0], {
                taskId, record: observed.id, wire, attempt,
                note: fact => noteTransportFact({ taskId, conversationId, record: observed.id, wire, attempt, fact }),
              });
            }
            const run = (await api.snapshot(LiveDoc, api.conversationId, context))?.run;
            // Retries, tool rounds and a restart of the same request are the same evidence: a link with this generation,
            // composition and pin is already there, so the commit is skipped. Any of the three differing is a new link.
            if (recorded((await api.snapshot(PromptEvidence, api.conversationId, context))?.links, taskId, observed.id, model)) {
              return undefined;
            }
            // The budget is derived from this composition and the attempt's own pin - never from the live agent document -
            // and only for a link that is about to be committed: a retry reuses the budget it was prepared with.
            const requestBudgetOfAttempt = await requestBudgetFor(api, context, messages, model);
            const at = api.now();
            await harness.commit(async tx => {
              const doc = await tx.doc(PromptEvidence, api.conversationId);
              // Re-checked in the commit: the observation above is a read, and the winner of two attempts writes once.
              const next = appendPromptEvidence(doc, {
                taskId, observed, model, at, budget: requestBudgetOfAttempt,
                inputs: (run?.inputs ?? []).map(identity).filter(value => value !== undefined)
                  .slice(0, PROMPT_EVIDENCE_BOUNDS.inputs),
                first: identity(run?.first),
              });
              doc.records = next.records;
              doc.links = next.links;
            }, context);
          }
          catch {
            // Missing evidence for this request, reported as missing and not as a failure of the turn.
            return undefined;
          }
          return undefined;
        },
      }),
    ],
  });
  registry.install(extension);
  return {
    extension,
    /** Attach the open Harness (the evidence is committed through the session, as the cut's hook does). */
    attach(openHarness) { harness = openHarness; },
    /**
     * The transport adapter for this installation, owned by this installation's own hand-off: another installation's
     * ticket is neither taken nor overwritten here.
     */
    wrapTransport: (models, options) => wrapTransport(models, handoff, options),
  };
}
