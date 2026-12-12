// The workspace's one link into a Task execution detail: `/?task=<taskId>`, where the value is the ledger's own Task ID
// (32 hex) - the same ID `/api/tasks/{id}` and `/api/tasks/{id}?details=1` already authorize against the owner's scope.
//
// A Task ID is a capability, not a filter: the relay resolves the owner and the worker re-checks the scope on the ledger
// before it reads anything, so this module only decides whether the address bar names something this build can ask for.
// Whether that Task is still there is the detail read's answer - a link to a Task the ledger no longer holds is reported as
// not available rather than reconstructed from the address bar.
//
// Parsed here, in the app shell, because the tab (and therefore the detail) the owner is on is shell state: a panel that
// read `location` would be a second owner of the same navigation.
//
// The same rule the Inbox key follows: the URL carries an ID, never a selection - a history entry that merely keeps an old
// `?task=` is not proof that the owner asked for it now. The shell answers a location only when the Task it names differs
// from the one it already answered.
//
// It is one of the workspace's two execution links. The other is `?session=` (see `session-target.ts`, a delegated work
// session): a location names one detail, so writing either link retires the other's key, and an address that still carries
// both on arrival is the Task's - it is the stronger link and the one the shell answers.

import { linkSearch, SESSION_PARAM, TASK_PARAM } from "./link-param.ts";

export { TASK_PARAM };

// Strict on purpose: a Task ID is the ledger's own lowercase 32-hex ID. Anything else is not a link this build can open.
const TASK_ID = /^[0-9a-f]{32}$/;

// The Task a location names, or `undefined` when it names nothing this build can open. A malformed value is not a link -
// opening the Tasks tab for it would claim the address bar said something it did not. A parameter carried more than once
// names the first value this build can open: only one value can be the ledger's Task ID, and an address that also carries a
// value it cannot read (an empty one, an older build's bare `task`, a truncated ID) still names the Task beside it.
export function taskKey(search: string): string | undefined {
  return new URLSearchParams(search).getAll(TASK_PARAM).find(isTaskId);
}

// Whether a value is a Task ID at all: the one shape a link, a selection or a sender's request may name.
export function isTaskId(value: unknown): value is string {
  return typeof value === "string" && TASK_ID.test(value);
}

// The search a location should carry for one Task detail, or for none. Every other parameter is kept byte for byte - the
// Inbox key beside it is the same link the owner arrived on, and re-encoding it would change an address nobody asked to
// change - and every `task` key is replaced rather than repeated, however it is spelled: `URLSearchParams` reads the first
// value of a key, so a `?task` with no `=` (or a `%74ask=` an earlier build could leave behind) would be answered before the
// one this link writes, and the link would reopen the Task it was meant to replace. Writing a Task retires a work session's
// key beside it (`session-target.ts`): one address names one execution detail. Closing the Task leaves a session key alone.
export function taskLink(search: string, id: string | undefined): string {
  return linkSearch(
    search,
    id === undefined ? [TASK_PARAM] : [TASK_PARAM, SESSION_PARAM],
    TASK_PARAM,
    id
  );
}
