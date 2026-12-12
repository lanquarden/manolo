import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { createModels, fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai';
import { estimateMessageTokens, estimateTextTokens } from '@earendil-works/pi-ai/utils/estimate';
import { getCurrentSystemMessage, getCurrentTools, toToolDeclaration } from '@earendil-works/pi-ai/utils/transcript';
import { Harness, MemoryStorage, createRegistry, defineDocFamily } from '@earendil-works/pi-durable';
import { COMPOSITIONS, MODELS, PROVIDER } from '../fixtures/prompt-budget/compositions.mjs';
import { PROMPT_FAULT, PROMPT_TRIM, promptBudget, taggedInstructions } from '../src/prompt-budget.mjs';
import { conversationLayers, joinLayers, turnLayers } from '../src/prompt-composition.mjs';
import { key } from '../src/relay-config.mjs';
import { installTasks } from '../src/task-tools.mjs';
import { openTaskStore } from '../src/task-store.mjs';
import { turnService } from '../src/worker.mjs';
import { installCodingTools } from '../src/worker-runtime.mjs';
import { installWorkSessions } from '../src/work-sessions.mjs';
import { installRtkRewrite } from '../src/rtk-rewrite.mjs';
import { budgetExitCode, buildBudgetReports, composeFixture, fixtureModels, renderBudgetReport } from '../scripts/check-prompt-budget.mjs';

// The offline prompt budget report (#90, scope 3). The subject is the measurement: for the compositions this product
// actually serves, does the report read the prompt the worker composes, split it the way it is composed, and refuse a
// composition that spends more than its reviewed promise? No model is asked anything here - the fixture provider throws if
// it is ever reached - and the failure cases below are real compositions with a promise they cannot meet, not a mocked
// number.

const WIDE = MODELS.wide;
const SMALL = MODELS.small;
const shipped = await buildBudgetReports();
const byId = new Map(shipped.reports.map(report => [report.id, report]));
const reportFor = composition => buildBudgetReports({ compositions: [composition] }).then(result => result.reports[0]);

test('every shipped composition is measured, within its promise, and without a provider call', () => {
  assert.equal(shipped.providerCalls, 0, 'the budget report is derived offline; the fixture provider throws if reached');
  assert.deepEqual(shipped.reports.map(report => report.id), COMPOSITIONS.map(composition => composition.id));
  for (const report of shipped.reports) {
    assert.deepEqual(report.violations, [], `${report.id}: ${JSON.stringify(report.violations)}`);
    assert.equal(report.ok, true);
    assert.equal(report.model.provider, PROVIDER);
    // The report's own arithmetic has to hold: the history it promises is exactly what the fixed layers leave.
    assert.equal(report.history.promised, report.usable - report.fixed.tokens, report.id);
    assert.equal(report.fixed.tokens, report.instructions.tokens + report.tools.tokens, report.id);
    assert.ok(report.history.share > 0.9, `${report.id} promises ${report.history.share} of the usable input`);
    // The section measured is the one Pi serves, tag included - the same bytes `estimateMessageTokens` charges for.
    assert.ok(report.instructions.tokens > 0);
    assert.ok(report.instructions.bytes > report.instructions.layers.reduce((sum, layer) => sum + layer.bytes, 0));
  }
  // The promises are ceilings, not copies of the measurement: each composition must leave headroom, or a wording change
  // could never land without also being a budget decision.
  for (const composition of COMPOSITIONS) {
    const report = byId.get(composition.id);
    assert.ok(report.instructions.tokens <= composition.promise.instructions, composition.id);
    assert.ok(report.tools.tokens <= composition.promise.tools, composition.id);
    assert.ok(report.history.promised >= report.history.floor, `${composition.id}: the promised history is at least the floor`);
  }
});

test('the report names the window, the reserve, the usable input and the trim target of a large-window Conversation', () => {
  const report = byId.get('conversation-plain');
  assert.equal(report.window, WIDE.contextWindow);
  assert.deepEqual(report.reserve, { tokens: WIDE.maxTokens, source: 'model-output-ceiling' });
  assert.equal(report.usable, WIDE.contextWindow - WIDE.maxTokens);
  // The shipped cut policy: 50% high-water, 10% low-water of the usable input, which is the target a cut must reach.
  assert.deepEqual(report.trimTarget, { policy: PROMPT_TRIM.contextCut, high: 241_808, low: 48_361 });
  const layers = report.instructions.layers.map(layer => layer.layer);
  // The composition's layers are the ones the worker composes, in the order it composes them.
  assert.deepEqual(layers, ['worker-rules', 'shell-guidance', 'delegation-rules']);
  assert.ok(report.tools.count > 10, `only ${report.tools.count} declarations measured`);
  for (const name of ['read', 'write', 'edit', 'bash', 'create_task', 'finish']) {
    assert.ok(report.tools.declarations.some(declaration => declaration.name === name), `${name} is declared`);
  }
});

test('a pinned Blueprint, skill section, paired runtime and Task notice each get their own layer', () => {
  const report = byId.get('conversation-blueprint');
  assert.deepEqual(report.instructions.layers.map(layer => layer.layer), [
    'worker-rules', 'shell-guidance', 'blueprint-instructions', 'skills', 'runtime-pairing', 'delegation-rules',
    'subscription-guidance', 'task-notices',
  ]);
  // A Blueprint's tool list is a selection, not everything the pod registers, and the report measures the selection.
  assert.deepEqual(report.prepared.tools, COMPOSITIONS.find(composition => composition.id === 'conversation-blueprint').tools);
  assert.ok(report.tools.tokens < byId.get('conversation-plain').tools.tokens, 'a narrower manifest spends less on tools');
});

test('a room is measured with no tool at all and its own two rules', () => {
  const report = byId.get('room');
  assert.deepEqual(report.tools, { tokens: 0, bytes: 0, count: 0, declarations: [] });
  assert.deepEqual(report.instructions.layers.map(layer => layer.layer), ['worker-rules', 'room-rules', 'room-instructions']);
  assert.equal(report.ok, true);
});

test('a Task child keeps Pi compaction as its trim policy even on a large-window model', () => {
  const report = byId.get('task-child');
  assert.equal(report.trimTarget.policy, PROMPT_TRIM.piCompaction);
  assert.deepEqual(report.trimTarget, { policy: PROMPT_TRIM.piCompaction, at: report.usable, background: report.usable - 32_768, keepRecent: 20_000 });
  assert.equal(report.reserve.source, 'pi-compaction-reserve');
  assert.deepEqual(report.instructions.layers.map(layer => layer.layer), [
    'task-rules', 'shell-guidance', 'blueprint-instructions', 'workspace', 'pod-guidance',
  ]);
  // A Task layer carries the blank line production puts before it, so the layer bytes sum to the served text, not to a
  // shortened copy of it.
  const composed = composeFixture(COMPOSITIONS.find(composition => composition.id === 'task-child'));
  assert.equal(report.instructions.layers.reduce((sum, layer) => sum + layer.bytes, 0), Buffer.byteLength(composed.text));
  // A composition outside the cut's window range is reported under Pi's policy, with the model's own smaller ceiling shown
  // next to the reserve the report used.
  const small = byId.get('conversation-small-model');
  assert.equal(small.window, SMALL.contextWindow);
  assert.equal(small.model.outputCeiling, SMALL.maxTokens);
  assert.equal(small.trimTarget.policy, PROMPT_TRIM.piCompaction);
});

test('every composition is measured as the exact tagged section its own text renders to', () => {
  for (const composition of COMPOSITIONS) {
    const composed = composeFixture(composition);
    const served = taggedInstructions(composed.text);
    const report = byId.get(composition.id);
    // The layers are the composition's own separators, so they join back into the served text instead of a shortened copy.
    assert.equal(joinLayers(composed.layers), composed.text, `${composition.id}: the layers compose the served text`);
    assert.equal(report.instructions.bytes, Buffer.byteLength(served), `${composition.id}: the bytes measured are the bytes served`);
    assert.equal(report.instructions.tokens, estimateTextTokens(served), `${composition.id}: the tokens measured are the tokens estimated`);
    assert.ok(report.instructions.tokens > 0, composition.id);
  }
});

test('a Task child carries the separators production joins its layers with, so a one-token-under ceiling fails', async () => {
  const fixture = COMPOSITIONS.find(composition => composition.id === 'task-child');
  const composed = composeFixture(fixture);
  const report = byId.get('task-child');
  const measured = estimateTextTokens(taggedInstructions(composed.text));
  assert.equal(report.instructions.tokens, measured);
  // The regression this guards: the Task layers were joined without production's blank line, so the section measured was
  // 8 bytes and 2 tokens short of the one the worker serves - 1498 instead of 1500 - and a 1499-token ceiling passed.
  assert.equal(measured, 1500);
  assert.equal(report.instructions.bytes, 5248);
  const under = await reportFor({ ...fixture, promise: { instructions: measured - 1, tools: 2_400 } });
  assert.equal(under.ok, false, 'a ceiling one token under the measured section cannot pass');
  const fault = under.violations.find(violation => violation.code === PROMPT_FAULT.instructionsOver);
  assert.ok(fault, JSON.stringify(under.violations));
  assert.equal(fault.tokens, measured);
  assert.equal(fault.ceiling, measured - 1);
  assert.equal(fault.excess, 1);
  assert.equal(budgetExitCode([under]), 1);
  // The exact ceiling is the boundary, so the failure above is the measurement and not an off-by-one in the report.
  const exact = await reportFor({ ...fixture, promise: { instructions: measured, tools: 2_400 } });
  assert.equal(exact.ok, true);
});

test('a composition over its instruction promise fails and names the layer that explains the excess', async () => {
  const fixture = COMPOSITIONS.find(composition => composition.id === 'conversation-blueprint');
  // Green: the promise it shipped with holds.
  const passing = await reportFor(fixture);
  assert.equal(passing.ok, true);
  // Red: the same composition against a promise it cannot meet, and the layer named is the Blueprint, not the total.
  const failing = await reportFor({ ...fixture, promise: { instructions: 400, tools: 4_000 } });
  assert.equal(failing.ok, false);
  const fault = failing.violations.find(violation => violation.code === PROMPT_FAULT.instructionsOver);
  assert.ok(fault, JSON.stringify(failing.violations));
  assert.equal(fault.tokens, failing.instructions.tokens);
  assert.equal(fault.ceiling, 400);
  // Attribution is by size: the named layers together account for the excess, and the Blueprint is among them - a promise
  // failure never reports only a total.
  assert.equal(fault.excess, failing.instructions.tokens - 400);
  assert.ok(fault.layers.includes('blueprint-instructions'), fault.layers.join(', '));
  const tokens = new Map(failing.instructions.layers.map(layer => [layer.layer, layer.tokens]));
  assert.ok(fault.layers.reduce((sum, name) => sum + tokens.get(name), 0) >= fault.excess);
  assert.match(renderBudgetReport({ reports: [failing] }), /FAILED: conversation-blueprint/);
  assert.match(renderBudgetReport({ reports: [failing] }), /biggest layers: /);
  // The gate itself: a failed budget is a nonzero exit for the check step, and the same composition shipped is zero.
  assert.equal(budgetExitCode([failing]), 1);
  assert.equal(budgetExitCode([passing]), 0);
  assert.equal(budgetExitCode(shipped.reports), 0);
});

test('a tool loadout over its promise names the declarations, and a changed description is a changed measurement', async () => {
  const fixture = COMPOSITIONS.find(composition => composition.id === 'task-child');
  const failing = await reportFor({ ...fixture, promise: { instructions: 1_700, tools: 100 } });
  const fault = failing.violations.find(violation => violation.code === PROMPT_FAULT.toolsOver);
  assert.ok(fault, JSON.stringify(failing.violations));
  assert.ok(fault.layers.length > 0);
  const largest = [...failing.tools.declarations].sort((left, right) => right.tokens - left.tokens)[0];
  assert.equal(fault.layers[0], largest.name, 'the biggest declaration is named first');

  const layers = [{ layer: 'worker-rules', text: 'Rules.' }];
  const tool = { name: 'read', description: 'Read a file', parameters: { type: 'object', properties: {} }, execute: () => undefined };
  const bare = promptBudget({ layers, tools: [tool], model: { provider: PROVIDER, modelId: 'wide', ...WIDE } });
  const executable = promptBudget({ layers, tools: [{ ...tool, execute: () => 'different' }], model: { provider: PROVIDER, modelId: 'wide', ...WIDE } });
  assert.equal(executable.tools.tokens, bare.tools.tokens, 'the executable fields are dropped by the canonical declaration');
  const described = promptBudget({ layers, tools: [{ ...tool, description: `${tool.description} and its line numbers` }], model: { provider: PROVIDER, modelId: 'wide', ...WIDE } });
  assert.ok(described.tools.tokens > bare.tools.tokens, 'a changed description is a different cost');
});

test('a composition whose fixed layers cannot fit the trim target is refused, and the offenders are named', async () => {
  const fixture = COMPOSITIONS.find(composition => composition.id === 'conversation-blueprint');
  // A synthetic Blueprint text large enough that even a maximal cut could not reach the low-water mark. Nothing about the
  // fixture is real prompt text; it is the runaway-scale case the check exists to catch.
  const huge = await reportFor({ ...fixture, blueprint: 'b'.repeat(300_000) });
  assert.equal(huge.ok, false);
  const trim = huge.violations.find(violation => violation.code === PROMPT_FAULT.fixedOverTrim);
  assert.ok(trim, JSON.stringify(huge.violations));
  assert.equal(trim.ceiling, huge.trimTarget.low);
  assert.deepEqual(trim.layers, ['blueprint-instructions']);
  assert.ok(trim.tokens > trim.ceiling);
  assert.ok(huge.history.promised > 0);
  // Past the usable input there is no history left at all, and the report says that instead of clipping the number to zero.
  const impossible = await reportFor({ ...fixture, blueprint: 'b'.repeat(2_000_000) });
  const over = impossible.violations.find(violation => violation.code === PROMPT_FAULT.fixedOverUsable);
  assert.ok(over, JSON.stringify(impossible.violations));
  assert.equal(over.ceiling, impossible.usable);
  assert.ok(impossible.history.promised < 0);
});

test('the report refuses to guess a window, a trim policy or an empty fixture set', async () => {
  const layers = [{ layer: 'worker-rules', text: 'Rules.' }];
  const unknown = promptBudget({ layers, tools: [], model: undefined });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.window, undefined);
  assert.equal(unknown.usable, undefined);
  assert.equal(unknown.history, undefined);
  assert.equal(unknown.violations[0].code, PROMPT_FAULT.unknownModel);
  // A Conversation on a window the cut does not own is not silently measured against the cut's marks.
  const mismatched = promptBudget({ layers, tools: [], model: { provider: PROVIDER, modelId: 'small', ...SMALL }, trim: PROMPT_TRIM.contextCut });
  assert.equal(mismatched.ok, false);
  assert.equal(mismatched.violations[0].code, PROMPT_FAULT.trimUnavailable);
  assert.equal(mismatched.trimTarget, undefined);
  assert.ok(mismatched.violations[0].detail.includes('200000'));
  await assert.rejects(() => buildBudgetReports({ compositions: [] }), /no prompt budget fixtures/);
  await assert.rejects(() => buildBudgetReports({ compositions: [{ ...COMPOSITIONS[0], model: 'missing' }] }), /unknown model fixture missing/);
  await assert.rejects(() => buildBudgetReports({ compositions: [{ ...COMPOSITIONS[0], tools: ['not_a_tool'] }] }), /no registration for not_a_tool/);
});

test('the measured instructions are the ones the worker composes, on the model Pi would resolve', () => {
  // The composition is asserted against the production functions before it is measured: a fixture that drifted would report
  // a split the request never carried, so `composeFixture` throws instead of returning a plausible number.
  const room = composeFixture(COMPOSITIONS.find(composition => composition.id === 'room'));
  assert.match(room.text, /This is a shared Telegram room/);
  assert.match(room.text, /Room instructions:/);
  const task = composeFixture(COMPOSITIONS.find(composition => composition.id === 'task-child'));
  assert.match(task.text, /executing one durable Task/);
  assert.match(task.text, /Your Task workspace is/);
  const conversation = composeFixture(COMPOSITIONS.find(composition => composition.id === 'conversation-blueprint'));
  assert.match(conversation.text, /^You are Manolo, a private assistant/);
  assert.ok(conversation.text.indexOf('Shell commands are rewritten') < conversation.text.indexOf('This Conversation is pinned'));
  assert.ok(conversation.text.indexOf('This Conversation is pinned') < conversation.text.indexOf('Global guidance available'));
  // The tagged section is the bytes Pi renders around the section (`renderSections`), which is what the estimate covers.
  assert.equal(taggedInstructions('x'), '<instructions>\nx\n</instructions>');
});

// The boundary the report stands on: the section it measures is the section a request carried, byte for byte, and its own
// estimate is the estimate Pi applies to that request. This one case drives the real turn service and the real Task and
// work-session registrations against a scripted local model (the pattern every suite here uses); the check itself never
// reaches a provider, which the test above asserts.
const Turns = defineDocFamily({ kind: 'manolo.turns', scope: 'session', version: 1, family: true, initial: () => ({}), checkpointWhen: () => true });

test('the measured section is the one a real request served, and the estimate is Pi own', async () => {
  const requests = [];
  const faux = fauxProvider({ provider: PROVIDER, models: [{ id: 'wide', name: 'wide', reasoning: false, input: ['text'], ...WIDE }] });
  const provider = { ...faux.provider };
  for (const method of ['stream', 'streamSimple']) {
    provider[method] = (model, request, options) => {
      requests.push({ messages: request.messages });
      faux.appendResponses([() => fauxAssistantMessage('fixture answer')]);
      return faux.provider[method](model, request, options);
    };
  }
  const models = createModels();
  models.setProvider(provider);
  const model = { provider: PROVIDER, modelId: 'wide' };
  const registry = createRegistry();
  installCodingTools(registry, {});
  installRtkRewrite(registry, {});
  const store = openTaskStore(new DatabaseSync(':memory:'));
  const tasks = installTasks(registry, {
    store, cfg: { agentId: 'budget-check' }, model, models, Turns, redact: text => text, now: () => 0,
    scopeOfTurn: () => ({ owner: 'budget', scope: 'budget' }), scopeOfOwner: owner => ({ owner, scope: 'budget' }),
  });
  const work = installWorkSessions(registry, { cfg: { agentId: 'budget-check' }, model, Turns, redact: text => text, childTools: () => [] });
  const harness = await Harness.open(new MemoryStorage(), {
    registry, models, settings: () => ({ extensions: registry.snapshot().installed() }),
  }, context);
  try {
    const instructions = 'Fixture operator instructions for the budget boundary.';
    const blueprint = { instructions: 'Fixture Blueprint text for the budget boundary.' };
    const turns = turnService(harness, model, undefined, instructions, text => text, undefined, work.extension,
      tasks.orchestrator, () => '', async () => ({ selection: { model, ...blueprint }, profiles: new Map() }), models);
    await turns.put('budget-boundary', { sessionId: key('web', 'owner', 'budget'), text: 'hello', workSessions: true });
    for (let waited = 0; waited < 500 && requests.length === 0; waited += 1) await new Promise(done => setTimeout(done, 10));
    assert.equal(requests.length, 1, 'the one scripted turn reached the provider exactly once');
    await harness.waitForIdle(context);
    const system = getCurrentSystemMessage(requests[0].messages);
    const layers = [...conversationLayers({ instructions, blueprintInstructions: blueprint.instructions }), ...turnLayers({ workSessions: true })];
    // The served section is the tagged join of the layers the report measured - the tag included, exactly as Pi renders it.
    assert.equal(system.sections.instructions, taggedInstructions(joinLayers(layers)));
    const declarations = getCurrentTools(requests[0].messages).map(toToolDeclaration);
    const report = promptBudget({ layers, tools: declarations, model: models.getModel(PROVIDER, 'wide') });
    assert.equal(report.tools.count, getCurrentTools(requests[0].messages).length);
    // Pi's estimate for the served system message is the report's fixed cost: not a second formula that happens to agree.
    assert.equal(report.fixed.tokens, estimateMessageTokens(system));
    assert.equal(report.ok, true);
  }
  finally {
    await harness.close(context).catch(() => {});
  }
});

test('the fixture provider refuses a request, so a report can never become a provider call', () => {
  const { models, calls } = fixtureModels();
  const model = models.getModel(PROVIDER, 'wide');
  assert.equal(model.contextWindow, WIDE.contextWindow);
  assert.throws(() => models.getProvider(PROVIDER).stream(model, { messages: [] }, {}), /must not reach a provider/);
  assert.equal(calls.count, 1);
});
