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
//
// The Inbox also lists what the owner has already dealt with, under the rows still waiting: a Chat question the question
// store answered or declined, and a Task item the ledger recorded an answer, a decline or a cancellation for. That second
// Task list is a read of its own (`resolvedTaskItems`), because the open list's meaning - "what is waiting" - is what the
// sidebar counts and the queue are made of; a relay that does not send it is a relay without the feature, not an empty
// group.

import type { TaskItemChoice, TaskItemDecision, TaskItemKind, TaskItemStatus } from "@/features/tasks/model";

// The same rule the relay and `@/features/tasks/model` apply to a Task ID. Restated here so this module has no runtime import
// outside itself: `node --test` runs it directly with the type stripping the image's Node provides, and a path alias is not
// something that can be resolved outside the bundler.
const TASK_ID = /^[0-9a-f]{32}$/;
const CHOICE_ID = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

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
  // The row's own state. The open list states `open` for every row in it; the resolved list carries the word the ledger
  // recorded (`answered`, `declined`, `cancelled`), and this model never invents one.
  status: TaskItemStatus;
  createdAt?: string;
  // Additive, and only on a resolved row: when the ledger recorded the response. Absent on a pod that predates the
  // projection, and absent on an open row, which has not been resolved at all.
  respondedAt?: string;
  choices?: TaskItemChoice[];
  offerRevision?: string;
  offerAuthor?: string;
  offerAudience?: string[];
  supersededBy?: string;
  decision?: TaskItemDecision;
};

export type InboxData = {
  notes: AgentNote[];
  questions?: Question[];
  taskItems?: TaskInboxItem[];
  // Absent when the pod does not list the closed items at all: a feature this relay does not have is not an empty list.
  resolvedTaskItems?: TaskInboxItem[];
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

// The five states an item row may report. `open` is the open list's own fact; the other four are what a resolved row says
// about itself, and a word that is not one of them is not this build's row.
const ITEM_STATUS = (value: unknown): TaskItemStatus | undefined =>
  value === "open" || value === "answered" || value === "declined" || value === "cancelled" || value === "fenced"
    ? value
    : undefined;

function parseChoices(raw: unknown): TaskItemChoice[] | undefined {
  if (!Array.isArray(raw) || raw.length < 2 || raw.length > 3) return undefined;
  const seen = new Set<string>();
  const choices: TaskItemChoice[] = [];
  let recommendedCount = 0;
  for (const entry of raw) {
    if (!isObject(entry) || typeof entry.id !== "string" || !CHOICE_ID.test(entry.id) || seen.has(entry.id)) {
      return undefined;
    }
    if (typeof entry.label !== "string" || entry.label.trim().length === 0) return undefined;
    seen.add(entry.id);
    const recommended = entry.recommended === true;
    if (recommended) recommendedCount += 1;
    choices.push({ id: entry.id, label: entry.label, ...(recommended && { recommended: true }) });
  }
  return recommendedCount === 1 ? choices : undefined;
}

function parseDecision(raw: unknown): TaskItemDecision | undefined {
  if (!isObject(raw)) return undefined;
  const receiptId = typeof raw.receiptId === "string" && raw.receiptId.length > 0 ? raw.receiptId : undefined;
  const actor = typeof raw.actor === "string" && raw.actor.length > 0 ? raw.actor : undefined;
  const actorKind = raw.actorKind === "human" || raw.actorKind === "agent" ? raw.actorKind : undefined;
  if (!receiptId || !actor || !actorKind) return undefined;
  const choiceId = typeof raw.choiceId === "string" && CHOICE_ID.test(raw.choiceId) ? raw.choiceId : undefined;
  if (raw.choiceId !== undefined && choiceId === undefined) return undefined;
  const offerRevision =
    typeof raw.offerRevision === "string" && SHA256_HEX.test(raw.offerRevision) ? raw.offerRevision : undefined;
  const respondedAt = recordedAt(raw.respondedAt);
  const executionId = typeof raw.executionId === "string" && TASK_ID.test(raw.executionId) ? raw.executionId : undefined;
  return {
    ...(choiceId !== undefined && { choiceId }),
    actor,
    actorKind,
    receiptId,
    ...(offerRevision !== undefined && { offerRevision }),
    ...(respondedAt !== undefined && { respondedAt }),
    ...(executionId !== undefined && { executionId }),
  };
}

function parseOfferAudience(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 16) return undefined;
  const members = raw.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);
  return members.length === raw.length ? members : undefined;
}

function taskItemRow(row: Record<string, unknown>, status: TaskItemStatus): TaskInboxItem | undefined {
  if (
    typeof row.id !== "string" ||
    !TASK_ID.test(row.id) ||
    typeof row.taskId !== "string" ||
    !TASK_ID.test(row.taskId) ||
    (row.kind !== "question" && row.kind !== "report") ||
    typeof row.title !== "string" ||
    row.title.trim().length === 0
  ) {
    return undefined;
  }
  const choices = parseChoices(row.choices);
  const offerRevision =
    typeof row.offerRevision === "string" && SHA256_HEX.test(row.offerRevision) ? row.offerRevision : undefined;
  const offerAuthor = typeof row.offerAuthor === "string" && row.offerAuthor.length > 0 ? row.offerAuthor : undefined;
  const offerAudience = parseOfferAudience(row.offerAudience);
  const supersededBy = typeof row.supersededBy === "string" && row.supersededBy.length > 0 ? row.supersededBy : undefined;
  const decision = parseDecision(row.decision);
  return {
    id: row.id,
    taskId: row.taskId,
    kind: row.kind,
    title: row.title,
    taskTitle: typeof row.taskTitle === "string" ? row.taskTitle : "Task",
    status,
    createdAt: recordedAt(row.createdAt),
    respondedAt: recordedAt(row.respondedAt),
    ...(choices && { choices }),
    ...(offerRevision && { offerRevision }),
    ...(offerAuthor && { offerAuthor }),
    ...(offerAudience && { offerAudience }),
    ...(supersededBy && { supersededBy }),
    ...(decision && { decision }),
  };
}

// The open items. The list is open items only, so a row here is `open` by being in it: a pod that sent another word for a
// row on this list would be wrong, and this build does not carry that word into the queue.
export function parseTaskItems(raw: unknown): TaskInboxItem[] {
  if (!Array.isArray(raw)) throw new Error("Unexpected inbox");
  return raw.flatMap((row): TaskInboxItem[] => {
    if (!isObject(row)) return [];
    const item = taskItemRow(row, "open");
    return item ? [item] : [];
  });
}

// The closed items, with the state the ledger recorded. A row that reports `open` is not one of these - it would be the same
// card in two lists - and a row whose status this build cannot read is dropped rather than guessed at.
export function parseResolvedTaskItems(raw: unknown): TaskInboxItem[] {
  if (!Array.isArray(raw)) throw new Error("Unexpected inbox");
  return raw.flatMap((row): TaskInboxItem[] => {
    if (!isObject(row)) return [];
    const status = ITEM_STATUS(row.status);
    if (status === undefined || status === "open") return [];
    const item = taskItemRow(row, status);
    return item ? [item] : [];
  });
}

export function parseInbox(payload: unknown): InboxData {
  if (!isObject(payload)) throw new Error("Unexpected inbox");
  return {
    notes: parseNotes(payload.messages),
    questions: payload.questions === undefined ? undefined : parseQuestions(payload.questions),
    taskItems: payload.taskItems === undefined ? undefined : parseTaskItems(payload.taskItems),
    resolvedTaskItems:
      payload.resolvedTaskItems === undefined ? undefined : parseResolvedTaskItems(payload.resolvedTaskItems),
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
  // When the ledger recorded the answer, decline or cancellation of this row. Only a resolved Task item has one; a Chat
  // question's status is the question store's, and that store records no resolution time at all - the row's ask time is
  // never promoted to this field.
  respondedAt?: string;
  taskId?: string;
  taskTitle?: string;
  continuationTurnId?: string;
  choices?: TaskItemChoice[];
  offerRevision?: string;
  offerAuthor?: string;
  offerAudience?: string[];
  supersededBy?: string;
  decision?: TaskItemDecision;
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

export function buildInboxCards(inbox: {
  questions?: Question[];
  taskItems?: TaskInboxItem[];
  resolvedTaskItems?: TaskInboxItem[];
}): InboxCards {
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
  // Open and resolved Task items are the same kind of card; which list a card lands in is its `status`, which is the only
  // thing that decides it. The resolved rows are a separate read (`resolvedTaskItems`) because the open list must keep its
  // meaning, not because they are a different shape.
  //
  // The two lists are two statements of one answer, so an item can be in both: the ledger answers it between the read that
  // listed it as open and the read that lists it as closed. The closed row is the later of the two and says what happened, so
  // it wins and the other is dropped - an item is one card, in one list, never two keys that are the same key.
  const resolved = inbox.resolvedTaskItems ?? [];
  const closed = new Set(resolved.map((item) => item.id));
  const items = [...(inbox.taskItems ?? []).filter((item) => !closed.has(item.id)), ...resolved];
  for (const item of items) {
    const card: InboxCard = {
      key: cardKey("task", item.id),
      id: item.id,
      source: "task",
      kind: item.kind,
      title: item.title,
      status: item.status,
      createdAt: item.createdAt,
      respondedAt: item.respondedAt,
      taskId: item.taskId,
      taskTitle: item.taskTitle,
      ...(item.choices && { choices: item.choices }),
      ...(item.offerRevision && { offerRevision: item.offerRevision }),
      ...(item.offerAuthor && { offerAuthor: item.offerAuthor }),
      ...(item.offerAudience && { offerAudience: item.offerAudience }),
      ...(item.supersededBy && { supersededBy: item.supersededBy }),
      ...(item.decision && { decision: item.decision }),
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

// When a resolved row was resolved: only the response time its own store recorded, which today is the Task ledger's
// `respondedAt`. A Chat question's store records that it was answered, not when - so its ask time is the one date it has,
// and it is *not* this: showing "asked" under a resolution's name is a resolved list inventing a fact. Such a row is undated
// here, and a caller that still wants to say something honest about it says "asked" in so many words (`reader.tsx`).
export function resolvedAt(card: InboxCard): string | undefined {
  return card.respondedAt;
}

// The rows the owner has already resolved, most recently resolved first: a Chat question the question store answered or
// declined, and a Task item the ledger recorded an answer, decline or cancellation for. A Task item only appears here once
// the Inbox is handed the closed items (`resolvedTaskItems`), which is a read of its own rather than this list's inference.
// A row with no recorded resolution time (a Chat question, whose store keeps the question and not the answer) has no
// resolution time to sort or print by: it sorts after the dated rows rather than borrowing its ask time for the job.
// The tie-break is the card key, descending, for the same reason it is everywhere else: two reads of one state must agree.
export function resolvedCards(cards: InboxCards): InboxCard[] {
  const time = (card: InboxCard) => {
    const value = resolvedAt(card);
    const parsed = value ? Date.parse(value) : Number.NaN;
    return Number.isFinite(parsed) ? parsed : undefined;
  };
  return [...cards.questions, ...cards.reports].filter((card) => !isOpen(card)).sort((left, right) => {
    const leftTime = time(left);
    const rightTime = time(right);
    if (leftTime !== undefined && rightTime !== undefined && leftTime !== rightTime) return rightTime - leftTime;
    if (leftTime !== undefined && rightTime === undefined) return -1;
    if (leftTime === undefined && rightTime !== undefined) return 1;
    if (left.key === right.key) return 0;
    return left.key < right.key ? 1 : -1;
  });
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

// A Task's item leaves the *open* list when the ledger records a response for it: that list is open items only, so the row is
// no longer a member and the next read confirms it. Its resolved row arrives separately (`resolvedTaskItems`), which is the
// only thing that puts it in the Resolved group: nothing here claims to know what the Task did beyond the receipt's wording.
export function removeTaskItem(items: TaskInboxItem[] | undefined, id: string): TaskInboxItem[] | undefined {
  return items?.filter((item) => item.id !== id);
}

// The count wording a list heading uses, so "3 open" and "1 open" read correctly and a list of closed rows says nothing
// about being open.
export function openCountLabel(cards: readonly InboxCard[]): string {
  const open = cards.filter(isOpen).length;
  return `${open} open`;
}
