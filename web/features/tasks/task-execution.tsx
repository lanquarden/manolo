"use client";

// The Task detail's one Execution disclosure: recorded state and metrics on the shared-style summary line, then live tool
// activity, then the retained execution transcript. There is no second "Details" control and no separate transcript route.
//
// What it reads: nothing until the disclosure is opened. While it is open and the Task is running, it keeps the design's
// existing 4 s transcript cadence and takes one final read when the Task settles. Hiding the pane or the document, or closing
// the disclosure, aborts the read and disarms the timer - it owns no other timer and reads nothing per row.
//
// What it shows: the short Task/Manolo transcript from the detail is an immediate fallback while the retained history loads
// or fails. When the retained history arrives it replaces that fallback rather than repeating it. The summary carries the
// compact `↑ · ↓ · context` facts; the body deliberately does not repeat them. A refused call keeps its row and its error
// state, and carries the refusal the tool persisted - code, rule, measured values and the typed moves that remain - as the
// text of one definition list inside that row (`components/tool-activity.tsx`). It is not a control and not a second route:
// the facts ride in the same authorized read, and a row whose facts do not validate is the failed call it always was.
//
// The Evidence disclosure at the end is the same read's other half: the authorized, redacted composition, fingerprints,
// attempt facts and budget, parsed by `features/tasks/evidence.ts` and drawn by `features/tasks/execution-evidence.tsx`.
// It adds no read, no route and no timer; when the payload carries no evidence it says unmeasured rather than nothing.

import { ChevronRight } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { ArtifactImage } from "@/components/artifact-image";
import { ToolActivity } from "@/components/tool-activity";
import { ActivityLine } from "@/features/activity/line";
import { foldActivity, nextToolHistory, type ToolHistory } from "@/features/activity/model";
import { scrollEndSoon } from "@/features/activity/scroll";
import type { Live } from "@/features/chat/api";
import { stepText } from "@/features/chat/format";
import { ExecutionEvidence as ExecutionEvidenceView } from "@/features/tasks/execution-evidence";
import { ExecutionHealthPanel } from "@/features/tasks/execution-health";
import { failure, requestStatus } from "@/features/tasks/failure";
import {
  readTaskExecution,
  TASK_TERMINAL,
  taskExecutionImagePath,
  taskMetrics,
  type TaskDetail,
  type TaskExecutionEntry,
  type TaskExecutionResult,
  type TranscriptEntry,
} from "@/features/tasks/model";
import { TaskStateBadge } from "@/features/tasks/task-row";
import { useDocumentVisible } from "@/features/workspace/visibility";
import { workspaceRequest } from "@/lib/workspace-api";

type ExecutionState = { status: "closed" | "loading" } | TaskExecutionResult;

// The last two recorded output lines of the running call, for the closed summary. Same rule as the shared tool summary: the
// newest lines, never the oldest.
function outputTail(output: string | undefined): string | undefined {
  if (!output) return undefined;
  const lines = output.split("\n").filter((line) => line.trim().length > 0).slice(-2);
  return lines.length > 0 ? lines.join("\n") : undefined;
}

// The rounds this pane has already been shown, and the one that finished last, derived in the render that first sees a new
// poll. The detail read replaces the whole projection, so the round it drops between generations has to be kept here or the
// line would lose the result it was just showing. The comparison is on the projection object, which every read replaces.
// Keyed on the Task's own id as well: this pane is reused when the panel switches Tasks, and another Task's retained rounds
// are not this one's history.
function useRetainedHistory(taskId: string, live: Live | undefined): ToolHistory {
  const [seen, setSeen] = useState<ToolHistory & { taskId?: string; live?: Live }>({});
  if (seen.taskId !== taskId) {
    const reset: ToolHistory & { taskId: string; live?: Live } = { taskId, ...(live !== undefined && { live }) };
    setSeen(reset);
    return reset;
  }
  if (seen.live !== live) {
    const history = nextToolHistory({
      ...(seen.priorTools !== undefined && { priorTools: seen.priorTools }),
      ...(seen.lastRound !== undefined && { lastRound: seen.lastRound }),
      ...(seen.dropped !== undefined && { dropped: seen.dropped }),
      ...(seen.live !== undefined && { previousLive: seen.live }),
      ...(live !== undefined && { nextLive: live }),
    });
    const value = { taskId, live, ...history };
    setSeen(value);
    return value;
  }
  return seen;
}

export function TaskExecution({
  task,
  shortTranscript,
  visible,
  canceling = false,
  releasingHold = false,
  onCancel,
  onReleaseHold,
}: {
  task: TaskDetail;
  shortTranscript: TranscriptEntry[];
  visible: boolean;
  canceling?: boolean;
  releasingHold?: boolean;
  onCancel?: () => void;
  onReleaseHold?: (holdEpoch: number) => void;
}) {
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<ExecutionState>({ status: "closed" });
  // Execution's own unfolded state, as the handler last saw it, and the element the scroll rule listens on. A row inside the
  // line toggling also reaches this handler on this React version, and Execution has not changed state in that case; the
  // scroll itself is a native listener on the element, which no nested disclosure's toggle can reach.
  const unfolded = useRef(false);
  // A callback ref, for the same reason the line keeps one: the element this rule listens on must be the one in the
  // document, and React may replace it after mount without re-running an effect that captured the first node.
  const detachUnfold = useRef<(() => void) | null>(null);
  useEffect(() => () => {
    detachUnfold.current?.();
    detachUnfold.current = null;
  }, []);
  const scrollOnUnfold = useCallback((element: HTMLDetailsElement | null) => {
    detachUnfold.current?.();
    detachUnfold.current = null;
    if (!element) return;
    const onToggle = () => {
      if (element.open) scrollEndSoon(element);
    };
    element.addEventListener("toggle", onToggle);
    detachUnfold.current = () => element.removeEventListener("toggle", onToggle);
  }, []);
  const running = task.status === "running";
  // A pane is not a page: the owner's tab selection survives a switch away, so the read asks about both. Hiding either
  // aborts the read in flight and disarms the tick.
  const documentShown = useDocumentVisible();
  const shown = visible && documentShown;
  // A retained pane may reappear after access has changed. Drop its private detail while hidden,
  // before the next visible render, and wait for that activation's own authorized response.
  if (!shown && state.status !== "closed") setState({ status: "closed" });

  useEffect(() => {
    if (!open || !shown) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      if (controller.signal.aborted) return;
      await readTaskExecution(task.id, controller.signal, workspaceRequest, (result) => {
        // A temporary outage can keep the last transcript. A denied or missing detail cannot.
        const denied = result.status === "error" && [401, 403, 404].includes(requestStatus(result.error) ?? 0);
        setState((current) => (result.status === "ready" || denied || current.status !== "ready" ? result : current));
      });
      // The tick belongs to a page on screen: the effect's cleanup aborts and clears it when the document or pane hides,
      // and this is the second line of the same defence for a tick that fires as it does.
      if (running && !controller.signal.aborted) timer = setTimeout(() => void read(), 4000);
    }
    void read();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [open, running, shown, task.hold?.code, task.id, task.status]);

  const liveTools = task.live?.tools ?? [];
  const history = useRetainedHistory(task.id, task.live);
  // The one progress line, fed by the same fold the Chat transcript uses. A terminal Task has nothing live to say: its
  // retained transcript below is the record. A running one shows the line as soon as there is anything to show - the
  // current round, or the round that just finished while the model thinks.
  const activity = !TASK_TERMINAL.has(task.status) && (task.live !== undefined || history.priorTools?.length)
    ? foldActivity({
        status: "pending",
        activity: task.status === "queued" ? "queued" : "running",
        ...(task.live !== undefined && { live: task.live }),
        ...(history.priorTools !== undefined && { priorTools: history.priorTools }),
        ...(history.lastRound !== undefined && { lastRound: history.lastRound }),
        ...(history.dropped !== undefined && { droppedTools: history.dropped }),
      })
    : undefined;
  const transcript = state.status === "ready" ? state.transcript : undefined;
  const metrics = transcript ? taskMetrics(transcript.usage, transcript.context) : undefined;
  const current = liveTools.find((tool) => tool.status === "running") ?? liveTools.find((tool) => tool.status === "pending");
  const tail = outputTail(current?.output);
  const liveEntry = liveTools.length > 0
    ? transcript?.entries.findLast((entry) => entry.tools.some((tool) => tool.status === "pending"))
    : undefined;

  const errorStatus = state.status === "error" ? requestStatus(state.error) : undefined;
  let status = "";
  if (open && (state.status === "loading" || state.status === "closed")) {
    status = "Loading detailed transcript…";
  } else if (open && state.status === "error") {
    const message = errorStatus === 404
      ? "Detailed execution history is unavailable for this task."
      : failure(state.error);
    status = errorStatus === 403 ? message : `${message} Reopen Execution to try again.`;
  } else if (open && transcript) {
    status = transcript.truncated
      ? "This transcript is limited to recent execution history."
      : transcript.entries.length === 0 ? "No detailed transcript yet." : "";
  }

  // The retained history replaces the short fallback when it has content; while it loads, fails or is empty, the short
  // transcript is what the owner can still read.
  const showShort = shown && state.status !== "error" && shortTranscript.length > 0 && (!transcript || transcript.entries.length === 0);

  return (
    <details
      className="group/execution min-w-0 rounded-lg border bg-background"
      data-execution="true"
      ref={scrollOnUnfold}
      onToggle={(event) => {
        const details = event.currentTarget;
        const next = details.open;
        // Only a change of Execution's own state is this pane opening: a row inside the line toggling is the row's business.
        if (next === unfolded.current) return;
        unfolded.current = next;
        setOpen(next);
        // The panes of this pane are scrolled to their ends by the native listener above, when the browser opened it. The
        // summary keeps the focus the owner gave it: nothing here calls `focus()`.
        setState({ status: next ? "loading" : "closed" });
      }}
      open={open}
    >
      <summary className="flex min-h-8 cursor-pointer list-none flex-wrap items-center gap-x-2 gap-y-0.5 rounded-lg px-2 py-1.5 text-xs outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 [&::-webkit-details-marker]:hidden">
        <ChevronRight
          aria-hidden="true"
          className="size-3 shrink-0 text-muted-foreground transition-transform group-open/execution:rotate-90"
        />
        <TaskStateBadge task={task} />
        {current ? (
          <>
            <span aria-hidden="true" className="shrink-0 text-muted-foreground">
              ·
            </span>
            <span className="min-w-0 truncate font-mono font-medium">{current.name}</span>
          </>
        ) : null}
        {metrics ? (
          <span className="ms-auto flex flex-wrap items-baseline gap-x-1.5 text-muted-foreground tabular-nums">
            {metrics.map((part) => (
              <span aria-label={part.label} key={part.text} title={part.title}>
                {part.text}
              </span>
            ))}
          </span>
        ) : transcript ? (
          <span className="ms-auto shrink-0 text-muted-foreground">Usage not reported</span>
        ) : null}
        {tail ? (
          <span className="mt-1 block w-full truncate whitespace-pre-wrap break-words ps-5 text-muted-foreground group-open/execution:hidden">
            {tail}
          </span>
        ) : null}
      </summary>
      <div className="flex min-w-0 flex-col gap-1.5 border-t px-2 py-1.5">
        <p
          className="min-h-4 text-xs text-muted-foreground"
          data-execution-forbidden={errorStatus === 403 ? "true" : undefined}
          data-worker-unavailable={errorStatus === 502 || errorStatus === 503 ? "true" : undefined}
          role={errorStatus === 403 || errorStatus === 502 || errorStatus === 503 ? "alert" : "status"}
        >
          {status}
        </p>
        {/* #96/#104: the health half of the same authorized read. It is its own component so the transcript, the prompt
            evidence and this diagnostic can land without one of them rewriting the other. Absent on a worker that predates
            it, and the component states that instead of drawing "no finding". */}
        {transcript?.health ? (
          <ExecutionHealthPanel
            canceling={canceling}
            health={transcript.health}
            onCancel={onCancel}
            onReleaseHold={onReleaseHold}
            releasingHold={releasingHold}
          />
        ) : null}
        {/* Live activity first: the current round is what is happening now, in the same line the Chat transcript draws. */}
        {activity ? <ActivityLine activity={activity} /> : null}
        {transcript && transcript.entries.length > 0 ? (
          <ExecutionTranscript entries={transcript.entries} liveEntry={liveEntry} taskId={task.id} />
        ) : showShort ? (
          <ol aria-label="Task transcript" className="flex min-w-0 flex-col gap-1.5 text-sm">
            {shortTranscript.map((entry, index) => (
              <li className="flex min-w-0 flex-col gap-0.5" key={`${index}-${entry.role}`}>
                <strong className="text-xs text-muted-foreground">{entry.role === "assistant" ? "Manolo" : "Task"}</strong>
                <p className="whitespace-pre-wrap break-words">{entry.text}</p>
              </li>
            ))}
          </ol>
        ) : null}
        {transcript ? <ExecutionEvidenceView evidence={transcript.evidence} /> : null}
      </div>
    </details>
  );
}

// Forks have no Task identity and therefore no authorized Task image route.
export function ExecutionTranscript({ entries, liveEntry, taskId }: {
  entries: TaskExecutionEntry[];
  liveEntry?: TaskExecutionEntry;
  taskId?: string;
}) {
  return (
    <ol aria-label="Detailed execution transcript" className="flex min-w-0 flex-col gap-2 text-sm">
      {entries.map((entry, index) => (
        <li className="flex min-w-0 flex-col gap-1" key={entry.entryId ?? `row-${index}`}>
          <strong className="text-xs text-muted-foreground">
            {entry.role === "assistant" ? "Manolo" : entry.role === "event" ? "Execution event" : taskId ? "Task" : "User"}
          </strong>
          <ToolActivity
            // The current round is already shown as live activity above, so only its pending calls are withheld here.
            // An entry that also holds committed results keeps them: a mixed row is not a pending one.
            renderImages={taskId ? (tool) => tool.images.map((image, imageIndex) => {
              const src = taskExecutionImagePath(taskId, image);
              return src ? <ExecutionImage key={`${src}-${imageIndex}`} src={src} /> : null;
            }) : undefined}
            tools={entry === liveEntry ? entry.tools.filter((tool) => tool.status !== "pending") : entry.tools}
          />
          {entry.text ? <p className="whitespace-pre-wrap wrap-anywhere">{entry.text}</p> : null}
          {entry.step ? <p className="text-xs text-muted-foreground">{stepText(entry.step)}</p> : null}
        </li>
      ))}
    </ol>
  );
}

function ExecutionImage({ src }: { src: string }) {
  return (
    <ArtifactImage
      alt="Image returned by a tool"
      className="max-h-64 w-fit max-w-full rounded border object-contain"
      label="Tool image"
      src={src}
    />
  );
}
