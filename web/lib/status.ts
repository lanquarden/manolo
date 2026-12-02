// The status vocabulary that Task rows and tool summaries share. A cue is a tone plus the wording a screen reader hears;
// the mark's shape and colour come from the tone (`components/status-cue.tsx`), so one mapping covers Task states, live
// tool slots and settled tool transcripts instead of three tables drifting apart.
//
// The rule that matters: only a status the ledger or the worker actually recorded maps to a success. An absent, empty or
// unrecognized status stays `unknown`, so nothing is shown as green merely because a field was missing.

export type StatusTone = "success" | "failure" | "cancelled" | "running" | "queued" | "waiting" | "unknown";

export type StatusCueInfo = { tone: StatusTone; label: string };

// Task states are `TASK_STATUSES` (`features/tasks/model.ts`); tool states are the relay's `LIVE_TOOL_STATUSES` plus the
// settled `ok`/`error` pair and a few spellings an aborted step can carry.
const STATUS_CUES: Readonly<Record<string, StatusCueInfo>> = {
  // A Task that finished.
  done: { tone: "success", label: "Done" },
  // A tool call that succeeded.
  ok: { tone: "success", label: "Succeeded" },
  failed: { tone: "failure", label: "Failed" },
  error: { tone: "failure", label: "Failed" },
  cancelled: { tone: "cancelled", label: "Cancelled" },
  canceled: { tone: "cancelled", label: "Cancelled" },
  skipped: { tone: "cancelled", label: "Skipped" },
  aborted: { tone: "cancelled", label: "Aborted" },
  running: { tone: "running", label: "Running" },
  // Queued and scheduled are work that has not started, which is not the same state as running or finished.
  queued: { tone: "queued", label: "Queued" },
  scheduled: { tone: "queued", label: "Scheduled" },
  pending: { tone: "queued", label: "Queued" },
  // Waiting is a Task that needs the owner, or a tool that paused; it is neither running nor queued.
  waiting: { tone: "waiting", label: "Waiting" },
  sleeping: { tone: "waiting", label: "Paused" },
};

export const UNKNOWN_CUE: StatusCueInfo = { tone: "unknown", label: "Unknown" };

export function statusCue(status: string | undefined | null): StatusCueInfo {
  return typeof status === "string" && Object.hasOwn(STATUS_CUES, status) ? STATUS_CUES[status] : UNKNOWN_CUE;
}

// The one cue a tool round's summary carries. A running call outranks everything else because it is still happening, then a
// failure the owner should see, then a cancelled tool, then work that has not started. Only a non-empty round whose every
// tool succeeded reads as a success; an empty round, or one whose state is not recorded, stays unknown.
export function roundCue(statuses: readonly (string | undefined)[]): StatusCueInfo {
  const tones = statuses.map(status => statusCue(status).tone);
  if (tones.includes("running")) return { tone: "running", label: "Running" };
  if (tones.includes("failure")) return { tone: "failure", label: "Failed" };
  if (tones.includes("cancelled")) return { tone: "cancelled", label: "Cancelled" };
  if (tones.includes("waiting")) return { tone: "waiting", label: "Waiting" };
  if (tones.includes("queued")) return { tone: "queued", label: "Queued" };
  return tones.length > 0 && tones.every(tone => tone === "success")
    ? { tone: "success", label: "Succeeded" }
    : UNKNOWN_CUE;
}
