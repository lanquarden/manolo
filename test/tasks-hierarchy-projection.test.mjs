// The Tasks hierarchy's server side: the ledger derives each row's place in the tree from its own lineage columns, and the
// delegated list carries it as bounded, additive fields.
//
// What this file pins, and what it refuses to let the projection claim:
//
//   - a parent with children states the pinned orchestrator flag and its direct-child totals, and names no parent;
//   - a child names the parent Task the page can verify, with the title the parent carries;
//   - an edge the ledger cannot resolve - a session no row binds, a parent in another scope, a row naming itself - is
//     unknown lineage, so no parent is named rather than a parent invented;
//   - the derivation adds no row, drops none, and leaves the scope's own counts exactly where they were;
//   - a child whose parent is not in the page it was read from still carries the verified edge, which is what lets the
//     browser say "parent not in this view" instead of quietly re-parenting it;
//   - no raw session id crosses the boundary.

import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createOwnerWorkspace } from '../src/owner-workspace.mjs';
import { openTaskStore } from '../src/task-store.mjs';
import { taskChildrenLine } from '../web/features/tasks/model.ts';

const T0 = 1_700_000_000_000;
const ORCHESTRATOR = { id: 'orchestrator', revision: 'r1', orchestrator: true };
const WORKER = { id: 'worker', revision: 'r1' };
// The scope is the store's own derivation of the owner and this agent, the same one the delegated route names.
const SCOPE = 'owner:agent';
const OTHER_SCOPE = 'other-scope';
const AGENT = 'agent';
const OWNER = 'owner';

// A store plus the small set of moves that make a parent an admitted orchestrator: a created Task, the claim that makes it
// running, the Pi conversation it is bound to, and the admission a child creation is fenced against.
function fixture({ maxActiveChildren } = {}) {
  const store = openTaskStore(new DatabaseSync(':memory:'), maxActiveChildren === undefined ? {} : { maxActiveChildren });
  let keys = 0;
  const key = label => `${label}-${++keys}`;
  const orchestrator = ({ title = 'Prepare the release preview', scope = SCOPE, snapshot = ORCHESTRATOR, now = T0 } = {}) => {
    const task = store.create({
      owner: OWNER, agent: AGENT, scope, originTurnId: 'turn-root', title, input: 'plan', key: key('root'),
      blueprintSnapshot: snapshot, parentSessionId: `conversation-${keys}`, now,
    });
    const claimed = store.claim(now);
    assert.equal(claimed.id, task.id);
    const sessionId = `pi-${task.id}`;
    assert.equal(store.bindTaskSession({ taskId: task.id, executionId: claimed.execution_id, sessionId, now: now + 1 }), true);
    assert.equal(store.recordAdmission({ taskId: task.id, executionId: claimed.execution_id, submissionId: 'sub-parent', now: now + 2 }), true);
    return { id: task.id, sessionId, executionId: claimed.execution_id };
  };
  const child = (parent, { title = 'A child', scope = SCOPE, now = T0 + 10, session = parent.sessionId } = {}) => store.create({
    owner: OWNER, agent: AGENT, scope, originTurnId: 'turn-child', title, input: 'work', key: key('child'),
    blueprintSnapshot: WORKER, parentSessionId: session,
    parentExecution: { taskId: parent.id, executionId: parent.executionId, submissionId: 'sub-parent' },
    now,
  });
  const plain = (title, { scope = SCOPE, now = T0 + 20 } = {}) => store.create({
    owner: OWNER, agent: AGENT, scope, originTurnId: 'turn-plain', title, input: 'work', key: key('plain'),
    blueprintSnapshot: WORKER, now,
  });
  const set = (taskId, changes) => {
    const entries = Object.entries(changes);
    store.db.prepare(`UPDATE task_ledger SET ${entries.map(([column]) => `${column}=?`).join(', ')} WHERE id=?`)
      .run(...entries.map(([, value]) => value), taskId);
  };
  const rowOf = (tasks, id) => tasks.find(task => task.id === id);
  // The delegated producer, wired the way the worker wires it: the owner is asserted, and the scope comes from the store.
  const workspace = createOwnerWorkspace({
    ledger: store, inbox: { openCount: () => 0 }, agentId: AGENT,
    sessionKey: ({ owner, agent }) => `${owner}:${agent}`,
  });
  const scope = `${OWNER}:${AGENT}`;
  const delegatedTasks = (query = '') =>
    workspace.read({ route: 'tasks', method: 'GET', params: {}, query: new URLSearchParams(query), owner: OWNER }).body;
  return { store, orchestrator, child, plain, set, rowOf, delegatedTasks, scope };
}

test('a parent states its kind and its direct children, and a child names the parent the ledger verifies', () => {
  const { store, orchestrator, child, plain, rowOf, scope } = fixture();
  try {
    const parent = orchestrator();
    const first = child(parent, { title: 'Capture reference screens' });
    const second = child(parent, { title: 'Draft release notes' });
    const standalone = plain('A standalone task');

    const active = store.active(scope, T0 + 100);
    const parentRow = rowOf(active, parent.id);
    // The parent: the pinned snapshot's flag and the two measured totals. It has no parent, so it names none.
    assert.equal(parentRow.isOrchestrator, true);
    assert.equal(parentRow.childCount, 2);
    assert.equal(parentRow.activeChildCount, 2);
    assert.equal(parentRow.parentTaskId, undefined);
    assert.equal(parentRow.parentTaskTitle, undefined);

    // Each child: the verified parent Task and its title, and no child counts of its own.
    for (const created of [first, second]) {
      const row = rowOf(active, created.id);
      assert.equal(row.parentTaskId, parent.id);
      assert.equal(row.parentTaskTitle, 'Prepare the release preview');
      assert.equal(row.isOrchestrator, undefined);
      assert.equal(row.childCount, undefined);
      assert.equal(row.activeChildCount, undefined);
    }

    // A Task with no parent and no children carries none of the fields: absence is the ordinary Task, not a claim.
    const standaloneRow = rowOf(active, standalone.id);
    for (const field of ['isOrchestrator', 'parentTaskId', 'parentTaskTitle', 'childCount', 'activeChildCount', 'parentSessionId']) {
      assert.equal(standaloneRow[field], undefined, field);
    }
  } finally { store.db.close(); }
});

test('lineage the ledger cannot verify is unknown, never invented', () => {
  const { store, orchestrator, child, plain, set, rowOf, scope } = fixture();
  try {
    const parent = orchestrator();
    const first = child(parent);
    // A session no row binds: the column is not proof that a parent exists.
    set(first.id, { parent_session_id: 'conversation-nobody-binds' });
    // A row that names its own session: a self-link is not a parent.
    const selfLinked = plain('Self linked');
    set(selfLinked.id, { task_session_id: 'pi-self', parent_session_id: 'pi-self' });
    // A row in another scope naming this parent's session: the edge crosses a scope, so it is not this Task's parent.
    const foreign = plain('Foreign child', { scope: 'another-scope' });
    set(foreign.id, { parent_session_id: parent.sessionId });

    const active = store.active(scope, T0 + 100);
    assert.equal(rowOf(active, first.id).parentTaskId, undefined);
    assert.equal(rowOf(active, first.id).parentTaskTitle, undefined);
    assert.equal(rowOf(active, selfLinked.id).parentTaskId, undefined);
    // The foreign child is not in this scope's list at all, and no row in this scope claims it.
    assert.equal(rowOf(active, foreign.id), undefined);
    assert.deepEqual(store.active('another-scope', T0 + 100).map(task => task.id), [foreign.id]);
    assert.equal(store.active('another-scope', T0 + 100)[0].parentTaskId, undefined);
  } finally { store.db.close(); }
});

test('a child whose parent is on another page still carries the verified edge the browser needs', () => {
  const { store, orchestrator, child, set, rowOf, scope } = fixture();
  try {
    const parent = orchestrator();
    const finished = child(parent, { title: 'Check baseline behavior' });
    set(finished.id, { status: 'done', outcome: 'Baseline list and detail checks passed.' });

    // The parent is running, so it is in Active; the child settled, so it is in History. Neither page carries both ends.
    const active = store.active(scope, T0 + 100);
    const history = store.history(scope, {}, T0 + 100);
    assert.equal(rowOf(history.tasks, parent.id), undefined, 'the parent is not on the child\'s page');
    const childRow = rowOf(history.tasks, finished.id);
    assert.equal(childRow.parentTaskId, parent.id, 'the verified edge travels even when the parent is not in the page');
    assert.equal(childRow.parentTaskTitle, 'Prepare the release preview');
    // The parent's own row still counts the child it has, whatever page the child was read from.
    assert.equal(rowOf(active, parent.id).childCount, 1);
    assert.equal(rowOf(active, parent.id).activeChildCount, 0);
  } finally { store.db.close(); }
});

// The tally's own blind spot, from a real store: `active` is queued, running or waiting, so a done, a failed and a
// cancelled child are one bucket - "inactive" - and nothing in the row says which. A report card that turned that bucket
// into "finished" claimed three children had finished where one had, so the mixed case is pinned here on the row the
// ledger actually projects, and on the line the card renders from it.
test('a done, a failed and a cancelled child are none active, never three finished', () => {
  const { store, orchestrator, child, set, rowOf, scope } = fixture();
  try {
    const parent = orchestrator();
    // Settled one at a time, because a child that is still queued or running counts against the ledger's fan-out cap and
    // the cap (not this projection) is what `task-fanout-cap.test.mjs` pins. The subject here is the tally's blind spot:
    // three children in three different terminal states, all inactive, and one sentence that must not say "finished".
    const done = child(parent, { title: 'Shipped', now: T0 + 10 });
    set(done.id, { status: 'done', outcome: 'Merged.' });
    const failed = child(parent, { title: 'Broke', now: T0 + 11 });
    set(failed.id, { status: 'failed', outcome: 'The check failed.' });
    const cancelled = child(parent, { title: 'Set aside', now: T0 + 12 });
    set(cancelled.id, { status: 'cancelled' });

    const parentRow = rowOf(store.active(scope, T0 + 100), parent.id);
    assert.equal(parentRow.childCount, 3);
    assert.equal(parentRow.activeChildCount, 0, 'none of the three is queued, running or waiting');
    // The tally cannot tell the three apart, so the row may state the total and the zero and nothing else about them.
    assert.equal(taskChildrenLine(parentRow), 'Children: 3, none active');
    assert.notEqual(taskChildrenLine(parentRow), 'Children: 3 finished');
  } finally { store.db.close(); }
});

test('the derivation is count-neutral: no row is added or dropped and the scope counts do not move', () => {
  const { store, orchestrator, child, plain, scope } = fixture();
  try {
    const parent = orchestrator();
    child(parent, { title: 'One' });
    child(parent, { title: 'Two' });
    const standalone = plain('Three');
    store.db.prepare('UPDATE task_ledger SET status=? WHERE id=?').run('running', standalone.id);

    const before = store.counts(scope);
    const active = store.active(scope, T0 + 100);
    const history = store.history(scope, {}, T0 + 100);
    const after = store.counts(scope);

    // Four rows were created and four are read back: three active and none settled. Nesting changes nothing about that.
    assert.equal(active.length, 4);
    assert.equal(history.tasks.length, 0);
    assert.deepEqual(after, before);
    assert.deepEqual(store.counts(scope), { running: 2, paused: 0 });
    // And every row is still its own row - the tree is a view the browser builds, not a second projection.
    assert.deepEqual([...new Set(active.map(task => task.id))].length, active.length);
  } finally { store.db.close(); }
});

test('the delegated list carries the hierarchy fields, bounded and additive', () => {
  const { store, orchestrator, child, plain, set, delegatedTasks } = fixture();
  try {
    const parent = orchestrator();
    const kid = child(parent, { title: 'Validate responsive layout' });
    const standalone = plain('A standalone task');
    // A parent title longer than the row cap is cut, exactly like every other title on the row.
    set(parent.id, { title: 'P'.repeat(300) });
    // One settled child: the parent's totals must keep the two buckets apart.
    set(kid.id, { status: 'done', outcome: '320px passed.' });

    const historyAnswer = delegatedTasks('status=history');
    const historyRow = historyAnswer.history.find(row => row.id === kid.id);
    assert.ok(historyRow, 'the settled child is in History');
    assert.equal(historyRow.parentTaskId, parent.id);
    assert.equal(historyRow.parentTaskTitle.length, 120);
    assert.equal(historyRow.isOrchestrator, undefined);

    const activeAnswer = delegatedTasks();
    const parentRow = activeAnswer.active.find(row => row.id === parent.id);
    assert.equal(parentRow.isOrchestrator, true);
    assert.equal(parentRow.childCount, 1);
    assert.equal(parentRow.activeChildCount, 0, 'a settled child is not an active one');
    const standaloneRow = activeAnswer.active.find(row => row.id === standalone.id);
    assert.equal(standaloneRow.parentTaskId, undefined);
    assert.equal(standaloneRow.childCount, undefined);
    // The declared row is the whole row: no raw session, no ledger column.
    for (const row of [...activeAnswer.active, ...activeAnswer.history]) {
      assert.equal(row.parentSessionId, undefined);
      assert.equal(row.task_session_id, undefined);
      assert.equal(row.scope, undefined);
    }
  } finally { store.db.close(); }
});

test('a pinned orchestrator with no children yet states a known zero', () => {
  const { store, orchestrator, rowOf, scope } = fixture();
  try {
    const parent = orchestrator();
    const row = rowOf(store.active(scope, T0 + 100), parent.id);
    assert.equal(row.isOrchestrator, true);
    assert.equal(row.childCount, 0);
    assert.equal(row.activeChildCount, 0);
  } finally { store.db.close(); }
});

test('an edge the ledger could not have written is counted for neither side', () => {
  const { store, orchestrator, child, plain, set, rowOf, scope } = fixture();
  try {
    const parent = orchestrator();
    const real = child(parent, { title: 'A real child' });
    // A row that names its own session: it is no parent of itself, so it is no child of itself either - it was reproduced
    // as "no parent, one finished child", a count of one row that does not exist.
    const selfLinked = plain('Self linked');
    set(selfLinked.id, { task_session_id: 'pi-self', parent_session_id: 'pi-self' });
    // A row in this scope that names the parent's session but belongs to another owner: `create` refuses that edge (it
    // compares scope, owner and agent), so the projection may not accept it either.
    const foreignOwner = plain('Another owner', { scope: SCOPE });
    set(foreignOwner.id, { owner: 'someone-else', agent: 'another-agent', parent_session_id: parent.sessionId });
    const foreignAgent = plain('Another agent', { scope: SCOPE });
    set(foreignAgent.id, { agent: 'another-agent', parent_session_id: parent.sessionId });

    const active = store.active(scope, T0 + 100);
    const parentRow = rowOf(active, parent.id);
    // One child, and one child only: the two cross-identity rows are not this Task's children.
    assert.equal(parentRow.childCount, 1);
    assert.equal(parentRow.activeChildCount, 1);
    assert.equal(rowOf(active, real.id).parentTaskId, parent.id);
    // And each refused edge names no parent, so the row is not drawn under a Task that never started it.
    assert.equal(rowOf(active, foreignOwner.id).parentTaskId, undefined);
    assert.equal(rowOf(active, foreignAgent.id).parentTaskId, undefined);
    // The self-link is nobody's child and nobody's parent.
    const selfRow = rowOf(active, selfLinked.id);
    assert.equal(selfRow.parentTaskId, undefined);
    assert.equal(selfRow.childCount, undefined, 'a self-link is not a child of its own row');
    assert.equal(store.children(scope, 'pi-self').length, 0);
  } finally { store.db.close(); }
});

test('one page costs the same number of statements whatever its size', () => {
  const { store, orchestrator, child, plain, scope } = fixture();
  try {
    const parent = orchestrator();
    child(parent, { title: 'One child' });
    const single = plain('Only row');
    // The page's own projection must not read per row: it is the same handful of statements for one row as for many.
    const statements = read => {
      const prepare = store.db.prepare.bind(store.db);
      let count = 0;
      store.db.prepare = sql => {
        count += 1;
        return prepare(sql);
      };
      try {
        read();
      } finally {
        delete store.db.prepare;
      }
      return count;
    };
    store.db.prepare('SELECT 1').get();
    const small = statements(() => store.active(scope, T0 + 100));
    for (let index = 0; index < 40; index += 1) plain(`Filler ${index}`);
    const large = statements(() => store.active(scope, T0 + 100));
    // One statement for the page itself, and one for each of its four batched reads - whatever the page carries.
    assert.equal(small, 5);
    assert.equal(large, small, 'a larger page cost more statements than a smaller one');
    // And what those statements answer is still the whole projection.
    const rows = store.active(scope, T0 + 100);
    assert.equal(rows.length, 43);
    assert.equal(rows.find(row => row.id === single.id).childCount, undefined);
    assert.equal(rows.find(row => row.id === parent.id).childCount, 1);
  } finally { store.db.close(); }
});

test('a child page is bounded and asks its question exactly, and the tally still counts every child', () => {
  // Three children live at once is the point of this page test (a bounded page over three, and a tally of three), so the
  // store is opened with a cap above the default two. The default cap and its refusal have their own test file.
  const { store, orchestrator, child, scope } = fixture({ maxActiveChildren: 3 });
  try {
    const parent = orchestrator();
    const first = child(parent, { title: 'First', now: T0 + 10 });
    const second = child(parent, { title: 'Second', now: T0 + 11 });
    const third = child(parent, { title: 'Third', now: T0 + 12 });

    // The page is bounded to what was asked for, and the totals behind it are not: the parent's quiet view counts all three.
    assert.deepEqual(store.children(scope, parent.sessionId, { limit: 2 }).map(task => task.id), [first.id, second.id]);
    const parentRow = store.active(scope, T0 + 100).find(row => row.id === parent.id);
    assert.equal(parentRow.childCount, 3);
    assert.equal(parentRow.activeChildCount, 3);
    // The exact membership question is answered whatever the page carries, which is what a review binding needs.
    for (const task of [first, second, third]) assert.equal(store.isChild(scope, parent.sessionId, task.id), true, task.title);
    const standalone = store.active(scope, T0 + 100).find(row => row.id !== parent.id && row.id !== first.id &&
      row.id !== second.id && row.id !== third.id);
    if (standalone) assert.equal(store.isChild(scope, parent.sessionId, standalone.id), false);
    assert.equal(store.isChild(scope, parent.sessionId, 'f'.repeat(32)), false);
    assert.equal(store.isChild(scope, 'a-session-nothing-binds', first.id), false);
    // The default page is the ledger's own list cap, not the whole history of a session.
    assert.equal(store.children(scope, parent.sessionId).length, 3);
  } finally { store.db.close(); }
});
