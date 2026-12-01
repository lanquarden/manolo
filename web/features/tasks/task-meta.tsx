import { taskMetaLines, type TaskMetaTask } from "@/features/tasks/model";

// The same meta block a list row and a detail show. It is text only: a Task title, outcome and failure are worker-authored
// strings, and this renders them as text nodes, never as markup.
export function TaskMeta({ task }: { task: TaskMetaTask }) {
  const lines = taskMetaLines(task);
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
