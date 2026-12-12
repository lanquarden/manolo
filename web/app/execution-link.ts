// The one place the workspace's two execution links meet: `?task=<taskId>` (`task-target.ts`) and `?session=<sessionId>`
// (`session-target.ts`). An address names at most one of them - `sessionKey` declines a session key beside a Task, because
// the Task is the stronger link - so this module answers the two questions the shell asks about a location as a whole:
//
//   * which execution detail it names, so an Inbox card beside it is kept and reached by the Inbox tab rather than taking
//     the tab the detail is on;
//   * which keys the shell has answered once a link has rewritten the address. A write retires the other key, and the
//     entry that write displaced must answer again on Back - it is not a location the shell already handled.
//
// Read here rather than in the shell so the precedence (a Task outranks a session) is one rule, asserted beside the two
// modules that define the keys themselves.

import { sessionKey } from "./session-target.ts";
import { taskKey } from "./task-target.ts";

// The execution keys a location names. At most one is set: an address that names a Task is that Task's, and the session
// key beside it is not this build's to answer.
export type ExecutionLinks = { task?: string; session?: string };

export function executionLinks(search: string): ExecutionLinks {
  const task = taskKey(search);
  if (task !== undefined) return { task };
  const session = sessionKey(search);
  return session === undefined ? {} : { session };
}

// Whether an address names an execution detail at all - the test an Inbox link uses before it takes the tab.
export function namesExecution(search: string): boolean {
  return taskKey(search) !== undefined || sessionKey(search) !== undefined;
}
