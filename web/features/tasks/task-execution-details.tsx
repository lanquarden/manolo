"use client";

import { useEffect, useId, useState } from "react";
import { ToolActivity } from "@/components/tool-activity";
import { Button } from "@/components/ui/button";
import { contextText, profileLabel, stepText, usageText } from "@/features/chat/format";
import { failure, requestStatus } from "@/features/tasks/failure";
import { readTaskExecution, taskExecutionImagePath, type TaskExecutionResult } from "@/features/tasks/model";
import { useDocumentVisible } from "@/features/workspace/visibility";
import { workspaceRequest } from "@/lib/workspace-api";

type ExecutionState = { status: "closed" | "loading" } | TaskExecutionResult;

export function TaskExecutionDetails({ taskId, running, liveTools, visible }: {
  taskId: string;
  running: boolean;
  liveTools: boolean;
  visible: boolean;
}) {
  const panelId = useId();
  const [state, setState] = useState<ExecutionState>({ status: "closed" });
  const expanded = state.status !== "closed";
  // A pane is not a page. The owner's tab selection survives a switch away, so an expanded Details panel asked only about its
  // own pane kept its 4 s transcript read running behind a hidden document - a read nobody was looking at. Both are asked,
  // and hiding either aborts the read that is in flight and disarms the tick.
  const documentShown = useDocumentVisible();
  const shown = visible && documentShown;

  useEffect(() => {
    if (!expanded || !shown) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      if (controller.signal.aborted) return;
      await readTaskExecution(taskId, controller.signal, workspaceRequest, (result) => {
        // Keep a useful transcript on a transient background failure.
        setState((current) => result.status === "ready" || current.status !== "ready" ? result : current);
      });
      // The tick belongs to a page on screen like every other read here: the effect's cleanup aborts and clears it when the
      // document or the pane hides, and this is the second line of the same defence for a tick that fires as it does.
      if (running && !controller.signal.aborted) timer = setTimeout(() => void read(), 4000);
    }
    // When the Task settles, read once more to pick up the last committed result.
    void read();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [expanded, running, shown, taskId]);

  function toggle() {
    setState({ status: expanded ? "closed" : "loading" });
  }

  const transcript = state.status === "ready" ? state.transcript : undefined;
  const liveEntry = liveTools ? transcript?.entries.findLast((entry) => entry.tools.some((tool) => tool.status === "pending")) : undefined;
  let status = "";
  if (state.status === "loading") {
    status = "Loading detailed transcript…";
  } else if (state.status === "error") {
    const message = requestStatus(state.error) === 404
      ? "Detailed execution history is unavailable for this task."
      : failure(state.error);
    status = `${message} Reopen Details to try again.`;
  } else if (transcript) {
    status = transcript.truncated
      ? "This transcript is limited to recent execution history."
      : transcript.entries.length === 0 ? "No detailed transcript yet." : "";
  }

  const metrics = transcript && (transcript.context || transcript.model || transcript.usage)
    ? [
        transcript.model && profileLabel({ model: transcript.model, thinkingLevel: transcript.thinkingLevel }),
        contextText(transcript.context),
        `Execution total: ${usageText(transcript.usage)}`,
      ].filter(Boolean).join(" · ")
    : undefined;

  return (
    <>
      <Button
        aria-controls={panelId}
        aria-expanded={expanded}
        className="w-fit"
        onClick={toggle}
        size="xs"
        type="button"
        variant="outline"
      >
        {expanded ? "Hide details" : "Details"}
      </Button>
      <div hidden={!expanded} id={panelId}>
        <p className="text-xs text-muted-foreground" role="status">{status}</p>
        {metrics ? <p className="text-xs text-muted-foreground">{metrics}</p> : null}
        {transcript && transcript.entries.length > 0 ? (
          <ol aria-label="Detailed execution transcript" className="mt-1 flex flex-col gap-2 text-sm">
            {transcript.entries.map((entry, index) => (
              <li className="flex min-w-0 flex-col gap-1" key={entry.entryId ?? `row-${index}`}>
                {entry.role !== "event" ? (
                  <strong className="text-xs text-muted-foreground">
                    {entry.role === "assistant" ? "Manolo" : "Task"}
                  </strong>
                ) : null}
                <ToolActivity
                  // The current round is already shown as live activity above the log. Its results will appear here.
                  tools={entry === liveEntry ? [] : entry.tools}
                  renderImages={(tool) => tool.images.map((image, index) => {
                    const src = taskExecutionImagePath(taskId, image);
                    return src ? <ExecutionImage key={`${src}-${index}`} src={src} /> : null;
                  })}
                />
                {entry.text ? <p className="whitespace-pre-wrap wrap-anywhere">{entry.text}</p> : null}
                {entry.step ? <p className="text-xs text-muted-foreground">{stepText(entry.step)}</p> : null}
              </li>
            ))}
          </ol>
        ) : null}
      </div>
    </>
  );
}

function ExecutionImage({ src }: { src: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) return <p className="text-muted-foreground">Tool image unavailable.</p>;
  return (
    // eslint-disable-next-line @next/next/no-img-element -- load the owner-authenticated relay image directly from the static export
    <img
      alt="Image returned by a tool"
      className="max-h-64 w-fit max-w-full rounded border object-contain"
      loading="lazy"
      onError={() => setFailed(true)}
      src={src}
    />
  );
}
