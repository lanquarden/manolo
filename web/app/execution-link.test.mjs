import assert from "node:assert/strict";
import { test } from "node:test";
import { executionLinks, namesExecution } from "./execution-link.ts";
import { sessionLink } from "./session-target.ts";
import { taskLink } from "./task-target.ts";

// The two execution links as one rule: `?task=<taskId>` and `?session=<sessionId>`. What the shell has answered, and which
// tab an address names, are decided from the address alone - so a write that retires the other key must be read back from
// the address it left, not from the link it started with.
const SESSION = "a".repeat(64);
const OTHER = "b".repeat(64);
const TASK = "c".repeat(32);
const OTHER_TASK = "d".repeat(32);
const CARD = `chat:${"e".repeat(32)}`;

test("an address names one execution detail, and a Task outranks a session", () => {
  assert.deepEqual(executionLinks(""), {});
  assert.deepEqual(executionLinks(`?task=${TASK}`), { task: TASK });
  assert.deepEqual(executionLinks(`?session=${SESSION}`), { session: SESSION });
  assert.deepEqual(executionLinks(`?theme=dark&session=${SESSION}&inbox=${CARD}`), { session: SESSION });
  // Two execution keys on one address is the Task's: it is the stronger link, and the session beside it is declined.
  assert.deepEqual(executionLinks(`?session=${SESSION}&task=${TASK}`), { task: TASK });
  // A value this build cannot read is not a link, so it names nothing and neither does the key alone.
  assert.deepEqual(executionLinks("?session=&task=short"), {});
});

test("writing a link answers the address it left, so the key it displaced answers on Back", () => {
  // The press that opens a work session from a Task leaves `?session=` and retires `?task=`: the shell must record that the
  // Task is no longer the detail this address names. Otherwise Back to the Task's own entry - which still names it - looks
  // like a location already handled, and the owner stays on the transcript tab instead of returning to the Task.
  assert.deepEqual(executionLinks(sessionLink(`?task=${TASK}`, SESSION)), { session: SESSION });
  // The same in the other direction: a Task press retires the session key, and Back to the session's entry must answer.
  assert.deepEqual(executionLinks(taskLink(`?session=${SESSION}`, TASK)), { task: TASK });
  // Closing a detail answers the address it leaves too, including the other link's key when it is still the one named.
  assert.deepEqual(executionLinks(sessionLink(`?task=${TASK}&session=${SESSION}`, undefined)), { task: TASK });
  assert.deepEqual(executionLinks(taskLink(`?session=${SESSION}&task=${TASK}`, undefined)), { session: SESSION });
  // A rewrite replaces another session's link rather than keeping it beside the new one.
  assert.deepEqual(executionLinks(sessionLink(`?session=${OTHER}`, SESSION)), { session: SESSION });
  assert.deepEqual(executionLinks(taskLink(`?task=${OTHER_TASK}`, TASK)), { task: TASK });
});

test("an Inbox card beside an execution detail never names the tab", () => {
  // The card is the link the owner arrived on, and every execution link beside it outranks it - including one the Inbox did
  // not write, so reloading `/?inbox=...&session=...` opens the transcript it names rather than the Inbox tab.
  assert.equal(namesExecution(`?inbox=${CARD}&session=${SESSION}`), true);
  assert.equal(namesExecution(`?inbox=task:${TASK}&task=${TASK}`), true);
  assert.equal(namesExecution(`?inbox=${CARD}`), false);
  assert.equal(namesExecution("?theme=dark"), false);
  assert.equal(namesExecution(""), false);
  // A malformed execution value names no detail, so the card is the only link the address carries.
  assert.equal(namesExecution(`?inbox=${CARD}&session=short..`), false);
});
