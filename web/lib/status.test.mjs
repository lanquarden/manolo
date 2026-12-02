import assert from "node:assert/strict";
import { test } from "node:test";
import { roundCue, statusCue, UNKNOWN_CUE } from "./status.ts";

// The representative mapping both the Task rows and the tool summaries rely on. A status that was not recorded must never
// read as a success: that is the one mistake this module exists to prevent.
test("recorded Task and tool statuses map to their own tone and label", () => {
  const expected = {
    done: ["success", "Done"],
    ok: ["success", "Succeeded"],
    failed: ["failure", "Failed"],
    error: ["failure", "Failed"],
    cancelled: ["cancelled", "Cancelled"],
    skipped: ["cancelled", "Skipped"],
    aborted: ["cancelled", "Aborted"],
    running: ["running", "Running"],
    queued: ["queued", "Queued"],
    scheduled: ["queued", "Scheduled"],
    pending: ["queued", "Queued"],
    waiting: ["waiting", "Waiting"],
    sleeping: ["waiting", "Paused"],
  };
  for (const [status, [tone, label]] of Object.entries(expected)) {
    assert.deepEqual(statusCue(status), { tone, label }, status);
  }
  // The states that matter stay distinct from each other.
  assert.notEqual(statusCue("queued").tone, statusCue("running").tone);
  assert.notEqual(statusCue("waiting").tone, statusCue("running").tone);
  assert.notEqual(statusCue("unknown").tone, statusCue("failed").tone);
});

test("an absent, empty or unrecognized status is unknown and never a success", () => {
  for (const status of [undefined, null, "", "  ", "mystery", "DONE"]) {
    assert.deepEqual(statusCue(status), UNKNOWN_CUE, String(status));
  }
  assert.equal(statusCue(undefined).tone, "unknown");
  assert.notEqual(statusCue(undefined).tone, "success");
});

test("a tool round's summary cue picks the state that needs the owner first", () => {
  assert.equal(roundCue(["ok"]).tone, "success");
  assert.equal(roundCue(["ok", "error"]).tone, "failure");
  // A running call is still happening, so it outranks a failure recorded beside it.
  assert.equal(roundCue(["error", "running"]).tone, "running");
  assert.equal(roundCue(["error", "cancelled"]).tone, "failure");
  assert.equal(roundCue(["cancelled", "ok"]).tone, "cancelled");
  assert.equal(roundCue(["sleeping", "pending"]).tone, "waiting");
  assert.equal(roundCue(["pending"]).tone, "queued");
  // Nothing recorded, or a round with an unrecognized state, is unknown rather than a success.
  assert.deepEqual(roundCue([]), UNKNOWN_CUE);
  assert.deepEqual(roundCue(["ok", "mystery"]), UNKNOWN_CUE);
  assert.deepEqual(roundCue([undefined]), UNKNOWN_CUE);
  assert.equal(roundCue(["ok", undefined]).tone, "unknown");
});
