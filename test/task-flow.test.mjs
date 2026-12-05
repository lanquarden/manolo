import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { openTaskStore } from '../src/task-store.mjs';
import { sealBlueprintSnapshot } from '../src/work-blueprints.mjs';
import { createTaskPod } from '../fixtures/task-pod-harness.mjs';

// The Task state machine, its views, and its create/settle verification - driven against the ledger and the pod's own task
// module. Every case that used to need a relay, a worker and a fake relay in between is either deleted with the wire it was
// proving (see `s2-test-classification.md` → the 16 WIRE cases of this file) or rewritten here on the driver that replaced
// it. What is left are the properties that must hold whatever the transport is: the ledger's own state machine, the detail
// and History views, the finish/pull-request rules, and the two migrations an upgraded ledger still has to survive.

const T0 = 1_700_000_000_000;

test('a Task ledger refuses stale executions, keeps retries stable, and fences cancellation', async () => {
  const db = new DatabaseSync(':memory:');
  const store = openTaskStore(db);
  try {
    const scope = 'scope';
    const base = { owner: 'owner', agent: 'canary', scope, originTurnId: 'turn', title: 'Title', input: 'Do it', now: T0 };
    const task = store.create({ ...base, key: 'create-1' });
    assert.deepEqual(store.create({ ...base, title: 'Other', key: 'create-1' }), task, 'a replayed create returns the same Task');
    const second = store.create({ ...base, title: 'Second', key: 'create-2' });
    assert.notEqual(second.id, task.id);
    // Two Tasks with distinct keys, claimed one at a time in creation order.
    const claimed = store.claim(T0);
    assert.equal(claimed.id, task.id);
    assert.equal(claimed.status, 'running');
    const claimedSecond = store.claim(T0);
    assert.equal(claimedSecond.id, second.id);
    assert.equal(store.claim(T0), undefined, 'no eligible Task is claimed twice');
    const executionId = claimed.execution_id;
    store.recordAdmission({ taskId: task.id, executionId, submissionId: 'submission-1', now: T0 });
    assert.throws(() => store.progress({ taskId: task.id, executionId: 'f'.repeat(32), note: 'stale', key: 'p-1', submissionId: 'submission-1' }), { statusCode: 409 });
    assert.deepEqual(store.progress({ taskId: task.id, executionId, note: 'working', key: 'p-2', submissionId: 'submission-1' }), { ok: true });
    assert.deepEqual(store.progress({ taskId: task.id, executionId, note: 'working', key: 'p-2', submissionId: 'submission-1' }), { ok: true }, 'a replayed progress note is a receipt');
    const parked = store.park({ taskId: task.id, executionId, kind: 'question', title: 'Which?', body: 'Which?', key: 'i-1', submissionId: 'submission-1' });
    assert.equal(parked.status, 'open');
    assert.throws(() => store.park({ taskId: task.id, executionId, kind: 'question', title: 'Again?', body: 'Again?', key: 'i-2', submissionId: 'submission-1' }), { statusCode: 409 });
    assert.equal(store.get(scope, task.id).status, 'waiting');
    assert.throws(() => store.progress({ taskId: task.id, executionId, note: 'after yield', key: 'p-3', submissionId: 'submission-1' }), { statusCode: 409 });
    // A response queues the same Task for the same execution and is idempotent.
    const receipt = store.respond(scope, parked.itemId, 'Answer');
    assert.deepEqual(receipt, { itemId: parked.itemId, taskId: task.id, status: 'answered', taskStatus: 'queued' });
    assert.deepEqual(store.respond(scope, parked.itemId, 'Answer'), receipt);
    assert.throws(() => store.respond(scope, parked.itemId, 'Different'), { statusCode: 409 });
    const resumed = store.claim(T0);
    assert.equal(resumed.id, task.id);
    assert.equal(resumed.execution_id, executionId, 'a resume reuses the parked execution');
    assert.equal(resumed.execution_kind, 'resume');
    assert.equal(store.recordAdmission({ taskId: task.id, executionId, submissionId: 'submission-2', itemId: parked.itemId, now: T0 }), true);
    assert.equal(store.inboxItem(parked.itemId).delivered_at !== null, true);
    assert.throws(() => store.settle({ taskId: task.id, executionId, outcome: 'done', summary: 'Bare prose', key: 's-0', submissionId: 'submission-2' }), { statusCode: 409 });
    assert.deepEqual(store.acceptFinish({ taskId: task.id, executionId, summary: 'Done', key: 'f-1', submissionId: 'submission-2' }), { accepted: true });
    assert.deepEqual(store.acceptFinish({ taskId: task.id, executionId, summary: 'Done', key: 'f-1', submissionId: 'submission-2' }), { accepted: true }, 'finish replay is a receipt');
    assert.equal(store.acceptFinish({ taskId: task.id, executionId, summary: 'Again', key: 'f-2', submissionId: 'submission-2' }).replay, true, 'one-way finish boundary');
    assert.throws(() => store.park({ taskId: task.id, executionId, kind: 'question', title: 'After finish?', body: 'After finish?', key: 'i-after', submissionId: 'submission-2' }), { statusCode: 409 });
    assert.throws(() => store.progress({ taskId: task.id, executionId, note: 'After finish', key: 'p-after', submissionId: 'submission-2' }), { statusCode: 409 });
    assert.throws(() => store.settle({ taskId: task.id, executionId, outcome: 'failed', summary: 'After finish', key: 's-fail', submissionId: 'submission-2' }), { statusCode: 409 });
    assert.deepEqual(store.settle({ taskId: task.id, executionId, outcome: 'done', summary: 'Done', key: 's-1', submissionId: 'submission-2' }), { status: 'done', submissionId: 'submission-2' });
    assert.deepEqual(store.settle({ taskId: task.id, executionId, outcome: 'done', summary: 'Done', key: 's-1', submissionId: 'submission-2' }), { status: 'done', submissionId: 'submission-2' });
    assert.equal(store.get(scope, task.id).status, 'done');
    assert.throws(() => store.settle({ taskId: task.id, executionId, outcome: 'failed', summary: 'Late', key: 's-2', submissionId: 'submission-2' }), { statusCode: 409 });

    // Cancellation fences the execution and closes an open item. The park names the submission this Task admitted: an
    // Inbox item belongs to exactly one admission, so there is no unnamed form of it.
    store.recordAdmission({ taskId: second.id, executionId: claimedSecond.execution_id, submissionId: 'submission-9', now: T0 });
    store.park({ taskId: second.id, executionId: claimedSecond.execution_id, kind: 'report', title: 'Review', body: 'Review', key: 'i-3', submissionId: 'submission-9' });
    const cancelled = store.cancel(scope, second.id);
    assert.equal(cancelled.task.status, 'cancelled');
    assert.equal(cancelled.executionId, claimedSecond.execution_id, 'a waiting task still names the execution to abort');
    assert.equal(store.get(scope, second.id).items[0].status, 'cancelled');
    assert.throws(() => store.respond(scope, store.get(scope, second.id).items[0].id, 'Late'), { statusCode: 409 });

    // An admission that has not been made keeps the Task running under the same execution identity, stays durably owed and
    // is retried after the backoff. It is never re-claimed or replaced.
    const owed = store.create({ ...base, title: 'Owed', key: 'create-4' });
    const claimedOwed = store.claim(T0);
    assert.equal(claimedOwed.id, owed.id);
    assert.equal(store.deferIntent({ taskId: claimedOwed.id, executionId: claimedOwed.execution_id, ms: 2_000, now: T0 }), true);
    assert.equal(store.meta(claimedOwed.id).status, 'running');
    assert.deepEqual(store.dueIntents(T0 + 1_000), [], 'the backoff holds the retry back');
    const due = store.dueIntents(T0 + 2_000);
    assert.deepEqual(due.map(row => row.id), [owed.id]);
    assert.equal(due[0].execution_id, claimedOwed.execution_id, 'the retry reuses the execution identity');
    assert.equal(store.claim(T0 + 2_000), undefined, 'an owed admission is never claimed again');
    // A progress note from that same current execution is refused while the admission is still owed: the note belongs to
    // exactly one submission, and this execution has not recorded one yet. Nothing is written and no lease is renewed, so a
    // note can never keep an admission that Pi never placed alive.
    const owedBefore = store.task(owed.id).claim_expires;
    assert.throws(
      () => store.progress({ taskId: owed.id, executionId: claimedOwed.execution_id, note: 'still working', key: 'p-9', now: T0 + 1_000 }),
      { statusCode: 409, message: 'This execution has not admitted a submission yet' },
    );
    assert.equal(store.task(owed.id).claim_expires, owedBefore, 'a refused note renews no lease');
    // Recording the admission is the only thing that discharges it, and only for this execution.
    assert.equal(store.recordAdmission({ taskId: owed.id, executionId: 'f'.repeat(32), submissionId: 'submission-3', now: T0 + 3_000 }), false);
    assert.equal(store.recordAdmission({ taskId: owed.id, executionId: claimedOwed.execution_id, submissionId: 'submission-3', now: T0 + 3_000 }), true);
    assert.deepEqual(store.dueIntents(T0 + 3_000), [], 'a recorded admission is not re-driven');
    assert.equal(store.reclaimLost({ taskId: owed.id, executionId: claimedOwed.execution_id, reason: 'Blueprint revision gone' }), true);
    assert.equal(store.get(scope, owed.id).status, 'failed');
    assert.equal(store.get(scope, owed.id).failure, 'Blueprint revision gone');
    assert.equal(store.reclaimLost({ taskId: owed.id, executionId: claimedOwed.execution_id, reason: 'again' }), false, 'a terminal Task is fenced');

    // A recoverable block is visible, and it is cleared by the admission that continues the execution - not by a stale
    // report from the submission the block retired.
    const blocked = store.create({ ...base, title: 'Blocked', key: 'create-blocked' });
    const claimedBlocked = store.claim(T0);
    assert.equal(claimedBlocked.id, blocked.id);
    store.recordAdmission({ taskId: blocked.id, executionId: claimedBlocked.execution_id, submissionId: 'submission-4', now: T0 });
    assert.equal(store.block({ taskId: blocked.id, executionId: claimedBlocked.execution_id, reason: 'The Task worktree is missing.', withdraw: true, now: T0 + 1_000 }), true);
    assert.equal(store.get(scope, blocked.id).blocked, 'The Task worktree is missing.');
    assert.equal(store.meta(blocked.id).blocked, 'The Task worktree is missing.');
    const afterBlock = db.prepare('SELECT * FROM task_ledger WHERE id=?').get(blocked.id);
    assert.equal(afterBlock.admitted_submission_id, null, 'a retired submission cannot settle the continuation');
    assert.ok(afterBlock.claim_expires === null, 'and it holds no lease');
    // The continuation is admitted after the backoff and clears the block; a settlement from the retired submission is
    // refused from the instant the fence was cleared.
    assert.deepEqual(store.dueIntents(T0 + 1_000), [], 'the block sets its own retry horizon');
    const recoverable = store.dueIntents(T0 + 1_000 + 60_000)[0];
    assert.equal(recoverable.id, blocked.id);
    assert.throws(() => store.settle({
      taskId: blocked.id, executionId: claimedBlocked.execution_id, outcome: 'done', summary: 'the retired one',
      key: 'settle-retired', submissionId: 'submission-4', now: T0 + 70_000,
    }), { statusCode: 409 });
    assert.equal(store.recordAdmission({
      taskId: blocked.id, executionId: claimedBlocked.execution_id, submissionId: 'submission-5', clearBlock: true, now: T0 + 70_000,
    }), true);
    assert.equal(store.get(scope, blocked.id).blocked, undefined, 'the continuation clears the block');

    // The accepted finish is authoritative over a settlement that arrives late.
    const finished = store.create({ ...base, title: 'Finish then retry', key: 'create-finished' });
    const claimedFinish = store.claim(T0 + 100_000);
    assert.equal(claimedFinish.id, finished.id);
    store.recordAdmission({ taskId: finished.id, executionId: claimedFinish.execution_id, submissionId: 'submission-6', now: T0 + 100_000 });
    assert.deepEqual(store.acceptFinish({ taskId: finished.id, executionId: claimedFinish.execution_id, summary: 'Finished.', key: 'f-retry', submissionId: 'submission-6' }), { accepted: true });
    assert.throws(() => store.settle({
      taskId: finished.id, executionId: claimedFinish.execution_id, outcome: 'failed', summary: 'a late failure',
      key: 's-retry', submissionId: 'submission-6', now: T0 + 101_000,
    }), { statusCode: 409, message: 'Finish was accepted; this Task cannot be recorded as failed' });
    assert.deepEqual(store.settle({
      taskId: finished.id, executionId: claimedFinish.execution_id, outcome: 'done', summary: 'Finished.',
      key: 's-retry', submissionId: 'submission-6', now: T0 + 101_000,
    }), { status: 'done', submissionId: 'submission-6' });

    // Pull-request evidence is mandatory for a Task that requires it and is bound to the accepted commit.
    const pr = store.create({ ...base, title: 'PR', key: 'create-pr', requiresPr: true, finishRequired: true, now: T0 + 200_000 });
    const claimedPr = store.claim(T0 + 200_000);
    assert.equal(claimedPr.id, pr.id);
    store.recordAdmission({ taskId: pr.id, executionId: claimedPr.execution_id, submissionId: 'submission-7', now: T0 + 200_000 });
    assert.throws(() => store.acceptFinish({ taskId: pr.id, executionId: claimedPr.execution_id, summary: 'No PR', key: 'f-pr-0', submissionId: 'submission-7' }),
      { statusCode: 409 });
    assert.throws(() => store.acceptFinish({
      taskId: pr.id, executionId: claimedPr.execution_id, summary: 'Bad PR', key: 'f-pr-1', submissionId: 'submission-7',
      evidence: { commit: 'a'.repeat(40), pullRequest: { url: 'https://github.com/./../pull/1', commit: 'a'.repeat(40) } },
    }), { statusCode: 409 });
    assert.throws(() => store.acceptFinish({
      taskId: pr.id, executionId: claimedPr.execution_id, summary: 'Wrong commit', key: 'f-pr-2', submissionId: 'submission-7',
      evidence: { commit: 'a'.repeat(40), pullRequest: { url: 'https://github.com/lanquarden/manolo/pull/3', commit: 'b'.repeat(40) } },
    }), { statusCode: 409 });
    assert.equal(store.acceptFinish({
      taskId: pr.id, executionId: claimedPr.execution_id, summary: 'With PR', key: 'f-pr-3', submissionId: 'submission-7',
      evidence: { commit: 'a'.repeat(40), pullRequest: { url: 'https://github.com/lanquarden/manolo/pull/3', commit: 'a'.repeat(40) } },
    }).accepted, true);
    assert.equal(store.settle({ taskId: pr.id, executionId: claimedPr.execution_id, outcome: 'done', summary: 'With PR', key: 's-pr', submissionId: 'submission-7' }).status, 'done');
    assert.equal(store.get(scope, pr.id).requiresPullRequest, true);
  } finally {
    db.close();
  }
});

test('the detail names the newest open item, and History pages and filters without crowding out active work', async () => {
  const db = new DatabaseSync(':memory:');
  const store = openTaskStore(db);
  try {
    const scope = 'scope';
    const base = { owner: 'owner', agent: 'canary', scope, originTurnId: 'turn', title: 'Title', input: 'Do it' };
    let clock = T0;
    const task = store.create({ ...base, key: 'create-multi' });
    const claimed = store.claim(clock);
    assert.equal(claimed.id, task.id);
    const executionId = claimed.execution_id;
    store.recordAdmission({ taskId: task.id, executionId, submissionId: 'submission-1', now: clock });
    const first = store.park({ taskId: task.id, executionId, kind: 'question', title: 'First?', body: 'First?', key: 'i-1', now: clock, submissionId: 'submission-1' });
    store.respond(scope, first.itemId, 'One', clock);
    clock += 1_000;
    assert.equal(store.claim(clock).execution_kind, 'resume');
    store.recordAdmission({ taskId: task.id, executionId, submissionId: 'submission-2', itemId: first.itemId, now: clock });
    const second = store.park({ taskId: task.id, executionId, kind: 'report', title: 'Second?', body: 'Second?', key: 'i-2', now: clock + 1_000, submissionId: 'submission-2' });
    const detail = store.get(scope, task.id, clock + 2_000);
    assert.deepEqual(detail.items.map(item => item.id), [second.itemId, first.itemId], 'items are newest first');
    assert.equal(detail.activeItem.id, second.itemId, 'the newest open item is the active one');
    store.respond(scope, second.itemId, 'Two', clock + 3_000);
    const answered = store.get(scope, task.id, clock + 4_000);
    assert.equal(answered.activeItem.id, second.itemId, 'the newest item stays the active one once answered');
    assert.deepEqual(answered.items.map(item => [item.id, item.status]), [[second.itemId, 'answered'], [first.itemId, 'answered']]);
    // Finish the paused Task so the terminal-traffic part below starts from a clean queue.
    const resumedAgain = store.claim(clock + 5_000);
    assert.equal(resumedAgain.id, task.id);
    store.recordAdmission({ taskId: task.id, executionId, submissionId: 'submission-3', now: clock + 5_000 });
    store.acceptFinish({ taskId: task.id, executionId, summary: 'Multi done', key: 'finish-multi', submissionId: 'submission-3' });
    store.settle({ taskId: task.id, executionId, outcome: 'done', summary: 'Multi done', key: 'settle-multi', submissionId: 'submission-3' });

    // Terminal traffic: 30 finished Tasks, one active Task, and a filtered History.
    for (let index = 0; index < 30; index++) {
      const done = store.create({
        ...base, title: `Done ${index}`, input: 'Finished work.', key: `create-done-${index}`, now: clock + 10_000 + index,
        blueprint: index % 2 === 0 ? { id: 'review', revision: 'a'.repeat(64) } : undefined,
      });
      const claim = store.claim(clock + 10_000 + index);
      assert.equal(claim.id, done.id);
      store.recordAdmission({ taskId: done.id, executionId: claim.execution_id, submissionId: `submission-done-${index}`, now: clock + 10_000 + index });
      store.acceptFinish({ taskId: done.id, executionId: claim.execution_id, summary: `Outcome ${index}`, key: `finish-${index}`, submissionId: `submission-done-${index}` });
      store.settle({ taskId: done.id, executionId: claim.execution_id, outcome: 'done', summary: `Outcome ${index}`, key: `settle-${index}`, submissionId: `submission-done-${index}` });
    }
    const activeTask = store.create({ ...base, title: 'Still active', input: 'Running work.', key: 'create-active' });
    assert.deepEqual(store.active(scope).map(row => row.id), [activeTask.id], 'active work is independent of terminal rows');
    // 31 terminal Tasks in total: the paused one above and the 30 below.
    const firstPage = store.history(scope, { limit: 25 });
    assert.equal(firstPage.tasks.length, 25);
    assert.ok(firstPage.nextCursor);
    const secondPage = store.history(scope, { limit: 25, cursor: firstPage.nextCursor });
    assert.equal(secondPage.tasks.length, 6);
    assert.equal(secondPage.nextCursor, undefined);
    const seen = new Set([...firstPage.tasks, ...secondPage.tasks].map(row => row.id));
    assert.equal(seen.size, 31, 'paging visits every terminal Task once');
    assert.deepEqual(store.history(scope, { status: 'failed' }).tasks, []);
    assert.deepEqual(store.history(scope, { status: 'done', blueprint: 'review' }).tasks.map(row => row.title),
      ['Done 28', 'Done 26', 'Done 24', 'Done 22', 'Done 20', 'Done 18', 'Done 16', 'Done 14', 'Done 12', 'Done 10',
        'Done 8', 'Done 6', 'Done 4', 'Done 2', 'Done 0']);
    assert.deepEqual(store.history(scope, { status: 'done', text: 'Done 3' }).tasks.map(row => row.title), ['Done 3']);
    assert.deepEqual(store.blueprints(scope), ['review']);
    // The Orchestrator read keeps its own shape.
    assert.equal(store.list(scope, { status: 'active' }).length, 1);
  } finally {
    db.close();
  }
});

// Create-time verification moved into the pod with the ledger (design §3, §10). What it must still enforce: a structured
// Task succeeds only through `acceptFinish`, and a required pull request is evidence bound to the accepted commit. The
// `MANOLO_TASK_FINISH` rollout override died with the wire - it existed so a pre-finish worker could settle a bare final,
// and no such worker can be dispatched now.
test('a structured Task still requires finish and pull-request evidence, and a bare final never succeeds', async t => {
  const pod = await createTaskPod(t);
  const commit = 'a'.repeat(40);
  const snapshot = sealBlueprintSnapshot({
    id: 'release', role: 'task', description: 'Structured', instructions: 'Do the work.', files: [], tools: ['finish'],
    repository: { name: 'manolo', remote: 'https://github.com/lanquarden/manolo.git', base: 'b'.repeat(40) },
  });
  const taskId = pod.createTask({
    title: 'Structured', requiresPr: true, finishRequired: true,
    blueprint: { id: snapshot.id, revision: snapshot.revision },
    blueprintSnapshot: snapshot,
  });
  const claimed = pod.claim();
  await pod.dispatch(claimed);
  const submissionId = pod.row(taskId).admitted_submission_id;
  assert.ok(submissionId, 'the execution was admitted');

  // A bare final is not success for a structured Task: it is refused by the finish rule, not by the fence.
  assert.throws(() => pod.store.settle({
    taskId, executionId: claimed.execution_id, outcome: 'done', summary: 'a bare final', key: 'bare',
    submissionId, now: pod.clock.now,
  }), { statusCode: 409, message: 'Finish is required before a Task can succeed' });
  // And the required pull request is evidence bound to the accepted commit, which is the create-time binding this Task
  // recorded: no evidence, a wrong commit, or another repository's pull request is refused.
  assert.throws(() => pod.store.acceptFinish({ taskId, executionId: claimed.execution_id, summary: 'no evidence', key: 'f-none' }),
    { statusCode: 409 });
  assert.throws(() => pod.store.acceptFinish({
    taskId, executionId: claimed.execution_id, summary: 'wrong commit', key: 'f-wrong', submissionId,
    evidence: { commit: commit, pullRequest: { url: 'https://github.com/lanquarden/manolo/pull/3', commit: 'b'.repeat(40) } },
  }), { statusCode: 409 });
  assert.throws(() => pod.store.acceptFinish({
    taskId, executionId: claimed.execution_id, summary: 'other repository', key: 'f-other', submissionId,
    evidence: { commit: commit, pullRequest: { url: 'https://github.com/someone-else/repo/pull/3', commit: commit } },
  }), { statusCode: 409 });
  // The evidence that names this Task's commit and its own repository is accepted, and only then may the Task settle done.
  assert.equal(pod.store.acceptFinish({
    taskId, executionId: claimed.execution_id, summary: 'with evidence', key: 'f-good', submissionId,
    evidence: { commit: commit, pullRequest: { url: 'https://github.com/lanquarden/manolo/pull/3', commit: commit } },
  }).accepted, true);
  assert.equal(pod.store.settle({
    taskId, executionId: claimed.execution_id, outcome: 'done', summary: 'with evidence', key: 'settle', submissionId, now: pod.clock.now,
  }).status, 'done');
  assert.equal(pod.row(taskId).status, 'done');
});

test('a migrated row cannot bare-settle around a required pull request, whatever its finish flag says', async t => {
  const root = await mkdtemp(join(tmpdir(), 'manolo-task-migrated-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dbPath = join(root, 'harness.sqlite');
  // A real ledger from before the finish protocol: the shape the upgrade in `openTaskStore` migrates in place. It is written
  // under the old name, `tasks`, which is also what tells the rename guard it is the ledger's table and not Pi's.
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY NOT NULL,
      scope TEXT NOT NULL,
      owner TEXT NOT NULL,
      agent TEXT NOT NULL,
      origin_turn_id TEXT NOT NULL,
      title TEXT NOT NULL,
      input TEXT NOT NULL,
      blueprint_id TEXT,
      blueprint_revision TEXT,
      status TEXT NOT NULL CHECK(status IN ('queued','running','waiting','done','failed','cancelled')),
      not_before INTEGER NOT NULL DEFAULT 0,
      execution_id TEXT,
      execution_kind TEXT NOT NULL DEFAULT 'start' CHECK(execution_kind IN ('start','resume')),
      resume_item_id TEXT,
      context TEXT,
      claim_at INTEGER,
      heartbeat_at INTEGER,
      dispatch_attempts INTEGER NOT NULL DEFAULT 0,
      next_at INTEGER NOT NULL DEFAULT 0,
      stop_pending INTEGER NOT NULL DEFAULT 0,
      stop_attempts INTEGER NOT NULL DEFAULT 0,
      stop_next_at INTEGER NOT NULL DEFAULT 0,
      stop_confirmed_at TEXT,
      outcome TEXT,
      failure TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  const taskId = 'a'.repeat(32);
  const now = new Date(T0).toISOString();
  legacy.prepare(`INSERT INTO tasks(id,scope,owner,agent,origin_turn_id,title,input,status,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).run(taskId, 'scope', 'owner', 'canary', 'turn', 'Migrated task', 'Do the work.', 'queued', now, now);
  legacy.close();

  const store = openTaskStore(new DatabaseSync(dbPath));
  try {
    const migrated = store.db.prepare('SELECT finish_required, requires_pr, blueprint_snapshot FROM task_ledger WHERE id=?').get(taskId);
    assert.equal(migrated.finish_required, 0, 'the upgrade marks a pre-protocol row as legacy');
    assert.equal(migrated.requires_pr, 0);
    assert.equal(migrated.blueprint_snapshot, null);
    // This upgraded row's owner required a pull request, and finish was never enforced on it.
    store.db.prepare('UPDATE task_ledger SET requires_pr=1 WHERE id=?').run(taskId);
    const claimed = store.claim(T0);
    assert.equal(claimed.id, taskId);
    store.recordAdmission({ taskId, executionId: claimed.execution_id, submissionId: 'submission-1', now: T0 });
    assert.throws(() => store.settle({ taskId, executionId: claimed.execution_id, outcome: 'done', summary: 'bare final', key: 'settle-bare', submissionId: 'submission-1' }),
      { statusCode: 409 });
    assert.throws(() => store.acceptFinish({ taskId, executionId: claimed.execution_id, summary: 'no evidence', key: 'finish-none', submissionId: 'submission-1' }),
      { statusCode: 409 });
    assert.throws(() => store.acceptFinish({
      taskId, executionId: claimed.execution_id, summary: 'wrong commit', key: 'finish-mismatch', submissionId: 'submission-1',
      evidence: { commit: 'b'.repeat(40), pullRequest: { url: 'https://github.com/lanquarden/manolo/pull/3', commit: 'c'.repeat(40) } },
    }), { statusCode: 409 });
    assert.throws(() => store.settle({ taskId, executionId: claimed.execution_id, outcome: 'done', summary: 'still bare', key: 'settle-bare-2', submissionId: 'submission-1' }),
      { statusCode: 409 });
    assert.equal(store.acceptFinish({
      taskId, executionId: claimed.execution_id, summary: 'with evidence', key: 'finish-good', submissionId: 'submission-1',
      evidence: { commit: 'b'.repeat(40), pullRequest: { url: 'https://github.com/lanquarden/manolo/pull/3', commit: 'b'.repeat(40) } },
    }).accepted, true);
    assert.equal(store.settle({ taskId, executionId: claimed.execution_id, outcome: 'done', summary: 'with evidence', key: 'settle-done', submissionId: 'submission-1' }).status, 'done');
    const settled = store.get('scope', taskId);
    assert.equal(settled.status, 'done');
    assert.equal(settled.outcome, 'with evidence');
    assert.equal(settled.requiresPullRequest, true);
  } finally {
    store.db.close();
  }
});

test('a ledger with a delivered resume and no item left migrates to a start of the same execution', async t => {
  const root = await mkdtemp(join(tmpdir(), 'manolo-task-resume-migration-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dbPath = join(root, 'harness.sqlite');
  // The exact ledger shape of the candidate that shipped the durable delivery receipt: the delivery cleared the item slot
  // but left `execution_kind='resume'`, so a Task with nothing left to deliver read as an empty resume.
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY NOT NULL,
      scope TEXT NOT NULL,
      owner TEXT NOT NULL,
      agent TEXT NOT NULL,
      origin_turn_id TEXT NOT NULL,
      title TEXT NOT NULL,
      input TEXT NOT NULL,
      blueprint_id TEXT,
      blueprint_revision TEXT,
      blueprint_snapshot TEXT,
      profile_snapshot TEXT,
      status TEXT NOT NULL CHECK(status IN ('queued','running','waiting','done','failed','cancelled')),
      finish_required INTEGER NOT NULL DEFAULT 1,
      finish_accepted_at TEXT,
      finish_summary TEXT,
      handoff_evidence TEXT,
      blocked_reason TEXT,
      review_snapshot TEXT,
      requires_pr INTEGER NOT NULL DEFAULT 0,
      not_before INTEGER NOT NULL DEFAULT 0,
      execution_id TEXT,
      execution_kind TEXT NOT NULL DEFAULT 'start' CHECK(execution_kind IN ('start','resume')),
      resume_item_id TEXT,
      context TEXT,
      claim_at INTEGER,
      heartbeat_at INTEGER,
      dispatch_attempts INTEGER NOT NULL DEFAULT 0,
      next_at INTEGER NOT NULL DEFAULT 0,
      dispatch_pending INTEGER NOT NULL DEFAULT 0,
      stop_pending INTEGER NOT NULL DEFAULT 0,
      stop_attempts INTEGER NOT NULL DEFAULT 0,
      stop_next_at INTEGER NOT NULL DEFAULT 0,
      stop_confirmed_at TEXT,
      outcome TEXT,
      failure TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE task_inbox_items (
      id TEXT PRIMARY KEY NOT NULL,
      task_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('question','report')),
      prompt TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('open','answered','declined','cancelled','fenced')),
      response TEXT,
      responded_at TEXT,
      delivered_at TEXT,
      created_at TEXT NOT NULL
    );
  `);
  const now = new Date(T0).toISOString();
  const insertTask = legacy.prepare(`INSERT INTO tasks(id,scope,owner,agent,origin_turn_id,title,input,status,
    execution_id,execution_kind,resume_item_id,context,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,'resume',NULL,?,?,?)`);
  const runningId = 'a'.repeat(32);
  const queuedId = 'b'.repeat(32);
  const undeliveredId = 'c'.repeat(32);
  insertTask.run(runningId, 'scope', 'owner', 'canary', 'turn', 'Delivered resume', 'Work.', 'running',
    '1'.repeat(32), 'The owner answered the question:\nYes', now, now);
  insertTask.run(queuedId, 'scope', 'owner', 'canary', 'turn', 'Queued resume', 'Work.', 'queued',
    '2'.repeat(32), 'The owner answered the question:\nYes', now, now);
  insertTask.run(undeliveredId, 'scope', 'owner', 'canary', 'turn', 'Undelivered resume', 'Work.', 'running',
    '3'.repeat(32), 'The owner answered the question:\nYes', now, now);
  const item = legacy.prepare(`INSERT INTO task_inbox_items(id,task_id,kind,prompt,status,response,responded_at,delivered_at,created_at)
    VALUES(?,?,'question','Ready?','answered','Yes',?,?,?)`);
  item.run('4'.repeat(32), runningId, now, now, now);
  item.run('5'.repeat(32), queuedId, now, now, now);
  item.run('6'.repeat(32), undeliveredId, now, null, now);
  legacy.close();

  const store = openTaskStore(new DatabaseSync(dbPath));
  try {
    const read = id => store.db.prepare('SELECT * FROM task_ledger WHERE id=?').get(id);
    // A recorded delivery is the durable evidence: the row becomes a plain start of the SAME execution and is scheduled.
    const running = read(runningId);
    assert.equal(running.execution_kind, 'start');
    assert.equal(running.execution_id, '1'.repeat(32));
    assert.equal(running.resume_item_id, null);
    assert.equal(running.context, null, 'the delivered answer is not replayed to a fresh execution');
    assert.equal(running.next_at, 0, 'the row is due for its admission instead of stranded');
    // The other running row keeps its resume shape - it has an item to deliver - so it is also owed an admission, and that
    // admission is what reports the execution unavailable rather than an empty resume being dispatched to it.
    assert.deepEqual(store.dueIntents(T0).map(row => row.id).sort(), [runningId, undeliveredId].sort());

    const queued = read(queuedId);
    assert.equal(queued.execution_kind, 'start');
    const claimed = store.claim(T0);
    assert.equal(claimed.id, queuedId);
    assert.equal(claimed.execution_id, '2'.repeat(32), 'the same execution is dispatched, not a replacement');
    assert.equal(claimed.execution_kind, 'start');

    // Without that evidence nothing is fabricated: the row keeps its shape and is still reported as an unavailable resume.
    const undelivered = read(undeliveredId);
    assert.equal(undelivered.execution_kind, 'resume');
    assert.equal(store.dueIntents(T0).some(row => row.id === undeliveredId), true, 'the answer it still holds is an intent to deliver');
    assert.equal(store.resumeUnavailable({
      taskId: undeliveredId, executionId: undelivered.execution_id, itemId: '6'.repeat(32),
      reason: 'The execution that asked for your input is no longer available.',
    }), true);
    assert.equal(store.get('scope', undeliveredId).status, 'failed');
  } finally {
    store.db.close();
  }
});
