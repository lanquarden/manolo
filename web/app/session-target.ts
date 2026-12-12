// The workspace's link into one delegated **work session** - the branch summary a Chat turn returned: `/?session=<id>`,
// where the value is the ID `/api/sessions/{id}` already authorizes against the originating conversation. It is the second
// authorized execution detail, beside the Task's `?task=`: a work session is quick work that never became a Task, so it has
// its own durable record, its own detail and its own link rather than a second transcript on the Task route.
//
// The ID is a capability, not a filter: the relay resolves the owner and the worker re-checks the session against the
// conversation it was delegated from, so this module decides only whether the address bar names something this build can
// ask for. Whether that session is still there - or is still this conversation's to read - is the detail read's answer, and
// a link to one that is gone is reported as not available rather than reconstructed from the address bar.
//
// Parsed here, in the app shell, because the tab (and therefore the detail) the owner is on is shell state. The same rule
// the Inbox key and the Task link follow: the URL carries an ID, never a selection, so a history entry that merely keeps an
// old `?session=` is not proof the owner asked for it now.
//
// One address names one execution. A location that also names a Task detail is that Task's surface - the Task is the
// stronger link and the one the shell answers - so this module declines the session key and leaves the address untouched;
// Back out of the Task then leaves the session's own address, which is the surface it now names.

import { linkSearch, SESSION_PARAM, TASK_PARAM } from "./link-param.ts";
import { taskKey } from "./task-target.ts";

export { SESSION_PARAM };

// The shape `/api/sessions/{id}` accepts, and the shape the relay forwards: a work session's own ID. Strict on purpose -
// anything else is not a link this build can open.
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;

// Whether a value is a work-session ID at all: the one shape a link, a selection or a sender's request may name.
export function isSessionId(value: unknown): value is string {
  return typeof value === "string" && SESSION_ID.test(value);
}

// The work session a location names, or `undefined` when it names nothing this build can open. A value it cannot read is not
// a link - opening Conversations for it would claim the address bar said something it did not - and a repeated key names
// the first value this build can open, because only one value can be the session's ID.
export function sessionKey(search: string): string | undefined {
  if (taskKey(search) !== undefined) return undefined;
  return new URLSearchParams(search).getAll(SESSION_PARAM).find(isSessionId);
}

// The search a location should carry for one work session, or for none. The other execution key goes with it: a read
// through the Task detail is not the session's, and a press on one link is not two details. Every unrelated parameter is
// kept byte for byte - the Inbox key beside it is the link the owner arrived on, and re-encoding it would change an address
// nobody asked to change. Closing the link (no `id`) leaves the other key alone: this only retires the spelling it writes.
export function sessionLink(search: string, id: string | undefined): string {
  return linkSearch(
    search,
    id === undefined ? [SESSION_PARAM] : [SESSION_PARAM, TASK_PARAM],
    SESSION_PARAM,
    id
  );
}
