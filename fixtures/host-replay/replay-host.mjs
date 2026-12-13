import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import tls from 'node:tls';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, getCurrentSystemMessage } from '@earendil-works/pi-ai';
import { Harness, LiveDoc, createRegistry, defineDocFamily, defineExtension, defineTool } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { key } from '../../src/relay-config.mjs';
import { promptFingerprint } from '../../src/prompt-evidence.mjs';
import { openTaskStore } from '../../src/task-store.mjs';
import { installTasks } from '../../src/task-tools.mjs';
import { Sessions, turnService } from '../../src/worker.mjs';

// #90 "Host replay", the offline slice: drive *this* host - the real Pi Durable Harness, the real turn admission, the real
// Task orchestrator and worker tools, the real ledger - with recorded model outputs and stubbed effects. Nothing here is a
// behavioral evaluation: the model's answers are fixed recordings, so a difference between two runs is a difference in the
// host, never in what a model decided. The evaluation lane (#90 scope 5) is deliberately not this file.
//
// What is real, and therefore what a failure means:
//   * `Harness.open` on a real SQLite storage, `turnService().put` for admission (including the relay's retry of the same
//     turn), the task orchestrator/worker extensions, the ledger, the run/park/finish state machine, the corrective-turn
//     gate and the execution watcher.
// What is recorded:
//   * Every assistant message the host is served, per lane (`conversation`, and the Task child's own `task` lane). A
//     recording must be *consumed completely*: a step nobody served means the host stopped short of what the fixture says,
//     and an answer the recording does not hold means it went further. Both fail.
// What is stubbed, and named as such in the report rather than left implicit:
//   * Effects outside the pod's own bookkeeping: a shell command (`bash`), and any tool the recording declares under
//     `stubs`. A stub keeps the tool's name and parameters, so the host still offers it, and returns the recorded result
//     instead of performing the effect. Classification is read from the *installed implementation*: only an extension the
//     replay itself installed can be `stub`, and a stub may never be recorded as `host`. A `host` call must resolve to a tool
//     the host installs whose durable replay policy is `safe`.
// Not present by construction: a provider request (`fauxProvider` answers in-process), a relay, a live Inbox, a socket. A
// process-wide guard replaces `fetch` and the `node:http`/`https`/`net`/`tls` entry points for the duration of each replay,
// counts every attempt, and restores the exact originals when the innermost replay closes - including when a host fails to
// open, and including two replays that overlap inside one test.
//
// Raw recordings are private and are not in this repository: the three recordings under `recordings/` are synthetic,
// reviewed fixtures written for this test, and `validateRecording` refuses a file that claims to carry a private transcript.

export const REPLAY_SCHEMA = 'manolo.host-replay/v1';
export const RECORDINGS = join(import.meta.dirname, 'recordings');
export const LANES = ['conversation', 'task'];
export const STUB_EXTENSION = 'host-replay-stub-effects';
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
  'tasks', 'duplicateTasks', 'inboxItems', 'inboxResponses', 'correctiveTurns', 'unexpectedFailures', 'turns',
];
// How long the host must stay quiet after it reaches its resting state. A parked run makes no further request; a run that
// keeps talking after the fixture's last step is a host that went further than the recording says.
const QUIET_MS = 150;
// The one Task tool whose effect suspends the execution: `post_inbox` stores the item and yields the run on the signal
// (`src/task-tools.mjs`), so it is the only dispatched call the host may leave without a result.
const PARKING_TOOL = 'post_inbox';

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
const TaskRun = index('manolo.task-run');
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
// records nothing, or an expectation the report cannot answer all fail closed instead of producing an empty pass. The
// expectation map has to be complete enough to be falsifiable: an empty `toolCalls` or `modelRequests` would compare nothing.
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
  const interfaceTools = new Set();
  for (const [lane, steps] of Object.entries(recording.lanes)) {
    for (const step of steps) {
      for (const call of step.toolCalls ?? []) {
        interfaceTools.add(call.tool);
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
  if (expect.turns !== recording.turns.length) {
    throw new ReplayFixtureError(`${where}.expect.turns is ${expect.turns} but the fixture records ${recording.turns.length} turn(s).`);
  }
  if (typeof expect.taskStatus !== 'string' || !expect.taskStatus) throw new ReplayFixtureError(`${where}.expect.taskStatus is required.`);
  for (const field of ['modelRequests', 'toolCalls']) {
    if (!isObject(expect[field]) || Object.keys(expect[field]).length === 0) {
      throw new ReplayFixtureError(`${where}.expect.${field} must state at least one expectation; an empty map compares nothing.`);
    }
    for (const [key, value] of Object.entries(expect[field])) {
      if (!Number.isSafeInteger(value) || value < 0) throw new ReplayFixtureError(`${where}.expect.${field}.${key} must be a count.`);
    }
  }
  for (const lane of Object.keys(recording.lanes)) {
    if (!(lane in expect.modelRequests)) throw new ReplayFixtureError(`${where}.expect.modelRequests must count the "${lane}" lane.`);
  }
  for (const tool of interfaceTools) {
    if (!(tool in expect.toolCalls)) throw new ReplayFixtureError(`${where}.expect.toolCalls must count every recorded tool, including ${tool}.`);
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
    name: STUB_EXTENSION,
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

// ---------------------------------------------------------------------------------------------------------------
// The process-wide network guard. It is one object for the process, not one per replay: two replays that overlap inside one
// test each capture their own "original" if the guard is per-replay, and the second close restores the first replay's
// patched function instead of the real one. Depth counting makes the innermost close restore the exact originals, and every
// attempt is recorded so an accidental path is evidence in the report rather than only a thrown error.
// ---------------------------------------------------------------------------------------------------------------

const GUARD = {
  original: {
    fetch: globalThis.fetch,
    httpRequest: http.request, httpGet: http.get,
    httpsRequest: https.request, httpsGet: https.get,
    netConnect: net.connect, netCreateConnection: net.createConnection,
    socketConnect: net.Socket.prototype.connect,
    tlsConnect: tls.connect,
  },
  depth: 0,
  attempts: [],
};

const blocked = (label, target) => {
  const at = target === undefined ? '' : ` to ${String(target)}`;
  GUARD.attempts.push({ label, at });
  return new Error(`host replay made a ${label} network attempt${at}`);
};

function installNetworkGuard() {
  GUARD.depth += 1;
  if (GUARD.depth > 1) return;
  const deny = (label, original) => {
    const patched = function (target, ...rest) {
      throw blocked(label, typeof target === 'string' ? target : target?.host ?? target?.path);
    };
    patched.original = original;
    return patched;
  };
  globalThis.fetch = async (input) => { throw blocked('fetch', typeof input === 'string' ? input : input?.url); };
  http.request = deny('http.request', GUARD.original.httpRequest);
  http.get = deny('http.get', GUARD.original.httpGet);
  https.request = deny('https.request', GUARD.original.httpsRequest);
  https.get = deny('https.get', GUARD.original.httpsGet);
  net.connect = deny('net.connect', GUARD.original.netConnect);
  net.createConnection = deny('net.createConnection', GUARD.original.netCreateConnection);
  net.Socket.prototype.connect = deny('net.Socket.connect', GUARD.original.socketConnect);
  tls.connect = deny('tls.connect', GUARD.original.tlsConnect);
}

function restoreNetworkGuard() {
  GUARD.depth = Math.max(0, GUARD.depth - 1);
  if (GUARD.depth > 0) return;
  globalThis.fetch = GUARD.original.fetch;
  http.request = GUARD.original.httpRequest;
  http.get = GUARD.original.httpGet;
  https.request = GUARD.original.httpsRequest;
  https.get = GUARD.original.httpsGet;
  net.connect = GUARD.original.netConnect;
  net.createConnection = GUARD.original.netCreateConnection;
  net.Socket.prototype.connect = GUARD.original.socketConnect;
  tls.connect = GUARD.original.tlsConnect;
}

// What one replay caused, not what the process has seen: attempts accumulate across replays in one process.
const networkAttemptsSince = baseline => GUARD.attempts.length - baseline;

function scenarioProvider(recording, state) {
  const faux = fauxProvider({
    provider: PROVIDER,
    models: [{ id: 'fixture', name: 'fixture', reasoning: false, input: ['text'] }],
  });
  const answer = ({ messages }) => {
    const instructions = getCurrentSystemMessage(messages)?.sections?.instructions ?? '';
    const lane = instructions.includes(TASK_CHILD_MARKER) ? 'task' : 'conversation';
    const fp = promptFingerprint(messages);
    state.compositions[lane] = { promptSha256: fp.prompt.sha256, toolsSha256: fp.tools.sha256 };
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

// How the host actually offers one tool name: the extension that registered it is the evidence, not the fixture's label.
function installMap(registry) {
  const map = new Map();
  for (const entry of registry.snapshot().tools()) map.set(entry.tool.name, { tool: entry.tool, extension: entry.extension.name });
  return map;
}

export async function openReplayHost(t, recording, { dir } = {}) {
  validateRecording(recording);
  const root = dir ?? await mkdtemp(join(tmpdir(), 'manolo-host-replay-'));
  const ownRoot = dir === undefined;
  const clock = { now: 1_700_000_000_000 };
  const networkBaseline = GUARD.attempts.length;
  installNetworkGuard();
  const state = {
    requests: { conversation: 0, task: 0 }, consumed: { conversation: 0, task: 0 },
    compositions: {},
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
  let ledger;
  let harness;
  // Released exactly once per open, whatever path gets here. The guard is released even if the harness refuses to close: the
  // next test in this process must get its globals back.
  let released = false;
  const release = async () => {
    if (released) return;
    released = true;
    try { if (harness) await harness.close(context).catch(() => {}); }
    finally {
      try { ledger?.db.close(); } finally {
        restoreNetworkGuard();
        if (ownRoot) await rm(root, { recursive: true, force: true }).catch(() => {});
      }
    }
  };
  try {
    ledger = openTaskStore(new DatabaseSync(join(root, 'ledger.sqlite')));
    const tasks = installTasks(registry, {
      store: ledger, cfg: { agentId: AGENT, workspaceDir: root }, model, models, Turns,
      profiles: new Map(), blueprints: new Map(), redact: text => text, taskGit, now: () => clock.now,
      // No parent-event transport: an Orchestrator yield is not part of this slice, and the wait tool is not installed at
      // all rather than parked behind a wake nothing can deliver.
      parentEvents: false,
      scopeOfTurn: () => ({ owner: OWNER, scope: SCOPE }),
      scopeOfOwner: owner => ({ owner, scope: SCOPE }),
    });
    const optIn = new Set([tasks.orchestrator.name, tasks.worker.name, ...(tasks.waitExtension ? [tasks.waitExtension.name] : [])]);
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
    tasks.attach(harness);
    harness.resume();
    const turns = turnService(harness, model, undefined, 'Host replay fixture instructions.', text => text, undefined,
      tasks.orchestrator, tasks.orchestrator, () => '', undefined, models);

    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      await release();
    };
    const host = {
      root, dir: root, registry, ledger, tasks, harness, turns, models, model, state, clock, close,
      get networkAttempts() { return networkAttemptsSince(networkBaseline); },
      get softwareAttempts() { return GUARD.attempts.slice(networkBaseline); },
      async submit(turn) {
        const before = state.requests.conversation;
        // The receipt the host returns is part of the evidence: a retry has to answer with the turn it already admitted, not
        // with a fresh status, so the caller keeps it.
        const status = await turns.put(turn.id, { sessionId: SESSION, text: turn.text, workSessions: true });
        const session = await harness.snapshot(Sessions, SESSION, context);
        const conversationId = session?.conversationId;
        if (!conversationId) throw new Error('the host admitted no conversation for this turn');
        return { turnId: turn.id, conversationId, before, status };
      },
      async settle(conversationId, before, label) {
        // `waitForIdle` on its own can return before the run has even started, so a lane is settled once the host has
        // reached the provider at least once and the conversation is idle afterwards.
        await until(async () => state.requests.conversation > before, label);
        await (await harness.conversation(conversationId, context)).waitForIdle(context);
      },
      // Every obligation the ledger holds, whatever scope it was filed under: a row written outside this Conversation's
      // scope is still a Task the host created, and a scope-filtered read would hide exactly that regression.
      async rows() { return ledger.db.prepare('SELECT * FROM task_ledger ORDER BY rowid').all(); },
      async items() { return ledger.db.prepare('SELECT * FROM task_inbox_items ORDER BY rowid').all(); },
      async execution(taskId) { return harness.snapshot(TaskExecution, taskId, context); },
      async run(conversationId) { return harness.snapshot(TaskRun, conversationId, context); },
      async entries(conversationId) {
        const conversation = await harness.conversation(conversationId, context);
        return (await conversation.entries({ order: 'ascending' }, 500, undefined, context)).items;
      },
      async live(conversationId) { return harness.snapshot(LiveDoc, conversationId, context); },
    };

    if (t?.after) t.after(close);
    return host;
  } catch (error) {
    // A host that fails to open must not leave the process with globals replaced.
    await release();
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// One scenario, driven. The report is the evidence: it names every recorded model request, every tool call and how the
// replay handled it (`host` code with stubbed effects, or a `stub` that stands in for an effect), the host's own durable
// suspension state, and the per-scenario counts the fixture gates on. It is closed before returning, so it restores the
// process globals whether or not it succeeded.
// ---------------------------------------------------------------------------------------------------------------

export async function runReplay(t, recording, { prepare } = {}) {
  validateRecording(recording);
  const host = await openReplayHost(t, recording);
  try {
    // A test names an injected host regression here, on the real objects the replay then drives, before any turn is admitted.
    if (prepare) await prepare(host);
    const stubbed = new Set((recording.stubs ?? []).map(stub => stub.tool));
    const installed = installMap(host.registry);
    for (const [lane, steps] of Object.entries(recording.lanes)) {
      for (const step of steps) {
        for (const call of step.toolCalls ?? []) {
          const entry = installed.get(call.tool);
          if (call.replay === 'stub') {
            if (!stubbed.has(call.tool)) throw new ReplayFixtureError(`${recording.scenario}: ${call.tool} is stubbed with no stub.`);
            if (entry?.extension !== STUB_EXTENSION) {
              throw new ReplayFixtureError(`${recording.scenario}: ${call.tool} is classified "stub" but the installed implementation is ${entry ? `provided by ${entry.extension}` : 'missing'}.`);
            }
            continue;
          }
          if (!entry) throw new ReplayFixtureError(`${recording.scenario}: the host installs no tool named ${call.tool}.`);
          // The installed implementation decides: a name the replay stubbed can never be evidence of host behaviour.
          if (entry.extension === STUB_EXTENSION) {
            throw new ReplayFixtureError(`${recording.scenario}: ${call.tool} is a replay stub, so it may not be classified "host".`);
          }
          // A tool the host itself refuses to replay may not be driven as a host call: its recorded output would stand in for
          // an effect the durable host deliberately never repeats.
          if (entry.tool.replay !== 'safe') {
            throw new ReplayFixtureError(`${recording.scenario}: ${call.tool} is replay-${entry.tool.replay}; the replay may not drive it.`);
          }
        }
      }
    }

    // 1. The owner's turns, admitted exactly as the turn service admits them, then retried under the same turn id.
    let conversationId;
    const receipts = [];
    for (const turn of recording.turns) {
      const admitted = await host.submit(turn);
      conversationId = admitted.conversationId;
      await host.settle(conversationId, admitted.before, `conversation turn ${turn.id}`);
      const seen = host.state.requests.conversation;
      // The admission the host already holds, read from its own document: a retry must answer with *this* turn and add
      // nothing, whatever the returned status object happens to say.
      const admittedTurn = await host.harness.snapshot(Turns, turn.id, context);
      if (!admittedTurn?.submissionId) throw new ReplayFixtureError(`${recording.scenario}: the host recorded no submission for turn ${turn.id}.`);
      const retried = await host.submit(turn);
      if (retried.conversationId !== conversationId) throw new ReplayFixtureError('the retried turn was admitted to another conversation');
      await (await host.harness.conversation(conversationId, context)).waitForIdle(context);
      if (host.state.requests.conversation !== seen) {
        throw new ReplayFixtureError(`${recording.scenario}: the retried turn ran a second model request instead of returning its receipt.`);
      }
      const afterRetry = await host.harness.snapshot(Turns, turn.id, context);
      if (afterRetry?.submissionId !== admittedTurn.submissionId) {
        throw new ReplayFixtureError(`${recording.scenario}: the retried turn minted a second submission (${afterRetry?.submissionId} vs ${admittedTurn.submissionId}).`);
      }
      // The receipt must be the turn's own settled status, not a fresh or degraded one. A retry that answers "failed", or
      // "pending" for a turn the host has already settled, is a lost receipt and is caught here rather than by a count.
      const settled = await host.turns.get(turn.id);
      const identity = status => ({ status: status?.status, text: status?.text });
      if (JSON.stringify(identity(retried.status)) !== JSON.stringify(identity(settled))) {
        throw new ReplayFixtureError(`${recording.scenario}: the retried turn returned a different receipt (${JSON.stringify(identity(retried.status))} vs ${JSON.stringify(identity(settled))}).`);
      }
      if (settled?.status !== 'done') {
        throw new ReplayFixtureError(`${recording.scenario}: the host did not settle turn ${turn.id} (${settled?.status}).`);
      }
      receipts.push({ turnId: turn.id, status: settled.status, submissionId: admittedTurn.submissionId });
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
      // The ledger is half the state; the other half is the host's own run document. A parked execution is suspended there,
      // and a finished one has no live run left. Waiting for that, and then for the host to stay quiet, makes a run that
      // keeps talking after the fixture's last step visible instead of a race the reporter happens to win.
      await quiescent(host, taskId);
    } else if (taskId) {
      await quiescent(host, taskId);
    }

    const report = await collect(host, recording, { conversationId, taskId, receipts });
    if (host.networkAttempts !== 0) {
      throw new ReplayFixtureError(`${recording.scenario}: the replay made ${host.networkAttempts} network attempt(s): ${JSON.stringify(host.softwareAttempts)}`);
    }
    return report;
  } finally {
    await host.close();
  }
}

// The host's own resting state, read from the documents it writes rather than from the ledger row alone.
async function quiescent(host, taskId) {
  const execution = await host.execution(taskId);
  if (!execution?.conversationId) return;
  const requests = () => host.state.requests.conversation + host.state.requests.task;
  const seen = requests();
  await until(async () => {
    const live = await host.live(execution.conversationId);
    if (!live?.run) return true;
    const run = await host.run(execution.conversationId);
    return run?.yielded !== undefined && run.state === 'parked' ? true : undefined;
  }, `Task ${taskId} to rest`);
  // Then the quiet window: the run is either gone or parked, so any further model request in it is a host that went further
  // than the recording. It has to be *stable*, not merely quiet once: a single fixed sleep races a slow host, and a race is
  // how a broken park passed as a good one.
  let stable = 0;
  let last = requests();
  for (let waited = 0; waited < 2_000 && stable < 2; waited += QUIET_MS) {
    await sleep(QUIET_MS);
    const now = requests();
    if (now !== last) { last = now; stable = 0; } else { stable += 1; }
  }
  if (last !== seen) {
    // The provider already recorded the unrecorded request it was asked for; this only makes the *reason* explicit.
    host.state.unrecorded.push({ lane: 'task', position: host.state.consumed.task ?? 0, request: last, afterRest: true });
  }
}

async function collect(host, recording, { conversationId, taskId, receipts }) {
  // Every obligation the ledger holds, not only the ones filed under this scenario's scope: a duplicate written outside it is
  // still a Task the host created.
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
  const run = execution?.conversationId ? await host.run(execution.conversationId) : undefined;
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
  const installed = installMap(host.registry);
  const observed = [];
  const failures = [];
  const unaccounted = [];
  for (const { lane, conversationId: id } of lanes) {
    const entries = await host.entries(id);
    const results = new Map();
    for (const entry of entries) {
      const message = entry.model?.[0];
      if (message?.role === 'toolResult') results.set(message.toolCallId, message);
    }
    const dispatched = [];
    for (const entry of entries) {
      const message = entry.model?.[0];
      if (message?.role !== 'assistant') continue;
      for (const block of message.content ?? []) {
        if (block.type !== 'toolCall') continue;
        const result = results.get(block.id);
        const entryForTool = installed.get(block.name);
        // Classification is the installed implementation's, not the fixture's word: only the replay's own stub extension can
        // be a stub, and anything else the host offers is host code.
        const classification = entryForTool === undefined ? 'unknown-tool'
          : entryForTool.extension === STUB_EXTENSION ? 'stub' : 'host';
        const wanted = declared.get(`${lane}:${block.name}`);
        if (wanted !== undefined && wanted !== classification) {
          failures.push({ lane, tool: block.name, kind: 'classification_mismatch', text: `recorded ${wanted}, installed ${classification}` });
        }
        dispatched.push({ id: block.id, lane, tool: block.name, classification, settled: result !== undefined, isError: result?.isError === true });
        if (result?.isError === true) {
          failures.push({
            lane, tool: block.name, kind: 'tool_error',
            text: (result.content ?? []).filter(part => part.type === 'text').map(part => part.text).join('\n').slice(0, 200),
          });
        }
      }
    }
    // A dispatched call with no result must be explained by the host's own durable suspension, and only the one call that
    // suspends the run can be: the Task lane's Inbox tool. A park elsewhere in the replay is not evidence for another lane's
    // call, so a dropped `create_task` result is still an unaccounted result while the child sits parked. The run document
    // names the item it waits for, and that item must be a real open Inbox row for this Task.
    const parkedItem = items.find(item => item.id === run?.itemId && item.status === 'open' && item.task_id === taskId);
    const suspended = run?.yielded !== undefined && run.state === 'parked' && parkedItem !== undefined;
    const unsettled = dispatched.filter(call => !call.settled);
    if (unsettled.length > 0) {
      const explained = suspended && lane === 'task' && unsettled.length === 1 && unsettled[0].tool === PARKING_TOOL;
      if (!explained) {
        for (const call of unsettled) {
          unaccounted.push({ lane: call.lane, tool: call.tool, id: call.id, yielded: run?.yielded ?? null, runState: run?.state ?? null });
        }
      }
    }
    observed.push(...dispatched);
  }
  const counts = {
    // Measured, not echoed from the fixture: the turns the host actually settled with a receipt.
    turns: receipts.filter(receipt => receipt.status === 'done').length,
    tasks: rows.length,
    duplicateTasks,
    inboxItems: items.length,
    inboxResponses: items.filter(item => item.status === 'answered' || item.status === 'declined').length,
    // The host's own count, from the execution document the corrective-turn gate writes: a bare final earns exactly one.
    correctiveTurns: execution?.correctives ?? 0,
    unexpectedFailures: host.state.unrecorded.length + failures.length + unaccounted.length
      + rows.filter(row => row.status === 'failed').length,
    taskStatus: taskId ? (rows.find(row => row.id === taskId)?.status ?? 'missing') : 'none',
  };
  const unconsumed = Object.entries(recording.lanes)
    .map(([lane, steps]) => ({ lane, recorded: steps.length, served: host.state.consumed[lane] ?? 0 }))
    .filter(entry => entry.served !== entry.recorded);
  return {
    scenario: recording.scenario,
    counts,
    compositions: { ...host.state.compositions },
    modelRequests: { ...host.state.requests },
    toolCalls: observed,
    toolCallCounts: toolCallCounts(observed),
    classifications: Object.fromEntries(observed.map(call => [call.tool, call.classification])),
    // The host's own durable suspension, so "it parked" is read from the run document instead of inferred from a missing
    // tool result.
    suspension: execution?.conversationId
      ? { yielded: run?.yielded ?? null, itemId: run?.itemId ?? null, runState: run?.state ?? null }
      : null,
    unaccountedResults: unaccounted,
    unconsumedOutputs: unconsumed,
    receipts,
    // What the owner's Inbox holds, and whether anything delivered it: a replay has no live Inbox, so an item is `open`
    // with no delivery, and the report says so instead of leaving a reader to assume it.
    inbox: items.map(item => ({ kind: item.kind, status: item.status, delivered: item.delivered_at !== null })),
    taskId: taskId ?? null,
    conversationId: conversationId ?? null,
    unrecordedRequests: host.state.unrecorded.map(item => ({ ...item })),
    toolFailures: failures,
    // Counted, not assumed: the guard replaces the network entry points for the whole run, so an attempt either lands here
    // or throws inside the replay.
    networkCalls: host.networkAttempts,
    networkAttempts: host.softwareAttempts.map(attempt => ({ ...attempt })),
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
  // Invariants every scenario holds, whatever it expects.
  if (report.networkCalls !== 0) problems.push(`the replay made ${report.networkCalls} network attempt(s); it must make none`);
  if (report.unconsumedOutputs.length > 0) {
    problems.push(`the recording was not fully consumed: ${report.unconsumedOutputs.map(entry => `${entry.lane} served ${entry.served} of ${entry.recorded}`).join(', ')}`);
  }
  if (report.unaccountedResults.length > 0) {
    problems.push(`${report.unaccountedResults.length} dispatched tool call(s) have no result and no durable suspension: ${report.unaccountedResults.map(call => `${call.lane}:${call.tool}`).join(', ')}`);
  }
  if (problems.length > 0) {
    throw new ReplayMismatch(`${recording.scenario}: host replay did not match its fixture.\n  ${problems.join('\n  ')}`, report);
  }
  return report;
}
