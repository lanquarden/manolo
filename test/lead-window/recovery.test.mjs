import assert from 'node:assert/strict';
import test from 'node:test';
import { assertRecoveryCurrent, emptyWindow, projectWindow, recoveryMarks } from '../../assistant/kurowire/managed/lead-window.ts';

const model = { contextWindow: 1100, maxTokens: 100 };
const user = content => ({ role: 'user', content });
const answer = text => ({ role: 'assistant', content: [{ type: 'text', text }] });
const scope = { session: 'synthetic-A', conversationId: 1, revision: 'r1' };
const person = { kind: 'pi.harness.input', data: { author: { kind: 'person', person: 'owner', name: 'Owner' } } };
function history(messages) {
  return { entries: messages.map((m, i) => ({ id: i + 1, conversationId: 1, ...(m.role === 'user' ? structuredClone(person) : {}) })),
    messages, contributions: messages.map(message => [message]) };
}
function prepare(view, first, previous, facts = {}, limits = model) {
  const live = { ...scope };
  const evidence = { ...scope, completed: [], superseded: [], settled: [], refused: [], ...facts };
  const recovery = recoveryMarks(view, first, previous, evidence, () => ({ ...live }));
  const plan = (context = view, cursor = previous, key = recovery) =>
    projectWindow(context, context.messages, first, cursor, { inputs: [], recovery: key }, limits);
  return { evidence, recovery, live, plan };
}
const range = n => Array.from({ length: n }, (_, i) => i + 1);

test('thirteenth mandatory input fails closed; only definitive host refusal removes it next turn', () => {
  const native = [];
  let previous = emptyWindow();
  for (let id = 1; id <= 13; id++) {
    native.push(user(String(id).padEnd(300, 'x')));
    const p = prepare(history(native), id, previous, { completed: range(id - 1) }).plan();
    assert.equal(p.overflow, id === 13);
    assert.equal(p.state.inputs.length, id);
    previous = p.state;
  }
  native.push(user('continue'));
  const view = history(native);
  const saved = structuredClone(view);
  const closed = { completed: range(13) };
  assert.ok(prepare(view, 14, previous, closed).plan().overflow, 'overflow is not a receipt');
  const recovered = prepare(view, 14, previous, { ...closed, refused: [13] }).plan();
  assert.equal(recovered.overflow, false);
  assert.deepEqual(recovered.messages, [...native.slice(0, 12), native[13]]);
  assert.equal(recovered.after, Math.ceil(Buffer.byteLength(JSON.stringify(recovered.messages)) / 4));
  assert.deepEqual(view, saved);
  assert.equal(view.entries.find(e => e.id === 13).id, 13);
  assert.throws(() => projectWindow(view, native, 14, recovered.state, { inputs: [] }, model), /recovery/);
});

test('an impossible first input stays in native history; never replay it below high', () => {
  const impossible = user('z'.repeat(8000));
  const p = prepare(history([impossible]), 1, emptyWindow()).plan();
  assert.ok(p.overflow);
  const view = history([impossible, user('small')]);
  const next = prepare(view, 2, p.state, { completed: [1], refused: [1] }).plan();
  assert.deepEqual(next.messages, [view.messages[1]]);
  assert.ok(!next.overflow && next.after <= next.low);
  assert.equal(view.messages[0], impossible);
});

test('at exactly half of odd usable capacity cut shortest closed prefix; unknown completion blocks the cut', () => {
  const messages = [user('limit'), answer(''), user('old'), answer('ok'), user('current')];
  const limits = { contextWindow: 1202, maxTokens: 201 };
  const previous = { ...emptyWindow(), starts: [1, 3] };
  const evidence = { completed: [1, 3], superseded: [3] };
  messages[1].content[0].text = 'x'.repeat(2000 - Buffer.byteLength(JSON.stringify(messages)));
  const full = prepare(history(messages), 5, previous, evidence, limits).plan();
  assert.deepEqual([full.before, full.high, full.low], [500, 500, 100]);
  assert.ok(full.after <= full.low);
  assert.deepEqual(full.state.starts, [3, 5]);
  assert.deepEqual(full.messages, [messages[0], ...messages.slice(2)]);
  assert.deepEqual(prepare(history(messages), 5, previous, { completed: [3] }).plan().messages, messages);
  messages[1].content[0].text = messages[1].content[0].text.slice(4);
  assert.deepEqual(prepare(history(messages), 5, previous, evidence, limits).plan().messages, messages);
});

test('completion alone cannot retire a constraint; explicit supersession bounds repeated closed runs', () => {
  const messages = [user('standing constraint')];
  let previous = prepare(history(messages), 1, emptyWindow()).plan().state;
  for (let id = 2; id <= 64; id++) {
    messages.push(user(`turn ${id}`.padEnd(300, 'y')));
    const plan = prepare(history(messages), id, previous,
      { completed: range(id - 1), superseded: range(id - 1).slice(1) }).plan();
    assert.equal(plan.messages[0], messages[0]);
    assert.deepEqual(plan.state.inputs, [1, id]);
    assert.equal(plan.overflow, false);
    if (plan.before >= plan.high) assert.ok(plan.after <= plan.low);
    previous = structuredClone(plan.state);
  }
  assert.equal(messages.length, 64);
});

test('parallel assignments stay whole until all settled; delayed returns survive settlement and restart', () => {
  const call = id => ({ role: 'assistant', content: [{ type: 'toolCall', id, name: 'assign_task' }] });
  const result = id => ({ role: 'toolResult', toolCallId: id, toolName: 'assign_task' });
  const messages = [user('constraint'), call('a'), result('a'), call('b'), result('b'),
    answer('x'.repeat(2500)), user('late B'), user('current')];
  const previous = { ...emptyWindow(), starts: [1, 7] };
  const partial = prepare(history(messages), 8, previous, { completed: [1, 7], settled: [4] }).plan();
  assert.deepEqual(partial.messages, messages);
  messages.push(user('late A'));
  const final = prepare(history(messages), 9, structuredClone(partial.state),
    { completed: [1, 7, 8], settled: [2, 4] }).plan();
  assert.deepEqual(final.messages, [messages[0], ...messages.slice(6)]);
  assert.deepEqual(final.state.assignments, []);
  assert.throws(() => prepare(history([user('a'), call('x'), user('now')]), 3,
    { ...emptyWindow(), starts: [1] }, { completed: [1], settled: [2] }).plan(), /tool/);
});

test('recovery requires live scope and revision, exact immutable view and one preparation', () => {
  const view = history([user('active')]);
  const previous = emptyWindow();
  for (const change of [{ session: 'other' }, { conversationId: 2 }, { revision: 'r2' }]) {
    const f = prepare(view, 1, previous);
    assert.throws(() => assertRecoveryCurrent(f.recovery));
    f.plan();
    assertRecoveryCurrent(f.recovery);
    assert.throws(() => f.plan());
    Object.assign(f.live, change);
    assert.throws(() => assertRecoveryCurrent(f.recovery));
    Object.assign(f.live, scope);
    assert.throws(() => assertRecoveryCurrent(f.recovery));
  }
  for (const mutate of [f => f.evidence.completed.push(1), () => previous.inputs.push(1),
    () => view.entries[0].id++, () => view.messages[0].content += '!']) {
    const f = prepare(view, 1, previous);
    mutate(f);
    assert.throws(() => f.plan(), /recovery/);
  }
  const clean = history([user('active')]);
  const f = prepare(clean, 1, emptyWindow());
  assert.throws(() => f.plan(structuredClone(clean)));
  assert.throws(() => f.plan(clean, emptyWindow()));
  assert.throws(() => f.plan(clean, undefined, f.evidence));
  assert.throws(() => f.plan(clean, undefined, { ...f.recovery }));
  assert.throws(() => prepare(clean, 1, emptyWindow(), { conversationId: 2 }));
  assert.throws(() => f.plan(), /recovery/);
  const fresh = prepare(clean, 1, emptyWindow());
  fresh.plan();
  clean.messages[0].content = 'edited';
  assert.throws(() => assertRecoveryCurrent(fresh.recovery));
});

test('refuse wrong kinds, unknown IDs, current IDs and inconsistent dispositions', () => {
  const view = history([user('old'), answer('answer'), user('current')]);
  for (const facts of [{ superseded: [2] }, { refused: [3] }, { completed: [3] }, { settled: [2] },
    { refused: [1], superseded: [1] }, { superseded: [1, 1] }, { completed: [], refused: [1] }]) {
    assert.throws(() => prepare(view, 3, { ...emptyWindow(), starts: [1] }, { completed: [1], ...facts }).plan(), /recovery/);
  }
});

test('lost or substituted refusal evidence cannot silently replay a rejected request', () => {
  const view = history([user('never dispatched'), user('next'), user('another')]);
  const prior = prepare(history(view.messages.slice(0, 2)), 2, { ...emptyWindow(), starts: [1] },
    { completed: [1], refused: [1] }).plan();
  for (const refused of [[], [2]]) {
    assert.throws(() => prepare(view, 3, prior.state, { completed: [1, 2], refused }).plan(), /recovery/);
  }
  const later = prepare(view, 3, prior.state, { completed: [1, 2], refused: [1] }).plan();
  assert.deepEqual(later.messages, view.messages.slice(1));
});

test('stock Durable context keeps the system baseline and the retired original remains retrievable', async () => {
  const { MemoryStorage } = await import('@earendil-works/pi-durable');
  const { deriveContext } = await import(new URL('./harness/context.js', import.meta.resolve('@earendil-works/pi-durable')));
  const store = new MemoryStorage();
  const messages = [user('original oversized request'.padEnd(5000, 'x')), { role: 'system', content: 'active' }, user('next')];
  const writes = messages.map((message, i) => ({ type: 'entry', value: {
    conversationId: 1, id: i + 2, ...(message.role === 'system' ? { kind: 'pi.system' } : person), model: [message],
  } }));
  store.prepareCommit([{ type: 'conversation', value: { id: 1 } }, ...writes]).apply();
  const view = await deriveContext(store, 1, { tail: 4 });
  const proof = prepare(view, 4, { ...emptyWindow(), starts: [2] }, { completed: [2], refused: [2] });
  const next = proof.plan();
  assert.deepEqual(next.messages, messages.slice(1));
  assertRecoveryCurrent(proof.recovery);
  assert.deepEqual((await store.entry(1, 2, {})).entry.model, [messages[0]]);
  assert.equal((await store.scanEntries({ conversationId: 1 }, 10)).items.length, 3);
});

test('trusted missed boundary keeps the shortest whole-run suffix and never moves a retired cursor back', () => {
  const view = history([answer('a'.repeat(2200)), answer('small'), user('next')]);
  const facts = { completed: [1, 2] };
  const cut = prepare(view, 3, { ...emptyWindow(), starts: [1] }, facts).plan();
  assert.deepEqual(cut.state.starts, [2, 3]);
  assert.deepEqual(cut.messages, view.messages.slice(1));
  assert.equal(cut.after, Math.ceil(Buffer.byteLength(JSON.stringify(view.messages.slice(1))) / 4));
  const later = prepare(view, 3, cut.state, facts, { ...model, contextWindow: 9999 }).plan();
  assert.deepEqual(later.messages, cut.messages);
  assert.deepEqual(later.state.starts, [2, 3]);
});

test('a trusted refusal cannot erase a worker return, drawn input or ambiguous author', () => {
  for (const author of ['agent', 'subagent', 'conversation', 'plugin', 'unknown', undefined]) {
    const view = history([user('return'), user('now')]);
    view.entries[0].data.author = { kind: author, person: 'owner' };
    assert.throws(() => prepare(view, 2, { ...emptyWindow(), starts: [1] },
      { completed: [1], refused: [1] }).plan(), /recovery/);
  }
  const view = history([user('question answer'), user('now')]);
  view.entries[0].kind = 'other.drawn';
  assert.throws(() => prepare(view, 2, { ...emptyWindow(), starts: [1] },
    { completed: [1], refused: [1] }).plan(), /recovery/);
});

test('equivalent dense arrays survive V8 layout changes at preparation and dispatch', async () => {
  const { serialize } = await import('node:v8');
  const view = history([user('original')]);
  const f = prepare(view, 1, emptyWindow());
  function relayout(array) {
    const before = serialize(array), saved = array[0];
    delete array[0];
    array[0] = saved;
    assert.notDeepEqual(serialize(array), before, 'exercise different V8 encodings');
    assert.deepEqual(array, [saved]);
  }
  relayout(view.messages);
  f.plan();
  relayout(view.contributions[0]);
  assertRecoveryCurrent(f.recovery);
  view.messages[0].content = 'different';
  assert.throws(() => assertRecoveryCurrent(f.recovery), /recovery/);
});

test('refuse non-data structures without executing accessors or proxy traps', () => {
  let calls = 0;
  for (const extra of [new Date(), new Map(), new Set(), new Uint8Array(2), [1,,3], NaN,
    Object.defineProperty({}, 'hidden', { value: 1 }), { [Symbol()]: 1 },
    { get value() { calls++; return 1; } }, new Proxy({}, { ownKeys() { calls++; return []; } })]) {
    const view = history([user('ok')]);
    view.entries[0].extra = extra;
    assert.throws(() => prepare(view, 1, emptyWindow()), /recovery/);
  }
  assert.equal(calls, 0);
  const view = history([user('ok')]);
  const f = prepare(view, 1, emptyWindow());
  f.plan();
  Object.defineProperty(view.messages[0], 'content', { get() { calls++; return 'ok'; } });
  assert.throws(() => assertRecoveryCurrent(f.recovery), /recovery/);
  assert.equal(calls, 0);
});

test('a detached message with identical values breaks contribution identity at dispatch', () => {
  const view = history([user('same')]);
  const f = prepare(view, 1, emptyWindow());
  f.plan();
  view.messages[0] = structuredClone(view.messages[0]);
  assert.throws(() => assertRecoveryCurrent(f.recovery), /recovery/);
});

test('preflight rejects restored drift, getters and proxies before any view inspection and consumes failures', () => {
  for (const field of ['head', 'edits', 'messages', 'content', 'entries', 'ordinary head', 'extra messages']) {
    const view = history([user('ok')]), previous = emptyWindow(), messages = view.messages;
    const f = prepare(view, 1, previous);
    let calls = 0;
    const target = field === 'edits' ? view.entries[0] : field === 'content' ? messages[0] : view;
    const key = field === 'ordinary head' ? 'head' : field;
    const original = Object.getOwnPropertyDescriptor(target, key);
    const restore = () => original ? Object.defineProperty(target, key, original) : delete target[key];
    let supplied = messages;
    const traps = { get(t, k) { calls++; return Reflect.get(t, k); }, ownKeys(t) { calls++; return Reflect.ownKeys(t); } };
    if (field === 'entries') view.entries = new Proxy(view.entries, traps);
    else if (field === 'ordinary head') view.head = 1;
    else if (field === 'extra messages') supplied = new Proxy(messages, traps);
    else Object.defineProperty(target, key, { configurable: true, enumerable: true,
      get() { calls++; restore(); return original?.value; } });
    assert.throws(() => projectWindow(view, supplied, 1, previous, { inputs: [], recovery: f.recovery }, model), /recovery/, field);
    assert.equal(calls, 0, field);
    restore();
    assert.throws(() => f.plan(), /recovery/, field);
    assert.throws(() => assertRecoveryCurrent(f.recovery), /recovery/, field);
  }
});

test('final recovery check binds the detached plan as well as native history', () => {
  const view = history([user('ok')]);
  const f = prepare(view, 1, emptyWindow());
  const plan = f.plan();
  assertRecoveryCurrent(f.recovery);
  plan.messages[0] = user('replacement');
  assert.equal(view.messages[0].content, 'ok');
  assert.throws(() => assertRecoveryCurrent(f.recovery), /recovery/);
  plan.messages[0] = view.messages[0];
  assert.throws(() => assertRecoveryCurrent(f.recovery), /recovery/);
});

test('marks require own data fields; getters, inherited fields and proxy traps never run', () => {
  for (const kind of ['getter', 'restore', 'proxy', 'inherited', 'inputs', 'no proof', 'nested proxy']) {
    const view = history([user('ok')]), previous = emptyWindow();
    const { recovery } = prepare(view, 1, previous);
    let calls = 0;
    function trap() { calls++; throw Error('unexpected trap'); }
    const traps = { get: trap, getPrototypeOf: trap, getOwnPropertyDescriptor: trap, ownKeys: trap };
    let marks = { inputs: [], recovery };
    if (kind === 'proxy') marks = new Proxy(marks, traps);
    else if (kind === 'nested proxy') marks.inputs = new Proxy([], traps);
    else if (kind === 'inherited') marks = Object.create({ get recovery() { return trap(); } },
      { inputs: { value: [], enumerable: true } });
    else if (kind === 'inputs' || kind === 'no proof') {
      if (kind === 'no proof') delete marks.recovery;
      Object.defineProperty(marks, 'inputs', { get: trap });
    } else Object.defineProperty(marks, 'recovery', { get() {
      calls++;
      if (kind === 'restore') Object.defineProperty(marks, 'recovery', { value: recovery });
      return recovery;
    } });
    assert.throws(() => projectWindow(view, view.messages, 1, previous, marks, model), /recovery/, kind);
    assert.equal(calls, 0, kind);
  }
});
