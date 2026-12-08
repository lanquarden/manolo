"use client";

// The Task detail keeps the short execution transcript from `GET /api/tasks/{id}` visible when Details is opened.

import { useId } from "react";
import type { RefObject } from "react";
import { StatusCue } from "@/components/status-cue";
import { ToolActivity } from "@/components/tool-activity";
import { Button } from "@/components/ui/button";
import { TaskExecutionDetails } from "@/features/tasks/task-execution-details";
import { bodyBlocks, bodyPending, bodyTargets, bodyToken, InboxBodyView, useInboxBody } from "@/features/inbox/inbox-body";
import { EMPTY_REVIEW, reviewDraftKey } from "@/features/review/model";
import { ReviewSurface } from "@/features/review/ReviewSurface";
import { useReviewDrafts } from "@/features/review/drafts";
import { useDocumentVisible } from "@/features/workspace/visibility";
import { TaskItemForm } from "@/features/tasks/task-item-form";
import { TaskMeta } from "@/features/tasks/task-meta";
import {
  deliveryCue,
  formatTime,
  TASK_TERMINAL,
  type TaskDetail,
  type TranscriptEntry,
} from "@/features/tasks/model";

export type TaskDetailViewProps = {
  task: TaskDetail | undefined;
  transcript: TranscriptEntry[];
  status: string;
  visible: boolean;
  canceling: boolean;
  headingRef: RefObject<HTMLHeadingElement | null>;
  onBack: () => void;
  onCancel: () => void;
  onNotice: (message: string) => void;
  // The authoritative re-read after a response. It is awaited by the form, which holds its own lock and the shared
  // per-item one until this read lands - see `TaskItemForm`.
  onSettled: () => void | Promise<unknown>;
};

export function TaskDetailView({
  task,
  transcript,
  status,
  visible,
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
  // The same review the Inbox card holds, from the workspace's one record: this item's general note and numbered notes are
  // the ones typed in either place, and neither view loses them when the other re-reads.
  const reviewDrafts = useReviewDrafts();
  const activeKey = task && active ? reviewDraftKey(task.id, active.id) : undefined;
  const review = activeKey ? reviewDrafts.draft(activeKey) : EMPTY_REVIEW;
  const report = active?.kind === "report";
  const reviewPending = activeKey ? reviewDrafts.pending(activeKey) : false;
  // The same body the Inbox card draws, read for this item only while the detail is on screen: a Task that is left, a tab
  // that is switched away or an item that is replaced aborts the read and takes its pictures with it. "On screen" is the
  // pane **and** the page here - the pane's own selection survives a switch away, and a body read belongs to a document
  // somebody is looking at.
  const documentShown = useDocumentVisible();
  const body = useInboxBody({
    taskId: task?.id ?? "",
    itemId: active?.id ?? "",
    enabled: visible && documentShown && Boolean(task && active),
  });
  const blocks = bodyBlocks(body);
  const token = bodyToken(body);
  const targets = bodyTargets(body);
  const bodyView = task && active ? <InboxBodyView itemId={active.id} state={body} taskId={task.id} /> : null;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto">
      <div>
        <Button onClick={onBack} size="sm" type="button" variant="ghost">
          Back to tasks
        </Button>
      </div>
      <h2
        className="flex min-w-0 items-center gap-2 text-base font-semibold tracking-tight outline-none"
        ref={headingRef}
        tabIndex={-1}
      >
        {task ? <StatusCue status={task.status} /> : null}
        <span className="min-w-0 break-words">{task?.title ?? "Task"}</span>
      </h2>
      <p className="min-h-4 text-xs text-muted-foreground" role="status">
        {/* A status the owner is waiting on (a receipt, a refusal) wins; otherwise an absent Task is a read in flight. */}
        {status || (task === undefined ? "Loading task…" : "")}
      </p>
      {task ? <TaskMeta task={task} /> : null}
      {/* Three records, named apart: the answer was recorded, the Task is queued, the child has (or has not) received it. */}
      {task && deliveryCue(task) ? (
        <p className="text-xs text-muted-foreground" data-delivery-cue="true">{deliveryCue(task)}</p>
      ) : null}
      {task && active ? (
        <section className="flex flex-col gap-2" aria-labelledby={inboxHeadingId}>
          <h3 className="text-sm font-semibold" id={inboxHeadingId}>
            Inbox item
          </h3>
          <p className="break-words text-sm font-medium">{active.title}</p>
          <p className="text-xs text-muted-foreground">
            {`${active.kind === "question" ? "Question" : "Report"} · ${active.status}`}
          </p>
          {report ? (
            // The one review surface the Inbox uses, hosted here in its detail variant: the body, the rail of `+` controls, the
            // numbered comments and the decision bar. Reuse is a file rule - there is no second copy of this UI to drift.
            <ReviewSurface
              blocks={blocks}
              body={bodyView}
              bodyToken={token}
              loading={bodyPending(body)}
              decision={
                active.status === "open"
                  ? {
                      item: { id: active.id, kind: active.kind, title: active.title },
                      onResponded: () => {
                        // The response is recorded, so this item's draft is forgotten rather than shown against the item the
                        // Task opens next. The re-read is `verify` below, awaited before the form opens again - one read.
                        if (activeKey) reviewDrafts.forget(activeKey);
                      },
                      onAttemptSettled: () => {
                        if (activeKey) reviewDrafts.settleSending(activeKey);
                      },
                      onSendingChange: (sending) => {
                        if (!activeKey) return;
                        if (sending) reviewDrafts.beginSending(activeKey);
                        else reviewDrafts.endSending(activeKey);
                      },
                      taskId: task.id,
                      verify: onSettled,
                    }
                  : undefined
              }
              disabled={canceling || TASK_TERMINAL.has(task.status) || reviewPending}
              draft={review}
              identity={activeKey ?? active.id}
              key={`review:${active.id}`}
              meta={null}
              onDraft={(change) => {
                if (activeKey) reviewDrafts.update(activeKey, change);
              }}
              onNotice={onNotice}
              response={typeof active.response === "string" ? active.response : undefined}
              targets={targets}
              variant="detail"
            />
          ) : (
            <>
              {bodyView}
              {active.status === "open" ? (
                <TaskItemForm
                  disabled={canceling || TASK_TERMINAL.has(task.status) || reviewPending}
                  item={active}
                  key={active.id}
                  onNotice={onNotice}
                  onResponded={() => {
                    if (activeKey) reviewDrafts.forget(activeKey);
                  }}
                  onAttemptSettled={() => {
                    if (activeKey) reviewDrafts.settleSending(activeKey);
                  }}
                  onSendingChange={(sending) => {
                    if (!activeKey) return;
                    if (sending) reviewDrafts.beginSending(activeKey);
                    else reviewDrafts.endSending(activeKey);
                  }}
                  verify={onSettled}
                  taskId={task.id}
                />
              ) : typeof active.response === "string" ? (
                <p className="whitespace-pre-wrap break-words text-sm text-muted-foreground">
                  {`Your response: ${active.response}`}
                </p>
              ) : null}
            </>
          )}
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
        {task?.live?.tools?.length ? <ToolActivity tools={task.live.tools} liveRound={task.live} /> : null}
        {task ? (
          <TaskExecutionDetails
            key={task.id} taskId={task.id} running={task.status === "running"}
            liveTools={Boolean(task.live?.tools?.length)} visible={visible}
          />
        ) : null}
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
