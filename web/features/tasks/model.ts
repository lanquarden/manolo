// Domain types and validators for the Tasks projections the relay already serves.
//
// Fields come from the Task list, detail, expanded transcript and response routes.
// The relay validates and bounds its own payload (`src/relay.mjs`), so these parsers are the second line: a row that does
// not survive them is dropped rather than rendered, and a payload that is not the documented shape at all is an error the
// panel can show. That is the same posture the legacy workspace takes (`taskSummary` throws on an unexpected row), except
// that one bad row does not take the rest of the list down with it.

import type { ContextWindow, Live, TokenUsage, Tool, ToolDiagnostic, TurnUsageStep } from "@/features/chat/api";

export const TASK_ID = /^[0-9a-f]{32}$/;

export const TASK_STATUSES = ["queued", "running", "waiting", "done", "failed", "cancelled"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const TASK_STATUS_LABEL: Record<TaskStatus, string> = {
  queued: "Queued",
  running: "Running",
  waiting: "Waiting for input",
  done: "Done",
  failed: "Failed",
  cancelled: "Cancelled",
};

export const TASK_TERMINAL: ReadonlySet<TaskStatus> = new Set(["done", "failed", "cancelled"]);

export type TaskBlueprint = { id: string; revision?: string };
export type TaskProfile = { id: string; model: string; thinkingLevel?: string };

// The row-level inbox summary a list carries, and the full item a detail carries. Both name the item by its title: the body
// is a read of its own, made only while the item is on screen (`features/inbox/inbox-body.tsx`).
export type TaskInboxSummary = { id: string; kind: string; title: string; status: string };

export type TaskSummary = {
  id: string;
  title: string;
  status: TaskStatus;
  scheduled: boolean;
  notBefore?: string;
  createdAt?: string;
  updatedAt?: string;
  blueprint?: TaskBlueprint;
  profile?: TaskProfile;
  originTurnId?: string;
  outcome?: string;
  failure?: string;
  // The newest progress note, as a list row carries it. A detail replaces this field with the full note array.
  progress?: string;
  blocked?: string;
  inboxItem?: TaskInboxSummary;
  abortPending?: boolean;
  stopConfirmedAt?: string;
};

export type TaskItemStatus = "open" | "answered" | "declined" | "cancelled" | "fenced";
export type TaskItemKind = "question" | "report";

export type TaskItem = {
  id: string;
  taskId?: string;
  kind: TaskItemKind;
  // The item's short heading, and the whole item when its body cannot be read. The body itself is never part of this
  // projection: it is a read of its own, made when the item is opened.
  title: string;
  status: TaskItemStatus;
  response?: string;
  respondedAt?: string;
  // When the ledger's own admission stamped this answer as delivered to the running child. It is the only field that proves
  // a resume actually happened: a claim is not a delivery, and the detail says so until this is present.
  deliveredAt?: string;
  createdAt?: string;
};

export type ProgressNote = { note: string; at: string };

export type TaskDetail = Omit<TaskSummary, "progress"> & {
  input: string;
  items: TaskItem[];
  activeItem?: TaskItem;
  progress: ProgressNote[];
  live?: Live;
};

export type TranscriptEntry = { role: "user" | "assistant"; text: string };

export type TaskList = {
  active: TaskSummary[];
  history: TaskSummary[];
  cursor?: string;
  blueprints: string[];
};

// The receipt `POST /api/tasks/{id}/inbox/{item}/respond` returns: the ledger's own record of what the response did.
export type TaskRespondReceipt = {
  itemId: string;
  taskId: string;
  status: "answered" | "declined";
  taskStatus?: string;
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const nonEmptyText = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

const historicalText = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

export function parseTask(raw: unknown): TaskSummary | undefined {
  if (!isObject(raw)) return undefined;
  const id = typeof raw.id === "string" && TASK_ID.test(raw.id) ? raw.id : undefined;
  const status =
    typeof raw.status === "string" && (TASK_STATUSES as readonly string[]).includes(raw.status)
      ? (raw.status as TaskStatus)
      : undefined;
  if (!id || !status) return undefined;
  const blueprint =
    isObject(raw.blueprint) && typeof raw.blueprint.id === "string"
      ? { id: raw.blueprint.id, revision: nonEmptyText(raw.blueprint.revision) }
      : undefined;
  const profile =
    isObject(raw.profile) && typeof raw.profile.id === "string" && typeof raw.profile.model === "string"
      ? {
          id: raw.profile.id,
          model: raw.profile.model,
          thinkingLevel: nonEmptyText(raw.profile.thinkingLevel),
        }
      : undefined;
  const inboxItem =
    isObject(raw.inboxItem) && typeof raw.inboxItem.id === "string" && TASK_ID.test(raw.inboxItem.id)
      ? {
          id: raw.inboxItem.id,
          kind: typeof raw.inboxItem.kind === "string" ? raw.inboxItem.kind : "",
          title: typeof raw.inboxItem.title === "string" ? raw.inboxItem.title : "",
          status: typeof raw.inboxItem.status === "string" ? raw.inboxItem.status : "",
        }
      : undefined;
  return {
    id,
    title: nonEmptyText(raw.title)?.trim() ? (raw.title as string) : "Untitled task",
    status,
    scheduled: raw.scheduled === true,
    notBefore: historicalText(raw.notBefore),
    createdAt: historicalText(raw.createdAt),
    updatedAt: historicalText(raw.updatedAt),
    blueprint,
    profile,
    originTurnId: historicalText(raw.originTurnId),
    outcome: historicalText(raw.outcome),
    failure: historicalText(raw.failure),
    progress: historicalText(raw.progress),
    blocked: nonEmptyText(raw.blocked),
    inboxItem,
    abortPending: raw.abortPending === true,
    stopConfirmedAt: historicalText(raw.stopConfirmedAt),
  };
}

export function parseTaskItem(raw: unknown): TaskItem | undefined {
  if (!isObject(raw)) return undefined;
  const id = typeof raw.id === "string" && TASK_ID.test(raw.id) ? raw.id : undefined;
  const kind =
    raw.kind === "question" || raw.kind === "report" ? raw.kind : undefined;
  const status =
    raw.status === "open" ||
    raw.status === "answered" ||
    raw.status === "declined" ||
    raw.status === "cancelled" ||
    raw.status === "fenced"
      ? raw.status
      : undefined;
  if (!id || !kind || !status || typeof raw.title !== "string" || raw.title.trim().length === 0) return undefined;
  return {
    id,
    taskId:
      typeof raw.taskId === "string" && TASK_ID.test(raw.taskId) ? raw.taskId : undefined,
    kind,
    title: raw.title,
    status,
    response: historicalText(raw.response),
    respondedAt: historicalText(raw.respondedAt),
    deliveredAt: historicalText(raw.deliveredAt),
    createdAt: historicalText(raw.createdAt),
  };
}

export function parseTaskList(payload: unknown): TaskList {
  if (!isObject(payload) || !Array.isArray(payload.active) || !Array.isArray(payload.history)) {
    throw new Error("Unexpected task list");
  }
  const blueprints = Array.isArray(payload.blueprints)
    ? payload.blueprints.filter((name): name is string => typeof name === "string")
    : [];
  return {
    active: payload.active.map(parseTask).filter((task): task is TaskSummary => task !== undefined),
    history: payload.history
      .map(parseTask)
      .filter((task): task is TaskSummary => task !== undefined),
    cursor:
      typeof payload.historyCursor === "string" && /^[0-9]{1,16}$/.test(payload.historyCursor)
        ? payload.historyCursor
        : undefined,
    blueprints,
  };
}

export function parseTaskDetail(payload: unknown): { task: TaskDetail; transcript: TranscriptEntry[] } {
  if (!isObject(payload)) throw new Error("Unexpected task detail");
  const base = parseTask(payload.task);
  if (!base) throw new Error("Unexpected task detail");
  const items = Array.isArray((payload.task as Record<string, unknown>).items)
    ? ((payload.task as Record<string, unknown>).items as unknown[])
        .map(parseTaskItem)
        .filter((item): item is TaskItem => item !== undefined)
    : [];
  const activeItem = parseTaskItem((payload.task as Record<string, unknown>).activeItem);
  const progress = Array.isArray((payload.task as Record<string, unknown>).progress)
    ? ((payload.task as Record<string, unknown>).progress as unknown[]).flatMap((note) =>
        isObject(note) && typeof note.note === "string" && typeof note.at === "string"
          ? [{ note: note.note, at: note.at }]
          : []
      )
    : [];
  const transcript = Array.isArray(payload.transcript)
    ? payload.transcript.flatMap((entry): TranscriptEntry[] =>
        isObject(entry) &&
        (entry.role === "user" || entry.role === "assistant") &&
        typeof entry.text === "string"
          ? [{ role: entry.role, text: entry.text }]
          : []
      )
    : [];
  const live = base.status === "running" ? parseTaskLive(payload.live) : undefined;
  // The list's newest-note string is replaced by the full note array; `taskMetaLines` reads either shape safely.
  return {
    task: {
      ...base,
      input: typeof (payload.task as Record<string, unknown>).input === "string"
        ? ((payload.task as Record<string, unknown>).input as string)
        : "",
      items,
      activeItem,
      progress,
      ...(live && { live }),
    },
    transcript,
  };
}

type TaskExecutionImage = { mimeType: string; entryId: number; index: number };

export type TaskExecutionTool = {
  name: string;
  status: "ok" | "error" | "pending";
  args?: string;
  output?: string;
  diff?: string;
  durationMs?: number;
  diagnostics: ToolDiagnostic[];
  images: TaskExecutionImage[];
};

type TaskExecutionEntry = {
  entryId?: number;
  role: TranscriptEntry["role"] | "event";
  text: string;
  tools: TaskExecutionTool[];
  step?: TurnUsageStep;
};

type TaskExecution = {
  entries: TaskExecutionEntry[];
  truncated: boolean;
  usage?: TokenUsage;
  context?: ContextWindow;
  model?: string;
  thinkingLevel?: string;
};

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function parseTaskLive(raw: unknown): Live | undefined {
  if (!isObject(raw) || !Array.isArray(raw.tools)) return undefined;
  const tools = raw.tools.flatMap((slot): Tool[] => {
    if (!isObject(slot) || typeof slot.name !== "string" ||
        typeof slot.status !== "string" || !["pending", "running", "sleeping", "waiting", "done", "ok", "error"].includes(slot.status)) return [];
    return [{
      name: slot.name,
      status: slot.status,
      args: typeof slot.args === "string" ? slot.args : undefined,
      output: typeof slot.output === "string" ? slot.output : undefined,
      diff: typeof slot.diff === "string" ? slot.diff : undefined,
      durationMs: isCount(slot.durationMs) ? slot.durationMs : undefined,
      startedAt: isCount(slot.startedAt) && slot.startedAt > 0 ? slot.startedAt : undefined,
      droppedLines: isCount(slot.droppedLines) ? slot.droppedLines : undefined,
      droppedBytes: isCount(slot.droppedBytes) ? slot.droppedBytes : undefined,
      diagnostics: parseToolDiagnostics(slot.diagnostics),
    }];
  });
  return tools.length > 0 ? {
    tools,
    turns: isCount(raw.turns) ? raw.turns : undefined,
    attempt: isCount(raw.attempt) ? raw.attempt : undefined,
  } : undefined;
}

function parseUsage(raw: unknown): TokenUsage | undefined {
  if (!isObject(raw)) return undefined;
  const { input, output, cacheRead, cacheWrite } = raw;
  if (isCount(input) && isCount(output) && isCount(cacheRead) && isCount(cacheWrite)) {
    return { input, output, cacheRead, cacheWrite };
  }
}

function parseStep(raw: unknown): TurnUsageStep | undefined {
  if (!isObject(raw)) return undefined;
  const model = nonEmptyText(raw.model);
  if (!model) return undefined;
  return {
    model,
    usage: parseUsage(raw.usage),
    status: raw.status === "error" || raw.status === "aborted" ? raw.status : undefined,
  };
}

function parseTaskExecutionImage(raw: unknown): TaskExecutionImage[] {
  if (!isObject(raw)) return [];
  const { mimeType, entryId, index } = raw;
  return typeof mimeType === "string" && /^image\/(?:png|jpeg|gif|webp)$/.test(mimeType) &&
    isCount(entryId) && entryId > 0 && isCount(index) && index <= 999_999
    ? [{ mimeType, entryId, index }]
    : [];
}

// The response supplies references, never the URLs or bytes. The browser sends the owner's cookie to this relay route.
export function taskExecutionImagePath(taskId: string, image: TaskExecutionImage): string | undefined {
  if (!TASK_ID.test(taskId) || parseTaskExecutionImage(image).length === 0) return undefined;
  return `/api/tasks/${taskId}?image=${image.entryId}.${image.index}`;
}

function parseToolDiagnostics(raw: unknown): ToolDiagnostic[] {
  return Array.isArray(raw) ? raw.flatMap((note): ToolDiagnostic[] => {
    if (!isObject(note) || typeof note.message !== "string" || !note.message) return [];
    const severity = note.severity === "error" || note.severity === "warn" ? note.severity : "info";
    return [{ severity, message: note.message }];
  }) : [];
}

function parseExecutionTool(raw: unknown): TaskExecutionTool[] {
  if (!isObject(raw)) return [];
  const name = nonEmptyText(raw.name);
  if (!name) return [];
  const status = raw.status === "ok" || raw.status === "error" ? raw.status : "pending";
  const diagnostics = parseToolDiagnostics(raw.diagnostics);
  return [{
    name, status, diagnostics,
    args: nonEmptyText(raw.args),
    output: nonEmptyText(raw.output),
    diff: nonEmptyText(raw.diff),
    durationMs: typeof raw.durationMs === "number" && Number.isFinite(raw.durationMs) ? raw.durationMs : undefined,
    images: Array.isArray(raw.images) ? raw.images.flatMap(parseTaskExecutionImage) : [],
  }];
}

// The relay has already bounded strings and list sizes. Preserve its order, including tool-only assistant rows and events.
export function parseTaskExecution(payload: unknown): TaskExecution {
  if (!isObject(payload) || !Array.isArray(payload.entries)) throw new Error("Unexpected task transcript");
  const entries = payload.entries.flatMap((entry): TaskExecutionEntry[] => {
    if (!isObject(entry) || typeof entry.text !== "string") return [];
    const { role, text } = entry;
    const identity = isCount(entry.entryId) && entry.entryId > 0 ? { entryId: entry.entryId } : {};
    if (role === "user" || role === "event") return [{ ...identity, role, text, tools: [] }];
    if (role !== "assistant") return [];
    const tools = Array.isArray(entry.tools) ? entry.tools.flatMap(parseExecutionTool) : [];
    const step = parseStep(entry.step);
    return text || tools.length || step ? [{ ...identity, role, text, tools, step }] : [];
  });
  const context = isObject(payload.context) && isCount(payload.context.tokens) ? {
    tokens: payload.context.tokens,
    window: isCount(payload.context.window) ? payload.context.window : undefined,
    compacting: payload.context.compacting === true,
  } : undefined;
  return {
    entries, context,
    truncated: payload.truncated === true,
    usage: parseUsage(payload.usage),
    model: nonEmptyText(payload.model),
    thinkingLevel: nonEmptyText(payload.thinkingLevel),
  };
}

export type TaskExecutionResult =
  | { status: "ready"; transcript: TaskExecution }
  | { status: "error"; error: unknown };

export async function readTaskExecution(
  taskId: string,
  signal: AbortSignal,
  request: (path: string, options: { signal: AbortSignal }) => Promise<unknown>,
  settle: (result: TaskExecutionResult) => void,
): Promise<void> {
  if (signal.aborted) return;
  let result: TaskExecutionResult;
  try {
    if (!TASK_ID.test(taskId)) throw new Error("Invalid task ID");
    const payload = await request(`/api/tasks/${taskId}?details=1`, { signal });
    if (signal.aborted) return;
    result = { status: "ready", transcript: parseTaskExecution(payload) };
  } catch (error) {
    result = { status: "error", error };
  }
  // Fetch may have finished reading when the view closed. Suppress stale success and failure alike.
  if (!signal.aborted) settle(result);
}

// The legacy groups: a scheduled Task is a queued row whose not-before is still ahead, not a second state.
export type TaskGroup = "scheduled" | "queued" | "running" | "waiting";

export function taskGroup(task: TaskSummary): TaskGroup | undefined {
  if (task.status === "queued") return task.scheduled ? "scheduled" : "queued";
  if (task.status === "running" || task.status === "waiting") return task.status;
  return undefined;
}

export function blueprintLabel(task: { blueprint?: TaskBlueprint }): string {
  return task.blueprint?.id ?? "No blueprint";
}

export function profileLabel(profile: TaskProfile): string {
  return `${profile.model}${profile.thinkingLevel ? ` · ${profile.thinkingLevel}` : ""}`;
}

export function formatTime(value: string | undefined): string {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleString();
}

// The metadata a compact History row shows after its status word: which Blueprint, and the date it last changed. The state
// is on the row's own cue, so it is not repeated here; absent fields are skipped rather than rendered as placeholders. The
// date is the ledger's own ISO timestamp, so this does not depend on the browser's locale.
export function taskSummaryMeta(task: TaskSummary): string {
  const changed = task.updatedAt ?? task.createdAt;
  return [blueprintLabel(task), changed ? changed.slice(0, 10) : ""]
    .filter((part) => part.length > 0)
    .join(" · ");
}

// Whether two list reads describe the same Task row. A background poll rebuilds every row object, so a row may skip
// rendering - and so keep its open disclosure and its focus - only when nothing it displays has changed.
export function sameTaskRow(left: TaskSummary, right: TaskSummary): boolean {
  return left.id === right.id && left.title === right.title && left.status === right.status &&
    left.scheduled === right.scheduled && left.notBefore === right.notBefore &&
    left.createdAt === right.createdAt && left.updatedAt === right.updatedAt &&
    left.blueprint?.id === right.blueprint?.id && left.blueprint?.revision === right.blueprint?.revision &&
    left.profile?.id === right.profile?.id && left.profile?.model === right.profile?.model &&
    left.profile?.thinkingLevel === right.profile?.thinkingLevel &&
    left.outcome === right.outcome && left.failure === right.failure && left.progress === right.progress &&
    left.blocked === right.blocked && left.abortPending === right.abortPending &&
    left.stopConfirmedAt === right.stopConfirmedAt &&
    left.inboxItem?.id === right.inboxItem?.id && left.inboxItem?.kind === right.inboxItem?.kind &&
    left.inboxItem?.title === right.inboxItem?.title && left.inboxItem?.status === right.inboxItem?.status;
}

// The meta lines a Task row and its detail share. `Latest:` is only for a list row: a detail's `progress` is the full note
// array and gets its own list, which is why this reads the field as a string and nothing else.
export type TaskMetaTask = Omit<TaskSummary, "progress"> & {
  progress?: string | ProgressNote[];
};

export function taskMetaLines(task: TaskMetaTask): string[] {
  const lines = [`Status: ${TASK_STATUS_LABEL[task.status] ?? "Unknown"}`];
  lines.push(`Blueprint: ${blueprintLabel(task)}`);
  if (task.profile) lines.push(`Profile: ${task.profile.id} · ${profileLabel(task.profile)}`);
  if (task.scheduled && task.notBefore) lines.push(`Scheduled for ${formatTime(task.notBefore)}`);
  if (task.blocked) lines.push(`Blocked: ${task.blocked}`);
  if (typeof task.progress === "string" && task.progress) lines.push(`Latest: ${task.progress}`);
  if (task.status === "waiting" && task.inboxItem?.status === "open") {
    lines.push(task.inboxItem.kind === "question" ? "Waiting for your answer" : "Waiting for your review");
  }
  if (task.status === "cancelled") {
    lines.push(
      task.abortPending
        ? "Worker stop not confirmed yet"
        : task.stopConfirmedAt
          ? `Worker stopped ${formatTime(task.stopConfirmedAt)}`
          : "Cancelled before dispatch"
    );
  }
  if (task.outcome) lines.push(`Outcome: ${task.outcome}`);
  if (task.failure) lines.push(`Failed: ${task.failure}`);
  return lines;
}

// One sentence for the gap between "your answer was recorded" and "the child actually has it".
//
// The receipt is one record (`status: answered`, the Task queued), the claim is another (the Task is running again) and the
// delivery is a third (`deliveredAt` on the item, stamped by the admission that carried it). Collapsing them is what makes a
// Task look resumed while its answer is still waiting, so the detail names the stage it is really at:
//
//   answered + queued            → queued, not started
//   answered + running, no stamp → "Resuming — delivery not confirmed."
//   answered + running, stamped  → resumed
//   anything newer               → nothing: the newer authoritative state is already on screen
export function deliveryCue(task: TaskDetail): string | undefined {
  const answered = task.items.find((item) => item.status === "answered" || item.status === "declined");
  // A newer open item is the state that matters; an older answer's delivery is history.
  if (!answered || task.activeItem?.status === "open") return undefined;
  // A block the owner has to read is the state on screen; a resume line beside it would only compete.
  if (task.blocked) return undefined;
  if (TASK_TERMINAL.has(task.status)) return undefined;
  if (task.status === "queued") return "Queued to resume once a worker claims it.";
  if (task.status !== "running") return undefined;
  return answered.deliveredAt
    ? "Resumed: the answer was delivered to the running Task."
    : "Resuming — delivery not confirmed.";
}
