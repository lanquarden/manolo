// The opt-in fault-injection run for the #100/#92 **decision -> unblock -> resume** boundary. It is
// standalone and not part of `npm run check` or the pilot run - no `*.test.mjs` name, no root test
// discovery, no runtime path.
//
// It uses two real authorities and no imitation of either:
//
//   * the pod's Task ledger, `src/task-store.mjs`, on its own temporary SQLite file - the parked Task,
//     its immutable offer, its first-wins typed response and its append-only `task_inbox_receipts` row;
//   * the pinned `@vercel/board@0.75.0` over its real HTTP API on loopback, with a real task, a real
//     claim, a real block (hold) and a real unblock.
//
// The pilot's own receipt (`decision-receipts.mjs`) binds the exact ledger receipt and offer revision
// to one Board task and hold epoch. It never becomes consent: `reconcile` recomputes the decision from
// the ledger before every read or write, and `resumeOnce` stays shut until the Board's own
// `task.unblocked` event names this operation's reconciler at the bound epoch.
//
//   node decision-recovery.mjs [--json] [--keep]
//
// Faults injected: two authorized responders racing one offer; a crash between the admitted response and
// the Board unblock; a lost unblock acknowledgement; a Board outage; an unauthorized responder, revoked
// membership and agent self-approval; a superseded offer; a thread reply; an unblock with no consent.
// Every case counts the unblock POSTs that actually left the process and reads the Board's own event
// stream, so "one effect" is an observation and not a claim.
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openTaskStore } from '../../src/task-store.mjs'
import {
  HOLD_KIND,
  decisionFromItem,
  decisionOperationIdentity,
  holdReasonFor,
  openDecisionReceipts,
  reconcile,
  resumeOnce,
} from './decision-receipts.mjs'
import { newTokens, startBoard } from './server.mjs'

const args = new Set(process.argv.slice(2))
const keep = args.has('--keep')
const asJson = args.has('--json')
const CHANNEL = 'private/decide'
// A stable caller-owned board identifier, never the loopback URL: a port changes across a restart.
const BOARD = 'pilot-board:private-decide'
const ADA = 'pilot:user:ada'
const GRACE = 'pilot:user:grace'
const MALLORY = 'pilot:user:mallory'
const RECONCILER = ADA
const OWNER = 'ada'
const AGENT = 'pilot-agent'
const SCOPE = 'pilot-decision-race'
const SUBMISSION = 'pilot-submission:decision:1'
const CHOICES = [
  { id: 'blue_green', label: 'Blue/green cutover now', recommended: true },
  { id: 'canary_10', label: 'Run a 10% canary first' },
]
const results = []
const scratch = []

// Every listener, SQLite handle and timer this run opens is registered here. A scenario that threw used
// to leave its Board listening: the checks finished, and the process lived on for hours. Cleanup runs
// from `finally` - per group for the injected lifecycle failure, and once more for the whole run.
const resources = []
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
    try { await entry.close() } catch (error) { failures.push(`${entry.label}: ${error?.name ?? 'Error'}`) }
  }
  return failures
}
const alive = group => resources.filter(entry => !entry.closed && (group === undefined || entry.group === group))

function check(scope, name, ok, detail) {
  results.push({ scope, name, ok: Boolean(ok), ...(detail === undefined ? {} : { detail: String(detail).slice(0, 600) }) })
}

async function scenario(name, body) {
  try {
    await body()
  } catch (error) {
    check(name, 'scenario ran to the end', false, error.stack ?? error)
  }
}

async function scratchDir(name) {
  const dir = await mkdtemp(join(tmpdir(), `manolo-decision-${name}-`))
  scratch.push(dir)
  return dir
}

/** The real Task ledger on its own file. Two calls open two handles, as two responders or a restart would. */
function openLedger(file, group = 'run') {
  const db = new DatabaseSync(file)
  const store = openTaskStore(db)
  let closed = false
  const handle = {
    store,
    get closed() { return closed },
    close() {
      if (closed) return
      closed = true
      try { db.close() } catch { /* already closed */ }
    },
  }
  track(`ledger ${file}`, handle.close, group)
  return handle
}

/** The pilot's own receipt store, registered so a failed scenario cannot keep its SQLite handle open. */
function openReceipts(file, group = 'run') {
  const store = openDecisionReceipts(file)
  track(`decision receipts ${file}`, () => store.close(), group)
  return store
}

/** Starts a real Board over an isolated directory and registers its listener for cleanup. */
async function launchBoard({ dir, tokens, group = 'run' }) {
  const running = await startBoard({ dir, tokens })
  track(`board ${running.url}`, () => running.close(), group)
  return running
}

/** Files, claims, admits and parks one Task on the real ledger, and returns the immutable offer's identity. */
function parkFresh(file, { key, now = Date.now(), audience = [OWNER, 'grace'] }) {
  const ledger = openLedger(file)
  const task = ledger.store.create({
    owner: OWNER, agent: AGENT, scope: SCOPE, originTurnId: 'pilot-turn',
    title: `Pilot decision ${key}`, input: 'A pilot decision is parked.', key, now,
  })
  const claimed = ledger.store.claim(now)
  if (!claimed || claimed.id !== task.id) throw new Error('the fresh ledger did not claim its own Task')
  ledger.store.recordAdmission({ taskId: task.id, executionId: claimed.execution_id, submissionId: SUBMISSION, now })
  const parked = ledger.store.park({
    taskId: task.id, executionId: claimed.execution_id, kind: 'question',
    title: 'Which cutover?', body: { markdown: 'Choose one route. A reply is discussion, not a decision.' },
    choices: CHOICES, audience, author: AGENT, key: `${key}:park`, submissionId: SUBMISSION, now,
  })
  return {
    ledger, taskId: task.id, executionId: claimed.execution_id,
    itemId: parked.itemId, offerRevision: parked.offerRevision,
  }
}

/** The ledger's own projection of the exact decision: the authority a Board row can never replace. */
function decisionOf(ledger, taskId, itemId) {
  const detail = ledger.store.get(SCOPE, taskId)
  return decisionFromItem(detail?.items?.find(entry => entry.id === itemId), { taskId, itemId })
}

/** The queue fact the resume gate needs, read directly from the ledger's own row. */
function queueOf(file, taskId) {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    const row = db.prepare('SELECT status, resume_item_id FROM task_ledger WHERE id=?').get(taskId)
    return row ? { status: row.status, resumeItemId: row.resume_item_id } : undefined
  } finally {
    db.close()
  }
}

/** How many ledger consent receipts this item holds. One is the property; two would be a duplicate decision. */
function consentReceipts(file, itemId) {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    return Number(db.prepare("SELECT count(*) AS count FROM task_inbox_receipts WHERE item_id=? AND status IN ('answered','declined')").get(itemId)?.count ?? 0)
  } finally {
    db.close()
  }
}

/** A caller bound to one running Board. It counts every POST and every unblock that left this process. */
function connect(getRunning) {
  const counter = { posts: 0, unblocks: 0, reads: 0 }
  const call = async (who, method, path, body) => {
    const running = getRunning()
    if (method === 'GET') counter.reads += 1
    if (method === 'POST') {
      counter.posts += 1
      if (String(path).includes('/unblock')) counter.unblocks += 1
    }
    const response = await fetch(`${running.url}${path}`, {
      method,
      headers: { authorization: `Bearer ${running.tokens[who]}`, 'content-type': 'application/json' },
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
    /** The authoritative task view, read by ID, with the message id bound so its identity is checkable. */
    async readTask(taskId) {
      const answer = await call('ada', 'GET', `/messages/${taskId}`)
      const message = answer.json?.message
      if (!message?.task) return undefined
      return { id: message.id, ...message.task }
    },
    /** The Board's own event stream for the channel, `after=0` so nothing is hidden by a stale cursor. */
    async readEvents() {
      const answer = await call('ada', 'GET', `/events?channel=${CHANNEL}&after=0`)
      return answer.json?.events ?? []
    },
    /** A real task, a real claim, then a real hold for a person. The hold ends the claim. */
    async createHeld(text, reason) {
      const task = (await call('ada', 'POST', '/tasks', { channel: CHANNEL, text })).json.task
      const claim = (await call('ada', 'POST', `/tasks/${task.id}/claim`, { lease: 300 })).json.claim
      const blocked = await call('ada', 'POST', `/tasks/${task.id}/block`, {
        kind: HOLD_KIND, reason, epoch: claim.epoch, token: claim.token,
      })
      if (blocked.status !== 200) throw new Error(`the board did not hold the task: ${blocked.status}`)
      const held = await this.readTask(task.id)
      return { taskId: task.id, holdEpoch: held.epoch }
    },
    /**
     * The unblock closure `reconcile` calls. The reconciler's token lives here in the caller's memory and
     * never crosses into the receipt store. `lose-ack` performs the write and then loses the reply.
     */
    unblockAs(taskId, { fault = 'none' } = {}) {
      return async () => {
        const answer = await call('ada', 'POST', `/tasks/${taskId}/unblock`, {})
        if (fault === 'lose-ack') throw new Error('the reply was lost after the board committed')
        return answer
      }
    },
    /** A member's ordinary thread reply. It writes a message and nothing else. */
    replyAs(who, taskId, text) {
      return call(who, 'POST', '/messages', { re: taskId, text })
    },
  }
}

/** Creates the private channel and grants, the way the Board's own docs allow when a host makes its grants. */
async function privatePlan(call) {
  await call('ada', 'POST', '/grants', { principals: [{ kind: 'everyone' }], can: { [`${CHANNEL}/`]: [] } })
  await call('ada', 'POST', '/grants', { principals: [{ kind: 'user', userId: 'ada' }], can: { [`${CHANNEL}/`]: 'all' } })
  await call('ada', 'POST', '/grants', { principals: [{ kind: 'user', userId: 'grace' }], can: { [`${CHANNEL}/`]: ['read', 'post', 'label'] } })
  await call('ada', 'POST', '/channels', { path: CHANNEL })
}

const eventsFor = (events, taskId) => (Array.isArray(events) ? events : [])
  .filter(event => String(event?.payload?.id) === String(taskId))
const unblocksFor = (events, taskId) => eventsFor(events, taskId).filter(event => event.type === 'task.unblocked')

/** Prepares one operation from the ledger's exact decision, and returns the receipt plus its id. */
function prepareOperation(receipts, ledger, spot, boardTaskId, holdEpoch) {
  const decision = decisionOf(ledger, spot.taskId, spot.itemId)
  if (!decision) throw new Error('the ledger has no decision to prepare')
  const record = receipts.prepare({
    board: BOARD, boardTaskId, taskId: spot.taskId, itemId: spot.itemId,
    decision, reconciler: RECONCILER, boardEpoch: holdEpoch,
  })
  return { record, operationId: record.operationId }
}

/** A resume gate wired to this scenario's real ledger and Board facts. */
function gateFor({ receipts, ledger, spot, boardTaskId, file }) {
  const admissions = { count: 0 }
  const run = (operationId) => resumeOnce(receipts, operationId, {
    board: BOARD,
    readTask: () => ledger.board.readTask(boardTaskId),
    readEvents: () => ledger.board.readEvents(),
    readDecision: async () => decisionOf(ledger.ledger, spot.taskId, spot.itemId),
    readQueue: async () => queueOf(file, spot.taskId),
    admit: async () => { admissions.count += 1 },
  })
  return { run, admissions }
}

const secondsFromNow = (until) => Math.round((Date.parse(until) - Date.now()) / 1000)

// ---------------------------------------------------------------------------------------------------------
// 1. Two authorized responders race the exact same offer. One decision wins, one effect, one resume.
// ---------------------------------------------------------------------------------------------------------
async function decisionRace(board) {
  const scope = 'race'
  const file = join(await scratchDir('race-ledger'), 'tasks.sqlite')
  const spot = parkFresh(file, { key: 'race' })
  const other = openLedger(file)
  const held = await board.createHeld('pilot decision race', holdReasonFor(spot.itemId, spot.offerRevision))
  check(scope, 'the board task is held for a person at a real claim epoch', held.holdEpoch === 1 && (await board.readTask(held.taskId)).blocked?.kind === HOLD_KIND, `hold epoch ${held.holdEpoch}`)

  // Both responders resolve the same immutable offer before either writes. This is the check-then-act race.
  const seen = [spot.ledger.store.get(SCOPE, spot.taskId), other.store.get(SCOPE, spot.taskId)]
    .map(detail => detail.items.find(item => item.id === spot.itemId))
  check(scope, 'both authorized responders see the same open offer and revision', seen.every(item => item.status === 'open' && item.offerRevision === spot.offerRevision), `${seen.map(item => item.status).join('/')}`)

  const first = spot.ledger.store.respond(SCOPE, spot.itemId, null, Date.now(), {
    actor: 'grace', actorKind: 'human', choiceId: 'canary_10', offerRevision: spot.offerRevision,
  })
  let loser
  try {
    other.store.respond(SCOPE, spot.itemId, null, Date.now(), {
      actor: 'ada', actorKind: 'human', choiceId: 'blue_green', offerRevision: spot.offerRevision,
    })
  } catch (error) {
    loser = error
  }
  check(scope, 'two authorized responders: exactly one decision is admitted', first.status === 'answered' && loser?.statusCode === 409, `${first.status}/${loser?.statusCode}`)
  check(scope, 'the ledger holds one consent receipt for the item', consentReceipts(file, spot.itemId) === 1, `${consentReceipts(file, spot.itemId)} receipt(s)`)
  check(scope, 'the losing decision is rejected and the winner is the recorded actor', decisionOf(spot.ledger, spot.taskId, spot.itemId)?.actor === 'grace' && decisionOf(other, spot.taskId, spot.itemId)?.actor === 'grace', 'one recorded responder')
  check(scope, 'the parked Task is queued to resume the same execution, not marked done', queueOf(file, spot.taskId)?.status === 'queued' && queueOf(file, spot.taskId)?.resumeItemId === spot.itemId, JSON.stringify(queueOf(file, spot.taskId)))

  // The responder is authorized to decide, and has no Board management authority.
  const graceUnblock = await board.call('grace', 'POST', `/tasks/${held.taskId}/unblock`, {})
  check(scope, 'a responder who may decide still cannot unblock the board hold', graceUnblock.status === 403 && graceUnblock.json.error?.code === 'task_not_owned', `${graceUnblock.status} ${graceUnblock.json.error?.code}`)

  const receipts = openReceipts(join(await scratchDir('race-receipts'), 'decisions.sqlite'))
  const operation = prepareOperation(receipts, spot.ledger, spot, held.taskId, held.holdEpoch)
  check(scope, 'the operation identity binds board, task, item, receipt and offer revision', operation.operationId === decisionOperationIdentity({ board: BOARD, boardTaskId: held.taskId, taskId: spot.taskId, itemId: spot.itemId, receiptId: operation.record.receiptId, offerRevision: spot.offerRevision }), operation.operationId.slice(0, 16))
  const resumedBefore = await gateFor({ receipts, ledger: { ledger: spot.ledger, board }, spot, boardTaskId: held.taskId, file }).run(operation.operationId)
  check(scope, 'resume is held until the exact receipt reconciles the hold', resumedBefore.reason === 'resume-before-reconcile' && boarded(await board.readTask(held.taskId)), resumedBefore.reason)

  const reconciled = await reconcile(receipts, operation.operationId, {
    board: BOARD, readTask: () => board.readTask(held.taskId), readEvents: () => board.readEvents(),
    readDecision: async () => decisionOf(spot.ledger, spot.taskId, spot.itemId),
    unblock: board.unblockAs(held.taskId),
  })
  const events = await board.readEvents()
  check(scope, 'reconciliation lifts the hold once and proves it from the board event', reconciled.state === 'published' && reconciled.posted === 1 && unblocksFor(events, held.taskId).length === 1, `${reconciled.state} ${reconciled.reason}, ${unblocksFor(events, held.taskId).length} unblock event(s)`)
  check(scope, 'the unblock event names the owner as reconciler, not the responder', unblocksFor(events, held.taskId)[0]?.payload?.by?.actor === RECONCILER && unblocksFor(events, held.taskId)[0]?.message?.task?.epoch === held.holdEpoch, unblocksFor(events, held.taskId)[0]?.payload?.by?.actor)

  const gate = gateFor({ receipts, ledger: { ledger: spot.ledger, board }, spot, boardTaskId: held.taskId, file })
  const resumed = await gate.run(operation.operationId)
  const again = await gate.run(operation.operationId)
  check(scope, 'the exact reconciliation admits one resume, and a second call admits nothing', resumed.reason === 'resumed' && again.reason === 'already-resumed' && gate.admissions.count === 1, `${resumed.reason}/${again.reason}, ${gate.admissions.count} admission(s)`)
  const boardEvents = await board.readEvents()
  check(scope, 'no duplicate effect: one unblock, one resume, the task still queued for that same execution', board.counter.unblocks >= 1 && unblocksFor(boardEvents, held.taskId).length === 1 && queueOf(file, spot.taskId)?.resumeItemId === spot.itemId, `${unblocksFor(boardEvents, held.taskId).length} unblock(s)`)
  receipts.close()
  other.close()
  spot.ledger.close()
}

const boarded = task => Boolean(task && task.blocked)

// ---------------------------------------------------------------------------------------------------------
// 2. Crash between the admitted response and the Board unblock. Nothing is lifted; a cold retry repairs once.
// ---------------------------------------------------------------------------------------------------------
async function crashBeforeUnblock(board) {
  const scope = 'crash-before-unblock'
  const file = join(await scratchDir('crash-ledger'), 'tasks.sqlite')
  const receiptsFile = join(await scratchDir('crash-receipts'), 'decisions.sqlite')
  const spot = parkFresh(file, { key: 'crash' })
  const held = await board.createHeld('pilot crash before unblock', holdReasonFor(spot.itemId, spot.offerRevision))
  spot.ledger.store.respond(SCOPE, spot.itemId, null, Date.now(), {
    actor: 'grace', actorKind: 'human', choiceId: 'blue_green', offerRevision: spot.offerRevision,
  })
  let receipts = openReceipts(receiptsFile)
  const operation = prepareOperation(receipts, spot.ledger, spot, held.taskId, held.holdEpoch)
  const unblocksBefore = board.counter.unblocks

  // The crash: the admitted response and its prepared receipt survive; no unblock was sent.
  receipts.close()
  receipts = undefined
  spot.ledger.close()
  check(scope, 'the crash happened after the decision and before any unblock', board.counter.unblocks === unblocksBefore && (await board.readTask(held.taskId)).blocked !== null, `${board.counter.unblocks - unblocksBefore} unblock POST(s)`)

  receipts = openReceipts(receiptsFile)
  const reopened = openLedger(file)
  const survived = receipts.read(operation.operationId)
  check(scope, 'the receipt survives with one operation identity and stays prepared', survived?.state === 'prepared' && receipts.list().length === 1, `${survived?.state}, ${receipts.list().length} operation(s)`)
  const replay = prepareOperation(receipts, reopened, spot, held.taskId, held.holdEpoch)
  check(scope, 'a replayed prepare is the same operation, not a second one', replay.operationId === operation.operationId, replay.operationId.slice(0, 16))

  const gate = gateFor({ receipts, ledger: { ledger: reopened, board }, spot, boardTaskId: held.taskId, file })
  const before = await gate.run(operation.operationId)
  check(scope, 'a cold resume before reconciliation is refused and lifts nothing', before.reason === 'resume-before-reconcile' && gate.admissions.count === 0 && (await board.readTask(held.taskId)).blocked !== null, `${before.reason}, ${gate.admissions.count} admission(s)`)

  let posts = 0
  const reconciled = await reconcile(receipts, operation.operationId, {
    board: BOARD, readTask: () => board.readTask(held.taskId), readEvents: () => board.readEvents(),
    readDecision: async () => decisionOf(reopened, spot.taskId, spot.itemId),
    unblock: async (record) => { posts += 1; return board.unblockAs(held.taskId)(record) },
  })
  const repeated = await reconcile(receipts, operation.operationId, {
    board: BOARD, readTask: () => board.readTask(held.taskId), readEvents: () => board.readEvents(),
    readDecision: async () => decisionOf(reopened, spot.taskId, spot.itemId),
    unblock: async () => { posts += 1; throw new Error('a settled receipt must not publish again') },
  })
  check(scope, 'the cold retry lifts the hold exactly once and a repeat sends nothing', reconciled.state === 'published' && reconciled.posted === 1 && repeated.reason === 'settled' && posts === 1, `${reconciled.state}/${repeated.reason}, ${posts} POST(s)`)
  const resumed = await gate.run(operation.operationId)
  const again = await gate.run(operation.operationId)
  check(scope, 'the repaired receipt admits one resume and then nothing', resumed.reason === 'resumed' && again.reason === 'already-resumed' && gate.admissions.count === 1, `${resumed.reason}/${again.reason}, ${gate.admissions.count}`)
  const events = await board.readEvents()
  check(scope, 'one unblock event, one consent receipt, one queued resume', unblocksFor(events, held.taskId).length === 1 && consentReceipts(file, spot.itemId) === 1 && queueOf(file, spot.taskId)?.resumeItemId === spot.itemId, `${unblocksFor(events, held.taskId).length} unblock(s)`)
  receipts.close()
  reopened.close()
}

// ---------------------------------------------------------------------------------------------------------
// 3. The Board committed the unblock and the reply was lost. Repair by reading, never by writing again.
// ---------------------------------------------------------------------------------------------------------
async function lostUnblockAck(board) {
  const scope = 'lost-ack'
  const file = join(await scratchDir('ack-ledger'), 'tasks.sqlite')
  const receiptsFile = join(await scratchDir('ack-receipts'), 'decisions.sqlite')
  const spot = parkFresh(file, { key: 'ack' })
  const held = await board.createHeld('pilot lost unblock ack', holdReasonFor(spot.itemId, spot.offerRevision))
  spot.ledger.store.respond(SCOPE, spot.itemId, null, Date.now(), {
    actor: 'grace', actorKind: 'human', choiceId: 'canary_10', offerRevision: spot.offerRevision,
  })
  let receipts = openDecisionReceipts(receiptsFile)
  const operation = prepareOperation(receipts, spot.ledger, spot, held.taskId, held.holdEpoch)
  const sent = await reconcile(receipts, operation.operationId, {
    board: BOARD, readTask: () => board.readTask(held.taskId), readEvents: () => board.readEvents(),
    readDecision: async () => decisionOf(spot.ledger, spot.taskId, spot.itemId),
    unblock: board.unblockAs(held.taskId, { fault: 'lose-ack' }),
  })
  const afterLost = await board.readTask(held.taskId)
  check(scope, 'the write committed and its acknowledgement was lost', sent.state === 'unresolved' && sent.reason === 'unblock-outcome-unknown' && sent.posted === 1 && afterLost.blocked === null, `${sent.state} ${sent.reason}, blocked ${afterLost.blocked}`)
  const gate = gateFor({ receipts, ledger: { ledger: spot.ledger, board }, spot, boardTaskId: held.taskId, file })
  check(scope, 'an unresolved receipt does not open the resume gate', (await gate.run(operation.operationId)).reason === 'resume-before-reconcile' && gate.admissions.count === 0, 'gate shut')

  receipts.close()
  receipts = openReceipts(receiptsFile)
  const cold = await reconcile(receipts, operation.operationId, {
    board: BOARD, readTask: () => board.readTask(held.taskId), readEvents: () => board.readEvents(),
    readDecision: async () => decisionOf(spot.ledger, spot.taskId, spot.itemId),
    unblock: async () => { throw new Error('a committed unblock must not be written again') },
  })
  check(scope, 'a cold reconcile proves the lost acknowledgement by reading, with no second write', cold.state === 'published' && cold.posted === 0 && (await board.readTask(held.taskId)).blocked === null, `${cold.state} ${cold.reason}, ${cold.posted} write(s)`)
  const coldGate = gateFor({ receipts, ledger: { ledger: spot.ledger, board }, spot, boardTaskId: held.taskId, file })
  const resumed = await coldGate.run(operation.operationId)
  check(scope, 'the repaired receipt admits one resume, and no duplicate effect was created', resumed.reason === 'resumed' && coldGate.admissions.count === 1 && unblocksFor(await board.readEvents(), held.taskId).length === 1, `${resumed.reason}, ${coldGate.admissions.count} admission(s)`)
  receipts.close()
  spot.ledger.close()
}

// ---------------------------------------------------------------------------------------------------------
// 4. The Board is unreachable at reconcile time. The decision is preserved; recovery writes once.
// ---------------------------------------------------------------------------------------------------------
async function boardOutage() {
  const scope = 'outage'
  const dir = await scratchDir('outage-board')
  const file = join(await scratchDir('outage-ledger'), 'tasks.sqlite')
  const receiptsFile = join(await scratchDir('outage-receipts'), 'decisions.sqlite')
  const tokens = newTokens(['ada', 'grace', 'mallory'])
  let running = await launchBoard({ dir, tokens, group: 'outage' })
  const board = connect(() => running)
  await privatePlan(board.call)
  const spot = parkFresh(file, { key: 'outage' })
  const held = await board.createHeld('pilot board outage', holdReasonFor(spot.itemId, spot.offerRevision))
  spot.ledger.store.respond(SCOPE, spot.itemId, null, Date.now(), {
    actor: 'grace', actorKind: 'human', choiceId: 'blue_green', offerRevision: spot.offerRevision,
  })
  const receipts = openReceipts(receiptsFile)
  const operation = prepareOperation(receipts, spot.ledger, spot, held.taskId, held.holdEpoch)
  const before = board.counter.unblocks
  await running.close()

  const during = await reconcile(receipts, operation.operationId, {
    board: BOARD, readTask: () => board.readTask(held.taskId), readEvents: () => board.readEvents(),
    readDecision: async () => decisionOf(spot.ledger, spot.taskId, spot.itemId),
    unblock: async () => { throw new Error('an unreachable board must not receive an unblock') },
  })
  // An unreachable Board sends nothing, so the receipt keeps the state it earned: prepared and repairable.
  // It is deliberately not `unresolved`: `unresolved` means an effect may already be committed, and none was.
  check(scope, 'a Board outage leaves the decision receipt prepared, repairable, and writes nothing', during.state === 'prepared' && during.reason === 'board-unreachable' && during.posted === 0 && board.counter.unblocks === before, `${during.state} ${during.reason}, ${during.posted} write(s)`)
  check(scope, 'the unreachable reconcile took no publication reservation', !receipts.attempts(operation.operationId).some(attempt => attempt.kind === 'publish'), receipts.attempts(operation.operationId).map(attempt => `${attempt.kind}:${attempt.outcome}`).join(','))
  check(scope, 'the parked consent and the queue survive the outage', consentReceipts(file, spot.itemId) === 1 && queueOf(file, spot.taskId)?.status === 'queued', 'one receipt, queued')
  const gate = gateFor({ receipts, ledger: { ledger: spot.ledger, board }, spot, boardTaskId: held.taskId, file })
  check(scope, 'the gate stays shut because the receipt is not published', (await gate.run(operation.operationId)).reason === 'resume-before-reconcile' && gate.admissions.count === 0, 'gate shut')

  running = await launchBoard({ dir, tokens, group: 'outage' })
  const recovered = connect(() => running)
  const after = await reconcile(receipts, operation.operationId, {
    board: BOARD, readTask: () => recovered.readTask(held.taskId), readEvents: () => recovered.readEvents(),
    readDecision: async () => decisionOf(spot.ledger, spot.taskId, spot.itemId),
    unblock: recovered.unblockAs(held.taskId),
  })
  const gateAfter = (() => {
    const g = gateFor({ receipts, ledger: { ledger: spot.ledger, board: recovered }, spot, boardTaskId: held.taskId, file })
    return g
  })()
  const resumed = await gateAfter.run(operation.operationId)
  check(scope, 'after the Board restarts, the same operation identity publishes once and the exact receipt resumes once', after.state === 'published' && after.posted === 1 && resumed.reason === 'resumed' && gateAfter.admissions.count === 1, `${after.state}, ${after.posted} write(s), ${resumed.reason}`)
  check(scope, 'the recovered Board holds one task, one hold and one unblock event', unblocksFor(await recovered.readEvents(), held.taskId).length === 1, `${unblocksFor(await recovered.readEvents(), held.taskId).length} unblock(s)`)
  receipts.close()
  spot.ledger.close()
  await running.close()
}

// ---------------------------------------------------------------------------------------------------------
// 5. Unauthorized, revoked and self-approving responses never become a decision.
// ---------------------------------------------------------------------------------------------------------
async function unauthorized(board) {
  const scope = 'unauthorized'
  const file = join(await scratchDir('unauth-ledger'), 'tasks.sqlite')
  const receiptsFile = join(await scratchDir('unauth-receipts'), 'decisions.sqlite')
  const spot = parkFresh(file, { key: 'unauth' })
  const held = await board.createHeld('pilot unauthorized decision', holdReasonFor(spot.itemId, spot.offerRevision))
  const receipts = openReceipts(receiptsFile)
  const base = { actorKind: 'human', choiceId: 'canary_10', offerRevision: spot.offerRevision }
  const attempts = [
    ['mallory outside the audience', () => spot.ledger.store.respond(SCOPE, spot.itemId, null, Date.now(), { ...base, actor: 'mallory' }), 'unauthorized_actor'],
    ['revoked membership', () => spot.ledger.store.respond(SCOPE, spot.itemId, null, Date.now(), { ...base, actor: 'grace', activeOwners: ['ada'] }), 'membership_revoked'],
    ['agent self-approval', () => spot.ledger.store.respond(SCOPE, spot.itemId, null, Date.now(), { ...base, actor: AGENT, actorKind: 'agent' }), 'self_approval_forbidden'],
  ]
  for (const [name, attempt, code] of attempts) {
    let error
    try { attempt() } catch (caught) { error = caught }
    check(scope, `${name} is refused and records no consent`, error?.code === code && consentReceipts(file, spot.itemId) === 0, `${error?.code}, ${consentReceipts(file, spot.itemId)} receipt(s)`)
  }
  check(scope, 'no decision operation can be prepared without a consent receipt', decisionOf(spot.ledger, spot.taskId, spot.itemId) === null && receipts.list().length === 0, `${receipts.list().length} operation(s)`)
  check(scope, 'the Board hold is untouched by every refused decision', (await board.readTask(held.taskId)).blocked?.reason === holdReasonFor(spot.itemId, spot.offerRevision) && unblocksFor(await board.readEvents(), held.taskId).length === 0, 'still held')
  receipts.close()
  spot.ledger.close()
}

// ---------------------------------------------------------------------------------------------------------
// 6. A superseded offer and a stale revision never advance the pending hold.
// ---------------------------------------------------------------------------------------------------------
async function staleOffer(board) {
  const scope = 'stale'
  const file = join(await scratchDir('stale-ledger'), 'tasks.sqlite')
  const spot = parkFresh(file, { key: 'stale' })
  const held = await board.createHeld('pilot superseded offer', holdReasonFor(spot.itemId, spot.offerRevision))
  const replacement = spot.ledger.store.supersedeOffer({
    scope: SCOPE, taskId: spot.taskId, itemId: spot.itemId, executionId: spot.executionId,
    submissionId: SUBMISSION, kind: 'question', title: 'Which cutover, now?',
    body: { markdown: 'The offer changed; answer the current one.' }, choices: CHOICES,
    audience: [OWNER, 'grace'], author: AGENT, key: 'stale:replace', now: Date.now(),
  })
  let stale
  try {
    spot.ledger.store.respond(SCOPE, spot.itemId, null, Date.now(), {
      actor: 'grace', actorKind: 'human', choiceId: 'canary_10', offerRevision: spot.offerRevision,
    })
  } catch (error) { stale = error }
  let wrongRevision
  try {
    spot.ledger.store.respond(SCOPE, replacement.itemId, null, Date.now(), {
      actor: 'grace', actorKind: 'human', choiceId: 'canary_10', offerRevision: spot.offerRevision,
    })
  } catch (error) { wrongRevision = error }
  check(scope, 'a decision against a superseded offer is refused', stale?.code === 'offer_superseded' && replacement.supersededItemId === spot.itemId, stale?.code)
  check(scope, 'a stale offer revision on the current offer is refused', wrongRevision?.code === 'offer_revision_mismatch', wrongRevision?.code)
  check(scope, 'neither refusal records consent or moves the old hold', consentReceipts(file, spot.itemId) === 0 && board.blockedReason(await board.readTask(held.taskId)) === holdReasonFor(spot.itemId, spot.offerRevision), 'old hold intact')
  check(scope, 'the Board hold still names the old offer, so no operation can claim the new one', unblocksFor(await board.readEvents(), held.taskId).length === 0, '0 unblock(s)')
  spot.ledger.close()
}

// ---------------------------------------------------------------------------------------------------------
// 7. A reply is discussion. A forged operation never becomes a decision.
// ---------------------------------------------------------------------------------------------------------
async function replyAlone(board) {
  const scope = 'reply'
  const file = join(await scratchDir('reply-ledger'), 'tasks.sqlite')
  const receiptsFile = join(await scratchDir('reply-receipts'), 'decisions.sqlite')
  const spot = parkFresh(file, { key: 'reply' })
  const held = await board.createHeld('pilot reply is not consent', holdReasonFor(spot.itemId, spot.offerRevision))
  const reply = await board.replyAs('grace', held.taskId, 'Looks good to me, go ahead.')
  check(scope, 'a member can reply in the shared thread', reply.status === 201, `${reply.status}`)
  check(scope, 'the reply leaves the local offer open and records no consent', (await spot.ledger.store.get(SCOPE, spot.taskId)).activeItem?.status === 'open' && consentReceipts(file, spot.itemId) === 0 && decisionOf(spot.ledger, spot.taskId, spot.itemId) === null, 'item open')
  const receipts = openReceipts(receiptsFile)
  const attemptsOf = id => receipts.attempts(id).map(attempt => `${attempt.kind}:${attempt.outcome}`)
  const forged = decision => receipts.prepare({
    board: BOARD, boardTaskId: held.taskId, taskId: spot.taskId, itemId: spot.itemId,
    decision, reconciler: RECONCILER, boardEpoch: held.holdEpoch,
  })
  const noWrite = reason => async () => { throw new Error(`a forged operation must never reach the board (${reason})`) }

  // (a) The ledger never issued this receipt at all: there is nothing to compare against.
  const neverIssued = forged({
    taskId: spot.taskId, itemId: spot.itemId, status: 'answered', actor: 'grace', actorKind: 'human',
    choiceId: 'canary_10', response: null, receiptId: 'f'.repeat(32), offerRevision: spot.offerRevision,
  })
  const missing = await reconcile(receipts, neverIssued.operationId, {
    board: BOARD, readTask: () => board.readTask(held.taskId), readEvents: () => board.readEvents(),
    readDecision: async () => decisionOf(spot.ledger, spot.taskId, spot.itemId),
    unblock: noWrite('the ledger holds no receipt'),
  })
  check(scope, 'an operation whose receipt the ledger never issued is refused as missing', missing.state === 'prepared' && missing.reason === 'decision-receipt-missing' && missing.posted === 0, `${missing.state} ${missing.reason}`)
  check(scope, 'the missing-receipt refusal took no publication reservation', !attemptsOf(neverIssued.operationId).includes('publish:reserved'), attemptsOf(neverIssued.operationId).join(',') || 'prepare only')
  check(scope, 'the reply and the missing receipt leave the hold untouched', (await board.readTask(held.taskId)).blocked !== null && unblocksFor(await board.readEvents(), held.taskId).length === 0, 'still held')
  const missingGate = gateFor({ receipts, ledger: { ledger: spot.ledger, board }, spot, boardTaskId: held.taskId, file })
  check(scope, 'a missing-receipt operation cannot resume the parked Task', (await missingGate.run(neverIssued.operationId)).reason !== 'resumed' && missingGate.admissions.count === 0, 'no admission')

  // (b) The ledger issued a receipt, but this operation binds different facts. Missing and mismatched are
  // different failures: the first has no receipt to compare, the second disagrees with the one it has.
  spot.ledger.store.respond(SCOPE, spot.itemId, null, Date.now(), {
    actor: 'grace', actorKind: 'human', choiceId: 'blue_green', offerRevision: spot.offerRevision,
  })
  const real = decisionOf(spot.ledger, spot.taskId, spot.itemId)
  check(scope, 'the real receipt is answered by grace with the choice she made', real?.status === 'answered' && real?.actor === 'grace' && real?.choiceId === 'blue_green', `${real?.status} ${real?.actor} ${real?.choiceId}`)
  const tampered = forged({ ...real, choiceId: 'canary_10' })
  const mismatched = await reconcile(receipts, tampered.operationId, {
    board: BOARD, readTask: () => board.readTask(held.taskId), readEvents: () => board.readEvents(),
    readDecision: async () => decisionOf(spot.ledger, spot.taskId, spot.itemId),
    unblock: noWrite('the ledger receipt disagrees'),
  })
  check(scope, 'a receipt that disagrees with the ledger receipt is refused as mismatched, not missing', mismatched.state === 'prepared' && mismatched.reason === 'decision-receipt-mismatch' && mismatched.posted === 0, `${mismatched.state} ${mismatched.reason}`)
  check(scope, 'the mismatch refusal took no publication reservation', !attemptsOf(tampered.operationId).includes('publish:reserved'), attemptsOf(tampered.operationId).join(',') || 'prepare only')
  check(scope, 'the mismatched operation leaves the hold and the reply untouched', (await board.readTask(held.taskId)).blocked !== null && unblocksFor(await board.readEvents(), held.taskId).length === 0, 'still held')
  const mismatchGate = gateFor({ receipts, ledger: { ledger: spot.ledger, board }, spot, boardTaskId: held.taskId, file })
  check(scope, 'a mismatched receipt cannot resume the parked Task', (await mismatchGate.run(tampered.operationId)).reason !== 'resumed' && mismatchGate.admissions.count === 0, 'no admission')
  receipts.close()
  spot.ledger.close()
}

// ---------------------------------------------------------------------------------------------------------
// 8. An unblock alone is not consent. Consent that arrives after it does not retroactively own the lift.
// ---------------------------------------------------------------------------------------------------------
async function unblockAlone(board) {
  const scope = 'unblock-alone'
  const file = join(await scratchDir('unblock-ledger'), 'tasks.sqlite')
  const receiptsFile = join(await scratchDir('unblock-receipts'), 'decisions.sqlite')
  const spot = parkFresh(file, { key: 'unblock' })
  const held = await board.createHeld('pilot unblock alone', holdReasonFor(spot.itemId, spot.offerRevision))
  const direct = await board.call('ada', 'POST', `/tasks/${held.taskId}/unblock`, {})
  check(scope, 'the owner can lift the board hold without any decision', direct.status === 200 && (await board.readTask(held.taskId)).blocked === null, `${direct.status}`)
  check(scope, 'the local offer is still open and holds no consent', (await spot.ledger.store.get(SCOPE, spot.taskId)).activeItem?.status === 'open' && consentReceipts(file, spot.itemId) === 0, 'item open')

  const receipts = openReceipts(receiptsFile)
  const gateBefore = gateFor({ receipts, ledger: { ledger: spot.ledger, board }, spot, boardTaskId: held.taskId, file })
  check(scope, 'with no operation, an unblock alone cannot resume anything', (await gateBefore.run('no-such-operation')).reason === 'no-operation' && gateBefore.admissions.count === 0, 'no admission')

  // Now consent arrives, after the hold is already gone. It is a real decision, but it cannot claim the lift.
  spot.ledger.store.respond(SCOPE, spot.itemId, null, Date.now(), {
    actor: 'grace', actorKind: 'human', choiceId: 'blue_green', offerRevision: spot.offerRevision,
  })
  const operation = prepareOperation(receipts, spot.ledger, spot, held.taskId, held.holdEpoch)
  const after = await reconcile(receipts, operation.operationId, {
    board: BOARD, readTask: () => board.readTask(held.taskId), readEvents: () => board.readEvents(),
    readDecision: async () => decisionOf(spot.ledger, spot.taskId, spot.itemId),
    unblock: async () => { throw new Error('a decision must not write when the hold predates it') },
  })
  check(scope, 'an unblock that predates the decision is not claimed as its effect', after.state === 'unresolved' && after.reason === 'unblock-predates-decision' && after.posted === 0, `${after.state} ${after.reason}`)
  const gate = gateFor({ receipts, ledger: { ledger: spot.ledger, board }, spot, boardTaskId: held.taskId, file })
  check(scope, 'the gate stays shut because no reconcile established this effect', (await gate.run(operation.operationId)).reason === 'resume-before-reconcile' && gate.admissions.count === 0, 'no admission')
  check(scope, 'the task still holds one consent receipt and no resume was admitted for the old lift', consentReceipts(file, spot.itemId) === 1 && receipts.list().length === 1, 'one receipt, one operation')
  receipts.close()
  spot.ledger.close()
}

// ---------------------------------------------------------------------------------------------------------
// 9. A scenario that throws still closes its Board, its SQLite handles and its timers. This is the failure
//    an earlier revision hit: the checks ended, and a leaked listener kept the process alive for hours.
// ---------------------------------------------------------------------------------------------------------
async function injectedFailure() {
  const scope = 'lifecycle'
  const group = 'injected-failure'
  const dir = await scratchDir('lifecycle-board')
  const file = join(await scratchDir('lifecycle-ledger'), 'tasks.sqlite')
  const receiptsFile = join(await scratchDir('lifecycle-receipts'), 'decisions.sqlite')
  const tokens = newTokens(['ada', 'grace', 'mallory'])
  let started
  let ledger
  let receipts
  let timer
  let ticks = 0
  let thrown
  let failures = []
  try {
    started = await launchBoard({ dir, tokens, group })
    const caller = connect(() => started)
    ledger = openLedger(file, group)
    receipts = openReceipts(receiptsFile, group)
    timer = setInterval(() => { ticks += 1 }, 5)
    track('lifecycle interval', () => clearInterval(timer), group)
    // Every resource is genuinely in use when the failure lands: a real request, a real ledger read.
    await caller.call('ada', 'GET', `/channels/${CHANNEL}`)
    ledger.store.get(SCOPE, 'no-such-task')
    throw new Error('injected lifecycle failure')
  } catch (error) {
    thrown = error
  } finally {
    failures = await closeTracked(group)
  }
  const ledgerRefuses = (() => { try { ledger.store.get(SCOPE, 'no-such-task'); return false } catch { return true } })()
  const receiptsRefuse = (() => { try { receipts.list(); return false } catch { return true } })()
  const ticksAtCleanup = ticks
  await new Promise(resolve => setTimeout(resolve, 30))
  check(scope, 'the injected failure is caught and cleanup still runs from finally', thrown?.message === 'injected lifecycle failure' && failures.length === 0, `${thrown?.message ?? 'no throw'}, ${failures.length} cleanup failure(s)`)
  check(scope, 'the group holds no open resource after the failure', alive(group).length === 0, `${alive(group).length} open`)
  check(scope, 'the Board listener really stopped', started.listening === false, `listening ${started.listening}`)
  check(scope, 'the Task ledger handle is closed and refuses a query', ledger.closed === true && ledgerRefuses, `closed ${ledger.closed}, refused ${ledgerRefuses}`)
  check(scope, 'the decision receipt handle is closed and refuses a query', receiptsRefuse, `refused ${receiptsRefuse}`)
  check(scope, 'the interval was cleared and cannot tick again', ticksAtCleanup === ticks, `${ticks - ticksAtCleanup} tick(s) after cleanup`)
}

// ---------------------------------------------------------------------------------------------------------
// Run.
// ---------------------------------------------------------------------------------------------------------
const mainDir = await scratchDir('main-board')
const tokens = newTokens(['ada', 'grace', 'mallory'])
const running = await launchBoard({ dir: mainDir, tokens })
const board = connect(() => running)
try {
  await privatePlan(board.call)
  await scenario('race', () => decisionRace({ ...board, blockedReason: task => task.blocked?.reason }))
  await scenario('crash-before-unblock', () => crashBeforeUnblock({ ...board, blockedReason: task => task.blocked?.reason }))
  await scenario('lost-ack', () => lostUnblockAck({ ...board, blockedReason: task => task.blocked?.reason }))
  await scenario('outage', boardOutage)
  await scenario('unauthorized', () => unauthorized({ ...board, blockedReason: task => task.blocked?.reason }))
  await scenario('stale', () => staleOffer({ ...board, blockedReason: task => task.blocked?.reason }))
  await scenario('reply', () => replyAlone({ ...board, blockedReason: task => task.blocked?.reason }))
  await scenario('unblock-alone', () => unblockAlone({ ...board, blockedReason: task => task.blocked?.reason }))
  await scenario('lifecycle', injectedFailure)
} finally {
  // No `process.exit` here: every close is awaited, so a leak shows up as a hang the run's own timeout
  // reports, not as a clean exit that hides it.
  const cleanupFailures = await closeTracked()
  check('run', 'every Board listener, SQLite handle and timer this run opened is closed', cleanupFailures.length === 0 && alive().length === 0, cleanupFailures.join(', ') || 'none open')
  if (!keep) for (const dir of scratch) await rm(dir, { recursive: true, force: true })
}

// A pending filesystem callback is not a leak; give the loop one turn to retire it before counting.
await new Promise(resolve => setImmediate(resolve))
const lingering = process.getActiveResourcesInfo().filter(name => !['TTYWrap', 'PipeWrap', 'Immediate', 'TickObject', 'FSReqCallback'].includes(name))
check('run', 'no live event-loop resource remains after cleanup', lingering.length === 0, lingering.join(', ') || 'none')

const failed = results.filter(result => !result.ok)
if (asJson) {
  console.log(JSON.stringify({ ok: failed.length === 0, checks: results.length, failed: failed.length, results }, null, 2))
} else {
  for (const result of results) console.log(`${result.ok ? 'ok  ' : 'FAIL'} ${result.scope.padEnd(20)} ${result.name}${result.detail ? `  [${result.detail}]` : ''}`)
  console.log(`\n${results.length} checks: ${results.length - failed.length} passed, ${failed.length} failed`)
  if (keep) console.log(`scratch kept: ${scratch.join(' ')}`)
}
process.exitCode = failed.length === 0 ? 0 : 1
