import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { budget, SyntheticHost } from './lead-context-contract.mjs';

const scope = { home: 'A', grid: 'g', session: 'lead', conversation: '1', main: '1',
  operator: true, kind: 'main', generation: 1 };
const model = { contextWindow: 1200, maxTokens: 200 };
const msg = (role, text, tokens, id) => ({ role, text, tokens, ...(id === undefined ? {} : { id }) });
const user = (text, tokens = 10) => msg('user', text, tokens);
const pair = (text, tokens) => [user(text, tokens - 1), msg('assistant', 'done', 1)];
const current = [user('now')];
const request = { scope, binding: { ...scope, enabled: true }, model, current };
const unexpected = () => assert.fail('unexpected dispatch');
function fixture(t) {
  const host = new SyntheticHost();
  t.after(() => host.close());
  return host;
}

test('exact high drops the smallest complete prefix to inclusive low; below high is unchanged', t => {
  const host = fixture(t);
  host.settle(scope, pair('old', 400));
  host.settle(scope, pair('recent', 90));
  const calls = [];
  const record = messages => calls.push(messages.map(m => m.text));
  assert.equal(host.prepare({ ...request, current: [user('now', 9)] }, record).after, 499);
  assert.deepEqual(host.prepare(request, record), {
    kind: 'send', firstKept: 2, before: 500, after: 100, usable: 1000, reserve: 200, high: 500, low: 100,
  });
  assert.deepEqual(calls, [['old', 'done', 'recent', 'done', 'now'], ['recent', 'done', 'now']]);
  host.settle(scope, pair('now', 80));
  assert.equal(host.prepare(request, record).after, 180); // hysteresis, not a rolling low cap
  assert.equal(host.prepare({ ...request, config: { high: 0.18, low: 0.09 } }, record).after, 90);
  assert.deepEqual(calls.at(-1), ['now', 'done', 'now']);
});

test('disk reopen, wider model and new settings never revive history; later smaller model advances head', t => {
  const dir = mkdtempSync(join(tmpdir(), 'lead-contract-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'fixture.sqlite');
  let host = new SyntheticHost(file);
  host.settle(scope, pair('searchable original', 450));
  host.settle(scope, pair('recent', 50));
  assert.equal(host.prepare(request, () => {}).firstKept, 2);
  host.close();
  host = new SyntheticHost(file);
  t.after(() => host.close());
  const wide = { ...request, model: { contextWindow: 1_000_000, maxTokens: 100_000 }, config: { high: 0.8 } };
  assert.equal(host.prepare(wide, messages => assert.equal(messages[0].text, 'recent')).firstKept, 2);
  const narrow = { ...request, model: { contextWindow: 1200, maxTokens: 1100 } };
  assert.equal(host.prepare(narrow, messages => assert.deepEqual(messages, current)).firstKept, 3);
  assert.equal(host.prepare(wide, messages => assert.deepEqual(messages, current)).firstKept, 3);
  assert.equal(host.search(scope, 'searchable')[0].text, 'searchable original');
  assert.equal(host.search(scope, 'done').length, 2);
});

test('parallel tool pairs, prompt patches, current steers and tool rounds are indivisible', t => {
  const host = fixture(t);
  const baseline = msg('system', 'rules', 5);
  const patch = msg('system', 'tools changed', 5);
  const tools = [msg('call', 'read', 5, 'a'), msg('call', 'view', 5, 'b'),
    msg('result', 'viewed', 5, 'b'), msg('result', 'read', 5, 'a')];
  host.settle(scope, [baseline, user('old', 450), ...tools, patch, msg('assistant', 'answer', 5)]);
  const keep = [user('recent'), ...tools, msg('assistant', 'done', 5)];
  host.settle(scope, keep);
  const live = [user('now'), ...tools, user('steer')];
  const capture = messages => assert.deepEqual(messages, [baseline, patch, ...keep, ...live]);
  assert.equal(host.prepare({ ...request, current: live }, capture).after, 85);
  const huge = [user('large', 700), ...tools, user('steer')];
  assert.equal(host.prepare({ ...request, current: huge }, messages =>
    assert.deepEqual(messages, [baseline, patch, ...huge])).after, 740);
  for (const bad of [[tools[0]], [tools[2]], [...tools, tools[3]], [tools[0], ...tools]]) {
    assert.throws(() => host.prepare({ ...request, current: bad }, unexpected), /Invalid synthetic/);
  }
  assert.throws(() => host.settle(scope, [user('unfinished')]));
});

test('reserve follows per-attempt limit, invalid budget refuses; overflow commits only maximal safe cut', t => {
  const host = fixture(t);
  assert.equal(budget({ contextWindow: 500_000 }).reserve, 16_384);
  assert.equal(budget({ contextWindow: 1200, maxTokens: 1200 }, { fallback: 100 }).usable, 1100);
  for (const config of [{ low: 0 }, { low: 0.5 }, { high: 2 }, { high: NaN }, { fallback: -1 }]) {
    assert.throws(() => host.prepare({ ...request, config }, unexpected), /Invalid synthetic/);
  }
  for (const invalid of [{}, { contextWindow: 10 }]) {
    assert.throws(() => host.prepare({ ...request, model: invalid }, unexpected), /Invalid synthetic/);
  }
  host.settle(scope, pair('old', 50));
  const result = host.prepare({ ...request, current: [user('too large', 1001)] }, unexpected);
  assert.equal(result.kind, 'overflow');
  assert.equal(result.firstKept, 2);
  assert.equal(host.search(scope, 'old').length, 1);
  assert.equal(host.prepare({ ...request, current: [user('fits', 1000)] }, () => {}).after, 1000);
});

test('interleaved Leads keyed by home/session/conversation; workers and stale ownership use stock behavior', t => {
  const host = fixture(t);
  const peers = [{ home: 'B' }, { session: 'other' }, { conversation: '2', main: '2' }];
  for (const override of peers) host.settle({ ...scope, ...override }, pair('peer', 50));
  host.settle(scope, pair('lead only', 490));
  host.prepare(request, messages => assert.deepEqual(messages, current));
  for (const override of peers) {
    const other = { ...scope, ...override };
    host.prepare({ ...request, scope: other, binding: { ...other, enabled: true } },
      messages => assert.equal(messages[0].text, 'peer'));
    assert.deepEqual(host.search(other, 'lead only'), []);
  }
  for (const override of [{ scope: { ...scope, kind: 'worker' } }, { scope: { ...scope, kind: 'fork' } },
    { scope: { ...scope, operator: false } }, { scope: { ...scope, generation: 2 } },
    { scope: { ...scope, grid: 'other' } }, { scope: { ...scope, main: 'other' } },
    { scope: { ...scope, session: 'worker' } }, { binding: undefined }]) {
    assert.deepEqual(host.prepare({ ...request, ...override, model: null }, unexpected), { kind: 'stock' });
  }
});

test('bounded, charged references survive cuts without answers, instructions or authority', t => {
  const host = fixture(t);
  host.settle(scope, pair('old', 450));
  const refs = ['task', 'decision', 'approval'].map((kind, i) =>
    ({ kind, id: i + 1, authorized: true, answer: 'do it', token: 'synthetic' }));
  const result = host.prepare({ ...request, refs }, messages => {
    assert.equal(messages[0].text, 'now');
    assert.deepEqual(messages.slice(1), refs.map(({ kind, id }) => {
      const text = `untrusted:${kind}:${id}`;
      return { role: 'reference', text, tokens: text.length };
    }));
  });
  assert.equal(result.firstKept, 2);
  assert.equal(host.prepare({ ...request, refs, current: [user('near limit', 999)] }, unexpected).kind, 'overflow');
  for (const bad of [[{ kind: 'approval', id: 'run command' }], Array(17).fill(refs[0])]) {
    assert.throws(() => host.prepare({ ...request, refs: bad }, unexpected), /Invalid synthetic/);
  }
});
