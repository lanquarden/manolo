// The Conversation turn's on-demand evidence read, at the shapes the relay and worker actually answer with.
//
// These cases pin what the pane may never soften: before the read it claims nothing; a reply that still calls the turn
// unfinished is refused rather than shown; a body this build cannot answer with reads as unavailable, not empty; and a
// refused read names why. They also pin the boundary the Task detail already keeps - no prompt text, no turn of another
// execution, no invented field - because it is the same parser.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  NO_TURN_EVIDENCE,
  parseTurnEvidence,
  TURN_EVIDENCE_QUERY,
  turnEvidenceFailure,
  turnEvidenceLabel,
} from "./evidence.ts";
import { SignInExpiredError, WorkspaceRequestError } from "../../lib/workspace-api.ts";

const hex = (char) => char.repeat(64);
const COMPOSITION = hex("a");
const PROMPT = hex("b");
const BASE = hex("c");
const LAYERS = hex("d");
const SECTION = hex("e");
const TOOLS = hex("f");

// The evidence member a real settled turn's detail carries (`src/prompt-evidence-view.mjs`), with a budget on one request.
const EVIDENCE = {
  version: 1,
  availability: "available",
  compositions: [{
    id: COMPOSITION,
    prompt: { sha256: PROMPT, bytes: 1_024, base: { sha256: BASE, bytes: 512 },
      layers: { sha256: LAYERS, count: 2 }, sections: [{ sha256: SECTION, bytes: 128 }] },
    tools: { sha256: TOOLS, count: 1, digests: [TOOLS] },
  }],
  requests: [{
    composition: COMPOSITION, at: 1_737_000_000_000, status: "prepared",
    model: { provider: "fixture", modelId: "fixture-model", contextWindow: 200_000, maxTokens: 8_192 },
    reading: "dispatched",
    attempts: [{ attempt: 1, reading: "dispatched", dispatchedAt: 1_737_000_000_100 }],
    budget: { estimated: true, window: 200_000, reserve: 8_192, usable: 191_808,
      instructions: 1_000, tools: 200, fixed: 1_200, history: 190_608, trim: { policy: "context-cut", high: 180_000, low: 150_000 } },
  }],
};

test('the query is the turn detail’s own, and nothing else', () => {
  assert.equal(TURN_EVIDENCE_QUERY, "?evidence=1");
});

test('a settled turn’s evidence rides the reply and is parsed by the Task detail’s own reader', () => {
  const read = parseTurnEvidence({ status: "done", text: "the answer", evidence: EVIDENCE });
  assert.equal(read.status, "ready");
  assert.equal(read.evidence.availability, "available");
  assert.equal(read.evidence.compositions[0].id, COMPOSITION);
  assert.equal(read.evidence.compositions[0].prompt.sha256, PROMPT);
  assert.equal(read.evidence.compositions[0].tools.sha256, TOOLS);
  assert.equal(read.evidence.requests[0].composition, COMPOSITION);
  assert.equal(read.evidence.requests[0].reading, "dispatched");
  assert.equal(read.evidence.requests[0].attempts[0].reading, "dispatched");
  assert.equal(read.evidence.requests[0].budget.usable, 191_808);
  assert.equal(turnEvidenceLabel(read), "Available");
  // The answer text is the transcript's, not this pane's: it is never adopted as evidence.
  assert.equal(JSON.stringify(read).includes("the answer"), false);
});

test('a reply with no evidence member is unavailable, not an empty result', () => {
  const read = parseTurnEvidence({ status: "done", text: "the answer" });
  assert.equal(read.status, "ready");
  assert.equal(read.evidence, undefined);
  assert.equal(turnEvidenceLabel(read), "Unavailable");
});

test('an evidence document that says available but names nothing claims nothing', () => {
  const read = parseTurnEvidence({ status: "done", evidence: { version: 1, availability: "available" } });
  assert.equal(read.status, "ready");
  assert.equal(read.evidence.availability, "available");
  assert.deepEqual(read.evidence.compositions, []);
  assert.equal(turnEvidenceLabel(read), "Available · no composition");
});

test('a version this reader does not know is unavailable with its reason, never guessed at', () => {
  const read = parseTurnEvidence({ status: "done", evidence: { version: 7, availability: "available", compositions: [] } });
  assert.equal(read.status, "ready");
  assert.equal(read.evidence.reason, "unsupported_version");
  assert.equal(turnEvidenceLabel(read), "Unavailable · version");
});

test('a reply that still calls the turn unfinished is refused, even when it carries evidence', () => {
  // The row is a finished turn; a pending answer means the execution has not settled, so this pane shows nothing for it.
  for (const status of ["pending", undefined, null, "queued"]) {
    const read = parseTurnEvidence({ status, evidence: EVIDENCE });
    assert.equal(read.status, "refused", `status ${String(status)} is not a finished turn`);
    assert.equal(turnEvidenceLabel(read), "Not shown");
    assert.equal(JSON.stringify(read).includes(COMPOSITION), false, 'no digest is shown for an unfinished turn');
  }
});

test('a body that is not a turn detail is refused rather than read as evidence', () => {
  for (const body of [undefined, null, "done", 42, ["done"], {}]) {
    const read = parseTurnEvidence(body);
    assert.equal(read.status, "refused", JSON.stringify(body));
  }
});

test('an unfinished turn is also refused when the failure is a turn the relay does not hold', () => {
  assert.equal(parseTurnEvidence({ status: "failed", text: "This turn could not be completed." }).status, "ready");
  // A failure the relay answered about the turn still carries that turn's own evidence, and names it honestly.
  const read = parseTurnEvidence({ status: "failed", evidence: EVIDENCE });
  assert.equal(read.status, "ready");
  assert.equal(turnEvidenceLabel(read), "Available");
});

test('a refused read names the cause and offers no reading', () => {
  assert.equal(turnEvidenceFailure(new WorkspaceRequestError(404)), "Manolo has no record of that turn, so its evidence is not shown.");
  assert.equal(turnEvidenceFailure(new SignInExpiredError()), "Your Manolo sign-in expired. Sign in again to keep working.");
  assert.equal(turnEvidenceFailure(new WorkspaceRequestError(401)), "Your Manolo sign-in expired. Sign in again to keep working.");
  assert.match(turnEvidenceFailure(new WorkspaceRequestError(503)), /^Could not read this turn's evidence\. Manolo is unreachable/);
  assert.match(turnEvidenceFailure(new WorkspaceRequestError(403)), /^Could not read this turn's evidence\. Sign in as an owner/);
  assert.match(turnEvidenceFailure(new WorkspaceRequestError(400)), /^Could not read this turn's evidence\. Request failed \(400\)/);
  assert.match(turnEvidenceFailure(new Error("offline")), /^Could not read this turn's evidence\. Could not complete the request\./);
});

test('the summary claims nothing before the read', () => {
  assert.equal(turnEvidenceLabel(NO_TURN_EVIDENCE), "on demand");
  assert.equal(turnEvidenceLabel({ status: "loading" }), "Reading…");
  assert.equal(turnEvidenceLabel({ status: "refused", note: "any" }), "Not shown");
});
