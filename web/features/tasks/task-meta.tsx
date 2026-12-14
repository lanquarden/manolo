import type { MouseEvent } from "react";
import { capabilitiesLink } from "@/app/capabilities-target";
import { taskFactLines, taskMetaLines, type TaskMetaTask } from "@/features/tasks/model";

// The fact block a row's expanded Quick view and a Task detail share. It is text only: a Task title, outcome and failure are
// worker-authored strings, and this renders them as text nodes, never as markup.
//
// `facts` leaves out the status line, the activity, the outcome and the failure: the row's badge and its activity summary
// already say those, once. The full block stays for any caller that has no badge beside it.
//
// One of the facts is why the Task is waiting: an eligible row that is not being admitted carries the worker's own reason
// and the release (`taskWaitingLine`), so the answer to "why is this not running" is here, on the row and in the detail,
// and not only in the Execution pane - which shows an execution, not admission.
//
// `revisions` is the owner detail's read, not a row's: it adds the resolved Blueprint revision and the catalog revision a
// pin requested, both of which only the detail route carries. A Quick view built from a list row keeps them out.
function isPlainLeftClick(event: MouseEvent<HTMLAnchorElement>): boolean {
  return !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey && event.button === 0;
}

export function TaskMeta({
  task,
  variant = "full",
  revisions = false,
  onOpenBlueprint,
}: {
  task: TaskMetaTask;
  variant?: "full" | "facts";
  revisions?: boolean;
  onOpenBlueprint?: (blueprintId: string, revision?: string) => void;
}) {
  const lines = variant === "facts" ? taskFactLines(task, { revisions }) : taskMetaLines(task);
  const blueprintId = revisions ? task.blueprint?.id : undefined;
  const blueprintHref = blueprintId ? capabilitiesLink(blueprintId, task.blueprint?.revision) : undefined;
  if (lines.length === 0 && !revisions) return null;
  return (
    <div className="flex flex-col gap-0.5 text-xs text-muted-foreground" data-task-facts="true">
      {lines.map((line) => (
        <p className="whitespace-pre-wrap break-words" key={line}>
          {line}
        </p>
      ))}
      {revisions && blueprintId && blueprintHref ? (
        <p className="pt-0.5">
          <a
            className="inline-flex items-center rounded-sm font-medium text-primary underline-offset-4 outline-none hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/50"
            data-blueprint-link={blueprintId}
            href={blueprintHref}
            onClick={(event) => {
              if (onOpenBlueprint && isPlainLeftClick(event)) {
                event.preventDefault();
                onOpenBlueprint(blueprintId, task.blueprint?.revision);
              }
            }}
          >
            {`Inspect Blueprint “${blueprintId}” in Capabilities`}
          </a>
        </p>
      ) : null}
      {revisions && blueprintId && !task.blueprint?.revision ? (
        <p className="text-xs text-muted-foreground" data-blueprint-legacy="true">
          Legacy Blueprint reference: no resolved snapshot revision recorded.
        </p>
      ) : null}
      {revisions && !task.blueprint ? (
        <p className="text-xs text-muted-foreground" data-blueprint-legacy="true">
          No Blueprint pinned — legacy or standalone Task (Blueprint metadata unavailable).
        </p>
      ) : null}
      {revisions && task.executionId ? (
        <p className="break-all font-mono text-xs text-muted-foreground" data-task-execution-id={task.executionId}>
          {`Execution: ${task.executionId}`}
        </p>
      ) : revisions ? (
        <p className="text-xs text-muted-foreground" data-execution-metadata="unavailable">
          {task.status === "queued" || task.status === "cancelled"
            ? "Execution: not yet admitted."
            : "Execution metadata unavailable (legacy or unrecorded run)."}
        </p>
      ) : null}
    </div>
  );
}
