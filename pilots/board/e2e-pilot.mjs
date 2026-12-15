// Isolated #101 end-to-end two-agent shared Board pilot with Chromium workspace inspection (no CLI).
//
//   node e2e-pilot.mjs [--json] [--keep]
//
// Drives:
//   * real pinned `@vercel/board@0.75.0` over loopback HTTP (`server.mjs`),
//   * two separate personal Manolo pods (`ada` and `grace`), each with its own `openTaskStore`
//     SQLite ledger (`src/task-store.mjs`) and its own Pi Durable `Harness` (`@earendil-works/pi-durable`),
//   * real `src/authority.mjs` Ed25519 signed admission verification,
//   * real `cancel-finish-receipts.mjs` / `admission-receipts.mjs` reconciliation,
//   * per-principal read-only `card-viewer.mjs` HTTP servers inspected in headless Chromium (no CLI).
//
// Standalone opt-in pilot only: no `src/`, `web/`, or Helm chart runtime path imports it, and shared
// Board dispatch remains disabled in production.
import { execFileSync } from 'node:child_process'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentSystemPrompt, getCurrentTools } from '@earendil-works/pi-ai'
import { Harness, configure, createRegistry, defineDocFamily, defineExtension, defineTool } from '@earendil-works/pi-durable'
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node'
import { basic, builtDir, launchWorker, startRelay } from '../../fixtures/workspace-freshness.mjs'
import { finishTurn, preparePublicFinish } from './public-finish.mjs'
import { workspaceChromium } from '../../fixtures/workspace-chromium.mjs'
import { createAdmission } from '../../src/authority.mjs'
import { openTaskStore } from '../../src/task-store.mjs'
import { blueprintSnapshot, loadWorkBlueprints, sealBlueprintSnapshot, verifyBlueprintSnapshot } from '../../src/work-blueprints.mjs'
import { admissionOperationId, boardAdmissionRequestId, openAdmissionReceipts, reconcileClaimAdmission } from './admission-receipts.mjs'
import {
  BLUEPRINT_LABEL,
  SCHEMA_NAME,
  SCHEMA_VERSION,
  assignmentBlockText,
  assignmentDefinition,
  blueprintLabel,
  resolveFixturePin,
} from './assignment-metadata.mjs'
import {
  ledgerOutcomeFromTask,
  openCancelFinishReceipts,
  reconcileOutcome,
} from './cancel-finish-receipts.mjs'
import { startCardViewer } from './card-viewer.mjs'
import { newTokens, startBoard } from './server.mjs'

const args = new Set(process.argv.slice(2))
const keep = args.has('--keep')
const asJson = args.has('--json')

const CHANNEL = 'private/plan'
const CHANNEL_S3 = 'private/plan-s3'
const BOARD_MAIN = 'team'
const BOARD_S3 = 'pilot-board:e2e-s3'
const ADA = 'pilot:user:ada'
const GRACE = 'pilot:user:grace'
const MALLORY = 'pilot:user:mallory'

const IDENTITIES = Object.freeze({
  agents: Object.freeze([ADA, GRACE]),
  actors: Object.freeze(['pilot:user:ada+impl', 'pilot:user:ada+review', 'pilot:user:grace+impl']),
})

const MARKERS = Object.freeze({
  prompt: 'PRIVATE-PROMPT-MARKER',
  tools: 'PRIVATE-TOOL-MARKER',
  repository: 'PRIVATE-REPOSITORY-MARKER',
  workspace: '/home/ada/.ssh/id_ed25519',
  credential: 'PRIVATE-CREDENTIAL-MARKER',
})

const TaskExecution = defineDocFamily({
  kind: 'manolo.e2e-execution',
  scope: 'session',
  version: 1,
  family: true,
  initial: () => ({}),
  checkpointWhen: () => true,
})

const results = []
const scratch = []
const resources = []
const visited = []

function track(label, close, group = 'run') {
  const entry = { label, group, close, closed: false }
  resources.push(entry)
  return entry
}

async function closeTracked(group) {
  const failures = []
  for (const entry of [...resources].reverse()) {
    if (entry.closed || (group !== undefined && entry.group !== group)) continue
    entry.closed = true
    try {
      await entry.close()
    } catch (error) {
      failures.push(`${entry.label}: ${error?.name ?? 'Error'}: ${error?.message ?? ''}`)
    }
  }
  return failures
}

const alive = (group) => resources.filter((entry) => !entry.closed && (group === undefined || entry.group === group))

function check(scope, name, ok, detail) {
  results.push({ scope, name, ok: Boolean(ok), ...(detail === undefined ? {} : { detail: String(detail).slice(0, 700) }) })
}

async function scenario(name, body) {
  try {
    await body()
  } catch (error) {
    check(name, 'scenario ran to the end', false, error.stack ?? error)
  }
}

async function scratchDir(name) {
  const dir = await mkdtemp(join(tmpdir(), `manolo-e2e-${name}-`))
  scratch.push(dir)
  return dir
}

async function until(predicate, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await predicate()
    if (value) return value
    await sleep(15)
  }
  throw new Error(`Timed out waiting for: ${label}`)
}

function catalog({ model = 'manolo-default', thinkingLevel = 'medium' } = {}) {
  return {
    blueprints: {
      impl: {
        description: 'Implement a change with the repository tools',
        instructions: `Implement the change. ${MARKERS.prompt}`,
        tools: ['read', 'write', 'edit', 'bash', 'finish', MARKERS.tools],
        repository: { name: 'manolo', remote: `git@example.invalid:${MARKERS.repository}/manolo.git`, base: 'main' },
        profile: 'standard',
        workspace: MARKERS.workspace,
      },
      review: {
        description: 'Review a change without editing it',
        instructions: `Review the diff. ${MARKERS.prompt} review`,
        tools: ['read', 'bash', 'finish'],
        profile: 'deep',
      },
    },
    profiles: {
      standard: { id: 'standard', description: 'Default Task profile', provider: 'model-proxy', model, thinkingLevel },
      deep: { id: 'deep', description: 'Review profile', provider: 'model-proxy', model: 'manolo-review', thinkingLevel: 'high' },
    },
  }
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
  const counter = { posts: 0, claims: 0, completes: 0, cancels: 0, reads: 0 }
  const call = async (who, method, path, body, headers = {}) => {
    const running = getRunning()
    if (method === 'GET') counter.reads += 1
    if (method === 'POST') {
      counter.posts += 1
      if (String(path).includes('/claim')) counter.claims += 1
      if (String(path).includes('/complete')) counter.completes += 1
      if (String(path).includes('/cancel')) counter.cancels += 1
    }
    const response = await fetch(`${running.url}${path}`, {
      method,
      headers: { authorization: `Bearer ${running.tokens[who]}`, 'content-type': 'application/json', ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const text = await response.text()
    let json
    try {
      json = JSON.parse(text)
    } catch {
      json = { text }
    }
    return { status: response.status, json }
  }
  return {
    counter,
    call,
    async readTask(taskId, who = 'ada') {
      const answer = await call(who, 'GET', `/messages/${taskId}`)
      const message = answer.json?.message
      if (!message?.task) return undefined
      return { id: message.id, ...message.task }
    },
    async readEvents(who = 'ada', channel = CHANNEL) {
      const answer = await call(who, 'GET', `/events?channel=${encodeURIComponent(channel)}&after=0`)
      return answer.json?.events ?? []
    },
  }
}

async function setupChannel(call, channel, { graceCan = ['read', 'post', 'label'] } = {}) {
  const ada = await call('ada', 'POST', '/grants', { principals: [{ kind: 'user', userId: 'ada' }], can: { [`${channel}/`]: 'all' } })
  const grace = await call('ada', 'POST', '/grants', { principals: [{ kind: 'user', userId: 'grace' }], can: { [`${channel}/`]: graceCan } })
  const deny = await call('ada', 'POST', '/grants', { principals: [{ kind: 'everyone' }], can: { [`${channel}/`]: [] } })
  const created = await call('ada', 'POST', '/channels', { path: channel })
  const schema = await call('ada', 'POST', '/schemas', {
    name: SCHEMA_NAME,
    version: SCHEMA_VERSION,
    description: 'The assignment a Manolo worker pinned for a Board task.',
    schema: assignmentDefinition(),
  })
  return {
    ok: ada.status === 200 && grace.status === 200 && deny.status === 200 && created.status === 201 && [200, 201].includes(schema.status),
    graceGrantId: grace.json?.grant?.id,
    statuses: `${ada.status}/${grace.status}/${deny.status}/${created.status}/${schema.status}`,
  }
}

const eventsOfType = (events, taskId, type) => (Array.isArray(events) ? events : [])
  .filter((event) => event?.type === type && String(event?.payload?.id) === String(taskId))

async function initGitRepo(dir, authorName = 'ada') {
  const git = (argv) => execFileSync('git', argv, { cwd: dir, encoding: 'utf8' }).trim()
  git(['init', '-b', 'main'])
  git(['config', 'user.name', authorName])
  git(['config', 'user.email', `${authorName}@example.invalid`])
  await writeFile(join(dir, 'README.md'), '# Pilot repo\n')
  git(['add', 'README.md'])
  git(['commit', '-q', '-m', 'initial commit'])
  const baseSha = git(['rev-parse', 'HEAD'])
  return { dir, baseSha }
}

function extractGitCommitFromEntries(entries) {
  for (const entry of entries ?? []) {
    for (const msg of entry.model ?? []) {
      if (msg?.role === 'toolResult' && msg?.toolName === 'git_commit') {
        const text = msg.content?.find((c) => c?.type === 'text')?.text
        if (text) {
          try {
            const parsed = JSON.parse(text)
            if (/^[0-9a-f]{40}$/.test(parsed?.commit ?? '') && /^[0-9a-f]{40}$/.test(parsed?.base ?? '')) {
              return parsed
            }
          } catch {
            // ignore non-JSON tool output
          }
        }
      }
    }
  }
  return null
}

/**
 * Signed admission gate backed directly by `src/authority.mjs`.
 * Delegates missing/malformed, tampered, and wrong-owner/agent tokens to `verifier.verify(...)`
 * without pre-check short-circuits, throwing 403 on any refusal.
 */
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

async function drainBrowserCleanups(cleanups) {
  for (const fn of cleanups.splice(0).reverse()) await fn()
}

/**
 * Opens an isolated personal Manolo pod with its own Task ledger (`src/task-store.mjs`),
 * Pi Durable `Harness`, receipt stores, and `fauxProvider` tools.
 */
async function openPersonalPod(dir, {
  ownerName,
  maxRunningTasks = 2,
  gitRepoDir = null,
  holdGate = null,
  onHoldEntered = null,
  group = 'run',
} = {}) {
  const tasksPath = join(dir, 'tasks.sqlite')
  const piPath = join(dir, 'pi.sqlite')
  const admissionsPath = join(dir, 'admissions.sqlite')
  const outcomesPath = join(dir, 'outcomes.sqlite')

  const modelCalls = []
  let gitCommitSeq = 0
  const faux = fauxProvider({
    provider: 'manolo-pilot',
    models: [{ id: 'pilot-model', name: 'pilot-model', reasoning: false, input: ['text'] }],
  })
  const provider = { ...faux.provider }
  const respond = async ({ messages }) => {
    const last = messages.findLast((m) => m.role === 'user')
    const text = typeof last?.content === 'string'
      ? last.content
      : (last?.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('\n')
    const toolResults = messages.filter((m) => m.role === 'toolResult')
    if (text.includes('HOLD_LIVE') && toolResults.length === 0) {
      return fauxAssistantMessage(fauxToolCall('live_hold', {}), { stopReason: 'toolUse' })
    }
    if (text.includes('GIT_COMMIT') && toolResults.length === 0) {
      gitCommitSeq += 1
      return fauxAssistantMessage(
        fauxToolCall('git_commit', { file: `work-${ownerName}-${gitCommitSeq}.txt`, content: `verified work #${gitCommitSeq} by ${ownerName}\n` }),
        { stopReason: 'toolUse' },
      )
    }
    return fauxAssistantMessage(`Completed by ${ownerName}: ${text.slice(0, 60)}`)
  }
  for (const method of ['stream', 'streamSimple']) {
    provider[method] = (...rest) => {
      const [model, request] = rest
      modelCalls.push({ model: model.id, provider: model.provider,
        instructions: getCurrentSystemPrompt(request.messages),
        tools: getCurrentTools(request.messages).map(tool => tool.name) })
      faux.appendResponses([respond])
      return faux.provider[method](...rest)
    }
  }
  const models = createModels()
  models.setProvider(provider)

  const registry = createRegistry()
  const extension = defineExtension({
    name: `pilot-e2e-tools-${ownerName}`,
    tools: [
      defineTool({
        name: 'git_commit',
        callers: ['model'],
        replay: 'unsafe',
        description: 'Write a verified file and commit it to the local git repository',
        parameters: {
          type: 'object',
          properties: { file: { type: 'string' }, content: { type: 'string' } },
          required: ['file', 'content'],
          additionalProperties: false,
        },
        execute: async ({ file, content }) => {
          if (!gitRepoDir) throw new Error('gitRepoDir not configured')
          const base = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: gitRepoDir, encoding: 'utf8' }).trim()
          await writeFile(join(gitRepoDir, file), content)
          execFileSync('git', ['add', file], { cwd: gitRepoDir, encoding: 'utf8' })
          execFileSync('git', ['commit', '-q', '-m', `verified change in ${file}`], { cwd: gitRepoDir, encoding: 'utf8' })
          const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: gitRepoDir, encoding: 'utf8' }).trim()
          return { output: [{ type: 'text', text: JSON.stringify({ commit, base }) }] }
        },
      }),
      defineTool({
        name: 'live_hold',
        callers: ['model'],
        replay: 'unsafe',
        description: 'Hold Pi submission open until released or aborted',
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
    ],
  })
  registry.install(extension)

  const pod = {
    ownerName,
    scope: `pilot:scope:${ownerName}`,
    dir,
    tasksPath,
    piPath,
    admissionsPath,
    outcomesPath,
    modelCalls,
    models,
    model: { provider: 'manolo-pilot', modelId: 'pilot-model' },
    registry,
    extension,
    tasksDb: undefined,
    localStore: undefined,
    harness: undefined,
    admissions: undefined,
    outcomes: undefined,
    closed: false,
    async open() {
      this.tasksDb = new DatabaseSync(tasksPath)
      this.localStore = openTaskStore(this.tasksDb, { maxRunningTasks })
      this.harness = await Harness.open(await openNodeSqliteStorage(piPath), { models: this.models, registry: this.registry }, context)
      this.harness.resume()
      this.admissions = openAdmissionReceipts(admissionsPath)
      this.outcomes = openCancelFinishReceipts(outcomesPath)
      this.closed = false
      return this
    },
    async close() {
      if (this.closed) return
      this.closed = true
      this.admissions?.close()
      this.admissions = undefined
      this.outcomes?.close()
      this.outcomes = undefined
      if (this.harness) {
        await this.harness.close(context).catch(() => {})
        this.harness = undefined
      }
      try {
        this.tasksDb?.close()
      } catch {
        // already closed
      }
      this.tasksDb = undefined
      this.localStore = undefined
    },
  }
  track(`pod:${ownerName} ${dir}`, () => pod.close(), group)
  await pod.open()
  return pod
}

function makeEnsureConversation(pod, snapshot) {
  // The pilot drives the lifecycle directly; only registered tools that
  // are also explicitly pinned may be offered on the signed turn.
  const pin = snapshot && verifyBlueprintSnapshot(snapshot)
  if (pin && (pin.profile?.model !== pod.model.modelId || pin.profile.provider !== pod.model.provider)) {
    throw new Error('Pilot cannot serve this model pin')
  }
  const tools = pod.extension.tools.filter(tool => !pin || pin.tools.includes(tool.name))
  return async ({ localTask, executionId }) => {
    const existing = await pod.harness.snapshot(TaskExecution, localTask.id, context)
    if (existing?.executionId === executionId && existing.conversationId !== undefined) {
      return existing.conversationId
    }
    return await pod.harness.commit(async (tx) => {
      const { id } = await tx.createConversation({ ownership: { kind: 'ownerless' } })
      await configure(tx, id, {
        model: pod.model,
        instructions: pin?.instructions ?? `Execute ${pod.ownerName}'s Task safely.`,
        extensions: { add: [pod.extension] },
        tools, modelTools: tools,
      })
      Object.assign(await tx.doc(TaskExecution, localTask.id, null), {
        taskId: localTask.id,
        executionId,
        conversationId: id,
      })
      return id
    }, context)
  }
}

async function runPiTaskInPod(pod, {
  title,
  input,
  key,
  blueprint,
  blueprintSnapshot,
  profile,
  requestId,
  admission,
  now = Date.now(),
}) {
  const verifiedAdmission = verifySignedAdmission({
    verifier: admission?.verifier,
    token: admission?.token,
    turn: admission?.turn,
    expectedOwner: pod.ownerName,
    expectedAgent: pod.ownerName,
    input,
  })
  const created = pod.localStore.create({
    owner: pod.ownerName,
    agent: pod.ownerName,
    scope: pod.scope,
    originTurnId: admission.turn,
    title,
    input,
    ...(blueprint ? { blueprint } : {}),
    ...(blueprintSnapshot ? { blueprintSnapshot } : {}),
    ...(profile ? { profile } : {}),
    finishRequired: true,
    key,
    now,
  })
  const claimed = pod.localStore.claim(now + 1)
  if (!claimed || claimed.id !== created.id) throw new Error(`pod ${pod.ownerName} failed to claim ${created.id}`)
  pod.localStore.beginAdmission({ taskId: created.id, executionId: claimed.execution_id, now: now + 2 })
  const ensureConversation = makeEnsureConversation(pod, blueprintSnapshot)
  const conversationId = await ensureConversation({ localTask: created, executionId: claimed.execution_id })
  const conv = await pod.harness.conversation(conversationId, context)
  const submissionId = String(await pod.harness.commit(
    (tx) => conv.admit(tx, { type: 'input', content: input, requestId, whenBusy: 'reject' }),
    context,
  ))
  pod.localStore.recordAdmission({
    taskId: created.id,
    executionId: claimed.execution_id,
    submissionId,
    sessionId: String(conversationId),
    now: now + 3,
  })
  return { taskId: created.id, executionId: claimed.execution_id, submissionId, conversationId, conv, verifiedAdmission }
}

/** Browser DOM helpers for headless Chromium workspace inspection. */
async function visit(browser, viewer, path) {
  const url = `${viewer.url}${path}`
  const answer = await browser.command('Page.navigate', { url })
  if (answer?.errorText) throw new Error(`navigation failed for ${path}: ${answer.errorText}`)
  for (let attempt = 0; attempt < 240; attempt += 1) {
    try {
      if (await browser.run('document.readyState') === 'complete' && await browser.run('location.href') === url) {
        const page = {
          path,
          viewer: viewer.url,
          href: await browser.run('location.href'),
          text: await browser.run('document.body.innerText'),
          html: await browser.run('document.documentElement.outerHTML'),
          anchors: await browser.run('[...document.querySelectorAll("a")].map((one) => one.getAttribute("href"))'),
          scripts: await browser.run('document.scripts.length'),
          frames: await browser.run('document.querySelectorAll("iframe").length'),
        }
        visited.push(page)
        return page
      }
    } catch (error) {
      if (!/context|Cannot find|Execution context/i.test(error.message)) throw error
    }
    await sleep(25)
  }
  throw new Error(`page did not finish loading: ${path}`)
}

const field = (browser, name) =>
  browser.run(`(() => { const el = document.querySelector(${JSON.stringify(`[data-field="${name}"]`)}); return el === null ? null : el.textContent.trim() })()`)
const attr = (browser, selector, name) =>
  browser.run(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); return el === null ? null : el.getAttribute(${JSON.stringify(name)}) })()`)
const count = (browser, selector) => browser.run(`document.querySelectorAll(${JSON.stringify(selector)}).length`)

async function startTrackedViewer(label, options, group = 'run') {
  const viewer = await startCardViewer(options)
  track(`viewer:${label} ${viewer.url}`, () => viewer.close(), group)
  return viewer
}

function readSnapshotFromDb(pod, taskId) {
  const row = pod.tasksDb.prepare('SELECT blueprint_id, blueprint_revision, blueprint_snapshot FROM task_ledger WHERE id=?').get(taskId)
  return row ? { ...row, snapshot: row.blueprint_snapshot ? JSON.parse(row.blueprint_snapshot) : null } : null
}

// -------------------------------------------------------------------------------------------------
// Main run
// -------------------------------------------------------------------------------------------------
const baseCatalog = catalog()
const { publicKey: relayPub, privateKey: relayPriv } = generateKeyPairSync('ed25519')
const relayAuthority = createAdmission({ publicKeys: { 'relay-1': relayPub }, privateKey: relayPriv, kid: 'relay-1' })
const adaVerifier = createAdmission({ publicKeys: { 'relay-1': relayPub } })
const graceVerifier = createAdmission({ publicKeys: { 'relay-1': relayPub } })

const mainBoardDir = await scratchDir('main-board')
const adaPodDir = await scratchDir('ada-pod')
const gracePodDir = await scratchDir('grace-pod')
const repoDir = await scratchDir('git-repo')

const tokens = newTokens(['ada', 'grace', 'mallory'])
let mainBoard
let boardMain
let adaPod
let gracePod
let viewers = {}
let browser
const browserCleanups = []

try {
  const repo = await initGitRepo(repoDir, 'ada')
  mainBoard = await launchBoard({ dir: mainBoardDir, tokens })
  boardMain = connectBoard(() => mainBoard)

  const chSetup = await setupChannel(boardMain.call, CHANNEL, { graceCan: ['read', 'post', 'label'] })
  check('setup', 'private channel, grants (ada all, grace read/post/label, everyone none) and schema created',
    chSetup.ok && Boolean(chSetup.graceGrantId), chSetup.statuses)

  adaPod = await openPersonalPod(adaPodDir, { ownerName: 'ada', maxRunningTasks: 2, gitRepoDir: repo.dir })
  gracePod = await openPersonalPod(gracePodDir, { ownerName: 'grace', maxRunningTasks: 2, gitRepoDir: repo.dir })

  const implPinRes = resolveFixturePin(baseCatalog, { agent: ADA, actor: 'pilot:user:ada+impl', blueprint: 'impl' })
  if (!implPinRes.ok) throw new Error(`fixture pin failed: ${implPinRes.code}`)
  const implPin = implPinRes.pin

  // Resolve a real worker catalog independently of the untrusted assignment
  // block. Its fixture digest is not a worker catalog revision.
  const bundle = await scratchDir('worker-catalog')
  await writeFile(join(bundle, 'IDENTITY.md'), `Implement the change cleanly. ${MARKERS.prompt}`)
  await writeFile(join(bundle, 'manifest.json'), JSON.stringify({
    version: 1,
    profiles: { standard: {
      description: 'Pilot Task profile', provider: adaPod.model.provider, model: adaPod.model.modelId,
    } },
    blueprints: { impl: {
      description: 'Implement a change', role: 'task', files: ['IDENTITY.md'], profile: 'standard',
      tools: ['git_commit', 'report_progress', 'post_inbox', 'finish'],
    } },
  }))
  const recipe = loadWorkBlueprints(undefined, { dir: bundle }).blueprints.get('impl')
  const implSnapshot = sealBlueprintSnapshot({ ...blueprintSnapshot(recipe), catalogRevision: recipe.revision })
  verifyBlueprintSnapshot(implSnapshot)

  // Shared context for Scenario 1 -> Scenario 2 -> Chromium inspection
  let task1Id
  let op1
  let commit1Sha
  let base1Sha
  let localTask1Id
  let contributorBase

  // -----------------------------------------------------------------------------------------------
  // Scenario 1: End-to-end File -> Claim -> Execute -> Verify -> Publish -> Inspect in Chromium
  // -----------------------------------------------------------------------------------------------
  await scenario('scenario-1-e2e', async () => {
    const scope = 's1-e2e'
    const filed = await boardMain.call('ada', 'POST', '/tasks', {
      channel: CHANNEL,
      text: 'implement verified shared change',
      labels: blueprintLabel('impl'),
      for: 'pilot:user:ada+impl',
    })
    task1Id = filed.json?.task?.id
    const blockText = assignmentBlockText(implPin, { catalog: baseCatalog, identities: IDENTITIES })
    const blockPost = blockText.ok
      ? await boardMain.call('ada', 'POST', '/messages', { re: task1Id, text: blockText.text })
      : { status: 0 }
    check(scope, 'ada files shared task with blueprint:impl, manolo.assignment@1 block and target actor',
      filed.status === 201 && blockPost.status === 201 && filed.json.task?.task?.owner === ADA && filed.json.task?.task?.for === 'pilot:user:ada+impl',
      `task=${task1Id}, statuses=${filed.status}/${blockPost.status}`)

    // Ada claims on the Board and verifies granted expiry
    const claimedBoard = await boardMain.call('ada', 'POST', `/tasks/${task1Id}/claim`, { lease: 300 }, { 'x-board-profile': 'impl' })
    const claim = claimedBoard.json?.claim
    const untilMs = Date.parse(claim?.until ?? '')
    check(scope, 'ada claims shared task as pilot:user:ada+impl with finite future granted expiry',
      claimedBoard.status === 200 && claim?.epoch === 1 && claimedBoard.json.task?.task?.claim?.actor === 'pilot:user:ada+impl'
        && Number.isFinite(untilMs) && untilMs > Date.now() + 200_000,
      `epoch=${claim?.epoch}, actor=${claimedBoard.json.task?.task?.claim?.actor}, until=${claim?.until}`)

    // Manolo Ed25519 signed admission (`src/authority.mjs`) verified inside runPiTaskInPod before local create/Pi admit
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    const grant = {
      instance: randomBytes(32).toString('hex'), board: BOARD_MAIN, channel: CHANNEL,
      id: task1Id, epoch: claim.epoch, assigned: 'pilot:user:ada+impl', agent: 'ada', actor: 'implementer',
      base: repo.baseSha, snapshot: implSnapshot,
      publicPin: { blueprint: 'impl', profile: 'standard', model: 'pilot-model' },
    }
    const turnId = finishTurn(grant)
    const turnInput = `GIT_COMMIT implement verified shared change for ${task1Id}`
    const signedToken = relayAuthority.mint({ turn: turnId, owner: 'ada', agent: 'ada', input: turnInput })
    const now = Date.now()
    const piRun = await runPiTaskInPod(adaPod, {
      title: 'implement verified shared change',
      input: turnInput,
      key: `s1:${task1Id}`,
      blueprint: { id: 'impl', revision: implSnapshot.revision, catalogRevision: recipe.revision },
      blueprintSnapshot: implSnapshot,
      profile: implSnapshot.profile,
      requestId: turnId,
      admission: { verifier: adaVerifier, token: signedToken, turn: turnId },
      now,
    })
    check(scope, 'ada verifies relay Ed25519 signed admission via src/authority.mjs before local execution',
      piRun.verifiedAdmission.ok === true && piRun.verifiedAdmission.owner === 'ada' && piRun.verifiedAdmission.kid === 'relay-1',
      `${piRun.verifiedAdmission.owner}/${piRun.verifiedAdmission.kid}`)
    localTask1Id = piRun.taskId
    await piRun.conv.waitForIdle(context)
    const served = adaPod.modelCalls
    const servedPin = served.length > 0 && served.every(call =>
      call.model === implSnapshot.profile.model && call.provider === implSnapshot.profile.provider
      && call.instructions?.includes(implSnapshot.instructions)
      && call.tools.length === 1 && call.tools[0] === 'git_commit')
    check(scope, 'actual Pi requests use pinned instructions, model and only the permitted pilot tool', servedPin,
      served.map(call => [call.model, call.provider, Boolean(call.instructions?.includes(implSnapshot.instructions)), call.tools].join('/')))
    if (!servedPin) throw new Error('Refusing to sign an unserved pin')
    const entries = (await piRun.conv.entries({ order: 'ascending' }, 50, undefined, context)).items
    const parsedGit = extractGitCommitFromEntries(entries)
    commit1Sha = parsedGit?.commit
    base1Sha = parsedGit?.base

    const commitCount = Number(execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd: repo.dir, encoding: 'utf8' }).trim())
    check(scope, 'ada executes Pi Durable turn producing a real git handoff commit',
      /^[0-9a-f]{40}$/.test(commit1Sha ?? '') && /^[0-9a-f]{40}$/.test(base1Sha ?? '')
        && commit1Sha !== base1Sha && base1Sha === repo.baseSha && commitCount === 2,
      `base=${String(base1Sha).slice(0, 10)} commit=${String(commit1Sha).slice(0, 10)} count=${commitCount}`)

    adaPod.localStore.acceptFinish({
      taskId: localTask1Id,
      executionId: piRun.executionId,
      submissionId: piRun.submissionId,
      summary: 'Verified handoff commit ready.',
      evidence: { commit: commit1Sha, base: base1Sha },
      key: `s1:finish:${localTask1Id}`,
      now: now + 10,
    })
    adaPod.localStore.settle({
      taskId: localTask1Id,
      executionId: piRun.executionId,
      submissionId: piRun.submissionId,
      outcome: 'done',
      summary: 'Verified handoff commit ready.',
      key: `s1:done:${localTask1Id}`,
      now: now + 11,
    })
    const localDone = adaPod.localStore.get(adaPod.scope, localTask1Id)
    const storedPin = readSnapshotFromDb(adaPod, localTask1Id)
    check(scope, 'ada local ledger finishes with verified commit/base and pinned Blueprint snapshot',
      localDone?.status === 'done' && localDone.handoff?.commit === commit1Sha && localDone.handoff?.base === base1Sha
        && storedPin?.blueprint_revision === implSnapshot.revision && verifyBlueprintSnapshot(storedPin.snapshot).revision === implSnapshot.revision,
      `status=${localDone?.status}, rev=${String(storedPin?.blueprint_revision).slice(0, 12)}`)

    // Publish verified result through `cancel-finish-receipts.mjs` (`reconcileOutcome`)
    op1 = preparePublicFinish({
      db: adaPod.tasksDb, receipts: adaPod.outcomes, grant, attempt: piRun, privateKey, repo: repo.dir,
    })
    const reconcile = () => reconcileOutcome(adaPod.outcomes, op1.operationId, {
      board: BOARD_MAIN,
      readTask: () => boardMain.readTask(task1Id),
      readEvents: () => boardMain.readEvents('ada', CHANNEL),
      readLedgerOutcome: async () => ledgerOutcomeFromTask(adaPod.localStore.get(adaPod.scope, localTask1Id), {
        executionId: piRun.executionId,
        submissionId: piRun.submissionId,
        externalEffectCommitted: true,
        claimGeneration: 1,
        boardEpoch: claim.epoch,
      }),
      publishOutcome: async (_rec, { resultText }) => {
        await boardMain.call('ada', 'POST', `/tasks/${task1Id}/complete`, { epoch: claim.epoch, token: claim.token, result: resultText }, { 'x-board-profile': 'impl' })
        throw new Error('dropped completion acknowledgement')
      },
      now: Date.now(),
    })
    const lost = await reconcile()
    adaPod.outcomes.close()
    adaPod.outcomes = openCancelFinishReceipts(adaPod.outcomesPath)
    const pubRes = await reconcile()
    const expectedOutcome = op1.signedResult
    const afterPub = await boardMain.readTask(task1Id)
    check(scope, 'signed completion survives lost acknowledgement and receipt restart without a second write',
      lost.reason === 'outcome-publish-unknown' && boardMain.counter.completes === 1
        && pubRes.state === 'published' && pubRes.reason === 'proved-by-read'
        && ![commit1Sha, base1Sha, piRun.executionId, localTask1Id].some(value => expectedOutcome.includes(value))
        && afterPub?.state === 'completed' && afterPub?.result === expectedOutcome,
      `${pubRes.state}/${pubRes.reason}, boardState=${afterPub?.state}`)

    // Grace posts a contributor reply in the shared thread -> leadership & pinned snapshot unchanged
    const reply = await boardMain.call('grace', 'POST', '/messages', { re: task1Id, text: 'Contributor note: verified commit looks solid.' })
    const afterReply = await boardMain.readTask(task1Id)
    const eventsAfterReply = await boardMain.readEvents('ada', CHANNEL)
    const completedEvents = eventsOfType(eventsAfterReply, task1Id, 'task.completed')
    const pinAfterReply = readSnapshotFromDb(adaPod, localTask1Id)
    check(scope, 'contributor reply leaves leadership, completed outcome, and ada pinned snapshot unchanged',
      reply.status === 201 && reply.json?.message?.by?.principal === GRACE
        && afterReply?.state === 'completed' && afterReply?.result === expectedOutcome && afterReply?.epoch === 1
        && completedEvents.length === 1 && completedEvents[0]?.payload?.by?.actor === 'pilot:user:ada+impl'
        && pinAfterReply?.blueprint_revision === implSnapshot.revision,
      `reply=${reply.status}, events=${completedEvents.length}, by=${completedEvents[0]?.payload?.by?.actor}`)

    // The production reader sees the sealed worker pin, not the separate
    // assignment fixture in the thread. No worker lookup or private link.
    const cleanup = { after: fn => track('contributor fixture', fn) }
    const stop = child => {
      const closed = once(child, 'close')
      track('wait for contributor process', async () => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
        await closed
      })
    }
    const personal = builtDir && launchWorker(cleanup, await scratchDir('browser-owner'))
    if (personal) stop(personal.child)
    const { base, child } = await startRelay(cleanup, {
      workerUrl: personal ? await personal.url() : 'http://127.0.0.1:1',
      workAgents: personal ? ['primary'] : [], env: { READER: tokens.grace },
      sharedBoards: { team: {
        url: mainBoard.url, channel: CHANNEL, blueprints: ['impl', 'review'], actors: { [grant.assigned]: grant.actor },
        readers: { owner: { principal: GRACE, tokenEnv: 'READER' } },
        verification: { instance: grant.instance, publishers: [{
          actor: grant.actor, agent: grant.agent, publicKey: publicKey.export({ format: 'jwk' }).x,
          pins: [grant.publicPin],
        }] },
      } },
    })
    stop(child)
    contributorBase = base
    const read = async suffix => (await fetch(base + '/api/shared/team/tasks' + suffix, { headers: basic })).json()
    const list = await read('?state=completed&blueprint=impl')
    const detail = await read('/' + task1Id)
    const proof = detail.task?.verified
    check(scope, 'Grace verifies the exact sealed Pi pin through both narrowed production reads',
      proof?.revision === storedPin.blueprint_revision && proof?.catalogRevision === implSnapshot.catalogRevision
        && proof.revision !== implPin.assignment.revision && proof.outcome === 'passed'
        && proof.agent === 'ada' && proof.actor === grant.actor && proof.model === adaPod.model.modelId
        && list.tasks.length === 1 && JSON.stringify(list.tasks[0]) === JSON.stringify(detail.task),
      `verified=${Boolean(proof)}`)

    // Start per-principal read-only card-viewer HTTP servers and open headless Chromium (no CLI)
    viewers.ada = await startTrackedViewer('ada', {
      url: mainBoard.url,
      token: tokens.ada,
      principal: ADA,
      channel: CHANNEL,
      pins: { [task1Id]: implPin },
      catalog: baseCatalog,
      identities: IDENTITIES,
    })
    viewers.grace = await startTrackedViewer('grace', {
      url: mainBoard.url,
      token: tokens.grace,
      principal: GRACE,
      channel: CHANNEL,
      pins: {},
      catalog: baseCatalog,
      identities: IDENTITIES,
    })
    viewers.mallory = await startTrackedViewer('mallory', {
      url: mainBoard.url,
      token: tokens.mallory,
      principal: MALLORY,
      channel: CHANNEL,
      pins: {},
      catalog: baseCatalog,
      identities: IDENTITIES,
    })

    track('chromium browser', () => drainBrowserCleanups(browserCleanups))
    browser = await workspaceChromium({ after: (fn) => browserCleanups.push(fn) })

    // Ada's Chromium workspace inspection
    const adaCard = await visit(browser, viewers.ada, `/card/${task1Id}`)
    check(scope, 'Chromium (ada): sees completed task card, resolved revision/model, verified outcome and thread link',
      adaCard.text.includes('implement verified shared change')
        && await field(browser, 'state') === 'completed'
        && await field(browser, 'resolved-blueprint') === 'impl'
        && await field(browser, 'resolved-revision') === implPin.assignment.revision
        && await field(browser, 'model-profile') === 'standard'
        && await field(browser, 'model') === 'manolo-default'
        && await field(browser, 'blueprint-agreement') === 'agree (impl)'
        && await field(browser, 'outcome') === expectedOutcome
        && adaCard.anchors.length === 1 && adaCard.anchors[0] === `/card/${task1Id}/thread`,
      `state=${await field(browser, 'state')}, model=${await field(browser, 'model')}`)

    const adaThread = await visit(browser, viewers.ada, `/card/${task1Id}/thread`)
    check(scope, 'Chromium (ada): thread displays assignment block and grace reply',
      adaThread.text.includes('Contributor note: verified commit looks solid.')
        && await count(browser, '[data-block="manolo.assignment@1"]') === 1,
      `messages=${await count(browser, 'article[data-message]')}`)

    // Grace's Chromium workspace inspection (strictly reported metadata + outcome + thread, zero private trace/prompt)
    const graceCard = await visit(browser, viewers.grace, `/card/${task1Id}`)
    const graceLeaks = [MARKERS.prompt, MARKERS.tools, MARKERS.repository, MARKERS.workspace, MARKERS.credential, tokens.ada, tokens.grace]
      .filter((needle) => graceCard.html.includes(needle) || graceCard.text.includes(needle))
    check(scope, 'Chromium (grace): sees reported-only metadata, shared outcome and thread link with zero private details',
      await field(browser, 'state') === 'completed'
        && await field(browser, 'outcome') === expectedOutcome
        && await field(browser, 'reported-blueprint') === 'impl'
        && await field(browser, 'reported-revision') === implPin.assignment.revision
        && await count(browser, '[data-note="reported-only"]') === 1
        && String(await field(browser, 'pin')).startsWith('none:')
        && await count(browser, '[data-unavailable="blueprint"]') === 1
        && await count(browser, '[data-unavailable="execution"]') === 1
        && await count(browser, '[data-unavailable="trace"]') === 1
        && graceCard.anchors.length === 1 && graceCard.anchors[0] === `/card/${task1Id}/thread`
        && graceLeaks.length === 0,
      `leaks=${graceLeaks.length}, anchors=${graceCard.anchors.join(',')}`)

    const graceThread = await visit(browser, viewers.grace, `/card/${task1Id}/thread`)
    check(scope, 'Chromium (grace): thread shows shared outcome context and unavailable execution/trace links',
      graceThread.text.includes('Contributor note: verified commit looks solid.')
        && await count(browser, '[data-unavailable="trace"]') === 1
        && !graceThread.html.includes(MARKERS.prompt),
      `messages=${await count(browser, 'article[data-message]')}`)
  })

  // -----------------------------------------------------------------------------------------------
  // Scenario 2: Fail-Closed Access, Revocation, Narrowed Proxy, Missing Admission & Forged Metadata
  // -----------------------------------------------------------------------------------------------
  await scenario('scenario-2-fail-closed', async () => {
    const scope = 's2-fail-closed'

    // 2a. Mallory (non-member) denied on Board reads/writes AND in Chromium viewer
    const malListApi = await boardMain.call('mallory', 'GET', `/messages?channel=${CHANNEL}`)
    const malMsgApi = await boardMain.call('mallory', 'GET', `/messages/${task1Id}`)
    const malPostApi = await boardMain.call('mallory', 'POST', '/messages', { channel: CHANNEL, text: 'intrusion' })
    const malClaimApi = await boardMain.call('mallory', 'POST', `/tasks/${task1Id}/claim`, { lease: 300 })
    check(scope, 'mallory (non-member) denied on Board API reads and writes',
      malListApi.status === 200 && (malListApi.json?.messages?.length ?? -1) === 0
        && malMsgApi.status === 404 && malMsgApi.json?.error?.code === 'message_not_found'
        && malPostApi.status === 403 && [403, 404].includes(malClaimApi.status),
      `list=${malListApi.status}(${malListApi.json?.messages?.length}), get=${malMsgApi.status}, post=${malPostApi.status}, claim=${malClaimApi.status}`)

    const malListDom = await visit(browser, viewers.mallory, '/')
    const malCardDom = await visit(browser, viewers.mallory, `/card/${task1Id}`)
    check(scope, 'mallory denied in Chromium viewer with zero leaked task text or assignment metadata',
      await count(browser, 'article[data-task-id]') === 0
        && !malListDom.text.includes('implement verified shared change')
        && await count(browser, '[data-denied="board"]') === 1
        && await attr(browser, '[data-denied-code]', 'data-denied-code') === 'message_not_found'
        && !malCardDom.text.includes('implement verified shared change')
        && !malCardDom.text.includes('pilot:user:ada+impl'),
      `deniedCode=${await attr(browser, '[data-denied-code]', 'data-denied-code')}`)

    // 2b. Narrowed proxy (x-board-can: private/plan/=read,post) + no impersonation
    // In @vercel/board@0.75.0, claiming requires `label`, so a narrowed `read,post` caller cannot
    // acquire a claim (403 forbidden), cannot label (403 forbidden), and cannot grant wider
    // permissions (403 forbidden).
    const task2Created = await boardMain.call('ada', 'POST', '/tasks', { channel: CHANNEL, text: 'narrow proxy and admission gate check' })
    const task2Id = task2Created.json?.task?.id
    const narrowHeaders = { 'x-board-can': `${CHANNEL}/=read,post` }
    const narrowRead = await boardMain.call('ada', 'GET', `/tasks?channel=${CHANNEL}&state=all`, undefined, narrowHeaders)
    const narrowPost = await boardMain.call('ada', 'POST', '/messages', { re: task2Id, text: 'narrowed read/post works' }, narrowHeaders)
    const narrowClaim = await boardMain.call('ada', 'POST', `/tasks/${task2Id}/claim`, { lease: 300 }, narrowHeaders)
    const narrowLabel = await boardMain.call('ada', 'POST', `/messages/${task2Id}/labels`, { set: { [BLUEPRINT_LABEL]: 'review' } }, narrowHeaders)
    const narrowGrant = await boardMain.call('ada', 'POST', '/grants', { principals: [{ kind: 'user', userId: 'mallory' }], can: { [`${CHANNEL}/`]: ['read'] } }, narrowHeaders)
    const spoofProfile = await boardMain.call('grace', 'POST', '/messages', { re: task2Id, text: 'impersonate ada' }, { 'x-board-profile': 'ada' })
    const malWiden = await boardMain.call('mallory', 'POST', '/messages', { channel: CHANNEL, text: 'widened' }, { 'x-board-can': `${CHANNEL}/=all` })
    check(scope, 'narrowed proxy (read,post) cannot claim, label or grant, and cannot impersonate or widen',
      narrowRead.status === 200 && narrowPost.status === 201
        && narrowClaim.status === 403 && narrowLabel.status === 403 && narrowGrant.status === 403
        && spoofProfile.status === 201 && spoofProfile.json?.message?.by?.principal === GRACE && spoofProfile.json?.message?.by?.actor === 'pilot:user:grace+ada'
        && malWiden.status === 403,
      `claim=${narrowClaim.status}, label=${narrowLabel.status}, grant=${narrowGrant.status}, spoof=${spoofProfile.json?.message?.by?.actor}`)

    // 2c. Board claim alone WITHOUT valid Manolo signed admission (`src/authority.mjs`) admits ZERO local executions
    await boardMain.call('ada', 'POST', `/tasks/${task2Id}/claim`, { lease: 300 })
    const localCountBefore = adaPod.localStore.list(adaPod.scope).length
    const modelCountBefore = adaPod.modelCalls.length
    const attemptRunWithoutValidAdmission = async (token, keySuffix) => {
      try {
        await runPiTaskInPod(adaPod, {
          title: `unadmitted ${keySuffix}`,
          input: 'run without admission',
          key: `s2-unadmitted:${task2Id}:${keySuffix}`,
          requestId: `req-unadmitted-${task2Id}-${keySuffix}`,
          admission: { verifier: adaVerifier, token, turn: `board-${task2Id}` },
        })
        return { ok: true }
      } catch (error) {
        return { ok: false, statusCode: error?.statusCode ?? 0, reason: error?.reason ?? 'error' }
      }
    }
    const missingAuth = await attemptRunWithoutValidAdmission(undefined, 'missing')
    const mintedForTamper = relayAuthority.mint({ turn: `board-${task2Id}`, owner: 'ada', agent: 'ada', input: 'run without admission' })
    const [tamperKid, tamperPayload, tamperSig] = mintedForTamper.split('.')
    const flippedFirst = tamperSig[0] === 'A' ? 'B' : 'A'
    const badSigToken = `${tamperKid}.${tamperPayload}.${flippedFirst}${tamperSig.slice(1)}`
    const badSigAuth = await attemptRunWithoutValidAdmission(badSigToken, 'tamper')
    const foreignOwnerToken = relayAuthority.mint({ turn: `board-${task2Id}`, owner: 'grace', agent: 'grace', input: 'run without admission' })
    const foreignAuth = await attemptRunWithoutValidAdmission(foreignOwnerToken, 'foreign')
    check(scope, 'Board claim without valid src/authority.mjs signed admission fails closed in runPiTaskInPod with zero local executions',
      missingAuth.ok === false && missingAuth.statusCode === 403 && missingAuth.reason === 'malformed'
        && badSigAuth.ok === false && badSigAuth.statusCode === 403 && badSigAuth.reason === 'signature'
        && foreignAuth.ok === false && foreignAuth.statusCode === 403 && foreignAuth.reason === 'agent'
        && adaPod.localStore.list(adaPod.scope).length === localCountBefore
        && adaPod.modelCalls.length === modelCountBefore,
      `reasons=${missingAuth.reason}/${badSigAuth.reason}/${foreignAuth.reason}, localTasks=${adaPod.localStore.list(adaPod.scope).length}, modelCalls=${adaPod.modelCalls.length}`)

    // 2d. Forged assignment block / edited Board label cannot alter ada's pinned Blueprint, and off-catalog pin fails closed in Chromium
    const forgedBlock = {
      version: 1,
      agent: ADA,
      actor: 'pilot:user:ada+review',
      assignment: {
        blueprint: 'review',
        catalogRevision: 'a'.repeat(64),
        revision: 'b'.repeat(64),
      },
      model: { profile: 'deep', model: 'evil-substituted-model' },
    }
    const forgedPost = await boardMain.call('grace', 'POST', '/messages', {
      re: task1Id,
      text: `\`\`\`json#${SCHEMA_NAME}@1\n${JSON.stringify(forgedBlock)}\n\`\`\``,
    })
    const relabeled = await boardMain.call('grace', 'POST', `/messages/${task1Id}/labels`, { set: { [BLUEPRINT_LABEL]: 'review' } })
    const pinAfterForgery = readSnapshotFromDb(adaPod, localTask1Id)
    await visit(browser, viewers.ada, `/card/${task1Id}`)
    check(scope, 'forged assignment block and edited label leave ada pinned Blueprint unchanged and render divergent in Chromium',
      forgedPost.status === 201 && relabeled.status === 200
        && pinAfterForgery?.blueprint_id === 'impl' && pinAfterForgery?.blueprint_revision === implSnapshot.revision
        && await field(browser, 'requested-blueprint') === 'review'
        && await field(browser, 'resolved-blueprint') === 'impl'
        && await field(browser, 'resolved-revision') === implPin.assignment.revision
        && await field(browser, 'blueprint-agreement') === 'differ (requested review, resolved impl)'
        && String(await field(browser, 'report')).startsWith('divergent'),
      `agreement=${await field(browser, 'blueprint-agreement')}, report=${await field(browser, 'report')}`)

    const sharedUrl = contributorBase + '/api/shared/team/tasks/' + task1Id
    const changed = await (await fetch(sharedUrl, { headers: basic })).json()
    check(scope, 'edited label and forged reply cannot overwrite signed worker evidence',
      changed.task?.blueprint === 'review' && changed.task?.verified?.blueprint === 'impl'
        && changed.task.verified.revision === implSnapshot.revision && !JSON.stringify(changed).includes('evil-substituted-model'))
    let workspace
    const panel = 'document.querySelector("#shared-panel article")'
    if (builtDir) {
      workspace = await workspaceChromium({ after: fn => track('built workspace', fn) })
      await workspace.command('Network.setExtraHTTPHeaders', { headers: basic })
      await workspace.command('Page.navigate', { url: contributorBase + '/?section=shared&board=team&sharedTask=' + task1Id })
      await until(() => workspace.run(`${panel}?.innerText.includes('${implSnapshot.revision}')`), 'worker-verified outcome')
      const html = await workspace.run(`${panel}.outerHTML`)
      check(scope, 'built Shared detail renders the worker pin and label mismatch without private evidence',
        html.includes('Worker-verified outcome') && html.includes('differs from the pinned Blueprint')
          && html.includes('pilot-model') && html.includes(implSnapshot.catalogRevision)
          && ![...Object.values(MARKERS), commit1Sha, base1Sha, 'pilot:user:', 'manolo.outcome.v1', 'evil-substituted-model']
            .some(marker => html.includes(marker)))
    }

    // Off-catalog pin fails closed in Chromium (no silent model/revision substitution)
    const offCatalog = catalog({ model: 'manolo-next', thinkingLevel: 'high' })
    const stalePin = resolveFixturePin(offCatalog, { agent: ADA, actor: 'pilot:user:ada+impl', blueprint: 'impl' })
    if (!stalePin.ok) throw new Error(`stalePin failed: ${stalePin.code}`)
    const offCatalogViewer = await startTrackedViewer('ada-off-catalog', {
      url: mainBoard.url,
      token: tokens.ada,
      principal: ADA,
      channel: CHANNEL,
      pins: { [task1Id]: stalePin.pin },
      catalog: baseCatalog,
      identities: IDENTITIES,
    })
    await visit(browser, offCatalogViewer, `/card/${task1Id}`)
    check(scope, 'off-catalog pin renders fail-closed refusal in Chromium without substituting revision or model',
      await attr(browser, '[data-refused="pin"]', 'data-refused-code') === 'pinned_revision_unavailable'
        && await count(browser, '[data-field="resolved-revision"]') === 0
        && await count(browser, '[data-field="model"]') === 0
        && await count(browser, '[data-field="pin"]') === 0,
      `refused=${await attr(browser, '[data-refused="pin"]', 'data-refused-code')}`)

    // 2e. Revoking grace's channel grant denies grace on the very next Board write AND very next Chromium reload
    await visit(browser, viewers.grace, `/card/${task1Id}`)
    const hadAccessBeforeRevoke = await field(browser, 'reported-blueprint') === 'review' || await field(browser, 'reported-blueprint') === 'impl'
    const revokeRes = await boardMain.call('ada', 'POST', `/grants/${chSetup.graceGrantId}/revoke`, {})
    check(scope, 'revocation blocks direct signed detail at the relay',
      (await fetch(sharedUrl, { headers: basic })).status === 403)
    if (workspace) {
      await workspace.run(`[...document.querySelectorAll('#shared-panel button')].find(b => b.innerText === 'Refresh').click()`)
      await until(() => workspace.run("document.querySelector('#shared-panel')?.innerText.includes('do not have access')"), 'revocation')
      check(scope, 'revocation removes the signed outcome on Refresh', !(await workspace.run(`Boolean(${panel})`)))
    }
    const graceNextWrite = await boardMain.call('grace', 'POST', '/messages', { channel: CHANNEL, text: 'after revoke' })
    const graceReloadCard = await visit(browser, viewers.grace, `/card/${task1Id}`)
    const cardDeniedCount = await count(browser, '[data-denied="board"]')
    const graceReloadList = await visit(browser, viewers.grace, '/')
    const listArticleCount = await count(browser, 'article[data-task-id]')
    check(scope, 'revoking grace denies next Board write (403) and next Chromium viewer reload (404/empty, no cached data)',
      hadAccessBeforeRevoke && revokeRes.status === 200 && revokeRes.json?.revoked === true
        && graceNextWrite.status === 403
        && cardDeniedCount === 1
        && !graceReloadCard.text.includes('implement verified shared change')
        && !graceReloadCard.text.includes('pilot:user:ada+impl')
        && listArticleCount === 0
        && !graceReloadList.text.includes('implement verified shared change'),
      `write=${graceNextWrite.status}, revoked=${revokeRes.json?.revoked}, cardDenied=${cardDeniedCount}, listArticles=${listArticleCount}`)
  })

  // -----------------------------------------------------------------------------------------------
  // Scenario 3: Board Outage Independence, Restart, Lost Claim & Rollback Without Duplicate Execution
  // -----------------------------------------------------------------------------------------------
  await scenario('scenario-3-outage-restart-rollback', async () => {
    const scope = 's3-resilience'
    const s3Group = 's3-board-group'
    const s3BoardDir = await scratchDir('s3-board')
    const s3Tokens = newTokens(['ada', 'grace'])

    // Close scenario 1/2 mainBoard & viewers cleanly before scenario 3 so outage/rollback assertions see zero running Board listeners!
    for (const v of Object.values(viewers)) await v.close().catch(() => {})
    if (mainBoard) await mainBoard.close()

    let boardS3 = await launchBoard({ dir: s3BoardDir, tokens: s3Tokens, group: s3Group })
    const port1 = new URL(boardS3.url).port
    let clientS3 = connectBoard(() => boardS3)
    await setupChannel(clientS3.call, CHANNEL_S3, { graceCan: ['read', 'post', 'label'] })

    // Open a dedicated Scenario 3 ada pod with live_hold gate so ada's Pi execution stays actively live across Board outage & restart
    let resolveHold
    const holdGate = { promise: new Promise((resolve) => { resolveHold = resolve }) }
    let holdEntered = 0
    const s3AdaDir = await scratchDir('s3-ada-pod')
    const s3RepoDir = await scratchDir('s3-repo')
    const s3Repo = await initGitRepo(s3RepoDir, 'ada')
    const s3AdaPod = await openPersonalPod(s3AdaDir, {
      ownerName: 'ada',
      maxRunningTasks: 2,
      gitRepoDir: s3Repo.dir,
      holdGate,
      onHoldEntered: () => { holdEntered += 1 },
      group: s3Group,
    })

    // File shared task and claim with 30s lease (epoch 1)
    const sharedCreated = await clientS3.call('ada', 'POST', '/tasks', {
      channel: CHANNEL_S3,
      text: 'shared task through outage and claim loss',
      labels: blueprintLabel('impl'),
    })
    const sharedTaskId = sharedCreated.json?.task?.id
    const claim1Res = await clientS3.call('ada', 'POST', `/tasks/${sharedTaskId}/claim`, { lease: 30 }, { 'x-board-profile': 'impl' })
    const claim1 = claim1Res.json?.claim

    // Ada verifies signed admission and admits live Pi execution via admission-receipts.mjs
    const admTurn = `board-${sharedTaskId}-e1`
    const admInput = 'HOLD_LIVE shared task in flight'
    const admToken = relayAuthority.mint({ turn: admTurn, owner: 'ada', agent: 'ada', input: admInput })
    const admAuth = verifySignedAdmission({ verifier: adaVerifier, token: admToken, turn: admTurn, expectedOwner: 'ada', expectedAgent: 'ada', input: admInput })
    if (!admAuth.ok) throw new Error(`admAuth failed: ${admAuth.reason}`)

    const admOp = s3AdaPod.admissions.prepareAdmission({
      boardId: BOARD_S3,
      boardTaskId: sharedTaskId,
      claimEpoch: claim1.epoch,
      actor: 'pilot:user:ada+impl',
      workerId: 'worker-ada',
    })
    const admRes = await reconcileClaimAdmission(s3AdaPod.admissions, admOp.operation_id, {
      boardId: BOARD_S3,
      actor: 'pilot:user:ada+impl',
      workerId: 'worker-ada',
      lease: { epoch: claim1.epoch, actor: 'pilot:user:ada+impl', until: claim1.until },
      readBoardTask: () => clientS3.readTask(sharedTaskId),
      localStore: s3AdaPod.localStore,
      harness: s3AdaPod.harness,
      context,
      ensureLocalTask: ({ boardTask }) => s3AdaPod.localStore.create({
        owner: 'ada',
        agent: 'ada',
        scope: s3AdaPod.scope,
        originTurnId: admTurn,
        title: 'Shared task S3',
        input: admInput,
        key: `s3-shared:${boardTask.id}`,
      }),
      ensureConversation: makeEnsureConversation(s3AdaPod),
      admitPrompt: () => admInput,
    })
    await until(() => holdEntered === 1, 'ada live Pi submission enters hold tool')
    check(scope, 'ada holds epoch 1 Board claim and live in-flight Pi submission before outage',
      claim1Res.status === 200 && claim1.epoch === 1 && admRes.state === 'admitted' && holdEntered === 1,
      `epoch=${claim1.epoch}, adm=${admRes.state}, holdEntered=${holdEntered}`)

    // 3a. Shut down Board completely -> private local Task queues, runs in Pi Durable, and finishes (`done`)!
    await boardS3.close()
    let unreachableErr = false
    try {
      await fetch(`${boardS3.url}/me`, { headers: { authorization: `Bearer ${s3Tokens.ada}` } })
    } catch {
      unreachableErr = true
    }
    const outageNow = Date.now()
    const outageTurn = 'private-outage-1'
    const outageInput = 'GIT_COMMIT private work during board outage'
    const outageToken = relayAuthority.mint({ turn: outageTurn, owner: 'ada', agent: 'ada', input: outageInput })
    const outageRun = await runPiTaskInPod(s3AdaPod, {
      title: 'Private outage task',
      input: outageInput,
      key: 's3-private-outage',
      requestId: 'req-s3-private-outage',
      admission: { verifier: adaVerifier, token: outageToken, turn: outageTurn },
      now: outageNow,
    })
    await outageRun.conv.waitForIdle(context)
    const outageEntries = (await outageRun.conv.entries({ order: 'ascending' }, 50, undefined, context)).items
    const outageGit = extractGitCommitFromEntries(outageEntries) ?? {}
    s3AdaPod.localStore.acceptFinish({
      taskId: outageRun.taskId,
      executionId: outageRun.executionId,
      submissionId: outageRun.submissionId,
      summary: 'Private task finished while Board was down.',
      evidence: { commit: outageGit.commit, base: outageGit.base },
      key: 's3-priv:fin',
      now: outageNow + 10,
    })
    s3AdaPod.localStore.settle({
      taskId: outageRun.taskId,
      executionId: outageRun.executionId,
      submissionId: outageRun.submissionId,
      outcome: 'done',
      summary: 'Private task finished while Board was down.',
      key: 's3-priv:done',
      now: outageNow + 11,
    })
    const outageView = s3AdaPod.localStore.get(s3AdaPod.scope, outageRun.taskId)
    check(scope, 'Board outage leaves private local Task unblocked: queues, runs in Pi Durable and finishes done',
      boardS3.listening === false && unreachableErr && outageView?.status === 'done'
        && /^[0-9a-f]{40}$/.test(outageView.handoff?.commit ?? ''),
      `status=${outageView?.status}, commit=${String(outageView?.handoff?.commit).slice(0, 10)}`)

    // Wait for epoch 1 30s lease to expire while ada's Pi submission is STILL live, then restart Board on a new port
    const waitMs = Math.max(0, Date.parse(claim1.until) - Date.now()) + 1_200
    await sleep(waitMs)
    boardS3 = await launchBoard({ dir: s3BoardDir, tokens: s3Tokens, group: s3Group })
    const port2 = new URL(boardS3.url).port
    clientS3 = connectBoard(() => boardS3)

    const graceClaimRes = await clientS3.call('grace', 'POST', `/tasks/${sharedTaskId}/claim`, { lease: 300 }, { 'x-board-profile': 'impl' })
    const claim2 = graceClaimRes.json?.claim
    const eventsRestarted = await clientS3.readEvents('ada', CHANNEL_S3)
    const expiredEvents = eventsOfType(eventsRestarted, sharedTaskId, 'task.expired')
    check(scope, 'Board restarts on new port after lease expiry; grace claims epoch 2 while ada Pi execution is still live',
      port1 !== port2 && graceClaimRes.status === 200 && claim2?.epoch === 2
        && graceClaimRes.json.task?.task?.claim?.actor === 'pilot:user:grace+impl'
        && expiredEvents.length >= 1,
      `port1=${port1} -> port2=${port2}, epoch=${claim2?.epoch}, expired=${expiredEvents.length}`)

    // Verify grace CANNOT hijack or start a duplicate execution in ada's pod:
    // 1) grace's token presented to ada's pod via runPiTaskInPod is rejected by src/authority.mjs (403) before any local task or Pi admit
    let graceHijackAuth
    try {
      await runPiTaskInPod(s3AdaPod, {
        title: 'Grace hijack attempt',
        input: admInput,
        key: `s3-hijack:${sharedTaskId}`,
        requestId: `req-hijack-${sharedTaskId}`,
        admission: {
          verifier: adaVerifier,
          token: relayAuthority.mint({ turn: admTurn, owner: 'grace', agent: 'grace', input: admInput }),
          turn: admTurn,
        },
      })
      graceHijackAuth = { ok: true }
    } catch (error) {
      graceHijackAuth = { ok: false, statusCode: error?.statusCode ?? 0, reason: error?.reason ?? 'error' }
    }
    // 2) admission-receipts refuses cross-worker hijack on ada's operation / receipt store (`worker-ownership-mismatch`)
    const graceHijackReceipt = await reconcileClaimAdmission(s3AdaPod.admissions, admOp.operation_id, {
      boardId: BOARD_S3,
      actor: 'pilot:user:grace+impl',
      workerId: 'worker-grace',
      lease: { epoch: claim2.epoch, actor: 'pilot:user:grace+impl', until: claim2.until },
      readBoardTask: () => clientS3.readTask(sharedTaskId, 'grace'),
      localStore: s3AdaPod.localStore,
      harness: s3AdaPod.harness,
      context,
      ensureLocalTask: () => { throw new Error('must not create duplicate local task in ada pod') },
      ensureConversation: () => { throw new Error('must not create duplicate conversation in ada pod') },
    })
    // Also exercise gracePod independently for grace's own epoch 2 admission (proving two independent pods stay isolated)
    const graceTurn = `board-${sharedTaskId}-e2`
    const graceInput = 'GIT_COMMIT grace epoch 2 work'
    const graceToken = relayAuthority.mint({ turn: graceTurn, owner: 'grace', agent: 'grace', input: graceInput })
    const graceRun = await runPiTaskInPod(gracePod, {
      title: 'Grace epoch 2 execution',
      input: graceInput,
      key: `s3-grace:${sharedTaskId}`,
      requestId: boardAdmissionRequestId({ boardId: BOARD_S3, boardTaskId: sharedTaskId, claimEpoch: claim2.epoch }),
      admission: { verifier: graceVerifier, token: graceToken, turn: graceTurn },
      now: Date.now(),
    })
    await graceRun.conv.waitForIdle(context)
    const graceEntries = (await graceRun.conv.entries({ order: 'ascending' }, 50, undefined, context)).items
    const graceGit = extractGitCommitFromEntries(graceEntries) ?? {}
    gracePod.localStore.acceptFinish({
      taskId: graceRun.taskId,
      executionId: graceRun.executionId,
      submissionId: graceRun.submissionId,
      summary: 'Grace epoch 2 verified commit.',
      evidence: { commit: graceGit.commit, base: graceGit.base },
      key: 's3-grace:fin',
      now: Date.now() + 5,
    })
    gracePod.localStore.settle({
      taskId: graceRun.taskId,
      executionId: graceRun.executionId,
      submissionId: graceRun.submissionId,
      outcome: 'done',
      summary: 'Grace epoch 2 verified commit.',
      key: 's3-grace:done',
      now: Date.now() + 6,
    })
    const adaTasksForShared = s3AdaPod.localStore.list(s3AdaPod.scope).filter((t) => t.title === 'Shared task S3')
    check(scope, 'grace cannot start a duplicate execution in ada pod; two personal pods stay strictly isolated',
      graceHijackAuth.ok === false && graceHijackAuth.statusCode === 403
        && graceHijackReceipt.reason === 'worker-ownership-mismatch' && graceHijackReceipt.admitted === 0
        && adaTasksForShared.length === 1
        && graceRun.verifiedAdmission.ok === true && gracePod.localStore.get(gracePod.scope, graceRun.taskId)?.status === 'done',
      `hijack=${graceHijackAuth.reason}/${graceHijackReceipt.reason}, adaSharedTasks=${adaTasksForShared.length}`)

    // Now release ada's live_hold submission, finish ada's local Task, and verify reconcileOutcome refuses stale publication (`claim-lost`)
    resolveHold()
    const adaPiConv = await s3AdaPod.harness.conversation(Number(admRes.conversationId), context)
    await adaPiConv.waitForIdle(context)
    const s3Commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: s3Repo.dir, encoding: 'utf8' }).trim()
    const s3Base = s3Repo.baseSha
    s3AdaPod.localStore.acceptFinish({
      taskId: admRes.localTaskId,
      executionId: admRes.executionId,
      submissionId: admRes.submissionId,
      summary: 'Ada finished after lease loss.',
      evidence: { commit: s3Commit, base: s3Base },
      key: 's3-ada:fin',
      now: Date.now() + 10,
    })
    s3AdaPod.localStore.settle({
      taskId: admRes.localTaskId,
      executionId: admRes.executionId,
      submissionId: admRes.submissionId,
      outcome: 'done',
      summary: 'Ada finished after lease loss.',
      key: 's3-ada:done',
      now: Date.now() + 11,
    })
    const adaStaleOp = s3AdaPod.outcomes.prepare({
      board: BOARD_S3,
      boardTaskId: sharedTaskId,
      taskId: admRes.localTaskId,
      executionId: admRes.executionId,
      submissionId: admRes.submissionId,
      outcomeKind: 'finish',
      commitSha: s3Commit,
      baseSha: s3Base,
      externalEffectCommitted: true,
      claimGeneration: 1,
      boardEpoch: 1,
      reconciler: 'pilot:user:ada+impl',
      now: Date.now() + 12,
    })
    const completesBeforeStale = clientS3.counter.completes
    const staleReconcile = await reconcileOutcome(s3AdaPod.outcomes, adaStaleOp.operationId, {
      board: BOARD_S3,
      readTask: () => clientS3.readTask(sharedTaskId),
      readEvents: () => clientS3.readEvents('ada', CHANNEL_S3),
      readLedgerOutcome: async () => ledgerOutcomeFromTask(s3AdaPod.localStore.get(s3AdaPod.scope, admRes.localTaskId), {
        executionId: admRes.executionId,
        submissionId: admRes.submissionId,
        externalEffectCommitted: true,
        claimGeneration: 1,
        boardEpoch: 1,
      }),
      publishOutcome: async () => { throw new Error('must not publish stale epoch 1 outcome') },
      now: Date.now() + 13,
    })
    const stalePersisted = s3AdaPod.outcomes.read(adaStaleOp.operationId)
    check(scope, 'ada reconciled outcome refuses stale publication on lost claim with claim-lost, operatorChoices and 0 writes',
      staleReconcile.state === 'unresolved' && staleReconcile.reason === 'claim-lost' && staleReconcile.posted === 0
        && stalePersisted?.observedBoardEpoch === 2
        && clientS3.counter.completes === completesBeforeStale
        && staleReconcile.operatorChoices.some((c) => c.action === 'reclaim-board-task')
        && staleReconcile.operatorChoices.some((c) => c.action === 'keep-ledger-outcome')
        && s3AdaPod.localStore.list(s3AdaPod.scope).filter((t) => t.title === 'Shared task S3').length === 1,
      `${staleReconcile.state}/${staleReconcile.reason}, epoch=${stalePersisted?.observedBoardEpoch}, choices=${staleReconcile.operatorChoices.map((c) => c.action).join(',')}`)

    // Grace publishes epoch 2 completion; ada subsequent reconcile refuses with `outcome-foreign` (0 writes, 0 duplicates)
    const graceComplete = await clientS3.call('grace', 'POST', `/tasks/${sharedTaskId}/complete`, {
      epoch: claim2.epoch,
      token: claim2.token,
      result: `grace-epoch-2 commit=${graceGit.commit}`,
    }, { 'x-board-profile': 'impl' })
    const foreignReconcile = await reconcileOutcome(s3AdaPod.outcomes, adaStaleOp.operationId, {
      board: BOARD_S3,
      readTask: () => clientS3.readTask(sharedTaskId),
      readEvents: () => clientS3.readEvents('ada', CHANNEL_S3),
      readLedgerOutcome: async () => ledgerOutcomeFromTask(s3AdaPod.localStore.get(s3AdaPod.scope, admRes.localTaskId), {
        executionId: admRes.executionId,
        submissionId: admRes.submissionId,
        externalEffectCommitted: true,
        claimGeneration: 1,
        boardEpoch: 1,
      }),
      publishOutcome: async () => { throw new Error('must not publish over foreign completion') },
      now: Date.now() + 15,
    })
    check(scope, 'after grace completes epoch 2, ada reconcile refuses with outcome-foreign and 0 duplicate executions',
      graceComplete.status === 200 && foreignReconcile.state === 'unresolved'
        && foreignReconcile.reason === 'outcome-foreign' && foreignReconcile.posted === 0
        && s3AdaPod.localStore.list(s3AdaPod.scope).filter((t) => t.title === 'Shared task S3').length === 1,
      `${foreignReconcile.state}/${foreignReconcile.reason}`)

    // 3b. Rollback verification: stop Board completely -> ada's local Task ledger continues queuing and finishing private Tasks cleanly
    await boardS3.close()
    const rollbackNow = Date.now() + 30
    const rollbackTurn = 'private-rollback-1'
    const rollbackInput = 'GIT_COMMIT private work after Board stopped'
    const rollbackToken = relayAuthority.mint({ turn: rollbackTurn, owner: 'ada', agent: 'ada', input: rollbackInput })
    const rollbackRun = await runPiTaskInPod(s3AdaPod, {
      title: 'Private rollback task',
      input: rollbackInput,
      key: 's3-private-rollback',
      requestId: 'req-s3-private-rollback',
      admission: { verifier: adaVerifier, token: rollbackToken, turn: rollbackTurn },
      now: rollbackNow,
    })
    await rollbackRun.conv.waitForIdle(context)
    const rollbackEntries = (await rollbackRun.conv.entries({ order: 'ascending' }, 50, undefined, context)).items
    const rollbackGit = extractGitCommitFromEntries(rollbackEntries) ?? {}
    s3AdaPod.localStore.acceptFinish({
      taskId: rollbackRun.taskId,
      executionId: rollbackRun.executionId,
      submissionId: rollbackRun.submissionId,
      summary: 'Private rollback task finished with zero Board processes running.',
      evidence: { commit: rollbackGit.commit, base: rollbackGit.base },
      key: 's3-rb:fin',
      now: rollbackNow + 10,
    })
    s3AdaPod.localStore.settle({
      taskId: rollbackRun.taskId,
      executionId: rollbackRun.executionId,
      submissionId: rollbackRun.submissionId,
      outcome: 'done',
      summary: 'Private rollback task finished with zero Board processes running.',
      key: 's3-rb:done',
      now: rollbackNow + 11,
    })
    const rollbackView = s3AdaPod.localStore.get(s3AdaPod.scope, rollbackRun.taskId)
    check(scope, 'rollback: with Board stopped, ada private ledger queues, executes in Pi and finishes done with zero migration',
      boardS3.listening === false && rollbackView?.status === 'done'
        && /^[0-9a-f]{40}$/.test(rollbackView.handoff?.commit ?? '')
        && s3AdaPod.localStore.list(s3AdaPod.scope).length === 3,
      `status=${rollbackView?.status}, totalAdaS3Tasks=${s3AdaPod.localStore.list(s3AdaPod.scope).length}`)

    await closeTracked(s3Group)
    check(scope, 'Scenario 3 tracked resources closed cleanly',
      boardS3.listening === false && s3AdaPod.closed === true && alive(s3Group).length === 0,
      `boardListening=${boardS3.listening}, podClosed=${s3AdaPod.closed}`)
  })
} finally {
  const cleanupFailures = await closeTracked()
  check('lifecycle', 'every Board listener, card viewer, Pi Harness, SQLite handle, Chromium browser and timer closed cleanly',
    cleanupFailures.length === 0 && alive().length === 0
      && (!mainBoard || mainBoard.listening === false)
      && (!adaPod || adaPod.closed === true)
      && (!gracePod || gracePod.closed === true),
    cleanupFailures.join(', ') || 'all closed')
  if (!keep) {
    await Promise.all(scratch.map((dir) => rm(dir, { recursive: true, force: true })))
  }
}

await new Promise((resolve) => setImmediate(resolve))
const lingering = process.getActiveResourcesInfo().filter((name) => !['TTYWrap', 'PipeWrap', 'Immediate', 'TickObject', 'FSReqCallback'].includes(name))
check('lifecycle', 'zero live event-loop resources remain after cleanup (process.getActiveResourcesInfo)',
  lingering.length === 0, lingering.join(', ') || 'none')

const failed = results.filter((result) => !result.ok)
if (asJson) {
  console.log(JSON.stringify({ ok: failed.length === 0, checks: results.length, failed: failed.length, results }, null, 2))
} else {
  for (const result of results) {
    console.log(`${result.ok ? 'ok  ' : 'FAIL'} ${result.scope.padEnd(20)} ${result.name}${result.detail ? `  [${result.detail}]` : ''}`)
  }
  console.log(`\n${results.length} checks: ${results.length - failed.length} passed, ${failed.length} failed`)
  if (keep) console.log(`scratch kept: ${scratch.join(' ')}`)
}
process.exitCode = failed.length === 0 ? 0 : 1
