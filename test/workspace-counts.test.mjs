import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { OWNER_HEADER } from '../src/authority.mjs';
import { openInboxStore } from '../src/inbox-store.mjs';
import { openTaskStore } from '../src/task-store.mjs';
import { turnHeaders, workerEnv } from '../fixtures/admission.mjs';

// The sidebar's counts are aggregates over the owner's own state, and every test here is about that: which rows they count,
// which they deliberately do not, and that the number is a total for the scope rather than the length of a bounded page.
//
// The stores are opened for real (the ledger and the question store are the owners of both facts), and the worker route is
// driven over HTTP, so the projection, the owner scope and the auth are the deployed ones rather than a restatement.

const workerPath = fileURLToPath(new URL('../src/worker.mjs', import.meta.url));
const token = 'fixture-private-counts-token';
const agentId = 'canary';
const T0 = 1_700_000_000_000;
const scopedTurn = (owner, id) => createHash('sha256').update(JSON.stringify(['web', owner, agentId, id])).digest('hex');

async function until(check, label, timeout = 10_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(25);
  }
  assert.fail(`Timed out: ${label}`);
}

// One ledger per test, and its Task state built the way the scheduler builds it: create, claim, and then either keep
// running, park an item, or record the block the worker records.
function seed() {
  const db = new DatabaseSync(':memory:');
  const store = openTaskStore(db);
  const scope = 'scope';
  const other = 'other-scope';
  const base = { owner: 'owner', agent: agentId, scope, originTurnId: 'turn', input: 'Do it', now: T0 };
  let created = 0;
  const create = (title, extra = {}) => {
    created += 1;
    return store.create({ ...base, ...extra, title, key: `create-${created}` });
  };
  return { db, store, scope, other, base, create };
}

test('running and paused are disjoint aggregates, and queued, scheduled and finished work is neither', () => {
  const pod = seed();
  const { store, scope } = pod;
  try {
    // Actively running: claimed, and nothing has been recorded against it.
    const active = pod.create('Actively running');
    assert.equal(store.claim(T0).id, active.id);

    // Waiting for the owner: a claimed Task that parked an item, which is the ledger's own "waiting" state.
    const waiting = pod.create('Waiting on a question');
    const claimedWaiting = store.claim(T0);
    assert.equal(claimedWaiting.id, waiting.id);
    store.recordAdmission({ taskId: waiting.id, executionId: claimedWaiting.execution_id, submissionId: 'submission-1', now: T0 });
    store.park({ taskId: waiting.id, executionId: claimedWaiting.execution_id, kind: 'question', title: 'Which?', body: 'Which?', key: 'i-1', submissionId: 'submission-1' });

    // Genuinely blocked: still running in the ledger, but with a reason the owner cannot act on, so it is paused - and it
    // must not also be counted as running.
    const blocked = pod.create('Blocked on its workspace');
    const claimedBlocked = store.claim(T0);
    assert.equal(claimedBlocked.id, blocked.id);
    store.block({ taskId: blocked.id, executionId: claimedBlocked.execution_id, reason: 'The worktree is gone.', now: T0, withdraw: true });
    assert.equal(store.get(scope, blocked.id).status, 'running');
    assert.equal(store.get(scope, blocked.id).blocked, 'The worktree is gone.');

    // Queued, scheduled and terminal work is counted as none of the two. The finished Task is created and claimed before the
    // rows that must stay queued, because the scheduler claims the oldest eligible row.
    const finished = pod.create('Finished');
    const claimedFinished = store.claim(T0);
    assert.equal(claimedFinished.id, finished.id);
    store.recordAdmission({ taskId: finished.id, executionId: claimedFinished.execution_id, submissionId: 'submission-2', now: T0 });
    // A failure needs no finish protocol, and it is still a terminal row: terminal work is neither running nor paused.
    store.settle({ taskId: finished.id, executionId: claimedFinished.execution_id, outcome: 'failed', summary: 'Gave up', key: 's-1', submissionId: 'submission-2' });
    assert.equal(store.get(scope, finished.id).status, 'failed');
    const stopped = pod.create('Stopped');
    store.cancel(scope, stopped.id);
    pod.create('Just queued');
    pod.create('Not before later', { notBefore: T0 + 60_000 });

    // One running, two paused: the waiting Task plus the blocked one, and the blocked Task is not in both numbers.
    assert.deepEqual(store.counts(scope), { running: 1, paused: 2 });
    // A scheduled row reports itself as scheduled and is still not paused: nothing is waiting on the owner.
    const scheduled = store.active(scope, T0).filter(task => task.scheduled).map(task => task.title);
    assert.deepEqual(scheduled, ['Not before later']);
    // The aggregate is per scope: another conversation sees none of it.
    assert.deepEqual(store.counts(pod.other), { running: 0, paused: 0 });
    // A total, not a page: the ledger's active list is bounded at 100 rows, and the count does not stop at that fence.
    for (let index = 0; index < 105; index += 1) pod.create(`Queued ${index}`);
    assert.deepEqual(store.counts(scope), { running: 1, paused: 2 });
  } finally {
    pod.db.close();
  }
});

test('open Inbox items are counted by kind, open only, and never across scopes', () => {
  const pod = seed();
  const { store, scope } = pod;
  try {
    const answerable = pod.create('Asks a question');
    const claimedQuestion = store.claim(T0);
    store.recordAdmission({ taskId: answerable.id, executionId: claimedQuestion.execution_id, submissionId: 'submission-1', now: T0 });
    const openQuestion = store.park({
      taskId: answerable.id, executionId: claimedQuestion.execution_id, kind: 'question', title: 'Which day?', body: 'Which day?',
      key: 'i-question', submissionId: 'submission-1', now: T0,
    });

    const reviewing = pod.create('Wants a review');
    const claimedReport = store.claim(T0);
    assert.equal(claimedReport.id, reviewing.id);
    store.recordAdmission({ taskId: reviewing.id, executionId: claimedReport.execution_id, submissionId: 'submission-2', now: T0 });
    const openReport = store.park({
      taskId: reviewing.id, executionId: claimedReport.execution_id, kind: 'report', title: 'Review this.', body: 'Review this.',
      key: 'i-report', submissionId: 'submission-2', now: T0,
    });

    // A second open report, claimed before the first is answered: a response queues its Task again, and the scheduler would
    // hand that Task back to the next claim.
    const another = pod.create('Also wants a review');
    const claimedAnother = store.claim(T0);
    assert.equal(claimedAnother.id, another.id);
    store.recordAdmission({ taskId: another.id, executionId: claimedAnother.execution_id, submissionId: 'submission-3', now: T0 });
    store.park({
      taskId: another.id, executionId: claimedAnother.execution_id, kind: 'report', title: 'And this.', body: 'And this.',
      key: 'i-report-2', submissionId: 'submission-3', now: T0,
    });
    assert.deepEqual(store.openItemCounts(scope), { questions: 1, reports: 2 });

    // A report that has been reviewed is history, not an open item.
    store.respond(scope, openReport.itemId, 'Looks right.');
    assert.deepEqual(store.openItemCounts(scope), { questions: 1, reports: 1 });
    assert.deepEqual(store.openItemCounts(pod.other), { questions: 0, reports: 0 });

    // Answering the question moves it out of the open counts too.
    store.respond(scope, openQuestion.itemId, 'Tuesday');
    assert.deepEqual(store.openItemCounts(scope), { questions: 0, reports: 1 });
    // The bounded list and the aggregate agree here, and the aggregate is what the sidebar reads.
    assert.deepEqual(store.openItems(scope).map(item => item.kind), ['report']);
  } finally {
    pod.db.close();
  }
});

test('a Chat question records the time it was asked and counts as open only while it is open', () => {
  const db = new DatabaseSync(':memory:');
  const inbox = openInboxStore(db);
  try {
    const asked = inbox.ask({
      agent: agentId, owner: 'owner', parentTurn: 'f'.repeat(64), parentClientId: 'turn-1',
      prompt: 'Which date?', idempotencyKey: 'question-1', now: T0,
    });
    const later = inbox.ask({
      agent: agentId, owner: 'owner', parentTurn: 'e'.repeat(64), parentClientId: 'turn-2',
      prompt: 'Which time?', idempotencyKey: 'question-2', now: T0 + 1_000,
    });
    assert.equal(inbox.openCount({ owner: 'owner', agent: agentId }), 2);
    // The projection carries a real timestamp, which is what lets the Inbox sort a Chat question against a Task's item.
    const [newest, oldest] = inbox.list({ owner: 'owner', agent: agentId });
    assert.equal(oldest.createdAt, new Date(T0).toISOString());
    assert.equal(newest.createdAt, new Date(T0 + 1_000).toISOString());
    // A foreign owner or another agent is its own empty scope, never another scope's number.
    assert.equal(inbox.openCount({ owner: 'tester', agent: agentId }), 0);
    assert.equal(inbox.openCount({ owner: 'owner', agent: 'primary' }), 0);
    assert.deepEqual(inbox.list({ owner: 'tester', agent: agentId }), []);

    inbox.respond({ owner: 'owner', agent: agentId, id: asked.id, answer: 'Tuesday', now: T0 + 2_000 });
    assert.equal(inbox.openCount({ owner: 'owner', agent: agentId }), 1);
    // Nothing in the count can be reached with an invalid scope: the store refuses rather than answering zero for a typo.
    assert.throws(() => inbox.openCount({ owner: 'not a principal', agent: agentId }), { statusCode: 400 });
    assert.throws(() => inbox.openCount({ owner: 'owner', agent: 'bad agent' }), { statusCode: 400 });
  } finally {
    db.close();
  }
});

function launch(t, dir) {
  const child = spawn(process.execPath, [workerPath], {
    env: {
      MANOLO_DATA_DIR: dir, MANOLO_MODE: 'fixture', MANOLO_AGENT_ID: agentId, MANOLO_AGENT_TOKEN: token,
      MANOLO_CODING_TOOLS: '0', PORT: '0', MANOLO_INBOX_DRAIN_MS: '0', ...workerEnv(['owner', 'tester']),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { log += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { log += chunk; });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  return {
    async url() {
      const port = await until(() => {
        assert.equal(child.exitCode, null, log);
        return /Manolo worker listening on (\d+)/.exec(log)?.[1];
      }, 'worker listener');
      return `http://127.0.0.1:${port}`;
    },
  };
}

function call(base, path, { method = 'GET', owner, body, headers = {} } = {}) {
  return fetch(`${base}${path}`, {
    method, signal: AbortSignal.timeout(5000),
    headers: {
      authorization: `Bearer ${token}`, ...(owner && { [OWNER_HEADER]: owner }),
      ...(body !== undefined && { 'content-type': 'application/json' }), ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

// The worker's own counts route: authenticated like every other worker route, scoped by the owner the relay asserts, and
// reading the same aggregates the stores prove above.
test('the worker answers one owner-scoped counts document and refuses everything else', { timeout: 30_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-counts-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const base = await launch(t, dir).url();

  // The route is worker-authenticated, and the owner it counts for is asserted rather than chosen by the caller.
  assert.equal((await fetch(`${base}/v1/workspace/counts`)).status, 401);
  assert.equal((await call(base, '/v1/workspace/counts')).status, 401);
  assert.equal((await call(base, '/v1/workspace/counts', { owner: 'nobody' })).status, 403);
  assert.equal((await call(base, '/v1/workspace/counts', { method: 'POST', owner: 'owner', body: {} })).status, 405);

  // A scope with nothing in it is a real zero: four numbers, not an empty body.
  const empty = await call(base, '/v1/workspace/counts', { owner: 'owner' });
  assert.equal(empty.status, 200);
  assert.deepEqual(await empty.json(), {
    tasks: { running: 0, paused: 0 },
    inbox: { questions: 0, reports: 0 },
  });

  // A question asked inside a turn is counted for its own owner, and appears with the time it was asked.
  const scoped = scopedTurn('owner', 'origin');
  const submitted = await call(base, `/v1/turns/${scoped}`, {
    method: 'PUT', owner: 'owner',
    body: { sessionId: createHash('sha256').update(JSON.stringify(['web-session', 'owner', agentId])).digest('hex'), text: 'Start here', clientId: 'origin' },
    headers: turnHeaders({ turn: scoped, owner: 'owner', agent: agentId, input: 'Start here' }),
  });
  assert.equal(submitted.status, 202, await submitted.clone().text());
  const asked = await call(base, '/v1/inbox/question', {
    method: 'POST', owner: 'owner', body: { turnId: scoped, prompt: 'Which date?' }, headers: { 'idempotency-key': 'question-1' },
  });
  assert.equal(asked.status, 200, await asked.clone().text());
  const counted = await call(base, '/v1/workspace/counts', { owner: 'owner' });
  assert.equal(counted.status, 200);
  assert.deepEqual(await counted.json(), {
    tasks: { running: 0, paused: 0 },
    inbox: { questions: 1, reports: 0 },
  });
  // The list that same question appears in carries the timestamp the count is computed beside.
  const listed = (await (await call(base, '/v1/inbox', { owner: 'owner' })).json()).questions;
  assert.equal(listed.length, 1);
  assert.equal(Number.isFinite(Date.parse(listed[0].createdAt)), true, JSON.stringify(listed[0]));
  // Another owner's counts are its own, even on the same agent.
  const other = await call(base, '/v1/workspace/counts', { owner: 'tester' });
  assert.equal(other.status, 200);
  assert.deepEqual(await other.json(), { tasks: { running: 0, paused: 0 }, inbox: { questions: 0, reports: 0 } });

  // Answering it closes the item, so the count follows the receipt.
  const answer = await call(base, `/v1/inbox/${listed[0].id}/respond`, {
    method: 'POST', owner: 'owner', body: { decline: true },
  });
  assert.equal(answer.status, 200, await answer.clone().text());
  assert.deepEqual(await (await call(base, '/v1/workspace/counts', { owner: 'owner' })).json(), {
    tasks: { running: 0, paused: 0 },
    inbox: { questions: 0, reports: 0 },
  });
  // And another owner is untouched by all of it.
  assert.deepEqual(await (await call(base, '/v1/workspace/counts', { owner: 'tester' })).json(), {
    tasks: { running: 0, paused: 0 },
    inbox: { questions: 0, reports: 0 },
  });
});
