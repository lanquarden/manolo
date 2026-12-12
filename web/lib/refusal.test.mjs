import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_REFUSAL_FACTS, parseRefusalFacts } from "./refusal.ts";

// The browser's second line of defence over a retained refusal. The worker validates the durable record and the relay
// validates the projection again; this is what stops a template rendering anything the two of them could not have written.

const facts = () => ({
  code: "invalid_arguments",
  rule: "create_task.arguments",
  parameters: ["title", "notBefore"],
  faults: [
    { code: "not_text", parameter: "title", error: "title must be plain text." },
    { code: "not_a_boolean", parameter: "notBefore", error: "notBefore is not an instant." },
  ],
  observed: { titleShape: "object", attempts: 2, cooling: false, profiles: ["review", "general"] },
  passes: ["task"],
  actions: [{ type: "retry", parameters: ["title"] }, { type: "inspect", target: "create_task" }],
  error: "title must be plain text.",
});

test("a whole contract is read as itself, every typed move included", () => {
  const one = facts();
  assert.deepEqual(parseRefusalFacts(one), one);
  const actions = parseRefusalFacts({
    ...one,
    actions: [
      { type: "retry" },
      { type: "retry_after", at: "2026-01-01T00:00:00.000Z" },
      { type: "use_offered", parameter: "profile", values: ["review", "general"] },
      { type: "wait_for_children" },
      { type: "do_in_this_task" },
      { type: "ask_owner", about: ["profile"] },
      { type: "inspect", target: "create_task" },
    ],
  });
  assert.deepEqual(actions.actions.map((action) => action.type),
    ["retry", "retry_after", "use_offered", "wait_for_children", "do_in_this_task", "ask_owner", "inspect"]);
  // A repeated name is one fact, exactly as the worker wrote it.
  assert.deepEqual(parseRefusalFacts({ ...one, passes: ["task", "task"] }).passes, ["task"]);
});

test("anything that is not one of our contracts is absent, never half-rendered", () => {
  const one = facts();
  assert.equal(parseRefusalFacts(undefined), undefined);
  assert.equal(parseRefusalFacts(null), undefined);
  assert.equal(parseRefusalFacts("a legacy sentence"), undefined);
  assert.equal(parseRefusalFacts({ code: "invalid_arguments", rule: "create_task.arguments" }), undefined);
  // A move that grants a capability, or one with a field nobody defined, is not a typed move.
  assert.equal(parseRefusalFacts({ ...one, actions: [{ type: "grant_admin" }] }), undefined);
  assert.equal(parseRefusalFacts({ ...one, actions: [{ type: "retry", value: "x" }] }), undefined);
  assert.equal(parseRefusalFacts({ ...one, actions: [{ type: "retry_after", at: "tomorrow" }] }), undefined);
  assert.equal(parseRefusalFacts({ ...one, actions: [{ type: "use_offered", parameter: "profile", values: [] }] }), undefined);
  // A measurement is one token: a sentence here is text the refusal was not allowed to publish, and a nested object is not a
  // measurement at all.
  assert.equal(parseRefusalFacts({ ...one, observed: { note: "A sentence the caller sent." } }), undefined);
  assert.equal(parseRefusalFacts({ ...one, observed: { note: { nested: true } } }), undefined);
  assert.equal(parseRefusalFacts({ ...one, observed: { note: [true, "two words"] } }), undefined);
  // Unknown fields are dropped rather than forwarded; a wrong vocabulary is refused.
  assert.equal(Object.hasOwn(parseRefusalFacts({ ...one, extra: "x" }), "extra"), false);
  assert.equal(parseRefusalFacts({ ...one, code: "UPPER" }), undefined);
  assert.equal(parseRefusalFacts({ ...one, rule: "not a rule" }), undefined);
  assert.equal(parseRefusalFacts({ ...one, parameters: "title" }), undefined);
  assert.equal(parseRefusalFacts({ ...one, faults: [{ code: "ok", error: "" }] }), undefined);
  // A contract above the declared bound is refused whole.
  const wide = { ...one, observed: Object.fromEntries(Array.from({ length: 2 }, (_, index) => [`k${index}`, Array.from({ length: 12 }, () => "v".repeat(240))])) };
  assert.ok(JSON.stringify(wide).length > MAX_REFUSAL_FACTS);
  assert.equal(parseRefusalFacts(wide), undefined);
});
