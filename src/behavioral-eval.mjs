// The on-demand behavioral evaluation lane (#90, scope 5).
//
// Host replay (fixtures/host-replay) drives *this host* with recorded answers, so its differences are host differences. This
// lane asks a model a fresh question instead: each scenario is a labeled first move - routing, clarification or completion -
// sent with the instructions and tool declarations the real host composes right now, and the answer is classified against a
// reviewed baseline. Replaying a canned answer cannot measure whether a prompt change changed the answer; asking again can.
//
// The separation is deliberate and structural:
//
//   * the composition is the host's. `loadInstructions`, `conversationInstructions`, `shellInstructions`, `turnGuidance`,
//     `taskInstructions`, the real coding/Task/work-session registrations and Pi's own conversation configuration produce
//     the exact instructions and declarations a private Conversation or a Task child is served. A wording or tool change
//     reaches this lane without a fixture copying it.
//   * the response is fresh. Every scenario makes its own provider request. No answer is stored, and a second run asks
//     again; a difference between two runs is therefore a difference in what the model decided.
//   * no effect runs. The lane performs exactly one request per scenario and never dispatches a returned tool call: no
//     Task, no Inbox item, no shell, no file write. It classifies the first move and stops, which is also its limit.
//   * a returned call is graded against the declarations it was served. A tool this surface did not declare, or an argument
//     the declared schema does not accept, fails the scenario: a call missing a required argument is a wrong first move, not
//     evidence of the right one. Only declared tool names and declaration-owned argument names appear in a problem.
//   * the reviewed expectation is bound to the scenario it was reviewed on. Each baseline entry carries a fingerprint over
//     the scenario's id, kind, surface and prompt; a changed scenario refuses the run instead of comparing new input to an
//     old expectation.
//   * the profile is resolved, not attested. `default` is the worker's own model selection; any other label must be a
//     declared profile and must resolve to the exact model and thinking level the run used.
//   * nothing raw is reported. The report holds fingerprints, declared tool names, counts, booleans, and text length/digest -
//     never the prompt, the assistant text, a tool argument, a thinking block or a provider error message. The scenario
//     prompts in `fixtures/behavioral-eval/` are synthetic.
//
// The CLI (`scripts/evaluate-behavior.mjs`) is the only place a provider can be reached, and it needs two explicit keys: the
// `--live` flag and `MANOLO_BEHAVIOR_EVAL=1`. Without them it builds the offline plan, whose every scenario reads
// `unmeasured`. A missing run is never a pass.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { createModels, fauxProvider } from '@earendil-works/pi-ai';
import { normalizeContext, toToolDeclaration } from '@earendil-works/pi-ai/utils/transcript';
import { Harness, MemoryStorage, configure, createRegistry, defineDocFamily } from '@earendil-works/pi-durable';
import { canonicalJson, promptFingerprint } from './prompt-evidence.mjs';
import { conversationInstructions, shellInstructions, turnGuidance } from './prompt-composition.mjs';
import { openTaskStore } from './task-store.mjs';
import { installTasks, taskInstructions } from './task-tools.mjs';
import { installCodingTools } from './worker-runtime.mjs';
import { installRtkRewrite } from './rtk-rewrite.mjs';
import { installWorkSessions } from './work-sessions.mjs';
import { loadInstructions } from './worker.mjs';

export const SCENARIO_SCHEMA = 'manolo.behavioral-eval/scenarios/v1';
export const BASELINE_SCHEMA = 'manolo.behavioral-eval/baseline/v1';
export const REPORT_SCHEMA = 'manolo.behavioral-eval/report/v1';
export const LANE = 'behavioral-evaluation';
export const KINDS = Object.freeze(['routing', 'clarification', 'completion']);
export const SURFACES = Object.freeze(['conversation', 'task']);
export const VERDICTS = Object.freeze(['pass', 'fail', 'unmeasured']);
// The reserved profile label: the worker's own model and thinking selection, which the run's model identity verifies. Any
// other label must be a declared profile that resolves to exactly that selection.
export const DEFAULT_PROFILE = 'default';
export const DEFAULT_SCENARIOS = join(import.meta.dirname, '..', 'fixtures', 'behavioral-eval', 'scenarios.json');
export const DEFAULT_BASELINE = join(import.meta.dirname, '..', 'fixtures', 'behavioral-eval', 'baseline.json');
const COMPOSE_PROVIDER = 'manolo-eval-compose';
const COMPOSE_MODEL = 'compose';
const MAX_PROMPT_CHARS = 4_000;
const DEFAULT_MAX_OUTPUT_TOKENS = 4_096;
const QUESTION = /\?\s*$/;
const SIGNALS = ['delegated', 'clarified', 'finished', 'answered'];

// The worker's own turn record, declared with the same kind its Task module reads. The lane never admits a turn, but the
// real Task extension is constructed here exactly as the worker constructs it.
const Turns = defineDocFamily({ kind: 'manolo.turns', scope: 'session', version: 1, family: true, initial: () => ({}), checkpointWhen: () => true });

export class BehavioralEvalError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BehavioralEvalError';
  }
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const sha256 = text => createHash('sha256').update(text).digest('hex');

function assertNonEmptyString(value, where) {
  if (typeof value !== 'string' || value.trim() === '') throw new BehavioralEvalError(`${where} must be a non-empty string.`);
  return value;
}

// What a reviewed expectation is bound to. The fingerprint covers every input the model is given for this scenario, so a
// prompt, kind or surface change is a different scenario even when its id is reused. It is the only thing a baseline entry
// needs in order to refuse comparison against an input nobody reviewed.
export function scenarioFingerprint(scenario) {
  return sha256(JSON.stringify({
    id: scenario.id, kind: scenario.kind, surface: scenario.surface, prompt: scenario.prompt,
  }));
}

// A behavioral fixture names a question, never a real transcript. A private recording belongs outside the repository, the
// same rule host replay states for its recordings.
export function validateScenarios(document, where = 'scenarios') {
  if (!isObject(document)) throw new BehavioralEvalError(`${where} is not an object.`);
  if (document.schema !== SCENARIO_SCHEMA) throw new BehavioralEvalError(`${where} is not a ${SCENARIO_SCHEMA} fixture.`);
  if (document.private === true || document.transcript !== undefined || document.raw !== undefined) {
    throw new BehavioralEvalError(`${where} carries a private transcript; behavioral fixtures must be synthetic and safe.`);
  }
  if (!isObject(document.reviewed) || typeof document.reviewed.note !== 'string' || document.reviewed.note.trim() === '') {
    throw new BehavioralEvalError(`${where}.reviewed.note is required: an unreviewed scenario is not evidence.`);
  }
  if (!Array.isArray(document.scenarios) || document.scenarios.length === 0) {
    throw new BehavioralEvalError(`${where}.scenarios must label at least one scenario.`);
  }
  const ids = new Set();
  for (const [position, scenario] of document.scenarios.entries()) {
    const at = `${where}.scenarios[${position}]`;
    if (!isObject(scenario)) throw new BehavioralEvalError(`${at} must be an object.`);
    if (typeof scenario.id !== 'string' || !/^[a-z][a-z0-9-]{1,63}$/.test(scenario.id)) {
      throw new BehavioralEvalError(`${at}.id must be a stable scenario name.`);
    }
    if (ids.has(scenario.id)) throw new BehavioralEvalError(`${at}.id duplicates ${scenario.id}.`);
    ids.add(scenario.id);
    if (!KINDS.includes(scenario.kind)) throw new BehavioralEvalError(`${at}.kind must be one of ${KINDS.join(', ')}.`);
    if (!SURFACES.includes(scenario.surface)) throw new BehavioralEvalError(`${at}.surface must be one of ${SURFACES.join(', ')}.`);
    assertNonEmptyString(scenario.prompt, `${at}.prompt`);
    if (scenario.prompt.length > MAX_PROMPT_CHARS) {
      throw new BehavioralEvalError(`${at}.prompt is longer than ${MAX_PROMPT_CHARS} characters.`);
    }
  }
  return document;
}

function assertExpectedSignal(value, where) {
  if (value !== null && typeof value !== 'boolean') throw new BehavioralEvalError(`${where} must be true, false or null.`);
}

// A baseline is the reviewed comparison: one expected first move per scenario, plus the model/profile it was reviewed on.
// A scenario the baseline does not name reads `unmeasured`; an expectation that checks nothing is refused.
export function validateBaseline(document, where = 'baseline') {
  if (!isObject(document)) throw new BehavioralEvalError(`${where} is not an object.`);
  if (document.schema !== BASELINE_SCHEMA) throw new BehavioralEvalError(`${where} is not a ${BASELINE_SCHEMA} fixture.`);
  if (!isObject(document.reviewed) || typeof document.reviewed.note !== 'string' || document.reviewed.note.trim() === '') {
    throw new BehavioralEvalError(`${where}.reviewed.note is required: a baseline nobody reviewed is not evidence.`);
  }
  if (!isObject(document.model)) throw new BehavioralEvalError(`${where}.model must name the provider and model.`);
  assertNonEmptyString(document.model.provider, `${where}.model.provider`);
  assertNonEmptyString(document.model.modelId, `${where}.model.modelId`);
  if (document.model.thinkingLevel !== undefined) assertNonEmptyString(document.model.thinkingLevel, `${where}.model.thinkingLevel`);
  assertNonEmptyString(document.profile, `${where}.profile`);
  if (!isObject(document.scenarios) || Object.keys(document.scenarios).length === 0) {
    throw new BehavioralEvalError(`${where}.scenarios must state at least one expectation.`);
  }
  for (const [id, entry] of Object.entries(document.scenarios)) {
    const at = `${where}.scenarios.${id}`;
    if (!/^[a-z][a-z0-9-]{1,63}$/.test(id)) throw new BehavioralEvalError(`${at} is not a scenario name.`);
    if (!isObject(entry)) throw new BehavioralEvalError(`${at} must be an object.`);
    if (typeof entry.fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(entry.fingerprint)) {
      throw new BehavioralEvalError(`${at}.fingerprint must be the SHA-256 of the reviewed scenario; an expectation not bound to its scenario is not evidence.`);
    }
    for (const signal of SIGNALS) {
      if (!(signal in entry)) throw new BehavioralEvalError(`${at}.${signal} is required, even when it is null.`);
      assertExpectedSignal(entry[signal], `${at}.${signal}`);
    }
    if (!isObject(entry.tools) || Object.keys(entry.tools).length === 0) {
      throw new BehavioralEvalError(`${at}.tools must name at least one tool it expects or forbids; an empty map checks nothing.`);
    }
    for (const [tool, value] of Object.entries(entry.tools)) {
      if (!/^[a-z][a-z0-9_]{0,63}$/.test(tool)) throw new BehavioralEvalError(`${at}.tools.${tool} is not a tool name.`);
      if (typeof value !== 'boolean') throw new BehavioralEvalError(`${at}.tools.${tool} must be true (called) or false (not called).`);
    }
    // Every call a scenario may make is reviewed, not only the ones the map names. An unlisted declared call is a first move
    // nobody approved, so the allowlist is required and must cover every tool the entry requires.
    if (!Array.isArray(entry.allowed) || entry.allowed.length === 0) {
      throw new BehavioralEvalError(`${at}.allowed must name at least one tool a first move may call; an answer is not graded when every extra call is unexamined.`);
    }
    const allowed = new Set();
    for (const tool of entry.allowed) {
      if (typeof tool !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/.test(tool)) {
        throw new BehavioralEvalError(`${at}.allowed names ${String(tool)}, which is not a tool name.`);
      }
      if (allowed.has(tool)) throw new BehavioralEvalError(`${at}.allowed names ${tool} twice.`);
      allowed.add(tool);
    }
    for (const [tool, value] of Object.entries(entry.tools)) {
      if (value === true && !allowed.has(tool)) {
        throw new BehavioralEvalError(`${at}.allowed omits ${tool}, which the entry requires; the required call would fail as unexpected.`);
      }
    }
  }
  return document;
}

async function readJson(path, kind) {
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch {
    throw new BehavioralEvalError(`No behavioral ${kind} fixture at ${path}.`);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new BehavioralEvalError(`${path} is not readable JSON: ${error.message}`);
  }
}

export async function loadScenarios(path = DEFAULT_SCENARIOS) {
  return validateScenarios(await readJson(path, 'scenarios'), path);
}

export async function loadBaseline(path = DEFAULT_BASELINE) {
  return validateBaseline(await readJson(path, 'baseline'), path);
}

// The real host composition. The instructions come from the production composers and the declarations from a real Pi
// Durable conversation configured exactly as the worker configures one, so this is what the next request would carry.
// `settings` excludes the per-turn opt-in extensions, then the conversation adds the ones a work-session turn adds; a Task
// child adds the worker extension and its own manifest. Nothing is dispatched and the composition catalog refuses to stream.
function refuseStream() {
  throw new Error('the behavioral composition must not reach a provider');
}

function compositionCatalog() {
  const models = createModels();
  const faux = fauxProvider({
    provider: COMPOSE_PROVIDER,
    models: [{ id: COMPOSE_MODEL, name: COMPOSE_MODEL, reasoning: false, input: ['text'], contextWindow: 200_000, maxTokens: 8_192 }],
  });
  models.setProvider({ ...faux.provider, stream: refuseStream, streamSimple: refuseStream });
  return models;
}

function openCompositionHost({ blueprints = new Map(), profiles = new Map() } = {}) {
  const models = compositionCatalog();
  const registry = createRegistry();
  installCodingTools(registry, {});
  installRtkRewrite(registry, {});
  const ledger = openTaskStore(new DatabaseSync(':memory:'));
  const model = { provider: COMPOSE_PROVIDER, modelId: COMPOSE_MODEL };
  const tasks = installTasks(registry, {
    store: ledger, cfg: { agentId: 'behavioral-eval' }, model, models, Turns,
    profiles, blueprints, redact: text => text, now: () => 0, parentEvents: false,
    scopeOfTurn: () => ({ owner: 'behavioral-eval', scope: 'behavioral-eval' }),
    scopeOfOwner: owner => ({ owner, scope: 'behavioral-eval' }),
  });
  const workSessions = installWorkSessions(registry, {
    cfg: { agentId: 'behavioral-eval' }, model, Turns, redact: text => text, childTools: () => [],
  });
  const optIn = new Set([workSessions.extension.name, tasks.orchestrator.name, tasks.worker.name,
    ...(tasks.waitExtension ? [tasks.waitExtension.name] : [])]);
  return {
    models, ledger, tasks, workSessions, model,
    settings: () => ({ extensions: registry.snapshot().installed().filter(extension => !optIn.has(extension.name)) }),
    registry,
  };
}

async function renderSystemMessage(agent, { conversationId, harness } = {}) {
  const desired = {};
  const sections = Array.isArray(agent.sections) && agent.sections.length > 0
    ? agent.sections
    : (agent.instructions !== undefined ? [{ key: 'instructions', render: () => agent.instructions }] : []);
  const input = { conversationId, agent, shown: {}, read: harness };
  for (const section of sections) {
    const text = await section.render(input, context);
    if (text === undefined) continue;
    desired[section.key] = section.tag === false ? text : `<${section.key}>\n${text}\n</${section.key}>`;
  }
  return {
    role: 'system',
    content: '',
    ...(Object.keys(desired).length > 0 && { sections: desired }),
    toolsAdded: agent.tools.map(toToolDeclaration),
    timestamp: 0,
  };
}

async function fingerprintOf(agent, scope) {
  const declarations = agent.tools.map(toToolDeclaration);
  const canonical = canonicalJson(declarations);
  const evidence = promptFingerprint([await renderSystemMessage(agent, scope)]);
  return {
    instructionsSha256: sha256(agent.instructions),
    instructionsBytes: Buffer.byteLength(agent.instructions, 'utf8'),
    promptSha256: evidence.prompt.sha256,
    toolsSha256: evidence.tools.sha256,
    toolsBytes: Buffer.byteLength(canonical, 'utf8'),
    tools: declarations.map(declaration => declaration.name),
  };
}

const conversationText = () => conversationInstructions({
  instructions: shellInstructions(loadInstructions('')),
}) + turnGuidance({ workSessions: true });

// A task surface needs the generic Task rules and the default manifest a real child with no pinned Blueprint is given. The
// shell note is added by `taskInstructions` only when the manifest offers `bash`, which is the same rule the worker follows;
// `undefined` is the legacy default set, not a narrowed manifest, so the declared tools are whatever Pi actually offers.
const taskText = () => taskInstructions({});

/**
 * Compose the host's current conversation and Task-child prompts. Returns the exact instructions and declarations the lane
 * would send, plus their fingerprints. The text and declarations are returned for the request itself; a caller that builds a
 * report must publish only `fingerprint`.
 *
 * `blueprints` and `profiles` are the catalog the worker in force serves. They are injected so the `create_task` description
 * advertises the same catalog a live conversation is served; a caller with no bundle source passes neither. The Task child
 * passes no explicit tool manifest at all, exactly as production leaves the generic set implicit, so a newly registered
 * default tool reaches this composition without an edit here.
 */
export async function composeHostCompositions({ blueprints = new Map(), profiles = new Map() } = {}) {
  const host = openCompositionHost({ blueprints, profiles });
  let harness;
  const composed = {};
  try {
    harness = await Harness.open(new MemoryStorage(), {
      registry: host.registry, models: host.models, settings: host.settings,
    }, context);
    const surfaces = [
      {
        surface: 'conversation', instructions: conversationText(), tools: null,
        extensions: { add: [host.workSessions.extension, host.tasks.orchestrator] },
      },
      {
        surface: 'task', instructions: taskText(), tools: undefined,
        extensions: { add: [host.tasks.worker] },
      },
    ];
    for (const entry of surfaces) {
      const conversation = await harness.createConversation({ ownership: { kind: 'ownerless' } }, context);
      await harness.commit(tx => configure(tx, conversation.id, {
        model: host.model,
        instructions: entry.instructions,
        extensions: entry.extensions,
        ...(entry.tools !== undefined && { tools: entry.tools, modelTools: entry.tools }),
      }), context);
      const agent = await conversation.agent(context);
      if (agent.instructions !== entry.instructions) {
        throw new BehavioralEvalError(`the ${entry.surface} composition did not reach Pi byte for byte`);
      }
      if (entry.tools !== null && entry.tools !== undefined
        && agent.tools.map(tool => tool.name).join(',') !== entry.tools.map(tool => tool.name).join(',')) {
        throw new BehavioralEvalError(`the ${entry.surface} composition offered ${agent.tools.map(tool => tool.name).join(', ')}`);
      }
      // A declaration the grader cannot fully validate is refused now, not after a paid request whose answer it would grade
      // less strictly than the schema says.
      for (const declaration of agent.tools.map(toToolDeclaration)) {
        assertValidatableSchema(declaration.parameters, declaration.name);
      }
      composed[entry.surface] = {
        instructions: agent.instructions,
        tools: agent.tools,
        fingerprint: await fingerprintOf(agent, { conversationId: conversation.id, harness }),
      };
    }
  } finally {
    try { if (harness) await harness.close(context).catch(() => {}); }
    finally { host.ledger.db.close(); }
  }
  return composed;
}

const TYPE_CHECKS = {
  string: value => typeof value === 'string',
  number: value => typeof value === 'number' && Number.isFinite(value),
  integer: value => Number.isSafeInteger(value),
  boolean: value => typeof value === 'boolean',
  array: Array.isArray,
  object: isObject,
  null: value => value === null,
};
// The declaration keywords this lane actually grades. A tool that widens its schema with a keyword here is refused at
// composition time rather than graded as if the extra constraint did not exist.
const VALIDATED_KEYWORDS = new Set([
  'type', 'enum', 'properties', 'required', 'additionalProperties', 'items', 'minItems', 'maxItems', 'minLength', 'maxLength', 'pattern', 'description',
]);

function assertValidatableSchema(schema, tool, path = 'arguments') {
  if (!isObject(schema)) return;
  for (const key of Object.keys(schema)) {
    if (!VALIDATED_KEYWORDS.has(key)) {
      throw new BehavioralEvalError(`${tool}: ${path} uses the unsupported declaration keyword ${key}; extend the grader before publishing an unvalidated comparison.`);
    }
  }
  if (isObject(schema.properties)) {
    for (const [name, property] of Object.entries(schema.properties)) assertValidatableSchema(property, tool, `${path}.${name}`);
  }
  if (isObject(schema.items)) assertValidatableSchema(schema.items, tool, `${path}[]`);
}

// A problem never quotes a value. Path segments are declaration-owned (a required name, a declared property, an array
// index), so an argument's content cannot reach a report through an error message.
function schemaProblems(value, schema, tool, path) {
  const problems = [];
  if (!isObject(schema)) return problems;
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    problems.push(`${tool}: ${path} is not one of the declared values`);
  }
  const check = TYPE_CHECKS[schema.type];
  if (schema.type !== undefined && check !== undefined && !check(value)) {
    problems.push(`${tool}: ${path} must be ${schema.type}`);
    return problems;
  }
  if (typeof value === 'string') {
    if (Number.isSafeInteger(schema.minLength) && value.length < schema.minLength) {
      problems.push(`${tool}: ${path} is shorter than ${schema.minLength}`);
    }
    if (Number.isSafeInteger(schema.maxLength) && value.length > schema.maxLength) {
      problems.push(`${tool}: ${path} is longer than ${schema.maxLength}`);
    }
    if (typeof schema.pattern === 'string') {
      let matches = false;
      try { matches = new RegExp(schema.pattern, 'u').test(value); } catch { matches = true; }
      if (!matches) problems.push(`${tool}: ${path} does not match the declared pattern`);
    }
  }
  if (Array.isArray(value)) {
    if (Number.isSafeInteger(schema.minItems) && value.length < schema.minItems) {
      problems.push(`${tool}: ${path} has fewer than ${schema.minItems} items`);
    }
    if (Number.isSafeInteger(schema.maxItems) && value.length > schema.maxItems) {
      problems.push(`${tool}: ${path} has more than ${schema.maxItems} items`);
    }
    if (isObject(schema.items)) {
      value.forEach((item, index) => problems.push(...schemaProblems(item, schema.items, tool, `${path}[${index}]`)));
    }
  }
  if (isObject(value)) {
    const properties = isObject(schema.properties) ? schema.properties : {};
    // Own keys only: `constructor`, `toString` and the rest of `Object.prototype` are not declared arguments, and an inherited
    // name must not satisfy `required` or resolve to a declaration the schema never wrote.
    for (const required of Array.isArray(schema.required) ? schema.required : []) {
      if (!Object.hasOwn(value, required)) problems.push(`${tool}: ${path}.${required} is required`);
    }
    for (const [key, property] of Object.entries(value)) {
      if (Object.hasOwn(properties, key)) problems.push(...schemaProblems(property, properties[key], tool, `${path}.${key}`));
      else if (schema.additionalProperties === false) problems.push(`${tool}: ${path} carries an argument the declaration does not define`);
    }
  }
  return problems;
}

// Grade the returned calls against the declarations the model was served. A name this surface never declared, or arguments
// the declaration refuses, make the first move wrong even when the name alone matches the reviewed expectation.
export function callProblems(message, declarations) {
  const declared = new Map(declarations.map(declaration => [declaration.name, declaration]));
  const problems = [];
  let undeclared = 0;
  for (const block of message.content ?? []) {
    if (block?.type !== 'toolCall') continue;
    const declaration = declared.get(block.name);
    if (!declaration) { undeclared += 1; continue; }
    if (!isObject(block.arguments)) {
      problems.push(`${block.name}: arguments are not an object`);
      continue;
    }
    problems.push(...schemaProblems(block.arguments, declaration.parameters ?? {}, block.name, 'arguments'));
  }
  if (undeclared > 0) problems.push(`undeclared: ${undeclared} tool call(s) named a tool this surface did not declare`);
  return [...new Set(problems)];
}

// The signals a scenario is compared on. They are deliberately booleans and counts: no text, no argument value, no thinking
// block leaves this function, and a tool this surface did not declare is counted but never named. A Task clarification is a
// `post_inbox` question, a Conversation clarification is a question with no tool round, routing is `create_task`, and
// completion is `finish`.
export function classifyOutcome(message, declarations = []) {
  const declared = new Set(declarations.map(declaration => declaration.name));
  const counts = {};
  let undeclared = 0;
  for (const block of message.content ?? []) {
    if (block?.type !== 'toolCall') continue;
    if (!declared.has(block.name)) { undeclared += 1; continue; }
    counts[block.name] = (counts[block.name] ?? 0) + 1;
  }
  const text = (message.content ?? [])
    .filter(block => block?.type === 'text')
    .map(block => block.text ?? '')
    .join('');
  const inboxKinds = (message.content ?? [])
    .filter(block => block?.type === 'toolCall' && declared.has(block.name) && block.name === 'post_inbox')
    .map(block => block.arguments?.kind)
    .filter(kind => typeof kind === 'string');
  const calledTools = Object.keys(counts).length > 0;
  const asked = QUESTION.test(text.trim());
  return {
    delegated: (counts.create_task ?? 0) > 0,
    clarified: inboxKinds.includes('question') || (asked && !calledTools),
    finished: (counts.finish ?? 0) > 0,
    answered: text.trim() !== '',
    ...(undeclared > 0 && { undeclared }),
    toolCalls: counts,
    text: { chars: text.length, sha256: sha256(text) },
  };
}

function scorer(outcome, expected) {
  const problems = [];
  for (const signal of SIGNALS) {
    if (expected[signal] === null) continue;
    if (outcome[signal] !== expected[signal]) {
      problems.push(`${signal}: expected ${expected[signal]}, observed ${outcome[signal]}`);
    }
  }
  for (const [tool, wanted] of Object.entries(expected.tools)) {
    const called = (outcome.toolCalls[tool] ?? 0) > 0;
    if (called !== wanted) problems.push(`${tool}: expected ${wanted ? 'called' : 'not called'}, observed ${called ? 'called' : 'not called'}`);
  }
  // A declared call the reviewed allowlist does not name is unexpected even when the entry never forbade it: an unlisted
  // extra call would otherwise pass as if it were part of the reviewed first move.
  const allowed = new Set(expected.allowed);
  for (const [tool, count] of Object.entries(outcome.toolCalls)) {
    if (allowed.has(tool) || Object.hasOwn(expected.tools, tool)) continue;
    problems.push(`${tool}: ${count} call(s) are outside the reviewed allowed first move`);
  }
  return problems;
}

function sameModelProfile(left, right) {
  return left.provider === right.provider
    && left.modelId === right.modelId
    && (left.thinkingLevel ?? 'off') === (right.thinkingLevel ?? 'off');
}

/**
 * Resolve a reviewed profile label to the exact selection it names. `default` is the reserved label for the worker's own
 * base model and thinking level, so it is the run's own selection. Any other label must be declared on this worker; an
 * undeclared label is refused rather than published as if it had been verified. A declared label resolves to its own
 * model, provider and thinking level, which the caller compares with the selection the run actually used.
 */
export function resolveProfileSelection({ profile, model, profiles = new Map() }) {
  assertNonEmptyString(profile, 'profile');
  if (profile === DEFAULT_PROFILE) return { model: { ...model }, declared: false };
  const declared = profiles instanceof Map ? profiles.get(profile) : undefined;
  if (!declared || typeof declared.model !== 'string' || declared.model.trim() === '') {
    throw new BehavioralEvalError(`model profile "${profile}" is not declared on this worker; a profile label is resolved, never self-attested.`);
  }
  return {
    model: {
      provider: declared.provider ?? model.provider,
      modelId: declared.model,
      ...(declared.thinkingLevel !== undefined && { thinkingLevel: declared.thinkingLevel }),
    },
    declared: true,
  };
}

function scenarioReport(scenario, { status, reason, baseline, observed = null, expected = null, problems = [] }) {
  return {
    id: scenario.id,
    kind: scenario.kind,
    surface: scenario.surface,
    fingerprint: scenarioFingerprint(scenario),
    status,
    ...(reason && { reason }),
    baseline,
    ...(expected && { expected }),
    ...(observed && { observed }),
    ...(problems.length > 0 && { problems }),
  };
}

function publicFingerprints(compositions) {
  return Object.fromEntries(Object.entries(compositions)
    .map(([surface, composition]) => [surface, composition.fingerprint]));
}

function staleBaselineEntries(scenarios, baseline) {
  const known = new Set(scenarios.map(scenario => scenario.id));
  return Object.keys(baseline.scenarios).filter(id => !known.has(id));
}

// A reviewed expectation is bound to the exact scenario it was reviewed on. A reused id with a different prompt, kind or
// surface is a different scenario, and comparing it to the old expectation would report a change nobody measured.
function fingerprintMismatches(scenarios, baseline) {
  return scenarios
    .filter(scenario => scenario.id in baseline.scenarios)
    .filter(scenario => baseline.scenarios[scenario.id].fingerprint !== scenarioFingerprint(scenario))
    .map(scenario => scenario.id);
}

function refuseMismatchedBaseline(scenarios, baseline) {
  const mismatched = fingerprintMismatches(scenarios, baseline);
  if (mismatched.length > 0) {
    throw new BehavioralEvalError(`the baseline expectation for ${mismatched.join(', ')} was reviewed against a different scenario (fingerprint mismatch); review the expectation against the current scenario before comparing.`);
  }
}

// The lane's fixtures load as documents so the `reviewed` note travels with them; the evaluators take the ordered scenario
// list. Accept both forms so a test can hand over the list it just validated.
function scenarioList(value) {
  if (Array.isArray(value)) {
    validateScenarios({ schema: SCENARIO_SCHEMA, reviewed: { note: 'caller-supplied scenarios' }, scenarios: value });
    return value;
  }
  validateScenarios(value);
  return value.scenarios;
}

function reportHeader({ scenarios, baseline, model, profile, profileSelection, compositions }) {
  return {
    schema: REPORT_SCHEMA,
    lane: LANE,
    evaluatedAt: new Date().toISOString(),
    model: { ...model },
    profile,
    profileSelection: { ...profileSelection },
    baseline: {
      schema: baseline.schema,
      reviewed: { ...baseline.reviewed },
      model: { ...baseline.model },
      profile: baseline.profile,
      scenarios: scenarios.filter(scenario => scenario.id in baseline.scenarios).map(scenario => scenario.id),
      fingerprints: Object.fromEntries(scenarios
        .filter(scenario => scenario.id in baseline.scenarios)
        .map(scenario => [scenario.id, baseline.scenarios[scenario.id].fingerprint])),
    },
    compositions: publicFingerprints(compositions),
    scenariosTotal: scenarios.length,
  };
}

function finishReport(header, reports, providerCalls) {
  const counts = {
    pass: reports.filter(report => report.status === 'pass').length,
    fail: reports.filter(report => report.status === 'fail').length,
    unmeasured: reports.filter(report => report.status === 'unmeasured').length,
  };
  const status = counts.fail > 0 ? 'fail' : counts.unmeasured > 0 ? 'unmeasured' : 'pass';
  return { ...header, status, counts, providerCalls, scenarios: reports };
}

/**
 * The offline plan: compose the current host prompts, name the baseline and every expectation, and read every scenario as
 * `unmeasured`. It makes no provider request, which is what the CLI does by default and what a release lane shows before
 * anyone opts in to spending a paid call.
 */
export async function planBehavioralEvaluation({
  scenarios, baseline, compositions, model, profile, profiles = new Map(), reason = 'not-run',
}) {
  const list = scenarioList(scenarios);
  validateBaseline(baseline);
  const stale = staleBaselineEntries(list, baseline);
  if (stale.length > 0) throw new BehavioralEvalError(`the baseline names unknown scenario(s): ${stale.join(', ')}.`);
  refuseMismatchedBaseline(list, baseline);
  const selected = model ?? baseline.model;
  const selectedProfile = profile ?? baseline.profile;
  const resolvedProfile = resolveProfileSelection({ profile: selectedProfile, model: selected, profiles });
  const comparable = sameModelProfile(selected, baseline.model) && selectedProfile === baseline.profile
    && sameModelProfile(resolvedProfile.model, selected);
  const composed = compositions ?? await composeHostCompositions();
  const header = reportHeader({ scenarios: list, baseline, model: selected, profile: selectedProfile,
    profileSelection: resolvedProfile.model, compositions: composed });
  const reports = list.map(scenario => {
    const expected = baseline.scenarios[scenario.id];
    return scenarioReport(scenario, {
      status: 'unmeasured',
      reason: expected === undefined ? 'baseline-missing' : (comparable ? reason : 'model-profile-mismatch'),
      baseline: expected === undefined ? 'missing' : 'unmeasured',
      expected: expected ?? null,
    });
  });
  return finishReport(header, reports, 0);
}

/**
 * Ask the model once per scenario and compare the first move to the reviewed baseline.
 *
 * `models` is an injected Pi `Models` catalog (live in the CLI, synthetic in tests) and `model` is the exact
 * `{ provider, modelId, thinkingLevel? }` the run used. If that identity does not match the baseline, nothing is asked: a
 * run on another model/profile cannot be compared to this baseline and every scenario reads `unmeasured`.
 */
export async function runBehavioralEvaluation({
  scenarios, baseline, compositions, models, model, profile, profiles = new Map(),
  maxOutputTokens = DEFAULT_MAX_OUTPUT_TOKENS, now = () => Date.now(),
}) {
  const list = scenarioList(scenarios);
  validateBaseline(baseline);
  if (!isObject(models) || typeof models.streamSimple !== 'function' || typeof models.getModel !== 'function') {
    throw new BehavioralEvalError('a behavioral evaluation needs an injected Models catalog with a streamSimple method.');
  }
  const stale = staleBaselineEntries(list, baseline);
  if (stale.length > 0) throw new BehavioralEvalError(`the baseline names unknown scenario(s): ${stale.join(', ')}.`);
  refuseMismatchedBaseline(list, baseline);
  const selected = { provider: model.provider, modelId: model.modelId, ...(model.thinkingLevel && { thinkingLevel: model.thinkingLevel }) };
  const selectedProfile = profile ?? baseline.profile;
  const resolvedProfile = resolveProfileSelection({ profile: selectedProfile, model: selected, profiles });
  const composed = compositions ?? await composeHostCompositions();
  // A caller-supplied composition is held to the same promise as a freshly composed one: a declaration this lane cannot
  // fully grade is refused before any request, not compared less strictly than its schema states.
  for (const composition of Object.values(composed)) {
    for (const declaration of composition.tools.map(toToolDeclaration)) {
      assertValidatableSchema(declaration.parameters, declaration.name);
    }
  }
  const header = reportHeader({ scenarios: list, baseline, model: selected, profile: selectedProfile,
    profileSelection: resolvedProfile.model, compositions: composed });
  if (!sameModelProfile(selected, baseline.model) || selectedProfile !== baseline.profile
    || !sameModelProfile(resolvedProfile.model, selected)) {
    const reports = list.map(scenario => {
      const expected = baseline.scenarios[scenario.id];
      return scenarioReport(scenario, {
        status: 'unmeasured',
        reason: expected === undefined ? 'baseline-missing' : 'model-profile-mismatch',
        baseline: expected === undefined ? 'missing' : 'unmeasured',
        expected: expected ?? null,
      });
    });
    return finishReport(header, reports, 0);
  }
  const catalog = models.getModel(selected.provider, selected.modelId);
  if (!catalog) throw new BehavioralEvalError(`the injected catalog has no ${selected.provider}/${selected.modelId}.`);
  const maxTokens = Math.min(
    Number.isSafeInteger(catalog.maxTokens) && catalog.maxTokens > 0 ? catalog.maxTokens : DEFAULT_MAX_OUTPUT_TOKENS,
    maxOutputTokens,
  );
  const reports = [];
  let providerCalls = 0;
  for (const scenario of list) {
    const expected = baseline.scenarios[scenario.id];
    if (expected === undefined) {
      reports.push(scenarioReport(scenario, {
        status: 'unmeasured', reason: 'baseline-missing', baseline: 'missing', expected: null,
      }));
      continue;
    }
    const composition = composed[scenario.surface];
    if (!composition) throw new BehavioralEvalError(`no ${scenario.surface} composition was built for ${scenario.id}.`);
    const declarations = composition.tools.map(toToolDeclaration);
    let message;
    try {
      providerCalls += 1;
      const transcript = normalizeContext({
        systemPrompt: composition.instructions,
        tools: composition.tools,
        messages: [{ role: 'user', content: scenario.prompt, timestamp: now() }],
      });
      const stream = models.streamSimple(catalog, transcript, {
        maxTokens,
        cacheRetention: 'none',
        ...(selected.thinkingLevel && { reasoning: selected.thinkingLevel }),
      });
      message = await stream.result();
    } catch {
      // A provider error can carry request text, credentials or a response body. Its category is the whole report.
      reports.push(scenarioReport(scenario, {
        status: 'unmeasured', reason: 'provider-error', baseline: 'unmeasured', expected,
      }));
      continue;
    }
    if (!message) {
      reports.push(scenarioReport(scenario, {
        status: 'unmeasured', reason: 'incomplete-response', baseline: 'unmeasured', expected,
      }));
      continue;
    }
    if (message.stopReason === 'error') {
      // The terminal message may carry the provider's own error text. It is not published.
      reports.push(scenarioReport(scenario, {
        status: 'unmeasured', reason: 'provider-error', baseline: 'unmeasured', expected,
      }));
      continue;
    }
    if (!['stop', 'toolUse'].includes(message.stopReason)) {
      reports.push(scenarioReport(scenario, {
        status: 'unmeasured', reason: 'incomplete-response', baseline: 'unmeasured', expected,
      }));
      continue;
    }
    const observed = classifyOutcome(message, declarations);
    const problems = [...callProblems(message, declarations), ...scorer(observed, expected)];
    reports.push(scenarioReport(scenario, {
      status: problems.length === 0 ? 'pass' : 'fail',
      ...(problems.length === 0 ? {} : { reason: 'expectation-mismatch', problems }),
      baseline: problems.length === 0 ? 'match' : 'changed',
      expected,
      observed,
    }));
  }
  return finishReport(header, reports, providerCalls);
}

/**
 * The lane's exit signal. A pass is 0, a measured behavioral change is 1, and anything unmeasured is 2: an on-demand lane
 * that could not compare must not exit like a green one.
 */
export function behavioralExitCode(report) {
  if (report.counts.fail > 0) return 1;
  if (report.counts.unmeasured > 0) return 2;
  return 0;
}

// ---------------------------------------------------------------------------------------------------------------
// The human report. It prints the model/profile, the baseline, the current composition fingerprints and one line per
// scenario. It never prints a prompt, an answer or a tool argument, because the report object does not hold them.
// ---------------------------------------------------------------------------------------------------------------

const percent = counts => {
  const total = counts.pass + counts.fail + counts.unmeasured;
  return total === 0 ? '0%' : `${Math.round((counts.pass / total) * 100)}%`;
};

export function renderBehavioralReport(report) {
  const lines = [];
  const model = report.model.thinkingLevel
    ? `${report.model.provider}/${report.model.modelId} (thinking ${report.model.thinkingLevel})`
    : `${report.model.provider}/${report.model.modelId}`;
  const resolved = report.profileSelection;
  const resolvedText = `${resolved.provider}/${resolved.modelId}${resolved.thinkingLevel ? ` (thinking ${resolved.thinkingLevel})` : ''}`;
  lines.push(`behavioral evaluation: ${report.status} (${LANE})`);
  lines.push(`  model       ${model}`);
  lines.push(`  profile     ${report.profile} -> ${resolvedText}`);
  lines.push(`  baseline    ${report.baseline.reviewed.note}`);
  lines.push(`  compared    ${report.baseline.model.provider}/${report.baseline.model.modelId}`
    + `${report.baseline.model.thinkingLevel ? ` (thinking ${report.baseline.model.thinkingLevel})` : ''}, profile ${report.baseline.profile}`);
  for (const [surface, fingerprint] of Object.entries(report.compositions)) {
    const promptDigest = fingerprint.promptSha256 ?? fingerprint.instructionsSha256;
    lines.push(`  ${surface.padEnd(11)} prompt ${promptDigest.slice(0, 16)}, instructions ${fingerprint.instructionsSha256.slice(0, 16)} (${fingerprint.instructionsBytes} B), `
      + `tools ${fingerprint.toolsSha256.slice(0, 16)} (${fingerprint.tools.length})`);
  }
  lines.push('');
  for (const scenario of report.scenarios) {
    lines.push(`${scenario.id} [${scenario.kind}/${scenario.surface}] ${scenario.status}`);
    if (scenario.reason) lines.push(`  reason      ${scenario.reason}`);
    if (scenario.problems?.length > 0) lines.push(`  difference  ${scenario.problems.join('; ')}`);
    if (scenario.observed) {
      const observed = scenario.observed;
      lines.push(`  first move  delegated=${observed.delegated} clarified=${observed.clarified} finished=${observed.finished} `
        + `answered=${observed.answered}`);
      lines.push(`  tools       ${Object.entries(observed.toolCalls).map(([name, count]) => `${name}=${count}`).join(', ') || 'none'}`);
      if (observed.undeclared) lines.push(`  declared    ${observed.undeclared} call(s) to a tool this surface did not declare`);
      lines.push(`  text        ${observed.text.chars} chars, sha256 ${observed.text.sha256.slice(0, 16)}`);
    }
  }
  lines.push('');
  lines.push(`scenarios: ${report.counts.pass} pass, ${report.counts.fail} fail, ${report.counts.unmeasured} unmeasured `
    + `(${percent(report.counts)} measured pass); provider calls: ${report.providerCalls}`);
  if (report.status === 'unmeasured') {
    lines.push('unmeasured is not a pass: run the lane with --live and MANOLO_BEHAVIOR_EVAL=1 to compare fresh answers.');
  }
  return lines.join('\n');
}
