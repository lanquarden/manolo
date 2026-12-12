import assert from "node:assert/strict";
import { test } from "node:test";
import { isTaskId, TASK_PARAM, taskKey, taskLink } from "./task-target.ts";

// The link `/?task=<taskId>`: the Task ID is the ledger's own, and this module decides only whether the address bar names
// one. Whether that Task is still there (or was ever this owner's) is the authorized detail read's answer, not the URL's.
const TASK = "a".repeat(32);
const OTHER = "b".repeat(32);

test("a link names a Task ID, and that is the only value it accepts", () => {
  assert.equal(TASK_PARAM, "task");
  assert.equal(taskKey(`?task=${TASK}`), TASK);
  // Other parameters beside it, in any order.
  assert.equal(taskKey(`?theme=dark&task=${TASK}&x=1`), TASK);
  assert.equal(taskKey(`?inbox=task:${OTHER}&task=${TASK}`), TASK);
  // A value this build cannot name: not a link at all, so the workspace is left exactly where it was.
  assert.equal(taskKey(""), undefined);
  assert.equal(taskKey("?task="), undefined);
  assert.equal(taskKey("?task=" + "a".repeat(31)), undefined);
  assert.equal(taskKey("?task=" + "a".repeat(33)), undefined);
  assert.equal(taskKey(`?task=${TASK.toUpperCase()}`), undefined);
  assert.equal(taskKey("?task=../../etc/passwd"), undefined);
  assert.equal(taskKey(`?task=%20${TASK}`), undefined);
  assert.equal(taskKey(`?task=${TASK}\n`), undefined);
  assert.equal(taskKey(`?other=${TASK}`), undefined);
});

test("a Task ID is exactly the ledger's 32 lowercase hex characters", () => {
  assert.equal(isTaskId(TASK), true);
  assert.equal(isTaskId(OTHER), true);
  assert.equal(isTaskId("a".repeat(31)), false);
  assert.equal(isTaskId("A".repeat(32)), false);
  assert.equal(isTaskId(`task:${TASK}`), false);
  assert.equal(isTaskId(undefined), false);
  assert.equal(isTaskId(null), false);
  assert.equal(isTaskId(42), false);
});

test("a Task link keeps every other parameter and never repeats its own", () => {
  // Nothing else in the address: the parameter alone, with its `?`.
  assert.equal(taskLink("", TASK), `?task=${TASK}`);
  assert.equal(taskLink(`?task=${TASK}`, TASK), `?task=${TASK}`);
  // The Inbox key the owner arrived on survives untouched - this build must not re-encode an address it did not mint.
  assert.equal(taskLink(`?inbox=task:${OTHER}`, TASK), `?inbox=task:${OTHER}&task=${TASK}`);
  assert.equal(taskLink(`?theme=dark&inbox=task:${OTHER}`, TASK), `?theme=dark&inbox=task:${OTHER}&task=${TASK}`);
  // Another Task's link is replaced, not kept beside the new one: one address names one detail.
  assert.equal(taskLink(`?task=${OTHER}`, TASK), `?task=${TASK}`);
  assert.equal(taskLink(`?task=${OTHER}&inbox=chat:abc&task=${TASK}`, TASK), `?inbox=chat:abc&task=${TASK}`);
  // Closing the detail removes the parameter and leaves the rest: back on the list, the Inbox link is still the link.
  assert.equal(taskLink(`?task=${TASK}`, undefined), "");
  assert.equal(taskLink(`?inbox=task:${OTHER}&task=${TASK}`, undefined), `?inbox=task:${OTHER}`);
  assert.equal(taskLink("", undefined), "");
  // The other execution link is retired when a Task is written: one address names one detail. Closing the Task leaves a
  // work session's key alone - this only retires the key it writes.
  assert.equal(taskLink("?session=sess-finished", TASK), `?task=${TASK}`);
  assert.equal(taskLink(`?theme=dark&session=sess-finished&task=${OTHER}`, TASK), `?theme=dark&task=${TASK}`);
  assert.equal(taskLink("?session=sess-finished", undefined), "?session=sess-finished");
});

// Every spelling of the key has to go, not only the one this module writes. `URLSearchParams` reads the first value of a
// key, so a `task` left behind is answered before the link written after it: the address would reopen the Task the link was
// minted to replace, or - for a bare `task`, read as an empty value - none at all.
test("a Task link strips every decoded task key and keeps the bytes beside it", () => {
  // The two shapes an address can carry that `URLSearchParams` still reads as `task`: a part with no `=`, and an escaped key.
  assert.equal(taskLink("?task", TASK), `?task=${TASK}`);
  assert.equal(taskKey(taskLink("?task", TASK)), TASK, "a bare `task` beside the new link must not win it back");
  assert.equal(taskLink(`?%74ask=${OTHER}`, TASK), `?task=${TASK}`);
  assert.equal(taskKey(taskLink(`?%74ask=${OTHER}`, TASK)), TASK, "an escaped key must not outrank the link it was replaced by");
  // Repeated, mixed with other parameters, in any order, and from either direction.
  assert.equal(taskLink(`?task&%74ask=${OTHER}&task=${TASK}&theme=dark`, TASK), `?theme=dark&task=${TASK}`);
  assert.equal(taskLink(`?theme=dark&task=${TASK}&%74ask=${OTHER}&task`, TASK), `?theme=dark&task=${TASK}`);
  // Closing the detail strips them too: the address stops naming any Task, whatever the spelling.
  assert.equal(taskLink(`?task&%74ask=${OTHER}&theme=dark`, undefined), "?theme=dark");
  assert.equal(taskLink(`?task=&task=${OTHER}`, TASK), `?task=${TASK}`);
  // Only the exact decoded key is ours: another case, a `+` (a space, not a task) and the parameters that merely start with
  // the same letters are somebody else's, and their encoding is never rewritten.
  assert.equal(taskLink(`?%74ASK=${OTHER}`, TASK), `?%74ASK=${OTHER}&task=${TASK}`);
  assert.equal(taskLink(`?ta+sk=${OTHER}`, TASK), `?ta+sk=${OTHER}&task=${TASK}`);
  assert.equal(taskLink(`?inbox=task:${OTHER}&tasklist=1&tasks=2`, TASK), `?inbox=task:${OTHER}&tasklist=1&tasks=2&task=${TASK}`);
  assert.equal(taskLink(`?text=a+b&%74ask=${OTHER}`, TASK), `?text=a+b&task=${TASK}`);
  // A key that cannot be decoded is not guessed at: it stays byte for byte, and it is not the Task key.
  assert.equal(taskLink(`?%zz=1&task=${OTHER}`, TASK), `?%zz=1&task=${TASK}`);
  assert.equal(taskLink("?%zz=1", TASK), `?%zz=1&task=${TASK}`);
});

// A repeated parameter names the first value this build can open: an address nobody may read (a bare `task`, an empty
// value, a truncated ID) beside the ledger's ID still names that Task, and two readable IDs keep the first.
test("a repeated task key names the first value this build can open", () => {
  assert.equal(taskKey(`?task&task=${TASK}`), TASK);
  assert.equal(taskKey(`?task=&task=${TASK}`), TASK);
  assert.equal(taskKey(`?task=short&task=${TASK}`), TASK);
  assert.equal(taskKey(`?task=${OTHER}&task=${TASK}`), OTHER);
  assert.equal(taskKey("?task=short&task=worse"), undefined);
});
