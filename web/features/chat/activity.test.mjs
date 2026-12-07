// The Chat status line's rules, checked directly: which word a turn shows, which calls the flat list carries and in what
// order, what a row says about a call, and what the right-aligned usage is allowed to claim.
//
// These are the rules the review asked for, so they are tested as rules rather than through a rendered page: a finished
// round is never "Done", a settled turn folds to one line, a shell call shows its command and a write call its path, the
// usage never invents a token count, and a finished round's calls stay listed while the next one runs.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  foldTurnActivity,
  formatDuration,
  lastLines,
  nextPriorTools,
  rowsFromTools,
  toolSummary,
  totalDuration,
  usageOf,
} from './activity.ts';

const shell = {
  name: 'shell',
  status: 'running',
  args: JSON.stringify({ command: 'npm test -- --test-name-pattern=chat' }),
  output: '> manolo@0.1.0 test\n> node --test\n\n# Subtest: chat history\nok 1 - chat history\n',
  startedAt: 1_000,
};
const read = {
  name: 'read',
  status: 'ok',
  args: JSON.stringify({ path: 'docs/local-development.md' }),
  output: 'Line 1: # Local demo\nLine 2: \nLine 3: ## Run the offline demo\n',
  durationMs: 90,
};
const write = {
  name: 'write',
  status: 'ok',
  args: JSON.stringify({ path: 'notes/today.md' }),
  output: 'Wrote 3 lines to notes/today.md\n',
  durationMs: 20,
};

test('a call shows what it ran, not its arguments blob', () => {
  assert.equal(toolSummary(shell), 'npm test -- --test-name-pattern=chat');
  assert.equal(toolSummary(read), 'docs/local-development.md');
  assert.equal(toolSummary(write), 'notes/today.md');
  // An unknown tool keeps its first string argument; a payload that is not an object stays unread.
  assert.equal(toolSummary({ name: 'search', args: JSON.stringify({ query: 'chat suite' }) }), 'chat suite');
  assert.equal(toolSummary({ name: 'shell', args: 'not json' }), '');
  assert.equal(toolSummary({ name: 'shell' }), '');
});

test('a settled total is a duration, and only recorded durations are summed', () => {
  assert.equal(formatDuration(5_200), '5.2s');
  assert.equal(formatDuration(90), '0.1s');
  assert.equal(formatDuration(64_000), '1m 4s');
  assert.equal(formatDuration(undefined), undefined);
  assert.equal(totalDuration([{ ...read, durationMs: 5_200 }, read, write]), 5_310);
  // A running call records no duration yet, so there is no settled total to claim.
  assert.equal(totalDuration([shell]), undefined);
});

test('a tail is the last two lines of an output, without counting a trailing newline', () => {
  assert.deepEqual(lastLines(shell.output), ['# Subtest: chat history', 'ok 1 - chat history']);
  assert.deepEqual(lastLines('one line\n'), ['one line']);
  assert.deepEqual(lastLines(undefined), []);
});

test('usage carries the call count and the settled time, and tokens only when a ledger was read', () => {
  const settled = usageOf([{ ...read, durationMs: 5_200 }, read]);
  assert.deepEqual(settled, { count: '2 calls', time: '5.3s' });
  const running = usageOf([shell], { runningTool: shell });
  assert.deepEqual(running, { count: '1 call', ticking: true, startedAt: 1_000 });
  // A relay that reports no start time still gets a clock: the page counts from the moment it saw the call.
  assert.deepEqual(usageOf([{ ...shell, startedAt: undefined }], { runningTool: { ...shell, startedAt: undefined } }), { count: '1 call', ticking: true });
  const withTokens = usageOf([read], { tokens: { input: 4_400, output: 560 } });
  assert.deepEqual(withTokens, { count: '1 call', tokens: '↑4.4k ↓560', time: '0.1s' });
});

test('a settled turn carries its recorded input and output totals on the line itself', () => {
  // The totals the worker recorded ride the turn, so they are on the folded line with no disclosure to open and no
  // per-turn ledger read: this is the line a fresh reload draws.
  const activity = foldTurnActivity({ status: 'done', tokens: { input: 1_250, output: 34 } });
  assert.equal(activity.settled, true);
  assert.deepEqual(activity.usage, { tokens: '↑1.3k ↓34' });
  // With calls beside them, in one right-aligned group.
  const withCalls = foldTurnActivity({ status: 'done', tools: [{ ...read, durationMs: 5_200 }], tokens: { input: 900, output: 3 } });
  assert.deepEqual(withCalls.usage, { count: '1 call', tokens: '↑900 ↓3', time: '5.2s' });
  // A real zero is a reported number, so it keeps its digits.
  assert.deepEqual(foldTurnActivity({ status: 'done', tokens: { input: 0, output: 0 } }).usage, { tokens: '↑0 ↓0' });
  // A turn with no aggregate claims nothing: no count, no time, and above all no invented zero.
  assert.deepEqual(foldTurnActivity({ status: 'done' }).usage, {});
  assert.equal(foldTurnActivity({ status: 'done' }).usage.tokens, undefined);
});

test('a queued turn says where it is waiting, and lists nothing', () => {
  const activity = foldTurnActivity({ status: 'pending', activity: 'queued' });
  assert.equal(activity.label, 'Queued');
  assert.equal(activity.tone, 'queued');
  assert.equal(activity.summary, 'waiting for the worker');
  assert.deepEqual(activity.rows, []);
  assert.equal(activity.settled, false);
});

test('a running call is the line, with its command and its last two output lines', () => {
  const activity = foldTurnActivity({ status: 'pending', activity: 'running', live: { turns: 0, tools: [shell] } });
  assert.equal(activity.label, 'Running');
  assert.equal(activity.summary, 'shell · npm test -- --test-name-pattern=chat');
  assert.deepEqual(activity.tails, ['# Subtest: chat history', 'ok 1 - chat history']);
  assert.deepEqual(activity.rows.map((row) => row.label), ['shell']);
  assert.deepEqual(activity.usage, { count: '1 call', ticking: true, startedAt: 1_000 });
});

test('two calls running in parallel are two rows, in start order, each with its own tails', () => {
  const second = { ...read, status: 'running', startedAt: 4_000, durationMs: undefined };
  const activity = foldTurnActivity({ status: 'pending', live: { turns: 0, tools: [shell, second] } });
  assert.deepEqual(activity.rows.map((row) => row.label), ['shell', 'read']);
  assert.deepEqual(activity.rows[0].tails, ['# Subtest: chat history', 'ok 1 - chat history']);
  assert.equal(activity.rows[1].usage.startedAt, 4_000);
  assert.equal(activity.usage.count, '2 calls');
});

test('a finished round while the model works again reads as that round, never as a settled turn', () => {
  const done = [{ ...read, durationMs: 5_200 }, read];
  const activity = foldTurnActivity({ status: 'pending', live: { turns: 0, tools: done } });
  assert.equal(activity.label, 'Succeeded');
  // Nothing is running any more, so the line carries no second line: the word and the usage say it.
  assert.equal(activity.summary, undefined);
  assert.deepEqual(activity.tails, []);
  assert.deepEqual(activity.rows.map((row) => row.label), ['read', 'read']);
  assert.equal(activity.settled, false);
  // A running call outranks a success, so a half-finished round is still "Running".
  const half = foldTurnActivity({ status: 'pending', live: { turns: 0, tools: [{ ...read, durationMs: 5_200 }, shell] } });
  assert.equal(half.label, 'Running');
});

test('thinking is the same line, with its reasoning as a two-line tail', () => {
  const activity = foldTurnActivity({
    status: 'pending',
    activity: 'running',
    live: { thinking: 'The notes are in the working tree, so read the file first.', turns: 0, attempt: 0 },
  });
  assert.equal(activity.label, 'Thinking');
  assert.equal(activity.tone, 'running');
  assert.equal(activity.summary, 'round 1');
  assert.match(activity.tailBlock ?? '', /read the file first/);
  assert.deepEqual(activity.tails, []);
});

test('a retry is a waiting line carrying the provider sentence, not a running one', () => {
  const activity = foldTurnActivity({
    status: 'pending',
    activity: 'running',
    live: { thinking: 'x', turns: 1, attempt: 1, retry: '429 Too Many Requests: retrying in 2s' },
  });
  assert.equal(activity.label, 'Waiting');
  assert.equal(activity.tone, 'waiting');
  assert.match(activity.summary ?? '', /attempt 2 · 429 Too Many Requests/);
  assert.equal(foldTurnActivity({ status: 'pending', activity: 'running', live: { text: 'streaming', turns: 1 } }).label, 'Writing');
});

test('a settled turn folds to one line: the word and the usage, and no second line at all', () => {
  for (const [status, label, tone] of [["done", "Done", "success"], ["failed", "Failed", "failure"]]) {
    const activity = foldTurnActivity({ status, tools: [{ ...read, durationMs: 5_200 }, read, write] });
    assert.equal(activity.label, label);
    assert.equal(activity.tone, tone);
    assert.equal(activity.settled, true);
    assert.equal(activity.summary, undefined);
    assert.deepEqual(activity.tails, []);
    assert.equal(activity.usage.count, '3 calls');
    assert.equal(activity.usage.time, '5.3s');
    // The calls are still there, one per call, for the disclosure the line opens.
    assert.deepEqual(activity.rows.map((row) => row.label), ['read', 'read', 'write']);
  }
});

test('the flat list keeps earlier rounds beside the current one, with no round wrapper', () => {
  const activity = foldTurnActivity({
    status: 'pending',
    activity: 'running',
    priorTools: [{ ...read, status: 'ok', durationMs: 5_200 }, { ...read, status: 'ok', durationMs: 90 }],
    live: { thinking: 'The tests passed.', turns: 1, attempt: 0 },
  });
  assert.deepEqual(activity.rows.map((row) => row.label), ['read', 'read']);
  assert.equal(activity.usage.count, '2 calls');
  assert.equal(activity.label, 'Thinking');
});

test('a finished round is retained once when the next one starts, and never duplicated', () => {
  const previousLive = { turns: 0, tools: [{ ...read, durationMs: 5_200 }, read] };
  // The next model turn starts and projects no tools: the previous round's calls are kept, in start order.
  assert.deepEqual(nextPriorTools({ previousLive, nextLive: { turns: 1 } })?.length, 2);
  // The same frame again, and a frame inside the same round, add nothing.
  assert.deepEqual(nextPriorTools({ priorTools: [read], previousLive: { turns: 1 }, nextLive: { turns: 1 } }), [read]);
  assert.equal(nextPriorTools({ priorTools: [read], previousLive: { turns: 1, tools: [shell] }, nextLive: { turns: 1, tools: [{ ...shell, status: 'ok' }] } })?.length, 1);
  // A second round finishes too: both rounds are in the list, still flat.
  const two = nextPriorTools({ priorTools: [read, read], previousLive: { turns: 1, tools: [shell] }, nextLive: { turns: 2 } });
  assert.equal(two?.length, 3);
  // Nothing to retain stays nothing.
  assert.equal(nextPriorTools({ nextLive: { turns: 0 } }), undefined);
});

test('a row keeps a settled call time and a running call clock, and hides a failure note only where it belongs', () => {
  const [done] = rowsFromTools([read]);
  assert.deepEqual(done.usage, { time: '0.1s' });
  assert.deepEqual(done.detail?.keyInfo, { label: 'path', value: 'docs/local-development.md' });
  const [running] = rowsFromTools([shell], { running: true });
  assert.deepEqual(running.usage, { startedAt: 1_000, ticking: true });
  const [failed] = rowsFromTools([{ ...shell, status: 'error', diagnostics: [{ severity: 'error', message: 'exit status 1' }] }], { running: true });
  assert.equal(failed.detail?.note, 'exit status 1');
  assert.deepEqual(failed.tails, []);
});
