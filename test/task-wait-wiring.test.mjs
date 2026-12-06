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
const until = async (check, label, ms = 5_000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail(`Timed out: ${label}`);
};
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

test('a pinned Orchestrator conversation selects the wait extension; an ordinary Task does not', async t => {
  // Resolving the tool into `tools`/`modelTools` is not what offers it: Pi composes the offered set from the extensions the
  // conversation selected, and drops a listed name it cannot find. A conversation that selects the worker and the
  // orchestrator but not the wait offers every other Blueprint tool and silently omits the yield.
  const pod = await createTaskPod(t, { parentEvents: readyTransport() });
  const parent = await orchestratorTask(pod);
  const selected = pod.docs.get(`pi.agent:${parent.conversationId}`).extensions.add;
  assert.ok(selected.includes('manolo-task-worker'));
  assert.ok(selected.includes('manolo-task-orchestrator'));
  assert.ok(selected.includes(TASK_WAIT_EXTENSION),
    'the yield is selectable only from the extension that owns it, so the conversation has to select it');

  // The same pod, an ordinary pinned Task: it may not name the yield, so its conversation never selects that extension.
  const pin = workerSnapshot(['finish']);
  const ordinary = pod.createTask({
    title: 'Ordinary', input: 'work', finishRequired: true, blueprintSnapshot: pin, blueprint: { id: pin.id, revision: pin.revision },
  });
  const claimed = pod.claim();
  assert.equal(claimed.id, ordinary);
  assert.equal((await pod.dispatch(claimed)).outcome, 'admitted');
  const workerSelection = pod.docs.get(`pi.agent:${pod.document(ordinary).conversationId}`).extensions.add;
  assert.ok(!workerSelection.includes(TASK_WAIT_EXTENSION));
});

test('a finish refused because children are unfinished names that reason and the yield, not a stale fence', async t => {
  const pod = await createTaskPod(t, { parentEvents: readyTransport() });
  const parent = await orchestratorTask(pod);
  pod.docs.set(`pi.live:${parent.conversationId}`, { tools: [{ taskId: 'child-call' }] });
  const createTask = pod.tasks.orchestrator.tools.find(tool => tool.name === 'create_task');
  await createTask.execute({ title: 'Child', task: 'work' }, toolApi(pod, parent.conversationId, 'child-call'), {});

  const api = { conversationId: parent.conversationId, taskId: 'finish-call', commit: pod.harness.commit, now: () => pod.clock.now };
  const refused = await pod.tasks.worker.tools.find(tool => tool.name === 'finish').execute({ summary: 'closing early' }, api, {});
  assert.equal(refused.isError, true);
  const body = text(refused);
  assert.equal(body.code, 'children_pending');
  assert.match(body.error, /1 unfinished child Task/);
  assert.match(body.error, /wait_for_children/);
  assert.doesNotMatch(body.error, /no longer current or the Task is terminal/,
    'a parent whose children still run is not a stale execution, and saying so is what made the model give up');
  assert.equal(pod.store.meta(parent.taskId).finishAccepted, false, 'the refusal accepted nothing');
});

test('the corrective turn of an Orchestrator names the yield; an ordinary Task keeps the finish-only instruction', async t => {
  const pod = await createTaskPod(t, { parentEvents: readyTransport() });
  const parent = await orchestratorTask(pod);
  pod.docs.set(`pi.live:${parent.conversationId}`, { tools: [{ taskId: 'child-call' }] });
  const createTask = pod.tasks.orchestrator.tools.find(tool => tool.name === 'create_task');
  await createTask.execute({ title: 'Child', task: 'work' }, toolApi(pod, parent.conversationId, 'child-call'), {});

  pod.pi.settle(pod.document(parent.taskId).submissionId, { status: 'done' });
  const correctiveAdmissions = () => {
    const found = pod.pi.admissions.filter(admission => /corrective-1$/.test(admission.requestId));
    return found.length ? found : undefined;
  };
  const orchestratorCorrective = await until(correctiveAdmissions, 'the Orchestrator corrective admission');
  assert.equal(orchestratorCorrective.length, 1, 'one corrective turn replaced the run that ended bare');
  assert.match(orchestratorCorrective[0].content, /Call the finish tool now/);
  assert.match(orchestratorCorrective[0].content, /wait_for_children/,
    'the only other legal move a parent with a running child has is the yield, so the corrective has to name it');

  // An ordinary Task cannot yield, so its corrective is exactly the finish instruction it always was.
  const plain = await createTaskPod(t);
  const taskId = plain.createTask({ title: 'Plain', input: 'work', finishRequired: true });
  const claimed = plain.claim();
  assert.equal(claimed.id, taskId);
  await plain.dispatch(claimed);
  plain.pi.settle(plain.row(taskId).admitted_submission_id, { status: 'done' });
  const plainCorrective = await until(() => {
    const found = plain.pi.admissions.filter(admission => /corrective-1$/.test(admission.requestId));
    return found.length ? found : undefined;
  }, 'the ordinary Task corrective admission');
  assert.equal(plainCorrective.length, 1);
  assert.doesNotMatch(plainCorrective[0].content, /wait_for_children/);
});
