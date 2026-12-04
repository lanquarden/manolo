import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { Harness, LiveDoc, createRegistry, defineDocFamily, defineExtension, defineTool } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { key } from '../src/relay-config.mjs';
import { installToolGuard } from '../src/tool-guard.mjs';
import { Sessions, turnService } from '../src/worker.mjs';

// The worker-installed dispatch guard (src/tool-guard.mjs). A durable Task status update can start a run in an idle
// Conversation with no user in it, and the tools the previous owner run left selected would otherwise still execute. Here
// the whole pod is real - Pi Durable on a file, the real turn service and its real task-update receiver, and a real
// ordinary mutating tool - and only the model is scripted:
//
//   1. A machine-only run dispatches no tool: the mutating tool records zero executions and the model answers from the
//      blocked result.
//   2. A genuine owner run still dispatches the same tool.
//   3. A mixed run (the owner's turn with a Task update steered into it) still dispatches it.
const agent = 'agent';
const session = key('web-session', 'owner', agent);
const taskId = 'a'.repeat(32);
const outcome = { taskId, status: 'done', title: 'Review the ledger', summary: 'The review task finished.' };

// Pi's own turn-index document, defined exactly as `src/worker.mjs` does.
const Turns = defineDocFamily({ kind: 'manolo.turns', scope: 'session', version: 1, family: true, initial: () => ({}), checkpointWhen: () => true });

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

// A model that issues each named tool once, in order, then answers.
function stepScript(steps, final = 'status checked') {
  return ({ messages }) => {
    const issued = issuedCalls(messages);
    const next = steps.find(step => !issued.includes(step.name));
    return next
      ? fauxAssistantMessage(fauxToolCall(next.name, next.args ?? {}), { stopReason: 'toolUse' })
      : fauxAssistantMessage(final);
  };
}

// The faux provider appends the current script on every stream call, so one script closure can change its answer between
// runs without replacing the model.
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
  const dir = await mkdtemp(join(tmpdir(), 'manolo-tool-guard-'));
  const registry = createRegistry();
  const calls = [];
  const hold = { entered: Promise.withResolvers(), released: Promise.withResolvers() };
  // `mutate` is an ordinary mutating tool that consults no authority fence of its own, which is exactly what the dispatch
  // guard has to cover. `hold` lets one owner run stay busy while an update is steered into it.
  registry.install(defineExtension({
    name: 'tool-guard-fixture',
    tools: [
      defineTool({
        name: 'mutate', callers: ['model'], replay: 'unsafe', description: 'Mutate fixture state',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        execute: async () => {
          calls.push('mutate');
          return { output: [{ type: 'text', text: 'mutated' }] };
        },
      }),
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
        name: 'probe', callers: ['model'], replay: 'safe', description: 'Report the live run inputs',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        execute: async (_args, api) => {
          const live = await api.snapshot(LiveDoc, api.conversationId, context);
          return { output: [{ type: 'text', text: JSON.stringify(live?.run?.inputs ?? []) }] };
        },
      }),
    ],
  }));

  const { models, model } = scriptedModels(script);
  // The worker's own install site: the guard is an extension in the default selection, with no tool and no AgentDoc write.
  const guard = installToolGuard(registry);
  const pod = { dir, registry, models, model, calls, hold, harness: undefined, turns: undefined };
  pod.path = join(dir, 'pi.sqlite');
  pod.open = async () => {
    pod.harness = await Harness.open(await openNodeSqliteStorage(pod.path), { registry, models }, context);
    pod.harness.resume();
    // The real turn service and receiver. The two orchestration extensions are only named by a task-enabled admission; they
    // carry no tools here, so this fixture exercises the guard and the update receiver alone.
    pod.turns = turnService(pod.harness, model, undefined, 'Tool guard fixture instructions.', text => text, undefined,
      defineExtension({ name: 'manolo-work-sessions' }), defineExtension({ name: 'manolo-task-orchestrator' }), () => '');
    guard.attach(pod.harness);
    return pod;
  };
  t.after(async () => {
    hold.released.resolve();
    if (pod.harness) await pod.harness.close(context).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });
  return pod.open();
}

const conversationOf = async pod => {
  const found = await pod.harness.snapshot(Sessions, session, context);
  assert.ok(found?.conversationId, 'the admitted turn created a conversation');
  return found.conversationId;
};

const admitOwnerTurn = async (pod, { id = 'turn-owner', text = 'fixture:mutate' } = {}) => {
  await pod.turns.put(id, { sessionId: session, text, workSessions: true });
  return conversationOf(pod);
};

test('a machine-only run dispatches no tool and still answers', { timeout: 30_000 }, async t => {
  let phase = 'ready';
  const pod = await createPod(t, ({ messages }) => phase === 'ready'
    ? fauxAssistantMessage('ready')
    : stepScript([{ name: 'mutate' }], 'no tool ran')({ messages }));
  const conversationId = await admitOwnerTurn(pod);
  await idle(pod, conversationId);
  assert.equal(pod.calls.length, 0);

  // An idle conversation starts a run for the machine event alone. No input of it is the owner speaking, so no tool may
  // dispatch even though the conversation's stored tool selection still offers this one.
  phase = 'update';
  await pod.turns.taskUpdate({ sessionId: session, conversationId, eventId: 'manolo.task-update:ledger:only', outcome });
  await idle(pod, conversationId);

  assert.equal(pod.calls.length, 0, 'the mutating tool never executed');
  const results = await toolResults(pod, conversationId);
  const blocked = one(results, 'mutate');
  assert.equal(blocked.isError, true);
  assert.match(blocked.text, /carries only Manolo Task status updates/);
  // The run still produced a final answer from the status text, not a dead end.
  const conversation = await pod.harness.conversation(conversationId, context);
  const page = await conversation.entries({ order: 'ascending' }, 500, undefined, context);
  const answers = page.items.flatMap(item => (item.model ?? []))
    .filter(message => message.role === 'assistant' && message.stopReason === 'stop');
  assert.ok(answers.some(answer => answer.content.some(block => block.type === 'text' && block.text === 'no tool ran')));
});

test('a genuine owner run still dispatches the same tool', { timeout: 30_000 }, async t => {
  const pod = await createPod(t, stepScript([{ name: 'mutate' }], 'owner run done'));
  const conversationId = await admitOwnerTurn(pod);
  await idle(pod, conversationId);

  assert.deepEqual(pod.calls, ['mutate']);
  const dispatched = one(await toolResults(pod, conversationId), 'mutate');
  assert.equal(dispatched.isError, false, dispatched.text);
  assert.equal(dispatched.text, 'mutated');
});

test('a mixed owner-and-update run still dispatches the same tool', { timeout: 30_000 }, async t => {
  let phase = 'hold';
  const pod = await createPod(t, ({ messages }) => {
    const issued = issuedCalls(messages);
    if (phase === 'hold' && !issued.includes('hold')) return fauxAssistantMessage(fauxToolCall('hold', {}), { stopReason: 'toolUse' });
    if (phase === 'hold') return fauxAssistantMessage('held');
    return stepScript([{ name: 'probe' }, { name: 'mutate' }], 'mixed run done')({ messages });
  });
  const conversationId = await admitOwnerTurn(pod, { text: 'fixture:hold' });
  await pod.hold.entered.promise;
  // The steer joins the owner's busy run. The owner is in it, so the guard leaves dispatch alone.
  const update = await pod.turns.taskUpdate({ sessionId: session, conversationId, eventId: 'manolo.task-update:ledger:busy', outcome });
  phase = 'mixed';
  pod.hold.released.resolve();
  await idle(pod, conversationId);

  // The run really is mixed: the owner's submission and the steered update were both placed in it.
  const owner = await pod.harness.snapshot(Turns, 'turn-owner', context);
  const results = await toolResults(pod, conversationId);
  assert.deepEqual(JSON.parse(one(results, 'probe').text), [owner.submissionId, update.submissionId]);
  assert.deepEqual(pod.calls, ['mutate']);
  const dispatched = one(results, 'mutate');
  assert.equal(dispatched.isError, false, dispatched.text);
  assert.equal(dispatched.text, 'mutated');
});
