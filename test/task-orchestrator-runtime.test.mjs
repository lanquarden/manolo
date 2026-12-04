import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { test } from 'node:test';
import { sealBlueprintSnapshot } from '../src/work-blueprints.mjs';
import { createTaskPod } from '../fixtures/task-pod-harness.mjs';

// The runtime side of Task lineage: the registered `create_task` reads its authority from the placed Conversation turn or
// from the Orchestrator Task's own run record, never from an argument the model supplied; a Task child is bound to its Pi
// conversation in the same commit that creates it, so a cut before the ledger bind reuses that session instead of minting a
// second child; and only a verified opt-in Orchestrator snapshot is given the orchestrator extension and `create_task`.
// The pod harness is the real `installTasks` and the real ledger with Pi faked, so these are the paths the worker runs.

const { LiveDoc } = await import(pathToFileURL(join(import.meta.dirname,
  '../node_modules/@earendil-works/pi-durable/dist/harness/live.js')));

const orchestratorSnapshot = (tools = ['create_task', 'finish']) => sealBlueprintSnapshot({
  id: 'orchestrator', role: 'task', description: 'Orchestrates Task work',
  instructions: 'Delegate the work, then finish when the children are done.', tools, files: [], orchestrator: true,
});
const workerSnapshot = (tools = ['finish']) => sealBlueprintSnapshot({
  id: 'worker', role: 'task', description: 'Does Task work', instructions: 'Do the work.', tools, files: [],
});

const createTaskTool = pod => pod.tasks.orchestrator.tools.find(tool => tool.name === 'create_task');
const FORBIDDEN = /not available for this (turn|execution)/;

// The pod's fake Pi answers a tool call with this tiny api: a commit over the pod's documents and the tool call's identity.
const toolApi = (pod, conversationId, taskId = 'tool-call-1') => ({
  conversationId, taskId, commit: pod.harness.commit, now: () => pod.clock.now,
});

// A root Conversation turn as the worker places it: Pi's live doc names the input and this tool call's task, the submission
// is placed in that conversation, and the durable turn row says the turn opted into work sessions.
function rootTurn(pod, conversationId = 'conversation-root', { turnId = 'request', inputId = 'input-1', toolId = 'tool-call-1' } = {}) {
  pod.docs.set(`pi.live:${conversationId}`, { run: { inputs: [inputId] }, tools: [{ taskId: toolId }] });
  pod.pi.submissions.set(inputId, { id: inputId, conversationId, state: 'placed', content: 'create a Task' });
  pod.docs.set(`manolo.turns:${turnId}`, { conversationId, submissionId: inputId, workSessions: true });
  return { conversationId, taskId: toolId };
}

async function admittedTask(pod, { snapshot, ...options }) {
  const taskId = pod.createTask({
    ...options,
    ...(snapshot && { blueprintSnapshot: snapshot, blueprint: { id: snapshot.id, revision: snapshot.revision } }),
  });
  const claimed = pod.claim();
  assert.equal(claimed.id, taskId);
  const outcome = await pod.dispatch(claimed);
  return { taskId, executionId: claimed.execution_id, outcome: outcome.outcome, conversationId: pod.document(taskId).conversationId };
}

test('a root Conversation launch records the Conversation it came from and replays as one create', async t => {
  const pod = await createTaskPod(t);
  const api = toolApi(pod, rootTurn(pod).conversationId);
  const result = await createTaskTool(pod).execute({ title: 'Root work', task: 'fixture:finish' }, api, {});
  const created = JSON.parse(result.output[0].text);
  const row = pod.row(created.id);
  assert.deepEqual([row.parent_session_id, row.origin_turn_id], ['conversation-root', 'request']);
  assert.equal(created.parentSessionId, 'conversation-root');
  // A second replay of the same tool call is the same Task, not a second row.
  const replay = await createTaskTool(pod).execute({ title: 'Root work', task: 'fixture:finish' }, api, {});
  assert.equal(JSON.parse(replay.output[0].text).id, created.id);
  assert.equal(pod.store.list(pod.scope).length, 1);
});

test('an Orchestrator Task delegates to a child that names its own session and inherits the parent origin', async t => {
  const pod = await createTaskPod(t);
  const parent = await admittedTask(pod, { title: 'Parent', input: 'delegate', snapshot: orchestratorSnapshot() });
  assert.equal(parent.outcome, 'admitted');
  assert.equal(pod.row(parent.taskId).task_session_id, parent.conversationId, 'the claimed execution bound its own session');

  const api = toolApi(pod, parent.conversationId, 'child-create-call');
  const result = await createTaskTool(pod).execute({ title: 'Child', task: 'fixture:finish' }, api, {});
  const child = JSON.parse(result.output[0].text);
  const row = pod.row(child.id);
  assert.deepEqual([row.parent_session_id, row.origin_turn_id, row.status], [parent.conversationId, 'turn', 'queued']);
  assert.equal(row.blueprint_id, null, 'a bare child pins no Blueprint');
  assert.deepEqual(pod.store.children(pod.scope, parent.conversationId).map(task => task.id), [child.id]);
  // The same tool call replayed is the same child; a different call is a different Task.
  assert.equal(JSON.parse((await createTaskTool(pod).execute({ title: 'Child', task: 'fixture:finish' }, api, {})).output[0].text).id, child.id);
  const other = JSON.parse((await createTaskTool(pod).execute({ title: 'Child 2', task: 'x' },
    toolApi(pod, parent.conversationId, 'child-create-call-2'), {})).output[0].text);
  assert.notEqual(other.id, child.id);
  assert.equal(pod.store.children(pod.scope, parent.conversationId).length, 2);
});

test('delegation is refused for an ordinary Task, a stale admission, and a cancelled or finished parent', async t => {
  const pod = await createTaskPod(t);
  // An ordinary Task's runtime authority is real, and the ledger is what refuses the child.
  const ordinary = await admittedTask(pod, { title: 'Ordinary', input: 'work' });
  assert.equal(ordinary.outcome, 'admitted');
  await assert.rejects(
    () => createTaskTool(pod).execute({ title: 'Child', task: 'x' }, toolApi(pod, ordinary.conversationId, 'ordinary-call'), {}),
    { statusCode: 409, message: 'Only an orchestrator Task can create a child Task' },
  );

  const parent = await admittedTask(pod, { title: 'Parent', input: 'delegate', snapshot: orchestratorSnapshot() });
  // An admission that is no longer the ledger's exact fence has no authority, even in the parent's own conversation.
  pod.store.db.prepare('UPDATE task_ledger SET admitted_submission_id=? WHERE id=?').run('another-submission', parent.taskId);
  await assert.rejects(
    () => createTaskTool(pod).execute({ title: 'Child', task: 'x' }, toolApi(pod, parent.conversationId, 'stale-call'), {}),
    FORBIDDEN,
  );
  pod.store.db.prepare('UPDATE task_ledger SET admitted_submission_id=? WHERE id=?').run(pod.document(parent.taskId).submissionId, parent.taskId);

  // A cancelled parent is not an authority at all, and a Task that has finished may not start new work.
  pod.store.cancel(pod.scope, parent.taskId, pod.clock.now);
  await assert.rejects(
    () => createTaskTool(pod).execute({ title: 'Child', task: 'x' }, toolApi(pod, parent.conversationId, 'cancelled-call'), {}),
    FORBIDDEN,
  );
  assert.deepEqual(pod.store.children(pod.scope, parent.conversationId), []);
});

test('a parent Task reviews only its own children, while a root Conversation keeps the whole scope', async t => {
  const pod = await createTaskPod(t);
  const parent = await admittedTask(pod, { title: 'Parent', input: 'delegate', snapshot: orchestratorSnapshot() });
  const foreign = pod.createTask({ title: 'Foreign', input: 'work' });
  // Same owner and scope, but not this Task's child: the review binding is constrained before the source is even read.
  await assert.rejects(
    () => createTaskTool(pod).execute({ title: 'Review', task: 'review it', reviewOf: foreign },
      toolApi(pod, parent.conversationId, 'review-foreign'), {}),
    { statusCode: 409, message: 'A review Task must review one of this Task\'s own children.' },
  );
  // The root Conversation asks the source question instead, unchanged: it may review any Task of the owner's scope.
  await assert.rejects(
    () => createTaskTool(pod).execute({ title: 'Review', task: 'review it', reviewOf: foreign },
      toolApi(pod, rootTurn(pod, 'conversation-root', { inputId: 'input-root-2', toolId: 'root-review' }).conversationId, 'root-review'), {}),
    { statusCode: 409, message: 'A review Task needs a finished source Task.' },
  );
  assert.deepEqual(pod.store.children(pod.scope, parent.conversationId), []);
});

test('only a verified Orchestrator pin selects create_task; an ordinary Task that names it is refused at start', async t => {
  const pod = await createTaskPod(t);
  // An ordinary snapshot that names create_task fails closed before a child session exists, exactly as any unknown tool.
  const named = workerSnapshot(['create_task', 'finish']);
  const ordinary = pod.createTask({
    title: 'Names orchestration', input: 'work', blueprintSnapshot: named, blueprint: { id: named.id, revision: named.revision },
  });
  const claimed = pod.claim();
  assert.equal(claimed.id, ordinary);
  assert.equal((await pod.dispatch(claimed)).outcome, 'blocked');
  assert.match(pod.row(ordinary).blocked_reason, /not installed on this worker/);
  assert.equal(pod.row(ordinary).task_session_id, null, 'nothing was started for a refused tool list');

  // An ordinary snapshot that names none keeps the worker's extension alone, so no conversation of it can delegate.
  const plainPin = workerSnapshot(['finish']);
  const plain = pod.createTask({
    title: 'Plain', input: 'work', blueprintSnapshot: plainPin, blueprint: { id: plainPin.id, revision: plainPin.revision },
  });
  const plainClaim = pod.claim();
  assert.equal(plainClaim.id, plain);
  assert.equal((await pod.dispatch(plainClaim)).outcome, 'admitted');
  const agentOf = taskId => pod.docs.get(`pi.agent:${pod.document(taskId).conversationId}`);
  assert.deepEqual(agentOf(plain).extensions.add, ['manolo-task-worker']);

  // This slice's orchestrator gets create_task and nothing else of the chat-only orchestrator tools.
  const widePin = orchestratorSnapshot(['create_task', 'list_tasks', 'finish']);
  const wide = pod.createTask({
    title: 'Too wide', input: 'work', blueprintSnapshot: widePin, blueprint: { id: widePin.id, revision: widePin.revision },
  });
  const wideClaim = pod.claim();
  assert.equal(wideClaim.id, wide);
  assert.equal((await pod.dispatch(wideClaim)).outcome, 'blocked');
  assert.match(pod.row(wide).blocked_reason, /not installed on this worker/);

  // The verified opt-in snapshot is admitted with its own session, and the extension set it selects is the orchestrator's.
  const pin = orchestratorSnapshot();
  const pinned = pod.createTask({
    title: 'Orchestrator', input: 'delegate', blueprintSnapshot: pin, blueprint: { id: pin.id, revision: pin.revision },
  });
  const next = pod.claim();
  assert.equal(next.id, pinned);
  assert.equal((await pod.dispatch(next)).outcome, 'admitted');
  assert.equal(typeof pod.row(pinned).task_session_id, 'string');
  assert.deepEqual(agentOf(pinned).extensions.add, ['manolo-task-worker', 'manolo-task-orchestrator']);
  assert.deepEqual(agentOf(pinned).tools, ['create_task', 'finish']);
});

test('a session created before the ledger bind is reused by the retry, never replaced', async t => {
  const pod = await createTaskPod(t);
  const taskId = pod.createTask({ title: 'Recovery', input: 'fixture:finish' });
  const claimed = pod.claim();
  assert.equal(claimed.id, taskId);
  // The cut: Pi committed the session and its link, the ledger's immutable bind did not.
  const bind = pod.store.bindTaskSession;
  pod.store.bindTaskSession = () => { throw new Error('SQLITE_BUSY: database is locked'); };
  assert.deepEqual(await pod.dispatch(claimed), { outcome: 'retry' });
  pod.store.bindTaskSession = bind;
  const conversationId = pod.document(taskId).conversationId;
  assert.ok(conversationId, 'the session and its TaskExecution link landed in Pi');
  assert.equal(pod.row(taskId).task_session_id, null);
  const conversations = pod.pi.conversations.size;

  // The retry reuses the recorded session, binds it, and admits under the same execution; no second child appears.
  pod.clock.advance(60_000);
  const again = pod.store.dueIntents(pod.clock.now)[0];
  assert.equal(again.id, taskId);
  assert.equal((await pod.dispatch(again)).outcome, 'admitted');
  assert.equal(pod.row(taskId).task_session_id, conversationId);
  assert.equal(pod.document(taskId).conversationId, conversationId);
  assert.equal(pod.pi.conversations.size, conversations);

  // A cancelled Task is refused from the session path without creating another conversation.
  const cancelled = pod.createTask({ title: 'Cancelled', input: 'work' });
  const cancelledClaim = pod.claim();
  assert.equal(cancelledClaim.id, cancelled);
  pod.store.cancel(pod.scope, cancelled, pod.clock.now);
  const before = pod.pi.conversations.size;
  assert.equal((await pod.dispatch(cancelledClaim)).outcome, 'cancelled');
  assert.equal(pod.pi.conversations.size, before);
  assert.equal(pod.row(cancelled).task_session_id, null);
});
