import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { MAX_ACTIVE_CHILDREN, openTaskStore } from '../src/task-store.mjs';
import { sealBlueprintSnapshot } from '../src/work-blueprints.mjs';
import { createTaskPod } from '../fixtures/task-pod-harness.mjs';

// R5: a parent may hold `MAX_ACTIVE_CHILDREN` children that are queued or running at once, and the next create is refused
// by the ledger, in the transaction that would have written it - not queued for ever behind a scheduler nobody told. The
// cases below are the ones that decide whether the rule is worth having:
//
//   * the default cap of 2, refused at N and allowed at N-1;
//   * a child parked on a person's answer does not consume the parent's room (counting `waiting` would let one slow
//     question freeze a whole fan-out);
//   * a refusal writes nothing and spends no operation key;
//   * every attempt past the cap is refused, so two spawn attempts in one turn cannot both pass;
//   * a root Task of a Conversation is not one Task's fan-out and is never limited;
//   * the cap is a store setting, and a caller that needs another number says so once;
//   * the tool that asks is told the cap and the two legal moves, not just "refused".

const T0 = 1_700_000_000_000;
const ORCHESTRATOR = { id: 'orchestrator', revision: 'r1', orchestrator: true };
const WORKER = { id: 'worker', revision: 'r1' };

function fixture({ maxActiveChildren } = {}) {
  const store = openTaskStore(new DatabaseSync(':memory:'), maxActiveChildren === undefined ? {} : { maxActiveChildren });
  let keys = 0;
  const key = label => `${label}-${++keys}`;
  // A running, admitted orchestrator: the exact fence a child creation has to name.
  const orchestrator = ({ now = T0, scope = 'scope', conversationId = `conversation-${keys + 1}` } = {}) => {
    const task = store.create({
      owner: 'owner', agent: 'agent', scope, originTurnId: 'turn-root', title: 'parent', input: 'parent',
      blueprintSnapshot: ORCHESTRATOR, parentSessionId: conversationId, key: key('parent'), now,
    });
    const claimed = store.claim(now);
    assert.equal(claimed.id, task.id);
    const session = `pi-${task.id}`;
    assert.equal(store.bindTaskSession({ taskId: task.id, executionId: claimed.execution_id, sessionId: session, now }), true);
    assert.equal(store.recordAdmission({ taskId: task.id, executionId: claimed.execution_id, submissionId: 'sub-parent', now }), true);
    return { taskId: task.id, executionId: claimed.execution_id, submissionId: 'sub-parent', session, scope, conversationId };
  };
  const spawn = (parent, { now = T0 + 1, key: spawnKey, title = 'child' } = {}) => store.create({
    owner: 'owner', agent: 'agent', scope: parent.scope, originTurnId: 'turn-root', title, input: 'child',
    blueprintSnapshot: WORKER, parentSessionId: parent.session, key: spawnKey ?? key('child'), now,
    parentExecution: { taskId: parent.taskId, executionId: parent.executionId, submissionId: parent.submissionId },
  });
  // Make one child terminal in the way a run would, so its slot is genuinely released rather than hand-edited away.
  const finish = (childId, now = T0 + 50) => {
    const claimed = store.claim(now);
    assert.equal(claimed.id, childId, 'the fixture claims the row it means to finish');
    store.recordAdmission({ taskId: childId, executionId: claimed.execution_id, submissionId: 'sub-child', now });
    store.acceptFinish({ taskId: childId, executionId: claimed.execution_id, summary: 'done', key: `finish-${childId}`, submissionId: 'sub-child', now });
    return store.settle({
      taskId: childId, executionId: claimed.execution_id, outcome: 'done', summary: 'done',
      key: `settle-${childId}`, submissionId: 'sub-child', now: now + 1,
    });
  };
  const children = session => store.db.prepare('SELECT * FROM task_ledger WHERE parent_session_id=? ORDER BY rowid').all(session);
  const rows = () => store.db.prepare('SELECT count(*) AS n FROM task_ledger').get().n;
  const raw = id => store.db.prepare('SELECT * FROM task_ledger WHERE id=?').get(id);
  return { store, key, orchestrator, spawn, finish, children, rows, raw };
}

test('the default cap is two: the second child is allowed and the third is refused', () => {
  const { store, spawn, orchestrator, children } = fixture();
  try {
    assert.equal(MAX_ACTIVE_CHILDREN, 2, 'the default the ledger enforces is the one the plan names');
    assert.equal(store.maxActiveChildren, 2, 'and the boundary reports the number it applies');
    const parent = orchestrator();
    // N-1 succeeds…
    const first = spawn(parent, { now: T0 + 1 });
    // …N succeeds…
    const second = spawn(parent, { now: T0 + 2 });
    // …and N+1 does not.
    assert.throws(() => spawn(parent, { now: T0 + 3 }), { code: 'fan_out_cap' });
    assert.deepEqual(children(parent.session).map(row => [row.id, row.status]),
      [[first.id, 'queued'], [second.id, 'queued']]);
  } finally { store.db.close(); }
});

test('at the cap the next create is refused with fan_out_cap, and nothing is written', () => {
  const { store, spawn, finish, orchestrator, children, rows } = fixture();
  try {
    const parent = orchestrator();
    const first = spawn(parent, { now: T0 + 1 });
    const second = spawn(parent, { now: T0 + 2 });
    assert.deepEqual(children(parent.session).map(row => row.status), ['queued', 'queued']);
    const before = rows();
    assert.throws(() => spawn(parent, { now: T0 + 3 }), {
      statusCode: 409,
      code: 'fan_out_cap',
      active: 2,
      limit: 2,
      message: 'This Task already has 2 child Tasks queued or running, and the fan-out limit is 2',
    });
    assert.equal(rows(), before, 'a refused create is not a row');
    assert.deepEqual(children(parent.session).map(row => row.id), [first.id, second.id]);

    // One child finishing releases exactly one slot: the third create then succeeds, and the fourth does not.
    finish(first.id, T0 + 50);
    const third = spawn(parent, { now: T0 + 60 });
    assert.equal(children(parent.session).length, 3);
    assert.throws(() => spawn(parent, { now: T0 + 61 }), { code: 'fan_out_cap', active: 2, limit: 2 });
    // A cancelled child releases its slot too: the count is over the children that are actually queued or running.
    store.cancel('scope', second.id, T0 + 62);
    const fourth = spawn(parent, { now: T0 + 70 });
    assert.deepEqual(children(parent.session).map(row => row.id), [first.id, second.id, third.id, fourth.id]);
  } finally { store.db.close(); }
});

test('a child parked on a person\u2019s answer does not consume the parent\u2019s fan-out room', () => {
  const { store, spawn, orchestrator, children } = fixture();
  try {
    const parent = orchestrator();
    // One child is running and one is parked on a person's question: they are two non-terminal children, and only the
    // running one holds a slot.
    const running = spawn(parent, { now: T0 + 1 });
    const parked = spawn(parent, { now: T0 + 2 });
    const claimed = store.claim(T0 + 10);
    assert.equal(claimed.id, running.id);
    store.recordAdmission({ taskId: running.id, executionId: claimed.execution_id, submissionId: 'sub-running', now: T0 + 10 });
    const parkedClaim = store.claim(T0 + 11);
    assert.equal(parkedClaim.id, parked.id);
    store.recordAdmission({ taskId: parked.id, executionId: parkedClaim.execution_id, submissionId: 'sub-parked', now: T0 + 11 });
    store.park({
      taskId: parked.id, executionId: parkedClaim.execution_id, kind: 'question', title: 'Which?', body: 'Which?',
      key: 'park', now: T0 + 20, submissionId: 'sub-parked',
    });
    assert.deepEqual(children(parent.session).map(row => row.status), ['running', 'waiting']);
    // One running child is the whole count, so one more may start even though two children are non-terminal...
    spawn(parent, { now: T0 + 30 });
    // ...and the next one may not, because now two are.
    assert.throws(() => spawn(parent, { now: T0 + 31 }), { code: 'fan_out_cap', active: 2, limit: 2 });
    assert.deepEqual(children(parent.session).map(row => row.status), ['running', 'waiting', 'queued']);
  } finally { store.db.close(); }
});

test('an Inbox answer cannot queue a third active child, and the item stays open when it cannot', () => {
  const { store, spawn, finish, orchestrator, children, raw } = fixture();
  try {
    const parent = orchestrator();
    // One child parked on a person's question holds no slot, so two more may still start.
    const parked = spawn(parent, { now: T0 + 1 });
    const parkedClaim = store.claim(T0 + 10);
    assert.equal(parkedClaim.id, parked.id);
    store.recordAdmission({ taskId: parked.id, executionId: parkedClaim.execution_id, submissionId: 'sub-parked', now: T0 + 10 });
    const item = store.park({
      taskId: parked.id, executionId: parkedClaim.execution_id, kind: 'question', title: 'Which?', body: 'Which?',
      key: 'park', now: T0 + 20, submissionId: 'sub-parked',
    });
    const running = spawn(parent, { now: T0 + 30 });
    spawn(parent, { now: T0 + 31 });
    assert.deepEqual(children(parent.session).map(row => row.status), ['waiting', 'queued', 'queued']);

    // Answering queues the parked child, which is the same fan-out increase a create would be - so it is refused by the
    // same rule, inside the transaction that would have made it.
    assert.throws(() => store.respond('scope', item.itemId, 'that one', T0 + 40), {
      statusCode: 409,
      code: 'fan_out_cap',
      active: 2,
      limit: 2,
    });
    // A refused answer closes nothing: the item is still open and the child still waiting, so the reply is not lost.
    assert.deepEqual([
      store.db.prepare('SELECT status FROM task_inbox_items WHERE id=?').get(item.itemId).status,
      raw(parked.id).status,
      raw(parked.id).resume_item_id,
    ], ['open', 'waiting', item.itemId]);

    // A child that finishes releases a slot; the same answer then queues the parked child, on the same execution.
    finish(running.id, T0 + 50);
    const receipt = store.respond('scope', item.itemId, 'that one', T0 + 60);
    assert.deepEqual([receipt.status, receipt.taskStatus, raw(parked.id).status], ['answered', 'queued', 'queued']);
    assert.equal(raw(parked.id).execution_kind, 'resume');
  } finally { store.db.close(); }
});

test('every spawn attempt past the cap is refused, and a refused attempt spends no operation key', () => {
  const { store, spawn, orchestrator, rows } = fixture();
  try {
    const parent = orchestrator();
    spawn(parent, { now: T0 + 1 });
    spawn(parent, { now: T0 + 2 });
    const before = rows();
    // Five attempts in one turn: each is refused on the state the previous one did not change, so the answer cannot depend
    // on which of them ran first.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      assert.throws(() => spawn(parent, { now: T0 + 10 + attempt, key: `retry-${attempt}` }), { code: 'fan_out_cap', active: 2, limit: 2 });
    }
    assert.equal(rows(), before);
    // The key was never recorded, so the same key is a fresh create once a slot is free - a refusal is not a receipt.
    store.cancel('scope', store.db.prepare('SELECT id FROM task_ledger WHERE parent_session_id=? ORDER BY rowid').get(parent.session).id, T0 + 20);
    const created = spawn(parent, { now: T0 + 30, key: 'retry-0' });
    assert.equal(store.task(created.id).title, 'child');
  } finally { store.db.close(); }
});

test('a root Task of a Conversation is not limited: the cap is one Task\u2019s fan-out, not a scope\u2019s', () => {
  const { store, children } = fixture();
  try {
    // Five Tasks created from the same Conversation, which is the `parentSessionId` a root Task records. They are that
    // Conversation's own work, not one Task's children, and a cap here would refuse the owner's second question.
    for (let index = 0; index < 5; index += 1) {
      store.create({
        owner: 'owner', agent: 'agent', scope: 'scope', originTurnId: 'turn', title: `root ${index}`, input: 'work',
        parentSessionId: 'conversation-root', key: `root-${index}`, now: T0 + index,
      });
    }
    assert.equal(children('conversation-root').length, 5);
  } finally { store.db.close(); }
});

test('the cap is a store setting, and wiring it to something that is not a positive integer stops the open', () => {
  const raised = fixture({ maxActiveChildren: 3 });
  try {
    const parent = raised.orchestrator();
    const created = [raised.spawn(parent, { now: T0 + 1 }), raised.spawn(parent, { now: T0 + 2 }), raised.spawn(parent, { now: T0 + 3 })];
    assert.equal(raised.store.maxActiveChildren, 3);
    assert.throws(() => raised.spawn(parent, { now: T0 + 4 }), { code: 'fan_out_cap', active: 3, limit: 3 });
    assert.equal(raised.children(parent.session).length, created.length);
  } finally { raised.store.db.close(); }

  for (const value of [0, -1, 2.5, '2', null]) {
    assert.throws(() => openTaskStore(new DatabaseSync(':memory:'), { maxActiveChildren: value }),
      { name: 'TypeError', message: 'maxActiveChildren must be a positive integer' });
  }
});

test('the cap holds across two connections to one ledger, so a second writer cannot arrive through the same door', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-fanout-'));
  const path = join(dir, 'tasks.sqlite');
  const first = openTaskStore(new DatabaseSync(path));
  const second = openTaskStore(new DatabaseSync(path));
  try {
    const parent = (() => {
      const task = first.create({
        owner: 'owner', agent: 'agent', scope: 'scope', originTurnId: 'turn-root', title: 'parent', input: 'parent',
        blueprintSnapshot: ORCHESTRATOR, parentSessionId: 'conversation-1', key: 'parent', now: T0,
      });
      const claimed = first.claim(T0);
      assert.equal(claimed.id, task.id);
      assert.equal(first.bindTaskSession({ taskId: task.id, executionId: claimed.execution_id, sessionId: 'pi-parent', now: T0 }), true);
      assert.equal(first.recordAdmission({ taskId: task.id, executionId: claimed.execution_id, submissionId: 'sub-parent', now: T0 }), true);
      return { taskId: task.id, executionId: claimed.execution_id, submissionId: 'sub-parent' };
    })();
    const spawn = (store, title, now) => store.create({
      owner: 'owner', agent: 'agent', scope: 'scope', originTurnId: 'turn-root', title, input: 'child',
      blueprintSnapshot: WORKER, parentSessionId: 'pi-parent', key: `child-${title}`, now,
      parentExecution: { taskId: parent.taskId, executionId: parent.executionId, submissionId: parent.submissionId },
    });
    // The count is read and the row written inside BEGIN IMMEDIATE, so the second connection sees what the first committed
    // rather than the state before it.
    spawn(first, 'one', T0 + 1);
    spawn(second, 'two', T0 + 2);
    assert.throws(() => spawn(first, 'three', T0 + 3), { code: 'fan_out_cap', active: 2, limit: 2 });
    assert.throws(() => spawn(second, 'four', T0 + 4), { code: 'fan_out_cap', active: 2, limit: 2 });
    assert.equal(second.db.prepare('SELECT count(*) AS n FROM task_ledger WHERE parent_session_id=?').get('pi-parent').n, 2);
  } finally {
    first.db.close();
    second.db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

// --- the tool the model actually calls ------------------------------------------------------------------------------

const readyTransport = () => ({ pending: () => undefined, acknowledge: async () => ({ acknowledged: true }) });
const toolApi = (pod, conversationId, taskId) => ({ conversationId, taskId, commit: pod.harness.commit, now: () => pod.clock.now });

test('create_task tells the model the cap and the two legal moves, and writes no third child', async t => {
  const pod = await createTaskPod(t, { parentEvents: readyTransport() });
  const pin = sealBlueprintSnapshot({
    id: 'orchestrator', role: 'task', description: 'Orchestrates', instructions: 'Delegate, then finish.',
    tools: ['create_task', 'wait_for_children', 'finish'], files: [], orchestrator: true,
  });
  const taskId = pod.createTask({ title: 'Parent', input: 'delegate', finishRequired: true, blueprintSnapshot: pin, blueprint: { id: pin.id, revision: pin.revision } });
  const claimed = pod.claim();
  assert.equal(claimed.id, taskId);
  assert.equal((await pod.dispatch(claimed)).outcome, 'admitted');
  const conversationId = pod.document(taskId).conversationId;
  const createTask = pod.tasks.orchestrator.tools.find(tool => tool.name === 'create_task');
  // The description the model reads names the same number the ledger applies.
  assert.match(createTask.description, /At most 2 of this Task's children may be queued or running at once/);
  await createTask.execute({ title: 'First', task: 'work' }, toolApi(pod, conversationId, 'call-1'), {});
  await createTask.execute({ title: 'Second', task: 'work' }, toolApi(pod, conversationId, 'call-2'), {});
  await assert.rejects(
    () => createTask.execute({ title: 'Third', task: 'work' }, toolApi(pod, conversationId, 'call-3'), {}),
    (error) => {
      assert.equal(error.statusCode, 409);
      assert.equal(error.code, 'fan_out_cap');
      assert.match(error.message, /fan-out limit is 2/);
      assert.match(error.message, /wait_for_children/, 'the yield is the legal move a parent with a live child has');
      assert.match(error.message, /in this Task yourself/, 'and so is doing the work rather than delegating it');
      return true;
    },
  );
  assert.deepEqual(pod.store.children(pod.scope, pod.row(taskId).task_session_id).map(task => task.title), ['First', 'Second']);
});
