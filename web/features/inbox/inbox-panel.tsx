"use client";

// Inbox: the questions this owner's Chat turns asked, the questions and reports a Task opened, and notes from other agents.
//
// The lists come from one read, `GET /api/inbox`, exactly as the legacy workspace reads them. Two of them are optional in that
// payload (`questions`, `taskItems` are absent when the agent has no work sessions), and a list is hidden rather than shown
// empty when so: "nothing to answer" and "this relay does not have that feature" must not look the same.
//
// The shape is a queue (`features/inbox/reader.tsx`): one list ordered unanswered-first and then oldest-first, the selected
// row in a reading pane, and the resolved rows collapsed at the bottom. This file owns the data: the read, the receipts, the
// drafts and the freshness; the reader owns what is selected.
//
// What a row's reader contains:
//   - a Task report gets the shared review surface (`features/review/ReviewSurface.tsx`): the body that is the report, a `+`
//     per commentable block beside it, the comments, and the one decision bar. The Task detail hosts the same component, so
//     there is one review, one draft and one submit whichever surface the owner is in.
//   - a question - Chat's or a Task's - gets the form it always had.
//
// The response routes are the ledger's and the inbox store's, and their receipts are the record:
//   - a Chat question answers with `{ id, status, continuationTurnId? }`; a continuation is a Chat turn this panel does not
//     own, so it says where it is instead of pretending to show it.
//   - a Task item answers with `{ itemId, taskId, status, taskStatus }` through the same form the Tasks detail uses.
// An uncertain failure (transport, timeout, 5xx, 404/408/409) disables the question controls until the Inbox is re-read,
// because the answer may already have been recorded. A 400 is about the body and can be corrected without a re-read. Nothing
// here replays a POST on its own, and a recorded response closes its row exactly once.

import { RefreshCwIcon } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import {
  applyQuestionReceipt,
  buildInboxCards,
  closedCardKeys,
  isOpen,
  parseInbox,
  removeTaskItem,
  retainUnlessClosed,
  type AgentNote,
  type InboxCard,
  type InboxData,
  type Question,
  type QuestionReceipt,
  type TaskInboxItem,
} from "@/features/inbox/model";
import { bodyBlocks, bodyPending, bodyTargets, bodyToken, InboxBodyView, useInboxBody } from "@/features/inbox/inbox-body";
import { CARD_STATE, InboxReader, kindLabel } from "@/features/inbox/reader";
import { EMPTY_REVIEW, reviewDraftKey, type ReviewDraft } from "@/features/review/model";
import { ReviewSurface } from "@/features/review/ReviewSurface";
import {
  useReviewDrafts,
  type ReviewAttemptClaim,
  type ReviewAttemptToken,
  type ReviewReadStamp,
} from "@/features/review/drafts";
import { formatTime } from "@/features/tasks/model";
import { fencedLabel, offerAudienceLabel, offerAuthorLabel } from "@/features/tasks/offer";
import { TaskItemForm } from "@/features/tasks/task-item-form";
import { DEGRADED_INBOX_POLL_MS, type WorkspaceEventFeed } from "@/features/workspace/events";
import { useDocumentVisible } from "@/features/workspace/visibility";
import { isSignInExpired, SIGN_IN_EXPIRED, workspaceRequest } from "@/lib/workspace-api";
import { failure, requestStatus } from "@/features/tasks/failure";

const INBOX_PATH = "/api/inbox";
// The worker's input ceiling for a continuation, in UTF-16 units (`MAX_INBOX_ANSWER` in the worker).
const WORKER_INPUT_LIMIT = 4000;

export type InboxPanelProps = {
  // The shell owns tabs and detail: when it can open a Task, a row's Task becomes a button. Without it the name is plain text,
  // so the panel is never a dead end.
  onOpenTask?: (taskId: string) => void;
  onOpenChat?: () => void;
  // A response or a re-read changed what is open, so the shell's sidebar counts re-read the pod's aggregate.
  onCountsChanged?: () => void;
  // The shell's one freshness feed. While it is healthy this panel re-reads because a committed change said so; while it is
  // not, the bounded fallback below runs - which is the routine Inbox read this panel never had.
  events?: WorkspaceEventFeed;
  // Whether this panel's tab is the shown one. A hidden tab keeps its state and issues no routine read.
  visible?: boolean;
  // The card a workspace link named (`/?inbox=task:<itemId>`). The shell parses it - the URL is app-shell state - and this
  // panel hands it to the reader, which opens exactly that row or says it is not here.
  inboxTarget?: string;
  // The navigation the target came from: the shell counts every link it reads, so a second link to the row already open is a
  // new request rather than a prop that never changed. The reader is keyed by it, which is what gives a repeat link the same
  // fresh start a different one gets.
  inboxTargetNav?: number;
};

// The continuation framing the worker counts against its input ceiling, so the browser and the worker agree on the budget.
// A question whose prompt is very long gets a smaller answer box rather than a refusal after typing.
function answerBudget(question: Question): number {
  const context =
    `Previous assistant context (original web turn ${question.parentTurnId}; inbox question ${question.id}):\n` +
    `${JSON.stringify(question.prompt)}\n\nOwner input (answer):\n`;
  return WORKER_INPUT_LIMIT - context.length;
}

function QuestionForm({
  question,
  draft,
  onDraft,
  disabled,
  onNotice,
  onRespond,
}: {
  question: Question;
  draft: string;
  onDraft: (text: string) => void;
  disabled: boolean;
  onNotice: (message: string) => void;
  onRespond: (body: { answer: string } | { decline: true }) => void;
}) {
  const inputId = useId();
  const budget = answerBudget(question);
  // The surrounding JSON quotes need two units of the worker's count.
  const maxLength = Math.max(0, budget - 2);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (disabled) return;
    const text = draft.trim();
    if (!text) {
      onNotice("Enter an answer before sending.");
      return;
    }
    if (JSON.stringify(text).length > budget) {
      onNotice("This answer is too long for the continuation. Shorten it and try again.");
      return;
    }
    onRespond({ answer: text });
  };

  return (
    <form className="flex flex-col gap-2" onSubmit={submit}>
      <div className="flex flex-col gap-1">
        <label className="text-xs text-muted-foreground" htmlFor={inputId}>
          Your answer
        </label>
        <Textarea
          className="max-h-40 min-h-16 resize-none overflow-y-auto"
          disabled={disabled}
          id={inputId}
          maxLength={maxLength}
          onChange={(event) => onDraft(event.target.value)}
          required
          rows={2}
          value={draft}
        />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button disabled={disabled} size="sm" type="submit">
          Send answer
        </Button>
        <Button
          disabled={disabled}
          onClick={() => {
            if (!disabled) onRespond({ decline: true });
          }}
          size="sm"
          type="button"
          variant="outline"
        >
          Decline
        </Button>
      </div>
    </form>
  );
}

// The reading pane for one row. It is its own component because it reads the item's body (`useInboxBody`), and the reader draws
// exactly one of these at a time: a body read belongs to the item in front of the owner and to nothing else.
function ReaderItem({
  card,
  question,
  answer,
  review,
  reviewPending,
  disabled,
  notice,
  readable,
  onAnswerDraft,
  onReview,
  onReviewStart,
  onReviewSettled,
  onReviewEnd,
  onNotice,
  onRespond,
  onResponded,
  onVerify,
  onOpenTask,
  onOpenChat,
}: {
  card: InboxCard;
  question?: Question;
  answer: string;
  review: ReviewDraft;
  reviewPending: boolean;
  disabled: boolean;
  notice: string;
  readable: boolean;
  onAnswerDraft: (text: string) => void;
  onReview: (change: (current: ReviewDraft) => ReviewDraft) => void;
  // The three steps of this item's one send, each named by the attempt it belongs to (see `features/review/drafts.tsx`).
  onReviewStart: () => ReviewAttemptClaim | undefined;
  onReviewSettled: (token: ReviewAttemptToken) => void;
  onReviewEnd: (token: ReviewAttemptToken) => void;
  onNotice: (message: string) => void;
  onRespond: (body: { answer: string } | { decline: true }) => void;
  onResponded: (declined: boolean) => void;
  // The verification read, dispatched for the attempt that made the write: the read speaks for that attempt and no newer one.
  onVerify: (token?: ReviewAttemptToken) => Promise<unknown> | void;
  onOpenTask?: (taskId: string) => void;
  onOpenChat?: () => void;
}) {
  const taskId = card.taskId;
  const open = isOpen(card);
  // A Task report is reviewed as a whole; a question keeps the plain answer field it has always had.
  const report = card.source === "task" && card.kind === "report";
  const body = useInboxBody({ taskId: taskId ?? "", itemId: card.id, enabled: readable });
  const blocks = bodyBlocks(body);
  const token = bodyToken(body);
  const targets = bodyTargets(body);
  const bodyView = taskId ? <InboxBodyView itemId={card.id} state={body} taskId={taskId} /> : null;

  const meta = (
    <p className="flex flex-wrap items-baseline gap-x-2 text-xs text-muted-foreground">
      {card.source === "task" ? (
        <>
          {onOpenTask && taskId ? (
            <button
              className="w-fit rounded-sm font-medium underline-offset-4 outline-none hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/50"
              data-open-task={taskId}
              onClick={() => onOpenTask(taskId)}
              type="button"
            >
              {card.taskTitle ?? "Task"}
            </button>
          ) : (
            <span className="font-medium">{card.taskTitle ?? "Task"}</span>
          )}
          <span>{`· ${card.kind === "question" ? "question" : "report"}`}</span>
        </>
      ) : (
        <span>Asked in Chat</span>
      )}
      {/* The row's own word for where it stands. A fenced offer says which of the two fenced facts it is, because
          "Set aside" alone left a withdrawn offer and one replaced by a newer offer reading the same. */}
      <span data-offer-state="true">
        {`· ${open ? CARD_STATE.open : card.status === "fenced" ? fencedLabel(card.supersededBy) : CARD_STATE[card.status]}`}
      </span>
      {/* Attribution, never agreement: the agent that offered a typed item, beside the Task whose receipt names whoever
          answered it. Absent on a plain question, whose author is the Task's own agent. */}
      {offerAuthorLabel(card) ? <span data-offer-author="true">{offerAuthorLabel(card)}</span> : null}
      {offerAudienceLabel(card.offerAudience) ? (
        <span data-offer-audience="true">{offerAudienceLabel(card.offerAudience)}</span>
      ) : null}
      {card.offerRevision ? (
        <span className="font-mono" data-offer-revision={card.offerRevision} title={card.offerRevision}>
          {`Offer ${card.offerRevision.slice(0, 12)}`}
        </span>
      ) : null}
      {card.createdAt ? (
        <time dateTime={card.createdAt}>{formatTime(card.createdAt)}</time>
      ) : null}
    </p>
  );

  return (
    <section className="flex flex-col gap-2" data-reader-item={card.key} data-kind={card.kind} data-source={card.source}>
      <header className="flex flex-col gap-1">
        <span className="w-fit rounded-full border border-border px-1.5 text-xs text-muted-foreground" data-kind-chip="">
          {kindLabel(card)}
        </span>
        <h2 className="break-words text-base font-semibold tracking-tight">{card.title}</h2>
        {report ? null : meta}
      </header>
      {report ? (
        <ReviewSurface
          blocks={blocks}
          body={bodyView}
          bodyToken={token}
          loading={bodyPending(body)}
          decision={
            open && (taskId ?? "") !== ""
              ? {
                  item: {
                    id: card.id,
                    kind: card.kind,
                    title: card.title,
                    ...(card.choices && { choices: card.choices }),
                    ...(card.offerRevision && { offerRevision: card.offerRevision }),
                  },
                  onAttemptEnd: onReviewEnd,
                  onAttemptSettled: onReviewSettled,
                  onAttemptStart: onReviewStart,
                  onResponded,
                  taskId: taskId ?? "",
                  verify: onVerify,
                }
              : undefined
          }
          disabled={disabled || reviewPending}
          draft={review}
          identity={reviewDraftKey(taskId ?? "", card.id)}
          meta={meta}
          onDraft={onReview}
          onNotice={onNotice}
          targets={targets}
          variant="pane"
        />
      ) : (
        <>
          {card.source === "chat" ? <p className="whitespace-pre-wrap break-words text-sm">{card.prompt}</p> : null}
          {bodyView}
          {open && question ? (
            <QuestionForm
              disabled={disabled}
              draft={answer}
              onDraft={onAnswerDraft}
              onNotice={onNotice}
              onRespond={onRespond}
              question={question}
            />
          ) : null}
          {open && card.source === "task" ? (
            <TaskItemForm
              disabled={disabled}
              item={{
                id: card.id,
                kind: card.kind,
                title: card.title,
                ...(card.choices && { choices: card.choices }),
                ...(card.offerRevision && { offerRevision: card.offerRevision }),
              }}
              onAttemptEnd={onReviewEnd}
              onAttemptSettled={onReviewSettled}
              onAttemptStart={onReviewStart}
              onNotice={onNotice}
              onResponded={onResponded}
              onValueChange={onAnswerDraft}
              taskId={taskId ?? ""}
              value={answer}
              verify={onVerify}
            />
          ) : null}
          {!open && card.continuationTurnId && onOpenChat ? (
            <Button onClick={onOpenChat} size="sm" type="button" variant="outline">
              Refresh and view in Chat
            </Button>
          ) : null}
        </>
      )}
      {!open && card.status === "fenced" ? (
        <p className="rounded-md border border-border bg-muted/40 px-2.5 py-2 text-xs text-muted-foreground" data-offer-fenced="true">
          {card.supersededBy === "withdrawn"
            ? "This offer was withdrawn and cannot be answered or resumed."
            : "This offer was replaced by a newer offer and cannot be answered."}
        </p>
      ) : null}
      {!open && card.choices && card.choices.length > 0 ? (
        <ul className="flex flex-col gap-1 rounded-md border bg-background px-2.5 py-2 text-xs" data-offer-choices="true">
          {card.choices.map((choice) => {
            const chosen = card.decision?.choiceId === choice.id;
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
      ) : null}
      {!open && card.decision ? (
        <div
          className="flex flex-col gap-1 rounded-md border bg-background px-2.5 py-2 text-xs"
          data-decision-receipt="true"
          data-receipt-id={card.decision.receiptId}
          {...((card.decision.offerRevision ?? card.offerRevision)
            ? { "data-offer-revision": card.decision.offerRevision ?? card.offerRevision }
            : {})}
        >
          <p className="font-medium text-foreground">
            {card.decision.choiceId
              ? `Decision: ${card.choices?.find((choice) => choice.id === card.decision?.choiceId)?.label ?? card.decision.choiceId} (${card.decision.choiceId})`
              : card.status === "declined"
                ? "Decision: Declined"
                : "Decision recorded"}
          </p>
          <p className="flex flex-wrap items-center gap-x-2 text-muted-foreground">
            <span data-decision-actor="true">{`Actor: ${card.decision.actor} (${card.decision.actorKind})`}</span>
            {(card.decision.offerRevision ?? card.offerRevision) ? (
              <span className="font-mono" data-decision-revision="true">
                {`Offer ${(card.decision.offerRevision ?? card.offerRevision ?? "").slice(0, 12)}`}
              </span>
            ) : null}
            <span className="font-mono" data-decision-receipt-id="true">{`Receipt ${card.decision.receiptId}`}</span>
            {card.decision.executionId ? (
              <span className="font-mono" data-decision-execution={card.decision.executionId}>
                {`Exec ${card.decision.executionId.slice(0, 12)}`}
              </span>
            ) : null}
          </p>
        </div>
      ) : null}
      <p className="min-h-4 text-xs text-muted-foreground" role="status">
        {notice}
      </p>
    </section>
  );
}

export function InboxPanel({ onOpenTask, onOpenChat, onCountsChanged, events, visible = true, inboxTarget, inboxTargetNav = 0 }: InboxPanelProps) {
  // The workspace's one record of Task review drafts. A draft is keyed by the item it belongs to, so the Task detail and this
  // reading pane show the same comments, and a re-read or a tab switch does not lose them.
  const reviewDrafts = useReviewDrafts();
  // The same function object for the life of the provider, so the read below can depend on it without re-reading the Inbox
  // every time a draft is typed. `forget` retires exactly one draft, which is the only retirement a bounded listing earns.
  const pruneReviewDraft = reviewDrafts.forget;
  // The same is true of the review lock: stable functions, so a read's identity does not change every time a draft changes.
  // `beginRead` stamps the attempt state a read is dispatched under, and `endRead` opens exactly the attempts that had
  // settled by then and are still the ones that own their item: a held POST keeps its lock, an unconfirmed one is opened by
  // the read that decides, and a retry is never opened by the read of the attempt it replaced.
  const beginReviewSending = reviewDrafts.beginSending;
  const settleReviewSending = reviewDrafts.settleSending;
  const endReviewSending = reviewDrafts.endSending;
  const beginReviewRead = reviewDrafts.beginRead;
  const endReviewRead = reviewDrafts.endRead;
  const [notes, setNotes] = useState<AgentNote[]>([]);
  const [questions, setQuestions] = useState<Question[] | undefined>(undefined);
  const [taskItems, setTaskItems] = useState<TaskInboxItem[] | undefined>(undefined);
  // The closed items this pod lists (answered, declined, cancelled). Absent when it does not list them at all, which is not
  // the same fact as "nothing has been resolved": the reader only draws the group it was actually given.
  const [resolvedTaskItems, setResolvedTaskItems] = useState<TaskInboxItem[] | undefined>(undefined);
  const [status, setStatus] = useState("");
  const [forbiddenMessage, setForbiddenMessage] = useState<string | undefined>(undefined);
  const [unavailableMessage, setUnavailableMessage] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  // Whether a real read has answered at all. A link is only ever reported as "not available" against an answer: a failed
  // read is not evidence that the row is gone, and the reader must not say it is.
  const [inboxRead, setInboxRead] = useState(false);
  const [pending, setPending] = useState(false);
  const [verify, setVerify] = useState(false);
  const [itemNotices, setItemNotices] = useState<Record<string, string>>({});
  // Keyed by card, so a re-read keeps the text the owner typed into a question's own field.
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  // The open-item signature of the last Inbox read. A badge is a count, so a read that changed the notes but not one open
  // question or report must not cost a counts GET.
  const countsKey = useRef<string | undefined>(undefined);

  const sequence = useRef(0);
  // State is for rendering; the guard a handler reads is the ref, because two clicks can arrive before a re-render.
  const verifyRef = useRef(false);
  // ...and so is the in-flight guard: `pending` is for the form's disabled control, `pendingRef` is what actually refuses a
  // second POST of the same receipt when both clicks land in one tick.
  const pendingRef = useRef(false);
  // Whether this list is on screen: its own tab is the shown one **and** the document is visible. A pane is not a page - the
  // owner's tab selection survives a switch away - so both are asked everywhere a read is about to happen.
  const documentShown = useDocumentVisible();
  const shown = visible && documentShown;
  const visibleRef = useRef(shown);
  // The owner's own tab selection, apart from the document's visibility: a refresh decides whether it is worth a request by
  // the first, and whether it is worth *marking* by the first alone.
  const paneRef = useRef(visible);
  const readAbort = useRef<AbortController | null>(null);
  const markedDirty = useRef(false);
  // The session is over (`events.ended`): this panel reads nothing more and shows nothing it read before that. A prop
  // rather than a ref, so the reads below ask it directly and the render below empties what it used to show.
  const ended = events?.ended === true;
  useEffect(() => {
    paneRef.current = visible;
    visibleRef.current = shown;
    if (!shown) {
      readAbort.current?.abort();
      readAbort.current = null;
      // A pane behind another tab is marked, so its next entry reads once. A hidden document is not marked: the
      // coordinator's foreground catch-up is the one read this tab takes on the way back.
      if (!visible) markedDirty.current = true;
      return;
    }
    readAbort.current ??= new AbortController();
  }, [shown, visible]);
  const notesHeadingId = useId();

  const cards = useMemo(() => buildInboxCards({ questions, taskItems, resolvedTaskItems }), [questions, taskItems, resolvedTaskItems]);
  const questionsById = useMemo(
    () => new Map((questions ?? []).map((question) => [question.id, question])),
    [questions]
  );

  // What this panel may *show*. A session that is over renders as nothing read yet, with the reason in the status line: the
  // rows, the drafts and the notes belonged to a session this tab can no longer read with, and a list left standing behind
  // a refusal is the shape of the bug this clears.
  const questionsShown = ended ? undefined : questions;
  const taskItemsShown = ended ? undefined : taskItems;
  const notesShown = ended ? [] : notes;
  const cardsShown = useMemo(
    () => (ended ? buildInboxCards({ questions: undefined, taskItems: undefined }) : cards),
    [cards, ended]
  );

  // Applies one read. `silent` keeps a quiet re-read from overwriting the sentence that explains why it happened;
  // `before` is the review locks as they were when this read was dispatched (see `beginRead`).
  const applyInbox = useCallback((inbox: InboxData, silent: boolean, before: ReviewReadStamp) => {
    setNotes(inbox.notes);
    setQuestions(inbox.questions);
    setTaskItems(inbox.taskItems);
    setResolvedTaskItems(inbox.resolvedTaskItems);
    // A re-read is the truth about every row: a notice for a row that is gone is stale, and a notice for a row that is
    // still here (an uncertain response the ledger still holds open) is exactly what the owner needs to see.
    setItemNotices((current) => {
      if (inbox.taskItems === undefined) return {};
      const visible = new Set(inbox.taskItems.map((item) => item.id));
      return Object.fromEntries(Object.entries(current).filter(([id]) => visible.has(id)));
    });
    // A draft is retired only when the listing says its item is no longer open - or when a receipt says so
    // (`reviewDrafts.forget`), which is a record and not an inference. A bounded listing that omits an open item says nothing
    // about that item.
    const listed = buildInboxCards(inbox);
    const closedKeys = [...closedCardKeys(listed.questions), ...closedCardKeys(listed.reports)];
    setDrafts((current) => retainUnlessClosed(current, closedKeys));
    if (inbox.taskItems !== undefined || inbox.resolvedTaskItems !== undefined) {
      // The open list states what is open; the resolved list is the one that carries the word for what was closed. A row that
      // moved between the two since the last read is therefore named closed here - reading only the open list left a declined
      // report's draft alive, and the reader drew that text against an item with no way to send it.
      const closed = [...(inbox.taskItems ?? []), ...(inbox.resolvedTaskItems ?? [])]
        .filter((item) => item.status !== "open")
        .map((item) => reviewDraftKey(item.taskId, item.id));
      // The open list is open items only, so an item it does not mention is one this read cannot speak for either way: pruning by
      // the listed keys would forget it (and its text), so what is retired here is exactly what the answer reports closed.
      for (const key of closed) pruneReviewDraft(key);
    }
    if (inbox.taskItems !== undefined) {
      // An authoritative read is also the end of a send nobody could confirm - but only for the attempt it can speak about.
      // It was dispatched at `before`, so it opens the attempts that had already answered by then and leaves a POST that is
      // still in flight (or one that began after it was dispatched) exactly where it is. A read pressed during a held POST
      // used to clear the lock, and the same review was posted twice. The lock is the store's only: this pane and the Task
      // detail read one attempt, so a row cannot stay shut behind a lock the other pane has already ended.
      const open = inbox.taskItems.filter((item) => item.status === "open");
      endReviewRead(before, open.map((item) => reviewDraftKey(item.taskId, item.id)));
    }
    if (verifyRef.current) {
      verifyRef.current = false;
      setVerify(false);
      setStatus("Inbox refreshed. Check the question’s current status before retrying.");
    } else if (!silent) {
      setStatus("");
    }
    setForbiddenMessage(undefined);
    setUnavailableMessage(undefined);
    setLoading(false);
    setInboxRead(true);
    // The sidebar's badges are an aggregate of open items: a read that moved nothing they count (a note, a re-read of the
    // same rows) asks for no counts GET. The signature covers both lists *and* whether the pod reports them at all, so a relay
    // that stops answering for items is still a reason to re-read the count.
    const key = [
      inbox.questions === undefined ? "-" : listed.questions.filter((card) => isOpen(card)).length,
      inbox.taskItems === undefined ? "-" : listed.reports.filter((card) => isOpen(card)).length,
    ].join(":");
    if (countsKey.current !== key) {
      countsKey.current = key;
      onCountsChanged?.();
    }
  }, [onCountsChanged, pruneReviewDraft, endReviewRead]);

  const applyInboxError = useCallback((error: unknown) => {
    const httpStatus = requestStatus(error);
    if (httpStatus === 401 || httpStatus === 403 || isSignInExpired(error)) {
      setNotes([]);
      setQuestions(undefined);
      setTaskItems(undefined);
      setResolvedTaskItems(undefined);
      setInboxRead(false);
    }
    if (httpStatus === 403) {
      countsKey.current = undefined;
      onCountsChanged?.();
    }
    setForbiddenMessage(httpStatus === 403 ? failure(error) : undefined);
    setUnavailableMessage(httpStatus === 502 || httpStatus === 503 ? failure(error) : undefined);
    // An ended sign-in is not something a refresh can fix, so it is named once instead of being wrapped in a retry hint.
    setStatus(isSignInExpired(error) ? SIGN_IN_EXPIRED : `${failure(error)} Use “Refresh inbox” to try again.`);
    setLoading(false);
  }, [onCountsChanged]);

  const load = useCallback(async ({ silent = false, background = false, attempt }: { silent?: boolean; background?: boolean; attempt?: ReviewAttemptToken } = {}): Promise<boolean> => {
    // A pane the owner is not looking at issues nothing: the fallback tick, a stream invalidation and the re-read after a
    // mutation all belong to the panel on screen. Hiding the pane marks it, so its next entry reads once; hiding the
    // *document* does not, because the coordinator's foreground catch-up is the read this tab takes on the way back. A
    // session that is over reads nothing at all.
    if (!visibleRef.current || ended) {
      if (!paneRef.current) markedDirty.current = true;
      return false;
    }
    const signal = readAbort.current?.signal;
    const seq = ++sequence.current;
    // What the review locks are *now*, before this read is dispatched: the answer may not open an attempt that a POST still
    // holds, or one that begins after this request left.
    const before = beginReviewRead(attempt);
    // A background re-read (a stream invalidation, a fallback tick) changes no control state: the owner may be typing into a
    // draft, and a read that disabled the form every ten seconds would be worse than no read at all.
    if (!background) setLoading(true);
    if (!silent && !background) setStatus("Loading inbox…");
    try {
      const payload = await workspaceRequest<unknown>(INBOX_PATH, { signal });
      if (sequence.current !== seq || signal?.aborted || !visibleRef.current) return false;
      applyInbox(parseInbox(payload), silent || background, before);
      return true;
    } catch (error) {
      if (sequence.current !== seq || signal?.aborted || !visibleRef.current) return false;
      applyInboxError(error);
      // A failed read is not coverage: the coordinator must read it again on the next handshake.
      return false;
    }
  }, [applyInbox, applyInboxError, beginReviewRead, ended]);
  // The stream's invalidations: a committed Task item, question or note is the whole reason to re-read, and nothing else is.
  const live = events?.healthy === true;
  useEffect(() => {
    if (!events) return;
    return events.subscribe((topics) => {
      if (!topics.some((topic) => topic === "inbox" || topic === "questions" || topic === "notes" || topic === "tasks")) return true;
      if (ended) return true;
      if (!visibleRef.current) {
        markedDirty.current = true;
        // Deferred, not applied: the entry read takes it, so the coordinator may count this vector as handled.
        return true;
      }
      return load({ silent: true, background: true });
    });
  }, [ended, events, load]);

  // A stream that is lost leaves the panel to a fallback that only polls the tab on screen: a retained panel is marked, so
  // its next entry re-reads instead of trusting a list nobody is keeping current.
  const wasLive = useRef(live);
  useEffect(() => {
    if (wasLive.current && !live) markedDirty.current = true;
    wasLive.current = live;
  }, [live]);

  // Entry/re-entry, and the shell's foreground catch-up: a panel that was marked reads once, so it never shows a row the
  // feed already said had moved.
  useEffect(() => {
    if (!visible || !markedDirty.current) return;
    markedDirty.current = false;
    void load({ silent: true, background: true });
  }, [visible, load]);

  // The degraded fallback: 10 s while this panel is the shown tab and the page is visible. A retained panel behind another
  // tab is not something the owner is looking at, so it issues no read; and while the stream is healthy there is no timer
  // at all.
  useEffect(() => {
    if (live || !shown || ended) return;
    const timer = setInterval(() => {
      if (!visibleRef.current) return;
      void load({ silent: true, background: true });
    }, DEGRADED_INBOX_POLL_MS);
    return () => clearInterval(timer);
  }, [ended, live, load, shown]);

  // A session that is over is not a pane that was hidden: the read in flight is aborted and the sequence counter advanced,
  // so nothing a continuation was about to write can land on the view this render empties.
  useEffect(() => {
    if (!ended) return;
    readAbort.current?.abort();
    readAbort.current = null;
    sequence.current += 1;
    pendingRef.current = false;
    verifyRef.current = false;
  }, [ended]);

  // The mount read, wired the same way the list effect in `TasksPanel` is: the effect starts the request, and state is
  // applied in its continuation, never synchronously in the effect body. It asks the page as well as the pane before it
  // spends a request, and a hide aborts it like any other read. Showing the document again is the coordinator's foreground
  // catch-up, so this effect runs **once**.
  const firstRead = useRef(false);
  useEffect(() => {
    if (firstRead.current || !shown || ended) return;
    firstRead.current = true;
    const controller = new AbortController();
    const seq = ++sequence.current;
    const before = beginReviewRead();
    workspaceRequest<unknown>(INBOX_PATH, { signal: controller.signal })
      .then((payload) => {
        if (sequence.current !== seq || controller.signal.aborted || !visibleRef.current) return;
        applyInbox(parseInbox(payload), false, before);
      })
      .catch((error: unknown) => {
        if (sequence.current !== seq || controller.signal.aborted || !visibleRef.current) return;
        applyInboxError(error);
      });
    return () => controller.abort();
  }, [applyInbox, applyInboxError, beginReviewRead, ended, shown]);

  const respondQuestion = useCallback(
    async (question: Question, body: { answer: string } | { decline: true }) => {
      if (loading || pendingRef.current || verifyRef.current) return;
      const decline = "decline" in body;
      pendingRef.current = true;
      setPending(true);
      setStatus(decline ? "Declining question…" : "Sending answer…");
      try {
        const receipt = await workspaceRequest<QuestionReceipt>(
          `/api/inbox/questions/${encodeURIComponent(question.id)}/respond`,
          { method: "POST", body }
        );
        if (!receipt || receipt.id !== question.id || receipt.status !== (decline ? "declined" : "answered")) {
          throw new Error("Unexpected question receipt");
        }
        // **This receipt is newer than any read that was already in flight.** A GET dispatched before the answer carries the
        // snapshot from before it, so applying that one after the receipt would put the question back on screen as open,
        // with its form enabled, until some later read closed it again. Advancing the sequence here makes every read already
        // dispatched unable to apply; the confirmation read below replaces it with the authority's own answer, as the newest
        // read of all.
        sequence.current += 1;
        setQuestions((current) => applyQuestionReceipt(current, receipt));
        // The receipt is the record, so the words are the receipt's: recorded, not "sent" and not a Task. A Chat answer
        // continues the Conversation it was asked in; it never queues a Task and never says it did.
        setStatus(decline
          ? "Decline recorded."
          : receipt.continuationTurnId
            ? "Answer recorded. Chat continues in that conversation."
            : "Answer recorded.");
        onCountsChanged?.();
        // One confirmation read, not a replay: the POST is the mutation and has already been made, so what is owed is the
        // item's own state. It is silent and background, so it cannot overwrite the receipt's words or disable the controls.
        void load({ silent: true, background: true });
      } catch (error) {
        const code = requestStatus(error);
        // A lost response or a conflict may mean the question is already resolved; so may a timeout or a 5xx. Only a
        // refusal of this body (400) is safe to retry without re-reading. An ended sign-in is the same uncertainty: the
        // answer may have been recorded before the session went, so the controls stay shut until the Inbox is re-read.
        const expired = isSignInExpired(error);
        const uncertain =
          expired || code === undefined || code >= 500 || code === 404 || code === 408 || code === 409;
        verifyRef.current = uncertain;
        setVerify(uncertain);
        setStatus(
          expired
            ? SIGN_IN_EXPIRED
            : uncertain
              ? `${failure(error)} Use “Refresh inbox” to check the question before retrying.`
              : `${failure(error)} Review your response and try again.`
        );
      } finally {
        pendingRef.current = false;
        setPending(false);
      }
    },
    [load, loading, onCountsChanged]
  );

  const setDraft = useCallback((key: string, text: string) => {
    setDrafts((current) => ({ ...current, [key]: text }));
  }, []);

  const controlsDisabled = loading || pending || verify;

  const renderItem = (card: InboxCard) => {
    const reviewKey = card.source === "task" && card.taskId ? reviewDraftKey(card.taskId, card.id) : undefined;
    return (
      <ReaderItem
        answer={drafts[card.key] ?? ""}
        card={card}
        disabled={controlsDisabled || (reviewKey ? reviewDrafts.pending(reviewKey) : false)}
        key={card.key}
        notice={itemNotices[card.id] ?? ""}
        onAnswerDraft={(text) => setDraft(card.key, text)}
        onNotice={(message) => {
          setItemNotices((current) => ({ ...current, [card.id]: message }));
        }}
        onOpenChat={onOpenChat}
        onOpenTask={onOpenTask}
        onRespond={(body) => {
          const question = questionsById.get(card.id);
          if (question) void respondQuestion(question, body);
        }}
        onResponded={(declined) => {
          // A Task's item leaves the list when its receipt lands, because that list is open items only. The next read
          // confirms it and nothing re-sends the response; the wording is the receipt's own.
          //
          // A read that was already in flight when this receipt landed carries the snapshot from before the response, and
          // applying it would put the closed item back on screen with its form enabled. Advancing the sequence refuses those,
          // and the confirmation read below takes the authority's answer instead.
          sequence.current += 1;
          setTaskItems((current) => removeTaskItem(current, card.id));
          // The response is recorded, so the draft it was composed from is forgotten here rather than left to the next item:
          // no text of this review can be shown, or sent, against another item.
          if (reviewKey) reviewDrafts.forget(reviewKey);
          setStatus(
            declined
              ? "Decline recorded. The Task is queued to continue."
              : "Answer recorded. The Task is queued to resume."
          );
          onCountsChanged?.();
        }}
        onReview={(change) => {
          if (reviewKey) reviewDrafts.update(reviewKey, change);
        }}
        onReviewEnd={(token) => endReviewSending(token)}
        onReviewSettled={(token) => settleReviewSending(token)}
        onReviewStart={() => (reviewKey ? beginReviewSending(reviewKey) : undefined)}
        onVerify={(token) => load({ silent: true, background: true, attempt: token })}
        question={card.source === "chat" ? questionsById.get(card.id) : undefined}
        readable={shown && !ended}
        review={reviewKey ? reviewDrafts.draft(reviewKey) : EMPTY_REVIEW}
        reviewPending={reviewKey ? reviewDrafts.pending(reviewKey) : false}
      />
    );
  };

  const notesNode: ReactNode = (
    <section className="flex flex-col gap-2" aria-labelledby={notesHeadingId}>
      <h2 className="sr-only" id={notesHeadingId}>
        Agent notes
      </h2>
      <p className="text-xs text-muted-foreground">
        Notes from other agents. Reading a note won’t start a conversation or run a tool.
      </p>
      {notesShown.length === 0 ? (
        <p className="text-xs text-muted-foreground">No messages yet.</p>
      ) : (
        <ul className="flex flex-col gap-3">
          {notesShown.map((note, index) => (
            <li className="flex flex-col gap-0.5" key={`${index}-${note.createdAt ?? ""}`}>
              <p className="flex flex-wrap items-baseline gap-2">
                <strong className="text-sm font-medium">{note.from}</strong>
                {note.createdAt ? (
                  <time className="text-xs text-muted-foreground" dateTime={note.createdAt}>
                    {formatTime(note.createdAt)}
                  </time>
                ) : null}
              </p>
              <div className="whitespace-pre-wrap break-words text-sm">{note.text}</div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );

  // What the queue says when it is empty. A relay that does not list questions or items at all says that instead: "nothing to
  // answer" and "this relay does not have that feature" must not look the same.
  const empty =
    (forbiddenMessage || unavailableMessage) && !ended
      ? ""
      : questionsShown === undefined && taskItemsShown === undefined
        ? "This relay does not list questions or Task items for this workspace."
        : "Nothing is waiting for a response.";

  return (
    <section className="flex h-full min-h-0 flex-1 flex-col gap-3">
      <header className="flex items-center justify-between gap-3">
        <h1 className="text-base font-semibold tracking-tight">Inbox</h1>
        <Button
          aria-label="Refresh inbox"
          disabled={loading || pending}
          onClick={() => {
            void load();
          }}
          size="sm"
          type="button"
          variant="outline"
        >
          <RefreshCwIcon />
          <span>Refresh</span>
        </Button>
      </header>
      <p className="min-h-4 text-xs text-muted-foreground" role="status">
        {ended ? SIGN_IN_EXPIRED : status}
      </p>
      {forbiddenMessage && !ended ? (
        <div
          className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-foreground"
          data-inbox-forbidden="true"
          role="alert"
        >
          {forbiddenMessage}
        </div>
      ) : unavailableMessage && !ended ? (
        <div
          className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-foreground"
          data-worker-unavailable="true"
          role="alert"
        >
          {`Worker unavailable — ${unavailableMessage}`}
        </div>
      ) : null}
      <InboxReader
        cards={cardsShown}
        empty={empty}
        // A new link is a new request: the reader starts by selecting the row it names, so its own state (selection, scroll,
        // the disclosure) is keyed by the link rather than patched by an effect afterwards. The identity is the navigation, not
        // the key: `/?inbox=X` twice is two requests for the same row, and a URL that no longer names one is not a third.
        key={inboxTargetNav}
        notes={notesNode}
        // `inboxRead` is the panel's own statement that a read has actually answered: a link is answered by that read, not by
        // the empty state the panel starts from, and not by a read that failed.
        ready={inboxRead}
        renderItem={renderItem}
        target={inboxTarget}
      />
    </section>
  );
}
