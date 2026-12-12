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
export function TaskMeta({
  task,
  variant = "full",
  revisions = false,
}: {
  task: TaskMetaTask;
  variant?: "full" | "facts";
  revisions?: boolean;
}) {
  const lines = variant === "facts" ? taskFactLines(task, { revisions }) : taskMetaLines(task);
  if (lines.length === 0) return null;
  return (
    <div className="flex flex-col gap-0.5 text-xs text-muted-foreground" data-task-facts="true">
      {lines.map((line) => (
        <p className="whitespace-pre-wrap break-words" key={line}>
          {line}
        </p>
      ))}
    </div>
  );
}
