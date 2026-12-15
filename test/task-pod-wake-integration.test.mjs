import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { Harness, createRegistry, defineDocFamily, defineExtension } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { key } from '../src/relay-config.mjs';
import { conversationOutcomeEventId, openTaskStore } from '../src/task-store.mjs';
import { createTaskLoop } from '../src/task-loop.mjs';
import { installTasks } from '../src/task-tools.mjs';
import { TASK_UPDATE_KIND } from '../src/task-update.mjs';
import { Sessions, turnService } from '../src/worker.mjs';
import { sealBlueprintSnapshot } from '../src/work-blueprints.mjs';

// The child-outcome wake inside a real pod: a real Pi Durable harness on a file, the real on-disk Task ledger, the real
// `installTasks` and the real `createTaskLoop`, with no relay, no relay token, no callback and no RPC anywhere in the path.
// The ledger is the producer, the consumer and the scheduler at once, so the only injected part is the model.
//
// The sequence is the one this deployment runs: an Orchestrator Task delegates a child and yields with the sole
// `wait_for_children` call of its round, the child's own generation is held at a gate until the parent is parked with its
// claim lease released, the child finishes explicitly, and only then does the pod restart. The restarted pod promotes the
// parked parent from its own ledger, admits exactly one fresh wake in the same Task, execution and Pi conversation, the
// wake's admitted request carries the child's outcome, and the parent ends by finishing. One durable receipt, unchanged
// identities, a terminal parent, and no network call.
//
// On HEAD b307b8f this test is red, and that is the finding: `dispatchWake` hands the ledger's *string* conversation
// identity to Pi's `configure()` and to the Task run/execution documents, and Pi refuses a conversation document that is
// not addressed by its numeric id. The wake commit therefore never completes, the row stays `running` with
// `admission_pending=1` and the frozen `workflow_wake_seq`, and no receipt is written. The assertions below are the
// invariant; they pass once Pi stays on the numeric identity and only the ledger comparisons use the string form.

const agent = 'agent';
const scope = 'scope';
const PARENT_WORK = 'parent-work-marker';
const CHILD_WORK = 'child-work-marker';
const CHILD_OUTCOME = 'child-outcome-marker';
const FOLLOW_UP_WORK = 'follow-up-work-marker';
const FOLLOW_UP_OUTCOME = 'follow-up-outcome-marker';
const ORIGIN_TURN = 'fixture:hello';
const TASK_UPDATE_OPENING = 'Task status update from the Manolo Orchestrator.';
const WAKE_OPENING = 'A child Task this execution was waiting for has reached a terminal state.';

// The pod's own execution document, read-only from the test: it names the submission a Task execution runs under, so the
// assertions can prove the wake continued the same execution in the same Pi conversation.
const TaskExecution = defineDocFamily({
  kind: 'manolo.task-execution', scope: 'session', version: 1, family: true, initial: () => ({}), checkpointWhen: () => true,
});
const Turns = defineDocFamily({
  kind: 'manolo.turns', scope: 'session', version: 1, family: true, initial: () => ({}), checkpointWhen: () => true,
});

const orchestratorSnapshot = () => sealBlueprintSnapshot({
  id: 'orchestrator', role: 'task', description: 'Orchestrates Task work',
  instructions: 'Delegate the work, wait for the child, then finish.',
  tools: ['create_task', 'wait_for_children', 'finish'], files: [], orchestrator: true,
});

async function until(check, label, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await check();
    if (value !== undefined && value !== false) return value;
    await sleep(10);
  }
  assert.fail(`Timed out: ${label}`);
}

const textOf = message => {
  const content = message?.content;
  if (typeof content === 'string') return content;
  return (Array.isArray(content) ? content : []).filter(block => block.type === 'text').map(block => block.text).join('\n');
};

// The turn Pi is deciding now: everything after the newest user input. The wake is a new user input, so a turn scoped here
// does not inherit the create_task and wait calls of the run that parked.
const currentTurn = messages => messages.slice(messages.findLastIndex(message => message.role === 'user'));
const issuedCalls = messages => currentTurn(messages)
  .filter(message => message.role === 'assistant')
  .flatMap(message => (message.content ?? []).filter(block => block.type === 'toolCall')).map(block => block.name);
const lastUserText = messages => {
  const index = messages.findLastIndex(message => message.role === 'user');
  return index === -1 ? '' : textOf(messages[index]);
};

// The only injected part: a model that makes the calls the real pod expects. The parent delegates, then yields with its one
// wait call; the child holds its first generation at the gate until the test says so, then finishes explicitly. In the
// `followUp` mode the first wake spends its one delegation on a follow-up child and the second wake finishes; otherwise the
// first wake finishes. Every branch is read from the context, so a replayed or reordered request cannot be mistaken for
// another.
function scriptedModels({ followUp = false } = {}) {
  const gate = Promise.withResolvers();
  const requests = [];
  const answer = async ({ messages }) => {
    const text = lastUserText(messages);
    const issued = issuedCalls(messages);
    const finished = issued.includes('finish');
    // The origin Conversation's own web turn, and the one Task update it receives: ordinary answers, no delegation.
    if (text.includes(ORIGIN_TURN)) return fauxAssistantMessage('Ready.');
    if (text.includes(TASK_UPDATE_OPENING)) return fauxAssistantMessage('Noted the root outcome.');
    // The parent's wake: a fresh user input in the same conversation that carries the child's terminal. The first wake
    // spends its one delegation on a follow-up child and yields again; the second wake has nothing left to delegate and
    // finishes. A turn is read from its newest user input, so the follow-up's own create/wait calls are never re-issued.
    if (text.includes(WAKE_OPENING)) {
      if (finished) return fauxAssistantMessage('Parent finished from the child outcome.');
      if (issued.includes('create_task') && !issued.includes('wait_for_children')) {
        return fauxAssistantMessage(fauxToolCall('wait_for_children', {}), { stopReason: 'toolUse' });
      }
      if (issued.includes('wait_for_children')) return fauxAssistantMessage('Yielded to the follow-up child.');
      if (followUp && !text.includes(FOLLOW_UP_OUTCOME)) {
        return fauxAssistantMessage(fauxToolCall('create_task', { title: 'Follow-up', task: `do the work ${FOLLOW_UP_WORK}` }),
          { stopReason: 'toolUse' });
      }
      return fauxAssistantMessage(fauxToolCall('finish', { summary: 'parent completed from the child outcome' }), { stopReason: 'toolUse' });
    }
    if (text.includes(FOLLOW_UP_WORK)) {
      if (finished) return fauxAssistantMessage('Follow-up finished.');
      return fauxAssistantMessage(fauxToolCall('finish', { summary: FOLLOW_UP_OUTCOME }), { stopReason: 'toolUse' });
    }
    if (text.includes(CHILD_WORK)) {
      // The hold: the child's first generation does not answer until the parent is genuinely parked.
      if (!finished) await gate.promise;
      if (finished) return fauxAssistantMessage('Child finished.');
      return fauxAssistantMessage(fauxToolCall('finish', { summary: CHILD_OUTCOME }), { stopReason: 'toolUse' });
    }
    if (issued.includes('create_task') && !issued.includes('wait_for_children')) {
      return fauxAssistantMessage(fauxToolCall('wait_for_children', {}), { stopReason: 'toolUse' });
    }
    if (issued.includes('wait_for_children')) return fauxAssistantMessage('Yielded to the child.');
    return fauxAssistantMessage(fauxToolCall('create_task', { title: 'Child', task: `do the work ${CHILD_WORK}` }),
      { stopReason: 'toolUse' });
  };
  const faux = fauxProvider({ provider: 'manolo-fixture', models: [{ id: 'fixture', name: 'fixture', reasoning: true, input: ['text'] }] });
  const provider = { ...faux.provider };
  for (const method of ['stream', 'streamSimple']) {
    provider[method] = (...args) => {
      requests.push(method);
      faux.appendResponses([answer]);
      return faux.provider[method](...args);
    };
  }
  const models = createModels();
  models.setProvider(provider);
  return { models, model: { provider: provider.id, modelId: 'fixture' }, gate, requests };
}

// One pod instance: a real harness over the pod's Pi file, a real ledger over the pod's Task file, the real Task module and
// the real scheduler. `open` is the restart path too: it is the whole process's state, built again on the same two files.
async function createPod(t, { scope: podScope = scope, followUp = false, conversationOutcome } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-task-pod-wake-'));
  const { models, model, gate, requests } = scriptedModels({ followUp });
  const errors = [];
  const extension = defineExtension({ name: 'pod-wake-fixture', tools: [] });
  const pod = {
    dir, scope: podScope, piPath: join(dir, 'pi.sqlite'), ledgerPath: join(dir, 'tasks.sqlite'), models, model, gate, requests,
    errors, extension,
  };
  let db;
  let harness;
  pod.open = async () => {
    const registry = createRegistry();
    registry.install(extension);
    db = new DatabaseSync(pod.ledgerPath);
    pod.store = openTaskStore(db);
    pod.tasks = installTasks(registry, {
      store: pod.store, cfg: { agentId: agent }, model, models, Turns, redact: text => text, now: () => Date.now(),
      scopeOfTurn: () => ({ owner: 'owner', scope: podScope }),
      scopeOfOwner: owner => ({ owner, scope: podScope }),
    });
    harness = await Harness.open(await openNodeSqliteStorage(pod.piPath), { registry, models }, context);
    pod.harness = harness;
    pod.tasks.attach(harness);
    harness.resume();
    pod.turns = turnService(harness, model, undefined, 'Pod wake fixture instructions.',
      text => text, undefined, extension, extension, () => '');
    pod.loop = createTaskLoop({
      store: pod.store, tasks: pod.tasks, intervalMs: 0, onError: error => errors.push(error),
      ...(conversationOutcome && { conversationOutcome: event => conversationOutcome(pod, event) }),
    });
    return pod;
  };
  pod.close = async () => {
    if (harness) await harness.close(context);
    harness = undefined;
    pod.harness = undefined;
    if (db) db.close();
    db = undefined;
  };
  t.after(async () => {
    gate.resolve();
    await pod.close().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });
  return pod.open();
}

const rowOf = (pod, id) => pod.store.db.prepare('SELECT * FROM task_ledger WHERE id=?').get(id);
const receiptRows = (pod, seq) => pod.store.db.prepare('SELECT * FROM task_parent_receipts WHERE seq=?').all(seq);
const childrenOf = (pod, parentSession) => pod.store.children(pod.scope, parentSession);
const entriesOf = async (pod, conversationId) => {
  const conversation = await pod.harness.conversation(conversationId, context);
  return (await conversation.entries({ order: 'ascending' }, 500, undefined, context)).items;
};
const userInputs = entries => entries
  .map(item => (item.model ?? []).filter(message => message.role === 'user').map(textOf).join('\n'))
  .filter(text => text.length > 0);

async function recoverAcceptedFinish(t, expired) {
  const pod = await createPod(t);
  const pin = orchestratorSnapshot();
  const { id } = pod.store.create({
    owner: 'owner', agent, scope, originTurnId: 'turn', title: 'Finish before shutdown',
    input: CHILD_WORK, blueprint: { id: pin.id, revision: pin.revision },
    blueprintSnapshot: pin, finishRequired: true,
  });
  // Stop exactly at the first ledger settlement, after the real finish and Pi's own terminal result.
  let attempted;
  pod.store.settle = args => { attempted = args; throw new Error('cut before settlement'); };
  await pod.loop.claimNew();
  pod.gate.resolve();
  await until(() => attempted, 'finish reached the settlement boundary');
  const before = rowOf(pod, id);
  assert.equal(before.status, 'running');
  assert.ok(before.finish_accepted_at);
  assert.equal(before.finish_summary, CHILD_OUTCOME);
  assert.equal(before.admitted_submission_id, String(attempted.submissionId));
  assert.equal(before.execution_id, attempted.executionId);
  assert.equal(typeof attempted.submissionId, 'number');
  const requests = pod.requests.length;
  await pod.close();
  await pod.open();
  assert.ok(before.claim_expires > Date.now());
  if (expired) pod.store.db.prepare('UPDATE task_ledger SET claim_expires=0 WHERE id=?').run(id);
  const opened = [];
  const submission = pod.harness.submission.bind(pod.harness);
  pod.harness.submission = (id, ctx) => {
    opened.push(id);
    return submission(id, ctx);
  };
  await pod.loop.start();
  await pod.loop.idle();
  await until(() => rowOf(pod, id).status === 'done', 'recovered accepted finish', 3000);
  assert.ok(opened.length > 0, 'restart must inspect Pi');
  assert.ok(opened.every(id => id === attempted.submissionId), 'use Pi’s native submission ID');
  const after = rowOf(pod, id);
  assert.equal(after.outcome, CHILD_OUTCOME);
  for (const column of ['execution_id', 'task_session_id', 'admitted_submission_id', 'finish_accepted_at']) {
    assert.equal(after[column], before[column], column);
  }
  assert.equal(pod.requests.length, requests);
  assert.equal(pod.store.db.prepare("SELECT count(*) n FROM task_events WHERE task_id=? AND kind='outcome'").get(id).n, 1);
  assert.deepEqual(pod.errors, []);
}
for (const expired of [false, true]) {
  test(`restart after accepted finish settles the exact Pi submission with a ${expired ? 'spent' : 'fresh'} lease`,
    { timeout: 20_000 }, t => recoverAcceptedFinish(t, expired));
}

test('a real pod restart wakes a parked Orchestrator exactly once on its child outcome, in the same execution and conversation', { timeout: 60_000 }, async t => {
  const pod = await createPod(t);
  // The wait extension is installed from the ledger's own transport: no injected transport, no relay.
  assert.equal(pod.tasks.waitExtension?.name, 'manolo-task-wait');
  // The explicit no-relay invariant: nothing in this path may reach a network.
  const fetches = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (...args) => { fetches.push(args); throw new Error('the pod wake must not reach the network'); };
  t.after(() => { globalThis.fetch = realFetch; });

  // A root Orchestrator Task seeded through the ledger's own internal API: this is the row the worker's runtime creates.
  const pin = orchestratorSnapshot();
  const parent = pod.store.create({
    owner: 'owner', agent, scope, originTurnId: 'turn', title: 'Parent',
    input: `delegate the work ${PARENT_WORK}`, blueprint: { id: pin.id, revision: pin.revision },
    blueprintSnapshot: pin, finishRequired: true,
  });
  const parentId = parent.id;
  const claimed = pod.store.claim(Date.now());
  assert.equal(claimed.id, parentId);
  assert.equal((await pod.tasks.dispatch(claimed)).outcome, 'admitted');
  const parentExecution = claimed.execution_id;

  // The parent's own run turns its one wait call, and its watcher parks the row only after Pi reports that run settled.
  const parked = await until(() => {
    const row = rowOf(pod, parentId);
    const wait = pod.store.waits.getChildWait(parentId);
    return row.status === 'waiting' && wait?.state === 'waiting' && row.execution_id === parentExecution ? row : undefined;
  }, 'the parent parked on its child wait');
  assert.equal(parked.workflow_wake_seq, null);
  assert.equal(parked.claim_expires, null, 'the parked parent released its claim lease');
  assert.equal(pod.store.dueLease(Date.now()).some(task => task.id === parentId), false,
    'a parked parent is not a live execution the scheduler can ask Pi about');

  const parentSession = parked.task_session_id;
  assert.ok(parentSession, 'the parked execution is bound to its own Pi conversation');
  const childRow = await until(() => childrenOf(pod, parentSession)[0], 'the delegated child row');
  assert.equal(childRow.status, 'queued');
  assert.equal(childRow.parentSessionId, parentSession);
  assert.equal(rowOf(pod, childRow.id).blueprint_snapshot, null, 'create_task launched a bare child');

  // The child is claimed and admitted, but its first model generation is held at the gate: the child really is live while
  // the parent is parked.
  const childClaimed = pod.store.claim(Date.now());
  assert.equal(childClaimed.id, childRow.id);
  assert.equal((await pod.tasks.dispatch(childClaimed)).outcome, 'admitted');
  await until(() => rowOf(pod, childRow.id).status === 'running' && rowOf(pod, childRow.id).admitted_submission_id,
    'the child run admitted');
  assert.equal(rowOf(pod, parentId).status, 'waiting');
  assert.equal(rowOf(pod, childRow.id).status, 'running');

  // The child finishes explicitly. Its own terminal writes the one outcome event its parent reads; the parked row is still
  // untouched, because the pod has no interval and has not been asked to tick.
  pod.gate.resolve();
  await until(() => rowOf(pod, childRow.id).status === 'done', 'the child finished');
  const pending = pod.store.parentEvents.pending({ taskId: parentId, scope, executionId: parentExecution });
  assert.ok(pending?.seq, 'the child terminal is owed to the parked parent');
  const wakeSeq = pending.seq;
  assert.deepEqual([rowOf(pod, parentId).status, rowOf(pod, parentId).workflow_wake_seq], ['waiting', null],
    'a terminal child alone promotes nothing');
  assert.deepEqual(receiptRows(pod, wakeSeq), []);

  // The restart: both pod-local SQLite files close, and the whole process's state is rebuilt on them. Nothing in the ledger
  // may have moved while the pod was down.
  await pod.close();
  await pod.open();
  const survived = rowOf(pod, parentId);
  assert.deepEqual([survived.status, survived.workflow_wake_seq, survived.task_session_id, survived.execution_id],
    ['waiting', null, parentSession, parentExecution], 'the parked parent survived the restart intact');
  assert.deepEqual(pod.store.parentEvents.pending({ taskId: parentId, scope, executionId: parentExecution }), { seq: wakeSeq },
    'the owed child outcome survived the restart, at the same sequence');
  assert.deepEqual(receiptRows(pod, wakeSeq), [], 'nothing was acknowledged by a wake that never ran');

  // The restarted process's own recovery order: re-abort, reconcile, reattach, promote, then the tick.
  await pod.loop.start();
  await pod.loop.idle();
  // A frozen wake whose admission stays in flight is a wake that was never admitted, and it is worth naming at once rather
  // than as a generic timeout later.
  await until(() => rowOf(pod, parentId).admission_pending === 0, 'the wake admission settled', 10_000).catch(error => {
    const row = rowOf(pod, parentId);
    assert.fail(`${error.message}: the frozen wake was never admitted (status ${row.status}, ` +
      `admission_pending ${row.admission_pending}, workflow_wake_seq ${row.workflow_wake_seq})`);
  });
  const done = await until(() => {
    const row = rowOf(pod, parentId);
    return row.status === 'done' ? row : undefined;
  }, 'the woken parent finished');
  pod.loop.stop();

  // The wake ran in the exact same Task, execution and Pi conversation, on one fresh submission.
  assert.equal(done.execution_id, parentExecution);
  assert.equal(done.task_session_id, parentSession);
  assert.equal(done.workflow_wake_seq, null, 'the acknowledgement cleared the frozen wake');
  const execution = await pod.harness.snapshot(TaskExecution, parentId, context);
  assert.equal(execution.executionId, parentExecution);
  assert.equal(execution.conversationId, Number(parentSession));
  assert.equal(Number(execution.wakeSeq), wakeSeq);
  assert.equal(Number(execution.run), 2, 'one parked run and one wake run');

  // The receipt is the admission: one row, bound to that submission, for that parent.
  const receipts = receiptRows(pod, wakeSeq);
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].parent_task_id, parentId);
  assert.equal(String(receipts[0].submission_id), String(done.admitted_submission_id));
  assert.equal(String(execution.submissionId), String(done.admitted_submission_id));

  // The wake's admitted request itself carried the child outcome: exactly one such input exists in the parent conversation,
  // and the consumed event is no longer owed.
  const inputs = userInputs(await entriesOf(pod, parentSession));
  const wakes = inputs.filter(text => text.includes(WAKE_OPENING));
  assert.equal(wakes.length, 1, 'exactly one wake was admitted into the parent conversation');
  assert.match(wakes[0], new RegExp(CHILD_OUTCOME));
  assert.match(wakes[0], new RegExp(childRow.id));
  assert.match(wakes[0], /Child status: done/);
  assert.equal(pod.store.parentEvents.pending({ taskId: parentId, scope, executionId: parentExecution }), undefined);

  // The restarted pod minted no second child and no second conversation, and the parent ended by its own explicit finish.
  assert.equal(childrenOf(pod, parentSession).length, 1);
  assert.equal(rowOf(pod, childRow.id).status, 'done');
  assert.equal(rowOf(pod, childRow.id).execution_id, childClaimed.execution_id);
  assert.deepEqual(pod.errors, []);
  assert.deepEqual(fetches, [], 'the wake path made no network call');
});

// The whole first milestone in one scenario: a real Conversation asks a pod for a root Orchestrator Task; that Task delegates,
// yields, wakes, delegates one follow-up, yields again, wakes on the follow-up and finishes. The root's terminal outcome is
// then pumped through the real `turnService().taskUpdate` into the Conversation that asked for it, while every child event
// stays inside the Task tree. No relay, no callback, no RPC: the only injected parts are the model and the Conversation's own
// web-shaped turn.
test('one Conversation receives one root outcome while a pod runs two child wakes in the same execution', { timeout: 60_000 }, async t => {
  const webSession = key('web-session', 'owner', agent);
  const deliveries = [];
  const pod = await createPod(t, {
    scope: webSession, followUp: true,
    // The production receiver: the same `turnService().taskUpdate` a route calls, with no transport of its own.
    conversationOutcome: async (pod, event) => {
      const receipt = await pod.turns.taskUpdate({
        sessionId: event.sessionId, conversationId: event.conversationId, eventId: event.eventId, outcome: event.outcome,
      });
      deliveries.push(receipt);
      return receipt;
    },
  });
  const fetches = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (...args) => { fetches.push(args); throw new Error('the pod must not reach the network'); };
  t.after(() => { globalThis.fetch = realFetch; });

  // A real opted-in Conversation, started by one real web-shaped turn in the pod's own turn service. Its Pi id is what the
  // root Task names as `parentSessionId`, and its scope is the web session key the owner's turns are filed under.
  await pod.turns.put('origin-turn', { sessionId: webSession, text: ORIGIN_TURN, workSessions: true });
  await until(async () => (await pod.turns.get('origin-turn')).status !== 'pending', 'the origin turn settled');
  const origin = (await pod.harness.snapshot(Sessions, webSession, context))?.conversationId;
  assert.ok(Number.isSafeInteger(origin), 'the Conversation has a numeric Pi id');
  const idle = () => pod.harness.conversation(origin, context).then(conversation => conversation.waitForIdle(context));
  await idle();

  // The root the owner asked for directly in that Conversation: same ledger creation path, plus the Conversation it is owed.
  const pin = orchestratorSnapshot();
  const parent = pod.store.create({
    owner: 'owner', agent, scope: webSession, originTurnId: 'origin-turn', title: 'Parent',
    input: `delegate the work ${PARENT_WORK}`, blueprint: { id: pin.id, revision: pin.revision },
    blueprintSnapshot: pin, finishRequired: true, parentSessionId: origin,
  });
  const parentId = parent.id;
  assert.equal(parent.parentSessionId, String(origin));
  const claimed = pod.store.claim(Date.now());
  assert.equal(claimed.id, parentId);
  assert.equal((await pod.tasks.dispatch(claimed)).outcome, 'admitted');
  const parentExecution = claimed.execution_id;

  const parked = await until(() => {
    const row = rowOf(pod, parentId);
    const wait = pod.store.waits.getChildWait(parentId);
    return row.status === 'waiting' && wait?.state === 'waiting' && row.execution_id === parentExecution ? row : undefined;
  }, 'the parent parked on its first child wait');
  assert.ok(parked.task_session_id, 'the parked execution is bound to its own Pi conversation');
  const parentSession = parked.task_session_id;
  assert.notEqual(parentSession, String(origin), 'the Task runs in its own conversation, not the origin');

  const first = await until(() => childrenOf(pod, parentSession)[0], 'the first delegated child');
  assert.equal(first.status, 'queued');
  const firstClaimed = pod.store.claim(Date.now());
  assert.equal(firstClaimed.id, first.id);
  assert.equal((await pod.tasks.dispatch(firstClaimed)).outcome, 'admitted');
  await until(() => rowOf(pod, first.id).status === 'running' && rowOf(pod, first.id).admitted_submission_id, 'the first child admitted');

  // The first child is held live until the parent is genuinely parked, then finishes with its own terminal.
  pod.gate.resolve();
  await until(() => rowOf(pod, first.id).status === 'done', 'the first child finished');
  const firstWakeSeq = pod.store.parentEvents.pending({ taskId: parentId, scope: webSession, executionId: parentExecution }).seq;
  assert.ok(firstWakeSeq);
  assert.deepEqual(receiptRows(pod, firstWakeSeq), [], 'the first outcome is owed, not yet received');

  // One scheduler pass: the parked parent is promoted, the frozen wake is admitted in the same execution and session, the
  // model spends that wake on one follow-up child, and its second wait parks the parent again.
  await pod.loop.tick();
  const followUp = await until(() => childrenOf(pod, parentSession)[1], 'the follow-up child the wake launched');
  assert.equal(followUp.status, 'queued');
  assert.equal(followUp.parentSessionId, parentSession);
  await until(() => {
    const row = rowOf(pod, parentId);
    const wait = pod.store.waits.getChildWait(parentId);
    return row.status === 'waiting' && wait?.state === 'waiting' && row.execution_id === parentExecution ? row : undefined;
  }, 'the parent parked on its follow-up wait');
  assert.equal(receiptRows(pod, firstWakeSeq).length, 1, 'the first wake was received once');
  assert.equal(receiptRows(pod, firstWakeSeq)[0].child_task_id, first.id);

  // The follow-up child is claimed by the next pass and finishes on its own. Its terminal is the parent's second outcome.
  await pod.loop.tick();
  await until(() => rowOf(pod, followUp.id).status === 'done', 'the follow-up child finished');
  assert.ok(rowOf(pod, followUp.id).execution_id, 'the follow-up ran under its own execution');
  const secondWakeSeq = pod.store.parentEvents.pending({ taskId: parentId, scope: webSession, executionId: parentExecution }).seq;
  assert.ok(secondWakeSeq > firstWakeSeq, 'the follow-up terminal is a second, newer outcome');

  // The next pass wakes the same Task, session and execution on that second outcome; the model finishes this time.
  await pod.loop.tick();
  const done = await until(() => (rowOf(pod, parentId).status === 'done' ? rowOf(pod, parentId) : undefined), 'the parent finished');
  // The last pass is the Conversation's outbox: the root is terminal, so the pump offers it through `taskUpdate`.
  await pod.loop.tick();
  await idle();
  pod.loop.stop();

  // The two wakes ran in the exact same Task, execution and Pi conversation, on one fresh submission each.
  assert.equal(done.execution_id, parentExecution);
  assert.equal(done.task_session_id, parentSession);
  assert.equal(done.workflow_wake_seq, null);
  const execution = await pod.harness.snapshot(TaskExecution, parentId, context);
  assert.equal(execution.executionId, parentExecution);
  assert.equal(execution.conversationId, Number(parentSession));
  assert.equal(Number(execution.wakeSeq), secondWakeSeq);
  assert.equal(Number(execution.run), 3, 'one parked run and two wake runs');

  // Two parent receipts, each naming its own child and submission: the two child outcomes were received exactly once each.
  const parentReceipts = pod.store.db.prepare('SELECT * FROM task_parent_receipts ORDER BY seq').all();
  assert.equal(parentReceipts.length, 2);
  assert.deepEqual(parentReceipts.map(receipt => receipt.child_task_id), [first.id, followUp.id]);
  assert.deepEqual(parentReceipts.map(receipt => Number(receipt.seq)), [firstWakeSeq, secondWakeSeq]);
  assert.ok(parentReceipts.every(receipt => receipt.parent_task_id === parentId && receipt.submission_id));
  assert.equal(pod.store.parentEvents.pending({ taskId: parentId, scope: webSession, executionId: parentExecution }), undefined);

  // Both wake inputs are in the Task's own conversation, in order, each carrying its own child's terminal.
  const taskInputs = userInputs(await entriesOf(pod, parentSession)).filter(text => text.includes(WAKE_OPENING));
  assert.equal(taskInputs.length, 2, 'exactly one input per wake');
  assert.match(taskInputs[0], new RegExp(CHILD_OUTCOME));
  assert.match(taskInputs[0], new RegExp(first.id));
  assert.match(taskInputs[1], new RegExp(FOLLOW_UP_OUTCOME));
  assert.match(taskInputs[1], new RegExp(followUp.id));

  // The Conversation received exactly one tagged, terminal root update, as the native steer, and no child event at all.
  const originEntries = await entriesOf(pod, origin);
  const originUpdates = originEntries.filter(entry => entry.kind === TASK_UPDATE_KIND);
  assert.equal(originUpdates.length, 1, 'one tagged root update, no child update and no second root');
  assert.equal(originUpdates[0].data.taskId, parentId);
  assert.equal(originUpdates[0].data.status, 'done');
  const rootEvent = pod.store.db.prepare("SELECT seq FROM task_events WHERE task_id=? AND kind='outcome'").get(parentId);
  assert.equal(originUpdates[0].data.eventId, conversationOutcomeEventId(Number(rootEvent.seq)));
  const spoken = originEntries
    .flatMap(entry => [...(entry.model ?? []).map(textOf), JSON.stringify(entry.data ?? {})]).join('\n');
  for (const child of [first, followUp]) {
    assert.equal(spoken.includes(child.id), false, 'no child event reached the originating Conversation');
  }
  assert.equal(spoken.includes(CHILD_OUTCOME), false, 'the first child’s terminal stayed in the Task tree');
  assert.equal(spoken.includes(FOLLOW_UP_OUTCOME), false, 'the follow-up’s terminal stayed in the Task tree');
  assert.equal((await entriesOf(pod, origin)).filter(entry => entry.kind === TASK_UPDATE_KIND).length, 1);

  // One accepted root receipt, in the origin Conversation, naming the Pi submission the steer was admitted as.
  const conversationReceipts = pod.store.db.prepare('SELECT * FROM task_conversation_receipts').all();
  assert.equal(conversationReceipts.length, 1);
  assert.equal(conversationReceipts[0].task_id, parentId);
  assert.equal(conversationReceipts[0].scope, webSession);
  assert.equal(Number(conversationReceipts[0].conversation_id), origin);
  assert.equal(conversationReceipts[0].submission_id, String(deliveries[0].submissionId));
  assert.equal(deliveries.length, 1, 'the outbox offered the root once');
  assert.deepEqual(pod.store.dueConversationOutcomes(), [], 'an accepted root is no longer owed');

  // Nothing else moved: the children stay terminal, no second conversation, no second execution, no error and no network.
  assert.equal(rowOf(pod, first.id).status, 'done');
  assert.equal(rowOf(pod, first.id).execution_id, firstClaimed.execution_id);
  assert.equal(childrenOf(pod, parentSession).length, 2);
  assert.deepEqual(pod.errors, []);
  assert.deepEqual(fetches, [], 'the whole pod path made no network call');
});
