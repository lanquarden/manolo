"use client";

// The Task detail: title, the meta lines a row shares, the actionable inbox item with its response form, progress notes,
// the short execution transcript, and the cancel button. The legacy workspace renders all of these from
// `GET /api/tasks/{id}` and it is the same payload here.
//
// What is deliberately not here, rather than stubbed: the legacy "Details" disclosure, which fetches `?details=1` for
// per-tool entries, execution images and the model/usage line. That surface needs tool rendering and an image route this
// slice does not own, so the short transcript is shown instead of a second transcript that claims to be the detailed one.

import { useId } from "react";
import type { RefObject } from "react";
import { Button } from "@/components/ui/button";
import { TaskItemForm } from "@/features/tasks/task-item-form";
import { TaskMeta } from "@/features/tasks/task-meta";
import {
  formatTime,
  TASK_TERMINAL,
  type TaskDetail,
  type TranscriptEntry,
} from "@/features/tasks/model";

export type TaskDetailViewProps = {
  task: TaskDetail | undefined;
  transcript: TranscriptEntry[];
  status: string;
  canceling: boolean;
  headingRef: RefObject<HTMLHeadingElement | null>;
  onBack: () => void;
  onCancel: () => void;
  onNotice: (message: string) => void;
  onSettled: () => void;
};

export function TaskDetailView({
  task,
  transcript,
  status,
  canceling,
  headingRef,
  onBack,
  onCancel,
  onNotice,
  onSettled,
}: TaskDetailViewProps) {
  const inboxHeadingId = useId();
  const progressHeadingId = useId();
  const transcriptHeadingId = useId();
  const active = task?.activeItem;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto">
      <div>
        <Button onClick={onBack} size="sm" type="button" variant="ghost">
          Back to tasks
        </Button>
      </div>
      <h2
        className="text-base font-semibold tracking-tight outline-none"
        ref={headingRef}
        tabIndex={-1}
      >
        {task?.title ?? "Task"}
      </h2>
      <p className="min-h-4 text-xs text-muted-foreground" role="status">
        {/* A status the owner is waiting on (a receipt, a refusal) wins; otherwise an absent Task is a read in flight. */}
        {status || (task === undefined ? "Loading task…" : "")}
      </p>
      {task ? <TaskMeta task={task} /> : null}
      {task && active ? (
        <section className="flex flex-col gap-2" aria-labelledby={inboxHeadingId}>
          <h3 className="text-sm font-semibold" id={inboxHeadingId}>
            Inbox item
          </h3>
          <p className="whitespace-pre-wrap break-words text-sm">
            {`${active.kind === "question" ? "Question" : "Report"} · ${active.status}: ${active.prompt}`}
          </p>
          {active.status === "open" ? (
            <TaskItemForm
              disabled={canceling || TASK_TERMINAL.has(task.status)}
              item={active}
              key={active.id}
              onFailed={() => {
                onSettled();
              }}
              onNotice={onNotice}
              onResponded={() => {
                onSettled();
              }}
              taskId={task.id}
            />
          ) : typeof active.response === "string" ? (
            <p className="whitespace-pre-wrap break-words text-sm text-muted-foreground">
              {`Your response: ${active.response}`}
            </p>
          ) : null}
        </section>
      ) : null}
      {task ? (
        <section className="flex flex-col gap-1" aria-labelledby={progressHeadingId}>
          <h3 className="text-sm font-semibold" id={progressHeadingId}>
            Progress
          </h3>
          <ol className="flex flex-col gap-1 text-sm">
            {task.progress.length === 0 ? (
              <li className="text-muted-foreground">No progress notes yet.</li>
            ) : (
              task.progress.map((note, index) => (
                <li className="flex flex-wrap gap-x-2" key={`${index}-${note.at}`}>
                  <time className="text-xs text-muted-foreground" dateTime={note.at}>
                    {formatTime(note.at)}
                  </time>
                  <span className="whitespace-pre-wrap break-words">{note.note}</span>
                </li>
              ))
            )}
          </ol>
        </section>
      ) : null}
      <section className="flex flex-col gap-1" aria-labelledby={transcriptHeadingId}>
        <h3 className="text-sm font-semibold" id={transcriptHeadingId}>
          Execution
        </h3>
        <ol className="flex flex-col gap-1.5 text-sm">
          {transcript.length === 0 ? (
            <li className="text-muted-foreground">No execution transcript yet.</li>
          ) : (
            transcript.map((entry, index) => (
              <li className="flex flex-col gap-0.5" key={`${index}-${entry.role}`}>
                <strong className="text-xs text-muted-foreground">
                  {entry.role === "assistant" ? "Manolo" : "Task"}
                </strong>
                <div className="whitespace-pre-wrap break-words">{entry.text}</div>
              </li>
            ))
          )}
        </ol>
      </section>
      {task && (task.outcome || task.failure) ? (
        <p className="whitespace-pre-wrap break-words text-sm">{task.outcome ?? task.failure}</p>
      ) : null}
      {task && !TASK_TERMINAL.has(task.status) ? (
        <div>
          {/* No modal: the button is the confirmation, and the status line says what cancellation does not undo. */}
          <Button disabled={canceling} onClick={onCancel} size="sm" type="button" variant="outline">
            Cancel task
          </Button>
        </div>
      ) : null}
    </div>
  );
}
