// The relay resolves the signed-in owner and the worker projects parentTurnId back to the browser's turn ID.
export const SESSIONS_PATH = "/api/sessions";
const ID = /^[A-Za-z0-9_-]{1,128}$/;

export type SessionSummary = {
  id: string;
  parentTurnId?: string;
  status: string;
  title: string;
  target: string;
  blueprint?: string;
};

export function toSessionSummary(value: unknown): SessionSummary {
  const row = value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
  if (!row || typeof row.id !== "string" || !ID.test(row.id)) throw new Error("Unexpected session response.");
  const blueprint = row.blueprint && typeof row.blueprint === "object"
    ? (row.blueprint as { id?: unknown }).id : undefined;
  return {
    id: row.id,
    ...(typeof row.parentTurnId === "string" && ID.test(row.parentTurnId) && { parentTurnId: row.parentTurnId }),
    status: typeof row.status === "string" ? row.status : "",
    title: typeof row.title === "string" && row.title.trim() ? row.title : "Untitled session",
    target: typeof row.target === "string" && row.target.trim() ? row.target : "Not assigned",
    ...(typeof blueprint === "string" && { blueprint }),
  };
}

export function parseSessionList(payload: { sessions?: unknown } | null): SessionSummary[] {
  if (!Array.isArray(payload?.sessions)) throw new Error("Unexpected sessions response.");
  return payload.sessions.map(toSessionSummary);
}

export function indexSessions(sessions: readonly SessionSummary[] = []) {
  const byTurn = new Map<string, SessionSummary[]>();
  for (const summary of sessions) {
    if (!summary.parentTurnId) continue;
    const related = byTurn.get(summary.parentTurnId);
    if (related) related.push(summary);
    else byTurn.set(summary.parentTurnId, [summary]);
  }
  return byTurn;
}

export type SessionListOutcome = { sessions: SessionSummary[] } | { error: string; blocked: boolean };
export type SessionListSnapshot = {
  sessions?: SessionSummary[];
  error: string;
  blocked: boolean;
  forced: boolean;
};
export const INITIAL_SESSION_LIST: SessionListSnapshot = { error: "", blocked: false, forced: false };

// One list read serves both tabs. Legacy cadence: 2 seconds after success, 15 after a transient error, and only while a
// turn is pending within its poll window. History/reply events require a fresh read even if another read was in flight.
export function createSessionListReader({ read, publish, now = () => performance.now() }: {
  read: (signal: AbortSignal) => Promise<SessionListOutcome>;
  publish: (snapshot: SessionListSnapshot) => void;
  now?: () => number;
}) {
  let snapshot = INITIAL_SESSION_LIST;
  let inFlight: AbortController | undefined;
  let queued: { force: boolean } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let deadline = 0;
  let disposed = false;

  function update(next: SessionListSnapshot) {
    snapshot = next;
    publish(snapshot);
  }

  async function refresh({ force = false, afterCurrent = false } = {}) {
    if (disposed || (snapshot.blocked && !force)) return;
    if (inFlight) {
      if (force || afterCurrent) queued = { force: force || queued?.force === true };
      if (force && !snapshot.forced) update({ ...snapshot, forced: true });
      return;
    }
    clearTimeout(timer);
    const controller = new AbortController();
    inFlight = controller;
    if (force && !snapshot.forced) update({ ...snapshot, forced: true });
    const outcome = await read(controller.signal);
    if (controller.signal.aborted) return;
    inFlight = undefined;
    const next = queued;
    queued = undefined;
    const forced = next?.force === true;
    if ("sessions" in outcome) {
      update({ sessions: outcome.sessions, error: "", blocked: false, forced });
    } else {
      update({ sessions: outcome.blocked ? undefined : snapshot.sessions, ...outcome, forced });
    }

    if (next && (next.force || !snapshot.blocked)) {
      void refresh(next);
    } else if (!snapshot.blocked && now() < deadline) {
      timer = setTimeout(() => {
        if (now() < deadline) void refresh();
      }, snapshot.error ? 15_000 : 2_000);
    }
  }

  return {
    refresh,
    // Zero stops pending polling, but still fetches once more for sessions created or ended with the reply.
    refreshForTurn(pollWindowMs: number) {
      deadline = now() + pollWindowMs;
      void refresh({ afterCurrent: true });
    },
    dispose() {
      disposed = true;
      clearTimeout(timer);
      inFlight?.abort();
    },
  };
}
