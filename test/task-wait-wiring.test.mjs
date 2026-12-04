import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { test } from 'node:test';
import { sealBlueprintSnapshot } from '../src/work-blueprints.mjs';
import { childWaitKey, TASK_WAIT_EXTENSION } from '../src/task-tools.mjs';
import { createTaskPod } from '../fixtures/task-pod-harness.mjs';

// The wiring between the Orchestrator's wait tool and the watcher that owns its run. Both writes are the ledger's: the arm
// happens while the run is still live, and the park happens only after Pi reports that exact submission settled. The pod
// harness is the real `installTasks` and the real ledger with Pi faked and no relay, so these are the paths the worker runs.

const { LiveDoc } = await import(pathToFileURL(join(import.meta.dirname,
  '../node_modules/@earendil-works/pi-durable/dist/harness/live.js')));

const orchestratorSnapshot = (tools = ['create_task', 'wait_for_children', 'finish']) => sealBlueprintSnapshot({
  id: 'orchestrator', role: 'task', description: 'Orchestrates Task work',
  instructions: 'Delegate the work, then wait for the children or finish.', tools, files: [], orchestrator: true,
});

// The same shape without the Orchestrator flag: a Task that names the wait is an ordinary Task naming an unknown tool.
const workerSnapshot = (tools = ['wait_for_children', 'finish']) => sealBlueprintSnapshot({
  id: 'worker', role: 'task', description: 'Does work', instructions: 'Work, then finish.', tools, files: [],
});

// A transport is *ready* only when it can both name a pending event and acknowledge an admission. This one never has an
// event to report, which is what makes the settlement below a park instead of an immediate wake.
const readyTransport = () => ({ pending: () => undefined, acknowledge: async () => ({ acknowledged: true }) });

const toolApi = (pod, conversationId, taskId) => ({ conversationId, taskId, commit: pod.harness.commit, now: () => pod.clock.now });
const flush = async () => { for (let i = 0; i < 8; i += 1) await new Promise(resolve => setImmediate(resolve)); };
const text = result => JSON.parse(result.output[0].text);
const CORRECTIVE = /without calling finish/;

async function orchestratorTask(pod) {
  const pin = orchestratorSnapshot();
  const taskId = pod.createTask({
    title: 'Parent', input: 'delegate', finishRequired: true,
    blueprintSnapshot: pin, blueprint: { id: pin.id, revision: pin.revision },
  });
  const claimed = pod.claim();
  assert.equal(claimed.id, taskId);
  assert.equal((await pod.dispatch(claimed)).outcome, 'admitted');
  return { taskId, executionId: claimed.execution_id, conversationId: pod.document(taskId).conversationId };
}

test('an exact wait turn parks its settled run instead of spending a corrective', async t => {
  const pod = await createTaskPod(t, { parentEvents: readyTransport() });
  const parent = await orchestratorTask(pod);
  const submissionId = pod.document(parent.taskId).submissionId;
  // Admission itself is the proof the ready transport installed the extension: `toolsFor` refuses an uninstalled name.
  assert.deepEqual(pod.docs.get(`pi.agent:${parent.conversationId}`).tools, ['create_task', 'wait_for_children', 'finish']);
  assert.equal(pod.tasks.wait.name, 'wait_for_children');

  // The child is created through the delegation tool, so the parent session really names unfinished child work.
  pod.docs.set(`pi.live:${parent.conversationId}`, { tools: [{ taskId: 'child-call' }] });
  const createTask = pod.tasks.orchestrator.tools.find(tool => tool.name === 'create_task');
  await createTask.execute({ title: 'Child', task: 'work' }, toolApi(pod, parent.conversationId, 'child-call'), {});

  // One slot naming this Task's own call is the only shape that yields.
  pod.docs.set(`pi.live:${parent.conversationId}`, { tools: [{ taskId: 'wait-call' }] });
  const waiting = await pod.tasks.wait.execute({}, toolApi(pod, parent.conversationId, 'wait-call'), {});
  assert.equal(waiting.isError, false);
  assert.equal(waiting.control?.terminate, true, 'the run ends on purpose');
  assert.deepEqual([text(waiting).waiting, text(waiting).taskId, text(waiting).children], [true, parent.taskId, 1]);

  // Arming never parks: the Task stays running while the run that armed it is still the admitted submission.
  assert.equal(pod.store.waits.getChildWait(parent.taskId).state, 'armed');
  assert.equal(pod.row(parent.taskId).status, 'running');
  assert.notEqual(pod.row(parent.taskId).claim_expires, null);

  // Pi reports this exact submission settled; the watcher - not the tool - owns the park.
  pod.pi.settle(submissionId, { status: 'done' });
  await flush();

  const row = pod.row(parent.taskId);
  assert.deepEqual([row.status, row.outcome, row.claim_expires, row.resume_item_id], ['waiting', null, null, null]);
  assert.equal(pod.store.waits.getChildWait(parent.taskId).state, 'waiting');
  assert.equal(pod.document(parent.taskId).state, 'running', 'the watcher parked the row instead of settling the run');
  assert.equal(pod.document(parent.taskId).correctives, undefined, 'no corrective turn was spent on the yielded run');
  assert.deepEqual(pod.pi.admissions.filter(admission => CORRECTIVE.test(admission.content)), []);
});

test('a pod with no wake path installs no wait tool, and a round that shares the slot never arms', async t => {
  // Dormant: a pod whose parent-event transport is switched off (no producer, no acknowledgement) installs no wait at all, so
  // a pinned Orchestrator that names the wait fails closed before it ever runs, exactly like an unknown tool. A default pod
  // now owns the whole wake path itself - producer, scoped read, dispatch and acknowledgement - which is why dormancy is the
  // explicit opt-out rather than the absence of an injected transport.
  const dormant = await createTaskPod(t, { parentEvents: false });
  const pin = orchestratorSnapshot();
  const dormantId = dormant.createTask({
    title: 'Dormant', input: 'delegate', finishRequired: true,
    blueprintSnapshot: pin, blueprint: { id: pin.id, revision: pin.revision },
  });
  const dormantClaim = dormant.claim();
  assert.equal(dormantClaim.id, dormantId);
  assert.equal((await dormant.dispatch(dormantClaim)).outcome, 'blocked');
  assert.match(dormant.row(dormantId).blocked_reason, /not installed on this worker/);

  // Ready, but the model put the wait in a round with another call: that round is never a yield, so nothing is armed.
  const pod = await createTaskPod(t, { parentEvents: readyTransport() });
  const parent = await orchestratorTask(pod);
  pod.docs.set(`pi.live:${parent.conversationId}`, { tools: [{ taskId: 'child-call' }] });
  const createTask = pod.tasks.orchestrator.tools.find(tool => tool.name === 'create_task');
  await createTask.execute({ title: 'Child', task: 'work' }, toolApi(pod, parent.conversationId, 'child-call'), {});

  pod.docs.set(`pi.live:${parent.conversationId}`, { tools: [{ taskId: 'wait-call' }, { taskId: 'other-call' }] });
  const refused = await pod.tasks.wait.execute({}, toolApi(pod, parent.conversationId, 'wait-call'), {});
  assert.equal(refused.isError, true);
  assert.match(text(refused).error, /only tool call of this round/);
  assert.equal(pod.store.waits.getChildWait(parent.taskId), undefined, 'an unsafe round never arms a wait');
  assert.equal(pod.row(parent.taskId).status, 'running');
});

test('a wait key names one call: a replay is stable and a later call arms its own', async t => {
  // The hash routine the ledger takes, exercised directly: 64 hex characters, inside the 128-character key limit.
  const named = { taskId: 't', executionId: 'e', submissionId: 's', callId: 'call-1' };
  assert.equal(childWaitKey(named), childWaitKey({ ...named }), 'the same call always hashes to the same key');
  assert.notEqual(childWaitKey(named), childWaitKey({ ...named, callId: 'call-2' }), 'a later call in the same execution is its own wait');
  assert.notEqual(childWaitKey(named), childWaitKey({ ...named, submissionId: 's-2' }), 'a distinct submission is its own wait');
  assert.match(childWaitKey(named), /^[0-9a-f]{64}$/);

  const pod = await createTaskPod(t, { parentEvents: readyTransport() });
  const parent = await orchestratorTask(pod);
  pod.docs.set(`pi.live:${parent.conversationId}`, { tools: [{ taskId: 'child-call' }] });
  const createTask = pod.tasks.orchestrator.tools.find(tool => tool.name === 'create_task');
  await createTask.execute({ title: 'Child', task: 'work' }, toolApi(pod, parent.conversationId, 'child-call'), {});

  // The key the tool really hands the ledger, captured at the boundary instead of inferred from its source.
  const keys = [];
  const arm = pod.store.waits.armChildWait.bind(pod.store.waits);
  pod.store.waits.armChildWait = args => { keys.push(args.key); return arm(args); };
  pod.docs.set(`pi.live:${parent.conversationId}`, { tools: [{ taskId: 'wait-call-1' }] });
  const first = await pod.tasks.wait.execute({}, toolApi(pod, parent.conversationId, 'wait-call-1'), {});
  assert.equal(first.isError, false);
  // Pi replaying the exact call finds the recorded wait, the same key included.
  const replay = await pod.tasks.wait.execute({}, toolApi(pod, parent.conversationId, 'wait-call-1'), {});
  assert.equal(replay.isError, false);
  assert.equal(keys[1], keys[0], 'a replay of the same call keeps its key');
  // A later call is not a replay: it hashes its own key, so the ledger's `already armed` fence refuses it instead of the
  // stale-key refusal that a per-execution constant would have produced.
  pod.docs.set(`pi.live:${parent.conversationId}`, { tools: [{ taskId: 'wait-call-2' }] });
  const later = await pod.tasks.wait.execute({}, toolApi(pod, parent.conversationId, 'wait-call-2'), {});
  assert.equal(later.isError, true);
  assert.match(text(later).error, /already armed/);
  assert.notEqual(keys[2], keys[0], 'a later call in the same execution is never the same wait');
});

test('the wait extension is exposed for exclusion and never selectable by an ordinary Task', async t => {
  // The worker names this extension in its default/chat exclusions; a pod with no wake path installs nothing to exclude.
  assert.equal(TASK_WAIT_EXTENSION, 'manolo-task-wait');
  const ready = await createTaskPod(t, { parentEvents: readyTransport() });
  assert.equal(ready.tasks.waitExtension?.name, TASK_WAIT_EXTENSION);
  const dormant = await createTaskPod(t, { parentEvents: false });
  assert.equal(dormant.tasks.waitExtension, undefined);

  // Ready transport or not, an ordinary pinned Task that names the wait is refused before any session exists.
  const pin = workerSnapshot();
  const ordinary = ready.createTask({
    title: 'Names the wait', input: 'work', blueprintSnapshot: pin, blueprint: { id: pin.id, revision: pin.revision },
  });
  const claimed = ready.claim();
  assert.equal(claimed.id, ordinary);
  assert.equal((await ready.dispatch(claimed)).outcome, 'blocked');
  assert.match(ready.row(ordinary).blocked_reason, /not installed on this worker/);
  assert.equal(ready.row(ordinary).task_session_id, null, 'nothing was started for a refused tool list');
});
