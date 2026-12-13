// Board-safe assignment metadata (#98) for the isolated #101 pilot.
//
// This module publishes and reads one versioned block on a Board thread: the assignment a
// worker has already validated and pinned locally. It is deliberately pure - it imports no
// Board code, spawns nothing, and has no admission or dispatch path. What it can say is closed:
// a personal agent, the Board actor the assignment names, the Blueprint id with its catalog and
// resolved revisions, and the resolved model profile. There is no field for a prompt, a tool
// list, a repository path, a credential, a claim or a lead.
//
// The Board block is a **report**, never an authority. `composeAssignmentDisplay` takes the lead
// from the Board's own task record (the Board owns claims) and every other trusted fact from the
// local pin. A block the pod did not pin can be divergent, foreign-authored, unsupported or
// invalid; in none of those cases does it change the pin.
//
// Trust here is agreement with a trusted public allowlist, never a digest. The pin's digest is an
// integrity check over its own bytes: anyone who edits a field can recompute it, so it proves no
// provenance. `verifyPinnedAssignment` is what makes a pin trusted, and it compares every
// published value - agent and actor against the pilot's identity allowlist, Blueprint, profile,
// catalog revision, resolved revision and model against the fixture catalog the caller supplies.
// A value that agrees with nothing trusted is refused, not serialised.
//
// The catalog hashing, resolution and pinning below are **fixtures**, not worker code: they stand
// in for the pin a worker would already hold. `src/work-blueprints.mjs` owns the shipped revision
// formula and snapshot verification, this module imports none of it, and a revision computed here
// is never comparable to a shipped one.
import { createHash } from 'node:crypto'

/** The registered Board schema name, and the only version this build reads. */
export const SCHEMA_NAME = 'manolo.assignment'
export const SCHEMA_VERSION = 1
export const SCHEMA_ID = `${SCHEMA_NAME}@${SCHEMA_VERSION}`
export const SUPPORTED_VERSIONS = Object.freeze([SCHEMA_VERSION])
/** The label a member filters by; never a `board.` label, which only the Board writes. */
export const BLUEPRINT_LABEL = 'manolo.blueprint'

// The pilot's identity scheme (`server.mjs`). A real deployment derives its own, but this block
// is only ever written by this pilot, so its grammar is the pilot's and nothing wider.
const PERSON = /^pilot:user:[a-z][a-z0-9_-]{0,31}$/
const ACTOR = /^pilot:user:[a-z][a-z0-9_-]{0,31}(?:\+[a-z][a-z0-9_-]{0,31})?$/
const BLUEPRINT = /^[a-z][a-z0-9-]{0,31}$/
const PROFILE = /^[a-z][a-z0-9-]{0,31}$/
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/
const SHA256 = /^[0-9a-f]{64}$/
// A value that is shaped like a credential, a private path or our planted marker is never a
// model id, Blueprint id or actor, whatever a schema's grammar would allow. `sk-` is matched
// anywhere, not only at the start: a token rides behind a provider prefix as `provider/sk-...`.
const UNSAFE_VALUE = /PRIVATE-|\/home\/|(?:^|\/)\.\.(?:\/|$)|(?:^|[^A-Za-z0-9])sk-[A-Za-z0-9]|Bearer\s/
const safeValue = (value) => !UNSAFE_VALUE.test(value)
const THINKING_LEVELS = Object.freeze(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
const THINKING = new Set(THINKING_LEVELS)

const TOP_LEVEL = Object.freeze(['version', 'agent', 'actor', 'assignment', 'model'])
const ASSIGNMENT_FIELDS = Object.freeze(['blueprint', 'catalogRevision', 'revision'])
const MODEL_FIELDS = Object.freeze(['profile', 'model'])
/** Every field a pin and a report can disagree on. Static names, never caller text. */
const FIELD_PATHS = Object.freeze([
  'version', 'agent', 'actor',
  'assignment.blueprint', 'assignment.catalogRevision', 'assignment.revision',
  'model.profile', 'model.model', 'model.thinkingLevel',
])

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const isPlainObject = (value) => {
  if (!isObject(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}
const at = (value, path) => path.split('.').reduce((found, key) => found?.[key], value)
const freeze = (value) => {
  if (Array.isArray(value)) return Object.freeze(value.map(freeze))
  if (isObject(value)) return Object.freeze(Object.fromEntries(Object.entries(value).map(([key, one]) => [key, freeze(one)])))
  return value
}

/** Stable JSON: sorted keys, absent keys skipped, so a digest never depends on key order. */
export function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'undefined'
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`
}

/** The SHA-256 of a value's canonical JSON, lowercase hex. */
export function digestOf(value) {
  return createHash('sha256').update(canonical(value), 'utf8').digest('hex')
}

/** The JSON Schema the Board registers for `manolo.assignment@1`. Structural keywords only. */
export function assignmentDefinition() {
  return {
    type: 'object',
    additionalProperties: false,
    required: [...TOP_LEVEL],
    properties: {
      version: { const: SCHEMA_VERSION },
      agent: { type: 'string', minLength: 1, maxLength: 64 },
      actor: { type: 'string', minLength: 1, maxLength: 96 },
      assignment: {
        type: 'object',
        additionalProperties: false,
        required: [...ASSIGNMENT_FIELDS],
        properties: {
          blueprint: { type: 'string', minLength: 1, maxLength: 32 },
          catalogRevision: { type: 'string', minLength: 64, maxLength: 64 },
          revision: { type: 'string', minLength: 64, maxLength: 64 },
        },
      },
      model: {
        type: 'object',
        additionalProperties: false,
        required: [...MODEL_FIELDS],
        properties: {
          profile: { type: 'string', minLength: 1, maxLength: 32 },
          model: { type: 'string', minLength: 1, maxLength: 128 },
          thinkingLevel: { enum: [...THINKING_LEVELS] },
        },
      },
    },
  }
}

const refuse = (code, facts = {}) => Object.freeze({ ok: false, code, ...facts })
const invalid = (field, rule) => refuse('invalid_field', { field, rule })

/**
 * Closed validation for a v1 block. It refuses an unknown key without echoing it: a key is the
 * caller's text too. The returned value is a freshly built object, so no prototype or getter
 * rides along, and it is frozen.
 */
export function validateAssignmentMetadata(value) {
  if (!isPlainObject(value)) return refuse('not_an_object')
  for (const key of Object.keys(value)) {
    if (!TOP_LEVEL.includes(key)) return refuse('unknown_field')
  }
  if (value.version !== SCHEMA_VERSION) {
    return Number.isSafeInteger(value.version) && value.version > SCHEMA_VERSION
      ? refuse('unsupported_version', { version: value.version })
      : invalid('version', 'version_1')
  }
  if (typeof value.agent !== 'string' || !PERSON.test(value.agent) || !safeValue(value.agent)) return invalid('agent', 'agent')
  if (typeof value.actor !== 'string' || !ACTOR.test(value.actor) || !safeValue(value.actor)) return invalid('actor', 'actor')
  if (value.actor !== value.agent && !value.actor.startsWith(`${value.agent}+`)) {
    return invalid('actor', 'actor_agent_mismatch')
  }
  if (!isPlainObject(value.assignment)) return invalid('assignment', 'object')
  for (const key of Object.keys(value.assignment)) {
    if (!ASSIGNMENT_FIELDS.includes(key)) return refuse('unknown_field')
  }
  const { blueprint, catalogRevision, revision } = value.assignment
  if (typeof blueprint !== 'string' || !BLUEPRINT.test(blueprint) || !safeValue(blueprint)) return invalid('assignment.blueprint', 'blueprint')
  if (typeof catalogRevision !== 'string' || !SHA256.test(catalogRevision)) return invalid('assignment.catalogRevision', 'sha256')
  if (typeof revision !== 'string' || !SHA256.test(revision)) return invalid('assignment.revision', 'sha256')
  if (!isPlainObject(value.model)) return invalid('model', 'object')
  for (const key of Object.keys(value.model)) {
    if (!MODEL_FIELDS.includes(key) && key !== 'thinkingLevel') return refuse('unknown_field')
  }
  const { profile, model, thinkingLevel } = value.model
  if (typeof profile !== 'string' || !PROFILE.test(profile) || !safeValue(profile)) return invalid('model.profile', 'profile')
  if (typeof model !== 'string' || !MODEL.test(model) || !safeValue(model)) return invalid('model.model', 'model')
  // The model id's grammar allows a slash; a path, a parent segment or a doubled slash is not one.
  if (model.includes('..') || model.includes('//') || model.startsWith('/') || model.endsWith('/')) {
    return invalid('model.model', 'model')
  }
  if (thinkingLevel !== undefined && (typeof thinkingLevel !== 'string' || !THINKING.has(thinkingLevel))) {
    return invalid('model.thinkingLevel', 'thinking_level')
  }
  return {
    ok: true,
    value: freeze({
      version: SCHEMA_VERSION,
      agent: value.agent,
      actor: value.actor,
      assignment: { blueprint, catalogRevision, revision },
      model: { profile, model, ...(thinkingLevel === undefined ? {} : { thinkingLevel }) },
    }),
  }
}

/**
 * The pinned content a block carries, without the local integrity digest. The digest is checked
 * for integrity only; this function is not what makes a pin trusted. Callers publish or compare
 * a pin only after `verifyPinnedAssignment` has matched it to a catalog and identity allowlist.
 */
export function assignmentBlockData(pin) {
  const { digest, ...data } = pin ?? {}
  const checked = validateAssignmentMetadata(data)
  if (!checked.ok) throw new TypeError(`A pinned assignment must validate: ${checked.code}`)
  if (typeof digest !== 'string' || !SHA256.test(digest) || digest !== digestOf(checked.value)) {
    throw new TypeError('A pinned assignment must carry its own digest.')
  }
  return checked.value
}

/**
 * The v1 block text, or a refusal. Only a pin that `verifyPinnedAssignment` matches to the
 * caller's trusted public catalog and identity allowlist is ever serialised, so a forged model,
 * a credential-shaped value or a pin from another catalog cannot reach the Board through here.
 */
export function assignmentBlockText(pin, { catalog, identities } = {}) {
  const verified = verifyPinnedAssignment(pin, catalog, identities)
  if (!verified.ok) return verified
  return { ok: true, text: `\`\`\`json#${SCHEMA_ID}\n${JSON.stringify(verified.content)}\n\`\`\`` }
}

/** The label that lets a member filter tasks by Blueprint. */
export function blueprintLabel(blueprint) {
  return { [BLUEPRINT_LABEL]: blueprint }
}

/** The Blueprint a root's labels report, or null. A malformed value is no Blueprint. */
export function blueprintFromLabels(labels) {
  const value = labels?.[BLUEPRINT_LABEL]
  return typeof value === 'string' && BLUEPRINT.test(value) ? value : null
}

// --- the fixture pin -----------------------------------------------------------------------
//
// Everything in this section is a fixture. It stands in for a pin a real worker already holds;
// the shipped resolver and snapshot verification live in `src/work-blueprints.mjs`, which this
// module does not import. Nothing here may be read as the worker's own decision, and a revision
// computed here is not comparable to a shipped revision: the formula is the pilot's.

/**
 * A Blueprint's fixture catalog revision is a content hash of the recipe, private text included.
 * The hash leaves the pod; the recipe does not.
 */
function catalogRevisionOf(id, recipe) {
  return digestOf({
    id,
    description: recipe.description,
    instructions: recipe.instructions,
    tools: recipe.tools,
    repository: recipe.repository ?? null,
    workspace: recipe.workspace ?? null,
    profile: recipe.profile,
  })
}

/**
 * The fixture resolved revision covers the catalog revision and the public profile values. It is
 * a cross-check, not a proof: `verifyPinnedAssignment` still compares the pin's published model
 * fields to the profile, because a revision can be left untouched while `model.model` is edited
 * and the digest recomputed.
 */
function resolvedRevisionOf(id, catalogRevision, profile) {
  return digestOf({
    id,
    catalogRevision,
    profile: {
      id: profile.id,
      description: profile.description,
      provider: profile.provider ?? null,
      model: profile.model,
      thinkingLevel: profile.thinkingLevel ?? null,
    },
  })
}

/** The public model block the catalog's profile resolves to, or null when the profile is unusable. */
function resolvedModelOf(profile) {
  if (!isObject(profile) || !PROFILE.test(profile.id ?? '') || !safeValue(profile.id ?? '')) return null
  if (typeof profile.model !== 'string' || !MODEL.test(profile.model) || !safeValue(profile.model)) return null
  if (profile.thinkingLevel !== undefined && !THINKING.has(profile.thinkingLevel)) return null
  return {
    profile: profile.id,
    model: profile.model,
    ...(profile.thinkingLevel === undefined ? {} : { thinkingLevel: profile.thinkingLevel }),
  }
}

/**
 * The trusted identities: the pilot's public personal agents and their profile actors. A pin is
 * only trusted when its `agent` and `actor` are named here, so a grammar-valid stranger cannot be
 * published as somebody's assignment.
 */
function trustedIdentities(identities) {
  const agents = identities?.agents
  const actors = identities?.actors
  if (!Array.isArray(agents) || !Array.isArray(actors)) return null
  const strings = (list) => list.length <= 64 && list.every((one) => typeof one === 'string')
  if (!strings(agents) || !strings(actors)) return null
  return { agents: new Set(agents), actors: new Set(actors) }
}

/**
 * A fixture resolution: the pin a worker would already hold for this filing. A requested
 * `catalogRevision` is a constraint, never a preference: a mismatch returns an actionable refusal
 * and no pin, so nothing is substituted.
 */
export function resolveFixturePin(catalog, { agent, actor, blueprint, catalogRevision } = {}) {
  if (typeof agent !== 'string' || !PERSON.test(agent) || !safeValue(agent)) return refuse('invalid_agent')
  if (typeof actor !== 'string' || !ACTOR.test(actor) || !safeValue(actor)) return refuse('invalid_actor')
  if (actor !== agent && !actor.startsWith(`${agent}+`)) return refuse('invalid_actor')
  if (typeof blueprint !== 'string' || !BLUEPRINT.test(blueprint) || !safeValue(blueprint)) return refuse('invalid_blueprint')
  if (catalogRevision !== undefined && (typeof catalogRevision !== 'string' || !SHA256.test(catalogRevision))) {
    return refuse('invalid_blueprint_revision')
  }
  const recipes = catalog?.blueprints
  if (!isObject(recipes) || !Object.hasOwn(recipes, blueprint)) return refuse('blueprint_not_in_catalog', { blueprint })
  const recipe = recipes[blueprint]
  const observed = catalogRevisionOf(blueprint, recipe)
  if (catalogRevision !== undefined && catalogRevision !== observed) {
    return refuse('blueprint_revision_mismatch', { blueprint, requested: catalogRevision, observed })
  }
  const profile = catalog?.profiles?.[recipe.profile]
  const model = resolvedModelOf(profile)
  if (model === null) return refuse('profile_unavailable', { profile: PROFILE.test(recipe.profile) ? recipe.profile : 'invalid' })
  const data = {
    version: SCHEMA_VERSION,
    agent,
    actor,
    assignment: { blueprint, catalogRevision: observed, revision: resolvedRevisionOf(blueprint, observed, profile) },
    model,
  }
  const checked = validateAssignmentMetadata(data)
  if (!checked.ok) return checked
  return { ok: true, pin: freeze({ ...checked.value, digest: digestOf(checked.value) }) }
}

/**
 * Re-checks a pin against the trusted catalog and identity allowlist. This is the function that
 * makes a pin trusted, and a digest is never what does it: the pin must be derived from a recipe
 * in this catalog, carry this catalog's revisions, name a profile this catalog resolves and
 * publish exactly that profile's public model values, and its agent and actor must be identities
 * the caller trusts. A changed recipe, a removed one, or a model swapped with a recomputed digest
 * is a refusal with the pinned and observed public values as safe facts - never a silent move to
 * the new revision. This is the two-worker case and the post-pin bundle edit.
 */
export function verifyPinnedAssignment(pin, catalog, identities) {
  if (pin === undefined || pin === null) return refuse('assignment_pin_missing')
  if (!isPlainObject(pin)) return refuse('pin_invalid')
  const trusted = trustedIdentities(identities)
  if (trusted === null) return refuse('identity_allowlist_missing')
  const { digest, ...data } = pin
  const checked = validateAssignmentMetadata(data)
  if (!checked.ok) return checked
  if (typeof digest !== 'string' || !SHA256.test(digest) || digest !== digestOf(checked.value)) {
    return refuse('pin_integrity_failed')
  }
  // A digest anyone can recompute proves nothing about who wrote the pin, so identity and
  // catalog agreement are checked instead. Neither value is echoed: an untrusted identity is
  // still caller text.
  if (!trusted.agents.has(checked.value.agent)) return refuse('agent_not_trusted')
  if (!trusted.actors.has(checked.value.actor)) return refuse('actor_not_trusted')
  const blueprint = checked.value.assignment.blueprint
  const recipe = catalog?.blueprints?.[blueprint]
  if (!isObject(recipe)) return refuse('pinned_blueprint_unavailable', { blueprint })
  const observed = catalogRevisionOf(blueprint, recipe)
  if (observed !== checked.value.assignment.catalogRevision) {
    return refuse('pinned_revision_unavailable', {
      blueprint,
      requested: checked.value.assignment.catalogRevision,
      observed,
    })
  }
  const profile = catalog?.profiles?.[recipe.profile]
  const model = resolvedModelOf(profile)
  if (model === null) return refuse('profile_unavailable', { profile: PROFILE.test(recipe.profile) ? recipe.profile : 'invalid' })
  const resolved = resolvedRevisionOf(blueprint, observed, profile)
  if (resolved !== checked.value.assignment.revision) {
    return refuse('pinned_revision_unavailable', {
      blueprint,
      requested: checked.value.assignment.revision,
      observed: resolved,
    })
  }
  // The published model block must be the catalog's own resolution. A revision check alone
  // missed this: edit `model.model`, recompute the digest, leave the revision, and the pin used
  // to verify against a catalog that resolves a different model. Never echo the untrusted
  // requested model field back in the refusal: only the field name and catalog's observed value
  // are safe facts.
  const pinnedModel = checked.value.model
  for (const field of MODEL_FIELDS) {
    if (pinnedModel[field] !== model[field]) {
      return refuse('pinned_model_mismatch', { field: `model.${field}`, observed: model[field] })
    }
  }
  if (pinnedModel.thinkingLevel !== model.thinkingLevel) {
    return refuse('pinned_model_mismatch', {
      field: 'model.thinkingLevel',
      observed: model.thinkingLevel ?? null,
    })
  }
  return { ok: true, pin: freeze({ ...checked.value, digest }), content: checked.value }
}

// --- no admission, no dispatch --------------------------------------------------------------
//
// There is deliberately no admission decision here. This pilot can establish that a pin agrees
// with a trusted catalog and identity allowlist, and nothing more: an unkeyed digest is not
// provenance, a verified pin is not an admitted execution, and #99 capacity, #100 fencing and
// receipts, and a real runner are out of this slice. Root `src/work-blueprints.mjs` remains the
// shipped authority; this module neither imports it nor imitates its admission.

// --- reading what the Board reports --------------------------------------------------------

/**
 * The validated v1 blocks on these messages, with the verified principal that posted each one.
 * Shape and version are re-checked here rather than taken from the Board.
 */
export function readAssignmentReports(messages) {
  const reports = []
  let unsupported = 0
  let invalid = 0
  for (const message of messages ?? []) {
    for (const block of message?.blocks ?? []) {
      if (block?.schema !== SCHEMA_NAME) continue
      if (!SUPPORTED_VERSIONS.includes(block.version)) {
        unsupported += 1
        continue
      }
      const checked = validateAssignmentMetadata(block.data)
      if (!checked.ok) {
        invalid += 1
        continue
      }
      reports.push(freeze({ value: checked.value, principal: message?.by?.principal ?? null }))
    }
  }
  return freeze({ reports, unsupported, invalid })
}

/**
 * Reads the supported v1 blocks that name this pin's agent. Anything else is reported, never
 * merged: an unsupported version, an invalid block, another agent's own block, and a block whose
 * author is not this agent's person. A report is `consistent` only when every fact matches and
 * the same person posted it.
 */
export function inspectReportedAssignments(messages, pin) {
  const trusted = assignmentBlockData(pin)
  const author = trusted.agent
  const { reports, unsupported, invalid } = readAssignmentReports(messages)
  const seen = reports.filter((report) => report.value.agent === author)
  const otherAgent = reports.length - seen.length
  const divergentFields = new Set()
  for (const report of seen) {
    if (report.principal !== author) divergentFields.add('author')
    for (const path of FIELD_PATHS) {
      if (at(report.value, path) !== at(trusted, path)) divergentFields.add(path)
    }
  }
  const status = seen.length > 0
    ? (divergentFields.size > 0 ? 'divergent' : 'consistent')
    : unsupported > 0 ? 'unsupported'
      : invalid > 0 ? 'invalid'
        : otherAgent > 0 ? 'other-agent' : 'missing'
  return freeze({
    status,
    count: seen.length,
    otherAgent,
    unsupported,
    invalid,
    fields: [...divergentFields].sort(),
  })
}

/**
 * The composite a shared view may render. `lead` is the Board's own claim (the Board owns that
 * fact in this pilot); the assignment, revisions and model are the trusted pin, which the caller
 * established with `verifyPinnedAssignment`. The label and the published block are shown as
 * reports beside it, with whether they agree.
 */
export function composeAssignmentDisplay({ root, messages, pin }) {
  const trusted = assignmentBlockData(pin)
  const claim = root?.task?.claim ?? null
  const reportedLabel = blueprintFromLabels(root?.labels)
  const reported = inspectReportedAssignments(messages, pin)
  return freeze({
    lead: {
      actor: typeof claim?.actor === 'string' ? claim.actor : null,
      epoch: Number.isSafeInteger(root?.task?.epoch) ? root.task.epoch : 0,
      until: typeof claim?.until === 'string' ? claim.until : null,
    },
    assignment: {
      agent: trusted.agent,
      actor: trusted.actor,
      blueprint: trusted.assignment.blueprint,
      catalogRevision: trusted.assignment.catalogRevision,
      revision: trusted.assignment.revision,
      model: trusted.model,
      digest: pin.digest,
    },
    label: {
      reported: reportedLabel,
      status: reportedLabel === null ? 'missing' : reportedLabel === trusted.assignment.blueprint ? 'consistent' : 'divergent',
    },
    reported,
  })
}
