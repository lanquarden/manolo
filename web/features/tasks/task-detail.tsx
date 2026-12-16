"use client";

// The Task detail: Back, the Task's identity and state, its current activity, the owner item it is waiting on, then recorded
// activity (Timeline), the one Execution disclosure, and Cancel last.
//
// Two rules drive this file:
//   - the summary says what the Task is doing now, while the Timeline says only what the ledger recorded and when;
//   - the owner item keeps its existing Inbox body, review and form unchanged. This view owns where they sit and how they are
//     reached, never what they render or post.
//
// A report is a card, not its whole body: the title, the kind, its state and when it was opened, and one link to the exact
// Inbox card for the same item. Reading and reviewing the report stays here, behind an explicit disclosure that keeps the
// shared drafts - a report is not truncated, it is simply not printed in a pane built for a Task.
//
// No parent breadcrumb is invented either: the list carries a verified parent edge, but this view has no parent row to
// place it against, so it names none.

import { useEffect, useId, useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";
import { Button } from "@/components/ui/button";
import { TaskExecution } from "@/features/tasks/task-execution";
import { bodyBlocks, bodyPending, bodyTargets, bodyToken, InboxBodyView, useInboxBody } from "@/features/inbox/inbox-body";
import { EMPTY_REVIEW, reviewDraftKey } from "@/features/review/model";
import { ReviewSurface } from "@/features/review/ReviewSurface";
import { useReviewDrafts, type ReviewAttemptToken } from "@/features/review/drafts";
import { useDocumentVisible } from "@/features/workspace/visibility";
import { fencedLabel, offerAudienceLabel, offerAuthorLabel } from "@/features/tasks/offer";
import { TaskItemForm } from "@/features/tasks/task-item-form";
import { TaskMeta } from "@/features/tasks/task-meta";
import { PlanView } from "@/features/tasks/plan-view";
import { TaskStateBadge } from "@/features/tasks/task-row";
import {
  deliveryCue,
  dispatchNotes,
  formatTime,
  holdCodeLabel,
  inboxItemLink,
  TASK_TERMINAL,
  taskQuickActivity,
  taskTimeline,
  TIMELINE_INITIAL_ROWS,
  type TaskDetail,
  type TaskItem,
  type TaskTimelineEntry,
  type TranscriptEntry,
} from "@/features/tasks/model";

// The report card's two controls keep a 44px target on a phone, where the detail is the whole Tasks surface.
const INBOX_LINK_CLASS =
  "inline-flex shrink-0 items-center rounded-sm text-xs font-medium text-primary underline-offset-4 outline-none hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/50 max-[47rem]:min-h-[44px]";
const DISCLOSURE_BUTTON_CLASS =
  "inline-flex min-h-9 items-center rounded-sm text-xs font-medium text-primary underline-offset-4 outline-none hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/50 max-[47rem]:min-h-[44px]";

export type TaskReadFailure = {
  kind: "forbidden" | "unavailable" | "not_found" | "error";
  code?: string;
  message: string;
};

export type TaskDetailViewProps = {
  task: TaskDetail | undefined;
  transcript: TranscriptEntry[];
  status: string;
  readFailure?: TaskReadFailure;
  visible: boolean;
  canceling: boolean;
  releasingHold?: boolean;
  /** Whether the selected Task is still one of the rows the current list shows. */
  outsideResults?: boolean;
  headingRef: RefObject<HTMLHeadingElement | null>;
  /** The surface Back returns to. The Tasks scopes are the default; the Activity feed names its own tab. */
  backLabel?: string;
  onBack: () => void;
  onCancel: () => void;
  onReleaseHold?: (holdEpoch: number) => void;
  onOpenTask?: (taskId: string) => void;
  onOpenBlueprint?: (blueprintId: string, revision?: string) => void;
  onNotice: (message: string) => void;
  // The authoritative re-read after a response. It is awaited by the form, which holds its own lock and the shared
  // per-item one until this read lands - see `TaskItemForm`. It is handed the attempt that wrote, so this read can open
  // that attempt and never the retry that replaced it.
  onSettled: (token?: ReviewAttemptToken) => void | Promise<unknown>;
};

// An in-page jump: scrolling is the browser's, and focus follows so the heading is where the keyboard continues. It is a
// plain link, not a tab: nothing is hidden until selected.
function JumpLink({ target, children }: { target: string; children: ReactNode }) {
  return (
    <a
      className="inline-flex min-h-9 items-center rounded-sm text-xs font-medium text-primary underline-offset-4 outline-none hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/50"
      href={`#${target}`}
      onClick={(event) => {
        event.preventDefault();
        const node = document.getElementById(target);
        node?.scrollIntoView({ block: "start" });
        node?.focus({ preventScroll: true });
      }}
    >
      {children}
    </a>
  );
}

function OfferMetadata({ item }: { item: TaskItem }) {
  const audience = offerAudienceLabel(item.offerAudience);
  if (!item.offerRevision && !audience) return null;
  return (
    <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground" data-offer-meta="true">
      {item.offerRevision ? (
        <span className="font-mono" data-offer-revision={item.offerRevision} title={item.offerRevision}>
          {`Offer ${item.offerRevision.slice(0, 12)}`}
        </span>
      ) : null}
      {audience ? <span data-offer-audience="true">{audience}</span> : null}
    </p>
  );
}

function OfferChoicesSummary({ item }: { item: TaskItem }) {
  if (!item.choices || item.choices.length === 0 || item.status === "open") return null;
  const chosenId = item.decision?.choiceId;
  return (
    <ul className="flex flex-col gap-1 rounded-md border bg-background px-2.5 py-2 text-xs" data-offer-choices="true">
      {item.choices.map((choice) => {
        const chosen = chosenId === choice.id;
        return (
          <li className="flex items-center justify-between gap-2" data-offer-choice={choice.id} key={choice.id}>
            <span className={chosen ? "font-medium text-foreground" : "text-muted-foreground"}>
              {`${choice.label} (${choice.id})`}
            </span>
            <span className="flex items-center gap-1.5">
              {choice.recommended ? (
                <span
                  className="rounded-full border border-border px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground"
                  data-choice-recommended="true"
                >
                  Recommended
                </span>
              ) : null}
              {chosen ? (
                <span
                  className="rounded-full border border-primary/40 bg-primary/10 px-1.5 py-0.5 text-[11px] font-medium text-foreground"
                  data-choice-selected="true"
                >
                  Selected
                </span>
              ) : null}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

function OfferFencedBanner({ item }: { item: TaskItem }) {
  if (item.status !== "fenced") return null;
  return (
    <p className="rounded-md border border-border bg-muted/40 px-2.5 py-2 text-xs text-muted-foreground" data-offer-fenced="true">
      {item.supersededBy === "withdrawn"
        ? "This offer was withdrawn and cannot be answered or resumed."
        : "This offer was replaced by a newer offer and cannot be answered."}
    </p>
  );
}

function DecisionReceipt({ item }: { item: TaskItem }) {
  const decision = item.decision;
  if (!decision) return null;
  const matchedChoice = decision.choiceId
    ? item.choices?.find((choice) => choice.id === decision.choiceId)
    : undefined;
  const offerRevision = decision.offerRevision ?? item.offerRevision;
  const shortRevision = offerRevision ? offerRevision.slice(0, 12) : undefined;
  return (
    <div
      className="flex flex-col gap-1 rounded-md border bg-background px-2.5 py-2 text-xs"
      data-decision-receipt="true"
      data-receipt-id={decision.receiptId}
      {...(offerRevision ? { "data-offer-revision": offerRevision } : {})}
    >
      <p className="font-medium text-foreground">
        {decision.choiceId
          ? `Decision: ${matchedChoice ? `${matchedChoice.label} (${decision.choiceId})` : decision.choiceId}`
          : item.status === "declined"
            ? "Decision: Declined"
            : "Decision recorded"}
      </p>
      <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-muted-foreground">
        <span data-decision-actor="true">{`Actor: ${decision.actor} (${decision.actorKind})`}</span>
        {offerAuthorLabel(item) ? <span data-offer-author="true">{offerAuthorLabel(item)}</span> : null}
        {shortRevision ? (
          <span className="font-mono" data-decision-revision="true" title={offerRevision}>
            {`Offer ${shortRevision}`}
          </span>
        ) : null}
        <span className="font-mono" data-decision-receipt-id="true">
          {`Receipt ${decision.receiptId}`}
        </span>
        {decision.executionId ? (
          <span className="font-mono" data-decision-execution={decision.executionId} title={decision.executionId}>
            {`Exec ${decision.executionId.slice(0, 12)}`}
          </span>
        ) : null}
      </p>
      {typeof item.response === "string" && item.response.length > 0 ? (
        <p className="whitespace-pre-wrap break-words text-sm text-foreground">{item.response}</p>
      ) : null}
    </div>
  );
}

function TimelineRow({ entry }: { entry: TaskTimelineEntry }) {
  return (
    <li className="flex min-w-0 flex-col gap-0.5 sm:flex-row sm:gap-2">
      <time className="shrink-0 text-xs text-muted-foreground tabular-nums" dateTime={entry.at}>
        {formatTime(entry.at)}
      </time>
      <p className="min-w-0 whitespace-pre-wrap break-words text-sm">
        <span className="font-medium">{entry.label}</span>
        {entry.text ? <span className="text-muted-foreground">{` · ${entry.text}`}</span> : null}
      </p>
    </li>
  );
}

export function TaskDetailView({
  task,
  transcript,
  status,
  readFailure,
  visible,
  canceling,
  releasingHold = false,
  outsideResults = false,
  headingRef,
  backLabel = "Back to tasks",
  onBack,
  onCancel,
  onReleaseHold,
  onOpenTask,
  onOpenBlueprint,
  onNotice,
  onSettled,
}: TaskDetailViewProps) {
  const inboxHeadingId = useId();
  const planHeadingId = useId();
  const timelineHeadingId = useId();
  const executionHeadingId = useId();
  const reportBodyId = useId();
  const [showAllTimeline, setShowAllTimeline] = useState(false);
  // The report whose text and review this pane has opened, by item id, and whether it is on screen now. Unfolding mounts the
  // review for the item; folding hides it again without unmounting it, so the sentence somebody is in the middle of typing is
  // still there when they come back. An item the Task moves on to is a different item and starts folded.
  const [openReportItem, setOpenReportItem] = useState<string | undefined>(undefined);
  const [reportOpen, setReportOpen] = useState(false);
  const timelineListRef = useRef<HTMLOListElement | null>(null);
  // Focus bookkeeping for the controls this view removes or disables while the keyboard may be on them: "Show more"
  // disappears when it is pressed, Cancel is disabled while its POST is in flight and disappears when the Task turns out to
  // be terminal. The flag is set by focusing **or activating** Cancel and is not cleared by a blur: the browser's blur for a
  // control it disables is not the owner moving on.
  const returnToTimeline = useRef(false);
  const cancelHeldFocus = useRef(false);
  // Where the keyboard was deliberately put while Cancel was pending, if it had to be put anywhere. Both the disable at the
  // start of the POST and a refusal that re-enables the same control are answered from this one record.
  const cancelPendingTarget = useRef<HTMLElement | null>(null);
  const cancelButtonRef = useRef<HTMLButtonElement | null>(null);
  const releaseHeldFocus = useRef(false);
  const releasePendingTarget = useRef<HTMLElement | null>(null);
  const releaseButtonRef = useRef<HTMLButtonElement | null>(null);
  const actionPending = canceling || releasingHold;
  const terminal = task ? TASK_TERMINAL.has(task.status) : false;
  const held = task?.status === "waiting" ? task.hold : undefined;
  const active = task?.activeItem;
  // The same review the Inbox card holds, from the workspace's one record: this item's general note and numbered notes are
  // the ones typed in either place, and neither view loses them when the other re-reads.
  const reviewDrafts = useReviewDrafts();
  const activeKey = task && active ? reviewDraftKey(task.id, active.id) : undefined;
  const review = activeKey ? reviewDrafts.draft(activeKey) : EMPTY_REVIEW;
  const report = active?.kind === "report";
  // The offer's author, when it is a typed offer and the pod sent one. Drawn beside the responder the receipt names, never
  // in place of it: who offered a choice is not who made it.
  const offerAuthor = active ? offerAuthorLabel(active) : undefined;
  // A report is a compact card until the owner asks for its text: the body read (and the review over it) belongs to that
  // press, and to a document somebody is looking at.
  const reportOpened = active !== undefined && openReportItem === active.id;
  const reportReadInline = report && reportOpened && reportOpen;
  const reviewPending = activeKey ? reviewDrafts.pending(activeKey) : false;
  // The same body the Inbox card draws, read for this item only while the detail is on screen: a Task that is left, a tab
  // that is switched away or an item that is replaced aborts the read and takes its pictures with it. "On screen" is the
  // pane **and** the page here - the pane's own selection survives a switch away, and a body read belongs to a document
  // somebody is looking at.
  const documentShown = useDocumentVisible();
  const body = useInboxBody({
    taskId: task?.id ?? "",
    itemId: active?.id ?? "",
    enabled: visible && documentShown && Boolean(task && active) && (!report || reportReadInline),
  });
  const blocks = bodyBlocks(body);
  const token = bodyToken(body);
  const targets = bodyTargets(body);
  const bodyView = task && active ? <InboxBodyView itemId={active.id} state={body} taskId={task.id} /> : null;
  // The report's review is mounted from the moment the owner unfolds it and stays mounted when they fold it again: the fold
  // hides it and releases the body read, but the sentence somebody is in the middle of typing is that component's state, and
  // a fold that unmounted it took the words with it. Nothing hidden is drawn - the body is not passed while folded - and the
  // surface decides what a fold may hide: a send in flight is never cut, because the form's own receipt read is what the
  // decision bar is waiting on.
  const reviewLoading = !reportReadInline || bodyPending(body);
  const foldReport = () => {
    if (!active) return;
    if (!reportOpened) {
      // The first press: this item's review is mounted and shown, and it is the press that reads the body.
      setOpenReportItem(active.id);
      setReportOpen(true);
      return;
    }
    // Folding a review whose POST is in flight (or waiting for the read that decides it) would hide the decision the owner is
    // waiting on and the receipt the form is about to read. The fold says why and hides nothing.
    if (reviewPending) {
      onNotice("This review is being checked. It stays open until the Task has answered.");
      return;
    }
    setReportOpen(!reportOpen);
  };
  const activity = task ? taskQuickActivity(task) : undefined;
  // The cue names the stages between a recorded answer and the child having it. When the one activity line already carries the
  // delivery, the cue would only repeat it.
  const cue = task ? deliveryCue(task) : undefined;
  const timeline = task ? taskTimeline(task) : [];
  const timelineShown = showAllTimeline ? timeline : timeline.slice(0, TIMELINE_INITIAL_ROWS);

  // A control that unmounts under the keyboard would leave focus on the document body. Focus follows the content instead: the
  // rows "Show more" just revealed, and otherwise the heading the detail's tab order starts from.
  useEffect(() => {
    if (!returnToTimeline.current) return;
    returnToTimeline.current = false;
    timelineListRef.current?.focus();
  }, [showAllTimeline]);

  // A Cancel whose POST is pending: the button is disabled, and the browser takes the focus off a control it disables - on
  // its own schedule, so the blur can land a frame *after* the disable. The keyboard is moved to the heading, where this
  // detail's tab order starts, and stays there while the POST is in flight; moving it in the same task as the disable is
  // what keeps the deferred blur from dropping it on the body. Focus the owner has taken somewhere else is theirs: it is
  // only moved when the disable is what holds or loses it - the disabled button itself, the body, the root, or a node that
  // has left the document.
  useEffect(() => {
    if (!canceling || !cancelHeldFocus.current) return;
    const current = document.activeElement;
    const heldByTheDisable = current === null || current === cancelButtonRef.current || current === document.body ||
      current === document.documentElement || !current.isConnected;
    if (!heldByTheDisable) {
      cancelPendingTarget.current = null;
      cancelHeldFocus.current = false;
      return;
    }
    headingRef.current?.focus();
    cancelPendingTarget.current = headingRef.current;
  }, [canceling, headingRef]);

  // The refusal re-enables the very same control without settling anything. The deliberate target is that control: the
  // keyboard goes back to it once it is usable again, unless the owner has moved it themselves in the meantime.
  useEffect(() => {
    if (canceling || cancelPendingTarget.current === null) return;
    const target = cancelPendingTarget.current;
    cancelPendingTarget.current = null;
    cancelHeldFocus.current = false;
    const current = document.activeElement;
    const lost = current === null || current === document.body || current === document.documentElement ||
      !current.isConnected;
    // `lost` also covers a move the owner made that removed the node they moved to. Either way the one control that came
    // back is a better place to continue from than the document body.
    if (current === target || lost) cancelButtonRef.current?.focus();
  }, [canceling]);

  useEffect(() => {
    if (!releasingHold || !releaseHeldFocus.current) return;
    const current = document.activeElement;
    const heldByTheDisable = current === null || current === releaseButtonRef.current || current === document.body ||
      current === document.documentElement || !current.isConnected;
    if (!heldByTheDisable) {
      releasePendingTarget.current = null;
      releaseHeldFocus.current = false;
      return;
    }
    headingRef.current?.focus();
    releasePendingTarget.current = headingRef.current;
  }, [headingRef, releasingHold]);

  useEffect(() => {
    if (releasingHold || releasePendingTarget.current === null) return;
    const target = releasePendingTarget.current;
    releasePendingTarget.current = null;
    releaseHeldFocus.current = false;
    const current = document.activeElement;
    const lost = current === null || current === document.body || current === document.documentElement ||
      !current.isConnected;
    if (current === target || lost) {
      if (releaseButtonRef.current) releaseButtonRef.current.focus();
      else headingRef.current?.focus();
    }
  }, [headingRef, releasingHold]);

  useEffect(() => {
    if (held || !releaseHeldFocus.current) return;
    releaseHeldFocus.current = false;
    const current = document.activeElement;
    if (current === null || current === document.body || current === document.documentElement || !current.isConnected) {
      headingRef.current?.focus();
    }
  }, [headingRef, held]);

  useEffect(() => {
    if (!terminal || !cancelHeldFocus.current) return;
    cancelHeldFocus.current = false;
    // The button, and the block that held it, are already out of the document: focus is on the body, on the root, or on a
    // node that is no longer connected. Those are the ways this removal loses the keyboard. Focus the owner moved somewhere
    // that is still on screen is theirs and is left alone.
    const current = document.activeElement;
    if (current === null || current === document.body || current === document.documentElement || !current.isConnected) {
      headingRef.current?.focus();
    }
  }, [headingRef, terminal]);

  return (
    <div className="flex min-h-0 flex-col gap-3">
      <div>
        <Button className="min-h-9 max-[47rem]:min-h-[44px]" onClick={onBack} size="sm" type="button" variant="ghost">
          {backLabel}
        </Button>
      </div>
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
        <h2
          className="flex min-w-0 flex-1 basis-48 items-center gap-2 break-words text-base font-semibold tracking-tight outline-none"
          data-task-heading="true"
          ref={headingRef}
          tabIndex={-1}
        >
          <span className="min-w-0 break-words">{task?.title ?? "Task"}</span>
        </h2>
        {task ? (
          <span data-detail-state="true">
            <TaskStateBadge task={task} />
          </span>
        ) : null}
      </div>
      {readFailure?.kind === "forbidden" ? (
        <div
          className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-foreground"
          data-forbidden-code={readFailure.code}
          data-task-forbidden="true"
          role="alert"
        >
          {readFailure.message}
        </div>
      ) : readFailure?.kind === "unavailable" ? (
        <div
          className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-foreground"
          data-worker-unavailable="true"
          role="alert"
        >
          {`Worker unavailable — ${readFailure.message}`}
        </div>
      ) : readFailure?.kind === "not_found" ? (
        <p className="text-xs text-muted-foreground" data-task-not-found="true" role="status">
          {readFailure.message}
        </p>
      ) : null}
      <p className="min-h-4 text-xs text-muted-foreground" role="status">
        {/* A status the owner is waiting on (a receipt, a refusal) wins; otherwise an absent Task is a read in flight. */}
        {readFailure && (readFailure.kind === "forbidden" || readFailure.kind === "unavailable" || readFailure.kind === "not_found")
          ? (status !== readFailure.message ? status : "")
          : status || (task === undefined ? "Loading task…" : "")}
      </p>
      {outsideResults ? (
        <p className="text-xs text-muted-foreground">Outside current results.</p>
      ) : null}
      {task ? <TaskMeta onOpenBlueprint={onOpenBlueprint} revisions task={task} variant="facts" /> : null}
      {task?.boardDispatch ? (
        <section
          aria-label="Board dispatch"
          className="rounded-lg border bg-background px-2.5 py-2 text-sm"
          data-board-dispatch={task.boardDispatch}
        >
          <strong>Board dispatch · {dispatchNotes[task.boardDispatch][0]}</strong>
          <p>{dispatchNotes[task.boardDispatch][1]}</p>
          <p className="text-xs text-muted-foreground">Local receipt at last read · not live</p>
        </section>
      ) : null}
      {task && !task.plan ? (
        <p className="text-xs text-muted-foreground" data-plan-metadata="unavailable">
          Standalone or legacy Task — no declarative plan metadata recorded.
        </p>
      ) : null}
      {task && activity ? (
        <section
          aria-label="Current activity"
          className="rounded-lg border bg-background px-2.5 py-2 text-sm"
          data-activity-summary="true"
        >
          <strong className="block text-xs font-semibold text-muted-foreground uppercase tracking-wide">
            {activity.label}
          </strong>
          <p className="whitespace-pre-wrap break-words">{activity.text}</p>
        </section>
      ) : null}
      {/* Three records, named apart: the answer was recorded, the Task is queued, the child has (or has not) received it. */}
      {task && cue && activity?.source !== "delivery" ? (
        <p className="text-xs text-muted-foreground" data-delivery-cue="true">{cue}</p>
      ) : null}
      {task && held ? (
        <section
          aria-label="Durable hold"
          className="flex flex-col gap-2 rounded-lg border bg-background px-2.5 py-2 text-sm"
          data-task-hold={held.code}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <strong className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              Durable hold · {holdCodeLabel(held.code)}
            </strong>
            {held.failureClass ? (
              <span className="text-xs font-mono text-muted-foreground" data-hold-failure-class="true">
                {held.failureClass}
              </span>
            ) : null}
          </div>
          <p className="whitespace-pre-wrap break-words text-sm">{held.reason}</p>
          <p className="text-xs text-muted-foreground">
            No execution slot is held while this Task waits for recovery.
            {held.attempts !== undefined ? ` · ${held.attempts} attempts` : ""}
            {held.at && formatTime(held.at) ? ` · Held ${formatTime(held.at)}` : ""}
          </p>
          {task.permittedActions?.includes("release_hold") && held.epoch !== undefined && onReleaseHold ? (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                className="max-[47rem]:h-[44px]"
                data-hold-action="release_hold"
                disabled={actionPending}
                onClick={() => {
                  releaseHeldFocus.current = true;
                  if (held.epoch !== undefined) onReleaseHold(held.epoch);
                }}
                onFocus={() => {
                  releaseHeldFocus.current = true;
                }}
                ref={releaseButtonRef}
                size="sm"
                type="button"
                variant="outline"
              >
                {releasingHold ? "Releasing hold…" : "Release hold"}
              </Button>
            </div>
          ) : null}
        </section>
      ) : null}
      {task && active ? (
        <section className="flex flex-col gap-2" aria-labelledby={inboxHeadingId}>
          <h3 className="text-sm font-semibold" id={inboxHeadingId}>
            Inbox item
          </h3>
          {report ? (
            <div className="flex flex-col gap-2 rounded-lg border bg-background px-2.5 py-2" data-report-card="true">
              <div className="flex min-w-0 flex-wrap items-start justify-between gap-x-3 gap-y-1">
                <p className="min-w-0 break-words text-sm font-medium">{active.title}</p>
                {/* The exact card key the Inbox names the item by: `?inbox=task:<itemId>`, the item's own id. */}
                <a className={INBOX_LINK_CLASS} data-inbox-link="true" href={inboxItemLink(active.id) ?? undefined}>
                  Open in Inbox
                </a>
              </div>
              <p className="flex min-w-0 flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
                <span>Report</span>
                <span aria-hidden="true">·</span>
                <span data-report-state="true">
                  {active.status === "fenced" ? fencedLabel(active.supersededBy) : active.status}
                </span>
                {active.status === "open" && offerAuthor ? (
                  <>
                    <span aria-hidden="true">·</span>
                    <span data-offer-author="true">{offerAuthor}</span>
                  </>
                ) : null}
                {active.createdAt && formatTime(active.createdAt) ? (
                  <>
                    <span aria-hidden="true">·</span>
                    <span>
                      Opened <time dateTime={active.createdAt}>{formatTime(active.createdAt)}</time>
                    </span>
                  </>
                ) : null}
              </p>
              <OfferMetadata item={active} />
              <OfferFencedBanner item={active} />
              <OfferChoicesSummary item={active} />
              {/* The body is not printed in this pane. Reading and reviewing it stays here, one press away, over the one
                  shared draft store - so nothing typed is lost by folding it. */}
              {active.status !== "open" && active.decision ? <DecisionReceipt item={active} /> : null}
              <div>
                <button
                  aria-controls={reportBodyId}
                  aria-expanded={reportReadInline}
                  className={DISCLOSURE_BUTTON_CLASS}
                  onClick={foldReport}
                  type="button"
                >
                  {reportReadInline ? "Hide the report text" : "Read and review it here"}
                </button>
              </div>
              {/* Hidden, not unmounted: the review keeps the composer and the editor the owner was in the middle of, and
                  folding releases only the body read. */}
              <div hidden={!reportReadInline} id={reportBodyId}>
                {reportOpened ? (
                  // The one review surface the Inbox uses, hosted here in its detail variant: the body, the rail of `+`
                  // controls, the numbered comments and the decision bar. Reuse is a file rule - there is no second copy of
                  // this UI to drift.
                  <ReviewSurface
                    blocks={reportReadInline ? blocks : []}
                    body={reportReadInline ? bodyView : null}
                    bodyToken={token}
                    decision={
                      active.status === "open"
                        ? {
                            item: {
                              id: active.id,
                              kind: active.kind,
                              title: active.title,
                              ...(active.choices && { choices: active.choices }),
                              ...(active.offerRevision && { offerRevision: active.offerRevision }),
                            },
                            onResponded: () => {
                              // The response is recorded, so this item's draft is forgotten rather than shown against the item
                              // the Task opens next. The re-read is `verify` below, awaited before the form opens again - one
                              // read.
                              if (activeKey) reviewDrafts.forget(activeKey);
                            },
                            onAttemptEnd: (attempt) => reviewDrafts.endSending(attempt),
                            onAttemptSettled: (attempt) => reviewDrafts.settleSending(attempt),
                            onAttemptStart: () => (activeKey ? reviewDrafts.beginSending(activeKey) : undefined),
                            taskId: task.id,
                            verify: onSettled,
                          }
                        : undefined
                    }
                    disabled={actionPending || TASK_TERMINAL.has(task.status) || reviewPending}
                    draft={review}
                    identity={activeKey ?? active.id}
                    key={`review:${active.id}`}
                    loading={reviewLoading}
                    meta={null}
                    onDraft={(change) => {
                      if (activeKey) reviewDrafts.update(activeKey, change);
                    }}
                    onNotice={onNotice}
                    response={typeof active.response === "string" ? active.response : undefined}
                    targets={targets}
                    variant="detail"
                  />
                ) : null}
              </div>
            </div>
          ) : (
            <>
              <p className="break-words text-sm font-medium">{active.title}</p>
              <p className="text-xs text-muted-foreground" data-question-state="true">
                {`Question · ${active.status === "fenced" ? fencedLabel(active.supersededBy) : active.status}`}
              </p>
              {active.status === "open" && offerAuthor ? (
                <p className="text-xs text-muted-foreground" data-offer-author="true">
                  {offerAuthor}
                </p>
              ) : null}
              <OfferMetadata item={active} />
              <OfferFencedBanner item={active} />
              <OfferChoicesSummary item={active} />
              {bodyView}
              {active.status === "open" ? (
                <TaskItemForm
                  disabled={actionPending || TASK_TERMINAL.has(task.status) || reviewPending}
                  item={active}
                  key={active.id}
                  onAttemptEnd={(attempt) => reviewDrafts.endSending(attempt)}
                  onAttemptSettled={(attempt) => reviewDrafts.settleSending(attempt)}
                  onAttemptStart={() => (activeKey ? reviewDrafts.beginSending(activeKey) : undefined)}
                  onNotice={onNotice}
                  onResponded={() => {
                    if (activeKey) reviewDrafts.forget(activeKey);
                  }}
                  taskId={task.id}
                  verify={onSettled}
                />
              ) : active.decision ? (
                <DecisionReceipt item={active} />
              ) : typeof active.response === "string" ? (
                <p className="whitespace-pre-wrap break-words text-sm text-muted-foreground">
                  {`Your response: ${active.response}`}
                </p>
              ) : null}
            </>
          )}
          {task.items.length > 1 ? (
            <div className="flex flex-col gap-2 pt-1" data-offer-history="true">
              <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                Earlier offers
              </h4>
              <ul className="flex flex-col gap-2">
                {task.items
                  .filter((entry) => entry.id !== active.id)
                  .map((entry) => (
                    <li
                      className="flex flex-col gap-1.5 rounded-md border bg-background px-2.5 py-2"
                      data-history-item={entry.id}
                      key={entry.id}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                        <span className="font-medium text-foreground">{entry.title}</span>
                        <span className="text-muted-foreground" data-history-item-state="true">
                          {`${entry.kind === "report" ? "Report" : "Question"} · ${
                            entry.status === "fenced" ? fencedLabel(entry.supersededBy) : entry.status
                          }`}
                        </span>
                      </div>
                      <OfferMetadata item={entry} />
                      <OfferFencedBanner item={entry} />
                      <OfferChoicesSummary item={entry} />
                      {entry.decision ? <DecisionReceipt item={entry} /> : null}
                    </li>
                  ))}
              </ul>
            </div>
          ) : null}
        </section>
      ) : null}
      {task ? (
        <nav aria-label="Jump within task" className="flex flex-wrap gap-x-4 border-t pt-2">
          {task.plan ? <JumpLink target={planHeadingId}>Plan</JumpLink> : null}
          <JumpLink target={timelineHeadingId}>Timeline</JumpLink>
          <JumpLink target={executionHeadingId}>Execution</JumpLink>
        </nav>
      ) : null}
      {task?.plan ? (
        <PlanView
          currentTaskId={task.id}
          headingId={planHeadingId}
          onOpenBlueprint={onOpenBlueprint}
          onOpenTask={onOpenTask}
          plan={task.plan}
        />
      ) : null}
      {task ? (
        <section aria-labelledby={timelineHeadingId} className="flex flex-col gap-1.5 border-t pt-2">
          <h3 className="text-sm font-semibold outline-none" id={timelineHeadingId} tabIndex={-1}>
            Timeline
          </h3>
          {timelineShown.length === 0 ? (
            <p className="text-sm text-muted-foreground">No recorded activity yet.</p>
          ) : (
            <ol
              aria-label="Recorded activity"
              className="flex flex-col gap-1.5 rounded-sm outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
              ref={timelineListRef}
              tabIndex={-1}
            >
              {timelineShown.map((entry) => (
                <TimelineRow entry={entry} key={entry.key} />
              ))}
            </ol>
          )}
          {timeline.length > TIMELINE_INITIAL_ROWS && !showAllTimeline ? (
            <div>
              <Button
                onClick={() => {
                  // The button removes itself: the rows it reveals are where the keyboard continues.
                  returnToTimeline.current = true;
                  setShowAllTimeline(true);
                }}
                size="sm"
                type="button"
                variant="outline"
              >
                Show more recorded activity
              </Button>
            </div>
          ) : null}
        </section>
      ) : null}
      {task ? (
        <section aria-labelledby={executionHeadingId} className="flex flex-col gap-1.5 border-t pt-2">
          <h3 className="text-sm font-semibold outline-none" id={executionHeadingId} tabIndex={-1}>
            Execution
          </h3>
          <TaskExecution
            canceling={canceling}
            onCancel={onCancel}
            onReleaseHold={onReleaseHold}
            releasingHold={releasingHold}
            shortTranscript={transcript}
            task={task}
            visible={visible}
          />
        </section>
      ) : null}
      {task && !TASK_TERMINAL.has(task.status) ? (
        <div className="flex flex-col items-start gap-1 border-t pt-3">
          {/* No modal: the button is the confirmation, and the note says what cancellation does not settle. */}
          <Button
            className="max-[47rem]:h-[44px]"
            disabled={actionPending}
            onClick={() => {
              // The activation itself is what removes this control, so it is what arms the focus hand-off below. `onBlur`
              // cannot: the disabled state blurs the button on its way out, whether the owner used the keyboard or a mouse.
              cancelHeldFocus.current = true;
              onCancel();
            }}
            onFocus={() => {
              cancelHeldFocus.current = true;
            }}
            ref={cancelButtonRef}
            size="sm"
            type="button"
            variant="outline"
          >
            Cancel task
          </Button>
          <p className="text-xs text-muted-foreground">The worker stop is confirmed separately.</p>
        </div>
      ) : null}
    </div>
  );
}
