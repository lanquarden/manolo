// A finished Conversation turn's own prompt evidence, read on demand from the authorized turn detail the transcript
// already addresses (`GET /api/turns/:id?evidence=1`). This module is the state and the wording; it makes no request.
//
// The rules it keeps, because a disclosure that guesses is worse than one that stays closed:
//   - it reads nothing until the owner opens it, and one open is one read - never a poll and never an eager prefetch beside
//     the transcript;
//   - it asks for the exact turn ID the row already holds, and never derives one from a neighbouring message;
//   - a reply that still calls the turn unfinished, a body that is not a turn detail, a refused read or a sign-in that
//     ended is `refused`: the pane says why and shows nothing, rather than another turn's facts or a stale reading;
//   - the payload goes through the existing `features/tasks/evidence.ts` parser, so an `unavailable` body names its reason
//     and a field that does not validate is dropped - never repaired into a claim and never a raw prompt.
//
// The reading an owner gets is the same one the Task detail draws, because it is the same parser and the same component:
// `dispatched` is not served, `prepared` is not dispatched, and a missing evaluation is unmeasured, not passed.

import {
  evidenceReading,
  parseExecutionEvidence,
  type ExecutionEvidence,
} from "../tasks/evidence.ts";
import { failureMessage, isSignInExpired, requestStatus, SIGN_IN_EXPIRED } from "../../lib/workspace-api.ts";

// The one query the relay and the worker read as "carry this turn's evidence too" (`src/relay.mjs`, `src/worker.mjs`). A
// plain turn poll omits it; this pane names it on the single read its own disclosure makes.
export const TURN_EVIDENCE_QUERY = "?evidence=1";

export type TurnEvidenceRead =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready"; evidence: ExecutionEvidence | undefined }
  | { status: "refused"; note: string };

// No read has been made. Kept as a value so closing the disclosure can return to it rather than to a stale reading.
export const NO_TURN_EVIDENCE: TurnEvidenceRead = { status: "idle" };

// What the summary line says. Before the read it claims nothing about the execution: "on demand" is a fact about this
// pane, not about the turn. A refusal says so, and a body the producer could not answer reads through the existing
// evidence reading - unmeasured or unavailable, never empty and never passed.
export function turnEvidenceLabel(read: TurnEvidenceRead): string {
  if (read.status === "idle") return "on demand";
  if (read.status === "loading") return "Reading…";
  if (read.status === "refused") return "Not shown";
  return evidenceReading(read.evidence).label;
}

function refused(note: string): TurnEvidenceRead {
  return { status: "refused", note };
}

// The reply to `GET /api/turns/:id?evidence=1`, read fail-closed. `evidence` absent is a body this build cannot answer
// with, which the existing reading already words; it is not an empty evidence document and not a pass.
export function parseTurnEvidence(raw: unknown): TurnEvidenceRead {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return refused("This screen could not read the turn's detail, so it shows no evidence for it.");
  }
  const body = raw as Record<string, unknown>;
  // The row this pane hangs from is a finished turn. A read that still calls it unfinished is a different state of the same
  // ID, and its evidence would describe an execution that has not settled yet.
  if (body.status !== "done" && body.status !== "failed") {
    return refused("The relay still calls this turn unfinished, so it shows no evidence for it.");
  }
  return { status: "ready", evidence: parseExecutionEvidence(body.evidence) };
}

// What a failed read says. The turn is the row's own ID, so a 404 is the relay holding no such turn - not an empty
// evidence document - and an ended sign-in reads as the one sentence the workspace uses everywhere. A transient failure is
// named as one; closing and reopening the disclosure is the retry, so nothing here retries by itself.
export function turnEvidenceFailure(error: unknown): string {
  if (requestStatus(error) === 404) return "Manolo has no record of that turn, so its evidence is not shown.";
  if (isSignInExpired(error) || requestStatus(error) === 401) return SIGN_IN_EXPIRED;
  return `Could not read this turn's evidence. ${failureMessage(error)}`;
}
