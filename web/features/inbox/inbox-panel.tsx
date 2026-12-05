"use client";

// Inbox: the questions this owner's Chat turns asked, the questions and reports a Task opened, and notes from other agents.
//
// The three lists come from one read, `GET /api/inbox`, exactly as the legacy workspace reads them. Two of them are optional
// in that payload (`questions`, `taskItems` are absent when the agent has no work sessions), and the sections are hidden
// rather than shown empty when so: "nothing to answer" and "this relay does not have that feature" must not look the same.
//
// What this workspace adds is the shape of the two lists of work:
//   - **Questions** and **Reports** are separate lists of cards, newest first. A card is a native `<details>` disclosure, so
//     it is keyboard- and screen-reader-operable without script; the oldest open card in each list starts expanded, because
//     that is the one the owner can act on. Every card carries the real time it was asked or opened when the pod recorded
//     one - a row from a pod that predates the timestamp is shown without a date rather than with an invented one.
//   - the owner's own choices survive a re-read: drafts are held here, keyed by card, and so is an explicit open/closed
//     choice. Answering the oldest card closes it and opens the next oldest by itself; no focus is moved, and no other
//     draft is touched. Nothing is animated.
//
// The response routes are the ledger's and the inbox store's, and their receipts are the record:
//   - a Chat question answers with `{ id, status, continuationTurnId? }`; a continuation is a Chat turn this panel does not
//     own, so it says where it is instead of pretending to show it.
//   - a Task item answers with `{ itemId, taskId, status, taskStatus }` through the same form the Tasks detail uses.
// An uncertain failure (transport, timeout, 5xx, 404/408/409) disables the question controls until the Inbox is re-read,
// because the answer may already have been recorded and its continuation admitted. A 400 is about the body and can be
// corrected without a re-read. Nothing here replays a POST on its own, and a recorded response closes its card exactly
// once: the row leaves the list and the form stays disabled.

import { FileText, MessageCircleQuestion, RefreshCwIcon } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import {
  applyQuestionReceipt,
  buildInboxCards,
  cardExpanded,
  isOpen,
  nextExpansion,
  oldestOpenKey,
  openCardKeys,
  openCountLabel,
  parseInbox,
  removeTaskItem,
  retainByKey,
  type AgentNote,
  type InboxCard,
  type InboxData,
  type Question,
  type QuestionReceipt,
  type TaskInboxItem,
} from "@/features/inbox/model";
import { composeReview, EMPTY_REVIEW, reviewDraftKey, setGeneralNote, type ReviewDraft } from "@/features/inbox/review";
import { useReviewDrafts } from "@/features/inbox/review-drafts";
import { formatTime, type TaskItemStatus } from "@/features/tasks/model";
import { TaskItemForm } from "@/features/tasks/task-item-form";
import { bodyTargets, InboxBodyView, useInboxBody } from "@/features/inbox/inbox-body";
import { MockupPreview } from "@/features/inbox/mockup-preview";
import { ReportReview, REVIEW_DECLINE_BLOCKED } from "@/features/inbox/report-review";
import { isSignInExpired, SIGN_IN_EXPIRED, workspaceRequest } from "@/lib/workspace-api";
import { failure, requestStatus } from "@/features/tasks/failure";

const INBOX_PATH = "/api/inbox";
// The worker's input ceiling for a continuation, in UTF-16 units (`MAX_INBOX_ANSWER` in the worker).
const WORKER_INPUT_LIMIT = 4000;

export type InboxPanelProps = {
  // The shell owns tabs and detail: when it can open a Task, a Task card's title becomes a button. Without it the title is
  // plain text, so the panel is never a dead end.
  onOpenTask?: (taskId: string) => void;
  onOpenChat?: () => void;
  // A response or a re-read changed what is open, so the shell's sidebar counts re-read the pod's aggregate.
  onCountsChanged?: () => void;
};

// The state a card reports once it is no longer open. A Task item the ledger closed leaves the list instead, so only a Chat
// question ever shows one of these from the server's own status.
const CARD_STATE: Record<TaskItemStatus, string> = {
  open: "Awaiting a response",
  answered: "Answered",
  declined: "Declined",
  cancelled: "Cancelled",
  fenced: "Set aside",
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

const CARD_CLASS = "rounded-lg border border-border bg-card text-card-foreground";
// The summary keeps its own marker (`display: list-item`), so the disclosure is still visibly a disclosure; the row layout
// lives in a span inside it, because a flex summary loses the marker in Chrome and Safari.
const CARD_SUMMARY_CLASS =
  "cursor-pointer px-3 py-2 text-sm outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50";
const CARD_SUMMARY_ROW_CLASS = "flex flex-wrap items-baseline gap-x-2 gap-y-1";
const CARD_SOURCE_CLASS = "flex shrink-0 items-center gap-1 text-xs font-medium text-muted-foreground";
const LINK_CLASS =
  "w-fit rounded-sm font-medium underline-offset-4 outline-none hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/50";

function CardTime({ card }: { card: InboxCard }) {
  // A time element only for a timestamp the server really sent, and only when the browser can read it: an old pod sends
  // none, and a guessed date would be a lie about when the question was asked.
  const text = formatTime(card.createdAt);
  if (!card.createdAt || !text) return null;
  return (
    <time className="shrink-0 text-xs text-muted-foreground" dateTime={card.createdAt}>
      {text}
    </time>
  );
}

function InboxCardItem({
  card,
  question,
  expanded,
  disabled,
  draft,
  notice,
  review,
  reviewPending,
  onDraft,
  onReview,
  onReviewPending,
  onToggle,
  onNotice,
  onAnswer,
  onResponded,
  onFailed,
  onOpenTask,
  onOpenChat,
}: {
  card: InboxCard;
  // The Chat question's own row, when this card is one: the answer budget is computed from its real prompt and turn.
  question?: Question;
  expanded: boolean;
  disabled: boolean;
  // The answer a Chat question or a Task question is typed into. A Task report's text lives in the review instead.
  draft: string;
  notice: string;
  // The review of a Task report, shared with the Task detail: the general note and the numbered notes on quoted passages.
  review: ReviewDraft;
  // A POST for this item is in flight, from this card or from the Task detail. Both hold their controls shut.
  reviewPending: boolean;
  onDraft: (text: string) => void;
  onReview: (change: (current: ReviewDraft) => ReviewDraft) => void;
  onReviewPending: (sending: boolean) => void;
  onToggle: (open: boolean) => void;
  onNotice: (message: string) => void;
  // Sends a Chat answer through the question store's own receipt route.
  onAnswer: (body: { answer: string } | { decline: true }) => void;
  // A Task item's response is recorded by its own route inside the form; the panel only reacts to the receipt.
  onResponded: (declined: boolean) => void;
  onFailed: () => void;
  onOpenTask?: (taskId: string) => void;
  onOpenChat?: () => void;
}) {
  const source = card.source === "chat"
    ? { label: "Chat question", Icon: MessageCircleQuestion }
    : card.kind === "question"
      ? { label: "Task question", Icon: MessageCircleQuestion }
      : { label: "Task report", Icon: FileText };
  const { Icon } = source;
  const open = isOpen(card);
  const taskId = card.taskId;
  // A Task report is reviewed as a whole: its text, its preview and the numbered notes on quoted passages. A question keeps
  // the plain prompt and answer field it has always had.
  const report = card.source === "task" && card.kind === "report";
  const composed = composeReview(review);
  // The item's optional rich body is read lazily, only while this card is expanded: a closed card costs nothing, and a card
  // whose item has no body (or a pod that does not announce one) never asks. Its pictures and diagrams are the note targets
  // the review offers outside the body.
  const body = useInboxBody({
    taskId: taskId ?? "",
    itemId: card.id,
    hasBody: card.source === "task" && card.hasBody === true,
    enabled: expanded,
  });
  const targets = bodyTargets(body);
  const bodyView = taskId && card.hasBody ? <InboxBodyView itemId={card.id} state={body} taskId={taskId} /> : null;
  const preview = card.source === "task" && card.taskId && card.preview ? (
    <MockupPreview
      active={expanded}
      itemId={card.id}
      key={`${card.taskId}:${card.id}`}
      summary={card.preview}
      taskId={card.taskId}
    />
  ) : null;
  const meta = (
    <p className="text-xs text-muted-foreground">
      {card.source === "task" ? (
        <>
          {onOpenTask && taskId ? (
            <button className={LINK_CLASS} onClick={() => onOpenTask(taskId)} type="button">
              {card.taskTitle ?? "Task"}
            </button>
          ) : (
            <span className="font-medium">{card.taskTitle ?? "Task"}</span>
          )}
          {` · ${card.kind === "question" ? "question" : "report"}`}
        </>
      ) : (
        "Asked in Chat"
      )}
    </p>
  );
  const state = open ? null : <p className="text-xs text-muted-foreground">{CARD_STATE[card.status]}</p>;
  // The full prompt is in the body; the summary shows a preview so a collapsed list is still scannable.
  return (
    <li data-card={card.key} data-kind={card.kind} data-source={card.source}>
      <details className={CARD_CLASS} open={expanded} onToggle={(event) => onToggle(event.currentTarget.open)}>
        <summary className={CARD_SUMMARY_CLASS}>
          <span className={CARD_SUMMARY_ROW_CLASS}>
            <span className={CARD_SOURCE_CLASS}>
              <Icon aria-hidden="true" className="size-3.5 shrink-0" />
              {source.label}
            </span>
            <span className="min-w-0 flex-1 truncate">{card.prompt}</span>
            <CardTime card={card} />
          </span>
        </summary>
        <div className="flex flex-col gap-2 border-t border-border px-3 py-2">
          {report ? (
            // The preview is this region's child, so a selection made in the preview's text is measured against this item
            // and nothing else. The quoting controls are drawn by the review, outside the figure.
            <ReportReview
              disabled={disabled || reviewPending}
              draft={review}
              identity={card.taskId ? `${card.taskId}:${card.id}` : card.id}
              onDraft={onReview}
              onNotice={onNotice}
              prompt={card.prompt}
              targets={targets}
            >
              {meta}
              {state}
              {bodyView}
              {preview}
            </ReportReview>
          ) : (
            <>
              <p className="whitespace-pre-wrap break-words text-sm">{card.prompt}</p>
              {meta}
              {state}
              {bodyView}
              {preview}
            </>
          )}
          {open && question ? (
            <QuestionForm
              disabled={disabled}
              draft={draft}
              onDraft={onDraft}
              onNotice={onNotice}
              onRespond={onAnswer}
              question={question}
            />
          ) : null}
          {open && card.source === "task" ? (
            <TaskItemForm
              answerText={report ? composed.text : undefined}
              declineBlocked={report && composed.notes > 0 ? REVIEW_DECLINE_BLOCKED : undefined}
              disabled={disabled || reviewPending}
              item={{ id: card.id, kind: card.kind, prompt: card.prompt }}
              onFailed={onFailed}
              onNotice={onNotice}
              onResponded={onResponded}
              onSendingChange={onReviewPending}
              onValueChange={
                report
                  ? (text) => onReview((current) => setGeneralNote(current, text))
                  : onDraft
              }
              taskId={card.taskId ?? ""}
              value={report ? review.general : draft}
            />
          ) : null}
          {!open && card.continuationTurnId && onOpenChat ? (
            <Button onClick={onOpenChat} size="sm" type="button" variant="outline">
              Refresh and view in Chat
            </Button>
          ) : null}
          <p className="min-h-4 text-xs text-muted-foreground" role="status">
            {notice}
          </p>
        </div>
      </details>
    </li>
  );
}

export function InboxPanel({ onOpenTask, onOpenChat, onCountsChanged }: InboxPanelProps) {
  // The workspace's one record of Task review drafts. A draft is keyed by the item it belongs to, so the Task detail and
  // this card show the same notes, and a re-read, a closed card or a tab switch does not lose them.
  const reviewDrafts = useReviewDrafts();
  // The same function object for the life of the provider, so the read below can depend on it without re-reading the Inbox
  // every time a draft is typed.
  const pruneReviewDrafts = reviewDrafts.prune;
  const [notes, setNotes] = useState<AgentNote[]>([]);
  const [questions, setQuestions] = useState<Question[] | undefined>(undefined);
  const [taskItems, setTaskItems] = useState<TaskInboxItem[] | undefined>(undefined);
  const [status, setStatus] = useState("");
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState(false);
  const [verify, setVerify] = useState(false);
  const [itemNotices, setItemNotices] = useState<Record<string, string>>({});
  // Keyed by card, so a re-read keeps both: the text the owner typed and the disclosures they opened or closed themselves.
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  const sequence = useRef(0);
  // State is for rendering; the guard a handler reads is the ref, because two clicks can arrive before a re-render.
  const verifyRef = useRef(false);
  const questionsHeadingId = useId();
  const reportsHeadingId = useId();
  const notesHeadingId = useId();

  const cards = useMemo(() => buildInboxCards({ questions, taskItems }), [questions, taskItems]);
  const defaultQuestion = useMemo(() => oldestOpenKey(cards.questions), [cards]);
  const defaultReport = useMemo(() => oldestOpenKey(cards.reports), [cards]);
  const questionsById = useMemo(
    () => new Map((questions ?? []).map((question) => [question.id, question])),
    [questions]
  );

  // Applies one read. `silent` keeps a quiet re-read from overwriting the sentence that explains why it happened.
  const applyInbox = useCallback((inbox: InboxData, silent: boolean) => {
    setNotes(inbox.notes);
    setQuestions(inbox.questions);
    setTaskItems(inbox.taskItems);
    // A re-read is the truth about every row: a notice for a row that is gone is stale, and a notice for a row that is
    // still here (an uncertain response the ledger still holds open) is exactly what the owner needs to see.
    setItemNotices((current) => {
      if (inbox.taskItems === undefined) return {};
      const visible = new Set(inbox.taskItems.map((item) => item.id));
      return Object.fromEntries(Object.entries(current).filter(([id]) => visible.has(id)));
    });
    // A disclosure is kept for every card still on screen, so "I opened that answered question" survives a re-read; a draft
    // is kept only for a card that is still open, because an answered item's text has been recorded.
    const listed = buildInboxCards(inbox);
    const listedKeys = [...listed.questions, ...listed.reports].map((card) => card.key);
    const openKeys = [...openCardKeys(listed.questions), ...openCardKeys(listed.reports)];
    setDrafts((current) => retainByKey(current, openKeys));
    setExpanded((current) => retainByKey(current, listedKeys));
    // A review draft belongs to an item that is still open. The Inbox lists exactly those, so a draft whose item has closed
    // - answered, declined or cancelled here or anywhere else - is dropped rather than offered against the next item. A pod
    // that does not send the list at all says nothing about any item, so nothing is dropped on its word.
    if (inbox.taskItems !== undefined) {
      pruneReviewDrafts(new Set(inbox.taskItems.map((item) => reviewDraftKey(item.taskId, item.id))));
    }
    if (verifyRef.current) {
      verifyRef.current = false;
      setVerify(false);
      setStatus("Inbox refreshed. Check the question’s current status before retrying.");
    } else if (!silent) {
      setStatus("");
    }
    setLoading(false);
    onCountsChanged?.();
  }, [onCountsChanged, pruneReviewDrafts]);

  const applyInboxError = useCallback((error: unknown) => {
    // An ended sign-in is not something a refresh can fix, so it is named once instead of being wrapped in a retry hint.
    setStatus(isSignInExpired(error) ? SIGN_IN_EXPIRED : `${failure(error)} Use “Refresh inbox” to try again.`);
    setLoading(false);
  }, []);

  const load = useCallback(async ({ silent = false }: { silent?: boolean } = {}) => {
    const seq = ++sequence.current;
    setLoading(true);
    if (!silent) setStatus("Loading inbox…");
    try {
      const payload = await workspaceRequest<unknown>(INBOX_PATH);
      if (sequence.current !== seq) return;
      applyInbox(parseInbox(payload), silent);
    } catch (error) {
      if (sequence.current !== seq) return;
      applyInboxError(error);
    }
  }, [applyInbox, applyInboxError]);

  // The mount read, wired the same way the list effect in `TasksPanel` is: the effect starts the request, and state is
  // applied in its continuation, never synchronously in the effect body.
  useEffect(() => {
    const controller = new AbortController();
    const seq = ++sequence.current;
    workspaceRequest<unknown>(INBOX_PATH, { signal: controller.signal })
      .then((payload) => {
        if (sequence.current !== seq) return;
        applyInbox(parseInbox(payload), false);
      })
      .catch((error: unknown) => {
        if (sequence.current !== seq || controller.signal.aborted) return;
        applyInboxError(error);
      });
    return () => controller.abort();
  }, [applyInbox, applyInboxError]);

  const respondQuestion = useCallback(
    async (question: Question, body: { answer: string } | { decline: true }) => {
      if (loading || pending || verifyRef.current) return;
      const decline = "decline" in body;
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
        setQuestions((current) => applyQuestionReceipt(current, receipt));
        setStatus(decline ? "Question declined." : "Answer sent.");
        onCountsChanged?.();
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
        setPending(false);
      }
    },
    [loading, pending, onCountsChanged]
  );

  const setDraft = useCallback((key: string, text: string) => {
    setDrafts((current) => ({ ...current, [key]: text }));
  }, []);

  const toggleCard = useCallback((key: string, open: boolean, defaultOpenKey: string | undefined) => {
    // `undefined` means the change was the list's own default moving on, so the owner's choices are left untouched.
    setExpanded((current) => nextExpansion(key, open, defaultOpenKey, current) ?? current);
  }, []);

  const controlsDisabled = loading || pending || verify;

  const renderCard = (card: InboxCard, defaultOpenKey: string | undefined) => {
    const reviewKey = card.source === "task" && card.taskId ? reviewDraftKey(card.taskId, card.id) : undefined;
    return (
      <InboxCardItem
        card={card}
        disabled={controlsDisabled}
        draft={drafts[card.key] ?? ""}
        expanded={cardExpanded(card.key, defaultOpenKey, expanded)}
        key={card.key}
        notice={itemNotices[card.id] ?? ""}
        onAnswer={(body) => {
          const question = questionsById.get(card.id);
          if (question) void respondQuestion(question, body);
        }}
        onDraft={(text) => setDraft(card.key, text)}
        onFailed={() => {
          // The ledger may already hold this response: re-read so a resolved item is not offered again.
          void load({ silent: true });
        }}
        onNotice={(message) => {
          setItemNotices((current) => ({ ...current, [card.id]: message }));
        }}
        onOpenChat={onOpenChat}
        onOpenTask={onOpenTask}
        onResponded={(declined) => {
          // A Task's item leaves the list when its receipt lands, because that list is open items only. The next read
          // confirms it and nothing re-sends the response; the wording is the receipt's own.
          setTaskItems((current) => removeTaskItem(current, card.id));
          // The response is recorded, so the draft it was composed from is forgotten here rather than left to the next
          // item: no text of this review can be shown, or sent, against another item.
          if (reviewKey) reviewDrafts.forget(reviewKey);
          setStatus(
            declined
              ? "Declined. The Task is queued to continue."
              : "Answer sent. The Task is queued to resume."
          );
          onCountsChanged?.();
        }}
        onReview={(change) => {
          if (reviewKey) reviewDrafts.update(reviewKey, change);
        }}
        onReviewPending={(sending) => {
          if (reviewKey) reviewDrafts.setPending(reviewKey, sending);
        }}
        onToggle={(open) => toggleCard(card.key, open, defaultOpenKey)}
        question={card.source === "chat" ? questionsById.get(card.id) : undefined}
        review={reviewKey ? reviewDrafts.draft(reviewKey) : EMPTY_REVIEW}
        reviewPending={reviewKey ? reviewDrafts.pending(reviewKey) : false}
      />
    );
  };

  return (
    <section className="flex min-h-0 flex-1 flex-col gap-3">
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
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto">
        <p className="min-h-4 text-xs text-muted-foreground" role="status">
          {status}
        </p>
        {questions !== undefined || taskItems !== undefined ? (
          <section className="flex flex-col gap-2" aria-labelledby={questionsHeadingId}>
            <h2 className="flex items-center gap-2 text-sm font-semibold" id={questionsHeadingId}>
              <span>Questions</span>
              <span className="rounded-full bg-secondary px-2 py-0.5 text-xs font-medium text-secondary-foreground">
                {openCountLabel(cards.questions)}
              </span>
            </h2>
            <p className="text-xs text-muted-foreground">
              Answers are sent as text. They don’t change permissions. The oldest open question is expanded, and a card
              keeps what you type until you send it.
            </p>
            {cards.questions.length === 0 ? (
              <p className="text-xs text-muted-foreground">Nothing is waiting for an answer.</p>
            ) : (
              <ul className="flex flex-col gap-2" data-list="questions">
                {cards.questions.map((card) => renderCard(card, defaultQuestion))}
              </ul>
            )}
          </section>
        ) : null}
        {taskItems !== undefined ? (
          <section className="flex flex-col gap-2" aria-labelledby={reportsHeadingId}>
            <h2 className="flex items-center gap-2 text-sm font-semibold" id={reportsHeadingId}>
              <span>Reports</span>
              <span className="rounded-full bg-secondary px-2 py-0.5 text-xs font-medium text-secondary-foreground">
                {openCountLabel(cards.reports)}
              </span>
            </h2>
            <p className="text-xs text-muted-foreground">
              A Task is paused until you review its report or answer its question. Quote a passage to add a numbered note
              about it; sending no text at all declines the report.
            </p>
            {cards.reports.length === 0 ? (
              <p className="text-xs text-muted-foreground">No reports to review.</p>
            ) : (
              <ul className="flex flex-col gap-2" data-list="reports">
                {cards.reports.map((card) => renderCard(card, defaultReport))}
              </ul>
            )}
          </section>
        ) : null}
        <section className="flex flex-col gap-2" aria-labelledby={notesHeadingId}>
          <h2 className="sr-only" id={notesHeadingId}>
            Agent notes
          </h2>
          <p className="text-xs text-muted-foreground">
            Notes from other agents. Reading a note won’t start a conversation or run a tool.
          </p>
          {notes.length === 0 ? (
            <p className="text-xs text-muted-foreground">No messages yet.</p>
          ) : (
            <ul className="flex flex-col gap-3">
              {notes.map((note, index) => (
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
      </div>
    </section>
  );
}
