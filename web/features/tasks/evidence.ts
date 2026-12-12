// The execution evidence the owner detail reads: what a model request was composed of, the fingerprints that identify it,
// the transport facts recorded for each attempt, how the composition changed, the numeric prompt budget, and whether an
// evaluation was run.
//
// This module is the parser and the wording, not a second store. The payload is the version-1 `evidence` field on the
// authorized Task execution detail (`docs/prompt-evidence.md`), rebuilt by the relay; these functions are the second line,
// exactly as `model.ts` is for the transcript. A part that does not survive validation is dropped, and an absent fact is
// *unavailable* or *unmeasured* rather than zero, empty or passed. Nothing here renders prompt text, a section or tool
// name, workspace path, provider payload or credential - the document holds digests, sizes, counts, pins and timestamps.
//
// The vocabulary is fixed by `src/prompt-evidence.mjs` and `docs/prompt-evidence.md`:
//   - `prepared`  the composition was committed before any provider was involved (a request exists);
//   - `refused`   the context cut answered that attempt, so no provider was asked;
//   - `dispatched` the provider object's stream was entered for that attempt - never that the model read or answered it;
//   - `unknown`   absence: not observed, older than the bound, evicted with its composition, or a legacy record.
// `served`, `received` and billing do not exist here and are not invented. An evaluation that is missing is unmeasured, not
// a pass.
//
// The budget is the runtime report carried by one request, shaped in `src/prompt-evidence.mjs`: the live trim policy's
// window, reserve and usable input, the estimated instructions/tools/fixed cost, and the history the composition leaves.
// `requests[i].budget` is the only budget slot - there is no evidence-level budget - and absence on a request is
// unmeasured for that request. `history` may be negative (the fixed layers alone overrun the input budget) and is never
// clamped. Every number is Pi's own token estimate over the served bytes, not billed usage.

const SHA256 = /^[0-9a-f]{64}$/;
const EVIDENCE_VERSION = 1;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
// A display string the worker serves is still untrusted here: the relay is the authorizing boundary, and this is the
// second line. Control characters are refused (they would restructure the pane), and every label is bounded. Nothing in
// this view interprets a string as markup or a URL, so text is the whole contract.
const DISPLAY_TEXT_MAX = 160;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const text = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || CONTROL.test(trimmed)) return undefined;
  return trimmed.length > DISPLAY_TEXT_MAX ? trimmed.slice(0, DISPLAY_TEXT_MAX) : trimmed;
};
const count = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const integer = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;
const positiveCount = (value: unknown): number | undefined => {
  const parsed = count(value);
  return parsed !== undefined && parsed > 0 ? parsed : undefined;
};
const digest = (value: unknown): string | undefined =>
  typeof value === "string" && SHA256.test(value) ? value : undefined;
const epoch = (value: unknown): number | undefined => {
  const parsed = integer(value);
  // Epoch milliseconds. A value that is not a plausible date would render as 1970 and claim a time nobody recorded.
  return parsed !== undefined && parsed > 0 ? parsed : undefined;
};

export type Fingerprint = { sha256: string; bytes?: number };
export type Overflow = { sha256: string; count: number };

export type CompositionPrompt = {
  sha256: string;
  bytes?: number;
  // The base layer's own digest, so a persona-only change is attributable without the prompt text.
  base?: Fingerprint;
  // The split itself: the same text under another set of layers is a different composition.
  layers?: { sha256: string; count: number };
  sections: Fingerprint[];
  overflow?: Overflow;
};

export type CompositionTools = {
  sha256: string;
  count?: number;
  digests: Fingerprint[];
  overflow?: Overflow;
};

export type Composition = {
  id: string;
  prompt: CompositionPrompt;
  tools: CompositionTools;
};

// The provider/model/API and window a request was prepared under, as its own committed checkpoint pinned it. No credential.
export type ModelPin = {
  provider: string;
  modelId: string;
  api?: string;
  contextWindow?: number;
  maxTokens?: number;
  thinking?: string;
};

// The trim policy the runtime report names. `context-cut` carries `high`/`low`; `pi-compaction` carries
// `at`/`background`/`keepRecent`. A mixed object keeps whichever numbers it actually carried.
export type TrimTarget = {
  policy: string;
  high?: number;
  low?: number;
  at?: number;
  background?: number;
  keepRecent?: number;
};

// The runtime prompt budget on one request. Absent means unmeasured for that request. Every number is an estimate over the
// served bytes; none is billed usage, and `history < 0` is an overrun that is shown, never clamped to zero.
export type PromptBudget = {
  estimated?: boolean;
  window?: number;
  reserve?: number;
  usable?: number;
  instructions?: number;
  tools?: number;
  fixed?: number;
  history?: number;
  trim?: TrimTarget;
};

export const ATTEMPT_READINGS = ["refused", "dispatched", "refused+dispatched", "unknown"] as const;
export type AttemptReading = (typeof ATTEMPT_READINGS)[number];

export type Attempt = {
  attempt: number;
  reading: AttemptReading;
  dispatchedAt?: number;
  refusedAt?: number;
};

// The request-level reading is the strongest fact over all attempts of that request.
export const REQUEST_READINGS = ["dispatched", "refused", "unknown"] as const;
export type RequestReading = (typeof REQUEST_READINGS)[number];

// A request names one model request this execution made. A tool round is a request; a retry of the same composition and
// pin is an attempt under the same request. `status` is `prepared` when the payload says so, and absent when it did not.
export type EvidenceRequest = {
  composition: string;
  at?: number;
  status?: "prepared";
  model?: ModelPin;
  reading: RequestReading;
  attempts: Attempt[];
  budget?: PromptBudget;
};

export const UNAVAILABLE_REASONS = [
  "no_execution",
  "no_submission",
  "not_recorded",
  "not_current",
  "unreadable",
  "invalid",
  "unsupported_version",
] as const;
export type UnavailableReason = (typeof UNAVAILABLE_REASONS)[number];

// `host-replay` drives the host offline against recorded outputs; `behavioral` asks fresh model responses. They measure
// different things and a result from one never reads as the other's.
export type EvaluationType = "host-replay" | "behavioral" | string;

export type EvidenceEvaluation = {
  type: EvaluationType;
  status?: string;
  scenarios?: number;
  model?: string;
  baseline?: string;
  at?: number;
  detail?: string;
};

export type ExecutionEvidence = {
  version: number;
  availability: "available" | "unavailable";
  reason?: UnavailableReason;
  // True only when a terminal execution carries no retained evidence for its submission.
  legacy?: boolean;
  compositions: Composition[];
  requests: EvidenceRequest[];
  evaluation?: EvidenceEvaluation;
};

function parseFingerprint(raw: unknown): Fingerprint | undefined {
  if (!isObject(raw)) return undefined;
  const sha256 = digest(raw.sha256);
  if (!sha256) return undefined;
  const bytes = count(raw.bytes);
  return { sha256, ...(bytes !== undefined && { bytes }) };
}

function parseOverflow(raw: unknown): Overflow | undefined {
  if (!isObject(raw)) return undefined;
  const sha256 = digest(raw.sha256);
  const entries = positiveCount(raw.count);
  return sha256 && entries !== undefined ? { sha256, count: entries } : undefined;
}

function parseFingerprints(raw: unknown, cap: number): Fingerprint[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry) => {
    // The wire carries declaration digests as bare hex; a section is `{sha256, bytes}`. Both become one shape here.
    if (typeof entry === "string") {
      const sha256 = digest(entry);
      return sha256 ? [{ sha256 }] : [];
    }
    const parsed = parseFingerprint(entry);
    return parsed ? [parsed] : [];
  }).slice(0, cap);
}

function parseModelPin(raw: unknown): ModelPin | undefined {
  if (!isObject(raw)) return undefined;
  const provider = text(raw.provider);
  const modelId = text(raw.modelId);
  if (!provider || !modelId) return undefined;
  const api = text(raw.api);
  const contextWindow = positiveCount(raw.contextWindow);
  const maxTokens = positiveCount(raw.maxTokens);
  const thinking = text(raw.thinking);
  return {
    provider,
    modelId,
    ...(api && { api }),
    ...(contextWindow !== undefined && { contextWindow }),
    ...(maxTokens !== undefined && { maxTokens }),
    ...(thinking && { thinking }),
  };
}

function parseTrimTarget(raw: unknown): TrimTarget | undefined {
  if (!isObject(raw)) return undefined;
  const policy = text(raw.policy);
  if (!policy) return undefined;
  const high = count(raw.high);
  const low = count(raw.low);
  const target = count(raw.at);
  const background = integer(raw.background);
  const keepRecent = count(raw.keepRecent);
  return {
    policy,
    ...(high !== undefined && { high }),
    ...(low !== undefined && { low }),
    ...(target !== undefined && { at: target }),
    ...(background !== undefined && { background }),
    ...(keepRecent !== undefined && { keepRecent }),
  };
}

// A runtime budget with no readable number is absent, not a zero budget. `estimated` is kept only as recorded: this parser
// never mints the flag for a report that did not carry it.
export function parsePromptBudget(raw: unknown): PromptBudget | undefined {
  if (!isObject(raw)) return undefined;
  const window = positiveCount(raw.window);
  const reserve = count(raw.reserve);
  const usable = positiveCount(raw.usable);
  const instructions = count(raw.instructions);
  const tools = count(raw.tools);
  const fixed = count(raw.fixed);
  const history = integer(raw.history);
  const trim = parseTrimTarget(raw.trim);
  if ([window, reserve, usable, instructions, tools, fixed, history].every((value) => value === undefined) && !trim) {
    return undefined;
  }
  return {
    ...(typeof raw.estimated === "boolean" && { estimated: raw.estimated }),
    ...(window !== undefined && { window }),
    ...(reserve !== undefined && { reserve }),
    ...(usable !== undefined && { usable }),
    ...(instructions !== undefined && { instructions }),
    ...(tools !== undefined && { tools }),
    ...(fixed !== undefined && { fixed }),
    ...(history !== undefined && { history }),
    ...(trim && { trim }),
  };
}

function parseAttempt(raw: unknown): Attempt | undefined {
  if (!isObject(raw)) return undefined;
  const attempt = positiveCount(raw.attempt);
  if (attempt === undefined) return undefined;
  const dispatchedAt = epoch(raw.dispatchedAt);
  const refusedAt = epoch(raw.refusedAt);
  const recorded = raw.reading;
  // The explicit reading wins. A payload that recorded the timestamps but not the word is still readable from them.
  const reading: AttemptReading = recorded === "refused" || recorded === "dispatched" || recorded === "refused+dispatched"
    ? recorded
    : refusedAt !== undefined && dispatchedAt !== undefined
      ? "refused+dispatched"
      : dispatchedAt !== undefined
        ? "dispatched"
        : refusedAt !== undefined
          ? "refused"
          : "unknown";
  return {
    attempt,
    reading,
    ...(dispatchedAt !== undefined && { dispatchedAt }),
    ...(refusedAt !== undefined && { refusedAt }),
  };
}

function parseAttempts(raw: unknown): Attempt[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<number>();
  return raw.flatMap((entry) => {
    const parsed = parseAttempt(entry);
    if (!parsed || seen.has(parsed.attempt)) return [];
    seen.add(parsed.attempt);
    return [parsed];
  }).sort((left, right) => left.attempt - right.attempt).slice(-8);
}

function parseRequestReading(raw: unknown, attempts: Attempt[]): RequestReading {
  if (raw === "dispatched" || raw === "refused") return raw;
  // A stronger fact is not inferred from the attempts' order: one dispatched attempt means a provider was asked, and a
  // refused attempt with no dispatch means it was not. Anything else is unknown.
  if (attempts.some((attempt) => attempt.reading === "dispatched" || attempt.reading === "refused+dispatched")) {
    return "dispatched";
  }
  if (attempts.length > 0 && attempts.every((attempt) => attempt.reading === "refused")) return "refused";
  return "unknown";
}

function parseRequest(raw: unknown): EvidenceRequest | undefined {
  if (!isObject(raw)) return undefined;
  const composition = digest(raw.composition);
  if (!composition) return undefined;
  const attempts = parseAttempts(raw.attempts);
  const model = parseModelPin(raw.model);
  const budget = parsePromptBudget(raw.budget);
  return {
    composition,
    ...(epoch(raw.at) !== undefined && { at: epoch(raw.at) as number }),
    ...(raw.status === "prepared" && { status: "prepared" as const }),
    ...(model && { model }),
    reading: parseRequestReading(raw.reading, attempts),
    attempts,
    ...(budget && { budget }),
  };
}

function parseComposition(raw: unknown): Composition | undefined {
  if (!isObject(raw)) return undefined;
  const id = digest(raw.id);
  if (!id || !isObject(raw.prompt) || !isObject(raw.tools)) return undefined;
  const promptSha = digest(raw.prompt.sha256);
  const toolsSha = digest(raw.tools.sha256);
  if (!promptSha || !toolsSha) return undefined;
  const promptBytes = count(raw.prompt.bytes);
  const base = parseFingerprint(raw.prompt.base);
  const sections = parseFingerprints(raw.prompt.sections, 32);
  const promptOverflow = parseOverflow(raw.prompt.overflow);
  const layerCount = isObject(raw.prompt.layers) ? count(raw.prompt.layers.count) : undefined;
  const layerSha = isObject(raw.prompt.layers) ? digest(raw.prompt.layers.sha256) : undefined;
  const toolCount = count(raw.tools.count);
  const toolDigests = parseFingerprints(raw.tools.digests, 32);
  const toolOverflow = parseOverflow(raw.tools.overflow);
  return {
    id,
    prompt: {
      sha256: promptSha,
      ...(promptBytes !== undefined && { bytes: promptBytes }),
      ...(base && { base }),
      sections,
      ...(promptOverflow && { overflow: promptOverflow }),
      ...(layerSha && layerCount !== undefined && { layers: { sha256: layerSha, count: layerCount } }),
    },
    tools: {
      sha256: toolsSha,
      ...(toolCount !== undefined && { count: toolCount }),
      digests: toolDigests,
      ...(toolOverflow && { overflow: toolOverflow }),
    },
  };
}

function parseEvaluation(raw: unknown): EvidenceEvaluation | undefined {
  if (!isObject(raw)) return undefined;
  const type = text(raw.type);
  if (!type) return undefined;
  const scenarios = positiveCount(raw.scenarios);
  const status = text(raw.status) ?? text(raw.outcome) ?? text(raw.result);
  const model = text(raw.model);
  const baseline = text(raw.baseline);
  const detail = text(raw.detail);
  return {
    type,
    ...(status && { status }),
    ...(scenarios !== undefined && { scenarios }),
    ...(model && { model }),
    ...(baseline && { baseline }),
    ...(epoch(raw.at) !== undefined && { at: epoch(raw.at) as number }),
    ...(detail && { detail }),
  };
}

function parseReason(raw: unknown): UnavailableReason | undefined {
  return typeof raw === "string" && (UNAVAILABLE_REASONS as readonly string[]).includes(raw)
    ? (raw as UnavailableReason)
    : undefined;
}

// The evidence member of the authorized detail. A payload without it means this build cannot answer the question, which is
// distinct from an `unavailable` body that names why. A version this reader does not know is shown as unavailable, never
// guessed at.
export function parseExecutionEvidence(raw: unknown): ExecutionEvidence | undefined {
  if (!isObject(raw)) return undefined;
  const version = integer(raw.version) ?? EVIDENCE_VERSION;
  if (version !== EVIDENCE_VERSION) {
    return {
      version,
      availability: "unavailable",
      reason: "unsupported_version",
      compositions: [],
      requests: [],
    };
  }
  const availability = raw.availability === "available" ? "available" : "unavailable";
  const reason = parseReason(raw.reason);
  const legacy = raw.legacy === true;
  const evaluation = parseEvaluation(raw.evaluation);
  const compositions = availability === "available" && Array.isArray(raw.compositions)
    ? raw.compositions.flatMap((entry) => {
        const parsed = parseComposition(entry);
        return parsed ? [parsed] : [];
      }).slice(-8)
    : [];
  const requests = availability === "available" && Array.isArray(raw.requests)
    ? raw.requests.flatMap((entry) => {
        const parsed = parseRequest(entry);
        return parsed ? [parsed] : [];
      }).slice(-32)
    : [];
  return {
    version,
    availability,
    ...(reason && { reason }),
    ...(legacy && { legacy }),
    compositions,
    requests,
    ...(evaluation && { evaluation }),
  };
}

export function currentRequest(evidence: ExecutionEvidence | undefined): EvidenceRequest | undefined {
  return evidence?.requests.at(-1);
}

export function compositionFor(
  evidence: ExecutionEvidence | undefined,
  request: EvidenceRequest | undefined
): Composition | undefined {
  if (!evidence || !request) return undefined;
  return evidence.compositions.find((composition) => composition.id === request.composition);
}

// The request before this one in the same authorized evidence. Chronology is the request order the worker scoped to this
// execution - never the composition array, which is deduplicated and most-recently-used and therefore cannot represent a
// return to an earlier composition (A -> B -> A).
export function previousRequest(
  evidence: ExecutionEvidence | undefined,
  request: EvidenceRequest | undefined
): EvidenceRequest | undefined {
  if (!evidence || !request) return undefined;
  const index = evidence.requests.lastIndexOf(request);
  return index > 0 ? evidence.requests[index - 1] : undefined;
}

// What moved between two requests' compositions, said in words an owner reads. Both sides are the scoped requests' own
// compositions, so a return to an earlier composition is still a change from the request before it. Section and tool
// changes are by position, derived from the stored digests - never from a record-level diff and never by a name.
export function compositionChanges(
  previous: Composition | undefined,
  current: Composition | undefined
): string[] {
  if (!previous || !current || previous.id === current.id) return [];
  const changes: string[] = [];
  if (previous.prompt.sha256 !== current.prompt.sha256) changes.push("whole prompt");
  if (previous.prompt.base?.sha256 !== current.prompt.base?.sha256) changes.push("base instructions");
  if (previous.prompt.layers?.sha256 !== current.prompt.layers?.sha256) changes.push("layer split");
  changes.push(...positionalChanges("section", previous.prompt.sections, current.prompt.sections,
    previous.prompt.overflow?.sha256, current.prompt.overflow?.sha256));
  changes.push(...positionalChanges("tool declaration", previous.tools.digests, current.tools.digests,
    previous.tools.overflow?.sha256, current.tools.overflow?.sha256));
  // An identity moved for a reason these digests cannot name is still a change: say so rather than claim it did not.
  if (changes.length === 0) changes.push("prompt or tool fingerprint");
  // Both groups can carry the overflow aggregate; the owner reads one statement, not the same one twice.
  return [...new Set(changes)];
}

function positionalChanges(
  label: string,
  previous: Fingerprint[],
  current: Fingerprint[],
  previousOverflow: string | undefined,
  currentOverflow: string | undefined
): string[] {
  const changes: string[] = [];
  const common = Math.min(previous.length, current.length);
  const changed: number[] = [];
  for (let index = 0; index < common; index += 1) {
    if (previous[index]?.sha256 !== current[index]?.sha256) changed.push(index);
  }
  if (changed.length > 0) {
    const plural = label.endsWith("s") ? label : `${label}s`;
    const indexes = changed.map((index) => String(index + 1)).join(", ");
    changes.push(`${plural} ${indexes} changed`);
  }
  if (current.length > previous.length) {
    const added = current.length - previous.length;
    changes.push(`${added} ${label}${added === 1 ? "" : "s"} added`);
  }
  if (previous.length > current.length) {
    const removed = previous.length - current.length;
    changes.push(`${removed} ${label}${removed === 1 ? "" : "s"} removed`);
  }
  if (previousOverflow !== currentOverflow) changes.push("digests past the stored bound");
  return changes;
}

export function shortDigest(sha256: string, length = 12): string {
  return sha256.slice(0, length);
}

export function bytesLabel(bytes: number | undefined): string {
  return bytes === undefined ? "not measured" : `${bytes.toLocaleString("en-US")} bytes`;
}

export function tokensLabel(tokens: number | undefined): string {
  return tokens === undefined ? "not measured" : `${tokens.toLocaleString("en-US")} tokens`;
}

export function formatEpoch(value: number | undefined): string | undefined {
  if (value === undefined) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toLocaleString();
}

export function isoEpoch(value: number | undefined): string | undefined {
  if (value === undefined) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

export type EvidenceReading = { label: string; note: string };

// Why the payload could not answer, in the producer's own vocabulary. `unreadable` and `invalid` must never read as
// "nothing ran", and `not_recorded` on a finished execution is the legacy or rolled-out-of-bound reading.
export function unavailableReading(evidence: ExecutionEvidence | undefined): EvidenceReading {
  if (!evidence) {
    return {
      label: "Unavailable",
      note: "This build does not report prompt evidence for the execution detail, so nothing is claimed about the request.",
    };
  }
  const legacy = evidence.legacy === true
    ? " This execution finished before the evidence existed, or its record rolled out of the retained bound; it is not retained."
    : "";
  switch (evidence.reason) {
    case "no_execution":
      return { label: "Unavailable · no execution", note: "This Task has no admitted execution yet, so there is no request to describe." };
    case "no_submission":
      return { label: "Unavailable · no submission", note: "An execution exists but no Pi submission has been recorded for it yet." };
    case "not_current":
      return { label: "Unavailable · execution changed", note: "The retained execution no longer matches this Task." };
    case "not_recorded":
      return { label: "Unavailable · not retained", note: `No prompt evidence was retained for this execution's own submission.${legacy}` };
    case "unreadable":
      return { label: "Unavailable · unreadable", note: "The durable evidence read failed. This is not a claim that nothing ran." };
    case "invalid":
      return { label: "Unavailable · invalid", note: "The retained evidence did not validate. This is not a claim that nothing ran." };
    case "unsupported_version":
      return { label: "Unavailable · version", note: `This view does not recognise evidence version ${evidence.version}, so it reads none of it.` };
    default:
      return { label: "Unavailable", note: `The evidence is unavailable${evidence.reason ? ` (${evidence.reason})` : ""}; nothing is claimed about the request.` };
  }
}

// One statement for the whole evidence block.
export function evidenceReading(evidence: ExecutionEvidence | undefined): EvidenceReading {
  if (!evidence || evidence.availability === "unavailable") return unavailableReading(evidence);
  if (evidence.compositions.length === 0 || evidence.requests.length === 0) {
    return {
      label: "Available · no composition",
      note: "The payload said evidence was available but named no readable composition or request, so nothing is claimed.",
    };
  }
  return {
    label: "Available",
    note: "Digests and sizes only. No prompt text, section or tool name, workspace path or credential is part of this evidence.",
  };
}

// The facts of one request, including the honest reading of an attempt that recorded no transport boundary.
export function requestReading(request: EvidenceRequest): {
  prepared: string;
  reading: EvidenceReading;
  attempts: { attempt: number; facts: AttemptReading; detail: string; at?: number }[];
} {
  const attempts = request.attempts.map((attempt) => ({
    attempt: attempt.attempt,
    facts: attempt.reading,
    detail: attemptDetail(attempt.reading),
    at: attempt.dispatchedAt ?? attempt.refusedAt,
  }));
  const prepared = request.status === "prepared"
    ? "Prepared before any provider was involved."
    : "Preparation status not recorded; the request is shown as recorded.";
  return {
    prepared,
    reading: {
      label: request.reading === "unknown" ? "Transport unmeasured" : request.reading,
      note: requestDetail(request.reading, request.attempts),
    },
    attempts,
  };
}

function attemptDetail(reading: AttemptReading): string {
  switch (reading) {
    case "refused":
      return "The context cut answered this attempt, so no provider was asked.";
    case "dispatched":
      return "The provider object was entered for this attempt. This does not say a model read or answered it.";
    case "refused+dispatched":
      return "The cut answered this attempt and it also entered a provider; both facts are recorded.";
    default:
      return "No transport fact was recorded: prepared, and then unmeasured.";
  }
}

function requestDetail(reading: RequestReading, attempts: Attempt[]): string {
  if (reading === "dispatched") return "A provider was asked for this request.";
  if (reading === "refused") return "The context cut answered every recorded attempt, so no provider was asked.";
  return attempts.length === 0
    ? "Prepared, and no attempt was observed. That is unmeasured, not a pass."
    : "No attempt recorded a transport fact. That is unmeasured, not a pass.";
}

// The runtime budget, read exactly as the producer defines it. A negative history is an overrun and is named as one.
export function budgetReading(budget: PromptBudget | undefined): EvidenceReading {
  if (!budget) {
    return {
      label: "Unmeasured",
      note: "No prompt budget was derived for this request, so no window, reserve or history number is claimed.",
    };
  }
  if (budget.history !== undefined && budget.history < 0) {
    return {
      label: "Overrun",
      note: `The fixed layers alone exceed the input budget by ${Math.abs(budget.history).toLocaleString("en-US")} tokens. This overrun is shown, not clamped to zero.`,
    };
  }
  return {
    label: "Measured",
    note: "Estimated with Pi's own token estimate over the served bytes, not billed usage.",
  };
}

export function evaluationReading(evaluation: EvidenceEvaluation | undefined): EvidenceReading {
  if (!evaluation) {
    return {
      label: "Unmeasured",
      note: "No evaluation was run for this execution. A missing evaluation is unmeasured, not passed.",
    };
  }
  const type = evaluationTypeLabel(evaluation.type);
  const result = evaluation.status ?? "result not recorded";
  return {
    label: `${type} · ${result}`,
    note: evaluation.detail ?? (evaluation.type === "host-replay"
      ? "Host replay drives this host offline with recorded model outputs and stubbed effects."
      : evaluation.type === "behavioral"
        ? "Behavioural evaluation asks fresh model responses; it is separate from host replay."
        : "The payload names an evaluation type this view does not recognise; its result is shown as recorded."),
  };
}

export function evaluationTypeLabel(type: EvaluationType): string {
  if (type === "host-replay") return "Host replay";
  if (type === "behavioral") return "Behavioural evaluation";
  return type;
}
