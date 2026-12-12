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

export const TASK_PARAM = "task";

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

// The key of one `&`-separated part of a query string, decoded the way `URLSearchParams` decodes a key: `+` is a space and
// percent-escapes are UTF-8. A part that does not decode - a stray `%` - is not the key it looks like, so it is treated as
// an unrelated parameter rather than guessed at, and `undefined` means "not ours".
function partKey(part: string): string | undefined {
  const at = part.indexOf("=");
  const raw = at === -1 ? part : part.slice(0, at);
  try {
    return decodeURIComponent(raw.replace(/\+/g, " "));
  } catch {
    return undefined;
  }
}

// The search a location should carry for one Task detail, or for none. Every other parameter is kept byte for byte - the
// Inbox key beside it is the same link the owner arrived on, and re-encoding it would change an address nobody asked to
// change - and every `task` key is replaced rather than repeated, however it is spelled: `URLSearchParams` reads the first
// value of a key, so a `?task` with no `=` (or a `%74ask=` an earlier build could leave behind) would be answered before the
// one this link writes, and the link would reopen the Task it was meant to replace.
export function taskLink(search: string, id: string | undefined): string {
  const body = search.startsWith("?") ? search.slice(1) : search;
  const rest = body.split("&").filter(part => part !== "" && partKey(part) !== TASK_PARAM);
  if (id !== undefined) rest.push(`${TASK_PARAM}=${id}`);
  return rest.length > 0 ? `?${rest.join("&")}` : "";
}
