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
// Prepared, not served. The record is committed before the attempt reaches the provider, so it says what the request was
// prepared with and never that a model read it: a crash between this commit and the transport, a request the cut refuses
// to send, or a write that failed leaves exactly one of two honest readings - `prepared`, or no evidence at all
// (`unmeasured`). Nothing in this module ever writes `served`; a transport-boundary observation that could establish it
// is a separate change and belongs where the request is dispatched, not here.
//
// The document holds digests, never the bytes they cover: no prompt text, no section text, no section or tool name, no
// workspace path, no provider payload, no credential. The base layer, each section and each declaration are digested, so
// a diff is attributable to the layer that changed without storing a name that could carry a path or private content; a
// layer or declaration past the stored bound is covered by one aggregate digest of the tail, so truncation never makes a
// change unattributable. #104 owns the authorized view.
// Pi's summarising compaction runs as a `CompactionTask` with its own system prompt and is not a generation request, so it
// is not fingerprinted here (the cut already declines it for the conversations this product owns).
import { createHash } from 'node:crypto';
import { getCurrentSystemMessage, getCurrentSystemPrompt, getCurrentTools, toToolDeclaration } from '@earendil-works/pi-ai/utils/transcript';
import { AgentDoc, GenerationTask, LiveDoc, defineDoc, defineExtension, hook } from '@earendil-works/pi-durable';

export const PROMPT_EVIDENCE_EXTENSION = 'manolo-prompt-evidence';

/**
 * The closed vocabulary of an evidence link. Only `prepared` is written by this module. `served` is reserved for a
 * transport-boundary observation that does not exist yet, and `unmeasured` is the absence of a link - never an empty
 * list read as a pass, and never `prepared` read as `served`.
 */
export const PROMPT_EVIDENCE_STATUS = Object.freeze({
  prepared: 'prepared',
  served: 'served',
  unmeasured: 'unmeasured',
});

/**
 * One Conversation's prompt evidence. `records` is content-addressed, append-once per distinct composition and ordered
 * most-recently-used last; `links` names the model requests that used a record, keyed by Pi's own generation identity and
 * the composition and pin it was prepared with. Latest-only, like the pod's other conversation state: a fork starts from
 * the initial value, and Pi never rewinds this with the agent.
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
// them is still covered by one aggregate digest, so the bound shortens the record and never blinds it.
export const PROMPT_EVIDENCE_BOUNDS = Object.freeze({ records: 8, links: 32, tools: 32, sections: 32, inputs: 8 });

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
 * request was never prepared with.
 */
async function attemptPin(api, context) {
  const checkpoint = (await api.getTask(api.taskId, context))?.state?.checkpoint;
  if (checkpoint?.model !== undefined) return modelPin(checkpoint.model, checkpoint.thinkingLevel, api.models);
  const agent = await api.snapshot(AgentDoc, api.conversationId, context);
  return modelPin(agent?.model, agent?.thinkingLevel, api.models);
}

const identity = value => (value === undefined || value === null || value === '' ? undefined : String(value));

const samePin = (left, right) => canonical(left ?? null) === canonical(right ?? null);

/**
 * Fold one observed request into a conversation's evidence and return the next `records` and `links`. Pure, so the hook's
 * commit and the unit tests share one rule:
 *
 *   - a link is unique on (generation taskId, composition, model pin); a repeat of the same three writes nothing, while a
 *     changed composition or pin under the same generation is a second link and keeps both references;
 *   - a reused composition moves to the end of `records` (most recently used), so it is not evicted behind newer but
 *     unused ones;
 *   - when a record rolls out of `records`, every link that names it rolls out too: a link never dangles.
 */
export function appendPromptEvidence(current, { taskId, observed, model, inputs, first, at }) {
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
 * Install the evidence hook in the worker's default selection. It carries no tool, writes nothing a request depends on,
 * and never changes the messages it is shown: every path out of it is `undefined`, so a failure is missing evidence and
 * never a different request.
 */
export function installPromptEvidence(registry) {
  let harness;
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
            const run = (await api.snapshot(LiveDoc, api.conversationId, context))?.run;
            const model = await attemptPin(api, context);
            // Retries, tool rounds and a restart of the same request are the same evidence: a link with this generation,
            // composition and pin is already there, so the commit is skipped. Any of the three differing is a new link.
            if (recorded((await api.snapshot(PromptEvidence, api.conversationId, context))?.links, taskId, observed.id, model)) {
              return undefined;
            }
            const at = api.now();
            await harness.commit(async tx => {
              const doc = await tx.doc(PromptEvidence, api.conversationId);
              // Re-checked in the commit: the observation above is a read, and the winner of two attempts writes once.
              const next = appendPromptEvidence(doc, {
                taskId, observed, model, at,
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
  };
}
