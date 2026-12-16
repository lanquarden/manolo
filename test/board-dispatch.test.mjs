import assert from 'node:assert/strict';
import test from 'node:test';
import { createPrivateKey, generateKeyPairSync } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { authority, privateKeyJwk, workerEnv } from '../fixtures/admission.mjs';
import { openTaskStore } from '../src/task-store.mjs';
import { createOwnerWorkspace } from '../src/owner-workspace.mjs';
import { openBoardDispatch, readDispatchGrant } from '../src/board-dispatch.mjs';
import { verifiedOutcome, outcomeLocator } from '../src/board-outcome.mjs';

const assignment = { agent: 'primary', owner: 'owner', channel: 'private/plan', board: 'team',
  id: '18', principal: 'pilot:user:ada', profile: 'impl', actor: 'ada_impl', url: 'https://board.invalid',
  instance: 'a'.repeat(64), blueprint: 'impl', model: 'fixture-deep', input: 'Exact task input' };
const { agent, owner, channel, id, input, principal, instance, board } = assignment;
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const pem = key => key.export({ type: 'pkcs8', format: 'pem' });
const env = { ...workerEnv(), MANOLO_BOARD_DISPATCH: JSON.stringify(assignment),
  MANOLO_BOARD_DISPATCH_TOKEN: 't'.repeat(36), MANOLO_BOARD_DISPATCH_KEY: pem(privateKey) };
const read = e => readDispatchGrant(e, { owners: new Set([owner]), agent });
const grant = read(env);
const scope = 'private-session';
const context = { origin: 'origin', turn: { sessionId: scope, workSessions: true, isRoom: false,
  conversationId: '44', submissionId: '50' } };

function setup(t, joined, sharedPlan) {
  const dir = mkdtempSync(join(tmpdir(), 'board-dispatch-'));
  const clock = { value: Date.now() };
  const now = () => clock.value;
  const message = { id, channel, text: input, re: null, deleted: false,
    task: { for: grant.assigned, owner: principal, state: 'ready', claim: null, epoch: 0, needs: [] } };
  const { task } = message;
  const profile = { id: 'standard', description: 'Private profile', model: { modelId: grant.model, provider: 'fixture' } };
  const recipe = { id: grant.blueprint, revision: 'b'.repeat(64), role: 'task', profile: { id: profile.id },
    description: 'Private recipe', instructions: 'Private instructions', tools: ['report_progress', 'finish', 'post_inbox'] };
  const catalog = () => ({ profiles: new Map([[profile.id, profile]]), blueprints: new Map([[recipe.id, recipe]]) });
  const calls = { claim: 0, complete: 0, release: 0, renew: 0 };
  function lease() {
    task.state = 'claimed';
    task.epoch = 1;
    const until = now() + 60_000;
    task.claim = { actor: grant.assigned, until: new Date(until).toISOString() };
    return { epoch: 1, token: 'private-claim', until };
  }
  const transport = {
    read: async () => structuredClone(message),
    claim: async token => { calls.claim++; return { ...lease(), token }; },
    renew: async original => { calls.renew++; return { ...lease(), token: original.token }; },
    release: async () => { calls.release++; task.state = 'ready'; task.claim = null; },
    complete: async (_, result) => {
      calls.complete++;
      Object.assign(task, { state: 'completed', result, claim: null });
      throw new Error('dropped acknowledgement');
    },
    confirmed: async () => true,
    released: async () => true,
  };
  const evidence = { current: true };
  const f = { calls, recipe, profile, task, message, transport, clock, now, evidence };
  f.noToken = token => {
    for (const file of readdirSync(dir)) {
      assert.equal(readFileSync(join(dir, file)).includes(token), false, 'no claim capability in ' + file);
    }
  };
  f.reopen = (enabled = true) => {
    f.dispatch?.stop();
    f.db?.close();
    f.db = new DatabaseSync(join(dir, 'harness.sqlite'));
    f.ledger = openTaskStore(f.db, { maxRunningTasks: 2, maxRunningTasksByProfile: { standard: 1 },
      boardAdmission: (link, task) => f.dispatch?.canAdmit(link, task),
      boardQueue: () => f.dispatch?.queue });
    f.dispatch = openBoardDispatch({ grant: enabled ? (joined?.grant ?? grant) : undefined, ledger: f.ledger, catalog,
      admission: authority, transport: joined ? undefined : transport, transportFor: sharedPlan ? () => transport : joined?.transportFor,
      sharedPlan, planScope: scope, scope, now, evidence: async () => typeof evidence.current === 'function' ? evidence.current() : evidence.current });
  };
  t.after(() => { f.dispatch?.stop(); f.db.close(); rmSync(dir, { recursive: true, force: true }); });
  f.reopen();
  f.view = () => f.dispatch.preview(context);
  f.count = () => f.db.prepare('SELECT count(*) n FROM task_ledger').get().n;
  f.status = (taskId, viewer = owner) => createOwnerWorkspace({
    ledger: f.ledger, boardDispatch: f.dispatch, agentId: agent, sessionKey: () => scope, activeOwners: new Set([owner, 'other']),
  }).read({ route: 'task-detail', method: 'GET', owner: viewer, params: { taskId } }).body.task.boardDispatch;
  f.approve = (patch, ctx = context) => {
    const { digest } = f.view();
    const token = authority.mintApproval({ owner, agent, action: 'board.dispatch', digest, ...patch });
    return f.dispatch.approve(ctx, { decision: 'approve', digest }, token);
  };
  f.admit = () => {
    const row = f.ledger.claim(now());
    assert.equal(row.id, f.view().taskId);
    const attempt = { taskId: row.id, executionId: row.execution_id, submissionId: '121', now: now() };
    assert.equal(f.ledger.beginAdmission(attempt).allowed, true);
    assert.ok(f.ledger.recordAdmission(attempt));
    return attempt;
  };
  f.finish = attempt => {
    const close = { ...attempt, summary: 'Secret finish summary', now: now() };
    f.ledger.acceptFinish({ ...close, key: 'finish-' + attempt.taskId });
    f.ledger.settle({ ...close, key: 'settle-' + attempt.taskId, outcome: 'done' });
  };
  return f;
}

test('a shared plan queue does not turn single-assignment private stops into joined stops', async t => {
  const f = setup(t, undefined, { target: { instance: 'c'.repeat(64) }, token: 'z'.repeat(40) });
  await f.approve();
  const first = f.admit();
  for (const epoch of [0, 1]) {
    const held = f.ledger.hold({ ...first, code: 'unexpected_stop_hold' });
    assert.equal(held.hold.epoch, epoch);
    f.ledger.releaseHold({ scope, taskId: first.taskId, holdEpoch: epoch });
    assert.equal(f.admit().executionId, first.executionId);
  }
  assert.equal(f.db.prepare('SELECT count(*) n FROM board_hold').get().n, 0);
  assert.equal(f.calls.claim, 1);
});

const east = { ...assignment, board: 'east', instance: 'e'.repeat(64), url: 'https://east.invalid' };
const west = { ...assignment, board: 'west', instance: 'f'.repeat(64), url: 'https://west.invalid' };
const tokens = { east: 'e'.repeat(36), west: 'w'.repeat(36) };
const joinGrant = (list, keys = tokens) => read({ ...env, MANOLO_BOARD_DISPATCH: JSON.stringify(list),
  MANOLO_BOARD_DISPATCH_TOKEN: JSON.stringify(keys) });

test('joined grants bind Board identity, endpoint, credential, owner and distinct roots', () => {
  const valid = joinGrant([east, west, { ...east, id: '19' }]);
  const batch = Array.from({ length: 17 }, (_, i) => ({ ...east, id: String(i + 1) }));
  assert.equal(joinGrant(batch.slice(1), { east: tokens.east }).assignments.length, 16);
  assert.throws(() => joinGrant(batch, { east: tokens.east }));
  assert.equal(valid.assignments.length, 3);
  assert.equal(valid.assignments[1].token, tokens.west);
  for (const other of [east, { ...west, url: east.url }, { ...west, instance: east.instance },
    { ...west, board: 'east' }, { ...west, input: tokens.east }]) {
    assert.throws(() => joinGrant([east, other]));
  }
  for (const keys of [{ east: tokens.east }, { ...tokens, extra: 'unexpected' }, { ...tokens, west: tokens.east }]) {
    assert.throws(() => joinGrant([east, west], keys));
  }
});

function joinedSetup(t, list = [east, west]) {
  const channels = new Map();
  const claims = [];
  const config = { grant: joinGrant(list), transportFor(g) {
    const key = g.board + '/' + g.id;
    if (channels.has(key)) return channels.get(key);
    const task = { for: g.assigned, owner: principal, state: 'ready', claim: null, epoch: 0, needs: [] };
    const transport = {
      task,
      read: async () => ({ id: g.id, channel, text: input, re: null, deleted: false, task: structuredClone(task) }),
      claim: async token => {
        claims.push([key, token]);
        const until = f.now() + 60_000;
        const epoch = task.epoch + 1;
        Object.assign(task, { state: 'claimed', epoch, claim: { actor: g.assigned, until: new Date(until).toISOString() } });
        return { epoch, token, until };
      },
      release: async () => Object.assign(task, { state: 'ready', claim: null }),
      released: async () => true,
    };
    channels.set(key, transport);
    return transport;
  } };
  const f = setup(t, config);
  const review = ({ board, id }) => ({ ...context, board, id });
  const approve = async g => {
    const ctx = review(g);
    const { digest } = f.dispatch.preview(ctx);
    const token = authority.mintApproval({ owner, agent, action: 'board.dispatch', digest });
    return f.dispatch.approve(ctx, { decision: 'approve', digest }, token);
  };
  return Object.assign(f, { claims, channels, config, approve, view: g => f.dispatch.preview(review(g)),
    claim: () => f.ledger.claim(f.now()), idle: () => f.dispatch.queue.idle() });
}

test('owner Task detail samples only current local dispatch receipts, never the transport', async t => {
  const f = setup(t);
  const { taskId } = await f.approve();
  let reads = 0;
  f.transport.read = async () => { reads++; throw new Error('private outage'); };
  const changes = () => f.db.prepare('SELECT total_changes() n').get().n;
  const before = changes();
  assert.equal(f.status(taskId, 'other'), undefined);
  assert.equal(f.status(taskId), 'queued');
  assert.equal(changes(), before);
  f.admit();
  assert.equal(f.status(taskId), 'running');
  f.clock.value += 11_000;
  assert.equal(f.status(taskId), 'unknown');
  assert.equal(reads, 0);
  f.reopen();
  assert.equal(f.status(taskId), 'unknown');
  await f.dispatch.reconcile();
  assert.equal(f.status(taskId), 'unavailable');
  assert.equal(reads, 1);
  f.db.prepare("UPDATE board_dispatch SET grant_hash='obsolete'").run();
  assert.equal(f.status(taskId), undefined);
});

async function startJoined(t) {
  const f = joinedSetup(t);
  const { taskId } = await f.approve(east);
  const transport = f.channels.get('east/' + id);
  const { task } = transport;
  f.claim();
  await f.idle();
  const attempt = { taskId, executionId: f.claim().execution_id, submissionId: '121' };
  assert.ok(f.ledger.recordAdmission(attempt));
  const calls = [];
  transport.block = async (lease, stop, before) => {
    assert.equal(before(), true);
    assert.equal(lease.token, f.claims.at(-1)[1]);
    calls.push('block');
    Object.assign(task, { state: 'blocked', claim: null, blocked: { kind: stop.kind, reason: stop.reason } });
    throw new Error('lost block acknowledgement');
  };
  transport.inspectHold = async (_, released) => released ? '8' : '7';
  transport.unblock = async (_, reserve) => {
    assert.equal(reserve(), true);
    calls.push('unblock');
    Object.assign(task, { state: 'ready', blocked: null });
    throw new Error('lost unblock acknowledgement');
  };
  return Object.assign(f, { attempt, remote: task, boardTransport: transport, mutations: calls });
}

test('joined diagnostic hold fences the cached lease; only an owner release and proven unblock rejoin capacity', async t => {
  const f = await startJoined(t);
  const { taskId, executionId } = f.attempt;
  const receipt = () => f.db.prepare('SELECT decision,approval_hash FROM board_dispatch').get();
  const initial = receipt();
  f.ledger.hold({ ...f.attempt, code: 'unexpected_stop_hold', reason: 'sensitive diagnostic' });
  assert.throws(() => f.ledger.releaseHold({ scope: 'different', taskId }), { statusCode: 404 });
  f.evidence.current = false;
  await f.dispatch.reconcile();
  assert.deepEqual(f.mutations, []);
  f.evidence.current = true;
  await f.dispatch.reconcile();
  assert.equal(f.remote.blocked.kind, 'execution-hold');
  assert.match(f.remote.blocked.reason, /^manolo\.hold\.v1:[a-f0-9]{64}$/);
  assert.equal(f.ledger.task(taskId).slot_held, 0);
  f.reopen();
  await f.dispatch.reconcile();
  assert.deepEqual(f.mutations, ['block']);
  assert.equal(f.status(taskId), 'held');
  f.ledger.releaseHold({ scope, taskId, holdEpoch: f.ledger.get(scope, taskId).hold.epoch });
  assert.equal(f.claim(), undefined);
  await f.idle();
  assert.equal(f.claims.length, 1);
  await f.dispatch.reconcile();
  f.reopen();
  await f.dispatch.reconcile();
  assert.deepEqual(f.mutations, ['block', 'unblock']);
  const branch = { branchExecutionId: 'private', requestId: 'branch', profileId: 'standard' };
  assert.ok(f.ledger.reserveBranch(branch).admitted);
  assert.equal(f.claim(), undefined);
  await f.idle();
  assert.equal(f.claims.length, 1);
  f.ledger.settleBranchReservation({ ...branch, evidence: { kind: 'not_admitted', requestId: 'branch' } });
  assert.equal(f.claim(), undefined);
  await f.idle();
  assert.notEqual(f.claims[0][1], f.claims[1][1]);
  f.noToken(f.claims[1][1]);
  assert.equal(f.claim().execution_id, executionId);
  assert.deepEqual(receipt(), initial);
  assert.equal(f.count(), 1);
});

test('a joined owner release cannot advance a later stop on the same execution', async t => {
  const f = await startJoined(t);
  const { taskId } = f.attempt;
  const stop = () => f.ledger.hold({ ...f.attempt, code: 'unexpected_stop_hold' }).hold;
  const reconcile = async () => {
    for (let i = 0; i < 3; i++) await f.dispatch.reconcile();
  };
  const first = { scope, taskId, holdEpoch: stop().epoch };
  f.ledger.releaseHold(first);
  await reconcile();
  f.claim();
  await f.idle();
  assert.ok(f.claim());
  f.attempt.submissionId = '122';
  assert.ok(f.ledger.recordAdmission(f.attempt));
  const second = stop();
  f.reopen();
  assert.throws(() => f.ledger.releaseHold(first), { statusCode: 409, code: 'stale_hold' });
  assert.throws(() => f.ledger.releaseHold({ scope, taskId }), { statusCode: 409, code: 'stale_hold' });
  await reconcile();
  assert.equal(f.claim(), undefined);
  await f.idle();
  assert.equal(f.remote.epoch, 2);
  assert.deepEqual(f.mutations, ['block', 'unblock', 'block']);
  assert.equal(f.ledger.task(taskId).status, 'waiting');
  assert.equal(f.db.prepare('SELECT released_at FROM board_hold WHERE epoch=2').get().released_at, null);

  f.ledger.releaseHold({ scope, taskId, holdEpoch: second.epoch });
  await reconcile();
  f.claim();
  await f.idle();
  assert.equal(f.claim().execution_id, f.attempt.executionId);
  assert.equal(f.remote.epoch, 3);
});

test('joined fast Inbox response cannot skip publication or substitute a different decision receipt', async t => {
  const f = await startJoined(t);
  const { itemId } = f.ledger.park({ ...f.attempt, key: 'park', kind: 'question', title: 'Private', body: 'Secret' });
  assert.throws(() => f.ledger.respond(scope, itemId, 'yes', { actorKind: 'agent' }), { statusCode: 403 });
  assert.throws(() => f.ledger.respond(scope, itemId, 'yes', { offerRevision: 'stale' }), { statusCode: 409 });
  f.ledger.respond(scope, itemId, 'private answer');
  assert.equal(f.claim(), undefined, 'cached observation of first lease cannot admit the answer');
  await f.idle();
  assert.equal(f.claims.length, 1);
  f.reopen();
  await f.dispatch.reconcile();
  assert.equal(f.remote.blocked.kind, 'awaiting-decision');
  f.db.prepare("UPDATE task_inbox_receipts SET execution_id='other'").run();
  await f.dispatch.reconcile();
  assert.deepEqual(f.mutations, ['block']);
  assert.equal(f.view(east).state, 'unavailable');
  assert.equal(f.claim(), undefined);
});

test('joined cancellation before block waits for abort and repairs a releasing receipt after restart', async t => {
  for (const drift of [false, true]) {
    const f = await startJoined(t);
    const { taskId } = f.attempt;
    f.ledger.hold({ ...f.attempt, code: 'unexpected_stop_hold' });
    f.ledger.cancel(scope, taskId);
    await f.dispatch.reconcile();
    assert.equal(f.remote.state, 'claimed');
    f.ledger.dischargeAbort({ taskId, reason: 'stopped' });
    await f.dispatch.reconcile();
    assert.equal(f.remote.state, 'ready');
    f.reopen();
    let proofs = 0;
    f.boardTransport.released = async lease => {
      assert.equal(lease.epoch, 1);
      return ++proofs === 2;
    };
    if (drift) f.remote.epoch++;
    await f.dispatch.reconcile();
    assert.equal(f.view(east).state, drift ? 'conflict' : 'unavailable');
    await f.dispatch.reconcile();
    assert.equal(proofs, drift ? 0 : 2);
    assert.equal(f.view(east).state, drift ? 'conflict' : 'cancelled');
    assert.deepEqual(f.mutations, []);
  }
});

test('joined answer fails only on definitive Pi loss across block, scheduler and restart boundaries', async t => {
  for (const phase of ['claimed', 'blocked', 'ready', 'prepare', 'pending', 'reacquired']) {
    const f = await startJoined(t);
    const { taskId } = f.attempt;
    const { itemId } = f.ledger.park({ ...f.attempt, key: 'park', kind: 'question', title: 'Private', body: 'Secret' });
    f.ledger.respond(scope, itemId, 'saved');
    const passes = phase === 'claimed' ? 0 : phase === 'blocked' ? 1 : 3;
    for (let i = 0; i < passes; i++) await f.dispatch.reconcile();
    if (phase === 'pending' || phase === 'reacquired') {
      if (phase === 'pending') {
        const claim = f.boardTransport.claim;
        f.boardTransport.claim = async token => { await claim(token); throw new Error('lost claim acknowledgement'); };
      }
      assert.equal(f.claim(), undefined);
      await f.idle();
      assert.equal(f.remote.epoch, 2);
    }
    f.reopen();
    const check = async () => {
      if (phase !== 'prepare') return f.dispatch.reconcile();
      assert.equal(f.claim(), undefined);
      await f.idle();
      f.clock.value += 6000;
    };
    for (const uncertain of [undefined, () => { throw Object.assign(new Error('Pi unavailable'), { statusCode: 404 }); }]) {
      f.evidence.current = uncertain;
      await check();
      assert.equal(f.ledger.task(taskId).status, 'queued', phase);
    }
    f.evidence.current = false;
    await check();
    f.reopen();
    for (let i = 0; i < 3; i++) await f.dispatch.reconcile();
    const row = f.ledger.task(taskId);
    assert.equal(row.status, 'failed', phase);
    assert.equal(row.failure_code, 'execution_lost');
    assert.match(row.failure, /no longer available/);
    assert.equal(row.slot_held, 0);
    assert.equal(row.abort_pending, 0);
    assert.equal(f.ledger.inboxItem(itemId).response, 'saved');
    assert.equal(f.ledger.inboxItem(itemId).delivered_at, null);
    assert.equal(f.claim(), undefined);
    await f.idle();
    assert.equal(f.claims.length, ['pending', 'reacquired'].includes(phase) ? 2 : 1);
    assert.equal(f.remote.state, phase === 'blocked' ? 'blocked' : 'ready');
    assert.equal(f.view(east).state, phase === 'blocked' ? 'conflict' : 'failed');
  }
});

test('cancellation during the Pi probe retains its abort debt and wins over lost-answer failure', async t => {
  const f = await startJoined(t);
  const { taskId } = f.attempt;
  const { itemId } = f.ledger.park({ ...f.attempt, key: 'park', kind: 'question', title: 'Private', body: 'Secret' });
  f.ledger.respond(scope, itemId, 'saved');
  f.evidence.current = () => {
    f.ledger.cancel(scope, taskId);
    return false;
  };
  await f.dispatch.reconcile();
  f.reopen();
  await f.dispatch.reconcile();
  const task = f.ledger.task(taskId);
  assert.equal(task.status, 'cancelled');
  assert.equal(task.abort_pending, 1);
  assert.equal(f.remote.state, 'claimed');
  assert.deepEqual(f.mutations, []);
});

test('joined answer survives restart but a skipped claim generation cannot deliver it', async t => {
  for (const skip of [false, true]) {
    const f = await startJoined(t);
    const { taskId, executionId } = f.attempt;
    const { itemId } = f.ledger.park({ ...f.attempt, key: 'park', kind: 'question', title: 'Private', body: 'Secret' });
    await f.dispatch.reconcile();
    f.ledger.respond(scope, itemId, 'private answer');
    f.reopen();
    await f.dispatch.reconcile();
    f.reopen();
    await f.dispatch.reconcile();
    assert.equal(f.claim(), undefined);
    await f.idle();
    assert.equal(f.remote.epoch, 2);
    f.reopen();
    if (skip) f.remote.epoch++;
    await f.dispatch.reconcile();
    const row = f.claim();
    if (skip) {
      assert.equal(row, undefined);
      assert.equal(f.view(east).state, 'conflict');
    } else {
      assert.deepEqual([row.id, row.execution_id, row.resume_item_id], [taskId, executionId, itemId]);
      assert.equal(f.ledger.recordAdmission({ ...f.attempt, itemId }), true);
      assert.ok(f.ledger.inboxItem(itemId).delivered_at);
    }
    assert.equal(f.claims.length, 2);
    assert.deepEqual(f.mutations, ['block', 'unblock']);
  }
});

test('unblock alone or an uncertain sent unblock never advances a joined hold or repeats the POST', async t => {
  for (const foreign of [true, false]) {
    const f = await startJoined(t);
    const { taskId } = f.attempt;
    f.ledger.hold({ ...f.attempt, code: 'repeated_refusal_hold' });
    await f.dispatch.reconcile();
    await f.dispatch.reconcile();
    if (foreign) Object.assign(f.remote, { state: 'ready', blocked: null });
    else {
      f.ledger.releaseHold({ scope, taskId, holdEpoch: f.ledger.get(scope, taskId).hold.epoch });
      f.boardTransport.unblock = async (_, reserve) => {
        assert.equal(reserve(), true);
        f.mutations.push('uncertain');
        throw new Error('disconnected');
      };
      await f.dispatch.reconcile();
    }
    f.reopen();
    await f.dispatch.reconcile();
    await f.dispatch.reconcile();
    assert.equal(f.view(east).state, foreign ? 'conflict' : 'unavailable');
    assert.equal(f.status(taskId), foreign ? 'conflict' : 'unblock_unknown');
    assert.deepEqual(f.mutations, foreign ? ['block'] : ['block', 'uncertain']);
    assert.equal(f.claim(), undefined);
    assert.equal(f.claims.length, 1);
  }
});

// Opt in after installing the isolated pilot dependencies. Runtime never
// imports the pilot; this test uses only its loopback server and random tokens.
if (process.env.MANOLO_TEST_BOARD_HOLD === '1') test('joined hold on real Board: two cycles, lost replies and verified completion', async t => {
  const { newTokens, startBoard } = await import('../pilots/board/server.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'board-hold-'));
  const keys = newTokens();
  const posts = [];
  const server = await startBoard({ dir, tokens: keys, wrapFetch: send => async request => {
    const response = await send(request);
    if (request.method === 'POST' && request.headers.has('x-board-can')) {
      const action = new URL(request.url).pathname.split('/').at(-1);
      posts.push(action);
      if (response.ok && (['block', 'unblock'].includes(action)
          || (action === 'claim' && posts.filter(op => op === 'claim').length === 2))) {
        await response.body?.cancel();
        return new Response(null, { status: 503 });
      }
    }
    return response;
  } });
  t.after(async () => { await server.close(); rmSync(dir, { recursive: true, force: true }); });
  const post = async (path, body, asProfile = false) => {
    const response = await fetch(server.url + path, { method: 'POST',
      headers: { authorization: 'Bearer ' + keys.ada, 'content-type': 'application/json',
        ...(asProfile && { 'x-board-profile': 'impl' }) }, body: JSON.stringify(body) });
    assert.ok(response.ok);
    return response.json();
  };
  await post('/grants', { principals: [{ kind: 'user', userId: 'ada' }], can: { [channel + '/']: 'all' } });
  await post('/channels', { path: channel });
  const root = (await post('/tasks', { channel, text: input, for: grant.assigned }, true)).task;
  const config = joinGrant([{ ...east, url: server.url, id: root.id }], { east: keys.ada });
  const f = setup(t, { grant: config });
  const ctx = { ...context, board: east.board, id: root.id };
  const view = () => f.dispatch.preview(ctx);
  const { digest } = view();
  const token = authority.mintApproval({ owner, agent, action: 'board.dispatch', digest });
  const { taskId } = await f.dispatch.approve(ctx, { decision: 'approve', digest }, token);
  const acquire = async () => {
    assert.equal(f.ledger.claim(f.now()), undefined);
    await f.dispatch.queue.idle();
    const row = f.ledger.claim(f.now());
    assert.equal(row?.id, taskId, view().state);
    return row.execution_id;
  };
  const executionId = await acquire();
  const attempt = { taskId, executionId, submissionId: '121' };
  assert.ok(f.ledger.recordAdmission(attempt));
  for (const diagnostic of [false, true]) {
    let itemId;
    if (diagnostic) f.ledger.hold({ ...attempt, code: 'unexpected_stop_hold' });
    else ({ itemId } = f.ledger.park({ ...attempt, key: 'park', kind: 'question', title: 'Private', body: 'Secret' }));
    await f.dispatch.reconcile();
    f.reopen();
    await f.dispatch.reconcile();
    assert.equal(view().state, 'held');
    await post('/messages', { re: root.id, text: 'I agree' });
    await f.dispatch.reconcile();
    assert.equal(view().state, 'held');
    if (diagnostic) f.ledger.releaseHold({ scope, taskId, holdEpoch: f.ledger.get(scope, taskId).hold.epoch });
    else f.ledger.respond(scope, itemId, 'private answer');
    f.reopen();
    await f.dispatch.reconcile();
    assert.equal(view().state, 'unavailable');
    f.reopen();
    await f.dispatch.reconcile();
    assert.equal(view().state, 'queued');
    if (!diagnostic) {
      // Board took the second generation but the worker saw only a 503.
      assert.equal(f.ledger.claim(f.now()), undefined);
      await f.dispatch.queue.idle();
      assert.equal(view().state, 'unavailable');
      f.reopen();
    }
    assert.equal(await acquire(), executionId);
    if (diagnostic) attempt.submissionId = '122';
    assert.ok(f.ledger.recordAdmission({ ...attempt, itemId }));
  }
  f.finish(attempt);
  await f.dispatch.reconcile();
  f.reopen();
  await f.dispatch.reconcile();
  assert.equal(view().state, 'published');
  assert.deepEqual(posts, ['claim', 'block', 'unblock', 'claim', 'claim', 'block', 'unblock', 'claim', 'complete']);
  const { result } = f.db.prepare('SELECT result FROM board_dispatch').get();
  const verify = epoch => verifiedOutcome({ board: east.board, channel,
    verification: { instance: east.instance, publishers: new Map([[grant.actor,
      { agent, key: publicKey, identity: grant.assigned, allowed: new Set(['impl:standard:fixture-deep']) }]]) } },
  { ...root, task: { ...root.task, state: 'completed', epoch, result } });
  assert.equal(verify(3)?.outcome, 'passed');
  assert.equal(verify(2), null);
  assert.equal(f.dispatch.ownerTaskId(outcomeLocator(server.url, result)), taskId);
});

test('joined approvals persist without slots or claims; one fair ledger rotates private, east and west across restart', async t => {
  const list = [east, { ...east, id: '19' }, west, { ...west, id: '19' }];
  const f = joinedSetup(t, list);
  assert.throws(() => f.dispatch.preview(context));
  const privateTask = n => f.ledger.create({ owner, agent, scope, originTurnId: 'private' + n,
    title: 'Private ' + n, input, profile: { id: 'standard' }, now: f.now() });
  const first = privateTask(1);
  const second = privateTask(2);
  const ids = [];
  for (const g of list) {
    const view = await f.approve(g);
    assert.equal(view.state, 'queued');
    assert.equal(f.status(view.taskId), 'queued');
    assert.equal(f.status(first.id), undefined);
    ids.push(view.taskId);
  }
  assert.equal((await f.approve(east)).taskId, ids[0]);
  assert.equal(f.count(), 6);
  assert.deepEqual(f.claims, []);
  assert.equal(f.db.prepare('SELECT count(*) n FROM task_ledger WHERE slot_held OR execution_id IS NOT NULL').get().n, 0);
  for (const expected of [first.id, ids[0], ids[2], second.id, ids[1], ids[3]]) {
    let row = f.claim();
    if (!row) {
      await f.idle();
      row = f.claim();
    }
    assert.equal(row?.id, expected);
    const n = f.claims.length;
    assert.equal(f.claim(), undefined, 'full profile must not claim another root');
    await f.idle();
    assert.equal(f.claims.length, n);
    const attempt = { taskId: row.id, executionId: row.execution_id, submissionId: '12' + n, now: f.now() };
    assert.equal(f.ledger.beginAdmission(attempt).allowed, true);
    assert.ok(f.ledger.recordAdmission(attempt));
    f.finish(attempt);
    f.reopen();
  }
  assert.deepEqual(f.claims.map(([key]) => key), ['east/18', 'west/18', 'east/19', 'west/19']);
});

test('joined queues respect branch reservations and cooldown without claiming or consuming a probe', async t => {
  const f = joinedSetup(t);
  const branch = { branchExecutionId: 'private', requestId: 'branch', profileId: 'standard' };
  assert.ok(f.ledger.reserveBranch(branch).admitted);
  assert.equal(f.view(east).state, 'capacity');
  const { taskId } = await f.approve(east);
  assert.ok(taskId);
  assert.equal(f.claim(), undefined);
  await f.idle();
  assert.deepEqual(f.claims, []);
  assert.ok(f.ledger.settleBranchReservation({ ...branch, evidence: { kind: 'not_admitted', requestId: 'branch' } }).released);
  f.ledger.profiles.cool({ profileId: 'standard', until: f.now() + 60_000, now: f.now(), reason: 'quota' });
  assert.equal(f.claim(), undefined);
  await f.idle();
  assert.deepEqual(f.claims, []);
  f.clock.value += 61_000;
  assert.equal(f.claim(), undefined);
  await f.idle();
  assert.equal(f.claim()?.id, taskId);
});

test('one stalled Board never blocks private claims or a healthy Board after the bounded request fails', async t => {
  const f = joinedSetup(t);
  const gate = Promise.withResolvers();
  f.channels.get('east/18').claim = () => gate.promise;
  await f.approve(east);
  const healthy = await f.approve(west);
  assert.equal(f.claim(), undefined);
  const privateTask = f.ledger.create({ owner, agent, scope, originTurnId: 'private',
    title: 'Private', input, now: f.now() });
  assert.equal(f.claim().id, privateTask.id);
  assert.equal(f.claim(), undefined);
  assert.deepEqual(f.claims, []);
  gate.reject(new Error('offline'));
  await f.idle();
  assert.equal(f.view(east).state, 'unavailable');
  assert.equal(f.claim(), undefined);
  await f.idle();
  assert.equal(f.claim()?.id, healthy.taskId);
  assert.equal(f.claims.length, 1);
});

test('an offline queue cannot monopolize turns when each scheduler tick arrives after its retry delay', async t => {
  const f = joinedSetup(t);
  f.channels.get('east/18').claim = async () => { throw new Error('offline'); };
  await f.approve(east);
  const healthy = await f.approve(west);
  assert.equal(f.claim(), undefined);
  await f.idle();
  f.clock.value += 6000;
  assert.equal(f.claim(), undefined);
  await f.idle();
  assert.equal(f.claim()?.id, healthy.taskId);
});

test('the last preflight gate sees a concurrent private reservation or cancellation', async t => {
  for (const cancelled of [false, true]) {
    const f = joinedSetup(t);
    const { taskId } = await f.approve(east);
    let allowed;
    f.channels.get('east/18').claim = async (_, beforeSend) => {
      if (cancelled) f.ledger.cancel(scope, taskId, f.now());
      else f.ledger.reserveBranch({ branchExecutionId: 'private', requestId: 'branch', profileId: 'standard' });
      allowed = beforeSend();
    };
    assert.equal(f.claim(), undefined);
    await f.idle();
    assert.equal(allowed, false);
    assert.equal(f.view(east).state, cancelled ? 'cancelled' : 'queued');
    assert.equal(f.db.prepare('SELECT lease FROM board_dispatch').get().lease, null);
  }
});

test('a joined lost claim acknowledgement restarts with one token and no second approval or admission', async t => {
  const f = joinedSetup(t);
  const { taskId } = await f.approve(east);
  const transport = f.channels.get('east/18');
  const claim = transport.claim;
  transport.claim = async token => { await claim(token); throw new Error('dropped'); };
  assert.equal(f.claim(), undefined);
  await f.idle();
  assert.equal(f.view(east).state, 'unavailable');
  f.noToken(f.claims[0][1]);
  assert.equal(f.status(taskId), 'unavailable');
  f.reopen();
  assert.equal(f.status(taskId), 'unknown');
  transport.claim = async token => {
    assert.equal(token, f.claims[0][1]);
    return { token, epoch: 1, until: Date.parse(transport.task.claim.until) };
  };
  assert.equal(f.claim(), undefined);
  await f.idle();
  assert.equal(f.claim().id, taskId);
  assert.equal(f.claim(), undefined);
  assert.equal(f.claims.length, 1);
  assert.equal(f.count(), 1);
});

test('joined cancellation during a lost claim response releases only its own proof, never acquires again', async t => {
  const f = joinedSetup(t);
  const { taskId } = await f.approve(east);
  const transport = f.channels.get('east/18');
  const claim = transport.claim;
  transport.claim = async token => {
    await claim(token);
    f.ledger.cancel(scope, taskId, f.now());
    throw new Error('lost');
  };
  assert.equal(f.claim(), undefined);
  await f.idle();
  f.reopen();
  for (let i = 0; i < 3; i++) await f.dispatch.reconcile();
  assert.equal(f.db.prepare('SELECT state FROM board_dispatch').get().state, 'released');
  assert.equal(f.claims.length, 1);
  assert.equal(f.claim(), undefined);
});

test('removing one joined grant or changing its pin never cancels another Board with the same numeric root', async t => {
  const f = joinedSetup(t);
  const a = await f.approve(east);
  const b = await f.approve(west);
  f.config.grant = joinGrant([west], { west: tokens.west });
  f.reopen();
  assert.throws(() => f.view(east));
  assert.equal(f.db.prepare('SELECT status FROM task_ledger WHERE id=?').get(a.taskId).status, 'cancelled');
  assert.equal(f.view(west).taskId, b.taskId);
  assert.equal(f.claim(), undefined);
  await f.idle();
  assert.equal(f.claim()?.id, b.taskId);
  assert.equal(f.claims[0][0], 'west/18');
});

test('disabled by default; reject bad scopes, hostile inputs, partial grants and admission key reuse', () => {
  assert.equal(read({}), undefined);
  for (const patch of [{ owner: 'other' }, { agent: 'other' }, { extra: 'unexpected' }, { id: '02' },
    { url: 'http://remote.invalid' }, { input: '\u202ex' }, { input: 'x'.repeat(4001) }, { profile: 'impl+root' }]) {
    assert.throws(() => read({ ...env, MANOLO_BOARD_DISPATCH: JSON.stringify({ ...assignment, ...patch }) }));
  }
  assert.throws(() => read({ ...env, MANOLO_BOARD_DISPATCH: undefined }));
  const reused = createPrivateKey({ key: privateKeyJwk, format: 'jwk' });
  assert.throws(() => read({ ...env, MANOLO_BOARD_DISPATCH_KEY: pem(reused) }));
});

test('only a current exact owner decision can claim; no model, tool, origin or Blueprint substitution', async t => {
  const f = setup(t);
  const digest = f.view().digest;
  for (const patch of [{ owner: 'other' }, { agent: 'other' }, { action: 'plan.file' }, { digest: 'c'.repeat(64) }]) {
    await assert.rejects(f.approve(patch));
  }
  await assert.rejects(f.approve({}, { ...context, origin: 'different' }));
  assert.throws(() => f.dispatch.preview({ ...context, turn: { ...context.turn, isRoom: true } }));
  f.recipe.instructions += ' edited';
  await assert.rejects(f.approve({ digest }));
  f.recipe.tools.push('bash');
  assert.throws(f.view);
  assert.equal(f.calls.claim, 0);
  assert.equal(f.count(), 0);
});

test('a different root, owner, assignment, generation or input cannot acquire authority', async t => {
  for (const patch of [{ for: 'someone+impl' }, { owner: 'other' }, { epoch: 1 }, { needs: ['17'] },
    { state: 'waiting' }, { state: 'completed' }]) {
    const f = setup(t);
    Object.assign(f.task, patch);
    assert.equal((await f.approve()).state, 'conflict');
    assert.equal(f.count(), 0);
    assert.equal(f.calls.claim, 0);
  }
  const f = setup(t);
  f.message.text += ' extra instructions';
  assert.equal((await f.approve()).state, 'conflict');
  assert.equal(f.calls.claim, 0);
});

test('refuse before a remote claim when a branch already fills the model profile', async t => {
  const f = setup(t);
  f.ledger.reserveBranch({ branchExecutionId: 'other', requestId: 'fork', profileId: 'standard' });
  assert.equal(f.view().state, 'capacity');
  await assert.rejects(f.approve());
  assert.equal(f.calls.claim, 0);
  assert.equal(f.count(), 0);
});

test('a cold retry after claim but before linking consumes the same lease and approval at most once', async t => {
  const f = setup(t);
  const read = f.transport.read;
  f.transport.read = async () => {
    if (f.calls.claim) throw new Error('offline');
    return read();
  };
  await assert.rejects(f.approve());
  assert.equal(f.count(), 0);
  f.reopen();
  f.transport.read = read;
  const [a, b] = await Promise.allSettled([f.approve(), f.approve()]);
  assert.equal(a.status, 'fulfilled');
  assert.equal(b.status, 'rejected');
  assert.equal((await f.approve()).taskId, a.value.taskId);
  assert.equal(f.calls.claim, 1);
  assert.equal(f.count(), 1);
  assert.throws(() => f.dispatch.preview({ ...context, origin: 'different' }));
});

test('a lost claim acknowledgment recovers only the same durable token under fresh approval', async t => {
  const f = setup(t);
  const claim = f.transport.claim;
  let proof;
  f.transport.claim = async token => { proof = await claim(token); throw new Error('lost ack'); };
  await assert.rejects(f.approve());
  assert.match(proof.token, /^[\w-]{43}$/);
  f.noToken(proof.token);
  f.reopen();
  await f.dispatch.reconcile();
  assert.equal(f.count(), 0);
  f.transport.claim = async token => { assert.equal(proof.token, token); return proof; };
  assert.equal((await f.approve()).state, 'running');
  f.noToken(proof.token);
  f.reopen();
  await f.dispatch.reconcile();
  f.admit();
  f.clock.value += 45_000;
  const renew = f.transport.renew;
  f.transport.renew = async original => { assert.equal(original.token, proof.token); return renew(original); };
  await f.dispatch.reconcile();
  assert.equal(f.calls.renew, 1);
  f.noToken(proof.token);
  assert.equal(f.calls.claim, 1);
  assert.equal(f.count(), 1);
});

test('single-mode cold recovery cannot adopt a persisted later generation without a hold', async t => {
  const f = setup(t);
  const read = f.transport.read;
  f.transport.read = async () => {
    if (f.calls.claim) throw new Error('offline');
    return read();
  };
  await assert.rejects(f.approve());
  f.db.prepare("UPDATE board_dispatch SET lease=json_set(lease, '$.epoch', 2)").run();
  f.task.epoch = 2;
  f.reopen();
  f.transport.read = read;
  assert.equal((await f.approve()).state, 'conflict');
  assert.equal(f.count(), 0);
});

test('a raced later generation is relinquished without starting another execution', async t => {
  const f = setup(t);
  f.transport.claim = async token => ({ epoch: 2, until: f.now() + 30_000, token });
  assert.equal((await f.approve()).state, 'conflict');
  assert.equal(f.calls.release, 1);
  assert.equal(f.count(), 0);
});

test('explicit access revocation fences a live Task and retains its abort debt', async t => {
  const f = setup(t);
  const { taskId } = await f.approve();
  f.admit();
  f.transport.read = async () => { throw Object.assign(new Error('revoked'), { statusCode: 403 }); };
  await f.dispatch.reconcile();
  assert.equal(f.ledger.task(taskId).abort_pending, 1);
  assert.equal(f.view().state, 'conflict');
  assert.equal(f.calls.complete, 0);
});

test('startup and outages fence shared admission, not private Tasks; revoking the grant cancels the exact Task', async t => {
  const f = setup(t);
  const { taskId } = await f.approve();
  f.reopen();
  assert.equal(f.ledger.claim(f.now()), undefined);
  const read = f.transport.read;
  f.transport.read = async () => { throw new Error('outage'); };
  await f.dispatch.reconcile();
  assert.equal(f.view().state, 'unavailable');
  const other = f.ledger.create({ scope, owner, agent, originTurnId: 'private', title: 'Private', input });
  assert.equal(f.ledger.claim(f.now()).id, other.id);
  f.transport.read = read;
  await f.dispatch.reconcile();
  f.admit();
  f.reopen(false);
  assert.equal(f.ledger.task(taskId).status, 'cancelled');
  assert.equal(f.ledger.task(taskId).slot_held, 1, 'stop still owed');
  assert.equal(f.ledger.task(other.id).status, 'running');
});

test('renew from granted expiry only with Pi evidence; a different claimant fences, never replaces', async t => {
  const f = setup(t);
  const { taskId } = await f.approve();
  f.admit();
  f.clock.value += 45_000;
  f.evidence.current = false;
  await f.dispatch.reconcile();
  assert.equal(f.calls.renew, 0);
  f.evidence.current = true;
  await f.dispatch.reconcile();
  assert.equal(f.calls.renew, 1);
  f.task.epoch = 2;
  await f.dispatch.reconcile();
  assert.equal(f.view().state, 'conflict');
  assert.equal(f.ledger.task(taskId).status, 'cancelled');
  assert.equal(f.ledger.task(taskId).abort_pending, 1);
  assert.equal(f.calls.release, 0);
  assert.equal(f.calls.claim, 1);
});

test('accepted pinned finish is published once; restart requires both exact root and attributed event', async t => {
  const f = setup(t);
  const { revision, taskId } = await f.approve();
  f.finish(f.admit());
  f.recipe.instructions += ' changed after pinning';
  f.evidence.current = false;
  await f.dispatch.reconcile();
  assert.equal(f.calls.complete, 0);
  f.evidence.current = true;
  await f.dispatch.reconcile();
  assert.equal(f.calls.complete, 1);
  const verify = message => verifiedOutcome({ board, channel, verification: { instance, publishers: new Map([
    [grant.actor, { agent, key: publicKey, identity: grant.assigned, allowed: new Set(['impl:standard:fixture-deep']) }],
  ]) } }, message);
  assert.equal(verify({ ...f.message, text: 'edited task' }), null);
  const verified = verify(f.message);
  assert.equal(verified.revision, revision);
  assert.equal(verified.outcome, 'passed');
  for (const secret of [scope, input, taskId, 'Secret', 'private-claim']) assert.ok(!f.task.result.includes(secret));
  f.reopen();
  assert.equal(f.status(taskId), 'unknown', 'local finish is not confirmed publication');
  f.transport.confirmed = async () => false;
  await f.dispatch.reconcile();
  assert.equal(f.view().state, 'unavailable');
  assert.equal(f.status(taskId), 'unavailable');
  const locator = outcomeLocator(grant.url, f.task.result);
  assert.equal(f.dispatch.ownerTaskId(locator), undefined, 'no links on missing event proof');
  f.transport.confirmed = async () => true;
  await f.dispatch.reconcile();
  assert.equal((await f.approve()).state, 'published');
  assert.equal(f.dispatch.ownerTaskId(locator), taskId);
  assert.equal(f.status(taskId), 'published');
  assert.equal(f.dispatch.ownerTaskId(outcomeLocator(grant.url + '/other', f.task.result)), undefined);
  f.db.prepare('UPDATE task_ledger SET admitted_submission_id=?').run('different');
  assert.equal(f.dispatch.ownerTaskId(locator), undefined);
  assert.equal(f.count(), 1);
  assert.equal(f.calls.complete, 1);
});

test('contradictory local and remote evidence cannot certify success', async t => {
  const f = setup(t);
  await f.approve();
  f.finish(f.admit());
  f.db.prepare('UPDATE task_ledger SET admission_withdrawn=1').run();
  await f.dispatch.reconcile();
  assert.equal(f.calls.complete, 0);
  f.db.prepare('UPDATE task_ledger SET admission_withdrawn=0').run();
  await f.dispatch.reconcile();
  f.task.result = 'passed';
  await f.dispatch.reconcile();
  assert.equal(f.view().state, 'conflict');
  assert.equal(f.calls.complete, 1);
});

test('lost release acknowledgment needs exact event proof after restart; never re-release a free root', async t => {
  const f = setup(t);
  const { taskId } = await f.approve();
  f.ledger.cancel(scope, taskId);
  const release = f.transport.release;
  f.transport.release = async lease => { await release(lease); throw new Error('dropped acknowledgment'); };
  await f.dispatch.reconcile();
  assert.equal(f.view().state, 'unavailable');
  f.reopen();
  assert.equal(f.view().state, 'releasing');
  assert.equal(f.status(taskId), 'releasing');
  f.clock.value += 90_000;
  f.transport.released = async () => false;
  await f.dispatch.reconcile();
  assert.equal(f.view().state, 'unavailable');
  f.transport.released = async lease => lease.epoch === 1;
  await f.dispatch.reconcile();
  assert.equal(f.view().state, 'cancelled');
  assert.equal(f.db.prepare('SELECT state FROM board_dispatch').get().state, 'released');
  assert.equal(f.status(taskId), 'released');
  assert.equal(f.calls.release, 1);
  assert.equal(f.calls.claim, 1);
});

test('expiry is not proof of release, and another generation never receives the old proof', async t => {
  for (const later of [false, true]) {
    const f = setup(t);
    const { taskId } = await f.approve();
    f.ledger.cancel(scope, taskId);
    if (later) await f.dispatch.reconcile();
    Object.assign(f.task, { state: 'ready', claim: null, epoch: later ? 2 : 1 });
    f.transport.released = async () => assert.fail('must not ask about a different claim');
    await f.dispatch.reconcile();
    assert.equal(f.view().state, 'conflict');
    assert.equal(f.calls.release, Number(later));
  }
});

test('cancellation before execution releases only the original lease, no publication or replacement', async t => {
  const f = setup(t);
  const { taskId } = await f.approve();
  f.ledger.cancel(scope, taskId);
  await f.dispatch.reconcile();
  assert.equal(f.calls.release, 1);
  assert.equal(f.calls.complete, 0);
  assert.equal(f.view().state, 'releasing');
  await f.dispatch.reconcile();
  assert.equal((await f.approve()).state, 'cancelled');
  assert.equal(f.count(), 1);
});
