// Isolated #97 §6 / #106 before-vs-after five-implementation benchmark on #101's shared Board path.
//
//   node benchmark-97.mjs [--json] [--keep] [--evidence <fresh-path>]
//
// Runs BOTH workflows back-to-back on the exact same 5-implementation + 5-review + 1-integration
// (11-step + corrective remediation) workload with:
//   - real `openTaskStore` (`src/task-store.mjs`, `maxRunningTasks: 2`),
//   - real Pi Durable `Harness` (`@earendil-works/pi-durable`, `fauxProvider`),
//   - real git repositories & worktrees producing real verified commits,
//   - real `@vercel/board@0.75.0` over loopback HTTP (`server.mjs`),
//   - direct `src/authority.mjs` Ed25519 signed admission verification,
//   - real `src/plan-declaration.mjs` plan validation, compilation & deterministic outcome gates,
//   - real `cancel-finish-receipts.mjs` terminal outcome reconciliation,
//   - real local git integration of *exactly* the reviewed commits (1, 2, the corrected 3b, 4 and 5 - never the
//     rejected 3) by `git merge --no-ff` in a scratch worktree, with merged-tree and ancestry proof against the
//     review that approved each commit, in both arms,
//   - per-principal read-only `card-viewer.mjs` inspection in headless Chromium (no CLI),
//   - one matched delivery/replay scenario in both arms: the verified completion of the same step (`impl-1`) is delivered a
//     second time through that arm's own admission and receipt paths (and through its own consumer delivery: the legacy
//     arm's parent-outcome receipt, the plan arm's Board completion), counting the effects actually committed in git and in
//     the durable ledger before and after, so a duplicate is a query result rather than an assumption.
//
// How to read the numbers: every model turn comes from Pi Durable `fauxProvider` with a scripted responder, and this
// process is the only scheduler - it claims, admits, records, finishes, settles and reconciles the ledger directly, so a
// count here is a ledger query result and never a production scheduler's behaviour. The git objects are real (worktrees,
// commits, and merge commits), but nothing is pushed and no merge, deploy or approval authority is used or claimed. The
// reported wall clock deliberately includes two fixed costs: a ~30 s claim-lease expiry wait and the Chromium after-run.
// It therefore bounds this pilot's runtime and is NOT a speed comparison between the two workflows.
//
// Standalone opt-in pilot only: no `src/`, `web/`, or Helm chart runtime path imports it,
// shared Board dispatch remains disabled in production, and no legacy paths are deleted here.
import { execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { lstat, mkdtemp, open, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { performance } from 'node:perf_hooks'
import { setTimeout as sleep } from 'node:timers/promises'
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai'
import { Harness, configure, createRegistry, defineDocFamily, defineExtension, defineTool } from '@earendil-works/pi-durable'
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node'
import { workspaceChromium } from '../../fixtures/workspace-chromium.mjs'
import { createAdmission } from '../../src/authority.mjs'
import { normaliseInboxBody } from '../../src/inbox-body.mjs'
import {
  PLAN_ASSIGNMENT_SCHEMA_NAME,
  PLAN_ASSIGNMENT_SCHEMA_VERSION,
  compilePlanBatch,
  evaluateDependencies,
  evaluateOutcomeConditions,
  materializeReviewBinding,
} from '../../src/plan-declaration.mjs'
import { openTaskStore } from '../../src/task-store.mjs'
import { sealBlueprintSnapshot, verifyBlueprintSnapshot } from '../../src/work-blueprints.mjs'
import {
  BLUEPRINT_LABEL,
  assignmentBlockText,
  assignmentDefinition,
  blueprintLabel,
  resolveFixturePin,
} from './assignment-metadata.mjs'
import {
  ledgerOutcomeFromTask,
  openCancelFinishReceipts,
  publishedTextFor,
  reconcileOutcome,
} from './cancel-finish-receipts.mjs'
import { startCardViewer } from './card-viewer.mjs'
import { newTokens, startBoard } from './server.mjs'

const argv = process.argv.slice(2)
const args = new Set(argv)
const keep = args.has('--keep')
const asJson = args.has('--json')
const debug = process.env.BENCH_DEBUG === '1'
const dlog = (...msg) => { if (debug) console.error('[bench97]', ...msg) }
const evidenceFlag = argv.indexOf('--evidence')
const evidencePath = evidenceFlag === -1 ? undefined : argv[evidenceFlag + 1]
if (evidenceFlag !== -1 && (evidencePath === undefined || evidencePath.startsWith('--'))) {
  console.error('benchmark-97: --evidence requires a fresh output file path')
  process.exit(2)
}
if (evidencePath !== undefined) {
  let exists = false
  try {
    await lstat(evidencePath)
    exists = true
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  if (exists) {
    console.error(`benchmark-97: refusal evidence_path_exists: ${evidencePath}`)
    process.exit(2)
  }
}

const BOARD_ID = 'pilot-board:bench-97'
const CHANNEL = 'private/plan'
const REPOSITORY = 'lanquarden/manolo'
const ADA = 'pilot:user:ada'
const GRACE = 'pilot:user:grace'
const SCOPE_ADA = 'pilot:scope:ada'
const MAX_RUNNING = 2
const EVIDENCE_MODE = 0o444
const MAX_EVIDENCE_BYTES = 16 * 1024

const IDENTITIES = Object.freeze({
  agents: Object.freeze([ADA, GRACE]),
  actors: Object.freeze([
    'pilot:user:ada+impl',
    'pilot:user:ada+review',
    'pilot:user:ada+integrate',
    'pilot:user:grace+impl',
  ]),
})

const MARKERS = Object.freeze({
  prompt: 'PRIVATE-PROMPT-MARKER',
  tools: 'private_tool_marker',
  workspace: '/home/ada/.ssh/id_ed25519',
  credential: 'PRIVATE-CREDENTIAL-MARKER',
})

const CANDIDATE_CUSTOM_PATHS = Object.freeze([
  {
    path: 'Orchestrator Tasks as routine coordination (src/task-tools.mjs)',
    gate: 'docs/board-migration.md#candidates-for-deletion-and-their-gates',
    replacement: 'Declarative plans (#95) + deterministic outcome gates',
    deletedHere: false,
  },
  {
    path: 'Child-wait and parent wake (src/task-wait.mjs, task_child_waits, workflow_wake_seq)',
    gate: 'docs/board-migration.md#candidates-for-deletion-and-their-gates',
    replacement: 'Plan edges (#95) requiring zero supervisory wakes',
    deletedHere: false,
  },
  {
    path: 'Notice selection, stamping and repair (src/task-notices.mjs, task_notice_claims)',
    gate: 'docs/board-migration.md#candidates-for-deletion-and-their-gates',
    replacement: 'Board Inbox discovery plus submission-named receipts',
    deletedHere: false,
  },
  {
    path: 'Advisory Board projection (#89 outbox/triggers/drain)',
    gate: 'docs/board-migration.md#candidates-for-deletion-and-their-gates',
    replacement: 'Board-native coordination events or retained read-only view',
    deletedHere: false,
  },
  {
    path: 'Directed inter-agent Inbox edges (relayConfig.inbox, send_inbox)',
    gate: 'docs/board-migration.md#candidates-for-deletion-and-their-gates',
    replacement: 'Shared Board thread with grant-enforced audience boundaries',
    deletedHere: false,
  },
])

const BenchExecution = defineDocFamily({
  kind: 'manolo.bench97-execution',
  scope: 'session',
  version: 1,
  family: true,
  initial: () => ({}),
  checkpointWhen: () => true,
})

const results = []
const scratch = []
const resources = []
const browserCleanups = []

async function drainBrowserCleanups(cleanups) {
  for (const fn of cleanups.splice(0).reverse()) await fn()
}

function track(label, close, group = 'run') {
  const entry = { label, group, close, closed: false }
  resources.push(entry)
  return entry
}

async function closeTracked(group) {
  const failures = []
  for (const entry of [...resources].reverse()) {
    if (entry.closed || (group !== undefined && entry.group !== group)) continue
    try {
      await entry.close()
      entry.closed = true
    } catch (error) {
      failures.push(`${entry.label}: ${error?.name ?? 'Error'}: ${error?.message ?? ''}`)
    }
  }
  return failures
}

const alive = (group) => resources.filter((entry) => !entry.closed && (group === undefined || entry.group === group))

function check(scope, name, ok, detail) {
  results.push({ scope, name, ok: Boolean(ok), ...(detail === undefined ? {} : { detail: String(detail).slice(0, 600) }) })
}

async function scratchDir(name) {
  const dir = await mkdtemp(join(tmpdir(), `manolo-bench97-${name}-`))
  scratch.push(dir)
  return dir
}

async function until(predicate, label, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await predicate()
    if (value) return value
    await sleep(10)
  }
  throw new Error(`Timed out waiting for: ${label}`)
}

function deferred() {
  let resolve
  const promise = new Promise((r) => { resolve = r })
  return { promise, resolve }
}

function makeCatalog() {
  return {
    blueprints: {
      impl: {
        description: 'Implement a scoped slice with verified git handoff',
        instructions: `Implement the slice cleanly. ${MARKERS.prompt}`,
        tools: ['read', 'write', 'edit', 'bash', 'finish', MARKERS.tools],
        repository: { name: 'manolo', remote: REPOSITORY, base: 'main' },
        workspace: MARKERS.workspace,
        profile: 'standard',
      },
      review: {
        description: 'Review an immutable commit handoff',
        instructions: `Review the exact handed-off commit. ${MARKERS.prompt}`,
        tools: ['read', 'bash', 'finish'],
        repository: { name: 'manolo', remote: REPOSITORY, base: 'main' },
        profile: 'deep',
      },
      integrate: {
        description: 'Integrate all verified slices',
        instructions: `Integrate the verified slices locally, and never merge, push or deploy outside the workspace. ${MARKERS.prompt}`,
        tools: ['read', 'bash', 'finish'],
        profile: 'standard',
      },
    },
    profiles: {
      standard: { id: 'standard', description: 'Default Task profile', provider: 'manolo-pilot', model: 'pilot-model', thinkingLevel: 'medium' },
      deep: { id: 'deep', description: 'Review profile', provider: 'manolo-pilot', model: 'pilot-review', thinkingLevel: 'high' },
    },
  }
}

async function initGitRepo(dir, authorName = 'ada') {
  const git = (argvList, cwd = dir) => execFileSync('git', argvList, { cwd, encoding: 'utf8' }).trim()
  git(['init', '-b', 'main'])
  git(['config', 'user.name', authorName])
  git(['config', 'user.email', `${authorName}@example.invalid`])
  await writeFile(join(dir, 'README.md'), '# Pilot benchmark repo\n')
  git(['add', 'README.md'])
  git(['commit', '-q', '-m', 'initial commit'])
  const baseSha = git(['rev-parse', 'HEAD'])
  return { dir, baseSha, worktreesDir: join(dir, '.bench-worktrees') }
}

function createTaskWorktree(repo, stepKey) {
  const wtDir = join(repo.worktreesDir, stepKey)
  const branch = `bench/${stepKey}`
  execFileSync('git', ['worktree', 'add', '-q', '-b', branch, wtDir, repo.baseSha], { cwd: repo.dir, encoding: 'utf8' })
  return wtDir
}

const COMMIT_SHA = /^[0-9a-f]{40}$/
const APPROVED_VERDICTS = new Set(['go', 'go_with_nits'])
/**
 * The exact, closed order the approved slices are integrated in: 1, 2, the corrected 3b, then 4 and 5. It is a constant
 * rather than a sort, so a set that differs from it fails closed instead of quietly dropping or reordering a slice.
 */
const APPROVED_INTEGRATION_ORDER = Object.freeze(['impl-1', 'impl-2', 'impl-3b', 'impl-4', 'impl-5'])
const REVIEWED_SOURCE = (reviewKey) => `impl-${String(reviewKey).replace(/^rev-/, '')}`

function gitAt(dir, argvList) {
  return execFileSync('git', argvList, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function gitSucceeds(dir, argvList) {
  try {
    gitAt(dir, argvList)
    return true
  } catch {
    return false
  }
}

function blobAt(dir, rev, path) {
  try {
    return gitAt(dir, ['rev-parse', `${rev}:${path}`])
  } catch {
    return null
  }
}

/** Orders a reviewed set into the one closed integration order, refusing a set that is not exactly a subset of it. */
function inIntegrationOrder(entries) {
  const byKey = new Map(entries.map((entry) => [entry.key, entry]))
  const ordered = APPROVED_INTEGRATION_ORDER.filter((key) => byKey.has(key)).map((key) => byKey.get(key))
  const unknown = entries.filter((entry) => !APPROVED_INTEGRATION_ORDER.includes(entry.key)).map((entry) => entry.key)
  if (unknown.length > 0) {
    throw new Error(`refusing to integrate: ${unknown.join(',')} is not one of the approved slices`)
  }
  if (ordered.length !== entries.length) {
    throw new Error(`refusing to integrate: ${entries.length} approved handoffs collapsed to ${ordered.length} slices`)
  }
  return ordered
}

/**
 * The integration itself, in this pod's own scratch repository: `git merge --no-ff` each reviewed commit onto
 * `repo.baseSha` inside a throwaway worktree, then prove the merged tree and ancestry against the review that approved it.
 *
 * It merges exactly the commits it is handed and nothing else: no branch tip, no remote, no fetch, no push, no merge or
 * deploy authority. A missing handoff, a commit that is not exactly the reviewed one, or a commit that is not a direct
 * child of the base throws *before* anything is merged, so the caller fails closed instead of naming a placeholder.
 */
function integrateApprovedCommits({ repo, stepKey, approved, rejected }) {
  const approvedList = Array.isArray(approved) ? approved : []
  const rejectedList = Array.isArray(rejected) ? rejected : []
  if (approvedList.length === 0) throw new Error('integration refused: no approved commit was handed over')
  const seen = new Set()
  for (const entry of approvedList) {
    const key = String(entry?.key ?? '')
    if (!/^impl-[0-9]+[a-z]?$/.test(key)) throw new Error(`integration refused: ${key} is not an implementation slice`)
    if (seen.has(key)) throw new Error(`integration refused: ${key} was handed over twice`)
    seen.add(key)
    if (!COMMIT_SHA.test(String(entry?.commit ?? ''))) throw new Error(`integration refused: ${key} has no commit`)
    if (entry.reviewedCommit !== undefined && entry.reviewedCommit !== entry.commit) {
      throw new Error(`integration refused: ${key} hands over ${entry.commit}, not the reviewed commit ${entry.reviewedCommit}`)
    }
    if (!gitSucceeds(repo.dir, ['cat-file', '-e', `${entry.commit}^{commit}`])) {
      throw new Error(`integration refused: ${key} commit ${entry.commit} is not in this repository`)
    }
    let parent = null
    try {
      parent = gitAt(repo.dir, ['rev-parse', `${entry.commit}^`])
    } catch {
      parent = null
    }
    if (parent !== repo.baseSha) {
      throw new Error(`integration refused: ${key} commit ${entry.commit} is not based on ${repo.baseSha}`)
    }
  }
  const wtDir = createTaskWorktree(repo, stepKey)
  const integrated = []
  for (const entry of approvedList) {
    gitAt(wtDir, ['merge', '--no-ff', '--no-edit', '-m', `integrate ${entry.key} ${entry.commit}`, entry.commit])
    const head = gitAt(wtDir, ['rev-parse', 'HEAD'])
    if (!gitSucceeds(wtDir, ['merge-base', '--is-ancestor', entry.commit, head])) {
      throw new Error(`integration failed: ${entry.key} ${entry.commit} is not an ancestor of ${head}`)
    }
    const mergedBlob = blobAt(wtDir, head, `${entry.key}.txt`)
    const reviewedBlob = blobAt(wtDir, entry.commit, `${entry.key}.txt`)
    if (!mergedBlob || mergedBlob !== reviewedBlob) {
      throw new Error(`integration failed: the merged tree for ${entry.key} does not carry the reviewed blob`)
    }
    integrated.push({ key: entry.key, commit: entry.commit, ancestor: true, treeBlob: mergedBlob, treeVerified: true })
  }
  const commit = gitAt(wtDir, ['rev-parse', 'HEAD'])
  const tree = gitAt(wtDir, ['rev-parse', `${commit}^{tree}`])
  const rejectedEvidence = rejectedList.map((entry) => {
    if (!COMMIT_SHA.test(String(entry?.commit ?? ''))) throw new Error(`integration refused: rejected ${entry?.key} has no commit`)
    if (gitSucceeds(wtDir, ['merge-base', '--is-ancestor', entry.commit, commit])) {
      throw new Error(`integration failed: the rejected ${entry.key} ${entry.commit} is reachable from ${commit}`)
    }
    if (blobAt(wtDir, commit, `${entry.key}.txt`) !== null) {
      throw new Error(`integration failed: the rejected ${entry.key} content is in the integrated tree`)
    }
    return { key: entry.key, commit: entry.commit, ancestor: false, present: false }
  })
  return {
    scope: 'local-git-integration',
    repository: REPOSITORY,
    base: repo.baseSha,
    commit,
    tree,
    merge: 'merge --no-ff, one merge commit per reviewed commit',
    integrated,
    rejected: rejectedEvidence,
    remoteOperations: 0,
    pushed: false,
    authority: { merge: false, deploy: false },
  }
}

/**
 * Re-reads an integration commit straight out of the scratch repository, so a check proves the claim instead of restating
 * the tool's own JSON: every reviewed commit must be an ancestor of the integration commit, its file in the merged tree
 * must be exactly the reviewed blob, and no rejected commit (or its content) may be reachable from it.
 */
function auditIntegratedTree({ repo, evidence, approved, rejected }) {
  const problems = []
  const commit = String(evidence?.commit ?? '')
  if (!COMMIT_SHA.test(commit)) return { ok: false, problems: ['no_verified_integration_commit'], verified: [], commit }
  if (evidence.base !== repo.baseSha) problems.push(`base_mismatch:${evidence.base}`)
  if (commit === repo.baseSha) problems.push('integration_commit_is_base')
  if (!gitSucceeds(repo.dir, ['cat-file', '-e', `${commit}^{commit}`])) problems.push('integration_commit_missing')
  const verified = []
  for (const [key, reviewedCommit] of approved) {
    const ancestor = gitSucceeds(repo.dir, ['merge-base', '--is-ancestor', reviewedCommit, commit])
    const mergedBlob = blobAt(repo.dir, commit, `${key}.txt`)
    const reviewedBlob = blobAt(repo.dir, reviewedCommit, `${key}.txt`)
    if (!ancestor) problems.push(`reviewed_commit_not_ancestor:${key}`)
    if (!mergedBlob || mergedBlob !== reviewedBlob) problems.push(`merged_tree_mismatch:${key}`)
    const claimed = (evidence.integrated ?? []).find((one) => one?.key === key)
    if (claimed?.commit !== reviewedCommit) problems.push(`evidence_commit_mismatch:${key}`)
    verified.push({ key, commit: reviewedCommit, ancestor, tree: Boolean(mergedBlob) && mergedBlob === reviewedBlob })
  }
  const order = (evidence.integrated ?? []).map((one) => one?.key)
  if (JSON.stringify(order) !== JSON.stringify(APPROVED_INTEGRATION_ORDER)) {
    problems.push(`integrated_order:${order.join(',')}`)
  }
  for (const [key, rejectedCommit] of rejected) {
    if (gitSucceeds(repo.dir, ['merge-base', '--is-ancestor', rejectedCommit, commit])) {
      problems.push(`rejected_commit_merged:${key}`)
    }
    if (blobAt(repo.dir, commit, `${key}.txt`) !== null) problems.push(`rejected_content_merged:${key}`)
  }
  return { ok: problems.length === 0, problems, verified, commit }
}

/**
 * The exact commit and base a step's terminal outcome binds, or a throw. It never falls back to the base commit: an
 * outcome that names a commit it did not produce would tell the Board an effect happened that never did.
 */
function outcomeBindingFor({ stepKey, evidence, reviewed }) {
  if (evidence?.commit && evidence?.base) {
    return { commitSha: evidence.commit, baseSha: evidence.base, externalEffectCommitted: true }
  }
  // A review binds the commit it reviewed; any other step binds nothing but its own handoff, and never the base commit.
  const subject = stepKey.startsWith('rev-') ? REVIEWED_SOURCE(stepKey) : stepKey
  const handoff = reviewed.get(subject)
  if (!handoff?.commit || !handoff?.base) {
    throw new Error(`refusing to record ${stepKey}: no verified handoff exists for ${subject}`)
  }
  return { commitSha: handoff.commit, baseSha: handoff.base, externalEffectCommitted: false }
}

/**
 * Measured from a pod's own Task ledger, never assumed: a persistent orchestrator execution is an execution that is
 * registered as the parent of another Task, or that ran the `orchestrator` Blueprint. Counted per pod and summed by the
 * caller, so a declarative arm's claim is a query result rather than a literal in this file.
 */
function measurePersistentOrchestratorExecutions(tasksDb) {
  const blueprintExecutions = Number(tasksDb.prepare(
    "SELECT COUNT(DISTINCT execution_id) AS n FROM task_ledger WHERE blueprint_id = 'orchestrator' AND execution_id IS NOT NULL",
  ).get()?.n ?? 0)
  const parentExecutions = Number(tasksDb.prepare(`SELECT COUNT(DISTINCT parent.execution_id) AS n FROM task_ledger parent
    WHERE parent.execution_id IS NOT NULL
      AND EXISTS (SELECT 1 FROM task_ledger child WHERE child.parent_session_id = parent.task_session_id)`).get()?.n ?? 0)
  const parentReceipts = Number(tasksDb.prepare('SELECT COUNT(*) AS n FROM task_parent_receipts').get()?.n ?? 0)
  return {
    executions: Math.max(blueprintExecutions, parentExecutions),
    blueprintExecutions,
    parentExecutions,
    parentReceipts,
  }
}

// -------------------------------------------------------------------------------------------------
// Matched delivery replay: one verified completion delivered twice, in each arm, by the arm's own receipt paths
// -------------------------------------------------------------------------------------------------

/**
 * The effects one workload step actually committed, read back from git and the pod's own ledger instead of restated from
 * the call that made them: the step's branch history, its terminal row, its outcome event, its finish and settle
 * receipts, and - in a ledger with a parent Task - the parent-outcome receipt its completion earned. Two of these reads,
 * before and after a replay, are what separate a duplicate from a deduplicated delivery.
 */
function committedEffectCounts({ pod, repo, step, taskId }) {
  const count = (sql, ...params) => Number(pod.tasksDb.prepare(sql).get(...params)?.n ?? 0)
  let gitCommits = 0
  let gitTip = null
  try {
    gitCommits = Number(gitAt(repo.dir, ['rev-list', '--count', `${repo.baseSha}..bench/${step}`]))
    gitTip = gitAt(repo.dir, ['rev-parse', `bench/${step}`])
  } catch {
    gitCommits = 0
    gitTip = null
  }
  return {
    gitCommits,
    gitTip,
    ledgerRows: count('SELECT COUNT(*) AS n FROM task_ledger WHERE id = ?', taskId),
    outcomeEvents: count("SELECT COUNT(*) AS n FROM task_events WHERE task_id = ? AND kind = 'outcome'", taskId),
    finishReceipts: count("SELECT COUNT(*) AS n FROM task_operations WHERE task_id = ? AND kind = 'finish'", taskId),
    settleReceipts: count("SELECT COUNT(*) AS n FROM task_operations WHERE task_id = ? AND kind = 'settle'", taskId),
    parentReceipts: count('SELECT COUNT(*) AS n FROM task_parent_receipts WHERE child_task_id = ?', taskId),
  }
}

const numericEffectKeys = (counts) => Object.keys(counts).filter((key) => typeof counts[key] === 'number')

/** Small, stable rendering of what a replay call answered, so a refusal is evidence rather than a missing row. */
function summariseReplayAnswer(answer) {
  if (answer === true || answer === false) return answer
  if (answer === undefined) return 'undefined'
  if (answer === null || typeof answer !== 'object') return String(answer)
  const fields = ['accepted', 'replay', 'status', 'state', 'kind', 'reason', 'submissionId', 'verdict']
  const out = {}
  for (const field of fields) {
    if (answer[field] === undefined || answer[field] === null) continue
    out[field] = typeof answer[field] === 'string' ? answer[field].slice(0, 40) : answer[field]
  }
  return out
}

/**
 * The same completion delivered twice through the arm's own admission and receipt paths, with no tool and no model turn:
 * the exact submission that produced the step is re-presented to the admission fence, the accepted finish is replayed
 * under its own operation key and under a fresh one (the lost-acknowledgement retry), and the settle is replayed the same
 * two ways. Both arms call this identical sequence against their own `openTaskStore`, and the effect counters are read
 * before and after, so `duplicateEffects` is a query result: a delivery that repeats is answered by its receipt.
 */
function replayOneCompletion({ pod, repo, step, delivery, now }) {
  const read = () => committedEffectCounts({ pod, repo, step, taskId: delivery.taskId })
  const before = read()
  const answers = []
  const attempt = (label, fn) => {
    try {
      answers.push({ label, answered: true, result: summariseReplayAnswer(fn()) })
    } catch (error) {
      answers.push({ label, answered: false, refusal: String(error?.message ?? error).slice(0, 120), statusCode: error?.statusCode ?? null })
    }
  }
  const { finishRequest, settleRequest } = delivery
  const base = {
    taskId: delivery.taskId,
    executionId: delivery.executionId,
    submissionId: delivery.submissionId,
  }
  attempt('recordAdmission:sameSubmission', () => pod.localStore.recordAdmission({ ...base, now }))
  attempt('acceptFinish:originalKey', () => pod.localStore.acceptFinish({
    ...finishRequest, now,
  }))
  attempt('acceptFinish:freshKey', () => pod.localStore.acceptFinish({
    ...finishRequest, key: `${finishRequest.key}:lost-ack`, now,
  }))
  attempt('settle:originalKey', () => pod.localStore.settle({
    ...settleRequest, now,
  }))
  attempt('settle:freshKey', () => pod.localStore.settle({
    ...settleRequest, key: `${settleRequest.key}:lost-ack`, now,
  }))
  const after = read()
  const increased = numericEffectKeys(before).filter((key) => after[key] > before[key])
  const decreased = numericEffectKeys(before).filter((key) => after[key] < before[key])
  return {
    step,
    delivery: { taskId: delivery.taskId, executionId: delivery.executionId, submissionId: delivery.submissionId },
    attempts: answers.length,
    before,
    after,
    answers,
    gitTipChanged: before.gitTip !== after.gitTip,
    duplicateEffects: increased.length + (before.gitTip !== after.gitTip ? 1 : 0),
    lostEffects: decreased.length,
    increased,
    decreased,
  }
}

function extractToolJson(entries, toolName) {
  for (const entry of entries ?? []) {
    for (const msg of entry.model ?? []) {
      if (msg?.role === 'toolResult' && msg?.toolName === toolName) {
        const text = msg.content?.find((c) => c?.type === 'text')?.text
        if (text) {
          try { return JSON.parse(text) } catch { /* ignore */ }
        }
      }
    }
  }
  return null
}

/** Direct `src/authority.mjs` Ed25519 signed admission check before any Pi execution in Part B. */
function verifySignedAdmission({ verifier, token, turn, expectedOwner, expectedAgent, input }) {
  if (!verifier || typeof verifier.verify !== 'function') {
    throw Object.assign(new Error('Admission verifier required'), { statusCode: 403, reason: 'verifier_missing' })
  }
  const verified = verifier.verify({ token, turn, agent: expectedAgent, input })
  if (verified.owner !== expectedOwner) {
    throw Object.assign(new Error('Admission refused'), { statusCode: 403, reason: 'owner_mismatch' })
  }
  return { ok: true, owner: verified.owner, kid: verified.kid, exp: verified.exp }
}

async function launchBoard({ dir, tokens, group = 'run' }) {
  let running
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      running = await startBoard({ dir, tokens })
      break
    } catch (error) {
      if (error?.code !== 'EADDRINUSE' || attempt === 4) throw error
      await sleep(15)
    }
  }
  track(`board ${running.url}`, () => running.close(), group)
  return running
}

function connectBoard(getRunning) {
  const counter = { posts: 0, claims: 0, completes: 0, batchPosts: 0, reads: 0 }
  const call = async (who, method, path, body, headers = {}) => {
    const running = getRunning()
    if (method === 'GET') counter.reads += 1
    if (method === 'POST') {
      counter.posts += 1
      if (path === '/tasks/batch') counter.batchPosts += 1
      if (String(path).includes('/claim')) counter.claims += 1
      if (String(path).includes('/complete')) counter.completes += 1
    }
    const response = await fetch(`${running.url}${path}`, {
      method,
      headers: { authorization: `Bearer ${running.tokens[who]}`, 'content-type': 'application/json', ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const text = await response.text()
    let json
    try { json = JSON.parse(text) } catch { json = { text } }
    return { status: response.status, json }
  }
  return {
    counter,
    call,
    async readTask(taskId, who = 'ada') {
      const answer = await call(who, 'GET', `/messages/${taskId}`)
      const message = answer.json?.message
      if (!message?.task) return undefined
      return { id: message.id, ...message.task, labels: message.labels, blocks: message.blocks }
    },
    async readEvents(who = 'ada', channel = CHANNEL) {
      const answer = await call(who, 'GET', `/events?channel=${encodeURIComponent(channel)}&after=0`)
      return answer.json?.events ?? []
    },
    async listAll(who = 'ada', channel = CHANNEL) {
      const answer = await call(who, 'GET', `/tasks?channel=${encodeURIComponent(channel)}&state=all&limit=500`)
      return answer.json?.tasks ?? []
    },
  }
}

async function setupChannel(call) {
  const g1 = await call('ada', 'POST', '/grants', { principals: [{ kind: 'user', userId: 'ada' }], can: { [`${CHANNEL}/`]: 'all' } })
  const g2 = await call('ada', 'POST', '/grants', { principals: [{ kind: 'user', userId: 'grace' }], can: { [`${CHANNEL}/`]: ['read', 'post', 'label'] } })
  const g3 = await call('ada', 'POST', '/grants', { principals: [{ kind: 'everyone' }], can: { [`${CHANNEL}/`]: [] } })
  const ch = await call('ada', 'POST', '/channels', { path: CHANNEL })
  const sc = await call('ada', 'POST', '/schemas', {
    name: PLAN_ASSIGNMENT_SCHEMA_NAME,
    version: PLAN_ASSIGNMENT_SCHEMA_VERSION,
    description: 'The #98 assignment metadata block pinned for a Task.',
    schema: assignmentDefinition(),
  })
  if (g1.status !== 200 || g2.status !== 200 || g3.status !== 200 || ch.status !== 201 || ![200, 201].includes(sc.status)) {
    throw new Error(`setupChannel failed: ${g1.status}/${g2.status}/${g3.status}/${ch.status}/${sc.status}`)
  }
}

/**
 * Opens an isolated pod with `openTaskStore` (`maxRunningTasks`), Pi Durable `Harness` (`fauxProvider`),
 * worktree-isolated `git_commit` tool, `live_hold` tool, and separate model call counters for
 * orchestrator vs worker vs interactive conversations.
 */
async function openBenchPod(dir, {
  ownerName = 'ada',
  maxRunningTasks = MAX_RUNNING,
  repo = null,
  group = 'run',
  onStepEntered = null,
  onHoldEntered = null,
  holdGate = null,
} = {}) {
  const tasksPath = join(dir, 'tasks.sqlite')
  const piPath = join(dir, 'pi.sqlite')
  const outcomesPath = join(dir, 'outcomes.sqlite')

  const counters = {
    orchestratorModelCalls: 0,
    workerModelCalls: 0,
    interactiveModelCalls: 0,
    maxSlotsHeld: 0,
    maxActiveWorkers: 0,
  }
  const stepGates = new Map()
  const enteredSteps = new Set()

  const faux = fauxProvider({
    provider: 'manolo-pilot',
    models: [
      { id: 'pilot-model', name: 'pilot-model', reasoning: false, input: ['text'] },
      { id: 'pilot-review', name: 'pilot-review', reasoning: false, input: ['text'] },
      { id: 'pilot-orch', name: 'pilot-orch', reasoning: false, input: ['text'] },
      { id: 'pilot-chat', name: 'pilot-chat', reasoning: false, input: ['text'] },
    ],
  })
  const provider = { ...faux.provider }
  const respond = async ({ messages }) => {
    const lastUserIdx = messages.findLastIndex((m) => m.role === 'user')
    const last = lastUserIdx === -1 ? undefined : messages[lastUserIdx]
    const text = typeof last?.content === 'string'
      ? last.content
      : (last?.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('\n')
    const hasToolResult = messages.slice(lastUserIdx + 1).some((m) => m.role === 'toolResult')

    if (!hasToolResult && text.includes('HOLD_LIVE')) {
      return fauxAssistantMessage(fauxToolCall('live_hold', {}), { stopReason: 'toolUse' })
    }
    const gitMatch = /GIT_COMMIT:([a-z0-9_-]+)/.exec(text)
    if (!hasToolResult && gitMatch) {
      const stepKey = gitMatch[1]
      return fauxAssistantMessage(
        fauxToolCall('git_commit', {
          stepKey,
          file: `${stepKey}.txt`,
          content: `verified commit for ${stepKey} by ${ownerName}\n`,
        }),
        { stopReason: 'toolUse' },
      )
    }
    const integrateMatch = /GIT_INTEGRATE:([a-z0-9_-]+)/.exec(text)
    if (!hasToolResult && integrateMatch) {
      return fauxAssistantMessage(
        fauxToolCall('git_integrate', { stepKey: integrateMatch[1] }),
        { stopReason: 'toolUse' },
      )
    }
    const orchMatch = /ORCH_ACTION:([^\n]+)/.exec(text)
    if (!hasToolResult && orchMatch) {
      return fauxAssistantMessage(
        fauxToolCall('orchestrator_step', { action: orchMatch[1] }),
        { stopReason: 'toolUse' },
      )
    }
    return fauxAssistantMessage(`Completed by ${ownerName}: ${text.slice(0, 60)}`)
  }
  for (const method of ['stream', 'streamSimple']) {
    provider[method] = (model, ...rest) => {
      const modelId = model?.id ?? ''
      if (modelId === 'pilot-orch') counters.orchestratorModelCalls += 1
      else if (modelId === 'pilot-chat') counters.interactiveModelCalls += 1
      else counters.workerModelCalls += 1
      faux.appendResponses([respond])
      return faux.provider[method](model, ...rest)
    }
  }

  const models = createModels()
  models.setProvider(provider)

  // Handler wired by Part A for the Orchestrator's tool execution inside Pi Durable.
  let orchestratorToolHandler = null
  // Handler wired by either arm: it answers with the exact reviewed commits to integrate, or throws (fail closed).
  let integrationHandler = null

  const registry = createRegistry()
  const extension = defineExtension({
    name: `bench97-tools-${ownerName}-${Math.random().toString(36).slice(2, 8)}`,
    tools: [
      defineTool({
        name: 'git_commit',
        callers: ['model'],
        replay: 'unsafe',
        description: 'Commit a verified file change in an isolated task worktree',
        parameters: {
          type: 'object',
          properties: {
            stepKey: { type: 'string' },
            file: { type: 'string' },
            content: { type: 'string' },
          },
          required: ['stepKey', 'file', 'content'],
          additionalProperties: false,
        },
        execute: async ({ stepKey, file, content }) => {
          if (!repo) throw new Error('git repo not configured')
          enteredSteps.add(stepKey)
          onStepEntered?.(stepKey)
          const gate = stepGates.get(stepKey)
          if (gate) await gate.promise
          const wtDir = createTaskWorktree(repo, stepKey)
          await writeFile(join(wtDir, file), content)
          execFileSync('git', ['add', file], { cwd: wtDir, encoding: 'utf8' })
          execFileSync('git', ['commit', '-q', '-m', `verified change for ${stepKey}`], { cwd: wtDir, encoding: 'utf8' })
          const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: wtDir, encoding: 'utf8' }).trim()
          return { output: [{ type: 'text', text: JSON.stringify({ repository: REPOSITORY, base: repo.baseSha, commit }) }] }
        },
      }),
      defineTool({
        name: 'live_hold',
        callers: ['model'],
        replay: 'unsafe',
        description: 'Hold Pi submission live until released or aborted',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        execute: async (_args, _api, toolCtx) => {
          onHoldEntered?.()
          if (!holdGate) return { output: [{ type: 'text', text: 'released' }] }
          return await new Promise((resolve) => {
            if (toolCtx?.abortSignal?.aborted) {
              resolve({ output: [{ type: 'text', text: 'aborted' }], isError: true })
              return
            }
            const onAbort = () => resolve({ output: [{ type: 'text', text: 'aborted' }], isError: true })
            toolCtx?.abortSignal?.addEventListener('abort', onAbort, { once: true })
            holdGate.promise.then(() => {
              toolCtx?.abortSignal?.removeEventListener('abort', onAbort)
              resolve({ output: [{ type: 'text', text: 'released' }] })
            })
          })
        },
      }),
      defineTool({
        name: 'git_integrate',
        callers: ['model'],
        replay: 'unsafe',
        description: 'Merge exactly the reviewed commits in an isolated worktree and prove the merged tree',
        parameters: {
          type: 'object',
          properties: { stepKey: { type: 'string' } },
          required: ['stepKey'],
          additionalProperties: false,
        },
        execute: async ({ stepKey }) => {
          if (!repo) throw new Error('git repo not configured')
          if (!integrationHandler) {
            throw new Error('no reviewed handoffs are registered: refusing to integrate without a review')
          }
          enteredSteps.add(stepKey)
          onStepEntered?.(stepKey)
          const gate = stepGates.get(stepKey)
          if (gate) await gate.promise
          const { approved, rejected } = await integrationHandler(stepKey)
          const evidence = integrateApprovedCommits({ repo, stepKey, approved, rejected })
          return { output: [{ type: 'text', text: JSON.stringify(evidence) }] }
        },
      }),
      defineTool({
        name: 'orchestrator_step',
        callers: ['model'],
        replay: 'unsafe',
        description: 'Execute a legacy Orchestrator coordination turn against the Task ledger',
        parameters: {
          type: 'object',
          properties: { action: { type: 'string' } },
          required: ['action'],
          additionalProperties: false,
        },
        execute: async ({ action }) => {
          if (!orchestratorToolHandler) throw new Error('orchestratorToolHandler not registered')
          const out = await orchestratorToolHandler(action)
          return { output: [{ type: 'text', text: JSON.stringify(out) }] }
        },
      }),
    ],
  })
  registry.install(extension)

  const tasksDb = new DatabaseSync(tasksPath)
  let localStore
  localStore = openTaskStore(tasksDb, {
    maxRunningTasks,
    pendingEvent: ({ taskId, executionId }) => localStore.parentEvents.pending({ taskId, scope: SCOPE_ADA, executionId }),
  })
  const harness = await Harness.open(await openNodeSqliteStorage(piPath), { models, registry }, context)
  harness.resume()
  const outcomes = openCancelFinishReceipts(outcomesPath)

  const pod = {
    ownerName,
    scope: SCOPE_ADA,
    dir,
    tasksDb,
    localStore,
    harness,
    outcomes,
    extension,
    counters,
    stepGates,
    enteredSteps,
    closed: false,
    setOrchestratorHandler(fn) {
      orchestratorToolHandler = fn
    },
    setIntegrationHandler(fn) {
      integrationHandler = fn
    },
    sampleConcurrency() {
      const slotsHeld = Number(tasksDb.prepare('SELECT COUNT(*) AS cnt FROM task_ledger WHERE slot_held = 1').get()?.cnt ?? 0)
      const activeWorkers = Number(tasksDb.prepare(`SELECT COUNT(*) AS cnt FROM task_ledger
        WHERE status = 'running' AND title <> 'legacy-orchestrator'`).get()?.cnt ?? 0)
      if (slotsHeld > counters.maxSlotsHeld) counters.maxSlotsHeld = slotsHeld
      if (activeWorkers > counters.maxActiveWorkers) counters.maxActiveWorkers = activeWorkers
      return { slotsHeld, activeWorkers }
    },
    async close() {
      if (this.closed) return
      this.closed = true
      this.outcomes?.close()
      await this.harness?.close(context).catch(() => {})
      try { this.tasksDb?.close() } catch { /* already closed */ }
    },
  }
  track(`pod:${ownerName}:${dir}`, () => pod.close(), group)
  return pod
}

async function ensureTaskConversation(pod, taskId, executionId, modelId = 'pilot-model') {
  const existing = await pod.harness.snapshot(BenchExecution, taskId, context)
  if (existing?.executionId === executionId && existing.conversationId !== undefined) {
    return existing.conversationId
  }
  return await pod.harness.commit(async (tx) => {
    const { id } = await tx.createConversation({ ownership: { kind: 'ownerless' } })
    await configure(tx, id, {
      model: { provider: 'manolo-pilot', modelId },
      instructions: `Execute ${pod.ownerName}'s step safely.`,
      extensions: { add: [pod.extension] },
      tools: pod.extension.tools,
      modelTools: pod.extension.tools,
    })
    Object.assign(await tx.doc(BenchExecution, taskId, null), {
      taskId,
      executionId,
      conversationId: id,
    })
    return id
  }, context)
}

function makeTrustedPlanOptions(catalog, overrides = {}) {
  return {
    catalog,
    identities: IDENTITIES,
    access: { authorized: true, principal: ADA, board: BOARD_ID, canPost: true, canLabel: true },
    consent: { granted: true, grantedBy: ADA, board: BOARD_ID },
    agent: ADA,
    owner: ADA,
    originTurnId: 'bench-97-assignment',
    embedAssignmentBlock: true,
    channel: CHANNEL,
    ...overrides,
  }
}

function build97Plan(catalog) {
  const tasks = []
  for (let i = 1; i <= 5; i += 1) {
    tasks.push({
      key: `impl-${i}`,
      blueprint: 'impl',
      assignment: `Implement module slice ${i} for #97 benchmark`,
      for: 'pilot:user:ada+impl',
    })
  }
  for (let i = 1; i <= 5; i += 1) {
    tasks.push({
      key: `rev-${i}`,
      blueprint: 'review',
      assignment: `Review module slice ${i} commit handoff`,
      for: 'pilot:user:ada+review',
      needs: [`impl-${i}`],
      inputs: { reviewOf: `impl-${i}.handoff` },
    })
  }
  tasks.push({
    key: 'integrate',
    blueprint: 'integrate',
    assignment: 'Integrate verified slices 1..5',
    for: 'pilot:user:ada+integrate',
    needs: ['rev-1', 'rev-2', 'rev-3', 'rev-4', 'rev-5'],
    requires: {
      'rev-1.verdict': ['go', 'go_with_nits'],
      'rev-2.verdict': ['go', 'go_with_nits'],
      'rev-3.verdict': ['go', 'go_with_nits'],
      'rev-4.verdict': ['go', 'go_with_nits'],
      'rev-5.verdict': ['go', 'go_with_nits'],
    },
  })
  return {
    board: BOARD_ID,
    channel: CHANNEL,
    idempotencyKey: 'bench-97-101-path-v1',
    tasks,
  }
}

// -------------------------------------------------------------------------------------------------
// Part A: Baseline ("Before" — Legacy Orchestrator Task Workflow)
// -------------------------------------------------------------------------------------------------
async function runLegacyBaseline(catalog) {
  const scope = 'A-before-orchestrator'
  const group = 'legacy'
  const dir = await scratchDir('before-pod')
  const repoDir = await scratchDir('before-repo')
  const repo = await initGitRepo(repoDir, 'ada')
  const pod = await openBenchPod(dir, { ownerName: 'ada', maxRunningTasks: MAX_RUNNING, repo, group })

  const orchSnapshot = sealBlueprintSnapshot({
    id: 'orchestrator',
    role: 'task',
    description: 'Persistent parent Orchestrator Task',
    instructions: 'Delegate implementations, reviews, corrective work, and integration.',
    tools: ['create_task', 'wait_for_children', 'finish'],
    files: [],
    orchestrator: true,
    profile: { id: 'standard', description: 'Default Orchestrator profile', provider: 'manolo-pilot', model: 'pilot-orch', thinkingLevel: 'medium' },
  })
  verifyBlueprintSnapshot(orchSnapshot)

  const workerSnapshot = (id) => {
    const recipe = catalog.blueprints[id]
    const snap = sealBlueprintSnapshot({
      id,
      role: 'task',
      description: recipe.description,
      instructions: recipe.instructions,
      tools: recipe.tools.filter((t) => /^[a-z][a-z0-9_]{0,63}$/.test(t)),
      ...(recipe.repository ? { repository: recipe.repository } : {}),
      files: [],
      profile: catalog.profiles[recipe.profile],
    })
    verifyBlueprintSnapshot(snap)
    return snap
  }
  const snapshots = {
    impl: workerSnapshot('impl'),
    review: workerSnapshot('review'),
    integrate: workerSnapshot('integrate'),
  }

  let handoffLatencyMs = null
  let legacyInteractiveServed = false
  let legacyInteractiveMs = null
  let legacySecondClaimRefused = false
  let legacyCapacityReason = null
  let legacySlotsAtProbe = null
  let legacyBusyGate = null
  const completedSteps = new Map()
  const reviewVerdicts = new Map()
  // One workload step's exact delivery identity, kept so the matched replay can re-present the submission that produced it
  // instead of inventing one: the Task, its execution, the Pi submission, and the operation keys its finish and settle used.
  const stepDeliveries = new Map()
  const activeStepNames = new Set()
  let nextSeq = 0
  let stepCounter = 0
  // The legacy arm's own consumer delivery: the parent-outcome receipt (`task_parent_receipts`) an Orchestrator wake
  // consumes. It is re-presented once per wake, so `received twice -> still one receipt` is measured here and never
  // inferred from the Board, which this arm does not use.
  const parentReceiptsForSeq = (seq) => Number(pod.tasksDb.prepare('SELECT COUNT(*) AS n FROM task_parent_receipts WHERE seq = ?').get(Number(seq))?.n ?? 0)
  let wakeDeliveries = 0
  let wakeAnsweredByReceipt = 0
  let wakeDuplicateReceipts = 0
  let wakeOwedAgain = 0

  // Deterministic queue of supervisory actions the persistent parent Orchestrator drives across wakes.
  const pendingDelegations = [
    { type: 'impl', key: 'impl-1' },
    { type: 'impl', key: 'impl-2' },
    { type: 'impl', key: 'impl-3' },
    { type: 'impl', key: 'impl-4' },
    { type: 'impl', key: 'impl-5' },
  ]
  const startedKeys = new Set()
  let orchFinished = false

  const startMs = performance.now()
  let now = Date.now()
  const orchCreated = pod.localStore.create({
    owner: ADA,
    agent: ADA,
    scope: pod.scope,
    originTurnId: 'before-assignment',
    title: 'legacy-orchestrator',
    input: 'Coordinate 5 implementations, 5 reviews (with corrective loop), and integration.',
    blueprint: { id: 'orchestrator', revision: orchSnapshot.revision },
    blueprintSnapshot: orchSnapshot,
    finishRequired: true,
    key: 'legacy-orch-root',
    now: now++,
  })
  const orchClaimed = pod.localStore.claim(now++)
  if (!orchClaimed || orchClaimed.id !== orchCreated.id) throw new Error('failed to claim legacy orchestrator')
  const orchExecutionId = orchClaimed.execution_id

  pod.localStore.beginAdmission({ taskId: orchCreated.id, executionId: orchExecutionId, profileId: 'standard', now: now++ })
  const orchConvId = await ensureTaskConversation(pod, orchCreated.id, orchExecutionId, 'pilot-orch')
  pod.localStore.bindTaskSession({ taskId: orchCreated.id, executionId: orchExecutionId, sessionId: String(orchConvId), now: now++ })
  const orchConv = await pod.harness.conversation(orchConvId, context)

  let currentOrchSubId = null
  let wakeCount = 0

  pod.setOrchestratorHandler(async (action) => {
    const parentExec = { taskId: orchCreated.id, executionId: orchExecutionId, submissionId: currentOrchSubId }

    // Enqueue newly unlocked reviews/remediation/integration based on completed child outcomes.
    for (let i = 1; i <= 5; i += 1) {
      if (completedSteps.has(`impl-${i}`) && !startedKeys.has(`rev-${i}`) && !pendingDelegations.some((d) => d.key === `rev-${i}`)) {
        pendingDelegations.push({ type: 'review', key: `rev-${i}`, sourceKey: `impl-${i}`, verdict: i === 3 ? 'no_go' : (i === 2 ? 'go_with_nits' : 'go') })
      }
    }
    if (reviewVerdicts.get('rev-3') === 'no_go' && !startedKeys.has('impl-3b') && !pendingDelegations.some((d) => d.key === 'impl-3b')) {
      pendingDelegations.push({ type: 'impl', key: 'impl-3b' })
    }
    if (completedSteps.has('impl-3b') && !startedKeys.has('rev-3b') && !pendingDelegations.some((d) => d.key === 'rev-3b')) {
      pendingDelegations.push({ type: 'review', key: 'rev-3b', sourceKey: 'impl-3b', verdict: 'go' })
    }
    const allReviewsGo = ['rev-1', 'rev-2', 'rev-3b', 'rev-4', 'rev-5']
      .every((k) => ['go', 'go_with_nits'].includes(reviewVerdicts.get(k)))
    if (allReviewsGo && !startedKeys.has('integrate') && !pendingDelegations.some((d) => d.key === 'integrate')) {
      pendingDelegations.push({ type: 'integrate', key: 'integrate' })
    }

    const activeChildCount = () => pod.localStore.children(pod.scope, String(orchConvId))
      .filter((c) => c.status === 'queued' || c.status === 'running').length

    const spawned = []
    while (pendingDelegations.length > 0 && activeChildCount() < pod.localStore.maxActiveChildren) {
      const next = pendingDelegations.shift()
      startedKeys.add(next.key)
      let childInput = `Delegate ${next.key}`
      let reviewSpec
      if (next.type === 'impl') {
        childInput = `GIT_COMMIT:${next.key}`
      } else if (next.type === 'review') {
        const handoff = completedSteps.get(next.sourceKey)
        if (!handoff?.commit || !handoff?.base) {
          throw new Error(`refusing to delegate ${next.key}: ${next.sourceKey} handed off no verified commit`)
        }
        childInput = `Review ${next.sourceKey} at ${handoff.commit}`
        reviewSpec = {
          sourceTaskId: handoff.taskId,
          commit: handoff.commit,
          baseSha: handoff.base,
          handoff: REPOSITORY,
        }
      } else {
        childInput = 'GIT_INTEGRATE:integrate'
      }
      const created = pod.localStore.create({
        owner: ADA,
        agent: ADA,
        scope: pod.scope,
        originTurnId: 'before-assignment',
        title: next.key,
        input: childInput,
        blueprint: { id: next.type, revision: snapshots[next.type].revision },
        blueprintSnapshot: snapshots[next.type],
        ...(reviewSpec ? { review: reviewSpec } : {}),
        finishRequired: true,
        key: `legacy-child:${next.key}`,
        now: ++now,
        parentSessionId: String(orchConvId),
        parentExecution: parentExec,
      })
      activeStepNames.add(next.key)
      spawned.push({ key: next.key, id: created.id, verdict: next.verdict })
    }

    const unfinished = pod.localStore.children(pod.scope, String(orchConvId))
      .filter((c) => c.status === 'queued' || c.status === 'running').length

    if (unfinished > 0) {
      pod.localStore.waits.armChildWait({
        taskId: orchCreated.id,
        executionId: orchExecutionId,
        submissionId: currentOrchSubId,
        key: `wait-${++nextSeq}`,
        now: ++now,
      })
      return { action, status: 'waiting_children', spawned }
    }

    if (completedSteps.has('integrate')) {
      pod.localStore.acceptFinish({
        taskId: orchCreated.id,
        executionId: orchExecutionId,
        submissionId: currentOrchSubId,
        summary: 'Legacy orchestrator completed all 13 steps.',
        key: 'legacy-orch-finish',
        now: ++now,
      })
      orchFinished = true
      return { action, status: 'finishing', spawned }
    }
    return { action, status: 'idle', spawned }
  })

  /**
   * The reviewed handoffs this arm may integrate: the sources of reviews that came back go/go_with_nits, each with the
   * exact commit that review bound. A source whose handoff is missing throws, so the integrate step fails closed rather
   * than naming a placeholder commit.
   */
  const reviewedHandoffs = () => {
    const approved = []
    const rejected = []
    for (const [reviewKey, verdict] of reviewVerdicts) {
      const key = REVIEWED_SOURCE(reviewKey)
      const handoff = completedSteps.get(key)
      if (!handoff?.commit || !handoff?.base) {
        throw new Error(`refusing to integrate: review ${reviewKey} has no recorded handoff for ${key}`)
      }
      if (APPROVED_VERDICTS.has(verdict)) approved.push({ key, commit: handoff.commit, reviewedCommit: handoff.commit })
      else rejected.push({ key, commit: handoff.commit })
    }
    return { approved: inIntegrationOrder(approved), rejected }
  }
  pod.setIntegrationHandler(async () => reviewedHandoffs())

  // Turn 1 of persistent Orchestrator
  currentOrchSubId = String(await pod.harness.commit(
    (tx) => orchConv.admit(tx, { type: 'input', content: 'ORCH_ACTION:initial-delegate', requestId: 'orch-turn-1', whenBusy: 'reject' }),
    context,
  ))
  pod.localStore.recordAdmission({
    taskId: orchCreated.id,
    executionId: orchExecutionId,
    submissionId: currentOrchSubId,
    sessionId: String(orchConvId),
    now: ++now,
  })
  pod.sampleConcurrency()
  await orchConv.waitForIdle(context)
  pod.localStore.waits.completeChildWait({
    taskId: orchCreated.id,
    executionId: orchExecutionId,
    submissionId: currentOrchSubId,
    now: ++now,
  })

  const verdictByKey = new Map([
    ['rev-1', 'go'],
    ['rev-2', 'go_with_nits'],
    ['rev-3', 'no_go'],
    ['rev-4', 'go'],
    ['rev-5', 'go'],
    ['rev-3b', 'go'],
  ])

  while (!orchFinished) {
    const claimed = pod.localStore.claim(++now)
    dlog('A: loop claim=', claimed?.title, claimed?.status, 'wakeSeq=', claimed?.workflow_wake_seq)
    if (!claimed) {
      const prom = pod.localStore.waits.promoteChildWaits({ now: ++now })
      dlog('A: promote=', prom)
      await sleep(5)
      continue
    }

    if (claimed.id === orchCreated.id) {
      // Persistent parent Orchestrator wakes with the exact same execution_id.
      if (claimed.execution_id !== orchExecutionId) {
        throw new Error(`expected persistent orchestrator executionId=${orchExecutionId}, got ${claimed.execution_id}`)
      }
      wakeCount += 1
      const wakeSeq = claimed.workflow_wake_seq
      pod.localStore.beginAdmission({ taskId: orchCreated.id, executionId: orchExecutionId, profileId: 'standard', now: ++now })
      currentOrchSubId = String(await pod.harness.commit(
        (tx) => orchConv.admit(tx, {
          type: 'input',
          content: `ORCH_ACTION:wake-${wakeCount}-seq-${wakeSeq ?? 'none'}`,
          requestId: `orch-wake-${wakeCount}`,
          whenBusy: 'reject',
        }),
        context,
      ))
      pod.localStore.recordAdmission({
        taskId: orchCreated.id,
        executionId: orchExecutionId,
        submissionId: currentOrchSubId,
        ...(wakeSeq !== null && wakeSeq !== undefined ? { workflowWakeSeq: wakeSeq } : {}),
        now: ++now,
      })
      // The same frozen child outcome delivered a second time. This re-presents the wake the execution already received,
      // with the same submission, and the ledger's answer must be the receipt it already wrote: no second
      // `task_parent_receipts` row, and the consumed event is not owed again. Nothing here re-runs the child or a tool.
      if (wakeSeq !== null && wakeSeq !== undefined) {
        wakeDeliveries += 1
        const receiptsBefore = parentReceiptsForSeq(wakeSeq)
        const replayAnswer = pod.localStore.recordAdmission({
          taskId: orchCreated.id,
          executionId: orchExecutionId,
          submissionId: currentOrchSubId,
          workflowWakeSeq: wakeSeq,
          now: ++now,
        })
        const receiptsAfter = parentReceiptsForSeq(wakeSeq)
        if (receiptsAfter > receiptsBefore) wakeDuplicateReceipts += receiptsAfter - receiptsBefore
        if (replayAnswer === true && receiptsAfter === receiptsBefore) wakeAnsweredByReceipt += 1
        const stillOwed = pod.localStore.parentEvents.pending({ taskId: orchCreated.id, scope: pod.scope, executionId: orchExecutionId })
        if (stillOwed !== undefined && Number(stillOwed.seq) === Number(wakeSeq)) wakeOwedAgain += 1
      }
      pod.sampleConcurrency()
      await orchConv.waitForIdle(context)

      if (orchFinished) {
        pod.localStore.settle({
          taskId: orchCreated.id,
          executionId: orchExecutionId,
          submissionId: currentOrchSubId,
          outcome: 'done',
          summary: 'Legacy orchestrator settled done.',
          key: 'legacy-orch-settle',
          now: ++now,
        })
        break
      }

      pod.localStore.waits.completeChildWait({
        taskId: orchCreated.id,
        executionId: orchExecutionId,
        submissionId: currentOrchSubId,
        now: ++now,
      })
      continue
    }

    // Worker child execution (`impl-*`, `rev-*`, `impl-3b`, `rev-3b`, `integrate`)
    stepCounter += 1
    const stepKey = claimed.title
    const isFirstChildConcurrencyProbe = stepCounter === 1
    if (isFirstChildConcurrencyProbe) {
      legacyBusyGate = deferred()
      pod.stepGates.set(stepKey, legacyBusyGate)
    }
    pod.localStore.beginAdmission({ taskId: claimed.id, executionId: claimed.execution_id, profileId: 'standard', now: ++now })
    const childConvId = await ensureTaskConversation(pod, claimed.id, claimed.execution_id, stepKey.startsWith('rev-') ? 'pilot-review' : 'pilot-model')
    const childConv = await pod.harness.conversation(childConvId, context)
    const childSubId = String(await pod.harness.commit(
      (tx) => childConv.admit(tx, {
        type: 'input',
        content: claimed.input,
        requestId: `legacy-child-${stepKey}-${claimed.execution_id}`,
        whenBusy: 'reject',
      }),
      context,
    ))
    pod.localStore.recordAdmission({
      taskId: claimed.id,
      executionId: claimed.execution_id,
      submissionId: childSubId,
      sessionId: String(childConvId),
      now: ++now,
    })
    if (handoffLatencyMs === null) {
      handoffLatencyMs = Math.max(1, Math.round(performance.now() - startMs))
    }
    pod.sampleConcurrency()

    if (isFirstChildConcurrencyProbe) {
      await until(() => pod.enteredSteps.has(stepKey), `${stepKey} entered tool in baseline`)
      // Parked parent Orchestrator holds 1 slot + running impl-1 holds 1 slot = 2/2 slots used. Both facts are
      // read from the ledger at this moment, not inferred: the second concurrent claim MUST be refused (`undefined`)
      // and leave the already-created impl-2 queued with `waiting.reason = 'capacity'`.
      legacySlotsAtProbe = pod.sampleConcurrency()
      const secondChildClaim = pod.localStore.claim(++now)
      const queuedQueued = pod.localStore.list(pod.scope, { status: 'queued' }, ++now)
      legacySecondClaimRefused = secondChildClaim === undefined
      // A `null` note would mean the refusal is not attributable to capacity, and the check below fails on it.
      legacyCapacityReason = queuedQueued.find((t) => t.title === 'impl-2')?.waiting?.reason ?? null

      // Serve an interactive Conversation turn (`pilot-chat`) while 2/2 Task slots are baselined busy, sampling the
      // ledger before and after exactly as Part B does: the assertion requires `2/2` held both times, `1` active
      // worker, and exactly one chat model call, so the turn is served without displacing a Task execution.
      const legacySlotsBeforeChat = pod.sampleConcurrency()
      const legacyChatStart = performance.now()
      const legacyChatConvId = await pod.harness.commit(async (tx) => {
        const { id } = await tx.createConversation({ ownership: { kind: 'ownerless' } })
        await configure(tx, id, {
          model: { provider: 'manolo-pilot', modelId: 'pilot-chat' },
          instructions: 'Answer owner conversation questions concisely.',
          extensions: { add: [] },
          tools: [],
          modelTools: [],
        })
        return id
      }, context)
      const legacyChatConv = await pod.harness.conversation(legacyChatConvId, context)
      await pod.harness.commit(
        (tx) => legacyChatConv.admit(tx, { type: 'input', content: 'Status check during legacy orchestrator run?', requestId: 'legacy-interactive-1', whenBusy: 'reject' }),
        context,
      )
      await legacyChatConv.waitForIdle(context)
      legacyInteractiveMs = Math.max(1, Math.round(performance.now() - legacyChatStart))
      const legacySlotsAfterChat = pod.sampleConcurrency()
      legacyInteractiveServed = legacySlotsBeforeChat.slotsHeld === MAX_RUNNING
        && legacySlotsAfterChat.slotsHeld === MAX_RUNNING
        && legacySlotsAfterChat.activeWorkers === 1
        && pod.counters.interactiveModelCalls === 1

      legacyBusyGate.resolve()
    }

    await childConv.waitForIdle(context)
    const entries = (await childConv.entries({ order: 'ascending' }, 50, undefined, context)).items
    const gitInfo = extractToolJson(entries, 'git_commit')
    const integration = extractToolJson(entries, 'git_integrate')
    if (stepKey === 'integrate' && !integration?.commit) {
      throw new Error('refusing to finish the baseline integrate step: no verified local git integration was produced')
    }
    const stepEvidence = integration ?? gitInfo
    const verdict = verdictByKey.get(stepKey)

    const finishRequest = {
      taskId: claimed.id,
      executionId: claimed.execution_id,
      submissionId: childSubId,
      summary: `Finished ${stepKey}`,
      ...(stepEvidence ? { evidence: stepEvidence } : {}),
      ...(verdict ? { verdict } : {}),
      key: `legacy-finish:${stepKey}`,
      now: ++now,
    }
    pod.localStore.acceptFinish(finishRequest)
    const settleRequest = {
      taskId: claimed.id,
      executionId: claimed.execution_id,
      submissionId: childSubId,
      outcome: 'done',
      summary: `Done ${stepKey}`,
      key: `legacy-settle:${stepKey}`,
      now: ++now,
    }
    pod.localStore.settle(settleRequest)
    if (stepEvidence) completedSteps.set(stepKey, { taskId: claimed.id, ...stepEvidence })
    else completedSteps.set(stepKey, { taskId: claimed.id })
    stepDeliveries.set(stepKey, {
      taskId: claimed.id,
      executionId: claimed.execution_id,
      submissionId: childSubId,
      finishRequest, settleRequest,
    })
    if (verdict) reviewVerdicts.set(stepKey, verdict)

    pod.localStore.waits.promoteChildWaits({ now: ++now })
  }

  const wallMs = Math.max(1, Math.round(performance.now() - startMs))
  const distinctParentExecs = Number(
    pod.tasksDb.prepare("SELECT COUNT(DISTINCT execution_id) AS n FROM task_ledger WHERE id=?").get(orchCreated.id)?.n ?? 0,
  )
  const doneChildren = Number(
    pod.tasksDb.prepare("SELECT COUNT(*) AS n FROM task_ledger WHERE id<>? AND status='done'").get(orchCreated.id)?.n ?? 0,
  )
  const parentReceipts = Number(pod.tasksDb.prepare('SELECT COUNT(*) AS n FROM task_parent_receipts').get()?.n ?? 0)
  const orchestratorExecutions = measurePersistentOrchestratorExecutions(pod.tasksDb)
  const baselineHandoffs = reviewedHandoffs()
  const baselineIntegration = completedSteps.get('integrate')
  const baselineAudit = auditIntegratedTree({
    repo,
    evidence: baselineIntegration,
    approved: new Map(baselineHandoffs.approved.map((one) => [one.key, one.commit])),
    rejected: new Map(baselineHandoffs.rejected.map((one) => [one.key, one.commit])),
  })

  check(scope, 'baseline runs 1 persistent parent Orchestrator execution, refuses a concurrent claim at 2/2 slots, serves a busy interactive turn, bounds active workers to 1/2 and completes all 13 steps',
    distinctParentExecs === 1 && doneChildren === 13 && stepCounter === 13 && orchFinished
    && legacySlotsAtProbe?.slotsHeld === MAX_RUNNING && legacySlotsAtProbe?.activeWorkers === 1
    && legacySecondClaimRefused && legacyCapacityReason === 'capacity' && legacyInteractiveServed
    && pod.counters.maxActiveWorkers === 1 && pod.counters.maxSlotsHeld === MAX_RUNNING
    && wakeCount === doneChildren && pod.counters.orchestratorModelCalls === 2 * (1 + wakeCount) && parentReceipts > 0
    && orchestratorExecutions.executions === distinctParentExecs && orchestratorExecutions.executions === 1,
    `orchExecs=${distinctParentExecs}/${orchestratorExecutions.executions} (measured: blueprint=${orchestratorExecutions.blueprintExecutions}, parent-of-children=${orchestratorExecutions.parentExecutions}), orchModelTurns=${pod.counters.orchestratorModelCalls}, wakes=${wakeCount}, slotsAtProbe=${legacySlotsAtProbe?.slotsHeld}/${MAX_RUNNING}, secondClaim=${legacySecondClaimRefused}, queuedReason=${legacyCapacityReason}, activeWorkers=${pod.counters.maxActiveWorkers}/${MAX_RUNNING}, interactiveMs=${legacyInteractiveMs}, steps=${doneChildren}`)

  // The integrate step's own Task is the only place the slices are put together, and it is a real local merge: the five
  // commits its reviews approved must be its ancestors with their exact blobs, and the rejected impl-3 must not be in it.
  check(scope, 'legacy integrate step performs a real local git merge of exactly the reviewed commits 1,2,3b,4,5 and never the rejected 3',
    baselineAudit.ok
    && baselineAudit.commit === baselineIntegration?.commit
    && baselineHandoffs.approved.length === 5
    && baselineHandoffs.rejected.length === 1
    && baselineHandoffs.rejected[0].key === 'impl-3',
    `commit=${String(baselineIntegration?.commit ?? 'none').slice(0, 10)}, base=${String(baselineIntegration?.base ?? 'none').slice(0, 10)}, merged=${baselineAudit.verified.map((one) => one.key).join(',')}, rejected=${baselineHandoffs.rejected.map((one) => one.key).join(',')}, problems=${baselineAudit.problems.join('|') || 'none'}`)

  // The matched delivery/replay scenario, on the same step in both arms: the verified completion of `impl-1` is delivered
  // a second time through this arm's own admission and receipt paths. The arm's own consumer receipt is measured beside it
  // - here the parent-outcome receipt an Orchestrator wake consumes, which is the only delivery receipt this arm has.
  const impl1Replay = replayOneCompletion({
    pod, repo, step: 'impl-1', delivery: stepDeliveries.get('impl-1'), now: ++now,
  })
  const answerFor = (label) => impl1Replay.answers.find((entry) => entry.label === label)
  check(scope, 'the same verified completion delivered twice commits no second effect in the legacy ledger (branch history, terminal row, outcome event and finish/settle receipts unchanged)',
    impl1Replay.attempts === 5
    && impl1Replay.before.gitCommits === 1 && impl1Replay.before.ledgerRows === 1
    && impl1Replay.before.outcomeEvents === 1
    && impl1Replay.before.finishReceipts === 1 && impl1Replay.before.settleReceipts === 1
    && impl1Replay.before.parentReceipts === 1
    && impl1Replay.duplicateEffects === 0 && impl1Replay.lostEffects === 0 && impl1Replay.gitTipChanged === false
    && JSON.stringify(impl1Replay.before) === JSON.stringify(impl1Replay.after)
    // The two replays that are answered by a stored receipt, and the two that are refused at the terminal fence.
    && answerFor('acceptFinish:originalKey')?.result?.accepted === true
    && answerFor('settle:originalKey')?.result?.status === 'done'
    && answerFor('settle:originalKey')?.result?.submissionId === impl1Replay.delivery.submissionId
    && answerFor('acceptFinish:freshKey')?.statusCode === 409
    && answerFor('settle:freshKey')?.statusCode === 409
    && answerFor('recordAdmission:sameSubmission')?.result === false,
    `step=${impl1Replay.step}, attempts=${impl1Replay.attempts}, git=${impl1Replay.before.gitCommits}->${impl1Replay.after.gitCommits} (tip ${String(impl1Replay.before.gitTip).slice(0, 10)}), outcomeEvents=${impl1Replay.before.outcomeEvents}->${impl1Replay.after.outcomeEvents}, finishReceipts=${impl1Replay.before.finishReceipts}->${impl1Replay.after.finishReceipts}, settleReceipts=${impl1Replay.before.settleReceipts}->${impl1Replay.after.settleReceipts}, parentReceipts=${impl1Replay.before.parentReceipts}->${impl1Replay.after.parentReceipts}, duplicates=${impl1Replay.duplicateEffects}, lost=${impl1Replay.lostEffects}`)

  check(scope, 're-presenting each frozen child outcome is answered by its parent-outcome receipt: one receipt per delivery, none owed again',
    wakeDeliveries === wakeCount && wakeCount === 13
    && wakeAnsweredByReceipt === wakeDeliveries
    && wakeDuplicateReceipts === 0 && wakeOwedAgain === 0
    && parentReceipts === wakeCount,
    `deliveries=${wakeDeliveries}/${wakeCount}, answeredByReceipt=${wakeAnsweredByReceipt}, secondReceipts=${wakeDuplicateReceipts}, owedAgain=${wakeOwedAgain}, parentReceipts=${parentReceipts}`)

  await closeTracked(group)
  check(scope, 'baseline pod closed cleanly before replacement benchmark', alive(group).length === 0 && pod.closed, `alive=${alive(group).length}`)

  return {
    workflow: 'legacy-orchestrator',
    orchestratorModelTurns: pod.counters.orchestratorModelCalls,
    orchestratorWakes: wakeCount,
    persistentOrchestratorExecutions: orchestratorExecutions.executions,
    orchestratorExecutionsMeasured: orchestratorExecutions,
    handoffLatencyMs,
    totalSteps: doneChildren,
    workloadExecutions: stepCounter,
    workerModelCalls: pod.counters.workerModelCalls,
    interactiveModelCalls: pod.counters.interactiveModelCalls,
    maxConcurrentRunning: pod.counters.maxActiveWorkers,
    maxSlotsHeld: pod.counters.maxSlotsHeld,
    interactiveTurnServedWhileBusy: legacyInteractiveServed,
    interactiveTurnMs: legacyInteractiveMs,
    // The matched delivery/replay scenario both arms run, plus this arm's own consumer receipts. `duplicateEffects` is
    // measured here rather than left `null`: the same completion delivered twice produces the same committed effects.
    ledgerReplay: impl1Replay,
    deliveryReplay: {
      scenario: 'the same consumed completion delivered twice',
      step: 'each child outcome consumed by an Orchestrator wake',
      mechanism: 'parent-outcome receipt (task_parent_receipts)',
      // Each of the 13 child completions reached one wake and was then re-presented once: 26 attempts, 13 receipts.
      outcomes: wakeCount,
      attempts: wakeCount + wakeDeliveries,
      committedBefore: wakeCount,
      committedAfter: parentReceipts,
      answeredByReceipt: wakeAnsweredByReceipt,
      duplicateEffects: wakeDuplicateReceipts + wakeOwedAgain,
      lostEffects: Math.max(0, wakeCount - parentReceipts),
    },
    duplicateEffects: impl1Replay.duplicateEffects + wakeDuplicateReceipts + wakeOwedAgain,
    // No scoped-outcome exception, Board outage or stale-claim fault is injected in this arm, so those stay `null`:
    // `null` renders as `n/a` and implies no number. The Board-only fault scenarios are the other arm's, never this one's.
    scopedExceptions: null,
    boardFaultScenarios: null,
    lostOutcomes: null,
    wallMs,
    wallIncludes: { leaseWaitMs: 0, browserAfterMs: 0, measuredWorkloadMs: wallMs },
    integration: {
      commit: baselineIntegration?.commit ?? null,
      base: baselineIntegration?.base ?? null,
      tree: baselineIntegration?.tree ?? null,
      integrated: baselineAudit.verified,
      rejected: baselineHandoffs.rejected,
      auditProblems: baselineAudit.problems,
    },
    observations: {
      slotsHeldAtConcurrentClaim: legacySlotsAtProbe?.slotsHeld ?? null,
      secondClaimRefused: legacySecondClaimRefused,
      queuedWaitingReason: legacyCapacityReason,
    },
  }
}

// -------------------------------------------------------------------------------------------------
// Part B: Replacement ("After" — Declarative Plan on #101 Shared Board Path)
// -------------------------------------------------------------------------------------------------
async function runDeclarativeReplacement(catalog) {
  const scope = 'B-after-declarative-101'
  const group = 'replacement'
  const boardDir = await scratchDir('after-board')
  const adaDir = await scratchDir('after-ada')
  const adaFaultDir = await scratchDir('after-ada-fault')
  const graceDir = await scratchDir('after-grace')
  const repoDir = await scratchDir('after-repo')

  const repo = await initGitRepo(repoDir, 'ada')
  const tokens = newTokens(['ada', 'grace'])
  let board = await launchBoard({ dir: boardDir, tokens, group })
  let client = connectBoard(() => board)
  await setupChannel(client.call)

  const { publicKey: relayPub, privateKey: relayPriv } = generateKeyPairSync('ed25519')
  const relayAuthority = createAdmission({ publicKeys: { 'relay-1': relayPub }, privateKey: relayPriv, kid: 'relay-1' })
  const adaVerifier = createAdmission({ publicKeys: { 'relay-1': relayPub } })

  const adaPod = await openBenchPod(adaDir, { ownerName: 'ada', maxRunningTasks: MAX_RUNNING, repo, group })
  let resolveFaultHold
  const faultHoldGate = { promise: new Promise((r) => { resolveFaultHold = r }) }
  let faultHoldEntered = 0
  const adaFaultPod = await openBenchPod(adaFaultDir, {
    ownerName: 'ada',
    maxRunningTasks: MAX_RUNNING,
    repo,
    group,
    holdGate: faultHoldGate,
    onHoldEntered: () => { faultHoldEntered += 1 },
  })
  const gracePod = await openBenchPod(graceDir, { ownerName: 'grace', maxRunningTasks: MAX_RUNNING, repo, group })

  // Pre-seed one separate fault-injection task (unassigned so grace can claim epoch 2 after lease expiry)
  // with a 30 s lease so its real expiry clock runs alongside the 11-step benchmark.
  const faultCreated = await client.call('ada', 'POST', '/tasks', {
    channel: CHANNEL,
    text: 'fault-injection claim-loss task',
    labels: blueprintLabel('impl'),
  })
  const faultTaskId = faultCreated.json?.task?.id
  const faultClaim1Res = await client.call('ada', 'POST', `/tasks/${faultTaskId}/claim`, { lease: 30 }, { 'x-board-profile': 'impl' })
  const faultClaim1 = faultClaim1Res.json?.claim
  const faultTurn = `board-${faultTaskId}-e${faultClaim1.epoch}`
  const faultInput = 'HOLD_LIVE fault-claim-loss live execution'
  const faultAdmToken = relayAuthority.mint({ turn: faultTurn, owner: 'ada', agent: 'ada', input: faultInput })
  verifySignedAdmission({ verifier: adaVerifier, token: faultAdmToken, turn: faultTurn, expectedOwner: 'ada', expectedAgent: 'ada', input: faultInput })
  const faultLocal = adaFaultPod.localStore.create({
    owner: ADA,
    agent: ADA,
    scope: adaFaultPod.scope,
    originTurnId: faultTurn,
    title: 'fault-claim-loss',
    input: faultInput,
    key: 'fault-claim-loss-local',
    now: Date.now(),
  })
  const faultLocalClaim = adaFaultPod.localStore.claim(Date.now() + 1)
  adaFaultPod.localStore.beginAdmission({ taskId: faultLocal.id, executionId: faultLocalClaim.execution_id, now: Date.now() + 2 })
  const faultConvId = await ensureTaskConversation(adaFaultPod, faultLocal.id, faultLocalClaim.execution_id, 'pilot-model')
  const faultConv = await adaFaultPod.harness.conversation(faultConvId, context)
  const faultSubId = String(await adaFaultPod.harness.commit(
    (tx) => faultConv.admit(tx, { type: 'input', content: faultInput, requestId: `fault-${faultTaskId}-e1`, whenBusy: 'reject' }),
    context,
  ))
  adaFaultPod.localStore.recordAdmission({
    taskId: faultLocal.id,
    executionId: faultLocalClaim.execution_id,
    submissionId: faultSubId,
    sessionId: String(faultConvId),
    now: Date.now() + 3,
  })
  await until(() => faultHoldEntered === 1, 'fault-claim-loss live submission entered hold')

  // Reset worker model call counters so the replacement benchmark measures strictly the 11-step + remediation workload.
  adaPod.counters.workerModelCalls = 0
  adaPod.counters.orchestratorModelCalls = 0
  adaPod.counters.interactiveModelCalls = 0

  const startMs = performance.now()
  let now = Date.now()

  // 1. Compile and file ONE 11-step declarative plan (5 impl, 5 review, 1 integrate) atomically.
  const plan = build97Plan(catalog)
  const planOpts = makeTrustedPlanOptions(catalog, { now })
  const compiled = compilePlanBatch(plan, planOpts)
  check(scope, 'one 11-step declarative plan validates & compiles with #98 pins',
    compiled.ok && compiled.batch.tasks.length === 11, `tasks=${compiled.batch?.tasks?.length}`)

  const batchResp1 = await client.call('ada', 'POST', '/tasks/batch', compiled.batch)
  const batchIds1 = (batchResp1.json?.tasks ?? []).map((t) => t.id)
  // Duplicate batch replay with identical idempotencyKey + payloadDigest produces zero duplicates.
  const batchResp2 = await client.call('ada', 'POST', '/tasks/batch', compiled.batch)
  const batchIds2 = (batchResp2.json?.tasks ?? []).map((t) => t.id)
  check(scope, 'atomic POST /tasks/batch creates 11 tasks and replays idempotently without duplicates',
    [200, 201].includes(batchResp1.status) && batchIds1.length === 11
    && JSON.stringify(batchIds1) === JSON.stringify(batchIds2),
    `status=${batchResp1.status}/${batchResp2.status}, count=${batchIds1.length}`)

  const boardIdByKey = new Map(compiled.batch.tasks.map((t, idx) => [t.key, batchIds1[idx]]))
  const filedPlan = adaPod.localStore.filePlan(adaPod.scope, plan, planOpts)
  const stepKeyByTaskId = new Map(filedPlan.steps.map((s) => [s.taskId, s.key]))

  const pinsByBoardId = {}
  for (const step of compiled.batch.tasks) {
    const bId = boardIdByKey.get(step.key)
    const pin = resolveFixturePin(catalog, {
      agent: ADA,
      actor: compiled.steps[step.key].for,
      blueprint: compiled.steps[step.key].blueprint,
    })
    if (!pin.ok) throw new Error(`pin failed for ${step.key}: ${pin.code}`)
    pinsByBoardId[bId] = pin.pin
  }

  let handoffLatencyMs = null
  let workloadExecutions = 0
  // Board-only fault injection (cold restart, outage, stale claim) is counted apart from the matched delivery replay, so a
  // Board refusal is never reported as if the legacy arm had run the same fault.
  const boardFaultCounters = { coldRestartDuplicateWrites: 0, outageDuplicateWrites: 0, staleClaimDuplicateWrites: 0 }
  let lostOutcomes = 0
  let interactiveTurnServedWhileBusy = false
  let interactiveTurnMs = null
  const handoffs = new Map()
  const localSubmissions = new Map()

  async function admitAndRunBoardStep({ stepKey, boardTaskId, localTaskId, executionId, profile, modelId, content, verdict, expectIntegration = false, onFinish }) {
    workloadExecutions += 1
    const boardActor = `pilot:user:ada+${profile}`
    const boardClaim = await client.call('ada', 'POST', `/tasks/${boardTaskId}/claim`, { lease: 300 }, { 'x-board-profile': profile })
    if (boardClaim.status !== 200) throw new Error(`Board claim failed for ${stepKey}: ${boardClaim.status}`)
    const claim = boardClaim.json.claim

    const turnId = `board-${boardTaskId}-e${claim.epoch}`
    const signedToken = relayAuthority.mint({ turn: turnId, owner: 'ada', agent: 'ada', input: content })
    const admAuth = verifySignedAdmission({
      verifier: adaVerifier,
      token: signedToken,
      turn: turnId,
      expectedOwner: 'ada',
      expectedAgent: 'ada',
      input: content,
    })
    if (!admAuth.ok) throw new Error(`signed admission failed for ${stepKey}`)

    const adm = adaPod.localStore.beginAdmission({ taskId: localTaskId, executionId, profileId: profile === 'review' ? 'deep' : 'standard', now: ++now })
    if (!adm.allowed) throw new Error(`beginAdmission refused for ${stepKey}: ${adm.reason}`)

    const convId = await ensureTaskConversation(adaPod, localTaskId, executionId, modelId)
    const conv = await adaPod.harness.conversation(convId, context)
    const submissionId = String(await adaPod.harness.commit(
      (tx) => conv.admit(tx, { type: 'input', content, requestId: `bench97-${stepKey}-${executionId}`, whenBusy: 'reject' }),
      context,
    ))
    adaPod.localStore.recordAdmission({
      taskId: localTaskId,
      executionId,
      submissionId,
      sessionId: String(convId),
      now: ++now,
    })
    if (handoffLatencyMs === null) {
      handoffLatencyMs = Math.max(1, Math.round(performance.now() - startMs))
    }
    adaPod.sampleConcurrency()
    localSubmissions.set(stepKey, { localTaskId, executionId, submissionId, boardTaskId, claim, boardActor })

    await conv.waitForIdle(context)
    const entries = (await conv.entries({ order: 'ascending' }, 50, undefined, context)).items
    const gitCommitInfo = extractToolJson(entries, 'git_commit')
    const integrationInfo = extractToolJson(entries, 'git_integrate')
    if (expectIntegration && !integrationInfo?.commit) {
      const toolText = (entries ?? []).flatMap((entry) => entry.model ?? [])
        .filter((msg) => msg?.role === 'toolResult' && msg?.toolName === 'git_integrate')
        .map((msg) => msg.content?.find((block) => block?.type === 'text')?.text ?? '')
        .join(' | ')
      throw new Error(`refusing to publish ${stepKey}: the step produced no verified local git integration (${toolText.slice(0, 300) || 'the integration tool never ran'})`)
    }
    const stepEvidence = integrationInfo ?? gitCommitInfo
    if (stepEvidence) handoffs.set(stepKey, stepEvidence)
    // The exact commit and base this outcome binds, or a throw: never a fallback to the base commit.
    const binding = outcomeBindingFor({ stepKey, evidence: stepEvidence, reviewed: handoffs })

    const finishRequest = {
      taskId: localTaskId,
      executionId,
      submissionId,
      summary: `Verified completion of ${stepKey}`,
      ...(stepEvidence ? { evidence: stepEvidence } : {}),
      ...(verdict !== undefined ? { verdict } : {}),
      key: `bench97-fin:${stepKey}:${executionId}`,
      now: ++now,
    }
    adaPod.localStore.acceptFinish(finishRequest)
    const settleRequest = {
      taskId: localTaskId,
      executionId,
      submissionId,
      outcome: 'done',
      summary: `Done ${stepKey}`,
      key: `bench97-done:${stepKey}:${executionId}`,
      now: ++now,
    }
    adaPod.localStore.settle(settleRequest)

    const op = adaPod.outcomes.prepare({
      board: BOARD_ID,
      boardTaskId,
      taskId: localTaskId,
      executionId,
      submissionId,
      outcomeKind: 'finish',
      commitSha: binding.commitSha,
      baseSha: binding.baseSha,
      externalEffectCommitted: binding.externalEffectCommitted,
      claimGeneration: 1,
      boardEpoch: claim.epoch,
      reconciler: boardActor,
      now: Date.now(),
    })
    const pub = await reconcileOutcome(adaPod.outcomes, op.operationId, {
      board: BOARD_ID,
      readTask: () => client.readTask(boardTaskId),
      readEvents: () => client.readEvents('ada', CHANNEL),
      readLedgerOutcome: async () => ledgerOutcomeFromTask(adaPod.localStore.get(adaPod.scope, localTaskId), {
        executionId,
        submissionId,
        commitSha: binding.commitSha,
        baseSha: binding.baseSha,
        externalEffectCommitted: binding.externalEffectCommitted,
        claimGeneration: 1,
        boardEpoch: claim.epoch,
      }),
      publishOutcome: async (_rec, { resultText }) =>
        client.call('ada', 'POST', `/tasks/${boardTaskId}/complete`, { epoch: claim.epoch, token: claim.token, result: resultText }, { 'x-board-profile': profile }),
      now: Date.now(),
    })
    if (pub.state !== 'published') throw new Error(`reconcileOutcome failed for ${stepKey}: ${pub.state}/${pub.reason}`)
    if (onFinish) await onFinish({ evidence: stepEvidence, binding, op, pub })
    return { stepKey, evidence: stepEvidence, binding, op, pub, finishRequest, settleRequest }
  }

  // 2. Claim 2/2 roots (`impl-1`, `impl-2`), hold both busy in Pi Durable, verify 3rd claim blocked (`capacity`),
  //    and serve an interactive Conversation turn concurrently without stealing a Task slot!
  const impl1Gate = deferred()
  const impl2Gate = deferred()
  adaPod.stepGates.set('impl-1', impl1Gate)
  adaPod.stepGates.set('impl-2', impl2Gate)

  const claim1 = adaPod.localStore.claim(++now)
  const claim2 = adaPod.localStore.claim(++now)
  const claim3 = adaPod.localStore.claim(++now)
  const queuedWhileFull = adaPod.localStore.list(adaPod.scope, { status: 'queued' }, ++now)
    .filter((t) => t.waiting?.reason === 'capacity')
  check(scope, 'maxRunningTasks=2 bounds active claims to 2/2 and marks 3 remaining roots waiting=capacity',
    Boolean(claim1 && claim2) && claim3 === undefined && queuedWhileFull.length === 3,
    `claimed=${claim1?.title}/${claim2?.title}, 3rd=${claim3}, capacityWaiting=${queuedWhileFull.length}`)

  const p1 = admitAndRunBoardStep({
    stepKey: stepKeyByTaskId.get(claim1.id),
    boardTaskId: boardIdByKey.get(stepKeyByTaskId.get(claim1.id)),
    localTaskId: claim1.id,
    executionId: claim1.execution_id,
    profile: 'impl',
    modelId: 'pilot-model',
    content: `GIT_COMMIT:${stepKeyByTaskId.get(claim1.id)}`,
  })
  const p2 = admitAndRunBoardStep({
    stepKey: stepKeyByTaskId.get(claim2.id),
    boardTaskId: boardIdByKey.get(stepKeyByTaskId.get(claim2.id)),
    localTaskId: claim2.id,
    executionId: claim2.execution_id,
    profile: 'impl',
    modelId: 'pilot-model',
    content: `GIT_COMMIT:${stepKeyByTaskId.get(claim2.id)}`,
  })

  await until(() => adaPod.enteredSteps.has('impl-1') && adaPod.enteredSteps.has('impl-2'), 'impl-1 and impl-2 active in Pi')
  const slotsWhileBusy = adaPod.sampleConcurrency()
  const claimsBeforeInteractive = client.counter.claims
  const interactiveStart = performance.now()
  const ownerConvId = await adaPod.harness.commit(async (tx) => {
    const { id } = await tx.createConversation({ ownership: { kind: 'ownerless' } })
    await configure(tx, id, {
      model: { provider: 'manolo-pilot', modelId: 'pilot-chat' },
      instructions: 'Answer owner conversation questions concisely.',
      extensions: { add: [] },
      tools: [],
      modelTools: [],
    })
    return id
  }, context)
  const ownerConv = await adaPod.harness.conversation(ownerConvId, context)
  await adaPod.harness.commit(
    (tx) => ownerConv.admit(tx, { type: 'input', content: 'Status check while 2/2 Task slots are busy?', requestId: 'interactive-while-busy-1', whenBusy: 'reject' }),
    context,
  )
  await ownerConv.waitForIdle(context)
  interactiveTurnMs = Math.max(1, Math.round(performance.now() - interactiveStart))
  const slotsAfterInteractive = adaPod.sampleConcurrency()
  interactiveTurnServedWhileBusy = slotsWhileBusy.slotsHeld === 2
    && slotsAfterInteractive.slotsHeld === 2
    && client.counter.claims === claimsBeforeInteractive
    && adaPod.counters.interactiveModelCalls === 1
  check(scope, 'interactive owner Conversation turn completes while 2/2 Task slots are occupied in Pi Durable',
    interactiveTurnServedWhileBusy,
    `slots=${slotsWhileBusy.slotsHeld}->${slotsAfterInteractive.slotsHeld}, interactiveMs=${interactiveTurnMs}, interactiveCalls=${adaPod.counters.interactiveModelCalls}`)

  impl1Gate.resolve()
  impl2Gate.resolve()
  const [impl1Run] = await Promise.all([p1, p2])

  // Pump impl-3, impl-4, impl-5 at bounded concurrency <= 2.
  const claim3a = adaPod.localStore.claim(++now)
  const claim4a = adaPod.localStore.claim(++now)
  const key3a = stepKeyByTaskId.get(claim3a.id)
  const key4a = stepKeyByTaskId.get(claim4a.id)
  await Promise.all([
    admitAndRunBoardStep({
      stepKey: key3a,
      boardTaskId: boardIdByKey.get(key3a),
      localTaskId: claim3a.id,
      executionId: claim3a.execution_id,
      profile: 'impl',
      modelId: 'pilot-model',
      content: `GIT_COMMIT:${key3a}`,
    }),
    admitAndRunBoardStep({
      stepKey: key4a,
      boardTaskId: boardIdByKey.get(key4a),
      localTaskId: claim4a.id,
      executionId: claim4a.execution_id,
      profile: 'impl',
      modelId: 'pilot-model',
      content: `GIT_COMMIT:${key4a}`,
    }),
  ])
  const claim5a = adaPod.localStore.claim(++now)
  const key5a = stepKeyByTaskId.get(claim5a.id)
  await admitAndRunBoardStep({
    stepKey: key5a,
    boardTaskId: boardIdByKey.get(key5a),
    localTaskId: claim5a.id,
    executionId: claim5a.execution_id,
    profile: 'impl',
    modelId: 'pilot-model',
    content: `GIT_COMMIT:${key5a}`,
  })

  // `settle('done')` already reconciles plan edges incrementally; calling `reconcilePlanSteps` here
  // confirms convergence with 0 supervisory model calls.
  adaPod.localStore.reconcilePlanSteps({ planId: filedPlan.planId, now: ++now })
  const planAfterImpls = adaPod.localStore.getPlan(adaPod.scope, filedPlan.planId)
  const boardStatesAfterImpls = {}
  for (const t of compiled.batch.tasks) {
    boardStatesAfterImpls[t.key] = (await client.readTask(boardIdByKey.get(t.key))).state
  }
  const depEvalAfterImpls = evaluateDependencies(compiled, boardStatesAfterImpls)
  check(scope, 'all 5 reviews release deterministically on both ledger and Board with 0 supervisory model calls',
    [1, 2, 3, 4, 5].every((i) => boardStatesAfterImpls[`rev-${i}`] === 'ready')
    && [1, 2, 3, 4, 5].every((i) => planAfterImpls.steps.find((s) => s.key === `rev-${i}`).gateState === 'released')
    && depEvalAfterImpls.ready.length === 5
    && adaPod.counters.orchestratorModelCalls === 0,
    `releasedReviews=${[1, 2, 3, 4, 5].filter((i) => planAfterImpls.steps.find((s) => s.key === `rev-${i}`).gateState === 'released').length}/5, orchModelCalls=${adaPod.counters.orchestratorModelCalls}`)

  // 3. Mid-benchmark Board outage -> private local work continues unaffected -> restart on new port.
  const port1 = new URL(board.url).port
  await board.close()
  let outageFetchFailed = false
  try {
    await fetch(`${board.url}/me`, { headers: { authorization: `Bearer ${tokens.ada}` } })
  } catch {
    outageFetchFailed = true
  }
  const privTurn = 'outage-private-task'
  const privInput = 'GIT_COMMIT:outage-private'
  const privToken = relayAuthority.mint({ turn: privTurn, owner: 'ada', agent: 'ada', input: privInput })
  verifySignedAdmission({ verifier: adaVerifier, token: privToken, turn: privTurn, expectedOwner: 'ada', expectedAgent: 'ada', input: privInput })
  const privCreated = adaPod.localStore.create({
    owner: ADA,
    agent: ADA,
    scope: adaPod.scope,
    originTurnId: privTurn,
    title: 'private-during-outage',
    input: privInput,
    key: 'bench97-private-outage',
    now: ++now,
  })
  // Note: queue has 5 rev-* rows from plan, so let's verify local ledger creates/claims/finishes cleanly without Board:
  // `privCreated` sits at tail of queue, OR we verify `adaFaultPod` / a local private step finishes while Board is down.
  // Actually let's use `gracePod` (which has 0 queued plan steps!) to run a real private Task to `done` during Board outage!
  const gracePrivTurn = 'grace-outage-private'
  const gracePrivInput = 'GIT_COMMIT:grace-outage-private'
  const gracePrivToken = relayAuthority.mint({ turn: gracePrivTurn, owner: 'grace', agent: 'grace', input: gracePrivInput })
  const graceVerifier = createAdmission({ publicKeys: { 'relay-1': relayPub } })
  verifySignedAdmission({ verifier: graceVerifier, token: gracePrivToken, turn: gracePrivTurn, expectedOwner: 'grace', expectedAgent: 'grace', input: gracePrivInput })
  const gracePriv = gracePod.localStore.create({
    owner: GRACE,
    agent: GRACE,
    scope: gracePod.scope,
    originTurnId: gracePrivTurn,
    title: 'grace-private-during-outage',
    input: gracePrivInput,
    key: 'grace-private-outage-1',
    now: ++now,
  })
  const graceClaim = gracePod.localStore.claim(++now)
  gracePod.localStore.beginAdmission({ taskId: graceClaim.id, executionId: graceClaim.execution_id, now: ++now })
  const graceConvId = await ensureTaskConversation(gracePod, graceClaim.id, graceClaim.execution_id, 'pilot-model')
  const graceConv = await gracePod.harness.conversation(graceConvId, context)
  const graceSubId = String(await gracePod.harness.commit(
    (tx) => graceConv.admit(tx, { type: 'input', content: gracePrivInput, requestId: 'grace-outage-1', whenBusy: 'reject' }),
    context,
  ))
  gracePod.localStore.recordAdmission({ taskId: graceClaim.id, executionId: graceClaim.execution_id, submissionId: graceSubId, sessionId: String(graceConvId), now: ++now })
  await graceConv.waitForIdle(context)
  const graceEntries = (await graceConv.entries({ order: 'ascending' }, 50, undefined, context)).items
  const graceGit = extractToolJson(graceEntries, 'git_commit')
  gracePod.localStore.acceptFinish({
    taskId: graceClaim.id,
    executionId: graceClaim.execution_id,
    submissionId: graceSubId,
    summary: 'Private task finished while Board was unreachable.',
    evidence: graceGit,
    key: 'grace-outage-fin',
    now: ++now,
  })
  gracePod.localStore.settle({
    taskId: graceClaim.id,
    executionId: graceClaim.execution_id,
    submissionId: graceSubId,
    outcome: 'done',
    summary: 'Done during Board outage.',
    key: 'grace-outage-done',
    now: ++now,
  })
  const graceDone = gracePod.localStore.get(gracePod.scope, gracePriv.id)
  const adaOutageQueued = adaPod.localStore.get(adaPod.scope, privCreated.id)

  board = await launchBoard({ dir: boardDir, tokens, group })
  const port2 = new URL(board.url).port
  client = connectBoard(() => board)
  check(scope, 'Board outage leaves local ledger unblocked (private work completes done) and restarts on new port',
    outageFetchFailed && port1 !== port2 && graceDone?.status === 'done'
    && /^[0-9a-f]{40}$/.test(graceDone.handoff?.commit ?? '') && adaOutageQueued?.status === 'queued',
    `ports=${port1}->${port2}, graceStatus=${graceDone?.status}, adaQueued=${adaOutageQueued?.status}`)

  // 4. Run 5 commit-bound reviews (`rev-1`..`rev-5`), with `rev-3` returning `no_go`.
  //    Claim loop skips `private-during-outage` cleanly by claiming in batches until all 5 reviews finish.
  const reviewVerdicts = { 'rev-1': 'go', 'rev-2': 'go_with_nits', 'rev-3': 'no_go', 'rev-4': 'go', 'rev-5': 'go' }
  const finishedReviews = new Map()
  const recordedReviews = []

  while (finishedReviews.size < 5) {
    const batchClaims = []
    for (let k = 0; k < MAX_RUNNING; k += 1) {
      const c = adaPod.localStore.claim(++now)
      if (!c) break
      batchClaims.push(c)
    }
    if (batchClaims.length === 0) break
    await Promise.all(batchClaims.map(async (c) => {
      if (c.title === 'private-during-outage') {
        // Finish ada's local outage-queued task too without touching the Board.
        adaPod.localStore.beginAdmission({ taskId: c.id, executionId: c.execution_id, now: ++now })
        const pConvId = await ensureTaskConversation(adaPod, c.id, c.execution_id, 'pilot-model')
        const pConv = await adaPod.harness.conversation(pConvId, context)
        const pSub = String(await adaPod.harness.commit(
          (tx) => pConv.admit(tx, { type: 'input', content: c.input, requestId: `priv-${c.execution_id}`, whenBusy: 'reject' }),
          context,
        ))
        adaPod.localStore.recordAdmission({ taskId: c.id, executionId: c.execution_id, submissionId: pSub, sessionId: String(pConvId), now: ++now })
        await pConv.waitForIdle(context)
        const pEntries = (await pConv.entries({ order: 'ascending' }, 50, undefined, context)).items
        const pGit = extractToolJson(pEntries, 'git_commit')
        adaPod.localStore.acceptFinish({ taskId: c.id, executionId: c.execution_id, submissionId: pSub, summary: 'Private task done.', evidence: pGit, key: `priv-fin-${c.id}`, now: ++now })
        adaPod.localStore.settle({ taskId: c.id, executionId: c.execution_id, submissionId: pSub, outcome: 'done', summary: 'Done.', key: `priv-done-${c.id}`, now: ++now })
        return
      }
      const reviewKey = stepKeyByTaskId.get(c.id)
      const idx = reviewKey.replace('rev-', '')
      const sourceKey = `impl-${idx}`
      const handoff = handoffs.get(sourceKey)
      if (!handoff?.commit || !handoff?.base) {
        throw new Error(`refusing to review ${reviewKey}: ${sourceKey} handed off no verified commit`)
      }
      const binding = materializeReviewBinding({
        sourceKey,
        handoff,
        expectedRepository: { remote: REPOSITORY, baseSha: repo.baseSha },
        existingReviews: recordedReviews,
        observedBranchTip: handoff.commit,
      })
      if (!binding.ok) throw new Error(`materializeReviewBinding failed for ${reviewKey}: ${binding.code}`)
      const verdict = reviewVerdicts[reviewKey]
      await admitAndRunBoardStep({
        stepKey: reviewKey,
        boardTaskId: boardIdByKey.get(reviewKey),
        localTaskId: c.id,
        executionId: c.execution_id,
        profile: 'review',
        modelId: 'pilot-review',
        content: `Review ${sourceKey} exact commit ${handoff.commit}`,
        verdict,
      })
      recordedReviews.push({ sourceKey, commit: handoff.commit, status: 'done', verdict, reviewKey })
      finishedReviews.set(reviewKey, { status: 'done', verdict })
    }))
  }

  // Reconcile plan steps -> `integrate` MUST block (`blocked_condition`, 1 scoped exception, 0 supervisory turns!)
  // even though `@vercel/board` `needs` marked `integrate` `ready`.
  const recBlocked1 = adaPod.localStore.reconcilePlanSteps({ planId: filedPlan.planId, now: ++now })
  const recBlocked2 = adaPod.localStore.reconcilePlanSteps({ planId: filedPlan.planId, now: ++now })
  const planBlocked = adaPod.localStore.getPlan(adaPod.scope, filedPlan.planId)
  const intStepBlocked = planBlocked.steps.find((s) => s.key === 'integrate')
  const boardIntBeforeFix = await client.readTask(boardIdByKey.get('integrate'))
  const excId1 = intStepBlocked?.gateReason?.exceptionId
  const excId2 = recBlocked2.blocked.find((b) => b.stepKey === 'integrate')?.reason?.exceptionId
  const scopedExceptions = excId1 && excId1 === excId2 ? 1 : 0
  check(scope, 'no_go on rev-3 deterministically blocks integrate (blocked_condition, 1 deduplicated scoped exception, zero merge/deploy authority)',
    boardIntBeforeFix.state === 'ready'
    && intStepBlocked?.gateState === 'blocked_condition'
    && intStepBlocked?.gateReason?.code === 'verdict_rejected'
    && JSON.stringify(intStepBlocked?.gateReason?.blockingKeys) === JSON.stringify(['rev-3'])
    && intStepBlocked?.gateReason?.authority?.merge === false
    && intStepBlocked?.gateReason?.authority?.deploy === false
    && scopedExceptions === 1
    && recBlocked1.blocked.length === 1,
    `boardState=${boardIntBeforeFix.state}, gate=${intStepBlocked?.gateState}, exc=${excId1}, scoped=${scopedExceptions}`)

  // 5. Corrective remediation (`impl-3b` -> `rev-3b`) + re-review dedupe refusal on old commit -> `integrate` releases!
  const rejectedImpl3 = handoffs.get('impl-3')
  if (!rejectedImpl3?.commit || !rejectedImpl3?.base) {
    throw new Error('refusing to continue: impl-3 handed off no verified commit')
  }
  const replayOldCommit3 = materializeReviewBinding({
    sourceKey: 'impl-3',
    handoff: rejectedImpl3,
    expectedRepository: REPOSITORY,
    existingReviews: recordedReviews,
    observedBranchTip: rejectedImpl3.commit,
  })
  check(scope, 'replaying review on old impl-3 commit fails closed (duplicate_review_replay)',
    !replayOldCommit3.ok && replayOldCommit3.code === 'duplicate_review_replay', replayOldCommit3.code)

  // File a real 3-step remediation plan (`impl-3b` -> `rev-3b` -> `integrate-remediated`) via `filePlan`
  // and advance every step through SQLite `reconcilePlanSteps`, leaving the original `filedPlan.integrate`
  // permanently `blocked_condition` (`verdict_rejected` on `rev-3` `no_go`).
  const remPlan = {
    board: BOARD_ID,
    channel: CHANNEL,
    idempotencyKey: 'bench-97-remediation-3b',
    tasks: [
      { key: 'impl-3b', blueprint: 'impl', assignment: 'Corrective implementation for slice 3 after no_go', for: 'pilot:user:ada+impl' },
      { key: 'rev-3b', blueprint: 'review', assignment: 'Re-review corrective slice 3 commit', for: 'pilot:user:ada+review', needs: ['impl-3b'], inputs: { reviewOf: 'impl-3b.handoff' } },
      {
        key: 'integrate-remediated',
        blueprint: 'integrate',
        assignment: 'Integrate remediated slice 3 with verified slices',
        for: 'pilot:user:ada+integrate',
        needs: ['rev-3b'],
        requires: { 'rev-3b.verdict': ['go', 'go_with_nits'] },
      },
    ],
  }
  const remCompiled = compilePlanBatch(remPlan, makeTrustedPlanOptions(catalog, { now: ++now }))
  const remBatch = await client.call('ada', 'POST', '/tasks/batch', remCompiled.batch)
  const impl3bBoardId = remBatch.json.tasks[0].id
  const rev3bBoardId = remBatch.json.tasks[1].id
  const intRemBoardId = remBatch.json.tasks[2].id
  boardIdByKey.set('impl-3b', impl3bBoardId)
  boardIdByKey.set('rev-3b', rev3bBoardId)
  boardIdByKey.set('integrate-remediated', intRemBoardId)
  for (const k of ['impl-3b', 'rev-3b', 'integrate-remediated']) {
    const p = resolveFixturePin(catalog, { agent: ADA, actor: remCompiled.steps[k].for, blueprint: remCompiled.steps[k].blueprint })
    pinsByBoardId[boardIdByKey.get(k)] = p.pin
  }
  const remFiled = adaPod.localStore.filePlan(adaPod.scope, remPlan, makeTrustedPlanOptions(catalog, { now: ++now }))
  const remStepIdByKey = new Map(remFiled.steps.map((s) => [s.key, s.taskId]))

  const impl3bLocal = adaPod.localStore.claim(++now)
  if (!impl3bLocal || impl3bLocal.id !== remStepIdByKey.get('impl-3b')) {
    throw new Error(`expected claim for impl-3b, got ${impl3bLocal?.id}`)
  }
  await admitAndRunBoardStep({
    stepKey: 'impl-3b',
    boardTaskId: impl3bBoardId,
    localTaskId: impl3bLocal.id,
    executionId: impl3bLocal.execution_id,
    profile: 'impl',
    modelId: 'pilot-model',
    content: 'GIT_COMMIT:impl-3b',
  })
  const commit3b = handoffs.get('impl-3b')
  if (!commit3b?.commit || !commit3b?.base) {
    throw new Error('refusing to continue remediation: impl-3b handed off no verified commit')
  }
  // Read the plan once straight after `settle('done')` wrote the terminal outcome, then once after the explicit
  // `reconcilePlanSteps` call: the edge is the ledger's own deterministic write, and the reconcile must find nothing
  // left to release. Both reads are recorded, so the claim is measured rather than assumed.
  const remViewAfterImplSettle = adaPod.localStore.getPlan(adaPod.scope, remFiled.planId)
  const rev3bStepAfterSettle = remViewAfterImplSettle.steps.find((s) => s.key === 'rev-3b')
  const recImpl = adaPod.localStore.reconcilePlanSteps({ planId: remFiled.planId, now: ++now })
  const remViewAfterImpl = adaPod.localStore.getPlan(adaPod.scope, remFiled.planId)
  const rev3bStepAfterImpl = remViewAfterImpl.steps.find((s) => s.key === 'rev-3b')
  const rev3bBinding = materializeReviewBinding({
    sourceKey: 'impl-3',
    handoff: commit3b,
    expectedRepository: { remote: REPOSITORY, baseSha: repo.baseSha },
    existingReviews: recordedReviews,
    observedBranchTip: commit3b.commit,
  })
  if (!rev3bBinding.ok) throw new Error(`rev-3b binding failed: ${rev3bBinding.code}`)
  const rev3bLocal = adaPod.localStore.claim(++now)
  if (!rev3bLocal || rev3bLocal.id !== remStepIdByKey.get('rev-3b')) {
    throw new Error(`expected claim for rev-3b, got ${rev3bLocal?.id}`)
  }
  await admitAndRunBoardStep({
    stepKey: 'rev-3b',
    boardTaskId: rev3bBoardId,
    localTaskId: rev3bLocal.id,
    executionId: rev3bLocal.execution_id,
    profile: 'review',
    modelId: 'pilot-review',
    content: `Review corrective impl-3b commit ${commit3b.commit}`,
    verdict: 'go',
  })
  recordedReviews.push({ sourceKey: 'impl-3', commit: commit3b.commit, status: 'done', verdict: 'go', reviewKey: 'rev-3b' })

  const intRemViewAfterRevSettle = adaPod.localStore.getPlan(adaPod.scope, remFiled.planId)
  const intRemStepAfterRevSettle = intRemViewAfterRevSettle.steps.find((s) => s.key === 'integrate-remediated')
  const recRev = adaPod.localStore.reconcilePlanSteps({ planId: remFiled.planId, now: ++now })
  const remViewAfterRev = adaPod.localStore.getPlan(adaPod.scope, remFiled.planId)
  const intRemStepAfterRev = remViewAfterRev.steps.find((s) => s.key === 'integrate-remediated')
  const origPlanAfterRem = adaPod.localStore.getPlan(adaPod.scope, filedPlan.planId)
  const origIntStepAfterRem = origPlanAfterRem.steps.find((s) => s.key === 'integrate')
  const remGateEval = evaluateOutcomeConditions(remCompiled.steps['integrate-remediated'], {
    'rev-3b': { status: 'done', verdict: 'go' },
  })
  check(scope, '3-step remediation plan advances via the ledger\'s own plan reconciliation (settle -> reconcilePlanSteps, 0 model turns) while the original integrate stays blocked_condition',
    commit3b.commit !== rejectedImpl3.commit
    && rev3bStepAfterSettle?.gateState === 'released'
    && rev3bStepAfterImpl?.gateState === 'released'
    && recImpl.released.length === 0
    && rev3bStepAfterImpl?.boundHandoff?.commit === commit3b.commit
    && intRemStepAfterRevSettle?.gateState === 'released'
    && intRemStepAfterRev?.gateState === 'released'
    && recRev.released.length === 0
    && intRemStepAfterRev?.observedVerdicts?.['rev-3b'] === 'go'
    && origIntStepAfterRem?.gateState === 'blocked_condition'
    && origIntStepAfterRem?.gateReason?.code === 'verdict_rejected'
    && remGateEval.released === true
    && remGateEval.authority.merge === false && remGateEval.authority.deploy === false
    && adaPod.counters.orchestratorModelCalls === 0,
    `newCommit=${commit3b.commit.slice(0, 10)}, rev3bAtSettle=${rev3bStepAfterSettle?.gateState}, recImplReleased=${recImpl.released.length}, intRemAtSettle=${intRemStepAfterRevSettle?.gateState}, recRevReleased=${recRev.released.length}, origInt=${origIntStepAfterRem?.gateState}, authority=${JSON.stringify(remGateEval.authority)}`)

  /**
   * The reviewed handoffs the remediation arm may integrate: the exact commit each review bound, resolved back to the
   * handoff that produced it (so the re-review of slice 3 binds `impl-3b`, not the rejected `impl-3`). A review whose
   * commit has no handoff throws, so the integrate step fails closed rather than naming a placeholder commit.
   */
  const reviewedHandoffs = () => {
    const byCommit = new Map([...handoffs.entries()]
      .filter(([, one]) => one?.commit && one?.base)
      .map(([key, one]) => [one.commit, { key, commit: one.commit }]))
    const approved = []
    const rejected = []
    for (const review of recordedReviews) {
      const handoff = byCommit.get(review.commit)
      if (!handoff) {
        throw new Error(`refusing to integrate: review ${review.reviewKey} bound ${review.commit}, which no handoff matches`)
      }
      if (APPROVED_VERDICTS.has(review.verdict)) {
        approved.push({ key: handoff.key, commit: handoff.commit, reviewedCommit: review.commit })
      } else {
        rejected.push({ key: handoff.key, commit: review.commit })
      }
    }
    return { approved: inIntegrationOrder(approved), rejected }
  }
  adaPod.setIntegrationHandler(async () => reviewedHandoffs())

  const intLocalClaim = adaPod.localStore.claim(++now)
  if (!intLocalClaim || intLocalClaim.id !== remStepIdByKey.get('integrate-remediated')) {
    throw new Error(`failed to claim integrate-remediated from remPlan: got ${intLocalClaim?.id}`)
  }
  const intRun = await admitAndRunBoardStep({
    stepKey: 'integrate-remediated',
    boardTaskId: intRemBoardId,
    localTaskId: intLocalClaim.id,
    executionId: intLocalClaim.execution_id,
    profile: 'integrate',
    modelId: 'pilot-model',
    content: 'GIT_INTEGRATE:integrate-remediated',
    expectIntegration: true,
  })

  // The integrate step is a real local merge, and its Board outcome must name that exact integrated commit and base.
  const intHandoffs = reviewedHandoffs()
  const intIntegration = intRun.evidence
  const intAudit = auditIntegratedTree({
    repo,
    evidence: intIntegration,
    approved: new Map(intHandoffs.approved.map((one) => [one.key, one.commit])),
    rejected: new Map(intHandoffs.rejected.map((one) => [one.key, one.commit])),
  })
  const intBoardTask = await client.readTask(intRemBoardId)
  const intExpectedOutcome = publishedTextFor(intRun.op.operationId, intIntegration.commit, intIntegration.base)
  check(scope, 'integrate-remediated merges exactly the reviewed commits 1,2,3b,4,5 locally (never the rejected 3) and the Board records that exact integrated commit and base',
    intAudit.ok
    && intIntegration.base === repo.baseSha
    && intHandoffs.approved.length === 5
    && intHandoffs.rejected.length === 1 && intHandoffs.rejected[0].key === 'impl-3'
    && intBoardTask?.result === intExpectedOutcome
    && intExpectedOutcome.includes(`commit=${intAudit.commit}`)
    && intExpectedOutcome.includes(`base=${repo.baseSha}`),
    `commit=${intIntegration.commit.slice(0, 10)}, base=${intIntegration.base.slice(0, 10)}, merged=${intAudit.verified.map((one) => one.key).join(',')}, rejected=${intHandoffs.rejected.map((one) => one.key).join(',')}, boardResultExact=${intBoardTask?.result === intExpectedOutcome}, boardState=${intBoardTask?.state}, problems=${intAudit.problems.join('|') || 'none'}`)

  // 6. Fault injection: Cold pod restart + Duplicate completion/reconcile replay + Stale claim loss (`epoch` advance).
  const inboxBeforeRestart = adaPod.localStore.openItemCounts(adaPod.scope)
  const orchestratorExecsAdaBeforeRestart = measurePersistentOrchestratorExecutions(adaPod.tasksDb)
  await adaPod.close()
  const reopenedAdaPod = await openBenchPod(adaDir, { ownerName: 'ada', maxRunningTasks: MAX_RUNNING, repo, group })
  // The restarted pod reads the same ledger: no persistent orchestrator execution may appear across the restart.
  const orchestratorExecsAdaAfterRestart = measurePersistentOrchestratorExecutions(reopenedAdaPod.tasksDb)
  const reopenedOrigPlan = reopenedAdaPod.localStore.getPlan(adaPod.scope, filedPlan.planId)
  const reopenedRemPlan = reopenedAdaPod.localStore.getPlan(adaPod.scope, remFiled.planId)
  const reopenedIntTask = reopenedAdaPod.localStore.get(adaPod.scope, intLocalClaim.id)
  if (reopenedIntTask?.status !== 'done') lostOutcomes += 1

  // The matched delivery/replay scenario both arms run, on the same step: `impl-1`'s verified completion is delivered a
  // second time - first through the arm's own admission and receipt paths in the reopened ledger, then through this arm's
  // own consumer delivery, the Board completion it published. Both are counted before and after, so the cell is a query
  // result rather than an absence of faults.
  const impl1Delivery = localSubmissions.get('impl-1')
  const impl1LedgerReplay = replayOneCompletion({
    pod: reopenedAdaPod,
    repo,
    step: 'impl-1',
    delivery: {
      taskId: impl1Delivery.localTaskId,
      executionId: impl1Delivery.executionId,
      submissionId: impl1Delivery.submissionId,
      finishRequest: impl1Run.finishRequest, settleRequest: impl1Run.settleRequest,
    },
    now: ++now,
  })
  const impl1AnswerFor = (label) => impl1LedgerReplay.answers.find((entry) => entry.label === label)
  check(scope, 'the same verified completion delivered twice commits no second effect in the declaration arm ledger (branch history, terminal row, outcome event and finish/settle receipts unchanged)',
    impl1LedgerReplay.attempts === 5
    && impl1LedgerReplay.before.gitCommits === 1 && impl1LedgerReplay.before.ledgerRows === 1
    && impl1LedgerReplay.before.outcomeEvents === 1
    && impl1LedgerReplay.before.finishReceipts === 1 && impl1LedgerReplay.before.settleReceipts === 1
    && impl1LedgerReplay.before.parentReceipts === 0
    && impl1LedgerReplay.duplicateEffects === 0 && impl1LedgerReplay.lostEffects === 0 && impl1LedgerReplay.gitTipChanged === false
    && JSON.stringify(impl1LedgerReplay.before) === JSON.stringify(impl1LedgerReplay.after)
    && impl1AnswerFor('acceptFinish:originalKey')?.result?.accepted === true
    && impl1AnswerFor('settle:originalKey')?.result?.status === 'done'
    && impl1AnswerFor('settle:originalKey')?.result?.submissionId === impl1LedgerReplay.delivery.submissionId
    && impl1AnswerFor('acceptFinish:freshKey')?.statusCode === 409
    && impl1AnswerFor('settle:freshKey')?.statusCode === 409
    && impl1AnswerFor('recordAdmission:sameSubmission')?.result === false,
    `step=${impl1LedgerReplay.step}, attempts=${impl1LedgerReplay.attempts}, git=${impl1LedgerReplay.before.gitCommits}->${impl1LedgerReplay.after.gitCommits} (tip ${String(impl1LedgerReplay.before.gitTip).slice(0, 10)}), outcomeEvents=${impl1LedgerReplay.before.outcomeEvents}->${impl1LedgerReplay.after.outcomeEvents}, finishReceipts=${impl1LedgerReplay.before.finishReceipts}->${impl1LedgerReplay.after.finishReceipts}, settleReceipts=${impl1LedgerReplay.before.settleReceipts}->${impl1LedgerReplay.after.settleReceipts}, parentReceipts=${impl1LedgerReplay.before.parentReceipts}, duplicates=${impl1LedgerReplay.duplicateEffects}, lost=${impl1LedgerReplay.lostEffects}`)

  const impl1BoardId = boardIdByKey.get('impl-1')
  const impl1CompletedEvents = async () => (await client.readEvents('ada', CHANNEL))
    .filter((e) => e.type === 'task.completed' && String(e.payload?.id) === String(impl1BoardId)).length
  const impl1CompletedBefore = await impl1CompletedEvents()
  const completesBeforeImpl1Replay = client.counter.completes
  const impl1PubReplay = await reconcileOutcome(reopenedAdaPod.outcomes, impl1Run.op.operationId, {
    board: BOARD_ID,
    readTask: () => client.readTask(impl1BoardId),
    readEvents: () => client.readEvents('ada', CHANNEL),
    readLedgerOutcome: async () => ledgerOutcomeFromTask(reopenedAdaPod.localStore.get(adaPod.scope, impl1Delivery.localTaskId), {
      executionId: impl1Delivery.executionId,
      submissionId: impl1Delivery.submissionId,
      commitSha: impl1Run.binding.commitSha,
      baseSha: impl1Run.binding.baseSha,
      externalEffectCommitted: impl1Run.binding.externalEffectCommitted,
      claimGeneration: 1,
      boardEpoch: impl1Delivery.claim.epoch,
    }),
    publishOutcome: async () => { throw new Error('a replayed completion must never publish again') },
    now: Date.now(),
  })
  const impl1CompletedAfter = await impl1CompletedEvents()
  const impl1DeliveryReplay = {
    scenario: 'the same consumed completion delivered twice',
    step: 'impl-1',
    mechanism: 'Board completion event, reconciled from the local outcome receipt (task.completed)',
    outcomes: 1,
    attempts: 2,
    committedBefore: impl1CompletedBefore,
    committedAfter: impl1CompletedAfter,
    boardWritesBefore: completesBeforeImpl1Replay,
    boardWritesAfter: client.counter.completes,
    answeredByReceipt: impl1PubReplay.reason ?? null,
    duplicateEffects: impl1PubReplay.posted !== 0
      || client.counter.completes !== completesBeforeImpl1Replay
      || impl1CompletedAfter !== impl1CompletedBefore ? 1 : 0,
    lostEffects: impl1CompletedAfter < impl1CompletedBefore ? 1 : 0,
  }
  check(scope, 'replaying impl-1\'s published completion produces 0 additional Board writes and still exactly one task.completed event',
    impl1DeliveryReplay.committedBefore === 1 && impl1DeliveryReplay.committedAfter === 1
    && impl1PubReplay.state === 'published' && impl1PubReplay.posted === 0
    && client.counter.completes === completesBeforeImpl1Replay
    && impl1DeliveryReplay.duplicateEffects === 0 && impl1DeliveryReplay.lostEffects === 0,
    `events=${impl1DeliveryReplay.committedBefore}->${impl1DeliveryReplay.committedAfter}, state=${impl1PubReplay.state}/${impl1PubReplay.reason}, posted=${impl1PubReplay.posted}, completes=${completesBeforeImpl1Replay}->${client.counter.completes}`)

  const completesBeforeReplay = client.counter.completes
  const replayPub = await reconcileOutcome(reopenedAdaPod.outcomes, intRun.op.operationId, {
    board: BOARD_ID,
    readTask: () => client.readTask(intRemBoardId),
    readEvents: () => client.readEvents('ada', CHANNEL),
    readLedgerOutcome: async () => ledgerOutcomeFromTask(reopenedAdaPod.localStore.get(adaPod.scope, intLocalClaim.id), {
      executionId: intLocalClaim.execution_id,
      submissionId: localSubmissions.get('integrate-remediated').submissionId,
      commitSha: intIntegration.commit,
      baseSha: intIntegration.base,
      externalEffectCommitted: true,
      claimGeneration: 1,
      boardEpoch: localSubmissions.get('integrate-remediated').claim.epoch,
    }),
    publishOutcome: async () => { throw new Error('duplicate replay must never publish again') },
    now: Date.now(),
  })
  const intCompletedEvents = (await client.readEvents('ada', CHANNEL))
    .filter((e) => e.type === 'task.completed' && String(e.payload?.id) === String(intRemBoardId))
  if (replayPub.posted !== 0 || client.counter.completes !== completesBeforeReplay || intCompletedEvents.length !== 1) {
    boardFaultCounters.coldRestartDuplicateWrites += 1
  }
  check(scope, 'cold pod restart & duplicate completion replay produce 0 duplicate Board writes, 0 lost outcomes and 0 spurious Inbox asks',
    reopenedOrigPlan?.steps?.find((s) => s.key === 'integrate')?.gateState === 'blocked_condition'
    && reopenedRemPlan?.steps?.length === 3
    && reopenedIntTask?.status === 'done'
    && inboxBeforeRestart.questions === 0
    && replayPub.state === 'published' && replayPub.reason === 'settled' && replayPub.posted === 0
    && client.counter.completes === completesBeforeReplay && intCompletedEvents.length === 1,
    `reopenedStatus=${reopenedIntTask?.status}, origIntGate=${reopenedOrigPlan?.steps?.find((s) => s.key === 'integrate')?.gateState}, questions=${inboxBeforeRestart.questions}, posted=${replayPub.posted}, events=${intCompletedEvents.length}`)

  // A persistent orchestrator execution is measured from every pod's own ledger, before and after the cold restart, rather
  // than asserted as a literal: none may exist, because every step is its own execution and the plan owns the edges.
  const orchestratorExecsOtherPods = {
    adaFault: measurePersistentOrchestratorExecutions(adaFaultPod.tasksDb),
    grace: measurePersistentOrchestratorExecutions(gracePod.tasksDb),
  }
  const orchestratorExecutionsMeasured = {
    adaBeforeRestart: orchestratorExecsAdaBeforeRestart,
    adaAfterRestart: orchestratorExecsAdaAfterRestart,
    adaFaultPod: orchestratorExecsOtherPods.adaFault,
    gracePod: orchestratorExecsOtherPods.grace,
  }
  const persistentOrchestratorExecutions = Math.max(
    orchestratorExecsAdaBeforeRestart.executions,
    orchestratorExecsAdaAfterRestart.executions,
  ) + orchestratorExecsOtherPods.adaFault.executions + orchestratorExecsOtherPods.grace.executions
  check(scope, 'no persistent orchestrator execution exists in any pod ledger, measured before and after the cold restart',
    persistentOrchestratorExecutions === 0
    && orchestratorExecsAdaAfterRestart.executions === orchestratorExecsAdaBeforeRestart.executions
    && orchestratorExecsAdaAfterRestart.parentReceipts === 0
    && orchestratorExecsAdaAfterRestart.blueprintExecutions === 0
    && orchestratorExecsOtherPods.adaFault.parentReceipts === 0
    && orchestratorExecsOtherPods.grace.parentReceipts === 0,
    `measuredTotal=${persistentOrchestratorExecutions}, adaBefore=${orchestratorExecsAdaBeforeRestart.executions}, adaAfter=${orchestratorExecsAdaAfterRestart.executions}, faultPod=${orchestratorExecsOtherPods.adaFault.executions}, gracePod=${orchestratorExecsOtherPods.grace.executions}, parentReceipts=${orchestratorExecsAdaAfterRestart.parentReceipts}/${orchestratorExecsOtherPods.adaFault.parentReceipts}/${orchestratorExecsOtherPods.grace.parentReceipts}`)

  // Wait for real 30s lease expiry on `faultTaskId`, let `grace` claim epoch 2, then verify `adaFaultPod` refuses stale write (`claim-lost`).
  const remainingLeaseMs = Math.max(0, Date.parse(faultClaim1.until) - Date.now()) + 1_200
  const leaseWaitStart = performance.now()
  await sleep(remainingLeaseMs)
  const leaseWaitMs = Math.max(1, Math.round(performance.now() - leaseWaitStart))
  const faultClaim2Res = await client.call('grace', 'POST', `/tasks/${faultTaskId}/claim`, { lease: 300 }, { 'x-board-profile': 'impl' })
  const faultClaim2 = faultClaim2Res.json?.claim
  resolveFaultHold()
  await faultConv.waitForIdle(context)
  adaFaultPod.localStore.acceptFinish({
    taskId: faultLocal.id,
    executionId: faultLocalClaim.execution_id,
    submissionId: faultSubId,
    summary: 'Ada finished after lease expiry.',
    evidence: { commit: commit3b.commit, base: repo.baseSha },
    key: 'fault-ada-fin',
    now: Date.now() + 10,
  })
  adaFaultPod.localStore.settle({
    taskId: faultLocal.id,
    executionId: faultLocalClaim.execution_id,
    submissionId: faultSubId,
    outcome: 'done',
    summary: 'Done after lease expiry.',
    key: 'fault-ada-done',
    now: Date.now() + 11,
  })
  const staleOp = adaFaultPod.outcomes.prepare({
    board: BOARD_ID,
    boardTaskId: faultTaskId,
    taskId: faultLocal.id,
    executionId: faultLocalClaim.execution_id,
    submissionId: faultSubId,
    outcomeKind: 'finish',
    commitSha: commit3b.commit,
    baseSha: repo.baseSha,
    externalEffectCommitted: true,
    claimGeneration: 1,
    boardEpoch: 1,
    reconciler: 'pilot:user:ada+impl',
    now: Date.now() + 12,
  })
  const completesBeforeStale = client.counter.completes
  const staleRes = await reconcileOutcome(adaFaultPod.outcomes, staleOp.operationId, {
    board: BOARD_ID,
    readTask: () => client.readTask(faultTaskId),
    readEvents: () => client.readEvents('ada', CHANNEL),
    readLedgerOutcome: async () => ledgerOutcomeFromTask(adaFaultPod.localStore.get(adaFaultPod.scope, faultLocal.id), {
      executionId: faultLocalClaim.execution_id,
      submissionId: faultSubId,
      externalEffectCommitted: true,
      claimGeneration: 1,
      boardEpoch: 1,
    }),
    publishOutcome: async () => { throw new Error('must not publish stale epoch 1 outcome') },
    now: Date.now() + 13,
  })
  const faultSaved = adaFaultPod.localStore.get(adaFaultPod.scope, faultLocal.id)
  if (staleRes.posted !== 0 || client.counter.completes !== completesBeforeStale) boardFaultCounters.staleClaimDuplicateWrites += 1
  if (faultSaved?.status !== 'done') lostOutcomes += 1
  check(scope, 'stale claim loss (epoch 1 -> 2) refuses publication with claim-lost, preserves local outcome and emits 0 duplicates',
    faultClaim2Res.status === 200 && faultClaim2?.epoch === 2
    && staleRes.state === 'unresolved' && staleRes.reason === 'claim-lost' && staleRes.posted === 0
    && staleRes.operatorChoices.some((c) => c.action === 'reclaim-board-task')
    && faultSaved?.status === 'done',
    `epoch=${faultClaim2?.epoch}, reason=${staleRes.reason}, posted=${staleRes.posted}, localStatus=${faultSaved?.status}`)

  // 7. Owner (`ada`) vs Contributor (`grace`) Chromium inspection (no CLI).
  const browserPhaseStart = performance.now()
  const adaViewer = await startCardViewer({
    url: board.url,
    token: tokens.ada,
    principal: ADA,
    channel: CHANNEL,
    pins: pinsByBoardId,
    catalog,
    identities: IDENTITIES,
  })
  track(`viewer:ada ${adaViewer.url}`, () => adaViewer.close(), group)
  const graceViewer = await startCardViewer({
    url: board.url,
    token: tokens.grace,
    principal: GRACE,
    channel: CHANNEL,
    pins: {},
    catalog,
    identities: IDENTITIES,
  })
  track(`viewer:grace ${graceViewer.url}`, () => graceViewer.close(), group)

  // Pre-register Chromium cleanup BEFORE workspaceChromium()!
  track('chromium browser', () => drainBrowserCleanups(browserCleanups), group)
  const browser = await workspaceChromium({ after: (fn) => browserCleanups.push(fn) })

  const visit = async (viewer, path) => {
    const url = `${viewer.url}${path}`
    const answer = await browser.command('Page.navigate', { url })
    if (answer?.errorText) throw new Error(`navigation failed for ${path}: ${answer.errorText}`)
    for (let attempt = 0; attempt < 240; attempt += 1) {
      try {
        if (await browser.run('document.readyState') === 'complete' && await browser.run('location.href') === url) {
          return {
            path,
            text: await browser.run('document.body.innerText'),
            html: await browser.run('document.documentElement.outerHTML'),
            anchors: await browser.run('[...document.querySelectorAll("a")].map((one) => one.getAttribute("href"))'),
          }
        }
      } catch (error) {
        if (!/context|Cannot find|Execution context/i.test(error.message)) throw error
      }
      await sleep(20)
    }
    throw new Error(`page did not finish loading: ${path}`)
  }
  const field = (name) => browser.run(`(() => { const el = document.querySelector(${JSON.stringify(`[data-field="${name}"]`)}); return el === null ? null : el.textContent.trim() })()`)
  const count = (selector) => browser.run(`document.querySelectorAll(${JSON.stringify(selector)}).length`)

  const adaList = await visit(adaViewer, '/')
  const adaImpl1Card = await visit(adaViewer, `/card/${boardIdByKey.get('impl-1')}`)
  const adaImpl1State = await field('state')
  const adaImpl1Bp = await field('resolved-blueprint')
  const adaImpl1Agree = await field('blueprint-agreement')
  const adaIntCard = await visit(adaViewer, `/card/${intRemBoardId}`)
  const adaIntState = await field('state')
  const adaIntBp = await field('resolved-blueprint')
  const adaIntOutcome = await field('outcome')
  const adaIntThread = await visit(adaViewer, `/card/${intRemBoardId}/thread`)

  check(scope, 'Chromium (ada owner): sees complete 13-step chain, resolved pins, verified outcomes and thread links',
    adaList.text.includes('Integrate remediated slice 3 with verified slices')
    && adaImpl1State === 'completed' && adaImpl1Bp === 'impl' && adaImpl1Agree === 'agree (impl)'
    && adaIntState === 'completed' && adaIntBp === 'integrate'
    && adaIntOutcome === intExpectedOutcome
    && adaIntCard.anchors.includes(`/card/${intRemBoardId}/thread`)
    && adaIntThread.text.includes('Integrate remediated slice 3 with verified slices'),
    `impl1=${adaImpl1State}/${adaImpl1Bp}, int=${adaIntState}/${adaIntBp}, outcomeExact=${adaIntOutcome === intExpectedOutcome}, commit=${String(intIntegration.commit).slice(0, 10)}, base=${String(intIntegration.base).slice(0, 10)}`)

  const graceIntCard = await visit(graceViewer, `/card/${intRemBoardId}`)
  const graceIntState = await field('state')
  const graceIntPin = await field('pin')
  const graceReportedNoteCount = await count('[data-note="reported-only"]')
  const graceUnavailBpCount = await count('[data-unavailable="blueprint"]')
  const graceUnavailExecCount = await count('[data-unavailable="execution"]')
  const graceUnavailTraceCount = await count('[data-unavailable="trace"]')
  const graceIntThread = await visit(graceViewer, `/card/${intRemBoardId}/thread`)
  const graceThreadUnavailTraceCount = await count('[data-unavailable="trace"]')
  const graceLeaks = [MARKERS.prompt, MARKERS.tools, MARKERS.workspace, MARKERS.credential, tokens.ada, tokens.grace]
    .filter((needle) => graceIntCard.html.includes(needle) || graceIntThread.html.includes(needle))

  check(scope, 'Chromium (grace contributor): sees reported-only metadata + shared outcome with zero private links or markers',
    graceIntState === 'completed'
    && graceReportedNoteCount === 1
    && String(graceIntPin).startsWith('none:')
    && graceUnavailBpCount === 1
    && graceUnavailExecCount === 1
    && graceUnavailTraceCount === 1
    && graceThreadUnavailTraceCount === 1
    && graceIntCard.anchors.every((a) => a.startsWith('/card/'))
    && graceLeaks.length === 0,
    `state=${graceIntState}, leaks=${graceLeaks.length}, anchors=${graceIntCard.anchors.join(',')}`)

  const wallMs = Math.max(1, Math.round(performance.now() - startMs))
  // This wall clock deliberately includes two fixed costs, so it is a runtime bound and never a speed comparison.
  const browserAfterMs = Math.max(1, Math.round(performance.now() - browserPhaseStart))
  const wallIncludes = {
    leaseWaitMs,
    browserAfterMs,
    measuredWorkloadMs: Math.max(0, wallMs - leaseWaitMs - browserAfterMs),
  }

  // Verify the 10 non-blocked original steps + 3 remediation steps (13 executed steps) reached `completed` on the Board,
  // while the original `integrate` task on `filedPlan` remained unexecuted (`ready`) due to `rev-3` `no_go`.
  const executedBoardKeys = [
    ...compiled.batch.tasks.filter((t) => t.key !== 'integrate').map((t) => t.key),
    'impl-3b',
    'rev-3b',
    'integrate-remediated',
  ]
  const finalBoardStates = {}
  for (const key of [...compiled.batch.tasks.map((t) => t.key), 'impl-3b', 'rev-3b', 'integrate-remediated']) {
    finalBoardStates[key] = (await client.readTask(boardIdByKey.get(key))).state
  }
  const completedCount = executedBoardKeys.filter((k) => finalBoardStates[k] === 'completed').length

  check(scope, 'all 13 executed workload steps completed on Board (original no_go integrate kept blocked), 0 supervisory turns, <=2/2 concurrency, 0 duplicates, 0 lost',
    completedCount === 13
    && workloadExecutions === 13
    && finalBoardStates.integrate === 'ready'
    && adaPod.counters.orchestratorModelCalls === 0
    && adaPod.counters.maxSlotsHeld <= MAX_RUNNING
    && impl1LedgerReplay.duplicateEffects === 0 && impl1DeliveryReplay.duplicateEffects === 0
    && boardFaultCounters.coldRestartDuplicateWrites === 0 && boardFaultCounters.staleClaimDuplicateWrites === 0
    && lostOutcomes === 0,
    `completed=${completedCount}/13, workloadExecs=${workloadExecutions}, origIntBoard=${finalBoardStates.integrate}, orchCalls=${adaPod.counters.orchestratorModelCalls}, maxSlots=${adaPod.counters.maxSlotsHeld}/${MAX_RUNNING}, ledgerReplayDup=${impl1LedgerReplay.duplicateEffects}, deliveryReplayDup=${impl1DeliveryReplay.duplicateEffects}, boardFaultDup=${boardFaultCounters.coldRestartDuplicateWrites}/${boardFaultCounters.staleClaimDuplicateWrites}`)

  const groupCleanupFailures = await closeTracked(group)
  check(scope, 'replacement Boards, viewers, pods and Chromium closed cleanly',
    groupCleanupFailures.length === 0
    && alive(group).length === 0 && board.listening === false && adaPod.closed && reopenedAdaPod.closed && gracePod.closed && adaFaultPod.closed,
    `failures=${groupCleanupFailures.length}, alive=${alive(group).length}, boardListening=${board.listening}`)

  return {
    workflow: 'declarative-plan-101',
    orchestratorModelTurns: adaPod.counters.orchestratorModelCalls,
    persistentOrchestratorExecutions,
    orchestratorExecutionsMeasured,
    handoffLatencyMs,
    totalSteps: completedCount,
    planBatchSteps: compiled.batch.tasks.length,
    remediationSteps: remCompiled.batch.tasks.length,
    workloadExecutions,
    workerModelCalls: adaPod.counters.workerModelCalls,
    interactiveModelCalls: adaPod.counters.interactiveModelCalls,
    interactiveTurnServedWhileBusy,
    interactiveTurnMs,
    maxConcurrentRunning: adaPod.counters.maxActiveWorkers,
    maxSlotsHeld: adaPod.counters.maxSlotsHeld,
    scopedExceptions,
    // The matched delivery/replay scenario, measured the same way in both arms, and this arm's Board-only fault counters
    // kept apart: a Board refusal or a stale claim is a fault this arm injected, not a duplicate the legacy arm also ran.
    ledgerReplay: impl1LedgerReplay,
    deliveryReplay: impl1DeliveryReplay,
    duplicateEffects: impl1LedgerReplay.duplicateEffects + impl1DeliveryReplay.duplicateEffects,
    boardFaultScenarios: {
      coldRestart: {
        reopenedOnSameLedger: true,
        localOutcomePreserved: reopenedIntTask?.status === 'done',
        completionEventsForIntegrate: intCompletedEvents.length,
        boardDuplicateWrites: boardFaultCounters.coldRestartDuplicateWrites,
      },
      outage: {
        boardUnreachable: outageFetchFailed,
        restartedOnNewPort: port1 !== port2,
        localWorkCompleted: graceDone?.status === 'done',
      },
      staleClaim: {
        boardEpoch: faultClaim2?.epoch ?? null,
        refusedReason: staleRes.reason ?? null,
        boardDuplicateWrites: boardFaultCounters.staleClaimDuplicateWrites,
      },
    },
    lostOutcomes,
    wallMs,
    wallIncludes,
    integration: {
      commit: intIntegration.commit,
      base: intIntegration.base,
      tree: intIntegration.tree,
      integrated: intAudit.verified,
      rejected: intHandoffs.rejected,
      boardResult: intBoardTask?.result ?? null,
      auditProblems: intAudit.problems,
    },
    observations: {
      boardStatesAfterImpls,
      finalBoardStates,
      blockedExceptionId: excId1,
      blockedAuthority: intStepBlocked?.gateReason?.authority,
      releasedAuthority: remGateEval.authority,
      remediationCommit: commit3b.commit,
    },
  }
}

function fmtOpt(value, suffix = '') {
  return value === null || value === undefined ? 'n/a (not measured)' : `${value}${suffix}`
}

function fmtNotInjected(value, suffix = '') {
  return value === null || value === undefined ? 'n/a (not fault-injected)' : `${value}${suffix}`
}

function renderEvidenceSnapshot(report) {
  const { before, after } = report
  const fmtIntegration = (one) => (one?.commit
    ? `commit \`${one.commit}\` base \`${one.base}\` from ${one.integrated.map((each) => `${each.key}@${each.commit.slice(0, 10)}`).join(', ')}; rejected and never merged: ${one.rejected.map((each) => `${each.key}@${String(each.commit).slice(0, 10)}`).join(', ')}`
    : 'n/a (no verified integration commit)')
  const fmtWall = (one) => `total ${one.wallMs} ms = measured workload ${one.wallIncludes.measuredWorkloadMs} ms + claim-lease wait ${one.wallIncludes.leaseWaitMs} ms + Chromium after-run ${one.wallIncludes.browserAfterMs} ms`
  const fmtReplay = (one) => (one
    ? `${one.attempts} delivery attempts over ${one.outcomes} completion(s) (${one.step}) via ${one.mechanism}: committed effects ${one.committedBefore} -> ${one.committedAfter}, duplicates ${one.duplicateEffects}, lost ${one.lostEffects}`
    : 'n/a (not measured)')
  const lines = [
    '# Pilot snapshot: #97 scripted-provider benchmark on the #101 path',
    '',
    '**Read-only pilot snapshot.** These numbers come from `pilots/board/benchmark-97.mjs` on loopback',
    '`@vercel/board` `0.75.0`, `src/task-store.mjs` (`maxRunningTasks: 2`), `src/plan-declaration.mjs`,',
    '`src/authority.mjs` and Pi Durable `fauxProvider`. Isolated pilot evidence only: shared Board dispatch stays off',
    'in production and no legacy code was deleted.',
    '',
    '## What produced these numbers (read this before the table)',
    '',
    '- **Scripted provider.** Every model turn comes from `fauxProvider` with a scripted responder. No real model ran, so',
    '  no turn count, latency or token figure here says anything about model quality or speed.',
    '- **Direct ledger driver.** The benchmark process is the only scheduler: it calls `openTaskStore` directly',
    '  (`claim`, `beginAdmission`, `recordAdmission`, `acceptFinish`, `settle`, `reconcilePlanSteps`). No scheduler,',
    '  dispatcher, relay or worker runtime is running, so an execution count is a ledger query result, not observed',
    '  production behaviour.',
    '- **Real local git integration, no external authority.** Both arms build real commits in scratch worktrees and the',
    '  integrate step is a real `merge --no-ff` of exactly the reviewed commits 1, 2, 3b, 4 and 5, proved by ancestry and',
    '  merged-blob comparison against the review that approved each one. The rejected 3 is never merged. Nothing is',
    '  pushed, and no merge, deploy or approval authority is granted or claimed (`merge: false`, `deploy: false`).',
    '- **The wall clock is a runtime bound, never a speed comparison.** The after-arm total deliberately contains a',
    '  fixed ~30 s claim-lease expiry wait and the Chromium after-run; both are broken out below.',
    '',
    '## Before vs After (measured)',
    '',
    `- Coordination-only orchestrator model turns (scripted): before \`${before.orchestratorModelTurns}\` (initial submission + ${before.orchestratorWakes} wakes), after \`${after.orchestratorModelTurns}\``,
    `- Persistent orchestrator executions (measured per pod ledger: parent-of-children or \`orchestrator\` Blueprint): before \`${before.persistentOrchestratorExecutions}\`, after \`${after.persistentOrchestratorExecutions}\``,
    `- Handoff latency (ms, this process only): before \`${before.handoffLatencyMs}\`, after \`${after.handoffLatencyMs}\``,
    `- Max concurrent active worker executions (limit \`${MAX_RUNNING}\`): before \`${before.maxConcurrentRunning}\`, after \`${after.maxConcurrentRunning}\``,
    `- Interactive conversation turn served while 2/2 slots busy: before \`${before.interactiveTurnServedWhileBusy}\` (\`${fmtOpt(before.interactiveTurnMs, ' ms')}\`), after \`${after.interactiveTurnServedWhileBusy}\` (\`${fmtOpt(after.interactiveTurnMs, ' ms')}\`)`,
    `- Scoped outcome exceptions on negative verdict: before \`${fmtNotInjected(before.scopedExceptions)}\`, after \`${after.scopedExceptions}\``,
    `- Duplicate effects on replaying one completion (matched scenario): before \`${fmtNotInjected(before.duplicateEffects)}\`, after \`${after.duplicateEffects}\``,
    `- Same completion delivered twice through the arm's own receipt path: before ${fmtReplay(before.deliveryReplay)}`,
    `- Same completion delivered twice through the arm's own receipt path: after ${fmtReplay(after.deliveryReplay)}`,
    `- Board-only fault scenarios (after arm only, never compared with the legacy arm): ${after.boardFaultScenarios ? `cold restart duplicate writes \`${after.boardFaultScenarios.coldRestart.boardDuplicateWrites}\`, stale-claim duplicate writes \`${after.boardFaultScenarios.staleClaim.boardDuplicateWrites}\`` : 'n/a'}`,
    `- Lost outcomes across outage and restart: before \`${fmtNotInjected(before.lostOutcomes)}\`, after \`${after.lostOutcomes}\``,
    `- Total workload executions completed: before \`${before.workloadExecutions}\`, after \`${after.workloadExecutions}\``,
    `- Integrated commits (before): ${fmtIntegration(before.integration)}`,
    `- Integrated commits (after): ${fmtIntegration(after.integration)}`,
    `- Board integrate outcome (after, exact): \`${after.integration?.boardResult ?? 'n/a'}\``,
    '',
    '## Wall clock breakdown (a bound, not a speed comparison)',
    '',
    `- Before: ${fmtWall(before)}`,
    `- After: ${fmtWall(after)}`,
    '',
    '## Non-claims',
    '',
    '- Isolated loopback pilot only; shared Board dispatch and chart changes remain unshipped.',
    '- Scripted provider and direct ledger driver: this is not a scheduler measurement and not a speed comparison.',
    '- No merge or deploy authority was granted (`merge: false`, `deploy: false`); the merges are local git objects in a',
    '  scratch repository and nothing was pushed.',
    '- Candidate custom paths listed in `docs/board-migration.md` remain retained until their gates pass.',
    '',
  ]
  const markdown = lines.join('\n')
  const bytes = Buffer.byteLength(markdown, 'utf8')
  if (bytes > MAX_EVIDENCE_BYTES) throw Object.assign(new Error('evidence_too_large'), { code: 'evidence_too_large' })
  // Validate against the shipped Inbox body gate so it stays bounded and free of unsafe constructs.
  normaliseInboxBody(markdown)
  return { markdown, bytes }
}

async function writeEvidenceExclusive(path, report) {
  const { markdown, bytes } = renderEvidenceSnapshot(report)
  let handle
  try {
    handle = await open(path, 'wx', EVIDENCE_MODE)
  } catch (error) {
    if (error.code === 'EEXIST' || error.code === 'EISDIR') {
      throw Object.assign(new Error(`evidence_path_exists: ${path}`), { code: 'evidence_path_exists' })
    }
    throw error
  }
  try {
    await handle.writeFile(markdown, 'utf8')
    await handle.chmod(EVIDENCE_MODE)
  } finally {
    await handle.close()
  }
  return { path, bytes, mode: EVIDENCE_MODE }
}

// -------------------------------------------------------------------------------------------------
// Main run
// -------------------------------------------------------------------------------------------------
const catalog = makeCatalog()
let beforeMetrics
let afterMetrics

try {
  beforeMetrics = await runLegacyBaseline(catalog)
  afterMetrics = await runDeclarativeReplacement(catalog)
} finally {
  const cleanupFailures = await closeTracked()
  check('lifecycle', 'every Board listener, card viewer, Pi Harness, SQLite handle, Chromium browser and timer closed cleanly',
    cleanupFailures.length === 0 && alive().length === 0,
    cleanupFailures.join(', ') || 'all closed')
  if (!keep) {
    await Promise.all(scratch.map((dir) => rm(dir, { recursive: true, force: true }).catch(() => {})))
  }
}

await new Promise((resolve) => setImmediate(resolve))
const lingering = process.getActiveResourcesInfo().filter((name) => !['TTYWrap', 'PipeWrap', 'Immediate', 'TickObject', 'FSReqCallback'].includes(name))
check('lifecycle', 'zero live event-loop resources remain after cleanup (process.getActiveResourcesInfo)',
  lingering.length === 0, lingering.join(', ') || 'none')

const comparison = {
  orchestratorModelTurns: { before: beforeMetrics.orchestratorModelTurns, after: afterMetrics.orchestratorModelTurns },
  persistentOrchestratorExecutions: { before: beforeMetrics.persistentOrchestratorExecutions, after: afterMetrics.persistentOrchestratorExecutions },
  handoffLatencyMs: { before: beforeMetrics.handoffLatencyMs, after: afterMetrics.handoffLatencyMs },
  maxConcurrentRunning: { before: beforeMetrics.maxConcurrentRunning, after: afterMetrics.maxConcurrentRunning, limit: MAX_RUNNING },
  interactiveTurnServedWhileBusy: { before: beforeMetrics.interactiveTurnServedWhileBusy, after: afterMetrics.interactiveTurnServedWhileBusy },
  interactiveTurnMs: { before: beforeMetrics.interactiveTurnMs, after: afterMetrics.interactiveTurnMs },
  maxSlotsHeld: { before: beforeMetrics.maxSlotsHeld, after: afterMetrics.maxSlotsHeld, limit: MAX_RUNNING },
  scopedExceptions: { before: beforeMetrics.scopedExceptions, after: afterMetrics.scopedExceptions },
  duplicateEffects: { before: beforeMetrics.duplicateEffects, after: afterMetrics.duplicateEffects, scenario: 'one verified completion delivered twice' },
  deliveryReplay: {
    before: beforeMetrics.deliveryReplay?.mechanism ?? null,
    after: afterMetrics.deliveryReplay?.mechanism ?? null,
    duplicateEffects: { before: beforeMetrics.deliveryReplay?.duplicateEffects ?? null, after: afterMetrics.deliveryReplay?.duplicateEffects ?? null },
  },
  // Board-only faults stay in their own block so no reader compares them with the legacy arm, which does not inject them.
  boardFaultScenarios: { before: null, after: afterMetrics.boardFaultScenarios ?? null },
  lostOutcomes: { before: beforeMetrics.lostOutcomes, after: afterMetrics.lostOutcomes },
  totalSteps: { before: beforeMetrics.totalSteps, after: afterMetrics.totalSteps },
  workloadExecutions: { before: beforeMetrics.workloadExecutions, after: afterMetrics.workloadExecutions },
  wallMs: {
    before: beforeMetrics.wallMs,
    after: afterMetrics.wallMs,
    afterIncludes: { leaseWaitMs: afterMetrics.wallIncludes.leaseWaitMs, browserAfterMs: afterMetrics.wallIncludes.browserAfterMs },
    speedComparison: false,
  },
}

const reportPayload = {
  before: beforeMetrics,
  after: afterMetrics,
  comparison,
  candidateCustomPaths: CANDIDATE_CUSTOM_PATHS,
}

let evidenceWritten
if (evidencePath !== undefined) {
  try {
    evidenceWritten = await writeEvidenceExclusive(evidencePath, reportPayload)
    const writtenStat = await stat(evidencePath)
    const writtenBody = await readFile(evidencePath, 'utf8')
    const evidenceDigest = createHash('sha256').update(writtenBody, 'utf8').digest('hex')
    check('evidence', 'exclusive read-only (0444) evidence snapshot written without overwriting existing path',
      (writtenStat.mode & 0o777) === EVIDENCE_MODE && evidenceWritten.bytes <= MAX_EVIDENCE_BYTES,
      `path=${evidencePath}, bytes=${evidenceWritten.bytes}, sha256=${evidenceDigest.slice(0, 12)}`)
  } catch (error) {
    check('evidence', 'exclusive read-only evidence snapshot written', false, error.code ?? error.message)
  }
}

const failed = results.filter((r) => !r.ok)

if (asJson) {
  console.log(JSON.stringify({
    ok: failed.length === 0,
    checks: results.length,
    passed: results.length - failed.length,
    failed: failed.length,
    ...reportPayload,
    ...(evidenceWritten ? { evidence: evidenceWritten } : {}),
    results,
  }, null, 2))
} else {
  for (const r of results) {
    console.log(`${r.ok ? 'PASS' : 'FAIL'} [${r.scope}] ${r.name}${r.detail ? ` — ${r.detail}` : ''}`)
  }
  console.log('\n=== #97 scripted-provider benchmark on the #101 path (measured) ===')
  console.log('Provider: Pi Durable fauxProvider (scripted turns). Driver: this process, calling the Task ledger directly.')
  console.log('Git: real local commits and merge --no-ff integration in scratch repos. Nothing pushed; no merge/deploy authority.')
  console.log('| Metric | Before (scripted legacy Orchestrator) | After (declarative plan on #101) |')
  console.log('| --- | --- | --- |')
  console.log(`| Coordination-only model turns (scripted) | ${beforeMetrics.orchestratorModelTurns} (initial submission + ${beforeMetrics.orchestratorWakes} wakes) | ${afterMetrics.orchestratorModelTurns} |`)
  console.log(`| Persistent orchestrator executions (measured per pod ledger) | ${beforeMetrics.persistentOrchestratorExecutions} | ${afterMetrics.persistentOrchestratorExecutions} |`)
  console.log(`| Handoff latency (assignment -> 1st active child) | ${beforeMetrics.handoffLatencyMs} ms | ${afterMetrics.handoffLatencyMs} ms |`)
  console.log(`| Total workload executions completed | ${beforeMetrics.workloadExecutions} | ${afterMetrics.workloadExecutions} (11-step plan + 3-step remediation, orig integrate kept blocked) |`)
  console.log(`| Integrated commits (merge --no-ff) | ${beforeMetrics.integration?.integrated?.length ?? 0} reviewed, commit ${String(beforeMetrics.integration?.commit ?? 'none').slice(0, 10)} | ${afterMetrics.integration?.integrated?.length ?? 0} reviewed, commit ${String(afterMetrics.integration?.commit ?? 'none').slice(0, 10)} (rejected impl-3 never merged) |`)
  console.log(`| Max concurrent active workers (cap=${MAX_RUNNING}) | ${beforeMetrics.maxConcurrentRunning}/${MAX_RUNNING} (${beforeMetrics.maxSlotsHeld} slots held incl. parent) | ${afterMetrics.maxConcurrentRunning}/${MAX_RUNNING} (${afterMetrics.maxSlotsHeld} slots held) |`)
  console.log(`| Interactive turn served while 2/2 busy | ${beforeMetrics.interactiveTurnServedWhileBusy} (${fmtOpt(beforeMetrics.interactiveTurnMs, ' ms')}) | ${afterMetrics.interactiveTurnServedWhileBusy} (${fmtOpt(afterMetrics.interactiveTurnMs, ' ms')}) |`)
  console.log(`| Scoped exceptions on no_go verdict | ${fmtNotInjected(beforeMetrics.scopedExceptions)} | ${afterMetrics.scopedExceptions} (deduplicated, merge=false/deploy=false) |`)
  console.log(`| Duplicate effects, one completion delivered twice (matched) | ${beforeMetrics.duplicateEffects} | ${afterMetrics.duplicateEffects} |`)
  console.log(`| Same completion delivered twice through the arm's own receipt path | ${beforeMetrics.deliveryReplay.attempts} attempts over ${beforeMetrics.deliveryReplay.outcomes} completions, ${beforeMetrics.deliveryReplay.committedBefore}->${beforeMetrics.deliveryReplay.committedAfter} committed receipts (${beforeMetrics.deliveryReplay.mechanism}) | ${afterMetrics.deliveryReplay.attempts} attempts over ${afterMetrics.deliveryReplay.outcomes} completion, ${afterMetrics.deliveryReplay.committedBefore}->${afterMetrics.deliveryReplay.committedAfter} committed event (${afterMetrics.deliveryReplay.mechanism}) |`)
  console.log(`| Board-only fault scenarios (after arm only; never compared with legacy) | n/a (not injected) | cold restart duplicate writes ${afterMetrics.boardFaultScenarios.coldRestart.boardDuplicateWrites}, stale-claim duplicate writes ${afterMetrics.boardFaultScenarios.staleClaim.boardDuplicateWrites} |`)
  console.log(`| Lost outcomes | ${fmtNotInjected(beforeMetrics.lostOutcomes)} | ${afterMetrics.lostOutcomes} |`)
  console.log('\nWall clock is a runtime bound, NOT a speed comparison: the after total includes a fixed claim-lease wait and the Chromium after-run.')
  console.log(`- Before: ${beforeMetrics.wallMs} ms = workload ${beforeMetrics.wallIncludes.measuredWorkloadMs} ms + lease wait ${beforeMetrics.wallIncludes.leaseWaitMs} ms + Chromium after ${beforeMetrics.wallIncludes.browserAfterMs} ms`)
  console.log(`- After: ${afterMetrics.wallMs} ms = workload ${afterMetrics.wallIncludes.measuredWorkloadMs} ms + lease wait ${afterMetrics.wallIncludes.leaseWaitMs} ms + Chromium after ${afterMetrics.wallIncludes.browserAfterMs} ms`)
  console.log('\nCandidate custom paths for later deletion (per docs/board-migration.md gates; none deleted here):')
  for (const entry of CANDIDATE_CUSTOM_PATHS) {
    console.log(`- ${entry.path} -> ${entry.replacement} (gate: ${entry.gate})`)
  }
  console.log(`\nbenchmark-97: ${results.length - failed.length} passed, ${failed.length} failed`)
  if (keep) console.log(`scratch kept: ${scratch.join(' ')}`)
  if (evidenceWritten) console.log(`evidence: ${evidenceWritten.path} (${evidenceWritten.bytes} bytes, mode ${evidenceWritten.mode.toString(8)})`)
}

process.exitCode = failed.length === 0 ? 0 : 1
