// Run with mise exec -- node --test assistant/kurowire/audit-inventory.test.mjs.
import assert from 'node:assert/strict';
import test from 'node:test';
import { inventory } from './managed/audit-inventory.ts';
import { project } from './managed/audit-events.ts';
import { startInventory, addInventoryPage, inventorySummary } from './managed/audit-aggregate.ts';

const kinds = ['anchor', 'compaction', 'handoff', 'tool', 'usage', 'failure', 'delegation', 'return'];
const scope = { start: 10, end: 100, conversation: '1', kinds };
const row = (id, kind, role, extra = {}) => ({
  id,
  kind,
  conversationId: 1,
  model: [
    {
      role,
      timestamp: 10,
      ...extra,
      get content() {
        throw Error('unexpected content access');
      },
      get arguments() {
        throw Error('unexpected arguments access');
      },
    },
  ],
  get data() {
    throw Error('unexpected payload access');
  },
});
const page = (before, next, events = [], more = true, scanned = before - next) => ({
  before,
  next,
  events,
  more,
  scanned,
  gaps: false,
});
const event = (entry, kind, extra = {}) => ({ entry, kind, at: 20, ...extra });
const resume = (state) => JSON.parse(JSON.stringify(state));

test('native projection matches v1 without reading content or guessing task links', () => {
  const items = [
    row(100, 'pi.harness.input', 'user'),
    row(98, 'pi.user', 'user'),
    row(97, 'pi.reset', 'user'),
    row(90, 'pi.compaction', 'user'),
    row(80, 'pi.assistant', 'assistant', { usage: { totalTokens: 0 }, stopReason: 'aborted' }),
    row(60, 'pi.tool-result', 'toolResult', { toolName: 'codemode', isError: true }),
    row(43, 'pi.tool-result', 'toolResult', { toolName: 'assign_task', isError: false }),
    row(42, 'pi.assistant', 'assistant', { timestamp: 100 }),
    row(41, 'pi.harness.input', 'user', { timestamp: 9 }),
  ];
  const projected = inventory(items, scope);
  assert.deepEqual(projected, { events: project(scope, items), gaps: false });
  assert.deepEqual(inventory(items, { ...scope, kinds: ['handoff'] }), {
    events: [{ entry: 97, kind: 'handoff', at: 10 }],
    gaps: false,
  });
  assert.deepEqual(inventory(items, { ...scope, kinds: ['delegation', 'return'] }).events, []);
  const summary = inventorySummary(
    addInventoryPage(startInventory(100, kinds), page(101, 41, projected.events, false, items.length)),
  );
  assert.equal(summary.totals.directTools, 1);
  assert.equal(summary.totals.codemode, 1);
  assert.equal(summary.totals.failures, 2);
  assert.equal(summary.totals.tokens, 0);
  assert.deepEqual(
    summary.eras.map((e) => [e.first, e.last, e.boundary]),
    [
      [97, 100, 'handoff'],
      [90, 90, 'compaction'],
      [43, 80, null],
    ],
  );
});

test('malformed, untimed, mismatched and unsupported metadata never leaks or fabricates a timestamp', () => {
  for (const item of [
    null,
    undefined,
    {},
    42,
    [],
    { model: [null] },
    row(0, 'pi.reset', 'user'),
    Object.assign(row(2, 'pi.reset', 'user'), { conversationId: 2 }),
    Object.assign(row(3, 'pi.reset', 'user'), { conversationId: [1] }),
    row(4, 'pi.reset', 'user', { timestamp: undefined }),
    row(5, 'pi.user', 'assistant'),
    row(6, 'pi.reset', 'user', { timestamp: NaN }),
    row(7, 'pi.tool-result', 'toolResult', { toolName: 'SECRET', isError: false }),
    row(8, 'other', 'user'),
    Object.assign(row(9, 'pi.reset', 'user'), { model: [{}, {}] }),
  ])
    assert.deepEqual(inventory([item], scope), { events: [], gaps: true });
  const result = inventory(
    [row(22, 'pi.assistant', 'assistant', { usage: { totalTokens: -1 }, stopReason: 'stop' })],
    scope,
  );
  assert.equal(result.gaps, true);
  assert.deepEqual(result.events, [{ kind: 'anchor', anchor: 'assistant', entry: 22, at: 10 }]);
});

test('first marker behind 10,000 newer rows survives empty projected pages, restart and replay', () => {
  let state = startInventory(10202, kinds);
  const first = page(10203, 10103, [event(10202, 'tool', { tool: 'bash' })]);
  state = addInventoryPage(state, first);
  for (let i = 1; i < 100; i++) {
    const next = page(state.before, state.before - 100);
    state = addInventoryPage(resume(state), next);
    assert.deepEqual(addInventoryPage(resume(state), next), state);
    assert.equal(inventorySummary(state).complete, false);
  }
  assert.equal(state.before, 203);
  const last = page(203, 202, inventory([row(202, 'pi.compaction', 'user')], scope).events, false);
  state = addInventoryPage(resume(state), last);
  assert.deepEqual(addInventoryPage(state, first), state);
  assert.deepEqual(addInventoryPage(state, last), state);
  const result = inventorySummary(state);
  assert.equal(result.scanned, 10001);
  assert.equal(result.complete, true);
  assert.equal(result.totals.directTools, 1);
  assert.equal(result.totals.compactions, 1);
  assert.deepEqual(result.anchors.compaction, { first: 202, last: 202 });
});

test('sparse IDs, same-entry usage+failure, exact task batches, duplicate events and partial overlap', () => {
  const original = startInventory(100000, kinds);
  const batch = page(
    100001,
    100,
    [
      event(100, 'delegation', { task: 'abc' }),
      event(100, 'delegation', { task: 'abc' }),
      event(100, 'delegation', { task: 'def' }),
      event(900, 'usage', { tokens: 400 }),
      event(900, 'failure'),
      event(900, 'usage', { tokens: 400 }),
      event(100000, 'return', { task: 'abc', state: 'cancelled' }),
      event(100000, 'return', { task: 'def', state: 'failed' }),
    ],
    true,
    3,
  );
  const state = addInventoryPage(original, batch);
  assert.equal(original.scanned, 0);
  assert.equal(state.scanned, 3);
  assert.equal(state.totals.delegations, 2);
  assert.equal(state.totals.returns, 2);
  assert.equal(state.totals.cancelledReturns, 1);
  assert.equal(state.totals.failedReturns, 1);
  assert.equal(state.totals.failures, 1);
  assert.equal(state.totals.tokens, 400);
  assert.equal(JSON.stringify(state).includes('abc'), false);
  for (const invalid of [
    page(105, 90),
    page(98, 80),
    page(100, 100),
    page(100, 101),
    page(100, 1),
    page(100, 90, [], true, 11),
  ])
    assert.throws(() => addInventoryPage(state, invalid), /inventory/);
});

test('bounded eras, including a replacement on a later page, ordered by entry not clock', () => {
  const top = Number.MAX_SAFE_INTEGER - 1;
  let state = startInventory(top, kinds);
  for (let n = 0; n < 100; n++) {
    const before = state.before;
    const events = Array.from({ length: 100 }, (_, i) =>
      event(before - 100 + i, i % 2 ? 'handoff' : 'compaction', { at: 100 - i }),
    );
    state = addInventoryPage(state, page(before, before - 100, events, n < 99));
  }
  const summary = inventorySummary(state);
  assert.equal(summary.eras.length, 6);
  assert.equal(summary.omittedEras, 9994);
  assert.equal(summary.eras.at(-1).first, top - 9999);
  assert.equal(summary.eras.at(-1).last, top - 9999);
  assert.equal(summary.totals.handoffs, 5000);
  assert.equal(summary.totals.compactions, 5000);
  assert.ok(Buffer.byteLength(JSON.stringify(state)) < 8192);
  assert.ok(Buffer.byteLength(JSON.stringify(summary)) < 8192);
});

test('unknown differs from zero; no inference for unanchored v1 tasks, bad metadata or token overflow', () => {
  const empty = inventorySummary(
    addInventoryPage(startInventory(0, ['usage', 'tool']), page(1, 1, [], false)),
  );
  assert.equal(empty.complete, true);
  assert.equal(empty.totals.tokens, null);
  assert.equal(empty.totals.usage, 0);
  assert.equal(empty.totals.directTools, 0);
  assert.equal(empty.totals.returns, null);
  const invalid = page(21, 10, [
    null,
    event(undefined, 'return', { state: 'done', task: 'abc' }),
    event(12, 'tool', { tool: 'SECRET' }),
    event(20, 'usage', { tokens: Number.MAX_SAFE_INTEGER }),
    event(19, 'usage', { tokens: 2 }),
    event(17, 'failure'),
    event(9, 'failure'),
  ]);
  let state = addInventoryPage(startInventory(20, kinds), invalid);
  state = addInventoryPage(resume(state), page(10, 8, [], false, 1));
  const summary = inventorySummary(state);
  assert.equal(summary.gaps, true);
  assert.equal(summary.complete, false);
  assert.equal(summary.totals.tokens, null);
  assert.equal(summary.totals.failures, 1);
  assert.ok(!JSON.stringify(summary).includes('SECRET'));
  const gaps = addInventoryPage(startInventory(2, kinds), { ...page(3, 1, [], false), gaps: true });
  assert.equal(inventorySummary(gaps).complete, false);
});

test('changing page cuts or restarting a fold does not change eras, totals or anchors', () => {
  const events = Array.from({ length: 78 }, (_, i) =>
    i % 10 === 0
      ? event(i + 1, 'handoff')
      : event(i + 1, 'tool', { tool: i % 3 === 0 ? 'codemode' : 'read' }),
  );
  const init = startInventory(78, kinds);
  const once = addInventoryPage(init, page(79, 1, events, false));
  let streamed = init;
  for (const item of events.toReversed()) {
    const p = page(item.entry + 1, item.entry, [item], item.entry > 1);
    streamed = resume(addInventoryPage(streamed, p));
    streamed = addInventoryPage(streamed, p);
  }
  assert.deepEqual(inventorySummary(streamed), inventorySummary(once));
  assert.equal(streamed.omittedEras, 2);
  assert.equal(streamed.oldest.first, 1);
  assert.equal(streamed.oldest.last, 10);
  assert.equal(streamed.oldest.directTools + streamed.oldest.codemode, 9);
});
