"use client";

// One Task in the Active or History list: the compact row and its read-free Quick view.
//
// The row is not a card per data item. It has separate targets, as the design asks: the title opens the Task, the state
// badge and activity line are text, the native Quick view disclosure expands facts that the list already carries, and a
// parent's children disclosure shows the rows the same page already carried under it. Opening either reads nothing - there
// is no fetch in this file - so its cost is layout only.
//
// The list is an ordinary nested `ul`/`li`. It does not pretend to be an ARIA tree: native Tab reaches each control in
// order, and Enter/Space work because every disclosure is a real button or a real `<details>`.

import { ChevronRight } from "lucide-react";
import { memo, useId } from "react";
import type { ReactNode } from "react";
import { StatusCue } from "@/components/status-cue";
import { Button } from "@/components/ui/button";
import { TaskMeta } from "@/features/tasks/task-meta";
import {
  blueprintLabel,
  sameTaskRow,
  taskActivityLine,
  taskQuickActivity,
  taskState,
  type TaskMetaTask,
  type TaskSummary,
} from "@/features/tasks/model";
import { cn } from "@/lib/utils";

// The mark is decorative here because the badge's visible word carries the same state: a screen reader hears "Running"
// once, from the label, rather than "Running Running". A blocked running Task keeps the Running mark still, so motion never
// suggests the block is progressing.
export function TaskStateBadge({ task, className }: { task: TaskMetaTask; className?: string }) {
  const state = taskState(task);
  return (
    <span
      className={cn("inline-flex shrink-0 items-center gap-1.5 text-xs", className)}
      data-task-state={state.label}
    >
      <span aria-hidden="true" className={state.blocked ? "[&_svg]:animate-none" : undefined}>
        <StatusCue status={state.status} />
      </span>
      <span className="font-semibold">{state.label}</span>
      {state.blocked ? <span className="font-semibold text-destructive">Blocked</span> : null}
    </span>
  );
}

// The row's two controls keep a 44px target on a phone, where the row is the whole list: the title opener, the Quick view
// disclosure and a parent's children disclosure are pressed with a thumb, so the desktop heights are the exception rather
// than the rule.
const TITLE_CLASS =
  "min-w-0 flex-1 basis-40 break-words rounded-sm text-left text-sm font-semibold outline-none underline-offset-4 hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/50 max-[47rem]:flex max-[47rem]:min-h-[44px] max-[47rem]:items-center";
const DISCLOSURE_CLASS =
  "inline-flex shrink-0 items-center gap-0.5 rounded-sm text-xs font-medium text-primary outline-none underline-offset-4 hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/50 max-[47rem]:min-h-[44px]";

// The children a parent row shows. `count` is the number of rows this disclosure controls, which is the loaded page and
// never the ledger's total: the Quick view is where the verified total is stated, so the two never claim each other.
export type TaskBranch = {
  count: number;
  open: boolean;
  /** A filter is narrowing the page, so the path to every match stays open and offers no inert control. */
  toggleable: boolean;
  onToggle: (id: string, next: boolean) => void;
};

// The row's own disclosure. Its state is the panel's, by Task id, for the same reason a branch's is: a read that re-nests a
// row - a parent it now hangs under, or its own children arriving - rebuilds the row's elements, and a disclosure that owned
// its own open state closed under the owner when that happened.
export type TaskQuick = { open: boolean; onToggle: (id: string, next: boolean) => void };

export const TaskRow = memo(
  function TaskRow({
    task,
    selected,
    onOpen,
    onShowParent,
    registerTitle,
    depth = 0,
    context = false,
    absentParent,
    branch,
    quick,
    lastChange,
    children,
  }: {
    task: TaskSummary;
    selected: boolean;
    onOpen: (id: string) => void;
    /** Open a parent this view does not carry, by the verified id the row itself named. */
    onShowParent?: (id: string) => void;
    registerTitle: (id: string, element: HTMLButtonElement | null) => void;
    /** How many verified ancestors this row hangs under, for the row's own state. */
    depth?: number;
    /** Shown only because a matching descendant is shown: an ancestor, not a match. */
    context?: boolean;
    /** The verified parent is outside this view. It is named, never invented and never substituted. */
    absentParent?: { id: string; title?: string };
    branch?: TaskBranch;
    quick?: TaskQuick;
    /**
     * When the ledger last changed this row, for a surface ordered by that time (the Activity feed). The Tasks scopes keep
     * their reads' own order and leave it out; a surface that orders by a time states it, including when it was not recorded.
     */
    lastChange?: string;
    children?: ReactNode;
  }) {
    const activity = taskQuickActivity(task);
    const line = taskActivityLine(task);
    const childrenId = useId();
    const open = branch?.open === true;
    const quickOpen = quick?.open === true;
    return (
      <li className="min-w-0">
        <div
          className={cn(
            "min-w-0 rounded-lg border bg-card px-2.5 py-2",
            selected && "border-ring bg-accent",
            // A context row is labelled, not merely faded: the dashed border and the word travel together.
            context && "border-dashed border-muted-foreground/70"
          )}
          data-task-context={context ? "ancestor" : undefined}
          data-task-depth={depth}
          data-task-id={task.id}
        >
          {context ? (
            <p className="mb-0.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Ancestor</p>
          ) : null}
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            {branch?.toggleable === true ? (
              <button
                aria-controls={childrenId}
                aria-expanded={open}
                aria-label={`${open ? "Collapse" : "Expand"} children of ${task.title}`}
                className={DISCLOSURE_CLASS}
                data-row-focus="branch"
                onClick={() => branch.onToggle(task.id, !open)}
                type="button"
              >
                <ChevronRight
                  aria-hidden="true"
                  className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform", open && "rotate-90")}
                />
                <span aria-hidden="true" className="tabular-nums text-muted-foreground">
                  {branch.count}
                </span>
              </button>
            ) : null}
            <button
              aria-current={selected ? "true" : undefined}
              className={TITLE_CLASS}
              data-row-focus="title"
              data-task-title="true"
              onClick={() => onOpen(task.id)}
              ref={(element) => registerTitle(task.id, element)}
              type="button"
            >
              {task.title}
            </button>
            <TaskStateBadge task={task} />
          </div>
          {absentParent ? (
            <p className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-muted-foreground">
              <span className="shrink-0 rounded-sm border border-dashed px-1 font-medium" data-absent-parent="true">
                Parent not in this view
              </span>
              {absentParent.title ? (
                <span className="min-w-0 truncate" title={absentParent.title}>
                  {absentParent.title}
                </span>
              ) : null}
              {onShowParent ? (
                <button
                  className="shrink-0 rounded-sm font-medium text-primary underline-offset-4 outline-none hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/50"
                  data-row-focus="parent"
                  onClick={() => onShowParent(absentParent.id)}
                  type="button"
                >
                  Show parent
                </button>
              ) : null}
            </p>
          ) : null}
          {lastChange !== undefined ? (
            <p className="mt-0.5 text-xs text-muted-foreground" data-task-updated="true">{lastChange}</p>
          ) : null}
          <p className="mt-0.5 flex min-w-0 gap-1.5 text-xs text-muted-foreground">
            <span className="shrink-0">{blueprintLabel(task)}</span>
            <span aria-hidden="true" className="shrink-0">
              ·
            </span>
            <span className="min-w-0 truncate" title={line}>
              {line}
            </span>
          </p>
          <details
            className="group/quick mt-1 min-w-0"
            data-quick-view="true"
            onToggle={(event) => quick?.onToggle(task.id, event.currentTarget.open)}
            open={quickOpen}
          >
            <summary
              className="flex min-h-[24px] w-fit cursor-pointer list-none items-center gap-1 rounded-sm text-xs font-medium text-primary outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 max-[47rem]:min-h-[44px] [&::-webkit-details-marker]:hidden"
              data-row-focus="quick"
            >
              <ChevronRight
                aria-hidden="true"
                className="size-3 shrink-0 text-muted-foreground transition-transform group-open/quick:rotate-90"
              />
              Quick view
              <span className="sr-only"> for {task.title}</span>
            </summary>
            <div className="mt-1 flex flex-col gap-1.5 border-t pt-1.5 text-sm">
              <p className="whitespace-pre-wrap break-words">
                {activity.source === "absence" ? (
                  activity.text
                ) : (
                  <>
                    <strong className="text-xs font-semibold text-muted-foreground">{`${activity.label}: `}</strong>
                    {activity.text}
                  </>
                )}
              </p>
              <TaskMeta task={task} variant="facts" />
              <div>
                <Button
                  data-row-focus="open"
                  onClick={() => onOpen(task.id)}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  Open task
                </Button>
              </div>
            </div>
          </details>
        </div>
        {branch ? (
          <ul
            className="ms-2 mt-1.5 flex flex-col gap-1.5 border-s border-border/70 ps-2"
            data-task-children="true"
            hidden={!open}
            id={childrenId}
          >
            {open ? (
              <>
                {task.childCount !== undefined && task.childCount > branch.count ? (
                  <li className="text-xs text-muted-foreground">
                    Only the children in this view are shown.
                  </li>
                ) : null}
                {children}
              </>
            ) : null}
          </ul>
        ) : null}
      </li>
    );
  },
  (previous, next) =>
    previous.selected === next.selected &&
    previous.onOpen === next.onOpen &&
    previous.onShowParent === next.onShowParent &&
    previous.registerTitle === next.registerTitle &&
    previous.depth === next.depth &&
    previous.context === next.context &&
    previous.absentParent?.id === next.absentParent?.id &&
    previous.absentParent?.title === next.absentParent?.title &&
    previous.branch?.open === next.branch?.open &&
    previous.branch?.count === next.branch?.count &&
    previous.branch?.toggleable === next.branch?.toggleable &&
    previous.branch?.onToggle === next.branch?.onToggle &&
    previous.quick?.open === next.quick?.open &&
    previous.quick?.onToggle === next.quick?.onToggle &&
    previous.lastChange === next.lastChange &&
    previous.children === next.children &&
    sameTaskRow(previous.task, next.task)
);
