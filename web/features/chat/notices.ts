// Durable Task notices in the Chat transcript: the recorded events the worker files when a Task needs an answer or
// reaches an end, shown where they happened between the turns instead of in a strip above the composer. They are never
// synthetic chat turns, and a notice is only ever a row the relay actually recorded.
//
// Everything here is pure and imports nothing at runtime, so the wire guards and the merge rules read as the rules they
// are and are checked by a bare `node --test` with no browser and no relay.

import type { Turn } from "@/features/chat/turn";

// The route the legacy workspace reads its notices from. It is root-relative for the same reason every other route is:
// `basePath` moves the page, never the API.
export const TASK_EVENTS_PATH = "/api/tasks/events";

// The legacy view shows the last ten recorded events; the relay keeps the last twenty and hands them over oldest first.
export const NOTICE_LIMIT = 10;

// The four bounded fields `GET /api/tasks/events` carries for one event (`relayTaskEvents` in `src/relay.mjs`): which
// Task, what kind of event, the sentence to show, and when it was recorded.
export type TaskNotice = {
  taskId: string;
  kind: string;
  text: string;
  createdAt: string;
};

// The ID the relay's own Task routes accept (`TASK_ID` in `src/relay.mjs`), which is also the rule `TASK_ID` in
// `@/features/tasks/model` states. It is repeated here rather than imported because this module has no runtime imports.
const TASK_ID = /^[0-9a-f]{32}$/;

// A row missing any of the four fields cannot be attributed to a Task or placed in time, so it is dropped instead of
// rendered as a notice that would open nothing.
function isTaskNotice(value: unknown): value is TaskNotice {
  if (!value || typeof value !== "object") return false;
  const event = value as Record<string, unknown>;
  return (
    typeof event.taskId === "string" &&
    TASK_ID.test(event.taskId) &&
    typeof event.kind === "string" &&
    typeof event.text === "string" &&
    typeof event.createdAt === "string"
  );
}

// One answer from the notices route: `{ events: [...] }` in ascending sequence order. A payload that is not that shape is
// an error the caller turns into "no notices"; one bad row is dropped and does not take the rest of the list with it,
// which is the posture the Tasks projections take too. The list is never re-sorted here: the relay's order is the
// chronology, and the last entries are the newest ones.
export function taskNoticesFrom(payload: unknown): TaskNotice[] {
  const events = (payload as { events?: unknown } | null | undefined)?.events;
  if (!Array.isArray(events)) throw new Error("Unexpected task events");
  return events.slice(-NOTICE_LIMIT).filter(isTaskNotice);
}

// One read of the notices route, with the read itself injected so this module stays free of a transport. A relay that
// predates the route answers 404 and a failed read answers nothing: both leave no notices to vouch for, which is what the
// legacy view shows in the same two cases.
export async function readTaskNotices(read: () => Promise<unknown>): Promise<TaskNotice[]> {
  try {
    return taskNoticesFrom(await read());
  } catch {
    return [];
  }
}

// A notice is identified by what it says, about which Task, at what time: the same three fields the legacy cache keys a
// row by. Two identical events are therefore one notice, which is also what the legacy cache made of them.
export function noticeKey(notice: TaskNotice): string {
  return `${notice.taskId}\u0000${notice.createdAt}\u0000${notice.text}`;
}

// A row with no usable timestamp keeps its arrival order at the end of the timeline rather than sorting as if it came
// from 1970.
function eventTime(value: string | undefined): number | undefined {
  const at = Date.parse(value ?? "");
  return Number.isNaN(at) ? undefined : at;
}

function timelineOrder(a: { at?: number }, b: { at?: number }): number {
  if (a.at === undefined || b.at === undefined) {
    return a.at === b.at ? 0 : a.at === undefined ? 1 : -1;
  }
  return a.at - b.at;
}

// One row of the transcript: the turn the owner said, or the event a Task recorded between turns.
export type TimelineRow = { key: string; at?: number } & (
  | { kind: "turn"; turn: Turn }
  | { kind: "notice"; notice: TaskNotice }
);

// The transcript as one list of two kinds of row, ordered by the time each row carries. Sorting is stable, so a tie keeps
// turns first and each kind in its own arrival order - the same order the legacy view's stable sort produced. Keys are
// prefixed so a turn and a notice can never collide, and a notice keeps the same key for the same event, so React moves
// the node it already has instead of replacing a button a reader is on.
export function timelineRows(turns: Turn[], notices: TaskNotice[]): TimelineRow[] {
  const seen = new Set<string>();
  const rows: TimelineRow[] = turns.map((turn) => ({
    kind: "turn",
    key: `turn:${turn.id}`,
    at: eventTime(turn.createdAt),
    turn,
  }));
  for (const notice of notices) {
    const key = noticeKey(notice);
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({ kind: "notice", key: `notice:${key}`, at: eventTime(notice.createdAt), notice });
  }
  return rows.sort(timelineOrder);
}

// What the transcript currently vouches for, and the ticket of the read that said so.
export type NoticeSnapshot = { ticket: number; notices: TaskNotice[] };

// Nothing has been read yet, so nothing is shown.
export const NO_NOTICES: NoticeSnapshot = { ticket: 0, notices: [] };

// Each read takes the next ticket and only a newer ticket may replace what is shown: two overlapping reads can resolve
// in either order, and it is the older answer that must never overwrite the newer one.
export function acceptNotices(applied: NoticeSnapshot, answer: NoticeSnapshot): NoticeSnapshot {
  return answer.ticket > applied.ticket ? answer : applied;
}
