import assert from 'node:assert/strict';
import test from 'node:test';
import { estimateMessageTokens } from '@earendil-works/pi-ai/utils/estimate';
import {
  CONVERSATION_CONTEXT_DEFAULTS, CONVERSATION_CONTEXT_WINDOW, conversationContextBudget, planContextCut,
  readConversationContextConfig,
} from '../src/conversation-context.mjs';
import { stepUsage, tokenUsage } from '../src/model-usage.mjs';

// The pure half of the Conversation context cut: which model windows it owns, the marks it computes from the usable
// input, and the decision for one request. The realharness half is `conversation-context.test.mjs`.

const defaults = readConversationContextConfig({});
// A message of `chars` characters of user text: the estimator Pi uses counts text at 3.5 characters per token.
const said = (text, role = 'user') => ({ role, content: [{ type: 'text', text }], timestamp: 1 });
const turn = (label, chars = 350) => said(`${label} ${'x'.repeat(chars)}`);
const system = text => ({ role: 'system', content: '', sections: { instructions: text }, timestamp: 0 });
const answer = (text = 'ok') => ({ role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop', timestamp: 2 });
const call = id => ({ role: 'assistant', content: [{ type: 'toolCall', id, name: 'echo', arguments: {} }], stopReason: 'toolUse', timestamp: 2 });
const result = id => ({ role: 'toolResult', toolCallId: id, toolName: 'echo', content: [{ type: 'text', text: 'done' }], timestamp: 3 });
const size = list => list.reduce((sum, message) => sum + estimateMessageTokens(message), 0);

// One committed context shaped as Pi derives it: complete runs (an input entry, Pi's prompt entry for the first run,
// then the answer), `entries`/`contributions` as `conversation.context()` returns them, and the messages with the
// leading system prompt. Extra entries can be spliced in to model a steered input or a tool round.
//
// `runs` is the proof the planner takes as given: the first entry of every completed run, as settled submissions name
// them. A spliced entry - a steer, a tool round, a failure - is deliberately not one.
function history(labels, { chars = 350, prompt = system('fixed'), splices = {} } = {}) {
  const entries = [];
  const contributions = [];
  const runs = [];
  const add = (kind, messages, extra = {}) => {
    const id = entries.length + 1;
    entries.push({ id, kind, ...(messages.length > 0 && { model: messages }), ...extra });
    contributions.push(messages);
  };
  labels.forEach((label, index) => {
    if (splices[`before-${label}`]) for (const [kind, messages, extra] of splices[`before-${label}`]) add(kind, messages, extra);
    runs.push(entries.length + 1);
    add('pi.user', [turn(label, chars)]);
    if (index === 0) add('pi.system', [prompt]);
    add('pi.assistant', [answer()]);
    if (splices[`after-${label}`]) for (const [kind, messages, extra] of splices[`after-${label}`]) add(kind, messages, extra);
  });
  const messages = [prompt, ...contributions.filter(contribution => contribution[0]?.role !== 'system').flat()];
  return { entries, contributions, messages, runs };
}

// The labels a projected message list still carries, in order.
const labels = list => [...new Set(JSON.stringify(list).match(/T\d+/g) ?? [])];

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
  // A catalog that advertises its whole window as output (or more) cannot be a reserve: it would leave no input, and
  // reading it as "no usable input" would silently drop an owned Conversation back into Pi's summarizing compaction. Such
  // a model takes the configured reserve, so the Conversation stays in the policy.
  const ambiguous = conversationContextBudget({ contextWindow: 900_000, maxTokens: 900_000 }, defaults);
  assert.equal(ambiguous.eligible, true);
  assert.equal(ambiguous.reserve, 16_384);
  assert.equal(ambiguous.usable, 883_616);
  assert.equal(conversationContextBudget({ contextWindow: 500_000, maxTokens: 1_000_000 }, defaults).reserve, 16_384);
  // A configured reserve that leaves no input at all is the operator's own mistake, and is reported as such.
  const impossible = conversationContextBudget({ contextWindow: 500_000, maxTokens: 0 },
    { ...defaults, reserveTokens: 500_000 });
  assert.deepEqual({ ...impossible }, { eligible: false, window: 500_000, reason: 'no_usable_input' });
});

test('the operator can move the marks or switch the cut off, and a bad value refuses to start', () => {
  const moved = readConversationContextConfig({
    MANOLO_CONTEXT_PRUNE_HIGH: '0.6', MANOLO_CONTEXT_PRUNE_LOW: '0.2',
    MANOLO_CONTEXT_PRUNE_RESERVE_TOKENS: '32000',
  });
  assert.deepEqual({ ...moved }, { ...CONVERSATION_CONTEXT_DEFAULTS, high: 0.6, low: 0.2, reserveTokens: 32_000 });
  assert.equal(conversationContextBudget({ contextWindow: 450_000, maxTokens: 8_000 }, moved).eligible, false,
    'the owned window range is the product decision, not a mark');
  assert.equal(conversationContextBudget({ contextWindow: 500_000, maxTokens: 8_000 }, moved).eligible, true);
  // The window range cannot be moved by the environment, so a mark tuned for a large window never starts cutting a
  // small one.
  assert.deepEqual({ ...CONVERSATION_CONTEXT_WINDOW }, { min: 500_000, max: 1_000_000 });
  assert.deepEqual({ ...readConversationContextConfig({ MANOLO_CONTEXT_PRUNE_MIN_WINDOW: '400000' }) }, { ...CONVERSATION_CONTEXT_DEFAULTS });
  const off = readConversationContextConfig({ MANOLO_CONTEXT_PRUNE: 'off' });
  assert.equal(conversationContextBudget({ contextWindow: 900_000, maxTokens: 8_000 }, off).eligible, false);
  for (const env of [
    { MANOLO_CONTEXT_PRUNE: 'maybe' },
    { MANOLO_CONTEXT_PRUNE_HIGH: '1.5' },
    { MANOLO_CONTEXT_PRUNE_LOW: '0' },
    { MANOLO_CONTEXT_PRUNE_HIGH: '0.2', MANOLO_CONTEXT_PRUNE_LOW: '0.3' },
    { MANOLO_CONTEXT_PRUNE_HIGH: '0.2', MANOLO_CONTEXT_PRUNE_LOW: '0.2' },
    { MANOLO_CONTEXT_PRUNE_RESERVE_TOKENS: '-1' },
  ]) {
    assert.throws(() => readConversationContextConfig(env), JSON.stringify(env));
  }
});

test('a budget below the high mark sends the request as Pi rendered it', () => {
  const budget = { eligible: true, window: 500_000, reserve: 16_384, usable: 100_000, high: 50_000, low: 10_000 };
  const view = history(['T1', 'T2']);
  const plan = planContextCut({ view, budget, runStarts: view.runs });
  assert.equal(plan.kind, 'fit');
  assert.equal(plan.head, undefined, 'no cut is planned, so nothing is committed');
  assert.equal(plan.runs, 0);
  assert.equal(plan.after, plan.before);
  assert.equal(plan.before, size(view.messages));
});

test('over the high mark the oldest complete runs go until the request is at or below the low mark', () => {
  const view = history(['T1', 'T2', 'T3', 'T4', 'T5']);
  const perRun = size([view.contributions[0][0], view.contributions[2][0]]);
  const prompt = size([view.contributions[1][0]]);
  // Five runs, a high mark of three of them and a low mark of two: evicting three reaches the low mark, so two stay.
  const budget = { eligible: true, usable: 10_000, high: prompt + 3 * perRun, low: prompt + 2 * perRun };
  const plan = planContextCut({ view, budget, runStarts: view.runs });
  assert.equal(plan.kind, 'cut');
  assert.equal(plan.runs, 3, 'three complete runs went');
  assert.equal(plan.head, view.entries[7].id, 'the head is the first entry of the first retained run');
  assert.equal(plan.after, plan.before - 3 * perRun);
  assert.ok(plan.after <= budget.low, 'the first cut that reaches the low mark');
  // The fixed system message survives every cut, in place, unrewritten, and it is the marker's own contribution.
  assert.deepEqual(plan.carrier, [view.contributions[1][0]]);
  assert.deepEqual(plan.messages[0], view.messages[0]);
  assert.deepEqual(labels(plan.messages), ['T4', 'T5']);
});

test('the current run is never cut into, and its own first entry is the furthest a cut may reach', () => {
  const view = history(['T1', 'T2', 'T3', 'T4']);
  // The run in flight starts at T4: only the runs before it may go, and T4 is itself a legal boundary.
  const plan = planContextCut({ view, budget: { eligible: true, usable: 10_000, high: 1, low: 1 }, runFirst: view.entries[7].id, runStarts: view.runs });
  assert.equal(plan.kind, 'evicted');
  assert.equal(plan.head, view.entries[7].id);
  assert.equal(plan.runs, 3);
  assert.deepEqual(labels(plan.messages), ['T4']);
  // A boundary after the run's own first entry is never chosen, whatever else is eligible.
  assert.equal(planContextCut({ view, budget: { eligible: true, usable: 1, high: 1, low: 1 }, runFirst: view.entries[1].id, runStarts: view.runs }).head, undefined);
});

test('a request over the mark with nothing removable is sent whole, never counted as an overflow', () => {
  const view = history(['T1'], { chars: 4000, prompt: system('x'.repeat(4000)) });
  // The first run is the whole context: there is no completed run before it to cut at.
  const plan = planContextCut({ view, budget: { eligible: true, usable: 10_000, high: 1, low: 1 }, runStarts: view.runs });
  assert.equal(plan.kind, 'fit');
  assert.equal(plan.head, undefined);
  assert.equal(plan.after, plan.before);
  assert.ok(plan.before > 1 && plan.before < 10_000);
});

test('protected content above the low mark is evicted as far as allowed, then sent whole', () => {
  const view = history(['T1', 'T2', 'T3']);
  // The low mark is below one whole run, so every eligible run goes and the request still fits.
  const plan = planContextCut({ view, budget: { eligible: true, usable: 200, high: 1, low: 1 }, runStarts: view.runs });
  assert.equal(plan.kind, 'evicted');
  assert.equal(plan.runs, 2);
  assert.deepEqual(labels(plan.messages), ['T3']);
  assert.ok(plan.after <= 200);
});

test('a hard overflow keeps the smallest honest request and never drops protected content', () => {
  const view = history(['T1', 'T2', 'T3'], { chars: 400 });
  // Even the last run alone does not fit: the run wins, and the cut is still the smallest legal one.
  const budget = { eligible: true, usable: 1, high: 2, low: 1 };
  const plan = planContextCut({ view, budget, runStarts: view.runs });
  assert.equal(plan.kind, 'overflow');
  assert.equal(plan.runs, 2);
  assert.deepEqual(labels(plan.messages), ['T3'], 'only the protected run is left');
  assert.deepEqual(plan.messages[0], view.messages[0], 'the fixed prefix is still first');
  assert.ok(plan.after > budget.usable);
});

test('a cut never starts inside a run: a steered input, a tool round, or a queued input is not a boundary', () => {
  // T2's run carries a steering input after its tool round. Its user entry is preceded by a tool-calling answer, not by a
  // final one, so it is not a run start and cannot be a cut point.
  const view = history(['T1', 'T2', 'T3'], {
    splices: {
      'before-T2': [['pi.assistant', [call('call-1')]], ['pi.tool-result', [result('call-1')]], ['pi.user', [turn('STEER')]]],
    },
  });
  const plan = planContextCut({ view, budget: { eligible: true, usable: 10_000, high: 1, low: 1 }, runStarts: view.runs });
  // Only a proven run start can be a boundary, so the whole of T2 - its steer, call, and result - is all in or all out,
  // and the steer's own entry is never one.
  assert.ok(view.runs.includes(plan.head));
  assert.ok(!view.entries.some(entry => entry.id === plan.head && entry.kind !== 'pi.user' && view.runs.includes(entry.id) === false));
  assert.deepEqual(labels(plan.messages), ['T3']);
  const kept = plan.messages;
  const calls = new Set(kept.flatMap(message => message.role === 'assistant' && message.content
    ? message.content.filter(block => block.type === 'toolCall').map(block => block.id) : []));
  for (const message of kept) if (message.role === 'toolResult') assert.ok(calls.has(message.toolCallId));
});

test('a run that did not end in an answer is never a cut boundary', () => {
  // A failed run settles its input `unanswered`, so it proves no boundary of its own - its answer's shape is irrelevant
  // (Pi excludes an error stop reason from the request either way). The next *completed* run is the boundary that leaves
  // it behind, and an input placed before any answer is never one.
  const view = history(['T1', 'T2']);
  view.entries[2] = { ...view.entries[2], model: [{ ...answer(), stopReason: 'error' }] };
  view.contributions[2] = [];
  const failed = planContextCut({ view, budget: { eligible: true, usable: 10_000, high: 1, low: 1 },
    runStarts: view.runs.filter(id => id !== view.entries[0].id) });
  assert.equal(failed.head, view.entries[3].id, 'T2 starts a new run after the failed answer');
  assert.deepEqual(labels(failed.messages), ['T2']);
  // With T2's run not proven either, there is no boundary at all: nothing is guessed from the error stop reason.
  const unproven = planContextCut({ view, budget: { eligible: true, usable: 10_000, high: 1, low: 1 }, runStarts: [] });
  assert.equal(unproven.kind, 'fit');
  assert.equal(unproven.head, undefined);
});

test('deciding among every historical run costs one estimate per message, not one pass per run', () => {
  const view = history(Array.from({ length: 60 }, (_, index) => `T${index + 1}`));
  let calls = 0;
  const estimate = message => { calls += 1; return estimateMessageTokens(message); };
  const plan = planContextCut({ view, budget: { eligible: true, usable: 200, high: 10, low: 5 }, estimate, runStarts: view.runs });
  assert.equal(plan.kind, 'evicted');
  // One pass over messages plus one pass over the entries' non-system messages: linear, and never the whole remaining
  // list per candidate.
  assert.ok(calls <= view.messages.length * 2, `${calls} estimates for ${view.messages.length} messages`);
});

test('an ineligible model is never planned for', () => {
  const view = history(['T1', 'T2']);
  const plan = planContextCut({ view, budget: { eligible: false, window: 200_000 }, runStarts: view.runs });
  assert.equal(plan.kind, 'fit');
  assert.equal(plan.head, undefined);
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
