import { taskFactLines, taskMetaLines, type TaskMetaTask } from "@/features/tasks/model";

// The fact block a row's expanded Quick view and a Task detail share. It is text only: a Task title, outcome and failure are
// worker-authored strings, and this renders them as text nodes, never as markup.
//
// `facts` leaves out the status line, the activity, the outcome and the failure: the row's badge and its activity summary
// already say those, once. The full block stays for any caller that has no badge beside it.
export function TaskMeta({ task, variant = "full" }: { task: TaskMetaTask; variant?: "full" | "facts" }) {
  const lines = variant === "facts" ? taskFactLines(task) : taskMetaLines(task);
  if (lines.length === 0) return null;
  return (
    <div className="flex flex-col gap-0.5 text-xs text-muted-foreground">
      {lines.map((line) => (
        <p className="whitespace-pre-wrap break-words" key={line}>
          {line}
        </p>
      ))}
    </div>
  );
}
