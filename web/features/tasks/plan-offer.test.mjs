import assert from "node:assert/strict";
import { test } from "node:test";
import { parsePlanOffer, parsePlanReceipt } from "./plan-offer.ts";

const offerId = "offer-1";
const digest = "a".repeat(64);
const step = {
  key: "build", assignment: "Build the feature", blueprint: "implementation",
  needs: [], inputs: {}, requires: {},
  model: { profile: "standard", model: "provider/model" },
  catalogRevision: "b".repeat(64), snapshotRevision: "c".repeat(64),
  tools: ["read", "edit"], repository: "project",
};
const offer = {
  offerId, digest, board: "private/plan", channel: "private/plan", finishRequired: true, decision: null,
  steps: [
    step,
    { ...step, key: "review", assignment: "Review it", blueprint: "review", needs: ["build"],
      inputs: { reviewOf: "build.handoff" }, model: { ...step.model, thinkingLevel: "high" },
      tools: ["read"], repository: null },
    { ...step, key: "finish", assignment: "Finish it", needs: ["review"],
      requires: { "review.verdict": ["go", "go_with_nits"] } },
  ],
};

test("keeps all review fields for pending and previously answered offers", () => {
  for (const decision of [null, "approve", "decline"]) {
    const review = { ...offer, decision };
    assert.deepEqual(parsePlanOffer(review, offerId), review);
  }
});

test("rejects a different offer, incomplete review, or unknown field instead of defaulting", () => {
  assert.equal(parsePlanOffer(offer, "other"), undefined);
  for (const path of [[], ["steps", 0], ["steps", 0, "model"]]) {
    const copy = structuredClone(offer);
    const object = path.reduce((parent, key) => parent[key], copy);
    for (const [field, value] of Object.entries(object)) {
      delete object[field];
      assert.equal(parsePlanOffer(copy, offerId), undefined, field);
      object[field] = value;
    }
    object.extra = true;
    assert.equal(parsePlanOffer(copy, offerId), undefined);
  }
  for (const patch of [
    { digest: "bad" }, { board: "shared" }, { channel: "other" }, { finishRequired: false },
    { decision: "unknown" }, { steps: [] }, { steps: [null] }, { steps: [step, step] },
    { steps: offer.steps.slice(1) },
  ]) assert.equal(parsePlanOffer({ ...offer, ...patch }, offerId), undefined);
});

test("shared destination boundaries and filing states match the relay", () => {
  const shared = { ...offer, board: "shared/team-1", channel: "team/work_queue" };
  const max = "a".repeat(63);
  for (const patch of [
    {}, { decision: "decline" }, { board: "shared/" + max, channel: max + "/" + max.slice(1) + "/a" },
    { decision: "approve", filing: "pending" }, { decision: "approve", filing: "linked" },
  ]) {
    const view = { ...shared, ...patch };
    assert.deepEqual(parsePlanOffer(view, offerId), view);
  }
  for (const patch of [
    ...["shared/", "shared/A", "shared/1a", "shared/team/more", "shared/" + max + "x"].map(board => ({ board })),
    ...[1, "", "a/", "a//b", "team/Work", "team/1", max + "x", max + "/" + max + "/a"].map(channel => ({ channel })),
    { filing: "pending" }, { decision: "decline", filing: "linked" }, { decision: "approve" },
    { decision: "approve", filing: "done" }, { decision: "approve", filing: "pending", token: "secret" },
  ]) assert.equal(parsePlanOffer({ ...shared, ...patch }, offerId), undefined);
  assert.equal(parsePlanOffer({ ...offer, decision: "approve", filing: "pending" }, offerId), undefined);
});

test("one malformed step invalidates the entire review", () => {
  for (const patch of [
    { key: "" }, { assignment: " " }, { blueprint: 1 }, { needs: [null] }, { needs: ["review"] },
    { inputs: [] }, { inputs: { reviewOf: {} } }, { requires: null },
    { requires: { gate: [] } }, { requires: { gate: [false] } },
    { model: null }, { model: { ...step.model, thinkingLevel: 1 } },
    { catalogRevision: "short" }, { snapshotRevision: null }, { tools: [] }, { tools: ["read", 1] },
    { repository: {} },
  ]) {
    const copy = structuredClone(offer);
    Object.assign(copy.steps[1], patch);
    assert.equal(parsePlanOffer(copy, offerId), undefined, JSON.stringify(patch));
  }
});

test("receipts bind the reviewed revision, answer and decision-specific plan ID", () => {
  const planId = "d".repeat(32);
  const approval = { offerId, digest, decision: "approve", planId };
  const decline = { offerId, digest, decision: "decline", planId: null };
  assert.deepEqual(parsePlanReceipt(approval, offer, "approve"), { planId });
  assert.deepEqual(parsePlanReceipt(decline, offer, "decline"), { planId: null });
  assert.equal(parsePlanReceipt(approval, offer, "decline"), undefined);
  assert.equal(parsePlanReceipt(decline, offer, "approve"), undefined);
  assert.equal(parsePlanReceipt({ ...decline, planId }, offer, "decline"), undefined);
  assert.equal(parsePlanReceipt(approval, { ...offer, decision: "decline" }, "approve"), undefined);
  for (const patch of [
    { offerId: "other" }, { digest: "b".repeat(64) }, { decision: "decline" },
    { planId: null }, { planId: digest }, { extra: true },
  ]) assert.equal(parsePlanReceipt({ ...approval, ...patch }, offer, "approve"), undefined);
});
