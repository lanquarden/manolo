// The wording the Chat view puts around a turn's numbers. Kept apart from the component so the same sentence is used by
// the conversation total, a pending step and a settled one, exactly as the legacy workspace words them.

import type { ContextWindow, ModelDescriptor, TokenUsage, TurnUsageStep } from "@/features/chat/api";

const tokenCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const formatTokens = new Intl.NumberFormat().format;

// Pi's input counter excludes cached input, so the four disjoint counters are shown separately rather than summed.
export function usageText(usage?: TokenUsage): string {
  const counts = [usage?.input, usage?.output, usage?.cacheRead, usage?.cacheWrite];
  return counts.every(tokenCount)
    ? counts
        .map((count, index) => `${["Uncached in", "Out", "Cache read", "Cache write"][index]} ${formatTokens(count as number)}`)
        .join(" · ")
    : "No token usage reported";
}

export function contextText(context?: ContextWindow): string {
  if (!tokenCount(context?.tokens)) return "";
  const size = `Context ≈${formatTokens(context.tokens)}`;
  const limit =
    tokenCount(context.window) && context.window > 0
      ? ` / ${formatTokens(context.window)} (${Math.round((100 * context.tokens) / context.window)}%)`
      : "";
  return `${size}${limit} tokens${context.compacting ? " · Compacting" : ""}`;
}

export const profileLabel = ({ model, thinkingLevel }: ModelDescriptor) =>
  `${model}${thinkingLevel ? ` · ${thinkingLevel}` : ""}`;

// What a pending turn says about itself. The relay omits the activity on an older answer, which is still "pending".
export function activityLabel(activity?: "queued" | "running"): string {
  if (activity === "queued") return "Queued.";
  if (activity === "running") return "Running.";
  return "Reply pending.";
}

// The legacy workspace's word for a tool's own status, not the raw wire value.
const TOOL_STATUS: Record<string, string> = {
  ok: "ok",
  error: "failed",
  pending: "queued",
  running: "running",
  done: "ok",
};

export const toolStatusLabel = (status: string): string => TOOL_STATUS[status] ?? status;

export function stepText(step: TurnUsageStep): string {
  const status = step.status === "error" ? " · Failed" : step.status === "aborted" ? " · Aborted" : "";
  return `${step.model}${status} — ${usageText(step.usage)}`;
}
