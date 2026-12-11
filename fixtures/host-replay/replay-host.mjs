import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, getCurrentSystemMessage } from '@earendil-works/pi-ai';
import { Harness, createRegistry, defineDocFamily, defineExtension, defineTool } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { key } from '../../src/relay-config.mjs';
import { openTaskStore } from '../../src/task-store.mjs';
import { installTasks } from '../../src/task-tools.mjs';
import { Sessions, turnService } from '../../src/worker.mjs';

// #90 "Host replay", the offline slice: drive *this* host - the real Pi Durable Harness, the real turn admission, the real
// Task orchestrator and worker tools, the real ledger - with recorded model outputs and stubbed effects. Nothing here is a
// behavioral evaluation: the model's answers are fixed recordings, so a difference between two runs is a difference in the
// host, never in what a model decided. The evaluation lane (#90 scope 5) is deliberately not this file.
//
// What is real, and therefore what a failure means:
//   * `Harness.open` on a real SQLite storage, `turnService().put` for admission, the task orchestrator/worker extensions,
//     the task ledger, the run/park/finish state machine, the corrective-turn gate and the execution watcher.
// What is recorded:
//   * Every assistant message the host is served, per lane (`conversation`, and the Task child's own `task` lane).
// What is stubbed, and named as such in the report rather than left implicit:
//   * Effects outside the pod's own bookkeeping: a shell command (`bash`), and any tool the recording declares under
//     `stubs`. A stub keeps the tool's name and parameters so the host still offers it, and returns the recorded result
//     instead of performing the effect. A recorded call may not be classified `host` unless the host's own durable replay
//     policy allows a replay (`replay: 'safe'`), and may not name a tool the host does not install at all.
// Not present by construction: a provider request (`fauxProvider` answers in-process), a relay, a live Inbox, a network
// socket. `runReplay` replaces `fetch` with a counting stub for the duration, and the report carries the count.
//
// Raw recordings are private and are not in this repository: the three recordings under `recordings/` are synthetic,
// reviewed fixtures written for this test, and `validateRecording` refuses a file that claims to carry a private transcript.

export const REPLAY_SCHEMA = 'manolo.host-replay/v1';
export const RECORDINGS = join(import.meta.dirname, 'recordings');
export const LANES = ['conversation', 'task'];
const PROVIDER = 'manolo-fixture';
const OWNER = 'owner';
const AGENT = 'agent';
const SESSION = key('web-session', OWNER, AGENT);
// A Task is filed under its Conversation's own scope, exactly as `turnStore.sessionKey` derives it for the worker.
const SCOPE = SESSION;
const BASE_COMMIT = 'b'.repeat(40);
const FINISH_COMMIT = 'a'.repeat(40);
const TASK_CHILD_MARKER = 'executing one durable Task';
const EXPECTED_COUNTS = [
  'tasks', 'duplicateTasks', 'inboxItems', 'inboxResponses', 'correctiveTurns', 'unexpectedFailures',
];

export class ReplayFixtureError extends Error {
  constructor(message) { super(message); this.name = 'ReplayFixtureError'; }
}
export class ReplayMismatch extends Error {
  constructor(message, report) { super(message); this.name = 'ReplayMismatch'; this.report = report; }
}

// The host's own document families, defined by the same literal shapes `worker.mjs` and `task-tools.mjs` define, so the
// replay reads what the host wrote rather than a private parallel copy.
const index = kind => defineDocFamily({ kind, scope: 'session', version: 1, family: true, initial: () => ({}), checkpointWhen: () => true });
const Turns = index('manolo.turns');
const TaskExecution = index('manolo.task-execution');

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertStep(step, where) {
  if (!isObject(step)) throw new ReplayFixtureError(`${where} must be an object.`);
  if (step.text !== undefined && typeof step.text !== 'string') throw new ReplayFixtureError(`${where}.text must be a string.`);
  const calls = step.toolCalls ?? [];
  if (!Array.isArray(calls)) throw new ReplayFixtureError(`${where}.toolCalls must be an array.`);
  if (calls.length === 0 && !step.text) throw new ReplayFixtureError(`${where} records no text and no tool call.`);
  for (const [position, call] of calls.entries()) {
    const at = `${where}.toolCalls[${position}]`;
    if (!isObject(call)) throw new ReplayFixtureError(`${at} must be an object.`);
    if (typeof call.tool !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/.test(call.tool)) throw new ReplayFixtureError(`${at}.tool must name a tool.`);
    if (!isObject(call.arguments)) throw new ReplayFixtureError(`${at}.arguments must be an object.`);
    if (!['host', 'stub'].includes(call.replay)) throw new ReplayFixtureError(`${at}.replay must be "host" or "stub".`);
  }
}

// A recording is a *fixture*, so it is validated before anything runs: a missing file, an unknown schema, a lane that
// records nothing, or an expectation the report cannot answer all fail closed instead of producing an empty pass.
export function validateRecording(recording, where = 'recording') {
  if (!isObject(recording)) throw new ReplayFixtureError(`${where} is not an object.`);
  if (recording.schema !== REPLAY_SCHEMA) throw new ReplayFixtureError(`${where} is not a ${REPLAY_SCHEMA} fixture.`);
  if (recording.private === true || recording.transcript !== undefined || recording.raw !== undefined) {
    throw new ReplayFixtureError(`${where} carries a private transcript; host replay fixtures must be synthetic and safe.`);
  }
  if (typeof recording.scenario !== 'string' || !/^[a-z][a-z0-9-]{1,63}$/.test(recording.scenario)) {
    throw new ReplayFixtureError(`${where}.scenario must be a stable name.`);
  }
  if (!isObject(recording.reviewed) || typeof recording.reviewed.note !== 'string' || !recording.reviewed.note) {
    throw new ReplayFixtureError(`${where}.reviewed.note is required: a fixture nobody reviewed is not evidence.`);
  }
  if (!Array.isArray(recording.turns) || recording.turns.length === 0) throw new ReplayFixtureError(`${where}.turns must record at least one turn.`);
  for (const [position, turn] of recording.turns.entries()) {
    const at = `${where}.turns[${position}]`;
    if (!isObject(turn)) throw new ReplayFixtureError(`${at} must be an object.`);
    for (const field of ['id', 'text']) {
      if (typeof turn[field] !== 'string' || !turn[field]) throw new ReplayFixtureError(`${at}.${field} must be a non-empty string.`);
    }
  }
  if (!isObject(recording.lanes)) throw new ReplayFixtureError(`${where}.lanes must record the model outputs.`);
  for (const [lane, steps] of Object.entries(recording.lanes)) {
    if (!LANES.includes(lane)) throw new ReplayFixtureError(`${where}.lanes.${lane} is not a lane this replay drives.`);
    if (!Array.isArray(steps) || steps.length === 0) throw new ReplayFixtureError(`${where}.lanes.${lane} records no output.`);
    for (const [position, step] of steps.entries()) assertStep(step, `${where}.lanes.${lane}[${position}]`);
  }
  if (!Array.isArray(recording.lanes.conversation)) throw new ReplayFixtureError(`${where}.lanes.conversation is required.`);
  if (recording.dispatch === true && !Array.isArray(recording.lanes.task)) {
    throw new ReplayFixtureError(`${where} dispatches a Task but records no "task" lane for it.`);
  }
  const stubs = recording.stubs ?? [];
  if (!Array.isArray(stubs)) throw new ReplayFixtureError(`${where}.stubs must be an array.`);
  for (const [position, stub] of stubs.entries()) {
    const at = `${where}.stubs[${position}]`;
    if (!isObject(stub) || typeof stub.tool !== 'string' || !isObject(stub.parameters) || !isObject(stub.result)) {
      throw new ReplayFixtureError(`${at} needs a tool name, its parameters, and the recorded result it returns.`);
    }
    if (typeof stub.description !== 'string' || !stub.description) throw new ReplayFixtureError(`${at}.description is required.`);
  }
  const stubbed = new Set(stubs.map(stub => stub.tool));
  for (const [lane, steps] of Object.entries(recording.lanes)) {
    for (const step of steps) {
      for (const call of step.toolCalls ?? []) {
        // A stub classification with no stub to serve it would silently reach a host tool the fixture meant to keep offline.
        if (call.replay === 'stub' && !stubbed.has(call.tool)) {
          throw new ReplayFixtureError(`${where}.lanes.${lane} classifies ${call.tool} as "stub" but no stub records its result.`);
        }
      }
    }
  }
  const expect = recording.expect;
  if (!isObject(expect)) throw new ReplayFixtureError(`${where}.expect must state this scenario's expectations.`);
  for (const count of EXPECTED_COUNTS) {
    if (!Number.isSafeInteger(expect[count]) || expect[count] < 0) throw new ReplayFixtureError(`${where}.expect.${count} must be a count.`);
  }
  if (typeof expect.taskStatus !== 'string' || !expect.taskStatus) throw new ReplayFixtureError(`${where}.expect.taskStatus is required.`);
  if (!isObject(expect.modelRequests) || !isObject(expect.toolCalls)) {
    throw new ReplayFixtureError(`${where}.expect must count model requests per lane and tool calls per tool.`);
  }
  return recording;
}

export function loadRecording(name, { dir = RECORDINGS } = {}) {
  const file = join(dir, `${name}.json`);
  if (!existsSync(file)) throw new ReplayFixtureError(`No host replay fixture at ${file}.`);
  let parsed;
  try { parsed = JSON.parse(readFileSync(file, 'utf8')); }
  catch (error) { throw new ReplayFixtureError(`${file} is not readable JSON: ${error.message}`); }
  return validateRecording(parsed, name);
}

// A recorded stub is a real registration with the recorded effect removed: same name and parameters, so the host offers it
// exactly as the model would have seen it, and a result served from the fixture instead of a side effect.
function stubExtension(stubs) {
  return defineExtension({
    name: 'host-replay-stub-effects',
    tools: stubs.map(stub => defineTool({
      name: stub.tool, callers: ['model'], replay: 'safe', description: `[replay stub] ${stub.description}`,
      parameters: stub.parameters,
      async execute() {
        return { output: [{ type: 'text', text: JSON.stringify(stub.result) }], isError: false };
      },
    })),
  });
}

const until = async (check, label, { timeoutMs = 20_000, intervalMs = 10 } = {}) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(intervalMs);
  }
  throw new Error(`host replay timed out waiting for ${label}`);
};

// No provider, no relay, no Inbox service, no socket: the replay runs with `fetch` removed so an accidental network path
// fails the run instead of silently reaching out.
function failClosedNetwork() {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const target = typeof input === 'string' ? input : input?.url ?? String(input);
    calls.push(target);
    throw new Error(`host replay made a network request to ${target}`);
  };
  return {
    calls,
    restore() { globalThis.fetch = original; },
  };
}

function scenarioProvider(recording, state) {
  const faux = fauxProvider({
    provider: PROVIDER,
    models: [{ id: 'fixture', name: 'fixture', reasoning: false, input: ['text'] }],
  });
  const answer = ({ messages }, options, model) => {
    const instructions = getCurrentSystemMessage(messages)?.sections?.instructions ?? '';
    const lane = instructions.includes(TASK_CHILD_MARKER) ? 'task' : 'conversation';
    const steps = recording.lanes[lane] ?? [];
    const position = state.consumed[lane] ?? 0;
    state.consumed[lane] = position + 1;
    state.requests[lane] = (state.requests[lane] ?? 0) + 1;
    const step = steps[position];
    if (!step) {
      // The host asked for an answer the recording does not hold. That is a recording gap or a host that took an extra
      // turn; either way it is reported, never answered with a plausible-looking guess.
      state.unrecorded.push({ lane, position, request: state.requests[lane] });
      return fauxAssistantMessage(`[host-replay] no recorded ${lane} output for request ${state.requests[lane]}`);
    }
    if (!step.toolCalls?.length) return fauxAssistantMessage(step.text ?? '');
    return fauxAssistantMessage([
      ...(step.text ? [fauxText(step.text)] : []),
      ...step.toolCalls.map(call => fauxToolCall(call.tool, call.arguments)),
    ], { stopReason: 'toolUse' });
  };
  const provider = { ...faux.provider };
  for (const method of ['stream', 'streamSimple']) {
    provider[method] = (model, request, options) => {
      faux.appendResponses([(ctx, opts) => answer(ctx, opts, model)]);
      return faux.provider[method](model, request, options);
    };
  }
  return provider;
}

export async function openReplayHost(t, recording, { dir } = {}) {
  validateRecording(recording);
  const root = dir ?? await mkdtemp(join(tmpdir(), 'manolo-host-replay-'));
  const ownRoot = dir === undefined;
  const clock = { now: 1_700_000_000_000 };
  const network = failClosedNetwork();
  const state = {
    requests: { conversation: 0, task: 0 }, consumed: { conversation: 0, task: 0 },
    unrecorded: [],
  };

  // Effects that leave the pod's own bookkeeping are stubbed here, and only these: a checkout is a directory the replay
  // never creates, and a finish check reports the commit the fixture hands off.
  const workspaces = join(root, 'workspaces');
  const taskGit = {
    assertWorkspace: async () => ({}),
    prepare: async taskId => ({ kind: 'worktree', path: join(workspaces, taskId), branch: 'replay', baseSha: BASE_COMMIT, expectedHead: FINISH_COMMIT }),
    prepareScratch: async taskId => ({ kind: 'scratch', path: join(workspaces, taskId) }),
    prepareReview: async taskId => ({ kind: 'worktree', path: join(workspaces, taskId), branch: 'replay-review', baseSha: BASE_COMMIT, expectedHead: FINISH_COMMIT }),
    checkFinish: async () => ({ ok: true, commit: FINISH_COMMIT, base: BASE_COMMIT, branch: 'replay' }),
    cleanup: async () => ({ removed: false }),
    workspaceRoot: taskId => join(workspaces, taskId),
  };

  const models = createModels();
  const provider = scenarioProvider(recording, state);
  models.setProvider(provider);
  const model = { provider: PROVIDER, modelId: 'fixture' };

  const registry = createRegistry();
  const stubs = recording.stubs ?? [];
  if (stubs.length > 0) registry.install(stubExtension(stubs));
  const ledger = openTaskStore(new DatabaseSync(join(root, 'ledger.sqlite')));
  const tasks = installTasks(registry, {
    store: ledger, cfg: { agentId: AGENT, workspaceDir: root }, model, models, Turns,
    profiles: new Map(), blueprints: new Map(), redact: text => text, taskGit, now: () => clock.now,
    // No parent-event transport: an Orchestrator yield is not part of this slice, and the wait tool is not installed at
    // all rather than parked behind a wake nothing can deliver.
    parentEvents: false,
    scopeOfTurn: () => ({ owner: OWNER, scope: SCOPE }),
    scopeOfOwner: owner => ({ owner, scope: SCOPE }),
  });

  // A host that fails to open must not leave the process with `fetch` replaced: a later test in this process would then be
  // unable to reach anything, and a failure here would look like a network regression somewhere else.
  const optIn = new Set([tasks.orchestrator.name, tasks.worker.name, ...(tasks.waitExtension ? [tasks.waitExtension.name] : [])]);
  let harness;
  try {
    const storage = await openNodeSqliteStorage(join(root, 'harness.sqlite'));
    harness = await Harness.open(storage, {
      registry, models,
      settings: () => ({
        // The worker's own default selection excludes the opt-in Task extensions; a turn asks for them at admission.
        extensions: registry.snapshot().installed().filter(extension => !optIn.has(extension.name)),
        followUpMode: 'one-at-a-time', afterFailedRun: 'continue',
        stream: { timeoutMs: 60_000, cacheRetention: 'none' },
        // A replay is a fixed script: a provider retry would serve a second recorded answer for one failure the recording
        // never contained, so the host's retry lane is off and an error is reported as an error.
        retry: { enabled: false },
      }),
    }, context);
  } catch (error) {
    ledger.db.close();
    network.restore();
    if (ownRoot) await rm(root, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
  tasks.attach(harness);
  harness.resume();
  const turns = turnService(harness, model, undefined, 'Host replay fixture instructions.', text => text, undefined,
    tasks.orchestrator, tasks.orchestrator, () => '', undefined, models);

  const host = {
    root, dir: root, registry, ledger, tasks, harness, turns, models, model, state, clock, network,
    async submit(turn) {
      const before = state.requests.conversation;
      await turns.put(turn.id, { sessionId: SESSION, text: turn.text, workSessions: true });
      const session = await harness.snapshot(Sessions, SESSION, context);
      const conversationId = session?.conversationId;
      if (!conversationId) throw new Error('the host admitted no conversation for this turn');
      return { turnId: turn.id, conversationId, before };
    },
    async settle(conversationId, before, label) {
      // `waitForIdle` on its own can return before the run has even started, so a lane is settled once the host has
      // reached the provider at least once and the conversation is idle afterwards.
      await until(async () => state.requests.conversation > before, label);
      await (await harness.conversation(conversationId, context)).waitForIdle(context);
    },
    async rows() { return ledger.db.prepare('SELECT * FROM task_ledger WHERE scope=? ORDER BY rowid').all(SCOPE); },
    async items() { return ledger.db.prepare('SELECT * FROM task_inbox_items ORDER BY rowid').all(); },
    async execution(taskId) { return harness.snapshot(TaskExecution, taskId, context); },
    async entries(conversationId) {
      const conversation = await harness.conversation(conversationId, context);
      return (await conversation.entries({ order: 'ascending' }, 500, undefined, context)).items;
    },
  };

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await harness.close(context).catch(() => {});
    ledger.db.close();
    network.restore();
    if (ownRoot) await rm(root, { recursive: true, force: true });
  };
  if (t?.after) t.after(close);
  return host;
}

// ---------------------------------------------------------------------------------------------------------------
// One scenario, driven. The report is the evidence: it names every recorded model request, every tool call and how the
// replay handled it (`host` code with stubbed effects, or a `stub` that stands in for an effect), and the per-scenario
// counts the fixture gates on.
// ---------------------------------------------------------------------------------------------------------------

export async function runReplay(t, recording, { prepare } = {}) {
  validateRecording(recording);
  const host = await openReplayHost(t, recording);
  // A test names an injected host regression here, on the real objects the replay then drives, before any turn is admitted.
  if (prepare) await prepare(host);
  const stubbed = new Set((recording.stubs ?? []).map(stub => stub.tool));
  // Classification is decided against the host's own registry, never taken on the fixture's word.
  const installed = new Map(host.registry.snapshot().tools().map(entry => [entry.tool.name, entry.tool]));
  for (const [lane, steps] of Object.entries(recording.lanes)) {
    for (const step of steps) {
      for (const call of step.toolCalls ?? []) {
        const policy = installed.get(call.tool);
        if (call.replay === 'stub') {
          if (!stubbed.has(call.tool)) throw new ReplayFixtureError(`${recording.scenario}: ${call.tool} is stubbed with no stub.`);
          continue;
        }
        if (!policy) throw new ReplayFixtureError(`${recording.scenario}: the host installs no tool named ${call.tool}.`);
        // A tool the host itself refuses to replay may not be driven as a host call: its recorded output would stand in for
        // an effect the durable host deliberately never repeats.
        if (policy.replay !== 'safe') {
          throw new ReplayFixtureError(`${recording.scenario}: ${call.tool} is replay-${policy.replay}; the replay may not drive it.`);
        }
      }
    }
  }

  // 1. The owner's turns, admitted exactly as the turn service admits them.
  let conversationId;
  for (const turn of recording.turns) {
    const admitted = await host.submit(turn);
    conversationId = admitted.conversationId;
    await host.settle(conversationId, admitted.before, `conversation turn ${turn.id}`);
    // A retry of the same turn is the relay's own path: the same id and text, which the host must answer with the turn it
    // already admitted instead of running it again. It is driven for every scenario so a duplicate delegation shows up here.
    const seen = host.state.requests.conversation;
    const retried = await host.submit(turn);
    if (retried.conversationId !== conversationId) throw new ReplayFixtureError('the retried turn was admitted to another conversation');
    await (await host.harness.conversation(conversationId, context)).waitForIdle(context);
    if (host.state.requests.conversation !== seen) {
      throw new ReplayFixtureError(`${recording.scenario}: the retried turn ran a second model request instead of returning its receipt.`);
    }
  }

  // 2. The Task the recording delegates, dispatched by the host's own scheduler entry point and driven to its recorded
  // resting state: parked on Inbox (waiting), finished (done), or still queued.
  const [delegated] = await host.rows();
  const taskId = delegated?.id;
  if (recording.dispatch === true) {
    if (!taskId) throw new ReplayFixtureError(`${recording.scenario}: the recorded delegation created no Task to dispatch.`);
    const claimed = host.ledger.claim(host.clock.now);
    if (!claimed || claimed.id !== taskId) throw new ReplayFixtureError(`${recording.scenario}: the host did not claim the delegated Task.`);
    await host.tasks.dispatch(claimed);
    await until(async () => {
      const [current] = await host.rows();
      return current && ['waiting', 'done', 'failed', 'cancelled'].includes(current.status) ? current : undefined;
    }, `Task ${taskId} to reach ${recording.expect.taskStatus}`);
  }

  const report = await collect(host, recording, { conversationId, taskId });
  return report;
}

async function collect(host, recording, { conversationId, taskId }) {
  const rows = await host.rows();
  const items = await host.items();
  const seen = new Set();
  let duplicateTasks = 0;
  for (const row of rows) {
    const identity = `${row.title}\u0000${row.input}`;
    if (seen.has(identity)) duplicateTasks += 1;
    else seen.add(identity);
  }
  const execution = taskId ? await host.execution(taskId) : undefined;
  // What the host actually ran, read from Pi's own record rather than from the fixture: a recorded call the host never
  // dispatched, or one it dispatched twice, is exactly the difference a replay exists to show.
  const lanes = [
    { lane: 'conversation', conversationId },
    { lane: 'task', conversationId: execution?.conversationId },
  ].filter(entry => entry.conversationId !== undefined);
  const declared = new Map();
  for (const [lane, steps] of Object.entries(recording.lanes)) {
    for (const step of steps) for (const call of step.toolCalls ?? []) declared.set(`${lane}:${call.tool}`, call.replay);
  }
  const observed = [];
  const failures = [];
  for (const { lane, conversationId: id } of lanes) {
    const entries = await host.entries(id);
    const results = new Map();
    for (const entry of entries) {
      const message = entry.model?.[0];
      if (message?.role === 'toolResult') results.set(message.toolCallId, message);
    }
    for (const entry of entries) {
      const message = entry.model?.[0];
      if (message?.role !== 'assistant') continue;
      for (const block of message.content ?? []) {
        if (block.type !== 'toolCall') continue;
        const result = results.get(block.id);
        const classification = declared.get(`${lane}:${block.name}`) ?? 'unrecorded';
        // A call with no result was dispatched and has not settled: an Inbox park is exactly that, and it is evidence the
        // host ran the tool (the item exists) rather than evidence that it did not.
        observed.push({
          lane, tool: block.name, classification,
          settled: result !== undefined, isError: result?.isError === true,
        });
        if (result?.isError === true) {
          failures.push({
            lane, tool: block.name,
            text: (result.content ?? []).filter(part => part.type === 'text').map(part => part.text).join('\n').slice(0, 200),
          });
        }
      }
    }
  }
  const counts = {
    turns: recording.turns.length,
    tasks: rows.length,
    duplicateTasks,
    inboxItems: items.length,
    inboxResponses: items.filter(item => item.status === 'answered' || item.status === 'declined').length,
    // The host's own count, from the execution document the corrective-turn gate writes: a bare final earns exactly one.
    correctiveTurns: execution?.correctives ?? 0,
    unexpectedFailures: host.state.unrecorded.length + failures.length
      + observed.filter(call => call.classification === 'unrecorded').length
      + rows.filter(row => row.status === 'failed').length,
    taskStatus: taskId ? (rows.find(row => row.id === taskId)?.status ?? 'missing') : 'none',
  };
  return {
    scenario: recording.scenario,
    counts,
    modelRequests: { ...host.state.requests },
    toolCalls: observed,
    toolCallCounts: toolCallCounts(observed),
    classifications: Object.fromEntries(observed.map(call => [call.tool, call.classification])),
    // What the owner's Inbox holds, and whether anything delivered it: a replay has no live Inbox, so an item is `open`
    // with no delivery, and the report says so instead of leaving a reader to assume it.
    inbox: items.map(item => ({ kind: item.kind, status: item.status, delivered: item.delivered_at !== null })),
    taskId: taskId ?? null,
    conversationId: conversationId ?? null,
    unrecordedRequests: host.state.unrecorded.map(item => ({ ...item })),
    toolFailures: failures,
    // Counted, not assumed: `fetch` is replaced for the whole run, so a request either lands here or throws the replay.
    networkCalls: host.network.calls.length,
  };
}

function toolCallCounts(calls) {
  const counts = {};
  for (const call of calls) counts[call.tool] = (counts[call.tool] ?? 0) + 1;
  return counts;
}

// The gate. It compares only what the fixture states, so one scenario's expected Inbox use never becomes another's rule.
export function assertReplay(report, recording) {
  validateRecording(recording);
  const problems = [];
  const expect = recording.expect;
  for (const key of EXPECTED_COUNTS) {
    if (report.counts[key] !== expect[key]) problems.push(`counts.${key}: expected ${expect[key]}, host replay recorded ${report.counts[key]}`);
  }
  if (report.counts.taskStatus !== expect.taskStatus) {
    problems.push(`task status: expected ${expect.taskStatus}, host replay recorded ${report.counts.taskStatus}`);
  }
  for (const [lane, value] of Object.entries(expect.modelRequests)) {
    if ((report.modelRequests[lane] ?? 0) !== value) {
      problems.push(`model requests (${lane}): expected ${value}, host replay recorded ${report.modelRequests[lane] ?? 0}`);
    }
  }
  for (const [tool, value] of Object.entries(expect.toolCalls)) {
    const actual = report.toolCallCounts[tool] ?? 0;
    if (actual !== value) problems.push(`tool calls (${tool}): expected ${value}, host replay recorded ${actual}`);
  }
  if (report.networkCalls !== 0) problems.push(`the replay made ${report.networkCalls} network requests; it must make none`);
  if (problems.length > 0) {
    throw new ReplayMismatch(`${recording.scenario}: host replay did not match its fixture.\n  ${problems.join('\n  ')}`, report);
  }
  return report;
}
