import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkValue } from '@earendil-works/pi-roam/v1';
import { choice, routeResultSchema, routeSchema, routingInstructions } from './plugin/routing.ts';

const sol = { provider: 'home', model: 'gpt-6.2-sol' };
const astra = { provider: 'home', model: 'gpt-6.3-astra' };
const models = [sol, astra];
const result = (kind = 'task', effort = 'standard', confidence = 0.9) => ({
  kind: { type: 'choice', choice: kind, probabilities: { chat: 0.1, task: 0.8, unclear: 0.1 }, confidence },
  effort: {
    type: 'choice',
    choice: effort,
    probabilities: { quick: 0.1, standard: 0.7, deep: 0.1, unclear: 0.1 },
    confidence,
  },
});

test('closed Jev answers route chat in place and tasks to an exact allowlisted provider', () => {
  const chat = choice({ models, answer: result('chat', 'unclear') });
  assert.deepEqual(chat, {
    kind: 'chat',
    model: '',
    provider: '',
    source: 'decision',
    reason: 'Reply in the current conversation.',
  });
  for (const [effort, pick] of [
    ['quick', sol],
    ['standard', sol],
    ['deep', astra],
  ]) {
    const answer = result('task', effort);
    assert.ok(!checkValue(routeSchema, { models, answer }));
    const task = choice({ models, answer });
    assert.ok(!checkValue(routeResultSchema, task));
    assert.deepEqual(
      { ...task, reason: undefined },
      { kind: 'task', ...pick, source: 'decision', reason: undefined },
    );
  }
});

test('abstention, low confidence and failures neither invent a route nor select a model', () => {
  for (const answer of [result('unclear'), result('task', 'standard', 0.59), null, {}, 'task']) {
    const route = choice({ models, answer });
    assert.equal(route.kind, 'unclear');
    assert.equal(route.source, 'manual');
    assert.equal(route.model, '');
  }
  const answer = result();
  answer.effort.confidence = 0.59;
  assert.equal(choice({ models, answer }).kind, 'task');
  assert.equal(choice({ models, answer }).model, '');
});

test('malformed, incomplete and out-of-set output is not treated as a native decision', () => {
  for (const change of [
    (a) => {
      delete a.effort;
    },
    (a) => {
      a.other = 1;
    },
    (a) => {
      a.kind.choice = 'send';
    },
    (a) => {
      a.kind.type = 'bool';
    },
    (a) => {
      a.kind.confidence = '0.95';
    },
    (a) => {
      a.kind.confidence = Infinity;
    },
    (a) => {
      a.kind.probabilities = [{ value: 'chat', probability: 1 }];
    },
    (a) => {
      a.kind.probabilities.chat = 2;
    },
    (a) => {
      delete a.effort.probabilities.unclear;
    },
    (a) => {
      a.effort.probabilities.extra = 0;
    },
  ]) {
    const answer = result();
    change(answer);
    const route = choice({ models, answer });
    assert.equal(route.kind, 'unclear');
    assert.equal(route.source, 'manual');
  }
});

test('missing or ambiguous exact pairs stay manual; never upgrade or downgrade automatically', () => {
  const manual = (models, effort) => {
    const route = choice({ models, answer: result('task', effort) });
    assert.equal(route.kind, 'task');
    assert.equal(route.source, 'manual');
    assert.equal(route.provider, '');
    assert.equal(route.model, '');
  };
  manual([astra], 'standard');
  manual([sol], 'deep');
  manual([{ ...sol, model: 'other/gpt-6.2-sol' }], 'standard');
  manual([sol, { ...sol, provider: 'other' }], 'standard');
  assert.equal(choice({ models: [sol, sol], answer: result() }).model, sol.model);
});

test('coordinator instructions run exactly one stub classifier call and feed its result through the policy', async () => {
  const code = routingInstructions.match(/```js\n([\s\S]*?)\n```/)?.[1];
  assert.ok(code);
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
  const run = new AsyncFunction('tools', code);
  let calls = 0;
  let fail = false;
  const tools = {
    pi__providers__model_provider__models: async () => [
      { provider: 'home', models: [sol, astra, { model: 'irrelevant' }] },
    ],
    manolo__decisions__classify: async ({ questions, state }) => {
      calls++;
      assert.deepEqual(Object.keys(state), ['request']);
      assert.deepEqual(Object.keys(questions.kind.criteria), ['chat', 'task', 'unclear']);
      assert.deepEqual(Object.keys(questions.effort.criteria), ['quick', 'standard', 'deep', 'unclear']);
      if (fail) throw Error('provider failed');
      return result('task', 'deep');
    },
    manolo__assistant__coordinator__route: async (input) => {
      assert.deepEqual(input.models, models);
      return choice(input);
    },
  };
  assert.equal((await run(tools)).model, astra.model);
  assert.equal(calls, 1);
  fail = true;
  assert.equal((await run(tools)).kind, 'unclear');
  assert.equal(calls, 2);
});
