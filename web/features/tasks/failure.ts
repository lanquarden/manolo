// How a failed read or write is worded, in one place for the Tasks and Inbox panels.
//
// The wording itself is the workspace's (`failureMessage` in `@/lib/workspace-api`), because the same four causes - an
// ended sign-in, a refusal, an unreachable worker, a request that never arrived - are what every panel has to say
// something about, and the legacy workspace's lines are kept:
//   - 401/403: the owner's browser session, not this panel, decides where to go next;
//   - expired: the shell shows the sign-in prompt, and this line names the same cause where the panel failed;
//   - 503: the relay answers it when the agent's worker is unreachable, which is an outage to retry and never an empty list;
//   - a transport failure or a timeout is the request, not Manolo's state, so it must not be reported as a refusal.
//
// Nothing here decides what a failure did to the work: that is `requestVerdict` in the shared module.

import { failureMessage, requestCode, requestStatus } from "@/lib/workspace-api";

export { requestCode, requestStatus };

export function failure(error: unknown): string {
  return failureMessage(error);
}
