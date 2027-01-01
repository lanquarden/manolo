import assert from 'node:assert/strict';
import test from 'node:test';
import { emptyWindow, projectWindow } from '../../assistant/kurowire/managed/lead-window.ts';

const user = (content) => ({ role: 'user', content });
const answer = (text) => ({ role: 'assistant', content: [{ type: 'text', text }] });
const marks = { inputs: [] };
const budget = { contextWindow: 1100, maxTokens: 100 };
function plan(messages, state = emptyWindow(), model = budget, extra = {}) {
  const view = {
    messages,
    entries: messages.map((_, i) => ({ id: i + 1 })),
    contributions: messages.map((m) => [m]),
    ...extra,
  };
  return projectWindow(view, messages, view.entries.length, state, marks, model);
}

test('exact high boundary; shortest prefix to low; increasing budget cannot resurrect history', () => {
  const rows = [answer(''), answer('small'), user('current')];
  rows[0].content[0].text = 'a'.repeat(2000 - Buffer.byteLength(JSON.stringify(rows)));
  const old = { ...emptyWindow(), starts: [1, 2] };
  const cut = plan(rows, old);
  assert.deepEqual([cut.high, cut.low, cut.before], [500, 100, 500]);
  assert.deepEqual(cut.messages, rows.slice(1));
  assert.deepEqual(plan(rows, cut.state, { ...budget, contextWindow: 9999 }).messages, rows.slice(1));
  rows[0].content[0].text = rows[0].content[0].text.slice(4);
  assert.deepEqual(plan(rows, old).messages, rows);
});

test('protected minimum can exceed low or deny dispatch above usable', () => {
  const old = { ...emptyWindow(), starts: [1, 2], inputs: [1] };
  const rows = [user('é'.repeat(1100)), answer('cut'), user('now')];
  const cut = plan(rows, old);
  assert.deepEqual(cut.messages, [rows[0], rows[2]]);
  assert.ok(cut.after > cut.low && !cut.overflow);
  rows[0].content += 'é'.repeat(1100);
  assert.ok(plan(rows, old).overflow);
});

test('reject missing pins, edits, heads, unpaired tools, late enrollment and invalid reserve', () => {
  const rows = [user('a')];
  assert.throws(() => plan(rows, { ...emptyWindow(), inputs: [2] }), /pinned/);
  assert.throws(() => plan(rows, undefined, budget, { entries: [{ id: 1, edits: [{}] }] }), /Unsupported/);
  assert.throws(() => plan(rows, undefined, budget, { head: {} }), /Unsupported/);
  assert.throws(() => plan([{ role: 'assistant', content: [{ type: 'toolCall', id: 'a', name: 'x' }] }]), /Missing tool/);
  assert.throws(() => plan([{ role: 'toolResult', toolCallId: 'a', toolName: 'x' }]), /Unpaired/);
  assert.throws(() => plan([...rows, user('b')]), /fresh/);
  assert.throws(() => plan(rows, undefined, { ...budget, maxTokens: 0 }), /budget/);
});

test('deny empty, missing, mixed and wrong-role input contributions', () => {
  const old = { ...emptyWindow(), inputs: [1] };
  for (const m of [user(''), user('  '), user([]), user([{ type: 'text', text: '' }]), answer('wrong')])
    assert.throws(() => plan([m], old), /pinned/);
  assert.throws(() => plan([], old, budget, { entries: [{ id: 1 }], contributions: [[]] }), /pinned/);
  const mixed = [user('yes'), answer('no')];
  assert.throws(() => plan(mixed, old, budget, { contributions: [mixed, []] }), /pinned/);
});

test('recover a missed assignment, answer and constraint without using request IDs', () => {
  const rows = [user('a'), user('do not publish'),
    { role: 'assistant', content: [{ type: 'toolCall', id: 'k', name: 'assign_task' }] },
    { role: 'toolResult', toolCallId: 'k', toolName: 'assign_task' },
    user('answer'), user('late return'), answer('x'.repeat(2200)), user('next')];
  const cut = plan(rows, { ...emptyWindow(), starts: [1, 6] });
  assert.deepEqual(cut.messages, [...rows.slice(0, 6), rows[7]]);
  assert.deepEqual(cut.state.inputs, [1, 2, 5, 6, 8]);
  assert.deepEqual(plan(rows, cut.state).messages, cut.messages);
});
