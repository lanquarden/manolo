import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { MAX_TASK_NOTE, REVIEW_VERDICTS, REVIEW_VERDICT_UNSTATED, TASK_STATUSES } from './view-limits.mjs';
import {
  blueprintSnapshot as buildBlueprintSnapshot, isSafeBranch, sealBlueprintSnapshot, verifyBlueprintSnapshot,
} from './work-blueprints.mjs';

export { REVIEW_VERDICTS, REVIEW_VERDICT_UNSTATED };

// Pure declarative plan validator, Board batch compiler, and deterministic outcome gates (#95).
//
// Nothing in this module touches SQLite, the worker scheduler, or the network, and nothing grants
// merge, deploy, or execution authority. Validation runs before any write so an invalid,
// oversized, cyclic, unpinned, or unauthorized plan produces zero Board tasks.

export const PLAN_VERSION = 1;
// The pure filing digest below is preparation for an exact private approval, not an approval itself. These names are the
// domain separation that keeps it from being confused with any other Manolo digest; the decision ledger uses the same
// action name for signature verification. Nothing in this module mints, verifies, stores or spends an approval.
export const PLAN_FILING_ACTION = 'plan.file';
export const PLAN_FILING_DIGEST_DOMAIN = 'manolo.plan.filing';
export const PLAN_FILING_DIGEST_VERSION = 1;
export const MAX_PLAN_TASKS = 100;
export const MAX_PLAN_NEEDS = 20;
export const MAX_PLAN_ASSIGNMENT = 4000;
export const MAX_PLAN_IDEMPOTENCY_KEY = 128;

export const PLAN_ASSIGNMENT_SCHEMA_NAME = 'manolo.assignment';
export const PLAN_ASSIGNMENT_SCHEMA_VERSION = 1;

export const ALLOWED_INPUT_BINDINGS = Object.freeze(['reviewOf']);
export const DEFAULT_ACCEPTED_VERDICTS = Object.freeze(['go', 'go_with_nits']);

const PLAN_KEY_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;
const RESERVED_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype', 'toString', 'valueOf', 'hasOwnProperty']);
const PLAN_BOARD_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const CHANNEL_PATTERN = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;
const BLUEPRINT_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
const PROFILE_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;
const ACTOR_PATTERN = /^[a-z][a-z0-9_-]{0,31}:[a-z][a-z0-9_-]{0,31}:[a-z][a-z0-9_-]{0,63}(?:\+[a-z][a-z0-9_-]{0,31})?$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const COMMIT_PATTERN = /^[0-9a-f]{40,64}$/;
const INPUT_HANDOFF_REF = /^([a-z][a-z0-9_-]{0,63})\.handoff$/;
const REQUIRES_VERDICT_KEY = /^([a-z][a-z0-9_-]{0,63})\.verdict$/;
const THINKING_LEVELS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

// Reject private paths, planted secrets, control characters, and bidi overrides from reaching
// Board payloads or bindings.
const UNSAFE_VALUE = /PRIVATE-|\/home\/|(?:^|\/)\.\.(?:\/|$)|(?:^|[^A-Za-z0-9])sk-[A-Za-z0-9]|Bearer\s|[\u0000-\u0008\u000b-\u001f\u007f-\u009f]|\p{Bidi_Control}/u;
const STORABLE_UNSAFE = /[\u0000\ud800-\udfff]/;

const PLAN_TOP_FIELDS = new Set(['version', 'board', 'channel', 'idempotencyKey', 'agent', 'actor', 'tasks']);
const PLAN_TASK_FIELDS = new Set([
  'key',
  'blueprint',
  'catalogRevision',
  'blueprintRevision',
  'assignment',
  'for',
  'actor',
  'needs',
  'inputs',
  'requires',
  'labels',
]);
const DONE_STATES = new Set(['done', 'completed']);
const FAILED_STATES = new Set(['failed']);
const CANCELLED_STATES = new Set(['cancelled', 'canceled']);

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isPlainObject = value => {
  if (!isObject(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

const freeze = value => {
  if (Array.isArray(value)) return Object.freeze(value.map(freeze));
  if (isObject(value)) {
    const out = Object.getPrototypeOf(value) === null ? Object.create(null) : {};
    for (const [k, v] of Object.entries(value)) {
      Object.defineProperty(out, k, { value: freeze(v), enumerable: true, writable: false, configurable: false });
    }
    return Object.freeze(out);
  }
  return value;
};

export function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'undefined';
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const keys = Object.keys(value).filter(k => value[k] !== undefined).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
}

export function digestOf(value) {
  return createHash('sha256').update(canonical(value), 'utf8').digest('hex');
}

function sha256Text(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex');
}

const refuse = (code, facts = {}) => freeze({ ok: false, code, ...facts });

function cleanSafeText(value, max, { allowSlash = true } = {}) {
  if (typeof value !== 'string' || !value.isWellFormed() || STORABLE_UNSAFE.test(value)) return null;
  const normalized = value.replace(/\r\n?/g, '\n').trim();
  if (!normalized || normalized.length > max || UNSAFE_VALUE.test(normalized)) return null;
  if (!allowSlash && (normalized.includes('..') || normalized.includes('//') || normalized.startsWith('/') || normalized.endsWith('/'))) {
    return null;
  }
  return normalized;
}

function isSafePlanKey(value) {
  return typeof value === 'string'
    && PLAN_KEY_PATTERN.test(value)
    && !RESERVED_PROTO_KEYS.has(value)
    && !UNSAFE_VALUE.test(value);
}

function isValidChannel(value) {
  if (typeof value !== 'string' || value.length < 1 || value.length > 128) return false;
  if (value.startsWith('/') || value.endsWith('/') || value.includes('//') || value.includes('..')) return false;
  return CHANNEL_PATTERN.test(value) && !UNSAFE_VALUE.test(value);
}

function isValidBoard(value) {
  if (typeof value !== 'string' || value.length < 1 || value.length > 128) return false;
  if (value.startsWith('/') || value.endsWith('/') || value.includes('//') || value.includes('..')) return false;
  return PLAN_BOARD_PATTERN.test(value) && !UNSAFE_VALUE.test(value);
}

function mapLookup(collection, key) {
  if (!collection || typeof key !== 'string') return undefined;
  if (collection instanceof Map) return collection.get(key);
  if (isObject(collection) && Object.hasOwn(collection, key)) return collection[key];
  return undefined;
}

function catalogEntries(catalog) {
  const blueprints = catalog?.blueprints;
  const profiles = catalog?.profiles;
  if (!blueprints || (!(blueprints instanceof Map) && !isObject(blueprints))) return null;
  return { blueprints, profiles };
}

function resolveProfileSpec(recipe, profiles) {
  if (isObject(recipe.profile)) {
    return recipe.profile;
  }
  if (typeof recipe.profile === 'string') {
    const lookedUp = mapLookup(profiles, recipe.profile);
    if (!isObject(lookedUp)) return null;
    return { id: lookedUp.id ?? recipe.profile, ...lookedUp };
  }
  return null;
}

function computeCatalogRevision(id, recipe) {
  if (typeof recipe.catalogRevision === 'string' && SHA256_PATTERN.test(recipe.catalogRevision)) {
    return recipe.catalogRevision;
  }
  if (typeof recipe.revision === 'string' && SHA256_PATTERN.test(recipe.revision)) {
    return recipe.revision;
  }
  return digestOf({
    id,
    description: recipe.description ?? '',
    instructions: recipe.instructions ?? '',
    tools: recipe.tools ?? null,
    repository: recipe.repository ?? null,
    workspace: recipe.workspace ?? null,
    profile: typeof recipe.profile === 'string' ? recipe.profile : recipe.profile?.id ?? null,
  });
}

function computeResolvedRevision(id, catalogRevision, profile) {
  return digestOf({
    id,
    catalogRevision,
    profile: {
      id: profile.id,
      description: profile.description ?? '',
      provider: profile.provider ?? null,
      model: profile.model,
      thinkingLevel: profile.thinkingLevel ?? null,
    },
  });
}

/**
 * Resolves and pins a Blueprint against a trusted catalog (#98 revisions).
 * Rejects unknown blueprints, unavailable profiles, credential-shaped model IDs,
 * and requested revision mismatches without substituting anything.
 */
export function resolveCatalogPin(catalog, {
  blueprint,
  catalogRevision,
  blueprintRevision,
  agent,
  actor,
  identities,
} = {}) {
  if (typeof blueprint !== 'string' || !BLUEPRINT_PATTERN.test(blueprint) || UNSAFE_VALUE.test(blueprint)) {
    return refuse('invalid_blueprint', { blueprint: typeof blueprint === 'string' ? blueprint.slice(0, 32) : null });
  }
  const parsed = catalogEntries(catalog);
  if (!parsed) return refuse('catalog_missing');
  const recipe = mapLookup(parsed.blueprints, blueprint);
  if (!isObject(recipe)) return refuse('unknown_blueprint', { blueprint });

  const observedCatalogRevision = computeCatalogRevision(blueprint, recipe);
  const requestedCatalogRevision = catalogRevision ?? blueprintRevision;
  if (requestedCatalogRevision !== undefined) {
    if (typeof requestedCatalogRevision !== 'string' || !SHA256_PATTERN.test(requestedCatalogRevision)) {
      return refuse('invalid_blueprint_revision', { blueprint });
    }
    if (requestedCatalogRevision !== observedCatalogRevision) {
      return refuse('blueprint_revision_mismatch', {
        blueprint,
        requested: requestedCatalogRevision,
        observed: observedCatalogRevision,
      });
    }
  }

  const profileSpec = resolveProfileSpec(recipe, parsed.profiles);
  if (!isObject(profileSpec)) {
    return refuse('profile_unavailable', { blueprint, profile: typeof recipe.profile === 'string' ? recipe.profile : 'invalid' });
  }
  const profileId = profileSpec.id ?? (typeof recipe.profile === 'string' ? recipe.profile : undefined);
  if (typeof profileId !== 'string' || !PROFILE_PATTERN.test(profileId) || UNSAFE_VALUE.test(profileId)) {
    return refuse('profile_unavailable', { blueprint, profile: 'invalid' });
  }
  const model = profileSpec.model;
  if (typeof model !== 'string' || !MODEL_PATTERN.test(model) || UNSAFE_VALUE.test(model)
      || model.includes('..') || model.includes('//') || model.startsWith('/') || model.endsWith('/')) {
    return refuse('invalid_model', { blueprint, profile: profileId });
  }
  const thinkingLevel = profileSpec.thinkingLevel;
  if (thinkingLevel !== undefined && (typeof thinkingLevel !== 'string' || !THINKING_LEVELS.has(thinkingLevel))) {
    return refuse('invalid_thinking_level', { blueprint, profile: profileId });
  }

  const resolvedRevision = computeResolvedRevision(blueprint, observedCatalogRevision, {
    id: profileId,
    description: profileSpec.description ?? '',
    provider: profileSpec.provider,
    model,
    thinkingLevel,
  });

  if (identities !== undefined) {
    const agents = identities?.agents;
    const actors = identities?.actors;
    if (!Array.isArray(agents) || !Array.isArray(actors)) return refuse('identity_allowlist_missing');
    if (agent !== undefined && !agents.includes(agent)) return refuse('agent_not_trusted');
    if (actor !== undefined && !actors.includes(actor)) return refuse('actor_not_trusted');
  }
  if (agent !== undefined && (typeof agent !== 'string' || !ACTOR_PATTERN.test(agent) || UNSAFE_VALUE.test(agent))) {
    return refuse('invalid_agent');
  }
  if (actor !== undefined) {
    if (typeof actor !== 'string' || !ACTOR_PATTERN.test(actor) || UNSAFE_VALUE.test(actor)) {
      return refuse('invalid_actor');
    }
    if (agent !== undefined && actor !== agent && !actor.startsWith(`${agent}+`)) {
      return refuse('actor_agent_mismatch');
    }
  }

  const modelPin = {
    profile: profileId,
    model,
    ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
  };
  const assignmentPin = agent !== undefined && actor !== undefined
    ? {
        version: PLAN_ASSIGNMENT_SCHEMA_VERSION,
        agent,
        actor,
        assignment: { blueprint, catalogRevision: observedCatalogRevision, revision: resolvedRevision },
        model: modelPin,
      }
    : null;

  return freeze({
    ok: true,
    pin: {
      blueprint,
      catalogRevision: observedCatalogRevision,
      revision: resolvedRevision,
      model: modelPin,
      ...(assignmentPin ? { assignmentBlock: assignmentPin, digest: digestOf(assignmentPin) } : {}),
    },
  });
}

function checkAuthorization(plan, options) {
  if (!isObject(options) || !catalogEntries(options.catalog)) {
    return refuse('catalog_missing');
  }
  if (!isPlainObject(options.access)) {
    return refuse('board_access_missing', { statusCode: 403 });
  }
  if (options.access.authorized !== true || options.access.canPost === false || options.access.canLabel === false) {
    return refuse('board_access_denied', { statusCode: 403 });
  }
  if (options.access.board !== undefined && options.access.board !== plan.board) {
    return refuse('board_access_mismatch', { statusCode: 403 });
  }
  if (options.access.principal !== undefined && options.identities?.agents) {
    const allowedAgents = Array.isArray(options.identities.agents) ? options.identities.agents : [];
    if (!allowedAgents.includes(options.access.principal)) {
      return refuse('principal_not_trusted', { statusCode: 403 });
    }
  }
  if (!isPlainObject(options.consent)) {
    return refuse('plan_consent_missing', { statusCode: 403 });
  }
  if (options.consent.granted !== true) {
    return refuse('plan_consent_denied', { statusCode: 403 });
  }
  if (options.consent.board !== undefined && options.consent.board !== plan.board) {
    return refuse('plan_consent_mismatch', { statusCode: 403 });
  }
  return { ok: true };
}

function validatePolicy(policy) {
  if (policy === undefined) return { ok: true, maxTasks: MAX_PLAN_TASKS, maxNeedsPerTask: MAX_PLAN_NEEDS };
  if (!isPlainObject(policy)) return refuse('invalid_policy');
  let maxTasks = MAX_PLAN_TASKS;
  if (policy.maxTasks !== undefined) {
    if (!Number.isSafeInteger(policy.maxTasks) || policy.maxTasks < 1 || policy.maxTasks > MAX_PLAN_TASKS) {
      return refuse('invalid_policy', { field: 'maxTasks' });
    }
    maxTasks = policy.maxTasks;
  }
  let maxNeedsPerTask = MAX_PLAN_NEEDS;
  if (policy.maxNeedsPerTask !== undefined) {
    if (!Number.isSafeInteger(policy.maxNeedsPerTask) || policy.maxNeedsPerTask < 1 || policy.maxNeedsPerTask > MAX_PLAN_NEEDS) {
      return refuse('invalid_policy', { field: 'maxNeedsPerTask' });
    }
    maxNeedsPerTask = policy.maxNeedsPerTask;
  }
  let allowedBlueprints = null;
  if (policy.allowedBlueprints !== undefined) {
    if (!Array.isArray(policy.allowedBlueprints) && !(policy.allowedBlueprints instanceof Set)) {
      return refuse('invalid_policy', { field: 'allowedBlueprints' });
    }
    allowedBlueprints = new Set(policy.allowedBlueprints);
  }
  return { ok: true, maxTasks, maxNeedsPerTask, allowedBlueprints };
}

function validateLabels(rawLabels, key) {
  if (rawLabels === undefined) return { ok: true, labels: Object.create(null) };
  if (!isPlainObject(rawLabels)) return refuse('invalid_labels', { key });
  const labels = Object.create(null);
  for (const [labelKey, labelValue] of Object.entries(rawLabels)) {
    if (labelKey.startsWith('board.')) return refuse('reserved_label', { key, label: labelKey });
    if (typeof labelKey !== 'string' || RESERVED_PROTO_KEYS.has(labelKey)
        || !/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(labelKey) || UNSAFE_VALUE.test(labelKey)) {
      return refuse('invalid_labels', { key, label: labelKey });
    }
    if (typeof labelValue !== 'string' || labelValue.length < 1 || labelValue.length > 128
        || STORABLE_UNSAFE.test(labelValue) || UNSAFE_VALUE.test(labelValue)) {
      return refuse('invalid_labels', { key, label: labelKey });
    }
    Object.defineProperty(labels, labelKey, { value: labelValue, enumerable: true, writable: true, configurable: true });
  }
  return { ok: true, labels };
}

function planEdges(raw, seenKeys, maxNeedsPerTask) {
  const { key } = raw;
  const needsRaw = raw.needs ?? [];
  if (!Array.isArray(needsRaw)) return refuse('invalid_needs', { key });
  if (needsRaw.length > maxNeedsPerTask) {
    return refuse('too_many_dependencies', { key, count: needsRaw.length, max: maxNeedsPerTask });
  }
  const needSet = new Set();
  const needs = [];
  for (const dep of needsRaw) {
    if (!isSafePlanKey(dep)) {
      return refuse('invalid_dependency_reference', { key });
    }
    if (dep === key) return refuse('self_dependency', { key });
    if (!seenKeys.has(dep)) return refuse('unknown_dependency', { key, dependency: dep });
    if (needSet.has(dep)) return refuse('duplicate_dependency', { key, dependency: dep });
    needSet.add(dep);
    needs.push(dep);
  }

  // Inputs allowlist: only `reviewOf: "<key>.handoff"` where `<key>` is in `needs`.
  const inputs = {};
  if (raw.inputs !== undefined) {
    if (!isPlainObject(raw.inputs)) return refuse('invalid_inputs', { key });
    for (const [inputKey, inputValue] of Object.entries(raw.inputs)) {
      if (!ALLOWED_INPUT_BINDINGS.includes(inputKey)) {
        return refuse('unknown_input_binding', { key, binding: inputKey });
      }
      if (typeof inputValue !== 'string' || UNSAFE_VALUE.test(inputValue) || inputValue.includes('/') || inputValue.includes('\\')) {
        return refuse('invalid_input_binding', { key, binding: inputKey });
      }
      const match = INPUT_HANDOFF_REF.exec(inputValue);
      if (!match) {
        return refuse('invalid_input_binding', { key, binding: inputKey });
      }
      const sourceKey = match[1];
      if (sourceKey === key) return refuse('self_dependency', { key });
      if (!needSet.has(sourceKey)) {
        return refuse('input_not_in_needs', { key, binding: inputKey, sourceKey });
      }
      inputs[inputKey] = `${sourceKey}.handoff`;
    }
  }

  // Requires allowlist: only `<depKey>.verdict` against closed REVIEW_VERDICTS (never `unstated`).
  const requires = {};
  if (raw.requires !== undefined) {
    if (!isPlainObject(raw.requires)) return refuse('invalid_requires', { key });
    for (const [reqKey, reqValue] of Object.entries(raw.requires)) {
      const match = REQUIRES_VERDICT_KEY.exec(reqKey);
      if (!match) {
        return refuse('unknown_requires_key', { key, condition: reqKey });
      }
      const depKey = match[1];
      if (!needSet.has(depKey)) {
        return refuse('requires_not_in_needs', { key, condition: reqKey, dependency: depKey });
      }
      if (!Array.isArray(reqValue) || reqValue.length === 0) {
        return refuse('invalid_requires_value', { key, condition: reqKey });
      }
      const allowedSet = new Set();
      for (const candidate of reqValue) {
        if (typeof candidate !== 'string' || !REVIEW_VERDICTS.includes(candidate)) {
          return refuse('invalid_requires_value', { key, condition: reqKey });
        }
        allowedSet.add(candidate);
      }
      requires[reqKey] = [...allowedSet].sort();
    }
  }
  return { ok: true, needs, inputs, requires };
}

// A review describes already resolved steps, not a declaration to authorize. Reuse the declaration
// grammar without fabricating a catalog or accepting a different normalization on the read path.
export function isNormalizedPlanGraph(steps) {
  if (!Array.isArray(steps) || !steps.length || steps.length > MAX_PLAN_TASKS) return false;
  const keys = new Set();
  for (const step of steps) {
    if (!isPlainObject(step) || !isSafePlanKey(step.key) || keys.has(step.key)) return false;
    keys.add(step.key);
  }
  for (const step of steps) {
    if (typeof step.assignment !== 'string' || cleanSafeText(step.assignment, MAX_PLAN_ASSIGNMENT) !== step.assignment
        || !Array.isArray(step.needs) || !isPlainObject(step.inputs) || !isPlainObject(step.requires)) return false;
    if (typeof step.blueprint !== 'string' || !BLUEPRINT_PATTERN.test(step.blueprint) || UNSAFE_VALUE.test(step.blueprint)
        || !isPlainObject(step.model)) return false;
    const { profile, model, thinkingLevel } = step.model;
    if (typeof profile !== 'string' || !PROFILE_PATTERN.test(profile) || UNSAFE_VALUE.test(profile)
        || typeof model !== 'string' || !MODEL_PATTERN.test(model) || UNSAFE_VALUE.test(model)
        || model.includes('..') || model.includes('//') || model.endsWith('/')
        || (Object.hasOwn(step.model, 'thinkingLevel') && !THINKING_LEVELS.has(thinkingLevel))) return false;
    const edges = planEdges(step, keys, MAX_PLAN_NEEDS);
    if (!edges.ok || !isDeepStrictEqual(edges.inputs, step.inputs) || !isDeepStrictEqual(edges.requires, step.requires)) return false;
  }
  return topologicalOrder(steps).ok;
}

function topologicalOrder(tasks) {
  const keys = tasks.map(t => t.key);
  const inDegree = new Map(keys.map(k => [k, 0]));
  const dependents = new Map(keys.map(k => [k, []]));
  for (const task of tasks) {
    for (const dep of task.needs) {
      inDegree.set(task.key, inDegree.get(task.key) + 1);
      dependents.get(dep).push(task.key);
    }
  }
  const queue = keys.filter(k => inDegree.get(k) === 0);
  const order = [];
  while (queue.length > 0) {
    const current = queue.shift();
    order.push(current);
    for (const next of dependents.get(current)) {
      const remaining = inDegree.get(next) - 1;
      inDegree.set(next, remaining);
      if (remaining === 0) queue.push(next);
    }
  }
  if (order.length !== keys.length) {
    const cycleKeys = keys.filter(k => inDegree.get(k) > 0);
    return { ok: false, cycleKeys };
  }
  return { ok: true, order };
}

/**
 * Validates a full Manolo declarative plan before any Board write.
 * Enforces size bounds (MAX_PLAN_TASKS = 100), board/key/blueprint/assignment validation,
 * #98 catalog revision pinning, same-Board cycle-free needs[], typed inputs allowlist,
 * closed requires conditions, and board access + consent.
 */
export function validatePlanDeclaration(plan, options = {}) {
  if (!isPlainObject(plan)) return refuse('invalid_plan');
  for (const field of Object.keys(plan)) {
    if (!PLAN_TOP_FIELDS.has(field)) return refuse('unknown_plan_field', { field });
  }
  if (plan.version !== undefined && plan.version !== PLAN_VERSION) {
    return refuse('unsupported_plan_version', { version: plan.version });
  }
  if (!isValidBoard(plan.board)) {
    return refuse('invalid_board');
  }

  const channel = plan.channel ?? options.channel ?? plan.board;
  if (!isValidChannel(channel)) {
    return refuse('invalid_channel');
  }

  if (typeof plan.idempotencyKey !== 'string' || plan.idempotencyKey.length < 1
      || plan.idempotencyKey.length > MAX_PLAN_IDEMPOTENCY_KEY
      || /\s/.test(plan.idempotencyKey)
      || STORABLE_UNSAFE.test(plan.idempotencyKey)
      || UNSAFE_VALUE.test(plan.idempotencyKey)) {
    return refuse('invalid_idempotency_key');
  }

  const auth = checkAuthorization(plan, options);
  if (!auth.ok) return auth;

  const policy = validatePolicy(options.policy);
  if (!policy.ok) return policy;
  // `options.channel` only supplies a default. A host restriction must also cover a stored declaration
  // carrying its own channel when a decision arrives under a narrower policy.
  if (options.policy?.requiredChannel !== undefined && options.policy.requiredChannel !== channel) {
    return refuse('channel_not_allowed', { statusCode: 403 });
  }

  if (!Array.isArray(plan.tasks) || plan.tasks.length < 1) {
    return refuse('empty_plan_tasks');
  }
  if (plan.tasks.length > MAX_PLAN_TASKS || plan.tasks.length > policy.maxTasks) {
    const max = Math.min(MAX_PLAN_TASKS, policy.maxTasks);
    return refuse('plan_too_large', { count: plan.tasks.length, max });
  }
  if (options.consent.maxTasks !== undefined) {
    if (!Number.isSafeInteger(options.consent.maxTasks) || options.consent.maxTasks < 1) {
      return refuse('invalid_consent_bound');
    }
    if (plan.tasks.length > options.consent.maxTasks) {
      return refuse('plan_consent_bound_exceeded', { count: plan.tasks.length, max: options.consent.maxTasks });
    }
  }

  const seenKeys = new Set();
  const rawByKey = new Map();
  for (let index = 0; index < plan.tasks.length; index += 1) {
    const raw = plan.tasks[index];
    if (!isPlainObject(raw)) return refuse('invalid_task_entry', { index });
    for (const field of Object.keys(raw)) {
      if (!PLAN_TASK_FIELDS.has(field)) return refuse('unknown_task_field', { index, field });
    }
    if (!isSafePlanKey(raw.key)) {
      return refuse('invalid_task_key', { index });
    }
    if (seenKeys.has(raw.key)) {
      return refuse('duplicate_task_key', { key: raw.key });
    }
    seenKeys.add(raw.key);
    rawByKey.set(raw.key, raw);
  }

  const normalizedTasks = [];
  const pins = {};

  for (const raw of plan.tasks) {
    const key = raw.key;
    if (policy.allowedBlueprints && !policy.allowedBlueprints.has(raw.blueprint)) {
      return refuse('blueprint_not_allowed', { key, blueprint: raw.blueprint });
    }

    const agent = plan.agent ?? options.agent ?? options.access.principal;
    const actor = raw.for ?? raw.actor ?? plan.actor ?? options.actor;
    const pinned = resolveCatalogPin(options.catalog, {
      blueprint: raw.blueprint,
      catalogRevision: raw.catalogRevision,
      blueprintRevision: raw.blueprintRevision,
      ...(agent !== undefined ? { agent } : {}),
      ...(actor !== undefined ? { actor } : {}),
      ...(options.identities !== undefined ? { identities: options.identities } : {}),
    });
    if (!pinned.ok) return refuse(pinned.code, { key, ...pinned });

    const assignment = cleanSafeText(raw.assignment, MAX_PLAN_ASSIGNMENT);
    if (assignment === null) {
      return refuse('invalid_assignment', { key });
    }

    const labelCheck = validateLabels(raw.labels, key);
    if (!labelCheck.ok) return labelCheck;

    const edges = planEdges(raw, seenKeys, policy.maxNeedsPerTask);
    if (!edges.ok) return edges;
    const { needs, inputs, requires } = edges;

    pins[key] = pinned.pin;
    normalizedTasks.push({
      key,
      blueprint: pinned.pin.blueprint,
      catalogRevision: pinned.pin.catalogRevision,
      blueprintRevision: pinned.pin.revision,
      model: pinned.pin.model,
      assignment,
      ...(actor !== undefined ? { for: actor } : {}),
      labels: labelCheck.labels,
      needs,
      inputs,
      requires,
    });
  }

  const topo = topologicalOrder(normalizedTasks);
  if (!topo.ok) {
    return refuse('dependency_cycle', { cycleKeys: topo.cycleKeys });
  }

  return freeze({
    ok: true,
    version: PLAN_VERSION,
    board: plan.board,
    channel,
    idempotencyKey: plan.idempotencyKey,
    order: topo.order,
    plan: {
      version: PLAN_VERSION,
      board: plan.board,
      channel,
      idempotencyKey: plan.idempotencyKey,
      tasks: normalizedTasks,
    },
    pins,
  });
}

const invalidValidatedPlan = field => new TypeError(`A validated plan declaration is required (${field})`);

// The shape `validatePlanDeclaration` hands back, checked structurally. The legacy receipt binds the top-level envelope,
// so a `plan` object that contradicts it - or repeats a step key, or omits one from `order` - refuses instead of hashing
// one of the two answers. This runs on validator output on every path, so it must accept exactly what validation emits.
function validatedPlanTasks(validated) {
  if (!isPlainObject(validated) || !isPlainObject(validated.plan)) throw invalidValidatedPlan('plan');
  if (validated.version !== PLAN_VERSION || validated.plan.version !== validated.version) {
    throw invalidValidatedPlan('version');
  }
  if (typeof validated.board !== 'string' || validated.board.length === 0 || validated.plan.board !== validated.board) {
    throw invalidValidatedPlan('board');
  }
  if (typeof validated.channel !== 'string' || validated.channel.length === 0 || validated.plan.channel !== validated.channel) {
    throw invalidValidatedPlan('channel');
  }
  if (typeof validated.idempotencyKey !== 'string' || validated.idempotencyKey.length === 0
      || validated.plan.idempotencyKey !== validated.idempotencyKey) {
    throw invalidValidatedPlan('idempotencyKey');
  }
  const tasks = validated.plan.tasks;
  if (!Array.isArray(tasks) || tasks.length === 0) throw invalidValidatedPlan('plan.tasks');
  const seen = new Set();
  for (const task of tasks) {
    if (!isPlainObject(task)) throw invalidValidatedPlan('plan.tasks[]');
    if (!isSafePlanKey(task.key)) throw invalidValidatedPlan('plan.tasks[].key');
    if (seen.has(task.key)) throw invalidValidatedPlan('plan.tasks[].key');
    seen.add(task.key);
    if (typeof task.blueprint !== 'string' || task.blueprint.length === 0) {
      throw invalidValidatedPlan('plan.tasks[].blueprint');
    }
    if (typeof task.catalogRevision !== 'string' || !SHA256_PATTERN.test(task.catalogRevision)) {
      throw invalidValidatedPlan('plan.tasks[].catalogRevision');
    }
    if (typeof task.blueprintRevision !== 'string' || !SHA256_PATTERN.test(task.blueprintRevision)) {
      throw invalidValidatedPlan('plan.tasks[].blueprintRevision');
    }
    if (!isPlainObject(task.model) || typeof task.model.profile !== 'string' || task.model.profile.length === 0
        || typeof task.model.model !== 'string' || task.model.model.length === 0
        || (task.model.thinkingLevel !== undefined
          && (typeof task.model.thinkingLevel !== 'string' || !THINKING_LEVELS.has(task.model.thinkingLevel)))) {
      throw invalidValidatedPlan('plan.tasks[].model');
    }
    if (typeof task.assignment !== 'string' || task.assignment.length === 0) {
      throw invalidValidatedPlan('plan.tasks[].assignment');
    }
    if (task.for !== undefined && (typeof task.for !== 'string' || task.for.length === 0)) {
      throw invalidValidatedPlan('plan.tasks[].for');
    }
    if (!isPlainObject(task.labels) || Object.values(task.labels).some(label => typeof label !== 'string')) {
      throw invalidValidatedPlan('plan.tasks[].labels');
    }
    if (!Array.isArray(task.needs) || task.needs.some(need => !isSafePlanKey(need))) {
      throw invalidValidatedPlan('plan.tasks[].needs');
    }
    if (!isPlainObject(task.inputs)) throw invalidValidatedPlan('plan.tasks[].inputs');
    if (!isPlainObject(task.requires)) throw invalidValidatedPlan('plan.tasks[].requires');
  }
  const order = validated.order;
  if (!Array.isArray(order) || order.length !== tasks.length || new Set(order).size !== order.length
      || order.some(key => !seen.has(key))) {
    throw invalidValidatedPlan('order');
  }
  return tasks;
}

function declarationDigest(validated, tasks) {
  return digestOf({
    version: validated.version,
    board: validated.board,
    channel: validated.channel,
    idempotencyKey: validated.idempotencyKey,
    tasks: declarationDigestPayload(tasks),
  });
}

function declarationDigestPayload(tasks) {
  return tasks.map(t => ({
    key: t.key,
    blueprint: t.blueprint,
    catalogRevision: t.catalogRevision,
    blueprintRevision: t.blueprintRevision,
    model: t.model,
    assignment: t.assignment,
    ...(t.for !== undefined ? { for: t.for } : {}),
    labels: t.labels,
    needs: t.needs,
    inputs: t.inputs,
    requires: t.requires,
  }));
}

/**
 * The declaration hash `filePlan` has recorded since the local plan runtime shipped (#95), extracted byte for byte.
 *
 * It is deliberately *not* domain-separated and carries no version wrapper of its own: a receipt written by the
 * pre-extraction code and a receipt computed now have to compare equal, or a legacy ledger's idempotent replay would
 * turn into a payload mismatch. The object below is therefore the exact expression that used to sit inside `filePlan` -
 * version, board, channel, idempotency key and the steps (including each `labels`/`needs`/`inputs`/`requires`) - with
 * no pins, no parent session, no origin turn, no identity and no resolved execution. `planFilingDigest` binds those.
 */
export function planDeclarationDigest(validated) {
  return declarationDigest(validated, validatedPlanTasks(validated));
}

// The `#98` pins the validator resolved, checked against their steps. The legacy declaration hash already carries each
// step's catalog and blueprint revision and its whole model object (profile, model name, thinking level), so those
// overlap on purpose. What it has never covered is the rest of a pin: the `manolo.assignment@1` block, and the sealed
// snapshot/profile/repository resolution below. Canonicalising the whole pins object means a field added to a pin changes
// the digest rather than slipping past it.
function planPinBinding(validated, tasks) {
  const pins = validated.pins;
  if (!isPlainObject(pins)) throw invalidValidatedPlan('pins');
  const taskByKey = new Map(tasks.map(task => [task.key, task]));
  const keys = Object.keys(pins);
  if (keys.length !== taskByKey.size) throw invalidValidatedPlan('pins');
  for (const key of keys) {
    const task = taskByKey.get(key);
    if (task === undefined) throw invalidValidatedPlan(`pins.${key}`);
    const pin = pins[key];
    if (!isPlainObject(pin)) throw invalidValidatedPlan(`pins.${key}`);
    if (pin.blueprint !== task.blueprint) throw invalidValidatedPlan(`pins.${key}.blueprint`);
    if (pin.catalogRevision !== task.catalogRevision) throw invalidValidatedPlan(`pins.${key}.catalogRevision`);
    if (pin.revision !== task.blueprintRevision) throw invalidValidatedPlan(`pins.${key}.revision`);
    const model = pin.model;
    if (!isPlainObject(model) || typeof model.profile !== 'string' || model.profile.length === 0) {
      throw invalidValidatedPlan(`pins.${key}.model.profile`);
    }
    // The validator hands the same frozen model object to the step and to the pin; an approval that bound one and not the
    // other would let a profile or thinking level move under an unchanged declaration hash.
    if (digestOf(model) !== digestOf(task.model)) throw invalidValidatedPlan(`pins.${key}.model`);
    if (model.thinkingLevel !== undefined && (typeof model.thinkingLevel !== 'string' || !THINKING_LEVELS.has(model.thinkingLevel))) {
      throw invalidValidatedPlan(`pins.${key}.model.thinkingLevel`);
    }
    if (pin.assignmentBlock !== undefined) {
      if (!isPlainObject(pin.assignmentBlock)) throw invalidValidatedPlan(`pins.${key}.assignmentBlock`);
      if (typeof pin.digest !== 'string' || !SHA256_PATTERN.test(pin.digest) || pin.digest !== digestOf(pin.assignmentBlock)) {
        throw invalidValidatedPlan(`pins.${key}.digest`);
      }
    } else if (pin.digest !== undefined) {
      throw invalidValidatedPlan(`pins.${key}.digest`);
    }
  }
  return pins;
}

// The assignment block is the part of a pin the legacy hash never covered, so sha256(digest-of-block) is not enough: a
// caller that recomputes the digest over a moved agent, actor or assignment would pass. Each identity in it must still be
// the one the plan resolved, and the assignment must still name the pinned Blueprint revision.
const assignmentBlockProblem = (step, pin, pinAgent) => {
  const block = pin.assignmentBlock;
  if (block === undefined) return null;
  if (block.version !== PLAN_ASSIGNMENT_SCHEMA_VERSION) return 'version';
  if (typeof block.agent !== 'string' || block.agent !== pinAgent) return 'agent';
  if (block.actor !== step.for) return 'actor';
  if (!isPlainObject(block.assignment)) return 'assignment';
  if (block.assignment.blueprint !== step.blueprint) return 'assignment.blueprint';
  if (block.assignment.catalogRevision !== step.catalogRevision) return 'assignment.catalogRevision';
  if (block.assignment.revision !== pin.revision) return 'assignment.revision';
  if (!isPlainObject(block.model) || digestOf(block.model) !== digestOf(pin.model)) return 'model';
  return null;
};

// The execution resolvers `filePlan` already used, moved here so the proposed digest hashes the exact sealed snapshot,
// profile snapshot, expected repository and finish policy the ledger would store, rather than a caller's claim about
// them. They stay pure: no store, no clock, no network.
function planProfileSnapshot(recipe, pin, catalog) {
  const rawProfile = typeof recipe?.profile === 'object' && recipe.profile !== null
    ? recipe.profile
    : typeof recipe?.profile === 'string'
      ? mapLookup(catalog?.profiles, recipe.profile)
      : mapLookup(catalog?.profiles, pin?.model?.profile);
  const id = pin?.model?.profile ?? rawProfile?.id;
  const model = pin?.model?.model ?? rawProfile?.model;
  if (typeof id !== 'string' || typeof model !== 'string') return undefined;
  const description = typeof rawProfile?.description === 'string' ? rawProfile.description : '';
  const provider = typeof rawProfile?.provider === 'string' ? rawProfile.provider : undefined;
  const thinkingLevel = pin?.model?.thinkingLevel ?? (typeof rawProfile?.thinkingLevel === 'string' ? rawProfile.thinkingLevel : undefined);
  return {
    id,
    description,
    model,
    ...(provider && { provider }),
    ...(thinkingLevel && { thinkingLevel }),
  };
}

function planBlueprintSnapshotFor(step, recipe, pin, profileSnapshot, options) {
  const provided = mapLookup(options?.blueprintSnapshots, step.blueprint);
  if (provided !== undefined && provided !== null) {
    try {
      const candidate = {
        ...provided,
        ...(profileSnapshot && { profile: profileSnapshot }),
        ...(pin.catalogRevision && { catalogRevision: pin.catalogRevision }),
      };
      return verifyBlueprintSnapshot(sealBlueprintSnapshot(candidate));
    } catch (err) {
      throw new Error(err?.message || `Blueprint "${step.blueprint}" has an invalid pinned snapshot.`);
    }
  }
  if (!recipe || typeof recipe !== 'object') {
    throw new Error(`Unknown Blueprint "${step.blueprint}" in plan catalog.`);
  }
  const hasRepoObj = recipe.repository && typeof recipe.repository === 'object';
  const repositoryConfig = recipe.repositoryConfig ?? (hasRepoObj
    ? {
        name: typeof recipe.repository.name === 'string' ? recipe.repository.name : step.blueprint,
        remote: recipe.repository.remote ?? recipe.repository.repository,
        base: recipe.repository.base,
        ...(recipe.repository.handoff !== undefined && { handoff: recipe.repository.handoff }),
      }
    : undefined);
  const normalizedBlueprint = {
    id: step.blueprint,
    role: recipe.role ?? 'task',
    revision: typeof recipe.revision === 'string' && SHA256_PATTERN.test(recipe.revision)
      ? recipe.revision
      : digestOf({
          id: step.blueprint,
          description: recipe.description,
          instructions: recipe.instructions,
          tools: recipe.tools,
          profile: recipe.profile,
          repositoryConfig,
          files: recipe.files,
        }),
    description: typeof recipe.description === 'string' ? recipe.description : step.blueprint,
    instructions: recipe.instructions,
    tools: recipe.tools === undefined ? null : recipe.tools,
    ...(profileSnapshot ? { profile: profileSnapshot } : (typeof recipe.profile === 'object' && recipe.profile !== null ? { profile: recipe.profile } : {})),
    ...(repositoryConfig !== undefined && { repositoryConfig }),
    files: recipe.files === undefined ? [] : recipe.files,
    ...(recipe.legacy !== undefined && { legacy: recipe.legacy }),
    ...(recipe.orchestrator !== undefined && { orchestrator: recipe.orchestrator }),
    ...(recipe.memoryNamespace !== undefined && { memoryNamespace: recipe.memoryNamespace }),
    ...(recipe.globalContext !== undefined && { globalContext: recipe.globalContext }),
  };
  const base = buildBlueprintSnapshot(
    normalizedBlueprint,
    ...(normalizedBlueprint.globalContext === true
      ? [{ globalContextRevision: options?.globalContextRevision ?? null }]
      : []),
  );
  const sealed = sealBlueprintSnapshot({
    ...base,
    ...(profileSnapshot && { profile: profileSnapshot }),
    ...(pin.catalogRevision && { catalogRevision: pin.catalogRevision }),
  });
  return verifyBlueprintSnapshot(sealed);
}

function planExpectedRepository(step, stepByKey, catalog) {
  if (typeof step.inputs?.reviewOf !== 'string') return null;
  const sourceKey = step.inputs.reviewOf.replace(/\.handoff$/, '');
  const sourceStep = stepByKey.get(sourceKey);
  const reviewRecipe = mapLookup(catalog?.blueprints, step.blueprint);
  const sourceRecipe = sourceStep ? mapLookup(catalog?.blueprints, sourceStep.blueprint) : undefined;
  const repo = reviewRecipe?.repositoryConfig ?? reviewRecipe?.repository ?? sourceRecipe?.repositoryConfig ?? sourceRecipe?.repository;
  if (repo === undefined || repo === null) return null;
  return JSON.stringify(repo);
}

/**
 * Validates a raw declaration against trusted filing options and resolves the identities the ledger would record. This is
 * stage one of the shared preparation: `filePlan` uses it where it used to call `validatePlanDeclaration`, and
 * `planFilingDigest` uses it rather than trusting a prevalidated object. It performs no store, network or clock work.
 */
export function preparePlanFiling(declaration, options = {}) {
  const validated = validatePlanDeclaration(declaration, options);
  if (!validated.ok) return validated;
  const pinAgent = declaration.agent ?? options.agent ?? options.access?.principal;
  const filingAgent = options.agent ?? declaration.agent ?? options.access?.principal;
  const owner = options.owner ?? options.access?.principal ?? declaration.agent;
  return freeze({
    ok: true,
    validated,
    pinAgent: pinAgent ?? null,
    filingAgent: filingAgent ?? null,
    owner: owner ?? null,
    finishRequired: options.finishRequired === false ? 0 : 1,
  });
}

/**
 * Stage two: resolves the exact execution each step would be filed with - the sealed Blueprint snapshot, the model profile
 * snapshot, the expected review repository and the immutable pins - from a prepared filing. `filePlan` calls this inside
 * its transaction after the idempotency receipt check, so a replay still answers without resolving anything; the proposed
 * digest calls it before hashing. A refusal carries the same status and code the filing path already threw.
 */
export function resolvePlanFilingExecution(prepared, options = {}) {
  if (!isPlainObject(prepared) || prepared.ok !== true || !isPlainObject(prepared.validated)) {
    return refuse('invalid_prepared_plan');
  }
  let validated;
  let tasks;
  let pins;
  try {
    validated = prepared.validated;
    tasks = validatedPlanTasks(validated);
    pins = planPinBinding(validated, tasks);
  } catch {
    return refuse('inconsistent_validated_plan');
  }
  const stepByKey = new Map(tasks.map(step => [step.key, step]));
  const steps = [];
  for (const [index, step] of tasks.entries()) {
    const pin = pins[step.key];
    const blockProblem = assignmentBlockProblem(step, pin, prepared.pinAgent);
    if (blockProblem !== null) {
      return refuse('inconsistent_assignment_block', { key: step.key, field: blockProblem });
    }
    let profileSnapshot;
    let blueprintSnapshot;
    let expectedRepository;
    try {
      const recipe = mapLookup(options.catalog?.blueprints, step.blueprint);
      profileSnapshot = planProfileSnapshot(recipe, pin, options.catalog);
      blueprintSnapshot = planBlueprintSnapshotFor(step, recipe, pin, profileSnapshot, options);
      expectedRepository = planExpectedRepository(step, stepByKey, options.catalog);
    } catch (err) {
      return refuse('invalid_blueprint', {
        statusCode: 400,
        key: step.key,
        message: err?.message || `Blueprint "${step.blueprint}" cannot produce a valid pinned snapshot.`,
      });
    }
    steps.push({
      index, key: step.key, step, pin, profileSnapshot, blueprintSnapshot, expectedRepository,
    });
  }
  // Deliberately shallow: `freeze` deep-clones nested values into plain objects, which would turn a caller's Date or Map
  // inside a supplied snapshot into `{}` before the proposed digest could refuse it as lossy. The snapshot objects are
  // already sealed and verified, and every consumer only reads them.
  return Object.freeze({ ok: true, steps: Object.freeze(steps) });
}

const FILING_SCOPE_CHARS = 512;
const FILING_TEXT_CHARS = 128;
const FILING_CONTROL = /[\u0000-\u001f\u007f]/;

function filingText(value, max) {
  if (typeof value !== 'string' || value.length === 0 || value.length > max || !value.isWellFormed()
      || STORABLE_UNSAFE.test(value) || FILING_CONTROL.test(value)) {
    return null;
  }
  return value;
}

// The filing bindings the proposed approval is about, checked against the exact options the worker would file with: the
// same owner, agent, Conversation session and origin turn, not a caller's copy of them (the finish policy is derived by
// the preparation and bound in the payload). A defaulted or conflicting identity refuses rather than hashing a value the
// ledger would not record.
function filingBindings({ prepared, options, scope, parentSessionId, originTurnId, owner, agent, offerId }) {
  if (options.parentExecution !== undefined && options.parentExecution !== null) {
    return refuse('plan_parent_not_root', { statusCode: 409 });
  }
  const scopeText = filingText(scope, FILING_SCOPE_CHARS);
  if (scopeText === null) return refuse('invalid_filing_binding', { field: 'scope' });
  const sessionText = filingText(parentSessionId, FILING_TEXT_CHARS);
  if (sessionText === null) return refuse('invalid_filing_binding', { field: 'parentSessionId' });
  // A plan is filed from a Conversation, and the proposed path has to name the same one the worker would pass.
  if (options.parentSessionId === undefined || options.parentSessionId === null
      || String(options.parentSessionId) !== sessionText) {
    return refuse('invalid_filing_binding', { field: 'parentSessionId' });
  }
  const turnText = filingText(originTurnId, FILING_TEXT_CHARS);
  if (turnText === null || options.originTurnId !== turnText) {
    return refuse('invalid_filing_binding', { field: 'originTurnId' });
  }
  const ownerText = filingText(owner, FILING_TEXT_CHARS);
  if (ownerText === null) return refuse('invalid_filing_binding', { field: 'owner' });
  const agentText = filingText(agent, FILING_TEXT_CHARS);
  if (agentText === null) return refuse('invalid_filing_binding', { field: 'agent' });
  const offerText = filingText(offerId, FILING_TEXT_CHARS);
  if (offerText === null) return refuse('invalid_filing_binding', { field: 'offerId' });
  if (options.globalContextRevision !== undefined && options.globalContextRevision !== null
      && (typeof options.globalContextRevision !== 'string' || !SHA256_PATTERN.test(options.globalContextRevision))) {
    return refuse('invalid_filing_binding', { field: 'globalContextRevision' });
  }
  if (prepared.owner === null || ownerText !== prepared.owner) {
    return refuse('filing_identity_mismatch', { field: 'owner' });
  }
  if (prepared.filingAgent === null || prepared.pinAgent === null
      || agentText !== prepared.filingAgent || agentText !== prepared.pinAgent) {
    return refuse('filing_identity_mismatch', { field: 'agent' });
  }
  return freeze({
    ok: true, scope: scopeText, parentSessionId: sessionText, originTurnId: turnText,
    owner: ownerText, agent: agentText, offerId: offerText,
  });
}

// A strict encoder for the proposed path only. The shared `canonical`/`digestOf` are the legacy receipt's bytes and stay
// untouched; here an explicit `undefined`, a hole, a symbol, a function, a bigint, `NaN`, `Infinity`, `-0`, a non-plain
// object or a malformed string refuses instead of collapsing to a canonical value another input also produces.
function losslessCanonical(value, path) {
  if (value === null) return 'null';
  if (typeof value === 'string') {
    if (!value.isWellFormed()) throw new Error(path);
    return JSON.stringify(value);
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || Object.is(value, -0)) throw new Error(path);
    return JSON.stringify(value);
  }
  if (typeof value !== 'object') throw new Error(path);
  if (Object.getOwnPropertySymbols(value).length > 0) throw new Error(path);
  if (Array.isArray(value)) {
    if (Object.keys(value).length !== value.length) throw new Error(path);
    const items = [];
    for (let index = 0; index < value.length; index += 1) {
      if (!Object.hasOwn(value, index)) throw new Error(`${path}[${index}]`);
      items.push(losslessCanonical(value[index], `${path}[${index}]`));
    }
    return `[${items.join(',')}]`;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) throw new Error(path);
  const keys = Object.keys(value);
  for (const key of keys) {
    if (value[key] === undefined) throw new Error(`${path}.${key}`);
  }
  keys.sort();
  return `{${keys.map(key => `${JSON.stringify(key)}:${losslessCanonical(value[key], `${path}.${key}`)}`).join(',')}}`;
}

function losslessDigestOf(value) {
  return createHash('sha256').update(losslessCanonical(value, '$'), 'utf8').digest('hex');
}

/**
 * The pure digest for an exact private `plan.file` approval (#95). It takes the
 * raw declaration and the worker's trusted filing options, re-validates the declaration itself, and resolves the exact
 * execution the ledger would store - it does not accept a prevalidated object or a caller's claim about a snapshot.
 *
 * It is domain-separated (`manolo.plan.filing`), versioned and carries the `plan.file` action, and binds:
 *
 * - the legacy `planDeclarationDigest` bytes, so an approval cannot move to another declaration;
 * - the exact owner, agent, Conversation session, origin turn, trusted scope and immutable offer/question id the worker
 *   would file with, refusing when the supplied values disagree with those options;
 * - the resolved execution for every step: the sealed Blueprint snapshot *and* its revision, the catalog pin's revision
 *   and catalog revision (two different algorithms, both bound), the `manolo.assignment@1` block, the model profile
 *   snapshot, and the expected review repository;
 * - the finish policy and the active global context revision the steps were resolved against.
 *
 * A malformed declaration, an inconsistent identity or assignment block, a torn pin, an unresolvable Blueprint, or a
 * canonical value that would be lossy returns a refusal; no digest is produced. Nothing here reads or writes a store,
 * mints a token or proves the access or consent booleans supplied by the caller. A digest is not an approval.
 */
export function planFilingDigest(input) {
  const result = preparePlanFilingForDecision(input);
  if (!result.ok) return result;
  return Object.freeze({ ok: true, digest: result.digest, declarationDigest: result.declarationDigest });
}

// The ledger must write the same resolution it hashed, not resolve a second time after verification.
export function preparePlanFilingForDecision({
  declaration,
  options = {},
  scope,
  parentSessionId,
  originTurnId,
  owner,
  agent,
  offerId,
} = {}) {
  if (!isPlainObject(options)) return refuse('invalid_filing_options');
  const prepared = preparePlanFiling(declaration, options);
  if (!prepared.ok) return prepared;
  const bindings = filingBindings({
    prepared, options, scope, parentSessionId, originTurnId, owner, agent, offerId,
  });
  if (!bindings.ok) return bindings;
  const resolved = resolvePlanFilingExecution(prepared, options);
  if (!resolved.ok) return resolved;
  let declarationHash;
  try {
    declarationHash = planDeclarationDigest(prepared.validated);
  } catch {
    return refuse('inconsistent_validated_plan');
  }
  let shared;
  if (options.sharedTarget) {
    const target = options.sharedTarget;
    const compiled = compilePlanBatch(declaration, options);
    if (!compiled.ok) return compiled;
    if (compiled.board !== target.board || compiled.channel !== target.channel
        || bindings.agent !== target.principal) return refuse('shared_target_mismatch');
    const byKey = new Map(resolved.steps.map(s => [s.key, s]));
    for (const { index, step, blueprintSnapshot } of resolved.steps) {
      // The private validator historically takes the first revision alias.
      // Shared proposals must not smuggle a contradictory second pin.
      const raw = declaration.tasks[index];
      for (const alias of ['catalogRevision', 'blueprintRevision']) {
        if (Object.hasOwn(raw, alias) && raw[alias] !== step.catalogRevision) return refuse('blueprint_revision_mismatch');
      }
      if (step.for !== target.principal + '+' + target.profile) return refuse('shared_actor_mismatch');
      // Bind only artifacts of this worker's own pinned repository. Board results
      // (even a signed lifecycle finish) are not review or handoff evidence.
      if (step.inputs.reviewOf) {
        const source = byKey.get(step.inputs.reviewOf.slice(0, -'.handoff'.length));
        const repo = blueprintSnapshot.repository;
        const upstream = source?.blueprintSnapshot.repository;
        if (!repo?.remote || repo.remote !== upstream?.remote || repo.base !== upstream.base
            || repo.handoff !== upstream.handoff) return refuse('shared_repository_mismatch');
      }
      for (const [condition, allowed] of Object.entries(step.requires)) {
        const review = byKey.get(condition.slice(0, -'.verdict'.length));
        if (!review?.step.inputs.reviewOf || allowed.includes('no_go')) return refuse('shared_verdict_invalid');
      }
    }
    // Board sees the graph, never a private assignment, user label, key or repository.
    // Order is part of the approval and gives a stable bijection on replay.
    const keys = new Map(compiled.batch.tasks.map(({ key }, i) => [key, 'step-' + (i + 1)]));
    const tasks = compiled.batch.tasks.map(task => ({
      key: keys.get(task.key), text: 'Worker-local plan: ' + keys.get(task.key),
      for: task.for, ...(task.needs && { needs: task.needs.map(({ key }) => ({ key: keys.get(key) })) }),
    }));
    const request = digestOf(['manolo.shared.plan.dispatch.v1', target, compiled.payloadDigest, declarationHash,
      bindings, tasks, resolved.steps.map(s => s.blueprintSnapshot.revision)]);
    shared = freeze({ target, batch: { ...compiled.batch, tasks, request } });
  }
  const payload = {
    ...(shared && { shared }),
    domain: PLAN_FILING_DIGEST_DOMAIN,
    version: PLAN_FILING_DIGEST_VERSION,
    action: PLAN_FILING_ACTION,
    declaration: declarationHash,
    scope: bindings.scope,
    parentSessionId: bindings.parentSessionId,
    originTurnId: bindings.originTurnId,
    owner: bindings.owner,
    agent: bindings.agent,
    offerId: bindings.offerId,
    finishRequired: prepared.finishRequired,
    globalContextRevision: options.globalContextRevision ?? null,
    order: prepared.validated.order,
    steps: resolved.steps.map(({ index, key, step, pin, profileSnapshot, blueprintSnapshot, expectedRepository }) => ({
      index,
      key,
      for: step.for ?? null,
      catalogRevision: pin.catalogRevision,
      pinRevision: pin.revision,
      snapshotRevision: blueprintSnapshot.revision,
      pin: {
        assignmentBlock: pin.assignmentBlock ?? null,
        digest: pin.digest ?? null,
        model: pin.model,
      },
      profile: profileSnapshot ?? null,
      snapshot: blueprintSnapshot,
      expectedRepository: expectedRepository ?? null,
    })),
  };
  try {
    return Object.freeze({
      ok: true, digest: losslessDigestOf(payload), declarationDigest: declarationHash, prepared, resolved, bindings,
      ...(shared && { shared }),
    });
  } catch (err) {
    return refuse('lossy_filing_value', { field: typeof err?.message === 'string' ? err.message : 'value' });
  }
}

function formatAssignmentBlock(assignmentBlock) {
  return `\`\`\`json#${PLAN_ASSIGNMENT_SCHEMA_NAME}@${PLAN_ASSIGNMENT_SCHEMA_VERSION}\n${JSON.stringify(assignmentBlock)}\n\`\`\``;
}

/**
 * Compiles a validated plan declaration into ONE atomic `@vercel/board` `POST /tasks/batch` payload
 * with per-entry `needs`, pinned `#98` assignment metadata, deterministic `batchId`, and a
 * canonical `payloadDigest` so identical retries replay idempotently and mutated payloads under the
 * same key are refused before any write.
 */
export function compilePlanBatch(plan, options = {}) {
  const validated = validatePlanDeclaration(plan, options);
  if (!validated.ok) return validated;

  const principal = options.access?.principal;
  const embedBlock = options.embedAssignmentBlock === true;
  const assignmentBlocks = {};
  const steps = {};
  const batchTasks = [];

  for (const task of validated.plan.tasks) {
    const pin = validated.pins[task.key];
    const assignmentBlock = pin.assignmentBlock ?? null;
    if (assignmentBlock) {
      assignmentBlocks[task.key] = {
        data: assignmentBlock,
        digest: pin.digest,
        text: formatAssignmentBlock(assignmentBlock),
      };
    }

    const labels = Object.assign(Object.create(null), task.labels, {
      'manolo.blueprint': task.blueprint,
      'manolo.plan_key': task.key,
    });

    const text = embedBlock && assignmentBlock
      ? `${task.assignment}\n\n${formatAssignmentBlock(assignmentBlock)}`
      : task.assignment;

    batchTasks.push({
      key: task.key,
      text,
      labels,
      ...(task.needs.length > 0 ? { needs: task.needs.map(dep => ({ key: dep })) } : {}),
      ...(task.for !== undefined ? { for: task.for } : {}),
    });

    steps[task.key] = {
      key: task.key,
      blueprint: task.blueprint,
      catalogRevision: task.catalogRevision,
      revision: task.blueprintRevision,
      model: task.model,
      assignment: task.assignment,
      ...(task.for !== undefined ? { for: task.for } : {}),
      needs: task.needs,
      inputs: task.inputs,
      requires: task.requires,
      labels,
      ...(assignmentBlock ? { assignmentBlock } : {}),
    };
  }

  const payloadDigest = digestOf({
    v: PLAN_VERSION,
    board: validated.board,
    channel: validated.channel,
    tasks: batchTasks,
    steps: Object.values(steps).map(s => ({
      key: s.key,
      blueprint: s.blueprint,
      catalogRevision: s.catalogRevision,
      revision: s.revision,
      model: s.model,
      needs: s.needs,
      inputs: s.inputs,
      requires: s.requires,
      assignmentBlock: s.assignmentBlock ?? null,
    })),
  });

  const batchId = principal
    ? `key:${principal}:${sha256Text(canonical({ v: PLAN_VERSION, board: validated.board, principal, idempotencyKey: validated.idempotencyKey })).slice(0, 32)}`
    : `plan:${sha256Text(canonical({ v: PLAN_VERSION, board: validated.board, idempotencyKey: validated.idempotencyKey })).slice(0, 32)}`;

  const recorded = mapLookup(options.recordedBatches, validated.idempotencyKey)
    ?? mapLookup(options.recordedBatches, batchId);
  if (recorded !== undefined) {
    const replayCheck = verifyBatchReplay({ idempotencyKey: validated.idempotencyKey, batchId, payloadDigest }, recorded);
    if (!replayCheck.ok) return replayCheck;
  }

  return freeze({
    ok: true,
    idempotentReplay: Boolean(recorded),
    version: PLAN_VERSION,
    board: validated.board,
    channel: validated.channel,
    idempotencyKey: validated.idempotencyKey,
    batchId,
    payloadDigest,
    order: validated.order,
    batch: {
      channel: validated.channel,
      id: batchId,
      request: payloadDigest,
      tasks: batchTasks,
    },
    steps,
    assignmentBlocks,
  });
}

/**
 * Checks whether a retry under the same idempotencyKey carries the exact compiled payload digest.
 * Identical key + identical digest replays safely; identical key + changed digest fails closed.
 */
export function verifyBatchReplay(compiled, recorded) {
  if (!isObject(compiled) || typeof compiled.payloadDigest !== 'string') {
    return refuse('invalid_compiled_batch');
  }
  if (!isObject(recorded)) {
    return refuse('recorded_batch_missing');
  }
  if (recorded.batchId !== undefined && compiled.batchId !== undefined && recorded.batchId !== compiled.batchId) {
    return refuse('idempotency_key_mismatch', { statusCode: 409 });
  }
  if (recorded.payloadDigest !== compiled.payloadDigest) {
    return refuse('idempotency_payload_mismatch', {
      statusCode: 409,
      idempotencyKey: compiled.idempotencyKey,
      expectedDigest: recorded.payloadDigest,
      observedDigest: compiled.payloadDigest,
    });
  }
  return freeze({ ok: true, idempotentReplay: true, batchId: compiled.batchId, payloadDigest: compiled.payloadDigest });
}

function readTaskState(taskStates, key) {
  const entry = mapLookup(taskStates, key);
  if (typeof entry === 'string') return { status: entry };
  if (isObject(entry)) {
    return {
      status: entry.status ?? entry.state ?? 'unknown',
      ...(entry.board !== undefined ? { board: entry.board } : {}),
    };
  }
  return { status: 'missing' };
}

/**
 * Evaluates success-only same-Board dependency edges without any model turn.
 * Only `done`/`completed` releases a dependency; `failed`, `cancelled`, pending, or cross-Board
 * entries block progression with an explicit reason.
 */
export function evaluateDependencies(planOrCompiled, taskStates = {}) {
  const board = planOrCompiled?.board;
  const rawSteps = Array.isArray(planOrCompiled?.tasks)
    ? planOrCompiled.tasks
    : isObject(planOrCompiled?.steps)
      ? Object.values(planOrCompiled.steps)
      : null;
  if (!isValidBoard(board) || !rawSteps) {
    return refuse('invalid_plan');
  }

  const ready = [];
  const waiting = [];
  const blocked = [];
  const byKey = Object.create(null);

  for (const step of rawSteps) {
    if (!isObject(step) || !isSafePlanKey(step.key)) {
      return refuse('invalid_plan');
    }
    if (step.needs !== undefined && !Array.isArray(step.needs)) {
      return refuse('invalid_plan');
    }
    for (const depKey of step.needs ?? []) {
      if (!isSafePlanKey(depKey)) {
        return refuse('invalid_plan');
      }
    }
    const key = step.key;
    const own = readTaskState(taskStates, key);
    if (DONE_STATES.has(own.status) || FAILED_STATES.has(own.status) || CANCELLED_STATES.has(own.status)) {
      Object.defineProperty(byKey, key, {
        value: {
          key,
          released: false,
          status: 'terminal',
          ownStatus: own.status,
          reason: 'already_terminal',
          satisfiedNeeds: [],
          pendingNeeds: [],
          failedNeeds: [],
          cancelledNeeds: [],
          crossBoardNeeds: [],
        },
        enumerable: true,
        writable: true,
        configurable: true,
      });
      continue;
    }

    const satisfiedNeeds = [];
    const pendingNeeds = [];
    const failedNeeds = [];
    const cancelledNeeds = [];
    const crossBoardNeeds = [];

    for (const depKey of step.needs ?? []) {
      const dep = readTaskState(taskStates, depKey);
      if (dep.board !== undefined && dep.board !== board) {
        crossBoardNeeds.push(depKey);
      } else if (DONE_STATES.has(dep.status)) {
        satisfiedNeeds.push(depKey);
      } else if (FAILED_STATES.has(dep.status)) {
        failedNeeds.push(depKey);
      } else if (CANCELLED_STATES.has(dep.status)) {
        cancelledNeeds.push(depKey);
      } else {
        pendingNeeds.push({ key: depKey, status: dep.status });
      }
    }

    let status = 'ready';
    let released = true;
    let reason = 'dependencies_satisfied';
    if (crossBoardNeeds.length > 0) {
      status = 'blocked';
      released = false;
      reason = 'cross_board_dependency';
      blocked.push({ key, reason, dependencies: crossBoardNeeds });
    } else if (failedNeeds.length > 0) {
      status = 'blocked';
      released = false;
      reason = 'prerequisite_failed';
      blocked.push({ key, reason, dependencies: failedNeeds });
    } else if (cancelledNeeds.length > 0) {
      status = 'blocked';
      released = false;
      reason = 'prerequisite_cancelled';
      blocked.push({ key, reason, dependencies: cancelledNeeds });
    } else if (pendingNeeds.length > 0) {
      status = 'waiting';
      released = false;
      reason = 'prerequisite_pending';
      waiting.push({ key, reason, dependencies: pendingNeeds });
    } else {
      ready.push(key);
    }

    Object.defineProperty(byKey, key, {
      value: {
        key,
        released,
        status,
        ownStatus: own.status,
        reason,
        satisfiedNeeds,
        pendingNeeds,
        failedNeeds,
        cancelledNeeds,
        crossBoardNeeds,
      },
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }

  return freeze({
    ok: true,
    board,
    ready,
    waiting,
    blocked,
    byKey,
  });
}

function normalizeRepositorySpec(repo, { allowLocalRemote = false } = {}) {
  const disallowedLocal = text => !allowLocalRemote && (text.startsWith('/') || /^file:/i.test(text));
  if (typeof repo === 'string') {
    const trimmed = cleanSafeText(repo, 256, { allowSlash: true });
    if (!trimmed || disallowedLocal(trimmed) || trimmed.includes('..')) return null;
    return { repository: trimmed };
  }
  if (isPlainObject(repo)) {
    const remoteOrName = repo.remote ?? repo.repository ?? repo.name;
    if (typeof remoteOrName !== 'string') return null;
    const trimmed = cleanSafeText(remoteOrName, 256, { allowSlash: true });
    if (!trimmed || disallowedLocal(trimmed) || trimmed.includes('..')) return null;
    const base = repo.base === undefined ? undefined : cleanSafeText(repo.base, 128, { allowSlash: true });
    if (repo.base !== undefined && (!base || (!COMMIT_PATTERN.test(base) && !isSafeBranch(base)))) return null;
    const baseSha = repo.baseSha === undefined ? undefined : cleanSafeText(repo.baseSha, 64, { allowSlash: false });
    if (repo.baseSha !== undefined && (!baseSha || !COMMIT_PATTERN.test(baseSha))) return null;
    return {
      repository: trimmed,
      ...(base !== undefined ? { base } : {}),
      ...(baseSha !== undefined ? { baseSha } : {}),
    };
  }
  return null;
}

/**
 * Verifies an immutable `{ repository, base, commit }` handoff binding for a review step.
 * Both `commit` and `base` must be exact immutable commit hashes (`COMMIT_PATTERN`); mutable branch
 * names are never accepted. Fails closed on missing handoff, private workspace paths, moved branch
 * tip, wrong repository, or duplicate `(sourceKey, commit)` replay; allows a fresh review when
 * corrected work produces a new commit.
 */
export function materializeReviewBinding({
  sourceKey,
  handoff,
  expectedRepository,
  allowPinnedLocalRemote = false,
  existingReviews = [],
  observedBranchTip,
  liveHead,
} = {}) {
  if (!isSafePlanKey(sourceKey)) {
    return refuse('invalid_source_key');
  }
  if (!isPlainObject(handoff)) {
    return refuse('handoff_missing', { sourceKey });
  }
  for (const forbiddenField of ['workspacePath', 'path', 'worktree', 'localPath']) {
    if (Object.hasOwn(handoff, forbiddenField)) {
      return refuse('unsafe_handoff_field', { sourceKey, field: forbiddenField });
    }
  }
  const expectedText = typeof expectedRepository === 'string'
    ? expectedRepository
    : (isPlainObject(expectedRepository) ? (expectedRepository.remote ?? expectedRepository.repository ?? expectedRepository.name) : undefined);
  const allowLocalRemote = allowPinnedLocalRemote === true
    && typeof expectedText === 'string'
    && (expectedText.startsWith('/') || /^file:/i.test(expectedText));
  const repoSpec = normalizeRepositorySpec(handoff.repository, { allowLocalRemote });
  if (!repoSpec) {
    return refuse('invalid_handoff_repository', { sourceKey });
  }
  if (typeof handoff.base !== 'string' || !COMMIT_PATTERN.test(handoff.base)) {
    return refuse('invalid_handoff_base', { sourceKey });
  }
  if (typeof handoff.commit !== 'string' || !COMMIT_PATTERN.test(handoff.commit)) {
    return refuse('invalid_handoff_commit', { sourceKey });
  }

  if (expectedRepository !== undefined) {
    const expected = normalizeRepositorySpec(expectedRepository, { allowLocalRemote });
    if (!expected) return refuse('invalid_expected_repository', { sourceKey });
    if (repoSpec.repository !== expected.repository) {
      return refuse('repository_mismatch', {
        sourceKey,
        expected: expected.repository,
        observed: repoSpec.repository,
      });
    }
    const expectedBaseSha = expected.baseSha
      ?? (expected.base !== undefined && COMMIT_PATTERN.test(expected.base) ? expected.base : undefined);
    if (expectedBaseSha !== undefined && handoff.base !== expectedBaseSha) {
      return refuse('base_mismatch', {
        sourceKey,
        expected: expectedBaseSha,
        observed: handoff.base,
      });
    }
  }

  const tip = observedBranchTip ?? liveHead ?? handoff.branchTip ?? handoff.liveHead;
  if (tip !== undefined) {
    if (typeof tip !== 'string' || !COMMIT_PATTERN.test(tip) || tip !== handoff.commit) {
      return refuse('branch_tip_moved', {
        sourceKey,
        commit: handoff.commit,
        observedTip: typeof tip === 'string' && COMMIT_PATTERN.test(tip) ? tip : 'invalid',
      });
    }
  }

  for (const existing of existingReviews ?? []) {
    if (!isObject(existing)) continue;
    if (existing.sourceKey !== sourceKey || existing.commit !== handoff.commit) continue;
    if (FAILED_STATES.has(existing.status) || CANCELLED_STATES.has(existing.status)) continue;
    return refuse('duplicate_review_replay', {
      sourceKey,
      commit: handoff.commit,
      ...(typeof existing.reviewKey === 'string' ? { existingReview: existing.reviewKey } : {}),
    });
  }

  return freeze({
    ok: true,
    binding: {
      sourceKey,
      repository: repoSpec.repository,
      base: handoff.base,
      commit: handoff.commit,
      immutable: true,
    },
  });
}

/**
 * Evaluates closed typed outcome conditions (such as `<review>.verdict in ['go', 'go_with_nits']`)
 * for a downstream step like `integration`. Fails closed on unknown condition keys, missing
 * verdicts, `unstated`, or `no_go`, emitting a single deterministic scoped exception descriptor and
 * never granting merge or deploy authority.
 */
export function evaluateOutcomeConditions(step, upstreamOutcomes = {}) {
  if (!isObject(step) || !isSafePlanKey(step.key)) {
    return refuse('invalid_step');
  }
  if (step.needs !== undefined && !Array.isArray(step.needs)) {
    return refuse('invalid_needs', { stepKey: step.key });
  }
  const needs = step.needs ?? [];
  for (const depKey of needs) {
    if (!isSafePlanKey(depKey)) {
      return refuse('invalid_needs', { stepKey: step.key });
    }
  }
  const needSet = new Set(needs);
  const requires = step.requires ?? {};
  if (!isPlainObject(requires)) {
    return refuse('invalid_requires', { stepKey: step.key });
  }

  const failures = [];
  const satisfiedConditions = [];
  const blockingKeys = new Set();

  for (const depKey of needs) {
    const outcome = mapLookup(upstreamOutcomes, depKey);
    const status = typeof outcome === 'string'
      ? ((REVIEW_VERDICTS.includes(outcome) || outcome === REVIEW_VERDICT_UNSTATED) ? 'done' : outcome)
      : (outcome?.status ?? outcome?.state ?? 'missing');
    if (!DONE_STATES.has(status)) {
      blockingKeys.add(depKey);
      failures.push({
        targetKey: depKey,
        condition: `${depKey}.status`,
        code: FAILED_STATES.has(status)
          ? 'prerequisite_failed'
          : CANCELLED_STATES.has(status)
            ? 'prerequisite_cancelled'
            : 'prerequisite_incomplete',
        observed: status,
      });
    }
  }

  for (const [condKey, rawAllowed] of Object.entries(requires)) {
    const match = REQUIRES_VERDICT_KEY.exec(condKey);
    if (!match) {
      failures.push({
        targetKey: step.key,
        condition: condKey,
        code: 'unknown_requires_key',
        observed: 'unsupported',
      });
      continue;
    }
    const depKey = match[1];
    if (!needSet.has(depKey)) {
      failures.push({
        targetKey: depKey,
        condition: condKey,
        code: 'requires_not_in_needs',
        observed: 'unlisted_dependency',
      });
      continue;
    }
    if (!Array.isArray(rawAllowed) || rawAllowed.length === 0 || rawAllowed.some(v => !REVIEW_VERDICTS.includes(v))) {
      failures.push({
        targetKey: depKey,
        condition: condKey,
        code: 'invalid_requires_value',
        observed: 'invalid_allowlist',
      });
      continue;
    }

    const outcome = mapLookup(upstreamOutcomes, depKey);
    const verdict = typeof outcome === 'string'
      ? ((REVIEW_VERDICTS.includes(outcome) || outcome === REVIEW_VERDICT_UNSTATED) ? outcome : undefined)
      : (outcome?.verdict ?? outcome?.reviewVerdict);

    if (verdict === undefined || verdict === null || verdict === '') {
      blockingKeys.add(depKey);
      failures.push({
        targetKey: depKey,
        condition: condKey,
        code: 'missing_verdict',
        observed: 'missing',
      });
      continue;
    }
    if (verdict === REVIEW_VERDICT_UNSTATED) {
      blockingKeys.add(depKey);
      failures.push({
        targetKey: depKey,
        condition: condKey,
        code: 'unstated_verdict',
        observed: REVIEW_VERDICT_UNSTATED,
      });
      continue;
    }
    if (!REVIEW_VERDICTS.includes(verdict)) {
      blockingKeys.add(depKey);
      failures.push({
        targetKey: depKey,
        condition: condKey,
        code: 'unknown_verdict',
        observed: 'unknown',
      });
      continue;
    }
    if (!rawAllowed.includes(verdict)) {
      blockingKeys.add(depKey);
      failures.push({
        targetKey: depKey,
        condition: condKey,
        code: 'verdict_rejected',
        observed: verdict,
      });
      continue;
    }
    satisfiedConditions.push({
      targetKey: depKey,
      condition: condKey,
      verdict,
    });
  }

  const authority = freeze({ merge: false, deploy: false });

  if (failures.length > 0) {
    failures.sort((a, b) => (a.targetKey < b.targetKey ? -1 : a.targetKey > b.targetKey ? 1 : a.code.localeCompare(b.code)));
    const exceptionDigest = digestOf({
      v: PLAN_VERSION,
      stepKey: step.key,
      failures: failures.map(f => ({ targetKey: f.targetKey, condition: f.condition, code: f.code, observed: f.observed })),
    }).slice(0, 32);

    return freeze({
      ok: false,
      released: false,
      stepKey: step.key,
      code: failures.length === 1 ? failures[0].code : 'outcome_conditions_failed',
      authority,
      failures,
      exception: {
        id: `plan-exc:${step.key}:${exceptionDigest}`,
        kind: 'scoped_outcome_exception',
        stepKey: step.key,
        blockingKeys: [...blockingKeys].sort(),
        reasons: failures,
        terminal: false,
        releaseIntegration: false,
        grantsMergeAuthority: false,
        grantsDeployAuthority: false,
      },
    });
  }

  return freeze({
    ok: true,
    released: true,
    stepKey: step.key,
    authority,
    satisfiedConditions,
    exception: null,
  });
}

const PLAN_GATE_STATES = new Set(['ready', 'waiting_dependencies', 'blocked_dependency', 'blocked_condition', 'released', 'terminal']);
const PLAN_TASK_ID = /^[0-9a-f]{32}$/;
const PLAN_TOKEN = /^[a-z][a-z0-9_]{0,63}$/;

/**
 * Validates and bounds an authorized `plan` projection for `#104` Task detail across worker and relay boundaries.
 * Returns `undefined` when absent or malformed rather than forwarding partial or unverified fields.
 */
export function boundedTaskPlan(raw) {
  if (!isObject(raw)) return undefined;
  const planId = cleanSafeText(raw.planId, 64, { allowSlash: false });
  if (!planId || !isValidBoard(raw.board) || !Array.isArray(raw.steps) || raw.steps.length === 0 || raw.steps.length > MAX_PLAN_TASKS) {
    return undefined;
  }
  const stepKey = raw.stepKey === undefined ? undefined : (isSafePlanKey(raw.stepKey) ? raw.stepKey : null);
  if (stepKey === null) return undefined;
  const channel = raw.channel === undefined ? undefined : (isValidChannel(raw.channel) ? raw.channel : null);
  if (channel === null) return undefined;
  const idempotencyKey = raw.idempotencyKey === undefined
    ? undefined
    : cleanSafeText(raw.idempotencyKey, MAX_PLAN_IDEMPOTENCY_KEY);
  if (raw.idempotencyKey !== undefined && !idempotencyKey) return undefined;

  const steps = [];
  for (const entry of raw.steps) {
    if (!isObject(entry) || !isSafePlanKey(entry.key) || typeof entry.taskId !== 'string' || !PLAN_TASK_ID.test(entry.taskId)) {
      return undefined;
    }
    if (typeof entry.status !== 'string' || !TASK_STATUSES.includes(entry.status)) return undefined;
    if (typeof entry.blueprint !== 'string' || !BLUEPRINT_PATTERN.test(entry.blueprint)) return undefined;
    if (typeof entry.gateState !== 'string' || !PLAN_GATE_STATES.has(entry.gateState)) return undefined;
    const needs = Array.isArray(entry.needs)
      ? entry.needs.slice(0, MAX_PLAN_NEEDS).filter(dep => isSafePlanKey(dep))
      : [];
    if (Array.isArray(entry.needs) && needs.length !== Math.min(entry.needs.length, MAX_PLAN_NEEDS)) return undefined;

    const inputs = {};
    if (isObject(entry.inputs) && typeof entry.inputs.reviewOf === 'string' && INPUT_HANDOFF_REF.test(entry.inputs.reviewOf)) {
      inputs.reviewOf = entry.inputs.reviewOf;
    }

    let boundHandoff;
    if (isObject(entry.boundHandoff)) {
      const b = entry.boundHandoff;
      const repo = cleanSafeText(b.repository, 256);
      if (isSafePlanKey(b.sourceKey) && repo && typeof b.base === 'string' && COMMIT_PATTERN.test(b.base)
          && typeof b.commit === 'string' && COMMIT_PATTERN.test(b.commit)) {
        boundHandoff = {
          sourceKey: b.sourceKey,
          ...(typeof b.sourceTaskId === 'string' && PLAN_TASK_ID.test(b.sourceTaskId) && { sourceTaskId: b.sourceTaskId }),
          repository: repo,
          base: b.base,
          commit: b.commit,
          ...(typeof b.branch === 'string' && cleanSafeText(b.branch, 128) && { branch: cleanSafeText(b.branch, 128) }),
          ...(typeof b.handoff === 'string' && cleanSafeText(b.handoff, 256) && { handoff: cleanSafeText(b.handoff, 256) }),
        };
      }
    }

    const requires = {};
    if (isObject(entry.requires)) {
      for (const [condKey, allowed] of Object.entries(entry.requires)) {
        if (!REQUIRES_VERDICT_KEY.test(condKey) || !Array.isArray(allowed)) continue;
        const validVerdicts = allowed.filter(v => REVIEW_VERDICTS.includes(v));
        if (validVerdicts.length > 0) requires[condKey] = validVerdicts;
      }
    }

    let observedVerdicts;
    if (isObject(entry.observedVerdicts)) {
      const parsedObserved = {};
      for (const [depKey, v] of Object.entries(entry.observedVerdicts)) {
        if (!isSafePlanKey(depKey)) continue;
        if (REVIEW_VERDICTS.includes(v) || v === REVIEW_VERDICT_UNSTATED || v === 'missing') {
          parsedObserved[depKey] = v;
        }
      }
      if (Object.keys(parsedObserved).length > 0) observedVerdicts = parsedObserved;
    }

    let gateReason;
    if (isObject(entry.gateReason) && typeof entry.gateReason.code === 'string' && PLAN_TOKEN.test(entry.gateReason.code)) {
      const rawMsg = typeof entry.gateReason.message === 'string' ? entry.gateReason.message : '';
      let clippedMsg = rawMsg;
      if (rawMsg.isWellFormed()) {
        const trimmed = rawMsg.replace(/\r\n?/g, '\n').trim();
        if (trimmed.length > MAX_TASK_NOTE) {
          let cut = trimmed.slice(0, MAX_TASK_NOTE - 1);
          if (!cut.isWellFormed()) cut = cut.slice(0, -1);
          clippedMsg = `${cut.trimEnd()}…`;
        } else {
          clippedMsg = trimmed;
        }
      }
      const message = cleanSafeText(clippedMsg, MAX_TASK_NOTE);
      if (message) {
        const blockingKeys = Array.isArray(entry.gateReason.blockingKeys)
          ? entry.gateReason.blockingKeys.slice(0, MAX_PLAN_NEEDS).filter(k => isSafePlanKey(k))
          : undefined;
        const failures = Array.isArray(entry.gateReason.failures)
          ? entry.gateReason.failures.slice(0, MAX_PLAN_NEEDS).flatMap(f => {
              if (!isObject(f) || typeof f.targetKey !== 'string' || !isSafePlanKey(f.targetKey)) return [];
              if (typeof f.condition !== 'string' || typeof f.code !== 'string' || !PLAN_TOKEN.test(f.code)) return [];
              const observed = cleanSafeText(String(f.observed ?? ''), 64) ?? 'unknown';
              const allowed = Array.isArray(f.allowed) ? f.allowed.filter(v => REVIEW_VERDICTS.includes(v)) : undefined;
              return [{
                targetKey: f.targetKey,
                condition: f.condition.slice(0, 80),
                code: f.code,
                observed,
                ...(allowed && allowed.length > 0 && { allowed }),
              }];
            })
          : undefined;
        gateReason = {
          code: entry.gateReason.code,
          message,
          ...(blockingKeys && blockingKeys.length > 0 && { blockingKeys }),
          ...(typeof entry.gateReason.exceptionId === 'string' && entry.gateReason.exceptionId.length <= 80
            && { exceptionId: entry.gateReason.exceptionId }),
          ...(failures && failures.length > 0 && { failures }),
          ...(isObject(entry.gateReason.authority) && { authority: { merge: false, deploy: false } }),
        };
      }
    }

    steps.push({
      key: entry.key,
      taskId: entry.taskId,
      status: entry.status,
      blueprint: entry.blueprint,
      ...(typeof entry.catalogRevision === 'string' && SHA256_PATTERN.test(entry.catalogRevision) && { catalogRevision: entry.catalogRevision }),
      ...(typeof entry.blueprintRevision === 'string' && SHA256_PATTERN.test(entry.blueprintRevision) && { blueprintRevision: entry.blueprintRevision }),
      ...(typeof entry.reviewVerdict === 'string' && (REVIEW_VERDICTS.includes(entry.reviewVerdict) || entry.reviewVerdict === REVIEW_VERDICT_UNSTATED)
        && { reviewVerdict: entry.reviewVerdict }),
      needs,
      inputs,
      ...(boundHandoff && { boundHandoff }),
      requires,
      ...(observedVerdicts && { observedVerdicts }),
      gateState: entry.gateState,
      ...(gateReason && { gateReason }),
    });
  }

  return {
    planId,
    ...(stepKey !== undefined && { stepKey }),
    board: raw.board,
    ...(channel !== undefined && { channel }),
    ...(idempotencyKey !== undefined && { idempotencyKey }),
    ...(typeof raw.createdAt === 'string' && raw.createdAt.length <= 40 && { createdAt: raw.createdAt }),
    ...(typeof raw.updatedAt === 'string' && raw.updatedAt.length <= 40 && { updatedAt: raw.updatedAt }),
    steps,
  };
}
