"use client";

// The one progress line both surfaces draw: the Chat transcript's turn and the Task detail's Execution pane.
//
// The layout is the reviewed one: a disclosure, the workspace's own status mark, an 8 px gap, the activity word, then the
// right-aligned usage (call count · tokens · time). A second line carries the key info or the phase, and at most two more
// carry the newest reasoning or the tail of a call. Nothing else is on the line: no round wrapper, no nested "N tool
// calls" summary, and a settled turn shows the single folded line and nothing under it.
//
// The rows are the same shape as the line, one per call, in start order. Opening a row shows its key info and its output;
// opening the line shows the flat list. Both are `<details>`, so the page needs no script for them and a keyboard user gets
// the native behaviour. Unfolding either scrolls the marked content to its end (the newest reasoning, the end of an
// output) without moving focus, and only when the unfolded content is actually on screen.
//
// A thinking trace carries its own label - "thinking · live, not saved" - because no Manolo store persists reasoning: it is
// the current generation's own stream and it is gone after a reload. It is not an `aria-live` region, so a screen reader is
// not interrupted on every delta, and the retained text is capped by `THINKING_TEXT_BUDGET` in `./model.ts`.

import { ChevronRight, CornerDownRight } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { StatusMark } from "@/components/status-cue";
import type { ActivityRow, ActivityThinking, ActivityUsage, ActivityView } from "@/features/activity/model";
import { isRendered, scrollEndSoon } from "@/features/activity/scroll";
import { statusCue } from "@/lib/status";
import { cn } from "@/lib/utils";

// The indent every second line shares, so a tail sits under the word rather than under the mark: chevron 12 + gap 8 +
// mark 14 + gap 8.
const INDENT = "ps-[2.625rem]";

// The live clock of a running call, shared with the recorded tool cards so both tick by the same rule.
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

const Usage = ({ usage }: { usage: ActivityUsage }) => {
  const parts: ReactNode[] = [];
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

// The streamed reasoning: prose, not output lines. The block is two lines tall and scrolled to its end, so it shows the
// newest reasoning rather than the oldest; the next delta keeps it there. Its label states the provenance, because the
// text exists only while this generation streams.
function ThinkingTrace({ thinking }: { thinking: ActivityThinking }) {
  const node = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const element = node.current;
    // A delta arrived: follow it, but only when the block is on screen. A closed or hidden block is left where it is;
    // `scrollEnd` hands it the newest text when it is unfolded.
    if (element && isRendered(element)) element.scrollTop = element.scrollHeight;
  }, [thinking.text]);
  return (
    <span className="mt-0.5 flex min-w-0 flex-col gap-0.5 text-muted-foreground" data-thinking="">
      <span className="text-[0.7rem]" data-thinking-label="">
        {thinking.label}{thinking.truncated ? " · earlier reasoning not shown" : ""}
      </span>
      <span className="flex min-w-0 items-start gap-1.5">
        <CornerDownRight aria-hidden="true" className="size-3 shrink-0" />
        <span
          className="max-h-[2.6em] min-w-0 overflow-hidden whitespace-pre-wrap break-words"
          data-scroll-end=""
          data-thinking-text=""
          ref={node}
        >
          {thinking.text}
        </span>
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

function ActivityRowView({ row, renderImages }: { row: ActivityRow; renderImages?: (row: ActivityRow) => ReactNode }) {
  const tails = <OutputTails lines={row.tails} />;
  const detail = row.detail;
  const openable = Boolean(detail?.keyInfo || detail?.output || detail?.diff || detail?.note);
  if (!openable) {
    return (
      <div className="min-w-0 rounded px-2 py-1" data-activity-row="">
        <RowLine expanded={false} row={row} />
        {tails}
      </div>
    );
  }
  return (
    <details
      className="group/row min-w-0"
      data-activity-row=""
      onToggle={(event) => {
        // Unfolding a row shows its output from the end (the newest lines) and leaves focus on the summary.
        if (event.currentTarget.open) scrollEndSoon(event.currentTarget);
      }}
    >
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
            data-scroll-end=""
            tabIndex={0}
          >
            {detail.output}
          </pre>
        ) : null}
        {detail?.diff ? (
          <pre
            aria-label="Tool diff"
            className="max-h-56 overflow-auto rounded bg-muted p-2 font-mono text-sm leading-relaxed whitespace-pre-wrap wrap-anywhere"
            data-scroll-end=""
            tabIndex={0}
          >
            {detail.diff}
          </pre>
        ) : null}
        {detail?.note ? <p className="break-words text-[0.75rem] text-destructive">{detail.note}</p> : null}
      </div>
    </details>
  );
}

export function ActivityLine({ activity, renderImages }: { activity: ActivityView; renderImages?: (row: ActivityRow) => ReactNode }) {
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
      {/* The second line belongs to the folded line: expanded, the rows below carry the same detail, so the line does not
          repeat it. The thinking trace is different - no row carries it - so it stays visible either way. */}
      {activity.summary ? (
        <span className={cn("block truncate text-muted-foreground group-open/line:hidden", INDENT)}>{activity.summary}</span>
      ) : null}
      {activity.thinking ? <span className={cn("block", INDENT)}><ThinkingTrace thinking={activity.thinking} /></span> : null}
      <span className={cn("block group-open/line:hidden", INDENT)}><OutputTails lines={activity.tails} /></span>
    </>
  );

  if (!activity.rows.length) {
    // Nothing to open: no disclosure, and therefore no chevron that would promise one.
    return (
      <div
        className="min-w-0 rounded border px-2 py-1.5 text-xs"
        data-activity-line=""
        data-activity-label={activity.label}
        data-activity-summary={activity.summary ?? ""}
        data-activity-tone={activity.tone}
      >
        {folded}
      </div>
    );
  }

  return (
    <details
      className="group/line min-w-0 rounded border text-xs"
      data-activity-line=""
      data-activity-label={activity.label}
      data-activity-summary={activity.summary ?? ""}
      data-activity-tone={activity.tone}
      onToggle={(event) => {
        // Unfolding the line shows the thinking trace and the rows from their own ends; focus stays on the summary.
        if (event.currentTarget.open) scrollEndSoon(event.currentTarget);
      }}
    >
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
