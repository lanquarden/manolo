// The Chat status line: one turn's state as a single line, and the flat list of calls and thinking rows beneath it.
//
// Everything here is pure - no React, no network - so the rules read as the rules they are and are checked directly in
// `activity.test.mjs`:
//
//   - which word the turn shows: queued, running, waiting (a scheduled retry), thinking, writing the answer, succeeded
//     (a round finished while the model works again), done, or failed;
//   - which calls are listed, in what order, and with what key info: a shell call's command, a read or write call's path,
//     never the raw arguments JSON;
//   - what the right-aligned usage may claim. A call count and a total time come from the tools the projection carries. A
//     token count comes only from the turn's own usage ledger once this screen has read it; when it has not, the tokens are
//     left out rather than guessed. Nothing here invents a number to fill the line.
//
// The list is flat on purpose. A finished round's calls stay in their start order beside the current round's, with no
// per-round group or wrapper row, because the relay projects only the current round's tools and this screen keeps the rest.

import { statusCue, roundCue, type StatusTone } from "../../lib/status.ts";
import type { Live, Tool } from "@/features/chat/api";

export type ActivityUsage = {
  count?: string;
  tokens?: string;
  // A settled total, already formatted.
  time?: string;
  // A call that is still running: the clock ticks in the component, from its start time when the relay reported one and
  // from the moment this page saw it otherwise.
  ticking?: boolean;
  startedAt?: number;
};

export type ActivityDetail = {
  keyInfo?: { label: string; value: string };
  output?: string;
  note?: string;
};

export type ActivityRow = {
  key: string;
  // Where the call sits in the list the turn carries, so the view can attach its own images to the row it belongs to.
  toolIndex: number;
  // The raw tool status, so the component maps the mark with the one status vocabulary rather than a copy of it.
  status: string;
  label: string;
  mono: boolean;
  summary?: string;
  usage: ActivityUsage;
  tails: string[];
  detail?: ActivityDetail;
};

export type TurnActivity = {
  tone: StatusTone;
  label: string;
  summary?: string;
  usage: ActivityUsage;
  tails: string[];
  // A thinking tail is prose rather than output lines: the component shows its last two rendered lines.
  tailBlock?: string;
  rows: ActivityRow[];
  // A settled turn has nothing running any more, so its folded line carries no second line.
  settled: boolean;
};

const stringValue = (value: unknown) => (typeof value === "string" ? value : undefined);

// A tool's arguments are a JSON object in practice. Anything else is left unread rather than half-parsed.
export function parseArgs(raw?: string): Record<string, unknown> {
  if (!raw) return {};
  try {
    const value: unknown = JSON.parse(raw);
    return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

// The one meaningful summary a call can carry: what it ran, or which file it touched. `shell` keeps its command and
// `read`/`write` keep their path; anything else shows its first string argument. An unknown shape stays empty rather than
// dumping the arguments blob back into the row.
export function toolSummary(tool: Pick<Tool, "name" | "args">): string {
  const args = parseArgs(tool.args);
  const first = Object.values(args).map(stringValue).find((value): value is string => Boolean(value));
  if (tool.name === "shell") return stringValue(args.command) ?? first ?? "";
  if (tool.name === "read" || tool.name === "write") return stringValue(args.path) ?? first ?? "";
  return first ?? "";
}

export function keyInfoLabel(name: string): string {
  if (name === "shell") return "command";
  if (name === "read" || name === "write") return "path";
  return "args";
}

export function formatDuration(ms?: number): string | undefined {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return undefined;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return `${minutes}m ${seconds}s`;
}

// The last lines of an output, which is what a terminal tail shows. Empty lines at the end are dropped, and a run of
// blank lines inside the last two is kept so the shape of the output survives.
export function lastLines(output?: string, count = 2): string[] {
  if (!output) return [];
  const lines = output.replace(/[\r\n]+$/, "").split(/\r\n|\r|\n/);
  return lines.slice(-count);
}

export function totalDuration(tools: readonly Tool[]): number | undefined {
  let total = 0;
  let recorded = false;
  for (const tool of tools) {
    if (typeof tool.durationMs === "number" && Number.isFinite(tool.durationMs)) {
      total += tool.durationMs;
      recorded = true;
    }
  }
  return recorded ? total : undefined;
}

export function callCount(tools: readonly Tool[]): string | undefined {
  if (!tools.length) return undefined;
  return `${tools.length} call${tools.length === 1 ? "" : "s"}`;
}

// The right-aligned usage, in one place, so the overview and a row cannot drift apart.
export function usageOf(tools: readonly Tool[], options: { tokens?: { input: number; output: number }; runningTool?: Tool } = {}): ActivityUsage {
  const { tokens, runningTool } = options;
  const settledTime = runningTool === undefined ? formatDuration(totalDuration(tools)) : undefined;
  const compact = (value: number) => value >= 1e6 ? `${(value / 1e6).toFixed(1)}M` : value >= 1e3 ? `${(value / 1e3).toFixed(1)}k` : String(value);
  return {
    ...(callCount(tools) !== undefined && { count: callCount(tools) }),
    ...(tokens && { tokens: `↑${compact(tokens.input)} ↓${compact(tokens.output)}` }),
    ...(runningTool !== undefined
      ? { ticking: true, ...(runningTool.startedAt !== undefined && { startedAt: runningTool.startedAt }) }
      : settledTime !== undefined ? { time: settledTime } : {}),
  };
}

function toolRow(tool: Tool, position: number, running: boolean): ActivityRow {
  const summary = toolSummary(tool);
  return {
    key: `${position}:${tool.name}:${tool.status}`,
    toolIndex: position,
    status: tool.status,
    label: tool.name,
    mono: true,
    ...(summary && { summary }),
    usage: running && tool.status === "running"
      ? { ...(tool.startedAt !== undefined && { startedAt: tool.startedAt }), ticking: true }
      : { ...(formatDuration(tool.durationMs) !== undefined && { time: formatDuration(tool.durationMs) }) },
    tails: running && tool.status === "running" ? lastLines(tool.output) : [],
    detail: {
      ...(summary && { keyInfo: { label: keyInfoLabel(tool.name), value: summary } }),
      ...(tool.output !== undefined && { output: tool.output }),
      ...(tool.diagnostics?.length && { note: tool.diagnostics.map((diagnostic) => diagnostic.message).join("\n") }),
    },
  };
}

export function rowsFromTools(tools: readonly Tool[], options: { running?: boolean; offset?: number } = {}): ActivityRow[] {
  const { running = false, offset = 0 } = options;
  return tools.map((tool, position) => toolRow(tool, position + offset, running));
}

// A finished round kept for the flat list. The relay projects only the current round's tools, so when a new model turn
// starts the previous round's calls would vanish; they are appended here instead, once, while the turn is still pending.
// The list stays in start order and is never grouped, which is the whole point of keeping it.
export function nextPriorTools(input: { priorTools?: readonly Tool[]; previousLive?: Live; nextLive?: Live }): Tool[] | undefined {
  const { priorTools, previousLive, nextLive } = input;
  const previous = previousLive?.tools ?? [];
  if (!previous.length) return priorTools && priorTools.length ? [...priorTools] : undefined;
  const previousTurns = previousLive?.turns ?? 0;
  const nextTurns = nextLive?.turns ?? 0;
  const sameRound = (nextLive?.tools?.length ?? 0) > 0 && nextTurns === previousTurns;
  if (sameRound) return priorTools && priorTools.length ? [...priorTools] : undefined;
  if (nextTurns > previousTurns) return [...(priorTools ?? []), ...previous];
  return priorTools && priorTools.length ? [...priorTools] : undefined;
}

export type ActivityInput = {
  status: "pending" | "done" | "failed";
  activity?: "queued" | "running";
  live?: Live;
  tools?: readonly Tool[];
  // Calls of rounds this screen already watched; the relay projects only the current round.
  priorTools?: readonly Tool[];
  tokens?: { input: number; output: number };
};

// The one fold: how a turn's projection becomes the line and its flat list.
export function foldTurnActivity({ status, activity, live, tools, priorTools, tokens }: ActivityInput): TurnActivity {
  const pending = status === "pending";
  const settledTools = tools ?? [];
  const prior = priorTools ?? [];
  const current = pending ? live?.tools ?? [] : [];
  const listed = pending ? [...prior, ...current] : [...settledTools];
  const running = current.find((tool) => tool.status === "running");
  const usage = usageOf(listed, { tokens, ...(running !== undefined && { runningTool: running }) });

  if (!pending) {
    // Nothing is running any more, so the line stays folded: the word and the usage, no second line.
    return {
      tone: status === "done" ? "success" : "failure",
      label: status === "done" ? "Done" : "Failed",
      usage,
      tails: [],
      rows: rowsFromTools(settledTools, { running: false }),
      settled: true,
    };
  }

  const rows = [...rowsFromTools(prior, { running: false }), ...rowsFromTools(current, { running: true, offset: prior.length })];

  if (live?.retry) {
    return {
      tone: "waiting",
      label: "Waiting",
      summary: `Retrying · attempt ${(live.attempt ?? 0) + 1} · ${live.retry}`,
      usage,
      tails: [],
      rows,
      settled: false,
    };
  }

  if (current.length > 0) {
    if (running) {
      // A running call is the newest thing on screen: its name, its key info and its last two output lines.
      const summary = toolSummary(running);
      return {
        tone: "running",
        label: "Running",
        summary: [running.name, summary].filter(Boolean).join(" · "),
        usage,
        tails: lastLines(running.output),
        rows,
        settled: false,
      };
    }
    // The round's calls all finished while the model works again: the round's own cue, never a green "Done" the turn has
    // not reached.
    const cue = roundCue(current.map((tool) => tool.status));
    const names = [...new Set(listed.map((tool) => tool.name))];
    return {
      tone: cue.tone,
      label: cue.label,
      summary: `${names.join(", ")} · ${current.length === 1 ? "finished" : "all finished"}`,
      usage,
      tails: [],
      rows,
      settled: false,
    };
  }

  if (live?.text) {
    return { tone: "running", label: "Writing", summary: "answer streaming", usage, tails: [], rows, settled: false };
  }

  if (live?.thinking) {
    return {
      tone: "running",
      label: "Thinking",
      summary: `round ${(live.turns ?? 0) + 1}`,
      usage,
      tails: [],
      tailBlock: live.thinking,
      rows,
      settled: false,
    };
  }

  return {
    tone: statusCue(activity === "queued" ? "queued" : "running").tone,
    label: activity === "queued" ? "Queued" : "Running",
    summary: activity === "queued" ? "waiting for the worker" : undefined,
    usage,
    tails: [],
    rows,
    settled: false,
  };
}
