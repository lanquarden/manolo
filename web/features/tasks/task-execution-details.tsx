"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { contextText, profileLabel, stepText, toolStatusLabel, usageText } from "@/features/chat/format";
import { failure, requestStatus } from "@/features/tasks/failure";
import { readTaskExecution, taskExecutionImagePath, type TaskExecutionResult, type TaskExecutionTool } from "@/features/tasks/model";
import { workspaceRequest } from "@/lib/workspace-api";

type ExecutionState = { status: "closed" | "loading" } | TaskExecutionResult;

export function TaskExecutionDetails({ taskId }: { taskId: string }) {
  const panelId = useId();
  const [state, setState] = useState<ExecutionState>({ status: "closed" });
  const request = useRef<AbortController | null>(null);
  const expanded = state.status !== "closed";

  // The parent keys this disclosure by Task ID. Back and selection changes unmount it and cancel the old read.
  useEffect(() => () => request.current?.abort(), []);

  function toggle() {
    request.current?.abort();
    if (expanded) {
      setState({ status: "closed" });
      return;
    }
    const controller = new AbortController();
    request.current = controller;
    setState({ status: "loading" });
    void readTaskExecution(taskId, controller.signal, workspaceRequest, setState);
  }

  const transcript = state.status === "ready" ? state.transcript : undefined;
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
              <li className="flex min-w-0 flex-col gap-1" key={index}>
                {entry.role !== "event" ? (
                  <strong className="text-xs text-muted-foreground">
                    {entry.role === "assistant" ? "Manolo" : "Task"}
                  </strong>
                ) : null}
                {entry.tools.length > 0 ? (
                  <ul aria-label="Tool calls" className="flex flex-col gap-1">
                    {entry.tools.map((tool, position) => (
                      <li key={position}><ExecutionTool taskId={taskId} tool={tool} /></li>
                    ))}
                  </ul>
                ) : null}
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

function ExecutionTool({ taskId, tool }: { taskId: string; tool: TaskExecutionTool }) {
  const preview = (tool.args ?? "").replace(/\s+/g, " ").trim().slice(0, 90);
  return (
    <details className="rounded border text-xs" data-status={tool.status} open={tool.images.length > 0}>
      <summary className="cursor-pointer rounded px-2 py-1 wrap-anywhere focus-visible:ring-2 focus-visible:ring-ring">
        <span className="font-mono font-medium">{tool.name}</span>
        {" · "}<span className="text-muted-foreground">{toolStatusLabel(tool.status)}</span>
        {preview ? <span className="ml-2 text-muted-foreground">{preview}</span> : null}
      </summary>
      <div className="flex min-w-0 flex-col gap-1.5 px-2 pb-2">
        {tool.images.map((image, index) => {
          const src = taskExecutionImagePath(taskId, image);
          return src ? <ExecutionImage key={`${src}-${index}`} src={src} /> : null;
        })}
        {tool.durationMs !== undefined ? <p className="text-muted-foreground">{tool.durationMs} ms</p> : null}
        {tool.args ? <ToolText label="Tool arguments" text={tool.args} /> : null}
        {tool.diff ? <ToolText label="Tool diff" text={tool.diff} /> : null}
        {tool.output ? <ToolText label="Tool output" text={tool.output} /> : null}
        {tool.diagnostics.length > 0 ? (
          <ul className="flex flex-col gap-0.5">
            {tool.diagnostics.map((note, index) => (
              <li className={note.severity === "error" ? "text-destructive" : "text-muted-foreground"} key={index}>
                {note.message}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </details>
  );
}

function ToolText({ label, text }: { label: string; text: string }) {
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
