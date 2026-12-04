import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { estimateMessageTokens } from '@earendil-works/pi-ai/utils/estimate';
import { AgentDoc, Harness, LiveDoc, UserEntry, configure, createRegistry, defineExtension, defineTool } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { key } from '../src/relay-config.mjs';
import { conversationContextBudget, planContextCut, readConversationContextConfig, settledRunStarts } from '../src/conversation-context.mjs';
import { ConversationContext, installConversationContext } from '../src/conversation-context-extension.mjs';
import { Sessions, turnService } from '../src/worker.mjs';

// One whole pod: real Pi Durable on a real SQLite file, the real turn service, and real tools - only the model is
// scripted. The script records the exact messages each provider request carried, so every assertion below is about what
// the model was actually sent, not about which hook ran.
//
// The marks are the product's fractions of the usable input (0.50/0.10) applied to a real 500k-window model. To keep
// the fixture small they are moved by configuration to the same policy at a 1k-token scale, except for the case that
// runs the shipped defaults end to end (a 500k model whose output ceiling leaves 1k of input).

const agent = 'agent';
const session = key('web-session', 'owner', agent);
const instructions = 'Fixture instructions for the conversation.';

// The shipped policy at a 1k-token scale: 0.002 of 483_616 usable is 967, 0.0008 is 386.
const SCALED = Object.freeze({ ...readConversationContextConfig({}), high: 0.002, low: 0.0008 });

const MODELS = {
  wide: { contextWindow: 500_000, maxTokens: 16_384 },
  wider: { contextWindow: 600_000, maxTokens: 16_384 },
  narrow: { contextWindow: 200_000, maxTokens: 16_384 },
  // A 500k window with a 480k answer ceiling: 20k of usable input, so a run can overflow it with two tool rounds.
  edge: { contextWindow: 500_000, maxTokens: 480_000 },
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

const sizeOf = messages => messages.reduce((sum, message) => sum + estimateMessageTokens(message), 0);

// The tools in force after replaying the system messages' declarations, as Pi computes them for a request.
function toolNames(messages) {
  const names = new Set();
  for (const message of messages) {
    if (message.role !== 'system') continue;
    for (const tool of message.toolsAdded ?? []) names.add(tool.name);
    for (const tool of message.toolsRemoved ?? []) names.delete(tool.name);
  }
  return [...names].sort();
}

// The request is exactly Pi's committed active context, minus the answer that request produced: the cut is part of the
// context Pi derives, not a substitute for one request.
function assertNativeRequest(view, recorded) {
  assert.deepEqual(recorded, view.messages.slice(0, -1), 'the provider was sent Pi\'s own active context');
}

// The turns the owner still has: every consumer input entry, in order, whatever the model was sent.
async function admittedTurns(pod, conversationId) {
  return (await entriesOf(pod, conversationId)).filter(entry => entry.kind === 'pi.user')
    .map(entry => /TURN-\d{3}/.exec(JSON.stringify(entry.model ?? []))?.[0]).filter(Boolean);
}

// The cuts this policy committed, in order. One entry per cut: an evicted run is never re-decided, so the count only
// grows when the conversation genuinely crosses the marks again.
const cutMarkers = async (pod, conversationId) =>
  (await entriesOf(pod, conversationId)).filter(entry => entry.data?.cut === true);

// The markers a request still carries, which is what the model actually sees of that history sent.
const sentMarkers = request => markers(request.messages);

// A model that answers, and calls `echo`/`hold` once when the newest turn asks it to.
function defaultAnswer({ messages }) {
  const last = messages.findLast(message => message.role === 'user');
  const text = last ? textOf(last) : '';
  const issued = messages.filter(message => message.role === 'assistant')
    .flatMap(message => message.content ?? []).filter(block => block.type === 'toolCall').map(block => block.name);
  if (/fixture:echo/.test(text) && !issued.includes('echo')) return fauxAssistantMessage(fauxToolCall('echo', {}), { stopReason: 'toolUse' });
  if (/fixture:hold/.test(text) && !issued.includes('hold')) return fauxAssistantMessage(fauxToolCall('hold', {}), { stopReason: 'toolUse' });
  return fauxAssistantMessage('Fixture answer.');
}

async function createPod(t, { config = SCALED } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-context-cut-'));
  const path = join(dir, 'pi.sqlite');
  const registry = createRegistry();
  const pod = {
    dir, path, registry, requests: [], answer: defaultAnswer, tool: { output: 'echoed', calls: 0 },
    aim: 'wide', blueprint: 'Fixture blueprint instructions.', profiles: new Map(), harness: undefined, turns: undefined,
  };
  pod.hold = { entered: Promise.withResolvers(), released: Promise.withResolvers() };
  registry.install(defineExtension({
    name: 'context-cut-fixture',
    tools: [
      defineTool({
        name: 'echo', callers: ['model'], replay: 'unsafe', description: 'Return the fixture text',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        execute: async () => {
          pod.tool.calls += 1;
          return { output: [{ type: 'text', text: pod.tool.output }] };
        },
      }),
      defineTool({
        name: 'hold', callers: ['model'], replay: 'unsafe', description: 'Hold the tool round until the test releases it',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        execute: async () => {
          pod.hold.entered.resolve();
          await pod.hold.released.promise;
          return { output: [{ type: 'text', text: 'released' }] };
        },
      }),
    ],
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
  pod.models.setProvider(provider);
  pod.model = ref('wide');
  for (const id of Object.keys(MODELS)) pod.profiles.set(id, { model: ref(id) });
  const contextPrune = installConversationContext(registry, { config });
  pod.contextPrune = contextPrune;
  pod.budget = modelId => conversationContextBudget(pod.models.getModel('manolo-fixture', modelId), config);
  pod.open = async () => {
    pod.storage = await openNodeSqliteStorage(path);
    pod.harness = await Harness.open(pod.storage, {
      // The Harness sees the pod's models through the cut's adapter, exactly as the worker passes it.
      registry, models: pod.contextPrune.wrapModels(pod.models),
      // The worker's own settings: no cache retention, one follow-up at a time, a short backoff so a retry would show.
      settings: () => ({
        extensions: registry.snapshot().installed(),
        followUpMode: 'one-at-a-time',
        afterFailedRun: 'continue',
        stream: { timeoutMs: 60_000, cacheRetention: 'none' },
        retry: { enabled: true, maxRetries: 3, baseDelayMs: 20, maxAgentDelayMs: 80 },
      }),
    }, context);
    // Attached before `resume()`, as the worker does: the cut commits through the session, so the harness exists first
    // and no run may reach a request before the attach.
    pod.contextPrune.attach(pod.harness, pod.storage);
    pod.harness.resume();
    pod.turns = turnService(pod.harness, pod.model, undefined, instructions, text => text, undefined,
      defineExtension({ name: 'manolo-work-sessions' }), defineExtension({ name: 'manolo-task-orchestrator' }), () => '',
      async () => ({ selection: { model: ref(pod.aim), instructions: pod.blueprint }, profiles: pod.profiles }),
      pod.models, undefined, undefined, contextPrune);
    return pod;
  };
  t.after(async () => {
    pod.hold.released.resolve();
    if (pod.harness) await pod.harness.close(context).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });
  return pod.open();
}

const conversationOf = async pod => (await pod.harness.snapshot(Sessions, session, context))?.conversationId;
const rendered = async (pod, conversationId) => (await pod.harness.conversation(conversationId, context)).context(context);
const idle = async (pod, conversationId) => (await pod.harness.conversation(conversationId, context)).waitForIdle(context);

// Admit-then-settle: wait until the run has reached the provider at least once, then until the conversation is idle.
// `waitForIdle` alone can return before the run even starts.
async function settle(pod, conversationId, seen) {
  for (let waited = 0; waited < 500 && pod.requests.length === seen; waited += 1) await sleep(10);
  await idle(pod, conversationId);
}

let counter = 0;
// Admit one Conversation turn and wait for its run to finish; returns the turn's own ID, its conversation, and the
// request the provider received.
async function turn(pod, text, fields = {}) {
  counter += 1;
  const id = `turn-${String(counter).padStart(3, '0')}`;
  const seen = pod.requests.length;
  await pod.turns.put(id, { sessionId: session, text, ...fields });
  const conversationId = await conversationOf(pod);
  await settle(pod, conversationId, seen);
  const requests = pod.requests.slice(seen);
  assert.equal(requests.length, 1, `one model request per settled turn (${id})`);
  return { id, conversationId, request: requests[0], view: await rendered(pod, conversationId) };
}

const entriesOf = async (pod, conversationId) => (await pod.harness.conversation(conversationId, context))
  .entries({ order: 'ascending' }, 500, undefined, context).then(page => page.items);

const summarised = async (pod, conversationId) => (await entriesOf(pod, conversationId))
  .some(entry => entry.kind === 'pi.compaction' || entry.kind === 'pi.reset');

// ---------------------------------------------------------------------------------------------------------------
// Crossing, hysteresis, and what the model is actually sent.
// ---------------------------------------------------------------------------------------------------------------

test('below the mark the request is exactly Pi\'s context; over it the oldest turns go and the fixed prefix stays', { timeout: 120_000 }, async t => {
  const pod = await createPod(t);
  const budget = pod.budget('wide');
  assert.deepEqual({ usable: budget.usable, high: budget.high, low: budget.low }, { usable: 483_616, high: 967, low: 386 });

  let crossing;
  let below;
  for (let n = 1; n <= 40 && crossing === undefined; n += 1) {
    const current = await turn(pod, filler(n));
    const recorded = markers(current.request.messages);
    if (recorded.length < n) { crossing = { ...current, recorded, n }; break; }
    below = { ...current, recorded, n };
    // Under the mark: the provider gets Pi's rendered context, byte for byte, with only the answer appended after it.
    assert.deepEqual(current.request.messages, current.view.messages.slice(0, -1), `turn ${n} was sent as Pi rendered it`);
    assert.equal(current.request.options.cacheRetention, 'none', 'the worker asks for no cache retention, so no cache read is claimed');
  }
  assert.ok(below && below.n >= 2, 'at least two turns fit under the mark');
  assert.ok(crossing, 'a turn crossed the high-water mark');

  const kept = crossing.recorded;
  assert.ok(kept.length >= 1 && kept.length < crossing.n, `older turns were evicted (${kept.join(',')})`);
  assert.ok(sizeOf(crossing.request.messages) <= budget.low, 'the cut reached the low-water mark');
  // The oldest complete runs went, and what is left is the newest contiguous suffix of them.
  assert.deepEqual(kept, Array.from({ length: kept.length }, (_, index) => marker(crossing.n - kept.length + 1 + index)));
  // The provider was sent exactly the committed active context, and that context is a suffix of the transcript: no
  // rewriting, no reordering, the fixed prompt and the tool declarations still leading it.
  assertNativeRequest(crossing.view, crossing.request.messages);
  assert.deepEqual((await admittedTurns(pod, crossing.conversationId)).length, crossing.n, 'every turn the owner wrote is still admitted');
  const systemText = crossing.request.messages.filter(message => message.role === 'system').map(message => JSON.stringify(message)).join('');
  assert.match(systemText, /Fixture instructions for the conversation/);
  // The tool definitions are the ones Pi rendered before the cut, by name and by declaration.
  assert.deepEqual(toolNames(crossing.request.messages), toolNames(below.request.messages));
  assert.deepEqual(toolNames(crossing.request.messages), ['echo', 'hold']);
  // The one durable cut this turn caused: a real Pi prompt entry whose `head` is the first entry of the oldest retained
  // run, and which carries the system messages the evicted runs contributed.
  const cuts = await cutMarkers(pod, crossing.conversationId);
  assert.equal(cuts.length, 1, 'one cut, one marker');
  assert.equal(cuts[0].kind, 'pi.system', 'the marker is a Pi prompt entry, so the prompt planner keeps patching minimally');
  const headEntry = (await entriesOf(pod, crossing.conversationId)).find(entry => entry.id === cuts[0].head);
  assert.equal(headEntry?.kind, 'pi.user', 'the head starts a run');
  assert.equal(/TURN-\d{3}/.exec(JSON.stringify(headEntry.model))[0], kept[0], 'the head is the first retained run');
  assert.match(JSON.stringify(cuts[0].model), /Fixture instructions for the conversation/, 'the fixed prompt is carried');
  // The planner agrees with what was committed: the same marks, the same cut, and the same retained tail.
  const plan = planContextCut({ view: crossing.view, budget,
    runStarts: await pod.contextPrune.completedRuns(crossing.conversationId, context) });
  assert.equal(plan.kind, 'fit', 'the committed context is already under the high mark');
  assert.equal(plan.head, undefined);
  // Reporting follows the same policy and the same model.
  const settings = await pod.turns.settings(session);
  assert.deepEqual({ window: settings.context.window, high: settings.context.high, low: settings.context.low }, { window: 500_000, high: 967, low: 386 });
  assert.ok(settings.context.request <= settings.context.low, 'the reported request is under the low mark');
  // `tokens` is the committed *active* context, which now carries the cut: reporting the pruned history's usage while
  // the durable context stayed inflated is exactly the inconsistency this must not have.
  assert.ok(settings.context.tokens <= budget.low + 1, `reported ${settings.context.tokens}`);
  assert.equal(typeof settings.context.request, 'number');
  // The durable active context is the cut one; every evicted turn is still in the transcript the owner can read, which is
  // a different store and a different question.
  const committed = (await rendered(pod, crossing.conversationId)).messages;
  assert.deepEqual(markers(committed), kept, 'the active context is the retained suffix');
  const transcript = await entriesOf(pod, crossing.conversationId);
  for (let index = 1; index < crossing.n; index += 1) {
    assert.ok(JSON.stringify(transcript).includes(marker(index)), `${marker(index)} is still in the transcript`);
  }
  assert.equal(crossing.request.options.cacheRetention, 'none');
  // The newest durable usage describes the request that was actually sent (the cut one), which is what the ledger
  // records; the committed context above is a different, larger number on purpose.
  const entries = await entriesOf(pod, crossing.conversationId);
  const lastAssistant = entries.filter(entry => entry.kind === 'pi.assistant').at(-1)?.model?.[0];
  assert.ok(lastAssistant?.usage, 'the provider reported usage for the cut request');
  // The usage the ledger keeps is the one the provider billed for the pruned request - smaller than the committed
  // context the owner can still read, which is the honest split: history intact, request cut.
  assert.ok(lastAssistant.usage.input < sizeOf(below.view.messages), 'the recorded usage is the cut request, not the full history');
  // The owner's turn lookup still answers in full for a turn the model was not sent again.
  const evicted = await pod.turns.get(below.id);
  assert.equal(evicted.status, 'done');
  assert.match(evicted.text, /Fixture answer/);
  // The conversation opted in, and Pi's summarizing compaction is off for it - the only agent-document change.
  assert.deepEqual((await pod.harness.snapshot(AgentDoc, crossing.conversationId, context)).compaction, { enabled: false });
  assert.equal((await pod.harness.snapshot(ConversationContext, crossing.conversationId, context)).cut, true);
  assert.equal(await summarised(pod, crossing.conversationId), false, 'no summary, reset, or compaction entry was written');
});

test('a cut is idempotent across a restart and never puts an evicted turn back', { timeout: 120_000 }, async t => {
  const pod = await createPod(t);
  const admitted = [];
  let crossing;
  for (let n = 1; n <= 40 && crossing === undefined; n += 1) {
    const current = await turn(pod, filler(n));
    admitted.push(current.id);
    const recorded = markers(current.request.messages);
    if (recorded.length < n) crossing = { ...current, recorded, n };
  }
  assert.ok(crossing, 'a turn crossed the high-water mark');

  const cutsBefore = (await cutMarkers(pod, crossing.conversationId)).map(entry => entry.id);
  const evicted = [];
  for (let index = 1; index <= crossing.n; index += 1) if (!crossing.recorded.includes(marker(index))) evicted.push(marker(index));
  assert.ok(evicted.length > 0, 'the first cut really evicted turns');

  // A new host on the same file. The cut is a committed `head`, so the restarted host derives the same active context and
  // must not decide the same cut again: an evicted turn stays out, and no second marker is written for it.
  await pod.harness.close(context);
  pod.harness = undefined;
  await pod.open();
  const next = await turn(pod, filler(crossing.n + 1));
  const after = markers(next.request.messages);
  assert.equal(after.at(-1), marker(crossing.n + 1), 'the newest turn is in the request');
  for (const name of evicted) assert.ok(!after.includes(name), `${name} was evicted before the restart and stays out`);
  assertNativeRequest(next.view, next.request.messages);
  const cutsAfter = (await cutMarkers(pod, crossing.conversationId)).map(entry => entry.id);
  assert.deepEqual(cutsAfter, cutsBefore, 'a restart does not cut again: the committed head already applies');
  // The request grew from the retained tail (the cut context plus the new turn), never back towards the full history.
  assert.ok(sizeOf(next.request.messages) > sizeOf(crossing.request.messages), 'the retained context grows, it does not reset');
  assert.ok(sizeOf(next.request.messages) < sizeOf(crossing.view.messages) + 400, 'nothing evicted came back');
  assert.equal(await summarised(pod, crossing.conversationId), false);
  // The owner's own turn lookup still answers in full for a turn the model was never sent again.
  const old = await pod.turns.get(admitted[0]);
  assert.equal(old.status, 'done');
  assert.match(old.text, /Fixture answer/);
});

test('after a cut the retained context grows again turn by turn, and needs no second cut', { timeout: 120_000 }, async t => {
  const pod = await createPod(t);
  const budget = pod.budget('wide');
  let conversationId;
  let crossing;
  for (let n = 1; n <= 40 && crossing === undefined; n += 1) {
    const current = await turn(pod, filler(n));
    conversationId = current.conversationId;
    if (markers(current.request.messages).length < n) crossing = { n };
  }
  assert.ok(crossing, 'a turn crossed the high-water mark');
  const cuts = (await cutMarkers(pod, conversationId)).length;
  assert.ok(cuts >= 1);
  // Two further turns are admitted under the marks: each request carries the retained turn before it, so each is larger
  // than the last (the context grows again instead of being re-cut), and neither commits a cut.
  const sizes = [sizeOf(pod.requests.at(-1).messages)];
  const retained = markers(pod.requests.at(-1).messages);
  const evicted = Array.from({ length: crossing.n }, (_, index) => marker(index + 1)).filter(name => !retained.includes(name));
  assert.ok(evicted.length > 0, 'the cut evicted at least one turn');
  for (let n = crossing.n + 1; n <= crossing.n + 2; n += 1) {
    const current = await turn(pod, filler(n));
    sizes.push(sizeOf(current.request.messages));
    assert.ok(sizes.at(-1) > sizes.at(-2), `turn ${n} carries the turn before it (${sizes.join(',')})`);
    assert.ok(sizes.at(-1) < budget.high, 'and stays under the high mark');
    assert.equal((await cutMarkers(pod, conversationId)).length, cuts, 'so nothing is cut again');
    assertNativeRequest(current.view, current.request.messages);
    // The evicted turns never reappear, and the fixed prompt still leads the request.
    for (const name of evicted) assert.ok(!markers(current.request.messages).includes(name), `${name} stays out`);
    assert.equal(current.request.messages[0].role, 'system');
  }
});

test('a retried attempt of the cut request writes no second marker', { timeout: 120_000 }, async t => {
  const pod = await createPod(t);
  const budget = pod.budget('wide');
  // The provider fails the first *cut* request once (the first request that no longer carries every admitted turn), with
  // an error Pi retries.
  const answer = pod.answer;
  let failed = false;
  let admitted = 0;
  pod.answer = (input, options, model) => {
    if (!failed && markers(input.messages).length < admitted) {
      failed = true;
      return fauxAssistantMessage('', { stopReason: 'error', errorMessage: '429 Too Many Requests: the model is at capacity' });
    }
    return answer(input, options, model);
  };
  let conversationId;
  let retried;
  for (let n = 1; n <= 40 && retried === undefined; n += 1) {
    const seen = pod.requests.length;
    admitted = n;
    await pod.turns.put(`turn-retry-${n}`, { sessionId: session, text: filler(n) });
    conversationId = await conversationOf(pod);
    for (let waited = 0; waited < 500 && pod.requests.length === seen; waited += 1) await sleep(10);
    await idle(pod, conversationId);
    const requests = pod.requests.slice(seen);
    if (requests.length > 1) retried = { requests, n };
  }
  assert.ok(retried, 'the crossing attempt was retried');
  assert.equal(retried.requests.length, 2, 'one retry, no more');
  const [first, second] = retried.requests;
  // The attempt that failed was already cut, and the retry sends the same retained runs: one cut, decided once.
  assert.ok(markers(first.messages).length < retried.n, 'the failing attempt was already cut');
  assert.deepEqual(markers(second.messages), markers(first.messages), 'the retry sent the same retained runs');
  assert.deepEqual(toolNames(second.messages), toolNames(first.messages), 'and the same tool declarations');
  assert.ok(sizeOf(second.messages) <= sizeOf(first.messages), 'the retry is not larger than the attempt it replaces');
  assert.equal((await cutMarkers(pod, conversationId)).length, 1, 'one marker for the cut, however many attempts it took');
  assertNativeRequest(await rendered(pod, conversationId), second.messages);
});

test('a Blueprint change after a cut writes exactly one prompt patch, and the request is stable after it', { timeout: 120_000 }, async t => {
  const pod = await createPod(t);
  let conversationId;
  let crossing;
  for (let n = 1; n <= 40 && crossing === undefined; n += 1) {
    const current = await turn(pod, filler(n));
    conversationId = current.conversationId;
    if (markers(current.request.messages).length < n) crossing = { n };
  }
  assert.ok(crossing, 'a turn crossed the high-water mark');
  const cuts = (await cutMarkers(pod, conversationId)).length;
  // Pi writes one complete baseline after the cut, and every request after it takes the minimal-patch path: the marker is
  // a real `pi.system` entry, so nothing else is rewritten request after request.
  const settled = await turn(pod, filler(crossing.n + 1));
  assertNativeRequest(settled.view, settled.request.messages);
  const systemsAfterCut = (await entriesOf(pod, conversationId)).filter(entry => entry.kind === 'pi.system'
    && entry.data?.cut !== true).length;

  // The Conversation's Blueprint changes: Pi's own prompt planner must add one patch and nothing else.
  pod.blueprint = 'other Fixture blueprint instructions.';
  const before = (await entriesOf(pod, conversationId)).length;
  const changed = (await turn(pod, filler(crossing.n + 2))).request.messages;
  assert.match(JSON.stringify(changed), /other Fixture blueprint instructions/);
  const entries = await entriesOf(pod, conversationId);
  const patches = entries.slice(before).filter(entry => entry.kind === 'pi.system');
  assert.equal(patches.length, 1, 'one prompt entry for the change');
  assert.equal((entries.filter(entry => entry.kind === 'pi.system' && entry.data?.cut !== true).length), systemsAfterCut + 1);
  assert.equal((await cutMarkers(pod, conversationId)).length, cuts, 'no new cut for a prompt change');
  // The next turn sends the same prompt state: no baseline is rewritten again.
  const next = await turn(pod, filler(crossing.n + 3));
  const after = (await entriesOf(pod, conversationId)).filter(entry => entry.kind === 'pi.system' && entry.data?.cut !== true).length;
  assert.equal(after, systemsAfterCut + 1, 'no prompt entry for a request that changed nothing');
  assertNativeRequest(next.view, next.request.messages);
  assert.deepEqual(toolNames(next.request.messages), toolNames(changed));
});

// ---------------------------------------------------------------------------------------------------------------
// The run in flight: tool calls, results, and steers.
// ---------------------------------------------------------------------------------------------------------------

test('the whole current run survives a cut, including its tool round and a steered message', { timeout: 120_000 }, async t => {
  const pod = await createPod(t);
  let conversationId;
  for (let n = 1; n <= 12; n += 1) conversationId = (await turn(pod, filler(n))).conversationId;

  // A turn that holds its tool round open, so a Task status update can be steered into the run.
  const seen = pod.requests.length;
  await pod.turns.put('turn-hold', { sessionId: session, text: `${marker(90)} fixture:hold`, workSessions: true });
  await pod.hold.entered.promise;
  await pod.turns.taskUpdate({
    sessionId: session, conversationId, eventId: 'manolo.task-update:ledger:cut',
    outcome: { taskId: 'a'.repeat(32), status: 'done', title: 'Ledger', summary: 'The ledger task finished.' },
  });
  pod.hold.released.resolve();
  for (let waited = 0; waited < 500 && pod.requests.length < seen + 2; waited += 1) await sleep(10);
  await idle(pod, conversationId);

  const requests = pod.requests.slice(seen);
  assert.equal(requests.length, 2, 'the run requested the model once per round');
  const second = requests[1].messages;
  const texts = JSON.stringify(second);
  // The run's own first message, its tool call and result, and the steer are all still there...
  assert.deepEqual(markers(second), [marker(90)], 'the history before the run is gone; the run itself is whole');
  assert.match(texts, /The ledger task finished/, 'the steered update is kept');
  assert.match(texts, /"toolCall"/);
  assert.match(texts, /"toolResult"/);
  // ...and no tool result is left without its call.
  const calls = new Set(second.filter(message => message.role === 'assistant')
    .flatMap(message => message.content ?? []).filter(block => block.type === 'toolCall').map(block => block.id));
  for (const message of second) if (message.role === 'toolResult') assert.ok(calls.has(message.toolCallId));
  // The cut is a run boundary: its head is the run's own first entry, never the steered message placed inside it.
  const cuts = await cutMarkers(pod, conversationId);
  assert.ok(cuts.length >= 1);
  const runStart = (await entriesOf(pod, conversationId)).find(entry => JSON.stringify(entry.model ?? []).includes(marker(90)));
  for (const cut of cuts) assert.ok(cut.head <= runStart.id, `cut head ${cut.head} is at or before the run start ${runStart.id}`);
  assert.deepEqual(markers(requests[1].messages), [marker(90)], 'the run is whole, the history before it is not sent');
});

// ---------------------------------------------------------------------------------------------------------------
// The marks of the model actually chosen.
// ---------------------------------------------------------------------------------------------------------------

test('a smaller model stops pruning, and the cut already committed stays applied', { timeout: 120_000 }, async t => {
  const pod = await createPod(t);
  let conversationId;
  for (let n = 1; n <= 12; n += 1) conversationId = (await turn(pod, filler(n))).conversationId;
  const wide = pod.budget('wide');
  // What the wide model evicted, and the one marker that did it.
  const retained = markers(pod.requests.at(-1).messages);
  const evicted = Array.from({ length: 12 }, (_, index) => marker(index + 1)).filter(name => !retained.includes(name));
  assert.ok(evicted.length > 0, 'the wide model already cut');
  const cutsBefore = (await cutMarkers(pod, conversationId)).map(entry => entry.id);
  assert.ok(cutsBefore.length >= 1);

  // The owner switches to a 200k model: the cut does not apply, so the admission unmarks the conversation and hands
  // `pi.agent` back to Pi's own default - exactly what a smaller window had before this policy existed. The `head` it
  // already committed is part of the conversation's history, so the active context stays cut: an evicted turn does not
  // come back just because the policy stopped applying.
  await pod.turns.setProfile(session, 'narrow');
  pod.aim = 'narrow';
  const narrow = await turn(pod, filler(13));
  for (const name of evicted) assert.ok(!markers(narrow.request.messages).includes(name), `${name} stays evicted`);
  assert.equal(markers(narrow.request.messages).at(-1), marker(13), 'the new turn is sent');
  assert.ok(sizeOf(narrow.request.messages) > wide.low, 'the request is above the old low mark: nothing was pruned for it');
  assert.deepEqual((await cutMarkers(pod, conversationId)).map(entry => entry.id), cutsBefore, 'no cut for the smaller model');
  assertNativeRequest(narrow.view, narrow.request.messages);
  assert.equal((await pod.harness.snapshot(AgentDoc, conversationId, context)).compaction, undefined);
  assert.equal((await pod.harness.snapshot(ConversationContext, conversationId, context))?.cut, undefined);
  const narrowSettings = await pod.turns.settings(session);
  assert.equal(narrowSettings.context.window, 200_000);
  assert.equal(narrowSettings.context.high, undefined);
  assert.equal(narrowSettings.context.cut, undefined);
  assert.equal(await summarised(pod, conversationId), false, 'a smaller window is never fitted by summarising');

  // A model inside the range again, smaller than the first: its own usable input sets its own marks.
  await pod.turns.setProfile(session, 'wider');
  pod.aim = 'wider';
  const wider = pod.budget('wider');
  assert.ok(wider.high > wide.high);
  const back = await turn(pod, filler(14));
  const settings = await pod.turns.settings(session);
  assert.deepEqual({ window: settings.context.window, high: settings.context.high, low: settings.context.low },
    { window: 600_000, high: wider.high, low: wider.low });
  assert.ok(markers(back.request.messages).length < 14, 'the conversation cuts again under its own marks');
  assert.equal((await pod.harness.snapshot(AgentDoc, conversationId, context)).compaction.enabled, false);
  // The turns the wide model evicted are still out under the wider model and its own marks: a config or model change
  // never resurrects one, and never re-decides a cut that is already committed.
  for (const name of evicted) assert.ok(!markers(back.request.messages).includes(name), `${name} is still out after the switch`);
  assertNativeRequest(back.view, back.request.messages);
});

test('a conversation the turn service never admitted is never marked or cut', { timeout: 120_000 }, async t => {
  const pod = await createPod(t);
  // A work-session child is created ownerless and admitted by its own owner, never by the Conversation turn service, so
  // this policy never sees it. A Task-owned conversation takes the same path (and copies `pi.agent` instead).
  const conversationId = await pod.harness.commit(async tx => {
    const { id } = await tx.createConversation({ ownership: { kind: 'ownerless' } });
    // What `src/work-sessions.mjs` does for its children: the model comes from its owner, not from this policy.
    await configure(tx, id, { model: ref('wide'), instructions });
    return id;
  }, context);
  const conversation = await pod.harness.conversation(conversationId, context);
  for (let n = 1; n <= 12; n += 1) {
    const seen = pod.requests.length;
    await pod.harness.commit(async tx => {
      await conversation.admit(tx, { type: 'input', content: filler(n), requestId: `child-${n}`, whenBusy: 'reject' });
    }, context);
    await settle(pod, conversationId, seen);
  }
  assert.equal(await pod.harness.snapshot(ConversationContext, conversationId, context), undefined, 'never marked');
  assert.equal((await pod.harness.snapshot(AgentDoc, conversationId, context))?.compaction, undefined, 'its agent document is untouched');
  assert.deepEqual(markers(pod.requests.at(-1).messages).length, 12, 'the whole history was sent, as before this policy');
});

// ---------------------------------------------------------------------------------------------------------------
// Protected content above the marks, and an honest overflow.
// ---------------------------------------------------------------------------------------------------------------

test('protected content above the high mark is sent whole, and is not an overflow', { timeout: 60_000 }, async t => {
  const pod = await createPod(t);
  const budget = pod.budget('wide');
  // One turn, larger than the high mark, with no eligible history: the run wins and the request goes as Pi rendered it.
  const current = await turn(pod, `${marker(1)} ${'b'.repeat(3900)}`);
  assert.ok(sizeOf(current.request.messages) > budget.high, 'the run alone is above the high mark');
  assert.deepEqual(current.request.messages, current.view.messages.slice(0, -1), 'nothing was cut');
  assert.deepEqual(markers(current.request.messages), [marker(1)]);
  assert.equal(await summarised(pod, current.conversationId), false);
});

test('an overflow even the maximal cut cannot clear is never sent: it fails explicitly, once', { timeout: 180_000 }, async t => {
  const pod = await createPod(t);
  // A 500k window with a 480k answer ceiling: 20_000 tokens of usable input, which two tool rounds overflow.
  pod.aim = 'edge';
  let conversationId;
  for (let n = 1; n <= 4; n += 1) conversationId = (await turn(pod, filler(n))).conversationId;
  const budget = pod.budget('edge');
  assert.equal(budget.usable, 20_000);
  // A provider that accepts any request it is given: only a request that is never made proves the host refused it.
  pod.answer = ({ messages }) => {
    const results = messages.filter(message => message.role === 'toolResult' && message.toolName === 'echo').length;
    return results < 2 ? fauxAssistantMessage(fauxToolCall('echo', {}), { stopReason: 'toolUse' }) : fauxAssistantMessage('Fixture answer.');
  };
  // Two results of the largest tool output Pi keeps: protected content above the whole usable input.
  pod.tool.output = 'c'.repeat(50_000);
  const cutsBefore = (await cutMarkers(pod, conversationId)).length;
  const seen = pod.requests.length;
  await pod.turns.put('turn-overflow', { sessionId: session, text: `${marker(80)} fixture:echo` });
  // The run ends without a request for its third round: the host refuses it before any provider sees it.
  for (let waited = 0; waited < 3000; waited += 1) {
    if ((await pod.turns.get('turn-overflow'))?.status === 'failed') break;
    await sleep(10);
  }
  await idle(pod, conversationId);

  const requests = pod.requests.slice(seen);
  assert.equal(requests.length, 2, 'the provider was asked only for the rounds that fit: the overflow request never reached it');
  for (const request of requests) {
    assert.ok(sizeOf(request.messages) <= budget.usable, 'every request the provider saw fits the usable input');
  }
  // The owner sees a failed turn - the explicit outcome - and the ledger still holds every entry.
  const status = await pod.turns.get('turn-overflow');
  assert.equal(status.status, 'failed');
  const entries = await entriesOf(pod, conversationId);
  assert.ok(entries.some(entry => JSON.stringify(entry.model ?? []).includes(marker(1))), 'the evicted turn is still in history');
  assert.equal(entries.some(entry => entry.kind === 'pi.compaction'), false, 'nothing was summarised');
  // The refusal is Pi's own context-overflow classification, with the sizes this pod decided on: the failed turn carries
  // the text, so an owner can read why instead of an unexplained failure.
  const failure = entries.filter(entry => entry.kind === 'pi.assistant').at(-1)?.model?.[0];
  assert.equal(failure?.stopReason, 'error');
  assert.match(failure?.errorMessage ?? '', /Context window exceeded: the request needs about \d+ tokens of input/);
  const mark = await pod.harness.snapshot(ConversationContext, conversationId, context);
  assert.equal(mark.cut, true);
  // The overflow is reported, not left for a failed turn to explain: the request that even the maximal cut could not fit
  // is a durable record beside the mark, with the size and the budget it missed.
  assert.ok(Number.isInteger(mark.overflow?.at), 'the request it could not clear is named by its head');
  assert.ok(mark.overflow.estimate > mark.overflow.usable);
  const settings = await pod.turns.settings(session);
  assert.equal(settings.context.overflow, true);
  // Nothing is retried after the refusal: the run is over, and silence is the proof (a retrying host would have asked
  // again within the fixture's 20ms backoff, which the idle turns below would have seen).
  for (let waited = 0; waited < 50; waited += 1) await sleep(20);
  assert.equal(pod.requests.length, seen + 2, 'an overflow is never retried');
  // The maximal cut was committed once, at the run's own first entry - everything before the run went, the run itself
  // stayed whole - and the rounds after it decided nothing new.
  const cuts = await cutMarkers(pod, conversationId);
  assert.equal(cuts.length, cutsBefore + 1, 'one maximal cut, no second one for the same run');
  const runEntry = entries.find(entry => JSON.stringify(entry.model ?? []).includes(marker(80)));
  assert.equal(cuts.at(-1).head, runEntry.id, 'the head is the run itself');
  assert.equal(cuts.at(-1).data.before > cuts.at(-1).data.estimate, true, 'the marker records the size it came from');
  // The run in flight is still whole in the transcript: its call and both results are there, refused request or not.
  assert.equal(JSON.stringify(entries).match(/"toolResult"/g)?.length, 2, 'both tool results are committed');
  assert.ok(!markers(requests.at(-1).messages).includes(marker(1)), 'the old turns were evicted from the request');
});

// ---------------------------------------------------------------------------------------------------------------
// The shipped defaults, end to end: a real 500k window with its own 16_384-token answer ceiling.
// ---------------------------------------------------------------------------------------------------------------

test('the shipped .50/.10 marks land a real 500k conversation under 10% of its usable input', { timeout: 240_000 }, async t => {
  const pod = await createPod(t, { config: readConversationContextConfig({}) });
  const budget = pod.budget('wide');
  // The product's own marks on the model this product actually serves: half the usable input is the trigger, a tenth is
  // where a cut lands.
  assert.deepEqual({ usable: budget.usable, high: budget.high, low: budget.low }, { usable: 483_616, high: 241_808, low: 48_361 });
  // Roughly 37_000 tokens per turn, so the crossing is the real one a 500k conversation reaches, not a contrived ceiling.
  const long = n => `${marker(n)} ${'a'.repeat(130_000)}`;
  let crossing;
  let below;
  for (let n = 1; n <= 9 && crossing === undefined; n += 1) {
    const current = await turn(pod, long(n));
    const recorded = markers(current.request.messages);
    if (recorded.length < n) crossing = { ...current, recorded, n };
    else {
      below = current;
      assert.ok(sizeOf(current.request.messages) <= budget.high, `turn ${n} is under the high mark`);
      assertNativeRequest(current.view, current.request.messages);
    }
  }
  assert.ok(crossing && crossing.n >= 7 && crossing.n <= 9, `a turn around the seventh crossed (${crossing?.n})`);
  const sent = sizeOf(crossing.request.messages);
  const admitted = crossing.n;
  // The cut reached the low-water mark: this is the 10% landing, not merely a request that happens to fit.
  assert.ok(sent <= budget.low, `the cut request is ${sent} tokens, at most the low mark ${budget.low}`);
  // Only the run being answered is left: every older turn went, whole.
  assert.deepEqual(crossing.recorded, [marker(crossing.n)]);
  assertNativeRequest(crossing.view, crossing.request.messages);
  assert.deepEqual(toolNames(crossing.request.messages), toolNames(below.request.messages));
  assert.match(JSON.stringify(crossing.request.messages.filter(message => message.role === 'system')), /Fixture instructions for the conversation/);
  // The provider's own report of the request it was given: the pruned prompt, and no cache read claimed (`cacheRetention`
  // is the worker's `none`, so a provider cannot bill a cached prefix this request does not have).
  const entries = await entriesOf(pod, crossing.conversationId);
  const reported = entries.filter(entry => entry.kind === 'pi.assistant').at(-1)?.model?.[0];
  assert.equal(crossing.request.options.cacheRetention, 'none');
  assert.ok(reported.usage.input > 0 && reported.usage.input <= sent, `the provider was charged ${reported.usage.input}`);
  assert.equal(reported.usage.cacheRead, 0);
  const cuts = await cutMarkers(pod, crossing.conversationId);
  assert.equal(cuts.length, 1, 'one cut, one marker');
  const cut = cuts[0];
  assert.equal(cut.head, entries.find(entry => JSON.stringify(entry.model ?? []).includes(marker(crossing.n))).id);
  t.diagnostic(`wide 500k/16_384, shipped .50/.10: usable=${budget.usable} high=${budget.high} low=${budget.low}`);
  t.diagnostic(`cut at turn ${crossing.n} of ${admitted}: ${cut.data.before} -> ${sent} tokens `
    + `(${(100 * sent / budget.usable).toFixed(1)}% of usable), pruned runs=${cut.data.runs}, retained runs=1`);
  t.diagnostic(`provider saw input=${reported.usage.input} cacheRead=${reported.usage.cacheRead} `
    + `cacheRetention=${crossing.request.options.cacheRetention}`);
  assert.ok(cut.data.before > budget.high && cut.data.estimate <= budget.low);
  // Reporting follows the shipped marks and the pinned model, and reports the committed active context, which is the cut.
  const settings = await pod.turns.settings(session);
  assert.deepEqual({ high: settings.context.high, low: settings.context.low }, { high: 241_808, low: 48_361 });
  assert.ok(settings.context.request <= budget.low, `the projected next request is ${settings.context.request}`);
  assert.ok(settings.context.tokens <= budget.low + 1, `the committed context is ${settings.context.tokens}`);
  assert.equal(settings.context.cut, undefined, 'the committed context needs no further cut');
  assert.equal(await summarised(pod, crossing.conversationId), false, 'the whole transcript is still in the transcript');
  for (let n = 1; n < admitted; n += 1) assert.ok(JSON.stringify(entries).includes(marker(n)), `${marker(n)} is still history`);
  // Two smaller turns afterwards grow the request again under the shipped marks, without a second cut: the retained
  // context is not pinned at the low mark forever.
  const sizes = [sent];
  for (let n = crossing.n + 1; n <= crossing.n + 2; n += 1) {
    const current = await turn(pod, `${marker(n)} ${'b'.repeat(10_000)}`);
    sizes.push(sizeOf(current.request.messages));
    assertNativeRequest(current.view, current.request.messages);
  }
  assert.ok(sizes[1] > sizes[0] && sizes[2] > sizes[1], `the request grows again: ${sizes.join(',')}`);
  assert.ok(sizes[2] <= budget.low, `and stays under the low mark: ${sizes[2]}`);
  assert.equal((await cutMarkers(pod, crossing.conversationId)).length, 1, 'nothing was cut again');
  t.diagnostic(`two turns after the cut: ${sizes.join(' -> ')} tokens, still <= low, no second marker`);
});

// ---------------------------------------------------------------------------------------------------------------
// Hard overflow of one attempt: the maximal cut is committed, and then the request is refused, not sent.
// ---------------------------------------------------------------------------------------------------------------

test('a request that cannot fit even after the maximal cut is committed and then refused, never sent', { timeout: 180_000 }, async t => {
  const pod = await createPod(t);
  pod.aim = 'edge';
  let conversationId;
  for (let n = 1; n <= 3; n += 1) conversationId = (await turn(pod, filler(n))).conversationId;
  const budget = pod.budget('edge');
  const cutsBefore = (await cutMarkers(pod, conversationId)).length;
  // One input larger than the whole usable input: the run's own first request cannot fit, whatever is evicted.
  const seen = pod.requests.length;
  await pod.turns.put('turn-huge', { sessionId: session, text: `${marker(90)} ${'d'.repeat(80_000)}` });
  for (let waited = 0; waited < 3000; waited += 1) {
    if ((await pod.turns.get('turn-huge'))?.status === 'failed') break;
    await sleep(10);
  }
  await idle(pod, conversationId);

  assert.equal(pod.requests.length, seen, 'the provider was never asked: the request could not fit even after the maximal cut');
  assert.equal((await pod.turns.get('turn-huge')).status, 'failed');
  const entries = await entriesOf(pod, conversationId);
  const huge = entries.find(entry => JSON.stringify(entry.model ?? []).includes(marker(90)));
  const cuts = await cutMarkers(pod, conversationId);
  assert.equal(cuts.length, cutsBefore + 1, 'the maximal cut was committed once');
  assert.equal(cuts.at(-1).head, huge.id, 'and its head is the run itself');
  assert.ok(cuts.at(-1).data.estimate > budget.usable, 'the smallest honest request was still over the usable input');
  // The cut took effect: the context now starts at the run, and the older turns are only in history.
  assert.deepEqual(markers((await rendered(pod, conversationId)).messages), [marker(90)]);
  assert.ok(JSON.stringify(entries).includes(marker(1)), 'the older turns are still in history');
  const failure = entries.filter(entry => entry.kind === 'pi.assistant').at(-1)?.model?.[0];
  assert.match(failure?.errorMessage ?? '', /Context window exceeded/);
  const mark = await pod.harness.snapshot(ConversationContext, conversationId, context);
  assert.ok(mark.overflow.estimate > mark.overflow.usable);
  const settings = await pod.turns.settings(session);
  assert.equal(settings.context.overflow, true);
  // No retry, on any clock: nothing follows the refusal.
  for (let waited = 0; waited < 25; waited += 1) await sleep(20);
  assert.equal(pod.requests.length, seen, 'an overflow is never retried');
});

// ---------------------------------------------------------------------------------------------------------------
// Prompt churn: the request at the cut and the request after it carry the same system messages, byte for byte.
// ---------------------------------------------------------------------------------------------------------------

test('a cut rewrites no prompt: the same system messages are sent before and after it', { timeout: 120_000 }, async t => {
  const pod = await createPod(t);
  // Several deliberate prompt changes land before the first cut, so the transcript holds several positional patches.
  pod.blueprint = 'first patched blueprint.';
  let crossing;
  for (let n = 1; n <= 40 && crossing === undefined; n += 1) {
    if (n === 4) pod.blueprint = 'second patched blueprint.';
    if (n === 7) pod.blueprint = 'third patched blueprint.';
    const current = await turn(pod, filler(n));
    if (markers(current.request.messages).length < n) crossing = { ...current, n };
  }
  assert.ok(crossing, 'a turn crossed the high-water mark');
  const conversationId = crossing.conversationId;
  const systems = crossing.request.messages.filter(message => message.role === 'system');
  assert.ok(systems.length >= 2, `the cut request carries the patches committed before it (${systems.length})`);
  assert.match(JSON.stringify(systems), /third patched blueprint/);
  // One cut marker, each followed by the zero-contribution prompt entry that keeps Pi patching instead of rewriting.
  const after = await entriesOf(pod, conversationId);
  const markersOfCut = after.filter(entry => entry.data?.cut === true);
  const empty = after.filter(entry => entry.kind === 'pi.system' && entry.model?.length === 0);
  assert.ok(markersOfCut.length >= 1);
  assert.equal(empty.length, markersOfCut.length, 'one zero-contribution entry per cut marker');
  for (const cut of markersOfCut) assert.ok(empty.some(entry => entry.id > cut.id), 'it follows the head marker');
  // The next request is prepared without writing a single prompt entry, and sends the same system messages.
  const before = after.length;
  const next = await turn(pod, filler(998));
  const written = (await entriesOf(pod, conversationId)).slice(before).filter(entry => entry.kind === 'pi.system');
  assert.deepEqual(written, [], 'no baseline rewrite for a request that changed nothing');
  assert.deepEqual(next.request.messages.filter(message => message.role === 'system'), systems, 'byte for byte');
  assert.deepEqual(toolNames(next.request.messages), toolNames(crossing.request.messages), 'the same tools in force');
  assertNativeRequest(next.view, next.request.messages);
  // Only a deliberate Blueprint change writes a patch, and exactly one.
  pod.blueprint = 'fourth patched blueprint.';
  const beforeChange = (await entriesOf(pod, conversationId)).length;
  const changed = await turn(pod, filler(999));
  const patches = (await entriesOf(pod, conversationId)).slice(beforeChange).filter(entry => entry.kind === 'pi.system');
  assert.equal(patches.length, 1, 'one prompt entry for the change');
  assert.match(JSON.stringify(patches[0].model), /fourth patched blueprint/);
  assert.match(JSON.stringify(changed.request.messages.filter(message => message.role === 'system')), /fourth patched blueprint/);
  // ...and the request after the change is stable again.
  const stable = await turn(pod, filler(997));
  assert.deepEqual(stable.request.messages.filter(message => message.role === 'system'),
    changed.request.messages.filter(message => message.role === 'system'));
  // A second cut carries the first marker's systems forward (plus the patch since) and is again request-stable.
  let second;
  for (let n = 0; n < 60 && second === undefined; n += 1) {
    const current = await turn(pod, `later ${'l'.repeat(330)}`);
    if ((await cutMarkers(pod, conversationId)).length === 2) second = current;
  }
  assert.ok(second, 'a second cut was committed');
  const secondMarker = (await cutMarkers(pod, conversationId))[1];
  assert.match(JSON.stringify(secondMarker.model), /Fixture instructions for the conversation/, 'the fixed prompt is carried');
  assert.match(JSON.stringify(secondMarker.model), /fourth patched blueprint/, 'and the newest patch');
  assert.deepEqual(toolNames(secondMarker.model), ['echo', 'hold'], 'with the tools in force');
  assert.ok(secondMarker.model.every(message => message.sections !== undefined),
    'the carrier is prompt patches, never an empty entry');
  assert.deepEqual(second.request.messages.filter(message => message.role === 'system'),
    (await rendered(pod, conversationId)).messages.filter(message => message.role === 'system'));
  const final = await entriesOf(pod, conversationId);
  assert.equal(final.filter(entry => entry.data?.cut === true).length, 2);
  assert.equal(final.filter(entry => entry.kind === 'pi.system' && entry.model?.length === 0).length, 2,
    'one zero-contribution entry per cut marker in history; the older one left the active context with its cut');
});

// ---------------------------------------------------------------------------------------------------------------
// Which entries start a completed run: proven from settled submissions, never inferred from an answer's shape.
// ---------------------------------------------------------------------------------------------------------------

test('a run started by a machine input is a boundary, and a continuation is never split from its run', { timeout: 120_000 }, async t => {
  const pod = await createPod(t);
  const budget = pod.budget('wide');
  for (let n = 1; n <= 5; n += 1) await turn(pod, filler(n));
  const conversationId = await conversationOf(pod);
  const conversation = await pod.harness.conversation(conversationId, context);
  // A user-shaped entry with no submission, as an `onYield` continuation appends: it continues a run, it does not start
  // one, and nothing about it can make it a cut boundary.
  const continuation = `${marker(50)} continuation of the run before it`;
  const placed = await pod.harness.commit(tx => tx.appendEntry(UserEntry, conversationId, {
    model: [{ role: 'user', content: continuation, timestamp: Date.now() }],
  }), context);
  const runStarts = await pod.contextPrune.completedRuns(conversationId, context);
  assert.ok(!runStarts.includes(placed.id), 'the continuation is not a run start');
  assert.equal(settledRunStarts([{ type: 'input', status: 'done', entry: placed.id + 1, answer: placed.id + 2 }]).length, 1);
  // A machine input starts a run of its own: a custom entry kind, not a `pi.user`, and it is a run start like any other.
  const machine = `MACHINE-${'m'.repeat(700)}`;
  const seen = pod.requests.length;
  const submissionId = await pod.harness.commit(tx => conversation.admit(tx, {
    type: 'input', content: machine, requestId: 'machine-1', whenBusy: 'reject',
    entry: { kind: 'manolo.task-update', data: { taskId: 'a'.repeat(32) } },
  }), context);
  for (let waited = 0; waited < 500 && pod.requests.length === seen; waited += 1) await sleep(10);
  await idle(pod, conversationId);
  const machineRequest = pod.requests.slice(seen).at(-1);
  assert.match(JSON.stringify(machineRequest.messages.filter(message => message.role === 'user').at(-1)), /MACHINE-/);
  const placedEntry = (await pod.harness.submission(submissionId, context)).status(context);
  assert.equal((await placedEntry).status, 'done', 'the machine run settled its own submission');
  const machineEntry = (await entriesOf(pod, conversationId))
    .find(entry => entry.kind === 'manolo.task-update' && JSON.stringify(entry.model ?? []).includes('MACHINE-'));
  assert.ok(machineEntry, 'the run starts at the machine entry');
  assert.ok((await pod.contextPrune.completedRuns(conversationId, context)).includes(machineEntry.id),
    'the settled submission proves it as a run start');
  // History before it is complete, so a request that needs the room can cut right there - a boundary no answer-shaped
  // heuristic can see, because the entry is not a `pi.user`.
  const view = await rendered(pod, conversationId);
  const runFirst = machineEntry.id;
  const plan = planContextCut({ view, budget: { ...budget, high: 1, low: 1, usable: budget.usable }, runFirst,
    runStarts: await pod.contextPrune.completedRuns(conversationId, context) });
  // The machine run alone is ~250 tokens; a one-token mark cannot be satisfied, so the largest cut must be it.
  assert.equal(plan.kind, 'evicted');
  assert.equal(plan.head, runFirst, 'the machine entry is the maximal cut');
  assert.deepEqual(markers(plan.messages), [], 'and no earlier turn survives it');
});

// ---------------------------------------------------------------------------------------------------------------
// The scope transition: a smaller model's compaction in flight must not land inside a context this policy owns.
// ---------------------------------------------------------------------------------------------------------------

test('enabling the cut waits for a summarizing compaction the smaller model already started', { timeout: 120_000 }, async t => {
  const pod = await createPod(t);
  // The conversation runs on a smaller model first: Pi's own compaction policy, no mark, nothing declined.
  await pod.turns.setProfile(session, 'narrow');
  pod.aim = 'narrow';
  const conversationId = (await turn(pod, filler(1))).conversationId;
  assert.equal((await pod.harness.snapshot(ConversationContext, conversationId, context))?.cut, undefined);
  assert.equal((await pod.harness.snapshot(AgentDoc, conversationId, context))?.compaction, undefined);
  // A background compaction that model started is still running when the owner switches up to a 500k model: it passed
  // `beforeCompact` while the conversation was unmarked, so declining cannot stop it.
  await pod.harness.commit(async tx => {
    (await tx.doc(LiveDoc, conversationId)).compactions = [{ taskId: 'a'.repeat(32), trigger: 'threshold' }];
  }, context);
  await pod.turns.setProfile(session, 'wide');
  pod.aim = 'wide';
  const deferred = await turn(pod, filler(2));
  // The cut waits for it: no mark, Pi's compaction policy untouched, and the request went exactly as Pi rendered it.
  assert.equal((await pod.harness.snapshot(ConversationContext, conversationId, context))?.cut, undefined, 'not marked yet');
  assert.equal((await pod.harness.snapshot(AgentDoc, conversationId, context))?.compaction, undefined, 'compaction not disabled');
  assert.deepEqual(deferred.request.messages, deferred.view.messages.slice(0, -1), 'the request is Pi\'s own');
  const compacting = await pod.turns.settings(session);
  assert.equal(compacting.context.compacting, true, 'the report says why the cut waits');
  assert.equal(compacting.context.cut, undefined, 'and claims no cut it did not make');
  // Once it settles, the next admission enables the cut in its own commit - the fence is the commit, not a timer.
  await pod.harness.commit(async tx => { delete (await tx.doc(LiveDoc, conversationId)).compactions; }, context);
  await turn(pod, filler(3));
  assert.equal((await pod.harness.snapshot(ConversationContext, conversationId, context))?.cut, true, 'marked once it settled');
  assert.deepEqual((await pod.harness.snapshot(AgentDoc, conversationId, context)).compaction, { enabled: false });
  assert.equal((await pod.turns.settings(session)).context.compacting, undefined);
  assert.equal(await summarised(pod, conversationId), false, 'no summary was ever placed in an owned conversation');
});
