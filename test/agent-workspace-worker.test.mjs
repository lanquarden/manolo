import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { OWNER_HEADER } from '../src/authority.mjs';
import {
  OWNER_WORKSPACE_COUNTS_PATH, OWNER_WORKSPACE_FINGERPRINT, OWNER_WORKSPACE_INBOX_PREFIX, OWNER_WORKSPACE_METHOD,
  OWNER_WORKSPACE_PREFIX, OWNER_WORKSPACE_TASK_ROW_FIELDS, OWNER_WORKSPACE_TASKS_PATH, OWNER_WORKSPACE_VERSION,
  isOwnerWorkspacePath, ownerWorkspaceRoute,
} from '../src/owner-workspace-contract.mjs';
import { parseTaskListQuery, taskListRow } from '../src/owner-workspace.mjs';
import { openTaskStore } from '../src/task-store.mjs';
import { workerEnv } from '../fixtures/admission.mjs';

// The delegated owner-workspace API is the pod's own read surface for the workspace: the sidebar counts and the Task list
// the browser renders. These tests are about the three things that make delegating it safe - authentication and the
// browser-owner gate, the owner scope (a route cannot name somebody else's state), and the projection (the browser's row,
// bounded, with nothing internal on it) - and about the legacy route that still serves the same state while both do.
//
// The Task state is real: a ledger in the worker's own data directory, written the way the scheduler writes it, read back
// over HTTP through the deployed worker. Nothing here is a restatement of the projection.

const workerPath = fileURLToPath(new URL('../src/worker.mjs', import.meta.url));
const token = 'fixture-owner-workspace-token';
const agentId = 'canary';
const T0 = 1_700_000_000_000;
const scopeOf = owner => createHash('sha256').update(JSON.stringify(['web-session', owner, agentId])).digest('hex');
const future = () => Date.now() + 3_600_000;
const id = () => randomBytes(16).toString('hex');

async function until(check, label, timeout = 10_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(25);
  }
  assert.fail(`Timed out: ${label}`);
}

function launch(t, dir) {
  const child = spawn(process.execPath, [workerPath], {
    env: {
      MANOLO_DATA_DIR: dir, MANOLO_MODE: 'fixture', MANOLO_AGENT_ID: agentId, MANOLO_AGENT_TOKEN: token,
      MANOLO_CODING_TOOLS: '0', PORT: '0', MANOLO_INBOX_DRAIN_MS: '0', MANOLO_TASK_TICK_MS: '0',
      // One configured owner is a transport principal, to prove the delegated routes are browser-only while the legacy
      // ones still answer any principal the relay serves, as they always have.
      ...workerEnv(['owner', 'tester', 'telegram:77']),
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

// The pod's own ledger, opened on the worker's data directory exactly as the worker opens it. `notBefore` is always in the
// future so the scheduler never claims a row this test is about to read, and terminal or paused state is written the way
// the scheduler records it: as a row update, never as a second table.
function seed(dir) {
  const db = new DatabaseSync(join(dir, 'harness.sqlite'));
  const store = openTaskStore(db);
  let created = 0;
  const create = (owner, title, extra = {}) => {
    created += 1;
    return store.create({
      owner, agent: agentId, scope: scopeOf(owner), originTurnId: 'turn-origin', title, input: 'Do the work',
      notBefore: future(), finishRequired: true, key: `seed-${created}`, now: T0, ...extra,
    });
  };
  return { db, create };
}

// Everything the browser's Task row can carry, so the projection's field list is asserted against a full row rather than
// against whichever subset a seeded Task happened to have.
const fullRow = () => ({
  id: id(), title: 'T'.repeat(300), status: 'running', scheduled: true, notBefore: new Date(T0).toISOString(),
  createdAt: new Date(T0).toISOString(), updatedAt: new Date(T0).toISOString(),
  blueprint: { id: 'general', revision: 'r'.repeat(80) }, profile: { id: 'fast', model: 'fixture' },
  review: { required: true }, handoff: { patches: 1 }, finish: { acceptedAt: new Date(T0).toISOString(), summary: 'ok' },
  blocked: 'B'.repeat(900), requiresPullRequest: true, originTurnId: 't'.repeat(200), outcome: 'O'.repeat(4000),
  failure: 'F'.repeat(4000), executionId: id(), abortPending: true,
  stopConfirmedAt: new Date(T0).toISOString(), progress: 'P'.repeat(900),
  inboxItem: {
    id: id(), kind: 'question', title: 'I'.repeat(400), status: 'open', response: 'R'.repeat(5000),
    respondedAt: new Date(T0).toISOString(), deliveredAt: new Date(T0).toISOString(),
    createdAt: new Date(T0).toISOString(),
  },
  // The hierarchy's fields, all of them, so the declared row is asserted whole: a verified parent, its title, the pinned
  // orchestrator flag and the two direct-child totals.
  parentTaskId: id(), parentTaskTitle: 'T'.repeat(200), isOrchestrator: true, childCount: 6, activeChildCount: 3,
  // The waiting note (#99), whole as well: the reason, both counts and the horizon it also carries.
  waiting: { reason: 'capacity', used: 2, limit: 4, retryAt: new Date(T0).toISOString() },
  hold: {
    code: 'repeated_refusal_hold', reason: 'H'.repeat(900), at: new Date(T0).toISOString(),
    failureClass: 'provider_refusal', attempts: 3,
  },
});

// The contract is the shared declaration, so it is asserted directly: one version, a reserved prefix, a derived
// fingerprint, and the exact row field list the producer answers with. A published field that is not declared here - or a
// declared one that stopped being produced - fails this test rather than a browser.
test('the contract declares the versioned route and the exact browser row', () => {
  assert.equal(OWNER_WORKSPACE_VERSION, 2);
  assert.equal(OWNER_WORKSPACE_METHOD, 'GET');
  assert.match(OWNER_WORKSPACE_FINGERPRINT, /^[0-9a-f]{64}$/);
  assert.deepEqual(ownerWorkspaceRoute(OWNER_WORKSPACE_COUNTS_PATH), { route: 'counts' });
  assert.deepEqual(ownerWorkspaceRoute(OWNER_WORKSPACE_TASKS_PATH), { route: 'tasks' });
  // The Inbox item's two reads are part of the same namespace and the same pattern language: a 32-hex Task id, the fixed
  // word `body` or `assets`, and one 32-hex asset id as the fourth segment for a picture. The item is the query parameter,
  // so the depth a relay forwards never has to grow for a body or a picture.
  assert.deepEqual(ownerWorkspaceRoute(`${OWNER_WORKSPACE_INBOX_PREFIX}/${'a'.repeat(32)}/body`),
    { route: 'inbox-body', taskId: 'a'.repeat(32) });
  assert.deepEqual(ownerWorkspaceRoute(`${OWNER_WORKSPACE_INBOX_PREFIX}/${'a'.repeat(32)}/assets/${'b'.repeat(32)}`),
    { route: 'inbox-asset', taskId: 'a'.repeat(32), assetId: 'b'.repeat(32) });
  // Any other path is not one of this namespace's routes, and the reserved prefix is claimed as a whole. The preview routes
  // this namespace used to carry are gone rather than aliased, so an old client's path is the same 404 as any other.
  for (const path of ['/v1/tasks', `${OWNER_WORKSPACE_PREFIX}`, `${OWNER_WORKSPACE_TASKS_PATH}/x`, '/v2/owner-workspacex',
    '/v1/owner-workspace/counts',
    `${OWNER_WORKSPACE_INBOX_PREFIX}/${'a'.repeat(32)}`, `${OWNER_WORKSPACE_INBOX_PREFIX}/${'a'.repeat(32)}/preview`,
    `${OWNER_WORKSPACE_INBOX_PREFIX}/${'a'.repeat(32)}/assets`, `${OWNER_WORKSPACE_INBOX_PREFIX}/${'a'.repeat(32)}/body/${'b'.repeat(32)}`,
    `${OWNER_WORKSPACE_INBOX_PREFIX}/${'a'.repeat(32)}/assets/${'b'.repeat(32)}/x`, `${OWNER_WORKSPACE_INBOX_PREFIX}/not-a-task/body`]) {
    assert.equal(ownerWorkspaceRoute(path), undefined, path);
  }
  assert.equal(isOwnerWorkspacePath(OWNER_WORKSPACE_PREFIX), true);
  assert.equal(isOwnerWorkspacePath(OWNER_WORKSPACE_TASKS_PATH), true);
  assert.equal(isOwnerWorkspacePath('/v2/owner-workspacex'), false);
  assert.equal(isOwnerWorkspacePath('/v1/owner-workspace/counts'), false, 'the v1 namespace is not this build\'s');

  // The row a producer answers with, in the declared order, and every value bounded by the declared caps.
  const row = taskListRow(fullRow());
  assert.deepEqual(Object.keys(row), OWNER_WORKSPACE_TASK_ROW_FIELDS);
  assert.equal(row.title.length, 120);
  assert.equal(row.blocked.length, 500);
  assert.equal(row.progress.length, 500);
  assert.equal(row.outcome.length, 2500);
  assert.equal(row.blueprint.revision.length, 64);
  // The requested catalog revision is a detail fact. The delegated list row is the resolved revision alone, so a worker that
  // sent an extra field cannot widen this shape for every reader of the shared list.
  assert.deepEqual(Object.keys(row.blueprint), ['id', 'revision']);
  assert.equal(taskListRow({ ...fullRow(), blueprint: { ...fullRow().blueprint, catalogRevision: 'c'.repeat(64) } })
    .blueprint.catalogRevision, undefined);
  assert.equal(row.originTurnId.length, 128);
  assert.equal(row.inboxItem.title.length, 120);
  // The item is its title and its state: the body is a read of its own, and no preview shape survives on the row.
  assert.deepEqual(Object.keys(row.inboxItem),
    ['id', 'kind', 'title', 'status', 'response', 'respondedAt', 'deliveredAt', 'createdAt']);
  assert.equal(row.inboxItem.preview, undefined);
  assert.equal(row.inboxItem.hasBody, undefined);
  // The hierarchy's fields are bounded and checked like every other one: a title is cut to the row's title cap, and an
  // active count above its own total is not a count this row may carry.
  assert.equal(row.parentTaskTitle.length, 120);
  assert.equal(row.childCount, 6);
  assert.equal(row.activeChildCount, 3);
  assert.equal(taskListRow({ ...fullRow(), activeChildCount: 7 }).activeChildCount, undefined);
  assert.equal(taskListRow({ ...fullRow(), parentTaskId: 'not-a-task' }).parentTaskId, undefined);
  assert.equal(taskListRow({ ...fullRow(), childCount: -1 }).childCount, undefined);
  // A row that carries none of them is complete without them: absence is the ordinary Task, not a claim about a parent.
  assert.equal(taskListRow({ ...fullRow(), parentTaskId: undefined, isOrchestrator: undefined, childCount: undefined }).parentTaskId,
    undefined);
  assert.equal(row.input, undefined);
  assert.equal(row.items, undefined);
  assert.equal(row.scope, undefined);

  // A row that is not a Task this API can describe is dropped, never half-sent.
  assert.equal(taskListRow({ ...fullRow(), status: 'sleeping' }), undefined);
  assert.equal(taskListRow({ ...fullRow(), id: 'not-a-task' }), undefined);
  assert.equal(taskListRow(undefined), undefined);

  // The filters are parsed once, here, for both routes: History by default and the ledger's own vocabulary.
  assert.deepEqual(parseTaskListQuery(new URLSearchParams('')), { status: 'history', blueprint: undefined, text: undefined, cursor: undefined });
  assert.deepEqual(parseTaskListQuery(new URLSearchParams('status=done&blueprint=general&cursor=12')),
    { status: 'done', blueprint: 'general', text: undefined, cursor: '12' });
  for (const query of ['status=active', 'blueprint=Not-Valid', 'cursor=x', 'cursor=12345678901234567']) {
    assert.throws(() => parseTaskListQuery(new URLSearchParams(query)), { statusCode: 400 }, query);
  }
});

test('the delegated routes refuse what is not this worker, this owner, or a read', { timeout: 30_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-owner-workspace-auth-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const base = await launch(t, dir).url();

  // The ordinary worker bearer token, before anything else: an unauthenticated read is the same 401 on both routes.
  for (const path of [OWNER_WORKSPACE_COUNTS_PATH, OWNER_WORKSPACE_TASKS_PATH]) {
    assert.equal((await fetch(`${base}${path}`)).status, 401, path);
    assert.equal((await call(base, path)).status, 401, path);
    // The owner is asserted by the relay and must be one this worker serves.
    assert.equal((await call(base, path, { owner: 'nobody' })).status, 403, path);
    // And it must be a browser owner: a transport principal has a turn history but no workspace.
    const transport = await call(base, path, { owner: 'telegram:77' });
    assert.equal(transport.status, 403, path);
    assert.deepEqual(await transport.json(), { error: 'forbidden' });
    // Reads only, with the method the contract allows named on the refusal.
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const refused = await call(base, path, { method, owner: 'owner', body: method === 'DELETE' ? undefined : {} });
      assert.equal(refused.status, 405, `${method} ${path}`);
      assert.equal(refused.headers.get('allow'), 'GET', `${method} ${path}`);
    }
  }

  // The prefix itself and anything under it that is not one of the two routes is a 404, even authenticated.
  for (const path of [OWNER_WORKSPACE_PREFIX, `${OWNER_WORKSPACE_PREFIX}/`, `${OWNER_WORKSPACE_TASKS_PATH}/1`, `${OWNER_WORKSPACE_PREFIX}/counts/1`]) {
    assert.equal((await call(base, path, { owner: 'owner' })).status, 404, path);
  }

  // A scope with nothing in it is a real zero and an empty list, not an empty body.
  const empty = await call(base, OWNER_WORKSPACE_COUNTS_PATH, { owner: 'owner' });
  assert.equal(empty.status, 200);
  assert.deepEqual(await empty.json(), { tasks: { running: 0, paused: 0 }, inbox: { questions: 0, reports: 0 } });
  assert.deepEqual(await (await call(base, OWNER_WORKSPACE_TASKS_PATH, { owner: 'owner' })).json(),
    { active: [], history: [], blueprints: [] });

  // The legacy routes are unchanged while both are served: the same counts for the same owner, byte for byte, and the same
  // principal the delegated route refuses is still answered by the route the relay forwards today.
  assert.equal((await call(base, '/v1/workspace/counts', { owner: 'telegram:77' })).status, 200);
  const legacy = await call(base, '/v1/workspace/counts', { owner: 'owner' });
  assert.equal(legacy.status, 200);
  assert.equal(await legacy.text(), JSON.stringify(await (await call(base, OWNER_WORKSPACE_COUNTS_PATH, { owner: 'owner' })).json()));

  // The filter vocabulary is parsed for both routes, and a malformed filter is the caller's 400 either way.
  for (const query of ['status=active', 'blueprint=Not-Valid', 'cursor=x']) {
    assert.equal((await call(base, `${OWNER_WORKSPACE_TASKS_PATH}?${query}`, { owner: 'owner' })).status, 400, query);
    assert.equal((await call(base, `/v1/tasks?${query}`, { owner: 'owner' })).status, 400, query);
  }
});

test('the list and the counts are this owner\'s own, in the browser\'s shape', { timeout: 30_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-owner-workspace-list-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const base = await launch(t, dir).url();
  const pod = seed(dir);
  const { db } = pod;
  const iso = (ms = T0) => new Date(ms).toISOString();
  try {
    // Work waiting to be claimed, with a revision: the scheduler cannot claim it (its time has not come), and the row is
    // what the active list draws.
    const scheduled = pod.create('owner', 'Scheduled task', { blueprint: { id: 'general', revision: 'r1' } });
    // Work that is running now, with a progress note: counted as running, listed as active, and the note is bounded.
    const running = pod.create('owner', 'Running task');
    // Work that is genuinely blocked on something the owner cannot act on: counted as paused, and never as running too.
    const blocked = pod.create('owner', 'Blocked task');
    // Finished work: History by default, with the outcome the Task settled with.
    const done = pod.create('owner', 'Done task', { blueprint: { id: 'general', revision: 'r1' } });
    // Another owner on the same agent, with its own one finished Task.
    const foreign = pod.create('tester', 'Tester task');

    const state = (taskId, changes) => {
      const entries = Object.entries(changes);
      db.prepare(`UPDATE task_ledger SET ${entries.map(([column]) => `${column}=?`).join(', ')} WHERE id=?`)
        .run(...entries.map(([, value]) => value), taskId);
    };
    const runningExecution = id();
    state(scheduled.id, { title: 'S'.repeat(300) });
    state(running.id, { status: 'running', execution_id: runningExecution, next_at: future(), updated_at: iso() });
    db.prepare('INSERT INTO task_progress(seq, task_id, execution_id, note, created_at) VALUES(NULL,?,?,?,?)')
      .run(running.id, runningExecution, 'P'.repeat(900), iso());
    state(blocked.id, { status: 'running', execution_id: id(), next_at: future(), blocked_reason: 'B'.repeat(900), updated_at: iso() });
    state(done.id, {
      status: 'done', outcome: 'All done.', updated_at: '2023-11-14T23:00:00.000Z',
      // A block reason a Task kept when it settled: the browser row bounds it, the legacy row does not.
      blocked_reason: 'L'.repeat(900),
    });
    state(foreign.id, { status: 'done', outcome: 'Their own result.', updated_at: iso() });

    // One open question on the blocked Task and one open report on the other owner's Task: both counted, each only for its
    // own owner, and the question's title travels as the summary on the row that carries the item while its body stays a
    // read of its own.
    const question = id();
    db.prepare('INSERT INTO task_inbox_items(id, task_id, kind, title, status, created_at, body) VALUES(?,?,?,?, \'open\',?,?)')
      .run(question, blocked.id, 'question', 'Which date?', iso(),
        JSON.stringify({ version: 1, markdown: 'Pick one', images: [] }));
    db.prepare('INSERT INTO task_inbox_items(id, task_id, kind, title, status, created_at, body) VALUES(?,?,?,?, \'open\',?,?)')
      .run(id(), foreign.id, 'report', 'Their report', iso(),
        JSON.stringify({ version: 1, markdown: 'Their report', images: [] }));

    const countsOf = async owner => {
      const response = await call(base, OWNER_WORKSPACE_COUNTS_PATH, { owner });
      assert.equal(response.status, 200, await response.clone().text());
      return response.json();
    };
    // running: the running Task with no block. paused: the blocked one (still running in the ledger, paused for the owner).
    // The open question is counted here; the open report belongs to the other owner.
    assert.deepEqual(await countsOf('owner'), { tasks: { running: 1, paused: 1 }, inbox: { questions: 1, reports: 0 } });
    assert.deepEqual(await countsOf('tester'), { tasks: { running: 0, paused: 0 }, inbox: { questions: 0, reports: 1 } });
    // The legacy route reads the same aggregate, so the two cannot disagree while both are served.
    assert.deepEqual(await (await call(base, '/v1/workspace/counts', { owner: 'owner' })).json(), await countsOf('owner'));

    const listOf = async (owner, query = '') => {
      const response = await call(base, `${OWNER_WORKSPACE_TASKS_PATH}${query}`, { owner });
      assert.equal(response.status, 200, await response.clone().text());
      return response.json();
    };
    const list = await listOf('owner');
    assert.deepEqual(list.blueprints, ['general']);
    // Active work is its own field and History is terminal work only: no Task can appear in both.
    assert.deepEqual(list.active.map(row => row.id).sort(), [blocked.id, running.id, scheduled.id].sort());
    assert.deepEqual(list.history.map(row => row.id), [done.id]);

    // One row, in full: the browser's row and nothing else. No input, no items, no scope, no owner, no agent.
    assert.deepEqual(list.history[0], {
      id: done.id, title: 'Done task', status: 'done', scheduled: false, notBefore: done.notBefore,
      createdAt: iso(), updatedAt: '2023-11-14T23:00:00.000Z', blueprint: { id: 'general', revision: 'r1' },
      blocked: 'L'.repeat(500), originTurnId: 'turn-origin', outcome: 'All done.',
    });
    const activeRows = new Map(list.active.map(row => [row.id, row]));
    for (const row of list.active) {
      for (const internal of ['input', 'items', 'activeItem', 'scope', 'owner', 'agent', 'progressNotes']) {
        assert.equal(row[internal], undefined, `${row.id} carried ${internal}`);
      }
    }
    // The caps are applied to the wire: a title and a block reason longer than the contract allows are cut, not forwarded.
    assert.equal(activeRows.get(scheduled.id).title.length, 120);
    assert.equal(activeRows.get(scheduled.id).blueprint.id, 'general');
    assert.equal(activeRows.get(scheduled.id).blueprint.revision, 'r1');
    assert.equal(activeRows.get(scheduled.id).scheduled, true);
    assert.equal(activeRows.get(blocked.id).blocked.length, 500);
    assert.equal(activeRows.get(running.id).progress.length, 500);
    assert.equal(activeRows.get(running.id).executionId, runningExecution);
    // The item a Task row carries is the list's projection: no body and no prompt the detail read would carry.
    assert.deepEqual(activeRows.get(blocked.id).inboxItem,
      { id: question, kind: 'question', title: 'Which date?', status: 'open' });

    // The owner's own list is the only list: the other owner's Task appears in neither array.
    const foreignList = await listOf('tester');
    assert.deepEqual(foreignList.active, []);
    assert.deepEqual(foreignList.history.map(row => row.id), [foreign.id]);
    assert.ok(!JSON.stringify(list).includes(foreign.id));

    // Filters are parsed by the worker, over the ledger's own History read: a status narrows, the search text matches the
    // title, and a filter that matches nothing is an empty page rather than another owner's rows.
    assert.deepEqual((await listOf('owner', '?status=done')).history.map(row => row.id), [done.id]);
    assert.deepEqual((await listOf('owner', '?status=failed')).history, []);
    assert.deepEqual((await listOf('owner', '?text=Done')).history.map(row => row.id), [done.id]);
    assert.deepEqual((await listOf('owner', '?text=Nothing here')).history, []);
    // The filters narrow History only; the active list is always the whole active fence, as it is on the legacy route.
    assert.deepEqual((await listOf('owner', '?blueprint=general')).history.map(row => row.id), [done.id]);
    assert.deepEqual((await listOf('owner', '?blueprint=other')).history, []);
    assert.equal((await listOf('owner', '?blueprint=other')).active.length, 3);
    // A History page shorter than the ledger's page size carries no cursor, which is what the browser reads as "no more".
    assert.equal(list.historyCursor, undefined);

    // And the legacy route still answers its own shape from the same state, so the delegation added a route rather than
    // changing one: active and history are the ledger's rows there, not the browser's projection.
    const legacy = await (await call(base, '/v1/tasks?status=history', { owner: 'owner' })).json();
    assert.deepEqual(legacy.history.map(row => row.id), [done.id]);
    // The legacy row is the ledger's own: unbounded, so the delegation bounded a new route rather than a shared one.
    assert.equal(legacy.history[0].blocked.length, 900);
  } finally {
    db.close();
  }
});
