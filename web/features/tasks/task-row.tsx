"use client";

// One Task in the Active or History list: the compact row and its read-free Quick view.
//
// The row is not a card per data item. It has three separate targets, as the design asks: the title opens the Task, the
// state badge and activity line are text, and the native Quick view disclosure expands facts that the list already carries.
// Opening Quick view reads nothing - there is no fetch in this file - so its cost is layout only.
//
// The list is an ordinary `ul`/`li`. It does not pretend to be an ARIA tree: native Tab reaches each control in order, and
// Enter/Space work because the disclosure is a real `<details>`.

import { ChevronRight } from "lucide-react";
import { memo } from "react";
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

// The row's two controls keep a 44px target on a phone, where the row is the whole list: the title opener and the Quick view
// disclosure are pressed with a thumb, so the desktop heights are the exception rather than the rule.
const TITLE_CLASS =
  "min-w-0 flex-1 basis-40 break-words rounded-sm text-left text-sm font-semibold outline-none underline-offset-4 hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/50 max-[47rem]:flex max-[47rem]:min-h-[44px] max-[47rem]:items-center";

export const TaskRow = memo(
  function TaskRow({
    task,
    selected,
    onOpen,
    registerTitle,
  }: {
    task: TaskSummary;
    selected: boolean;
    onOpen: (id: string) => void;
    registerTitle: (id: string, element: HTMLButtonElement | null) => void;
  }) {
    const activity = taskQuickActivity(task);
    const line = taskActivityLine(task);
    return (
      <li className="min-w-0">
        <div
          className={cn(
            "min-w-0 rounded-lg border bg-card px-2.5 py-2",
            selected && "border-ring bg-accent"
          )}
          data-task-id={task.id}
        >
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <button
              aria-current={selected ? "true" : undefined}
              className={TITLE_CLASS}
              onClick={() => onOpen(task.id)}
              ref={(element) => registerTitle(task.id, element)}
              type="button"
            >
              {task.title}
            </button>
            <TaskStateBadge task={task} />
          </div>
          <p className="mt-0.5 flex min-w-0 gap-1.5 text-xs text-muted-foreground">
            <span className="shrink-0">{blueprintLabel(task)}</span>
            <span aria-hidden="true" className="shrink-0">
              ·
            </span>
            <span className="min-w-0 truncate" title={line}>
              {line}
            </span>
          </p>
          <details className="group/quick mt-1 min-w-0" data-quick-view="true">
            <summary className="flex min-h-[24px] w-fit cursor-pointer list-none items-center gap-1 rounded-sm text-xs font-medium text-primary outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 max-[47rem]:min-h-[44px] [&::-webkit-details-marker]:hidden">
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
                <Button onClick={() => onOpen(task.id)} size="sm" type="button" variant="outline">
                  Open task
                </Button>
              </div>
            </div>
          </details>
        </div>
      </li>
    );
  },
  (previous, next) =>
    previous.selected === next.selected &&
    previous.onOpen === next.onOpen &&
    previous.registerTitle === next.registerTitle &&
    sameTaskRow(previous.task, next.task)
);
