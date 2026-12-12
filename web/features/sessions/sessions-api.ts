import { failureMessage, isSignInExpired, requestStatus, workspaceRequest } from "@/lib/workspace-api";
import { parseSessionList, SESSIONS_PATH, toSessionSummary, type SessionListOutcome, type SessionSummary } from "./session-list";

type TranscriptRow = { role: string; text: string };
export type SessionDetail = { title: string; summary: SessionSummary | null; rows: TranscriptRow[]; status: string };

// Neither read supplies an owner or agent. The same-origin relay takes both from its existing authenticated session.
function detailFailure(error: unknown): string {
  const status = requestStatus(error);
  if (status === 404) return "This session is no longer available.";
  if (status === 401 || status === 403) return "Sign in as an owner and try again.";
  // An ended sign-in is not retryable from here: the shell's prompt owns that, so this line does not offer a refresh.
  if (isSignInExpired(error)) return failureMessage(error);
  // This detail's own control says Refresh: an unreachable worker or a timeout is retried there, not in a list this pane
  // does not show.
  return `${failureMessage(error)} Use “Refresh” to try again.`;
}

// Neither read supplies an owner or agent. The same-origin relay takes both from its existing authenticated session.
export async function requestSessions(signal: AbortSignal): Promise<SessionListOutcome> {
  try {
    const payload = await workspaceRequest<{ sessions?: unknown }>(SESSIONS_PATH, { signal });
    return { sessions: parseSessionList(payload) };
  } catch (error) {
    const status = requestStatus(error);
    const unavailable = status === 404 || status === 405 || status === 501;
    // An ended sign-in leaves nothing to list and nothing to retry: the same blocking treatment as a refused session.
    const denied = status === 401 || status === 403 || isSignInExpired(error);
    return {
      error: unavailable ? "Sessions are not available on this relay."
        : denied ? failureMessage(error)
        : `${failureMessage(error)} Use “Refresh sessions” to try again.`,
      blocked: unavailable || denied,
    };
  }
}

export function emptySessionDetail(status: string): SessionDetail {
  return { title: "Session", summary: null, rows: [], status };
}

export async function requestSession(id: string, signal: AbortSignal): Promise<SessionDetail> {
  try {
    const payload = await workspaceRequest<{ session?: unknown }>(`${SESSIONS_PATH}/${encodeURIComponent(id)}`, { signal });
    const summary = toSessionSummary(payload?.session);
    if (summary.id !== id) throw new Error("Unexpected session ID");
    const transcript = (payload.session as { transcript?: unknown }).transcript;
    if (!Array.isArray(transcript)) throw new Error("Unexpected session response.");
    const rows = transcript.map((entry) => {
      const row = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : undefined;
      if (!row || typeof row.role !== "string" || typeof row.text !== "string") throw new Error("Unexpected session response.");
      return { role: row.role, text: row.text };
    });
    return { title: summary.title, summary, rows, status: rows.length ? "" : "No transcript yet." };
  } catch (error) {
    return emptySessionDetail(detailFailure(error));
  }
}
