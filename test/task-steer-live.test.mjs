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
import { openTaskStore } from '../src/task-store.mjs';
import { installTasks } from '../src/task-tools.mjs';
import { installWorkSessions } from '../src/work-sessions.mjs';
import { Sessions, turnService } from '../src/worker.mjs';

// A steer that really reaches a running model, in a real pod: Pi Durable on a file, the real ledger, the real Task tools and
// the real turn service, with only the model scripted. The owner's Conversation delegates a Task; the Task starts and is held
// inside a tool round; the owner's next turn calls `steer_task`; and only then does the held round return. What is asserted is
// the boundary itself - the steer input is admitted with `whenBusy: 'steer'` while the run is live, the Task's next request
// reads it after that tool round, and the Task still reports and finishes under its own execution fence afterwards. That last
// part is the resolver's promise (src/run-inputs.mjs): a steer in the run is an internal machine input, so the Task's own
// tools resolve the same authority they always did.

const agent = 'agent';
const session = key('web-session', 'owner', agent);
const DELEGATE = 'fixture:delegate';
const WORK = 'fixture:work-marker';
const STEER = 'also verify the exact commands';
const ID = /^[0-9a-f]{32}$/;

const Turns = defineDocFamily({ kind: 'manolo.turns', scope: 'session', version: 1, family: true, initial: () => ({}), checkpointWhen: () => true });
// The pod's own execution document, read-only from here: Pi addresses a conversation by its own numeric id, so the LiveDoc
// reads below need that id rather than the text form the ledger records.
const TaskExecution = defineDocFamily({ kind: 'manolo.task-execution', scope: 'session', version: 1, family: true, initial: () => ({}), checkpointWhen: () => true });

async function until(check, label, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(10);
  }
  assert.fail(`Timed out: ${label}`);
}

const textOf = message => {
  const content = message?.content;
  if (typeof content === 'string') return content;
  return (Array.isArray(content) ? content : []).filter(block => block.type === 'text').map(block => block.text).join('\n');
};
const toolCalls = messages => messages.filter(message => message.role === 'assistant')
  .flatMap(message => (message.content ?? []).filter(block => block.type === 'toolCall'));
const called = (messages, name) => toolCalls(messages).some(call => call.name === name);
const sawSteer = messages => messages.some(message => message.role === 'user' && textOf(message).includes(STEER));

// The model is the only injected part. The owner's first turn delegates; its second steers the Task it created by id; the
// Task's own run holds inside a tool call until the test releases it, reports once it has read the steer, and finishes with a
// summary that quotes it - so "the Task adjusted course" is a fact about what the model was prompted with, not a claim.
function scriptedModels({ steerId }) {
  const hold = Promise.withResolvers();
  const answer = async ({ messages }) => {
    const texts = messages.filter(message => message.role === 'user').map(textOf);
    const last = texts.at(-1) ?? '';
    if (last.includes(DELEGATE)) {
      if (called(messages, 'create_task')) return fauxAssistantMessage('Delegated.');
      return fauxAssistantMessage(fauxToolCall('create_task', { title: 'Steered work', task: `do the work ${WORK}` }),
        { stopReason: 'toolUse' });
    }
    if (last.includes('fixture:steer')) {
      if (called(messages, 'steer_task')) return fauxAssistantMessage('Steered the Task.');
      const id = steerId();
      assert.ok(ID.test(id ?? ''), `the delegated Task exists before it is steered: ${id}`);
      return fauxAssistantMessage(fauxToolCall('steer_task', { taskId: id, text: STEER }), { stopReason: 'toolUse' });
    }
    if (texts.some(text => text.includes(WORK))) {
      if (called(messages, 'finish')) return fauxAssistantMessage('Finished.');
      if (!called(messages, 'hold')) return fauxAssistantMessage(fauxToolCall('hold', {}), { stopReason: 'toolUse' });
      if (!sawSteer(messages)) return fauxAssistantMessage('Worked without a steer.');
      if (!called(messages, 'report_progress')) {
        return fauxAssistantMessage(fauxToolCall('report_progress', { note: 'read the steer' }), { stopReason: 'toolUse' });
      }
      return fauxAssistantMessage(fauxToolCall('finish', { summary: `adjusted course: ${STEER}` }), { stopReason: 'toolUse' });
    }
    return fauxAssistantMessage('Ready.');
  };
  const faux = fauxProvider({ provider: 'manolo-fixture', models: [{ id: 'fixture', name: 'fixture', reasoning: true, input: ['text'] }] });
  const provider = { ...faux.provider };
  for (const method of ['stream', 'streamSimple']) {
    provider[method] = (...args) => {
      faux.appendResponses([answer]);
      return faux.provider[method](...args);
    };
  }
  const models = createModels();
  models.setProvider(provider);
  return { models, model: { provider: provider.id, modelId: 'fixture' }, gate: hold };
}

async function createPod(t) {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-steer-pod-'));
  let steerId;
  const { models, model, gate } = scriptedModels({ steerId: () => steerId });
  const registry = createRegistry();
  registry.install(defineExtension({
    name: 'steer-pod-fixture',
    tools: [defineTool({
      name: 'hold', callers: ['model'], replay: 'unsafe', description: 'Hold this tool round until the test releases it',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => {
        await gate.promise;
        return { output: [{ type: 'text', text: 'released' }] };
      },
    })],
  }));
  const db = new DatabaseSync(join(dir, 'tasks.sqlite'));
  const store = openTaskStore(db);
  const work = installWorkSessions(registry, {
    cfg: { agentId: agent, codingTools: true }, model, Turns, redact: text => text, blueprints: new Map(), childTools: () => [],
  });
  const tasks = installTasks(registry, {
    store, scopeOfTurn: () => ({ owner: 'owner', scope: 'scope' }), cfg: { agentId: agent }, model, models, Turns,
    redact: text => text, blueprints: new Map(), profiles: new Map(), now: () => Date.now(),
  });
  const pod = { dir, store, tasks, model, gate, harness: undefined, turns: undefined, steerId: id => { steerId = id; } };
  pod.open = async () => {
    pod.harness = await Harness.open(await openNodeSqliteStorage(join(dir, 'pi.sqlite')), { registry, models }, context);
    pod.harness.resume();
    pod.turns = turnService(pod.harness, model, undefined, 'Steer pod fixture instructions.', text => text, undefined,
      work.extension, tasks.orchestrator, () => '');
    work.attach(pod.harness);
    tasks.attach(pod.harness);
    return pod;
  };
  t.after(async () => {
    gate.resolve();
    if (pod.harness) await pod.harness.close(context).catch(() => {});
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  return pod.open();
}

const conversationOf = async pod => {
  const found = await pod.harness.snapshot(Sessions, session, context);
  return found?.conversationId;
};
const idle = async (pod, conversationId) => {
  const conversation = await pod.harness.conversation(conversationId, context);
  await conversation.waitForIdle(context);
};
const entriesOf = async (pod, conversationId) => {
  const conversation = await pod.harness.conversation(conversationId, context);
  return (await conversation.entries({ order: 'ascending' }, 500, undefined, context)).items;
};
const toolResults = entries => entries.flatMap(item => (item.model ?? []).filter(message => message.role === 'toolResult').map(message => ({
  name: message.toolName,
  isError: message.isError,
  text: (message.content ?? []).filter(block => block.type === 'text').map(block => block.text).join('\n'),
})));
const userTexts = entries => entries.flatMap(item => (item.model ?? []).filter(message => message.role === 'user').map(textOf));

test('a steer reaches a live Task run after its tool round, and the Task then reports and finishes under its own fence', { timeout: 60_000 }, async t => {
  const pod = await createPod(t);

  // The owner's Conversation delegates a Task.
  await pod.turns.put('owner-delegate', { sessionId: session, text: DELEGATE, workSessions: true });
  const ownerConversation = await until(() => conversationOf(pod), 'the owner conversation');
  await idle(pod, ownerConversation);
  const created = await until(() => pod.store.list('scope').find(task => task.title === 'Steered work'), 'the delegated Task');
  pod.steerId(created.id);
  assert.equal(String(created.parentSessionId), String(ownerConversation), 'the Task belongs to the conversation that created it');

  // The Task starts and is held inside its first tool round: Pi is running it, and the round has not ended.
  const claimed = pod.store.claim(Date.now());
  assert.equal(claimed.id, created.id);
  assert.equal((await pod.tasks.dispatch(claimed)).outcome, 'admitted');
  const childConversation = await until(async () => (await pod.harness.snapshot(TaskExecution, created.id, context))?.conversationId,
    'the Task conversation');
  await until(async () => (await pod.harness.snapshot(LiveDoc, childConversation, context))?.tools?.some(slot => slot.name === 'hold'),
    'the Task is inside its held tool round');
  const childSubmission = pod.store.task(created.id).admitted_submission_id;

  // The owner steers it while it runs. The queue is the record; the delivery is one Pi input admitted into the live run.
  await pod.turns.put('owner-steer', { sessionId: session, text: 'fixture:steer', workSessions: true });
  await idle(pod, ownerConversation);
  const steerResult = toolResults(await entriesOf(pod, ownerConversation)).find(result => result.name === 'steer_task');
  assert.ok(steerResult, 'the owner turn called steer_task');
  assert.equal(steerResult.isError, false, steerResult.text);
  const acknowledgement = JSON.parse(steerResult.text);
  assert.deepEqual([acknowledgement.status, acknowledgement.boundary], ['queued', 'post_tool_round']);

  const [steer] = pod.store.steers.list(created.id);
  assert.equal(steer.state, 'applied', 'the live run carried it');
  assert.notEqual(steer.appliedTurn, childSubmission, 'and it was carried by a submission of its own');
  const steerInput = await pod.harness.commit(tx => tx.submission(steer.appliedTurn), context);
  assert.equal(steerInput.requestId, `manolo.task-steer:${steer.seq}`, 'the namespaced request id of that steer');
  // The Task's run is live while it is steered: this is a delivery into a running model, not a wake of an idle one.
  const live = await pod.harness.snapshot(LiveDoc, childConversation, context);
  assert.ok(live?.run?.inputs?.map(String).includes(String(childSubmission)), 'the steered run is the Task\'s own run');
  assert.equal((await pod.harness.snapshot(LiveDoc, ownerConversation, context))?.run, undefined,
    'the owner\'s turn ended, so nothing was steered into a conversation run');

  // The held round ends. Pi reads the steer at the boundary, and the Task's next request is prompted with it.
  pod.gate.resolve();
  const done = await until(() => pod.store.task(created.id).status === 'done' && pod.store.task(created.id), 'the Task finished');
  assert.match(String(done.outcome), new RegExp(STEER), 'the model finished with the steer it read');
  assert.equal(pod.store.steers.list(created.id).map(entry => entry.state).join(','), 'applied');

  // The Task's own tools worked in the steered run: a progress note from it, written under its own execution fence.
  const detail = pod.store.get('scope', created.id);
  assert.ok(detail.progress.some(note => note.note === 'read the steer'), 'report_progress ran after the steer arrived');

  // The steer text reached the Task's transcript exactly once, in its own entry, and never as a second real input.
  const inputs = userTexts(await entriesOf(pod, childConversation));
  assert.equal(inputs.filter(text => text.includes(STEER)).length, 1);
  assert.match(inputs.find(text => text.includes(STEER)), /^Steering for this Task\./);
  assert.ok(!inputs.some(text => text.includes('Steering received for this Task before this turn')),
    'no later turn re-injected an applied steer');

  // The owner conversation is unchanged: one Task, no second delegation, and the steer never became a turn of its own.
  assert.equal(pod.store.children('scope', ownerConversation).length, 1);
  assert.equal(pod.store.list('scope').length, 1);
  assert.equal(await conversationOf(pod), ownerConversation);
});

// The resolver's own contract, in shapes Pi does not have to be made to store: a canonical steer entry is an internal
// machine input (never a tool call's authority, and never the owner's turn beside it), while anything a verifier cannot
// place stays a real input. This is what keeps a steered run unambiguous: exactly one real input remains, or none.
test('the run input resolver treats only a placed canonical steer as an internal machine input', async () => {
  const { placedUserInput, machineUpdateOnlyRun } = await import('../src/run-inputs.mjs');
  const conversationId = 7;
  const owner = { id: 10, conversationId, type: 'input', status: 'placed', requestId: 'turn-one', entry: 100 };
  const steer = { id: 11, conversationId, type: 'input', status: 'placed', requestId: 'manolo.task-steer:1', entry: 101 };
  const entries = new Map([
    [100, { id: 100, conversationId, kind: 'pi.user' }],
    [101, { id: 101, conversationId, kind: 'manolo.task-steer', data: { eventId: 'manolo.task-steer:1', taskId: 'a'.repeat(32), seq: 1 } }],
    [102, { id: 102, conversationId, kind: 'manolo.task-steer', data: { eventId: 'manolo.task-steer:2', taskId: 'a'.repeat(32), seq: 2 } }],
    [103, { id: 103, conversationId, kind: 'manolo.task-steer', data: { eventId: 'manolo.task-steer:1' } }],
    [104, { id: 104, conversationId: conversationId + 1, kind: 'manolo.task-steer', data: { eventId: 'manolo.task-steer:1' } }],
    [105, { id: 105, conversationId, kind: 'pi.user' }],
  ]);
  const submissions = new Map([[owner.id, owner], [steer.id, steer]]);
  const add = (id, value) => { const record = { id, conversationId, type: 'input', status: 'placed', requestId: `turn-${id}`, entry: 100, ...value }; submissions.set(id, record); return record; };
  const unplaced = add(20, { status: 'queued', entry: undefined });
  const withoutEntry = add(21, { entry: undefined });
  const wrongEvent = add(22, { requestId: 'manolo.task-steer:2', entry: 103 });
  const foreignEntry = add(23, { requestId: 'manolo.task-steer:1', entry: 104 });
  const ownerLookalike = add(24, { requestId: 'manolo.task-steer:1', entry: 105 });
  const tx = { submission: async id => submissions.get(id), entry: async id => entries.get(id) };

  // The owner's input is still the owner's, with a steer beside it, in either order.
  assert.equal((await placedUserInput(tx, conversationId, [owner.id, steer.id])).id, owner.id);
  assert.equal((await placedUserInput(tx, conversationId, [steer.id, owner.id])).id, owner.id);
  // A steer alone is a run no user asked for.
  assert.equal(await placedUserInput(tx, conversationId, [steer.id]), undefined);
  assert.equal(await machineUpdateOnlyRun(tx, conversationId, [steer.id]), true);
  assert.equal(await machineUpdateOnlyRun(tx, conversationId, [owner.id, steer.id]), false);
  // Every shape the verifier cannot place is a real input instead, so it never earns authority by being ignored.
  for (const id of [unplaced.id, withoutEntry.id, wrongEvent.id, foreignEntry.id, ownerLookalike.id]) {
    assert.equal(await machineUpdateOnlyRun(tx, conversationId, [id]), false, `input ${id} is not an internal steer`);
  }
  assert.equal(await placedUserInput(tx, conversationId, [owner.id, wrongEvent.id]), undefined);
});
