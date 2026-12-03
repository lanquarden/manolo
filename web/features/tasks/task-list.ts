// The Tasks list read, split out because two places in the panel ask for it (the filter effect and a click or poll) and
// because `node --test` loads it directly.
//
// It asks the Next workspace's own Tasks route first and falls back to the retained `/api/tasks` only when the relay says
// that route is not there (404). The query is the one the panel already builds, unchanged, and the body is parsed with the
// same `parseTaskList` the retained route used. A body that does not parse is this route's answer: parsing happens after
// `agentWorkspaceRequest` has chosen a route, so a malformed 200 is never retried on the old one.

import { agentWorkspaceRequest, TASKS_ROUTE } from "../../lib/agent-workspace.ts";
import type { WorkspaceRequestOptions } from "../../lib/workspace-api.ts";
import { parseTaskList, type TaskList } from "./model.ts";

export async function requestTaskList(
  query: string,
  options: WorkspaceRequestOptions = {}
): Promise<TaskList> {
  const payload = await agentWorkspaceRequest<unknown>(TASKS_ROUTE, query, options);
  return parseTaskList(payload);
}
