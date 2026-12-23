import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { BACKGROUND_CONTEXT, ThingsList } from '@earendil-works/pi-roam/v1';
import { withChordHost } from '@earendil-works/pi-roam/v1/worker';
import { InterfaceHarnessParts } from '@earendil-works/pi-roam/v1/worker/harness';
import { CompatibleKind, ModelProvider } from '@earendil-works/pi-roam/v1/providers';
import worker from './plugin/worker.ts';
import { request, answers } from './plugin/decisions.ts';

const args = { state: { tag: ['one', 2, null] }, questions: {
  route: { type: 'choice', instructions: 'Pick', criteria: { a: 'Accept', b: 'Bounce' } },
  rank: { type: 'score', instructions: 'Grade', criteria: ['bad', 'good'] },
  ok: { type: 'bool', instructions: 'Valid?', criteria: { true: 'Yes', false: 'No' } },
} };
const result = { answers: [
  { name: 'ok', type: 'predicate', probability: 0.9 },
  { name: 'rank', type: 'score', score: 0.4, confidence: 0.2 },
  { name: 'route', type: 'choice', choice: 'a', confidence: 0.6,
    probabilities: [{ value: 'a', probability: 0.6 }, { value: 'b', probability: 0.4 }] },
] };

test('closed request and answer validation; no partial classifications', () => {
  for (const bad of [{ url: 'https://other.invalid' }, { model: 'chat' }, { headers: {} }, { state: [] }, { questions: {} },
    { questions: { 'bad\nid': { type: 'bad', criteria: {} } } },
    { questions: { one: { ...args.questions.route, criteria: { x: '' } } } },
    { questions: { one: { ...args.questions.rank, criteria: ['x'] } } }]) {
    assert.throws(() => request({ ...args, ...bad }));
  }
  const [ok, rank, route] = result.answers;
  for (const invalid of [[ok], [ok, ok, route], [ok, rank, { ...route, choice: 'other' }],
    [ok, rank, { ...route, probabilities: [] }], [ok, rank, { ...route, probabilities: Array(2).fill(route.probabilities[0]) }],
    [{ ...ok, probability: 2 }, rank, route], [ok, { ...rank, score: -1 }, route], [ok, { ...rank, score: 2 }, route],
    [ok, rank, { name: 'route', type: 'refusal' }]]) assert.throws(() => answers(args, { answers: invalid }));
});

test('worker requires current Use of the admin proxy, rereads its key and returns only typed answers', async t => {
  let part;
  worker.setup({}, { contribute(registry, [entry]) {
    assert.equal(registry, InterfaceHarnessParts);
    assert.equal(entry.interface, ModelProvider.identity);
    part = entry.part;
  } });
  const held = { kind: CompatibleKind.name, thing: 'id', granted: new Set(['use']),
    ref: { granted: new Set(['use']), state: { value: { kind: 'live' } } } };
  const objects = { here: { info: { value: { workspace: 'session' } } } };
  assert.deepEqual(part([], objects), {});
  assert.deepEqual(part([{ ...held, granted: new Set() }], objects), {});
  const { ownNamespace, tools: [tool] } = part([held], objects);
  assert.equal(ownNamespace, 'manolo__decisions');
  assert.equal(tool.name, 'manolo__decisions__classify');
  assert.equal(tool.replay, 'unsafe');
  const row = { name: 'manolo-model-proxy', thing: 'id', ticks: ['use'], hidden: false,
    kept: { layer: 'admin', file: 'models.json', keeper: 'pi.providers' } };
  let current = row;
  const context = withChordHost({ root: fn => fn({ get: async (contract, params) => {
    assert.equal(contract, ThingsList);
    assert.deepEqual(params, { workspace: 'session', kind: CompatibleKind.name, from: '' });
    return { list: { watch: async () => ({ value: { rows: [current] }, stop() {} }) } };
  } }) }, BACKGROUND_CONTEXT);
  const invoke = () => tool.execute(args, {}, context);
  let key = 'mock-key';
  const read = t.mock.method(fs, 'readFile', async () => key + '\n');
  syncBuiltinESMExports();
  t.after(() => { read.mock.restore(); syncBuiltinESMExports(); });
  const send = t.mock.method(globalThis, 'fetch', async () => Response.json({ ...result, debug: key }));
  for (const change of [{ kept: null }, { kept: { ...row.kept, layer: 'pi' } }, { hidden: true }, { ticks: [] }, { thing: 'other' }]) {
    current = { ...row, ...change };
    await assert.rejects(invoke, /unavailable/);
  }
  current = row;
  held.ref.granted.clear();
  await assert.rejects(invoke, /unavailable/);
  held.ref.granted.add('use');
  assert.equal(read.mock.callCount(), 0);
  for (key of ['first', 'rotated']) {
    const reply = await invoke();
    assert.deepEqual(reply.structuredOutput, { ok: { type: 'bool', probability: 0.9 },
      rank: { type: 'score', score: 0.4, confidence: 0.2 },
      route: { type: 'choice', choice: 'a', confidence: 0.6, probabilities: { a: 0.6, b: 0.4 } } });
    assert.ok(!JSON.stringify(reply).includes(key));
    assert.equal(read.mock.calls.at(-1).arguments[0], '/etc/manolo-model/api-key');
    const [url, options] = send.mock.calls.at(-1).arguments;
    assert.equal(url, 'http://model-proxy.ai.svc.cluster.local:8317/v1/decisions');
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.authorization, `Bearer ${key}`);
    assert.deepEqual(JSON.parse(options.body), { model: 'opencode-go/jev-1.16', input: JSON.stringify(args.state), questions: [
      { name: 'route', type: 'choice', instructions: 'Pick', choices: [{ value: 'a', description: 'Accept' }, { value: 'b', description: 'Bounce' }] },
      { name: 'rank', type: 'score', instructions: 'Grade', levels: [{ label: 'bad' }, { label: 'good' }] },
      { name: 'ok', type: 'predicate', instructions: 'Valid?\n\nTrue means: Yes\nFalse means: No' },
    ] });
  }
  send.mock.mockImplementation(async () => new Response(key, { status: 403 }));
  await assert.rejects(invoke, { message: 'Jev classification failed' });
  send.mock.mockImplementation(async () => { throw Error(key); });
  await assert.rejects(invoke, { message: 'Jev classification failed' });
  key = '';
  await assert.rejects(invoke, { message: 'Jev classification failed' });
  assert.equal(send.mock.callCount(), 4);
});
