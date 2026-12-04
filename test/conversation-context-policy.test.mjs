import assert from 'node:assert/strict';
import test from 'node:test';
import { estimateMessageTokens } from '@earendil-works/pi-ai/utils/estimate';
import {
  CONVERSATION_CONTEXT_DEFAULTS, conversationContextBudget, messagesFrom, planContextCut,
  readConversationContextConfig, runStartIndex,
} from '../src/conversation-context.mjs';
import { stepUsage, tokenUsage } from '../src/model-usage.mjs';

// The pure half of the Conversation context cut: which model windows it owns, the marks it computes from the usable
// input, and the decision for one request. The realharness half is `conversation-context.test.mjs`.

const defaults = readConversationContextConfig({});
// A message of `chars` characters of user text: the estimator Pi uses counts text at 3.5 characters per token.
const said = (text, role = 'user') => ({ role, content: [{ type: 'text', text }], timestamp: 1 });
const turn = (label, chars = 350) => said(`${label} ${'x'.repeat(chars)}`);
const system = text => ({ role: 'system', content: '', sections: { instructions: text }, timestamp: 0 });

// ---------------------------------------------------------------------------------------------------------------
// The policy: 500k-1M inclusive, marks as fractions of the usable input, reserve the model's own output ceiling.
// ---------------------------------------------------------------------------------------------------------------

test('the defaults are the product decision: .50/.10 of a 500k-1M window', () => {
  assert.equal(CONVERSATION_CONTEXT_DEFAULTS.high, 0.5);
  assert.equal(CONVERSATION_CONTEXT_DEFAULTS.low, 0.1);
  assert.deepEqual({ ...defaults }, { ...CONVERSATION_CONTEXT_DEFAULTS });
});

test('the window range is inclusive and nothing outside it is owned', () => {
  const wide = { contextWindow: 500_000, maxTokens: 16_384 };
  const widest = { contextWindow: 1_000_000, maxTokens: 16_384 };
  const budget = conversationContextBudget(wide, defaults);
  assert.equal(budget.eligible, true);
  assert.equal(conversationContextBudget(widest, defaults).eligible, true);
  for (const contextWindow of [499_999, 1_000_001, 200_000, 2_000_000, 0, -1, undefined]) {
    const model = contextWindow === undefined ? undefined : { contextWindow, maxTokens: 8_000 };
    assert.equal(conversationContextBudget(model, defaults).eligible, false, `window ${contextWindow}`);
  }
  // The marks are of the usable input, not of the window: the reserve is the model's own output ceiling.
  assert.deepEqual({ ...budget }, {
    eligible: true, window: 500_000, reserve: 16_384, usable: 483_616, high: 241_808, low: 48_361,
  });
});

test('the reserve is the output ceiling, not a quarter of the window', () => {
  // A model that can emit most of its window leaves only that much input; an artificial cap would hand it input the
  // window does not have.
  const budget = conversationContextBudget({ contextWindow: 900_000, maxTokens: 800_000 }, defaults);
  assert.equal(budget.reserve, 800_000);
  assert.equal(budget.usable, 100_000);
  assert.equal(budget.high, 50_000);
  assert.equal(budget.low, 10_000);
  // A catalog without an output ceiling falls back to the configured reserve.
  const unknown = conversationContextBudget({ contextWindow: 900_000, maxTokens: 0 }, defaults);
  assert.equal(unknown.reserve, 16_384);
  // A ceiling that is the whole window has no usable input, so the policy does not apply.
  assert.equal(conversationContextBudget({ contextWindow: 900_000, maxTokens: 900_000 }, defaults).eligible, false);
});

test('the operator can move the marks or switch the cut off, and a bad value refuses to start', () => {
  const moved = readConversationContextConfig({
    MANOLO_CONTEXT_PRUNE_HIGH: '0.6', MANOLO_CONTEXT_PRUNE_LOW: '0.2',
    MANOLO_CONTEXT_PRUNE_MIN_WINDOW: '400000', MANOLO_CONTEXT_PRUNE_MAX_WINDOW: '2000000',
    MANOLO_CONTEXT_PRUNE_RESERVE_TOKENS: '32000',
  });
  assert.deepEqual({ ...moved }, {
    ...CONVERSATION_CONTEXT_DEFAULTS, high: 0.6, low: 0.2, minWindow: 400_000, maxWindow: 2_000_000, reserveTokens: 32_000,
  });
  assert.equal(conversationContextBudget({ contextWindow: 450_000, maxTokens: 8_000 }, moved).eligible, true);
  const off = readConversationContextConfig({ MANOLO_CONTEXT_PRUNE: 'off' });
  assert.equal(conversationContextBudget({ contextWindow: 900_000, maxTokens: 8_000 }, off).eligible, false);
  for (const env of [
    { MANOLO_CONTEXT_PRUNE: 'maybe' },
    { MANOLO_CONTEXT_PRUNE_HIGH: '1.5' },
    { MANOLO_CONTEXT_PRUNE_LOW: '0' },
    { MANOLO_CONTEXT_PRUNE_HIGH: '0.2', MANOLO_CONTEXT_PRUNE_LOW: '0.3' },
    { MANOLO_CONTEXT_PRUNE_HIGH: '0.2', MANOLO_CONTEXT_PRUNE_LOW: '0.2' },
    { MANOLO_CONTEXT_PRUNE_MIN_WINDOW: 'x' },
    { MANOLO_CONTEXT_PRUNE_MIN_WINDOW: '900000', MANOLO_CONTEXT_PRUNE_MAX_WINDOW: '500000' },
    { MANOLO_CONTEXT_PRUNE_RESERVE_TOKENS: '-1' },
  ]) {
    assert.throws(() => readConversationContextConfig(env), JSON.stringify(env));
  }
});

test('a budget below the high mark sends the request as Pi rendered it', () => {
  const budget = { eligible: true, window: 500_000, reserve: 16_384, usable: 100_000, high: 50_000, low: 10_000 };
  const messages = [system('fixed'), turn('T1'), turn('T2')];
  const plan = planContextCut({ messages, protectedFrom: 2, budget });
  assert.equal(plan.kind, 'fit');
  assert.equal(plan.messages, messages, 'the same array, so Pi sends exactly its own context');
  assert.equal(plan.turns, 0);
  assert.equal(plan.dropped, 0);
});

test('over the high mark the oldest complete turns go until the request is at or below the low mark', () => {
  const size = list => list.reduce((sum, message) => sum + estimateMessageTokens(message), 0);
  const one = () => said('y'.repeat(70));
  const fixed = system('fixed');
  const messages = [fixed, one(), one(), one(), one(), one()];
  const perTurn = size([one()]);
  const fixedSize = size([fixed]);
  // Five turns over a high mark of three: evicting three reaches a low mark of two, so the cut keeps two.
  const budget = { eligible: true, usable: 10_000, high: fixedSize + 3 * perTurn, low: fixedSize + 2 * perTurn };
  const plan = planContextCut({ messages, protectedFrom: messages.length, budget, estimate: size });
  assert.equal(plan.kind, 'cut');
  assert.equal(plan.turns, 3, 'three complete turns went');
  assert.equal(plan.dropped, 3);
  assert.equal(plan.cutAt, 4);
  assert.equal(plan.after, budget.low, 'the first cut that reaches the low mark');
  assert.equal(plan.before, size(messages));
  // The fixed system message survives every cut, in place, unrewritten.
  assert.deepEqual(plan.messages[0], fixed);
  assert.deepEqual(plan.messages.slice(1), messages.slice(4));
});

test('the protected boundary itself is a candidate, so the last turn before the run can be dropped', () => {
  const size = list => list.reduce((sum, message) => sum + estimateMessageTokens(message), 0);
  const one = () => said('y'.repeat(70));
  const messages = [system('fixed'), one(), one(), one()];
  // The current run starts at the third turn: only the turns before it may go, and that boundary is itself legal.
  const plan = planContextCut({ messages, protectedFrom: 3, budget: { eligible: true, usable: 10_000, high: 1, low: 1 }, estimate: size });
  // Nothing reaches the low mark below the boundary, so the maximal legal eviction is the boundary itself.
  assert.equal(plan.kind, 'evicted');
  assert.equal(plan.cutAt, 3);
  assert.equal(plan.turns, 2, 'two complete turns were evicted; the first user message is not counted as a third');
  assert.equal(plan.dropped, 2);
  assert.deepEqual(plan.messages.slice(1), messages.slice(3));
});

test('a request over the mark with nothing removable is sent whole, never counted as an overflow', () => {
  const size = list => list.reduce((sum, message) => sum + estimateMessageTokens(message), 0);
  const messages = [system('fixed'), said('only the run')];
  // `protectedFrom` 1 is the system message, so the run is the whole context: there is no turn boundary to cut at.
  const plan = planContextCut({ messages, protectedFrom: 1, budget: { eligible: true, usable: 10_000, high: 1, low: 1 }, estimate: size });
  assert.equal(plan.kind, 'fit');
  assert.equal(plan.messages, messages);
  assert.equal(plan.turns, 0);
});

test('protected content above the low mark is evicted as far as allowed, then sent whole', () => {
  const size = list => list.reduce((sum, message) => sum + estimateMessageTokens(message), 0);
  const one = () => said('y'.repeat(70));
  const messages = [system('fixed'), one(), one(), one()];
  // The low mark is below one whole turn, so every eligible turn goes and the request still fits.
  const plan = planContextCut({ messages, protectedFrom: 3, budget: { eligible: true, usable: 100, high: 1, low: 1 }, estimate: size });
  assert.equal(plan.kind, 'evicted');
  assert.equal(plan.turns, 2);
  assert.deepEqual(plan.messages.slice(1), messages.slice(3));
  assert.ok(plan.after <= 100);
});

test('a hard overflow keeps the smallest honest request and never drops protected content', () => {
  const size = list => list.reduce((sum, message) => sum + estimateMessageTokens(message), 0);
  const one = () => said('y'.repeat(100));
  const messages = [system('fixed'), one(), one(), one()];
  // Even the last turn alone does not fit: the run wins, and the cut is still the smallest legal one.
  const budget = { eligible: true, usable: 1, high: 2, low: 1 };
  const plan = planContextCut({ messages, protectedFrom: 3, budget, estimate: size });
  assert.equal(plan.kind, 'overflow');
  assert.equal(plan.turns, 2);
  assert.deepEqual(plan.messages.slice(1), messages.slice(3), 'only the protected run is left');
  assert.deepEqual(plan.messages[0], system('fixed'), 'the fixed prefix is still first');
});

test('a turn boundary that would orphan a tool result is never chosen', () => {
  const size = list => list.reduce((sum, message) => sum + estimateMessageTokens(message), 0);
  const call = { role: 'assistant', content: [{ type: 'toolCall', id: 'call-1', name: 'echo', arguments: {} }], timestamp: 2 };
  const result = { role: 'toolResult', toolCallId: 'call-1', toolName: 'echo', content: [{ type: 'text', text: 'done' }], timestamp: 3 };
  // A steered user message was committed between the call and its result: cutting there would leave the result behind.
  const steer = said('steer');
  const messages = [system('fixed'), said('T1'), call, steer, result, said('T2')];
  const budget = { eligible: true, usable: 10_000, high: 1, low: 1 };
  const plan = planContextCut({ messages, protectedFrom: messages.length, budget, estimate: size });
  const kept = plan.messages;
  const calls = new Set(kept.flatMap(message => message.role === 'assistant'
    ? message.content.filter(block => block.type === 'toolCall').map(block => block.id) : []));
  for (const message of kept) {
    if (message.role !== 'toolResult') continue;
    assert.ok(calls.has(message.toolCallId), `result ${message.toolCallId} kept its call`);
  }
  assert.ok(!kept.some(message => message === steer && !calls.has('call-1')), 'the steer is not kept without its call');
});

test('the kept messages are Pi\'s own, with only the dropped prefix removed', () => {
  const messages = [system('one'), said('a'), system('two'), said('b'), said('c')];
  const kept = messagesFrom(messages, 3);
  // Order is preserved, and a system message the model already saw is not dropped or moved: section and tool state
  // replay from exactly what Pi committed.
  assert.deepEqual(kept, [system('one'), system('two'), said('b'), said('c')]);
  assert.deepEqual(messagesFrom(messages, 0), messages);
});

test('the run start is counted from the tail, and an unprovable one protects everything', () => {
  const messages = [system('one'), said('a'), said('b'), said('c')];
  assert.equal(runStartIndex(messages, 2), 2);
  assert.equal(runStartIndex(messages, 0), messages.length);
  assert.equal(runStartIndex(messages, 99), 0, 'an over-count protects more, never less');
  assert.equal(runStartIndex(messages, undefined), 0, 'no proof of the run start means no cut');
  assert.equal(runStartIndex(messages, -1), 0);
});

test('the token ledger reports a provider\'s cache read and never invents one', () => {
  // Scripted numbers only: the fixture providers report usage, and nothing here claims a real provider cache hit.
  const scripted = { input: 1_200, output: 60, cacheRead: 900, cacheWrite: 0 };
  assert.deepEqual(tokenUsage(scripted), scripted);
  assert.deepEqual(stepUsage({ role: 'assistant', provider: 'fixture', model: 'wide', usage: scripted }, text => text), {
    model: 'fixture/wide', usage: scripted,
  });
  // The worker asks providers for no cache retention at all, so an ordinary request reports no cache read.
  assert.deepEqual(stepUsage({ role: 'assistant', provider: 'fixture', model: 'wide', usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0 } }, text => text), {
    model: 'fixture/wide', usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0 },
  });
  // A malformed usage is dropped rather than reported as zeros.
  assert.deepEqual(stepUsage({ role: 'assistant', provider: 'fixture', model: 'wide', usage: { input: -1 } }, text => text), { model: 'fixture/wide' });
});
