// The isolated #99 two-Board fairness run: one worker, two real Boards, one real Task ledger.
//
//   node fairness.mjs [--json] [--keep]
//
// It drives real `@vercel/board` 0.75.0 over loopback HTTP (two isolated instances, each on its own
// `local.db`), the real `openTaskStore` (`src/task-store.mjs`) with a #99 `maxRunningTasks` bound, and real
// `@earendil-works/pi-durable` (`Harness` + `fauxProvider`) for every admitted execution and for one
// interactive turn. The decision procedure it exercises is `board-fairness.mjs`, which nothing in the
// runtime imports.
//
// What it is evidence for:
//   * sustained eligible load on two Boards advances both, in a strict rotation, never past the capacity;
//   * every claimed execution carries a distinct qualified key (board, task, epoch) and files one local
//     Task per obligation, so a re-claimed epoch is not a second execution;
//   * capacity is checked before any Board read or claim, so a full worker accumulates no idle claim;
//   * the worker's own private work and an interactive turn stay responsive under that load;
//   * the rotation, the filings and the slot accounting survive a cold reopen;
//   * one Board that is unreachable delays nothing on the other, and the outage is not turned into a claim.
//
// It is not evidence for a real scheduler: there is no timer, no multi-worker arc, no quota accounting and
// no workspace. Every Board claim in this run is leadership of a synthetic task whose result is pilot text.
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import { createModels, fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai'
import { Harness, configure, createRegistry } from '@earendil-works/pi-durable'
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node'
import { openTaskStore } from '../../src/task-store.mjs'
import { createFairRotator, openFairnessLedger } from './board-fairness.mjs'
import { newTokens, startBoard } from './server.mjs'

const args = new Set(process.argv.slice(2))
const keep = args.has('--keep')
const asJson = args.has('--json')

const CHANNEL = 'shared/work'
const BOARD_A = 'pilot-board-a'
const BOARD_B = 'pilot-board-b'
const OWNER = 'pilot:owner'
const AGENT = 'pilot:agent'
const PRIVATE_SCOPE = 'pilot-scope:private'
const MAX_RUNNING = 3
const FETCH_TIMEOUT_MS = 5_000
const SCENARIO_DEADLINE_MS = 180_000

const results = []
const scratch = []
const submissions = new Map()
const metrics = {
  steps: 0,
  claims: 0,
  releases: 0,
  maxObservedRunning: 0,
  capacityRefusals: 0,
  capacityRefusalsWithoutRead: 0,
  interactiveTurnMs: null,
  privateFileMs: null,
  outageStepMs: null,
}

function check(scope, name, ok, detail) {
  results.push({ scope, name, ok: Boolean(ok), ...(detail === undefined ? {} : { detail: String(detail).slice(0, 600) }) })
}

async function scenario(name, body) {
  try {
    await withDeadline(SCENARIO_DEADLINE_MS, `${name} scenario`, body)
  } catch (error) {
    check(name, 'scenario ran to the end', false, error.stack ?? error)
  }
}

// Every scenario is bounded, so a hung Board or a stuck Pi turn fails the run instead of holding it open.
async function withDeadline(ms, label, body) {
  let timer
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms: ${label}`)), ms)
  })
  try {
    return await Promise.race([body(), deadline])
  } finally {
    clearTimeout(timer)
  }
}

async function scratchDir(name) {
  const dir = await mkdtemp(join(tmpdir(), `manolo-board-fairness-${name}-`))
  scratch.push(dir)
  return dir
}

async function until(predicate, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await predicate()
    if (value) return value
    await sleep(10)
  }
  throw new Error(`Timed out waiting for: ${label}`)
}

// ---------------------------------------------------------------------------
// Real Boards over loopback, addressed only through their own HTTP routes.
// ---------------------------------------------------------------------------
function connectBoard(running, { boardId, who = 'ada' }) {
  const counters = { reads: 0, claims: 0, releases: 0, completes: 0, posts: 0 }
  const granted = new Map()
  const call = async (method, path, body) => {
    const response = await fetch(`${running.url}${path}`, {
      method,
      headers: { authorization: `Bearer ${running.tokens[who]}`, 'content-type': 'application/json' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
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
  const board = {
    boardId,
    counters,
    call,
    async setup() {
      const grants = await call('POST', '/grants', { principals: [{ kind: 'user', userId: who }], can: { [`${CHANNEL}/`]: 'all' } })
      const everyone = await call('POST', '/grants', { principals: [{ kind: 'everyone' }], can: { [`${CHANNEL}/`]: [] } })
      const channel = await call('POST', '/channels', { path: CHANNEL })
      if (grants.status !== 200 || everyone.status !== 200 || (channel.status !== 201 && channel.status !== 409)) {
        throw new Error(`board ${boardId} setup failed: grants=${grants.status}/${everyone.status} channel=${channel.status}`)
      }
    },
    async createTasks(count, prefix) {
      for (let index = 1; index <= count; index += 1) {
        counters.posts += 1
        const created = await call('POST', '/tasks', { channel: CHANNEL, text: `${prefix}-${index}` })
        if (created.status !== 201) throw new Error(`board ${boardId} refused a task: ${created.status}`)
      }
    },
    // The eligibility read a worker makes: the Board's own ready tasks, one bounded page.
    async readEligible() {
      counters.reads += 1
      const listed = await call('GET', `/tasks?channel=${CHANNEL}&state=ready&limit=100`)
      if (listed.status !== 200) throw new Error(`board ${boardId} read ${listed.status}`)
      return (listed.json.tasks ?? []).map((entry) => ({ boardTaskId: entry.message.id }))
    },
    async claimTask(boardTaskId) {
      counters.claims += 1
      const claimed = await call('POST', `/tasks/${boardTaskId}/claim`, { lease: 300 })
      if (claimed.status === 200) granted.set(boardTaskId, claimed.json.claim)
      return { ok: claimed.status === 200, status: claimed.status, claim: claimed.json.claim }
    },
    async releaseTask(boardTaskId, claim) {
      counters.releases += 1
      const released = await call('POST', `/tasks/${boardTaskId}/release`, { epoch: claim?.epoch, token: claim?.token })
      return { ok: released.status === 200, status: released.status }
    },
    async completeTask(boardTaskId, result) {
      const claim = granted.get(boardTaskId)
      if (claim === undefined) return { ok: false, status: 0 }
      counters.completes += 1
      const completed = await call('POST', `/tasks/${boardTaskId}/complete`, { epoch: claim.epoch, token: claim.token, result })
      return { ok: completed.status === 200, status: completed.status }
    },
    async tasksInState(state) {
      counters.reads += 1
      const listed = await call('GET', `/tasks?channel=${CHANNEL}&state=${state}&limit=100`)
      if (listed.status !== 200) throw new Error(`board ${boardId} read ${listed.status}`)
      return listed.json.tasks ?? []
    },
  }
  return board
}

const runningBoards = []

async function openScenarioBoards(dirA, dirB, tokens) {
  const runningA = await startBoard({ dir: dirA, tokens })
  const runningB = await startBoard({ dir: dirB, tokens })
  runningBoards.push(runningA, runningB)
  const boards = [connectBoard(runningA, { boardId: BOARD_A }), connectBoard(runningB, { boardId: BOARD_B })]
  await boards[0].setup()
  await boards[1].setup()
  return { boards, running: [runningA, runningB] }
}

async function shutdownBoards() {
  while (runningBoards.length > 0) await runningBoards.pop().close()
}

// ---------------------------------------------------------------------------
// One worker pod: real Task ledger, real Pi Durable, real faux main Conversation.
// ---------------------------------------------------------------------------
async function openPod(dir, { maxRunningTasks }) {
  const faux = fauxProvider({
    provider: 'manolo-pilot',
    models: [{ id: 'pilot-model', name: 'pilot-model', reasoning: false, input: ['text'] }],
  })
  const provider = { ...faux.provider }
  const respond = async () => fauxAssistantMessage('pilot turn complete')
  for (const method of ['stream', 'streamSimple']) {
    provider[method] = (...fnArgs) => {
      faux.appendResponses([respond])
      return faux.provider[method](...fnArgs)
    }
  }
  const models = createModels()
  models.setProvider(provider)
  const registry = createRegistry()

  const pod = {
    dir,
    tasksPath: join(dir, 'tasks.sqlite'),
    piPath: join(dir, 'pi.sqlite'),
    fairnessPath: join(dir, 'fairness.sqlite'),
    maxRunningTasks,
    model: { provider: 'manolo-pilot', modelId: 'pilot-model' },
    models,
    registry,
    tasksDb: undefined,
    store: undefined,
    harness: undefined,
    ledger: undefined,
    conversations: new Map(),
    async open() {
      this.tasksDb = new DatabaseSync(this.tasksPath)
      this.store = openTaskStore(this.tasksDb, { maxRunningTasks })
      this.harness = await Harness.open(await openNodeSqliteStorage(this.piPath), { models: this.models, registry: this.registry }, context)
      this.harness.resume()
      this.ledger = openFairnessLedger(this.fairnessPath)
      return this
    },
    async close() {
      this.ledger?.close()
      this.ledger = undefined
      if (this.harness) {
        await this.harness.close(context).catch(() => {})
        this.harness = undefined
      }
      this.tasksDb?.close()
      this.tasksDb = undefined
      this.store = undefined
      this.conversations = new Map()
    },
    // The durable slot count: one row fact, the same reservation every other handle sees.
    slots() {
      return Number(this.tasksDb.prepare('SELECT COUNT(*) AS n FROM task_ledger WHERE slot_held=1').get().n)
    },
    queuedHead() {
      const row = this.tasksDb.prepare(`SELECT id FROM task_ledger
        WHERE status='queued' AND hold_code IS NULL AND next_at<=?
        ORDER BY not_before, rowid LIMIT 1`).get(Date.now())
      if (row === undefined) return undefined
      return { id: row.id, key: this.ledger.keyForTask(row.id) }
    },
    row(taskId) {
      return this.tasksDb.prepare('SELECT id, status, execution_id, slot_held FROM task_ledger WHERE id=?').get(taskId)
    },
    async conversationFor(name) {
      const cached = this.conversations.get(name)
      if (cached !== undefined) return cached
      const conversationId = await this.harness.commit(async (tx) => {
        const { id } = await tx.createConversation({ ownership: { kind: 'ownerless' } })
        await configure(tx, id, { model: this.model, instructions: 'Execute the claimed Board task safely.' })
        return id
      }, context)
      this.conversations.set(name, conversationId)
      return conversationId
    },
    async turn(conversationName, text, requestId) {
      const conversationId = await this.conversationFor(conversationName)
      const conversation = await this.harness.conversation(conversationId, context)
      const submissionId = await this.harness.commit(
        (tx) => conversation.admit(tx, { type: 'input', content: text, requestId, whenBusy: 'reject' }),
        context,
      )
      await conversation.waitForIdle(context)
      const settled = await (await this.harness.submission(submissionId, context)).status(context)
      return { conversationId, submissionId, status: settled.status }
    },
  }
  return pod.open()
}

// The worker the rotator drives: capacity and filing are the real ledger's, the queue read is its own.
function workerOf(pod) {
  return {
    capacity() {
      const used = pod.slots()
      return { used, limit: pod.maxRunningTasks, free: Math.max(0, pod.maxRunningTasks - used) }
    },
    queuedHead() {
      return pod.queuedHead()
    },
    claim() {
      return pod.store.claim(Date.now())
    },
    file({ key, boardId, boardTaskId, epoch }) {
      return pod.store.create({
        owner: OWNER,
        agent: AGENT,
        scope: `${PRIVATE_SCOPE}:${boardId}`,
        originTurnId: `board:${boardId}:${boardTaskId}:epoch:${epoch}`,
        title: `Board ${boardId} task ${boardTaskId}`,
        input: `Run the claimed obligation ${boardTaskId} on ${boardId}`,
        key,
        now: Date.now(),
      })
    },
  }
}

/**
 * One admitted execution, through real Pi: beginAdmission -> Pi input -> recordAdmission. The submission is
 * a real durable submission with a faux model answer, so a slot is only released by the sequence a worker
 * uses. `hold` leaves the Task running so the slot stays held by admitted work.
 */
async function admit(pod, claimed, { prompt = 'Execute the claimed obligation.' } = {}) {
  const begun = pod.store.beginAdmission({ taskId: claimed.id, executionId: claimed.execution_id, now: Date.now() })
  if (begun?.allowed === false) throw new Error(`admission refused: ${begun.reason}`)
  const turn = await pod.turn(`task:${claimed.id}`, prompt, `pilot-fair:${claimed.execution_id}`)
  if (turn.status !== 'done') throw new Error(`pilot Pi turn did not settle: ${turn.status}`)
  pod.store.recordAdmission({ taskId: claimed.id, executionId: claimed.execution_id, submissionId: turn.submissionId, now: Date.now() })
  submissions.set(claimed.execution_id, turn.submissionId)
  return turn
}

async function finish(pod, claimed) {
  const submissionId = submissions.get(claimed.execution_id)
  pod.store.acceptFinish({ taskId: claimed.id, executionId: claimed.execution_id, summary: 'pilot board execution finished', key: `pilot-finish:${claimed.execution_id}`, submissionId, now: Date.now() })
  pod.store.settle({ taskId: claimed.id, executionId: claimed.execution_id, outcome: 'done', summary: 'board work done (pilot)', key: `pilot-settle:${claimed.execution_id}`, submissionId, now: Date.now() })
}

const claimedOf = (outcome) => ({ id: outcome.localTaskId, execution_id: outcome.executionId })

// ---------------------------------------------------------------------------
// S1: sustained two-Board load, capacity before claim, distinct qualified keys
// ---------------------------------------------------------------------------
async function sustainedTwoBoardLoad() {
  const scope = 's1-sustained'
  const dirs = await Promise.all([scratchDir('s1-a'), scratchDir('s1-b'), scratchDir('s1-pod')])
  const tokens = newTokens(['ada'])
  let pod
  try {
    const { boards: [boardA, boardB] } = await openScenarioBoards(dirs[0], dirs[1], tokens)
    await boardA.createTasks(8, 'a')
    await boardB.createTasks(8, 'b')

    pod = await openPod(dirs[2], { maxRunningTasks: MAX_RUNNING })
    const rotator = createFairRotator({ boards: [boardA, boardB], worker: workerOf(pod), ledger: pod.ledger })
    const served = []
    const held = []

    // ---- Phase 1: capacity before claim. Three slots are held by admitted work; the Boards are not asked.
    for (let index = 0; index < MAX_RUNNING; index += 1) {
      const outcome = await rotator.step()
      metrics.steps += 1
      if (outcome.status !== 'claimed' || outcome.source !== 'board') throw new Error(`expected a Board claim while filling capacity: ${outcome.status}/${outcome.source}`)
      served.push(outcome.boardId)
      await admit(pod, claimedOf(outcome))
      held.push(outcome)
    }
    check(scope, 'three admitted executions hold all three slots', pod.slots() === MAX_RUNNING, `slots=${pod.slots()}`)

    const beforeReads = boardA.counters.reads + boardB.counters.reads
    const beforeClaims = boardA.counters.claims + boardB.counters.claims
    const beforeRows = pod.ledger.filings().length
    let fullSteps = 0
    let fullStepsWithoutRead = 0
    for (let index = 0; index < 8; index += 1) {
      const outcome = await rotator.step()
      metrics.steps += 1
      if (outcome.status !== 'capacity') throw new Error(`expected a capacity refusal, got ${outcome.status}`)
      fullSteps += 1
      if (outcome.boardReads === 0 && outcome.boardClaims === 0) fullStepsWithoutRead += 1
    }
    metrics.capacityRefusals = fullSteps
    metrics.capacityRefusalsWithoutRead = fullStepsWithoutRead
    check(scope, 'a full worker admits nothing for eight consecutive steps', fullSteps === 8, `capacity steps=${fullSteps}`)
    check(scope, 'a full worker reads and claims no Board at all, so no idle claim accumulates',
      boardA.counters.reads + boardB.counters.reads === beforeReads
      && boardA.counters.claims + boardB.counters.claims === beforeClaims
      && pod.ledger.filings().length === beforeRows,
      `reads=${boardA.counters.reads + boardB.counters.reads - beforeReads} claims=${boardA.counters.claims + boardB.counters.claims - beforeClaims}`)
    check(scope, 'every capacity refusal was decided before any Board read', fullStepsWithoutRead === 8, `${fullStepsWithoutRead}/8`)

    // ---- Phase 2: sustained load. Free the slots and let the rotation serve both Boards.
    for (const outcome of held) {
      await finish(pod, claimedOf(outcome))
      const owning = outcome.boardId === BOARD_A ? boardA : boardB
      const completed = await owning.completeTask(outcome.boardTaskId, `result ${outcome.boardTaskId}`)
      if (!completed.ok) throw new Error(`board refused the completion of ${outcome.boardTaskId}`)
    }

    // The worker stays full: claim and admit up to capacity, then finish the oldest and admit the next, so the
    // load is sustained rather than a claim-then-finish chain that never runs two executions at once.
    const inFlight = []
    let maxRunning = pod.slots()
    let drained = false
    for (let step = 0; step < 120 && (inFlight.length > 0 || !drained); step += 1) {
      if (inFlight.length < MAX_RUNNING && !drained) {
        const outcome = await rotator.step()
        metrics.steps += 1
        if (outcome.status === 'claimed') {
          if (outcome.source === 'board') served.push(outcome.boardId)
          metrics.claims += 1
          if (pod.slots() > MAX_RUNNING) throw new Error(`capacity exceeded: ${pod.slots()} > ${MAX_RUNNING}`)
          await admit(pod, claimedOf(outcome))
          inFlight.push(outcome)
          maxRunning = Math.max(maxRunning, pod.slots())
          continue
        }
        if (outcome.status !== 'idle' && outcome.status !== 'outage') throw new Error(`unexpected step outcome: ${outcome.status}`)
        drained = true
        if (inFlight.length === 0) break
      }
      const done = inFlight.shift()
      await finish(pod, claimedOf(done))
      if (done.source === 'board') {
        const owning = done.boardId === BOARD_A ? boardA : boardB
        const completed = await owning.completeTask(done.boardTaskId, `result ${done.boardTaskId}`)
        if (!completed.ok) throw new Error(`board refused the completion of ${done.boardTaskId}`)
      }
      if (pod.slots() > MAX_RUNNING) throw new Error(`capacity exceeded: ${pod.slots()} > ${MAX_RUNNING}`)
    }
    metrics.maxObservedRunning = Math.max(metrics.maxObservedRunning, maxRunning)

    const filings = pod.ledger.filings()
    const keys = filings.map((filing) => filing.local_key)
    const executions = filings.map((filing) => filing.execution_key).filter((key) => key !== null)
    const claimsA = pod.ledger.board(BOARD_A).claims
    const claimsB = pod.ledger.board(BOARD_B).claims
    const alternating = served.every((boardId, index) => index === 0 || boardId !== served[index - 1])

    check(scope, 'both Boards advance under sustained load, and neither is starved',
      claimsA === 8 && claimsB === 8, `A=${claimsA} B=${claimsB}`)
    check(scope, 'the rotation alternates Boards instead of draining one', alternating && served.length === 16, served.join(','))
    check(scope, 'the served share of the two Boards differs by at most one', Math.abs(claimsA - claimsB) <= 1, `A=${claimsA} B=${claimsB}`)
    check(scope, 'the worker never runs more executions than its configured capacity',
      maxRunning === MAX_RUNNING && pod.slots() === 0, `max=${maxRunning} limit=${MAX_RUNNING} now=${pod.slots()}`)
    check(scope, 'every Board task reached a terminal state on its own Board',
      (await boardA.tasksInState('ready')).length === 0 && (await boardB.tasksInState('ready')).length === 0
      && (await boardA.tasksInState('claimed')).length === 0 && (await boardB.tasksInState('claimed')).length === 0
      && boardA.counters.completes === 8 && boardB.counters.completes === 8,
      `A completes=${boardA.counters.completes} B completes=${boardB.counters.completes}`)
    check(scope, 'sixteen obligations became sixteen local Tasks under sixteen distinct qualified keys',
      keys.length === 16 && new Set(keys).size === 16
      && new Set(keys.filter((key) => key.startsWith(`board-task:${BOARD_A}:`))).size === 8
      && new Set(keys.filter((key) => key.startsWith(`board-task:${BOARD_B}:`))).size === 8,
      `${keys.length} rows, ${new Set(keys).size} keys`)
    check(scope, 'every execution key names its Board and its epoch, and no two executions share one',
      executions.length === 16 && new Set(executions).size === 16
      && executions.every((key) => /^board-exec:pilot-board-[ab]:\d+:\d+$/.test(key)),
      executions.slice(0, 2).join(' '))
    check(scope, 'a replayed filing of the same obligation returns the same local Task',
      (() => {
        const filing = filings[0]
        const replayed = pod.store.create({
          owner: OWNER, agent: AGENT, scope: `${PRIVATE_SCOPE}:${filing.board_id}`,
          originTurnId: 'replay', title: 'replay', input: 'replay', key: filing.local_key, now: Date.now(),
        })
        return replayed.id === filing.local_task_id
      })())
    check(scope, 'no Board claim was handed back during the sustained run',
      boardA.counters.releases + boardB.counters.releases === 0,
      `A releases=${boardA.counters.releases} B releases=${boardB.counters.releases}`)
    metrics.releases += boardA.counters.releases + boardB.counters.releases
  } finally {
    await pod?.close()
    await shutdownBoards()
  }
}

// ---------------------------------------------------------------------------
// S2: private work and an interactive turn stay responsive under a full worker
// ---------------------------------------------------------------------------
async function privateWorkAndInteractiveTurn() {
  const scope = 's2-responsive'
  const dirs = await Promise.all([scratchDir('s2-a'), scratchDir('s2-b'), scratchDir('s2-pod')])
  const tokens = newTokens(['ada'])
  let pod
  try {
    const { boards: [boardA, boardB], running } = await openScenarioBoards(dirs[0], dirs[1], tokens)
    await boardA.createTasks(8, 'a')
    await boardB.createTasks(8, 'b')

    pod = await openPod(dirs[2], { maxRunningTasks: MAX_RUNNING })
    const rotator = createFairRotator({ boards: [boardA, boardB], worker: workerOf(pod), ledger: pod.ledger })
    const holders = []
    for (let index = 0; index < MAX_RUNNING; index += 1) {
      const outcome = await rotator.step()
      await admit(pod, claimedOf(outcome))
      holders.push(outcome)
    }
    check(scope, 'three real admitted executions fill the worker', pod.slots() === MAX_RUNNING, `slots=${pod.slots()}`)

    const beforeReads = boardA.counters.reads + boardB.counters.reads
    const beforeClaims = boardA.counters.claims + boardB.counters.claims
    const tasksBefore = pod.ledger.filings().length

    // The interactive turn: a real Conversation, not a Task, and not a background slot.
    const startedAt = Date.now()
    const turn = await withDeadline(20_000, 'interactive turn', () => pod.turn('main', 'INTERACTIVE: what is waiting?', 'pilot-interactive:1'))
    const interactiveMs = Date.now() - startedAt
    metrics.interactiveTurnMs = interactiveMs
    check(scope, 'an interactive turn completes while every background slot is held',
      turn.status === 'done' && interactiveMs < 10_000, `${turn.status} in ${interactiveMs} ms`)
    check(scope, 'the interactive turn consumed no background slot, Board read or Board claim',
      pod.slots() === MAX_RUNNING && pod.ledger.filings().length === tasksBefore
      && boardA.counters.claims + boardB.counters.claims === beforeClaims
      && boardA.counters.reads + boardB.counters.reads === beforeReads,
      `slots=${pod.slots()} claims=${boardA.counters.claims + boardB.counters.claims - beforeClaims}`)

    // Private work: filed, explained and claimed without a Board.
    const privateStart = Date.now()
    const privateTask = pod.store.create({
      owner: OWNER, agent: AGENT, scope: PRIVATE_SCOPE, originTurnId: 'private-turn-1',
      title: 'Private obligation', input: 'private work while the Boards are busy', key: 'private-obligation-1', now: Date.now(),
    })
    const privateView = pod.store.get(PRIVATE_SCOPE, privateTask.id, Date.now())
    const privateMs = Date.now() - privateStart
    metrics.privateFileMs = privateMs
    check(scope, 'private work is filed and told why it waits while capacity is full',
      privateMs < 2_000 && privateView?.waiting?.reason === 'capacity' && privateView?.status === 'queued',
      `${privateMs} ms, waiting=${privateView?.waiting?.reason}`)

    // Free one slot; the private obligation is served before the rotation reaches either Board again.
    await finish(pod, claimedOf(holders[0]))
    const owning = holders[0].boardId === BOARD_A ? boardA : boardB
    await owning.completeTask(holders[0].boardTaskId, 'holder result')
    const resumeStart = Date.now()
    const resumed = await rotator.step()
    const resumeMs = Date.now() - resumeStart
    check(scope, 'the queued private obligation is claimed before the Boards, as soon as a slot frees',
      resumed.status === 'claimed' && resumed.source === 'local' && resumed.localTaskId === privateTask.id && resumeMs < 2_000,
      `${resumed.status}/${resumed.source} in ${resumeMs} ms`)
    await admit(pod, claimedOf(resumed))
    await finish(pod, claimedOf(resumed))

    // Private work while a Board is unreachable: filing, claiming and a progress note do not touch the Boards.
    await running[0].close()
    const outageStart = Date.now()
    const second = pod.store.create({
      owner: OWNER, agent: AGENT, scope: PRIVATE_SCOPE, originTurnId: 'private-turn-2',
      title: 'Private obligation during an outage', input: 'private work', key: 'private-obligation-2', now: Date.now(),
    })
    const claimedSecond = pod.store.claim(Date.now())
    pod.store.beginAdmission({ taskId: second.id, executionId: claimedSecond?.execution_id, now: Date.now() })
    pod.store.recordAdmission({ taskId: second.id, executionId: claimedSecond?.execution_id, submissionId: 'pilot-private-submission', now: Date.now() })
    const note = pod.store.progress({
      taskId: second.id, executionId: claimedSecond?.execution_id, note: 'worked while the Board was down',
      key: 'private-note-1', submissionId: 'pilot-private-submission', now: Date.now(),
    })
    const outageMs = Date.now() - outageStart
    metrics.outageStepMs = outageMs
    check(scope, 'private filing, claiming and progress do not wait on an unreachable Board',
      outageMs < 2_000 && claimedSecond?.id === second.id && note !== undefined, `${outageMs} ms`)
    check(scope, 'an unreachable Board takes no slot from private work', pod.slots() <= MAX_RUNNING, `slots=${pod.slots()}`)
  } finally {
    await pod?.close()
    await shutdownBoards()
  }
}

// ---------------------------------------------------------------------------
// S3: recovery across a cold reopen - rotation, filings and slots
// ---------------------------------------------------------------------------
async function recoveryAcrossReopen() {
  const scope = 's3-recovery'
  const dirs = await Promise.all([scratchDir('s3-a'), scratchDir('s3-b'), scratchDir('s3-pod')])
  const tokens = newTokens(['ada'])
  let pod
  try {
    const { boards: [boardA, boardB] } = await openScenarioBoards(dirs[0], dirs[1], tokens)
    await boardA.createTasks(3, 'a')
    await boardB.createTasks(3, 'b')

    pod = await openPod(dirs[2], { maxRunningTasks: 2 })
    let rotator = createFairRotator({ boards: [boardA, boardB], worker: workerOf(pod), ledger: pod.ledger })
    const running = []
    for (let index = 0; index < 2; index += 1) {
      const outcome = await rotator.step()
      if (outcome.status !== 'claimed') throw new Error(`expected a claim: ${outcome.status}`)
      await admit(pod, claimedOf(outcome))
      running.push(outcome)
    }
    const privateQueued = pod.store.create({
      owner: OWNER, agent: AGENT, scope: PRIVATE_SCOPE, originTurnId: 'private-recovery',
      title: 'Private obligation waiting for a slot', input: 'private work', key: 'private-recovery-1', now: Date.now(),
    })
    check(scope, 'two admitted executions hold a capacity of two, and a private obligation waits',
      pod.slots() === 2 && pod.store.get(PRIVATE_SCOPE, privateQueued.id)?.waiting?.reason === 'capacity',
      `slots=${pod.slots()}`)

    const snapshotBefore = pod.ledger.snapshot([BOARD_B, BOARD_A])
    const cursorBefore = snapshotBefore.cursor
    const executionsBefore = running.map((outcome) => pod.row(outcome.localTaskId).execution_id)
    const rowsBefore = pod.ledger.filings().length

    // Cold reopen: the Task ledger, Pi and the fairness state all come back from their files.
    await pod.close()
    pod = await openPod(dirs[2], { maxRunningTasks: 2 })
    rotator = createFairRotator({ boards: [boardA, boardB], worker: workerOf(pod), ledger: pod.ledger })
    const snapshotAfter = pod.ledger.snapshot([BOARD_B, BOARD_A])

    check(scope, 'the rotation cursor, counters and filings survive the reopen',
      JSON.stringify(snapshotAfter) === JSON.stringify(snapshotBefore), `cursor ${cursorBefore} -> ${snapshotAfter.cursor}`)
    check(scope, 'the reopened worker still holds exactly the slots its running rows reserved',
      pod.slots() === 2 && pod.store.claim(Date.now()) === undefined, `slots=${pod.slots()}`)
    check(scope, 'reopening does not start a second execution for a running row',
      pod.ledger.filings().length === rowsBefore
      && pod.row(running[0].localTaskId).execution_id === executionsBefore[0]
      && pod.row(running[1].localTaskId).execution_id === executionsBefore[1],
      `rows=${pod.ledger.filings().length}`)

    // The recorded execution is still the one that may finish; a replayed finish is refused rather than
    // handing the slot back twice.
    await finish(pod, claimedOf(running[0]))
    await finish(pod, claimedOf(running[0]))
    let staleRefused = false
    try {
      pod.store.settle({ taskId: running[0].localTaskId, executionId: 'stale-execution', outcome: 'done', summary: 'stale', key: 'stale-settle', submissionId: submissions.get(running[0].executionId), now: Date.now() })
    } catch {
      staleRefused = true
    }
    check(scope, 'the running row finishes once after reopen and gives its slot back once',
      staleRefused && pod.slots() === 1 && pod.row(running[0].localTaskId).status === 'done',
      `slots=${pod.slots()} status=${pod.row(running[0].localTaskId).status} staleRefused=${staleRefused}`)
    const ownerOf = (outcome) => (outcome.boardId === BOARD_A ? boardA : boardB)
    await ownerOf(running[0]).completeTask(running[0].boardTaskId, 'result after recovery')

    // The waiting private obligation is served, not the Board the cursor names next: local first.
    const next = await rotator.step()
    check(scope, 'the waiting private obligation is claimed first after recovery',
      next.status === 'claimed' && next.source === 'local' && next.localTaskId === privateQueued.id, `${next.status}/${next.source}`)
    await admit(pod, claimedOf(next))
    await finish(pod, claimedOf(next))
    await finish(pod, claimedOf(running[1]))
    await ownerOf(running[1]).completeTask(running[1].boardTaskId, 'result after recovery')
    check(scope, 'every slot is free again after recovery', pod.slots() === 0, `slots=${pod.slots()}`)

    // The rotation resumes at the persisted cursor, not at the first Board in the list.
    const resumed = await rotator.step()
    const expectedBoard = [BOARD_B, BOARD_A][cursorBefore]
    check(scope, 'the rotation resumes at the persisted cursor after the reopen',
      resumed.status === 'claimed' && resumed.boardId === expectedBoard, `${resumed.boardId} (expected ${expectedBoard})`)
    await admit(pod, claimedOf(resumed))
    await finish(pod, claimedOf(resumed))
    check(scope, 'no slot leaked across the reopen',
      pod.slots() === 0 && pod.store.claim(Date.now()) === undefined, `slots=${pod.slots()}`)
  } finally {
    await pod?.close()
    await shutdownBoards()
  }
}

// ---------------------------------------------------------------------------
// S4: one Board's outage cannot block the other
// ---------------------------------------------------------------------------
async function boardOutageIsolation() {
  const scope = 's4-outage'
  const dirs = await Promise.all([scratchDir('s4-a'), scratchDir('s4-b'), scratchDir('s4-pod')])
  const tokens = newTokens(['ada'])
  let pod
  try {
    const started = await openScenarioBoards(dirs[0], dirs[1], tokens)
    let [boardA, boardB] = started.boards
    await boardA.createTasks(6, 'a')
    await boardB.createTasks(6, 'b')

    pod = await openPod(dirs[2], { maxRunningTasks: 2 })
    const rotator = createFairRotator({ boards: [boardA, boardB], worker: workerOf(pod), ledger: pod.ledger })

    const completeOn = async (outcome) => {
      const owning = outcome.boardId === BOARD_A ? boardA : boardB
      const completed = await owning.completeTask(outcome.boardTaskId, `result ${outcome.boardTaskId}`)
      if (!completed.ok) throw new Error(`board refused the completion of ${outcome.boardTaskId}`)
    }

    const servedFirst = []
    for (let step = 0; step < 2; step += 1) {
      const outcome = await rotator.step()
      servedFirst.push(outcome.boardId)
      await admit(pod, claimedOf(outcome))
      await finish(pod, claimedOf(outcome))
      await completeOn(outcome)
    }
    check(scope, 'the two Boards alternate before the outage',
      servedFirst.join(',') === `${BOARD_A},${BOARD_B}`, servedFirst.join(','))

    // Board A goes away. Its server is closed; its data stays on disk for the restart below.
    await started.running[0].close()
    const frozenClaims = boardA.counters.claims
    const frozenReads = boardA.counters.reads
    let worstStep = 0
    const servedDuringOutage = []
    for (let step = 0; step < 4; step += 1) {
      const startedAt = Date.now()
      const outcome = await withDeadline(10_000, 'step during outage', () => rotator.step())
      worstStep = Math.max(worstStep, Date.now() - startedAt)
      if (outcome.status !== 'claimed') throw new Error(`outage step ${step} did not claim: ${outcome.status}`)
      servedDuringOutage.push(outcome.boardId)
      await admit(pod, claimedOf(outcome))
      await finish(pod, claimedOf(outcome))
      await completeOn(outcome)
    }
    metrics.outageStepMs = worstStep
    check(scope, 'an unreachable Board does not stop the other from advancing',
      servedDuringOutage.length === 4 && servedDuringOutage.every((boardId) => boardId === BOARD_B),
      servedDuringOutage.join(','))
    check(scope, 'a step against an unreachable Board is bounded, not a hang', worstStep < 3_000, `worst=${worstStep} ms`)
    check(scope, 'the unreachable Board is recorded as an outage, not as a claim',
      pod.ledger.board(BOARD_A).outages >= 4
      && boardA.counters.claims === frozenClaims
      && boardA.counters.reads - frozenReads === 4,
      `outages=${pod.ledger.board(BOARD_A).outages} claims=${boardA.counters.claims - frozenClaims} failed reads=${boardA.counters.reads - frozenReads}`)

    // Board A returns on the same data, a new loopback port and the same channel.
    const restarted = await startBoard({ dir: dirs[0], tokens })
    runningBoards.push(restarted)
    boardA = connectBoard(restarted, { boardId: BOARD_A })
    const rotatorAfter = createFairRotator({ boards: [boardA, boardB], worker: workerOf(pod), ledger: pod.ledger })
    const servedAfter = []
    for (let step = 0; step < 3; step += 1) {
      const outcome = await rotatorAfter.step()
      servedAfter.push(outcome.boardId)
      await admit(pod, claimedOf(outcome))
      await finish(pod, claimedOf(outcome))
      await completeOn(outcome)
    }
    check(scope, 'the restarted Board is served again, in rotation with the other',
      servedAfter.includes(BOARD_A) && servedAfter.length === 3, servedAfter.join(','))
    const filingsA = pod.ledger.filings().filter((filing) => filing.board_id === BOARD_A)
    check(scope, 'the outage left no duplicate local Task for an already-filed obligation',
      filingsA.length === new Set(filingsA.map((filing) => filing.local_key)).size
      && filingsA.length === pod.ledger.board(BOARD_A).claims,
      `A filings=${filingsA.length} claims=${pod.ledger.board(BOARD_A).claims}`)
    check(scope, 'no Board claim is left idle at the end of the run',
      (await boardA.tasksInState('claimed')).length === 0 && (await boardB.tasksInState('claimed')).length === 0
      && pod.slots() === 0,
      `slots=${pod.slots()}`)
  } finally {
    await pod?.close()
    await shutdownBoards()
  }
}

try {
  await scenario('s1-sustained', sustainedTwoBoardLoad)
  await scenario('s2-responsive', privateWorkAndInteractiveTurn)
  await scenario('s3-recovery', recoveryAcrossReopen)
  await scenario('s4-outage', boardOutageIsolation)
} finally {
  await shutdownBoards().catch(() => {})
  if (!keep) await Promise.all(scratch.map((dir) => rm(dir, { recursive: true, force: true })))
}

const failed = results.filter((result) => !result.ok)
if (asJson) {
  console.log(JSON.stringify({ passed: results.length - failed.length, failed: failed.length, metrics, results }, null, 2))
} else {
  for (const result of results) {
    console.log(`${result.ok ? 'PASS' : 'FAIL'}  ${result.scope.padEnd(13)} ${result.name}${result.detail ? `\n      ${result.detail}` : ''}`)
  }
  console.log(`\n${results.length - failed.length} passed, ${failed.length} failed`)
  console.log(`metrics: steps=${metrics.steps} claims=${metrics.claims} maxRunning=${metrics.maxObservedRunning} releases=${metrics.releases} interactive=${metrics.interactiveTurnMs}ms privateFile=${metrics.privateFileMs}ms outageStep=${metrics.outageStepMs}ms${keep ? ' (temporary directories kept)' : ''}`)
}
if (failed.length > 0) process.exitCode = 1
