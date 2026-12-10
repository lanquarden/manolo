import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sealBlueprintSnapshot } from '../src/work-blueprints.mjs';
import { createTaskPod } from '../fixtures/task-pod-harness.mjs';

// `steer_task` driven through the real pod: the real `installTasks`, the real ledger and the real scheduler, with only Pi
// faked. The tool is called the way a tool call really arrives - with the pod's own commit over Pi's documents and the
// call's identity - so the authority these tests assert is the authority the worker resolves, not one a test supplied.
//
// Three things are proved here and nowhere else: who may steer whom (the authorization matrix), which boundary carries the
// text (a live run's post-tool point at Pi, or the Task's next fresh turn), and that a steered Orchestrator keeps every
// child it already has - none cancelled, and the child bound that makes `finish` wait still enforced.

const orchestratorSnapshot = () => sealBlueprintSnapshot({
  id: 'orchestrator', role: 'task', description: 'Orchestrates Task work',
  instructions: 'Delegate the work, wait for the children, then finish.',
  tools: ['create_task', 'wait_for_children', 'finish'], files: [], orchestrator: true,
});
const workerSnapshot = () => sealBlueprintSnapshot({
  id: 'worker', role: 'task', description: 'Does Task work', instructions: 'Do the work.', tools: ['finish'], files: [],
});

const steerTool = pod => pod.tasks.orchestrator.tools.find(tool => tool.name === 'steer_task');
const finishTool = pod => pod.tasks.worker.tools.find(tool => tool.name === 'finish');
const toolApi = (pod, conversationId, taskId = 'tool-call-1') => ({
  conversationId, taskId, commit: pod.harness.commit, now: () => pod.clock.now,
});
const text = result => JSON.parse(result.output[0].text);
const flush = async () => { for (let i = 0; i < 8; i += 1) await new Promise(resolve => setImmediate(resolve)); };

// A root Conversation turn as the worker places it: Pi's live doc names the placed input and this tool call's own task, the
// submission is placed in that conversation, and the durable turn row says the turn opted into Tasks.
function rootTurn(pod, conversationId = 'conversation-root', { turnId = 'request', inputId = 'input-1', toolId = 'tool-call-1' } = {}) {
  pod.docs.set(`pi.live:${conversationId}`, { run: { inputs: [inputId] }, tools: [{ taskId: toolId }] });
  pod.pi.submissions.set(inputId, { id: inputId, conversationId, state: 'placed', content: 'the owner asked' });
  pod.docs.set(`manolo.turns:${turnId}`, { conversationId, submissionId: inputId, workSessions: true });
  return toolApi(pod, conversationId, toolId);
}

// A Task the Conversation created, claimed and admitted: a real execution in its own Pi conversation.
async function admittedTask(pod, { parentSessionId = 'conversation-root', title = 'Task', snapshot } = {}) {
  const taskId = pod.store.create({
    owner: 'owner', agent: 'agent', scope: pod.scope, originTurnId: 'request', title, input: 'do the work',
    finishRequired: true, parentSessionId, key: `task-${title}-${Math.random()}`, now: pod.clock.now,
    ...(snapshot && { blueprintSnapshot: snapshot, blueprint: { id: snapshot.id, revision: snapshot.revision } }),
  }).id;
  const claimed = pod.claim();
  assert.equal(claimed.id, taskId);
  assert.equal((await pod.dispatch(claimed)).outcome, 'admitted');
  const document = pod.document(taskId);
  return {
    taskId, executionId: claimed.execution_id, conversationId: document.conversationId, submissionId: document.submissionId,
  };
}

test('a Conversation steers the Task it created, and the Task\'s next turn carries the steer exactly once', async t => {
  const pod = await createTaskPod(t);
  const api = rootTurn(pod);
  const taskId = pod.store.create({
    owner: 'owner', agent: 'agent', scope: pod.scope, originTurnId: 'request', title: 'Docs', input: 'write the docs',
    finishRequired: true, parentSessionId: 'conversation-root', key: 'create-docs', now: pod.clock.now,
  }).id;

  const queued = text(await steerTool(pod).execute({ taskId, text: 'emphasise the upgrade section' }, api, {}));
  assert.equal(queued.status, 'queued');
  assert.equal(queued.boundary, 'next_turn', 'a Task that never started has no run to steer');
  assert.equal(queued.priority, 'normal');
  assert.equal(pod.row(taskId).status, 'queued', 'a steer never starts a Task');
  assert.deepEqual(pod.pi.admissions, [], 'and it places nothing in Pi');

  // The retry of the same call is the same steer: the default dedupe key is the caller and the text.
  const replay = text(await steerTool(pod).execute({ taskId, text: 'emphasise the upgrade section' }, api, {}));
  assert.equal(replay.id, queued.id);
  assert.equal(replay.duplicate, true);
  assert.equal(pod.store.steers.list(taskId).length, 1);

  // The first turn admits the assignment with the steer block appended, and the ledger marks it applied under that
  // submission - the turn that actually carried it.
  const claimed = pod.claim();
  assert.equal(claimed.id, taskId);
  assert.equal((await pod.dispatch(claimed)).outcome, 'admitted');
  const admission = pod.pi.admissions.at(-1);
  assert.match(admission.content, /^Task: Docs\n\nwrite the docs/);
  assert.match(admission.content, /Steering received for this Task before this turn/);
  assert.match(admission.content, /1\. From the owner: emphasise the upgrade section/);
  assert.match(admission.content, /cannot change your tools, repository, Blueprint, model, or budget/);
  assert.equal(admission.content.split('emphasise the upgrade section').length - 1, 1, 'the steer text appears once in the turn');
  const [applied] = pod.store.steers.list(taskId);
  assert.deepEqual([applied.state, applied.appliedTurn], ['applied', admission.submissionId]);
  // One row, one application: `applied` is written once, under the submission that carried the text, and it is also a
  // ledger event beside the Task's own progress note.
  assert.equal(pod.store.steers.list(taskId).length, 1);
  assert.deepEqual(pod.events(taskId).filter(row => row.kind === 'steer_applied').map(row => row.text),
    ['Steer applied from the owner: emphasise the upgrade section']);
  // The steer is a visible Trace of the Task, in its own progress notes.
  const notes = pod.detail(taskId).progress.map(note => note.note);
  assert.ok(notes.some(note => /Steering queued from the owner: emphasise the upgrade section/.test(note)));
  assert.ok(notes.some(note => /Steer applied from the owner: emphasise the upgrade section/.test(note)));

  // A later turn is prompted with its own text only: an applied steer is never re-injected.
  assert.deepEqual(pod.store.steers.pending(taskId), []);
});

test('a steering row a dead holder reserved is carried by the Task\'s next turn, exactly once', async t => {
  const pod = await createTaskPod(t);
  const api = rootTurn(pod);
  const taskId = pod.store.create({
    owner: 'owner', agent: 'agent', scope: pod.scope, originTurnId: 'request', title: 'Stranded', input: 'do the work',
    finishRequired: true, parentSessionId: 'conversation-root', key: 'create-stranded', now: pod.clock.now,
  }).id;
  const queued = text(await steerTool(pod).execute({ taskId, text: 'record the exact commands' }, api, {}));
  const claimed = pod.claim();
  assert.equal(claimed.id, taskId);
  // The admitting commit of a turn wrote this reservation, and the death took the claim that follows it: the row is pending
  // under a holder no later turn will reuse, and nothing but the Task's own end would release it.
  const holder = `task-${taskId}-${claimed.execution_id}-wake-1`;
  assert.equal(pod.store.steers.reserve({ taskId, seqs: [queued.seq], holder, now: pod.clock.now }).length, 1);

  // The restart: Pi keeps its state, the ledger keeps its rows, and the handle that was carrying the reservation is gone.
  pod.restart();

  // The next turn composes from what the ledger gives it, so the steer the owner was told was queued rides one submission
  // and is applied under that submission's own identity.
  assert.equal((await pod.dispatch(claimed)).outcome, 'admitted');
  const admission = pod.pi.admissions.at(-1);
  assert.equal(admission.content.split('record the exact commands').length - 1, 1, 'one turn, one copy of the text');
  assert.match(admission.content, /Steering received for this Task before this turn/);
  const [applied] = pod.store.steers.list(taskId);
  assert.deepEqual([applied.state, applied.appliedTurn], ['applied', admission.submissionId]);
  assert.deepEqual(pod.store.steers.pending(taskId), []);
});

test('an admission re-driven into a submission Pi already holds applies the rows its own holder reserved', async t => {
  const pod = await createTaskPod(t);
  const api = rootTurn(pod);
  const taskId = pod.store.create({
    owner: 'owner', agent: 'agent', scope: pod.scope, originTurnId: 'request', title: 'Replayed', input: 'do the work',
    finishRequired: true, parentSessionId: 'conversation-root', key: 'create-replayed', now: pod.clock.now,
  }).id;
  const queued = text(await steerTool(pod).execute({ taskId, text: 'the changelog still needs an entry' }, api, {}));
  const claimed = pod.claim();
  const executionId = claimed.execution_id;
  // The first attempt's admitting commit reserved the row under this admission's own request id, and the death took the claim
  // that follows it. The next attempt is the same admission re-driven, so this holder is the one that re-takes it.
  const holder = `task-${taskId}-${executionId}`;
  assert.equal(pod.store.steers.reserve({ taskId, seqs: [queued.seq], holder, now: pod.clock.now }).length, 1);
  // Pi already holds a submission for this execution under that request id - what a competing admission, or a crash after
  // Pi's own commit, leaves behind. The re-driven admission therefore places nothing and answers with it.
  const conversation = pod.harness.conversation;
  pod.harness.conversation = async (id, context) => {
    const handle = await conversation(id, context);
    const document = pod.document(taskId);
    if (document?.executionId === executionId && !document.submissionId) {
      pod.pi.submissions.set('submission-early', { id: 'submission-early', conversationId: id, state: 'placed' });
      document.submissionId = 'submission-early';
    }
    return handle;
  };
  t.after(() => { pod.harness.conversation = conversation; });

  assert.equal((await pod.dispatch(claimed)).outcome, 'admitted');
  assert.equal(pod.pi.admissions.length, 0, 'nothing was placed a second time');
  // Whatever this holder reserved is what that submission carried, so the replay marks it applied under that very submission
  // instead of leaving a steer the owner was told was queued pending under a holder nothing reuses.
  const applied = pod.store.steers.list(taskId);
  assert.deepEqual(applied.map(entry => [entry.state, entry.appliedTurn]), [['applied', 'submission-early']]);
  assert.deepEqual(pod.store.steers.pending(taskId), []);
});

test('a live run receives the steer at Pi\'s post-tool boundary, and a waiting Task is never woken by one', async t => {
  const pod = await createTaskPod(t);
  const api = rootTurn(pod);
  const running = await admittedTask(pod, { title: 'Live' });

  // The run Pi is holding now: the admitted submission is in its inputs, so this Task has somewhere safe to steer into.
  pod.docs.set(`pi.live:${running.conversationId}`, { run: { inputs: [running.submissionId], taskId: 'run-1', turns: 1 }, tools: [] });
  const live = text(await steerTool(pod).execute({ taskId: running.taskId, text: 'also record the exact commands' }, api, {}));
  assert.equal(live.boundary, 'post_tool_round');
  const steerAdmissions = pod.pi.admissions.filter(admission => admission.conversationId === running.conversationId
    && /^manolo\.task-steer:/.test(admission.requestId));
  assert.equal(steerAdmissions.length, 1, 'one steer input, in the Task\'s own conversation');
  assert.equal(steerAdmissions[0].requestId, `manolo.task-steer:${live.seq}`);
  assert.equal(steerAdmissions[0].whenBusy, 'steer', 'read after the in-flight tool round, never mid-call');
  assert.equal(steerAdmissions[0].entry?.kind, 'manolo.task-steer');
  assert.equal(steerAdmissions[0].entry?.data?.eventId, steerAdmissions[0].requestId);
  assert.match(steerAdmissions[0].content, /^Steering for this Task\./);
  const [applied] = pod.store.steers.list(running.taskId);
  assert.deepEqual([applied.state, applied.appliedTurn], ['applied', steerAdmissions[0].submissionId]);

  // A Task waiting for a person has no run, and a steer must not answer, bypass, or wake it: it is queued for the Task's
  // next turn and nothing is admitted into the parked conversation.
  const waiting = await admittedTask(pod, { title: 'Waiting', parentSessionId: 'conversation-root' });
  pod.store.park({
    taskId: waiting.taskId, executionId: waiting.executionId, kind: 'question', title: 'Which branch?',
    body: 'Tell me which branch to use.', submissionId: waiting.submissionId, key: 'park-waiting', now: pod.clock.now,
    readImage: () => { throw new Error('no image'); },
  });
  assert.equal(pod.row(waiting.taskId).status, 'waiting');
  const before = pod.pi.admissions.length;
  const held = text(await steerTool(pod).execute({ taskId: waiting.taskId, text: 'use the release branch' }, api, {}));
  assert.equal(held.boundary, 'next_turn');
  assert.equal(pod.pi.admissions.length, before, 'no input is placed in a waiting Task\'s conversation');
  assert.equal(pod.row(waiting.taskId).status, 'waiting', 'the Task is still waiting for its person');
  const item = pod.items(waiting.taskId)[0];
  assert.deepEqual([item.status, item.response], ['open', null], 'the steer never answers the Inbox item');
  assert.equal(pod.store.steers.pending(waiting.taskId).length, 1);
});

test('a steer is left pending when the Task\'s finish is already accepted, and the outcome states it was not applied', async t => {
  const pod = await createTaskPod(t);
  const api = rootTurn(pod);
  const running = await admittedTask(pod, { title: 'Finishing' });
  // The run Pi holds now, and an accepted finish on the ledger: the Task is still live, but no later request will read a
  // steer, so the row must stay pending instead of being marked applied into a request that does not exist.
  pod.docs.set(`pi.live:${running.conversationId}`, { run: { inputs: [running.submissionId] }, tools: [] });
  pod.store.acceptFinish({
    taskId: running.taskId, executionId: running.executionId, summary: 'done and verified',
    submissionId: running.submissionId, key: 'finish-accepted', now: pod.clock.now,
  });

  const before = pod.pi.admissions.length;
  const queued = text(await steerTool(pod).execute({ taskId: running.taskId, text: 'also check the changelog' }, api, {}));
  assert.equal(queued.status, 'queued');
  assert.equal(queued.boundary, 'next_turn', 'nothing is placed in a run whose Task has already finished');
  assert.equal(pod.pi.admissions.length, before, 'no steer input was admitted');
  assert.deepEqual(pod.store.steers.list(running.taskId).map(steer => steer.state), ['pending']);

  // The terminal path is what settles it: the row expires with its note, and the outcome the owner reads states the count.
  pod.store.settle({
    taskId: running.taskId, executionId: running.executionId, outcome: 'done', summary: 'the work is done',
    submissionId: running.submissionId, key: 'settle-finishing', now: pod.clock.now,
  });
  assert.deepEqual(pod.store.steers.list(running.taskId).map(steer => steer.state), ['expired']);
  assert.equal(pod.row(running.taskId).outcome, 'the work is done\n\n1 steer(s) not applied.');
  assert.equal(pod.events(running.taskId).filter(row => row.kind === 'steer_expired').length, 1);
});

test('the authorization matrix: the Conversation owns the Tasks it created, a Task only its direct children', async t => {
  const pod = await createTaskPod(t);
  const api = rootTurn(pod);

  // The Conversation's own Task: it may steer it.
  const own = await admittedTask(pod, { title: 'Own' });
  assert.equal(text(await steerTool(pod).execute({ taskId: own.taskId, text: 'one' }, api, {})).status, 'queued');

  // A parent Task, admitted, with one direct child of its own: the only Task it owns.
  const parent = await admittedTask(pod, { title: 'Parent', snapshot: orchestratorSnapshot() });
  const child = pod.store.create({
    owner: 'owner', agent: 'agent', scope: pod.scope, originTurnId: 'request', title: 'Child', input: 'child work',
    finishRequired: true, parentSessionId: parent.conversationId, key: 'child-row', now: pod.clock.now,
    parentExecution: { taskId: parent.taskId, executionId: parent.executionId, submissionId: parent.submissionId },
  });
  await pod.dispatch(pod.claim());
  const parentApi = toolApi(pod, parent.conversationId, 'parent-call');

  // A Task steers its direct child, and only that.
  const downstream = text(await steerTool(pod).execute({ taskId: child.id, text: 'prefer the smaller patch' }, parentApi, {}));
  assert.equal(downstream.status, 'queued');
  assert.equal(downstream.boundary, 'next_turn', 'a queued child has no live run');
  assert.deepEqual([pod.store.steers.list(child.id)[0].callerKind, pod.store.steers.list(child.id)[0].callerTaskId],
    ['task', parent.taskId]);

  // A Task cannot steer itself, and a Task that is not its own direct child is not its business - here the sibling the
  // Conversation created beside it.
  assert.equal(text(await steerTool(pod).execute({ taskId: parent.taskId, text: 'me' }, parentApi, {})).refused, 'self');
  assert.equal(text(await steerTool(pod).execute({ taskId: own.taskId, text: 'not mine' }, parentApi, {})).refused, 'unauthorized');

  // The Conversation cannot reach the parent's child either: it created the parent, not that child.
  assert.equal(text(await steerTool(pod).execute({ taskId: child.id, text: 'not mine either' }, api, {})).refused, 'unauthorized');

  // A terminal Task takes no steering, and a Task of another scope is answered as a missing one.
  pod.store.cancel(pod.scope, own.taskId, pod.clock.now);
  assert.equal(text(await steerTool(pod).execute({ taskId: own.taskId, text: 'too late' }, api, {})).refused, 'terminal');
  pod.store.db.prepare('UPDATE task_ledger SET scope=? WHERE id=?').run('another-scope', child.id);
  assert.equal(text(await steerTool(pod).execute({ taskId: child.id, text: 'elsewhere' }, parentApi, {})).refused, 'not_found');

  // Nothing the refusals touched was queued: one steer on the child, and the Conversation's own one expired with its Task.
  assert.equal(pod.store.steers.list(child.id).length, 1);
  assert.deepEqual(pod.store.steers.list(own.taskId).map(steer => steer.state), ['expired']);
  assert.equal(pod.store.steers.list(parent.taskId).length, 0);
});

test('a steer payload that names a tool, a repository, a model or merge authority is refused with scope', async t => {
  const pod = await createTaskPod(t);
  const tool = steerTool(pod);
  const taskId = pod.createTask({ title: 'Payload' });
  const refusal = args => {
    try { tool.prepareArguments(args); } catch (error) { return JSON.parse(error.message); }
    assert.fail('the call was accepted');
  };
  // Every name a steer may not carry is an unknown argument, and the refusal says what a steer can do instead.
  for (const key of ['tools', 'repository', 'blueprint', 'model', 'merge', 'deploy', 'budget']) {
    const refused = refusal({ taskId, text: 'do it faster', [key]: true });
    assert.equal(refused.refused, 'scope', `${key} is refused as out of scope`);
    assert.match(refused.error, /emphasis, order, or extra checks/);
  }
  assert.equal(refusal({ taskId, text: '   ' }).refused, 'empty');
  assert.equal(refusal({ taskId, text: 'x'.repeat(2001) }).refused, 'scope');
  assert.equal(refusal({ taskId: 'not-an-id', text: 'x' }).refused, 'not_found');
  assert.equal(refusal({ taskId, text: 'x', priority: 'urgent' }).refused, 'scope');
  // The arguments themselves are untouched by the repair: it validates, it never rewrites what the caller asked for.
  const accepted = { taskId, text: 'add one extra check', priority: 'high' };
  assert.equal(tool.prepareArguments(accepted), accepted);
  // The schema is closed as well, so a description of the tool is enough to know a steer cannot name any of those fields.
  assert.equal(tool.parameters.additionalProperties, false);
  assert.deepEqual(Object.keys(tool.parameters.properties).sort(), ['dedupeKey', 'priority', 'taskId', 'text']);
  assert.equal(pod.store.steers.list(taskId).length, 0, 'a refused call queues nothing');
});

test('a steered Orchestrator adjusts course on its next wake and keeps every child it already started', async t => {
  const pod = await createTaskPod(t);
  const api = rootTurn(pod);
  const parent = await admittedTask(pod, { title: 'Parent', snapshot: orchestratorSnapshot() });
  // Two children: one that will report back, and one still running - the bound that makes a parent wait.
  const childOf = title => pod.store.create({
    owner: 'owner', agent: 'agent', scope: pod.scope, originTurnId: 'request', title, input: `${title} work`,
    blueprintSnapshot: workerSnapshot(), key: `child-${title}`, now: pod.clock.now,
    parentSessionId: parent.conversationId,
    parentExecution: { taskId: parent.taskId, executionId: parent.executionId, submissionId: parent.submissionId },
  });
  const reporting = childOf('Reporting');
  const outstanding = childOf('Outstanding');
  assert.equal(pod.claim().id, reporting.id);
  await pod.dispatch(pod.store.dueIntents(pod.clock.now)[0]);
  assert.equal(pod.claim().id, outstanding.id);
  await pod.dispatch(pod.store.dueIntents(pod.clock.now)[0]);
  const outstandingExecution = pod.row(outstanding.id).execution_id;
  const outstandingSubmission = pod.document(outstanding.id).submissionId;

  // The parent parks on its yield, exactly as the real worker does: one live wait call, then the run settles.
  pod.docs.set(`pi.live:${parent.conversationId}`, { tools: [{ taskId: 'wait-call' }] });
  const waiting = await pod.tasks.wait.execute({}, toolApi(pod, parent.conversationId, 'wait-call'), {});
  assert.equal(waiting.isError, false);
  pod.pi.settle(parent.submissionId, { status: 'done' });
  await flush();
  assert.equal(pod.row(parent.taskId).status, 'waiting');

  // The owner redirects it while it is parked: a steer must not wake it, so this only queues.
  const queued = text(await steerTool(pod).execute({ taskId: parent.taskId, text: 'before you finish, verify the exact commands yourself' }, api, {}));
  assert.equal(queued.boundary, 'next_turn');
  assert.equal(pod.row(parent.taskId).status, 'waiting');
  assert.equal(pod.store.steers.pending(parent.taskId).length, 1);

  // The reporting child finishes; the pod promotes and dispatches the one wake it owes its parent.
  const reportingExecution = pod.row(reporting.id).execution_id;
  const reportingSubmission = pod.document(reporting.id).submissionId;
  pod.store.acceptFinish({ taskId: reporting.id, executionId: reportingExecution, summary: 'child done', submissionId: reportingSubmission, key: 'finish-reporting', now: pod.clock.now });
  pod.store.settle({ taskId: reporting.id, executionId: reportingExecution, outcome: 'done', summary: 'child done', submissionId: reportingSubmission, key: 'settle-reporting', now: pod.clock.now });
  const seq = Number(pod.events(reporting.id).find(row => row.kind === 'outcome').seq);
  await pod.loop.tick();

  // The wake is one fresh submission in the same conversation, and it is the turn that carries the steer: the Orchestrator's
  // next request reads the owner's redirection together with the child's outcome.
  const wake = pod.pi.admissions.find(admission => admission.requestId === `task-${parent.taskId}-${parent.executionId}-wake-${seq}`);
  assert.ok(wake, 'the parent was woken on its child outcome');
  assert.equal(wake.conversationId, parent.conversationId, 'the same session, never a new one');
  assert.match(wake.content, /A child Task this execution was waiting for has reached a terminal state\./);
  assert.match(wake.content, /Steering received for this Task before this turn/);
  assert.match(wake.content, /1\. From the owner: before you finish, verify the exact commands yourself/);
  assert.deepEqual(pod.store.steers.list(parent.taskId).map(steer => [steer.state, steer.appliedTurn]), [['applied', wake.submissionId]]);
  assert.equal(pod.row(parent.taskId).execution_id, parent.executionId, 'the wake continued the same execution');

  // Every child it already had is still there, and none was cancelled: a steer changes the course, not the work already
  // started. The outstanding child is still running under its own execution and submission.
  const children = pod.store.children(pod.scope, parent.conversationId);
  assert.deepEqual(children.map(child => child.id).sort(), [reporting.id, outstanding.id].sort());
  assert.deepEqual(children.map(child => [child.id, pod.row(child.id).status]).sort(),
    [[reporting.id, 'done'], [outstanding.id, 'running']].sort());
  assert.deepEqual([pod.row(outstanding.id).execution_id, pod.document(outstanding.id).submissionId],
    [outstandingExecution, outstandingSubmission], 'the running child was not re-admitted or stopped');

  // The child bound still holds: the steered Orchestrator cannot finish past a child that has not reported.
  const refused = await finishTool(pod).execute({ summary: 'parent done' }, toolApi(pod, parent.conversationId, 'finish-call'), {});
  assert.equal(refused.isError, true);
  const reason = text(refused);
  assert.equal(reason.code, 'children_pending');
  assert.equal(reason.children, 1);
  assert.match(reason.error, /still has 1 unfinished child Task/);
  assert.equal(pod.row(parent.taskId).status, 'running', 'and the refusal settled nothing');

  // Once that child reports too, the same execution finishes: the steer remained a course change, not a new authority.
  pod.store.acceptFinish({ taskId: outstanding.id, executionId: outstandingExecution, summary: 'also done', submissionId: outstandingSubmission, key: 'finish-outstanding', now: pod.clock.now });
  pod.store.settle({ taskId: outstanding.id, executionId: outstandingExecution, outcome: 'done', summary: 'also done', submissionId: outstandingSubmission, key: 'settle-outstanding', now: pod.clock.now });
  const finished = await finishTool(pod).execute({ summary: 'parent done' }, toolApi(pod, parent.conversationId, 'finish-call-2'), {});
  assert.equal(finished.isError, false, JSON.stringify(text(finished)));
  assert.equal(text(finished).accepted, true);
});

test('a pinned Orchestrator may select steer_task for itself, and an ordinary Task may not', async t => {
  const pod = await createTaskPod(t);
  const orchestratorPin = () => sealBlueprintSnapshot({
    id: 'orchestrator', role: 'task', description: 'Orchestrates Task work',
    instructions: 'Delegate the work and steer it when it drifts.',
    tools: ['create_task', 'steer_task', 'finish'], files: [], orchestrator: true,
  });
  const ordinaryPin = sealBlueprintSnapshot({
    id: 'worker', role: 'task', description: 'Does Task work', instructions: 'Do the work.',
    tools: ['steer_task', 'finish'], files: [],
  });

  // The grant the operator adds to the orchestrator Blueprint resolves: the tool exists, and the Task is admitted.
  const orchestrator = pod.createTask({
    title: 'Orchestrator', input: 'delegate', blueprintSnapshot: orchestratorPin(),
    blueprint: { id: 'orchestrator', revision: orchestratorPin().revision },
  });
  const claimed = pod.claim();
  assert.equal(claimed.id, orchestrator);
  assert.equal((await pod.dispatch(claimed)).outcome, 'admitted', 'a verified Orchestrator may list steer_task');

  // The same name in an ordinary Task's Blueprint is an unknown tool: steering is an Orchestrator's delegation of its own
  // children, not a tool every Task inherits.
  const ordinary = pod.createTask({
    title: 'Ordinary', input: 'work', blueprintSnapshot: ordinaryPin,
    blueprint: { id: 'worker', revision: ordinaryPin.revision },
  });
  const ordinaryClaim = pod.claim();
  assert.equal(ordinaryClaim.id, ordinary);
  assert.equal((await pod.dispatch(ordinaryClaim)).outcome, 'blocked');
  assert.match(String(pod.row(ordinary).blocked_reason), /A tool pinned by the Blueprint is not installed on this worker/);
});
