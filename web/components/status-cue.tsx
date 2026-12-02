// The one status mark the workspace shows. A Task row, a tool round's summary and a tool card all render it, so the cue
// means the same thing everywhere: shape and colour carry the state, `aria-label` is what a screen reader hears, and only
// the running mark animates - inside `motion-safe`, so a reader who asked for reduced motion gets the same hollow ring,
// still, instead of a fading one.

import { Check, Circle, CircleDashed, CircleHelp, Clock, X } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { statusCue, type StatusTone } from "@/lib/status";
import { cn } from "@/lib/utils";

// A green check for success, a red cross for failure, a grey cross for cancelled/skipped, a pulsing orange hollow circle
// for running, and three grey shapes that keep queued, waiting and unknown apart from each other and from running.
const MARKS: Record<StatusTone, { icon: LucideIcon; className: string }> = {
  success: { icon: Check, className: "text-status-success" },
  failure: { icon: X, className: "text-status-failure" },
  cancelled: { icon: X, className: "text-muted-foreground" },
  running: { icon: Circle, className: "text-status-running motion-safe:animate-pulse" },
  queued: { icon: CircleDashed, className: "text-muted-foreground" },
  waiting: { icon: Clock, className: "text-muted-foreground" },
  unknown: { icon: CircleHelp, className: "text-muted-foreground" },
};

export function StatusMark({ tone, label, className }: { tone: StatusTone; label: string; className?: string }) {
  const { icon: Icon, className: toneClass } = MARKS[tone];
  return (
    // One image with a label, rather than an icon the screen reader skips: the state is the whole content.
    <span aria-label={label} className={cn("inline-flex shrink-0 items-center", className)} data-status={tone} role="img">
      <Icon aria-hidden="true" className={cn("size-3.5", toneClass)} />
    </span>
  );
}

// A recorded status string - a Task state or a tool state. An absent or unrecognized value renders the `unknown` mark:
// this never guesses success from a missing field.
export function StatusCue({ status, label, className }: { status?: string; label?: string; className?: string }) {
  const cue = statusCue(status);
  return <StatusMark className={className} label={label ?? cue.label} tone={cue.tone} />;
}
