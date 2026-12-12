// The two hashes a Task can record, from the wire to the fact lines the owner reads.
//
// A Task row's `blueprint.revision` is the resolved revision: for a create that pinned a sealed snapshot it is the
// snapshot's own digest, which also covers the resolved profile values, and for a legacy text Blueprint it is the catalog
// revision the row kept. The *requested* catalog revision is a different fact, recorded in the sealed snapshot only when
// the create named one. These cases pin them apart on both sides of the browser: the parser keeps what the detail route
// sent and invents nothing, and only the detail's fact lines print them - a Quick view built from a list row does not.

import assert from "node:assert/strict";
import { test } from "node:test";
import { parseTask, parseTaskDetail, taskFactLines } from "./model.ts";

const TASK = "a".repeat(32);
const RESOLVED = "b".repeat(64);
const REQUESTED = "c".repeat(64);

const row = (overrides = {}) =>
  parseTask({ id: TASK, title: "Pinned task", status: "running", scheduled: false, ...overrides });

test("a detail keeps the requested catalog revision beside the resolved revision, and a row without one keeps none", () => {
  const pinned = row({ blueprint: { id: "general", revision: RESOLVED, catalogRevision: REQUESTED } });
  assert.ok(pinned);
  assert.deepEqual(pinned.blueprint, { id: "general", revision: RESOLVED, catalogRevision: REQUESTED });

  // An unpinned or legacy row carries one hash, and the parser does not fill the second in.
  const unpinned = row({ blueprint: { id: "general", revision: RESOLVED } });
  assert.ok(unpinned);
  assert.equal(Object.hasOwn(unpinned.blueprint ?? {}, "catalogRevision"), false);

  // A value that is not text is not a revision: it is dropped rather than rendered.
  const malformed = row({ blueprint: { id: "general", revision: RESOLVED, catalogRevision: 7 } });
  assert.ok(malformed);
  assert.equal(Object.hasOwn(malformed.blueprint ?? {}, "catalogRevision"), false);

  // The detail route is the same row plus the detail-only fields; the hashes survive it.
  const detail = parseTaskDetail({
    task: { id: TASK, title: "Pinned task", status: "running", scheduled: false, input: "Do the work.",
      items: [], progress: [], blueprint: { id: "general", revision: RESOLVED, catalogRevision: REQUESTED } },
    transcript: [],
  });
  assert.deepEqual(detail.task.blueprint, { id: "general", revision: RESOLVED, catalogRevision: REQUESTED });
});

test("only the detail's fact lines print the revisions, and each line says which hash it is", () => {
  const pinned = row({
    blueprint: { id: "general", revision: RESOLVED, catalogRevision: REQUESTED },
    profile: { id: "deep", model: "fixture-deep", thinkingLevel: "high" },
  });
  assert.ok(pinned);

  // The Quick view's facts are the shared shape: a list row has no requested revision, and this build does not print a
  // revision into the one-line facts the list and the detail both read.
  const quick = taskFactLines(pinned);
  assert.ok(quick.includes("Blueprint: general"));
  assert.equal(quick.some((line) => line.includes(RESOLVED) || line.includes(REQUESTED)), false);

  const detail = taskFactLines(pinned, { revisions: true });
  assert.ok(detail.includes("Blueprint: general"));
  assert.ok(detail.includes(`Blueprint revision: ${RESOLVED}`));
  assert.ok(detail.includes(`Requested catalog revision: ${REQUESTED}`));
  assert.ok(detail.includes("Profile: deep · fixture-deep · high"));

  // An unpinned pin-carrying row shows its resolved revision and no requested one; nothing is invented from the profile.
  const unpinned = row({ blueprint: { id: "general", revision: RESOLVED } });
  assert.ok(unpinned);
  const unpinnedDetail = taskFactLines(unpinned, { revisions: true });
  assert.ok(unpinnedDetail.includes(`Blueprint revision: ${RESOLVED}`));
  assert.equal(unpinnedDetail.some((line) => line.startsWith("Requested catalog revision:")), false);

  // A Task with no Blueprint has no revision to print, and says so once.
  const bare = row();
  assert.ok(bare);
  assert.deepEqual(taskFactLines(bare, { revisions: true }).filter((line) => /Blueprint|revision/.test(line)),
    ["Blueprint: No blueprint"]);
});
