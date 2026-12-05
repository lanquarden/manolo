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
// **Reports** stays what it was: the open reports a Task is waiting on. Agent notes are not reports, and neither is history.

import type { TaskItemKind, TaskItemStatus } from "@/features/tasks/model";
import { hasBody } from "./body-model.ts";
import { parsePreviewSummary, type PreviewSummary } from "./preview-model.ts";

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
  prompt: string;
  // The Task Inbox only ever lists open items, so the status is the list's own fact rather than a field to re-check.
  status: TaskItemStatus;
  createdAt?: string;
  // The reference to the item's mockup preview, when the Task attached one. The payload is read only when it is opened.
  preview?: PreviewSummary;
  // Optional and additive: the row says the item has a rich Markdown body, which is a read of its own (`body-model.ts`). A row
  // from a pod that predates it has none, and its prompt is the whole item.
  hasBody?: true;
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
      typeof row.prompt !== "string" ||
      row.prompt.length === 0
    ) {
      return [];
    }
    return [
      {
        id: row.id,
        taskId: row.taskId,
        kind: row.kind,
        prompt: row.prompt,
        taskTitle: typeof row.taskTitle === "string" ? row.taskTitle : "Task",
        status: "open",
        createdAt: recordedAt(row.createdAt),
        // A row without a preview, or with one this build does not recognise, simply has none: its prompt is still the
        // whole item, which is what every item written before previews existed looks like.
        preview: parsePreviewSummary(row.preview),
        // A body this pod does not announce is no body; nothing is read for the item and its prompt stays the whole item.
        ...(hasBody(row.hasBody) && { hasBody: true as const }),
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
  prompt: string;
  status: TaskItemStatus;
  createdAt?: string;
  taskId?: string;
  taskTitle?: string;
  continuationTurnId?: string;
  preview?: PreviewSummary;
  hasBody?: true;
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
      prompt: item.prompt,
      status: item.status,
      createdAt: item.createdAt,
      taskId: item.taskId,
      taskTitle: item.taskTitle,
      preview: item.preview,
      ...(item.hasBody === true && { hasBody: true as const }),
    };
    (item.kind === "report" ? reports : questions).push(card);
  }
  return { questions: orderCards(questions), reports: orderCards(reports) };
}

export const isOpen = (card: InboxCard) => card.status === "open";

// The card a list opens on its own: the oldest open one, which is the last open row of a newest-first list. There is none
// when nothing is open, and no row is then treated as the default.
export function oldestOpenKey(cards: readonly InboxCard[]): string | undefined {
  for (let index = cards.length - 1; index >= 0; index -= 1) {
    if (isOpen(cards[index])) return cards[index].key;
  }
  return undefined;
}

// A disclosure is open when the owner said so; otherwise when it is the list's default. Recording only the owner's own
// choices is what makes a re-read keep "I collapsed that one" while a new oldest card still opens itself.
export function cardExpanded(
  key: string,
  defaultOpenKey: string | undefined,
  chosen: Readonly<Record<string, boolean>>,
): boolean {
  const choice = chosen[key];
  return choice ?? key === defaultOpenKey;
}

// The expansion to record when a disclosure changes. A change that matches what the list already decided by default is the
// list moving on (the answered card closing, the next oldest opening), not the owner choosing, so nothing is recorded and
// `undefined` means "leave it alone".
export function nextExpansion(
  key: string,
  open: boolean,
  defaultOpenKey: string | undefined,
  chosen: Readonly<Record<string, boolean>>,
): Record<string, boolean> | undefined {
  const automatic = key === defaultOpenKey;
  if (open === automatic) {
    if (!(key in chosen)) return undefined;
    const rest = { ...chosen };
    delete rest[key];
    return rest;
  }
  return { ...chosen, [key]: open };
}

// Drafts and disclosure choices are keyed by card, so a re-read keeps them: only entries for rows that are no longer open
// are dropped, which is what retires the text of an item that has just been answered.
export function retainByKey<T>(current: Readonly<Record<string, T>>, keys: Iterable<string>): Record<string, T> {
  const keep = new Set(keys);
  return Object.fromEntries(Object.entries(current).filter(([key]) => keep.has(key)));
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
