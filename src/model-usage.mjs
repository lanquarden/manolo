import { estimateContextTokens } from '@earendil-works/pi-ai/utils/estimate';
import { LiveDoc, UsageDoc } from '@earendil-works/pi-durable';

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

export async function conversationUsage(harness, conversation, models, model, context) {
  const [ledger, view, live] = await Promise.all([
    harness.snapshot(UsageDoc, conversation.id, context),
    conversation.context(context),
    harness.snapshot(LiveDoc, conversation.id, context),
  ]);
  const total = totalUsage([...Object.values(ledger?.models ?? {}), ...Object.values(ledger?.tools ?? {})]);
  const window = model && models?.getModel(model.provider, model.modelId)?.contextWindow;
  // The committed active context excludes compacted-away history and queued input, not just what's visible in the UI.
  const tokens = estimateContextTokens(view.messages).tokens;
  return {
    ...(total && Object.values(total).some(Boolean) && { usage: total }),
    context: { tokens, ...(count(window) && window > 0 && { window }),
      ...(live?.compactions?.length > 0 && { compacting: true }) },
  };
}