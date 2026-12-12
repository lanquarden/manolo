import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { estimateMessageTokens, estimateTextTokens } from '@earendil-works/pi-ai/utils/estimate';
import { getCurrentSystemMessage, getCurrentSystemPrompt, getCurrentTools, toToolDeclaration } from '@earendil-works/pi-ai/utils/transcript';
import {
  AgentDoc, DEFAULT_COMPACTION_POLICY, GenerationTask, Harness, LiveDoc, configure, createRegistry, defineDocFamily, defineExtension, defineTool, hook,
} from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { key } from '../src/relay-config.mjs';
import { conversationContextBudget, readConversationContextConfig } from '../src/conversation-context.mjs';
import { ConversationContext, installConversationContext } from '../src/conversation-context-extension.mjs';
import { PROMPT_TRIM } from '../src/prompt-budget.mjs';
import {
  PROMPT_ATTEMPT_FACT, PROMPT_EVIDENCE_BOUNDS, PROMPT_EVIDENCE_STATUS, PromptEvidence, appendAttemptFact,
  appendPromptEvidence, installPromptEvidence, observeDispatch, promptFingerprint, requestBudget,
} from '../src/prompt-evidence.mjs';
import { withRetryableInterruptions } from '../src/model-retry.mjs';
import { installTasks, TASK_CHILD_RULES } from '../src/task-tools.mjs';
import { openTaskStore } from '../src/task-store.mjs';
import { Sessions, turnService } from '../src/worker.mjs';

// The Task module reads Pi's own turn record to name the submission an admission was filed under. The worker keeps that
// document family private, so a test that drives the real Task module declares the same kind, as its other suites do.
const Turns = defineDocFamily({ kind: 'manolo.turns', scope: 'session', version: 1, family: true, initial: () => ({}), checkpointWhen: () => true });

// One whole pod: real Pi Durable on a real SQLite file, the real turn service, real tools - only the model is scripted.
// The script records the exact messages every provider request carried, so each assertion below compares the durable
// evidence with what the transport was handed, which is the boundary #90 is about.
//
// Prompt evidence is installed where the worker installs it: in the default selection, directly after the Context cut, so
// it observes the messages the cut returned. A spy extension installed after it records the identity the hook itself was
// given (`api.taskId`, the live run) - the durable generation identity the link must name.

const agent = 'agent';
const session = key('web-session', 'owner', agent);
const roomSession = key('web-session', 'owner', `${agent}-room`);
const instructions = 'Fixture instructions for the prompt evidence.';

// The shipped cut policy at a 1k-token scale, so a small transcript can cross it.
const SCALED = Object.freeze({ ...readConversationContextConfig({}), high: 0.002, low: 0.0008 });

const MODELS = {
  wide: { contextWindow: 500_000, maxTokens: 16_384 },
  // A 500k window with a 480k answer ceiling: 20k of usable input, so a request can overflow it.
  edge: { contextWindow: 500_000, maxTokens: 480_000 },
  // Below the cut policy's own eligibility floor, so Pi's summarizing compaction still runs for this Conversation.
  small: { contextWindow: 400_000, maxTokens: 8_192 },
};

const ref = id => ({ provider: 'manolo-fixture', modelId: id });
const marker = n => `TURN-${String(n).padStart(3, '0')}`;
const filler = (n, chars = 330) => `${marker(n)} ${'a'.repeat(chars)}`;

function textOf(message) {
  return typeof message.content === 'string' ? message.content
    : (message.content ?? []).filter(block => block.type === 'text').map(block => block.text).join('\n');
}

// Every `TURN-nnn` marker a message list carries, in order of first appearance.
function markers(messages) {
  const found = [];
  for (const message of messages) {
    for (const match of textOf(message).matchAll(/TURN-\d{3}/g)) if (!found.includes(match[0])) found.push(match[0]);
  }
  return found;
}

// The fingerprint computed independently of the hook, from the messages the provider actually received.
const fingerprintOf = request => promptFingerprint(request.messages);

function defaultAnswer({ messages }) {
  const last = messages.findLast(message => message.role === 'user');
  const text = last ? textOf(last) : '';
  const issued = messages.filter(message => message.role === 'assistant')
    .flatMap(message => message.content ?? []).filter(block => block.type === 'toolCall').map(block => block.name);
  if (/fixture:echo/.test(text) && !issued.includes('echo')) return fauxAssistantMessage(fauxToolCall('echo', {}), { stopReason: 'toolUse' });
  return fauxAssistantMessage('Fixture answer.');
}

async function createPod(t, { unconfigured = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-prompt-evidence-'));
  const path = join(dir, 'pi.sqlite');
  const registry = createRegistry();
  const pod = {
    dir, path, registry, requests: [], answer: defaultAnswer, aim: 'wide', drift: undefined, unconfigured,
    blueprint: 'Fixture blueprint instructions.', profiles: new Map(), harness: undefined, turns: undefined, seen: [],
  };
  registry.install(defineExtension({
    name: 'prompt-evidence-fixture',
    tools: [defineTool({
      name: 'echo', callers: ['model'], replay: 'unsafe', description: 'Return the fixture text',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => ({ output: [{ type: 'text', text: 'echoed' }] }),
    })],
  }));
  const faux = fauxProvider({
    provider: 'manolo-fixture',
    models: Object.entries(MODELS).map(([id, model]) => ({ id, name: id, reasoning: false, input: ['text'], ...model })),
  });
  const provider = { ...faux.provider };
  for (const method of ['stream', 'streamSimple']) {
    provider[method] = (model, request, options) => {
      pod.requests.push({ model: model.id, messages: request.messages, options });
      faux.appendResponses([(ctx, opts) => pod.answer(ctx, opts, model)]);
      return faux.provider[method](model, request, options);
    };
  }
  pod.models = createModels();
  // Registered the way the worker registers it: every provider enters through `withRetryableInterruptions`, which is also
  // where a prepared attempt's dispatch is proven. A credential that never resolves is registered the same way and simply
  // never enters the provider object.
  pod.models.setProvider(withRetryableInterruptions(pod.unconfigured === true
    ? { ...provider, auth: { apiKey: { name: 'Fixture key', resolve: async () => undefined } } }
    : provider));
  pod.model = ref('wide');
  for (const id of Object.keys(MODELS)) pod.profiles.set(id, { model: ref(id) });
  pod.contextPrune = installConversationContext(registry, { config: SCALED });
  // Installed before the evidence hook, so it runs first: when armed it rewrites the conversation's agent document during
  // the request phase, after the attempt was prepared and pinned, which is exactly the drift a link must not follow.
  registry.install(defineExtension({
    name: 'prompt-evidence-drift',
    hooks: [hook(GenerationTask, {
      async beforeRequest(_request, api, ctx) {
        const next = pod.drift;
        if (next === undefined) return undefined;
        pod.drift = undefined;
        await pod.harness.commit(async tx => { await configure(tx, api.conversationId, { model: next }); }, ctx);
        return undefined;
      },
    })],
  }));
  pod.promptEvidence = installPromptEvidence(registry, { budget: pod.contextPrune.budget });
  // After the evidence hook, so it is handed the same request: the identity the link must name, read where the hook reads.
  registry.install(defineExtension({
    name: 'prompt-evidence-spy',
    hooks: [hook(GenerationTask, {
      async beforeRequest(_request, api, ctx) {
        const run = (await api.snapshot(LiveDoc, api.conversationId, ctx))?.run;
        pod.seen.push({
          taskId: String(api.taskId),
          inputs: (run?.inputs ?? []).map(String),
          first: run?.first === undefined ? undefined : String(run.first),
        });
        return undefined;
      },
    })],
  }));
  pod.open = async () => {
    pod.storage = await openNodeSqliteStorage(path);
    pod.harness = await Harness.open(pod.storage, {
      registry, models: pod.promptEvidence.wrapTransport(pod.contextPrune.wrapModels(pod.models), {
        refuses: pod.contextPrune.refuses,
      }),
      settings: () => ({
        extensions: registry.snapshot().installed(),
        followUpMode: 'one-at-a-time',
        afterFailedRun: 'continue',
        stream: { timeoutMs: 60_000, cacheRetention: 'none' },
        retry: { enabled: true, maxRetries: 3, baseDelayMs: 20, maxAgentDelayMs: 80 },
        ...(pod.compaction !== undefined && { compaction: pod.compaction }),
      }),
    }, context);
    pod.contextPrune.attach(pod.harness, pod.storage);
    pod.promptEvidence.attach(pod.harness);
    pod.harness.resume();
    pod.turns = turnService(pod.harness, pod.model, undefined, instructions, text => text, undefined,
      defineExtension({ name: 'manolo-work-sessions' }), defineExtension({ name: 'manolo-task-orchestrator' }), () => '',
      async () => ({ selection: { model: ref(pod.aim), instructions: pod.blueprint }, profiles: pod.profiles }),
      pod.models, undefined, undefined, pod.contextPrune);
    return pod;
  };
  t.after(async () => {
    if (pod.harness) await pod.harness.close(context).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });
  return pod.open();
}

const conversationOf = async (pod, id = session) => (await pod.harness.snapshot(Sessions, id, context))?.conversationId;
const idle = async (pod, conversationId) => (await pod.harness.conversation(conversationId, context)).waitForIdle(context);
const evidence = (pod, conversationId) => pod.harness.snapshot(PromptEvidence, conversationId, context);
const entriesOf = async (pod, conversationId) => (await pod.harness.conversation(conversationId, context))
  .entries({ order: 'ascending' }, 500, undefined, context).then(page => page.items);
const cutMarkers = async (pod, conversationId) =>
  (await entriesOf(pod, conversationId)).filter(entry => entry.data?.cut === true);

let counter = 0;
// Admit one turn and wait for its run to settle; returns the IDs it produced and the requests the provider received.
async function turn(pod, text, { sessionId = session, fields = {} } = {}) {
  counter += 1;
  const id = `turn-${String(counter).padStart(3, '0')}`;
  const seen = pod.requests.length;
  const seenSpy = pod.seen.length;
  await pod.turns.put(id, { sessionId, text, ...fields });
  const conversationId = await conversationOf(pod, sessionId);
  for (let waited = 0; waited < 500 && pod.requests.length === seen; waited += 1) {
    // Stop on a settled turn as well as on a request: a turn that failed before the transport (an unresolvable
    // credential) never adds one, and waiting the whole budget for it buys nothing.
    const settled = (await pod.turns.get(id))?.status;
    if (settled !== undefined && !['queued', 'placed', 'running'].includes(settled)) break;
    await sleep(10);
  }
  await idle(pod, conversationId);
  return { id, conversationId, requests: pod.requests.slice(seen), observations: pod.seen.slice(seenSpy) };
}

// ---------------------------------------------------------------------------------------------------------------
// The composition, on its own.
// ---------------------------------------------------------------------------------------------------------------

const system = (content, extra = {}) => [{ role: 'system', content, timestamp: 1, ...extra }];
const tools = (description, parameters = { type: 'object', properties: {}, additionalProperties: false }) => [{
  role: 'system', content: '', timestamp: 1,
  toolsAdded: [{ name: 'echo', description, parameters }],
}];

test('the fingerprint is content-addressed over the exact prompt bytes and canonical tool declarations', () => {
  const instruction = 'Blueprint "text" with a \\ backslash.';
  const content = 'Rules.';
  const composed = overrides => [...system(content, { sections: { instructions: overrides?.instruction ?? instruction } }),
    ...tools(overrides?.description ?? 'Return the text')];
  const base = promptFingerprint(composed());
  assert.deepEqual(promptFingerprint(composed()), base, 'the same composition hashes the same');
  // The prompt digest is over the bytes the transport renders, not a JSON encoding of them.
  const rendered = getCurrentSystemPrompt([...system(content, { sections: { instructions: instruction } })]);
  assert.equal(base.prompt.sha256, createHash('sha256').update(rendered, 'utf8').digest('hex'));
  assert.equal(base.prompt.bytes, Buffer.byteLength(rendered, 'utf8'));
  // One digest per section, in composition order, and no section name is stored.
  assert.deepEqual(base.prompt.sections, [{
    sha256: createHash('sha256').update(instruction, 'utf8').digest('hex'),
    bytes: Buffer.byteLength(instruction, 'utf8'),
  }]);
  // The base layer is digested like a section, and the ordered split is part of the identity.
  assert.equal(base.prompt.content.sha256, createHash('sha256').update(content, 'utf8').digest('hex'));
  assert.equal(base.prompt.content.bytes, Buffer.byteLength(content, 'utf8'));
  assert.equal(base.prompt.layers.count, 2, 'the base layer and the section');
  assert.equal(base.overflow, undefined);
  assert.equal(base.tools.overflow, undefined);
  assert.equal(JSON.stringify(base).includes('Blueprint'), false, 'no section text is in the fingerprint');
  assert.equal(JSON.stringify(base).includes('instructions'), false, 'no section name is in the fingerprint');
  // A changed instruction text is a different composition, and the section digest names the layer that changed.
  const changedInstruction = promptFingerprint(composed({ instruction: 'Changed blueprint text.' }));
  assert.notEqual(changedInstruction.id, base.id);
  assert.notEqual(changedInstruction.prompt.sha256, base.prompt.sha256);
  assert.notEqual(changedInstruction.prompt.sections[0].sha256, base.prompt.sections[0].sha256);
  // A changed tool *description* under the same name is a different composition, so the declarations are covered and not
  // only their count.
  const changedTool = promptFingerprint(composed({ description: 'Return the text, now with a caveat' }));
  assert.notEqual(changedTool.id, base.id);
  assert.notEqual(changedTool.tools.sha256, base.tools.sha256);
  assert.equal(changedTool.tools.count, base.tools.count);
  assert.notEqual(changedTool.tools.digests[0], base.tools.digests[0]);
  assert.equal(base.tools.count, 1);
  assert.equal(JSON.stringify(base).includes('echo'), false, 'no tool name is in the fingerprint');
  assert.equal(JSON.stringify(base).includes('Return the text'), false, 'no tool description is in the fingerprint');
  // Schema object keys are canonical: the same interface with a different key insertion order hashes the same...
  const schema = { type: 'object', properties: { beta: { type: 'string' }, alpha: { type: 'number' } }, required: ['alpha', 'beta'] };
  const reordered = { required: ['alpha', 'beta'], properties: { alpha: { type: 'number' }, beta: { type: 'string' } }, type: 'object' };
  const left = promptFingerprint([...system(content), ...tools('Return the text', schema)]);
  const right = promptFingerprint([...system(content), ...tools('Return the text', reordered)]);
  assert.deepEqual(right, left, 'schema object key order is not identity');
  // ...and array order is preserved: a reordered tuple is a different declaration.
  const tuple = promptFingerprint([...system(content), ...tools('Return the text', { ...schema, required: ['beta', 'alpha'] })]);
  assert.notEqual(tuple.tools.sha256, left.tools.sha256);
  assert.notEqual(tuple.tools.digests[0], left.tools.digests[0]);
  // The declaration is Pi's canonical form: no executable or display fields.
  assert.deepEqual(getCurrentTools(tools('Return the text')).map(toToolDeclaration),
    [{ name: 'echo', description: 'Return the text', parameters: { type: 'object', properties: {}, additionalProperties: false } }]);
});

// ---------------------------------------------------------------------------------------------------------------
// The document rule, without a pod: eviction, reuse order and link identity.
// ---------------------------------------------------------------------------------------------------------------

const composition = n => promptFingerprint([
  ...system(`Rules ${n}.`, { sections: { instructions: `Blueprint ${n}.` } }), ...tools(`Return ${n}`),
]);
const pin = modelId => ({ provider: 'manolo-fixture', modelId, contextWindow: 500_000, maxTokens: 16_384 });

test('links never outlive their record, and a reused composition survives newer evictions', () => {
  let at = 0;
  let doc = { records: [], links: [] };
  const add = (n, taskId = `generation-${n}`, model = pin('wide')) => {
    at += 1;
    doc = appendPromptEvidence(doc, { taskId, observed: composition(n), model, inputs: [`turn-${n}`], first: 'entry-1', at });
  };
  for (let n = 1; n <= 10; n += 1) add(n);
  assert.deepEqual(doc.records.map(record => record.id), [3, 4, 5, 6, 7, 8, 9, 10].map(n => composition(n).id),
    'ten compositions, the bound of them kept');
  assert.equal(doc.links.length, 8, 'the links of the two evicted compositions were evicted with them');
  const live = records => new Set(records.map(record => record.id));
  assert.ok(doc.links.every(link => live(doc.records).has(link.record)), 'no link dangles');
  // Reuse the oldest surviving composition: it moves to the end, ahead of the newer but unused ones.
  add(3, 'generation-3-reused');
  assert.deepEqual(doc.records.map(record => record.id), [4, 5, 6, 7, 8, 9, 10, 3].map(n => composition(n).id));
  assert.equal(doc.links.length, 9);
  add(11);
  assert.deepEqual(doc.records.map(record => record.id), [5, 6, 7, 8, 9, 10, 3, 11].map(n => composition(n).id),
    'the reused composition was refreshed, not evicted behind the newer ones');
  assert.equal(doc.links.length, 9, 'the evicted composition took its link with it');
  assert.ok(doc.links.every(link => live(doc.records).has(link.record)), 'and still no link dangles');
});

test('a link is unique on generation, composition and model pin', () => {
  const wide = pin('wide');
  const edge = pin('edge');
  const first = composition(1);
  const changed = composition(2);
  const append = (doc, { taskId = 'generation-1', observed = first, model = wide, at = 1 } = {}) =>
    appendPromptEvidence(doc, { taskId, observed, model, inputs: ['turn-1'], first: 'entry-1', at });
  let doc = append({ records: [], links: [] });
  assert.equal(doc.links.length, 1);
  assert.equal(doc.links[0].status, PROMPT_EVIDENCE_STATUS.prepared);
  // The same evidence, with the pin's keys in another order, is the same link.
  doc = append(doc, { model: { contextWindow: 500_000, maxTokens: 16_384, modelId: 'wide', provider: 'manolo-fixture' }, at: 2 });
  assert.equal(doc.links.length, 1, 'a retry of the same evidence writes nothing');
  // Changed evidence under the same generation keeps both references, over two records.
  doc = append(doc, { observed: changed, at: 3 });
  assert.equal(doc.records.length, 2);
  assert.equal(doc.links.length, 2);
  assert.notEqual(first.id, changed.id);
  assert.deepEqual(doc.links.map(link => link.record), [first.id, changed.id]);
  // A changed pin over the same composition is a second link over the one record.
  doc = append(doc, { observed: changed, model: edge, at: 4 });
  assert.equal(doc.records.length, 2);
  assert.equal(doc.links.length, 3);
  assert.deepEqual(doc.links.map(link => link.model.modelId), ['wide', 'wide', 'edge']);
  // The same triple again writes nothing; a distinct generation adds one link.
  doc = append(doc, { observed: changed, model: edge, at: 5 });
  assert.equal(doc.links.length, 3);
  doc = append(doc, { taskId: 'generation-2', observed: changed, model: edge, at: 6 });
  assert.equal(doc.links.length, 4);
  assert.ok(doc.links.every(link => link.status === PROMPT_EVIDENCE_STATUS.prepared));
});

test('the runtime budget is measured, bounded, and absent rather than guessed', () => {
  const messages = [...system('Rules.', { sections: { instructions: 'Blueprint text.' } }), ...tools('Return the text')];
  // No catalog window, no window at all, or no message list: unmeasured, never a zero budget.
  assert.equal(requestBudget(messages, { model: { provider: 'manolo-fixture', modelId: 'lost' } }), undefined);
  assert.equal(requestBudget(messages, { model: { contextWindow: 0, maxTokens: 16_384 } }), undefined);
  assert.equal(requestBudget('not a message list', { model: pin('wide') }), undefined);
  // A reserve that leaves no usable input is unmeasured too, not a budget of zero.
  assert.equal(requestBudget(messages, { model: { contextWindow: DEFAULT_COMPACTION_POLICY.reserveTokens, maxTokens: 1 } }), undefined);
  // The cut's own accounting, when the installation owns this conversation.
  const cut = conversationContextBudget({ contextWindow: 500_000, maxTokens: 16_384 }, SCALED);
  const owned = requestBudget(messages, { model: pin('wide'), cut });
  assert.deepEqual({ window: owned.window, reserve: owned.reserve, usable: owned.usable },
    { window: cut.window, reserve: cut.reserve, usable: cut.usable });
  assert.deepEqual(owned.trim, { policy: PROMPT_TRIM.contextCut, high: cut.high, low: cut.low });
  assert.equal(owned.fixed, owned.instructions + owned.tools);
  assert.equal(owned.history, owned.usable - owned.fixed);
  // Pi's compaction target, from the resolved policy's own numbers, when the cut does not own it.
  const compacted = requestBudget(messages, { model: { contextWindow: 400_000, maxTokens: 8_192 }, cut: { eligible: false } });
  assert.equal(compacted.reserve, DEFAULT_COMPACTION_POLICY.reserveTokens);
  assert.equal(compacted.usable, 400_000 - DEFAULT_COMPACTION_POLICY.reserveTokens);
  assert.deepEqual(compacted.trim, {
    policy: PROMPT_TRIM.piCompaction,
    at: compacted.usable,
    background: compacted.usable - DEFAULT_COMPACTION_POLICY.backgroundTokens,
    keepRecent: DEFAULT_COMPACTION_POLICY.keepRecentTokens,
  });
  // An overrun is a negative promise, never clamped to zero: the fixed layers alone have spent the usable input.
  const overrun = requestBudget([...system('x'.repeat(30_000))], { model: { contextWindow: 20_000, maxTokens: 8_192 } });
  assert.ok(overrun.history < 0);
  assert.equal(overrun.history, overrun.usable - overrun.fixed);
  // Every number is a safe integer: the shape is fixed, and no measurement is a float or a string.
  for (const budget of [owned, compacted, overrun]) {
    for (const value of [budget.window, budget.reserve, budget.usable, budget.instructions, budget.tools, budget.fixed, budget.history]) {
      assert.ok(Number.isSafeInteger(value));
    }
  }
});

test('a legacy link carries no budget, and a budget is written once with its link', () => {
  const observed = composition(1);
  const wide = pin('wide');
  let doc = appendPromptEvidence({ records: [], links: [] }, { taskId: 'generation-1', observed, model: wide, at: 1 });
  assert.equal('budget' in doc.links[0], false, 'a link written before this producer is unmeasured, not zero');
  const budget = requestBudget([...system('Rules.', { sections: { instructions: 'Blueprint.' } }), ...tools('Return the text')], { model: wide });
  doc = appendPromptEvidence(doc, { taskId: 'generation-2', observed, model: wide, budget, at: 2 });
  assert.deepEqual(doc.links[1].budget, budget);
  // A transport fact folds into the link and never adds, moves or rewrites its budget.
  const withFact = appendAttemptFact(doc, {
    taskId: 'generation-2', record: observed.id, model: { provider: 'manolo-fixture', modelId: 'wide' },
    attempt: 1, fact: PROMPT_ATTEMPT_FACT.dispatched, at: 3,
  });
  assert.deepEqual(withFact.links[1].budget, budget);
  assert.equal(typeof withFact.links[1].attempts[0].dispatched.at, 'number');
  // A re-preparation of the same generation keeps the budget it was prepared with, even if the policy now reads differently.
  const replay = appendPromptEvidence(withFact, {
    taskId: 'generation-2', observed, model: wide, budget: { ...budget, window: 1, usable: 0, history: 0 }, at: 4,
  });
  assert.equal(replay.links.length, 2);
  assert.deepEqual(replay.links[1].budget, budget, 'a retry reuses the prepared budget');
  assert.deepEqual(replay.links[1].attempts, withFact.links[1].attempts);
});

// ---------------------------------------------------------------------------------------------------------------
// Attribution: the base layer, the split, and what the stored bound leaves out.
// ---------------------------------------------------------------------------------------------------------------

test('the base layer and the split are part of the composition, and a reused record describes what the request carried', () => {
  const instruction = 'Blueprint text.';
  const asSection = promptFingerprint([...system('Rules.', { sections: { instructions: instruction } })]);
  const persona = 'Rules, with a changed persona.';
  const asPersona = promptFingerprint([...system(persona, { sections: { instructions: instruction } })]);
  // A persona-only change is attributable: the base layer has its own digest, so the sections stay put and say so.
  assert.notEqual(asPersona.id, asSection.id);
  assert.notEqual(asPersona.prompt.content.sha256, asSection.prompt.content.sha256);
  assert.deepEqual(asPersona.prompt.sections, asSection.prompt.sections, 'no section changed');
  assert.notEqual(asPersona.prompt.layers.sha256, asSection.prompt.layers.sha256);
  // The same bytes filed as base content instead of a section render the same prompt and are still a different
  // composition: a record reused here would describe sections that the request no longer carries.
  const asContent = promptFingerprint([...system(`${persona}\n\n${instruction}`)]);
  assert.equal(asContent.prompt.sha256, asPersona.prompt.sha256, 'the rendered bytes are the same');
  assert.equal(asContent.prompt.bytes, asPersona.prompt.bytes);
  assert.deepEqual(asContent.prompt.sections, [], 'nothing is filed under a section');
  assert.equal(asContent.prompt.content.sha256, createHash('sha256').update(`${persona}\n\n${instruction}`, 'utf8').digest('hex'));
  assert.equal(asContent.prompt.layers.count, 1);
  assert.notEqual(asContent.prompt.layers.sha256, asPersona.prompt.layers.sha256);
  assert.notEqual(asContent.id, asPersona.id, 'a different split is a different record');
  // Both are kept, each with the split it was observed with, and neither is reused for the other.
  let doc = appendPromptEvidence({ records: [], links: [] }, { taskId: 'generation-1', observed: asPersona, model: pin('wide'), at: 1 });
  doc = appendPromptEvidence(doc, { taskId: 'generation-2', observed: asContent, model: pin('wide'), at: 2 });
  assert.equal(doc.records.length, 2);
  assert.deepEqual(doc.records.map(record => record.prompt.sections.length), [1, 0]);
  assert.deepEqual(doc.records.map(record => record.prompt.layers.count), [2, 1]);
  // The unchanged composition still reuses its own record.
  doc = appendPromptEvidence(doc, { taskId: 'generation-3', observed: asContent, model: pin('wide'), at: 3 });
  assert.equal(doc.records.length, 2);
  assert.equal(doc.links.at(-1).record, asContent.id);
});

test('a layer or declaration past the stored bound still moves an attributable digest', () => {
  const many = (count, tailDescription = 'Description 40') => [{
    role: 'system', content: '', timestamp: 1,
    toolsAdded: Array.from({ length: count }, (_, index) => ({
      name: `tool-${index + 1}`,
      description: index + 1 === count ? tailDescription : `Description ${index + 1}`,
      parameters: { type: 'object', properties: {} },
    })),
  }];
  const base = promptFingerprint(many(40));
  assert.equal(base.tools.count, 40);
  assert.equal(base.tools.digests.length, PROMPT_EVIDENCE_BOUNDS.tools, 'per-declaration digests stay bounded');
  assert.deepEqual({ ...base.tools.overflow, sha256: undefined },
    { sha256: undefined, count: 40 - PROMPT_EVIDENCE_BOUNDS.tools }, 'the tail is still promised');
  // The declaration past the bound was previously invisible: it moved the id and the whole-tools digest alone.
  const tail = promptFingerprint(many(40, 'Changed description 40'));
  assert.notEqual(tail.id, base.id);
  assert.notEqual(tail.tools.overflow.sha256, base.tools.overflow.sha256, 'the omitted tail is named');
  assert.deepEqual(tail.tools.digests, base.tools.digests, 'and no stored declaration changed');
  // A stored declaration moves its own digest and leaves the tail alone.
  const head = promptFingerprint((() => {
    const messages = many(40);
    messages[0].toolsAdded[0] = { ...messages[0].toolsAdded[0], description: 'Changed description 1' };
    return messages;
  })());
  assert.notEqual(head.tools.digests[0], base.tools.digests[0]);
  assert.equal(head.tools.overflow.sha256, base.tools.overflow.sha256);
  // The same holds for the composition's sections.
  const sections = (count, tail = 'Tail 40.') => [...system('', {
    sections: Object.fromEntries(Array.from({ length: count }, (_, index) => [
      `section-${index + 1}`, index + 1 === count ? tail : `Text ${index + 1}.`,
    ])),
  })];
  const layered = promptFingerprint(sections(40));
  assert.equal(layered.prompt.layers.count, 40);
  assert.equal(layered.prompt.sections.length, PROMPT_EVIDENCE_BOUNDS.sections);
  assert.deepEqual({ ...layered.prompt.overflow, sha256: undefined },
    { sha256: undefined, count: 40 - PROMPT_EVIDENCE_BOUNDS.sections });
  const changedTail = promptFingerprint(sections(40, 'Tail 40, changed.'));
  assert.notEqual(changedTail.prompt.overflow.sha256, layered.prompt.overflow.sha256);
  assert.deepEqual(changedTail.prompt.sections, layered.prompt.sections);
  assert.notEqual(changedTail.id, layered.id);
  const noBase = promptFingerprint(sections(3));
  assert.equal(noBase.prompt.content.bytes, 0, 'an empty base layer renders nothing');
  assert.equal(noBase.prompt.layers.count, 3);
});

test('an empty base layer is part of the split, so the same bytes filed as a section is another record', () => {
  // The blocker case: identical rendered bytes, a different composition. Only the base digest separates them.
  const asBase = promptFingerprint(system('X'));
  const asSection = promptFingerprint(system('', { sections: { a: 'X' } }));
  assert.equal(asSection.prompt.sha256, asBase.prompt.sha256, 'the rendered bytes are the same');
  assert.equal(asSection.prompt.bytes, asBase.prompt.bytes);
  assert.equal(asBase.prompt.content.bytes, 1);
  assert.equal(asSection.prompt.content.bytes, 0, 'the base layer is digested even when empty');
  assert.deepEqual(asBase.prompt.sections, []);
  assert.equal(asSection.prompt.sections.length, 1);
  assert.equal(asBase.prompt.layers.count, 1);
  assert.equal(asSection.prompt.layers.count, 1);
  assert.notEqual(asSection.prompt.layers.sha256, asBase.prompt.layers.sha256, 'the empty base is part of the split');
  assert.notEqual(asSection.id, asBase.id, 'so the two are never one record');
  // Through the document rule, which is where a colliding id did damage: two records, each with its own composition.
  let doc = appendPromptEvidence({ records: [], links: [] }, { taskId: 'generation-1', observed: asBase, model: pin('wide'), at: 1 });
  doc = appendPromptEvidence(doc, { taskId: 'generation-2', observed: asSection, model: pin('wide'), at: 2 });
  assert.equal(doc.records.length, 2, 'the second composition is recorded, not folded into the first');
  assert.deepEqual(doc.records.map(record => record.prompt.content.bytes), [1, 0]);
  assert.deepEqual(doc.records.map(record => record.prompt.sections.length), [0, 1]);
  assert.deepEqual(doc.links.map(link => link.record), [asBase.id, asSection.id]);
  // The same split still reuses its own record.
  doc = appendPromptEvidence(doc, { taskId: 'generation-3', observed: asSection, model: pin('wide'), at: 3 });
  assert.equal(doc.records.length, 2);
  assert.equal(doc.links.at(-1).record, asSection.id);
});

// ---------------------------------------------------------------------------------------------------------------
// The boundary: the record is what the provider was handed.
// ---------------------------------------------------------------------------------------------------------------

test('a private Conversation records the request the provider received, keyed to its own generation', { timeout: 60_000 }, async t => {
  const pod = await createPod(t);
  const current = await turn(pod, 'TURN-001 ask the fixture');
  assert.equal(current.requests.length, 1);
  const [request] = current.requests;
  const doc = await evidence(pod, current.conversationId);
  assert.equal(doc.records.length, 1);
  assert.equal(doc.links.length, 1);
  const observed = fingerprintOf(request);
  assert.deepEqual({ id: doc.records[0].id, prompt: doc.records[0].prompt, tools: doc.records[0].tools },
    { id: observed.id, prompt: observed.prompt, tools: observed.tools },
    'the record is the composition the transport was given');
  // Independently of the hook's helpers: the hashed prompt is the provider's own replayed system prompt.
  assert.equal(doc.records[0].prompt.sha256, promptFingerprint(request.messages).prompt.sha256);
  assert.match(getCurrentSystemPrompt(request.messages), /Fixture instructions for the prompt evidence/);
  assert.equal(doc.records[0].tools.count, 1);
  assert.equal(doc.records[0].tools.digests.length, 1);
  // No raw instruction text, blueprint text or path is persisted.
  const stored = JSON.stringify(doc);
  for (const secret of ['Fixture instructions', 'Fixture blueprint instructions', pod.dir, 'Return the fixture text', 'echo']) {
    assert.equal(stored.includes(secret), false, `${secret} must not be stored`);
  }
  // The link names the live generation and the run it belongs to, as the hook itself saw them.
  assert.equal(doc.links[0].record, doc.records[0].id);
  assert.equal(doc.links[0].taskId, current.observations[0].taskId);
  assert.deepEqual(doc.links[0].inputs, current.observations[0].inputs, 'the placed submissions of this run');
  assert.equal(doc.links[0].inputs.length, 1);
  assert.equal(doc.links[0].first, current.observations[0].first, 'the entry the run starts at');
  assert.deepEqual({ ...doc.links[0].model, api: 'faux' },
    { provider: 'manolo-fixture', modelId: 'wide', api: 'faux', contextWindow: 500_000, maxTokens: 16_384, thinking: 'off' });
  assert.match(doc.links[0].model.api, /^faux/, 'the API the resolved model reports is recorded, not assumed');
  // The budget is measured on the request the transport was handed and accounted against the cut's own configured policy,
  // never against the offline report's fixtures. The reserve and the marks are the values `conversationContextBudget()`
  // derives for this model with this worker's scaled config.
  const budget = doc.links[0].budget;
  const cut = conversationContextBudget({ contextWindow: 500_000, maxTokens: 16_384 }, SCALED);
  assert.deepEqual(Object.keys(budget).sort(),
    ['estimated', 'fixed', 'history', 'instructions', 'reserve', 'tools', 'trim', 'usable', 'window'],
    'the budget is a fixed, bounded shape');
  assert.equal(budget.estimated, true, 'an estimate, never presented as billed usage');
  assert.deepEqual({ window: budget.window, reserve: budget.reserve, usable: budget.usable },
    { window: cut.window, reserve: cut.reserve, usable: cut.usable }, 'the cut policy\'s own accounting');
  assert.deepEqual(budget.trim, { policy: PROMPT_TRIM.contextCut, high: cut.high, low: cut.low },
    'the marks this conversation is actually trimmed at');
  const servedPrompt = getCurrentSystemPrompt(request.messages);
  const servedDeclarations = getCurrentTools(request.messages).map(toToolDeclaration);
  assert.equal(budget.instructions, estimateTextTokens(servedPrompt), 'measured from the served prompt');
  assert.equal(budget.tools, servedDeclarations.length === 0 ? 0 : estimateTextTokens(JSON.stringify(servedDeclarations)));
  assert.equal(budget.fixed, budget.instructions + budget.tools);
  assert.equal(budget.fixed, estimateMessageTokens(getCurrentSystemMessage(request.messages)),
    'the fixed cost is Pi\'s own estimate for the system message, not a second formula');
  assert.equal(budget.history, budget.usable - budget.fixed);
  assert.ok(budget.history > 0, 'this composition leaves history promised');
  assert.ok(JSON.stringify(budget).length < 512, 'the budget is bounded, so the link stays a record of numbers');
  assert.equal(stored.includes(servedPrompt.slice(0, 40)), false, 'no prompt text reached the budget either');
  // Prepared, and never claimed as served by this evidence.
  assert.equal(doc.links[0].status, PROMPT_EVIDENCE_STATUS.prepared);
  assert.notEqual(PROMPT_EVIDENCE_STATUS.prepared, PROMPT_EVIDENCE_STATUS.served);
  assert.equal(stored.includes(PROMPT_EVIDENCE_STATUS.served), false);
});

test('a retried attempt keeps one link, and a second tool round links to the same record', { timeout: 60_000 }, async t => {
  const pod = await createPod(t);
  // The first attempt fails with an error Pi retries, on the same generation task.
  const answer = pod.answer;
  let failed = false;
  pod.answer = (input, options, model) => {
    if (!failed) {
      failed = true;
      return fauxAssistantMessage('', { stopReason: 'error', errorMessage: '429 Too Many Requests: the model is at capacity' });
    }
    return answer(input, options, model);
  };
  const retried = await turn(pod, 'TURN-001 ask the fixture');
  assert.equal(retried.requests.length, 2, 'one retry of the same attempt');
  const doc = await untilAttempts(pod, retried.conversationId, 2);
  assert.equal(doc.records.length, 1);
  assert.equal(doc.links.length, 1, 'the retry is the same generation, so it extends the same link');
  assert.equal(doc.links[0].taskId, retried.observations[0].taskId);
  assert.deepEqual(doc.links[0].attempts.map(entry => entry.attempt), [1, 2], 'both real attempts stay observable');
  // The retry extended the attempt list; the budget it was prepared with was not rewritten by it.
  assert.equal(doc.links[0].budget.estimated, true);
  assert.equal(doc.links[0].budget.trim.policy, PROMPT_TRIM.contextCut);

  // A tool round is a second model request in the same conversation: a new link over the same composition.
  pod.answer = answer;
  const round = await turn(pod, 'TURN-002 fixture:echo');
  assert.equal(round.requests.length, 2, 'the round and the answer after it');
  const after = await until(async () => {
    const read = await evidence(pod, round.conversationId);
    return read.links.length === 3 && read.links.every(link => (link.attempts?.length ?? 0) >= 1) ? read : undefined;
  }, 'a dispatch per model request');
  assert.equal(after.records.length, 1, 'the tool round declares the same prompt and tools');
  assert.equal(after.links.length, 3, 'each model request links, and none duplicates an earlier identity');
  assert.equal(new Set(after.links.map(link => link.taskId)).size, 3);
  assert.deepEqual(after.links.map(link => link.record), [after.records[0].id, after.records[0].id, after.records[0].id]);
  // Each of the three generations carries its own attempt's dispatch, including the tool round's two generations.
  assert.deepEqual(after.links.map(link => link.attempts.map(entry => entry.attempt)), [[1, 2], [1], [1]]);
});

test('a changed instruction keeps both references, and an unchanged replay keeps its original record', { timeout: 60_000 }, async t => {
  const pod = await createPod(t);
  const first = await turn(pod, 'TURN-001 ask the fixture');
  const before = await evidence(pod, first.conversationId);
  assert.equal(before.records.length, 1);
  // The composition changes under the same conversation: the Blueprint the admission applies is different, so Pi writes
  // its own one-section `pi.system` patch and the next request carries different instruction text.
  pod.blueprint = 'Changed fixture blueprint instructions.';
  const second = await turn(pod, 'TURN-002 ask again');
  const changed = await evidence(pod, first.conversationId);
  assert.equal(changed.records.length, 2, 'a distinct composition is a second record');
  assert.equal(changed.links.length, 2);
  assert.equal(changed.records[0].id, before.records[0].id, 'the earlier reference is retained');
  assert.notEqual(changed.links[1].record, changed.links[0].record);
  // The second record is what the provider was handed on the second request.
  assert.equal(changed.links[1].record, fingerprintOf(second.requests[0]).id);
  assert.notEqual(changed.records[0].prompt.sha256, changed.records[1].prompt.sha256);
  // A replay of an admitted turn adds nothing: the turn already has its answer.
  const replayed = await pod.turns.put(first.id, { sessionId: session, text: 'TURN-001 ask the fixture' });
  assert.equal(replayed.status, 'done');
  assert.equal((await evidence(pod, first.conversationId)).links.length, 2, 'a replay is not a second request');

  // A new host on the same file re-uses the composition it already recorded.
  await pod.harness.close(context);
  pod.harness = undefined;
  await pod.open();
  const third = await turn(pod, 'TURN-003 after a restart');
  const restarted = await untilAttempts(pod, first.conversationId, 1, 2);
  assert.equal(restarted.records.length, 2, 'the restart mints no composition');
  assert.equal(restarted.links.length, 3);
  assert.equal(restarted.links[2].record, changed.records[1].id, 'and links the same record it recorded before');
  assert.equal(restarted.links[2].record, fingerprintOf(third.requests[0]).id);
  // The facts written before the restart survived it, and the request after it earned its own attempt.
  assert.deepEqual(restarted.links[0].attempts.map(entry => entry.attempt), [1]);
  assert.equal(restarted.links[0].attempts[0].dispatched !== undefined, true);
  assert.deepEqual(Object.keys(restarted.links[2].attempts[0]).sort(), ['attempt', 'dispatched']);
});

test('a Conversation past the record bound keeps every link attached to a live record', { timeout: 120_000 }, async t => {
  const pod = await createPod(t);
  const blueprints = [];
  const ids = [];
  let current;
  for (let n = 1; n <= 10; n += 1) {
    pod.blueprint = `Fixture blueprint number ${n}.`;
    blueprints.push(pod.blueprint);
    current = await turn(pod, `TURN-${String(n).padStart(3, '0')} ask the fixture`);
    assert.equal(current.requests.length, 1);
    ids.push(fingerprintOf(current.requests[0]).id);
  }
  assert.equal(new Set(ids).size, 10, 'each configuration is its own composition');
  const ten = await evidence(pod, current.conversationId);
  assert.deepEqual(ten.records.map(record => record.id), ids.slice(-PROMPT_EVIDENCE_BOUNDS.records));
  assert.equal(ten.links.length, PROMPT_EVIDENCE_BOUNDS.records, 'the two evicted compositions lost their links');
  assert.ok(ten.links.every(link => ten.records.some(record => record.id === link.record)), 'no link dangles');
  // Reuse the oldest surviving configuration; the next new one must not evict the composition it just served.
  pod.blueprint = blueprints[2];
  const reused = await turn(pod, 'TURN-011 reuse the third composition');
  assert.equal(fingerprintOf(reused.requests[0]).id, ids[2], 'the same bytes are the same record');
  pod.blueprint = 'Fixture blueprint number 11.';
  await turn(pod, 'TURN-012 a new composition');
  const after = await evidence(pod, current.conversationId);
  const kept = after.records.map(record => record.id);
  assert.ok(kept.includes(ids[2]), 'the reused composition was refreshed, not evicted');
  assert.equal(kept.includes(ids[3]), false, 'the oldest unused composition rolled out');
  assert.equal(after.links.length, PROMPT_EVIDENCE_BOUNDS.records + 1, 'the evicted composition took its link with it');
  assert.ok(after.links.every(link => after.records.some(record => record.id === link.record)), 'no link dangles');
  assert.ok(after.links.every(link => link.status === PROMPT_EVIDENCE_STATUS.prepared));
});

test('a room turn records its own composition and no tools', { timeout: 60_000 }, async t => {
  const pod = await createPod(t);
  const privateTurn = await turn(pod, 'TURN-001 ask the fixture');
  const room = await turn(pod, 'TURN-002 shared question', { sessionId: roomSession, fields: { room: { instructions: 'Shared room instructions.' } } });
  assert.notEqual(room.conversationId, privateTurn.conversationId);
  const roomDoc = await evidence(pod, room.conversationId);
  assert.equal(roomDoc.records.length, 1);
  assert.equal(roomDoc.links.length, 1);
  assert.equal(roomDoc.links[0].status, PROMPT_EVIDENCE_STATUS.prepared);
  assert.equal(roomDoc.records[0].tools.count, 0, 'a shared room is offered no tool');
  assert.deepEqual(roomDoc.records[0].tools.digests, []);
  assert.equal(roomDoc.links[0].budget.tools, 0, 'and is charged no tool tokens in its budget');
  // An eligible room is an ordinary Conversation: the cut owns it, so the budget reports the cut's marks rather than
  // Pi's compaction target. (The offline report's room fixture uses a smaller window, which is a different case.)
  assert.equal(roomDoc.links[0].budget.trim.policy, PROMPT_TRIM.contextCut);
  assert.equal(roomDoc.records[0].id, fingerprintOf(room.requests[0]).id);
  // The audience is the difference, so the two conversations never share a record.
  const privateDoc = await evidence(pod, privateTurn.conversationId);
  assert.equal(privateDoc.records.length, 1);
  assert.notEqual(privateDoc.records[0].id, roomDoc.records[0].id);
  assert.equal(JSON.stringify(roomDoc).includes('Shared room instructions.'), false, 'room text is not stored either');
});

test('a Conversation outside the cut reports Pi\'s compaction target as its trim policy', { timeout: 60_000 }, async t => {
  const pod = await createPod(t);
  // 400k is below the cut policy's own eligibility floor, so the admission leaves the conversation unmarked and Pi's own
  // summarizing compaction is its trim policy.
  pod.aim = 'small';
  const current = await turn(pod, 'TURN-001 ask the fixture');
  const doc = await evidence(pod, current.conversationId);
  const budget = doc.links[0].budget;
  assert.equal(budget.window, 400_000);
  // Pi's compaction reserve is the policy's reserve, not the model's own output ceiling (8_192 here).
  assert.equal(budget.reserve, DEFAULT_COMPACTION_POLICY.reserveTokens);
  assert.equal(budget.usable, 400_000 - DEFAULT_COMPACTION_POLICY.reserveTokens);
  assert.deepEqual(budget.trim, {
    policy: PROMPT_TRIM.piCompaction,
    at: budget.usable,
    background: budget.usable - DEFAULT_COMPACTION_POLICY.backgroundTokens,
    keepRecent: DEFAULT_COMPACTION_POLICY.keepRecentTokens,
  });
  // Still the served request's own measurement, never a fixture's.
  assert.equal(budget.fixed, estimateMessageTokens(getCurrentSystemMessage(current.requests[0].messages)));
  assert.equal(budget.history, budget.usable - budget.fixed);
});

// ---------------------------------------------------------------------------------------------------------------
// Rewriting hooks: the cut, and a request that is refused.
// ---------------------------------------------------------------------------------------------------------------

test('a context cut changes no fingerprint and adds one link for the request it rewrote', { timeout: 120_000 }, async t => {
  const pod = await createPod(t);
  let crossing;
  let below;
  for (let n = 1; n <= 40 && crossing === undefined; n += 1) {
    const current = await turn(pod, filler(n));
    const recorded = markers(current.requests[0].messages);
    if (recorded.length < n) crossing = { ...current, n };
    else below = { ...current, n };
  }
  assert.ok(crossing, 'a turn crossed the high-water mark');
  assert.equal((await cutMarkers(pod, crossing.conversationId)).length, 1, 'the cut was committed for this request');
  const doc = await evidence(pod, crossing.conversationId);
  assert.equal(doc.records.length, 1, 'the cut drops turns, it rewrites no prompt: one composition');
  assert.equal(doc.records[0].id, fingerprintOf(crossing.requests[0]).id, 'and the record is the post-cut request');
  assert.equal(doc.records[0].prompt.sha256, fingerprintOf(below.requests[0]).prompt.sha256, 'unchanged across the cut');
  assert.equal(doc.links.length, crossing.n, 'one link per model request');
  assert.equal(doc.links.at(-1).status, PROMPT_EVIDENCE_STATUS.prepared);
});

test('a request refused before the transport keeps its prepared link and is never read as served', { timeout: 180_000 }, async t => {
  const pod = await createPod(t);
  pod.aim = 'edge';
  let conversationId;
  for (let n = 1; n <= 2; n += 1) conversationId = (await turn(pod, filler(n))).conversationId;
  const before = await evidence(pod, conversationId);
  const seen = pod.requests.length;
  // One input larger than the whole usable input: even the maximal cut cannot send it.
  await pod.turns.put('turn-huge', { sessionId: session, text: `${marker(90)} ${'d'.repeat(80_000)}` });
  for (let waited = 0; waited < 3000; waited += 1) {
    if ((await pod.turns.get('turn-huge'))?.status === 'failed') break;
    await sleep(10);
  }
  await idle(pod, conversationId);
  assert.equal(pod.requests.length, seen, 'the provider was never asked');
  const after = await until(async () => {
    const read = await evidence(pod, conversationId);
    return read.links.at(-1)?.attempts?.length === 1 ? read : undefined;
  }, 'the refusal fact');
  assert.equal(after.records.length, before.records.length, 'the refused attempt carried the same composition');
  assert.equal(after.links.length, before.links.length + 1, 'a link is written for the prepared request');
  assert.equal(after.links.at(-1).status, PROMPT_EVIDENCE_STATUS.prepared, 'prepared is not served');
  assert.equal(JSON.stringify(after).includes(PROMPT_EVIDENCE_STATUS.served), false);
  // Refused, and never called dispatched: the cut answered the request and no provider object was entered.
  const [refusal] = after.links.at(-1).attempts;
  assert.equal(refusal.attempt, 1);
  assert.equal(typeof refusal.refused.at, 'number');
  assert.equal(refusal.dispatched, undefined, 'a refused request enters no provider');
  assert.equal(JSON.stringify(after.links.at(-1).attempts).includes('Context window'), false, 'no error text is stored');
  // The earlier, sent requests keep their own dispatched fact: a refusal is one attempt, not a status of the link.
  assert.deepEqual(after.links.slice(0, -1).map(link => link.attempts.map(entry => entry.attempt)), [[1], [1]]);
  assert.ok(after.links.slice(0, -1).every(link => link.attempts[0].dispatched !== undefined));
});

// ---------------------------------------------------------------------------------------------------------------
// The transport facts: a dispatch, a retry, a credential that never resolved, a rewrite, an abort.
// ---------------------------------------------------------------------------------------------------------------

// The facts are committed off the task's own line, so a test reads the document until its fact lands. A function
// declaration, because tests above its position in the file use it too.
async function untilAttempts(pod, conversationId, count, index = -1) {
  return until(async () => {
    const read = await evidence(pod, conversationId);
    return read?.links?.at(index)?.attempts?.length === count ? read : undefined;
  }, `${count} attempt fact(s)`);
}

test('a prepared attempt names the provider dispatch it reached, and nothing more', { timeout: 60_000 }, async t => {
  const pod = await createPod(t);
  const current = await turn(pod, 'TURN-001 ask the fixture');
  assert.equal(current.requests.length, 1);
  const doc = await untilAttempts(pod, current.conversationId, 1);
  assert.equal(doc.links.length, 1);
  const [link] = doc.links;
  // The link is still `prepared`; the fact belongs to the attempt, because a link spans every attempt of one generation.
  assert.equal(link.status, PROMPT_EVIDENCE_STATUS.prepared);
  assert.deepEqual(link.attempts, [{ attempt: 1, dispatched: { at: link.attempts[0].dispatched.at } }]);
  assert.equal(typeof link.attempts[0].dispatched.at, 'number');
  assert.equal(JSON.stringify(link.attempts).includes('Fixture'), false, 'an attempt carries no prompt text');
  // The dispatch the fact names is the request the provider's own entry received.
  assert.equal(link.record, fingerprintOf(current.requests[0]).id);
});

test('a retry records both attempts on the one link they share', { timeout: 60_000 }, async t => {
  const pod = await createPod(t);
  const answer = pod.answer;
  let failed = false;
  pod.answer = (input, options, model) => {
    if (!failed) {
      failed = true;
      return fauxAssistantMessage('', { stopReason: 'error', errorMessage: '429 Too Many Requests: the model is at capacity' });
    }
    return answer(input, options, model);
  };
  const retried = await turn(pod, 'TURN-001 ask the fixture');
  assert.equal(retried.requests.length, 2, 'one retry of the same attempt');
  const doc = await untilAttempts(pod, retried.conversationId, 2);
  assert.equal(doc.records.length, 1, 'the retry changed no composition');
  assert.equal(doc.links.length, 1, 'and is the same generation, so the same link');
  assert.deepEqual(doc.links[0].attempts.map(entry => entry.attempt), [1, 2], 'each attempt names its own number');
  assert.ok(doc.links[0].attempts.every(entry => entry.dispatched !== undefined && entry.refused === undefined));
  assert.ok(doc.links[0].attempts[0].dispatched.at <= doc.links[0].attempts[1].dispatched.at);
});

test('a credential that never resolved is unmeasured, not dispatched', { timeout: 60_000 }, async t => {
  const pod = await createPod(t, { unconfigured: true });
  const current = await turn(pod, 'TURN-001 ask the fixture');
  assert.equal(current.requests.length, 0, 'the provider object was never entered');
  const prepared = await evidence(pod, current.conversationId);
  assert.equal(prepared.links.length, 1, 'the request was prepared and linked');
  assert.equal(prepared.links[0].status, PROMPT_EVIDENCE_STATUS.prepared);
  // A forwarded request is not a dispatch: the write would have landed by now, and there is none to read.
  await sleep(300);
  const after = await evidence(pod, current.conversationId);
  assert.equal(after.links[0].attempts, undefined);
  assert.equal(JSON.stringify(after).includes(PROMPT_ATTEMPT_FACT.dispatched), false);
});

test('a rewrite after the evidence hook leaves the attempt unmeasured rather than misattributed', { timeout: 60_000 }, async t => {
  const pod = await createPod(t);
  // Installed after the evidence hook, so it is handed the same request and clones the leading message: the composition
  // the transport carries is no longer the one the evidence hook hashed, and no ticket can be bound to it.
  pod.registry.install(defineExtension({
    name: 'prompt-evidence-rewrite',
    hooks: [hook(GenerationTask, {
      beforeRequest({ messages }) {
        const text = pod.rewrite;
        if (text === undefined) return undefined;
        pod.rewrite = undefined;
        return { messages: [{ ...messages[0], content: text, sections: undefined }, ...messages.slice(1)] };
      },
    })],
  }));
  pod.rewrite = 'Rewritten persona instructions.';
  const current = await turn(pod, 'TURN-001 ask the fixture');
  assert.equal(current.requests.length, 1, 'the rewritten request was sent');
  await sleep(300);
  const doc = await evidence(pod, current.conversationId);
  assert.equal(doc.links.length, 1, 'the prepared composition keeps its link');
  assert.notEqual(doc.links[0].record, fingerprintOf(current.requests[0]).id, 'the sent request is another composition');
  assert.equal(doc.links[0].attempts, undefined, 'hash-only attribution, no attempt fact');
});

test('an aborted attempt is dispatched and claims no more', { timeout: 60_000 }, async t => {
  const pod = await createPod(t);
  pod.answer = async () => {
    await sleep(400);
    return fauxAssistantMessage('late answer');
  };
  const seen = pod.requests.length;
  await pod.turns.put('turn-abort', { sessionId: session, text: 'TURN-001 ask the fixture' });
  const conversationId = await conversationOf(pod);
  for (let waited = 0; waited < 500 && pod.requests.length === seen; waited += 1) await sleep(10);
  assert.equal(pod.requests.length, seen + 1, 'the provider was entered before the abort');
  const conversation = await pod.harness.conversation(conversationId, context);
  await conversation.abort(context);
  await idle(pod, conversationId);
  const doc = await untilAttempts(pod, conversationId, 1);
  assert.deepEqual(Object.keys(doc.links[0].attempts[0]).sort(), ['attempt', 'dispatched']);
  assert.notEqual((await pod.turns.get('turn-abort'))?.status, 'done', 'the aborted turn produced no answer');
});

test('two identical requests in flight keep their own attempt facts', { timeout: 90_000 }, async t => {
  const pod = await createPod(t);
  const second = key('web-session', 'owner', `${agent}-parallel`);
  // Both requests carry byte-identical compositions, and both are in flight against the one provider at once.
  pod.answer = async () => {
    await sleep(150);
    return fauxAssistantMessage('fixture answer');
  };
  const seen = pod.requests.length;
  await pod.turns.put('turn-a', { sessionId: session, text: 'TURN-001 ask the fixture' });
  await pod.turns.put('turn-b', { sessionId: second, text: 'TURN-001 ask the fixture' });
  for (let waited = 0; waited < 1000 && pod.requests.length < seen + 2; waited += 1) await sleep(10);
  assert.equal(pod.requests.length, seen + 2, 'both requests reached the provider');
  const left = await conversationOf(pod, session);
  const right = await conversationOf(pod, second);
  assert.notEqual(left, right);
  await idle(pod, left);
  await idle(pod, right);
  const first = await untilAttempts(pod, left, 1);
  const other = await untilAttempts(pod, right, 1);
  // Identical compositions, so one record in each conversation and the same identity: the split is the Attempt, not the text.
  assert.equal(first.records[0].id, other.records[0].id, 'the two requests are the same composition');
  assert.equal(first.links.length, 1);
  assert.equal(other.links.length, 1);
  assert.notEqual(first.links[0].taskId, other.links[0].taskId, 'each fact names its own generation');
  assert.equal(first.links[0].attempts.length, 1);
  assert.equal(other.links[0].attempts.length, 1);
  assert.equal(first.links[0].attempts[0].attempt, 1);
  assert.equal(other.links[0].attempts[0].attempt, 1);
});

// ---------------------------------------------------------------------------------------------------------------
// The fact is one-shot: a shared leading message and a compaction mint nothing.
// ---------------------------------------------------------------------------------------------------------------

test('a shared leading message and a compaction mint no false dispatch', { timeout: 120_000 }, async t => {
  const pod = await createPod(t);
  // A window below the cut's policy, so Pi's own summarizing compaction is not declined for this conversation.
  pod.aim = 'small';
  // Pi's own compaction policy at a small scale, so a two-turn transcript has a prefix to summarize.
  pod.compaction = { enabled: true, keepRecentTokens: 40, reserveTokens: 40, backgroundTokens: 0 };
  const first = await turn(pod, 'TURN-001 ask the fixture');
  const second = await turn(pod, 'TURN-001 ask the fixture again');
  // The hazard this design exists for: Pi reuses one leading message object across every request in the Conversation, so
  // a fact keyed on that object's identity alone would be last-writer-wins. The ticket is taken once per request.
  assert.equal(second.requests[0].messages[0], first.requests[0].messages[0], 'one leading message object, two requests');
  const before = await until(async () => {
    const read = await evidence(pod, first.conversationId);
    return read.links.length === 2 && read.links.every(link => link.attempts?.length === 1) ? read : undefined;
  }, 'one dispatch per generation');
  assert.notEqual(before.links[0].taskId, before.links[1].taskId, 'two generations, two links');
  // A compaction is a `CompactionTask` with its own system prompt: it reaches the provider with no ticket at all.
  const seen = pod.requests.length;
  await (await pod.harness.conversation(first.conversationId, context)).compact(undefined, context);
  for (let waited = 0; waited < 1000 && pod.requests.length === seen; waited += 1) await sleep(10);
  assert.equal(pod.requests.length, seen + 1, 'the compaction entered a provider');
  assert.notEqual(fingerprintOf(pod.requests.at(-1)).id, before.links[0].record, 'with a different composition');
  await sleep(300);
  const after = await evidence(pod, first.conversationId);
  assert.deepEqual(after.links.map(link => link.attempts), before.links.map(link => link.attempts),
    'the compaction added no attempt fact to any link');
});

// ---------------------------------------------------------------------------------------------------------------
// The document rule for a transport fact, without a pod.
// ---------------------------------------------------------------------------------------------------------------

test('a transport fact touches only the one link it matches, in a bounded attempt list', () => {
  const wide = pin('wide');
  const thinking = { ...pin('wide'), thinking: 'high' };
  const first = composition(1);
  const second = composition(2);
  let doc = appendPromptEvidence({ records: [], links: [] }, { taskId: 'generation-1', observed: first, model: wide, at: 1 });
  doc = appendPromptEvidence(doc, { taskId: 'generation-2', observed: second, model: wide, at: 2 });
  const wire = { provider: 'manolo-fixture', modelId: 'wide', api: 'faux' };
  const fact = (overrides = {}) => appendAttemptFact(doc, {
    taskId: 'generation-1', record: first.id, model: wire, attempt: 1, fact: PROMPT_ATTEMPT_FACT.refused, at: 10, ...overrides,
  });
  const refused = fact();
  assert.deepEqual(refused.links[0].attempts, [{ attempt: 1, refused: { at: 10 } }]);
  assert.deepEqual(refused.links[1].attempts, undefined, 'the other generation is untouched');
  assert.deepEqual(refused.links[1], doc.links[1], 'and unconverted: a fact rewrites no link it does not match');
  // A legacy link keeps everything it had; the fact is added beside it.
  doc = refused;
  assert.equal(doc.links[0].status, PROMPT_EVIDENCE_STATUS.prepared);
  assert.equal(doc.links[0].record, first.id);
  assert.equal(doc.links[0].at, 1, 'the link\'s own fields are kept');
  // The same fact twice writes nothing; a second attempt is a second entry; a dispatch joins the attempt it belongs to.
  assert.equal(fact(), undefined);
  assert.deepEqual(fact({ attempt: 2, fact: PROMPT_ATTEMPT_FACT.dispatched, at: 11 }).links[0].attempts,
    [{ attempt: 1, refused: { at: 10 } }, { attempt: 2, dispatched: { at: 11 } }]);
  // Nothing matches: another generation, another composition, another model, a non-existent link, a bad attempt number.
  assert.equal(fact({ taskId: 'generation-9' }), undefined);
  assert.equal(fact({ record: second.id }), undefined);
  assert.equal(fact({ model: { provider: 'manolo-fixture', modelId: 'edge', api: 'faux' } }), undefined);
  assert.equal(fact({ record: 'no-such-record' }), undefined);
  assert.equal(fact({ attempt: 0 }), undefined);
  assert.equal(fact({ attempt: 1.5 }), undefined);
  assert.equal(fact({ fact: PROMPT_EVIDENCE_STATUS.served }), undefined, 'served is never a transport fact');
  // Two links that differ only in a pin field the boundary cannot see are ambiguous: neither is written.
  const ambiguous = appendPromptEvidence(
    appendPromptEvidence({ records: [], links: [] }, { taskId: 'generation-1', observed: first, model: wide, at: 1 }),
    { taskId: 'generation-1', observed: first, model: thinking, at: 2 });
  assert.equal(ambiguous.links.length, 2);
  assert.equal(appendAttemptFact(ambiguous, {
    taskId: 'generation-1', record: first.id, model: wire, attempt: 1, fact: PROMPT_ATTEMPT_FACT.dispatched, at: 3,
  }), undefined);
  // The attempt list is bounded and keeps the highest attempt numbers; a fact past the bound is absent, never merged.
  let many = doc;
  for (let attempt = 3; attempt <= 12; attempt += 1) {
    many = appendAttemptFact(many, {
      taskId: 'generation-1', record: first.id, model: wire, attempt, fact: PROMPT_ATTEMPT_FACT.dispatched, at: attempt,
    });
  }
  assert.deepEqual(many.links[0].attempts.map(entry => entry.attempt),
    Array.from({ length: PROMPT_EVIDENCE_BOUNDS.attempts }, (_, index) => 13 - PROMPT_EVIDENCE_BOUNDS.attempts + index));
});

// ---------------------------------------------------------------------------------------------------------------
// The hand-off itself: hook A, the transport adapter and the provider entry driven directly.
//
// A pod never interleaves two preparations on one leading message, which is exactly why the fail-closed rule cannot be
// proven by a pod test. These cases call the installed hook with a synthetic hook API, a synthetic Harness and a synthetic
// `Models`, so two preparations can share one leading object on purpose, across one installation and across two.
// ---------------------------------------------------------------------------------------------------------------

const SYNTHETIC_MODEL = { provider: 'manolo-fixture', modelId: 'wide', id: 'wide', api: 'faux', contextWindow: 500_000, maxTokens: 16_384 };
const leading = (content = 'Rules.') => ({ role: 'system', content, timestamp: 1, sections: { instructions: 'Blueprints.' } });
const requestOf = first => ({ messages: [first, { role: 'user', content: 'hello', timestamp: 2 }] });

function syntheticInstall({ conversationId = 1, budget, pruned = false, model = SYNTHETIC_MODEL, pin = undefined } = {}) {
  const docs = new Map();
  const doc = id => {
    if (!docs.has(id)) docs.set(id, { records: [], links: [] });
    return docs.get(id);
  };
  // The mark the cut would put on a request it refuses, keyed on the leading message's identity exactly as the cut does.
  const refused = new WeakSet();
  const calls = [];
  const models = {
    getModel: () => model,
    streamSimple(model, request, options) {
      calls.push({ request });
      // Local stand-in for the cut's adapter: a marked request is answered, so no provider entry happens for it.
      if (refused.has(request.messages[0])) return { kind: 'refused' };
      // What `withRetryableInterruptions` does at the provider entry.
      observeDispatch(model, request, options);
      return { kind: 'stream' };
    },
  };
  const records = installPromptEvidence(createRegistry(), { budget });
  records.attach({ commit: async change => change({ doc: async (_definition, id) => doc(id) }) });
  const api = (attempt, { taskId = 'generation-1', conversation = conversationId } = {}) => ({
    taskId,
    conversationId: conversation,
    models,
    now: () => 1_000 + attempt,
    async getTask() {
      return { state: { checkpoint: { attempt, model: pin ?? { provider: 'manolo-fixture', modelId: 'wide' }, thinkingLevel: 'off' } } };
    },
    // The cut's own document: `pruned` is the mark that says this installation owns the conversation.
    async snapshot(definition) { return pruned && definition === ConversationContext ? { cut: true } : undefined; },
  });
  return {
    records,
    doc,
    refused,
    calls,
    model,
    // Hook A, as the Harness would call it: the installed handler, the messages, the attempt's own hook API.
    prepare: (request, attempt, options) => records.extension.hooks[0].handlers.beforeRequest({ messages: request.messages }, api(attempt, options), context),
    // The transport adapter and then the provider entry, as the two seams are composed in the worker.
    dispatch: request => records.wrapTransport(models, { refuses: request => refused.has(request.messages[0]) })
      .streamSimple(model, request, {}),
  };
}

// The fact commits are off the hook's own line, so a case waits for the fold to land.
const settle = () => sleep(20);

test('two preparations on one leading object fail closed instead of naming the wrong attempt', async () => {
  const install = syntheticInstall();
  const request = requestOf(leading());
  // Two attempts of one generation, the same composition and the same pin - a retry whose first dispatch is still in
  // flight. Nothing in the request distinguishes them at the transport, so an overwritten slot would name attempt 2 for
  // attempt 1's dispatch.
  await install.prepare(request, 1);
  await install.prepare(request, 2);
  assert.equal(install.doc(1).links.length, 1, 'both preparations are the same link');
  install.dispatch(request);
  await settle();
  assert.equal(install.calls.length, 1, 'the request was forwarded exactly as it would have been');
  assert.equal(install.doc(1).links[0].attempts, undefined, 'neither attempt is named');
  // The ambiguity is latched: a later preparation on the same leading object writes no ticket either, so no later take
  // can name a fact that might belong to one of the two.
  await install.prepare(request, 3);
  install.dispatch(request);
  await settle();
  assert.equal(install.calls.length, 2);
  assert.equal(install.doc(1).links[0].attempts, undefined);
});

test('a sequential preparation on the same leading object still names every attempt', async () => {
  const install = syntheticInstall();
  const request = requestOf(leading());
  // The shape the pod produces: prepare, dispatch, prepare, dispatch. Pi reuses the leading object, so this must keep
  // working or retries and tool rounds would lose their evidence.
  for (const attempt of [1, 2, 3]) {
    await install.prepare(request, attempt);
    install.dispatch(request);
    await settle();
  }
  assert.equal(install.calls.length, 3);
  const attempts = install.doc(1).links[0].attempts;
  assert.deepEqual(attempts.map(entry => entry.attempt), [1, 2, 3]);
  assert.ok(attempts.every(entry => entry.dispatched !== undefined && entry.refused === undefined));
});

test('a retry keeps the budget its link was prepared with, and a policy change cannot rewrite it', async () => {
  const policy = conversationContextBudget(SYNTHETIC_MODEL, SCALED);
  let current = policy;
  const install = syntheticInstall({ budget: () => current, pruned: true });
  const request = requestOf(leading());
  await install.prepare(request, 1);
  install.dispatch(request);
  await settle();
  const prepared = install.doc(1).links[0].budget;
  assert.equal(prepared.window, 500_000);
  assert.deepEqual(prepared.trim, { policy: PROMPT_TRIM.contextCut, high: policy.high, low: policy.low });
  // The policy moves under the retry - a reloaded mark, another reservation. The link keeps what it was prepared under,
  // because a retry is the same prepared request rather than a second budget observation.
  current = { ...policy, reserve: 1, usable: 499_999, high: 1, low: 1 };
  await install.prepare(request, 2);
  install.dispatch(request);
  await settle();
  const link = install.doc(1).links[0];
  assert.deepEqual(link.budget, prepared, 'a retry never rewrites the budget');
  assert.deepEqual(link.attempts.map(entry => entry.attempt), [1, 2]);
});

test('a conversation the cut does not own reports Pi\'s compaction target, not the cut\'s', async () => {
  // The cut installation supplies its budget, but the conversation carries no `cut` mark (a Task execution, or a
  // Conversation the policy does not own), so the marks it would use are not the ones this request is trimmed at.
  const install = syntheticInstall({ budget: () => conversationContextBudget(SYNTHETIC_MODEL, SCALED), pruned: false });
  const request = requestOf(leading());
  await install.prepare(request, 1);
  const budget = install.doc(1).links[0].budget;
  assert.equal(budget.trim.policy, PROMPT_TRIM.piCompaction);
  assert.equal(budget.reserve, DEFAULT_COMPACTION_POLICY.reserveTokens);
  // Without the live policy installed, the composition is still recorded and the budget is simply unmeasured.
  const bare = syntheticInstall();
  await bare.prepare(request, 1);
  assert.equal('budget' in bare.doc(1).links[0], false, 'no policy, no claimed budget');
});

test('an unknown catalog window leaves the link without a budget', async () => {
  // The pin carries no window, so nothing can be accounted for: the link is still written, its budget is unmeasured.
  const unknown = syntheticInstall({
    budget: model => conversationContextBudget(model, SCALED), pruned: true,
    model: { ...SYNTHETIC_MODEL, contextWindow: undefined },
  });
  await unknown.prepare(requestOf(leading()), 1);
  assert.equal(unknown.doc(1).links.length, 1);
  assert.equal('budget' in unknown.doc(1).links[0], false);
});

test('a refused preflight is still refused, with the leading identity the cut marks', async () => {
  const install = syntheticInstall();
  const first = leading();
  const request = requestOf(first);
  // The cut marks the request it refuses by the identity of its leading message; nothing here may copy or replace it.
  install.refused.add(first);
  await install.prepare(request, 1);
  install.dispatch(request);
  await settle();
  assert.equal(request.messages[0], first, 'the leading message is the same object it was prepared with');
  assert.equal(install.calls.length, 1);
  const attempts = install.doc(1).links[0].attempts;
  assert.deepEqual(attempts.map(entry => entry.attempt), [1]);
  assert.equal(typeof attempts[0].refused.at, 'number');
  assert.equal(attempts[0].dispatched, undefined, 'a refused request enters no provider');
});

test('the hand-off is per installation, so a shared leading object carries no fact across harnesses', async () => {
  const left = syntheticInstall({ conversationId: 1 });
  const right = syntheticInstall({ conversationId: 2 });
  const request = requestOf(leading());
  // One leading object, two installations and two harnesses: the pathological sharing this design must not turn into a
  // cross-worker fact.
  await left.prepare(request, 1, { taskId: 'generation-left' });
  await right.prepare(request, 1, { taskId: 'generation-right' });
  right.dispatch(request);
  await settle();
  assert.equal(right.doc(2).links.length, 1);
  assert.equal(right.doc(2).links[0].attempts.length, 1, 'the installation that forwarded the request names its own');
  assert.equal(right.doc(2).links[0].taskId, 'generation-right');
  assert.equal(left.doc(1).links[0].attempts, undefined, 'nothing from the other installation landed here');
  assert.equal(left.doc(1).links[0].taskId, 'generation-left');
  // The left installation's own preparation is still live; a second preparation on the same object is ambiguous, so the
  // left hand-off fails closed rather than naming either attempt.
  await left.prepare(request, 2, { taskId: 'generation-left' });
  left.dispatch(request);
  await settle();
  assert.equal(left.doc(1).links[0].attempts, undefined);
  // The right installation is unaffected: its own next attempt still names its own attempt on the link it already has.
  await right.prepare(request, 2, { taskId: 'generation-right' });
  right.dispatch(request);
  await settle();
  assert.equal(right.doc(2).links.length, 1, 'one generation, one link');
  assert.deepEqual(right.doc(2).links[0].attempts.map(entry => entry.attempt), [1, 2]);
});

test('a link is pinned to the attempt it was prepared with, not to a rewritten agent document', { timeout: 60_000 }, async t => {
  const pod = await createPod(t);
  // The model is rewritten under the request, after the attempt's own checkpoint pinned it.
  pod.drift = ref('edge');
  const current = await turn(pod, 'TURN-001 ask the fixture');
  assert.equal(current.requests.length, 1);
  assert.equal(current.requests[0].model, 'wide', 'the attempt was dispatched with the model it was prepared under');
  const doc = await evidence(pod, current.conversationId);
  assert.equal(doc.links.length, 1);
  assert.equal(doc.links[0].model.modelId, 'wide', 'the pin names the attempt, not the rewritten live agent document');
  assert.equal(doc.links[0].model.contextWindow, 500_000);
  // The budget follows the same pinned reference: the live document now names `edge` (a 480k output ceiling), which would
  // reserve a different number if the budget were read from it.
  assert.equal(doc.links[0].budget.window, 500_000);
  assert.equal(doc.links[0].budget.reserve, 16_384, 'the budget follows the prepared pin, not the rewritten document');
  assert.equal(doc.links[0].status, PROMPT_EVIDENCE_STATUS.prepared);
  // The drift really happened during the request, so this is not a test of an unchanged document.
  const live = await pod.harness.snapshot(AgentDoc, current.conversationId, context);
  assert.equal(live.model.modelId, 'edge');
});

test('the evidence write never changes the request it observed', { timeout: 60_000 }, async t => {
  const pod = await createPod(t);
  const current = await turn(pod, 'TURN-001 ask the fixture');
  const view = await (await pod.harness.conversation(current.conversationId, context)).context(context);
  assert.deepEqual(current.requests[0].messages, view.messages.slice(0, -1), 'still exactly Pi\'s own request');
  // The record is a document of its own: the conversation's pinned agent document is what the turn service wrote.
  const agentDoc = await pod.harness.snapshot(AgentDoc, current.conversationId, context);
  assert.equal(agentDoc.model.modelId, 'wide');
  assert.match(agentDoc.instructions, /Fixture instructions for the prompt evidence/);
  assert.equal((await pod.harness.snapshot(LiveDoc, current.conversationId, context)).run, undefined, 'the run settled');
});

// ---------------------------------------------------------------------------------------------------------------
// A real Task execution: the pod's own Task module, real ledger, real harness, scripted model.
// ---------------------------------------------------------------------------------------------------------------

async function until(check, label) {
  const deadline = Date.now() + 15_000;
  do {
    const result = await check();
    if (result) return result;
    await sleep(10);
  } while (Date.now() < deadline);
  assert.fail(`Timed out waiting for ${label}`);
}

test('a real Task execution records its own composition', { timeout: 120_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-prompt-evidence-task-'));
  const db = new DatabaseSync(join(dir, 'tasks.sqlite'));
  const store = openTaskStore(db);
  const requests = [];
  const answer = ({ messages }) => {
    const issued = messages.filter(message => message.role === 'assistant')
      .flatMap(message => message.content ?? []).filter(block => block.type === 'toolCall').map(block => block.name);
    if (issued.includes('finish')) return fauxAssistantMessage('Task finished.');
    return fauxAssistantMessage(fauxToolCall('finish', { summary: 'Done.' }), { stopReason: 'toolUse' });
  };
  const faux = fauxProvider({ provider: 'manolo-fixture', models: [{ id: 'fixture', name: 'fixture', reasoning: false, input: ['text'] }] });
  const provider = { ...faux.provider };
  for (const method of ['stream', 'streamSimple']) {
    provider[method] = (model, request, options) => {
      requests.push({ model: model.id, messages: request.messages });
      faux.appendResponses([answer]);
      return faux.provider[method](model, request, options);
    };
  }
  const models = createModels();
  models.setProvider(provider);
  const model = { provider: 'manolo-fixture', modelId: 'fixture' };
  const registry = createRegistry();
  const tasks = installTasks(registry, {
    store, cfg: { agentId: agent }, model, models, Turns, redact: value => value, now: () => Date.now(),
    scopeOfTurn: () => ({ owner: 'owner', scope: 'scope' }), scopeOfOwner: owner => ({ owner, scope: 'scope' }),
  });
  const promptEvidence = installPromptEvidence(registry);
  const harness = await Harness.open(await openNodeSqliteStorage(join(dir, 'pi.sqlite')), {
    registry, models, settings: () => ({ extensions: registry.snapshot().installed() }),
  }, context);
  t.after(async () => {
    await harness.close(context).catch(() => {});
    try { db.close(); } catch { /* already closed by the test above */ }
    await rm(dir, { recursive: true, force: true });
  });
  tasks.attach(harness);
  promptEvidence.attach(harness);
  harness.resume();
  const task = store.create({
    owner: 'owner', agent, scope: 'scope', originTurnId: 'turn', title: 'Evidence task',
    input: 'Finish the fixture work.', finishRequired: true, key: 'evidence-task', now: Date.now(),
  });
  const claimed = store.claim(Date.now());
  assert.equal(claimed.id, task.id);
  assert.equal((await tasks.dispatch(claimed)).outcome, 'admitted');
  await until(() => store.get('scope', task.id).status === 'done', 'the Task finished');
  assert.ok(requests.length >= 2, 'the Task request and the round after its finish call');
  // A Task execution's session is its own Pi conversation, so the evidence is that conversation's document.
  const conversationId = Number(store.db.prepare('SELECT task_session_id FROM task_ledger WHERE id=?').get(task.id).task_session_id);
  const doc = await harness.snapshot(PromptEvidence, conversationId, context);
  assert.equal(doc.records.length, 1);
  assert.ok(doc.links.length >= 1);
  assert.equal(doc.records[0].id, fingerprintOf(requests[0]).id, 'the record is the composition the Task child was sent');
  assert.equal(doc.records[0].tools.sha256, fingerprintOf(requests[0]).tools.sha256);
  assert.equal(doc.records[0].tools.count, fingerprintOf(requests[0]).tools.count);
  assert.ok(doc.records[0].tools.count > 0, 'the Task tool manifest is covered by the digest');
  assert.equal(doc.links[0].status, PROMPT_EVIDENCE_STATUS.prepared);
  // The Task rules and the ledger's own identity are in the composition, and no Task text or path reached the record.
  assert.ok(getCurrentSystemPrompt(requests[0].messages).includes(TASK_CHILD_RULES),
    'the Task child rules are the composition the evidence hashed');
  const stored = JSON.stringify(doc);
  for (const secret of ['Finish the fixture work.', dir, TASK_CHILD_RULES.slice(0, 40), 'finish']) {
    assert.equal(stored.includes(secret), false, `${secret} must not be stored`);
  }
});
