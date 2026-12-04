// The context budget of one Conversation model request.
//
// A Conversation on a large-window model (500k-1M tokens) keeps its whole transcript, and nothing else in the pod ever
// shrinks what the model is sent: Pi's built-in compaction *summarizes* old history into a synthetic turn, which this
// product does not do (GLOSSARY: Context cut). This module is the pure policy behind the replacement: measure the real
// request, and when it reaches the high-water mark evict the oldest complete turns until it is back under the low-water
// mark. It decides only *what* to send; `src/conversation-context-extension.mjs` applies it at Pi's request boundary.
//
// What a cut may never touch:
//   - every `system` message, so the fixed AGENTS/identity/instructions/Blueprint sections and the tool declarations in
//     force are exactly the ones Pi rendered (a dropped tool declaration would change the request's tool list);
//   - the whole current run, which the caller passes as `protectedFrom` (its first entry's message index): every tool
//     call, tool result, and steered user message of the run in flight;
//   - a tool call whose result would be left behind (an orphaned `toolResult` is an invalid request).
//
// What a cut is not: a summary, a rewrite of retained history, or a deletion. Entries stay in Pi's durable store and in
// the turn store; a cut changes one request and nothing else, so the owner's transcript, the Inbox preview and the
// owner-scoped turn lookup are untouched.
import { estimateMessageTokens } from '@earendil-works/pi-ai/utils/estimate';

// `high`/`low` are fractions of the model's *usable* input, so the same policy follows a 500k and a 1M window. The
// reserve is the room the answer needs: the model's own output ceiling, because the answer and the input are drawn from
// the same window. A catalog that does not say takes `reserveTokens`.
export const CONVERSATION_CONTEXT_DEFAULTS = Object.freeze({
  enabled: true,
  high: 0.50,
  low: 0.10,
  minWindow: 500_000,
  maxWindow: 1_000_000,
  reserveTokens: 16_384,
});

const INTEGER = /^\d{1,9}$/;
const FRACTION = /^(?:0?\.\d{1,4}|1(?:\.0{1,4})?|0?\.?\d+)$/;

function fractionOf(env, name, fallback) {
  const raw = env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!FRACTION.test(raw) || !Number.isFinite(value) || value <= 0 || value > 1) {
    throw new Error(`${name} must be a fraction greater than 0 and at most 1.`);
  }
  return value;
}

function integerOf(env, name, fallback) {
  const raw = env[name];
  if (raw === undefined) return fallback;
  if (!INTEGER.test(raw)) throw new Error(`${name} must be a non-negative integer.`);
  return Number(raw);
}

// The operator's policy. It is worker-wide configuration, not a wire contract: the defaults are the product decision, and
// the environment only moves the marks (or turns the cut off entirely).
export function readConversationContextConfig(env = process.env) {
  const config = { ...CONVERSATION_CONTEXT_DEFAULTS };
  const toggle = env.MANOLO_CONTEXT_PRUNE;
  if (toggle !== undefined) {
    if (toggle !== 'on' && toggle !== 'off') throw new Error('MANOLO_CONTEXT_PRUNE must be on or off.');
    config.enabled = toggle === 'on';
  }
  config.high = fractionOf(env, 'MANOLO_CONTEXT_PRUNE_HIGH', config.high);
  config.low = fractionOf(env, 'MANOLO_CONTEXT_PRUNE_LOW', config.low);
  config.minWindow = integerOf(env, 'MANOLO_CONTEXT_PRUNE_MIN_WINDOW', config.minWindow);
  config.maxWindow = integerOf(env, 'MANOLO_CONTEXT_PRUNE_MAX_WINDOW', config.maxWindow);
  config.reserveTokens = integerOf(env, 'MANOLO_CONTEXT_PRUNE_RESERVE_TOKENS', config.reserveTokens);
  if (!(config.low < config.high)) {
    throw new Error('MANOLO_CONTEXT_PRUNE_LOW must be below MANOLO_CONTEXT_PRUNE_HIGH.');
  }
  if (config.minWindow < 1 || config.maxWindow < config.minWindow) {
    throw new Error('MANOLO_CONTEXT_PRUNE_MIN_WINDOW must be a window no larger than MANOLO_CONTEXT_PRUNE_MAX_WINDOW.');
  }
  return Object.freeze(config);
}

/**
 * The marks for the model actually chosen for this request, or `ineligible` when this cut does not apply: a smaller
 * window (the model's own limits are what Pi's remaining behaviour already covers), a wider one nobody serves, and the
 * operator's `off` all leave the request exactly as Pi renders it.
 */
export function conversationContextBudget(model, config) {
  const window = Number.isSafeInteger(model?.contextWindow) && model.contextWindow > 0 ? model.contextWindow : undefined;
  if (!config.enabled || window === undefined || window < config.minWindow || window > config.maxWindow) {
    return Object.freeze({ eligible: false, ...(window !== undefined && { window }) });
  }
  const output = Number.isSafeInteger(model?.maxTokens) && model.maxTokens > 0 ? model.maxTokens : config.reserveTokens;
  // The reserve is the model's own output ceiling, uncapped: capping it would hand the model an input budget the window
  // does not actually have. A model whose ceiling is the whole window takes no input at all, which is not a conversation
  // this policy can help.
  const reserve = Math.min(output, window);
  const usable = window - reserve;
  if (usable < 1) return Object.freeze({ eligible: false, window, reason: 'no_usable_input' });
  return Object.freeze({
    eligible: true,
    window,
    reserve,
    usable,
    high: Math.floor(usable * config.high),
    low: Math.floor(usable * config.low),
  });
}

/**
 * Index of the first message a cut must keep: the current run's first message. `runMessages` is how many messages the
 * run's own entries contributed, counted from the tail; anything the caller cannot prove belongs to the run makes the
 * whole context protected, which is a request sent as Pi rendered it.
 */
export function runStartIndex(messages, runMessages) {
  if (!Number.isSafeInteger(runMessages) || runMessages < 0) return 0;
  return Math.max(0, messages.length - runMessages);
}

/** The request with everything before `index` dropped except the `system` messages, in their original order. */
export function messagesFrom(messages, index) {
  const kept = [];
  for (let position = 0; position < index; position += 1) {
    if (messages[position]?.role === 'system') kept.push(messages[position]);
  }
  kept.push(...messages.slice(index));
  return kept;
}

/** One page of a run's entry scan, for `runMessageCount()`. */
export const CONTEXT_RUN_PAGE = 256;
const RUN_MAX_PAGES = 16;

/**
 * How many model messages the entries from `first` on contributed, or `undefined` when that cannot be proven. Counting
 * every message an entry carries can only overstate the run, which protects a message of the previous turn rather than
 * ever cutting into the run. `page` reads one page of entries in ascending ID order.
 */
export async function runMessageCount(first, page) {
  if (first === undefined) return undefined;
  let counted = 0;
  let seen = 0;
  let cursor;
  do {
    const scanned = await page({ minEntryId: first, order: 'ascending' }, cursor);
    for (const entry of scanned.items) counted += entry.model?.length ?? 0;
    seen += scanned.items.length;
    if (seen >= CONTEXT_RUN_PAGE * RUN_MAX_PAGES) return undefined;
    cursor = scanned.next;
  } while (cursor !== undefined);
  return counted;
}

function callIds(message) {
  if (message?.role !== 'assistant') return [];
  return (message.content ?? []).flatMap(block => (block?.type === 'toolCall' && typeof block.id === 'string' ? [block.id] : []));
}

/**
 * Decide one request. `messages` is exactly what Pi is about to send, `protectedFrom` the first index a cut must keep,
 * and `budget` the marks from `conversationContextBudget()`.
 *
 * - `fit`: the request is below the high-water mark, so it is sent as Pi rendered it (no cut, no rewriting between cuts).
 * - `cut`: the oldest complete turns were evicted until the request is at or below the low-water mark. The retained
 *   history is Pi's own messages, untouched and in order, and the cut is the smallest one that reaches the mark, so it
 *   keeps the most history it can while staying below it.
 * - `evicted`: every eligible turn was evicted and the request is still above the low-water mark, but it fits. The
 *   protected run is larger than the mark; it is never touched, so this is as small as an honest request gets.
 * - `overflow`: even with every eligible turn evicted the request does not fit. Nothing protected is dropped to make it
 *   fit: the caller sends the smallest honest request and the provider's overflow is the explicit failure, instead of a
 *   silent truncation of the run in flight.
 *
 * A request that is over the mark but fits, with nothing left that may be evicted, is `fit`: the run in flight is above
 * the mark and that is not a reason to touch it, and it is not an overflow either.
 *
 * The size of a request is Pi's own per-message estimate of the messages themselves (`estimateMessageTokens`), summed.
 * It measures the request that will be sent, so a decision is a function of the messages alone: not of the newest usage
 * report, which describes the request that produced it - after a cut, that is a smaller request, and anchoring on it
 * would let the next request carry history the marks had already evicted. `estimate` overrides the measure for a caller
 * that counts differently.
 */
export function planContextCut({ messages, protectedFrom, budget, estimate }) {
  const size = estimate ?? (list => list.reduce((sum, message) => sum + estimateMessageTokens(message), 0));
  const before = size(messages);
  if (!budget?.eligible || before < budget.high) {
    return { kind: 'fit', before, after: before, turns: 0, dropped: 0, protectedFrom, messages };
  }
  const limit = Math.max(0, Math.min(protectedFrom, messages.length));
  // A result's position, so a cut that would leave one behind its dropped call is skipped instead of producing a request
  // no provider accepts.
  const resultAt = new Map();
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (message?.role === 'toolResult' && typeof message.toolCallId === 'string' && !resultAt.has(message.toolCallId)) {
      resultAt.set(message.toolCallId, index);
    }
  }
  let danglingResult = -1;
  let evictedTurns = 0;
  let choice;
  let largest;
  // `limit` itself is a candidate: cutting there keeps the protected run and drops every turn before it, which is the
  // only way the last complete turn before the run can be evicted.
  for (let index = 0; index <= limit && index < messages.length; index += 1) {
    if (index > 0) {
      for (const id of callIds(messages[index - 1])) {
        const at = resultAt.get(id);
        if (at !== undefined && at > danglingResult) danglingResult = at;
      }
      if (messages[index - 1]?.role === 'user') evictedTurns += 1;
    }
    // A turn starts at a user message: never at an assistant whose calls would be orphaned, never at a bare result.
    if (messages[index]?.role !== 'user') continue;
    if (danglingResult >= index) continue;
    const candidate = { index, messages: messagesFrom(messages, index), turns: evictedTurns, after: 0 };
    candidate.after = size(candidate.messages);
    largest = candidate;
    // The first turn whose eviction reaches the low-water mark is the smallest cut that does: stop there, so the cut
    // keeps the most history it can.
    if (candidate.after <= budget.low) {
      choice = candidate;
      break;
    }
  }
  if (choice === undefined) {
    // Every eligible turn evicted: either that fits (the protected run is larger than the mark, and is never touched) or
    // it does not, and the smallest honest request is still the one to send. A boundary that drops nothing is no cut at
    // all, so the request goes as Pi rendered it.
    if (largest === undefined || largest.messages.length === messages.length) {
      return {
        kind: before <= budget.usable ? 'fit' : 'overflow',
        before, after: before, turns: 0, dropped: 0, protectedFrom, messages,
      };
    }
    return {
      kind: largest.after <= budget.usable ? 'evicted' : 'overflow',
      before,
      after: largest.after,
      turns: largest.turns,
      dropped: messages.length - largest.messages.length,
      cutAt: largest.index,
      protectedFrom,
      messages: largest.messages,
    };
  }
  if (choice.messages.length === messages.length) {
    return { kind: 'fit', before, after: before, turns: 0, dropped: 0, protectedFrom, messages };
  }
  return {
    kind: 'cut',
    before,
    after: choice.after,
    turns: choice.turns,
    dropped: messages.length - choice.messages.length,
    cutAt: choice.index,
    protectedFrom,
    messages: choice.messages,
  };
}
