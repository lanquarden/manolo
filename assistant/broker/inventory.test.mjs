import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inventoryTrial } from './inventory/synthetic.mjs';

const a = 'a'.repeat(26), b = 'b'.repeat(26), hidden = 'h'.repeat(26);
const item = (vault, id = 'i', publicLabel = 'Example') => ({
  vault: { id: vault }, id: id.repeat(26), publicLabel, version: 1,
  fields: [{ value: 'PRIVATE' }], notesPlain: 'PRIVATE', urls: [{ href: 'PRIVATE' }],
});
function fixture(home = 'first') {
  const access = { home, epoch: 1, shared: [a, b], revision: 1, owner: true };
  const rows = new Map([[a, [item(a)]], [b, []], [hidden, [item(hidden, 'x', 'PRIVATE')]]]);
  const calls = [];
  const connect = (vault) => {
    calls.push(vault);
    return { revision: 1, items: rows.get(vault) };
  };
  const trial = inventoryTrial(home, () => access, connect, 'isolated-test');
  return { ...trial, access, rows, calls };
}
const edit = (owner, vault, id, policy) => owner.apply(owner.preview(vault, id, policy));

test('discover only shared metadata, including fallback Deny; no provider diagnostics', () => {
  const { agent, calls, rows, owner } = fixture();
  const page = agent.list_secrets();
  const ref = page.items[0].ref;
  assert.match(ref, /^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(page, { items: [{ name: 'Example', ref, policy: 'Deny', source: 'fallback' }], next: null });
  assert.deepEqual(calls, [a, b]);
  assert.throws(() => owner.preview(hidden, null, 'Allow'), /unavailable/);
  assert.ok(!calls.includes(hidden));
  Object.defineProperty(rows.get(a)[0], 'publicLabel', { get() { throw Error('PRIVATE'); } });
  assert.throws(() => agent.list_secrets(), { message: 'unavailable' });
});

test('new items inherit; duplicate titles, rename and move never select policy by name', () => {
  const { rows, owner, agent, recheck } = fixture();
  const [original] = rows.get(a);
  edit(owner, a, null, 'Ask');
  edit(owner, a, original.id, 'Allow');
  rows.get(a).push(item(a, 'j'));
  const list = () => agent.list_secrets().items;
  const [one, two] = list();
  assert.notEqual(one.ref, two.ref);
  assert.deepEqual(list().map(x => [x.policy, x.source]), [['Allow', 'item'], ['Ask', 'vault']]);
  original.publicLabel = 'Renamed';
  assert.deepEqual(list()[0], { ...one, name: 'Renamed' });
  edit(owner, a, original.id, 'Inherit');
  edit(owner, a, null, 'Deny');
  assert.deepEqual(list()[0], { ...one, name: 'Renamed', policy: 'Deny', source: 'vault' });
  edit(owner, a, original.id, 'Allow');
  rows.get(a).shift();
  rows.get(b).push(item(b));
  assert.equal(list()[1].source, 'fallback');
  assert.throws(() => recheck(one.ref), /unavailable/);
});

test('bounded pages and opaque references are scoped; no stale continuation or replay after revision', () => {
  const { rows, agent, owner, recheck } = fixture();
  rows.get(b).push(item(b));
  const page = agent.list_secrets(1);
  const { ref } = page.items[0];
  const second = agent.list_secrets(1, page.next);
  assert.equal(second.next, null);
  assert.notEqual(second.items[0].ref, ref);
  const other = fixture('second');
  assert.throws(() => other.recheck(ref), /unavailable/);
  assert.throws(() => other.agent.list_secrets(1, page.next), /unavailable/);
  for (const limit of [0, -1, 101, 1.5, '2']) assert.throws(() => agent.list_secrets(limit));
  edit(owner, a, null, 'Allow');
  assert.throws(() => agent.list_secrets(1, page.next), /unavailable/);
  assert.equal(recheck(ref).policy, 'Allow');
  const pending = recheck(ref).revision;
  rows.get(a)[0].version++;
  assert.throws(() => recheck(ref, pending), /unavailable/);
});

test('owner-only preview, compare-and-set, revocation and invalidation even across policy ABA', () => {
  const { owner, agent, access, rows, recheck } = fixture();
  const { ref } = agent.list_secrets().items[0];
  assert.deepEqual(Object.keys(agent), ['list_secrets']);
  const preview = owner.preview(a, null, 'Ask');
  assert.deepEqual(preview.affected, [{ name: 'Example', ref, before: 'Deny', after: 'Ask', from: 'fallback', to: 'vault' }]);
  assert.throws(() => owner.apply({ ...preview, policy: 'Allow' }));
  access.owner = false;
  assert.throws(() => owner.apply(preview));
  assert.throws(() => owner.preview(a, null, 'Allow'));
  access.owner = true;
  const stale = owner.preview(a, null, 'Ask');
  edit(owner, a, null, 'Ask');
  assert.throws(() => owner.apply(stale));
  const ask = recheck(ref);
  assert.equal(ask.policy, 'Ask');
  edit(owner, a, null, 'Deny');
  edit(owner, a, null, 'Ask');
  assert.throws(() => recheck(ref, ask.revision));
  const next = owner.preview(a, null, 'Allow');
  rows.get(a).push(item(a, 'j'));
  assert.throws(() => owner.apply(next));
  assert.throws(() => owner.preview(a, null, 'Inherit'));
  assert.throws(() => owner.preview(a, 'missing', 'Allow'));
});

test('stale Connect, revoked shares, wrong home or generation and ambiguous metadata fail closed', () => {
  for (const change of [
    ({ access }) => access.revision++,
    ({ access }) => access.shared = [b],
    ({ access }) => access.home = 'second',
    ({ access }) => access.epoch++,
    ({ rows }) => rows.get(a).push(item(a)),
    ({ rows }) => rows.set(a, [item(b)]),
    ({ rows }) => rows.get(a)[0].state = 'ARCHIVED',
    ({ rows }) => rows.delete(a),
  ]) {
    const f = fixture();
    edit(f.owner, a, null, 'Allow');
    const { ref } = f.agent.list_secrets().items[0];
    change(f);
    assert.throws(() => f.recheck(ref), /unavailable/);
    try { assert.equal(f.agent.list_secrets().items.length, 0); }
    catch (error) { assert.equal(error.message, 'unavailable'); }
  }
});

test('no disclosure after share withdrawal during enumeration or from a URL label', () => {
  const access = { home: 'first', epoch: 1, revision: 1, shared: [a] };
  const trial = inventoryTrial('first', () => access, () => {
    access.shared = [];
    return { items: [item(a)], revision: 1 };
  }, 'isolated-test');
  assert.throws(() => trial.agent.list_secrets(), { message: 'unavailable' });
  const { agent, rows } = fixture();
  rows.set(a, [item(a, 'i', 'https://example.invalid/PRIVATE')]);
  assert.throws(() => agent.list_secrets(), { message: 'unavailable' });
});
