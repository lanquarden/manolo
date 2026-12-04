import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { Harness, LiveDoc, createRegistry, defineDocFamily, defineExtension, defineTool } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { key } from '../src/relay-config.mjs';
import { machineUpdateOnlyRun, placedUserInput } from '../src/run-inputs.mjs';
import { openTaskStore } from '../src/task-store.mjs';
import { TASK_UPDATE_KIND } from '../src/task-update.mjs';
import { installTasks } from '../src/task-tools.mjs';
import { installWorkSessions } from '../src/work-sessions.mjs';
import { installRuntimeTools } from '../src/worker-runtime.mjs';
import { Sessions, turnService } from '../src/worker.mjs';

// Which input a root turn's tools take their authority from when the run holds more than one (src/run-inputs.mjs). Pi
// places an Orchestrator Task update into the same run as the owner's turn, and a run that survived an abort is joined by
// the owner's next input, so the fences in `src/work-sessions.mjs`, `src/task-tools.mjs` and `src/worker-runtime.mjs` read
// the run's one real input by identity instead of assuming a single input. Here the whole pod is real - Pi Durable on a
// file, the real work-session extension, the real Task orchestrator against the real ledger, and the real in-pod runtime
// tool - and only the model is scripted, so what is asserted is the authority each tool resolved:
//
//   1. A steered update leaves the busy owner turn's three tools authorized, and authority is the owner's submission.
//   2. A queued update placed ahead of the owner's next input (after abort and reopen) leaves them authorized too.
//   3. An update-only run, two real inputs, and a spoofed update-shaped input authorize none of them.
const agent = 'agent';
const session = key('web-session', 'owner', agent);
const taskId = 'a'.repeat(32);
const outcome = { taskId, status: 'done', title: 'Review the ledger', summary: 'The review task finished.' };

// Pi's own turn-index document, defined exactly as `src/worker.mjs` does. A test reads what the real turn service wrote.
const Turns = defineDocFamily({ kind: 'manolo.turns', scope: 'session', version: 1, family: true, initial: () => ({}), checkpointWhen: () => true });

async function until(check, label, timeout = 10_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(10);
  }
  assert.fail(`Timed out: ${label}`);
}

const idle = async (pod, conversationId) => {
  const conversation = await pod.harness.conversation(conversationId, context);
  await conversation.waitForIdle(context);
};

const toolResults = async (pod, conversationId) => {
  const conversation = await pod.harness.conversation(conversationId, context);
  const page = await conversation.entries({ order: 'ascending' }, 500, undefined, context);
  return page.items.flatMap(item => (item.model ?? []).filter(message => message.role === 'toolResult').map(message => ({
    name: message.toolName,
    isError: message.isError,
    text: (message.content ?? []).filter(block => block.type === 'text').map(block => block.text).join('\n'),
  })));
};

const one = (results, name) => {
  const found = results.filter(entry => entry.name === name);
  assert.equal(found.length, 1, `expected one ${name} result, found ${found.length}`);
  return found[0];
};

const issuedCalls = messages => messages.filter(message => message.role === 'assistant')
  .flatMap(message => message.content ?? []).filter(block => block.type === 'toolCall').map(block => block.name);

// A model that issues the given tool calls once each, in order, then answers. The order is read from the context, so it is
// the same decision a model makes after seeing the previous result.
function stepScript(steps, final = 'authority checked') {
  return ({ messages }) => {
    const issued = issuedCalls(messages);
    const next = steps.find(step => !issued.includes(step.name));
    return next
      ? fauxAssistantMessage(fauxToolCall(next.name, next.args ?? {}), { stopReason: 'toolUse' })
      : fauxAssistantMessage(final);
  };
}

const inspect = { name: 'inspect_manolo' };
const getTask = { name: 'get_task', args: { id: 'b'.repeat(32) } };
const runtime = { name: 'runtime_exec', args: { target: 'beast', command: 'hostname' } };
const probe = { name: 'probe' };

// The faux provider appends the current script on every stream call, exactly as `createWorkerModels`' fixture does, so one
// script closure can change its answer between runs (the reopen case) without replacing the model.
function scriptedModels(script) {
  const faux = fauxProvider({ provider: 'manolo-fixture', models: [{ id: 'fixture', name: 'fixture', reasoning: true, input: ['text'] }] });
  const answer = async ({ messages }, options) => script({ messages, issued: issuedCalls(messages), options });
  const provider = { ...faux.provider };
  for (const method of ['stream', 'streamSimple']) {
    provider[method] = (...args) => {
      faux.appendResponses([answer]);
      return faux.provider[method](...args);
    };
  }
  const models = createModels();
  models.setProvider(provider);
  return { models, model: { provider: provider.id, modelId: 'fixture' } };
}

async function createPod(t, script) {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-steer-authority-'));
  const registry = createRegistry();
  // `hold` is the test's control over "busy": the tool round ends when the test says so, and an abort can land while a
  // steer is still queued. `probe` reports the live run the fence is about to read.
  const hold = { entered: Promise.withResolvers(), released: Promise.withResolvers() };
  registry.install(defineExtension({
    name: 'steer-authority-fixture',
    tools: [
      defineTool({
        name: 'hold', callers: ['model'], replay: 'unsafe', description: 'Hold this tool round until the test releases it',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        execute: async () => {
          hold.entered.resolve();
          await hold.released.promise;
          return { output: [{ type: 'text', text: 'released' }] };
        },
      }),
      defineTool({
        name: 'probe', callers: ['model'], replay: 'safe', description: 'Report the live run inputs and tool slots',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        execute: async (_args, api) => {
          const live = await api.snapshot(LiveDoc, api.conversationId, context);
          return { output: [{ type: 'text', text: JSON.stringify({
            inputs: live?.run?.inputs ?? [], tasks: (live?.tools ?? []).map(slot => slot.taskId),
          }) }] };
        },
      }),
    ],
  }));

  const { models, model } = scriptedModels(script);
  const runtimeCalls = [];
  installRuntimeTools(registry, {
    execute: async args => {
      runtimeCalls.push(args);
      return { status: 'completed', output: 'beast\n', exitCode: 0, timedOut: false };
    },
  });
  const work = installWorkSessions(registry, {
    cfg: { agentId: agent, codingTools: true }, model, Turns, redact: text => text, blueprints: new Map(), childTools: () => [],
  });
  const db = new DatabaseSync(join(dir, 'tasks.sqlite'));
  const store = openTaskStore(db);
  const tasks = installTasks(registry, {
    store, scopeOfTurn: () => ({ owner: 'owner', scope: 'scope' }), cfg: { agentId: agent }, model, models, Turns,
    redact: text => text, blueprints: new Map(), profiles: new Map(), now: () => Date.now(),
  });

  const pod = { dir, registry, models, model, hold, runtimeCalls, work, tasks, store, db, harness: undefined, turns: undefined };
  pod.path = join(dir, 'pi.sqlite');
  pod.open = async () => {
    pod.harness = await Harness.open(await openNodeSqliteStorage(pod.path), { registry, models }, context);
    pod.harness.resume();
    // The runtime half is enabled so an admission with `runtimes` writes that submission's own RuntimeAccess slot.
    pod.turns = turnService(pod.harness, model, undefined, 'Steer authority fixture instructions.',
      text => text, {}, work.extension, tasks.orchestrator, () => '');
    work.attach(pod.harness);
    tasks.attach(pod.harness);
    return pod;
  };
  t.after(async () => {
    hold.released.resolve();
    if (pod.harness) await pod.harness.close(context).catch(() => {});
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  return pod.open();
}

const conversationOf = async pod => {
  const found = await pod.harness.snapshot(Sessions, session, context);
  assert.ok(found?.conversationId, 'the admitted turn created a conversation');
  return found.conversationId;
};

const turnRecord = (pod, id) => pod.harness.snapshot(Turns, id, context);

const admitOwnerTurn = async (pod, { id = 'turn-owner', text = 'fixture:hold', runtimes = ['beast'] } = {}) => {
  await pod.turns.put(id, { sessionId: session, text, workSessions: true, runtimes });
  return conversationOf(pod);
};

// Admit a steer Pi itself places into the busy run, bypassing the turn service: the shapes a fence must not trust are
// exactly the ones another admission path could put in the run.
const steer = async (pod, conversationId, submission) => {
  // The handle is opened before the commit: a harness call inside its own commit callback would wait on that commit.
  const conversation = await pod.harness.conversation(conversationId, context);
  return pod.harness.commit(tx => conversation.admit(tx, { type: 'input', whenBusy: 'steer', ...submission }), context);
};

test('a Task update steered into a busy owner turn leaves that turn\'s tools authorized', { timeout: 30_000 }, async t => {
  const pod = await createPod(t, stepScript([{ name: 'hold' }, probe, inspect, getTask, runtime]));
  const conversationId = await admitOwnerTurn(pod);
  await pod.hold.entered.promise;
  const update = await pod.turns.taskUpdate({ sessionId: session, conversationId, eventId: 'manolo.task-update:ledger:busy', outcome });
  const owner = await turnRecord(pod, 'turn-owner');
  assert.ok(owner?.submissionId !== undefined);

  pod.hold.released.resolve();
  await idle(pod, conversationId);
  const results = await toolResults(pod, conversationId);

  // The steer really was placed into the owner's run, after the owner's own input.
  const live = JSON.parse(one(results, 'probe').text);
  assert.deepEqual(live.inputs, [owner.submissionId, update.submissionId]);

  // Work sessions resolved the owner's turn, not the update's request and not a missing one.
  const work = one(results, 'inspect_manolo');
  assert.equal(work.isError, false, work.text);
  assert.equal(JSON.parse(work.text).capabilities.workSessions.target, 'pod');
  // The Task tool resolved the owner's scope too: an unknown Task is its own answer, not "not available".
  const task = one(results, 'get_task');
  assert.equal(task.isError, true);
  assert.deepEqual(JSON.parse(task.text), { error: 'No such task.' });
  // Runtime authority is the owner's submission's slot, and the command ran under the owner's turn id.
  assert.equal(one(results, 'runtime_exec').isError, false);
  assert.equal(pod.runtimeCalls.length, 1);
  assert.equal(pod.runtimeCalls[0].turn, 'turn-owner');
  assert.equal(pod.runtimeCalls[0].target, 'beast');
});

test('a queued update placed ahead of the owner\'s next input leaves the owner\'s tools authorized', { timeout: 30_000 }, async t => {
  let phase = 'hold';
  const pod = await createPod(t, ({ messages }) => {
    const issued = issuedCalls(messages);
    if (phase === 'hold' && !issued.includes('hold')) return fauxAssistantMessage(fauxToolCall('hold', {}), { stopReason: 'toolUse' });
    if (phase === 'hold') return fauxAssistantMessage('held');
    return stepScript([probe, inspect, getTask, runtime])({ messages });
  });
  const conversationId = await admitOwnerTurn(pod);
  await pod.hold.entered.promise;
  // A steer queued while busy is `onAbort: keep`, so aborting the run leaves it in the inbox rather than withdrawing it.
  const update = await pod.turns.taskUpdate({ sessionId: session, conversationId, eventId: 'manolo.task-update:ledger:held', outcome });
  const conversation = await pod.harness.conversation(conversationId, context);
  // Abort the run while the update is queued; the held tool round ends with it rather than before it.
  const aborting = conversation.abort(context);
  pod.hold.released.resolve();
  await aborting;
  await idle(pod, conversationId);
  assert.equal((await toolResults(pod, conversationId)).filter(result => result.name === 'inspect_manolo').length, 0,
    'the aborted run never reached the authority tools');

  // Reopen the pod, then have the owner speak again: Pi places the kept update first, oldest first, and the new input
  // joins the same run behind it.
  await pod.harness.close(context);
  await pod.open();
  phase = 'new-run';
  await pod.turns.put('turn-next', { sessionId: session, text: 'fixture:hold', workSessions: true, runtimes: ['beast'] });
  await idle(pod, conversationId);
  const next = await turnRecord(pod, 'turn-next');
  assert.ok(next?.submissionId !== undefined);

  const results = await toolResults(pod, conversationId);
  const live = JSON.parse(one(results, 'probe').text);
  assert.deepEqual(live.inputs, [update.submissionId, next.submissionId], 'the held update is placed ahead of the real input');

  const work = one(results, 'inspect_manolo');
  assert.equal(work.isError, false, work.text);
  assert.equal(JSON.parse(work.text).identity.id, agent);
  const task = one(results, 'get_task');
  assert.equal(task.isError, true);
  assert.deepEqual(JSON.parse(task.text), { error: 'No such task.' });
  assert.equal(one(results, 'runtime_exec').isError, false);
  assert.equal(pod.runtimeCalls.at(-1).turn, 'turn-next');
});

test('an update-only run earns no user tool authority', { timeout: 30_000 }, async t => {
  let phase = 'prepare';
  const pod = await createPod(t, ({ messages }) => {
    if (phase === 'prepare') return fauxAssistantMessage('ready');
    return stepScript([probe, inspect, getTask, runtime])({ messages });
  });
  const conversationId = await admitOwnerTurn(pod);
  await idle(pod, conversationId);
  assert.equal((await toolResults(pod, conversationId)).length, 0);

  // An idle conversation starts a run for the machine event alone. There is no owner's input in it to lend authority.
  phase = 'update';
  const update = await pod.turns.taskUpdate({ sessionId: session, conversationId, eventId: 'manolo.task-update:ledger:only', outcome });
  await idle(pod, conversationId);

  const results = await toolResults(pod, conversationId);
  assert.deepEqual(JSON.parse(one(results, 'probe').text).inputs, [update.submissionId]);
  assert.match(one(results, 'inspect_manolo').text, /Work sessions are not available for this turn/);
  assert.match(one(results, 'get_task').text, /Tasks are not available for this turn/);
  assert.match(one(results, 'runtime_exec').text, /runtime is not available for this turn/);
  assert.equal(pod.runtimeCalls.length, 0);
});

test('two real inputs in one run authorize neither', { timeout: 30_000 }, async t => {
  const pod = await createPod(t, stepScript([{ name: 'hold' }, probe, inspect, getTask, runtime]));
  const conversationId = await admitOwnerTurn(pod);
  await pod.hold.entered.promise;
  // A second input the owner wrote, placed by Pi's own steer rule while the run is busy. A tool may not choose between two
  // owner inputs, so both fail closed and neither lends the other authority.
  const second = await steer(pod, conversationId, { content: 'and also this', requestId: 'owner-second' });
  const owner = await turnRecord(pod, 'turn-owner');
  pod.hold.released.resolve();
  await idle(pod, conversationId);

  const results = await toolResults(pod, conversationId);
  assert.deepEqual(JSON.parse(one(results, 'probe').text).inputs, [owner.submissionId, second]);
  assert.match(one(results, 'inspect_manolo').text, /Work sessions are not available for this turn/);
  assert.match(one(results, 'get_task').text, /Tasks are not available for this turn/);
  assert.match(one(results, 'runtime_exec').text, /runtime is not available for this turn/);
  assert.equal(pod.runtimeCalls.length, 0);
});

test('an update-shaped input whose event does not name its request is not ignored', { timeout: 30_000 }, async t => {
  const pod = await createPod(t, stepScript([{ name: 'hold' }, probe, inspect, getTask, runtime]));
  const conversationId = await admitOwnerTurn(pod);
  await pod.hold.entered.promise;
  // The application kind alone is not identity: this entry claims an event id that is not its submission's request id, so
  // it is not the update this pod placed, is treated as a real input, and leaves the run ambiguous.
  const spoofed = await steer(pod, conversationId, {
    content: 'Task status update from the Manolo Orchestrator.',
    requestId: 'manolo.task-update:claimed',
    entry: { kind: TASK_UPDATE_KIND, data: { eventId: 'manolo.task-update:other', taskId, status: 'done' } },
  });
  const owner = await turnRecord(pod, 'turn-owner');
  pod.hold.released.resolve();
  await idle(pod, conversationId);

  const results = await toolResults(pod, conversationId);
  assert.deepEqual(JSON.parse(one(results, 'probe').text).inputs, [owner.submissionId, spoofed]);
  assert.match(one(results, 'inspect_manolo').text, /Work sessions are not available for this turn/);
  assert.match(one(results, 'get_task').text, /Tasks are not available for this turn/);
  assert.match(one(results, 'runtime_exec').text, /runtime is not available for this turn/);
});

// The shapes Pi cannot easily be made to store (a queued record in a run's inputs, a submission whose id does not match
// the input it was read for, an entry from another conversation) are still answers this resolver must give. Each one is
// either an ordinary input that earns authority elsewhere or a refusal - never an ignored input on a guess.
test('the run input resolver ignores only a placed canonical internal update', async () => {
  const conversationId = 7;
  const update = { id: 11, conversationId, type: 'input', status: 'placed', requestId: 'manolo.task-update:evt', entry: 101 };
  const owner = { id: 10, conversationId, type: 'input', status: 'placed', requestId: 'turn-one', entry: 100 };
  const entry = (id, conversation, value) => ({ id, conversationId: conversation, ...value });
  const entries = new Map([
    [100, entry(100, conversationId, { kind: 'pi.user' })],
    [101, entry(101, conversationId, { kind: TASK_UPDATE_KIND, data: { eventId: 'manolo.task-update:evt' } })],
    [102, entry(102, conversationId, { kind: TASK_UPDATE_KIND, data: { eventId: 'evt' } })],
    [103, entry(103, conversationId, { kind: TASK_UPDATE_KIND, data: { eventId: 'manolo.task-update:other' } })],
    [104, entry(104, conversationId + 1, { kind: TASK_UPDATE_KIND, data: { eventId: 'manolo.task-update:evt' } })],
  ]);
  const submissions = new Map([[owner.id, owner], [update.id, update]]);
  const add = (id, value) => { const record = { id, conversationId, type: 'input', status: 'placed', requestId: `turn-${id}`, entry: 100, ...value }; submissions.set(id, record); return record; };
  const queued = add(20, { status: 'queued', entry: undefined });
  const second = add(21, {});
  const unanchored = add(22, { requestId: 'plain-id', entry: 102 });
  const wrongEvent = add(23, { requestId: 'manolo.task-update:claimed', entry: 103 });
  const foreignEntry = add(24, { requestId: 'manolo.task-update:evt', entry: 104 });
  const mismatched = add(25, { entry: 101 });
  delete submissions.get(25).id;
  const tx = { submission: async id => submissions.get(id), entry: async id => entries.get(id) };

  // The internal update is ignored in either position; the owner's one real input is still the answer.
  assert.equal((await placedUserInput(tx, conversationId, [owner.id, update.id])).id, owner.id);
  assert.equal((await placedUserInput(tx, conversationId, [update.id, owner.id])).id, owner.id);
  // No real input, two real inputs, an unplaced input, a record read under the wrong id, or an entry/event mismatch never
  // produce an owner: each either returns nothing or leaves the input as real, which the caller's turn check then refuses.
  assert.equal(await placedUserInput(tx, conversationId, [update.id]), undefined);
  assert.equal(await placedUserInput(tx, conversationId, []), undefined);
  assert.equal(await placedUserInput(tx, conversationId, undefined), undefined);
  assert.equal(await placedUserInput(tx, conversationId, [owner.id, second.id]), undefined);
  assert.equal(await placedUserInput(tx, conversationId, [owner.id, queued.id]), undefined);
  assert.equal(await placedUserInput(tx, conversationId, [owner.id, 404]), undefined);
  assert.equal(await placedUserInput(tx, conversationId, [owner.id, mismatched.id]), undefined);
  assert.equal(await placedUserInput(tx, conversationId, [owner.id, unanchored.id]), undefined);
  // A lookalike whose entry does not carry the canonical event id is a second real input, not an ignored update.
  assert.equal(await placedUserInput(tx, conversationId, [owner.id, wrongEvent.id]), undefined);
  assert.equal(await placedUserInput(tx, conversationId, [owner.id, foreignEntry.id]), undefined);

  // The dispatch guard reads the same verifier: a run is machine-only exactly when every input is the placed canonical
  // update. Anything else - a real input, an unplaced or differently-scoped record, an event mismatch, or no input at all -
  // is not machine-only, so the guard leaves that run's existing tool behaviour untouched.
  assert.equal(await machineUpdateOnlyRun(tx, conversationId, [update.id]), true);
  assert.equal(await machineUpdateOnlyRun(tx, conversationId, [owner.id, update.id]), false);
  assert.equal(await machineUpdateOnlyRun(tx, conversationId, []), false);
  assert.equal(await machineUpdateOnlyRun(tx, conversationId, undefined), false);
  assert.equal(await machineUpdateOnlyRun(tx, conversationId, [queued.id]), false);
  assert.equal(await machineUpdateOnlyRun(tx, conversationId, [404]), false);
  assert.equal(await machineUpdateOnlyRun(tx, conversationId, [mismatched.id]), false);
  assert.equal(await machineUpdateOnlyRun(tx, conversationId, [unanchored.id]), false);
  assert.equal(await machineUpdateOnlyRun(tx, conversationId, [wrongEvent.id]), false);
  assert.equal(await machineUpdateOnlyRun(tx, conversationId, [foreignEntry.id]), false);
});
