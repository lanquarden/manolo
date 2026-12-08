// The Inbox's own model: the response parsers it has always used, and the two card lists it now renders.
//
// The payload is one read, `GET /api/inbox`, and the same rows the legacy workspace reads. Two of its lists are optional
// (`questions`, `taskItems` are absent when the agent has no work sessions), which is why the sections are hidden rather
// than shown empty when so: "nothing to answer" and "this relay does not have that feature" must not look the same.
//
// One list is new in the Next workspace: **Questions** mixes the questions this owner's Chat turns asked with the questions
// a Task asked, because they are the same thing to the person answering them. That mix is what needs a real timestamp on a
// Chat question - the Task ledger has always recorded one, the question store did not project it until now - so ordering is
// by `createdAt` where there is one. A row from a pod that predates the column has no date at all: it is never given a
// guessed one, it sorts after the dated rows, and the tie-break is the row's own key so two reads of the same state always
// produce the same order.
//
// A Task item carries a **title** and a body. The title is the row's heading - short, low friction, there to say what the
// item is about - and the body is the authored plain text or Markdown the owner comments on. The body is never part of this
// payload: it is a read of its own, made when the item is opened (`body-model.ts`, `inbox-body.tsx`).
//
// **Reports** stays what it was: the open reports a Task is waiting on. Agent notes are not reports, and neither is history.

import type { TaskItemKind, TaskItemStatus } from "@/features/tasks/model";

// The same rule the relay and `@/features/tasks/model` apply to a Task ID. Restated here so this module has no runtime import
// outside itself: `node --test` runs it directly with the type stripping the image's Node provides, and a path alias is not
// something that can be resolved outside the bundler.
const TASK_ID = /^[0-9a-f]{32}$/;

export type AgentNote = { from: string; text: string; createdAt?: string };

export type QuestionStatus = "open" | "answered" | "declined";

export type Question = {
  id: string;
  parentTurnId: string;
  prompt: string;
  status: QuestionStatus;
  continuationTurnId?: string;
  // Additive: the pod records when a question was asked. Absent on a pod that predates the projection.
  createdAt?: string;
};

export type QuestionReceipt = {
  id: string;
  status: QuestionStatus;
  continuationTurnId?: string;
};

export type TaskInboxItem = {
  id: string;
  taskId: string;
  taskTitle: string;
  kind: TaskItemKind;
  // The row's heading, and the whole item when its body cannot be read: short, authored by the Task, and never Markdown.
  title: string;
  // The Task Inbox only ever lists open items, so the status is the list's own fact rather than a field to re-check.
  status: TaskItemStatus;
  createdAt?: string;
};

export type InboxData = {
  notes: AgentNote[];
  questions?: Question[];
  taskItems?: TaskInboxItem[];
};

const SELECT_SAFE_ID = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value !== "." && value !== "..";

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// A timestamp is only kept when it is a string the browser can read. Anything else is treated as "not recorded", which is
// what an old pod sends, and never as an epoch the panel could print as a date.
const recordedAt = (value: unknown): string | undefined =>
  typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : undefined;

export function parseNotes(raw: unknown): AgentNote[] {
  if (!Array.isArray(raw)) throw new Error("Unexpected inbox");
  return raw.flatMap((note): AgentNote[] =>
    isObject(note) && typeof note.from === "string" && typeof note.text === "string"
      ? [
          {
            from: note.from,
            text: note.text,
            createdAt: recordedAt(note.createdAt),
          },
        ]
      : []
  );
}

export function parseQuestions(raw: unknown): Question[] {
  if (!Array.isArray(raw)) throw new Error("Unexpected inbox");
  return raw.flatMap((row): Question[] => {
    if (!isObject(row)) return [];
    const status =
      row.status === "open" || row.status === "answered" || row.status === "declined"
        ? row.status
        : undefined;
    if (
      !SELECT_SAFE_ID(row.id) ||
      !SELECT_SAFE_ID(row.parentTurnId) ||
      typeof row.prompt !== "string" ||
      !status ||
      (row.continuationTurnId !== undefined && !SELECT_SAFE_ID(row.continuationTurnId))
    ) {
      return [];
    }
    return [
      {
        id: row.id,
        parentTurnId: row.parentTurnId,
        prompt: row.prompt,
        status,
        continuationTurnId: SELECT_SAFE_ID(row.continuationTurnId)
          ? row.continuationTurnId
          : undefined,
        createdAt: recordedAt(row.createdAt),
      },
    ];
  });
}

export function parseTaskItems(raw: unknown): TaskInboxItem[] {
  if (!Array.isArray(raw)) throw new Error("Unexpected inbox");
  return raw.flatMap((row): TaskInboxItem[] => {
    if (!isObject(row)) return [];
    if (
      typeof row.id !== "string" ||
      !TASK_ID.test(row.id) ||
      typeof row.taskId !== "string" ||
      !TASK_ID.test(row.taskId) ||
      (row.kind !== "question" && row.kind !== "report") ||
      typeof row.title !== "string" ||
      row.title.trim().length === 0
    ) {
      return [];
    }
    return [
      {
        id: row.id,
        taskId: row.taskId,
        kind: row.kind,
        title: row.title,
        taskTitle: typeof row.taskTitle === "string" ? row.taskTitle : "Task",
        status: "open",
        createdAt: recordedAt(row.createdAt),
      },
    ];
  });
}

export function parseInbox(payload: unknown): InboxData {
  if (!isObject(payload)) throw new Error("Unexpected inbox");
  return {
    notes: parseNotes(payload.messages),
    questions: payload.questions === undefined ? undefined : parseQuestions(payload.questions),
    taskItems: payload.taskItems === undefined ? undefined : parseTaskItems(payload.taskItems),
  };
}

export type InboxCardSource = "chat" | "task";

// One row of one of the two card lists. `key` is the identity used for React, drafts and disclosure state: it survives a
// re-read, a re-sort and a receipt, and it cannot collide between the two stores that mint the IDs.
export type InboxCard = {
  key: string;
  id: string;
  source: InboxCardSource;
  kind: TaskItemKind;
  // The row's heading: a Task item's title, or the prompt a Chat question asked.
  title: string;
  // A Chat question's prompt, which is also its whole text and the budget its answer is measured against. A Task item has
  // no prompt: its body is the content, and it is read when the card is opened.
  prompt?: string;
  status: TaskItemStatus;
  createdAt?: string;
  taskId?: string;
  taskTitle?: string;
  continuationTurnId?: string;
};

export type InboxCards = { questions: InboxCard[]; reports: InboxCard[] };

export const cardKey = (source: InboxCardSource, id: string) => `${source}:${id}`;

export function cardTime(card: InboxCard): number | undefined {
  if (!card.createdAt) return undefined;
  const time = Date.parse(card.createdAt);
  return Number.isFinite(time) ? time : undefined;
}

// Newest first, with the rows that carry no timestamp after the ones that do. The tie-break is the card key in descending
// order: arbitrary but fixed, so a re-read cannot reorder two rows that share a timestamp.
export function orderCards(cards: readonly InboxCard[]): InboxCard[] {
  return [...cards].sort((left, right) => {
    const leftTime = cardTime(left);
    const rightTime = cardTime(right);
    if (leftTime !== undefined && rightTime !== undefined && leftTime !== rightTime) return rightTime - leftTime;
    if (leftTime !== undefined && rightTime === undefined) return -1;
    if (leftTime === undefined && rightTime !== undefined) return 1;
    if (left.key === right.key) return 0;
    return left.key < right.key ? 1 : -1;
  });
}

export function buildInboxCards(inbox: { questions?: Question[]; taskItems?: TaskInboxItem[] }): InboxCards {
  const questions: InboxCard[] = (inbox.questions ?? []).map((question) => ({
    key: cardKey("chat", question.id),
    id: question.id,
    source: "chat",
    kind: "question",
    title: question.prompt,
    prompt: question.prompt,
    status: question.status,
    createdAt: question.createdAt,
    continuationTurnId: question.continuationTurnId,
  }));
  const reports: InboxCard[] = [];
  for (const item of inbox.taskItems ?? []) {
    const card: InboxCard = {
      key: cardKey("task", item.id),
      id: item.id,
      source: "task",
      kind: item.kind,
      title: item.title,
      status: item.status,
      createdAt: item.createdAt,
      taskId: item.taskId,
      taskTitle: item.taskTitle,
    };
    (item.kind === "report" ? reports : questions).push(card);
  }
  return { questions: orderCards(questions), reports: orderCards(reports) };
}

export const isOpen = (card: InboxCard) => card.status === "open";

// The queue: one list of everything waiting, oldest first. Waiting time is the reason to act, so the row that has waited longest
// is at the top; kind is a chip on the row, not a section, because a person answers questions and reviews reports the same way.
// A row the owner already resolved is not in this list - it is the collapsed group below it (`resolvedCards`) - and a row with
// no timestamp (a pod that predates the column) sorts after the dated ones rather than being given a guessed date. The key
// breaks ties, so two reads of the same state always produce the same order.
export function orderQueue(cards: InboxCards): InboxCard[] {
  return [...cards.questions, ...cards.reports].filter(isOpen).sort((left, right) => {
    const leftTime = cardTime(left);
    const rightTime = cardTime(right);
    if (leftTime !== undefined && rightTime !== undefined && leftTime !== rightTime) return leftTime - rightTime;
    if (leftTime !== undefined && rightTime === undefined) return -1;
    if (leftTime === undefined && rightTime !== undefined) return 1;
    if (left.key === right.key) return 0;
    return left.key < right.key ? -1 : 1;
  });
}

// The rows the owner has already resolved, newest first: a Chat question the question store answered or declined. A Task item's
// own history is the ledger's, not this list's - the relay hands the Inbox the open items only - so the Resolved group says
// nothing about a Task item it was never given.
export function resolvedCards(cards: InboxCards): InboxCard[] {
  return orderCards([...cards.questions, ...cards.reports].filter((card) => !isOpen(card)));
}

// The row the queue selects when nothing else is selected: the first unanswered one, which is the one that has waited longest.
export function defaultQueueKey(cards: InboxCards): string | undefined {
  return orderQueue(cards).find(isOpen)?.key;
}

// How long a row has waited, in the smallest unit worth printing. An undated row says nothing rather than guessing.
export function ageLabel(createdAt: string | undefined, now = Date.now()): string {
  if (!createdAt) return "";
  const time = Date.parse(createdAt);
  if (!Number.isFinite(time)) return "";
  const seconds = Math.max(0, Math.round((now - time) / 1000));
  if (seconds < 60) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days}d`;
  return `${Math.round(days / 30)}mo`;
}

// Drafts and disclosure choices are keyed by card, so a re-read keeps them: only entries for rows the server now reports as
// closed are dropped, which is what retires the text of an item that has just been answered somewhere else.
//
// Omission is deliberately **not** evidence. The list a relay returns is bounded (`/api/inbox` clips its item list), so an
// open item can be missing from a perfectly authoritative answer; keeping its draft costs a few characters of memory and
// costs the owner nothing, while dropping it costs the text of a review they were still writing. Only a listed status that
// is no longer `open` closes an entry, plus the keys the caller names (a receipt, which says so itself).
export function retainUnlessClosed<T>(
  current: Readonly<Record<string, T>>,
  closed: Iterable<string>,
): Record<string, T> {
  const drop = new Set(closed);
  const kept = Object.entries(current).filter(([key]) => !drop.has(key));
  if (kept.length === Object.keys(current).length) return current as Record<string, T>;
  return Object.fromEntries(kept);
}

// The cards a listing reports as no longer open: the only fenced rows a re-read may retire.
export function closedCardKeys(cards: readonly InboxCard[]): string[] {
  return cards.filter(card => !isOpen(card)).map(card => card.key);
}

export function openCardKeys(cards: readonly InboxCard[]): string[] {
  return cards.filter(isOpen).map((card) => card.key);
}

// The receipt is the ledger's record of an answer: the question it closed says so from then on, and nothing re-reads a
// status out of the receipt that the receipt did not state.
export function applyQuestionReceipt(questions: Question[] | undefined, receipt: QuestionReceipt): Question[] | undefined {
  return questions?.map((question) =>
    question.id === receipt.id
      ? { ...question, status: receipt.status, continuationTurnId: receipt.continuationTurnId }
      : question,
  );
}

// A Task's item leaves the list when the ledger records a response for it: the list is open items only, so the row is no
// longer a member. The next read confirms it; nothing is claimed about the Task beyond the receipt's own wording.
export function removeTaskItem(items: TaskInboxItem[] | undefined, id: string): TaskInboxItem[] | undefined {
  return items?.filter((item) => item.id !== id);
}

// The count wording a list heading uses, so "3 open" and "1 open" read correctly and a list of closed rows says nothing
// about being open.
export function openCountLabel(cards: readonly InboxCard[]): string {
  const open = cards.filter(isOpen).length;
  return `${open} open`;
}
