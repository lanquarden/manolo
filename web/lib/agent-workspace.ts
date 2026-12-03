// The Next workspace's own read surface, and the one rule for a relay that predates it.
//
// The workspace asks `/api/agent-workspace/v1/*` first, because that is the route surface this workspace owns. A relay
// deployed before that surface existed answers the read with a plain 404, and that one answer is the only reason to repeat
// it on the retained route (`/api/workspace/counts`, `/api/tasks`) with the same query.
//
// Everything else is an answer about this read, and a second route must not hide it: a challenge or the relay's own
// 401/403 (`SignInExpiredError` / `WorkspaceRequestError`), an unreachable worker (503), any other status, a transport
// failure, a timeout, and an abort. A body that does not parse is also this route's answer - the parsers run after the
// route decision, in the feature modules that own them - so a malformed 200 is never retried elsewhere either.

import { requestStatus, workspaceRequest, type WorkspaceRequestOptions } from "./workspace-api.ts";

export const AGENT_WORKSPACE_PREFIX = "/api/agent-workspace/v1";

export type WorkspaceRoutePair = {
  // The route this workspace asks for first.
  readonly path: string;
  // The route the same read used before this surface existed.
  readonly fallbackPath: string;
};

export const COUNTS_ROUTE: WorkspaceRoutePair = {
  path: `${AGENT_WORKSPACE_PREFIX}/counts`,
  fallbackPath: "/api/workspace/counts",
};

export const TASKS_ROUTE: WorkspaceRoutePair = {
  path: `${AGENT_WORKSPACE_PREFIX}/tasks`,
  fallbackPath: "/api/tasks",
};

// `query` is the already-encoded query string both routes share, so the fallback asks for exactly what the first read did.
export async function agentWorkspaceRequest<T>(
  route: WorkspaceRoutePair,
  query = "",
  options: WorkspaceRequestOptions = {}
): Promise<T> {
  const suffix = query ? `?${query}` : "";
  try {
    return await workspaceRequest<T>(`${route.path}${suffix}`, options);
  } catch (error) {
    // Only "this relay does not have that route". A 404 from the retained route is returned to the caller as that route's
    // own answer.
    if (requestStatus(error) !== 404) throw error;
    // The fallback is the same read: a signal that ended between the two attempts cancels it rather than issuing a
    // request nobody is waiting for.
    options.signal?.throwIfAborted();
    return workspaceRequest<T>(`${route.fallbackPath}${suffix}`, options);
  }
}
