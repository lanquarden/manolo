import assert from "node:assert/strict";
import { test } from "node:test";
import {
  capabilitiesLink, capabilitiesTarget, isBlueprintId, sectionTarget,
} from "./capabilities-target.ts";

const REV = "a".repeat(64);

test("sectionTarget parses validated workspace section deep links", () => {
  assert.equal(sectionTarget("?section=activity"), "activity");
  assert.equal(sectionTarget("?section=tasks"), "tasks");
  // The Inbox tab's own section: the surface, and no card (`?inbox=` names a row; this names the tab).
  assert.equal(sectionTarget("?section=inbox"), "inbox");
  assert.equal(sectionTarget("?section=capabilities&blueprint=impl"), "capabilities");
  assert.equal(sectionTarget("?section=unknown"), undefined);
  assert.equal(sectionTarget(""), undefined);
});

test("capabilitiesTarget parses section=capabilities with validated blueprint and revision", () => {
  assert.deepEqual(capabilitiesTarget("?section=capabilities&blueprint=impl"), { blueprint: "impl" });
  assert.deepEqual(capabilitiesTarget(`?section=capabilities&blueprint=review-1&revision=${REV}`), {
    blueprint: "review-1",
    revision: REV,
  });
  assert.deepEqual(capabilitiesTarget("?section=capabilities"), {});
  assert.deepEqual(capabilitiesTarget("?section=capabilities&blueprint=../bad&revision=short"), {});
  assert.equal(capabilitiesTarget("?task=" + "a".repeat(32)), undefined);
  assert.equal(capabilitiesTarget("?blueprint=impl"), undefined);
});

test("capabilitiesLink builds safe deep links and rejects malformed ids", () => {
  assert.equal(capabilitiesLink("impl"), "?section=capabilities&blueprint=impl");
  assert.equal(capabilitiesLink("review", REV), `?section=capabilities&blueprint=review&revision=${REV}`);
  assert.equal(capabilitiesLink("review", "not-a-hash"), "?section=capabilities&blueprint=review");
  assert.equal(capabilitiesLink("../etc"), undefined);
  assert.equal(isBlueprintId("impl-1"), true);
  assert.equal(isBlueprintId("Bad_Id"), false);
});
