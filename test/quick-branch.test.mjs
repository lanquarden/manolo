import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { createProvider, newParent, openHarness } from '../pilots/fork/pilot.mjs';
import { branchActivity, BranchTraceAccess, digest, TaskExecution } from '../src/branch-trace.mjs';
import { quickBranches } from '../src/quick-branch.mjs';
import { SLOW_INFERENCE_MS } from '../src/execution-health.mjs';
import { openTaskStore } from '../src/task-store.mjs';

async function until(check) {
  for (let i = 0; i < 300; i++) {
    if (await check()) return;
    await sleep(10);
  }
  assert.fail('condition not reached');
}

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'quick-test-'));
  const provider = createProvider();
  const gate = Promise.withResolvers();
  provider.gates.set('UNKNOWN', gate);
  const scope = 'a'.repeat(64);
  const model = { provider: 'manolo-pilot', modelId: 'pilot-branch' };
  const harness = await openHarness(join(dir, 'pi.sqlite'), provider.provider);
  const parent = await newParent(harness);
  const ledger = openTaskStore(new DatabaseSync(join(dir, 'ledger.sqlite')), {
    maxRunningTasks: 2, maxRunningTasksByProfile: { default: 1 },
  });
  t.after(async () => {
    gate.resolve();
    await harness.close(context);
    ledger.db.close();
    await rm(dir, { recursive: true, force: true });
  });
  let time = Date.now();
  const redact = text => text.replaceAll('SECRET', '[redacted]');
  const build = overrides => quickBranches({ harness, ledger, scope, model, thinkingLevel: 'off', redact, now: () => time, ...overrides });
  const service = build();
  const origin = { id: parent.id, quickScope: scope };
  const read = (options = {}) => branchActivity(harness, origin, scope, redact, options);
  async function ask(key) {
    const input = await parent.submit({ type: 'input', content: 'ROOT:' + key, requestId: key }, context);
    await input.wait(context);
    return { sessionId: scope, workSessions: true, isRoom: false, submissionId: input.id, conversationId: parent.id };
  }
  return { harness, provider, ledger, ask, gate, read, service, build, advance: () => { time += SLOW_INFERENCE_MS; } };
}

test('the signed preview binds all fork restrictions, not just model and text', async t => {
  const { ask, harness, service, provider, ledger } = await setup(t);
  const turn = await ask('PIN');
  const { entry } = await harness.commit(tx => tx.submission(turn.submissionId), context);
  const id = digest(['second-opinion', turn.sessionId, 'PIN']);
  const origin = [digest(['manolo.branch.execution', id]), turn.conversationId, entry];
  const model = { provider: 'manolo-pilot', modelId: 'pilot-branch' };
  const instructions = 'Private second opinion. Answer in text only. You have no tools, workspace, memory or authority to act.';
  const prompt = 'Give a concise independent second opinion on the preceding user request. State any limitations.';
  const configuration = {
    model, thinkingLevel: 'off', tools: [], modelTools: [], extensions: [],
    cwd: null, instructions, compaction: { enabled: false }, maxTurns: 1,
  };
  const policy = { version: 1, configuration, prompt, watchdogMs: SLOW_INFERENCE_MS };
  const stale = [
    digest([...origin, model, 'off', instructions, prompt]),
    digest([...origin, { ...policy, configuration: { ...configuration, maxTurns: 2 } }]),
    digest([...origin, { ...policy, watchdogMs: 1 }]),
  ];
  for (const prior of stale) {
    assert.equal(await service.serve('PIN', turn, { action: 'authorize', digest: prior }), undefined);
  }
  assert.equal((await service.serve('PIN', turn)).digest, digest([...origin, policy]));
  assert.equal(provider.calls.length, 1);
  assert.deepEqual(ledger.pendingBranchReservations(), []);
});

test('one authorized fork: exact receipt before completion, profile limit, restart repair, publication and withdrawal', async t => {
  const { harness, provider, ledger, ask, gate, read, service, build } = await setup(t);
  const turn = await ask('FIRST');
  const later = await ask('LATER');
  assert.equal(await service.serve('FIRST', later), undefined);
  assert.equal(await service.serve('FIRST', { ...turn, sessionId: 'other' }), undefined);
  assert.equal(await build({ scope: undefined }).serve('FIRST', turn), undefined);
  const preview = await service.serve('FIRST', turn);
  assert.equal(preview.state, 'ready');
  assert.equal(await service.serve('FIRST', turn, { action: 'authorize', digest: 'wrong' }), undefined);
  assert.equal(provider.calls.length, 2);
  assert.deepEqual(ledger.pendingBranchReservations(), []);
  assert.deepEqual(await read(), { branches: [] });
  const decision = { action: 'authorize', digest: preview.digest };
  provider.answers.set('UNKNOWN', 'SECRET branch result');
  const [receipt, duplicate] = await Promise.all([service.serve('FIRST', turn, decision), service.serve('FIRST', turn, decision)]);
  assert.deepEqual(receipt, duplicate);
  assert.equal(receipt.state, 'running');
  await until(() => provider.entered.has('UNKNOWN'));
  assert.equal(provider.calls.length, 3);
  assert.deepEqual(provider.calls.at(-1).tools, []);
  assert.doesNotMatch(provider.calls.at(-1).prompt, /PARENT-RULES/);
  const slot = ledger.branchReservation(receipt.executionId);
  assert.equal(slot.state, 'bound');
  const id = slot.requestId.split(':').at(-1);
  const record = await harness.snapshot(TaskExecution, id, context);
  assert.equal(slot.submissionId, String(record.submissionId));
  const input = await harness.commit(tx => tx.submissionByRequest(record.forkConversationId, slot.requestId), context);
  assert.equal(input.id, record.submissionId);
  assert.equal(input.status, 'placed');
  assert.equal((await build().serve('FIRST', turn)).executionId, receipt.executionId);
  const second = await service.serve('LATER', later);
  assert.deepEqual(await service.serve('LATER', later, { action: 'authorize', digest: second.digest }), { state: 'busy' });
  assert.equal(ledger.pendingBranchReservations().length, 1);
  await ask('MAIN');
  gate.resolve();
  const restarted = build();
  await until(async () => { await restarted.sweep(); return !ledger.pendingBranchReservations().length; });
  const published = await restarted.serve('FIRST', turn);
  assert.equal(published.state, 'published');
  assert.equal(published.summary, '[redacted] branch result');
  assert.equal(published.executionId, receipt.executionId);
  assert.deepEqual(await restarted.serve('FIRST', turn, decision), published);
  assert.equal((await read()).branches.length, 1);
  const detail = await read({ entryId: published.entryId });
  assert.equal(detail.branch.executionId, published.executionId);
  assert.match(JSON.stringify(detail.entries), /ROOT:FIRST/);
  assert.doesNotMatch(JSON.stringify(detail), /SECRET|ROOT:LATER|ROOT:MAIN/);
  await restarted.serve('FIRST', turn, { action: 'revoke', digest: receipt.executionId });
  assert.deepEqual(await restarted.serve('FIRST', turn, decision), { state: 'unavailable' });
  assert.deepEqual(await read(), { branches: [] });
  assert.equal(await read({ entryId: published.entryId }), undefined);
  assert.equal(ledger.db.prepare('SELECT count(*) n FROM task_ledger').get().n, 0);
});

test('lost bind acknowledgement recovers by exact Pi request; revocation before settlement suppresses publication', async t => {
  const { ask, build, gate, provider, ledger, read, harness } = await setup(t);
  const turn = await ask('PENDING');
  const interrupted = build({ ledger: {
    ...ledger, bindBranchSubmission() { throw new Error('interrupted'); },
  } });
  const { digest } = await interrupted.serve('PENDING', turn);
  await assert.rejects(interrupted.serve('PENDING', turn, { action: 'authorize', digest }), /interrupted/);
  const [slot] = ledger.pendingBranchReservations();
  assert.equal(slot.state, 'pending');
  await until(() => provider.entered.has('UNKNOWN'));
  const restored = build();
  await restored.sweep();
  const receipt = await restored.serve('PENDING', turn);
  assert.equal(receipt.executionId, slot.branchExecutionId);
  assert.equal(ledger.branchReservation(receipt.executionId).state, 'bound');
  await restored.serve('PENDING', turn, { action: 'revoke', digest: receipt.executionId });
  gate.resolve();
  await until(async () => { await restored.sweep(); return !ledger.pendingBranchReservations().length; });
  const record = await harness.snapshot(TaskExecution, slot.requestId.split(':').at(-1), context);
  assert.equal(record.publication, undefined);
  assert.deepEqual(await restored.serve('PENDING', turn), { state: 'unavailable' });
  assert.deepEqual(await read(), { branches: [] });
  assert.equal(provider.calls.length, 2);
});

test('hung tool-free fork keeps its slot until Pi confirms stop; no publication or retry', async t => {
  const { service, ask, provider, ledger, advance, read } = await setup(t);
  const turn = await ask('HUNG');
  const { digest } = await service.serve('HUNG', turn);
  const decision = { action: 'authorize', digest };
  const receipt = await service.serve('HUNG', turn, decision);
  await until(() => provider.entered.has('UNKNOWN'));
  advance();
  await service.sweep();
  assert.equal(ledger.branchReservation(receipt.executionId).state, 'bound');
  await until(async () => { await service.sweep(); return !ledger.pendingBranchReservations().length; });
  assert.equal(ledger.branchReservation(receipt.executionId).settleReason, 'unanswered');
  assert.equal((await service.serve('HUNG', turn, decision)).state, 'cancelled');
  assert.deepEqual(await read(), { branches: [] });
  assert.equal(provider.calls.length, 2);
  await ask('STILL_WORKS');
});

test('rejected admission rolls back grant and returns only the provably unadmitted reservation', async t => {
  const { build, harness, ask, ledger, read, provider } = await setup(t);
  const turn = await ask('REJECT');
  const service = build({ harness: {
    commit: harness.commit.bind(harness), snapshot: harness.snapshot.bind(harness),
    conversation: async () => ({ admit: async () => { throw new Error('admission refused'); } }),
  } });
  const { digest } = await service.serve('REJECT', turn);
  await assert.rejects(service.serve('REJECT', turn, { action: 'authorize', digest }), /admission refused/);
  assert.deepEqual(ledger.pendingBranchReservations(), []);
  const row = ledger.db.prepare('SELECT request_id,settle_reason FROM branch_reservations').get();
  assert.equal(row.settle_reason, 'not_admitted');
  assert.equal(await harness.snapshot(BranchTraceAccess, row.request_id.split(':').at(-1), context), undefined);
  assert.equal(provider.calls.length, 1);
  assert.deepEqual(await read(), { branches: [] });
});
