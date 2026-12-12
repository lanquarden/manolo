// The owner detail's evidence parser, at the wire shape the worker's authorized detail returns (`/tmp/manolo-104-dto.md`)
// and the runtime budget one request carries (`/tmp/manolo-90-budget.md`).
//
// These cases pin the readings the pane must never soften: an unavailable body names why, an unknown transport fact stays
// unknown, a missing evaluation is unmeasured rather than passed, and a budget lives on its request - a stray
// evidence-level budget is not adopted. The parser is the second line after the relay, so a field that does not validate
// is dropped rather than repaired into a claim.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  budgetReading,
  bytesLabel,
  compositionChanges,
  compositionFor,
  currentRequest,
  evaluationReading,
  evidenceReading,
  formatEpoch,
  isoEpoch,
  parseExecutionEvidence,
  parsePromptBudget,
  previousRequest,
  requestReading,
  shortDigest,
  tokensLabel,
  unavailableReading,
} from "./evidence.ts";

const hex = (char) => char.repeat(64);
const COMPOSITION = hex("a");
const PREVIOUS = hex("b");
const PROMPT = hex("c");
const BASE = hex("d");
const LAYERS = hex("e");
const SECTION = hex("f");
const TOOLS = hex("1");
const TOOL_ONE = hex("2");
const AT = 1_737_000_000_000;

const composition = (overrides = {}) => ({
  id: COMPOSITION,
  prompt: {
    sha256: PROMPT,
    bytes: 12_345,
    base: { sha256: BASE, bytes: 4_000 },
    layers: { sha256: LAYERS, count: 3 },
    sections: [{ sha256: SECTION, bytes: 120 }],
  },
  tools: { sha256: TOOLS, count: 12, digests: [TOOL_ONE] },
  at: AT,
  ...overrides,
});

const request = (overrides = {}) => ({
  composition: COMPOSITION,
  at: AT,
  status: "prepared",
  model: { provider: "fixture", modelId: "deep", api: "fixture-api", contextWindow: 500_000, maxTokens: 16_384, thinking: "high" },
  reading: "dispatched",
  attempts: [{ attempt: 1, reading: "dispatched", dispatchedAt: AT }],
  ...overrides,
});

const evidence = (overrides = {}) => ({
  version: 1,
  availability: "available",
  compositions: [composition()],
  requests: [request()],
  ...overrides,
});

test("a version-1 payload keeps the redacted composition and each request's pin", () => {
  const parsed = parseExecutionEvidence(evidence({
    // The producer may still send a record-level diff and retention time; neither is a scoped fact this view reads, so
    // both are dropped rather than exposed as chronology.
    compositions: [composition({ at: AT, diff: { from: PREVIOUS, prompt: "changed" } })],
  }));
  assert.equal(parsed.availability, "available");
  assert.equal(parsed.version, 1);
  assert.deepEqual(parsed.compositions[0].prompt.base, { sha256: BASE, bytes: 4_000 });
  assert.deepEqual(parsed.compositions[0].prompt.layers, { sha256: LAYERS, count: 3 });
  assert.deepEqual(parsed.compositions[0].prompt.sections, [{ sha256: SECTION, bytes: 120 }]);
  // The wire carries declaration digests as bare hex; the pane still gets one fingerprint shape.
  assert.deepEqual(parsed.compositions[0].tools.digests, [{ sha256: TOOL_ONE }]);
  assert.equal(Object.hasOwn(parsed.compositions[0], "diff"), false);
  assert.equal(Object.hasOwn(parsed.compositions[0], "at"), false);
  assert.deepEqual(parsed.requests[0].model, {
    provider: "fixture", modelId: "deep", api: "fixture-api", contextWindow: 500_000, maxTokens: 16_384, thinking: "high",
  });
  assert.equal(parsed.requests[0].reading, "dispatched");
  assert.deepEqual(parsed.requests[0].attempts, [{ attempt: 1, reading: "dispatched", dispatchedAt: AT }]);
});

test("a part that does not validate is dropped, and a bounded payload keeps its newest entries", () => {
  const parsed = parseExecutionEvidence(evidence({
    compositions: [
      composition({ id: "not-a-digest" }),
      composition({ id: hex("9"), prompt: { sha256: "nope", bytes: 1 }, tools: { sha256: TOOLS } }),
      composition({ id: hex("8") }),
    ],
    requests: [
      request({ composition: "not-a-digest" }),
      request({ composition: hex("8"), status: undefined, attempts: [{ attempt: 0 }, { attempt: 2, reading: "unknown" }, { attempt: 2, reading: "refused" }] }),
    ],
  }));
  assert.deepEqual(parsed.compositions.map((entry) => entry.id), [hex("8")]);
  assert.equal(parsed.requests.length, 1);
  assert.deepEqual(parsed.requests[0].attempts, [{ attempt: 2, reading: "unknown" }], "the first observation of an attempt wins");
  assert.equal(parsed.requests[0].status, undefined, "a status the payload did not say is not minted");
});

test("unavailable bodies name their reason and never read as nothing ran", () => {
  for (const [reason, label] of [
    ["no_execution", "Unavailable · no execution"],
    ["no_submission", "Unavailable · no submission"],
    ["not_recorded", "Unavailable · not retained"],
    ["unreadable", "Unavailable · unreadable"],
    ["invalid", "Unavailable · invalid"],
  ]) {
    const parsed = parseExecutionEvidence({ version: 1, availability: "unavailable", reason });
    assert.equal(parsed.availability, "unavailable");
    assert.equal(unavailableReading(parsed).label, label);
    const note = unavailableReading(parsed).note;
    if (reason === "unreadable" || reason === "invalid") {
      assert.match(note, /not a claim that nothing ran/);
    } else {
      assert.doesNotMatch(note, /^nothing ran/i);
    }
  }
  const legacy = parseExecutionEvidence({
    version: 1, availability: "unavailable", reason: "not_recorded", legacy: true,
  });
  assert.equal(legacy.legacy, true);
  assert.match(unavailableReading(legacy).note, /not retained/);
  assert.match(unavailableReading(legacy).note, /rolled out of the retained bound/);
  // An absent field means this build cannot answer, which is distinct from a named reason.
  assert.equal(parseExecutionEvidence(undefined), undefined);
  assert.match(unavailableReading(undefined).note, /does not report prompt evidence/);
});

test("a version this reader does not know is unavailable, and none of its content is read", () => {
  const parsed = parseExecutionEvidence(evidence({ version: 2, compositions: [composition()] }));
  assert.equal(parsed.availability, "unavailable");
  assert.equal(parsed.reason, "unsupported_version");
  assert.deepEqual(parsed.compositions, []);
  assert.match(unavailableReading(parsed).note, /version 2/);
});

test("available evidence with nothing readable does not become a pass", () => {
  const parsed = parseExecutionEvidence({ version: 1, availability: "available", compositions: [], requests: [] });
  assert.equal(parsed.availability, "available");
  assert.equal(evidenceReading(parsed).label, "Available · no composition");
  assert.equal(currentRequest(parsed), undefined);
  assert.equal(compositionFor(parsed, undefined), undefined);
});

test("a transport reading is taken as recorded, and unknown stays unmeasured", () => {
  const parsed = parseExecutionEvidence(evidence({
    requests: [
      request({ reading: "unknown", attempts: [] }),
      request({ reading: "refused", attempts: [{ attempt: 1, reading: "refused", refusedAt: AT }] }),
      request({ reading: "dispatched", attempts: [] }),
    ],
  }));
  const [unknown, refused, dispatched] = parsed.requests;
  assert.equal(requestReading(unknown).reading.label, "Transport unmeasured");
  assert.match(requestReading(unknown).reading.note, /unmeasured, not a pass/);
  assert.deepEqual(requestReading(unknown).attempts, []);
  assert.equal(requestReading(refused).reading.label, "refused");
  assert.equal(requestReading(refused).attempts[0].facts, "refused");
  assert.match(requestReading(refused).attempts[0].detail, /no provider was asked/);
  assert.equal(requestReading(dispatched).reading.label, "dispatched");
  assert.match(requestReading(dispatched).reading.note, /provider was asked/);
});

test("an attempt's reading is recovered from its own timestamps, and both facts can coexist", () => {
  const parsed = parseExecutionEvidence(evidence({
    requests: [request({ reading: "refused+dispatched", attempts: [
      { attempt: 1, refusedAt: AT, dispatchedAt: AT + 1 },
      { attempt: 2, reading: "unknown" },
    ] })],
  }));
  const attempts = parsed.requests[0].attempts;
  assert.deepEqual(attempts, [
    { attempt: 1, reading: "refused+dispatched", refusedAt: AT, dispatchedAt: AT + 1 },
    { attempt: 2, reading: "unknown" },
  ]);
  assert.match(requestReading(parsed.requests[0]).attempts[0].detail, /both facts are recorded/);
  assert.match(requestReading(parsed.requests[0]).attempts[1].detail, /prepared, and then unmeasured/);
});

test("a request reading is derived from its attempts when the payload does not name one", () => {
  const dispatched = parseExecutionEvidence(evidence({
    requests: [request({ reading: undefined, attempts: [{ attempt: 1, reading: "refused" }, { attempt: 2, dispatchedAt: AT }] })],
  }));
  assert.equal(dispatched.requests[0].reading, "dispatched");
  const refused = parseExecutionEvidence(evidence({
    requests: [request({ reading: undefined, attempts: [{ attempt: 1, reading: "refused" }, { attempt: 2, reading: "refused" }] })],
  }));
  assert.equal(refused.requests[0].reading, "refused");
  const none = parseExecutionEvidence(evidence({ requests: [request({ reading: undefined, attempts: [] })] }));
  assert.equal(none.requests[0].reading, "unknown");
});

test("changes come from consecutive scoped requests, including a return to an earlier composition", () => {
  const A_COMPOSITION = composition({
    id: COMPOSITION,
    prompt: {
      sha256: PROMPT, bytes: 12_345, base: { sha256: BASE, bytes: 4_000 },
      layers: { sha256: LAYERS, count: 2 }, sections: [{ sha256: SECTION, bytes: 120 }],
    },
    tools: { sha256: TOOLS, count: 2, digests: [{ sha256: TOOL_ONE }, { sha256: hex("5") }] },
  });
  const B_COMPOSITION = composition({
    id: PREVIOUS,
    prompt: {
      sha256: hex("6"), bytes: 11_000, base: { sha256: hex("7"), bytes: 3_900 },
      layers: { sha256: hex("8"), count: 1 }, sections: [{ sha256: hex("9"), bytes: 100 }],
    },
    tools: { sha256: hex("0"), count: 1, digests: [{ sha256: TOOL_ONE }] },
  });
  // The record list is deduplicated and most-recently-used: a return to A cannot be a third record, and no record-level
  // diff can represent it. The request list is the scoped chronology.
  const parsed = parseExecutionEvidence({
    version: 1,
    availability: "available",
    compositions: [B_COMPOSITION, A_COMPOSITION],
    requests: [
      request({ composition: COMPOSITION, at: AT }),
      request({ composition: PREVIOUS, at: AT + 1_000 }),
      request({ composition: COMPOSITION, at: AT + 2_000 }),
    ],
  });
  assert.equal(parsed.compositions.length, 2, "A is one content-addressed record");
  const [first, second, third] = parsed.requests;
  assert.equal(previousRequest(parsed, first), undefined);
  assert.equal(previousRequest(parsed, second), first);
  assert.equal(previousRequest(parsed, third), second, "the request before the return to A is B, not the record array");
  assert.deepEqual(compositionChanges(
    compositionFor(parsed, second), compositionFor(parsed, third),
  ), [
    "whole prompt", "base instructions", "layer split", "sections 1 changed",
    "1 tool declaration added",
  ]);
  // The same two compositions in the opposite direction name the removal, not the addition.
  assert.deepEqual(compositionChanges(
    compositionFor(parsed, third), compositionFor(parsed, second),
  ), [
    "whole prompt", "base instructions", "layer split", "sections 1 changed",
    "1 tool declaration removed",
  ]);
  assert.deepEqual(compositionChanges(A_COMPOSITION, A_COMPOSITION), [], "a reuse is not a change");
  assert.deepEqual(compositionChanges(undefined, A_COMPOSITION), []);
  // A digest moved for a reason these probes cannot name is still a change.
  assert.deepEqual(compositionChanges(
    { ...A_COMPOSITION, prompt: { ...A_COMPOSITION.prompt, sha256: A_COMPOSITION.prompt.sha256 } },
    { ...A_COMPOSITION, id: hex("c") },
  ), ["prompt or tool fingerprint"]);
});

test("labels from the wire are bounded and control characters are refused", () => {
  const parsed = parseExecutionEvidence(evidence({
    requests: [request({
      model: { provider: "fixture\nforged", modelId: "deep", api: "a".repeat(400), thinking: "x\u0007y" },
    })],
    evaluation: {
      type: "host-replay", status: "pass\u0000", detail: "line one\nline two",
      model: "m".repeat(400),
    },
  }));
  // A pin whose provider carries a newline is not a pin; the pane says so instead of rendering a line it did not have.
  assert.equal(parsed.requests[0].model, undefined);
  const clean = parseExecutionEvidence(evidence({
    requests: [request({ model: { provider: " fixture ", modelId: "deep", api: "a".repeat(400) } })],
    evaluation: { type: "host-replay", detail: "d".repeat(400) },
  }));
  assert.equal(clean.requests[0].model.provider, "fixture");
  assert.equal(clean.requests[0].model.api.length, 160, "a long label is cut to the display bound");
  assert.equal(clean.evaluation.detail.length, 160);
  // A status with a control character is missing, not repaired; the result then reads "not recorded".
  assert.equal(parsed.evaluation.status, undefined);
  assert.equal(parsed.evaluation.detail, undefined, "a label that would restructure the pane is refused");
  assert.equal(parsed.evaluation.model, "m".repeat(160));
});

test("the budget lives on its request, and a stray evidence-level budget is not adopted", () => {
  const budget = {
    estimated: true, window: 500_000, reserve: 16_384, usable: 483_616,
    instructions: 1_234, tools: 11_890, fixed: 13_124, history: 470_492,
    trim: { policy: "context-cut", high: 241_808, low: 48_361 },
  };
  const parsed = parseExecutionEvidence(evidence({
    requests: [request({ budget })],
    budget,
  }));
  assert.deepEqual(parsed.requests[0].budget, budget);
  assert.equal(Object.hasOwn(parsed, "budget"), false, "there is no evidence-level budget slot");
  assert.equal(parsePromptBudget({}), undefined);
  assert.equal(parsePromptBudget({ estimated: true }), undefined);
});

test("runtime budget numbers are preserved, including a negative history and both trim policies", () => {
  const overrun = parsePromptBudget({
    estimated: true, window: 500_000, reserve: 16_384, usable: 100, instructions: 90, tools: 20, fixed: 110,
    history: -10, trim: { policy: "pi-compaction", at: 100, background: -50, keepRecent: 20 },
  });
  assert.equal(overrun.history, -10);
  assert.equal(overrun.estimated, true);
  assert.deepEqual(overrun.trim, { policy: "pi-compaction", at: 100, background: -50, keepRecent: 20 });
  assert.equal(budgetReading(overrun).label, "Overrun");
  assert.match(budgetReading(overrun).note, /10 tokens/);
  assert.match(budgetReading(overrun).note, /not clamped/);

  const zero = parsePromptBudget({ window: 1_000, reserve: 0, usable: 1_000, instructions: 0, tools: 0, fixed: 0, history: 1_000 });
  assert.equal(zero.instructions, 0, "a measured zero is a number, not an absence");
  assert.equal(zero.reserve, 0);
  assert.equal(budgetReading(zero).label, "Measured");
  assert.match(budgetReading(undefined).note, /No prompt budget/);
  // A number that is not a token count is dropped, and a budget with no numbers left is unmeasured.
  assert.equal(parsePromptBudget({ window: 1.5 }), undefined);
});

test("an evaluation names its type and result, or is unmeasured rather than passed", () => {
  assert.equal(evaluationReading(undefined).label, "Unmeasured");
  assert.match(evaluationReading(undefined).note, /not passed/);

  const replay = parseExecutionEvidence(evidence({
    evaluation: { type: "host-replay", status: "fail", scenarios: 3, baseline: "rc1", at: AT },
  })).evaluation;
  assert.equal(evaluationReading(replay).label, "Host replay · fail");
  assert.equal(replay.scenarios, 3);
  assert.equal(replay.baseline, "rc1");

  const behavioral = parseExecutionEvidence(evidence({
    evaluation: { type: "behavioral", outcome: "answered", result: "ignored" },
  })).evaluation;
  assert.equal(behavioral.status, "answered");
  assert.equal(evaluationReading(behavioral).label, "Behavioural evaluation · answered");
  // The two types stay distinct, and an unrecognised type is shown as recorded rather than mapped to one of them.
  const unknown = parseExecutionEvidence(evidence({ evaluation: { type: "custom" } })).evaluation;
  assert.equal(evaluationReading(unknown).label, "custom · result not recorded");
  assert.match(evaluationReading(unknown).note, /does not recognise/);
});

test("labels say unmeasured for an absent number and zero for a measured zero", () => {
  assert.equal(bytesLabel(undefined), "not measured");
  assert.equal(bytesLabel(0), "0 bytes");
  assert.equal(bytesLabel(12_345), "12,345 bytes");
  assert.equal(tokensLabel(undefined), "not measured");
  assert.equal(tokensLabel(0), "0 tokens");
  assert.equal(shortDigest(COMPOSITION), COMPOSITION.slice(0, 12));
  assert.equal(formatEpoch(AT), new Date(AT).toLocaleString());
  assert.equal(isoEpoch(AT), new Date(AT).toISOString());
  assert.equal(formatEpoch(undefined), undefined);
});
