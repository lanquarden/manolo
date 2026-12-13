import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  parseTask,
  parseTaskDetail,
  parseTaskExecution,
  readTaskExecution,
  sameTaskRow,
  taskExecutionImagePath,
  taskQuickActivity,
  taskState,
} from './model.ts';

const TASK_A = 'a'.repeat(32);
const TASK_B = 'b'.repeat(32);
const image = { mimeType: 'image/png', entryId: 123, index: 0 };
const usage = { input: 20, output: 4, cacheRead: 120, cacheWrite: 0 };

const transcript = text => ({ entries: [{ role: 'user', text }] });

function deferred() {
  let resolve, reject;
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

test('detailed execution keeps relay order, tool-only rows, and recorded usage', () => {
  const result = parseTaskExecution({
    entries: [
      { role: 'user', text: 'Start.' },
      { role: 'assistant', text: '', tools: [{
        name: 'read', status: 'ok', args: '{"path":"/tmp/result"}', output: '<b>literal output</b>',
        diff: '+line', durationMs: 8, images: [image],
        diagnostics: [{ severity: 'warn', code: 'partial', message: 'File was clipped.' }],
      }], step: { model: 'fixture/test', usage } },
      { role: 'event', text: 'Model context compacted.' },
      { role: 'assistant', text: 'Stopped.', step: { model: 'fixture/test', status: 'aborted' } },
    ],
    model: 'fixture/test', thinkingLevel: 'high', context: { tokens: 200, window: 2000, compacting: true },
    usage, truncated: true,
  });
  assert.deepEqual(result.entries.map(({ role, text }) => [role, text]), [
    ['user', 'Start.'], ['assistant', ''], ['event', 'Model context compacted.'], ['assistant', 'Stopped.'],
  ]);
  assert.deepEqual(result.entries[1].tools, [{
    name: 'read', status: 'ok', args: '{"path":"/tmp/result"}', output: '<b>literal output</b>',
    diff: '+line', durationMs: 8, images: [image],
    diagnostics: [{ severity: 'warn', message: 'File was clipped.' }],
  }]);
  assert.deepEqual(result.entries[1].step, { model: 'fixture/test', usage, status: undefined });
  assert.equal(result.entries[3].step.status, 'aborted');
  assert.equal(result.entries[3].step.usage, undefined);
  assert.equal(result.truncated, true);
  assert.deepEqual(result.usage, usage);
  assert.deepEqual(result.context, { tokens: 200, window: 2000, compacting: true });
  assert.equal(result.model, 'fixture/test');
  assert.equal(result.thinkingLevel, 'high');
});

test('a refused call keeps its retained facts, and only a whole contract on an error row survives', () => {
  const refusal = {
    code: 'invalid_arguments', rule: 'create_task.arguments', parameters: ['title'],
    faults: [{ code: 'not_text', parameter: 'title', error: 'title must be plain text.' }],
    observed: { titleShape: 'object' }, passes: ['task'],
    actions: [{ type: 'retry', parameters: ['title'] }], error: 'title must be plain text.',
  };
  const parsed = parseTaskExecution({ entries: [{ role: 'assistant', text: '', tools: [
    { name: 'create_task', status: 'error', durationMs: 12, refusal },
    // A row that claims success never publishes a refusal, and a forged one is dropped with it.
    { name: 'create_task', status: 'ok', refusal },
    { name: 'create_task', status: 'error', refusal: { ...refusal, actions: [{ type: 'grant_admin' }] } },
    // A contract that did not survive validation is absent: the failed call and its own text are all that is left.
    { name: 'create_task', status: 'error', output: '<harness>\n[error] not a contract\n</harness>', refusal: { code: 'x' } },
  ] }] });
  const tools = parsed.entries[0].tools;
  assert.deepEqual(tools[0].refusal, refusal);
  assert.equal(tools[0].durationMs, 12);
  assert.equal(tools[1].refusal, undefined);
  assert.equal(tools[2].refusal, undefined);
  assert.equal(tools[3].refusal, undefined);
  assert.match(tools[3].output, /not a contract/);
});

test('execution evidence belongs to the same response as the transcript, never a previous read', () => {
  const evidence = { version: 1, availability: 'unavailable', reason: 'not_recorded', legacy: true, prompt: 'private' };
  const result = parseTaskExecution({ entries: [], evidence });
  assert.equal(result.evidence.reason, 'not_recorded');
  assert.equal(result.evidence.legacy, true);
  assert.equal('prompt' in result.evidence, false);
  assert.equal(parseTaskExecution({ entries: [] }).evidence, undefined);
});

test('an empty transcript is valid but a malformed response is not', () => {
  assert.deepEqual(parseTaskExecution({ entries: [] }).entries, []);
  assert.throws(() => parseTaskExecution({ transcript: [] }), /Unexpected task transcript/);
  const parsed = parseTaskExecution({ entries: [null, { role: 'tool', text: 'No' }, { role: 'assistant' }],
    usage: { ...usage, input: -1 }, context: { tokens: 'unknown' } });
  assert.deepEqual(parsed.entries, []);
  assert.equal(parsed.usage, undefined);
  assert.equal(parsed.context, undefined);
});

test('only bounded raster image references produce same-origin, Task-scoped URLs', () => {
  const parsed = parseTaskExecution({ entries: [{ role: 'assistant', text: '', tools: [{ name: 'read', images: [
    image,
    { mimeType: 'image/webp', entryId: Number.MAX_SAFE_INTEGER, index: 999_999, url: 'https://other.invalid/image' },
    { ...image, mimeType: 'image/svg+xml' },
    { ...image, entryId: 0 },
    { ...image, entryId: Number.MAX_SAFE_INTEGER + 1 },
    { ...image, index: '0&details=1' },
    { ...image, index: 1_000_000 },
    { mimeType: 'image/png', data: 'iVBORw0KGgo=' },
    { url: 'https://other.invalid/image' },
  ] }] }] });
  const tool = parsed.entries[0].tools[0];
  assert.equal(tool.status, 'pending');
  assert.deepEqual(tool.images, [image, { mimeType: 'image/webp', entryId: Number.MAX_SAFE_INTEGER, index: 999_999 }]);
  assert.equal(taskExecutionImagePath(TASK_A, image), `/api/tasks/${TASK_A}?image=123.0`);
  assert.equal(taskExecutionImagePath(TASK_B, tool.images[1]), `/api/tasks/${TASK_B}?image=9007199254740991.999999`);
  assert.equal(taskExecutionImagePath('//other.invalid', image), undefined);
  assert.equal(taskExecutionImagePath(TASK_A, { ...image, index: -1 }), undefined);
});

test('closing, reopening, or switching Tasks ignores stale success and failure even when transport ignores abort', async () => {
  const reads = [];
  const settled = [];
  const read = (url, { signal }) => {
    const pending = deferred();
    reads.push({ url, signal, ...pending });
    return pending.promise;
  };
  const first = new AbortController();
  const reopened = new AbortController();
  const next = new AbortController();
  const p1 = readTaskExecution(TASK_A, first.signal, read, value => settled.push(value));
  first.abort();
  const p2 = readTaskExecution(TASK_A, reopened.signal, read, value => settled.push(value));
  reopened.abort();
  const p3 = readTaskExecution(TASK_B, next.signal, read, value => settled.push(value));
  assert.deepEqual(reads.map(({ url, signal }) => [url, signal.aborted]), [
    [`/api/tasks/${TASK_A}?details=1`, true], [`/api/tasks/${TASK_A}?details=1`, true],
    [`/api/tasks/${TASK_B}?details=1`, false],
  ]);
  reads[2].resolve(transcript('Task B'));
  await p3;
  reads[0].resolve(transcript('Old Task A'));
  reads[1].reject(new Error('Old failure'));
  await Promise.all([p1, p2]);
  assert.equal(settled.length, 1);
  assert.equal(settled[0].status, 'ready');
  assert.equal(settled[0].transcript.entries[0].text, 'Task B');
});

test('invalid IDs and already-aborted reads never reach the relay', async () => {
  let calls = 0;
  const request = async () => { calls++; return { entries: [] }; };
  const aborted = AbortSignal.abort();
  await readTaskExecution(TASK_A, aborted, request, () => assert.fail('An aborted read settled'));
  let result;
  await readTaskExecution('//other.invalid', new AbortController().signal, request, value => { result = value; });
  assert.equal(calls, 0);
  assert.equal(result.status, 'error');
  assert.match(result.error.message, /Invalid task ID/);
});

test('current failures settle as errors, and a fresh read can recover', async () => {
  const result = async read => {
    let last;
    await readTaskExecution(TASK_A, new AbortController().signal, read, value => { last = value; });
    return last;
  };
  const error = new Error('Worker unavailable');
  assert.deepEqual(await result(async () => { throw error; }), { status: 'error', error });
  assert.equal((await result(async () => ({}))).status, 'error');
  assert.equal((await result(async () => ({ entries: [] }))).status, 'ready');
});

const health = (overrides = {}) => ({
  schema: 'manolo.execution-health-view/v1',
  status: 'attention',
  observedAt: 1_700_000_000_000,
  entries: 8,
  operations: 3,
  firstEntryId: 1,
  lastEntryId: 8,
  lastEvidenceAt: 1_700_000_000_000,
  history: { complete: true, issues: [], truncated: false, foreignEntries: false },
  repetition: {
    failureThreshold: 3, successThreshold: 10, totalCandidates: 1,
    candidates: [{ tool: 'probe', outcome: 'failed', streak: 3, threshold: 3, firstEntryId: 3, crossingEntryId: 7, history: 'complete' }],
  },
  timing: {
    inference: { requests: 4, known: 4, unknown: 0, totalMs: 4_500, longestMs: 2_000, slowRequests: 0, thresholdMs: 600_000 },
    tools: { completed: 3, known: 3, unknown: 0, totalMs: 300, wallMs: 300, overlapMs: 0, overlapping: false },
    pending: [], pendingTotal: 0,
    turn: { open: false, elapsedMs: 20_500, lastEvidenceAt: 1_700_000_000_000, backstop: false, thresholdMs: 7_200_000 },
    findings: [], findingTotal: 0, hungToolMs: 3_600_000,
  },
  ...overrides,
});

test('the execution health projection is parsed only when every field survives, and legacy absence stays absence', () => {
  const parsed = parseTaskExecution({ entries: [], health: health() });
  assert.equal(parsed.health.status, 'attention');
  assert.deepEqual(parsed.health.repetition.candidates[0], {
    tool: 'probe', outcome: 'failed', streak: 3, threshold: 3, firstEntryId: 3, crossingEntryId: 7, history: 'complete',
  });
  assert.equal(parsed.health.timing.inference.longestMs, 2_000);
  // An older worker, or a relay that dropped the field, is not "no finding": the field is absent and the pane says so.
  assert.equal(parseTaskExecution({ entries: [] }).health, undefined);
  assert.deepEqual(parseTaskExecution({ entries: [], health: { schema: 'manolo.execution-health-view/v1', status: 'unavailable' } }).health, { status: 'unavailable' });
  // A projection that does not survive is dropped whole, not half-rendered.
  for (const broken of [null, [], { status: 'invented' },
    health({ history: { complete: true, issues: ['invented-issue'], truncated: false, foreignEntries: false } }),
    health({ entries: -1 }),
    health({ operations: 9 }),
    health({ repetition: { ...health().repetition, totalCandidates: 0 } }),
    health({ timing: { ...health().timing, pending: [{ tool: 'probe', status: 'running', waitingMs: null }] } }),
    health({ timing: { ...health().timing, findings: [{ kind: 'stall', thresholdMs: 1 }] } }),
    health({ timing: { ...health().timing, turn: { ...health().timing.turn, open: 'maybe' } } }),
  ]) {
    assert.equal(parseTaskExecution({ entries: [], health: broken }).health, undefined, JSON.stringify(broken));
  }
});

test('a measured zero survives as zero, and an instant the pane cannot format is unknown rather than fatal', () => {
  const measured = parseTaskExecution({ entries: [], health: health({ timing: {
    ...health().timing,
    inference: { ...health().timing.inference, longestMs: 0 },
    turn: { ...health().timing.turn, elapsedMs: 0 },
  } }) });
  assert.equal(measured.health.timing.turn.elapsedMs, 0, 'a zero-length turn is a measurement, not an absence');
  assert.equal(measured.health.timing.inference.longestMs, 0, 'a request that returned within the millisecond measured 0ms');

  // `Number.MAX_SAFE_INTEGER` is not an instant a `Date` can represent: `new Date(value).toISOString()` throws and used to
  // take the whole pane down. Every timestamp this parser emits has to be drawable, and the rest of the read survives.
  const unformattable = parseTaskExecution({ entries: [], health: health({
    observedAt: Number.MAX_SAFE_INTEGER,
    lastEvidenceAt: Number.MAX_SAFE_INTEGER,
    timing: { ...health().timing, turn: { ...health().timing.turn, lastEvidenceAt: Number.MAX_SAFE_INTEGER } },
  }) });
  assert.equal(unformattable.health.status, 'attention');
  assert.equal(unformattable.health.observedAt, undefined);
  assert.equal(unformattable.health.lastEvidenceAt, undefined);
  assert.equal(unformattable.health.timing.turn.lastEvidenceAt, undefined);
  for (const instant of [unformattable.health.observedAt, unformattable.health.lastEvidenceAt,
    unformattable.health.timing.turn.lastEvidenceAt, measured.health.lastEvidenceAt]) {
    if (instant === undefined) continue;
    assert.doesNotThrow(() => new Date(instant).toISOString(), `${instant} must be a formattable instant`);
  }
});

test('a turn whose start the read did not retain stays unknown instead of closed', () => {
  const unknown = parseTaskExecution({ entries: [], health: health({ timing: {
    ...health().timing, turn: { ...health().timing.turn, open: null, elapsedMs: null, lastEvidenceAt: null },
  } }) });
  assert.equal(unknown.health.timing.turn.open, null);
  assert.equal(unknown.health.timing.turn.elapsedMs, undefined);
});

test('held task rows, detail permittedActions, and execution health holds survive valid shapes and drop malformed ones', () => {
  const hold = {
    code: 'repeated_refusal_hold',
    reason: 'Three identical safety refusals.',
    at: '2026-12-13T00:00:00.000Z',
    failureClass: 'provider_refusal',
    attempts: 3,
  };
  const summary = parseTask({ id: TASK_A, title: 'Held', status: 'waiting', scheduled: false, hold });
  assert.deepEqual(summary.hold, hold);
  assert.deepEqual(taskState(summary), { label: 'Held', status: 'waiting', blocked: false });
  assert.equal(taskQuickActivity(summary).label, 'Held (provider_refusal)');
  assert.equal(sameTaskRow(summary, parseTask({ id: TASK_A, title: 'Held', status: 'waiting', scheduled: false, hold })), true);
  assert.equal(sameTaskRow(summary, parseTask({
    id: TASK_A, title: 'Held', status: 'waiting', scheduled: false,
    hold: { ...hold, code: 'unexpected_stop_hold' },
  })), false);

  // A non-waiting row never renders a hold.
  assert.equal(parseTask({ id: TASK_A, title: 'Queued', status: 'queued', scheduled: false, hold }).hold, undefined);

  const detail = parseTaskDetail({
    task: {
      id: TASK_A, title: 'Held', status: 'waiting', scheduled: false, hold,
      permittedActions: ['release_hold', 'cancel'], input: 'probe', items: [], progress: [],
    },
    transcript: [],
  });
  assert.deepEqual(detail.task.permittedActions, ['release_hold', 'cancel']);

  // Malformed hold or permittedActions without a hold drops the health projection whole.
  assert.equal(parseTaskExecution({ entries: [], health: health({ hold: { code: 'unknown', reason: 'x' } }) }).health, undefined);
  assert.equal(parseTaskExecution({ entries: [], health: health({ permittedActions: ['release_hold'] }) }).health, undefined);
  assert.equal(parseTaskExecution({ entries: [], health: health({ hold, permittedActions: ['invented'] }) }).health, undefined);

  const healthyHeld = parseTaskExecution({
    entries: [],
    health: health({ hold, permittedActions: ['release_hold', 'cancel'] }),
  });
  assert.deepEqual(healthyHeld.health.hold, hold);
  assert.deepEqual(healthyHeld.health.permittedActions, ['release_hold', 'cancel']);
});
