"use client";

// The one status line the Chat screen draws, and the flat list of calls under it.
//
// The layout is the reviewed one: a disclosure, the workspace's own status mark, an 8 px gap, the activity word, then the
// right-aligned usage (call count · tokens · time). A second line carries the key info or the phase, and at most two more
// carry the tail of a running call or of the model's reasoning. Nothing else is on the line: no round wrapper, no nested
// "N tool calls" summary, and a settled turn shows the single folded line and nothing under it.
//
// The rows are the same shape as the line, one per call, in start order. Opening a row shows its key info and its output;
// opening the line shows the flat list. Both are `<details>`, so the page needs no script for them and a keyboard user gets
// the native behaviour.
//
// Reuse: Task details keep rendering `ToolActivity` today. This component takes plain data (`TurnActivity`), so a Task row
// can render the same primitive later without the Chat view or its data shapes.

import { ChevronRight, CornerDownRight } from "lucide-react";
import { useEffect, useRef } from "react";
import { Elapsed } from "@/components/tool-activity";
import { StatusMark } from "@/components/status-cue";
import type { ActivityRow, ActivityUsage, TurnActivity } from "@/features/chat/activity";
import { statusCue } from "@/lib/status";
import { cn } from "@/lib/utils";

// The indent every second line shares, so a tail sits under the word rather than under the mark: chevron 12 + gap 8 +
// mark 14 + gap 8.
const INDENT = "ps-[2.625rem]";

const Usage = ({ usage }: { usage: ActivityUsage }) => {
  const parts: React.ReactNode[] = [];
  if (usage.count) parts.push(usage.count);
  if (usage.tokens) parts.push(usage.tokens);
  if (usage.ticking) parts.push(<Elapsed key="elapsed" startedAt={usage.startedAt} />);
  else if (usage.time) parts.push(usage.time);
  if (!parts.length) return null;
  return (
    // Right-justified, and on its own line when the row is too narrow for it: `ms-auto` keeps it at the right edge either
    // way, because the line wraps rather than letting the key info push it out.
    <span className="ms-auto shrink-0 whitespace-nowrap text-muted-foreground tabular-nums">
      {parts.map((part, position) => (
        <span key={position}>{position > 0 ? " · " : null}{part}</span>
      ))}
    </span>
  );
};

// A thinking tail is prose, not output lines: the block is two lines tall and scrolled to its end, so it shows the newest
// reasoning rather than the oldest. Output tails are cut to their last two lines in `activity.ts` instead.
function TailBlock({ text }: { text: string }) {
  const node = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const element = node.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [text]);
  return (
    <span className="mt-0.5 flex min-w-0 items-start gap-1.5 text-muted-foreground">
      <CornerDownRight aria-hidden="true" className="size-3 shrink-0" />
      <span className="max-h-[2.6em] min-w-0 overflow-hidden whitespace-pre-wrap break-words" ref={node}>
        {text}
      </span>
    </span>
  );
}

function OutputTails({ lines }: { lines: string[] }) {
  const shown = lines.filter((line) => line.trim().length > 0);
  if (!shown.length) return null;
  return (
    <span className="mt-0.5 flex min-w-0 items-start gap-1.5 text-muted-foreground">
      <CornerDownRight aria-hidden="true" className="size-3 shrink-0" />
      <span className="tool-output-tail min-w-0 font-mono">
        {shown.map((line, position) => (
          <span className="block min-h-[1lh] overflow-hidden text-ellipsis whitespace-pre" key={position}>{line}</span>
        ))}
      </span>
    </span>
  );
}

const RowLine = ({ row, expanded }: { row: ActivityRow; expanded: boolean }) => (
  <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
    {expanded ? (
      <ChevronRight aria-hidden="true" className="size-3 shrink-0 text-muted-foreground group-open/row:rotate-90" />
    ) : (
      <span aria-hidden="true" className="size-3 shrink-0" />
    )}
    <StatusMark label={statusCue(row.status).label} tone={statusCue(row.status).tone} />
    <span className="flex min-w-0 flex-1 basis-0 items-center gap-1.5">
      <span className={cn("shrink-0 font-medium", row.mono && "font-mono")}>{row.label}</span>
      {row.summary ? (
        <>
          <span className="shrink-0 text-muted-foreground">·</span>
          <span className="min-w-0 truncate text-muted-foreground">{row.summary}</span>
        </>
      ) : null}
    </span>
    <Usage usage={row.usage} />
  </span>
);

function ActivityRowView({ row, renderImages }: { row: ActivityRow; renderImages?: (row: ActivityRow) => React.ReactNode }) {
  const tails = <OutputTails lines={row.tails} />;
  const detail = row.detail;
  const openable = Boolean(detail?.keyInfo || detail?.output || detail?.note);
  if (!openable) {
    return (
      <div className="min-w-0 rounded px-2 py-1" data-activity-row="">
        <RowLine expanded={false} row={row} />
        {tails}
      </div>
    );
  }
  return (
    <details className="group/row min-w-0" data-activity-row="">
      <summary className="cursor-pointer list-none rounded px-1 py-0.5 focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
        <RowLine expanded row={row} />
        {tails}
      </summary>
      <div className={cn("flex min-w-0 flex-col gap-1.5 pb-2", INDENT)}>
        {renderImages?.(row)}
        {detail?.keyInfo ? (
          <p className="min-w-0 break-words font-mono text-[0.75rem]">
            <span className="text-muted-foreground">{detail.keyInfo.label}: </span>
            {detail.keyInfo.value}
          </p>
        ) : null}
        {detail?.output ? (
          <pre
            aria-label="Tool output"
            className="max-h-56 overflow-auto rounded bg-muted p-2 font-mono text-sm leading-relaxed whitespace-pre-wrap wrap-anywhere"
            tabIndex={0}
          >
            {detail.output}
          </pre>
        ) : null}
        {detail?.note ? <p className="break-words text-[0.75rem] text-destructive">{detail.note}</p> : null}
      </div>
    </details>
  );
}

export function TurnStatusLine({ activity, renderImages }: { activity: TurnActivity; renderImages?: (row: ActivityRow) => React.ReactNode }) {
  const folded = (
    <>
      <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
        {activity.rows.length > 0 ? (
          <ChevronRight aria-hidden="true" className="size-3 shrink-0 text-muted-foreground group-open/line:rotate-90" />
        ) : (
          <span aria-hidden="true" className="size-3 shrink-0" />
        )}
        <StatusMark label={activity.label} tone={activity.tone} />
        <span className="shrink-0 font-medium">{activity.label}</span>
        <Usage usage={activity.usage} />
      </span>
      {/* The second and third lines belong to the folded line: expanded, the rows below carry the same detail, so the line
          does not repeat it. */}
      {activity.summary ? (
        <span className={cn("block truncate text-muted-foreground group-open/line:hidden", INDENT)}>{activity.summary}</span>
      ) : null}
      {activity.tailBlock ? (
        <span className={cn("block group-open/line:hidden", INDENT)}><TailBlock text={activity.tailBlock} /></span>
      ) : null}
      <span className={cn("block group-open/line:hidden", INDENT)}><OutputTails lines={activity.tails} /></span>
    </>
  );

  if (!activity.rows.length) {
    // Nothing to open: no disclosure, and therefore no chevron that would promise one.
    return <div className="min-w-0 rounded border px-2 py-1.5 text-xs" data-activity-line="">{folded}</div>;
  }

  return (
    <details className="group/line min-w-0 rounded border text-xs" data-activity-line="">
      <summary className="cursor-pointer list-none rounded px-2 py-1.5 focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
        {folded}
      </summary>
      <ul className="mt-1 flex min-w-0 flex-col gap-1.5 border-t px-2 pt-1.5 pb-2">
        {activity.rows.map((row) => (
          <li className="min-w-0" key={row.key}>
            <ActivityRowView renderImages={renderImages} row={row} />
          </li>
        ))}
      </ul>
    </details>
  );
}
