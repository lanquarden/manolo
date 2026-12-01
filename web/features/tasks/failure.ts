// How a failed read or write is worded, in one place for the Tasks and Inbox panels.
//
// The statuses are the shell's `WorkspaceRequestError`; anything else is a transport failure or a timeout, and the legacy
// workspace's wording is kept because these lines are what an owner reads when a response is uncertain:
//   - 401/403: the owner's browser session, not this panel, decides where to go next;
//   - 503: the relay answers it when the agent's worker is unreachable, which is an outage to retry and never an empty list;
//   - a timeout is the request, not Manolo's state, so it must not be reported as a refusal.

import { WorkspaceRequestError } from "@/lib/workspace-api";

export function requestStatus(error: unknown): number | undefined {
  return error instanceof WorkspaceRequestError ? error.status : undefined;
}

export function failure(error: unknown): string {
  const status = requestStatus(error);
  if (status === 401 || status === 403) return "Sign in as an owner and try again.";
  if (status === 503) return "Manolo is unreachable right now. Try again in a moment.";
  if (error instanceof DOMException && error.name === "TimeoutError") return "The request timed out.";
  return status !== undefined ? `Request failed (${status}).` : "Could not complete the request.";
}
