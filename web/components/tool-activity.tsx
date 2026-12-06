"use client";

import { ChevronRight, CornerDownRight } from "lucide-react";
import { useEffect, useState } from "react";
import { StatusCue, StatusMark } from "@/components/status-cue";
import { roundCue } from "@/lib/status";

type ToolActivityItem = {
  name: string;
  status: string;
  args?: string;
  output?: string;
  diff?: string;
  durationMs?: number;
  startedAt?: number;
  droppedLines?: number;
  droppedBytes?: number;
  diagnostics?: { message: string; severity?: string }[];
};

const statusLabel = (status: string) => {
  if (status === "pending") return "queued";
  if (status === "sleeping") return "paused";
  if (status === "done") return "ok";
  if (status === "error") return "failed";
  return status;
};
const isQueued = (status: string) => status === "pending" || status === "queued";
const isFailed = (status: string) => status === "error" || status === "failed";

export function ToolActivity<T extends ToolActivityItem>({
  tools, liveRound, renderImages,
}: {
  tools: readonly T[];
  liveRound?: { turns?: number; attempt?: number };
  renderImages?: (tool: T) => React.ReactNode;
}) {
  if (!tools.length) return null;
  const running = liveRound === undefined ? [] : tools.filter((tool) => tool.status === "running");
  const current = running[0];
  const queued = liveRound === undefined ? 0 : tools.filter((tool) => isQueued(tool.status)).length;
  const failed = tools.filter((tool) => isFailed(tool.status)).length;
  const waiting = liveRound ? tools.filter((tool) => tool.status === "sleeping" || tool.status === "waiting").length : 0;
  // Live slots only have an identity within the current round; settled tools are a different list.
  const round = liveRound ? `${liveRound.turns ?? 0}:${liveRound.attempt ?? 0}` : "settled";
  // One cue for the whole round, from the same mapping the cards use: a running call first, then a failure, and only an
  // all-succeeded round reads as a success.
  const cue = roundCue(tools.map((tool) => tool.status));
  const keyFor = (tool: T, position: number) => `${round}:${position}:${tool.name}`;
  return (
    <details className="tool-activity group/activity min-w-0 rounded border text-xs">
      <summary className="cursor-pointer list-none rounded px-2 py-1.5 focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
        <span className="flex min-w-0 items-center gap-1.5">
          <ChevronRight aria-hidden="true" className="size-3 shrink-0 text-muted-foreground group-open/activity:rotate-90" />
          <StatusMark label={`Tool round: ${cue.label}`} tone={cue.tone} />
          {current ? (
            <>
              <span className="truncate font-mono font-medium">{current.name}</span>
              <span className="shrink-0 text-muted-foreground">· running · <Elapsed key={keyFor(current, tools.indexOf(current))} startedAt={current.startedAt} /></span>
              {running.length > 1 ? <span className="shrink-0 text-muted-foreground">+{running.length - 1} running</span> : null}
            </>
          ) : <span className="font-medium">{tools.length} tool {tools.length === 1 ? "call" : "calls"}</span>}
          {queued > 0 ? <span className="shrink-0 text-muted-foreground">· {queued} queued</span> : null}
          {waiting > 0 ? <span className="shrink-0 text-muted-foreground">· {waiting} waiting</span> : null}
          {failed > 0 ? <span className="shrink-0 text-destructive">· {failed} failed</span> : null}
        </span>
        {current ? (
          <span className="mt-1 block ps-[1.125rem] group-open/activity:hidden">
            <OutputTail output={current.output} />
          </span>
        ) : null}
      </summary>
      <ul className="flex min-w-0 flex-col gap-1.5 px-2 pb-2">
        {tools.map((tool, position) => (
          <li className="min-w-0" key={keyFor(tool, position)}>
            <ToolCard tool={tool} running={liveRound !== undefined && tool.status === "running"} renderImages={renderImages} />
          </li>
        ))}
      </ul>
    </details>
  );
}

function ToolCard<T extends ToolActivityItem>({
  tool, running, renderImages,
}: {
  tool: T;
  running: boolean;
  renderImages?: (tool: T) => React.ReactNode;
}) {
  const preview = (tool.args ?? "").replace(/\s+/g, " ").trim().slice(0, 90);
  return (
    <details className="tool-card group/card min-w-0 rounded border" data-status={tool.status}>
      <summary className="cursor-pointer list-none rounded px-2 py-1 focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
        <span className="flex min-w-0 items-center gap-1.5">
          <ChevronRight aria-hidden="true" className="size-3 shrink-0 text-muted-foreground group-open/card:rotate-90" />
          <StatusCue status={tool.status} />
          <span className="truncate font-mono font-medium">{tool.name}</span>
          <span className={isFailed(tool.status) ? "shrink-0 text-destructive" : "shrink-0 text-muted-foreground"}>
            {statusLabel(tool.status)}{running ? <> · <Elapsed startedAt={tool.startedAt} /></> : null}
          </span>
          {preview ? <span className="min-w-0 flex-1 truncate text-muted-foreground">{preview}</span> : null}
        </span>
        {running ? (
          <span className="mt-1 block ps-[1.125rem] group-open/card:hidden">
            <OutputTail output={tool.output} />
          </span>
        ) : null}
      </summary>
      <div className="flex min-w-0 flex-col gap-1.5 px-2 pb-2">
        {renderImages?.(tool)}
        {Number.isFinite(tool.durationMs) ? <p className="text-muted-foreground">{tool.durationMs} ms</p> : null}
        {tool.args ? <CodeBlock label="Tool arguments" text={tool.args} /> : null}
        {tool.diff ? <CodeBlock label="Tool diff" text={tool.diff} /> : null}
        {tool.output ? <CodeBlock label="Tool output" text={tool.output} /> : null}
        {tool.droppedLines ? <p className="text-muted-foreground">{tool.droppedLines} earlier lines dropped.</p> : null}
        {!tool.droppedLines && tool.droppedBytes ? <p className="text-muted-foreground">{tool.droppedBytes} earlier bytes dropped.</p> : null}
        {tool.diagnostics?.length ? (
          <ul className="flex flex-col gap-0.5">
            {tool.diagnostics.map((note, position) => (
              <li className={note.severity === "error" ? "text-destructive" : "text-muted-foreground"} key={position}>
                {note.message}
              </li>
            ))}
          </ul>
        ) : null}
        {running && !tool.output ? <p className="text-muted-foreground">Waiting for output…</p> : null}
      </div>
    </details>
  );
}

function OutputTail({ output }: { output?: string }) {
  const lines = output?.replace(/[\r\n]+$/, "").split(/\r\n|\r|\n/).slice(-2);
  return (
    <span className="flex min-w-0 items-start gap-1.5 text-muted-foreground">
      <CornerDownRight aria-hidden="true" className="size-3 shrink-0" />
      {lines?.some((line) => line.trim()) ? (
        <span className="tool-output-tail min-w-0 font-mono">
          {lines.map((line, position) => (
            <span className="block min-h-[1lh] overflow-hidden text-ellipsis whitespace-pre" key={position}>{line}</span>
          ))}
        </span>
      ) : <span>Waiting for output…</span>}
    </span>
  );
}

// The live clock of a running call. Exported so the Chat status line ticks with the same rule the tool cards use.
export function Elapsed({ startedAt }: { startedAt?: number }) {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const seenAt = performance.now();
    const elapsedOnArrival = startedAt === undefined ? 0 : Math.max(0, Date.now() - startedAt);
    const tick = () => setSeconds(Math.floor((elapsedOnArrival + performance.now() - seenAt) / 1000));
    const first = setTimeout(tick, 0);
    const timer = setInterval(tick, 1000);
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }, [startedAt]);
  const elapsed = seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  return (
    <span className="tabular-nums" title={startedAt === undefined ? "Time since this page saw the tool running" : "Time since the tool started"}>
      {startedAt === undefined ? "~" : ""}{elapsed}
    </span>
  );
}

function CodeBlock({ label, text }: { label: string; text: string }) {
  return (
    <pre
      aria-label={label}
      className="max-h-56 overflow-auto rounded bg-muted p-2 font-mono text-sm leading-relaxed whitespace-pre-wrap wrap-anywhere"
      tabIndex={0}
    >
      {text}
    </pre>
  );
}
