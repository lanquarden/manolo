import assert from 'node:assert/strict';
import test from 'node:test';
import { createPrivateKey, generateKeyPairSync } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { authority, privateKeyJwk, workerEnv } from '../fixtures/admission.mjs';
import { openTaskStore } from '../src/task-store.mjs';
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

function setup(t) {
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
      boardAdmission: (link, task) => f.dispatch?.canAdmit(link, task) });
    f.dispatch = openBoardDispatch({ grant: enabled ? grant : undefined, ledger: f.ledger, catalog,
      admission: authority, transport, scope, now, evidence: async () => evidence.current });
  };
  t.after(() => { f.dispatch?.stop(); f.db.close(); rmSync(dir, { recursive: true, force: true }); });
  f.reopen();
  f.view = () => f.dispatch.preview(context);
  f.count = () => f.db.prepare('SELECT count(*) n FROM task_ledger').get().n;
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
    f.ledger.acceptFinish({ ...close, key: 'finish' });
    f.ledger.settle({ ...close, key: 'settle', outcome: 'done' });
  };
  return f;
}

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
  f.transport.confirmed = async () => false;
  await f.dispatch.reconcile();
  assert.equal(f.view().state, 'unavailable');
  const locator = outcomeLocator(grant.url, f.task.result);
  assert.equal(f.dispatch.ownerTaskId(locator), undefined, 'no links on missing event proof');
  f.transport.confirmed = async () => true;
  await f.dispatch.reconcile();
  assert.equal((await f.approve()).state, 'published');
  assert.equal(f.dispatch.ownerTaskId(locator), taskId);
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
  f.clock.value += 90_000;
  f.transport.released = async () => false;
  await f.dispatch.reconcile();
  assert.equal(f.view().state, 'unavailable');
  f.transport.released = async lease => lease.epoch === 1;
  await f.dispatch.reconcile();
  assert.equal(f.view().state, 'cancelled');
  assert.equal(f.db.prepare('SELECT state FROM board_dispatch').get().state, 'released');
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
