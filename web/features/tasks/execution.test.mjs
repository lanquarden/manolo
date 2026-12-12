import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseTaskExecution, readTaskExecution, taskExecutionImagePath } from './model.ts';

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
