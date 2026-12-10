// The shared progress line's rules, checked directly: which word a running turn or Task shows, which calls the flat list
// carries and in what order, what a row says about a call, and what the right-aligned usage is allowed to claim.
//
// These are the rules the review asked for, so they are tested as rules rather than through a rendered page: a finished
// round is never "Done", a settled turn folds to one line, a shell call shows its command and a write call its path, the
// usage never invents a token count, and a finished round's calls stay listed while the next one runs. The boundary the
// two surfaces disagreed about - the last call done, then the gap before thinking or text streams - is its own test here
// because the same fold answers for both of them.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  foldActivity,
  formatDuration,
  lastLines,
  nextPriorTools,
  nextToolHistory,
  rowsFromTools,
  thinkingTail,
  toolSummary,
  totalDuration,
  usageOf,
  MAX_RETAINED_TOOLS,
  THINKING_LABEL,
  THINKING_TEXT_BUDGET,
} from './model.ts';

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
  const activity = foldActivity({ status: 'done', tokens: { input: 1_250, output: 34 } });
  assert.equal(activity.settled, true);
  assert.deepEqual(activity.usage, { tokens: '↑1.3k ↓34' });
  // With calls beside them, in one right-aligned group.
  const withCalls = foldActivity({ status: 'done', tools: [{ ...read, durationMs: 5_200 }], tokens: { input: 900, output: 3 } });
  assert.deepEqual(withCalls.usage, { count: '1 call', tokens: '↑900 ↓3', time: '5.2s' });
  // A real zero is a reported number, so it keeps its digits.
  assert.deepEqual(foldActivity({ status: 'done', tokens: { input: 0, output: 0 } }).usage, { tokens: '↑0 ↓0' });
  // A turn with no aggregate claims nothing: no count, no time, and above all no invented zero.
  assert.deepEqual(foldActivity({ status: 'done' }).usage, {});
  assert.equal(foldActivity({ status: 'done' }).usage.tokens, undefined);
});

test('a settled Task folds with the ledger’s own word, and a cancelled one is not a failure', () => {
  // The Task detail passes the ledger's state through: done, failed and cancelled each keep their own label and tone.
  const cancelled = foldActivity({ status: 'cancelled' });
  assert.equal(cancelled.label, 'Cancelled');
  assert.equal(cancelled.tone, 'cancelled');
  assert.equal(cancelled.settled, true);
  assert.equal(foldActivity({ status: 'failed' }).label, 'Failed');
  assert.equal(foldActivity({ status: 'failed' }).tone, 'failure');
});

test('a queued turn says where it is waiting, and lists nothing', () => {
  const activity = foldActivity({ status: 'pending', activity: 'queued' });
  assert.equal(activity.label, 'Queued');
  assert.equal(activity.tone, 'queued');
  assert.equal(activity.summary, 'waiting for the worker');
  assert.deepEqual(activity.rows, []);
  assert.equal(activity.settled, false);
});

test('a running call is the line, with its command and its last two output lines', () => {
  const activity = foldActivity({ status: 'pending', activity: 'running', live: { turns: 0, tools: [shell] } });
  assert.equal(activity.label, 'Running');
  assert.equal(activity.summary, 'shell · npm test -- --test-name-pattern=chat');
  assert.deepEqual(activity.tails, ['# Subtest: chat history', 'ok 1 - chat history']);
  assert.deepEqual(activity.rows.map((row) => row.label), ['shell']);
  assert.deepEqual(activity.usage, { count: '1 call', ticking: true, startedAt: 1_000 });
});

test('two calls running in parallel are two rows, in start order, each with its own tails', () => {
  const second = { ...read, status: 'running', startedAt: 4_000, durationMs: undefined };
  const activity = foldActivity({ status: 'pending', live: { turns: 0, tools: [shell, second] } });
  assert.deepEqual(activity.rows.map((row) => row.label), ['shell', 'read']);
  assert.deepEqual(activity.rows[0].tails, ['# Subtest: chat history', 'ok 1 - chat history']);
  assert.equal(activity.rows[1].usage.startedAt, 4_000);
  assert.equal(activity.usage.count, '2 calls');
});

test('a finished round while the model works again reads as that round, never as a settled turn', () => {
  const done = [{ ...read, durationMs: 5_200 }, read];
  const activity = foldActivity({ status: 'pending', live: { turns: 0, tools: done } });
  assert.equal(activity.label, 'Succeeded');
  // Nothing is running any more, so the line shows the round's own result: the call that finished last, and its newest
  // output. It does not claim the whole turn is done, and it does not throw that result away either.
  assert.equal(activity.summary, 'read · docs/local-development.md');
  assert.deepEqual(activity.tails, ['Line 2: ', 'Line 3: ## Run the offline demo']);
  assert.deepEqual(activity.rows.map((row) => row.label), ['read', 'read']);
  assert.equal(activity.settled, false);
  // A running call outranks a success, so a half-finished round is still "Running".
  const half = foldActivity({ status: 'pending', live: { turns: 0, tools: [{ ...read, durationMs: 5_200 }, shell] } });
  assert.equal(half.label, 'Running');
});

// The defect both surfaces shared: after the last call finished and before the provider streamed again, the line fell
// back to a bare "Running". It must instead keep the finished round - exactly the state it was already showing - and
// hand over to Thinking once, in one state change.
test('the gap between a finished round and the next source keeps the round, then hands over once', () => {
  const round = [
    { ...read, status: 'ok', durationMs: 5_200 },
    { ...write, status: 'ok', durationMs: 90 },
  ];
  const finished = foldActivity({ status: 'pending', activity: 'running', live: { turns: 0, tools: round } });
  // The relay clears the round's tools when the next generation starts; the calls move to the retained list.
  const gap = foldActivity({
    status: 'pending',
    activity: 'running',
    live: { turns: 1, attempt: 0 },
    priorTools: round,
    lastRound: round,
  });
  assert.equal(finished.label, 'Succeeded');
  assert.deepEqual(
    { label: gap.label, tone: gap.tone, summary: gap.summary, tails: gap.tails, usage: gap.usage },
    { label: finished.label, tone: finished.tone, summary: finished.summary, tails: finished.tails, usage: finished.usage },
  );
  // The specific regression: a bare "Running" with no call, which read as a step backwards.
  assert.notEqual(gap.label, 'Running');
  assert.equal(gap.summary, 'write · notes/today.md');
  assert.equal(gap.tone, 'success');
  // The first thinking delta is the one hand-over: the round's word and result give way to the live reasoning.
  const thinking = foldActivity({
    status: 'pending',
    activity: 'running',
    live: { turns: 1, attempt: 0, thinking: 'The tests passed, so I can write the three bullets now.' },
    priorTools: round,
    lastRound: round,
  });
  assert.equal(thinking.label, 'Thinking');
  assert.deepEqual(thinking.tails, []);
  assert.match(thinking.thinking?.text ?? '', /write the three bullets/);
  // A turn that has not run anything yet still says what the request itself is doing.
  assert.equal(foldActivity({ status: 'pending', activity: 'running', live: { turns: 0 } }).label, 'Running');
  assert.equal(foldActivity({ status: 'pending', activity: 'queued' }).label, 'Queued');
});

test('thinking is the same line, with a labelled, bounded tail of the live reasoning', () => {
  const activity = foldActivity({
    status: 'pending',
    activity: 'running',
    live: { thinking: 'The notes are in the working tree, so read the file first.', turns: 0, attempt: 0 },
  });
  assert.equal(activity.label, 'Thinking');
  assert.equal(activity.tone, 'running');
  assert.equal(activity.summary, 'round 1');
  assert.match(activity.thinking?.text ?? '', /read the file first/);
  // The provenance is on the trace itself, and it is the claim that is true: the reasoning *is* saved (Pi Durable commits
  // the generation's partial into the conversation's own document, and the assistant entry keeps it), so the label may not
  // say otherwise - what it may say is that this transcript, the one the reader can reopen, does not carry it.
  assert.equal(THINKING_LABEL, 'thinking · live, not in this transcript');
  assert.doesNotMatch(THINKING_LABEL, /not saved/, 'the reasoning is persisted; the label may not claim it is not');
  assert.equal(activity.thinking?.label, THINKING_LABEL);
  assert.equal(activity.thinking?.live, true);
  assert.equal(activity.thinking?.truncated, false);
  assert.deepEqual(activity.tails, []);

  // A long stream keeps its newest characters and stays within the fixed budget: no frame-by-frame growth, no unbounded
  // DOM. The oldest reasoning is the part that is dropped, and the trace says so.
  const long = `${'old reasoning '.repeat(2_000)}NEWEST-DELTA`;
  const tail = thinkingTail(long);
  assert.ok(tail);
  assert.equal(tail.truncated, true);
  // The budget is on the rendered text, marker included: 4,000 units, not 4,000 plus an ellipsis.
  assert.ok(tail.text.length <= THINKING_TEXT_BUDGET, `the retained thinking is ${tail.text.length} chars`);
  assert.ok(tail.text.endsWith('NEWEST-DELTA'));
  assert.equal(tail.text.startsWith('…'), true);
  assert.equal(tail.label, THINKING_LABEL);
  // The budget is not a guess: exactly at the budget nothing is dropped, one character over and the oldest goes.
  assert.equal(thinkingTail('x'.repeat(THINKING_TEXT_BUDGET))?.truncated, false);
  assert.equal(thinkingTail('x'.repeat(THINKING_TEXT_BUDGET + 1))?.truncated, true);
  assert.equal(thinkingTail(undefined), undefined);

  // A tail cut by UTF-16 units may not begin inside a surrogate pair: half an emoji renders as a replacement character, so
  // the pair is dropped whole and the newest text still arrives intact.
  const emoji = `${'😀'.repeat(3_000)}NEWEST-DELTA`;
  const cut = thinkingTail(emoji);
  assert.ok(cut);
  assert.ok(cut.text.length <= THINKING_TEXT_BUDGET, `the emoji tail is ${cut.text.length} units`);
  assert.ok(cut.text.endsWith('NEWEST-DELTA'));
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(cut.text), false, 'a high surrogate was left without its pair');
  assert.equal(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(cut.text), false, 'a low surrogate was left without its pair');

  // A provider that has streamed nothing but whitespace has not produced reasoning: no trace, and no label claiming one.
  assert.equal(thinkingTail('   \n\t '), undefined);
  const blank = foldActivity({ status: 'pending', activity: 'running', live: { turns: 2, attempt: 0, thinking: '  \n ' } });
  assert.notEqual(blank.label, 'Thinking');
  assert.equal(blank.thinking, undefined);
});

test('a retry is a waiting line carrying the provider sentence, not a running one', () => {
  const activity = foldActivity({
    status: 'pending',
    activity: 'running',
    live: { thinking: 'x', turns: 1, attempt: 1, retry: '429 Too Many Requests: retrying in 2s' },
  });
  assert.equal(activity.label, 'Waiting');
  assert.equal(activity.tone, 'waiting');
  assert.match(activity.summary ?? '', /attempt 2 · 429 Too Many Requests/);
  assert.equal(foldActivity({ status: 'pending', activity: 'running', live: { text: 'streaming', turns: 1 } }).label, 'Writing');
});

test('a settled turn folds to one line: the word and the usage, and no second line at all', () => {
  for (const [status, label, tone] of [["done", "Done", "success"], ["failed", "Failed", "failure"]]) {
    const activity = foldActivity({ status, tools: [{ ...read, durationMs: 5_200 }, read, write] });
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
  const activity = foldActivity({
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

// The Task surface polls a whole projection instead of patching a turn: a poll can return no `live` at all between rounds.
// That vanished round still has to be kept, and "last" has to follow the newest round rather than an older one.
test('a vanished live projection is a cleared round, and the last round follows the newest one', () => {
  const first = { ...read, status: 'ok', durationMs: 5_200 };
  const second = { ...write, status: 'ok', durationMs: 90 };
  // Round one clears because the next poll projects nothing at all.
  const cleared = nextToolHistory({ previousLive: { turns: 0, tools: [first] }, nextLive: undefined });
  assert.deepEqual(cleared.priorTools?.map((tool) => tool.name), ['read']);
  assert.deepEqual(cleared.lastRound?.map((tool) => tool.name), ['read']);
  // The next round runs and finishes: the flat list has both, and "last" is the newer one.
  const clearedAgain = nextToolHistory({ ...cleared, previousLive: { turns: 1, tools: [second] }, nextLive: undefined });
  assert.deepEqual(clearedAgain.priorTools?.map((tool) => tool.name), ['read', 'write']);
  assert.deepEqual(clearedAgain.lastRound?.map((tool) => tool.name), ['write']);
  // A round still streaming adds nothing; a poll with no previous round keeps what is already there.
  assert.deepEqual(nextToolHistory({ ...clearedAgain, previousLive: { turns: 2 }, nextLive: { turns: 2 } }), clearedAgain);
  assert.deepEqual(nextToolHistory({ ...clearedAgain }), clearedAgain);
  // The retained rows have a fixed budget too, so a very long run cannot grow the page without end.
  const many = Array.from({ length: MAX_RETAINED_TOOLS + 25 }, (_, index) => ({ ...read, status: 'ok', output: `run ${index}` }));
  const bounded = nextToolHistory({ previousLive: { turns: 0, tools: many }, nextLive: { turns: 1 } });
  assert.equal(bounded.priorTools?.length, MAX_RETAINED_TOOLS);
  assert.equal(bounded.lastRound?.length, MAX_RETAINED_TOOLS);
  assert.equal(bounded.priorTools?.at(-1)?.output, `run ${MAX_RETAINED_TOOLS + 24}`);
});

// The rows budget is a property of the rendered view, not of either list: 200 retained calls plus the current round's 24 is
// 224 rows, and that is what a page would hold. The newest rows are kept (the current round is the activity), and the list
// says how many it is not showing instead of quietly starting in the middle of the turn.
test('the rendered row list is bounded as a whole, keeps the newest rows and says what it dropped', () => {
  const prior = Array.from({ length: MAX_RETAINED_TOOLS }, (_, index) => ({ ...read, status: 'ok', output: `retained ${index}` }));
  const current = Array.from({ length: 24 }, (_, index) => ({ ...read, status: 'ok', output: `current ${index}` }));
  const activity = foldActivity({ status: 'pending', activity: 'running', priorTools: prior, live: { turns: 2, attempt: 0, tools: current } });
  assert.equal(activity.rows.length, MAX_RETAINED_TOOLS, `the view rendered ${activity.rows.length} rows`);
  assert.equal(activity.droppedRows, 24);
  // The last row is the newest call of the current round, and the first rendered row is the one after the dropped ones.
  assert.equal(activity.rows.at(-1)?.detail?.output, 'current 23');
  assert.equal(activity.rows[0]?.detail?.output, 'retained 24');
  // Nothing dropped is nothing said.
  const small = foldActivity({ status: 'pending', activity: 'running', live: { turns: 0, tools: current } });
  assert.equal(small.rows.length, 24);
  assert.equal(small.droppedRows, undefined);
});

// The cap is on the list the page holds, and both surfaces keep rounds in the same `ToolHistory` from poll to poll. A turn
// longer than the cap therefore has to carry what the cap already removed: five rounds of 60 calls is 300 calls with 100 not
// shown - not the 200 that survived, and not 260-with-60 as if the earlier rounds had never existed. Every number the line
// shows comes from the turn, so the count and the dropped number are the turn's own at every point of it.
test('a turn longer than the row cap counts every call and says exactly how many it is not showing', () => {
  const round = (index) => Array.from({ length: 60 }, (_, position) => ({ ...read, output: `round ${index} call ${position}` }));
  let history = {};
  let live;
  for (let index = 0; index < 5; index += 1) {
    live = { turns: index, attempt: 0, tools: round(index) };
    history = { ...nextToolHistory({ ...history, previousLive: history.live, nextLive: live }), live };
  }
  // Mid-turn: rounds one to four are retained (240 calls, capped to the newest 200, so 40 dropped there) and round five is
  // still running. The list renders 200 rows, and the 100 calls it is not showing are 40 from the cap plus 60 it just cut.
  const mid = foldActivity({
    status: 'pending', activity: 'running', priorTools: history.priorTools, lastRound: history.lastRound,
    droppedTools: history.dropped, live,
  });
  assert.equal(mid.usage.count, '300 calls');
  assert.equal(mid.droppedRows, 100);
  assert.equal(mid.rows.length, MAX_RETAINED_TOOLS);
  assert.equal(mid.rows.at(-1)?.detail?.output, 'round 4 call 59');
  // After the round clears - the gap before the next source - the same total and the same drop, from the retained list alone.
  const cleared = nextToolHistory({ ...history, previousLive: live, nextLive: { turns: 5 } });
  const end = foldActivity({
    status: 'pending', activity: 'running', priorTools: cleared.priorTools, lastRound: cleared.lastRound,
    droppedTools: cleared.dropped,
  });
  assert.equal(end.usage.count, '300 calls');
  assert.equal(end.droppedRows, 100);
  assert.equal(end.rows.length, MAX_RETAINED_TOOLS);
  assert.equal(end.rows.at(-1)?.detail?.output, 'round 4 call 59');
  // A settled turn carries its whole transcript, so nothing a still-running turn dropped may reach it.
  const settled = foldActivity({ status: 'done', tools: round(5), droppedTools: 100 });
  assert.equal(settled.usage.count, '60 calls');
  assert.equal(settled.droppedRows, undefined);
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
