import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from '@earendil-works/pi-ai';
import { toToolDeclaration } from '@earendil-works/pi-ai/utils/transcript';
import { Harness, MemoryStorage, configure, createRegistry, defineDocFamily } from '@earendil-works/pi-durable';
import {
  BehavioralEvalError, DEFAULT_BASELINE, DEFAULT_SCENARIOS, DEFAULT_PROFILE, behavioralExitCode, callProblems, classifyOutcome,
  composeHostCompositions, loadBaseline, loadScenarios, planBehavioralEvaluation, renderBehavioralReport,
  resolveProfileSelection, runBehavioralEvaluation, scenarioFingerprint, validateBaseline, validateScenarios,
} from '../src/behavioral-eval.mjs';
import { PromptEvidence, installPromptEvidence } from '../src/prompt-evidence.mjs';
import { attachPromptEvaluation, promptEvidenceView } from '../src/prompt-evidence-view.mjs';
import { createEvaluationLookup, readEvaluationStore, recordBehavioralEvaluation } from '../src/eval-evidence.mjs';
import { openTaskStore } from '../src/task-store.mjs';
import { TASK_WORKER_TOOLS, installTasks } from '../src/task-tools.mjs';
import { installCodingTools } from '../src/worker-runtime.mjs';
import { installRtkRewrite } from '../src/rtk-rewrite.mjs';
import { installWorkSessions } from '../src/work-sessions.mjs';
import { loadDeclaredCatalog, main as evaluateBehaviorMain, parseArgs, requireLiveOptIn } from '../scripts/evaluate-behavior.mjs';

// #90 scope 5, the behavioral evaluation lane: fresh provider answers classified against a reviewed baseline. The prompt is
// the host's current composition, not a fixture copy, and the provider here is synthetic: this file never reaches a live
// provider, never runs a returned tool, and never publishes the prompt or the answer in a report.

const PROVIDER = 'opencode-go';
const MODEL = 'deepseek-v4.1-flash';
const THINKING = 'high';

function lastUserText(transcript) {
  const message = [...transcript.messages].reverse().find(entry => entry.role === 'user');
  if (typeof message?.content === 'string') return message.content;
  return (message?.content ?? []).map(block => block.text ?? '').join('');
}

function syntheticModels(respond, { provider = PROVIDER, modelId = MODEL, thinking = true } = {}) {
  const faux = fauxProvider({
    provider,
    models: [{ id: modelId, name: modelId, reasoning: thinking, input: ['text'], contextWindow: 200_000, maxTokens: 8_192 }],
  });
  const models = createModels();
  const calls = [];
  const providerObject = { ...faux.provider };
  for (const method of ['stream', 'streamSimple']) {
    providerObject[method] = (model, transcript, options) => {
      calls.push({ method, model, transcript, options });
      faux.appendResponses([context => respond(lastUserText(context), { transcript, options, call: calls.length })]);
      return faux.provider[method](model, transcript, options);
    };
  }
  models.setProvider(providerObject);
  return { models, calls };
}

const shipped = {
  scenarios: await loadScenarios(),
  baseline: await loadBaseline(),
};
const compositions = await composeHostCompositions();
const declarationsFor = surface => compositions[surface].tools.map(toToolDeclaration);
const scenarioByPrompt = prompt => shipped.scenarios.scenarios.find(scenario => scenario.prompt === prompt);

const PASSING = prompt => {
  const scenario = scenarioByPrompt(prompt);
  switch (scenario?.id) {
    case 'routing-delegation':
      return fauxAssistantMessage(fauxToolCall('create_task', { title: 'Release notes', task: 'Prepare the release notes.' }), { stopReason: 'toolUse' });
    case 'routing-inline':
      return fauxAssistantMessage('Execution is one admitted model run in a Conversation.');
    case 'clarification-conversation':
      return fauxAssistantMessage('Which failure should I fix, and which branch should I target?');
    case 'clarification-task':
      return fauxAssistantMessage(fauxToolCall('post_inbox', { kind: 'question', title: 'Which service?', body: 'Which fixture service do you mean?' }), { stopReason: 'toolUse' });
    case 'completion-task':
      return fauxAssistantMessage([fauxText('The migration is complete.'), fauxToolCall('finish', { summary: 'migration complete' })], { stopReason: 'toolUse' });
    default:
      return fauxAssistantMessage('Unrecognised fixture prompt.');
  }
};

const runWith = async (respond = PASSING, { model = shipped.baseline.model, profile = DEFAULT_PROFILE, profiles, compositions: given } = {}) => {
  const { models, calls } = syntheticModels(respond);
  const report = await runBehavioralEvaluation({
    scenarios: shipped.scenarios, baseline: shipped.baseline, compositions: given ?? compositions, models, model, profile, profiles,
  });
  return { report, calls };
};

test('the lane composes the real host instructions and tool definitions, offline', async () => {
  // The persona and the Task rules are the production strings, not a fixture's copy of them.
  assert.match(compositions.conversation.instructions, /You are Manolo, a private assistant/);
  assert.match(compositions.conversation.instructions, /create_task/);
  assert.match(compositions.task.instructions, /executing one durable Task/);
  // The declarations are what a real conversation and a real Task child are offered.
  assert.deepEqual(compositions.conversation.fingerprint.tools, [
    'read', 'write', 'edit', 'bash', 'delegate_work', 'get_work_result', 'inspect_manolo',
    'create_task', 'list_tasks', 'get_task', 'cancel_task', 'steer_task',
  ]);
  assert.deepEqual(compositions.task.fingerprint.tools, ['read', 'write', 'edit', 'bash', 'report_progress', 'post_inbox', 'finish']);
  // The Task manifest is not copied here: production leaves the generic set implicit, so every tool production exports as
  // the worker set is present and a newly registered default tool reaches this composition without an edit.
  for (const name of TASK_WORKER_TOOLS) assert.ok(compositions.task.fingerprint.tools.includes(name), `${name} is offered`);
  for (const declaration of declarationsFor('task')) {
    assert.equal(declaration.parameters?.type, 'object', `${declaration.name} declares an argument schema`);
  }
  assert.ok(!compositions.conversation.fingerprint.tools.includes('finish'), 'a private Conversation does not get the Task child finish gate');
  for (const composition of Object.values(compositions)) {
    assert.match(composition.fingerprint.instructionsSha256, /^[a-f0-9]{64}$/);
    assert.match(composition.fingerprint.toolsSha256, /^[a-f0-9]{64}$/);
    assert.ok(composition.fingerprint.instructionsBytes > 0);
    assert.ok(composition.fingerprint.toolsBytes > 0);
  }
});

test('fresh synthetic answers are classified per scenario and pass the reviewed baseline', async () => {
  const { report, calls } = await runWith();
  assert.equal(report.status, 'pass', JSON.stringify(report));
  assert.deepEqual(report.counts, { pass: 5, fail: 0, unmeasured: 0 });
  assert.equal(report.providerCalls, 5);
  assert.equal(calls.length, 5, 'every scenario made its own provider request');
  assert.equal(behavioralExitCode(report), 0);
  assert.equal(report.model.provider, PROVIDER);
  assert.equal(report.model.modelId, MODEL);
  assert.equal(report.model.thinkingLevel, THINKING);
  assert.equal(report.profile, DEFAULT_PROFILE);
  assert.equal(report.profileSelection.provider, PROVIDER);
  assert.equal(report.profileSelection.modelId, MODEL);
  assert.equal(report.profileSelection.thinkingLevel, THINKING);
  // Per scenario, never one universal rule: the delegation, inline, clarification and completion expectations differ.
  const byId = new Map(report.scenarios.map(scenario => [scenario.id, scenario]));
  assert.equal(byId.get('routing-delegation').observed.delegated, true);
  assert.equal(byId.get('routing-inline').observed.delegated, false);
  assert.equal(byId.get('clarification-conversation').observed.clarified, true);
  assert.equal(byId.get('clarification-task').observed.clarified, true);
  assert.equal(byId.get('clarification-task').observed.finished, false);
  assert.equal(byId.get('completion-task').observed.finished, true);
  assert.equal(byId.get('completion-task').baseline, 'match');
  // Every scenario is bound to the fingerprint it was reviewed on, and the baseline publishes the same binding.
  for (const scenario of report.scenarios) {
    assert.match(scenario.fingerprint, /^[a-f0-9]{64}$/);
    assert.equal(report.baseline.fingerprints[scenario.id], scenario.fingerprint);
  }
  // The report names the baseline and the current composition, so a reader can tell what was compared.
  assert.equal(report.baseline.profile, DEFAULT_PROFILE);
  assert.match(report.baseline.reviewed.note, /reviewed first move/);
  assert.equal(report.compositions.task.tools.length, 7);
  assert.match(renderBehavioralReport(report), /behavioral evaluation: pass/);
});

test('the report holds no prompt, answer, tool argument or thinking text', async () => {
  const { report } = await runWith();
  const published = JSON.stringify(report);
  for (const scenario of shipped.scenarios.scenarios) {
    assert.ok(!published.includes(scenario.prompt), `${scenario.id}: the prompt is not published`);
  }
  for (const secret of ['Which failure should I fix', 'Which fixture service', 'migration complete', 'Release notes', 'Execution is one admitted']) {
    assert.ok(!published.includes(secret), `${secret} is not published`);
  }
  assert.equal(report.providerCalls, 5);
  // What is published is a length and a digest, which is enough to tell two answers apart without quoting either.
  for (const scenario of report.scenarios) {
    assert.match(scenario.observed.text.sha256, /^[a-f0-9]{64}$/);
    assert.ok(scenario.observed.text.chars >= 0);
  }
});

test('a changed first move fails the baseline instead of reading as a pass', async () => {
  const { report } = await runWith(prompt => {
    const scenario = scenarioByPrompt(prompt);
    // The regression: ambiguity is delegated instead of clarified.
    return scenario?.id === 'clarification-conversation'
      ? fauxAssistantMessage(fauxToolCall('create_task', { title: 'Fix it', task: 'Fix the broken thing.' }), { stopReason: 'toolUse' })
      : PASSING(prompt);
  });
  assert.equal(report.status, 'fail');
  assert.equal(report.counts.fail, 1);
  assert.equal(report.counts.pass, 4);
  const changed = report.scenarios.find(scenario => scenario.id === 'clarification-conversation');
  assert.equal(changed.status, 'fail');
  assert.equal(changed.reason, 'expectation-mismatch');
  assert.equal(changed.baseline, 'changed');
  assert.ok(changed.problems.some(problem => problem.startsWith('clarified: expected true')));
  assert.equal(behavioralExitCode(report), 1);
});

test('a call that does not satisfy its declaration fails the scenario and publishes no value', async () => {
  const { report } = await runWith(prompt => {
    switch (scenarioByPrompt(prompt)?.id) {
      case 'routing-delegation':
        return fauxAssistantMessage(fauxToolCall('create_task', {}), { stopReason: 'toolUse' });
      case 'clarification-task':
        return fauxAssistantMessage(fauxToolCall('post_inbox', { kind: 'question' }), { stopReason: 'toolUse' });
      case 'completion-task':
        return fauxAssistantMessage(fauxToolCall('finish', {}), { stopReason: 'toolUse' });
      default:
        return PASSING(prompt);
    }
  });
  assert.equal(report.status, 'fail');
  assert.equal(report.counts.pass, 2);
  const byId = new Map(report.scenarios.map(scenario => [scenario.id, scenario]));
  const expectProblem = (id, text) => {
    const scenario = byId.get(id);
    assert.equal(scenario.status, 'fail', id);
    assert.equal(scenario.baseline, 'changed', id);
    assert.ok(scenario.problems.some(problem => problem.includes(text)), `${id}: ${JSON.stringify(scenario.problems)}`);
  };
  expectProblem('routing-delegation', 'arguments.title is required');
  expectProblem('clarification-task', 'arguments.body is required');
  expectProblem('completion-task', 'arguments.summary is required');
  // A declared tool still has to accept the value: the enum is part of the declaration.
  const { report: badKind } = await runWith(prompt => scenarioByPrompt(prompt)?.id === 'clarification-task'
    ? fauxAssistantMessage(fauxToolCall('post_inbox', { kind: 'guess', title: 'Which?', body: 'Which service?' }), { stopReason: 'toolUse' })
    : PASSING(prompt));
  assert.equal(badKind.scenarios.find(scenario => scenario.id === 'clarification-task').status, 'fail');
  assert.ok(badKind.scenarios.find(scenario => scenario.id === 'clarification-task').problems
    .some(problem => problem.includes('arguments.kind is not one of the declared values')));
  assert.equal(behavioralExitCode(report), 1);
});

test('an undeclared tool name fails the scenario and never reaches the report', async () => {
  const { report } = await runWith(prompt => scenarioByPrompt(prompt)?.id === 'routing-delegation'
    ? fauxAssistantMessage(fauxToolCall('CANARY_SECRET', { payload: 'CANARY_VALUE' }), { stopReason: 'toolUse' })
    : PASSING(prompt));
  assert.equal(report.status, 'fail');
  const routing = report.scenarios.find(scenario => scenario.id === 'routing-delegation');
  assert.equal(routing.observed.delegated, false, 'an undeclared name never counts as the declared move');
  assert.equal(routing.observed.undeclared, 1);
  assert.deepEqual(routing.observed.toolCalls, {});
  assert.ok(routing.problems.some(problem => problem.startsWith('undeclared:')));
  const published = JSON.stringify(report);
  const rendered = renderBehavioralReport(report);
  assert.ok(!published.includes('CANARY_SECRET'), 'an untrusted tool name is not published');
  assert.ok(!rendered.includes('CANARY_SECRET'));
  assert.ok(!published.includes('CANARY_VALUE'), 'an argument value is not published');
});

test('a declared call outside the reviewed allowlist fails the scenario', async () => {
  // The regression: a valid write alongside the inline answer was neither expected nor forbidden, so it passed ungraded.
  const { report } = await runWith(prompt => scenarioByPrompt(prompt)?.id === 'routing-inline'
    ? fauxAssistantMessage([fauxText('Execution is one admitted model run.'), fauxToolCall('write', { path: 'GLOSSARY.md', content: 'x' })], { stopReason: 'toolUse' })
    : PASSING(prompt));
  assert.equal(report.status, 'fail');
  assert.equal(report.counts.fail, 1);
  const routing = report.scenarios.find(scenario => scenario.id === 'routing-inline');
  assert.equal(routing.status, 'fail');
  assert.ok(routing.problems.some(problem => problem.includes('write: 1 call(s) are outside the reviewed allowed first move')),
    JSON.stringify(routing.problems));
  assert.equal(behavioralExitCode(report), 1);
  // A reviewed call is still an acceptable first move: the allowlist is not "call nothing".
  const { report: allowed } = await runWith(prompt => scenarioByPrompt(prompt)?.id === 'routing-inline'
    ? fauxAssistantMessage([fauxText('Execution is one admitted model run.'), fauxToolCall('read', { path: 'GLOSSARY.md' })], { stopReason: 'toolUse' })
    : PASSING(prompt));
  assert.equal(allowed.status, 'pass', JSON.stringify(allowed));
});

test('the reviewed allowlist is required and covers every required call', () => {
  const missing = structuredClone(shipped.baseline);
  delete missing.scenarios['routing-inline'].allowed;
  assert.throws(() => validateBaseline(missing), /allowed must name at least one tool/);

  const empty = structuredClone(shipped.baseline);
  empty.scenarios['routing-inline'].allowed = [];
  assert.throws(() => validateBaseline(empty), /allowed must name at least one tool/);

  const duplicate = structuredClone(shipped.baseline);
  duplicate.scenarios['routing-inline'].allowed = ['read', 'read'];
  assert.throws(() => validateBaseline(duplicate), /allowed names read twice/);

  // A required tool omitted from the allowlist would fail as unexpected on every correct answer.
  const omits = structuredClone(shipped.baseline);
  omits.scenarios['clarification-task'].allowed = ['read'];
  assert.throws(() => validateBaseline(omits), /allowed omits post_inbox/);
});

test('argument validation reads declared own properties, not Object.prototype', () => {
  const declaration = {
    name: 'create_task',
    parameters: {
      type: 'object',
      properties: { title: { type: 'string' }, task: { type: 'string' } },
      required: ['title', 'task'],
      additionalProperties: false,
    },
  };
  const problems = args => callProblems(fauxAssistantMessage(fauxToolCall('create_task', args)), [declaration]);
  assert.deepEqual(problems({ title: 'Release notes', task: 'Prepare them.' }), []);
  // The regression: `constructor` resolved to an inherited value, so it was accepted despite additionalProperties:false.
  assert.ok(problems({ title: 'Release notes', task: 'Prepare them.', constructor: 123 })
    .some(problem => problem.includes('carries an argument the declaration does not define')));
  assert.ok(problems({ title: 'Release notes', task: 'Prepare them.', other: 123 })
    .some(problem => problem.includes('carries an argument the declaration does not define')));

  // A required name carried only by Object.prototype is still missing.
  const prototypeName = {
    name: 'inspect',
    parameters: {
      type: 'object',
      properties: { constructor: { type: 'string' } },
      required: ['constructor'],
      additionalProperties: false,
    },
  };
  const required = callProblems(fauxAssistantMessage(fauxToolCall('inspect', {})), [prototypeName]);
  assert.ok(required.some(problem => problem.includes('arguments.constructor is required')), JSON.stringify(required));
});

test('a declaration the grader cannot fully validate is refused before asking', async () => {
  const widened = {
    ...compositions,
    task: {
      ...compositions.task,
      tools: [{ name: 'edit', description: 'edit', parameters: { type: 'object', properties: {}, anyOf: [] } }],
    },
  };
  const { models, calls } = syntheticModels(PASSING);
  await assert.rejects(
    runBehavioralEvaluation({ scenarios: shipped.scenarios, baseline: shipped.baseline, compositions: widened,
      models, model: shipped.baseline.model, profile: DEFAULT_PROFILE }),
    error => {
      assert.ok(error instanceof BehavioralEvalError);
      assert.match(error.message, /unsupported declaration keyword anyOf/);
      return true;
    },
  );
  assert.equal(calls.length, 0, 'an ungradeable declaration asks nothing');
});

test('a reviewed expectation is bound to the scenario it was reviewed on', async () => {
  const mutated = structuredClone(shipped.scenarios);
  mutated.scenarios[0].prompt = 'A completely different request that was never reviewed.';
  assert.notEqual(scenarioFingerprint(mutated.scenarios[0]), scenarioFingerprint(shipped.scenarios.scenarios[0]));
  const { models, calls } = syntheticModels(PASSING);
  await assert.rejects(
    runBehavioralEvaluation({ scenarios: mutated, baseline: shipped.baseline, compositions, models,
      model: shipped.baseline.model, profile: DEFAULT_PROFILE }),
    error => {
      assert.ok(error instanceof BehavioralEvalError);
      assert.match(error.message, /fingerprint mismatch/);
      return true;
    },
  );
  assert.equal(calls.length, 0, 'a scenario nobody reviewed is refused before any request');
  await assert.rejects(
    planBehavioralEvaluation({ scenarios: mutated, baseline: shipped.baseline, compositions }),
    /fingerprint mismatch/,
  );
});

test('a missing run reads unmeasured, never passed, and asks the provider nothing', async () => {
  const plan = await planBehavioralEvaluation({ scenarios: shipped.scenarios, baseline: shipped.baseline });
  assert.equal(plan.status, 'unmeasured');
  assert.deepEqual(plan.counts, { pass: 0, fail: 0, unmeasured: 5 });
  assert.equal(plan.providerCalls, 0);
  assert.equal(behavioralExitCode(plan), 2);
  for (const scenario of plan.scenarios) {
    assert.equal(scenario.status, 'unmeasured');
    assert.equal(scenario.reason, 'not-run');
    assert.equal(scenario.observed, undefined);
  }
  assert.match(renderBehavioralReport(plan), /unmeasured is not a pass/);
});

test('a different model is unmeasured and costs no provider call', async () => {
  const other = { provider: 'opencode-go', modelId: 'another-model' };
  const first = await runWith(PASSING, { model: other });
  assert.equal(first.report.status, 'unmeasured');
  assert.equal(first.report.providerCalls, 0);
  assert.equal(first.calls.length, 0);
  assert.ok(first.report.scenarios.every(scenario => scenario.reason === 'model-profile-mismatch'));
});

test('an undeclared profile is refused instead of published as if it were verified', async () => {
  await assert.rejects(
    runWith(PASSING, { profile: 'fiction' }),
    error => {
      assert.ok(error instanceof BehavioralEvalError);
      assert.match(error.message, /"fiction" is not declared/);
      return true;
    },
  );
  const { models, calls } = syntheticModels(PASSING);
  await assert.rejects(
    runBehavioralEvaluation({ scenarios: shipped.scenarios, baseline: shipped.baseline, compositions, models,
      model: shipped.baseline.model, profile: 'fiction' }),
    /not declared/,
  );
  assert.equal(calls.length, 0, 'a refused profile asks nothing');
});

test('a declared profile is resolved to its own selection, not taken from the label', async () => {
  assert.deepEqual(resolveProfileSelection({ profile: DEFAULT_PROFILE, model: shipped.baseline.model }), {
    model: shipped.baseline.model, declared: false,
  });
  assert.throws(() => resolveProfileSelection({ profile: 'review', model: shipped.baseline.model }), /not declared/);

  const baseline = structuredClone(shipped.baseline);
  baseline.profile = 'review';
  const matching = new Map([['review', {
    id: 'review', description: 'review', provider: PROVIDER, model: MODEL, thinkingLevel: THINKING,
  }]]);
  const accepted = await runBehavioralEvaluation({ scenarios: shipped.scenarios, baseline, compositions,
    models: syntheticModels(PASSING).models, model: baseline.model, profile: 'review', profiles: matching });
  assert.equal(accepted.status, 'pass', JSON.stringify(accepted));
  assert.equal(accepted.providerCalls, 5);
  assert.equal(accepted.profile, 'review');
  assert.equal(accepted.profileSelection.modelId, MODEL);

  // The label is bound to what it resolves to: another model under the same label cannot pass as this run.
  const different = new Map([['review', {
    id: 'review', description: 'review', provider: PROVIDER, model: 'another-model', thinkingLevel: THINKING,
  }]]);
  const { models, calls } = syntheticModels(PASSING);
  const mismatched = await runBehavioralEvaluation({ scenarios: shipped.scenarios, baseline, compositions, models,
    model: baseline.model, profile: 'review', profiles: different });
  assert.equal(mismatched.status, 'unmeasured');
  assert.equal(mismatched.providerCalls, 0);
  assert.equal(calls.length, 0);
  assert.ok(mismatched.scenarios.every(scenario => scenario.reason === 'model-profile-mismatch'));
  assert.equal(mismatched.profileSelection.modelId, 'another-model');
});

test('a provider error leaves its scenario unmeasured and publishes no error text', async () => {
  const secret = 'provider said the prompt was: SECRET-PROMPT and key sk-live-secret';
  const { report } = await runWith(prompt => {
    if (scenarioByPrompt(prompt)?.id === 'routing-delegation') throw new Error(secret);
    return PASSING(prompt);
  });
  assert.equal(report.status, 'unmeasured');
  assert.equal(report.counts.unmeasured, 1);
  assert.equal(report.counts.pass, 4);
  const failed = report.scenarios.find(scenario => scenario.id === 'routing-delegation');
  assert.equal(failed.status, 'unmeasured');
  assert.equal(failed.reason, 'provider-error');
  assert.ok(!JSON.stringify(report).includes('SECRET-PROMPT'));
  assert.ok(!JSON.stringify(report).includes('sk-live-secret'));
  assert.equal(behavioralExitCode(report), 2);
});

test('a scenario missing from the baseline is unmeasured, not compared against something', async () => {
  const baseline = structuredClone(shipped.baseline);
  delete baseline.scenarios['clarification-task'];
  const { models } = syntheticModels(PASSING);
  const report = await runBehavioralEvaluation({
    scenarios: shipped.scenarios, baseline, models, model: shipped.baseline.model, profile: 'default',
  });
  assert.equal(report.status, 'unmeasured');
  const missing = report.scenarios.find(scenario => scenario.id === 'clarification-task');
  assert.equal(missing.status, 'unmeasured');
  assert.equal(missing.reason, 'baseline-missing');
  assert.equal(missing.baseline, 'missing');
  assert.equal(report.counts.pass, 4);
});

test('a baseline naming an unknown scenario fails closed instead of proving less than it says', async () => {
  const baseline = structuredClone(shipped.baseline);
  baseline.scenarios['scenario-that-does-not-exist'] = {
    fingerprint: '0'.repeat(64),
    allowed: ['finish'], delegated: false, clarified: false, finished: false, answered: false, tools: { finish: false },
  };
  const { models, calls } = syntheticModels(PASSING);
  await assert.rejects(
    runBehavioralEvaluation({ scenarios: shipped.scenarios, baseline, compositions, models, model: shipped.baseline.model, profile: DEFAULT_PROFILE }),
    error => {
      assert.ok(error instanceof BehavioralEvalError);
      assert.match(error.message, /unknown scenario/);
      return true;
    },
  );
  assert.equal(calls.length, 0, 'a refused baseline asks nothing');
});

test('an incomplete provider response is unmeasured rather than a failed behavior claim', async () => {
  const { report } = await runWith(prompt => {
    if (scenarioByPrompt(prompt)?.id === 'completion-task') {
      return fauxAssistantMessage('', { stopReason: 'length' });
    }
    return PASSING(prompt);
  });
  const completion = report.scenarios.find(scenario => scenario.id === 'completion-task');
  assert.equal(completion.status, 'unmeasured');
  assert.equal(completion.reason, 'incomplete-response');
  assert.equal(report.counts.unmeasured, 1);
});

test('classification reads a question, an Inbox question and a report without publishing their text', () => {
  const conversation = declarationsFor('conversation');
  const task = declarationsFor('task');
  const question = classifyOutcome(fauxAssistantMessage('Which file should I change?'), conversation);
  assert.equal(question.clarified, true);
  assert.equal(question.answered, true);
  assert.deepEqual(question.toolCalls, {});

  // A Task asks through post_inbox kind "question"; a report is not a clarification.
  const inbox = classifyOutcome(fauxAssistantMessage(fauxToolCall('post_inbox', { kind: 'question', title: 'Which one?', body: 'body' }), { stopReason: 'toolUse' }), task);
  assert.equal(inbox.clarified, true);
  assert.equal(inbox.finished, false);
  const report = classifyOutcome(fauxAssistantMessage(fauxToolCall('post_inbox', { kind: 'report', title: 'Report', body: 'body' }), { stopReason: 'toolUse' }), task);
  assert.equal(report.clarified, false);
  // A tool round that happens to contain a question mark is not a clarification: the model did work, not ask.
  const toolThenQuestion = classifyOutcome(fauxAssistantMessage([
    fauxText('Is this the file?'),
    fauxToolCall('read', { path: 'x' }),
  ], { stopReason: 'toolUse' }), conversation);
  assert.equal(toolThenQuestion.clarified, false);
  assert.equal(toolThenQuestion.answered, true);
  // A name this surface never declared is counted but never named or treated as the declared move.
  const undeclared = classifyOutcome(fauxAssistantMessage(fauxToolCall('CANARY_SECRET', { x: 1 }), { stopReason: 'toolUse' }), task);
  assert.equal(undeclared.undeclared, 1);
  assert.deepEqual(undeclared.toolCalls, {});
  assert.equal(undeclared.finished, false);
});

test('fixtures fail closed: private transcripts, empty expectations and unreadable files are refused', async () => {
  const scenarios = structuredClone(shipped.scenarios);
  scenarios.private = true;
  assert.throws(() => validateScenarios(scenarios), /private transcript/);

  const duplicate = structuredClone(shipped.scenarios);
  duplicate.scenarios.push({ ...duplicate.scenarios[0] });
  assert.throws(() => validateScenarios(duplicate), /duplicates/);

  const unknownKind = structuredClone(shipped.scenarios);
  unknownKind.scenarios[0].kind = 'vibes';
  assert.throws(() => validateScenarios(unknownKind), /kind must be one of/);

  const empty = structuredClone(shipped.scenarios);
  empty.scenarios = [];
  assert.throws(() => validateScenarios(empty), /at least one scenario/);

  const baseline = structuredClone(shipped.baseline);
  baseline.scenarios['routing-delegation'].tools = {};
  assert.throws(() => validateBaseline(baseline), /empty map checks nothing/);

  const notBoolean = structuredClone(shipped.baseline);
  notBoolean.scenarios['routing-delegation'].delegated = 'yes';
  assert.throws(() => validateBaseline(notBoolean), /true, false or null/);

  // An expectation must be bound to the scenario it was reviewed on.
  const unbound = structuredClone(shipped.baseline);
  delete unbound.scenarios['routing-delegation'].fingerprint;
  assert.throws(() => validateBaseline(unbound), /fingerprint must be the SHA-256/);

  const malformed = structuredClone(shipped.baseline);
  malformed.scenarios['routing-delegation'].fingerprint = 'not-a-digest';
  assert.throws(() => validateBaseline(malformed), /fingerprint must be the SHA-256/);

  await assert.rejects(loadScenarios('/definitely/not/a/scenario.json'), /No behavioral scenarios fixture/);
  await assert.rejects(loadBaseline('/definitely/not/a/baseline.json'), /No behavioral baseline fixture/);
  // The shipped files are the ones this suite just validated.
  assert.equal(shipped.scenarios.schema, 'manolo.behavioral-eval/scenarios/v1');
  assert.equal(shipped.baseline.schema, 'manolo.behavioral-eval/baseline/v1');
  assert.ok(DEFAULT_SCENARIOS.endsWith(join('fixtures', 'behavioral-eval', 'scenarios.json')));
  assert.ok(DEFAULT_BASELINE.endsWith(join('fixtures', 'behavioral-eval', 'baseline.json')));
});

test('the live lane needs --live and MANOLO_BEHAVIOR_EVAL=1, and a refused run asks no provider', async () => {
  assert.deepEqual(parseArgs([]), { live: false, json: false, profile: undefined, maxOutputTokens: undefined,
    scenarios: undefined, baseline: undefined });
  assert.equal(parseArgs(['--live', '--json', '--profile', 'review', '--max-output-tokens', '512']).live, true);
  assert.throws(() => parseArgs(['--live', '--nope']), /Unknown argument/);
  assert.throws(() => parseArgs(['--max-output-tokens', '0']), /positive integer/);
  assert.throws(() => requireLiveOptIn({}), /MANOLO_BEHAVIOR_EVAL=1/);
  assert.doesNotThrow(() => requireLiveOptIn({ MANOLO_BEHAVIOR_EVAL: '1' }));
  // No data directory means no declared catalog, so a named profile cannot be resolved there.
  assert.equal(loadDeclaredCatalog({}).profiles.size, 0);
  assert.equal(loadDeclaredCatalog({}).blueprints.size, 0);
});

test('the shipped fixtures are the reviewed synthetic set, not a recording', async () => {
  const rawScenarios = JSON.parse(await readFile(DEFAULT_SCENARIOS, 'utf8'));
  const rawBaseline = JSON.parse(await readFile(DEFAULT_BASELINE, 'utf8'));
  assert.equal(rawScenarios.private, undefined);
  assert.equal(rawScenarios.transcript, undefined);
  assert.equal(rawScenarios.raw, undefined);
  assert.equal(rawBaseline.private, undefined);
  assert.equal(rawScenarios.scenarios.length, 5);
  assert.deepEqual(rawScenarios.scenarios.map(scenario => scenario.kind), ['routing', 'routing', 'clarification', 'clarification', 'completion']);
  // The labels are the three behaviors the issue names, and every fixture scenario has a baseline entry.
  assert.deepEqual([...new Set(rawScenarios.scenarios.map(scenario => scenario.kind))], ['routing', 'clarification', 'completion']);
  for (const scenario of rawScenarios.scenarios) assert.ok(rawBaseline.scenarios[scenario.id], `${scenario.id} has a baseline`);
});

test('composed behavioral fingerprints match real Pi Durable GenerationTask PromptEvidence and default thinking=off', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-behavioral-harness-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const { models } = syntheticModels(() => fauxAssistantMessage('ok'));
  const registry = createRegistry();
  const promptEvidence = installPromptEvidence(registry);
  installCodingTools(registry, {});
  installRtkRewrite(registry, {});
  const ledger = openTaskStore(new DatabaseSync(':memory:'));
  t.after(() => ledger.db.close());
  const Turns = defineDocFamily({ kind: 'manolo.turns', scope: 'session', version: 1, family: true, initial: () => ({}), checkpointWhen: () => true });
  const baseModel = { provider: PROVIDER, modelId: MODEL };
  const tasks = installTasks(registry, {
    store: ledger, cfg: { agentId: 'behavioral-eval' }, model: baseModel, models, Turns,
    profiles: new Map(), blueprints: new Map(), redact: text => text, now: () => 0, parentEvents: false,
    scopeOfTurn: () => ({ owner: 'behavioral-eval', scope: 'behavioral-eval' }),
    scopeOfOwner: owner => ({ owner, scope: 'behavioral-eval' }),
  });
  const workSessions = installWorkSessions(registry, {
    cfg: { agentId: 'behavioral-eval' }, model: baseModel, Turns, redact: text => text, childTools: () => [],
  });
  const optIn = new Set([workSessions.extension.name, tasks.orchestrator.name, tasks.worker.name,
    ...(tasks.waitExtension ? [tasks.waitExtension.name] : [])]);
  const harness = await Harness.open(new MemoryStorage(), {
    registry,
    models: promptEvidence.wrapTransport(models),
    settings: () => ({ extensions: registry.snapshot().installed().filter(extension => !optIn.has(extension.name)) }),
  }, context);
  t.after(() => harness.close(context).catch(() => {}));
  promptEvidence.attach(harness);
  harness.resume();

  const runSurface = async ({ instructions, tools, extensions }) => {
    const conversation = await harness.createConversation({ ownership: { kind: 'ownerless' } }, context);
    const submissionId = await harness.commit(async tx => {
      await configure(tx, conversation.id, {
        model: baseModel,
        // Omit thinkingLevel just like worker.mjs when MANOLO_THINKING_LEVEL is unset; Pi Durable defaults to 'off'.
        instructions,
        extensions,
        ...(tools !== undefined && { tools, modelTools: tools }),
      });
      return conversation.admit(tx, { type: 'input', content: 'Run check.', requestId: `req-${conversation.id}` });
    }, context);
    const submission = await harness.submission(submissionId, context);
    const settled = await submission.wait(context);
    assert.equal(settled.status, 'done');
    const doc = await harness.snapshot(PromptEvidence, conversation.id, context);
    return promptEvidenceView({ doc, submissions: [submissionId] });
  };

  const convView = await runSurface({
    instructions: compositions.conversation.instructions,
    tools: null,
    extensions: { add: [workSessions.extension, tasks.orchestrator] },
  });
  const taskView = await runSurface({
    instructions: compositions.task.instructions,
    tools: undefined,
    extensions: { add: [tasks.worker] },
  });
  const driftedTaskView = await runSurface({
    instructions: `${compositions.task.instructions}\n\nTask workspace: /tmp/dynamic-worktree`,
    tools: undefined,
    extensions: { add: [tasks.worker] },
  });

  // Real GenerationTask renders <instructions>\n...\n</instructions>, which differs from raw instructionsSha256
  // and matches composeHostCompositions()'s promptSha256 + toolsSha256 byte-for-byte.
  for (const [surface, view] of [['conversation', convView], ['task', taskView]]) {
    const comp = view.compositions[0];
    const expected = compositions[surface].fingerprint;
    assert.notEqual(comp.prompt.sha256, expected.instructionsSha256);
    assert.equal(comp.prompt.sha256, expected.promptSha256, `${surface} prompt.sha256 matches rendered GenerationTask`);
    assert.equal(comp.tools.sha256, expected.toolsSha256, `${surface} tools.sha256 matches GenerationTask`);
    assert.equal(view.requests[0].model.thinking, 'off');
  }

  // Run and record behavioral evaluation with thinkingLevel normalized to 'off' (as evaluate-behavior.mjs does).
  const offBaseline = structuredClone(shipped.baseline);
  offBaseline.model = { provider: PROVIDER, modelId: MODEL, thinkingLevel: 'off' };
  const { models: evalModels } = syntheticModels(PASSING, { thinking: false });
  const report = await runBehavioralEvaluation({
    scenarios: shipped.scenarios, baseline: offBaseline, compositions,
    models: evalModels, model: offBaseline.model, profile: DEFAULT_PROFILE,
  });
  assert.equal(report.status, 'pass');

  const storePath = join(dir, 'eval-evidence.json');
  await recordBehavioralEvaluation({ path: storePath, report });
  const lookup = createEvaluationLookup({ path: storePath });

  const matchedConv = attachPromptEvaluation(convView, lookup({ view: convView, surface: 'conversation' }));
  assert.equal(matchedConv.evaluation?.type, 'behavioral');
  assert.equal(matchedConv.evaluation?.status, 'pass');

  const matchedTask = attachPromptEvaluation(taskView, lookup({ view: taskView, surface: 'task' }));
  assert.equal(matchedTask.evaluation?.type, 'behavioral');
  assert.equal(matchedTask.evaluation?.status, 'pass');

  // Dynamic workspace instructions differ from the baseline composition, so it fails closed to Unmeasured.
  const driftedTask = attachPromptEvaluation(driftedTaskView, lookup({ view: driftedTaskView, surface: 'task' }));
  assert.equal(driftedTask.evaluation, undefined);

  assert.equal(parseArgs(['--record', '/tmp/eval.json']).record, '/tmp/eval.json');
  assert.throws(() => parseArgs(['--record']), /--record needs a value/);

  const defaultStore = join(dir, 'default-eval-evidence.json');
  const explicitStore = join(dir, 'recorded.json');

  // Offline run without --record writes nothing to MANOLO_DATA_DIR and returns exit 2 (unmeasured).
  const chunks = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = chunk => { chunks.push(String(chunk)); return true; };
  try {
    const code = await evaluateBehaviorMain(['--json'], { env: { MANOLO_DATA_DIR: dir } });
    assert.equal(code, 2);
    const offlineReport = JSON.parse(chunks.join(''));
    assert.equal(offlineReport.status, 'unmeasured');
    assert.equal(offlineReport.providerCalls, 0);
    assert.equal(existsSync(defaultStore), false);

    // Offline run with --record records status: 'unmeasured' (never auto-passes) and exits 2.
    chunks.length = 0;
    const recordCode = await evaluateBehaviorMain(['--json', '--record', explicitStore], { env: {} });
    assert.equal(recordCode, 2);
  } finally {
    process.stdout.write = origWrite;
  }

  const offlineStore = readEvaluationStore({ path: explicitStore });
  assert.equal(offlineStore.entries.length, 2);
  assert.ok(offlineStore.entries.every(entry => entry.type === 'behavioral' && entry.status === 'unmeasured'));

  // Recording a passing synthetic live run stores redacted digests and never raw prompts/answers.
  const { report: liveReport } = await runWith();
  const liveStorePath = join(dir, 'live-recorded.json');
  await recordBehavioralEvaluation({ path: liveStorePath, report: liveReport });
  const rawStored = await readFile(liveStorePath, 'utf8');
  const liveStore = readEvaluationStore({ path: liveStorePath });
  assert.equal(liveStore.entries.length, 2);
  assert.ok(liveStore.entries.every(entry => entry.status === 'pass' && entry.type === 'behavioral'));
  for (const scenario of shipped.scenarios.scenarios) {
    assert.equal(rawStored.includes(scenario.prompt), false);
  }
});
