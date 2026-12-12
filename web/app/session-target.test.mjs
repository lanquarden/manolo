import assert from "node:assert/strict";
import { test } from "node:test";
import { isSessionId, SESSION_PARAM, sessionKey, sessionLink } from "./session-target.ts";

// The link `/?session=<id>`: a delegated work session's own ID, which `/api/sessions/{id}` already authorizes against the
// conversation it was delegated from. Whether that session is still there - and still this conversation's - is the detail
// read's answer, never the URL's.
const SESSION = "a".repeat(64);
const OTHER = "b".repeat(64);
const TASK = "c".repeat(32);

test("a link names a work-session ID, and that is the only value it accepts", () => {
  assert.equal(SESSION_PARAM, "session");
  assert.equal(sessionKey(`?session=${SESSION}`), SESSION);
  // Other parameters beside it, in any order.
  assert.equal(sessionKey(`?theme=dark&session=${SESSION}&x=1`), SESSION);
  assert.equal(sessionKey(`?inbox=task:${TASK}&session=${SESSION}`), SESSION);
  // The session IDs the relay's own route accepts (a digest, or the fixture's `sess-` shape).
  assert.equal(sessionKey("?session=sess-finished"), "sess-finished");
  // A value this build cannot name: not a link at all, so the workspace is left where it was.
  assert.equal(sessionKey(""), undefined);
  assert.equal(sessionKey("?session="), undefined);
  assert.equal(sessionKey("?session=" + "a".repeat(129)), undefined);
  assert.equal(sessionKey("?session=../../etc/passwd"), undefined);
  assert.equal(sessionKey("?session=a%20b"), undefined);
  assert.equal(sessionKey(`?session=${SESSION}\n`), undefined);
  assert.equal(sessionKey(`?other=${SESSION}`), undefined);
});

test("a work-session ID is the shape the relay's route accepts", () => {
  assert.equal(isSessionId(SESSION), true);
  assert.equal(isSessionId("sess-finished"), true);
  assert.equal(isSessionId("a_b-c"), true);
  assert.equal(isSessionId(""), false);
  assert.equal(isSessionId("a".repeat(129)), false);
  assert.equal(isSessionId("a b"), false);
  assert.equal(isSessionId("task:abc"), false);
  assert.equal(isSessionId(undefined), false);
  assert.equal(isSessionId(null), false);
  assert.equal(isSessionId(42), false);
});

test("a repeated session key names the first value this build can open", () => {
  assert.equal(sessionKey(`?session&session=${SESSION}`), SESSION);
  assert.equal(sessionKey(`?session=&session=${SESSION}`), SESSION);
  assert.equal(sessionKey(`?session=short..&session=${SESSION}`), SESSION);
  assert.equal(sessionKey(`?session=${OTHER}&session=${SESSION}`), OTHER);
  assert.equal(sessionKey("?session=short..&session=worse.."), undefined);
});

test("a location that also names a Task is the Task's, and the session key is declined", () => {
  assert.equal(sessionKey(`?task=${TASK}`), undefined);
  assert.equal(sessionKey(`?session=${SESSION}&task=${TASK}`), undefined);
  // A Task value this build cannot read is not a Task link, so the session beside it still names its own detail.
  assert.equal(sessionKey(`?session=${SESSION}&task=short`), SESSION);
});

test("a session link keeps every other parameter and never repeats its own", () => {
  assert.equal(sessionLink("", SESSION), `?session=${SESSION}`);
  assert.equal(sessionLink(`?session=${SESSION}`, SESSION), `?session=${SESSION}`);
  // The Inbox key the owner arrived on survives untouched - this build must not re-encode an address it did not mint.
  assert.equal(sessionLink(`?inbox=task:${TASK}`, SESSION), `?inbox=task:${TASK}&session=${SESSION}`);
  assert.equal(sessionLink(`?theme=dark`, SESSION), `?theme=dark&session=${SESSION}`);
  // Another session's link is replaced, not kept beside the new one: one address names one detail.
  assert.equal(sessionLink(`?session=${OTHER}`, SESSION), `?session=${SESSION}`);
  assert.equal(sessionLink(`?session=${OTHER}&theme=dark&session=${SESSION}`, SESSION), `?theme=dark&session=${SESSION}`);
  // Writing a session retires a Task's key: the two are two execution details, and a press on one is not both.
  assert.equal(sessionLink(`?task=${TASK}`, SESSION), `?session=${SESSION}`);
  assert.equal(sessionLink(`?theme=dark&task=${TASK}&inbox=task:${OTHER}`, SESSION),
    `?theme=dark&inbox=task:${OTHER}&session=${SESSION}`);
  // Closing the detail removes the parameter and leaves the rest - including a Task key this press did not write.
  assert.equal(sessionLink(`?session=${SESSION}`, undefined), "");
  assert.equal(sessionLink(`?theme=dark&session=${SESSION}`, undefined), "?theme=dark");
  assert.equal(sessionLink(`?task=${TASK}&session=${SESSION}`, undefined), `?task=${TASK}`);
  assert.equal(sessionLink("", undefined), "");
});

// Every spelling of the key has to go, not only the one this module writes. `URLSearchParams` reads the first value of a
// key, so a `session` left behind would be answered before the link written after it.
test("a session link strips every decoded session key and keeps the bytes beside it", () => {
  assert.equal(sessionLink("?session", SESSION), `?session=${SESSION}`);
  assert.equal(sessionKey(sessionLink("?session", SESSION)), SESSION, "a bare `session` beside the new link must not win it back");
  assert.equal(sessionLink(`?%73ession=${OTHER}`, SESSION), `?session=${SESSION}`);
  assert.equal(sessionKey(sessionLink(`?%73ession=${OTHER}`, SESSION)), SESSION, "an escaped key must not outrank the link it replaced");
  assert.equal(sessionLink(`?session&%73ession=${OTHER}&session=${SESSION}&theme=dark`, SESSION), `?theme=dark&session=${SESSION}`);
  assert.equal(sessionLink(`?theme=dark&session=${SESSION}&%73ession=${OTHER}&session`, SESSION), `?theme=dark&session=${SESSION}`);
  assert.equal(sessionLink(`?session&%73ession=${OTHER}&theme=dark`, undefined), "?theme=dark");
  assert.equal(sessionLink(`?session=&session=${OTHER}`, SESSION), `?session=${SESSION}`);
  // Only the exact decoded key is ours: another case, a `+` (a space, not a session) and the parameters that merely start
  // with the same letters are somebody else's, and their encoding is never rewritten.
  assert.equal(sessionLink(`?%73ESSION=${OTHER}`, SESSION), `?%73ESSION=${OTHER}&session=${SESSION}`);
  assert.equal(sessionLink(`?sessio+n=${OTHER}`, SESSION), `?sessio+n=${OTHER}&session=${SESSION}`);
  assert.equal(sessionLink(`?sessionlist=1&sessions=2`, SESSION), `?sessionlist=1&sessions=2&session=${SESSION}`);
  // A key that cannot be decoded is not guessed at: it stays byte for byte, and it is not the session key.
  assert.equal(sessionLink(`?%zz=1&session=${OTHER}`, SESSION), `?%zz=1&session=${SESSION}`);
  assert.equal(sessionLink("?%zz=1", SESSION), `?%zz=1&session=${SESSION}`);
});
