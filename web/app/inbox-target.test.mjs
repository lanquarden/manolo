import assert from "node:assert/strict";
import { test } from "node:test";
import { inboxKey, INBOX_PARAM } from "./inbox-target.ts";

// The link `/?inbox=<cardKey>`: the parameter is a key the Inbox already mints, and this module decides only whether the
// address bar names one of those two shapes. Whether the Inbox holds that row is the Inbox's answer, not the URL's.
const TASK = "a".repeat(32);

test("a link names a card key, and the two shapes are the only ones it accepts", () => {
  assert.equal(INBOX_PARAM, "inbox");
  assert.equal(inboxKey(`?inbox=task:${TASK}`), `task:${TASK}`);
  assert.equal(inboxKey(`?inbox=chat:${"b".repeat(64)}`), `chat:${"b".repeat(64)}`);
  // Other parameters beside it, in any order.
  assert.equal(inboxKey(`?theme=dark&inbox=task:${TASK}&x=1`), `task:${TASK}`);
  // A key this build cannot name: not a link at all, so the workspace is left exactly where it was.
  assert.equal(inboxKey(""), undefined);
  assert.equal(inboxKey("?inbox="), undefined);
  assert.equal(inboxKey("?inbox=task:short"), undefined);
  assert.equal(inboxKey("?inbox=task:../../etc/passwd"), undefined);
  assert.equal(inboxKey("?inbox=chat:"), undefined);
  assert.equal(inboxKey("?inbox=note:abc"), undefined);
  assert.equal(inboxKey(`?inbox=${TASK}`), undefined, "a bare id is not a card key");
  assert.equal(inboxKey(`?inbox=task:${TASK}\n`), undefined);
});
