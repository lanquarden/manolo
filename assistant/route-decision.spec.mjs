import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { BACKGROUND_CONTEXT, ThingsList } from '@earendil-works/pi-roam/v1';
import { CompatibleKind } from '@earendil-works/pi-roam/v1/providers';
import { decide } from './plugin/route-decision.ts';

const input = {
  prompt: 'Prefer the smallest model',
  worktree: 'Isolate edits',
  goal: 'Fix tests',
  transcript: 'private',
  candidates: [{ project: 'Example', machine: 'Local', model: 'Small', id: 'private' }],
};
const route = {
  name: 'route',
  type: 'choice',
  choice: '0',
  confidence: 0.9,
  probabilities: [
    { value: '0', probability: 0.8 },
    { value: 'unclear', probability: 0.2 },
  ],
};
const tree = { name: 'worktree', type: 'predicate', probability: 0.9 };
function fixture(t) {
  const row = {
    name: 'manolo-model-proxy',
    kind: CompatibleKind.name,
    thing: 'id',
    ticks: ['read'],
    hidden: false,
    kept: { layer: 'admin', file: 'models.json', keeper: 'pi.providers' },
  };
  const ref = {
    state: { value: { kind: 'live' } },
    granted: new Set(['read']),
    info: { value: { status: 'signedIn' } },
  };
  const stop = t.mock.fn();
  const ctx = {
    ...BACKGROUND_CONTEXT,
    principal: { kind: 'person', signIn: 'owner' },
    async get(contract, params) {
      if (contract === ThingsList) {
        assert.deepEqual(params, { workspace: 'home', kind: CompatibleKind.name, from: '' });
        return { list: { watch: async () => ({ value: { rows: [row] }, stop }) } };
      }
      assert.equal(contract, CompatibleKind.contract);
      assert.deepEqual(params, { workspace: 'home', thing: 'id' });
      return ref;
    },
  };
  const read = t.mock.method(fs, 'readFile', async () => 'mock-secret\n');
  syncBuiltinESMExports();
  t.after(() => {
    read.mock.restore();
    syncBuiltinESMExports();
  });
  const send = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ answers: [tree, route], debug: 'mock-secret' }),
  );
  return { ctx, row, ref, read, send, stop, run: (changes) => decide(ctx, 'home', { ...input, ...changes }) };
}

test('closed Jev request excludes extra fields and returns only a local explanation', async (t) => {
  const { run, send, stop, read } = fixture(t);
  const result = await run();
  assert.equal(result.index, 0);
  assert.equal(result.worktree, true);
  assert.ok(result.reason && !JSON.stringify(result).includes('mock-secret'));
  assert.equal(stop.mock.callCount(), 1);
  assert.equal(read.mock.calls[0].arguments[0], '/etc/manolo-model/api-key');
  const [url, options] = send.mock.calls[0].arguments;
  assert.equal(url, 'http://model-proxy.ai.svc.cluster.local:8317/v1/decisions');
  assert.equal(options.method, 'POST');
  assert.equal(options.redirect, 'error');
  assert.ok(options.signal instanceof AbortSignal);
  assert.equal(options.headers.authorization, 'Bearer mock-secret');
  assert.doesNotMatch(options.body, /private|mock-secret|owner/);
  const body = JSON.parse(options.body);
  assert.equal(body.model, 'opencode-go/jev-1.16');
  assert.deepEqual(
    body.questions[0].choices.map((c) => c.value),
    ['0', 'unclear'],
  );
  assert.equal(JSON.parse(body.input).goal, input.goal);
  send.mock.mockImplementation(async () => Response.json({ answers: [route, { ...tree, probability: 0.1 }] }));
  assert.equal((await run()).worktree, false);
});

test('no key read before bounded input and signed-in live admin proxy access', async (t) => {
  const { run, read, send, ctx, row, ref } = fixture(t);
  for (const change of [
    { candidates: [] },
    { candidates: Array(25).fill(input.candidates[0]) },
    { prompt: 'x'.repeat(4097) },
    { goal: 'Bearer sensitive' },
    { prompt: 'api_key=sensitive' },
  ]) {
    await assert.rejects(run(change), /\?$/);
  }
  for (const [object, field, value] of [
    [ctx.principal, 'signIn', null],
    [row.kept, 'layer', 'pi'],
    [row, 'hidden', true],
    [row, 'ticks', ['use']],
    [ref, 'granted', new Set()],
    [ref.state.value, 'kind', 'failed'],
    [ref.info.value, 'status', 'signInAgain'],
    [ctx, 'abortSignal', AbortSignal.abort()],
  ]) {
    const old = object[field];
    object[field] = value;
    await assert.rejects(run(), /\?$/);
    object[field] = old;
  }
  assert.equal(read.mock.callCount(), 0);
  assert.equal(send.mock.callCount(), 0);
});

test('abstains on ambiguous, malformed, oversized or unavailable decisions without retries or error echoes', async (t) => {
  const { run, send } = fixture(t);
  const failures = [
    [route],
    [tree, tree],
    [route, { ...tree, probability: 0.5 }],
    [route, { ...tree, probability: 2 }],
    ...[
      { choice: '1' },
      { choice: 'unclear' },
      { confidence: 0.59 },
      { probabilities: [] },
      { probabilities: Array(2).fill(route.probabilities[0]) },
    ].map((change) => [{ ...route, ...change }, tree]),
  ];
  const calls = [
    ...failures.map((answers) => () => Response.json({ answers })),
    () => Response.json({ answers: [route, tree], extra: 'x'.repeat(65536) }),
    () => new Response('mock-secret', { status: 403 }),
    () => {
      throw Error('mock-secret');
    },
  ];
  for (const call of calls) {
    send.mock.mockImplementation(call);
    await assert.rejects(run(), (e) => e.message.endsWith('?') && !e.message.includes('mock-secret'));
  }
  assert.equal(send.mock.callCount(), calls.length);
  const probabilities = [
    { value: '0', probability: 0.8 },
    { value: '1', probability: 0.1 },
    { value: 'unclear', probability: 0.1 },
  ];
  send.mock.mockImplementation(() => Response.json({ answers: [{ ...route, probabilities }, tree] }));
  await assert.rejects(run({ candidates: Array(2).fill(input.candidates[0]) }), /\?$/);
  await assert.rejects(run({ goal: '' }), /\?$/);
});
