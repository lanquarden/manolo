"use client";

// One durable Task notice in the transcript: the time it was recorded, what it says, and the way into the Task it is
// about. It sits between turns as a recorded event, never as a chat turn and never as a strip above the composer.
//
// The sentence is worker-authored, so it is rendered as a text node: this file parses no markup. The time is formatted
// with the same helper the Tasks and Inbox views use, which is the legacy workspace's own `toLocaleString`.

import { Button } from "@/components/ui/button";
import type { TaskNotice } from "@/features/chat/notices";
import { formatTime } from "@/features/tasks/model";

export function TaskNoticeRow({
  notice,
  onOpenTask,
}: {
  notice: TaskNotice;
  // The shell owns the Tasks panel, so opening a Task is its decision. Without a handler the notice still says what
  // happened and when, and offers no control that could not act.
  onOpenTask?: (taskId: string) => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-dashed px-3 py-2 text-sm text-muted-foreground">
      <time className="tabular-nums" dateTime={notice.createdAt}>
        {formatTime(notice.createdAt)}
      </time>
      <span className="min-w-0 flex-1 break-words">{notice.text}</span>
      {onOpenTask ? (
        <Button onClick={() => onOpenTask(notice.taskId)} size="sm" type="button" variant="ghost">
          View task
        </Button>
      ) : null}
    </div>
  );
}
