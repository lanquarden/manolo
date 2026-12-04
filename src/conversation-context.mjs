// The context budget of one Conversation model request.
//
// A Conversation on a large-window model (500k-1M tokens) keeps its whole transcript, and nothing else in the pod ever
// shrinks what the model is sent: Pi's built-in compaction *summarizes* old history into a synthetic turn, which this
// product does not do (GLOSSARY: Context cut). This module is the pure policy behind the replacement: measure the real
// request, and when it reaches the high-water mark evict the oldest complete runs until it is back under the low-water
// mark. It decides only *what* to send; `src/conversation-context-extension.mjs` turns that decision into one durable
// `head` marker and sends the request Pi derives from it.
//
// The cut is a durable prefix of the committed context, never a rewrite:
//   - the marker's `head` is the entry that starts a retained, completed run, so every entry before it - whole runs,
//     tool calls with their results, steered inputs - leaves the active context as one unit;
//   - every `system` message the dropped entries contributed is carried by the marker itself, in order, so the fixed
//     AGENTS/identity/instructions/Blueprint sections and the tool declarations in force are exactly the ones Pi
//     rendered for the request that is being cut;
//   - the current run is never touched: its first entry (`pi.live.run.first`) bounds every candidate, so its tool
//     calls, results, and steered inputs stay whole;
//   - nothing is deleted. Raw entries stay in Pi's store and in the turn store; the owner's transcript, the Inbox
//     preview, the owner-scoped turn lookup, and the ledger keep every turn.
//
// Because the cut is one committed `head`, it is also monotonic without re-deciding: the next request derives from the
// retained range, so a restart, a retry, or a second turn cannot put an evicted run back and cannot cut twice.
import { estimateMessageTokens } from '@earendil-works/pi-ai/utils/estimate';

/**
 * The windows this policy owns, in tokens. A smaller window is what Pi's own limits already cover; a wider one nobody
 * in this product serves. Both are the product decision, not operator configuration: a mark tuned for a 500k window
 * must never quietly start cutting a 200k one.
 */
export const CONVERSATION_CONTEXT_WINDOW = Object.freeze({ min: 500_000, max: 1_000_000 });

// `high`/`low` are fractions of the model's *usable* input, so the same policy follows a 500k and a 1M window. The
// reserve is the room the answer needs: the model's own output ceiling, because the answer and the input are drawn from
// the same window. A catalog that does not say takes `reserveTokens`.
export const CONVERSATION_CONTEXT_DEFAULTS = Object.freeze({
  enabled: true,
  high: 0.50,
  low: 0.10,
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
// the environment only moves the marks, the reserve, or turns the cut off entirely. The window range is not configurable.
export function readConversationContextConfig(env = process.env) {
  const config = { ...CONVERSATION_CONTEXT_DEFAULTS };
  const toggle = env.MANOLO_CONTEXT_PRUNE;
  if (toggle !== undefined) {
    if (toggle !== 'on' && toggle !== 'off') throw new Error('MANOLO_CONTEXT_PRUNE must be on or off.');
    config.enabled = toggle === 'on';
  }
  config.high = fractionOf(env, 'MANOLO_CONTEXT_PRUNE_HIGH', config.high);
  config.low = fractionOf(env, 'MANOLO_CONTEXT_PRUNE_LOW', config.low);
  config.reserveTokens = integerOf(env, 'MANOLO_CONTEXT_PRUNE_RESERVE_TOKENS', config.reserveTokens);
  if (!(config.low < config.high)) {
    throw new Error('MANOLO_CONTEXT_PRUNE_LOW must be below MANOLO_CONTEXT_PRUNE_HIGH.');
  }
  return Object.freeze(config);
}

/**
 * The marks for the model actually chosen for this request, or `ineligible` when this cut does not apply: a window
 * outside 500k-1M (the model's own limits are what Pi's remaining behaviour already covers) and the operator's `off`
 * both leave the request exactly as Pi renders it.
 */
export function conversationContextBudget(model, config) {
  const window = Number.isSafeInteger(model?.contextWindow) && model.contextWindow > 0 ? model.contextWindow : undefined;
  if (!config.enabled || window === undefined || window < CONVERSATION_CONTEXT_WINDOW.min || window > CONVERSATION_CONTEXT_WINDOW.max) {
    return Object.freeze({ eligible: false, ...(window !== undefined && { window }) });
  }
  const output = Number.isSafeInteger(model?.maxTokens) && model.maxTokens > 0 ? model.maxTokens : undefined;
  // The reserve is the model's own output ceiling, uncapped: capping it would hand the model an input budget the window
  // does not actually have. A catalog entry that advertises its whole window as output (or more) cannot be a reserve at
  // all - it would leave no input - so such a model takes the configured reserve instead. Reading it as "no usable
  // input" would silently drop an owned Conversation out of this policy and back into Pi's summarizing compaction, which
  // is a different product decision, not a budget.
  const reserve = output !== undefined && output < window ? output : Math.min(config.reserveTokens, window);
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
 * The first entry of every completed run of a conversation, ascending, from its settled (`done`) input submissions.
 *
 * Every input a run owns settles with that run's answer, so the lowest entry among the submissions that share an answer
 * is where the run started. Only `input` submissions place an entry; a `continue` starts a run without one, and a
 * continuation an `onYield` decision appends is not a submission at all - both are exactly the cases a boundary must
 * never invent. A submission that has not settled yet contributes nothing, which can only make a plan smaller than the
 * finished history allows, never wrong.
 */
export function settledRunStarts(submissions) {
  const runs = new Map();
  for (const record of submissions) {
    if (record?.type !== 'input' || record.status !== 'done') continue;
    const entry = Number(record.entry);
    const answer = Number(record.answer);
    if (!Number.isSafeInteger(entry) || !Number.isSafeInteger(answer)) continue;
    const first = runs.get(answer);
    if (first === undefined || entry < first) runs.set(answer, entry);
  }
  return [...runs.values()].sort((left, right) => left - right);
}

/**
 * The entry indexes a cut may start at, oldest first.
 *
 * A boundary is the first entry of a *completed* run, proven from the pod's own settled inputs rather than guessed from
 * the shape of the transcript: every input of one run settles with the same answer (`endRun` settles the run's inputs
 * together), so the lowest entry among the submissions that share an answer is that run's first entry. That proof is
 * exact where an answer's `stopReason` is not: a continuation an `onYield` decision appends is not a submission at all,
 * so it can never become a boundary and its run is kept whole; a run that ended in an error or an abort settles
 * `unanswered`, so it is never one either (the next completed run's own start is the boundary that leaves it behind);
 * and a run whose first entry is a machine entry of another kind needs no special case.
 *
 * `runFirst` is the entry of the run in flight (`pi.live.run.first`), which is never cut into. It is a candidate in its
 * own right - everything before it is complete by construction, so a cut there is the largest honest one, whatever kind
 * of entry the run started with. `undefined` means no run is in flight; a caller that has a run but cannot prove its
 * first entry must not call this at all.
 */
function runBoundaries(view, runFirst, runStarts) {
  const at = new Map(view.entries.map((entry, index) => [entry.id, index]));
  // The active context already starts at the head marker's own start, so a cut there would only rewrite the marker.
  const active = view.head?.head;
  const startable = id => {
    const index = at.get(id);
    return index !== undefined && runStartable(view.entries[index]) && (active === undefined || id > active);
  };
  const starts = [];
  for (const id of runStarts) {
    if (startable(id) && (runFirst === undefined || id <= runFirst)) starts.push(at.get(id));
  }
  if (runFirst !== undefined && startable(runFirst)) starts.push(at.get(runFirst));
  // Index 0 is the head marker itself: a cut there would commit a second marker for the context it already has.
  return [...new Set(starts)].filter(index => index > 0).sort((left, right) => left - right).map((index, ordinal) => ({
    // A cut here drops the run starts before it, so the count is this boundary's own ordinal among the candidates.
    index,
    id: view.entries[index].id,
    runs: ordinal + 1,
  }));
}

/**
 * Whether a run can start at this entry: a run starts at an input or a write, never at an entry Pi wrote for the request
 * itself. The guard is what makes `runFirst` a boundary on its own - it keeps a first entry that only names a prompt
 * patch, an answer, or a tool result from being read as one.
 */
function runStartable(entry) {
  return entry.kind !== 'pi.system' && entry.kind !== 'pi.assistant' && entry.kind !== 'pi.tool-result';
}

/**
 * The request `view` with every entry before `index` removed, and the system messages those entries contributed carried
 * in their place, in order. This is what Pi derives from the same cut (`visualise`: the marker leads the range), so it is
 * the projection to send when the committed read after the marker cannot be completed.
 */
function project(view, index, carrier) {
  const dropped = new Set();
  for (let position = 0; position < index; position += 1) {
    for (const message of view.contributions[position] ?? []) dropped.add(message);
  }
  return [...carrier, ...view.messages.filter(message => !dropped.has(message))];
}

/**
 * The size of the request `view` describes: Pi's own per-message estimate of the messages it will carry. Measured before
 * anything is scanned for a cut, so a request under the high-water mark decides nothing.
 */
export function contextRequestTokens(view, estimate = estimateMessageTokens) {
  return (view.messages ?? []).reduce((sum, message) => sum + estimate(message), 0);
}

/**
 * Decide one cut for the committed context `view` (`conversation.context()`: `entries`, `contributions`, `messages`).
 *
 * `runStarts` are the first entries of completed runs, proven from settled submissions (`settledRunStarts()`); `runFirst`
 * is the run in flight. Without either there is no proven boundary, so the request is only ever measured, never cut.
 *
 * - `fit`: the request is below the high-water mark, so it is sent as Pi rendered it (no cut, no rewriting between cuts).
 * - `cut`: the oldest complete runs were evicted until the request is at or below the low-water mark. The retained
 *   history is Pi's own entries, untouched and in order, and the cut is the smallest one that reaches the mark.
 * - `evicted`: every eligible run was evicted and it still fits. The protected run is larger than the mark; it is never
 *   touched, so this is as small as an honest request gets.
 * - `overflow`: even with every eligible run evicted the request does not fit the usable input. Nothing protected is
 *   dropped to make it fit: the plan still names the maximal cut (`head`), and the caller sends that smallest honest
 *   request - the provider's refusal is then the explicit failure, never a silent truncation of the run in flight.
 *
 * A request over the mark with no complete run left to evict is `fit` when it still fits: a run in flight above the mark
 * is not a reason to touch it, and it is not an overflow either.
 *
 * The size of a request is Pi's own per-message estimate (`estimateMessageTokens`) of the messages it will carry. It is
 * measured once per message and accumulated, so deciding among every historical run stays linear in the context. The
 * measure is a function of the messages alone, never of the newest usage report: that report describes the request that
 * produced it, which after a cut is a smaller one.
 */
export function planContextCut({ view, budget, runFirst, runStarts = [], estimate = estimateMessageTokens }) {
  const messages = view.messages ?? [];
  const before = contextRequestTokens(view, estimate);
  const fit = (kind = 'fit') => Object.freeze({ kind, before, after: before, runs: 0 });
  if (!budget?.eligible || before < budget.high) return fit();

  // What each entry's non-system messages cost, so a candidate's request size is one subtraction: the system messages a
  // cut drops are carried by the marker, so only the rest of the dropped prefix leaves the request.
  const costs = (view.contributions ?? []).map((contribution) => contribution.reduce(
    (sum, message) => (message.role === 'system' ? sum : sum + estimate(message)), 0));
  const boundaries = runBoundaries(view, runFirst, runStarts);
  let dropped = 0;
  let position = 0;
  let choice;
  let largest;
  for (const boundary of boundaries) {
    // The run between the previous boundary and this one leaves the request; system messages stay, carried by the marker.
    while (position < boundary.index) {
      dropped += costs[position] ?? 0;
      position += 1;
    }
    const candidate = { ...boundary, after: Math.max(0, before - dropped) };
    largest = candidate;
    // The first run whose eviction reaches the low-water mark is the smallest cut that does: stop there, so the cut
    // keeps the most history it can.
    if (candidate.after <= budget.low) {
      choice = candidate;
      break;
    }
  }
  if (choice === undefined && largest === undefined) {
    return fit(before <= budget.usable ? 'fit' : 'overflow');
  }
  const cut = choice ?? {
    ...largest,
    kind: largest.after <= budget.usable ? 'evicted' : 'overflow',
  };
  const kind = cut.kind ?? 'cut';
  const carrier = [];
  const seen = new Set();
  for (let position = 0; position < cut.index; position += 1) {
    for (const message of view.contributions[position] ?? []) {
      if (message.role !== 'system' || seen.has(message)) continue;
      seen.add(message);
      carrier.push(message);
    }
  }
  return Object.freeze({
    kind,
    before,
    after: cut.after,
    runs: cut.runs,
    head: cut.id,
    // The index, carrier, and projection are what a caller needs to send the retained range when it cannot re-read the
    // committed context; `head` and `runs` are what the marker records.
    index: cut.index,
    carrier,
    messages: project(view, cut.index, carrier),
  });
}
