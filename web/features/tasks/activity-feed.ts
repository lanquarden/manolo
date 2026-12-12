// The Activity tab's feed: this owner's private Task activity, newest last update first, built from the one Tasks list read
// the Tasks surface already makes (the delegated Tasks route, or `/api/tasks` behind it).
//
// A Task is not an execution. The ledger fences `execution_id` per admission, the list projection carries it on a running
// summary only, and a Task that is queued, scheduled or waiting has no admitted execution to name at all. So this feed never
// calls a row an execution, a run or a branch: every row is a Task, labelled with the state the ledger recorded, ordered by
// when the record last changed. Activity here is what the ledger knows about this owner's Tasks - not a second transcript,
// not a run log, and not another surface's data.
//
// The feed merges the two lists one read answers: every active row the ledger sends (the first 100, unfiltered) and the
// History page(s) loaded for this surface. Its filters are local to those loaded rows by construction - the ledger has no
// time filter, no active cursor and no "everything, newest first" query - so a filter narrows exactly the rows on screen and
// the panel says so rather than implying a search of the whole ledger.
//
// The name `activity` belongs to the shared progress primitive (`features/activity/`), which Chat and the Task detail draw.
// This module is the Tasks domain's feed model, and it is deliberately named for it.

import { formatTime, TASK_STATUS_LABEL, type TaskList, type TaskStatus, type TaskSummary } from "./model.ts";

export type ActivityStatus = "all" | TaskStatus;

// The ledger's own states, in their lifecycle order. Each option is an exact `TaskStatus`: a scheduled Task is Queued here
// because that is what the ledger recorded, and nothing is grouped into a word the row does not carry.
export const ACTIVITY_STATUSES: readonly { value: ActivityStatus; label: string }[] = [
  { value: "all", label: "All activity" },
  { value: "queued", label: TASK_STATUS_LABEL.queued },
  { value: "running", label: TASK_STATUS_LABEL.running },
  { value: "waiting", label: TASK_STATUS_LABEL.waiting },
  { value: "done", label: TASK_STATUS_LABEL.done },
  { value: "failed", label: TASK_STATUS_LABEL.failed },
  { value: "cancelled", label: TASK_STATUS_LABEL.cancelled },
];

export type ActivityFilters = { status: ActivityStatus; blueprint: string; text: string };

// When the ledger last changed this Task, as the loaded row records it. `updatedAt` is the ledger's own last write; a row
// projected without one falls back to its creation time, and a legacy row carrying neither has no time to sort by - which is
// not the same as "created now", so it sorts last instead of pretending to be the newest thing that happened.
export function taskUpdatedAt(task: Pick<TaskSummary, "updatedAt" | "createdAt">): number | undefined {
  for (const value of [task.updatedAt, task.createdAt]) {
    if (typeof value !== "string" || value === "") continue;
    const time = Date.parse(value);
    if (!Number.isNaN(time)) return time;
  }
  return undefined;
}

// The feed: one row per Task, however many loaded lists name it (an appended History page can repeat a row a background
// poll already delivered), newest recorded update first. Rows with no recorded time keep a deterministic order at the end.
export function taskActivityFeed(list: Pick<TaskList, "active" | "history">): TaskSummary[] {
  const seen = new Set<string>();
  const rows: TaskSummary[] = [];
  for (const task of [...list.active, ...list.history]) {
    if (seen.has(task.id)) continue;
    seen.add(task.id);
    rows.push(task);
  }
  return rows.sort((left, right) => {
    const leftAt = taskUpdatedAt(left);
    const rightAt = taskUpdatedAt(right);
    if (leftAt !== undefined && rightAt !== undefined && leftAt !== rightAt) return rightAt - leftAt;
    if (leftAt === undefined && rightAt !== undefined) return 1;
    if (leftAt !== undefined && rightAt === undefined) return -1;
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
  });
}

// What a loaded row itself says, for the feed's own search. It reads only fields the list already carries: it never claims
// to search a Task's input, its transcript or anything the read did not deliver.
function loadedText(task: TaskSummary): string {
  return [task.title, task.progress, task.outcome, task.failure, task.blocked, task.blueprint?.id]
    .filter((value): value is string => typeof value === "string" && value.length > 0)
    .join(" \n ")
    .toLocaleLowerCase();
}

// The loaded rows a filter keeps. Status and Blueprint compare the row's exact values, and the search matches the fields
// above; none of it is a ledger query.
export function filterTaskActivity(
  tasks: readonly TaskSummary[],
  filters: ActivityFilters
): TaskSummary[] {
  const needle = filters.text.trim().toLocaleLowerCase();
  return tasks.filter((task) =>
    (filters.status === "all" || task.status === filters.status) &&
    (!filters.blueprint || task.blueprint?.id === filters.blueprint) &&
    (!needle || loadedText(task).includes(needle))
  );
}

// Whether the feed's filter bar is narrowing the loaded rows, so the panel can say what it is doing.
export function activityFilterApplied(filters: ActivityFilters): boolean {
  return filters.status !== "all" || filters.blueprint !== "" || filters.text.trim() !== "";
}

// The one line a feed row states about its own place in the order. A Task the projection records no time for says so,
// rather than looking like it changed at the top of the list, and a row sorted by its creation time says that instead of
// claiming an update nobody recorded.
export function taskActivityUpdatedLabel(task: Pick<TaskSummary, "updatedAt" | "createdAt">): string {
  if (task.updatedAt) {
    const changed = formatTime(task.updatedAt);
    if (changed) return `Last changed ${changed}`;
  }
  if (task.createdAt) {
    const created = formatTime(task.createdAt);
    if (created) return `Created ${created} · no update recorded`;
  }
  return "Update time not recorded";
}
