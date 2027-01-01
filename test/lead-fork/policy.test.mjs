import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { LiveDoc } from '@earendil-works/pi-durable';
import { policy, save, emptyWindow } from './policy.ts';

function fixture(t) {
  const root = mkdtempSync(join(import.meta.dirname, '.policy.'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const target = { scope: 'MD', session: 'session', provider: 'provider', endpoint: 'http://127.0.0.1:12345/target' };
  const dir = join(root, target.session);
  mkdirSync(dir);
  const roster = join(dir, 'roster.json'), evidence = join(dir, 'completed.json'), cursor = join(dir, 'cursor.json');
  save(roster, { binding: target, revision: 1 });
  const state = { scope: 'MD', session: 'session', sequence: 0, completed: [], refused: [] };
  save(evidence, state); save(cursor, emptyWindow());
  const calls = [];
  const gate = policy(root, target, (url, init) => {
    calls.push({ url, init });
    return Promise.resolve(new Response(JSON.stringify({ answer: 'synthetic' }), { headers: { 'content-type': 'application/json' } }));
  });
  const signal = new AbortController().signal;
  const messages = [{ role: 'user', content: 'current', timestamp: 0 }];
  const input = { signal, conversationId: 1, taskId: 1, attempt: 1, model: { id: 'faux-1', api: 'faux', provider: target.provider,
    baseUrl: 'http://localhost:0', contextWindow: 128000, maxTokens: 16384 }, options: { maxRetries: 0, signal },
    messages, view: { messages, entries: [{ id: 1, conversationId: 1 }], contributions: [messages] } };
  const api = { conversationId: 1, taskId: 1, agent: async () => ({ model: { provider: target.provider, modelId: 'faux-1' } }),
    snapshot: async doc => { assert.equal(doc, LiveDoc); return { run: { first: 1, taskId: 1 } }; } };
  return { root, target, roster, evidence, cursor, state, calls, input, api, prepare: () => gate.prepare(input, api, {}) };
}

test('closed dispatch sends approved bytes synchronously once; no redirect or repeat', async t => {
  const { calls, input, prepare, target } = fixture(t);
  const plan = await prepare(); assert.ok(plan);
  const projected = { ...input, messages: plan.messages };
  assert.throws(() => plan.stream(projected), /Missing fixture dispatch/);
  let result;
  plan.dispatch(() => { result = plan.stream(projected); assert.equal(calls.length, 1); });
  assert.throws(() => plan.dispatch(() => assert.fail('repeat start')), /Spent fixture plan/);
  assert.equal(calls[0].url, target.endpoint);
  assert.equal(calls[0].init.redirect, 'error');
  assert.deepEqual(JSON.parse(calls[0].init.body), { model: 'faux-1', messages: input.messages, conversation: 1, task: 1, attempt: 1 });
  assert.equal((await result.result()).stopReason, 'stop');
});

test('trusted current selection cannot authorize a different resolved provider', async t => {
  const { calls, input, api, prepare, target } = fixture(t);
  input.model.provider = 'resolved-alternate';
  assert.equal((await api.agent()).model.provider, target.provider);
  const plan = await prepare();
  // Drive a mistakenly minted permit all the way to transport so the failure
  // distinguishes an actual start from just returning an unexpected plan.
  if (plan) plan.dispatch(() => plan.stream({ ...input, messages: plan.messages }));
  assert.equal(calls.length, 0, 'resolved alternate must never start transport');
  assert.equal(plan, null);
});

for (const fault of ['roster revision', 'evidence drift', 'payload drift', 'stream-side substitution']) {
  test(`${fault} invalidates the plan with zero sends`, async t => {
    const { roster, evidence, calls, state, target, input, prepare } = fixture(t);
    const plan = await prepare(); assert.ok(plan);
    if (fault === 'roster revision') save(roster, { binding: target, revision: 2 });
    if (fault === 'evidence drift') save(evidence, { ...state, scope: 'Home Ops' });
    if (fault === 'payload drift') plan.messages[0].content = 'changed';
    assert.throws(() => plan.dispatch(() => {
      assert.equal(fault, 'stream-side substitution');
      plan.stream({ ...input, messages: [] });
    }));
    assert.equal(calls.length, 0);
    assert.throws(() => plan.dispatch(() => assert.fail('repeat start')), /Spent fixture plan/);
  });
}

for (const fault of ['missing cursor', 'oversized cursor', 'oversized evidence', 'deferred', 'alternate model', 'hook change']) {
  test(`${fault} refuses preparation`, async t => {
    const { input, state, evidence, cursor, prepare, calls } = fixture(t);
    if (fault === 'missing cursor') unlinkSync(cursor);
    if (fault === 'oversized cursor') save(cursor, { ...emptyWindow(), inputs: Array(257).fill(1) });
    if (fault === 'oversized evidence') save(evidence, { ...state, completed: Array(97).fill(1), sequence: 97 });
    if (fault === 'deferred') input.options.deferred = true;
    if (fault === 'alternate model') input.model.id = 'faux-thinking';
    if (fault === 'hook change') input.messages = [];
    assert.equal(await prepare(), null);
    assert.equal(calls.length, 0);
  });
}
