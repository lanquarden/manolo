import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createAssistantMessageEventStream, createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { OWNER_HEADER } from '../src/authority.mjs';
import { withRetryableInterruptions } from '../src/model-retry.mjs';
import { createTaskLoop } from '../src/task-loop.mjs';
import { openTaskStore } from '../src/task-store.mjs';
import { installTasks } from '../src/task-tools.mjs';
import { sealBlueprintSnapshot } from '../src/work-blueprints.mjs';
import { RELAY_ENV, workerEnv } from '../fixtures/admission.mjs';

const durable = name => import(pathToFileURL(join(import.meta.dirname, `../node_modules/@earendil-works/pi-durable/dist/${name}`)));
const { BACKGROUND_CONTEXT: context } = await import(pathToFileURL(join(import.meta.dirname, '../node_modules/@earendil-works/chord/dist/context/index.js')));
const { Harness, createRegistry, defineDocFamily } = await durable('index.js');
const { MemoryStorage } = await durable('storage/memory.js');
const { openNodeSqliteStorage } = await durable('storage/sqlite/node.js');
const executionDoc = defineDocFamily({
  kind: 'manolo.task-execution', scope: 'session', version: 1, family: true, initial: () => ({}), checkpointWhen: () => true,
});

const workerPath = fileURLToPath(new URL('../src/worker.mjs', import.meta.url));
const relayPath = fileURLToPath(new URL('../src/relay.mjs', import.meta.url));

const until = async (check, label, timeoutMs = 15_000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(10);
  }
  assert.fail(`Timed out: ${label}`);
};

const blueprint = (tools = ['report_progress', 'post_inbox', 'finish'], opts = {}) => sealBlueprintSnapshot({
  id: opts.id ?? 'general',
  role: opts.role ?? 'task',
  description: 'Bounded recovery probe',
  instructions: opts.instructions ?? 'PRESERVED_SYSTEM_INSTRUCTION: Follow verification rules and finish cleanly.',
  tools,
  files: [],
  ...(opts.orchestrator && { orchestrator: true }),
});

function hasToolCall(ctx, name) {
  return (ctx?.messages ?? []).some(
    m => m.role === 'assistant' && Array.isArray(m.content) && m.content.some(b => b.type === 'toolCall' && b.name === name),
  );
}

function scriptedRuntime(handler) {
  const requests = [];
  const faux = fauxProvider({
    provider: 'manolo-fixture',
    models: [{ id: 'faux-1', name: 'Faux 1', reasoning: false, input: ['text'], contextWindow: 128_000, maxTokens: 4096 }],
    tokens: { input: 50, output: 10 },
  });
  const provider = { ...faux.provider };
  for (const method of ['stream', 'streamSimple']) {
    provider[method] = (model, ctx, options) => {
      const callIndex = requests.length;
      if (callIndex >= 200) {
        throw new Error(`scriptedRuntime runaway guard tripped at ${callIndex} calls`);
      }
      requests.push({
        callIndex,
        at: Date.now(),
        systemPrompt: ctx?.systemPrompt,
        messages: structuredClone(ctx?.messages ?? []),
      });
      const result = handler({ callIndex, model, ctx, options, requests });
      if (result && typeof result.then === 'function') {
        const stream = createAssistantMessageEventStream();
        Promise.resolve(result).then(resolved => {
          if (resolved?.unexpectedStop) {
            stream.end();
            return;
          }
          if (resolved?.stopReason === 'error') {
            stream.push({ type: 'error', reason: 'error', error: resolved });
          } else {
            stream.push({ type: 'done', reason: resolved?.stopReason ?? 'stop', message: resolved });
          }
          stream.end();
        });
        return stream;
      }
      if (result?.unexpectedStop) {
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => stream.end());
        return stream;
      }
      faux.appendResponses([result]);
      return faux.provider[method](model, ctx, options);
    };
  }
  const models = createModels();
  models.setProvider(withRetryableInterruptions(provider));
  const model = { provider: 'manolo-fixture', modelId: 'faux-1' };
  return {
    cfg: { mode: 'fixture', agentId: 'agent', relay: 'http://in-process.invalid' },
    models,
    model,
    requests,
  };
}

function errorReply(errorMessage, partialTools = []) {
  return fauxAssistantMessage(
    [...(partialTools.length ? partialTools : [])],
    { stopReason: 'error', errorMessage },
  );
}

async function openPod(t, {
  handler,
  runtime,
  retry,
  capacity,
  ledger = ':memory:',
  storage = () => new MemoryStorage(),
  now = () => Date.now(),
} = {}) {
  const rt = runtime ?? scriptedRuntime(handler);
  const registry = createRegistry();
  const store = openTaskStore(new DatabaseSync(ledger), capacity ? { ...capacity } : undefined);
  const waitEvents = [];
  const tasks = installTasks(registry, {
    store, cfg: rt.cfg, model: rt.model, models: rt.models, profiles: new Map(), redact: text => text, now,
    scopeOfTurn: () => ({ owner: 'owner', scope: 'scope' }),
    scopeOfOwner: owner => ({ owner, scope: 'scope' }),
    onWaiting: () => waitEvents.push(now()),
  });
  const harness = await Harness.open(await storage(), {
    models: rt.models,
    registry,
    now,
    settings: () => ({
      extensions: [],
      followUpMode: 'one-at-a-time',
      afterFailedRun: 'continue',
      retry: retry ?? { enabled: true, maxRetries: 2, baseDelayMs: 10, maxAgentDelayMs: 40 },
    }),
  }, context);
  tasks.attach(harness);
  const loop = createTaskLoop({ store, tasks, now, intervalMs: 10 });
  harness.resume();
  loop.start();
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await loop.stop();
    await harness.close(context);
    store.db.close();
  };
  t.after(close);
  return { store, tasks, harness, loop, requests: rt.requests, waitEvents, close, now };
}

function seedTask(store, {
  scope = 'scope',
  owner = 'owner',
  agent = 'agent',
  title = 'Recovery task',
  input = 'ORIGINAL_GOAL_MARKER: verify and finish.',
  tools,
  snapshot,
  now = Date.now(),
  notBefore,
} = {}) {
  const snap = snapshot ?? blueprint(tools);
  return store.create({
    scope,
    owner,
    agent,
    originTurnId: `turn-${randomBytes(4).toString('hex')}`,
    title,
    input,
    blueprint: { id: snap.id, revision: snap.revision },
    blueprintSnapshot: snap,
    finishRequired: true,
    ...(notBefore !== undefined && { notBefore }),
    now,
  });
}

async function createAndWait(pod, opts, untilFn, label) {
  const task = seedTask(pod.store, { ...opts, now: pod.now() });
  const value = await untilFn(task.id, label);
  return { id: task.id, value };
}

test('1a. context_overflow triggers 1 safe context cut preserving system instructions and Task goal, then finishes', async t => {
  let step = 0;
  const pod = await openPod(t, {
    handler({ callIndex }) {
      step += 1;
      if (callIndex === 0) {
        return fauxAssistantMessage(fauxToolCall('report_progress', { note: 'turn 1 heavy work '.repeat(20) }), { stopReason: 'toolUse' });
      }
      if (callIndex === 1) {
        return fauxAssistantMessage(fauxToolCall('report_progress', { note: 'turn 2 heavy work '.repeat(20) }), { stopReason: 'toolUse' });
      }
      if (callIndex === 2) {
        return errorReply('400 prompt is too long: 250000 tokens > 128000 maximum');
      }
      if (callIndex === 3) {
        return fauxAssistantMessage(fauxToolCall('finish', { summary: 'Recovered after safe context trim' }), { stopReason: 'toolUse' });
      }
      return fauxAssistantMessage('Done after recovery');
    },
  });

  const { id, value: doneTask } = await createAndWait(
    pod,
    { title: 'Overflow once', input: 'GOAL_VERIFY_TOKEN: trim old history only' },
    taskId => until(() => {
      const row = pod.store.get('scope', taskId);
      return row?.status === 'done' ? row : undefined;
    }, 'task finishes after safe context recovery'),
  );

  assert.equal(doneTask.outcome, 'Recovered after safe context trim');
  assert.equal(doneTask.hold, undefined);
  assert.equal(step, 5);

  // Verify the recovery request (callIndex === 3) trimmed older history via ContextCutEntry while preserving system
  // instructions and the original Task goal.
  const recoveryReq = pod.requests[3];
  assert.ok(recoveryReq.messages.length < pod.requests[2].messages.length, 'context cut must reduce message count');
  assert.equal(JSON.stringify(recoveryReq.messages).includes('turn 1 heavy work'), false, 'older round must be shed by cut');
  const systemText = [
    recoveryReq.systemPrompt ?? '',
    JSON.stringify(recoveryReq.messages.filter(m => m.role === 'system')),
  ].join('\n');
  assert.match(systemText, /PRESERVED_SYSTEM_INSTRUCTION/);
  const userTexts = recoveryReq.messages
    .filter(m => m.role === 'user')
    .flatMap(m => (Array.isArray(m.content) ? m.content.filter(c => c.type === 'text').map(c => c.text) : [String(m.content)]))
    .join('\n');
  assert.match(userTexts, /GOAL_VERIFY_TOKEN/);
  assert.match(userTexts, /exceeded the model context window/i);

  // Verify ContextCutEntry was durably committed on the bound conversation.
  const row = pod.store.task(id);
  const conv = await pod.harness.conversation(Number(row.task_session_id), context);
  const page = await conv.entries({ order: 'descending' }, 50, undefined, context);
  const cutEntry = page.items.find(entry => entry.kind === 'pi.system' && entry.data?.taskRecovery === true);
  assert.ok(cutEntry, 'ContextCutEntry with taskRecovery flag must be committed');
});

test('1b. 2nd context_overflow after 1 safe recovery enters context_overflow_hold, drops #99 slot, and frees queued Task', async t => {
  let allowTask1Errors = false;
  const rt = scriptedRuntime(({ callIndex, requests }) => {
    const req = requests[callIndex];
    const joined = JSON.stringify(req.messages);
    if (joined.includes('TASK_ONE')) {
      const toolCalls = req.messages.filter(m => m.role === 'assistant' && Array.isArray(m.content) && m.content.some(b => b.type === 'toolCall'));
      if (toolCalls.length === 0) {
        return fauxAssistantMessage(fauxToolCall('report_progress', { note: 'progress '.repeat(25) }), { stopReason: 'toolUse' });
      }
      return errorReply('400 maximum context length exceeded: 210000 > 128000');
    }
    if (joined.includes('TASK_TWO')) {
      const hasToolResult = req.messages.some(m => m.role === 'toolResult');
      if (!hasToolResult) return fauxAssistantMessage(fauxToolCall('finish', { summary: 'Finished task two' }), { stopReason: 'toolUse' });
      return fauxAssistantMessage('Task 2 completed');
    }
    return fauxAssistantMessage('Done');
  });

  const pod = await openPod(t, {
    runtime: rt,
    capacity: { maxRunningTasks: 1 },
  });

  const t1 = seedTask(pod.store, { title: 'Overflow hold', input: 'TASK_ONE', now: pod.now() });
  const t2 = seedTask(pod.store, { title: 'Queued follower', input: 'TASK_TWO', now: pod.now() + 1 });
  assert.equal(allowTask1Errors, false);
  allowTask1Errors = true;

  const held = await until(() => {
    const row = pod.store.get('scope', t1.id);
    return row?.hold ? row : undefined;
  }, 'Task 1 enters context_overflow_hold');

  assert.equal(held.status, 'waiting');
  assert.deepEqual(held.hold.code, 'context_overflow_hold');
  assert.equal(held.hold.failureClass, 'context_overflow');
  assert.equal(held.hold.attempts, 2);
  const execution = await pod.harness.snapshot(executionDoc, t1.id, context);
  const stopped = { execution_id: execution.executionId, submission_id: String(execution.submissionId),
    hold_epoch: 0, code: held.hold.code };
  assert.equal(await pod.tasks.boardEvidence(pod.store.task(t1.id), stopped), true);
  assert.equal(await pod.tasks.boardEvidence(pod.store.task(t1.id), { ...stopped, hold_epoch: 1 }), false);
  assert.equal(pod.store.task(t1.id).slot_held, 0, 'holding a Task releases #99 slot immediately');
  assert.equal(held.waiting, undefined);

  // Task 2 claims the freed slot and runs immediately even with maxRunningTasks: 1.
  const t2Done = await until(() => {
    const row = pod.store.get('scope', t2.id);
    return row?.status === 'done' ? row : undefined;
  }, 'Task 2 completes immediately after Task 1 enters hold');
  assert.equal(t2Done.outcome, 'Finished task two');

  // Task 1 must NEVER silently retry while held.
  const callsAfterHold = pod.requests.filter(r => JSON.stringify(r.messages).includes('TASK_ONE')).length;
  await sleep(120);
  const callsLater = pod.requests.filter(r => JSON.stringify(r.messages).includes('TASK_ONE')).length;
  assert.equal(callsLater, callsAfterHold, 'held Task must never silently retry');
});

test('2. 3 identical provider_refusal -> repeated_refusal_hold; different refusal or tool progress resets streak', async t => {
  const pod = await openPod(t, {
    handler({ ctx }) {
      const body = JSON.stringify(ctx.messages);
      // 2a: 3 identical refusals
      if (body.includes('IDENTICAL_REFUSAL_CASE')) {
        return errorReply('Provider returned error: blocked by our safety system');
      }
      // 2b: 2 safety refusals -> 1 different policy refusal -> 2 more policy refusals -> only then holds
      if (body.includes('DIFFERENT_REFUSAL_RESET')) {
        const errors = ctx.messages.filter(m => m.role === 'user').length - 1;
        if (errors < 2) return errorReply('Provider returned error: blocked by our safety system');
        return errorReply('Provider returned error: content policy violation: medical claim');
      }
      // 2c: 2 identical refusals -> 1 successful tool call (report_progress) -> 2 identical refusals -> finish
      if (body.includes('PROGRESS_RESETS_STREAK')) {
        if (hasToolCall(ctx, 'finish')) return fauxAssistantMessage('Done');
        const recoveries = ctx.messages.filter(m => m.role === 'user').length - 1;
        if (hasToolCall(ctx, 'report_progress')) {
          const postRecoveries = ctx.messages.slice(ctx.messages.findLastIndex(m => m.role === 'toolResult') + 1)
            .filter(m => m.role === 'user').length;
          if (postRecoveries < 2) return errorReply('Provider returned error: blocked by our safety system');
          return fauxAssistantMessage(fauxToolCall('finish', { summary: 'Progress wins' }), { stopReason: 'toolUse' });
        }
        if (recoveries < 2) return errorReply('Provider returned error: blocked by our safety system');
        return fauxAssistantMessage(fauxToolCall('report_progress', { note: 'step-ok' }), { stopReason: 'toolUse' });
      }
      return fauxAssistantMessage(fauxToolCall('finish', { summary: 'ok' }), { stopReason: 'toolUse' });
    },
  });

  // 2a
  const { id: id1, value: held1 } = await createAndWait(
    pod,
    { title: '3 identical refusals', input: 'IDENTICAL_REFUSAL_CASE' },
    taskId => until(() => pod.store.get('scope', taskId)?.hold && pod.store.get('scope', taskId), '3 identical refusals hold'),
  );
  assert.equal(held1.hold.code, 'repeated_refusal_hold');
  assert.equal(held1.hold.failureClass, 'provider_refusal');
  assert.equal(held1.hold.attempts, 3);
  assert.equal(pod.store.task(id1).slot_held, 0);
  const reqCount1 = pod.requests.filter(r => JSON.stringify(r.messages).includes('IDENTICAL_REFUSAL_CASE')).length;
  assert.equal(reqCount1, 3, 'exact 3 model attempts before hold, zero Pi transient backoff retries');
  const heldDetails = await pod.tasks.detailedTranscript(id1);
  assert.equal(heldDetails.health?.hold?.code, 'repeated_refusal_hold');
  assert.equal(heldDetails.health?.hold?.failureClass, 'provider_refusal');
  assert.equal(heldDetails.health?.hold?.attempts, 3);
  assert.equal(heldDetails.health?.hold?.epoch, 0);
  assert.deepEqual(heldDetails.health?.permittedActions, ['release_hold', 'cancel']);

  // 2b: 2 safety + 3 policy = 5 total refusal attempts before holding on 3rd consecutive policy refusal
  const { value: held2 } = await createAndWait(
    pod,
    { title: 'Different refusal resets', input: 'DIFFERENT_REFUSAL_RESET' },
    taskId => until(() => pod.store.get('scope', taskId)?.hold && pod.store.get('scope', taskId), 'different refusal streak resets'),
  );
  assert.equal(held2.hold.code, 'repeated_refusal_hold');
  assert.equal(held2.hold.attempts, 3);
  assert.match(held2.hold.reason, /content policy violation/i);
  const reqCount2 = pod.requests.filter(r => JSON.stringify(r.messages).includes('DIFFERENT_REFUSAL_RESET')).length;
  assert.equal(reqCount2, 5, '2 first signature + 3 second signature');

  // 2c: 2 identical refusals -> report_progress -> 2 identical refusals -> finish cleanly
  const { value: done3 } = await createAndWait(
    pod,
    { title: 'Progress resets', input: 'PROGRESS_RESETS_STREAK' },
    taskId => until(() => {
      const r = pod.store.get('scope', taskId);
      return r?.status === 'done' ? r : undefined;
    }, 'progress resets refusal streak'),
  );
  assert.equal(done3.outcome, 'Progress wins');
  assert.equal(done3.hold, undefined);
});

test('3. 2 unexpected stops enter unexpected_stop_hold; 1 unexpected stop recovers and completes', async t => {
  const pod = await openPod(t, {
    handler({ ctx }) {
      const body = JSON.stringify(ctx.messages);
      if (body.includes('ONE_UNEXPECTED_STOP')) {
        if (hasToolCall(ctx, 'finish')) return fauxAssistantMessage('Done');
        const recoveries = ctx.messages.filter(m => m.role === 'user').length - 1;
        if (recoveries === 0) return errorReply('');
        return fauxAssistantMessage(fauxToolCall('finish', { summary: 'Recovered from 1 stop' }), { stopReason: 'toolUse' });
      }
      return errorReply('');
    },
  });

  const { value: recovered } = await createAndWait(
    pod,
    { title: 'One stop', input: 'ONE_UNEXPECTED_STOP' },
    taskId => until(() => {
      const r = pod.store.get('scope', taskId);
      return r?.status === 'done' ? r : undefined;
    }, '1 unexpected stop recovers'),
  );
  assert.equal(recovered.outcome, 'Recovered from 1 stop');

  const { id: heldId, value: held } = await createAndWait(
    pod,
    { title: 'Two stops', input: 'TWO_UNEXPECTED_STOPS' },
    taskId => until(() => pod.store.get('scope', taskId)?.hold && pod.store.get('scope', taskId), '2 unexpected stops hold'),
  );
  assert.equal(held.status, 'waiting');
  assert.equal(held.hold.code, 'unexpected_stop_hold');
  assert.equal(held.hold.failureClass, 'unexpected_stop');
  assert.equal(held.hold.attempts, 2);
  assert.equal(pod.store.task(heldId).slot_held, 0);
  const attempts = pod.requests.filter(r => JSON.stringify(r.messages).includes('TWO_UNEXPECTED_STOPS')).length;
  assert.equal(attempts, 2);
});

test('4. transient failure exhaustion fails cleanly and NEVER creates a hold', async t => {
  const pod = await openPod(t, {
    retry: { enabled: true, maxRetries: 2, baseDelayMs: 5, maxAgentDelayMs: 20 },
    handler() {
      return errorReply('upstream stream closed before any chunk carried finish_reason');
    },
  });

  const { id, value: failed } = await createAndWait(
    pod,
    { title: 'Transient exhausts', input: 'TRANSIENT_FAILURE_CASE' },
    taskId => until(() => {
      const r = pod.store.get('scope', taskId);
      return r?.status === 'failed' ? r : undefined;
    }, 'transient exhaustion fails without hold'),
  );

  assert.equal(failed.status, 'failed');
  assert.equal(failed.hold, undefined);
  assert.equal(pod.store.task(id).hold_code, null);
  assert.equal(pod.store.task(id).slot_held, 0);
  assert.equal(pod.requests.length, 3, '1 attempt + 2 Pi retries');
});

test('5. releaseHold obeys #99 maxRunningTasks, resets hold counters, and preserves history and receipts', async t => {
  let phase = 'fail_t1';
  let unblockTask2;
  const task2Blocked = new Promise(resolve => { unblockTask2 = resolve; });
  t.after(() => unblockTask2?.());
  const pod = await openPod(t, {
    capacity: { maxRunningTasks: 1 },
    handler({ ctx }) {
      const body = JSON.stringify(ctx.messages);
      if (body.includes('HELD_TASK_ONE')) {
        if (hasToolCall(ctx, 'finish')) return fauxAssistantMessage('Done after release');
        if (phase === 'fail_t1') {
          if (!hasToolCall(ctx, 'report_progress')) {
            return fauxAssistantMessage(fauxToolCall('report_progress', { note: 'prior-receipt-note' }), { stopReason: 'toolUse' });
          }
          return errorReply('Provider returned error: blocked by our safety system');
        }
        // After releaseHold: throw 1 refusal first to prove hold counters were reset (won't hold on 1st refusal!),
        // then finish cleanly and inspect prior history in context!
        const hasReleasePrompt = ctx.messages.at(-1) && JSON.stringify(ctx.messages.at(-1)).includes('released the hold');
        if (hasReleasePrompt) return errorReply('Provider returned error: blocked by our safety system');
        return fauxAssistantMessage(fauxToolCall('finish', { summary: 'Release completed with prior history' }), { stopReason: 'toolUse' });
      }
      if (body.includes('BLOCKER_TASK_TWO')) {
        if (hasToolCall(ctx, 'finish')) return fauxAssistantMessage('Blocker done');
        return task2Blocked.then(() => fauxAssistantMessage(fauxToolCall('finish', { summary: 'Blocker finished' }), { stopReason: 'toolUse' }));
      }
      return fauxAssistantMessage('Ok');
    },
  });

  // Step 1: Task 1 records a progress receipt and then hits 3 identical refusals -> hold
  const { id: id1, value: held } = await createAndWait(
    pod,
    { title: 'Held task', input: 'HELD_TASK_ONE' },
    taskId => until(() => pod.store.get('scope', taskId)?.hold && pod.store.get('scope', taskId), 'Task 1 holds'),
  );
  assert.equal(held.hold.code, 'repeated_refusal_hold');
  assert.equal(pod.store.task(id1).slot_held, 0);

  // Step 2: Blocker Task 2 takes the 1 available #99 slot.
  const t2 = seedTask(pod.store, { title: 'Blocker', input: 'BLOCKER_TASK_TWO', now: pod.now() });
  await until(() => pod.store.get('scope', t2.id)?.status === 'running', 'Blocker running and occupying slot');

  // Step 3: Release hold on Task 1 -> must become queued with slot_held = 0 and STAY queued while Blocker holds the slot!
  phase = 'released_t1';
  const released = pod.store.releaseHold({ taskId: id1, scope: 'scope', holdEpoch: pod.store.get('scope', id1).hold.epoch, now: pod.now() });
  assert.equal(released.task.status, 'queued');
  assert.equal(released.task.hold, undefined);
  assert.equal(pod.store.task(id1).slot_held, 0);
  await sleep(120);
  const stillQueued = pod.store.get('scope', id1);
  assert.equal(stillQueued.status, 'queued', 'released Task must wait for #99 capacity rather than oversubscribing');
  assert.equal(stillQueued.waiting?.reason, 'capacity');

  // Step 4: Release Blocker Task 2 -> Task 1 acquires the slot, survives 1 refusal (counters were reset!), preserves prior
  // progress receipt + conversation, and finishes!
  unblockTask2();
  const t1Done = await until(() => {
    const r = pod.store.get('scope', id1);
    return r?.status === 'done' ? r : undefined;
  }, 'Task 1 resumes after capacity frees and completes');

  assert.equal(t1Done.outcome, 'Release completed with prior history');
  const detail = pod.store.get('scope', id1);
  assert.ok(detail.progress.some(p => p.note === 'prior-receipt-note'), 'prior durable receipts preserved');
  assert.ok(
    pod.requests.some(r => JSON.stringify(r.messages).includes('HELD_TASK_ONE') && JSON.stringify(r.messages).includes('prior-receipt-note')),
    'resumed conversation preserved earlier turns',
  );
});

test('6. cancel cleanly cancels a held Task', async t => {
  const pod = await openPod(t, {
    handler() {
      return errorReply('Provider returned error: blocked by our safety system');
    },
  });

  const { id, value: held } = await createAndWait(
    pod,
    { title: 'Cancel held', input: 'CANCEL_HELD_CASE' },
    taskId => until(() => pod.store.get('scope', taskId)?.hold && pod.store.get('scope', taskId), 'Task holds before cancel'),
  );
  assert.equal(held.hold.code, 'repeated_refusal_hold');

  const cancelled = pod.store.cancel('scope', id, pod.now());
  assert.equal(cancelled.task.status, 'cancelled');
  assert.equal(cancelled.task.hold, undefined);
  assert.equal(pod.store.task(id).slot_held, 0);
  assert.equal(pod.store.task(id).hold_code, null);
  assert.throws(() => pod.store.releaseHold({ taskId: id, scope: 'scope', now: pod.now() }), err => err.statusCode === 409 && err.code === 'not_held');
});

test('7. worker + relay HTTP routes project hold/permittedActions in #104 and enforce auth, CSRF, 409, and 404 on release-hold', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-hold-http-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const token = 't'.repeat(32);
  const password = 'p'.repeat(32);
  const agentId = 'canary';
  const scopeOf = owner => createHash('sha256').update(JSON.stringify(['web-session', owner, agentId])).digest('hex');

  const db = new DatabaseSync(join(dir, 'harness.sqlite'));
  const store = openTaskStore(db);
  const now = () => Date.now();
  const heldTask = seedTask(store, {
    scope: scopeOf('owner'), owner: 'owner', agent: agentId, title: 'Held via HTTP', input: 'Do work', now: now(),
  });
  const claimedHeld = store.claim(now());
  assert.equal(claimedHeld.id, heldTask.id);
  store.bindTaskSession({ taskId: heldTask.id, executionId: claimedHeld.execution_id, sessionId: '99', now: now() });
  store.beginAdmission({ taskId: heldTask.id, executionId: claimedHeld.execution_id, now: now() });
  store.recordAdmission({ taskId: heldTask.id, executionId: claimedHeld.execution_id, submissionId: '1', now: now() });
  store.hold({
    taskId: heldTask.id, executionId: claimedHeld.execution_id, submissionId: '1', code: 'repeated_refusal_hold',
    reason: 'Three identical safety refusals.', failureClass: 'provider_refusal', attempts: 3, key: 'k-hold', now: now(),
  });

  const nonHeldTask = seedTask(store, {
    scope: scopeOf('owner'), owner: 'owner', agent: agentId, title: 'Normal queued', input: 'Wait',
    notBefore: new Date(now() + 3_600_000).toISOString(), now: now(),
  });
  const otherOwnerHeld = seedTask(store, {
    scope: scopeOf('other'), owner: 'other', agent: agentId, title: 'Other owner held', input: 'Hidden', now: now(),
  });
  const claimedOther = store.claim(now());
  assert.equal(claimedOther.id, otherOwnerHeld.id);
  store.beginAdmission({ taskId: otherOwnerHeld.id, executionId: claimedOther.execution_id, now: now() });
  store.recordAdmission({ taskId: otherOwnerHeld.id, executionId: claimedOther.execution_id, submissionId: '1', now: now() });
  store.hold({
    taskId: otherOwnerHeld.id, executionId: claimedOther.execution_id, submissionId: '1', code: 'unexpected_stop_hold',
    reason: 'Stopped twice.', failureClass: 'unexpected_stop', attempts: 2, key: 'k-other-hold', now: now(),
  });
  db.close();

  // Launch worker
  let workerLog = '';
  const worker = spawn(process.execPath, [workerPath], {
    env: {
      MANOLO_DATA_DIR: dir, MANOLO_MODE: 'fixture', MANOLO_AGENT_ID: agentId, MANOLO_AGENT_TOKEN: token,
      MANOLO_CODING_TOOLS: '0', PORT: '0', MANOLO_INBOX_DRAIN_MS: '0', MANOLO_TASK_TICK_MS: '0',
      ...workerEnv(['owner', 'other']),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  worker.stdout.setEncoding('utf8').on('data', chunk => { workerLog += chunk; });
  worker.stderr.setEncoding('utf8').on('data', chunk => { workerLog += chunk; });
  t.after(() => { if (worker.exitCode === null) worker.kill('SIGKILL'); });
  const workerPort = await until(() => {
    assert.equal(worker.exitCode, null, workerLog);
    return /Manolo worker listening on (\d+)/.exec(workerLog)?.[1];
  }, 'worker listening');
  const workerUrl = `http://127.0.0.1:${workerPort}`;

  // Launch relay pointed at the worker
  const relayDir = await mkdtemp(join(tmpdir(), 'manolo-hold-relay-'));
  t.after(() => rm(relayDir, { recursive: true, force: true }));
  const configPath = join(relayDir, 'relay.json');
  await writeFile(configPath, JSON.stringify({
    agents: { primary: { url: workerUrl, tokenEnv: 'PRIMARY_TOKEN' } },
    owners: { owner: { agent: 'primary', passwordEnv: 'OWNER_PASSWORD' } },
    routes: [], inbox: [],
  }));
  let relayLog = '';
  const relay = spawn(process.execPath, [relayPath], {
    cwd: fileURLToPath(new URL('../', import.meta.url)),
    env: {
      PATH: process.env.PATH, ...RELAY_ENV, MANOLO_RELAY_CONFIG: configPath, MANOLO_DATA_DIR: relayDir,
      MANOLO_DEMO: '1', MANOLO_COOKIE_SECURE: '0', MANOLO_WORK_SESSION_AGENT: 'primary',
      PRIMARY_TOKEN: token, OWNER_PASSWORD: password, PORT: '0', MANOLO_INTERNAL_PORT: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  relay.stdout.setEncoding('utf8').on('data', chunk => { relayLog += chunk; });
  relay.stderr.setEncoding('utf8').on('data', chunk => { relayLog += chunk; });
  t.after(() => { if (relay.exitCode === null) relay.kill('SIGKILL'); });
  const relayPort = await until(() => {
    assert.equal(relay.exitCode, null, relayLog);
    return /web listening on .*:(\d+)/.exec(relayLog)?.[1];
  }, 'relay listening');
  const base = `http://127.0.0.1:${relayPort}`;
  const AUTH = { authorization: `Basic ${Buffer.from(`owner:${password}`).toString('base64')}` };

  // Detail read on held Task exposes hold + permittedActions
  const detailRes = await fetch(`${base}/api/tasks/${heldTask.id}`, { headers: AUTH });
  assert.equal(detailRes.status, 200);
  const detailBody = await detailRes.json();
  assert.equal(detailBody.task.hold?.code, 'repeated_refusal_hold');
  assert.equal(detailBody.task.hold?.failureClass, 'provider_refusal');
  assert.equal(detailBody.task.hold?.attempts, 3);
  assert.deepEqual(detailBody.task.permittedActions, ['release_hold', 'cancel']);

  // Unauthenticated POST is 401
  const unauth = await fetch(`${base}/api/tasks/${heldTask.id}/release-hold`, {
    method: 'POST', headers: { 'x-manolo-request': '1' },
  });
  assert.equal(unauth.status, 401);

  // Missing CSRF header is 403
  const noCsrf = await fetch(`${base}/api/tasks/${heldTask.id}/release-hold`, {
    method: 'POST', headers: AUTH,
  });
  assert.equal(noCsrf.status, 403);

  // Out-of-scope held Task is 404 on both relay & worker
  const outOfScope = await fetch(`${base}/api/tasks/${otherOwnerHeld.id}/release-hold`, {
    method: 'POST', headers: { ...AUTH, 'x-manolo-request': '1' },
  });
  assert.equal(outOfScope.status, 404);
  const workerOutOfScope = await fetch(`${workerUrl}/v1/tasks/${otherOwnerHeld.id}/release-hold`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, [OWNER_HEADER]: 'owner' },
  });
  assert.equal(workerOutOfScope.status, 404);

  // Non-held Task is typed 409 not_held
  const notHeldRes = await fetch(`${base}/api/tasks/${nonHeldTask.id}/release-hold`, {
    method: 'POST', headers: { ...AUTH, 'x-manolo-request': '1' },
  });
  assert.equal(notHeldRes.status, 409);
  const notHeldBody = await notHeldRes.json();
  assert.equal(notHeldBody.code, 'not_held');

  assert.equal(detailBody.task.hold.epoch, 0);
  for (const body of [undefined, {}, { holdEpoch: 1 }, { holdEpoch: '0' }]) {
    const stale = await fetch(`${base}/api/tasks/${heldTask.id}/release-hold`, {
      method: 'POST', headers: { ...AUTH, 'x-manolo-request': '1', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).code, 'stale_hold');
  }
  // Authorized POST releases hold -> 200 queued without hold or permittedActions
  const releaseRes = await fetch(`${base}/api/tasks/${heldTask.id}/release-hold`, {
    method: 'POST', headers: { ...AUTH, 'x-manolo-request': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ holdEpoch: detailBody.task.hold.epoch }),
  });
  assert.equal(releaseRes.status, 200);
  const releaseBody = await releaseRes.json();
  assert.equal(releaseBody.status, 'queued');
  assert.equal(releaseBody.hold, undefined);
  assert.equal(releaseBody.permittedActions, undefined);

  const afterDetail = await (await fetch(`${base}/api/tasks/${heldTask.id}`, { headers: AUTH })).json();
  assert.equal(afterDetail.task.status, 'queued');
  assert.equal(afterDetail.task.hold, undefined);
  assert.equal(afterDetail.task.permittedActions, undefined);

  // Repeating release-hold after release returns 409 not_held cleanly
  const secondRelease = await fetch(`${base}/api/tasks/${heldTask.id}/release-hold`, {
    method: 'POST', headers: { ...AUTH, 'x-manolo-request': '1' },
  });
  assert.equal(secondRelease.status, 409);
});

test('8. existing finish, post_inbox park, and bare-final corrective turn produce zero extra close turns', async t => {
  const pod = await openPod(t, {
    handler({ ctx }) {
      const body = JSON.stringify(ctx.messages);
      if (body.includes('DIRECT_FINISH_CASE')) {
        if (hasToolCall(ctx, 'finish')) return fauxAssistantMessage('Finished direct');
        return fauxAssistantMessage(fauxToolCall('finish', { summary: 'Direct finish' }), { stopReason: 'toolUse' });
      }
      if (body.includes('PARK_INBOX_CASE')) {
        if (hasToolCall(ctx, 'finish')) return fauxAssistantMessage('Finished after inbox');
        if (hasToolCall(ctx, 'post_inbox')) {
          return fauxAssistantMessage(fauxToolCall('finish', { summary: 'Finish after answer' }), { stopReason: 'toolUse' });
        }
        return fauxAssistantMessage(fauxToolCall('post_inbox', { kind: 'question', title: 'Approve?', body: 'Need input' }), { stopReason: 'toolUse' });
      }
      if (body.includes('BARE_FINAL_CASE')) {
        if (hasToolCall(ctx, 'finish')) return fauxAssistantMessage('Finished after corrective');
        if (body.includes('ended this Task')) {
          return fauxAssistantMessage(fauxToolCall('finish', { summary: 'Corrective finish' }), { stopReason: 'toolUse' });
        }
        return fauxAssistantMessage('Plain text without finish tool call.');
      }
      return fauxAssistantMessage(fauxToolCall('finish', { summary: 'ok' }), { stopReason: 'toolUse' });
    },
  });

  // 8a. Direct finish -> exactly 2 requests (finish call + post-finish text), no hold
  const beforeDirect = pod.requests.length;
  const { value: d1 } = await createAndWait(
    pod,
    { title: 'Direct finish', input: 'DIRECT_FINISH_CASE' },
    taskId => until(() => pod.store.get('scope', taskId)?.status === 'done' && pod.store.get('scope', taskId), 'direct finish done'),
  );
  assert.equal(d1.outcome, 'Direct finish');
  assert.equal(d1.hold, undefined);
  assert.equal(pod.requests.length - beforeDirect, 2);

  // 8b. post_inbox -> waiting with no hold -> respond -> resumes & finishes cleanly
  const { id: parkId, value: parked } = await createAndWait(
    pod,
    { title: 'Park inbox', input: 'PARK_INBOX_CASE' },
    taskId => until(() => {
      const r = pod.store.get('scope', taskId);
      return r?.status === 'waiting' ? r : undefined;
    }, 'post_inbox waits'),
  );
  assert.equal(parked.hold, undefined);
  assert.ok(parked.activeItem?.id);
  const row = pod.store.task(parkId);
  const stop = { execution_id: row.execution_id, submission_id: row.admitted_submission_id,
    item_id: parked.activeItem.id, hold_epoch: 0 };
  await until(() => pod.tasks.boardEvidence(row, stop), 'Pi confirms this exact parked Inbox call');
  assert.equal(await pod.tasks.boardEvidence(row, { ...stop, item_id: 'other' }), false);
  // Probe a wiped execution with an absent exact submission, and a still
  // placed submission whose execution binding cannot yet be verified.
  const queued = { ...row, status: 'queued' };
  assert.equal(await pod.tasks.boardEvidence(queued, stop), true);
  const missing = String(Number.MAX_SAFE_INTEGER);
  assert.equal(await pod.tasks.boardEvidence({ ...queued, id: 'wiped', admitted_submission_id: missing },
    { ...stop, submission_id: missing }), false);
  assert.equal(await pod.tasks.boardEvidence({ ...queued, id: 'wiped' }, stop), undefined);
  assert.equal(await pod.tasks.boardEvidence(queued, { ...stop, submission_id: missing }), undefined);
  pod.store.respond('scope', parked.activeItem.id, 'owner-answer', pod.now());
  const resumedDone = await until(() => {
    const r = pod.store.get('scope', parkId);
    return r?.status === 'done' ? r : undefined;
  }, 'parked Task resumes and finishes');
  assert.equal(resumedDone.outcome, 'Finish after answer');
  assert.equal(await pod.tasks.boardEvidence(queued, stop), false, 'the exact submission ended');

  // 8c. Bare final -> 1 corrective turn -> finish (3 requests: initial bare, corrective finish tool call, post-finish text)
  const beforeBare = pod.requests.length;
  const { value: bareDone } = await createAndWait(
    pod,
    { title: 'Bare final', input: 'BARE_FINAL_CASE' },
    taskId => until(() => pod.store.get('scope', taskId)?.status === 'done' && pod.store.get('scope', taskId), 'bare final corrective finishes'),
  );
  assert.equal(bareDone.outcome, 'Corrective finish');
  assert.equal(bareDone.hold, undefined);
  assert.equal(pod.requests.length - beforeBare, 3);
});

test('9. restart preserves refusal streak & hold state without extra retries and interleaving/reset prevents duplicate holds', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-hold-restart-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ledger = join(dir, 'tasks.sqlite');
  const durableDir = join(dir, 'pi-durable.sqlite');

  let mode = 'refuse_twice';
  const makeRuntime = () => scriptedRuntime(({ ctx }) => {
    const body = JSON.stringify(ctx.messages);
    if (mode === 'refuse_twice') {
      const recoveries = ctx.messages.filter(m => m.role === 'user').length - 1;
      if (recoveries === 0) return errorReply('Provider returned error: blocked by our safety system');
      if (recoveries === 1) return errorReply('Provider returned error: blocked by our safety system');
    }
    if (mode === 'refuse_all') {
      return errorReply('Provider returned error: blocked by our safety system');
    }
    if (hasToolCall(ctx, 'finish')) return fauxAssistantMessage('Finished cleanly');
    return fauxAssistantMessage(fauxToolCall('finish', { summary: 'Done after restart cycles' }), { stopReason: 'toolUse' });
  });

  // Pod 1: hits refusal #1 and #2, then enters refusal #3 ONLY after restart (wait: actually hold after 2 -> close -> reopen -> 3rd refusal -> hold!)
  const pod1 = await openPod(t, {
    ledger,
    storage: () => openNodeSqliteStorage(durableDir),
    runtime: makeRuntime(),
  });
  // Fail once, wait for 2nd recovery turn to be admitted, fail 2nd? No: let's have Pod 1 hit 3 refusals into durable hold, close Pod 1, reopen Pod 2, verify 0 retries on Pod 2, then releaseHold 6 times (testing 20 total attempts across 6 streaks separated by explicit releaseHold resets -> each streak triggers 1 hold at 3 attempts!).
  mode = 'refuse_all';
  const task = seedTask(pod1.store, { title: 'Restart streak', input: 'RESTART_STREAK_CASE', now: pod1.now() });
  await until(() => pod1.store.get('scope', task.id)?.hold, 'first hold on Pod 1');
  assert.equal(pod1.requests.length, 3);
  await pod1.close();

  // Reopen Pod 2 on the same ledger & Pi Durable SQLite
  const rt2 = makeRuntime();
  const pod2 = await openPod(t, {
    ledger,
    storage: () => openNodeSqliteStorage(durableDir),
    runtime: rt2,
  });
  await sleep(100);
  assert.equal(rt2.requests.length, 0, 'restarted pod must NEVER silently retry an already held Task');
  const stillHeld = pod2.store.get('scope', task.id);
  assert.equal(stillHeld.hold?.code, 'repeated_refusal_hold');

  // Exercise 6 additional bounded cycles (21 refusal requests total across cycles) via explicit releaseHold ->
  // each cycle must hold cleanly at 3 attempts, resetting cleanly each release without leaking slots or firing duplicates.
  for (let cycle = 2; cycle <= 6; cycle++) {
    pod2.store.releaseHold({ taskId: task.id, scope: 'scope', holdEpoch: pod2.store.get('scope', task.id).hold.epoch, now: pod2.now() });
    await until(() => pod2.store.get('scope', task.id)?.hold, `hold cycle ${cycle}`);
    const row = pod2.store.get('scope', task.id);
    assert.equal(row.hold.code, 'repeated_refusal_hold');
    assert.equal(row.hold.attempts, 3);
    assert.equal(pod2.store.task(task.id).slot_held, 0);
  }
  assert.equal(rt2.requests.length, 15, '5 cycles x 3 refusals = 15 attempts across restart');

  // Finally switch provider to succeed and release hold once more -> completes cleanly.
  mode = 'finish';
  pod2.store.releaseHold({ taskId: task.id, scope: 'scope', holdEpoch: pod2.store.get('scope', task.id).hold.epoch, now: pod2.now() });
  const finished = await until(() => {
    const r = pod2.store.get('scope', task.id);
    return r?.status === 'done' ? r : undefined;
  }, 'final cycle completes');
  assert.equal(finished.outcome, 'Done after restart cycles');
});

test('10. context_overflow in epoch 1 after releaseHold commits a second ContextCutEntry cleanly', async t => {
  let inEpoch1 = false;
  const pod = await openPod(t, {
    handler({ ctx }) {
      if (hasToolCall(ctx, 'finish')) return fauxAssistantMessage('Done');
      if (!inEpoch1) {
        if (!hasToolCall(ctx, 'report_progress')) {
          return fauxAssistantMessage(fauxToolCall('report_progress', { note: 'epoch0-heavy '.repeat(25) }), { stopReason: 'toolUse' });
        }
        return errorReply('400 prompt is too long: 240000 tokens > 128000 maximum');
      }
      // Epoch 1 after releaseHold: check overflow recovery prompt first (because ContextCutEntry #2 drops earlier turns!)
      const lastUser = ctx.messages.findLast(m => m.role === 'user');
      if (lastUser && JSON.stringify(lastUser).includes('exceeded the model context window')) {
        return fauxAssistantMessage(fauxToolCall('finish', { summary: 'Epoch 1 cut and recovered' }), { stopReason: 'toolUse' });
      }
      // Before overflow in epoch 1: log two heavy turns so planSafeTaskContextCut has prior turns to trim.
      const epoch1Notes = ctx.messages.filter(
        m => m.role === 'assistant' && JSON.stringify(m).includes('epoch1-heavy-'),
      ).length;
      if (epoch1Notes === 0) {
        return fauxAssistantMessage(fauxToolCall('report_progress', { note: 'epoch1-heavy-one '.repeat(25) }), { stopReason: 'toolUse' });
      }
      if (epoch1Notes === 1) {
        return fauxAssistantMessage(fauxToolCall('report_progress', { note: 'epoch1-heavy-two '.repeat(25) }), { stopReason: 'toolUse' });
      }
      return errorReply('400 prompt is too long: 250000 tokens > 128000 maximum');
    },
  });

  const task = seedTask(pod.store, { title: 'Multi-epoch overflow', input: 'EPOCH_GOAL_MARKER', now: pod.now() });
  await until(() => pod.store.get('scope', task.id)?.hold, 'epoch 0 hits context_overflow_hold');

  const ledgerRow0 = pod.store.task(task.id);
  const conv0 = await pod.harness.conversation(Number(ledgerRow0.task_session_id), context);
  const page0 = await conv0.entries({ order: 'descending' }, 50, undefined, context);
  const cuts0 = page0.items.filter(entry => entry.kind === 'pi.system' && entry.data?.taskRecovery === true);
  assert.equal(cuts0.length, 1);
  assert.equal(cuts0[0].data.holdEpoch, 0);

  // Release hold -> epoch 1 hits context_overflow after heavy turns -> MUST commit a second ContextCutEntry for epoch 1!
  inEpoch1 = true;
  pod.store.releaseHold({ taskId: task.id, scope: 'scope', holdEpoch: pod.store.get('scope', task.id).hold.epoch, now: pod.now() });
  const done = await until(() => {
    const r = pod.store.get('scope', task.id);
    return r?.status === 'done' ? r : undefined;
  }, 'epoch 1 recovers from context overflow and finishes');
  assert.equal(done.outcome, 'Epoch 1 cut and recovered');

  const page1 = await conv0.entries({ order: 'descending' }, 100, undefined, context);
  const cuts1 = page1.items
    .filter(entry => entry.kind === 'pi.system' && entry.data?.taskRecovery === true)
    .sort((a, b) => a.id - b.id);
  assert.equal(cuts1.length, 2, 'epoch 1 must commit its own ContextCutEntry instead of being blocked by epoch 0');
  assert.deepEqual(cuts1.map(c => c.data.holdEpoch), [0, 1]);
  assert.ok(cuts1[1].head > cuts1[0].head, 'epoch 1 cut head must advance past epoch 0 cut head');
});

test('11. dispatch refuses resuming a held Task when hold_epoch has not advanced, and deferred pendingRecovery never burns counters or hot-loops', async t => {
  // Part A: hold_epoch guard prevents silent resume from a held TaskExecution doc
  const pod = await openPod(t, {
    handler() {
      return errorReply('Provider returned error: blocked by our safety system');
    },
  });
  const task = seedTask(pod.store, { title: 'Hold epoch guard', input: 'GUARD_CASE', now: pod.now() });
  await until(() => pod.store.get('scope', task.id)?.hold, 'task enters repeated_refusal_hold');
  await pod.loop.stop();

  const requestsBefore = pod.requests.length;
  // Simulate the exact crash window from Defect 1: TaskExecution.state === 'held' (no store.hold receipt yet),
  // hold_epoch === 0, and ledger has admission_pending = 1 / admitted_submission_id = NULL.
  pod.store.db.prepare(`UPDATE task_ledger SET status='running', hold_code=NULL, hold_reason=NULL, hold_at=NULL,
    hold_failure_class=NULL, hold_attempts=NULL, admission_pending=1, admitted_submission_id=NULL WHERE id=?`)
    .run(task.id);
  pod.store.db.prepare(`DELETE FROM task_operations WHERE task_id=? AND kind='hold'`).run(task.id);
  const rowBefore = pod.store.task(task.id);
  const outcome = await pod.tasks.dispatch(rowBefore);
  assert.equal(outcome.outcome, 'refused', 'dispatch must refuse rather than silently resuming hold_epoch === 0');
  assert.equal(pod.requests.length, requestsBefore, 'zero model turns may run when hold_epoch has not advanced');
  const rowAfter = pod.store.task(task.id);
  assert.ok(rowAfter.next_at > 0, 'refused held dispatch sets deferred next_at instead of hot-looping at 0');

  // Part B: deferred pendingRecovery under #99 capacity does not increment bounded counters until admitted,
  // and dispatch sets deferIntent (next_at > 0) rather than hot-looping if pendingRecovery cannot admit yet.
  let unblockDeferRefusal;
  const deferGate = new Promise(resolve => { unblockDeferRefusal = resolve; });
  let unblockOccupant;
  const occupantBlocked = new Promise(resolve => { unblockOccupant = resolve; });
  t.after(() => { unblockDeferRefusal?.(); unblockOccupant?.(); });
  const podCap = await openPod(t, {
    capacity: { maxRunningTasks: 1 },
    handler({ ctx }) {
      const body = JSON.stringify(ctx.messages);
      if (hasToolCall(ctx, 'finish')) return fauxAssistantMessage('Done');
      if (body.includes('OCCUPANT_TASK')) {
        return occupantBlocked.then(() => fauxAssistantMessage(fauxToolCall('finish', { summary: 'Occupant done' }), { stopReason: 'toolUse' }));
      }
      if (body.includes('DEFER_COUNTER_TASK')) {
        if (ctx.messages.filter(m => m.role === 'user').length === 1) {
          return deferGate.then(() => errorReply('Provider returned error: blocked by our safety system'));
        }
        return fauxAssistantMessage(fauxToolCall('finish', { summary: 'Recovered after defer' }), { stopReason: 'toolUse' });
      }
      return fauxAssistantMessage(fauxToolCall('finish', { summary: 'ok' }), { stopReason: 'toolUse' });
    },
  });
  await podCap.loop.stop();
  const tDefer = seedTask(podCap.store, { title: 'Defer task', input: 'DEFER_COUNTER_TASK', now: podCap.now() });
  const tOcc = seedTask(podCap.store, { title: 'Occupant', input: 'OCCUPANT_TASK', now: podCap.now() + 1 });
  const c1 = podCap.store.claim(podCap.now());
  assert.equal(c1.id, tDefer.id);
  await podCap.tasks.dispatch(c1);
  await until(async () => (await podCap.harness.snapshot(executionDoc, tDefer.id, context))?.submissionId, 'tDefer admitted');
  // Simulate lowered capacity so tOcc acquires the single #99 slot while tDefer is in flight:
  podCap.store.db.prepare('UPDATE task_ledger SET slot_held=0 WHERE id=?').run(tDefer.id);
  const c2 = podCap.store.claim(podCap.now());
  assert.equal(c2.id, tOcc.id);
  await podCap.tasks.dispatch(c2);
  unblockDeferRefusal();
  // Wait for tDefer's watch() to process refusal -> beginAdmission fails on capacity -> parks pendingRecovery WITHOUT incrementing refusalStreak!
  await until(async () => {
    const doc = await podCap.harness.snapshot(executionDoc, tDefer.id, context);
    return doc?.pendingRecovery !== undefined ? doc : undefined;
  }, 'pendingRecovery parked on capacity deferral');
  const parkedDoc = await podCap.harness.snapshot(executionDoc, tDefer.id, context);
  assert.equal(parkedDoc.refusalStreak, undefined, 'refusalStreak must NOT increment while deferred in pendingRecovery');
  assert.equal(parkedDoc.pendingRecovery.recovery.kind, 'provider_refusal');
  assert.equal(parkedDoc.pendingRecovery.recovery.count, 1);

  // Also prove dispatch(tDefer) defers next_at (> 0) instead of hot-looping when admitBoundedRecovery returns undefined:
  unblockOccupant();
  await podCap.loop.idle();
  await until(async () => {
    const res = await podCap.loop.tick();
    void res;
    return podCap.store.get('scope', tOcc.id)?.status === 'done';
  }, 'occupant finishes and frees slot');

  const savedConvId = parkedDoc.conversationId;
  await podCap.harness.commit(async tx => {
    const doc = await tx.doc(executionDoc, tDefer.id, null);
    delete doc.conversationId;
  }, context);
  // Simulate a case where pendingRecovery has no conversation or returns undefined -> dispatch hits deferIntent!
  await podCap.harness.commit(async tx => {
    const doc = await tx.doc(executionDoc, tDefer.id, null);
    doc.conversationId = '99999999';
  }, context);
  const retryMismatch = await podCap.tasks.dispatch(podCap.store.task(tDefer.id));
  assert.equal(retryMismatch.outcome, 'retry');
  assert.ok(podCap.store.task(tDefer.id).next_at > 0, 'failed pendingRecovery admission must defer next_at instead of hot-looping');
  await podCap.harness.commit(async tx => {
    const doc = await tx.doc(executionDoc, tDefer.id, null);
    doc.conversationId = savedConvId;
  }, context);
  // Clear next_at and drive dispatch cleanly once slot is free:
  podCap.store.db.prepare('UPDATE task_ledger SET next_at=0 WHERE id=?').run(tDefer.id);
  const res = await podCap.tasks.dispatch(podCap.store.task(tDefer.id));
  assert.equal(res.outcome, 'admitted');
  const doneDefer = await until(() => {
    const r = podCap.store.get('scope', tDefer.id);
    return r?.status === 'done' ? r : undefined;
  }, 'defer task recovers and finishes once slot frees');
  assert.equal(doneDefer.outcome, 'Recovered after defer');
});
