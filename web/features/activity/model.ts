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
//   - what a thinking trace may claim: the newest characters of the *live* reasoning and nothing else. The label says which
//     transcript it is missing from, and the retained text has a fixed budget applied to what is rendered, so a long run
//     cannot grow the DOM;
//   - what the right-aligned usage may claim. A call count and a total time come from the tools the projection carries, and
//     the count is the turn's own: calls a cap removed from the retained list are carried as a number, so the count and the
//     list's "not shown" line describe the same turn instead of the size of what survived the cap. A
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

// The live reasoning, as the line may show it. `live` is not decoration: thinking is the current generation's own content.
// It is stored - Pi Durable commits the throttled partial of the in-flight response into the conversation's `pi.live`
// document on the SQLite-backed harness, and the settled assistant message keeps the same blocks - but this *transcript*
// does not carry it (both transcript projections keep text blocks only). The label names that gap and nothing more.
export type ActivityThinking = {
  // The newest characters of the stream, at most THINKING_TEXT_BUDGET including the ellipsis when older text was dropped.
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
  // Calls of this turn the list is not showing, either because an earlier round was already capped or because this render's
  // own cap removed rows. Reported rather than silent: the list says how many of the turn's earlier calls it is not showing,
  // and the usage count still counts them.
  droppedRows?: number;
  // A settled turn has nothing running any more, so its folded line carries no second line.
  settled: boolean;
};

// The retained reasoning has a fixed budget, applied to what is rendered: the line keeps the newest characters and drops the
// oldest, so a long run cannot grow the DOM frame after frame. The ellipsis that marks the drop is part of the budget, which
// is why the rendered text is at most this many UTF-16 units. The producers bound the payload too (16k, as a tail), which is
// why this is a display budget rather than the only cap.
export const THINKING_TEXT_BUDGET = 4_000;
// Said next to the trace itself. "live" and "not in this transcript" are the whole claim: this is the current generation's
// streamed reasoning, and the transcript a reader can reopen does not keep it. Claiming it is unsaved would be false - Pi
// Durable commits it into the conversation's own document and the assistant entry keeps it.
export const THINKING_LABEL = "thinking · live, not in this transcript";

// The retained tool rows are bounded for the same reason, and the bound is on the rendered list: a turn that runs for hours
// keeps its newest rounds, not all of them. The relay's own tool list is bounded too (one round); this cap is about the flat
// list after many rounds.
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

// `dropped` is the number of calls an earlier cap already removed from the list handed in: the count is the turn's own, not
// the length of what is left of it. A capped list that reported its own length would undercount the turn without saying so.
export function callCount(tools: readonly Tool[], dropped = 0): string | undefined {
  const total = tools.length + Math.max(0, dropped);
  if (!total) return undefined;
  return `${total} call${total === 1 ? "" : "s"}`;
}

// The right-aligned usage, in one place, so the overview and a row cannot drift apart.
export function usageOf(
  tools: readonly Tool[],
  options: { tokens?: { input: number; output: number }; runningTool?: Tool; dropped?: number } = {},
): ActivityUsage {
  const { tokens, runningTool, dropped = 0 } = options;
  const settledTime = runningTool === undefined ? formatDuration(totalDuration(tools)) : undefined;
  const compact = (value: number) => value >= 1e6 ? `${(value / 1e6).toFixed(1)}M` : value >= 1e3 ? `${(value / 1e3).toFixed(1)}k` : String(value);
  return {
    ...(callCount(tools, dropped) !== undefined && { count: callCount(tools, dropped) }),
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
  // How many calls the retained list has already dropped to stay within MAX_RETAINED_TOOLS. It is carried forward rather than
  // recomputed, because the list it was dropped from is gone: the view still has to say how many of the turn's calls it is
  // not showing, and the usage still has to count them.
  dropped?: number;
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
  // The count a previous result of this fold carried, so the cap's removals accumulate rather than reset.
  dropped?: number;
}): ToolHistory {
  const { previousLive, nextLive } = input;
  const prior = input.priorTools ? [...input.priorTools] : [];
  const dropped = Math.max(0, input.dropped ?? 0);
  const kept: ToolHistory = {
    ...(prior.length > 0 && { priorTools: prior }),
    ...(input.lastRound && input.lastRound.length > 0 && { lastRound: [...input.lastRound] }),
    ...(dropped > 0 && { dropped }),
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
    // The cap is on the retained list, and what it removes is counted here: `dropped` accumulates across rounds, so five rounds
    // of 60 calls read as 300 calls with 100 not shown rather than as the 200 that survived the cap.
    const combined = [...prior, ...previous];
    const bounded = combined.slice(-MAX_RETAINED_TOOLS);
    const droppedNow = dropped + (combined.length - bounded.length);
    return {
      priorTools: bounded,
      lastRound: previous.slice(-MAX_RETAINED_TOOLS),
      ...(droppedNow > 0 && { dropped: droppedNow }),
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
  dropped?: number;
}): Tool[] | undefined {
  return nextToolHistory(input).priorTools;
}

// The newest characters of a stream, for the fields a reader watches from the end, marked when older text was dropped. The
// result is at most `limit` UTF-16 units, the ellipsis included, so the budget is a property of what is rendered rather than
// of what arrived. A tail never begins inside a surrogate pair: half an emoji renders as a replacement character, so the pair
// is dropped whole. `src/view-limits.mjs` keeps the same rule for the worker's and the relay's own bound.
export function tailText(value: string, limit: number): { text: string; truncated: boolean } {
  if (value.length <= limit) return { text: value, truncated: false };
  // One unit of the budget is the marker itself.
  let start = value.length - (limit - 1);
  const code = value.charCodeAt(start);
  if (code >= 0xdc00 && code <= 0xdfff) start += 1;
  return { text: `…${value.slice(start)}`, truncated: true };
}

// The newest characters of the streamed reasoning, with an explicit label. The budget is what keeps the block (and the DOM)
// bounded on a long run, and it is the rendered text that stays within it - the marker included. A stream that has produced
// nothing but whitespace is not reasoning yet: it gets no trace and no label claiming one.
export function thinkingTail(source?: string): ActivityThinking | undefined {
  if (!source || !source.trim()) return undefined;
  return { ...tailText(source, THINKING_TEXT_BUDGET), label: THINKING_LABEL, live: true };
}

// The line a finished round leaves behind until the next source arrives: the round's own word, the call that finished
// last, and its newest output lines. The same shape is used whether the round is still the current projection or has just
// moved into the retained list, which is what makes the gap one state rather than two.
function finishedRound(tools: readonly Tool[], rows: ActivityRow[], usage: ActivityUsage, extra: { droppedRows?: number } = {}): ActivityView {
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
    ...extra,
    settled: false,
  };
}

export type ActivityInput = {
  // The turn's or Task's own phase. `done`, `failed` and `cancelled` are settled; anything else is still going.
  status: "pending" | "done" | "failed" | "cancelled";
  activity?: "queued" | "running";
  live?: Live;
  tools?: readonly Tool[];
  // Calls of rounds this screen already watched, the round that finished last, and how many earlier calls the retained list
  // already dropped (carried from `nextToolHistory`).
  priorTools?: readonly Tool[];
  lastRound?: readonly Tool[];
  droppedTools?: number;
  tokens?: { input: number; output: number };
};

// The one fold: how a turn's or Task's projection becomes the line and its flat list.
export function foldActivity({ status, activity, live, tools, priorTools, lastRound, droppedTools, tokens }: ActivityInput): ActivityView {
  const pending = status === "pending";
  const settledTools = tools ?? [];
  const prior = priorTools ?? [];
  const current = pending ? live?.tools ?? [] : [];
  const listed = pending ? [...prior, ...current] : [...settledTools];
  const running = current.find((tool) => tool.status === "running");
  // A settled turn carries its whole transcript, so a drop from the retained rounds applies only while it is still running.
  const carried = pending ? Math.max(0, droppedTools ?? 0) : 0;
  const usage = usageOf(listed, { tokens, ...(carried > 0 && { dropped: carried }), ...(running !== undefined && { runningTool: running }) });

  // The rendered list is bounded, and the bound is on what is rendered rather than on either input: 200 retained calls plus
  // a 24-call round is 224 rows, which is the number a page would hold. The newest rows are the ones kept - the current round
  // is the activity - and how many were dropped is reported, so the list says it is continuing an earlier turn instead of
  // quietly starting in the middle of it.
  const allRows = pending
    ? [...rowsFromTools(prior, { running: false }), ...rowsFromTools(current, { running: true, offset: prior.length })]
    : rowsFromTools(settledTools, { running: false });
  const rows = allRows.slice(-MAX_RETAINED_TOOLS);
  // What the list is not showing is the calls the retained rounds already lost to their own cap, plus whatever this render's
  // cap removed. Reporting only the second number would claim a 300-call turn was 260 calls with 60 missing.
  const droppedRows = carried + (allRows.length - rows.length);
  const bounded = droppedRows > 0 ? { droppedRows } : {};

  if (!pending) {
    // Nothing is running any more, so the line stays folded: the word and the usage, no second line.
    const cue = statusCue(status);
    return {
      tone: cue.tone,
      label: cue.label,
      usage,
      tails: [],
      rows,
      ...bounded,
      settled: true,
    };
  }

  if (live?.retry) {
    return {
      tone: "waiting",
      label: "Waiting",
      summary: `Retrying · attempt ${(live.attempt ?? 0) + 1} · ${live.retry}`,
      usage,
      tails: [],
      rows,
      ...bounded,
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
        ...bounded,
        settled: false,
      };
    }
    // The round's calls all finished while the model works again: the round's own cue, never a green "Done" the turn has
    // not reached, and the last call kept on the line until the next source replaces it.
    return finishedRound(current, rows, usage, bounded);
  }

  if (live?.text) {
    return { tone: "running", label: "Writing", summary: "answer streaming", usage, tails: [], rows, ...bounded, settled: false };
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
      ...bounded,
      settled: false,
    };
  }

  // The gap between a finished round and the next source. The relay clears the round's tools before the provider streams
  // again, and for that moment there is no running call and no text: falling through to a bare "Running" would read as a
  // step backwards. The round that just finished keeps the line, so the only change is the one into Thinking or Writing.
  const round = lastRound && lastRound.length > 0 ? lastRound : undefined;
  if (round) return finishedRound(round, rows, usage, bounded);

  // Nothing has run yet in this turn: the request itself is the activity.
  return {
    tone: statusCue(activity === "queued" ? "queued" : "running").tone,
    label: activity === "queued" ? "Queued" : "Running",
    summary: activity === "queued" ? "waiting for the worker" : undefined,
    usage,
    tails: [],
    rows,
    ...bounded,
    settled: false,
  };
}
