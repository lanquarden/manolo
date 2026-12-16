export type PlanDecision = "approve" | "decline";

type PlanStep = {
  key: string;
  assignment: string;
  blueprint: string;
  needs: string[];
  inputs: Record<string, string>;
  requires: Record<string, string[]>;
  model: { profile: string; model: string; thinkingLevel?: string };
  catalogRevision: string;
  snapshotRevision: string;
  tools: string[];
  repository: string | null;
};

export type PlanOffer = {
  offerId: string;
  digest: string;
  board: "private/plan" | `shared/${string}`;
  channel: string;
  filing?: "pending" | "linked";
  finishRequired: true;
  decision: PlanDecision | null;
  steps: PlanStep[];
};

type JsonObject = Record<string, unknown>;

function record(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype;
}

function exact(value: unknown, fields: string[]): value is JsonObject {
  return record(value) && Object.keys(value).length === fields.length
    && fields.every(field => Object.hasOwn(value, field));
}

const text = (value: unknown) => typeof value === "string" && value.trim() !== "";
const revision = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(text);
const nonemptyList = (value: unknown) => strings(value) && value.length > 0;

// Check the complete display shape, not the declaration grammar or execution policy.
function isStep(step: unknown): step is PlanStep {
  if (!exact(step, [
    "key", "assignment", "blueprint", "needs", "inputs", "requires", "model",
    "catalogRevision", "snapshotRevision", "tools", "repository",
  ])) return false;
  const { model, inputs, requires } = step;
  return text(step.key) && text(step.assignment) && text(step.blueprint) && strings(step.needs)
    && record(inputs) && Object.entries(inputs).every(([key, binding]) => text(key) && text(binding))
    && record(requires) && Object.entries(requires).every(([key, values]) => text(key) && nonemptyList(values))
    && (exact(model, ["profile", "model"])
      || (exact(model, ["profile", "model", "thinkingLevel"]) && text(model.thinkingLevel)))
    && text(model.profile) && text(model.model)
    && revision(step.catalogRevision) && revision(step.snapshotRevision)
    && nonemptyList(step.tools) && (step.repository === null || text(step.repository));
}

function destination(board: unknown, channel: unknown): board is PlanOffer["board"] {
  if (board === "private/plan") return channel === board;
  return typeof board === "string" && /^shared\/[a-z][a-z0-9_-]{0,62}$/.test(board)
    && typeof channel === "string" && channel.length <= 128
    && channel.split("/").every(segment => /^[a-z][a-z0-9_-]{0,62}$/.test(segment));
}

export function parsePlanOffer(value: unknown, offerId: string): PlanOffer | undefined {
  if (!record(value)) return;
  const fields = ["offerId", "digest", "board", "channel", "finishRequired", "decision", "steps"];
  const sharedApproval = value.board !== "private/plan" && value.decision === "approve";
  if (!exact(value, sharedApproval ? [...fields, "filing"] : fields)) return;
  const { digest, board, channel, finishRequired, decision, steps } = value;
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(offerId) || value.offerId !== offerId || !revision(digest)
    || !destination(board, channel) || typeof channel !== "string" || finishRequired !== true
    || (decision !== null && decision !== "approve" && decision !== "decline")
    || !Array.isArray(steps) || !steps.length || !steps.every(isStep)) return;

  const keys = new Set(steps.map(step => step.key));
  if (keys.size !== steps.length || steps.some(step => step.needs.some(key => key === step.key || !keys.has(key)))) return;
  const offer = { offerId, digest, board, channel, finishRequired, decision, steps } satisfies PlanOffer;
  if (!sharedApproval) return offer;
  const { filing } = value;
  if (filing === "pending" || filing === "linked") return { ...offer, filing };
}

export function parsePlanReceipt(
  value: unknown, offer: PlanOffer, decision: PlanDecision,
): { planId: string | null } | undefined {
  if (!exact(value, ["offerId", "digest", "decision", "planId"])
    || value.offerId !== offer.offerId || value.digest !== offer.digest || value.decision !== decision
    || (offer.decision !== null && offer.decision !== decision)) return;
  const { planId } = value;
  if (decision === "approve" && typeof planId === "string" && /^[a-f0-9]{32}$/.test(planId)) return { planId };
  if (decision === "decline" && planId === null) return { planId };
}
