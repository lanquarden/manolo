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
  closedCardKeys,
  isOpen,
  nextExpansion,
  oldestOpenKey,
  openCountLabel,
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
import { composeReview, EMPTY_REVIEW, reviewDraftKey, setGeneralNote, type ReviewDraft } from "@/features/inbox/review";
import { useReviewDrafts } from "@/features/inbox/review-drafts";
import { formatTime, type TaskItemStatus } from "@/features/tasks/model";
import { TaskItemForm } from "@/features/tasks/task-item-form";
import { bodyTargets, InboxBodyView, useInboxBody } from "@/features/inbox/inbox-body";
import { ReportReview, REVIEW_DECLINE_BLOCKED } from "@/features/inbox/report-review";
import { DEGRADED_INBOX_POLL_MS, type WorkspaceEventFeed } from "@/features/workspace/events";
import { useDocumentVisible } from "@/features/workspace/visibility";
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
  // The shell's one freshness feed. While it is healthy this panel re-reads because a committed change said so; while it is
  // not, the bounded fallback below runs - which is the routine Inbox read this panel never had.
  events?: WorkspaceEventFeed;
  // Whether this panel's tab is the shown one. A hidden tab keeps its state and issues no routine read.
  visible?: boolean;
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
  readable,
  draft,
  notice,
  review,
  reviewPending,
  onVerify,
  onDraft,
  onReview,
  onReviewPending,
  onToggle,
  onNotice,
  onAnswer,
  onResponded,
  onOpenTask,
  onOpenChat,
}: {
  card: InboxCard;
  // The Chat question's own row, when this card is one: the answer budget is computed from its real prompt and turn.
  question?: Question;
  expanded: boolean;
  disabled: boolean;
  // Whether this card is allowed to read at all: the panel on screen, the page visible, the session alive. Its body is the
  // third read a review found behind a hidden tab - it was gated on the disclosure alone.
  readable: boolean;
  // The answer a Chat question or a Task question is typed into. A Task report's text lives in the review instead.
  draft: string;
  notice: string;
  // The review of a Task report, shared with the Task detail: the general note and the numbered notes on quoted passages.
  review: ReviewDraft;
  // A POST for this item is in flight, from this card or from the Task detail. Both hold their controls shut.
  reviewPending: boolean;
  // The authoritative read after a response, which the form holds its lock for.
  onVerify: () => Promise<unknown> | void;
  onDraft: (text: string) => void;
  onReview: (change: (current: ReviewDraft) => ReviewDraft) => void;
  onReviewPending: (sending: boolean) => void;
  onToggle: (open: boolean) => void;
  onNotice: (message: string) => void;
  // Sends a Chat answer through the question store's own receipt route.
  onAnswer: (body: { answer: string } | { decline: true }) => void;
  // A Task item's response is recorded by its own route inside the form; the panel only reacts to the receipt.
  onResponded: (declined: boolean) => void;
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
  // A Task report is reviewed as a whole: the body that is the report, and the numbered notes on quoted passages of it. A
  // question keeps the plain text and answer field it has always had; a Chat question is its own prompt, and a Task
  // question's text is its body.
  const report = card.source === "task" && card.kind === "report";
  const composed = composeReview(review);
  // The item's body is read lazily, only while this card is expanded and this card is on screen: a closed card costs
  // nothing, and an expanded one in a tab nobody is looking at costs nothing either. A row from before bodies
  // existed answers with none, and says so in bounded words instead of drawing a blank. Its pictures and diagrams are the
  // note targets the review offers outside the body.
  const body = useInboxBody({ taskId: taskId ?? "", itemId: card.id, enabled: expanded && readable });
  const targets = bodyTargets(body);
  const bodyView = taskId ? <InboxBodyView itemId={card.id} state={body} taskId={taskId} /> : null;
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
  // The heading is the item's own short description; the body, read when the card opens, is what the owner answers or
  // reviews. A collapsed list stays scannable because every row is a title.
  return (
    <li data-card={card.key} data-kind={card.kind} data-source={card.source}>
      <details className={CARD_CLASS} open={expanded} onToggle={(event) => onToggle(event.currentTarget.open)}>
        <summary className={CARD_SUMMARY_CLASS}>
          <span className={CARD_SUMMARY_ROW_CLASS}>
            <span className={CARD_SOURCE_CLASS}>
              <Icon aria-hidden="true" className="size-3.5 shrink-0" />
              {source.label}
            </span>
            <span className="min-w-0 flex-1 truncate">{card.title}</span>
            <CardTime card={card} />
          </span>
        </summary>
        <div className="flex flex-col gap-2 border-t border-border px-3 py-2">
          {report ? (
            // The body is this region's child, so a selection made in the body's text is measured against this item and
            // nothing else. The quoting controls are drawn by the review, outside the body.
            <ReportReview
              disabled={disabled || reviewPending}
              draft={review}
              identity={card.taskId ? `${card.taskId}:${card.id}` : card.id}
              onDraft={onReview}
              onNotice={onNotice}
              targets={targets}
            >
              {meta}
              {state}
              {bodyView}
            </ReportReview>
          ) : (
            <>
              {card.source === "chat" ? (
                <p className="whitespace-pre-wrap break-words text-sm">{card.prompt}</p>
              ) : null}
              {meta}
              {state}
              {bodyView}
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
              item={{ id: card.id, kind: card.kind, title: card.title }}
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
              verify={onVerify}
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

export function InboxPanel({ onOpenTask, onOpenChat, onCountsChanged, events, visible = true }: InboxPanelProps) {
  // The workspace's one record of Task review drafts. A draft is keyed by the item it belongs to, so the Task detail and
  // this card show the same notes, and a re-read, a closed card or a tab switch does not lose them.
  const reviewDrafts = useReviewDrafts();
  // The same function object for the life of the provider, so the read below can depend on it without re-reading the Inbox
  // every time a draft is typed. `forget` retires exactly one draft, which is the only retirement a bounded listing earns.
  const pruneReviewDraft = reviewDrafts.forget;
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
  // The open-item signature of the last Inbox read. A badge is a count, so a read that changed the notes but not one open
  // question or report must not cost a counts GET: the review measured exactly that on a notes-only invalidation.
  const countsKey = useRef<string | undefined>(undefined);

  const sequence = useRef(0);
  // State is for rendering; the guard a handler reads is the ref, because two clicks can arrive before a re-render.
  const verifyRef = useRef(false);
  // ...and so is the in-flight guard: `pending` is for the form's disabled control, `pendingRef` is what actually refuses a
  // second POST of the same receipt when both clicks land in one tick.
  const pendingRef = useRef(false);
  // Whether this card list is on screen: its own tab is the shown one **and** the document is visible. A pane is not a
  // page - the owner's tab selection survives a switch away - so both are asked everywhere a read is about to happen.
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

  // What this panel may *show*. A session that is over renders as nothing read yet, with the reason in the status line: the
  // cards, the drafts and the notes belonged to a session this tab can no longer read with, and a list left standing behind
  // a refusal is the shape of the bug this clears.
  const questionsShown = ended ? undefined : questions;
  const taskItemsShown = ended ? undefined : taskItems;
  const notesShown = ended ? [] : notes;
  const cardsShown = useMemo(
    () => (ended ? buildInboxCards({ questions: undefined, taskItems: undefined }) : cards),
    [cards, ended]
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
    // is retired only when the listing says its item is no longer open - or when a receipt says so (`reviewDrafts.forget`),
    // which is a record and not an inference. A bounded listing that omits an open item says nothing about that item.
    const listed = buildInboxCards(inbox);
    const closedKeys = [...closedCardKeys(listed.questions), ...closedCardKeys(listed.reports)];
    setDrafts((current) => retainUnlessClosed(current, closedKeys));
    setExpanded((current) => retainUnlessClosed(current, closedKeys));
    // A review draft belongs to an item that is still open. The Inbox lists the open ones, so a listed status that is no
    // longer `open` means the item closed somewhere else and its notes must not be offered against the next item. A pod that
    // does not send the list at all says nothing about any item, so nothing is dropped on its word; and neither is anything
    // dropped for an item the bounded listing simply did not reach.
    if (inbox.taskItems !== undefined) {
      const closed = inbox.taskItems
        .filter((item) => item.status !== "open")
        .map((item) => reviewDraftKey(item.taskId, item.id));
      // The list is open items only, so an item it does not mention is one this read cannot speak for either way: pruning by
      // the listed keys would forget it (and its text), so what is retired here is exactly what the answer reports closed.
      for (const key of closed) pruneReviewDraft(key);
    }
    if (verifyRef.current) {
      verifyRef.current = false;
      setVerify(false);
      setStatus("Inbox refreshed. Check the question’s current status before retrying.");
    } else if (!silent) {
      setStatus("");
    }
    setLoading(false);
    // The sidebar's badges are an aggregate of open items: a read that moved nothing they count (a note, a re-read of the
    // same cards) asks for no counts GET. The signature covers both lists *and* whether the pod reports them at all, so a
    // relay that stops answering for items is still a reason to re-read the count.
    const key = [
      inbox.questions === undefined ? "-" : listed.questions.filter((card) => isOpen(card)).length,
      inbox.taskItems === undefined ? "-" : listed.reports.filter((card) => isOpen(card)).length,
    ].join(":");
    if (countsKey.current !== key) {
      countsKey.current = key;
      onCountsChanged?.();
    }
  }, [onCountsChanged, pruneReviewDraft]);

  const applyInboxError = useCallback((error: unknown) => {
    // An ended sign-in is not something a refresh can fix, so it is named once instead of being wrapped in a retry hint.
    setStatus(isSignInExpired(error) ? SIGN_IN_EXPIRED : `${failure(error)} Use “Refresh inbox” to try again.`);
    setLoading(false);
  }, []);

  const load = useCallback(async ({ silent = false, background = false }: { silent?: boolean; background?: boolean } = {}): Promise<boolean> => {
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
    // A background re-read (a stream invalidation, a fallback tick) changes no control state: the owner may be typing into a
    // draft, and a read that disabled the form every ten seconds would be worse than no read at all.
    if (!background) setLoading(true);
    if (!silent && !background) setStatus("Loading inbox…");
    try {
      const payload = await workspaceRequest<unknown>(INBOX_PATH, { signal });
      if (sequence.current !== seq || signal?.aborted || !visibleRef.current) return false;
      applyInbox(parseInbox(payload), silent || background);
      return true;
    } catch (error) {
      if (sequence.current !== seq || signal?.aborted || !visibleRef.current) return false;
      applyInboxError(error);
      // A failed read is not coverage: the coordinator must read it again on the next handshake.
      return false;
    }
  }, [applyInbox, applyInboxError, ended]);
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

  // Entry/re-entry, and the shell's foreground catch-up: a panel that was marked reads once, so it never shows a card the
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
  // spends a request - a panel that mounts behind a hidden document (the owner's tab was switched away, or the workspace
  // was reloaded in a background tab) reads nothing until it is actually on screen - and a hide aborts it like any other
  // read. Showing the document again is the coordinator's foreground catch-up, so this effect runs **once**.
  const firstRead = useRef(false);
  useEffect(() => {
    if (firstRead.current || !shown || ended) return;
    firstRead.current = true;
    const controller = new AbortController();
    const seq = ++sequence.current;
    workspaceRequest<unknown>(INBOX_PATH, { signal: controller.signal })
      .then((payload) => {
        if (sequence.current !== seq || controller.signal.aborted || !visibleRef.current) return;
        applyInbox(parseInbox(payload), false);
      })
      .catch((error: unknown) => {
        if (sequence.current !== seq || controller.signal.aborted || !visibleRef.current) return;
        applyInboxError(error);
      });
    return () => controller.abort();
  }, [applyInbox, applyInboxError, ended, shown]);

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
        // with its form enabled, until some later read closed it again - the reopen the review reproduced. Advancing the
        // sequence here makes every read already dispatched unable to apply; the confirmation read below replaces it with
        // the authority's own answer, as the newest read of all.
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

  const toggleCard = useCallback((key: string, open: boolean, defaultOpenKey: string | undefined) => {
    // `undefined` means the change was the list's own default moving on, so the owner's choices are left untouched.
    setExpanded((current) => nextExpansion(key, open, defaultOpenKey, current) ?? current);
  }, []);

  const controlsDisabled = loading || pending || verify;  // The shared per-item lock: a POST for this item is in flight, from this card or from the Task detail, and it stays set
  // through the verification read. Keyed by item id so one card's send never disables another's.
  const [posting, setPosting] = useState<Record<string, boolean>>({});
  const setItemPosting = useCallback((id: string, sending: boolean) => {
    setPosting((current) => {
      if (sending) return current[id] ? current : { ...current, [id]: true };
      if (!current[id]) return current;
      const next = { ...current };
      delete next[id];
      return next;
    });
  }, []);

  const renderCard = (card: InboxCard, defaultOpenKey: string | undefined) => {
    const reviewKey = card.source === "task" && card.taskId ? reviewDraftKey(card.taskId, card.id) : undefined;
    return (
      <InboxCardItem
        card={card}
        disabled={controlsDisabled || posting[card.id] === true}
        draft={drafts[card.key] ?? ""}
        expanded={cardExpanded(card.key, defaultOpenKey, expanded)}
        key={card.key}
        notice={itemNotices[card.id] ?? ""}
        onAnswer={(body) => {
          const question = questionsById.get(card.id);
          if (question) void respondQuestion(question, body);
        }}
        onDraft={(text) => setDraft(card.key, text)}
        onNotice={(message) => {
          setItemNotices((current) => ({ ...current, [card.id]: message }));
        }}
        onOpenChat={onOpenChat}
        onOpenTask={onOpenTask}
        onResponded={(declined) => {
          // A Task's item leaves the list when its receipt lands, because that list is open items only. The next read
          // confirms it and nothing re-sends the response; the wording is the receipt's own.
          //
          // A read that was already in flight when this receipt landed carries the snapshot from before the response, and
          // applying it would put the closed item back on screen with its form enabled - the reopen the review reproduced.
          // Advancing the sequence refuses those, and the confirmation read below takes the authority's answer instead.
          sequence.current += 1;
          setTaskItems((current) => removeTaskItem(current, card.id));
          setItemPosting(card.id, false);
          // The response is recorded, so the draft it was composed from is forgotten here rather than left to the next
          // item: no text of this review can be shown, or sent, against another item.
          if (reviewKey) reviewDrafts.forget(reviewKey);
          setStatus(
            declined
              ? "Decline recorded. The Task is queued to continue."
              : "Answer recorded. The Task is queued to resume."
          );
          onCountsChanged?.();
          // One confirmation read, not a replay: the POST is the mutation and has already been made. It is the form's own
          // `verify` (which is awaited before its lock opens), so this receipt does not dispatch a second one.
        }}
        onReview={(change) => {
          if (reviewKey) reviewDrafts.update(reviewKey, change);
        }}
        onReviewPending={(sending) => {
          if (reviewKey) reviewDrafts.setPending(reviewKey, sending);
          setItemPosting(card.id, sending);
        }}
        onToggle={(open) => toggleCard(card.key, open, defaultOpenKey)}
        onVerify={() => load({ silent: true, background: true })}
        question={card.source === "chat" ? questionsById.get(card.id) : undefined}
        readable={shown && !ended}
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
          {ended ? SIGN_IN_EXPIRED : status}
        </p>
        {questionsShown !== undefined || taskItemsShown !== undefined ? (
          <section className="flex flex-col gap-2" aria-labelledby={questionsHeadingId}>
            <h2 className="flex items-center gap-2 text-sm font-semibold" id={questionsHeadingId}>
              <span>Questions</span>
              <span className="rounded-full bg-secondary px-2 py-0.5 text-xs font-medium text-secondary-foreground">
                {openCountLabel(cardsShown.questions)}
              </span>
            </h2>
            <p className="text-xs text-muted-foreground">
              Answers are sent as text. They don’t change permissions. The oldest open question is expanded, and a card
              keeps what you type until you send it.
            </p>
            {cardsShown.questions.length === 0 ? (
              <p className="text-xs text-muted-foreground">Nothing is waiting for an answer.</p>
            ) : (
              <ul className="flex flex-col gap-2" data-list="questions">
                {cardsShown.questions.map((card) => renderCard(card, defaultQuestion))}
              </ul>
            )}
          </section>
        ) : null}
        {taskItemsShown !== undefined ? (
          <section className="flex flex-col gap-2" aria-labelledby={reportsHeadingId}>
            <h2 className="flex items-center gap-2 text-sm font-semibold" id={reportsHeadingId}>
              <span>Reports</span>
              <span className="rounded-full bg-secondary px-2 py-0.5 text-xs font-medium text-secondary-foreground">
                {openCountLabel(cardsShown.reports)}
              </span>
            </h2>
            <p className="text-xs text-muted-foreground">
              A Task is paused until you review its report or answer its question. Quote a passage to add a numbered note
              about it; sending no text at all declines the report.
            </p>
            {cardsShown.reports.length === 0 ? (
              <p className="text-xs text-muted-foreground">No reports to review.</p>
            ) : (
              <ul className="flex flex-col gap-2" data-list="reports">
                {cardsShown.reports.map((card) => renderCard(card, defaultReport))}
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
      </div>
    </section>
  );
}
