// Recorded evaluation readings for #104, matched fail-closed by exact composition digest and (for behavioral runs)
// exact pinned model. This module never runs a model, never fabricates a pass, and never stores raw prompts, assistant
// outputs, transcripts, or provider error strings.
import { randomBytes } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  EVALUATION_STATUSES, EVALUATION_TYPES, PROMPT_EVIDENCE_VIEW_LIMITS, boundedEvaluation,
} from './prompt-evidence-view.mjs';

export const EVAL_EVIDENCE_SCHEMA = 'manolo.eval-evidence/v1';
export const EVAL_EVIDENCE_FILENAME = 'eval-evidence.json';
export const MAX_EVAL_ENTRIES = 64;
export const MAX_EVAL_FILE_BYTES = 256 * 1024;

const BEHAVIORAL_REPORT_SCHEMA = 'manolo.behavioral-eval/report/v1';
const SURFACES = Object.freeze(['conversation', 'task']);
const HEX = /^[0-9a-f]{64}$/;
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]|\p{Bidi_Control}/u;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/;

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function cleanString(value, limit) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.toWellFormed() !== trimmed || UNSAFE.test(trimmed)) return undefined;
  return trimmed.slice(0, limit);
}

function parseEpoch(value) {
  if (Number.isSafeInteger(value) && value > 0 && !Number.isNaN(new Date(value).getTime())) return value;
  if (typeof value === 'string' && ISO_TIMESTAMP.test(value) && !UNSAFE.test(value)) {
    const parsed = Date.parse(value);
    if (Number.isSafeInteger(parsed) && parsed > 0 && !Number.isNaN(new Date(parsed).getTime())) return parsed;
  }
  return undefined;
}

function normalizeModelPin(value) {
  if (!isObject(value)) return undefined;
  const provider = cleanString(value.provider, PROMPT_EVIDENCE_VIEW_LIMITS.provider);
  const modelId = cleanString(value.modelId, PROMPT_EVIDENCE_VIEW_LIMITS.modelId);
  if (provider === undefined || modelId === undefined) return undefined;
  const thinkingLevel = cleanString(value.thinkingLevel ?? value.thinking, PROMPT_EVIDENCE_VIEW_LIMITS.thinking);
  return {
    provider,
    modelId,
    ...(thinkingLevel !== undefined && { thinkingLevel }),
  };
}

function formatBehavioralModel(model) {
  if (!model) return undefined;
  const label = model.thinkingLevel
    ? `${model.provider}/${model.modelId} (thinking ${model.thinkingLevel})`
    : `${model.provider}/${model.modelId}`;
  return cleanString(label, PROMPT_EVIDENCE_VIEW_LIMITS.evaluationModel);
}

function normalizeEntry(raw) {
  if (!isObject(raw)) return undefined;
  if (!EVALUATION_TYPES.includes(raw.type)) return undefined;
  if (!SURFACES.includes(raw.surface)) return undefined;
  if (typeof raw.promptSha256 !== 'string' || !HEX.test(raw.promptSha256)) return undefined;
  if (typeof raw.toolsSha256 !== 'string' || !HEX.test(raw.toolsSha256)) return undefined;
  if (!EVALUATION_STATUSES.includes(raw.status)) return undefined;
  const model = raw.type === 'behavioral' ? normalizeModelPin(raw.model) : undefined;
  if (raw.type === 'behavioral' && model === undefined) return undefined;
  const scenarios = Number.isSafeInteger(raw.scenarios) && raw.scenarios > 0 ? raw.scenarios : undefined;
  const baseline = cleanString(raw.baseline, PROMPT_EVIDENCE_VIEW_LIMITS.evaluationBaseline);
  const at = parseEpoch(raw.at);
  const detail = cleanString(raw.detail, PROMPT_EVIDENCE_VIEW_LIMITS.evaluationDetail);
  return {
    type: raw.type,
    surface: raw.surface,
    promptSha256: raw.promptSha256,
    toolsSha256: raw.toolsSha256,
    status: raw.status,
    ...(scenarios !== undefined && { scenarios }),
    ...(model !== undefined && { model }),
    ...(baseline !== undefined && { baseline }),
    ...(at !== undefined && { at }),
    ...(detail !== undefined && { detail }),
  };
}

function entryKey(entry) {
  return [
    entry.type,
    entry.surface,
    entry.promptSha256,
    entry.toolsSha256,
    entry.model?.provider ?? '',
    entry.model?.modelId ?? '',
    entry.model?.thinkingLevel ?? '',
  ].join('\u0000');
}

/** Resolve the operator-configured evaluation store path, or the worker data directory's default file. */
export function evalEvidencePath({ dataDir, path } = {}) {
  if (typeof path === 'string' && path.trim().length > 0) return path.trim();
  if (typeof dataDir === 'string' && dataDir.trim().length > 0) return join(dataDir.trim(), EVAL_EVIDENCE_FILENAME);
  return undefined;
}

/**
 * Read and validate the recorded evaluation store. Missing, unreadable, oversized, or corrupt files return `undefined`
 * rather than throwing, so an execution detail fails closed to `Unmeasured`.
 */
export function readEvaluationStore({ dataDir, path } = {}) {
  const file = evalEvidencePath({ dataDir, path });
  if (file === undefined) return undefined;
  let info;
  try {
    info = statSync(file);
  } catch {
    return undefined;
  }
  if (!info.isFile() || info.size > MAX_EVAL_FILE_BYTES) return undefined;
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
  if (Buffer.byteLength(raw, 'utf8') > MAX_EVAL_FILE_BYTES) return undefined;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isObject(parsed) || parsed.schema !== EVAL_EVIDENCE_SCHEMA || !Array.isArray(parsed.entries)) return undefined;
  const entries = parsed.entries.flatMap(entry => {
    const normalized = normalizeEntry(entry);
    return normalized ? [normalized] : [];
  }).slice(-MAX_EVAL_ENTRIES);
  return { schema: EVAL_EVIDENCE_SCHEMA, entries };
}

/**
 * Persist validated evaluation entries atomically, deduplicating by `(type, surface, promptSha256, toolsSha256, model)`
 * and keeping the newest `MAX_EVAL_ENTRIES`.
 */
export async function writeEvaluationEntries({ path, dataDir, entries } = {}) {
  const file = evalEvidencePath({ dataDir, path });
  if (file === undefined) throw new Error('Evaluation store path requires path or dataDir.');
  if (!Array.isArray(entries) || entries.length === 0) throw new Error('No evaluation entries to write.');
  const normalized = entries.map((entry, index) => {
    const clean = normalizeEntry(entry);
    if (!clean) throw new Error(`Invalid evaluation entry at index ${index}.`);
    return clean;
  });
  const existing = readEvaluationStore({ path: file })?.entries ?? [];
  const merged = new Map();
  for (const entry of [...existing, ...normalized]) {
    const key = entryKey(entry);
    merged.delete(key);
    merged.set(key, entry);
  }
  const bounded = [...merged.values()].slice(-MAX_EVAL_ENTRIES);
  const dir = dirname(file);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.eval-evidence.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  const payload = JSON.stringify({ schema: EVAL_EVIDENCE_SCHEMA, entries: bounded }, null, 2);
  try {
    await writeFile(tmp, `${payload}\n`, { encoding: 'utf8', mode: 0o600 });
    await rename(tmp, file);
  } catch (error) {
    await unlink(tmp).catch(() => {});
    throw error;
  }
  return { path: file, entries: bounded };
}

/** Record a redacted summary of a `behavioral-eval` report for each surface composition it measured. */
export async function recordBehavioralEvaluation({ path, dataDir, report, baseline, at } = {}) {
  if (!isObject(report) || report.schema !== BEHAVIORAL_REPORT_SCHEMA) {
    throw new Error('Behavioral evaluation record requires a manolo.behavioral-eval/report/v1 report.');
  }
  if (!EVALUATION_STATUSES.includes(report.status)) {
    throw new Error(`Invalid behavioral evaluation status: ${String(report.status)}`);
  }
  const model = normalizeModelPin(report.model);
  if (!model) throw new Error('Behavioral evaluation report must name a valid provider/modelId.');
  if (!isObject(report.compositions)) throw new Error('Behavioral evaluation report has no compositions.');
  const timestamp = parseEpoch(at ?? report.evaluatedAt) ?? Date.now();
  const counts = isObject(report.counts) ? report.counts : {};
  const pass = Number.isSafeInteger(counts.pass) && counts.pass >= 0 ? counts.pass : 0;
  const fail = Number.isSafeInteger(counts.fail) && counts.fail >= 0 ? counts.fail : 0;
  const unmeasured = Number.isSafeInteger(counts.unmeasured) && counts.unmeasured >= 0 ? counts.unmeasured : 0;
  const scenarios = Number.isSafeInteger(report.scenariosTotal) && report.scenariosTotal > 0
    ? report.scenariosTotal
    : (Array.isArray(report.scenarios) && report.scenarios.length > 0 ? report.scenarios.length : undefined);
  const defaultBaseline = report.baseline?.schema
    ? `${report.baseline.schema}${report.profile ? ` (${report.profile})` : ''}`
    : report.profile;
  const baselineLabel = cleanString(baseline, PROMPT_EVIDENCE_VIEW_LIMITS.evaluationBaseline)
    ?? cleanString(defaultBaseline, PROMPT_EVIDENCE_VIEW_LIMITS.evaluationBaseline);
  const detail = `${pass} pass, ${fail} fail, ${unmeasured} unmeasured`;

  const entries = [];
  for (const surface of SURFACES) {
    const fingerprint = report.compositions[surface];
    if (!isObject(fingerprint)) continue;
    const promptSha256 = typeof fingerprint.promptSha256 === 'string' && HEX.test(fingerprint.promptSha256)
      ? fingerprint.promptSha256
      : fingerprint.instructionsSha256;
    if (typeof promptSha256 !== 'string' || !HEX.test(promptSha256)) continue;
    if (typeof fingerprint.toolsSha256 !== 'string' || !HEX.test(fingerprint.toolsSha256)) continue;
    entries.push({
      type: 'behavioral',
      surface,
      promptSha256,
      toolsSha256: fingerprint.toolsSha256,
      status: report.status,
      ...(scenarios !== undefined && { scenarios }),
      model,
      ...(baselineLabel !== undefined && { baseline: baselineLabel }),
      at: timestamp,
      detail,
    });
  }
  if (entries.length === 0) throw new Error('Behavioral evaluation report contained no valid surface composition fingerprints.');
  return writeEvaluationEntries({ path, dataDir, entries });
}

function replayReportPassed(report, recording) {
  if (!isObject(report)) return false;
  if (report.networkCalls !== 0) return false;
  if (!Array.isArray(report.unrecordedRequests) || report.unrecordedRequests.length > 0) return false;
  if (!Array.isArray(report.unconsumedOutputs) || report.unconsumedOutputs.length > 0) return false;
  if (!Array.isArray(report.unaccountedResults) || report.unaccountedResults.length > 0) return false;
  if (!Array.isArray(report.toolFailures) || report.toolFailures.length > 0) return false;
  if (!isObject(report.counts) || !Number.isSafeInteger(report.counts.unexpectedFailures) || report.counts.unexpectedFailures !== 0) {
    return false;
  }
  if (isObject(recording?.expect)) {
    const expect = recording.expect;
    for (const key of ['tasks', 'duplicateTasks', 'inboxItems', 'inboxResponses', 'correctiveTurns', 'unexpectedFailures', 'turns']) {
      if (report.counts[key] !== expect[key]) return false;
    }
    if (report.counts.taskStatus !== expect.taskStatus) return false;
    for (const [lane, value] of Object.entries(expect.modelRequests ?? {})) {
      if ((report.modelRequests?.[lane] ?? 0) !== value) return false;
    }
    for (const [tool, value] of Object.entries(expect.toolCalls ?? {})) {
      if ((report.toolCallCounts?.[tool] ?? 0) !== value) return false;
    }
  }
  return true;
}

/**
 * Record a redacted summary of one or more `host-replay` reports for each surface composition exercised. Never marks a
 * failed replay as `pass`, and never attaches a `model` pin to a `host-replay` entry.
 */
export async function recordHostReplayEvaluation({ path, dataDir, report, reports, recording, baseline, at } = {}) {
  const list = Array.isArray(reports) ? reports : (report !== undefined ? [{ report, recording }] : []);
  if (list.length === 0) throw new Error('Host replay evaluation record requires at least one report.');
  const timestamp = parseEpoch(at) ?? Date.now();
  const bySurfaceDigest = new Map();
  for (const item of list) {
    const rep = isObject(item?.report) ? item.report : item;
    const rec = isObject(item?.report) ? item.recording : recording;
    if (!isObject(rep) || !isObject(rep.compositions)) continue;
    const passed = replayReportPassed(rep, rec);
    for (const surface of SURFACES) {
      const comp = rep.compositions[surface];
      if (!isObject(comp)) continue;
      if (typeof comp.promptSha256 !== 'string' || !HEX.test(comp.promptSha256)) continue;
      if (typeof comp.toolsSha256 !== 'string' || !HEX.test(comp.toolsSha256)) continue;
      const key = `${surface}\u0000${comp.promptSha256}\u0000${comp.toolsSha256}`;
      const bucket = bySurfaceDigest.get(key) ?? {
        surface, promptSha256: comp.promptSha256, toolsSha256: comp.toolsSha256,
        pass: 0, fail: 0, scenarios: [],
      };
      if (passed) bucket.pass += 1;
      else bucket.fail += 1;
      if (typeof rep.scenario === 'string' && rep.scenario.length > 0) bucket.scenarios.push(rep.scenario);
      bySurfaceDigest.set(key, bucket);
    }
  }
  if (bySurfaceDigest.size === 0) throw new Error('Host replay report contained no surface composition fingerprints.');
  const entries = [...bySurfaceDigest.values()].map(bucket => {
    const total = bucket.pass + bucket.fail;
    const status = bucket.fail > 0 ? 'fail' : 'pass';
    const defaultBaseline = bucket.scenarios.length === 1
      ? bucket.scenarios[0]
      : (bucket.scenarios.length > 1 ? bucket.scenarios.join(', ') : 'host-replay');
    const baselineLabel = cleanString(baseline, PROMPT_EVIDENCE_VIEW_LIMITS.evaluationBaseline)
      ?? cleanString(defaultBaseline, PROMPT_EVIDENCE_VIEW_LIMITS.evaluationBaseline);
    const detail = `${bucket.pass} pass, ${bucket.fail} fail (${total} ${total === 1 ? 'scenario' : 'scenarios'})`;
    return {
      type: 'host-replay',
      surface: bucket.surface,
      promptSha256: bucket.promptSha256,
      toolsSha256: bucket.toolsSha256,
      status,
      scenarios: total,
      ...(baselineLabel !== undefined && { baseline: baselineLabel }),
      at: timestamp,
      detail,
    };
  });
  return writeEvaluationEntries({ path, dataDir, entries });
}

function modelMatches(entryModel, requestModel) {
  if (!entryModel || !requestModel) return false;
  if (entryModel.provider !== requestModel.provider) return false;
  if (entryModel.modelId !== requestModel.modelId) return false;
  return (entryModel.thinkingLevel ?? 'off') === (requestModel.thinking ?? 'off');
}

function toWireEvaluation(entry) {
  return boundedEvaluation({
    type: entry.type,
    status: entry.status,
    ...(entry.scenarios !== undefined && { scenarios: entry.scenarios }),
    ...(entry.type === 'behavioral' && { model: formatBehavioralModel(entry.model) }),
    ...(entry.baseline !== undefined && { baseline: entry.baseline }),
    ...(entry.at !== undefined && { at: entry.at }),
    ...(entry.detail !== undefined && { detail: entry.detail }),
  });
}

/**
 * Match a recorded evaluation entry to an available `promptEvidenceView` on `surface` (`'conversation'` or `'task'`).
 * Requires exact `prompt.sha256` and `tools.sha256` match against the execution's active request, and exact pinned model
 * (plus thinking level) match for `behavioral`. Prefers `behavioral` over `host-replay`, never relabels one as the other,
 * and returns `undefined` on any drift or missing reading.
 */
export function matchEvaluation({ store, view, surface } = {}) {
  if (!isObject(store) || !Array.isArray(store.entries)) return undefined;
  if (!isObject(view) || view.availability !== 'available') return undefined;
  if (!SURFACES.includes(surface)) return undefined;
  const request = Array.isArray(view.requests) ? view.requests.at(-1) : undefined;
  if (!isObject(request) || typeof request.composition !== 'string') return undefined;
  const composition = Array.isArray(view.compositions)
    ? view.compositions.find(item => item.id === request.composition)
    : undefined;
  const promptSha256 = composition?.prompt?.sha256;
  const toolsSha256 = composition?.tools?.sha256;
  if (typeof promptSha256 !== 'string' || !HEX.test(promptSha256)) return undefined;
  if (typeof toolsSha256 !== 'string' || !HEX.test(toolsSha256)) return undefined;

  const matchesDigest = entry => entry.surface === surface
    && entry.promptSha256 === promptSha256
    && entry.toolsSha256 === toolsSha256;

  for (let index = store.entries.length - 1; index >= 0; index -= 1) {
    const entry = store.entries[index];
    if (entry?.type === 'behavioral' && matchesDigest(entry) && modelMatches(entry.model, request.model)) {
      return toWireEvaluation(entry);
    }
  }
  for (let index = store.entries.length - 1; index >= 0; index -= 1) {
    const entry = store.entries[index];
    if (entry?.type === 'host-replay' && matchesDigest(entry)) {
      return toWireEvaluation(entry);
    }
  }
  return undefined;
}

/** Build the read-only lookup injected into Task and Conversation `promptEvidence` routes. */
export function createEvaluationLookup({ dataDir, path } = {}) {
  return ({ view, surface }) => {
    const store = readEvaluationStore({ dataDir, path });
    return matchEvaluation({ store, view, surface });
  };
}
