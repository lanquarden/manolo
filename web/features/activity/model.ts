// The one progress primitive: what a running turn or Task is doing, as a single line and the flat list of calls under it.
//
// Both surfaces fold the same projections into this shape and render it with the same component (`./line.tsx`): the Chat
// transcript's turn and the Task detail's Execution pane. Everything here is pure - no React, no network - so the rules
// read as the rules they are and are checked directly in `model.test.mjs`:
//
//   - which word the activity shows: queued, running, waiting (a scheduled retry), thinking, writing the answer, succeeded
//     (a round finished while the model works again), done, failed or cancelled;
//   - what the line keeps saying after a round finishes and before the next source arrives: the round's own word and its
//     last call, never a bare "Running" that would read as a step backwards;
//   - which calls are listed, in what order, and with what key info: a shell call's command, a read or write call's path,
//     never the raw arguments JSON;
//   - what a thinking trace may claim: the newest characters of the *live* reasoning and nothing else, because no Manolo
//     store persists it. The label says so, and the retained text has a fixed budget so a long run cannot grow the DOM;
//   - what the right-aligned usage may claim. A call count and a total time come from the tools the projection carries. A
//     token count comes only from the aggregate the worker recorded for this turn when it settled - input and output, both
//     or neither; when the turn reported none, the tokens are left out rather than guessed. Nothing here invents a number to
//     fill the line.
//
// The list is flat on purpose. A finished round's calls stay in their start order beside the current round's, with no
// per-round group or wrapper row, because the relay projects only the current round's tools and this view keeps the rest.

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
  // A file change a tool reported live. The Chat projection never carried one; a Task's live slot can.
  diff?: string;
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

// The live reasoning, as the line may show it. `live` is not decoration: thinking is the streamed generation's own content
// and no Manolo store keeps it, so it exists only while that generation does. A reload shows no reasoning, and the label
// says so rather than implying a record that is not there.
export type ActivityThinking = {
  // The newest characters of the stream, at most THINKING_TEXT_BUDGET (plus the ellipsis when older text was dropped).
  text: string;
  truncated: boolean;
  label: string;
  live: true;
};

export type ActivityView = {
  tone: StatusTone;
  label: string;
  summary?: string;
  usage: ActivityUsage;
  tails: string[];
  // A thinking tail is prose rather than output lines: the component shows its newest lines, scrolled to the end.
  thinking?: ActivityThinking;
  rows: ActivityRow[];
  // A settled turn has nothing running any more, so its folded line carries no second line.
  settled: boolean;
};

// The retained reasoning has a fixed budget: the line keeps the newest characters of the stream and drops the oldest, so a
// long run cannot grow the DOM frame after frame. The relay bounds the payload too (16k), which is why this is a display
// budget rather than the only cap.
export const THINKING_TEXT_BUDGET = 4_000;
// Said next to the trace itself. "live" is the whole contract: the text is the current generation's, and not saved.
export const THINKING_LABEL = "thinking · live, not saved";

// The retained tool rows are bounded for the same reason: a turn that runs for hours keeps its newest rounds, not all of
// them. The relay's own tool list is bounded too; this cap is about what one page holds after many rounds.
export const MAX_RETAINED_TOOLS = 200;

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
      ...(tool.diff !== undefined && { diff: tool.diff }),
      ...(tool.diagnostics?.length && { note: tool.diagnostics.map((diagnostic) => diagnostic.message).join("\n") }),
    },
  };
}

export function rowsFromTools(tools: readonly Tool[], options: { running?: boolean; offset?: number } = {}): ActivityRow[] {
  const { running = false, offset = 0 } = options;
  return tools.map((tool, position) => toolRow(tool, position + offset, running));
}

export type ToolHistory = {
  priorTools?: Tool[];
  lastRound?: Tool[];
};

// The rounds this screen has already seen, and the one that finished last.
//
// The relay projects only the *current* round, so a finished round's calls would vanish the moment the model starts again.
// `priorTools` is the flat list every round is kept in, in start order. `lastRound` is the same round on its own, because
// the line keeps saying what that round did until the next activity source (thinking or text) arrives: one state change,
// no flicker back to a bare "Running" in the gap.
//
// A round that is still streaming (same generation, tools still projected) adds nothing. A round that cleared - because
// the next generation started, or because the relay projected no live round at all - is appended once and becomes the last
// round. Both lists are bounded so a long run keeps its newest rounds rather than every one.
export function nextToolHistory(input: {
  priorTools?: readonly Tool[];
  lastRound?: readonly Tool[];
  previousLive?: Live;
  nextLive?: Live;
}): ToolHistory {
  const { previousLive, nextLive } = input;
  const prior = input.priorTools ? [...input.priorTools] : [];
  const kept: ToolHistory = {
    ...(prior.length > 0 && { priorTools: prior }),
    ...(input.lastRound && input.lastRound.length > 0 && { lastRound: [...input.lastRound] }),
  };
  const previous = previousLive?.tools ?? [];
  if (!previous.length) return kept;
  const next = nextLive?.tools ?? [];
  const previousTurns = previousLive?.turns ?? 0;
  const nextTurns = nextLive?.turns ?? 0;
  // The same round is still being projected: a call's own status changed, the round has not cleared.
  if (next.length > 0 && nextTurns === previousTurns) return kept;
  // The round cleared: the next generation started, or the relay now projects no live round. Keep it, and keep its word.
  if (next.length === 0 || nextTurns > previousTurns) {
    return {
      priorTools: [...prior, ...previous].slice(-MAX_RETAINED_TOOLS),
      lastRound: previous.slice(-MAX_RETAINED_TOOLS),
    };
  }
  // A snapshot that went backwards is not evidence of a new round: keep what was already read.
  return kept;
}

// The flat list alone, for callers that only render the rows.
export function nextPriorTools(input: {
  priorTools?: readonly Tool[];
  previousLive?: Live;
  nextLive?: Live;
}): Tool[] | undefined {
  return nextToolHistory(input).priorTools;
}

// The newest characters of the streamed reasoning, with an explicit label. Thinking is never persisted by Manolo, so the
// only honest claim is that this is live text; the budget is what keeps the block (and the DOM) bounded on a long run.
export function thinkingTail(source?: string): ActivityThinking | undefined {
  if (!source) return undefined;
  const text = source;
  if (text.length <= THINKING_TEXT_BUDGET) {
    return { text, truncated: false, label: THINKING_LABEL, live: true };
  }
  // Keep the newest characters, marked so nobody mistakes the start of the tail for the start of the reasoning.
  return { text: `…${text.slice(-THINKING_TEXT_BUDGET)}`, truncated: true, label: THINKING_LABEL, live: true };
}

// The line a finished round leaves behind until the next source arrives: the round's own word, the call that finished
// last, and its newest output lines. The same shape is used whether the round is still the current projection or has just
// moved into the retained list, which is what makes the gap one state rather than two.
function finishedRound(tools: readonly Tool[], rows: ActivityRow[], usage: ActivityUsage): ActivityView {
  const cue = roundCue(tools.map((tool) => tool.status));
  const last = tools[tools.length - 1];
  const summary = last ? [last.name, toolSummary(last)].filter(Boolean).join(" · ") : undefined;
  return {
    tone: cue.tone,
    label: cue.label,
    ...(summary && { summary }),
    usage,
    tails: last ? lastLines(last.output) : [],
    rows,
    settled: false,
  };
}

export type ActivityInput = {
  // The turn's or Task's own phase. `done`, `failed` and `cancelled` are settled; anything else is still going.
  status: "pending" | "done" | "failed" | "cancelled";
  activity?: "queued" | "running";
  live?: Live;
  tools?: readonly Tool[];
  // Calls of rounds this screen already watched, and the round that finished last.
  priorTools?: readonly Tool[];
  lastRound?: readonly Tool[];
  tokens?: { input: number; output: number };
};

// The one fold: how a turn's or Task's projection becomes the line and its flat list.
export function foldActivity({ status, activity, live, tools, priorTools, lastRound, tokens }: ActivityInput): ActivityView {
  const pending = status === "pending";
  const settledTools = tools ?? [];
  const prior = priorTools ?? [];
  const current = pending ? live?.tools ?? [] : [];
  const listed = pending ? [...prior, ...current] : [...settledTools];
  const running = current.find((tool) => tool.status === "running");
  const usage = usageOf(listed, { tokens, ...(running !== undefined && { runningTool: running }) });

  if (!pending) {
    // Nothing is running any more, so the line stays folded: the word and the usage, no second line.
    const cue = statusCue(status);
    return {
      tone: cue.tone,
      label: cue.label,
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
    // not reached, and the last call kept on the line until the next source replaces it.
    return finishedRound(current, rows, usage);
  }

  if (live?.text) {
    return { tone: "running", label: "Writing", summary: "answer streaming", usage, tails: [], rows, settled: false };
  }

  const thinking = thinkingTail(live?.thinking);
  if (thinking) {
    return {
      tone: "running",
      label: "Thinking",
      summary: `round ${(live?.turns ?? 0) + 1}`,
      usage,
      tails: [],
      thinking,
      rows,
      settled: false,
    };
  }

  // The gap between a finished round and the next source. The relay clears the round's tools before the provider streams
  // again, and for that moment there is no running call and no text: falling through to a bare "Running" would read as a
  // step backwards. The round that just finished keeps the line, so the only change is the one into Thinking or Writing.
  const round = lastRound && lastRound.length > 0 ? lastRound : undefined;
  if (round) return finishedRound(round, rows, usage);

  // Nothing has run yet in this turn: the request itself is the activity.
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
