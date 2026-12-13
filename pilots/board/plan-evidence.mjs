// A bounded, redacted, read-only Markdown snapshot of one isolated `#97` plan run (#95/#104 pilot slice).
//
// This module renders observations the pilot actually made - the compiled plan, the dependency evaluations, the review
// bindings and the outcome gates - into one Markdown document an owner can read, or post as a `report` Inbox item's
// `body`. It is deliberately *not* a general Markdown writer:
//
//   - **Nothing free-form reaches the page.** Prose is written by this module, and every interpolated value is validated
//     against a closed shape first: plan keys, Blueprint names, verdict names, evaluator reason codes, 40-hex commits and
//     `owner/name` repositories. Assignment text, Blueprint instructions, tool names, labels, workspace paths and
//     transcripts are never accepted as inputs, so there is no text to redact - the redaction is structural.
//   - **Fail closed, refuse the whole snapshot.** An observation that does not fit its shape, a case this module does not
//     know, a byte count over the bound, or text that still matches a private-shape scan is a refusal that writes
//     nothing. A refusal names a code and a number, never the offending value (a secret is not echoed in an error).
//   - **Bounded for Inbox rendering.** The output is capped at `MAX_PLAN_EVIDENCE_BYTES`, the same 16 KiB UTF-8 Markdown
//     limit `src/inbox-body.mjs` enforces for a `post_inbox` body, and it contains no images, links or raw HTML, which is
//     what that renderer bounds and never follows. It is not posted by anything here.
//   - **Read-only, and not authority.** The file is created exclusively (`wx`) mode `0444`; an existing path - a regular
//     file, a directory or a symlink - is refused rather than replaced, so every run names a fresh path. The document
//     says what it is - a pilot
//     snapshot. It dispatches no Task, admits no execution, approves nothing and grants no merge or deploy authority.
//
// The snapshot is opt-in via `node plan-pilot.mjs --evidence PATH`. Nothing in the worker, relay, scheduler, Board
// projection, Helm chart or web workspace imports it, and no generated snapshot is committed.
import { open } from 'node:fs/promises'

export const PLAN_EVIDENCE_VERSION = 1
// The `post_inbox` body limit (`MAX_INBOX_BODY_BYTES` in `src/inbox-body.mjs`): one owner-facing report, not a file dump.
export const MAX_PLAN_EVIDENCE_BYTES = 16 * 1024
// The plan compiler's own bound (`MAX_PLAN_TASKS`), restated here so a snapshot can never describe a larger plan.
export const MAX_PLAN_EVIDENCE_STEPS = 100
// `MAX_PLAN_NEEDS`: the most needs, or required verdicts, one step may carry.
export const MAX_PLAN_EVIDENCE_EDGES = 20
// Created, then made read-only: the artifact is evidence, not a working file. Exclusive creation means a path is used once.
export const PLAN_EVIDENCE_MODE = 0o444

// The closed vocabularies this page may print. A value outside them is a refusal, not a guess.
export const EVIDENCE_STATES = Object.freeze([
  'ready', 'waiting', 'blocked', 'claimed', 'running', 'queued', 'completed', 'done', 'failed', 'cancelled',
])
export const EVIDENCE_VERDICTS = Object.freeze(['go', 'go_with_nits', 'no_go', 'unstated'])
export const EVIDENCE_REASONS = Object.freeze([
  'dependencies_satisfied',
  'prerequisite_pending',
  'prerequisite_failed',
  'prerequisite_cancelled',
  'cross_board_dependency',
  'already_terminal',
])
// Each section below is named by a case token the caller supplies and this module owns the sentence. That is why the
// caller cannot smuggle prose into the page through a "label" or a "description".
export const EVIDENCE_DEPENDENCY_CASES = Object.freeze({
  initial: 'Before any step ran',
  after_implementations: 'After all five implementations completed',
  failed_prerequisite: 'Negative: a failed prerequisite',
})
export const EVIDENCE_BINDING_CASES = Object.freeze({
  missing_handoff: 'missing handoff',
  mutable_base: 'mutable base branch',
  moved_tip: 'moved branch tip',
  wrong_repository: 'wrong repository',
  duplicate_replay: 'replayed review of the same commit',
})
export const EVIDENCE_GATE_CASES = Object.freeze({
  blocked_verdicts: 'Negative: a `no_go` and an `unstated` verdict',
  released_after_remediation: 'Positive: corrected commits re-reviewed',
})

const SAFE_KEY = /^[a-z0-9][a-z0-9_-]{0,63}$/
const SAFE_CHANNEL = /^[a-z0-9][a-z0-9/_-]{0,127}$/
const SAFE_REPOSITORY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const HEX40 = /^[0-9a-f]{40}$/
const HEX64 = /^[0-9a-f]{64}$/
const SAFE_CODE = /^[a-z][a-z0-9_]{0,63}$/
const EXCEPTION_ID = /^plan-exc:[a-z0-9][a-z0-9_-]{0,63}:[0-9a-f]{32}$/

// What no snapshot may contain, whichever section produced it. These are the shapes the rest of this repository already
// refuses in owner-visible text, plus the Markdown constructs the Inbox renderer never follows.
const UNSAFE_TEXT = [
  { code: 'unsafe_control_characters', pattern: /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]|\p{Bidi_Control}/u },
  { code: 'unsafe_absolute_path', pattern: /(?:^|[\s`"'(=])\/(?:home|Users|tmp|var|etc|root|opt|srv|mnt|private|proc|usr|bin|lib|boot|media|run|workspace)\b/ },
  { code: 'unsafe_path_traversal', pattern: /\.\.\// },
  { code: 'unsafe_url', pattern: /\b[A-Za-z][A-Za-z0-9+.-]{1,15}:\/\// },
  { code: 'unsafe_url', pattern: /\bgit@[A-Za-z0-9._-]+:/ },
  { code: 'unsafe_secret', pattern: /\b(?:sk-|ghp_|gho_|ghs_|github_pat_|xox[abp]-|Bearer\s)/ },
  { code: 'unsafe_markdown_link', pattern: /!?\[[^\]]*\]\(/ },
  { code: 'unsafe_markup', pattern: /<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^>]*)?>/ },
]

const refusal = (code, detail) => Object.assign(
  new Error(detail === undefined ? code : `${code}: ${detail}`),
  { code },
)
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function keyOf(value, code = 'unsafe_plan_key') {
  if (typeof value !== 'string' || !SAFE_KEY.test(value)) throw refusal(code)
  return value
}

function oneOf(value, allowed, code) {
  if (typeof value !== 'string' || !allowed.includes(value)) throw refusal(code)
  return value
}

function hexOf(value, length, code) {
  const pattern = length === 40 ? HEX40 : HEX64
  if (typeof value !== 'string' || value.length !== length || !pattern.test(value)) {
    throw refusal(code)
  }
  return value
}

function channelOf(value) {
  if (typeof value !== 'string' || !SAFE_CHANNEL.test(value) || value.includes('..')) throw refusal('unsafe_board_channel')
  return value
}

function codeOf(value) {
  if (typeof value !== 'string' || !SAFE_CODE.test(value)) throw refusal('unsafe_reason_code')
  return value
}

function boolOf(value, code) {
  if (typeof value !== 'boolean') throw refusal(code)
  return value
}

function keyList(value) {
  if (value === undefined || value.length === 0) return 'none'
  if (!Array.isArray(value) || value.length > MAX_PLAN_EVIDENCE_EDGES) throw refusal('evidence_too_many_edges')
  return value.map(entry => `\`${keyOf(entry, 'unsafe_dependency_key')}\``).join(', ')
}

function verdictList(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > EVIDENCE_VERDICTS.length) {
    throw refusal('invalid_verdict_allowlist')
  }
  return `[${value.map(entry => `\`${oneOf(entry, EVIDENCE_VERDICTS, 'unsafe_verdict')}\``).join(', ')}]`
}

function conditionText(condition) {
  if (!isObject(condition)) throw refusal('invalid_condition_observation')
  const targetKey = keyOf(condition.targetKey, 'unsafe_condition_key')
  return `\`${targetKey}.verdict\` in ${verdictList(condition.accepted)}`
}

function renderPlan(plan) {
  if (!isObject(plan)) return ['- not observed in this run.', '']
  if (!Number.isSafeInteger(plan.stepCount) || plan.stepCount < 0 || plan.stepCount > MAX_PLAN_EVIDENCE_STEPS) {
    throw refusal('invalid_step_count')
  }
  return [
    `- Board channel: \`${channelOf(plan.board)}\``,
    `- Steps: ${plan.stepCount}`,
    `- Compiled payload digest: \`${hexOf(plan.payloadDigest, 64, 'unsafe_payload_digest')}\``,
    '',
  ]
}

function renderSteps(steps) {
  if (steps === undefined) return ['- not observed in this run.', '']
  if (!Array.isArray(steps) || steps.length > MAX_PLAN_EVIDENCE_STEPS) throw refusal('evidence_too_many_steps')
  const lines = []
  for (const step of steps) {
    if (!isObject(step)) throw refusal('invalid_step_observation')
    const key = keyOf(step.key, 'unsafe_step_key')
    const blueprint = keyOf(step.blueprint, 'unsafe_blueprint')
    const needs = step.needs === undefined ? [] : step.needs
    if (!Array.isArray(needs) || needs.length > MAX_PLAN_EVIDENCE_EDGES) throw refusal('evidence_too_many_edges')
    const needsText = needs.length === 0
      ? 'none'
      : needs.map(entry => `\`${keyOf(entry, 'unsafe_needs_key')}\``).join(', ')
    const requires = step.requires === undefined ? {} : step.requires
    if (!isObject(requires)) throw refusal('invalid_requires_observation')
    const conditions = Object.entries(requires)
    if (conditions.length > MAX_PLAN_EVIDENCE_EDGES) throw refusal('evidence_too_many_edges')
    const requiresText = conditions.length === 0
      ? 'none'
      : conditions.map(([condition, accepted]) => {
        if (!condition.endsWith('.verdict')) throw refusal('unsupported_condition')
        return `\`${keyOf(condition.slice(0, -'.verdict'.length), 'unsafe_condition_key')}.verdict\` in ${verdictList(accepted)}`
      }).join(', ')
    const state = step.state === undefined ? 'not observed' : oneOf(step.state, EVIDENCE_STATES, 'unsafe_step_state')
    lines.push(`- \`${key}\` — blueprint \`${blueprint}\`; needs ${needsText}; requires ${requiresText}; observed state \`${state}\`.`)
  }
  lines.push('')
  return lines
}

function renderWaiting(entries) {
  if (entries === undefined || entries.length === 0) return 'none'
  if (!Array.isArray(entries) || entries.length > MAX_PLAN_EVIDENCE_STEPS) throw refusal('invalid_dependency_observation')
  return entries.map((entry) => {
    if (!isObject(entry)) throw refusal('invalid_dependency_observation')
    const key = keyOf(entry.key, 'unsafe_dependency_key')
    const reason = oneOf(entry.reason, EVIDENCE_REASONS, 'unsafe_dependency_reason')
    const pending = Array.isArray(entry.dependencies) ? entry.dependencies : []
    if (pending.length > MAX_PLAN_EVIDENCE_EDGES) throw refusal('evidence_too_many_edges')
    const on = pending.map((dependency) => {
      if (!isObject(dependency)) throw refusal('invalid_dependency_observation')
      return `\`${keyOf(dependency.key, 'unsafe_dependency_key')}\``
    }).join(', ')
    return on.length === 0
      ? `\`${key}\` (\`${reason}\`)`
      : `\`${key}\` (\`${reason}\` on ${on})`
  }).join(', ')
}

function renderBlocked(entries) {
  if (entries === undefined || entries.length === 0) return 'none'
  if (!Array.isArray(entries) || entries.length > MAX_PLAN_EVIDENCE_STEPS) throw refusal('invalid_dependency_observation')
  return entries.map((entry) => {
    if (!isObject(entry)) throw refusal('invalid_dependency_observation')
    const key = keyOf(entry.key, 'unsafe_dependency_key')
    const reason = oneOf(entry.reason, EVIDENCE_REASONS, 'unsafe_dependency_reason')
    return `\`${key}\` (\`${reason}\` on ${keyList(entry.dependencies)})`
  }).join(', ')
}

function renderDependencies(entries) {
  if (entries === undefined || entries.length === 0) return ['- not observed in this run.', '']
  if (!Array.isArray(entries) || entries.length > Object.keys(EVIDENCE_DEPENDENCY_CASES).length) {
    throw refusal('invalid_dependency_observation')
  }
  const lines = []
  for (const entry of entries) {
    if (!isObject(entry)) throw refusal('invalid_dependency_observation')
    const name = EVIDENCE_DEPENDENCY_CASES[entry.case]
    if (name === undefined) throw refusal('unknown_dependency_case')
    lines.push(`### ${name}`, '')
    lines.push(`- ready: ${keyList(entry.ready)}`)
    lines.push(`- waiting: ${renderWaiting(entry.waiting)}`)
    lines.push(`- blocked: ${renderBlocked(entry.blocked)}`)
    lines.push('')
  }
  return lines
}

function renderBindings(bindings) {
  if (bindings === undefined) return ['- not observed in this run.', '']
  if (!isObject(bindings)) throw refusal('invalid_binding_observation')
  const accepted = bindings.accepted === undefined ? [] : bindings.accepted
  const refused = bindings.refused === undefined ? [] : bindings.refused
  if (!Array.isArray(accepted) || accepted.length > MAX_PLAN_EVIDENCE_STEPS) throw refusal('invalid_binding_observation')
  if (!Array.isArray(refused) || refused.length > Object.keys(EVIDENCE_BINDING_CASES).length) {
    throw refusal('invalid_binding_observation')
  }
  const lines = ['### Accepted immutable handoffs', '']
  if (accepted.length === 0) lines.push('- not observed in this run.')
  for (const binding of accepted) {
    if (!isObject(binding)) throw refusal('invalid_binding_observation')
    const sourceKey = keyOf(binding.sourceKey, 'unsafe_source_key')
    const reviewKey = keyOf(binding.reviewKey, 'unsafe_review_key')
    if (typeof binding.repository !== 'string' || !SAFE_REPOSITORY.test(binding.repository)) {
      throw refusal('unsafe_repository')
    }
    const repository = binding.repository
    const verdict = oneOf(binding.verdict, EVIDENCE_VERDICTS, 'unsafe_binding_verdict')
    const corrected = binding.corrected === undefined ? false : boolOf(binding.corrected, 'invalid_binding_observation')
    lines.push(`- Review \`${reviewKey}\` of \`${sourceKey}\`${corrected ? ' (re-review after a corrected commit)' : ''}: repository \`${repository}\`, base \`${hexOf(binding.base, 40, 'unsafe_base_commit')}\`, commit \`${hexOf(binding.commit, 40, 'unsafe_commit')}\`, recorded verdict \`${verdict}\`.`)
  }
  lines.push('', '### Refused handoffs', '')
  if (refused.length === 0) lines.push('- not observed in this run.')
  for (const entry of refused) {
    if (!isObject(entry)) throw refusal('invalid_binding_observation')
    const name = EVIDENCE_BINDING_CASES[entry.case]
    if (name === undefined) throw refusal('unknown_binding_case')
    lines.push(`- ${name}: \`${codeOf(entry.code)}\``)
  }
  lines.push('')
  return lines
}

function renderConditions(conditions) {
  if (!Array.isArray(conditions) || conditions.length > MAX_PLAN_EVIDENCE_EDGES) throw refusal('invalid_condition_observation')
  return conditions.map((condition) => {
    if (!isObject(condition)) throw refusal('invalid_condition_observation')
    const text = conditionText(condition)
    const observed = condition.observed === 'missing'
      ? 'missing'
      : oneOf(condition.observed, EVIDENCE_VERDICTS, 'unsafe_observed_verdict')
    const code = codeOf(condition.code)
    const outcome = code === 'satisfied' ? 'satisfied' : `refused \`${code}\``
    return `  - ${text}: observed \`${observed}\`, ${outcome}`
  })
}

function renderGates(gates) {
  if (gates === undefined || gates.length === 0) return ['- not observed in this run.', '']
  if (!Array.isArray(gates) || gates.length > Object.keys(EVIDENCE_GATE_CASES).length) throw refusal('invalid_gate_observation')
  const lines = []
  for (const gate of gates) {
    if (!isObject(gate)) throw refusal('invalid_gate_observation')
    const name = EVIDENCE_GATE_CASES[gate.case]
    if (name === undefined) throw refusal('unknown_gate_case')
    let exceptionId = 'none'
    if (gate.exceptionId !== undefined) {
      if (typeof gate.exceptionId !== 'string' || !EXCEPTION_ID.test(gate.exceptionId)) {
        throw refusal('unsafe_exception_id')
      }
      exceptionId = gate.exceptionId
    }
    if (!isObject(gate.authority)) throw refusal('invalid_authority_observation')
    lines.push(`### ${name}`, '')
    lines.push(`- step: \`${keyOf(gate.stepKey, 'unsafe_step_key')}\``)
    lines.push(`- released: \`${boolOf(gate.released, 'invalid_released_observation')}\``)
    lines.push(`- blocking keys: ${keyList(gate.blockingKeys)}`)
    lines.push(`- scoped exception: \`${exceptionId}\``)
    lines.push(`- authority: merge \`${boolOf(gate.authority.merge, 'invalid_authority_observation')}\`, deploy \`${boolOf(gate.authority.deploy, 'invalid_authority_observation')}\``)
    lines.push('- conditions:')
    lines.push(...renderConditions(gate.conditions))
    lines.push('')
  }
  return lines
}

function scan(markdown) {
  for (const { code, pattern } of UNSAFE_TEXT) {
    if (pattern.test(markdown)) throw refusal(code)
  }
  if (markdown.toWellFormed() !== markdown) throw refusal('unsafe_control_characters')
}

/**
 * Render one snapshot. Pure: no clock, no filesystem, no network, and no value that this module did not validate.
 * Throws a refusal (with `code`) instead of returning a page it cannot vouch for.
 */
export function renderPlanEvidence(observations) {
  if (!isObject(observations)) throw refusal('invalid_observations')

  const lines = [
    '# Pilot snapshot: #97 declarative plan',
    '',
    '**Read-only pilot snapshot.** It records what one isolated pilot run observed: a single `#97`',
    'plan of 5 implementations, 5 commit-bound reviews and 1 integration, run against a loopback',
    'Board. It dispatches no Task, admits no execution, approves no review, answers no Inbox item,',
    'and grants no merge or deploy authority. The file is written read-only, is bounded to the Inbox',
    'report body limit of 16384 bytes of UTF-8 Markdown, and carries no links, images, raw HTML,',
    'absolute paths, private instructions, tool lists, labels or assignment text.',
    '',
    'Provenance: loopback `@vercel/board` `0.75.0`, the pod `openTaskStore` with',
    '`maxRunningTasks: 2`, and Pi Durable `fauxProvider`. Commit ids are pilot fixtures: nothing was',
    'pushed, merged, proposed for approval or deployed.',
    '',
    '## Plan',
    '',
    ...renderPlan(observations.plan),
    '## Steps, needs and required verdicts',
    '',
    ...renderSteps(observations.steps),
    '## Dependency evaluations',
    '',
    'Actual `evaluateDependencies` results. `ready` releases a step; `waiting` and `blocked` name the',
    'keys and reasons that hold it, and no model turn is spent on either.',
    '',
    ...renderDependencies(observations.dependencies),
    '## Review bindings',
    '',
    'Actual `materializeReviewBinding` results: a review binds one exact repository, base and commit,',
    'and each refusal below wrote nothing.',
    '',
    ...renderBindings(observations.bindings),
    '## Outcome-gate evaluations',
    '',
    'Actual `evaluateOutcomeConditions` results for the integration step. A condition set is not',
    'approval, and a released gate still grants nothing.',
    '',
    ...renderGates(observations.gates),
    '## Non-claims',
    '',
    '- The snapshot is evidence of pilot evaluation only. Nothing here created, claimed or completed a',
    '  Manolo Task outside the pilot\'s temporary ledger and loopback Board.',
    '- A passing condition set is not approval and not authority: the gate above reports its own',
    '  merge and deploy values, and this pilot never sets them true.',
    '- The `#104` workspace plan view does not read this file. It is a pilot artifact produced on',
    '  request by `plan-pilot.mjs --evidence PATH`.',
    '',
  ]

  const markdown = lines.join('\n')
  scan(markdown)
  const bytes = Buffer.byteLength(markdown, 'utf8')
  if (bytes > MAX_PLAN_EVIDENCE_BYTES) throw refusal('evidence_too_large', bytes)
  return markdown
}

/**
 * Write the rendered snapshot read-only at a path that must not exist yet: the file is created exclusively (`wx`) and
 * made `0444` through the open handle. A regular file, a directory or a symlink already at `path` is refused with
 * `evidence_path_exists` and nothing is unlinked or overwritten, so each run takes a fresh path.
 */
export async function writePlanEvidence(path, observations) {
  if (typeof path !== 'string' || path.length === 0) throw refusal('evidence_path_missing')
  const markdown = renderPlanEvidence(observations)
  const bytes = Buffer.byteLength(markdown, 'utf8')
  let handle
  try {
    handle = await open(path, 'wx', PLAN_EVIDENCE_MODE)
  } catch (error) {
    if (error.code === 'EEXIST' || error.code === 'EISDIR') throw refusal('evidence_path_exists')
    throw error
  }
  try {
    await handle.writeFile(markdown, 'utf8')
    await handle.chmod(PLAN_EVIDENCE_MODE)
  } finally {
    await handle.close()
  }
  return { path, bytes, mode: PLAN_EVIDENCE_MODE }
}
