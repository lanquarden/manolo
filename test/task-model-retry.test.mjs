import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { createWorkerModels } from '../src/worker-runtime.mjs';
import { installTasks } from '../src/task-tools.mjs';
import { openTaskStore } from '../src/task-store.mjs';
import { createTaskLoop } from '../src/task-loop.mjs';
import { sealBlueprintSnapshot } from '../src/work-blueprints.mjs';

const durable = name => import(pathToFileURL(join(import.meta.dirname, `../node_modules/@earendil-works/pi-durable/dist/${name}`)));
const { BACKGROUND_CONTEXT: context } = await import(pathToFileURL(join(import.meta.dirname, '../node_modules/@earendil-works/chord/dist/context/index.js')));
const { Harness, createRegistry, defineExtension, defineTool } = await durable('index.js');
const { MemoryStorage } = await durable('storage/memory.js');
const { openNodeSqliteStorage } = await durable('storage/sqlite/node.js');

// A dropped model stream inside a durable Task, driven through the pod's real Task tools and a real Pi harness. The
// failure is the one this deployment observed - the model proxy's upstream closing the stream before a chunk carried
// `finish_reason` - and the fixture reproduces it with the provider's exact text, so no case here induces a real provider
// fault or reads a private transcript.
//
// What a case asserts is the shape of the retry, not a sleep: the attempt each provider request belongs to, the deadline
// Pi persisted for the next one, the ledger's outcome, and that one submission carried all of it. Pi's backoff doubles
// from `baseDelayMs`, so a deadline is checked against that bound rather than against wall time.

const STREAM_INTERRUPTED = 'upstream stream closed before any chunk carried finish_reason';
const RETRYABLE = `stream ended before a terminal response event: ${STREAM_INTERRUPTED}`;
const TASK_TOOLS = ['report_progress', 'post_inbox', 'finish'];

const until = async (check, label) => {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(5);
  }
  assert.fail(`Timed out: ${label}`);
};
const terminal = (store, id) => until(() => {
  const task = store.get('scope', id);
  return ['done', 'failed', 'cancelled'].includes(task?.status) && task;
}, `terminal Task ${id}`);

const blueprint = tools => sealBlueprintSnapshot({
  id: 'general', role: 'task', description: 'probe', instructions: 'Probe the retry.', tools, files: [],
});

// The fixture provider one pod runs on, and the requests it was actually asked for: the attempt budget, counted where the
// model is called. A case that restarts the worker shares one of these, because a real provider does not care that its
// client restarted - its own answers are the only thing that changes.
async function fixtureRuntime() {
  const cfg = { mode: 'fixture', agentId: 'agent', relay: 'http://in-process.invalid' };
  const { models, model } = await createWorkerModels(cfg, {});
  const requests = [];
  const fixture = models.getProvider('manolo-fixture');
  const streamSimple = fixture.streamSimple;
  models.setProvider({ ...fixture, streamSimple: (...args) => { requests.push(Date.now()); return streamSimple(...args); } });
  return { cfg, models, model, requests };
}

// One pod: a real ledger, the pod's Task module, a real harness over the fixture models, and the scheduler the worker runs.
// A case that restarts the worker passes `ledger` to keep the row and calls `close()` for the death itself.
async function openPod(t, { runtime, extensions = [], retry, clock, ledger = ':memory:', storage = () => new MemoryStorage() } = {}) {
  // A clock the caller holds still observes a backoff without waiting for it; without one the pod runs on real time, which
  // is what lets Pi's own sleeping task wake the retry.
  const now = clock ? () => clock.now : () => Date.now();
  const { cfg, models, model, requests } = runtime ?? await fixtureRuntime();
  const registry = createRegistry();
  for (const extension of extensions) registry.install(extension);
  const store = openTaskStore(new DatabaseSync(ledger));
  const tasks = installTasks(registry, {
    store, cfg, model, models, profiles: new Map(), redact: text => text, now,
    scopeOfTurn: () => ({ owner: 'owner', scope: 'scope' }), scopeOfOwner: owner => ({ owner, scope: 'scope' }),
  });
  const harness = await Harness.open(await storage(), {
    models, registry, now,
    settings: () => ({
      extensions, followUpMode: 'one-at-a-time', afterFailedRun: 'continue',
      // Long enough that a case can observe the retry Pi persisted, short enough to finish the suite.
      retry: retry ?? { enabled: true, maxRetries: 3, baseDelayMs: 200, maxAgentDelayMs: 2_000 },
    }),
  }, context);
  tasks.attach(harness);
  const loop = createTaskLoop({ store, tasks, now, intervalMs: 0 });
  harness.resume();
  let live = true;
  const close = async () => {
    if (!live) return;
    live = false;
    await harness.close(context);
    store.db.close();
  };
  t.after(close);
  return { store, tasks, harness, loop, now, requests, close };
}

async function startTask(pod, { title, input, tools = TASK_TOOLS }) {
  const snapshot = blueprint(tools);
  const assignment = pod.store.create({
    owner: 'owner', agent: 'agent', scope: 'scope', originTurnId: 'turn', title, input,
    blueprint: { id: snapshot.id, revision: snapshot.revision }, blueprintSnapshot: snapshot, finishRequired: true,
  });
  const claimed = pod.store.claim(pod.now());
  assert.equal(claimed.id, assignment.id);
  const dispatched = await pod.tasks.dispatch(claimed);
  return { id: assignment.id, outcome: dispatched.outcome, executionId: claimed.execution_id };
}

// The live view the Task route serves: the retry Pi persisted, classified and bounded by the pod.
const liveOf = (pod, id) => pod.tasks.transcript(id, { showLive: true }).then(live => live?.live);
const untilRetry = (pod, id) => until(async () => (await liveOf(pod, id))?.retry, 'the retry Pi persisted');

test('a dropped model stream is retried inside one submission, with an increasing bounded backoff', async t => {
  const pod = await openPod(t, { retry: { enabled: true, maxRetries: 3, baseDelayMs: 400, maxAgentDelayMs: 2_000 } });
  // The first request calls a tool, the second and third generations fail, and the next two answer: two retries of one
  // generation, in the submission that already holds the tool result.
  const { id, outcome, executionId } = await startTask(pod, {
    title: 'interrupted twice',
    input: `fixture-tool:{"name":"report_progress","args":{"note":"working"}}\nfixture:error:2,3|${STREAM_INTERRUPTED}`,
  });
  assert.equal(outcome, 'admitted');

  const deadlines = [];
  let last = 0;
  await until(async () => {
    const live = await liveOf(pod, id);
    if (live?.retry && live.retry.at !== last) {
      last = live.retry.at;
      deadlines.push({ attempt: live.retry.attempt, wait: live.retry.at - pod.now() });
      assert.equal(live.retry.kind, 'transient');
      assert.equal(live.retry.error, RETRYABLE);
    }
    return deadlines.length === 2;
  }, 'two persisted retries');

  // Pi numbers the attempts of one generation from 1 and doubles the base delay per attempt, so the two failures are
  // attempts 1 and 2 of the same generation and the second wait is the first's double, bounded by the cap.
  assert.deepEqual(deadlines.map(entry => entry.attempt), [1, 2], 'the attempt the generation failed in');
  assert.ok(deadlines[0].wait > 0 && deadlines[0].wait <= 400, `first backoff ${deadlines[0].wait}ms`);
  assert.ok(deadlines[1].wait > deadlines[0].wait && deadlines[1].wait <= 800, `second backoff ${deadlines[1].wait}ms`);

  const finished = await terminal(pod.store, id);
  assert.deepEqual([finished.status, finished.outcome], ['done', 'Fixture tool succeeded']);
  // One submission throughout: the retries are generations of the admitted child, not second dispatches and not new
  // conversations. Two failed generations, the finish call and its answer.
  const execution = await pod.harness.snapshot(executionDoc, id, context);
  assert.equal(execution.executionId, executionId);
  assert.equal(pod.requests.length, 5, 'the tool round, two failed generations, the finish call and its answer');
  assert.equal(String((await pod.store.meta(id)).submissionId), String(execution.submissionId));
});

test('the attempt budget is bounded: an always-failing stream settles the Task as a model error with the reason', async t => {
  const pod = await openPod(t);
  const { id } = await startTask(pod, { title: 'never answers', input: `fixture:error:all|${STREAM_INTERRUPTED}` });
  const failed = await terminal(pod.store, id);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.failure, `Model request failed: ${RETRYABLE}`);
  // One request and three retries: the budget is Pi's `maxRetries`, counted in generations, not multiplied by a second
  // dispatcher or by an inner library retry, and each wait is twice the one before it (200ms, 400ms, 800ms).
  assert.equal(pod.requests.length, 4);
  const gaps = pod.requests.slice(1).map((at, index) => at - pod.requests[index]);
  assert.ok(gaps[0] >= 150 && gaps[0] < 800, `first backoff ${gaps[0]}ms`);
  assert.ok(gaps[1] >= 350 && gaps[1] < 1_400, `second backoff ${gaps[1]}ms`);
  assert.ok(gaps[2] >= 750 && gaps[2] < 2_400, `third backoff ${gaps[2]}ms`);
});

test('a partial tool call in the failed generation is never dispatched: the earlier side effect stays exactly once', async t => {
  const calls = [];
  const recordOnce = defineExtension({
    name: 'record-once',
    tools: [defineTool({
      name: 'record_once', callers: ['model'], replay: 'unsafe', description: 'Record one side effect',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => { calls.push(Date.now()); return { output: [{ type: 'text', text: 'Recorded' }] }; },
    })],
  });
  const pod = await openPod(t, { extensions: [recordOnce] });
  const { id } = await startTask(pod, {
    title: 'side effect once',
    tools: ['record_once', ...TASK_TOOLS],
    // The first generation runs the tool; the second is interrupted while streaming the *same* call again; the third
    // finishes from the committed result.
    input: `fixture-tool:{"name":"record_once","args":{}}\nfixture:error:2|${STREAM_INTERRUPTED}|{"name":"record_once","args":{}}`,
  });
  const finished = await terminal(pod.store, id);
  assert.deepEqual([finished.status, finished.outcome], ['done', 'Fixture tool succeeded']);
  assert.equal(calls.length, 1, 'the partial call of the failed generation never ran');
});

test('a throttle is retried, while an exhausted quota and a permanent failure are not', async t => {
  const cases = [
    // An ordinary 429 is load, not an exhausted allowance: Pi's own backoff already waits longer than the short
    // Retry-After such a throttle asks for, which is why it is retried and the others are not.
    { message: '429 Too Many Requests: rate limit exceeded, retry after 1s', requests: 3, status: 'done', retried: true },
    { message: '429: {"error":{"code":"insufficient_quota","message":"You exceeded your current quota"}}', requests: 1, status: 'failed' },
    { message: '401 Unauthorized: invalid api key provided', requests: 1, status: 'failed' },
    { message: 'the provider said something nobody has seen before', requests: 1, status: 'failed' },
  ];
  for (const sample of cases) {
    const pod = await openPod(t);
    const { id } = await startTask(pod, { title: 'classification', input: `fixture:finish\nfixture:error:1|${sample.message}` });
    // The retrying state names the failure, so an exhausted quota is never presented as a transient retry.
    if (sample.retried) {
      const retrying = await untilRetry(pod, id);
      assert.equal(retrying.kind, 'transient');
      // A throttle pi-ai already recognizes keeps the provider's own words: nothing is annotated on top of them.
      assert.equal(retrying.error, sample.message);
    }
    const settled = await terminal(pod.store, id);
    assert.equal(settled.status, sample.status, sample.message);
    assert.equal(pod.requests.length, sample.requests, sample.message);
  }
});

test('a gateway wrapper does not buy a retry for a failure that cannot change, and a malformed one still earns it', async t => {
  // The gateway's own frame - `Provider returned error: ...` - matches pi-ai's transient list, so without the terminal
  // marker the whole budget would be spent on answers that cannot differ. Each case is terminal for a different reason;
  // the third is the same kind of wrapper around the one sentence only this module recognizes, where the retry is right.
  const cases = [
    { message: 'Provider returned error: insufficient permissions for this model', kind: 'auth', requests: 1 },
    { message: 'Provider returned error: blocked by our safety system', kind: 'provider_refusal', requests: 1 },
    { message: `malformed upstream response: ${STREAM_INTERRUPTED}`, kind: 'transient', requests: 4 },
  ];
  for (const sample of cases) {
    const pod = await openPod(t, { retry: { enabled: true, maxRetries: 3, baseDelayMs: 8, maxAgentDelayMs: 40 } });
    const { id } = await startTask(pod, { title: 'gateway wrapper', input: `fixture:error:all|${sample.message}` });
    const settled = await terminal(pod.store, id);
    assert.deepEqual([settled.status, settled.failureCode, pod.requests.length],
      ['failed', sample.kind, sample.requests], sample.message);
    // The terminal kinds say so in the sentence a reader sees, after the provider's own words rather than instead of them.
    if (sample.kind !== 'transient') {
      assert.match(settled.failure, /not retried/u, sample.message);
      assert.ok(settled.failure.includes(sample.message.slice('Provider returned error: '.length)), sample.message);
    }
  }
});

test('a cancellation during the backoff stops the Task and is never undone by the retry', async t => {
  const pod = await openPod(t, { retry: { enabled: true, maxRetries: 3, baseDelayMs: 3_000, maxAgentDelayMs: 10_000 } });
  const { id } = await startTask(pod, { title: 'cancelled while retrying', input: `fixture:error:all|${STREAM_INTERRUPTED}` });
  const retrying = await untilRetry(pod, id);
  assert.equal(retrying.attempt, 1);

  const cancelled = pod.store.cancel('scope', id);
  assert.equal(cancelled.task.status, 'cancelled');
  const owed = pod.store.dueAbort(pod.now());
  assert.equal(owed.length, 1);
  assert.deepEqual(await pod.tasks.abort(owed[0]), { outcome: 'discharged', reason: 'aborted' });

  // The abort settles the run the retry was sleeping in: no further generation is requested, and the Task stays cancelled
  // however long the backoff had left.
  await sleep(150);
  assert.equal(pod.requests.length, 1);
  assert.equal(pod.store.get('scope', id).status, 'cancelled');
});

test('a restart during the backoff continues the retry from Pi instead of replaying the Task', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-model-retry-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const clock = { now: Date.now() };
  const ledger = join(dir, 'tasks.sqlite');
  const openStorage = () => openNodeSqliteStorage(join(dir, 'pi.sqlite'));
  const runtime = await fixtureRuntime();
  const first = await openPod(t, { runtime, clock, ledger, storage: openStorage, retry: { enabled: true, maxRetries: 3, baseDelayMs: 1_500, maxAgentDelayMs: 10_000 } });
  const { id, executionId } = await startTask(first, {
    title: 'restarted while retrying',
    input: `fixture-tool:{"name":"report_progress","args":{"note":"working"}}\nfixture:error:2|${STREAM_INTERRUPTED}`,
  });
  const retrying = await untilRetry(first, id);
  assert.equal(retrying.attempt, 1, 'the attempt of this generation that failed');
  const submissionId = (await first.harness.snapshot(executionDoc, id, context)).submissionId;

  // The worker dies with the retry checkpointed. A replacement opens the same ledger and the same Pi storage, on a clock
  // past both the retry's deadline and the claim lease, and runs the scheduler's own recovery order.
  await first.close();
  clock.now += 130_000;
  const second = await openPod(t, { runtime, clock, ledger, storage: openStorage });
  await second.loop.repairNotices();
  await second.loop.start();
  await second.loop.idle();

  const finished = await terminal(second.store, id);
  assert.deepEqual([finished.status, finished.outcome], ['done', 'Fixture tool succeeded']);
  const execution = await second.harness.snapshot(executionDoc, id, context);
  assert.equal(execution.executionId, executionId);
  assert.equal(execution.submissionId, submissionId, 'the replacement continued the retry, it did not dispatch again');
  assert.equal(finished.progress[0].note, 'working', 'the tool result of the interrupted submission is still in the Task');
  // The resumed generation is the retry, not another submission: the tool round happened once, before the interruption, and
  // the replacement cost exactly two requests - the resumed generation and the answer its finish call led to.
  assert.equal(runtime.requests.length, 4);
});

// The pod's own execution document, which names the submission a Task execution is running under.
const executionDoc = (await durable('index.js')).defineDocFamily({
  kind: 'manolo.task-execution', scope: 'session', version: 1, family: true, initial: () => ({}), checkpointWhen: () => true,
});
