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
//   * capacity is *every* live reservation - Task slots and unsettled branch reservations (#155) alike - and a
//     worker filled by real branches reads no Board and claims nothing;
//   * sustained eligible load on two Boards advances both, in a strict rotation, never past the capacity;
//   * each obligation files one local Task attempt, and an attempt whose lead is handed back is cancelled in the
//     real ledger *before* the release, so no stale queued row can ever be claimed;
//   * a claim whose reply is lost is reported, executed nowhere and released nowhere, and is reconciled by
//     reading the Board; a lead this pod cannot name is reported, never guessed;
//   * the worker's own private work and an interactive turn stay responsive under that load;
//   * the rotation, the attempts and the slot accounting survive a cold reopen;
//   * one Board that is unreachable delays nothing on the other.
//
// "No idle claim" is checked against the Board's own answers: every task the Board reports as `claimed` must
// have exactly one running local row holding a slot, and no Board claim may outlive the run.
//
// It is not evidence for a real scheduler: there is no timer, no multi-worker arc, no quota accounting and no
// workspace. Every Board claim in this run is leadership of a synthetic task whose result is pilot text.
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
// Board-side counters shared by every adapter this run opens, including the ones a Board outage replaces: a
// reconnected adapter continues the same totals, so the run's numbers are never a partial view of one handle.
const totals = { claimAttempts: 0, grants: 0, releases: 0, completes: 0, readAttempts: 0, readFailures: 0 }
const metrics = {
  steps: 0,
  boardGrants: 0,
  boardReleases: 0,
  ledgerClaims: 0,
  uncertainGrants: 0,
  abandonedLeads: 0,
  branchesReserved: 0,
  maxObservedRunning: 0,
  capacityRefusals: 0,
  capacityRefusalsWithoutRead: 0,
  interactiveTurnMs: null,
  privateFileMs: null,
  outageStepMs: null,
  contentionReleaseMs: null,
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

// ---------------------------------------------------------------------------
// Real Boards over loopback, addressed only through their own HTTP routes.
// ---------------------------------------------------------------------------
function connectBoard(running, { boardId, who = 'ada' }) {
  const counters = { reads: 0, claimAttempts: 0, grants: 0, releases: 0, completes: 0, posts: 0, claimFailures: 0 }
  const granted = new Map()
  const bump = (counter, total, by = 1) => {
    counters[counter] += by
    totals[total] += by
  }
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
      bump('reads', 'readAttempts')
      try {
        const listed = await call('GET', `/tasks?channel=${CHANNEL}&state=ready&limit=100`)
        if (listed.status !== 200) throw new Error(`board ${boardId} read ${listed.status}`)
        return (listed.json.tasks ?? []).map((entry) => ({ boardTaskId: entry.message.id }))
      } catch (error) {
        totals.readFailures += 1
        throw error
      }
    },
    async claimTask(boardTaskId) {
      bump('claimAttempts', 'claimAttempts')
      const claimed = await call('POST', `/tasks/${boardTaskId}/claim`, { lease: 300 })
      if (claimed.status === 200) {
        bump('grants', 'grants')
        granted.set(boardTaskId, claimed.json.claim)
      }
      return { ok: claimed.status === 200, status: claimed.status, claim: claimed.json.claim }
    },
    async releaseTask(boardTaskId, claim) {
      const released = await call('POST', `/tasks/${boardTaskId}/release`, { epoch: claim?.epoch, token: claim?.token })
      if (released.status === 200) bump('releases', 'releases')
      return { ok: released.status === 200, status: released.status }
    },
    async completeTask(boardTaskId, result) {
      const claim = granted.get(boardTaskId)
      if (claim === undefined) return { ok: false, status: 0 }
      const completed = await call('POST', `/tasks/${boardTaskId}/complete`, { epoch: claim.epoch, token: claim.token, result })
      if (completed.status === 200) bump('completes', 'completes')
      return { ok: completed.status === 200, status: completed.status }
    },
    async readTask(boardTaskId) {
      bump('reads', 'readAttempts')
      try {
        const read = await call('GET', `/messages/${boardTaskId}`)
        if (read.status !== 200) throw new Error(`board ${boardId} read ${read.status}`)
        return { id: read.json.message.id, ...read.json.message.task }
      } catch (error) {
        totals.readFailures += 1
        throw error
      }
    },
    async tasksInState(state) {
      bump('reads', 'readAttempts')
      const listed = await call('GET', `/tasks?channel=${CHANNEL}&state=${state}&limit=100`)
      if (listed.status !== 200) throw new Error(`board ${boardId} read ${listed.status}`)
      return listed.json.tasks ?? []
    },
    claimFor(boardTaskId) {
      return granted.get(boardTaskId)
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
    // Every live reservation the worker holds: Task rows that took a slot, plus every branch reservation nobody
    // has released yet (#155). One number, because the store itself checks capacity over both.
    taskSlots() {
      return Number(this.tasksDb.prepare('SELECT COUNT(*) AS n FROM task_ledger WHERE slot_held=1').get().n)
    },
    branchSlots() {
      return Number(this.tasksDb.prepare('SELECT COUNT(*) AS n FROM branch_reservations WHERE settled_at IS NULL').get().n)
    },
    slots() {
      return this.taskSlots() + this.branchSlots()
    },
    queuedHead() {
      const row = this.tasksDb.prepare(`SELECT id FROM task_ledger
        WHERE status='queued' AND hold_code IS NULL AND next_at<=?
        ORDER BY not_before, rowid LIMIT 1`).get(Date.now())
      if (row === undefined) return undefined
      return { id: row.id, key: this.ledger.filingForTask(row.id)?.obligation_key }
    },
    row(taskId) {
      return this.tasksDb.prepare('SELECT id, scope, status, execution_id, slot_held FROM task_ledger WHERE id=?').get(taskId)
    },
    // A real branch reservation, taken and released through the store's own #99/#155 API. It holds one of the same
    // worker slots a Task claim does, and only Pi evidence (or a definite non-admission of the exact request) returns it.
    reserveBranch({ branchExecutionId, requestId }) {
      return this.store.reserveBranch({ branchExecutionId, requestId, now: Date.now() })
    },
    settleBranch({ branchExecutionId, requestId }) {
      return this.store.settleBranchReservation({ branchExecutionId, requestId, evidence: { kind: 'not_admitted', requestId }, now: Date.now() })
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

// The worker the rotator drives: capacity and filing are the real ledger's. `beforeFile` is the seam a real race
// needs - another handle taking the last slot between this worker's eligibility read and its own filing + claim.
function workerOf(pod, { beforeFile = null } = {}) {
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
    file({ key, boardId, boardTaskId, epoch, attempt }) {
      beforeFile?.()
      return pod.store.create({
        owner: OWNER,
        agent: AGENT,
        scope: `${PRIVATE_SCOPE}:${boardId}`,
        originTurnId: `board:${boardId}:${boardTaskId}:attempt:${attempt}:epoch:${epoch}`,
        title: `Board ${boardId} task ${boardTaskId}`,
        input: `Run the claimed obligation ${boardTaskId} on ${boardId}`,
        key,
        now: Date.now(),
      })
    },
    // The real ledger's cancellation, before the Board lead is handed back. It is terminal: no `claim()` can ever
    // select the row again, which is what makes "no stale queued row" a durable fact rather than a policy promise.
    abandon(taskId) {
      const row = pod.row(taskId)
      if (row === undefined) return { ok: false, status: 'missing' }
      if (row.status === 'cancelled') return { ok: true, status: 'cancelled' }
      const cancelled = pod.store.cancel(row.scope, taskId, Date.now())
      return { ok: cancelled.task?.status === 'cancelled', status: cancelled.task?.status }
    },
  }
}

/**
 * One admitted execution, through real Pi: beginAdmission -> Pi input -> recordAdmission. The submission is a real
 * durable submission with a faux model answer, so a slot is only released by the sequence a worker uses.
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

// Every decision step in the run is counted, in every scenario: the number is the run's, not one phase's.
async function step(rotator) {
  metrics.steps += 1
  return rotator.step()
}

const claimedOf = (outcome) => ({ id: outcome.localTaskId, execution_id: outcome.executionId })

// The real Board evidence for "no idle claim": every task the Board reports as claimed must be exactly one running
// local execution holding a slot, and the slot count must match the number of claims still held.
async function assertClaimsBackedByRows(scope, pod, boards, { expectSlots }) {
  const idle = []
  let held = 0
  for (const board of boards) {
    for (const entry of await board.tasksInState('claimed')) {
      held += 1
      const boardTaskId = entry.message.id
      const filing = pod.ledger.filings().find((candidate) => candidate.board_id === board.boardId && candidate.board_task_id === boardTaskId)
      const row = filing?.local_task_id == null ? undefined : pod.row(filing.local_task_id)
      const backed = filing?.state === 'admitted' && row?.status === 'running' && row.slot_held === 1
      if (!backed) idle.push(`${board.boardId}:${boardTaskId}`)
    }
  }
  check(scope, 'every Board claim is backed by one running local execution (Board evidence, not the local count)',
    idle.length === 0 && held === expectSlots && pod.taskSlots() === expectSlots,
    `claims on the Boards=${held} localTaskSlots=${pod.taskSlots()} expected=${expectSlots}${idle.length ? ` idle=${idle.join(',')}` : ''}`)
  return held
}

function accountScenario(pod) {
  metrics.ledgerClaims += pod.ledger.board(BOARD_A).claims + pod.ledger.board(BOARD_B).claims
  metrics.abandonedLeads += pod.ledger.abandonedLeads().length
}

// ---------------------------------------------------------------------------
// S1: capacity over real branches, then sustained two-Board load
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

    // ---- Phase 0: capacity is every live reservation. Three real branch reservations fill the worker; no Task may
    //      claim, and the policy reads no Board at all.
    const branches = [1, 2, 3].map((index) => {
      const branchExecutionId = `${index}`.repeat(32)
      const requestId = `pilot-branch-request-${index}`
      const reserved = pod.reserveBranch({ branchExecutionId, requestId })
      metrics.branchesReserved += reserved.admitted === true ? 1 : 0
      return { branchExecutionId, requestId, reserved }
    })
    check(scope, 'three real branch reservations take every slot the store will give', pod.branchSlots() === MAX_RUNNING && pod.taskSlots() === 0 && pod.slots() === MAX_RUNNING, `branches=${pod.branchSlots()} tasks=${pod.taskSlots()}`)
    check(scope, 'the store itself refuses a Task claim while branches hold all the capacity', pod.store.claim(Date.now()) === undefined && pod.slots() === MAX_RUNNING, `slots=${pod.slots()}`)
    const branchReads = boardA.counters.reads + boardB.counters.reads
    const branchClaims = boardA.counters.claimAttempts + boardB.counters.claimAttempts
    let branchBlockedSteps = 0
    for (let index = 0; index < 4; index += 1) {
      const outcome = await step(rotator)
      if (outcome.status === 'capacity' && outcome.boardReads === 0 && outcome.boardClaims === 0) branchBlockedSteps += 1
    }
    check(scope, 'a worker filled by branches reads and claims no Board', branchBlockedSteps === 4
      && boardA.counters.reads + boardB.counters.reads === branchReads
      && boardA.counters.claimAttempts + boardB.counters.claimAttempts === branchClaims,
      `${branchBlockedSteps}/4 capacity steps, reads=${boardA.counters.reads + boardB.counters.reads - branchReads} claims=${boardA.counters.claimAttempts + boardB.counters.claimAttempts - branchClaims}`)
    // The branch API releases only on a definite non-admission of that exact request - the truth here, because no
    // submission was ever placed for these reservations.
    const branchReleases = branches.map((branch) => pod.settleBranch(branch).released)
    check(scope, 'each branch reservation is released by the definite non-admission of its own request',
      branchReleases.every((released) => released === true), branchReleases.join(','))
    check(scope, 'released branches return every slot', pod.slots() === 0, `slots=${pod.slots()}`)

    // ---- Phase 1: capacity before claim. Three Task slots held by admitted work; the Boards are not asked.
    const held = []
    for (let index = 0; index < MAX_RUNNING; index += 1) {
      const outcome = await step(rotator)
      if (outcome.status !== 'claimed' || outcome.source !== 'board') throw new Error(`expected a Board claim while filling capacity: ${outcome.status}/${outcome.source}`)
      served.push(outcome.boardId)
      await admit(pod, claimedOf(outcome))
      held.push(outcome)
    }
    check(scope, 'three admitted executions hold all three slots', pod.slots() === MAX_RUNNING, `slots=${pod.slots()}`)
    await assertClaimsBackedByRows(scope, pod, [boardA, boardB], { expectSlots: MAX_RUNNING })

    const beforeReads = boardA.counters.reads + boardB.counters.reads
    const beforeClaims = boardA.counters.claimAttempts + boardB.counters.claimAttempts
    const beforeFilings = pod.ledger.filings().length
    let fullSteps = 0
    let fullStepsWithoutRead = 0
    for (let index = 0; index < 8; index += 1) {
      const outcome = await step(rotator)
      if (outcome.status !== 'capacity') throw new Error(`expected a capacity refusal, got ${outcome.status}`)
      fullSteps += 1
      if (outcome.boardReads === 0 && outcome.boardClaims === 0) fullStepsWithoutRead += 1
    }
    metrics.capacityRefusals = fullSteps
    metrics.capacityRefusalsWithoutRead = fullStepsWithoutRead
    check(scope, 'a full worker admits nothing for eight consecutive steps', fullSteps === 8, `capacity steps=${fullSteps}`)
    check(scope, 'a full worker reads and claims no Board at all, so no idle claim accumulates',
      boardA.counters.reads + boardB.counters.reads === beforeReads
      && boardA.counters.claimAttempts + boardB.counters.claimAttempts === beforeClaims
      && pod.ledger.filings().length === beforeFilings,
      `reads=${boardA.counters.reads + boardB.counters.reads - beforeReads} claims=${boardA.counters.claimAttempts + boardB.counters.claimAttempts - beforeClaims}`)
    check(scope, 'every capacity refusal was decided before any Board read', fullStepsWithoutRead === 8, `${fullStepsWithoutRead}/8`)

    // ---- Phase 2: sustained load. Free the slots and let the rotation serve both Boards, staying at capacity.
    for (const outcome of held) {
      await finish(pod, claimedOf(outcome))
      const owning = outcome.boardId === BOARD_A ? boardA : boardB
      const completed = await owning.completeTask(outcome.boardTaskId, `result ${outcome.boardTaskId}`)
      if (!completed.ok) throw new Error(`board refused the completion of ${outcome.boardTaskId}`)
    }

    const inFlight = []
    let maxRunning = pod.slots()
    let drained = false
    for (let round = 0; round < 120 && (inFlight.length > 0 || !drained); round += 1) {
      if (inFlight.length < MAX_RUNNING && !drained) {
        const outcome = await step(rotator)
          if (outcome.status === 'claimed') {
          if (outcome.source === 'board') served.push(outcome.boardId)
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
    const obligations = filings.map((filing) => filing.obligation_key)
    const attempts = filings.map((filing) => filing.local_key)
    const executions = filings.map((filing) => filing.execution_key).filter((key) => key !== null)
    const claimsA = pod.ledger.board(BOARD_A).claims
    const claimsB = pod.ledger.board(BOARD_B).claims
    const alternating = served.every((boardId, index) => index === 0 || boardId !== served[index - 1])

    check(scope, 'both Boards advance under sustained load, and neither is starved', claimsA === 8 && claimsB === 8, `A=${claimsA} B=${claimsB}`)
    check(scope, 'the rotation alternates Boards instead of draining one', alternating && served.length === 16, served.join(','))
    check(scope, 'the served share of the two Boards differs by at most one', Math.abs(claimsA - claimsB) <= 1, `A=${claimsA} B=${claimsB}`)
    check(scope, 'the worker never runs more executions than its configured capacity',
      maxRunning === MAX_RUNNING && pod.slots() === 0, `max=${maxRunning} limit=${MAX_RUNNING} now=${pod.slots()}`)
    check(scope, 'every Board task reached a terminal state on its own Board',
      (await boardA.tasksInState('ready')).length === 0 && (await boardB.tasksInState('ready')).length === 0
      && (await boardA.tasksInState('claimed')).length === 0 && (await boardB.tasksInState('claimed')).length === 0
      && boardA.counters.completes === 8 && boardB.counters.completes === 8,
      `A completes=${boardA.counters.completes} B completes=${boardB.counters.completes}`)
    check(scope, 'sixteen obligations became sixteen local Task attempts under sixteen distinct keys',
      obligations.length === 16 && new Set(obligations).size === 16 && new Set(attempts).size === 16
      && new Set(obligations.filter((key) => key.startsWith(`board-task:${BOARD_A}:`))).size === 8
      && new Set(obligations.filter((key) => key.startsWith(`board-task:${BOARD_B}:`))).size === 8,
      `${obligations.length} rows, ${new Set(obligations).size} obligations, ${new Set(attempts).size} attempts`)
    check(scope, 'one admitted execution per obligation, named by its Board and epoch',
      executions.length === 16 && new Set(executions).size === 16
      && executions.every((key) => /^board-exec:pilot-board-[ab]:\d+:\d+$/.test(key)),
      executions.slice(0, 2).join(' '))
    check(scope, 'a replayed filing of the same attempt key returns the same local Task',
      (() => {
        const filing = filings[0]
        const replayed = pod.store.create({
          owner: OWNER, agent: AGENT, scope: `${PRIVATE_SCOPE}:${filing.board_id}`,
          originTurnId: 'replay', title: 'replay', input: 'replay', key: filing.local_key, now: Date.now(),
        })
        return replayed.id === filing.local_task_id
      })())
    check(scope, 'no Board claim was handed back and nothing was cancelled on the happy path',
      boardA.counters.releases + boardB.counters.releases === 0 && pod.ledger.filings().every((filing) => filing.state === 'admitted'),
      `A releases=${boardA.counters.releases} B releases=${boardB.counters.releases}`)
    await assertClaimsBackedByRows(scope, pod, [boardA, boardB], { expectSlots: 0 })
    accountScenario(pod)
    check(scope, 'the ledger counted exactly the claims the Boards granted', pod.ledger.board(BOARD_A).claims + pod.ledger.board(BOARD_B).claims === 16, `ledger=${pod.ledger.board(BOARD_A).claims + pod.ledger.board(BOARD_B).claims}`)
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
    await boardA.createTasks(6, 'a')
    await boardB.createTasks(6, 'b')

    pod = await openPod(dirs[2], { maxRunningTasks: MAX_RUNNING })
    const rotator = createFairRotator({ boards: [boardA, boardB], worker: workerOf(pod), ledger: pod.ledger })
    const holders = []
    for (let index = 0; index < MAX_RUNNING; index += 1) {
      const outcome = await step(rotator)
      await admit(pod, claimedOf(outcome))
      holders.push(outcome)
    }
    check(scope, 'three real admitted executions fill the worker', pod.slots() === MAX_RUNNING, `slots=${pod.slots()}`)

    const beforeReads = boardA.counters.reads + boardB.counters.reads
    const beforeClaims = boardA.counters.claimAttempts + boardB.counters.claimAttempts
    const beforeFilings = pod.ledger.filings().length

    const startedAt = Date.now()
    const turn = await withDeadline(20_000, 'interactive turn', () => pod.turn('main', 'INTERACTIVE: what is waiting?', 'pilot-interactive:1'))
    const interactiveMs = Date.now() - startedAt
    metrics.interactiveTurnMs = interactiveMs
    check(scope, 'an interactive turn completes while every background slot is held',
      turn.status === 'done' && interactiveMs < 10_000, `${turn.status} in ${interactiveMs} ms`)
    check(scope, 'the interactive turn consumed no background slot, Board read or Board claim',
      pod.slots() === MAX_RUNNING && pod.ledger.filings().length === beforeFilings
      && boardA.counters.claimAttempts + boardB.counters.claimAttempts === beforeClaims
      && boardA.counters.reads + boardB.counters.reads === beforeReads,
      `slots=${pod.slots()} claims=${boardA.counters.claimAttempts + boardB.counters.claimAttempts - beforeClaims}`)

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
    const resumed = await step(rotator)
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
    const privateClaims = pod.ledger.board(BOARD_A).claims + pod.ledger.board(BOARD_B).claims
    accountScenario(pod)
    check(scope, 'the ledger counted exactly the claims this scenario took', privateClaims === 3, `ledger=${privateClaims}`)
  } finally {
    await pod?.close()
    await shutdownBoards()
  }
}

// ---------------------------------------------------------------------------
// S3: recovery across a cold reopen - rotation, attempts and slots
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
      const outcome = await step(rotator)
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
    const filingsBefore = pod.ledger.filings().length

    await pod.close()
    pod = await openPod(dirs[2], { maxRunningTasks: 2 })
    rotator = createFairRotator({ boards: [boardA, boardB], worker: workerOf(pod), ledger: pod.ledger })
    const snapshotAfter = pod.ledger.snapshot([BOARD_B, BOARD_A])

    check(scope, 'the rotation cursor, counters, attempts and unresolved state survive the reopen',
      JSON.stringify(snapshotAfter) === JSON.stringify(snapshotBefore), `cursor ${cursorBefore} -> ${snapshotAfter.cursor}`)
    check(scope, 'the reopened worker still holds exactly the slots its running rows reserved',
      pod.slots() === 2 && pod.store.claim(Date.now()) === undefined, `slots=${pod.slots()}`)
    check(scope, 'reopening does not start a second execution for a running row',
      pod.ledger.filings().length === filingsBefore
      && pod.row(running[0].localTaskId).execution_id === executionsBefore[0]
      && pod.row(running[1].localTaskId).execution_id === executionsBefore[1],
      `filings=${pod.ledger.filings().length}`)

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
      `slots=${pod.slots()} status=${pod.row(running[0].localTaskId).status}`)
    const ownerOf = (outcome) => (outcome.boardId === BOARD_A ? boardA : boardB)
    await ownerOf(running[0]).completeTask(running[0].boardTaskId, 'result after recovery')

    const next = await step(rotator)
    check(scope, 'the waiting private obligation is claimed first after recovery',
      next.status === 'claimed' && next.source === 'local' && next.localTaskId === privateQueued.id, `${next.status}/${next.source}`)
    await admit(pod, claimedOf(next))
    await finish(pod, claimedOf(next))
    await finish(pod, claimedOf(running[1]))
    await ownerOf(running[1]).completeTask(running[1].boardTaskId, 'result after recovery')
    check(scope, 'every slot is free again after recovery', pod.slots() === 0, `slots=${pod.slots()}`)

    const resumed = await step(rotator)
    const expectedBoard = [BOARD_B, BOARD_A][cursorBefore]
    check(scope, 'the rotation resumes at the persisted cursor after the reopen',
      resumed.status === 'claimed' && resumed.boardId === expectedBoard, `${resumed.boardId} (expected ${expectedBoard})`)
    await admit(pod, claimedOf(resumed))
    await finish(pod, claimedOf(resumed))
    check(scope, 'no slot leaked across the reopen', pod.slots() === 0 && pod.store.claim(Date.now()) === undefined, `slots=${pod.slots()}`)
    const recoveredClaims = pod.ledger.board(BOARD_A).claims + pod.ledger.board(BOARD_B).claims
    accountScenario(pod)
    check(scope, 'the ledger counted every claim across the reopen', recoveredClaims === 3, `ledger=${recoveredClaims}`)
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
    for (let round = 0; round < 2; round += 1) {
      const outcome = await step(rotator)
      servedFirst.push(outcome.boardId)
      await admit(pod, claimedOf(outcome))
      await finish(pod, claimedOf(outcome))
      await completeOn(outcome)
    }
    check(scope, 'the two Boards alternate before the outage', servedFirst.join(',') === `${BOARD_A},${BOARD_B}`, servedFirst.join(','))

    await started.running[0].close()
    const frozenClaims = boardA.counters.claimAttempts
    const frozenReads = boardA.counters.reads
    let worstStep = 0
    const servedDuringOutage = []
    for (let round = 0; round < 4; round += 1) {
      const startedAt = Date.now()
      const outcome = await withDeadline(10_000, 'step during outage', () => step(rotator))
      worstStep = Math.max(worstStep, Date.now() - startedAt)
      if (outcome.status !== 'claimed') throw new Error(`outage round ${round} did not claim: ${outcome.status}`)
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
      && boardA.counters.claimAttempts === frozenClaims
      && boardA.counters.reads - frozenReads === 4,
      `outages=${pod.ledger.board(BOARD_A).outages} claims=${boardA.counters.claimAttempts - frozenClaims} failed reads=${boardA.counters.reads - frozenReads}`)

    const restarted = await startBoard({ dir: dirs[0], tokens })
    runningBoards.push(restarted)
    boardA = connectBoard(restarted, { boardId: BOARD_A })
    const rotatorAfter = createFairRotator({ boards: [boardA, boardB], worker: workerOf(pod), ledger: pod.ledger })
    const servedAfter = []
    for (let round = 0; round < 3; round += 1) {
      const outcome = await step(rotatorAfter)
      servedAfter.push(outcome.boardId)
      await admit(pod, claimedOf(outcome))
      await finish(pod, claimedOf(outcome))
      await completeOn(outcome)
    }
    check(scope, 'the restarted Board is served again, in rotation with the other',
      servedAfter.includes(BOARD_A) && servedAfter.length === 3, servedAfter.join(','))
    const filingsA = pod.ledger.filings().filter((filing) => filing.board_id === BOARD_A)
    check(scope, 'the outage left no duplicate local Task for an already-filed obligation',
      filingsA.length === new Set(filingsA.map((filing) => filing.obligation_key)).size
      && filingsA.length === pod.ledger.board(BOARD_A).claims,
      `A filings=${filingsA.length} claims=${pod.ledger.board(BOARD_A).claims}`)
    await assertClaimsBackedByRows(scope, pod, [boardA, boardB], { expectSlots: 0 })
    accountScenario(pod)
  } finally {
    await pod?.close()
    await shutdownBoards()
  }
}

// ---------------------------------------------------------------------------
// S5: a real late capacity race, a lost claim reply, and reconciliation
// ---------------------------------------------------------------------------
async function contentionAndUncertainty() {
  const scope = 's5-contention'
  const dirs = await Promise.all([scratchDir('s5-a'), scratchDir('s5-b'), scratchDir('s5-pod')])
  const tokens = newTokens(['ada'])
  let pod
  try {
    const { boards: [boardA, boardB] } = await openScenarioBoards(dirs[0], dirs[1], tokens)
    await boardA.createTasks(1, 'a')
    await boardB.createTasks(3, 'b')

    pod = await openPod(dirs[2], { maxRunningTasks: 1 })
    let raced = false
    let raceHolder
    const worker = workerOf(pod, {
      // The real race: after this step's capacity read and its Board claim, another handle files and claims a
      // private obligation, so the slot is gone by the time this step files its own Task.
      beforeFile: () => {
        if (raced) return
        raced = true
        pod.store.create({
          owner: OWNER, agent: AGENT, scope: PRIVATE_SCOPE, originTurnId: 'race-holder',
          title: 'Private obligation that wins the last slot', input: 'takes the slot', key: 'race-holder-1', now: Date.now(),
        })
        raceHolder = pod.store.claim(Date.now())
      },
    })
    const rotator = createFairRotator({ boards: [boardA, boardB], worker, ledger: pod.ledger })

    // 1. The race: the Board grants the lead, the local claim is refused, the attempt is cancelled, the lead released.
    const racedAt = Date.now()
    const released = await step(rotator)
    const raceMs = Date.now() - racedAt
    metrics.contentionReleaseMs = raceMs
    check(scope, 'a real late capacity race releases the claim instead of dispatching',
      released.status === 'released' && released.reason === 'local-capacity' && raceHolder?.id !== undefined,
      `${released.status}/${released.reason} in ${raceMs} ms`)
    check(scope, 'the attempt was cancelled in the real ledger before the lead went back',
      released.cancelled?.ok === true && pod.row(released.localTaskId).status === 'cancelled',
      `cancelled=${released.cancelled?.ok} status=${pod.row(released.localTaskId).status}`)
    const releasedTask = await boardA.readTask(released.boardTaskId)
    check(scope, 'the Board-side release is real: the task is ready again and no completion was posted',
      released.released === true && releasedTask.state === 'ready' && boardA.counters.completes === 0,
      `state=${releasedTask.state} releases=${boardA.counters.releases}`)
    check(scope, 'the cancelled attempt holds no slot; the only slot is the obligation that won the race',
      pod.taskSlots() === 1 && pod.row(released.localTaskId).slot_held === 0
      && pod.row(raceHolder.id).slot_held === 1,
      `taskSlots=${pod.taskSlots()} cancelledSlot=${pod.row(released.localTaskId).slot_held}`)

    // Give the slot back and ask the store directly: the cancelled row is never a candidate.
    await admit(pod, { id: raceHolder.id, execution_id: raceHolder.execution_id })
    await finish(pod, { id: raceHolder.id, execution_id: raceHolder.execution_id })
    const bareClaim = pod.store.claim(Date.now())
    check(scope, 'no stale dispatch: after the release a bare claim finds nothing, not the cancelled row',
      bareClaim === undefined && pod.taskSlots() === 0, `claim=${bareClaim?.id ?? 'none'}`)

    // 2. The same obligation comes back as epoch 2 and attempt 2, and only that attempt is admitted.
    const attemptOneKey = pod.ledger.filingForTask(released.localTaskId).local_key
    const retried = await step(rotator)
    check(scope, 'the re-offered obligation is claimed again as a new epoch and a new attempt',
      retried.status === 'claimed' && retried.boardId === BOARD_A && retried.epoch === 2 && retried.attempt === 2,
      `${retried.status} ${retried.boardId} epoch=${retried.epoch} attempt=${retried.attempt}`)
    check(scope, 'the abandoned attempt and the new attempt are two distinct local Tasks',
      retried.localTaskId !== released.localTaskId
      && pod.ledger.filing(retried.obligation).local_key !== attemptOneKey
      && pod.ledger.filing(retried.obligation).attempt === 2,
      `${released.localTaskId} -> ${retried.localTaskId}`)
    await admit(pod, claimedOf(retried))
    await finish(pod, claimedOf(retried))
    await boardA.completeTask(retried.boardTaskId, 'result after the race')
    check(scope, 'only one execution exists for the obligation, and it is the epoch 2 attempt',
      pod.ledger.filing(retried.obligation).claimed_epoch === 2
      && pod.row(released.localTaskId).status === 'cancelled' && pod.row(retried.localTaskId).status === 'done',
      `cancelled=${pod.row(released.localTaskId).status} admitted=${pod.row(retried.localTaskId).status}`)

    // 3. A claim whose reply was lost *before* anything committed: reported, nothing local, reconciled by reading.
    let throwBefore = true
    const flakyBefore = {
      boardId: BOARD_B,
      readEligible: () => boardB.readEligible(),
      claimTask: async (boardTaskId) => {
        if (!throwBefore) return boardB.claimTask(boardTaskId)
        throwBefore = false
        boardB.counters.claimFailures += 1
        throw new Error('injected: claim reply lost before commit')
      },
      releaseTask: (boardTaskId, claim) => boardB.releaseTask(boardTaskId, claim),
      readTask: (boardTaskId) => boardB.readTask(boardTaskId),
    }
    const beforeRotator = createFairRotator({ boards: [flakyBefore], worker: workerOf(pod), ledger: pod.ledger })
    const uncertainBefore = await step(beforeRotator)
    check(scope, 'a claim that threw before committing is reported and nothing is filed or released',
      uncertainBefore.status === 'claim-uncertain' && pod.ledger.uncertainAll().length === 1
      && pod.ledger.filings().filter((filing) => filing.board_id === BOARD_B).length === 0 && pod.taskSlots() === 0,
      `${uncertainBefore.status} uncertain=${pod.ledger.uncertainAll().length} filings=${pod.ledger.filings().length}`)
    const reconciledReady = await beforeRotator.reconcile()
    check(scope, 'reconciliation reads the Board and clears an uncommitted claim without a release',
      reconciledReady.reconciled.length === 1 && reconciledReady.reconciled[0].observed === 'ready'
      && boardB.counters.releases === 0,
      JSON.stringify(reconciledReady.reconciled))
    const claimedOnce = await step(beforeRotator)
    check(scope, 'the task is then claimed once, as a fresh attempt',
      claimedOnce.status === 'claimed' && claimedOnce.attempt === 1 && pod.ledger.uncertainAll().length === 0,
      `${claimedOnce.status} attempt=${claimedOnce.attempt}`)
    await admit(pod, claimedOf(claimedOnce))
    await finish(pod, claimedOf(claimedOnce))
    await boardB.completeTask(claimedOnce.boardTaskId, 'result after the recovered claim')

    // 4. A claim whose reply was lost *after* committing: the Board holds a lead this pod cannot name. Reported as an
    //    abandoned lead - never executed, never released blindly - and the operator releases it with the token the
    //    Board granted on that request.
    let throwAfter = true
    const flakyAfter = {
      boardId: BOARD_B,
      readEligible: () => boardB.readEligible(),
      claimTask: async (boardTaskId) => {
        const granted = await boardB.claimTask(boardTaskId)
        if (!throwAfter) return granted
        throwAfter = false
        boardB.counters.claimFailures += 1
        throw new Error('injected: claim reply lost after commit')
      },
      releaseTask: (boardTaskId, claim) => boardB.releaseTask(boardTaskId, claim),
      readTask: (boardTaskId) => boardB.readTask(boardTaskId),
    }
    const afterRotator = createFairRotator({ boards: [flakyAfter], worker: workerOf(pod), ledger: pod.ledger })
    const uncertainAfter = await step(afterRotator)
    check(scope, 'a committed claim whose reply was lost creates no local Task and no execution',
      uncertainAfter.status === 'claim-uncertain' && pod.taskSlots() === 0
      && pod.ledger.filings().filter((filing) => filing.state === 'filed').length === 0,
      `${uncertainAfter.status} taskSlots=${pod.taskSlots()}`)
    const reconciledClaimed = await afterRotator.reconcile()
    const abandoned = pod.ledger.abandonedLeads()
    check(scope, 'reconciliation reports the lead it cannot name, with its epoch, and releases nothing',
      reconciledClaimed.reconciled[0]?.observed === 'claimed' && abandoned.length === 1 && abandoned[0].claim_epoch === 1
      && boardB.counters.releases === 0,
      `observed=${reconciledClaimed.reconciled[0]?.observed} epoch=${abandoned[0]?.claim_epoch} releases=${boardB.counters.releases}`)
    const heldByUs = await boardB.readTask(uncertainAfter.boardTaskId)
    check(scope, 'the Board really holds the unnamed lead', heldByUs.state === 'claimed', `state=${heldByUs.state}`)
    const operatorRelease = await boardB.releaseTask(uncertainAfter.boardTaskId, boardB.claimFor(uncertainAfter.boardTaskId))
    check(scope, 'the operator path releases the abandoned lead, so the run leaves no idle claim',
      operatorRelease.ok === true && (await boardB.readTask(uncertainAfter.boardTaskId)).state === 'ready',
      `released=${operatorRelease.ok}`)
    metrics.uncertainGrants = 1

    const finalClaim = await step(afterRotator)
    check(scope, 'after the operator release the task is claimed at epoch 2 as its first local attempt',
      finalClaim.status === 'claimed' && finalClaim.attempt === 1 && finalClaim.epoch === 2
      && finalClaim.localTaskId !== undefined,
      `${finalClaim.status} attempt=${finalClaim.attempt} epoch=${finalClaim.epoch}`)
    await admit(pod, claimedOf(finalClaim))
    await finish(pod, claimedOf(finalClaim))
    await boardB.completeTask(finalClaim.boardTaskId, 'result after the abandoned lead')

    // 5. A Board that keeps losing its claim reply cannot starve the other, and a repeated failure is not re-asked on
    //    every turn: the rotation passes the failure and serves the other Board inside the same step.
    await boardA.createTasks(1, 'a-flaky')
    await boardB.createTasks(2, 'b-rotation')
    let injectedFailures = 0
    const alwaysFlaky = {
      boardId: BOARD_A,
      readEligible: () => boardA.readEligible(),
      claimTask: async () => {
        injectedFailures += 1
        boardA.counters.claimFailures += 1
        throw new Error('injected: Board A never answers a claim')
      },
      releaseTask: (boardTaskId, claim) => boardA.releaseTask(boardTaskId, claim),
      readTask: (boardTaskId) => boardA.readTask(boardTaskId),
    }
    pod.ledger.setCursor(BOARD_A)
    const claimsBeforeFailing = pod.ledger.board(BOARD_A).claims
    const rotation = createFairRotator({ boards: [alwaysFlaky, boardB], worker: workerOf(pod), ledger: pod.ledger })
    const servedWhileFailing = []
    for (let turn = 0; turn < 2; turn += 1) {
      const outcome = await step(rotation)
      servedWhileFailing.push(`${outcome.status}:${outcome.boardId}`)
      if (outcome.status === 'claimed') {
        await admit(pod, claimedOf(outcome))
        await finish(pod, claimedOf(outcome))
        await boardB.completeTask(outcome.boardTaskId, 'result while the other Board kept failing')
      }
    }
    check(scope, 'a Board whose claim keeps failing is passed over in the same step, so the other Board still advances',
      servedWhileFailing.length === 2 && servedWhileFailing.every((entry) => entry === `claimed:${BOARD_B}`) && injectedFailures === 2,
      `${servedWhileFailing.join(',')} failures=${injectedFailures}`)
    check(scope, 'repeated failures leave one unresolved obligation, never a local Task or a Board claim',
      pod.ledger.uncertainAll().length === 1 && pod.ledger.board(BOARD_A).claims === claimsBeforeFailing
      && pod.taskSlots() === 0,
      `uncertain=${pod.ledger.uncertainAll().length} claimsA=${pod.ledger.board(BOARD_A).claims - claimsBeforeFailing} slots=${pod.taskSlots()}`)
    const recoveredBoard = { ...alwaysFlaky, claimTask: (boardTaskId) => boardA.claimTask(boardTaskId) }
    const recovered = await step(createFairRotator({ boards: [recoveredBoard, boardB], worker: workerOf(pod), ledger: pod.ledger }))
    check(scope, 'once it answers again the Board that kept failing is served, at epoch 1 and attempt 1',
      recovered.status === 'claimed' && recovered.boardId === BOARD_A && recovered.attempt === 1 && recovered.epoch === 1
      && pod.ledger.uncertainAll().length === 0,
      `${recovered.status} ${recovered.boardId} epoch=${recovered.epoch} attempt=${recovered.attempt} uncertain=${pod.ledger.uncertainAll().length}`)
    if (recovered.status === 'claimed') {
      await admit(pod, claimedOf(recovered))
      await finish(pod, claimedOf(recovered))
      await boardA.completeTask(recovered.boardTaskId, 'result after the repeated failures')
    }

    // 6. A cancellation the real ledger refuses keeps the Board lead: the release happens only once the local fence
    //    is closed, so no idle claim is left behind a Task nobody can stop.
    await boardA.createTasks(1, 'a-fence')
    let holder
    const unstopped = workerOf(pod, {
      beforeFile: () => {
        if (holder !== undefined) return
        pod.store.create({
          owner: OWNER, agent: AGENT, scope: PRIVATE_SCOPE, originTurnId: 'fence-holder',
          title: 'Private obligation that holds the only slot', input: 'holds the slot', key: 'fence-holder-1', now: Date.now(),
        })
        holder = pod.store.claim(Date.now())
      },
    })
    const releasesBeforeFence = boardA.counters.releases
    const ledgerReleasesBeforeFence = pod.ledger.board(BOARD_A).releases
    const heldBack = await step(createFairRotator({
      boards: [boardA], ledger: pod.ledger,
      worker: { ...unstopped, abandon: async () => ({ ok: false, status: 'refused' }) },
    }))
    const stillHeld = heldBack.boardTaskId === undefined ? undefined : await boardA.readTask(heldBack.boardTaskId)
    check(scope, 'a cancellation the real ledger refuses keeps the lead instead of handing it back',
      heldBack.status === 'abandon-failed' && heldBack.boardReleases === 0 && heldBack.released === false
      && boardA.counters.releases === releasesBeforeFence && stillHeld?.state === 'claimed'
      && pod.ledger.abandonPending().length === 1,
      `${heldBack.status} releases=${heldBack.boardReleases}/${boardA.counters.releases} state=${stillHeld?.state} pending=${pod.ledger.abandonPending().length}`)
    // The slot the holder took is given back, so the blocked turn is decided by the open fence and not by capacity.
    await admit(pod, { id: holder.id, execution_id: holder.execution_id })
    await finish(pod, { id: holder.id, execution_id: holder.execution_id })
    const blockedWhileOpen = await step(createFairRotator({
      boards: [boardA], ledger: pod.ledger, worker: { ...unstopped, abandon: async () => ({ ok: false, status: 'refused' }) },
    }))
    check(scope, 'the pending handback names the epoch it owes back, and admission stops while the fence is open',
      pod.ledger.abandonPending()[0]?.claim_epoch === 1 && pod.ledger.abandonPending()[0]?.reason === 'local-capacity'
      && blockedWhileOpen.status === 'blocked' && blockedWhileOpen.boardReads === 0,
      `epoch=${pod.ledger.abandonPending()[0]?.claim_epoch} reason=${pod.ledger.abandonPending()[0]?.reason} status=${blockedWhileOpen.status} reads=${blockedWhileOpen.boardReads}`)
    const fenced = await createFairRotator({ boards: [boardA], worker: workerOf(pod), ledger: pod.ledger }).reconcile()
    const afterFence = heldBack.boardTaskId === undefined ? undefined : await boardA.readTask(heldBack.boardTaskId)
    check(scope, 'confirming the cancellation hands the lead back once: the fence closes before the release',
      fenced.abandonPending.length === 0 && pod.row(heldBack.localTaskId).status === 'cancelled'
      && afterFence?.state === 'ready' && boardA.counters.releases === releasesBeforeFence + 1
      && pod.ledger.board(BOARD_A).releases === ledgerReleasesBeforeFence + 1,
      `pending=${fenced.abandonPending.length} cancelled=${pod.row(heldBack.localTaskId).status} state=${afterFence?.state} releases=${boardA.counters.releases}`)
    const reconciledAgain = await createFairRotator({ boards: [boardA], worker: workerOf(pod), ledger: pod.ledger }).reconcile()
    check(scope, 'a closed fence is not released twice, and the run ends with no slot held',
      reconciledAgain.abandonPending.length === 0 && boardA.counters.releases === releasesBeforeFence + 1
      && pod.taskSlots() === 0, `releases=${boardA.counters.releases} slots=${pod.taskSlots()}`)

    // 7. The cancellation finally takes, but the release commits and its reply is lost: the local fence is closed, the
    //    lead is recorded as unresolved, and the pending handback must close - otherwise every later turn re-sends a
    //    release the Board already committed and admits nothing behind it.
    let secondHolder
    const unstoppedAgain = workerOf(pod, {
      beforeFile: () => {
        if (secondHolder !== undefined) return
        pod.store.create({
          owner: OWNER, agent: AGENT, scope: PRIVATE_SCOPE, originTurnId: 'lost-ack-holder',
          title: 'Private obligation that holds the only slot', input: 'holds the slot', key: 'lost-ack-holder-1', now: Date.now(),
        })
        secondHolder = pod.store.claim(Date.now())
      },
    })
    const refusedAgain = await step(createFairRotator({
      boards: [boardA], ledger: pod.ledger,
      worker: { ...unstoppedAgain, abandon: async () => ({ ok: false, status: 'refused' }) },
    }))
    check(scope, 'the second refused cancellation is recorded with the epoch it owes back',
      refusedAgain.status === 'abandon-failed' && pod.ledger.abandonPending().length === 1
      && pod.ledger.abandonPending()[0].claim_epoch === refusedAgain.epoch,
      `${refusedAgain.status} epoch=${refusedAgain.epoch} pending=${pod.ledger.abandonPending()[0]?.claim_epoch}`)
    await admit(pod, { id: secondHolder.id, execution_id: secondHolder.execution_id })
    await finish(pod, { id: secondHolder.id, execution_id: secondHolder.execution_id })
    const releasesBeforeLostAck = boardA.counters.releases
    const ledgerReleasesBeforeLostAck = pod.ledger.board(BOARD_A).releases
    const lostAckBoard = {
      boardId: BOARD_A,
      readEligible: () => boardA.readEligible(),
      claimTask: (boardTaskId) => boardA.claimTask(boardTaskId),
      releaseTask: async (boardTaskId, claim) => {
        await boardA.releaseTask(boardTaskId, claim)
        throw new Error('injected: release reply lost after commit')
      },
      readTask: (boardTaskId) => boardA.readTask(boardTaskId),
    }
    const lostAck = await createFairRotator({ boards: [lostAckBoard], worker: workerOf(pod), ledger: pod.ledger }).reconcile()
    const lostAckLead = pod.ledger.abandonedLeads().find((lead) => lead.observed === 'release-unknown')
    const lostAckTask = refusedAgain.boardTaskId === undefined ? undefined : await boardA.readTask(refusedAgain.boardTaskId)
    check(scope, 'a lost release reply closes the pending handback without counting a release',
      lostAck.abandonPending.length === 0 && pod.row(refusedAgain.localTaskId).status === 'cancelled'
      && boardA.counters.releases === releasesBeforeLostAck + 1
      && pod.ledger.board(BOARD_A).releases === ledgerReleasesBeforeLostAck
      && pod.ledger.board(BOARD_A).last_outcome === 'release-uncertain',
      `pending=${lostAck.abandonPending.length} cancelled=${pod.row(refusedAgain.localTaskId).status} boardReleases=${boardA.counters.releases} ledgerReleases=${pod.ledger.board(BOARD_A).releases}`)
    check(scope, 'the unresolved release is kept as a lead at its former epoch, with no slot and no execution',
      lostAckLead?.claim_epoch === refusedAgain.epoch && lostAckTask?.state === 'ready' && pod.taskSlots() === 0,
      `epoch=${lostAckLead?.claim_epoch}/${refusedAgain.epoch} state=${lostAckTask?.state} slots=${pod.taskSlots()}`)
    const releasesAfterLostAck = boardA.counters.releases
    const resumed = await step(createFairRotator({ boards: [boardA], worker: workerOf(pod), ledger: pod.ledger }))
    check(scope, 'admission resumes instead of re-sending the committed release, and the former epoch is not replayed',
      resumed.status === 'claimed' && resumed.epoch === refusedAgain.epoch + 1 && resumed.attempt === refusedAgain.attempt + 1
      && boardA.counters.releases === releasesAfterLostAck,
      `${resumed.status} epoch=${resumed.epoch} attempt=${resumed.attempt} releases=${boardA.counters.releases}`)
    if (resumed.status === 'claimed') {
      await admit(pod, claimedOf(resumed))
      await finish(pod, claimedOf(resumed))
      await boardA.completeTask(resumed.boardTaskId, 'result after the lost release reply')
    }

    // 8. Board evidence at the end, and the claim arithmetic: one grant was lost to the reply that never came.
    check(scope, 'no idle claim survives the run: no Board task is left claimed and no slot is held',
      (await boardA.tasksInState('claimed')).length === 0 && (await boardB.tasksInState('claimed')).length === 0
      && pod.taskSlots() === 0, `slots=${pod.taskSlots()}`)
    const ledgerClaims = pod.ledger.board(BOARD_A).claims + pod.ledger.board(BOARD_B).claims
    const boardGrants = boardA.counters.grants + boardB.counters.grants
    accountScenario(pod)
    const releaseCount = boardA.counters.releases + boardB.counters.releases
    check(scope, 'the claim arithmetic is whole: every Board grant is either a ledger claim or a release',
      boardGrants === ledgerClaims + releaseCount && boardB.counters.claimFailures === 2
      && pod.ledger.abandonedLeads().length === 2,
      `grants=${boardGrants} ledger=${ledgerClaims} releases=${releaseCount} uncertainty=1 injectedFailures=${boardB.counters.claimFailures} unresolvedLeads=${pod.ledger.abandonedLeads().length}`)
  } finally {
    await pod?.close()
    await shutdownBoards()
  }
}

// ---------------------------------------------------------------------------
// S6: a real Board outage between the eligibility read and the claim
// ---------------------------------------------------------------------------
async function outageBetweenReadAndClaim() {
  const scope = 's6-read-then-down'
  const dirs = await Promise.all([scratchDir('s6-a'), scratchDir('s6-pod')])
  const tokens = newTokens(['ada'])
  let pod
  try {
    const runningA = await startBoard({ dir: dirs[0], tokens })
    runningBoards.push(runningA)
    let boardA = connectBoard(runningA, { boardId: BOARD_A })
    await boardA.setup()
    await boardA.createTasks(1, 'a')

    pod = await openPod(dirs[1], { maxRunningTasks: 1 })
    // The real fault: the Board answers the eligibility read and then goes away before the claim is sent.
    const dyingBoard = {
      boardId: BOARD_A,
      readEligible: () => boardA.readEligible(),
      claimTask: async (boardTaskId) => {
        await runningA.close()
        return boardA.claimTask(boardTaskId)
      },
      releaseTask: (boardTaskId, claim) => boardA.releaseTask(boardTaskId, claim),
      readTask: (boardTaskId) => boardA.readTask(boardTaskId),
    }
    const rotator = createFairRotator({ boards: [dyingBoard], worker: workerOf(pod), ledger: pod.ledger })
    const submissionsBefore = submissions.size
    const uncertain = await withDeadline(10_000, 'claim against a Board that just went down', () => step(rotator))
    check(scope, 'a Board that dies between the read and the claim is reported as an uncertain claim',
      uncertain.status === 'claim-uncertain' && pod.ledger.filings().length === 0 && pod.taskSlots() === 0,
      `${uncertain.status} filings=${pod.ledger.filings().length} slots=${pod.taskSlots()}`)
    check(scope, 'an uncertain claim executes nothing and releases nothing',
      pod.ledger.filings().length === 0 && boardA.counters.releases === 0 && submissions.size === submissionsBefore,
      `releases=${boardA.counters.releases}`)

    // The read that would resolve it cannot be made either: the entry stays, because an unanswered read is not
    // evidence that nothing was claimed.
    const unread = await rotator.reconcile()
    check(scope, 'reconciliation while the Board is still down keeps the claim unresolved',
      unread.reconciled.length === 1 && unread.reconciled[0].observed === 'unreadable'
      && pod.ledger.uncertainAll().length === 1,
      JSON.stringify(unread.reconciled))

    // The Board comes back on the same data: the request never reached it, so the task is ready and is claimed once.
    const restarted = await startBoard({ dir: dirs[0], tokens })
    runningBoards.push(restarted)
    boardA = connectBoard(restarted, { boardId: BOARD_A })
    const resumed = createFairRotator({ boards: [boardA], worker: workerOf(pod), ledger: pod.ledger })
    const reconciled = await resumed.reconcile()
    check(scope, 'once the Board is readable the uncommitted claim clears without a release',
      reconciled.reconciled[0]?.observed === 'ready' && pod.ledger.uncertainAll().length === 0
      && pod.ledger.abandonedLeads().length === 0,
      JSON.stringify(reconciled.reconciled))
    const claimed = await step(resumed)
    check(scope, 'the task is then claimed exactly once and admitted',
      claimed.status === 'claimed' && claimed.attempt === 1 && claimed.epoch === 1 && pod.taskSlots() === 1,
      `${claimed.status} attempt=${claimed.attempt} epoch=${claimed.epoch} slots=${pod.taskSlots()}`)
    await admit(pod, claimedOf(claimed))
    await finish(pod, claimedOf(claimed))
    await boardA.completeTask(claimed.boardTaskId, 'result after the outage')
    await assertClaimsBackedByRows(scope, pod, [boardA], { expectSlots: 0 })
    accountScenario(pod)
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
  await scenario('s5-contention', contentionAndUncertainty)
  await scenario('s6-read-then-down', outageBetweenReadAndClaim)
} finally {
  await shutdownBoards().catch(() => {})
  if (!keep) await Promise.all(scratch.map((dir) => rm(dir, { recursive: true, force: true })))
}

metrics.boardGrants = totals.grants
metrics.boardClaimAttempts = totals.claimAttempts
metrics.boardReleases = totals.releases
// One arithmetic for the whole run, across every scenario, reopen and reconnected Board: a grant is either a
// ledger claim or a release, and a claim nobody could name is reported rather than silently missing.
check('run', 'every Board grant across the run is a ledger claim or a release (no partial counters)',
  metrics.boardGrants === metrics.ledgerClaims + metrics.boardReleases,
  `grants=${metrics.boardGrants} attempts=${metrics.boardClaimAttempts} ledgerClaims=${metrics.ledgerClaims} releases=${metrics.boardReleases} uncertaintyReported=${metrics.uncertainGrants}`)
const failed = results.filter((result) => !result.ok)
if (asJson) {
  console.log(JSON.stringify({ passed: results.length - failed.length, failed: failed.length, metrics, results }, null, 2))
} else {
  for (const result of results) {
    console.log(`${result.ok ? 'PASS' : 'FAIL'}  ${result.scope.padEnd(13)} ${result.name}${result.detail ? `\n      ${result.detail}` : ''}`)
  }
  console.log(`\n${results.length - failed.length} passed, ${failed.length} failed`)
  console.log(`metrics: steps=${metrics.steps} boardGrants=${metrics.boardGrants} boardClaimAttempts=${metrics.boardClaimAttempts} ledgerClaims=${metrics.ledgerClaims} uncertainGrants=${metrics.uncertainGrants} boardReleases=${metrics.boardReleases} abandonedLeads=${metrics.abandonedLeads} maxRunning=${metrics.maxObservedRunning} branchesReserved=${metrics.branchesReserved} interactive=${metrics.interactiveTurnMs}ms privateFile=${metrics.privateFileMs}ms outageStep=${metrics.outageStepMs}ms${keep ? ' (temporary directories kept)' : ''}`)
}
if (failed.length > 0) process.exitCode = 1
