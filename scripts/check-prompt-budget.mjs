// The offline prompt budget report (#90, scope 3).
//
// For every composition the product actually serves - a private Conversation, a room, a Task child - this check measures
// the prompt a request would carry and the window it would carry it into, then reports the split: the model window, the
// output reserve, the promised history, the instructions and tool declarations that are paid for on every request, and the
// trim target the policy would act on. A composition that spends more than its reviewed promise fails, and the report names
// the layers that explain the excess instead of only the total.
//
// It is offline and fixture-based by construction:
//
//   - the instructions are the ones the worker composes. `loadInstructions`, `shellInstructions`, `conversationLayers`,
//     `roomLayers`, `turnLayers` and `taskInstructionLayers` are the production functions, called with synthetic text, so a
//     wording change reaches this report without anyone copying it into a fixture;
//   - the tool declarations are Pi's own. The registry installs the real coding, Task, work-session and shell-rewrite
//     extensions into a real `Harness`, and each composition's conversation is configured exactly as the worker configures
//     it - so the declarations measured are what `resolveAgent` offers the model, after selection and wrappers;
//   - no model is asked anything. The storage is `MemoryStorage`, nothing is dispatched, no provider stream is reached, and
//     the fixture provider's own `stream` throws if that ever changes. There is no network path and no Inbox write, so a CI
//     run cannot leave an item behind in anybody's production Inbox.
//
// What the numbers are: `estimateTextTokens` over the exact section Pi serves (`<instructions>\n...\n</instructions>`, the
// same estimate Pi applies to a request) and over the canonical declaration JSON. They are estimates, not billed usage, and
// nothing here claims a model saw a byte of it.
//
// Not measured here: codemode is opt-in (`MANOLO_CODEMODE=1`) and installs a prompt section and a tool of its own
// (`src/mcp.mjs`). These compositions do not enable it, so a worker serving codemode carries a section this report does not
// count - an unknown, stated rather than estimated.
import { DatabaseSync } from 'node:sqlite';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { createModels, fauxProvider } from '@earendil-works/pi-ai';
import { estimateTextTokens } from '@earendil-works/pi-ai/utils/estimate';
import { Harness, MemoryStorage, configure, createRegistry, defineDocFamily } from '@earendil-works/pi-durable';
import { COMPOSITIONS, MODELS, PROVIDER } from '../fixtures/prompt-budget/compositions.mjs';
import { PROMPT_TRIM, promptBudget, taggedInstructions } from '../src/prompt-budget.mjs';
import {
  conversationLayers, joinLayers, roomInstructions, roomLayers, shellInstructions, turnGuidance, turnLayers,
} from '../src/prompt-composition.mjs';
import { installTasks, taskInstructionLayers, taskInstructions } from '../src/task-tools.mjs';
import { openTaskStore } from '../src/task-store.mjs';
import { installWorkSessions } from '../src/work-sessions.mjs';
import { installCodingTools } from '../src/worker-runtime.mjs';
import { SHELL_GUIDANCE, installRtkRewrite } from '../src/rtk-rewrite.mjs';
import { loadInstructions } from '../src/worker.mjs';

// The worker's own turn record, declared the way every suite that drives the Task module declares it: the worker keeps the
// family private, and the Task tools only need the same kind to read a submission they were not given directly.
const Turns = defineDocFamily({ kind: 'manolo.turns', scope: 'session', version: 1, family: true, initial: () => ({}), checkpointWhen: () => true });

/** A model catalog that refuses to be asked anything, and counts every attempt so a test can prove none was made. */
export function fixtureModels(calls = { count: 0 }) {
  const models = createModels();
  const provider = fauxProvider({
    provider: PROVIDER,
    models: Object.values(MODELS).map(model => ({ id: model.id, name: model.id, reasoning: false, input: ['text'], ...model })),
  }).provider;
  const refuse = () => {
    calls.count += 1;
    throw new Error('the prompt budget check must not reach a provider');
  };
  models.setProvider({ ...provider, stream: refuse, streamSimple: refuse });
  return { models, calls };
}

/** The real extensions a composition can name, installed into a real registry but never run. */
export function fixtureRegistry({ models, model }) {
  const registry = createRegistry();
  installCodingTools(registry, {});
  // The worker installs the shell rewrite before `Harness.open`, so the `bash` declaration measured here is the one a
  // Conversation is actually offered.
  installRtkRewrite(registry, {});
  const store = openTaskStore(new DatabaseSync(':memory:'));
  installTasks(registry, {
    store, cfg: { agentId: 'budget-check' }, model, models, Turns, redact: text => text, now: () => 0,
    scopeOfTurn: () => ({ owner: 'budget', scope: 'budget' }),
    scopeOfOwner: owner => ({ owner, scope: 'budget' }),
  });
  installWorkSessions(registry, {
    cfg: { agentId: 'budget-check' }, model, Turns, redact: text => text, childTools: () => [],
  });
  return registry;
}

const MODEL_REF = id => ({ provider: PROVIDER, modelId: id });

/**
 * The instructions and the tool selection of one composition, from the production composition functions. Returns the exact
 * text the worker would configure, the layers that text is made of, and the selection Pi resolves into declarations.
 *
 * The layer list is asserted against the composed text before it is measured: a fixture that drifted from the composer
 * would otherwise report a split the request never carried.
 */
export function composeFixture(composition) {
  if (composition.audience === 'room') {
    const layers = roomLayers({ roomInstructions: composition.room });
    const text = roomInstructions({ roomInstructions: composition.room });
    if (joinLayers(layers) !== text) throw new Error(`${composition.id}: the room layers do not compose the served text`);
    return { text, layers, tools: composition.tools };
  }
  if (composition.audience === 'task') {
    const options = {
      tools: composition.tools,
      blueprint: composition.blueprint,
      workspaceText: composition.workspaceText,
      guidance: composition.guidance,
    };
    const text = taskInstructions(options);
    // `taskInstructions` joins its layers with a blank line, so the separator that precedes a layer belongs to that layer -
    // the convention the Conversation and room layers already follow. Without it the report would join the Task layers into
    // a section shorter than the one the worker composes (two bytes per separator), and would charge fewer tokens for it.
    const layers = taskInstructionLayers(options).map((entry, index) => (index === 0 ? entry : { ...entry, text: `\n\n${entry.text}` }));
    if (joinLayers(layers) !== text) throw new Error(`${composition.id}: the Task layers do not compose the served text`);
    return { text, layers, tools: composition.tools };
  }
  // A private Conversation: the worker's own instruction text (persona, operator block, and the shell note where a shell is
  // offered), then the pinned Blueprint and skill section, then what only this admission knows.
  const rules = loadInstructions(composition.operator);
  const privateText = composition.shell ? shellInstructions(rules) : rules;
  const base = conversationLayers({
    instructions: privateText,
    blueprintInstructions: composition.blueprint,
    skillsText: composition.skills,
  });
  const turn = turnLayers(composition.turn ?? {});
  const text = joinLayers(base) + turnGuidance(composition.turn ?? {});
  // The shell note is its own layer at the head of the composition, so the report can tell it from the persona and the
  // operator block. It carries the separator production puts before it.
  const layers = [
    { layer: 'worker-rules', text: rules },
    ...(composition.shell ? [{ layer: 'shell-guidance', text: `\n\n${SHELL_GUIDANCE}` }] : []),
    ...base.slice(1),
    ...turn,
  ];
  if (joinLayers(layers) !== text) throw new Error(`${composition.id}: the Conversation layers do not compose the served text`);
  return { text, layers, tools: composition.tools };
}

/**
 * Measure every composition. Each one gets its own conversation in one Harness, configured exactly as the worker configures
 * it - the same instructions, the same `tools`/`modelTools` selection, a room with `[]` and no model tools - and the agent
 * Pi resolves is read back. Nothing is dispatched: `conversation.agent` is a registry read.
 */
export async function buildBudgetReports({ compositions = COMPOSITIONS } = {}) {
  if (!Array.isArray(compositions) || compositions.length === 0) {
    throw new Error('no prompt budget fixtures: a report over nothing is not a pass');
  }
  const { models, calls } = fixtureModels();
  const known = new Set(Object.keys(MODELS));
  for (const composition of compositions) {
    if (!known.has(composition.model)) throw new Error(`${composition.id}: unknown model fixture ${composition.model}`);
  }
  const model = MODEL_REF('wide');
  const registry = fixtureRegistry({ models, model });
  const harness = await Harness.open(new MemoryStorage(), {
    registry, models, settings: () => ({ extensions: registry.snapshot().installed() }),
  }, context);
  const reports = [];
  try {
    for (const composition of compositions) {
      const composed = composeFixture(composition);
      const conversation = await harness.createConversation({ ownership: { kind: 'ownerless' } }, context);
      // `configure` takes registrations (it stores their names), exactly as the worker passes them: the Blueprint's
      // resolved manifest, a room's empty list, or no filter at all.
      const selection = composition.audience === 'room'
        ? { tools: [], modelTools: null }
        : composed.tools === null || composed.tools === undefined
          ? { tools: null, modelTools: null }
          : { tools: composed.tools.map(name => ({ name })), modelTools: composed.tools.map(name => ({ name })) };
      await harness.commit(tx => configure(tx, conversation.id, {
        model: MODEL_REF(composition.model),
        instructions: composed.text,
        ...selection,
      }), context);
      const agent = await conversation.agent(context);
      // The prepared instructions are what Pi stored, byte for byte. This is the check that the report measured the prompt
      // the worker composes rather than a fixture's copy of it.
      if (agent.instructions !== composed.text) throw new Error(`${composition.id}: Pi holds different instructions than the composition`);
      const offered = agent.tools.map(tool => tool.name);
      if (Array.isArray(composed.tools)) {
        const missing = composed.tools.filter(name => !offered.includes(name));
        if (missing.length > 0) throw new Error(`${composition.id}: no registration for ${missing.join(', ')}`);
        if (offered.join(',') !== composed.tools.join(',')) {
          throw new Error(`${composition.id}: the offered tools ${offered.join(', ')} are not the selected ${composed.tools.join(', ')}`);
        }
      }
      const catalog = models.getModel(PROVIDER, composition.model);
      const report = promptBudget({
        layers: composed.layers,
        tools: agent.tools,
        model: catalog,
        trim: composition.trim,
        promise: composition.promise,
      });
      // The measured section is the tagged section the composed text renders to, byte for byte and token for token. This is
      // what makes the layer split safe: a fixture whose separators drifted would otherwise report a plausible total for a
      // prompt the worker never served.
      const served = taggedInstructions(composed.text);
      if (report.instructions.bytes !== Buffer.byteLength(served) || report.instructions.tokens !== estimateTextTokens(served)) {
        throw new Error(`${composition.id}: the measured section is not the tagged composition`);
      }
      reports.push({ ...report, id: composition.id, audience: composition.audience, prepared: { tools: offered } });
    }
  }
  finally {
    await harness.close(context).catch(() => {});
  }
  return { reports, providerCalls: calls.count };
}

const percent = share => `${(share * 100).toFixed(1)}%`;
const line = (label, value) => `  ${label.padEnd(12)} ${value}`;

/** The human report, one block per composition. Failures print the layers that explain them. */
export function renderBudgetReport({ reports, providerCalls = 0 }) {
  const lines = [];
  for (const report of reports) {
    lines.push(`${report.id} (${report.audience}, ${report.model.provider}/${report.model.modelId})`);
    if (report.window === undefined) {
      lines.push(line('window', 'unknown - no catalog entry, so no budget is derived'));
    }
    else {
      lines.push(line('window', `${report.window} tokens`));
      const ceiling = report.model.outputCeiling === undefined ? '' : `; model output ceiling ${report.model.outputCeiling}`;
      lines.push(line('reserve', `${report.reserve.tokens} (${report.reserve.source}${ceiling})`));
      lines.push(line('usable', `${report.usable} tokens`));
      lines.push(line('instructions', `${report.instructions.tokens} tokens in ${report.instructions.layers.length} layers`));
      lines.push(line('tools', `${report.tools.tokens} tokens in ${report.tools.count} declarations`));
      lines.push(line('fixed', `${report.fixed.tokens} tokens per request, carried by every trim`));
      lines.push(line('history', `${report.history.promised} promised (${percent(report.history.share)} of usable); the promise still allows ${report.history.floor}`));
      const target = report.trimTarget;
      lines.push(line('trim', target.policy === PROMPT_TRIM.contextCut
        ? `context-cut high ${target.high} / low ${target.low}`
        : `pi-compaction at ${target.at}, background ${target.background}, keeps ${target.keepRecent}`));
      lines.push(line('layers', report.instructions.layers.map(entry => `${entry.layer} ${entry.tokens}`).join(', ')));
    }
    if (report.violations.length === 0) lines.push(line('result', 'ok'));
    for (const violation of report.violations) {
      lines.push(line('FAULT', `${violation.code}: ${violation.detail ?? `${violation.tokens} > ${violation.ceiling} (over by ${violation.excess})`}`));
      if (violation.layers?.length > 0) lines.push(line('', `biggest layers: ${violation.layers.join(', ')}`));
    }
    lines.push('');
  }
  lines.push('estimates: estimateTextTokens over the exact instructions section and canonical declarations Pi would serve;');
  lines.push('nothing here was sent to a model, so this is not a served or billed measurement.');
  lines.push(`provider calls: ${providerCalls}`);
  const failed = reports.filter(report => !report.ok);
  lines.push(failed.length === 0
    ? `ok: ${reports.length} composition(s) within their promise.`
    : `FAILED: ${failed.map(report => report.id).join(', ')} spend more than the promise reviewed for them.`);
  return lines.join('\n');
}

/** The check's exit signal: any composition over its promise fails the step, and never a warning alone. */
export const budgetExitCode = reports => (reports.every(report => report.ok) ? 0 : 1);

export async function main(argv = process.argv.slice(2)) {
  const json = argv.includes('--json');
  const unknown = argv.filter(argument => argument !== '--json');
  if (unknown.length > 0) throw new Error(`Unknown argument ${unknown[0]}. Try --json.`);
  const result = await buildBudgetReports();
  process.stdout.write(json ? `${JSON.stringify(result, null, 2)}\n` : `${renderBudgetReport(result)}\n`);
  return budgetExitCode(result.reports);
}

if (import.meta.main) {
  try {
    process.exitCode = await main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
