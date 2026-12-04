import { estimateContextTokens } from '@earendil-works/pi-ai/utils/estimate';
import { LiveDoc, UsageDoc } from '@earendil-works/pi-durable';
import { planContextCut } from './conversation-context.mjs';

const counters = ['input', 'output', 'cacheRead', 'cacheWrite'];
const count = value => Number.isSafeInteger(value) && value >= 0;

// Pi's input counter excludes cached input. Keep the four disjoint counters rather than counting cache twice.
export function tokenUsage(value) {
  if (!counters.every(key => count(value?.[key]))) return undefined;
  return Object.fromEntries(counters.map(key => [key, value[key]]));
}

export function totalUsage(values) {
  const recorded = values.map(tokenUsage).filter(Boolean);
  return recorded.length ? tokenUsage(Object.fromEntries(counters.map(key =>
    [key, recorded.reduce((sum, usage) => sum + usage[key], 0)]))) : undefined;
}

export function modelLabel(ref) {
  return ref && `${ref.provider}/${ref.modelId}`;
}

export function stepUsage(message, redact) {
  if (message?.role !== 'assistant') return undefined;
  const model = redact(`${message.provider}/${message.model}`).slice(0, 256);
  // Error/aborted placeholders with no reported usage aren't proof of a zero-token request.
  const usage = tokenUsage(message.usage);
  return { model, ...(usage && Object.values(usage).some(Boolean) && { usage }),
    ...(['error', 'aborted'].includes(message.stopReason) && { status: message.stopReason }) };
}

export async function conversationUsage(harness, conversation, models, model, context, budget, runStarts) {
  const [ledger, view, live] = await Promise.all([
    harness.snapshot(UsageDoc, conversation.id, context),
    conversation.context(context),
    harness.snapshot(LiveDoc, conversation.id, context),
  ]);
  const total = totalUsage([...Object.values(ledger?.models ?? {}), ...Object.values(ledger?.tools ?? {})]);
  const window = model && models?.getModel(model.provider, model.modelId)?.contextWindow;
  // The committed active context: Pi's own derivation, which already honours every durable cut, so a conversation whose
  // oldest runs were evicted reports the size of what the model is actually sent - not the size of the history behind it
  // and not the usage of a request that has since been cut.
  const tokens = estimateContextTokens(view.messages).tokens;
  // `request` is what the next request would carry: the same decision the request boundary makes, applied to the
  // committed context and the run in flight. Without a budget (no cut policy for this conversation) it is omitted, and
  // `tokens` keeps its meaning either way - the committed active context, not a projection.
  let request;
  if (budget?.eligible) {
    // With no run in flight nothing is protected and the next request may cut every complete run; with one, only what
    // precedes it may go. `runStarts` is the same proof the request boundary uses (the conversation's settled
    // submissions, grouped by answer), so the report never claims a cut the boundary would not make - and a live run
    // whose first entry cannot be proven protects everything.
    const runFirst = live?.run === undefined ? undefined : live.run.first;
    if (live?.run === undefined || runFirst !== undefined) {
      request = planContextCut({ view, budget, runFirst, runStarts: runStarts ?? [] });
    }
  }
  return {
    ...(total && Object.values(total).some(Boolean) && { usage: total }),
    context: { tokens, ...(count(window) && window > 0 && { window }),
      ...(live?.compactions?.length > 0 && { compacting: true }),
      ...(request && {
        request: request.after,
        high: budget.high,
        low: budget.low,
        ...(request.kind !== 'fit' && { cut: request.kind }),
      }) },
  };
}