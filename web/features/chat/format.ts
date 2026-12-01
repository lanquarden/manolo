// Token and context labels for Chat's compact footer and the expanded usage details.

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

function compactTokens(n: number) {
  const scale = n >= 1e9 ? 1e9 : n >= 1e6 ? 1e6 : n >= 1e3 ? 1e3 : 1;
  if (scale === 1) return String(n);
  const amount = n / scale;
  return amount.toFixed(amount < 10 ? 1 : 0) + ({ 1e3: "k", 1e6: "M", 1e9: "B" })[scale];
}

export function chatUsageLine(usage?: TokenUsage, context?: ContextWindow): string {
  const parts = [];
  if (usage && [usage.input, usage.output, usage.cacheRead, usage.cacheWrite].every(tokenCount)) {
    const { input, output, cacheRead, cacheWrite } = usage;
    const prompt = input + cacheRead + cacheWrite;
    parts.push(`↑${compactTokens(input)}`, `↓${compactTokens(output)}`,
      `R${compactTokens(cacheRead)}`, `W${compactTokens(cacheWrite)}`);
    if (prompt > 0) parts.push(`CH${(100 * cacheRead / prompt).toFixed(1)}%`);
  }
  if (tokenCount(context?.tokens)) {
    parts.push(tokenCount(context.window) && context.window > 0
      ? `${(100 * context.tokens / context.window).toFixed(1)}%/${compactTokens(context.window)}`
      : `Context ≈${compactTokens(context.tokens)}`);
    if (context.compacting) parts.push("Compacting");
  }
  return parts.join(" ");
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
