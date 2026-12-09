import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { openTaskStore } from '../src/task-store.mjs';

// Task lineage: the immutable session a Task was created from, and the Task's own Pi conversation. The two columns are the
// only relation - a child names its parent's session in `parent_session_id`, and the parent names its own conversation in
// `task_session_id` - so no answer here is inferred from a turn. Everything else in this file follows from that: a parent
// execution is verified rather than believed, a finish waits for the work that parent started, and a cancellation walks the
// same links in the same transaction. The last two cases prove the edges: a child whose row was hand-edited out of scope,
// and a cycle no API can describe.

const T0 = 1_700_000_000_000;
const ORCHESTRATOR = { id: 'orchestrator', revision: 'r1', orchestrator: true };
const WORKER = { id: 'worker', revision: 'r1' };

function fixture() {
  // These cases describe lineage and the cancellation cascade, not the fan-out cap, and several of them need more than two
  // children of one parent alive at once (the cascade stops three, and a lineage case creates three to prove the relation
  // is the column). The cap is therefore raised for this fixture and tested on its own in
  // `test/task-fanout-cap.test.mjs`, against a store left at the default.
  const store = openTaskStore(new DatabaseSync(':memory:'), { maxActiveChildren: 8 });
  const raw = id => store.db.prepare('SELECT * FROM task_ledger WHERE id=?').get(id);
  let keys = 0;
  let sessions = 0;
  const key = label => `${label}-${++keys}`;
  // A parent that is genuinely running *and* admitted: the exact fence a child creation has to name. Its own Pi
  // conversation (`sessionId`) is a different id from the Conversation it was created from (`conversationId`), exactly as
  // the work-session store mints them, so the two relations can be told apart in every assertion below.
  const orchestrator = ({ conversationId = `conversation-${++sessions}`, sessionId, snapshot = ORCHESTRATOR, scope = 'scope',
    owner = 'owner', agent = 'agent', originTurnId = 'turn-root', now = T0 } = {}) => {
    const task = store.create({
      owner, agent, scope, originTurnId, title: 'root', input: 'root',
      blueprintSnapshot: snapshot === null ? undefined : snapshot,
      parentSessionId: conversationId, key: key('root'), now,
    });
    const claimed = store.claim(now);
    assert.equal(claimed.id, task.id, 'the fixture claims the row it just created');
    const bound = sessionId ?? `pi-${task.id}`;
    assert.equal(store.bindTaskSession({ taskId: task.id, executionId: claimed.execution_id, sessionId: bound, now }), true);
    assert.equal(store.recordAdmission({ taskId: task.id, executionId: claimed.execution_id, submissionId: 'sub-parent', now }), true);
    return {
      taskId: task.id, executionId: claimed.execution_id, submissionId: 'sub-parent', sessionId: bound, conversationId,
      scope, owner, agent,
    };
  };
  const childArgs = parent => ({
    owner: 'owner', agent: 'agent', scope: 'scope',
    // A spoofed origin: the ledger records the parent's origin regardless.
    originTurnId: 'spoofed-turn', title: 'child', input: 'child', blueprintSnapshot: WORKER,
    parentSessionId: parent.sessionId,
    parentExecution: { taskId: parent.taskId, executionId: parent.executionId, submissionId: parent.submissionId },
  });
  const children = id => store.db.prepare('SELECT * FROM task_ledger WHERE parent_session_id=? ORDER BY rowid').all(id);
  const outcomeEvents = id => store.db.prepare(`SELECT count(*) AS n FROM task_events WHERE task_id=? AND kind='outcome'`).get(id).n;
  return { store, raw, key, orchestrator, childArgs, children, outcomeEvents };
}

test('a ledger from before this slice gains the nullable lineage columns, reads unchanged and keeps lineage across a reopen', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-lineage-migrate-'));
  const path = join(dir, 'tasks.sqlite');
  const legacyId = (() => {
    const store = openTaskStore(new DatabaseSync(path));
    try {
      return store.create({ owner: 'owner', agent: 'agent', scope: 'scope', originTurnId: 'turn', title: 'legacy', input: 'legacy', blueprintSnapshot: ORCHESTRATOR, key: 'legacy-create', now: T0 }).id;
    } finally { store.db.close(); }
  })();
  try {
    // The shape of a ledger written before lineage existed: the columns and their indexes are not there, and a Task is.
    const old = new DatabaseSync(path);
    old.exec('DROP INDEX IF EXISTS task_ledger_parent_session');
    old.exec('DROP INDEX IF EXISTS task_ledger_task_session');
    old.exec('ALTER TABLE task_ledger DROP COLUMN parent_session_id');
    old.exec('ALTER TABLE task_ledger DROP COLUMN task_session_id');
    old.close();

    const migrated = openTaskStore(new DatabaseSync(path));
    try {
      const columns = new Set(migrated.db.prepare('PRAGMA table_info(task_ledger)').all().map(column => column.name));
      assert.deepEqual(['parent_session_id', 'task_session_id'].filter(name => !columns.has(name)), []);
      const indexes = new Set(migrated.db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map(index => index.name));
      assert.deepEqual(['task_ledger_parent_session', 'task_ledger_task_session'].filter(name => !indexes.has(name)), []);
      const row = migrated.db.prepare('SELECT * FROM task_ledger WHERE id=?').get(legacyId);
      assert.deepEqual([row.title, row.status, row.parent_session_id, row.task_session_id], ['legacy', 'queued', null, null]);
      assert.equal('parentSessionId' in migrated.get('scope', legacyId, T0), false, 'a legacy Task shows no parent');
      assert.deepEqual(migrated.children('scope', 'anything'), [], 'a Task with no session has no children');

      // The legacy row still behaves as it did: it is claimed, bound once, and can be the parent of a child.
      const claimed = migrated.claim(T0);
      assert.equal(migrated.bindTaskSession({ taskId: legacyId, executionId: claimed.execution_id, sessionId: 'conversation-legacy', now: T0 }), true);
      assert.equal(migrated.recordAdmission({ taskId: legacyId, executionId: claimed.execution_id, submissionId: 'sub-legacy', now: T0 }), true);
      migrated.create({
        owner: 'owner', agent: 'agent', scope: 'scope', originTurnId: 'turn', title: 'child', input: 'child',
        blueprintSnapshot: WORKER, key: 'legacy-child', now: T0 + 1,
        parentSessionId: 'conversation-legacy',
        parentExecution: { taskId: legacyId, executionId: claimed.execution_id, submissionId: 'sub-legacy' },
      });
      assert.equal(migrated.children('scope', 'conversation-legacy').length, 1);
    } finally { migrated.db.close(); }

    // A reopen is not a second migration, and it forgets no lineage.
    const reopened = openTaskStore(new DatabaseSync(path));
    try {
      const parent = reopened.db.prepare('SELECT * FROM task_ledger WHERE id=?').get(legacyId);
      assert.equal(parent.task_session_id, 'conversation-legacy');
      const listed = reopened.children('scope', 'conversation-legacy');
      assert.deepEqual(listed.map(child => child.title), ['child']);
      assert.equal(listed[0].parentSessionId, 'conversation-legacy');
    } finally { reopened.db.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a root Task records its Conversation and a child records the parent session, inheriting the parent origin', () => {
  const { store, raw, key, orchestrator, childArgs, children } = fixture();
  try {
    const parent = orchestrator();
    const rootView = store.get('scope', parent.taskId, T0);
    assert.equal(rootView.parentSessionId, parent.conversationId, 'a Task the owner asked for records the Conversation it came from');

    const child = store.create({ ...childArgs(parent), key: key('child'), now: T0 + 10 });
    const childRow = raw(child.id);
    assert.deepEqual([childRow.parent_session_id, childRow.origin_turn_id], [parent.sessionId, 'turn-root']);
    assert.equal(child.parentSessionId, parent.sessionId);
    assert.equal(childRow.task_session_id, null, 'a child is bound to its own conversation only when that conversation exists');

    // The relation is the column, in the owner's scope: it is the same answer before and after any turn. The Conversation
    // names the Task the owner asked for; the parent Task's own conversation names the work it started.
    assert.deepEqual(children(parent.sessionId).map(row => row.id), [child.id]);
    assert.deepEqual(store.children('scope', parent.sessionId).map(task => task.id), [child.id]);
    assert.deepEqual(store.children('scope', parent.conversationId).map(task => task.id), [parent.taskId]);
    assert.deepEqual(store.children('other-scope', parent.sessionId), []);
    assert.deepEqual(store.children('scope', 'conversation-unknown'), []);

    // An idempotent create keeps its receipt, and the same key cannot be replayed onto a different lineage.
    const replay = store.create({ ...childArgs(parent), key: key('child-replay'), now: T0 + 20 });
    assert.notEqual(replay.id, child.id, 'a fresh key is a fresh Task');
    const receipt = store.create({ ...childArgs(parent), key: 'child-fixed', now: T0 + 30 });
    assert.deepEqual(store.create({ ...childArgs(parent), key: 'child-fixed', now: T0 + 40 }), receipt);
    assert.throws(
      () => store.create({ ...childArgs(parent), key: 'child-fixed', parentSessionId: 'conversation-other', now: T0 + 50 }),
      { statusCode: 409, message: 'Operation key already used' },
    );
    // A root Task keeps the old signature: no parent session, no parent execution, nothing to verify.
    const rootless = store.create({ owner: 'owner', agent: 'agent', scope: 'scope', originTurnId: 'turn', title: 'plain', input: 'plain', key: key('plain'), now: T0 + 60 });
    assert.equal('parentSessionId' in rootless, false);
    assert.equal(raw(rootless.id).parent_session_id, null);
  } finally { store.db.close(); }
});

test('a spoofed parent session, task, execution, submission, owner or scope is refused and creates nothing', () => {
  const { store, key, orchestrator, childArgs, children } = fixture();
  try {
    const parent = orchestrator();
    const base = childArgs(parent);
    const refused = (overrides, message) => assert.throws(
      () => store.create({ ...base, key: key('refused'), now: T0 + 10, ...overrides }),
      { statusCode: 409, ...(message && { message }) },
    );

    // The session is the relation, so a different session names no parent even when the task id is right.
    refused({ parentSessionId: 'conversation-2' }, 'The parent Task execution is not current');
    // The task id is verified against the session, so naming somebody else's (or a made-up) Task is refused too.
    refused({ parentExecution: { ...base.parentExecution, taskId: 'f'.repeat(32) } }, 'The parent Task execution is not current');
    // The execution must be the running one.
    refused({ parentExecution: { ...base.parentExecution, executionId: 'f'.repeat(32) } }, 'The parent Task execution is not current');
    // And the submission must be the exact admission that execution recorded.
    refused({ parentExecution: { ...base.parentExecution, submissionId: 'sub-other' } }, 'The parent Task execution is not current');
    // An owner or scope that is not the parent's is not this Task's lineage.
    refused({ owner: 'intruder' }, 'The parent Task belongs to a different owner or scope');
    refused({ agent: 'intruder' }, 'The parent Task belongs to a different owner or scope');
    refused({ scope: 'other' }, 'The parent Task belongs to a different owner or scope');
    // A Task's own conversation cannot be a Conversation: without the execution identity there is nothing to verify.
    refused({ parentExecution: undefined }, 'A session that belongs to a Task can only create a child Task with its execution identity');
    // An empty parent session is invalid rather than silently a root.
    assert.throws(() => store.create({ ...base, parentSessionId: '', key: key('empty'), now: T0 + 20 }), { statusCode: 400 });

    assert.deepEqual(children(parent.sessionId), [], 'no failed attempt left a row behind');
    // A numeric Pi session id is normalised like a submission id, so it is stored and matched as text.
    const numeric = orchestrator({ sessionId: 12, now: T0 + 100 });
    const numericChild = store.create({ ...childArgs(numeric), key: key('numeric'), now: T0 + 110 });
    assert.deepEqual([
      numericChild.parentSessionId,
      store.db.prepare('SELECT parent_session_id AS p FROM task_ledger WHERE id=?').get(numericChild.id).p,
      store.db.prepare('SELECT task_session_id AS s FROM task_ledger WHERE id=?').get(numeric.taskId).s,
    ], ['12', '12', '12']);
    assert.deepEqual(store.children('scope', '12').map(task => task.id), [numericChild.id]);
  } finally { store.db.close(); }
});

test('nesting is denied both ways: only a pinned orchestrator creates, and a child is never an orchestrator', () => {
  const { store, key, raw, orchestrator, childArgs } = fixture();
  try {
    // A pinned Blueprint that is not the orchestrator cannot start a Task.
    const workerParent = orchestrator({ snapshot: WORKER, now: T0 + 100 });
    assert.throws(
      () => store.create({ ...childArgs(workerParent), key: key('worker-child'), now: T0 + 110 }),
      { statusCode: 409, message: 'Only an orchestrator Task can create a child Task' },
    );
    // A legacy Task with no pinned snapshot is not an orchestrator either: the flag is read, never assumed.
    const legacyParent = orchestrator({ snapshot: null, now: T0 + 200 });
    assert.throws(
      () => store.create({ ...childArgs(legacyParent), key: key('legacy-child'), now: T0 + 210 }),
      { statusCode: 409, message: 'Only an orchestrator Task can create a child Task' },
    );

    // An orchestrator creates a normal child.
    const parent = orchestrator();
    const child = store.create({ ...childArgs(parent), key: key('child'), now: T0 + 10 });
    assert.equal(child.status, 'queued');
    // But it cannot create a second orchestrator.
    assert.throws(
      () => store.create({ ...childArgs(parent), blueprintSnapshot: { ...WORKER, orchestrator: true }, key: key('orchestrated-child'), now: T0 + 20 }),
      { statusCode: 409, message: 'A Task cannot create another orchestrator Task' },
    );

    // A child with its own conversation is not an orchestrator, so delegation does not deepen into a chain.
    const claimed = store.claim(T0 + 30);
    assert.equal(claimed.id, child.id);
    store.bindTaskSession({ taskId: child.id, executionId: claimed.execution_id, sessionId: 'conversation-child', now: T0 + 30 });
    store.recordAdmission({ taskId: child.id, executionId: claimed.execution_id, submissionId: 'sub-child', now: T0 + 30 });
    assert.throws(
      () => store.create({
        owner: 'owner', agent: 'agent', scope: 'scope', originTurnId: 'turn', title: 'grandchild', input: 'grandchild',
        blueprintSnapshot: WORKER, key: key('grandchild'), now: T0 + 40,
        parentSessionId: 'conversation-child',
        parentExecution: { taskId: child.id, executionId: claimed.execution_id, submissionId: 'sub-child' },
      }),
      { statusCode: 409, message: 'Only an orchestrator Task can create a child Task' },
    );
    assert.equal(raw(child.id).parent_session_id, parent.sessionId);
  } finally { store.db.close(); }
});

test('binding a Task session is idempotent, immutable, unique, and only the current execution may write it', () => {
  const { store, raw, key, orchestrator } = fixture();
  try {
    const create = () => store.create({
      owner: 'owner', agent: 'agent', scope: 'scope', originTurnId: 'turn', title: 'task', input: 'task',
      key: key('task'), now: T0,
    });
    const queued = create();
    // A Task without an execution has no writer: the binding is a step of one execution.
    assert.equal(store.bindTaskSession({ taskId: queued.id, executionId: 'f'.repeat(32), sessionId: 'session-a', now: T0 }), false);
    assert.equal(raw(queued.id).task_session_id, null);
    assert.throws(() => store.bindTaskSession({ taskId: queued.id, executionId: 'f'.repeat(32), sessionId: '', now: T0 }), { statusCode: 400 });

    const claimed = store.claim(T0);
    assert.equal(claimed.id, queued.id);
    // A stale execution is not the writer, and writes nothing.
    assert.equal(store.bindTaskSession({ taskId: queued.id, executionId: 'f'.repeat(32), sessionId: 'session-a', now: T0 }), false);
    assert.equal(raw(queued.id).task_session_id, null);
    assert.equal(store.bindTaskSession({ taskId: queued.id, executionId: claimed.execution_id, sessionId: 'session-a', now: T0 + 1 }), true);
    // Idempotent for the same session and the same execution.
    assert.equal(store.bindTaskSession({ taskId: queued.id, executionId: claimed.execution_id, sessionId: 'session-a', now: T0 + 2 }), true);
    assert.equal(raw(queued.id).updated_at, new Date(T0 + 1).toISOString(), 'an idempotent bind writes nothing');
    // The column is immutable: a second session is a rebinding, never an overwrite.
    assert.throws(
      () => store.bindTaskSession({ taskId: queued.id, executionId: claimed.execution_id, sessionId: 'session-b', now: T0 + 3 }),
      { statusCode: 409, message: 'This Task is already bound to another session' },
    );
    assert.equal(raw(queued.id).task_session_id, 'session-a');

    // A Pi conversation belongs to at most one Task.
    const second = create();
    const secondClaim = store.claim(T0 + 10);
    assert.equal(secondClaim.id, second.id);
    assert.throws(
      () => store.bindTaskSession({ taskId: second.id, executionId: secondClaim.execution_id, sessionId: 'session-a', now: T0 + 11 }),
      { statusCode: 409, message: 'This session is already bound to another Task' },
    );
    assert.equal(raw(second.id).task_session_id, null);
    assert.equal(store.bindTaskSession({ taskId: second.id, executionId: secondClaim.execution_id, sessionId: 'session-b', now: T0 + 12 }), true);

    // A cancelled Task owes no binding, and its recorded one is not re-opened.
    const third = create();
    const thirdClaim = store.claim(T0 + 20);
    store.cancel('scope', third.id, T0 + 21);
    assert.equal(store.bindTaskSession({ taskId: third.id, executionId: thirdClaim.execution_id, sessionId: 'session-c', now: T0 + 22 }), false);
    assert.equal(raw(third.id).task_session_id, null);

    // A Task that is not there is refused rather than silently ignored.
    assert.throws(() => store.bindTaskSession({ taskId: 'f'.repeat(32), executionId: 'f'.repeat(32), sessionId: 'session-d', now: T0 }), { statusCode: 404 });

    // The binding is what makes an orchestrator's conversation resolve to it: its children name that session.
    const parent = orchestrator({ sessionId: 'session-parent', now: T0 + 30 });
    assert.equal(raw(parent.taskId).task_session_id, 'session-parent');
  } finally { store.db.close(); }
});

test('finish is refused while a child is unfinished, and succeeds once every child is terminal', () => {
  const { store, key, raw, orchestrator, childArgs } = fixture();
  try {
    const parent = orchestrator();
    // The running child is created first so the claim below is unambiguous: `claim` takes the earliest queued row.
    const running = store.create({ ...childArgs(parent), key: key('running'), now: T0 + 10 });
    const claimed = store.claim(T0 + 20);
    assert.equal(claimed.id, running.id);
    store.recordAdmission({ taskId: running.id, executionId: claimed.execution_id, submissionId: 'sub-child', now: T0 + 20 });
    const queued = store.create({ ...childArgs(parent), key: key('queued'), now: T0 + 30 });

    const finish = keyName => store.acceptFinish({
      taskId: parent.taskId, executionId: parent.executionId, summary: 'parent done', key: `finish-${keyName}`, submissionId: parent.submissionId, now: T0 + 40,
    });
    assert.throws(() => finish('blocked'), { statusCode: 409, message: 'This Task still has 2 unfinished child Tasks' });

    // One terminal child is not enough while the other is still queued.
    store.cancel('scope', queued.id, T0 + 50);
    assert.throws(() => finish('still-blocked'), { statusCode: 409, message: 'This Task still has 1 unfinished child Task' });

    // The last child finishing releases the parent's own finish.
    store.acceptFinish({ taskId: running.id, executionId: claimed.execution_id, summary: 'child done', key: 'child-finish', submissionId: 'sub-child', now: T0 + 60 });
    store.settle({ taskId: running.id, executionId: claimed.execution_id, outcome: 'done', summary: 'child done', key: 'child-settle', submissionId: 'sub-child', now: T0 + 70 });
    assert.deepEqual([raw(running.id).status, raw(parent.taskId).finish_accepted_at], ['done', null]);
    assert.deepEqual(finish('allowed'), { accepted: true });
    store.settle({ taskId: parent.taskId, executionId: parent.executionId, outcome: 'done', summary: 'parent done', key: 'parent-settle', submissionId: parent.submissionId, now: T0 + 80 });
    assert.equal(raw(parent.taskId).status, 'done');
    // A legacy Task was never bound to a conversation, so the gate never applies to it.
    const legacy = store.create({ owner: 'owner', agent: 'agent', scope: 'scope', originTurnId: 'turn', title: 'legacy', input: 'legacy', key: key('legacy'), now: T0 + 90 });
    const legacyClaim = store.claim(T0 + 100);
    assert.equal(legacyClaim.id, legacy.id);
    store.recordAdmission({ taskId: legacy.id, executionId: legacyClaim.execution_id, submissionId: 'sub-legacy', now: T0 + 100 });
    assert.deepEqual(store.acceptFinish({
      taskId: legacy.id, executionId: legacyClaim.execution_id, summary: 'legacy done', key: 'legacy-finish', submissionId: 'sub-legacy', now: T0 + 110,
    }), { accepted: true });
  } finally { store.db.close(); }
});

test('cancelling a parent closes its children, owes their aborts and leaves terminal and foreign descendants alone', () => {
  const { store, key, raw, orchestrator, childArgs, children, outcomeEvents } = fixture();
  try {
    const parent = orchestrator();
    const running = store.create({ ...childArgs(parent), key: key('running'), now: T0 + 10 });
    const claimed = store.claim(T0 + 20);
    assert.equal(claimed.id, running.id);
    store.recordAdmission({ taskId: running.id, executionId: claimed.execution_id, submissionId: 'sub-running', now: T0 + 20 });

    const waiting = store.create({ ...childArgs(parent), key: key('waiting'), now: T0 + 30 });
    const waitingClaim = store.claim(T0 + 40);
    assert.equal(waitingClaim.id, waiting.id);
    store.recordAdmission({ taskId: waiting.id, executionId: waitingClaim.execution_id, submissionId: 'sub-waiting', now: T0 + 40 });
    store.park({ taskId: waiting.id, executionId: waitingClaim.execution_id, kind: 'question', title: 'which date?', body: 'which date?', key: 'waiting-park', submissionId: 'sub-waiting', now: T0 + 50 });
    const waitingItem = raw(waiting.id).resume_item_id;
    assert.equal(store.get('scope', waiting.id, T0 + 51).status, 'waiting');

    const done = store.create({ ...childArgs(parent), key: key('done'), now: T0 + 60 });
    const doneClaim = store.claim(T0 + 70);
    assert.equal(doneClaim.id, done.id);
    store.recordAdmission({ taskId: done.id, executionId: doneClaim.execution_id, submissionId: 'sub-done', now: T0 + 70 });
    store.acceptFinish({ taskId: done.id, executionId: doneClaim.execution_id, summary: 'child done', key: 'done-finish', submissionId: 'sub-done', now: T0 + 80 });
    store.settle({ taskId: done.id, executionId: doneClaim.execution_id, outcome: 'done', summary: 'child done', key: 'done-settle', submissionId: 'sub-done', now: T0 + 90 });
    const doneRow = raw(done.id);

    // A queued child, and a child whose row was hand-edited into another scope: neither may be started or stopped by this
    // parent's cancellation, and only the first is genuinely this parent's work.
    const queued = store.create({ ...childArgs(parent), key: key('queued'), now: T0 + 100 });
    const foreign = store.create({ ...childArgs(parent), key: key('foreign'), now: T0 + 110 });
    store.db.prepare("UPDATE task_ledger SET scope='other' WHERE id=?").run(foreign.id);
    assert.deepEqual(children(parent.sessionId).map(row => row.id).sort(), [running.id, waiting.id, done.id, queued.id, foreign.id].sort());

    const cancelled = store.cancel('scope', parent.taskId, T0 + 200);
    assert.deepEqual([cancelled.task.status, cancelled.task.abortPending], ['cancelled', true]);
    assert.deepEqual((cancelled.descendants ?? []).sort(), [running.id, waiting.id, queued.id].sort());

    // A running child: tombstoned, its lease gone, and the abort it owes named against the execution it recorded.
    const runningRow = raw(running.id);
    assert.deepEqual([runningRow.status, runningRow.abort_pending, runningRow.claim_expires, runningRow.admitted_submission_id], ['cancelled', 1, null, 'sub-running']);
    // A waiting child: the open Inbox item is closed with the Task, the resume slot cleared, and the abort still owed.
    const waitingRow = raw(waiting.id);
    assert.deepEqual([waitingRow.status, waitingRow.abort_pending, waitingRow.resume_item_id, waitingRow.claim_expires], ['cancelled', 1, null, null]);
    const item = store.inboxItem(waitingItem);
    assert.equal(item.status, 'cancelled');
    assert.equal(item.responded_at, new Date(T0 + 200).toISOString());
    // A queued child never had an execution, so it owes no abort.
    const queuedRow = raw(queued.id);
    assert.deepEqual([queuedRow.status, queuedRow.abort_pending, queuedRow.execution_id], ['cancelled', 0, null]);
    // A child that already finished is untouched: same outcome, same timestamp, no debt and no event.
    const doneAfter = raw(done.id);
    assert.deepEqual([doneAfter.status, doneAfter.outcome, doneAfter.abort_pending, doneAfter.updated_at], [doneRow.status, doneRow.outcome, doneRow.abort_pending, doneRow.updated_at]);
    assert.equal(outcomeEvents(done.id), 1, 'only the child’s own outcome event exists');
    // A row another owner owns is not walked into.
    assert.equal(raw(foreign.id).status, 'queued');

    // The debts are durable, in the same file, before anything is asked of Pi: the parent and each child that had an
    // execution.
    assert.deepEqual(store.dueAbort(T0 + 200).map(row => row.id).sort(), [parent.taskId, running.id, waiting.id].sort());
    assert.equal(outcomeEvents(running.id), 1);
    assert.equal(outcomeEvents(waiting.id), 1);
    assert.equal(outcomeEvents(queued.id), 1);

    // A repeated cancellation is the same tombstone and repeats no effect.
    const again = store.cancel('scope', parent.taskId, T0 + 300);
    assert.deepEqual([again.task.status, again.descendants], ['cancelled', undefined]);
    assert.equal(outcomeEvents(running.id), 1, 'the cascade does not repeat its events');
    assert.deepEqual(store.children('scope', parent.sessionId).map(task => task.status).sort(), ['cancelled', 'cancelled', 'cancelled', 'done']);
  } finally { store.db.close(); }
});

test('a cycle a hand-edited row describes terminates and cancels each descendant once', () => {
  const { store, raw, key, orchestrator, childArgs, outcomeEvents } = fixture();
  try {
    const parent = orchestrator();
    const child = store.create({ ...childArgs(parent), key: key('child'), now: T0 + 10 });
    // No API can describe this loop: a child names its parent's session and then claims that same session as its own. The
    // unique index is what normally prevents it, so the index is dropped for this row the way a hand edit would.
    store.db.exec('DROP INDEX task_ledger_task_session');
    store.db.prepare('UPDATE task_ledger SET task_session_id=? WHERE id=?').run(parent.sessionId, child.id);

    const cancelled = store.cancel('scope', parent.taskId, T0 + 100);
    assert.deepEqual(cancelled.descendants, [child.id]);
    assert.equal(raw(child.id).status, 'cancelled');
    assert.equal(outcomeEvents(child.id), 1);
  } finally { store.db.close(); }
});
