// The one read behind the sidebar badges. It mirrors `sessions-api.ts`: neither the owner nor the agent is sent, because the
// same-origin relay takes both from its authenticated session, and a failure is described in the words the owner will read
// next to the rest of the workspace.

import { WorkspaceRequestError, workspaceRequest } from "@/lib/workspace-api";
import { COUNTS_PATH, parseWorkspaceCounts, type CountsOutcome } from "./counts";

function statusOf(error: unknown): number | undefined {
  return error instanceof WorkspaceRequestError ? error.status : undefined;
}

function failure(error: unknown): string {
  if (error instanceof DOMException && error.name === "TimeoutError") return "The request timed out.";
  const status = statusOf(error);
  if (status === 401 || status === 403) return "Sign in as an owner and try again.";
  if (status === 503) return "Manolo is unreachable right now.";
  return status !== undefined ? `Request failed (${status}).` : "Could not read the workspace counts.";
}

// A relay that does not have this feature (404/405/501) and one that cannot reach the pod (503) both leave the counts
// unknown. Neither is a zero: the badge is withheld and the reason is kept for the panels that explain an outage.
export async function requestWorkspaceCounts(signal: AbortSignal): Promise<CountsOutcome> {
  try {
    const payload = await workspaceRequest<unknown>(COUNTS_PATH, { signal });
    return { counts: parseWorkspaceCounts(payload) };
  } catch (error) {
    const status = statusOf(error);
    return {
      error: status === 404 || status === 405 || status === 501
        ? "Counts are not available on this relay."
        : failure(error),
    };
  }
}
