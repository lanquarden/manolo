import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { openTaskStore } from '../src/task-store.mjs';

// Stable child-wait state at the ledger boundary. The fixture is the real store with an injected pending-event lookup, so
// every assertion reads durable rows rather than a mock: arming while the parent run is still the admitted subscription,
// completing only after that run settled, and waking on one frozen FIFO event sequence.

const T0 = 1_700_000_000_000;
const ORCHESTRATOR = { id: 'orchestrator', revision: 'r1', orchestrator: true };
const WORKER = { id: 'worker', revision: 'r1' };

function fixture() {
  const events = new Map();
  const store = openTaskStore(new DatabaseSync(':memory:'), {
    pendingEvent: ({ taskId }) => events.get(taskId),
  });
  let count = 0;
  const raw = id => store.db.prepare('SELECT * FROM task_ledger WHERE id=?').get(id);
  const pending = (taskId, seqs) => events.set(taskId, seqs.map(seq => ({ seq })));

  const parent = ({ snapshot = ORCHESTRATOR, submission = 'sub-parent', withChild = false, now = T0 } = {}) => {
    const task = store.create({
      owner: 'owner', agent: 'agent', scope: 'scope', originTurnId: 'turn-root', title: 'parent', input: 'parent',
      blueprintSnapshot: snapshot, parentSessionId: `conversation-${++count}`, key: `create-${count}`, now,
    });
    const claimed = store.claim(now);
    assert.equal(claimed.id, task.id, 'the fixture claims the row it just created');
    const session = `pi-${task.id}`;
    assert.equal(store.bindTaskSession({ taskId: task.id, executionId: claimed.execution_id, sessionId: session, now }), true);
    assert.equal(store.recordAdmission({ taskId: task.id, executionId: claimed.execution_id, submissionId: submission, now }), true);
    const result = { taskId: task.id, executionId: claimed.execution_id, submission, submissionId: submission, session, scope: 'scope' };
    if (withChild) result.childId = child(result, now);
    return result;
  };

  // A child is claimed immediately so it is genuinely unfinished without being claimable next: the fixture's parent helper
  // can then claim exactly the row it just created even when a test has several parents.
  const child = (owner, now = T0) => {
    const created = store.create({
      owner: 'owner', agent: 'agent', scope: 'scope', originTurnId: 'turn-root', title: 'child', input: 'child',
      blueprintSnapshot: WORKER, parentSessionId: owner.session, key: `child-${++count}`, now,
      parentExecution: { taskId: owner.taskId, executionId: owner.executionId, submissionId: owner.submission },
    });
    assert.equal(store.claim(now).id, created.id);
    return created.id;
  };

  return { store, raw, pending, parent, child };
}

const rejects = (run, pattern) => assert.throws(run, error => pattern.test(error.message));

test('arming needs the exact running subscription, the pinned orchestrator, no finish, and something to wait for', () => {
  const { store, parent } = fixture();
  const running = parent({ withChild: true });

  rejects(() => store.waits.armChildWait({ ...running, key: 'wrong-sub', submissionId: 'sub-other', now: T0 }),
    /does not name the admitted submission/);
  rejects(() => store.waits.armChildWait({ ...running, key: 'stale-run', executionId: 'execution-other', now: T0 }),
    /no longer current/);

  const worker = parent({ snapshot: WORKER });
  rejects(() => store.waits.armChildWait({ ...worker, key: 'not-orchestrator', now: T0 }),
    /Only an orchestrator Task/);

  const finished = parent();
  assert.equal(store.acceptFinish({
    taskId: finished.taskId, executionId: finished.executionId, submissionId: finished.submission,
    summary: 'done', key: 'finish', now: T0,
  }).accepted, true);
  rejects(() => store.waits.armChildWait({ ...finished, key: 'after-finish', now: T0 }), /Finish was accepted/);

  const armed = store.waits.armChildWait({ ...running, key: 'wait', now: T0 });
  assert.equal(armed.state, 'armed');
  assert.equal(armed.unfinishedChildren, 1);
  assert.equal(armed.wakeSeq, null);
});

test('completing with no pending event parks as waiting, releases the lease and names no resume item', () => {
  const { store, raw, parent } = fixture();
  const owner = parent({ withChild: true });

  store.waits.armChildWait({ ...owner, key: 'wait', now: T0 });
  assert.notEqual(raw(owner.taskId).claim_expires, null, 'arming never releases the lease');

  const result = store.waits.completeChildWait({ ...owner, now: T0 });
  assert.deepEqual(result, { state: 'waiting', wakeSeq: null, executionId: owner.executionId, taskId: owner.taskId });

  const parked = raw(owner.taskId);
  assert.deepEqual(
    [parked.status, parked.claim_at, parked.claim_expires, parked.resume_item_id, parked.execution_kind, parked.workflow_wake_seq],
    ['waiting', null, null, null, 'start', null],
  );
  assert.equal(store.waits.getChildWait(owner.taskId).state, 'waiting');
  assert.equal(store.counts('scope').paused, 1);
  // The child is already running and the parent's row is not claimable, so nothing new is claimed.
  assert.equal(store.claim(T0 + 1), undefined);

  assert.deepEqual(store.waits.completeChildWait({ ...owner, now: T0 + 1 }),
    { state: 'waiting', wakeSeq: null, executionId: owner.executionId, taskId: owner.taskId });
});

test('a pending event wakes immediately, freezes one sequence, and the claim reuses the execution', () => {
  const { store, raw, pending, parent } = fixture();
  const owner = parent({ withChild: true });
  pending(owner.taskId, [42]);

  store.waits.armChildWait({ ...owner, key: 'wait', now: T0 });
  const woken = store.waits.completeChildWait({ ...owner, now: T0 });
  assert.deepEqual(woken, { state: 'queued', wakeSeq: 42, executionId: owner.executionId, taskId: owner.taskId });

  const queued = raw(owner.taskId);
  assert.deepEqual([queued.status, queued.workflow_wake_seq, queued.claim_expires, queued.resume_item_id],
    ['queued', 42, null, null]);
  assert.equal(store.waits.getChildWait(owner.taskId).wakeSeq, 42);
  assert.deepEqual(store.waits.promoteChildWaits({ now: T0 }), [], 'a woken wait is never promoted twice');
  assert.deepEqual(store.waits.completeChildWait({ ...owner, now: T0 + 1 }), woken, 'a replay answers the same sequence');

  const claimed = store.claim(T0 + 1);
  assert.equal(claimed.id, owner.taskId);
  assert.equal(claimed.execution_id, owner.executionId, 'the wake continues the same child execution');
  assert.equal(`task-${owner.taskId}-${owner.executionId}-wake-${raw(owner.taskId).workflow_wake_seq}`,
    `task-${owner.taskId}-${owner.executionId}-wake-42`);

  // The pre-wake admission is gone from the claim onward; the old wait cannot be re-armed under it.
  assert.throws(() => store.waits.armChildWait({ ...owner, key: 'old-sub', now: T0 + 2 }), /has not admitted a submission yet/);
});

test('a child that finished before the park refuses the arm unless its event is already pending', () => {
  const { store, parent } = fixture();
  const owner = parent({ withChild: true });
  store.cancel('scope', owner.childId, T0);

  rejects(() => store.waits.armChildWait({ ...owner, key: 'too-late', now: T0 }),
    /no unfinished child Task and no pending event/);

  const ready = parent({ withChild: true });
  store.cancel('scope', ready.childId, T0);
  // The per-call lookup is the same injectable seam the runtime supplies once the parent-event API exists.
  const armed = store.waits.armChildWait({ ...ready, key: 'event-first', now: T0, pendingEvent: () => ({ seq: 7 }) });
  assert.equal(armed.state, 'armed');
  assert.equal(armed.unfinishedChildren, 0);
  assert.deepEqual(store.waits.completeChildWait({ ...ready, now: T0, pendingEvent: () => ({ seq: 7 }) }),
    { state: 'queued', wakeSeq: 7, executionId: ready.executionId, taskId: ready.taskId });
});

test('terminal event replay keeps the sequence and a reopened wait gets a new one', () => {
  const { store, raw, pending, parent } = fixture();
  const owner = parent({ withChild: true });
  pending(owner.taskId, [5]);

  store.waits.armChildWait({ ...owner, key: 'first', now: T0 });
  assert.equal(store.waits.completeChildWait({ ...owner, now: T0 }).wakeSeq, 5);
  store.claim(T0 + 1);
  assert.equal(store.recordAdmission({
    taskId: owner.taskId, executionId: owner.executionId, submissionId: 'sub-wake', now: T0 + 1,
  }), true);

  // The same pending event is still there (an outbox replay); this run's wait already consumed it.
  pending(owner.taskId, [5]);
  assert.equal(store.waits.completeChildWait({ ...owner, now: T0 + 2 }).wakeSeq, 5);
  assert.equal(raw(owner.taskId).workflow_wake_seq, 5);

  // Reopened after the wake run: a new key selects the new FIFO head and replaces the frozen sequence.
  pending(owner.taskId, [9, 8]);
  const reopened = { ...owner, submissionId: 'sub-wake' };
  assert.equal(store.waits.armChildWait({ ...reopened, key: 'second', now: T0 + 3 }).state, 'armed');
  assert.deepEqual(store.waits.completeChildWait({ ...reopened, now: T0 + 3 }),
    { state: 'queued', wakeSeq: 8, executionId: owner.executionId, taskId: owner.taskId });
  assert.equal(raw(owner.taskId).workflow_wake_seq, 8);
  assert.equal(store.waits.getChildWait(owner.taskId).key, 'second');
});

test('promotion never wakes a running parent and never touches an Inbox park', () => {
  const { store, raw, pending, parent } = fixture();
  const running = parent({ withChild: true });
  pending(running.taskId, [11]);
  store.waits.armChildWait({ ...running, key: 'wait', now: T0 });
  assert.deepEqual(store.waits.promoteChildWaits({ now: T0 }), [], 'armed is not waiting');
  assert.equal(raw(running.taskId).status, 'running');

  const inbox = parent({ withChild: true });
  const parked = store.park({
    taskId: inbox.taskId, executionId: inbox.executionId, submissionId: inbox.submission,
    kind: 'question', prompt: 'Which one?', key: 'inbox', now: T0,
  });
  pending(inbox.taskId, [12]);
  assert.deepEqual(store.waits.promoteChildWaits({ now: T0 }), []);
  assert.equal(raw(inbox.taskId).status, 'waiting');
  assert.equal(raw(inbox.taskId).resume_item_id, parked.itemId);
  assert.equal(store.waits.getChildWait(inbox.taskId), undefined);

  // Generic Inbox behaviour is unchanged: the response is still the only transition out of that wait.
  assert.equal(store.respond('scope', parked.itemId, 'the left one', T0 + 1).taskStatus, 'queued');
  assert.equal(raw(inbox.taskId).execution_kind, 'resume');
  assert.equal(raw(inbox.taskId).resume_item_id, parked.itemId);
});

test('cancellation fences a parked child wait and stops all promotion', () => {
  const { store, raw, pending, parent } = fixture();
  const owner = parent({ withChild: true });
  store.waits.armChildWait({ ...owner, key: 'wait', now: T0 });
  store.waits.completeChildWait({ ...owner, now: T0 });

  store.cancel('scope', owner.taskId, T0 + 1);
  pending(owner.taskId, [21]);
  assert.deepEqual(store.waits.promoteChildWaits({ now: T0 + 2 }), []);
  assert.equal(raw(owner.taskId).status, 'cancelled');
  assert.equal(raw(owner.taskId).workflow_wake_seq, null);
  assert.equal(raw(owner.childId).status, 'cancelled', 'the child is stopped with its parent');
  rejects(() => store.waits.completeChildWait({ ...owner, now: T0 + 3 }), /terminal/);
});

test('a stale submission or execution cannot complete the wait', () => {
  const { store, raw, parent } = fixture();
  const owner = parent({ withChild: true });
  store.waits.armChildWait({ ...owner, key: 'wait', now: T0 });

  rejects(() => store.waits.completeChildWait({ ...owner, submissionId: 'sub-other', now: T0 }),
    /another submission/);
  rejects(() => store.waits.completeChildWait({ ...owner, executionId: 'execution-other', now: T0 }),
    /another execution/);
  assert.deepEqual([raw(owner.taskId).status, raw(owner.taskId).claim_expires === null], ['running', false]);
  assert.equal(store.waits.getChildWait(owner.taskId).state, 'armed');
});

test('promotion is bounded FIFO across parents and each lookup chooses its lowest pending sequence', () => {
  const { store, raw, pending, parent } = fixture();
  const first = parent({ withChild: true });
  const second = parent({ withChild: true });
  for (const owner of [first, second]) {
    store.waits.armChildWait({ ...owner, key: `wait-${owner.taskId}`, now: T0 });
    store.waits.completeChildWait({ ...owner, now: T0 });
  }
  pending(first.taskId, [9, 3]);
  pending(second.taskId, [20]);

  assert.deepEqual(store.waits.promoteChildWaits({ now: T0 + 1, limit: 1 }),
    [{ taskId: first.taskId, executionId: first.executionId, wakeSeq: 3 }]);
  assert.equal(raw(first.taskId).status, 'queued');
  assert.equal(raw(second.taskId).status, 'waiting');

  assert.deepEqual(store.waits.promoteChildWaits({ now: T0 + 2 }), [{ taskId: second.taskId, executionId: second.executionId, wakeSeq: 20 }]);
  assert.equal(raw(second.taskId).workflow_wake_seq, 20);
});
