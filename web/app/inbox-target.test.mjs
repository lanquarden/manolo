import assert from "node:assert/strict";
import { test } from "node:test";
import { inboxKey, inboxLinkRequest, INBOX_LINK_EVENT, INBOX_PARAM, isInboxKey } from "./inbox-target.ts";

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

// The one thing a location cannot say: "this is the same link again". A repeat press names the key the address bar already
// names, so the sender says it in the document - and a request is held to exactly the shape a location is, so a request that
// names nothing this build can open changes nothing.
test("a sender's explicit request names a card key, and only that shape is taken", () => {
  assert.equal(INBOX_LINK_EVENT, "manolo:inbox-link");
  assert.equal(inboxLinkRequest({ key: `task:${TASK}` }), `task:${TASK}`);
  assert.equal(inboxLinkRequest({ key: `chat:${"b".repeat(64)}` }), `chat:${"b".repeat(64)}`);
  assert.equal(inboxLinkRequest({ key: `task:${TASK}`, extra: 1 }), `task:${TASK}`);
  // The shapes the module refuses from an address bar it refuses from a request too.
  assert.equal(inboxLinkRequest({ key: "task:short" }), undefined);
  assert.equal(inboxLinkRequest({ key: `task:${TASK}\n` }), undefined);
  assert.equal(inboxLinkRequest({ key: "note:abc" }), undefined);
  assert.equal(inboxLinkRequest({}), undefined);
  assert.equal(inboxLinkRequest(undefined), undefined);
  assert.equal(inboxLinkRequest(null), undefined);
  assert.equal(inboxLinkRequest(`task:${TASK}`), undefined, "the detail is an object, not the key itself");
  assert.equal(isInboxKey(`task:${TASK}`), true);
  assert.equal(isInboxKey("task:short"), false);
  assert.equal(isInboxKey(undefined), false);
});
