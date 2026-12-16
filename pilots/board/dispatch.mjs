// node pilots/board/dispatch.mjs [--joined | --hold]. Only the model is a fixture. No live credentials or services.
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { workspaceChromium } from '../../fixtures/workspace-chromium.mjs'
import { builtDir, launchWorker, startRelay, until } from '../../fixtures/workspace-freshness.mjs'
import { newTokens, startBoard } from './server.mjs'

const channel = 'private/plan'
const principal = 'pilot:user:ada'
const assigned = `${principal}+impl`
const actor = 'ada_impl'
const agent = 'primary'
const joined = process.argv.includes('--joined')
const hold = process.argv.includes('--hold')
const queued = joined || hold
assert.ok(!(joined && hold))
const pin = { blueprint: 'impl', profile: 'standard', model: 'fixture-deep' }
const { privateKey, publicKey } = generateKeyPairSync('ed25519')
const workers = newTokens(['primary', 'grace'])
const passwords = newTokens(['ada', 'grace'])
const instructions = 'PRIVATE-DISPATCH-INSTRUCTIONS'
const clientId = 'ada-private-dispatch-turn'
const turn = `/api/turns/${clientId}`
const dispatch = `${turn}/board-dispatch`

await using cleanup = new AsyncDisposableStack()
const fixture = { after: fn => cleanup.defer(fn) }
const dir = await mkdtemp(join(tmpdir(), 'manolo-board-dispatch-'))
cleanup.defer(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }))
const gate = join(dir, 'release')
const question = 'PRIVATE: Which build?'
const answer = 'PRIVATE-BUILD-' + randomBytes(8).toString('hex')
const script = join(dir, 'question.json')
if (hold) await writeFile(script, JSON.stringify({ steps: [
  { name: 'post_inbox', args: { kind: 'question', title: question, body: 'Select a build' } },
  { name: 'finish', args: { summary: '$0.response' } },
] }))
const input = hold ? 'fixture-tool-script:' + script : joined ? `fixture:gate:${gate}\nfixture:finish` : 'fixture:finish'

async function fileRoots(board, tokens) {
  async function post(path, body) {
    const response = await fetch(board.url + path, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { authorization: `Bearer ${tokens.ada}`, 'content-type': 'application/json',
        ...(hold && path === '/tasks' && { 'x-board-profile': 'impl' }) },
      body: JSON.stringify(body),
    })
    assert.ok(response.ok, `Board POST ${path}: ${response.status}`)
    return response.json()
  }
  const grant = (who, rights) => post('/grants', { principals: [who], can: { [`${channel}/`]: rights } })
  await grant({ kind: 'user', userId: 'ada' }, 'all')
  await grant({ kind: 'user', userId: 'grace' }, ['read'])
  await grant({ kind: 'everyone' }, [])
  await post('/channels', { path: channel })
  const ids = []
  for (let i = 0; i < (joined ? 6 : 1); i++) {
    const { task: root } = await post('/tasks', { channel, text: input, for: assigned })
    assert.equal(root.task.owner, principal)
    assert.equal(root.task.for, assigned)
    assert.equal(root.task.state, 'ready')
    assert.equal(root.task.epoch, 0)
    assert.match(root.id, /^[1-9]\d*$/)
    ids.push(root.id)
  }
  return ids
}

// Faults are injected on the loopback host, not in the worker. Lose two
// acknowledgements only AFTER upstream committed the writes. Withhold the
// worker's profiled reads separately from the contributor's inspection.
const cuts = { claims: 0, completions: 0, offline: false, refused: 0 }
const intercept = send => async request => {
  const path = new URL(request.url).pathname
  const root = targets[0]?.grant.id
  if (cuts.offline && request.headers.has('x-board-profile')) {
    cuts.refused++
    return new Response(null, { status: 503 })
  }
  const response = await send(request)
  if (request.method !== 'POST' || !root) return response
  const action = path.endsWith('/tasks/' + root + '/claim') ? 'claims'
    : path.endsWith('/tasks/' + root + '/complete') ? 'completions' : null
  if (action && ++cuts[action] === 1 && response.ok) {
    await response.body?.cancel()
    return new Response(null, { status: 503 })
  }
  return response
}

// Cut worker reads immediately after upstream lifts the block. The owner
// decision is durable, but a new claim cannot yet authorize Pi delivery.
const writes = []
let beforeClaim
const claimSnapshots = []
const traceHold = send => async request => {
  if (!request.headers.has('x-board-can')) return send(request)
  if (request.method === 'POST') writes.push(new URL(request.url).pathname.split('/').at(-1))
  if (cuts.offline) {
    cuts.refused++
    return new Response(null, { status: 503 })
  }
  if (request.url.endsWith('/claim')) claimSnapshots.push(beforeClaim())
  const response = await send(request)
  if (response.ok && request.url.endsWith('/unblock')) cuts.offline = true
  return response
}

// Keep the channel, principal, pin and input identical. Only the Board binding distinguishes the roots.
const targets = []
const sharedBoards = {}
const readerEnv = {}
const writerTokens = {}
const secrets = [dir, instructions, question, answer, input, clientId, 'pilot:user:', channel, 'PRIVATE KEY', 'manolo.outcome.',
  ...Object.values(workers), ...Object.values(passwords)]
for (const alias of joined ? ['east', 'west'] : ['team']) {
  const tokens = newTokens(['ada', 'grace'])
  const instance = randomBytes(32).toString('hex')
  const boardDir = join(dir, alias)
  await mkdir(boardDir)
  const board = await startBoard({ dir: boardDir, tokens, wrapFetch: hold ? traceHold : alias === 'east' ? intercept : undefined })
  cleanup.defer(() => board.close())
  const ids = await fileRoots(board, tokens)
  const common = {
    owner: 'ada', agent, instance, board: alias, url: board.url, channel, principal,
    profile: 'impl', actor, blueprint: pin.blueprint, model: pin.model, input,
  }
  writerTokens[alias] = tokens.ada
  const ada = alias.toUpperCase() + '_ADA_BOARD_TOKEN'
  const grace = alias.toUpperCase() + '_GRACE_BOARD_TOKEN'
  readerEnv[ada] = tokens.ada
  readerEnv[grace] = tokens.grace
  sharedBoards[alias] = {
    url: board.url, channel, blueprints: [pin.blueprint], actors: { [assigned]: actor },
    readers: {
      ada: { principal, tokenEnv: ada },
      grace: { principal: 'pilot:user:grace', tokenEnv: grace },
    },
    verification: { instance, publishers: [{
      agent, actor, publicKey: publicKey.export({ format: 'jwk' }).x, pins: [pin],
    }] },
  }
  secrets.push(board.url, instance, ...Object.values(tokens))
  // Deliberately queue all of east before any of west. FIFO across
  // Boards would produce six consecutive east admissions, not rotation.
  for (const id of ids) {
    const path = queued ? `${dispatch}/${alias}/${id}` : dispatch
    const shared = `/api/shared/${alias}/tasks`
    targets.push({ grant: { ...common, id }, path, shared, inspect: () => request('grace', shared + '/' + id) })
  }
}
const first = targets[0]
const second = targets.find(t => t.grant.board === 'west')
const { id } = first.grant
if (joined) {
  assert.equal(second.grant.id, id)
  assert.notEqual(first.grant.url, second.grant.url)
  assert.notEqual(first.grant.instance, second.grant.instance)
  assert.notEqual(writerTokens.east, writerTokens.west)
}
const bundles = join(dir, 'bundles')
await mkdir(bundles)
await writeFile(join(bundles, 'IDENTITY.md'), instructions)
await writeFile(join(bundles, 'manifest.json'), JSON.stringify({
  version: 1,
  profiles: { standard: { description: 'Implementation', model: pin.model, thinkingLevel: 'medium' } },
  blueprints: { impl: {
    description: 'Implementation Task', role: 'task', profile: pin.profile, files: ['IDENTITY.md'],
    tools: ['report_progress', 'post_inbox', 'finish'],
  } },
}))

// The fixture helpers give the subprocesses matching admission keys. Override the fixture's
// disabled scheduler: nothing in this pilot claims, executes or publishes on the worker's behalf.
const data = join(dir, 'worker')
const start = port => launchWorker(fixture, data, {
  port,
  agent, owners: ['ada'], token: workers.primary,
  env: {
    PATH: process.env.PATH, MANOLO_RELAY_URL: 'http://127.0.0.1:1', MANOLO_FIXTURE_TOOLS: '1',
    MANOLO_BLUEPRINTS_DIR: bundles, MANOLO_TASK_TICK_MS: '100', MANOLO_TASK_SLOTS: '1',
    MANOLO_BOARD_DISPATCH: JSON.stringify(queued ? targets.map(t => t.grant) : first.grant),
    MANOLO_BOARD_DISPATCH_TOKEN: queued ? JSON.stringify(writerTokens) : writerTokens.team,
    MANOLO_BOARD_DISPATCH_KEY: privateKey.export({ format: 'pem', type: 'pkcs8' }),
  },
})
let worker = start()
const workerUrl = await worker.url()
async function replaceWorker() {
  const stopped = once(worker.child, 'exit')
  worker.child.kill('SIGKILL')
  await stopped
  worker = start(Number(new URL(workerUrl).port))
  assert.equal(await worker.url(), workerUrl)
}
// The relay needs one agent identity per owner. Joined mode needs no second process:
// Grace's reader and dispatch denial must work even with her personal worker offline.
const other = queued ? null : launchWorker(fixture, join(dir, 'other'), {
  agent: 'grace', owners: ['grace'], token: workers.grace, env: { PATH: process.env.PATH },
})
const { base } = await startRelay(fixture, {
  agents: { primary: workerUrl, grace: other ? await other.url() : 'http://127.0.0.1:1' }, tokens: workers,
  owners: {
    ada: { agent, passwordEnv: 'ADA_PASSWORD' },
    grace: { agent: 'grace', passwordEnv: 'GRACE_PASSWORD' },
  },
  passwords: { ADA_PASSWORD: passwords.ada, GRACE_PASSWORD: passwords.grace }, workAgents: [agent, 'grace'],
  env: readerEnv, sharedBoards,
})

async function request(owner, path, body, expected = 200) {
  const method = body ? 'POST' : 'GET'
  const response = await fetch(base + path, {
    method, redirect: 'manual', signal: AbortSignal.timeout(10_000),
    headers: {
      authorization: `Basic ${Buffer.from(`${owner}:${passwords[owner]}`).toString('base64')}`,
      ...(body && { 'content-type': 'application/json', 'x-manolo-request': '1' }),
    },
    body: JSON.stringify(body),
  })
  const text = await response.text()
  if (owner === 'grace') {
    const wire = JSON.stringify([...response.headers]) + text
    assert.ok(!secrets.some(secret => wire.includes(secret)), 'private data exposed to Grace')
  }
  assert.equal(response.status, expected, `${owner} ${method} ${path}: ${response.status} expected ${expected}`)
  if (expected === 200) return JSON.parse(text)
}

const db = new DatabaseSync(join(data, 'harness.sqlite'), { readOnly: true })
cleanup.defer(() => db.close())
const tasks = () => db.prepare(`SELECT id, owner, agent, input, status, outcome, execution_id, admitted_submission_id,
  slot_held, finish_accepted_at, blueprint_revision, blueprint_snapshot FROM task_ledger ORDER BY id`).all()
const ready = { id, state: 'ready', epoch: 0, blueprint: null, lead: null, assigned: actor, outcome: null, needsCount: 0 }
async function noWork() {
  assert.equal(tasks().length, 0, 'no local Task before approval')
  assert.equal(db.prepare('SELECT count(*) AS n FROM board_dispatch').get().n, 0, 'no dispatch receipt before approval')
  for (const { grant, inspect } of targets) {
    assert.deepEqual(await inspect(), { board: grant.board, task: { ...ready, id: grant.id } }, 'no Board claim before approval')
  }
}

await request('ada', '/api/turns', { id: clientId, text: 'fixture:hello' })
const completed = await until(async () => {
  const result = await request('ada', turn)
  return result.status !== 'pending' && result
}, 'private browser turn')
assert.equal(completed.status, 'done')
await noWork()
for (const target of targets) {
  const { grant, path } = target
  await request('grace', path, undefined, 403)
  const review = await request('ada', path)
  assert.equal(review.state, 'ready')
  assert.equal(review.taskId, null)
  assert.equal(review.board, grant.board)
  assert.equal(review.instance, grant.instance)
  assert.equal(review.id, grant.id)
  assert.equal(review.input, input)
  assert.match(review.digest, /^[a-f0-9]{64}$/)
  secrets.push(review.digest)
  target.review = review
  target.approve = (digest, expected) => request('ada', path, { decision: 'approve', digest }, expected)
  await request('grace', path, { decision: 'approve', digest: review.digest }, 403)
}
await noWork()
if (joined) {
  assert.notEqual(first.review.digest, second.review.digest)
  await first.approve(second.review.digest, 409)
  await second.approve(first.review.digest, 409)
} else {
  await first.approve('0'.repeat(64), 409)
}
await noWork()

if (hold) beforeClaim = () => {
  const [row] = tasks()
  return [row.status, row.slot_held, row.execution_id, row.admitted_submission_id]
}
for (const target of targets) {
  const { review, approve } = target
  const approved = await approve(review.digest)
  assert.equal(approved.digest, review.digest)
  assert.equal(approved.board, review.board)
  assert.equal(approved.id, review.id)
  assert.equal(approved.state, queued ? 'queued' : 'running')
  assert.match(approved.taskId, /^[a-f0-9]{32}$/)
  secrets.push(approved.taskId)
  target.approved = approved
  if (!queued) await request('grace', '/api/tasks/' + approved.taskId, undefined, 404)
  if (joined && target === first) {
    // Board committed the claim but the worker saw only a 503. Reopen
    // without another approval: the same claim token must recover epoch 1.
    await until(async () => (await request('ada', first.path)).state === 'unavailable', 'lost claim acknowledgement')
    assert.equal(cuts.claims, 1)
    assert.equal((await first.inspect()).task.state, 'claimed')
    const pending = tasks()[0]
    assert.deepEqual([pending.status, pending.execution_id, pending.slot_held], ['queued', null, 0])
    await replaceWorker()
    // Gate the fixture provider, not the scheduler. Approve the second assignment
    // only after the first has a live Pi submission occupying the sole slot.
    await until(() => {
      const rows = tasks()
      assert.equal(rows.length, 1)
      assert.equal(rows[0].id, approved.taskId)
      return rows[0].admitted_submission_id && rows[0].slot_held === 1
    }, 'first Pi submission holding the only slot')
  }
}

if (joined) {
  assert.notEqual(first.approved.taskId, second.approved.taskId)
  const rows = tasks()
  assert.equal(rows.length, 12)
  assert.equal(rows.find(row => row.id === first.approved.taskId).slot_held, 1)
  assert.equal((await first.inspect()).task.state, 'claimed')
  for (const target of targets.slice(1)) {
    const waiting = rows.find(row => row.id === target.approved.taskId)
    assert.deepEqual([waiting.status, waiting.slot_held, waiting.execution_id], ['queued', 0, null])
    assert.deepEqual((await target.inspect()).task, { ...ready, id: target.grant.id }, 'queued work must not hold an idle claim')
  }
  // Replace the worker again, with Pi live, eleven queued assignments
  // and its Board unreachable. Uncertainty must retain the one slot.
  const before = rows.find(row => row.id === first.approved.taskId)
  cuts.offline = true
  await replaceWorker()
  await until(async () => (await request('ada', first.path)).state === 'unavailable', 'Board outage after restart')
  assert.ok(cuts.refused > 0)
  assert.deepEqual(tasks(), rows)
  // A full background slot must not gate a new interactive turn on the
  // same personal agent. Keep the provider blocked until the reply lands.
  const followup = clientId + '-interactive'
  await request('ada', '/api/turns', { id: followup, text: 'fixture:hello' })
  await until(async () => (await request('ada', '/api/turns/' + followup)).status === 'done',
    'interactive reply while the background slot is full')
  assert.deepEqual(tasks(), rows)
  assert.deepEqual((await second.inspect()).task, ready)
  cuts.offline = false
  await until(async () => (await request('ada', first.path)).state === 'running', 'reconnected Board')
  const recovered = tasks().find(row => row.id === first.approved.taskId)
  assert.deepEqual(recovered, before)
  assert.equal(cuts.claims, 2)
  first.admission = before
  await writeFile(gate, '')
}

let checkCompletion
let awaitToolResults
if (hold) {
  const { approved, grant, inspect, review } = first
  const stop = () => db.prepare('SELECT * FROM board_hold').get()
  const decision = () => db.prepare('SELECT task_id, decision, approval_hash FROM board_dispatch').all()
  const receipts = () => db.prepare('SELECT * FROM task_inbox_receipts').all()
  const item = () => db.prepare('SELECT * FROM task_inbox_items').get()
  const held = await until(() => stop()?.block_cursor && stop(), 'worker confirms attributed block')
  const [parked] = tasks()
  // A completion notice may admit an owner turn, never another Task submission.
  const submissions = () => db.prepare(`SELECT CAST(id AS TEXT) AS id FROM submissions
    WHERE conversation_id=(SELECT conversation_id FROM submissions WHERE id=?)`)
    .all(parked.admitted_submission_id).map(row => row.id)
  const toolResults = () => db.prepare(`SELECT count(*) AS n FROM entries
    WHERE conversation_id=(SELECT conversation_id FROM submissions WHERE id=?)
    AND json_extract(record, '$.kind')='pi.tool-result'`).get(parked.admitted_submission_id).n
  assert.deepEqual(submissions(), [parked.admitted_submission_id])
  assert.equal(toolResults(), 0)
  assert.deepEqual(claimSnapshots, [['queued', 0, null, null]])
  first.admission = parked
  assert.ok(parked.execution_id && parked.admitted_submission_id)
  assert.deepEqual([parked.id, parked.status, parked.slot_held], [approved.taskId, 'waiting', 0])
  const path = '/api/tasks/' + approved.taskId
  const { activeItem } = (await request('ada', path)).task
  assert.equal(activeItem.title, question)
  assert.equal(activeItem.kind, 'question')
  assert.ok(activeItem.offerRevision)
  assert.deepEqual([held.task_id, held.execution_id, held.submission_id, held.item_id, held.revision, held.epoch],
    [parked.id, parked.execution_id, parked.admitted_submission_id, activeItem.id, activeItem.offerRevision, 1])
  const approval = decision()
  assert.equal(approval.length, 1)
  assert.equal(approval[0].decision, review.digest)
  const commitment = [review.digest, approval[0].approval_hash, parked.id, 1, parked.execution_id,
    parked.admitted_submission_id, 0, null, activeItem.id, activeItem.offerRevision]
  const reason = 'manolo.hold.v1:' + createHash('sha256').update(JSON.stringify(commitment)).digest('hex')
  const events = async () => {
    const response = await fetch(grant.url + '/events?channel=' + encodeURIComponent(channel) + '&re=' + id + '&last=100',
      { headers: { authorization: 'Bearer ' + writerTokens.team }, redirect: 'error', signal: AbortSignal.timeout(5000) })
    assert.ok(response.ok)
    return (await response.json()).events.filter(event => event.payload?.id === id)
  }
  const blocks = (await events()).filter(event => event.type === 'task.blocked')
  assert.equal(blocks.length, 1)
  const [block] = blocks
  assert.equal(block.cursor, held.block_cursor)
  assert.deepEqual([block.payload.by.actor, block.payload.by.principal, block.payload.by.profile], [assigned, principal, 'impl'])
  assert.deepEqual([block.payload.kind, block.payload.reason], ['awaiting-decision', reason])
  assert.deepEqual([block.message.task.epoch, block.message.task.state, block.message.task.claim], [1, 'blocked', null])
  assert.equal((await inspect()).task.state, 'blocked')
  assert.deepEqual(writes, ['claim', 'block'])
  assert.deepEqual(receipts(), [])
  const respond = () => request('ada', path + '/inbox/' + activeItem.id + '/respond',
    { answer, offerRevision: activeItem.offerRevision })
  await respond()
  await until(() => cuts.refused, 'reacquisition fenced after unblock')
  const accepted = receipts()
  assert.equal(accepted.length, 1)
  const [receipt] = accepted
  assert.deepEqual([receipt.task_id, receipt.execution_id, receipt.item_id, receipt.offer_revision, receipt.response,
    receipt.actor_kind, receipt.actor, receipt.status], [parked.id, parked.execution_id, activeItem.id,
    activeItem.offerRevision, answer, 'human', 'ada', 'answered'])
  const checkDecision = () => {
    assert.deepEqual(submissions(), [parked.admitted_submission_id])
    assert.deepEqual(decision(), approval)
    assert.deepEqual(receipts(), accepted)
    assert.equal(stop().receipt_id, receipt.receipt_id)
  }
  const pending = () => {
    assert.equal(toolResults(), 0)
    checkDecision()
    assert.deepEqual(writes, ['claim', 'block', 'unblock'])
    assert.deepEqual(tasks().map(row => ({ ...row })), [{ ...parked, status: 'queued' }])
    assert.equal(item().delivered_at, null)
  }
  pending()
  await replaceWorker()
  await until(async () => (await request('ada', first.path)).state === 'unavailable', 'worker reopened offline')
  pending()
  await respond()
  pending()
  // Observe the actual claim boundary before the host accepts epoch 2.
  beforeClaim = () => [tasks()[0].slot_held, item().delivered_at, toolResults(), submissions()]
  cuts.offline = false
  awaitToolResults = () => until(() => toolResults() === 2, 'Pi records the answer and finish results')
  checkCompletion = async () => {
    checkDecision()
    assert.deepEqual(claimSnapshots[1], [0, null, 0, [parked.admitted_submission_id]])
    assert.ok(item().delivered_at)
    assert.equal(toolResults(), 2, 'one Inbox response and one finish')
    const history = await events()
    const lifts = history.filter(event => event.type === 'task.unblocked')
    assert.deepEqual(lifts.map(event => [event.cursor, event.payload.by.actor]), [[stop().unblock_cursor, assigned]])
    const finishes = history.filter(event => event.type === 'task.completed')
    assert.deepEqual(finishes.map(event => [event.payload.epoch, event.payload.by.actor]), [[2, assigned]])
    assert.equal(finishes[0].payload.result, db.prepare('SELECT result FROM board_dispatch').get().result)
  }
}

const locals = await until(() => {
  const rows = tasks()
  assert.equal(rows.length, targets.length)
  assert.ok(rows.filter(row => row.slot_held).length <= 1)
  if (rows.some(row => ['queued', 'running'].includes(row.status))) return false
  return rows
}, 'scheduler executes every approved Task')
assert.equal(new Set(locals.map(row => row.execution_id)).size, targets.length)
if (joined) {
  // At one slot no two executions overlap. Compare durable finish order
  // with the expected interleaving, including FIFO within each Board.
  const order = db.prepare('SELECT id FROM task_ledger ORDER BY finish_accepted_at').all().map(row => row.id)
  const east = targets.filter(t => t.grant.board === 'east')
  const west = targets.filter(t => t.grant.board === 'west')
  assert.deepEqual(order, east.flatMap((t, i) => [t.approved.taskId, west[i].approved.taskId]))
}
for (const target of targets) {
  const { approved, grant, review, inspect } = target
  const local = locals.find(row => row.id === approved.taskId)
  assert.equal(local.status, 'done')
  assert.deepEqual([local.owner, local.agent, local.input], ['ada', agent, input])
  assert.ok(local.execution_id && local.admitted_submission_id && local.finish_accepted_at)
  if (target.admission) {
    assert.equal(local.execution_id, target.admission.execution_id)
    assert.equal(local.admitted_submission_id, target.admission.admitted_submission_id)
  }
  assert.equal(local.outcome, hold ? answer : 'selected:fixture-deep:medium')
  assert.equal(local.blueprint_revision, review.revision)
  assert.equal(JSON.parse(local.blueprint_snapshot).catalogRevision, review.catalogRevision)
  // Short numeric Pi submission IDs can occur inside public hashes; check the closed card shape instead.
  secrets.push(local.execution_id, local.outcome)

  // A plain Board result of "passed" must not satisfy this assertion.
  const card = await until(async () => {
    const result = await inspect()
    return result.task.state === 'completed' && result
  }, `worker publishes a signed completion on ${grant.board}`)
  assert.deepEqual(card, { board: grant.board, task: {
    ...ready, id: grant.id, state: 'completed', epoch: hold ? 2 : 1,
    verified: { agent, actor, ...pin, outcome: 'passed', revision: review.revision, catalogRevision: review.catalogRevision },
  } })
  target.card = card
}
if (hold) await awaitToolResults()
// Restart even if the worker has not recorded the completion event yet. Reopening
// a finished Task must never run another submission or re-post its outcome.
await replaceWorker()
for (const { path, shared, inspect, review, approve, approved, card } of targets) {
  await until(async () => (await request('ada', path)).state === 'published', 'matching completion event')
  const retry = await approve(review.digest)
  assert.equal(retry.digest, approved.digest)
  assert.equal(retry.taskId, approved.taskId)
  assert.equal(retry.state, 'published')
  assert.deepEqual(await inspect(), card)
  const detail = await request('ada', shared + '/' + review.id)
  assert.deepEqual(detail, { ...card, ownerTaskId: approved.taskId })
  const { task } = await request('ada', '/api/tasks/' + detail.ownerTaskId)
  assert.equal(task.id, approved.taskId)
  assert.equal(task.title, `Board ${card.board} #${review.id}`)
  assert.equal(task.status, 'done')
  const list = JSON.stringify(await request('ada', shared))
  for (const target of targets) assert.ok(!list.includes(target.approved.taskId))
}
assert.deepEqual(tasks(), locals, 'retry must not create another Task or execution')
if (joined) {
  assert.equal(cuts.claims, 2, 'one lost acknowledgement, one exact recovery')
  assert.equal(cuts.completions, 1, 'completion receipt repaired without another POST')
  console.log('PASS recovery: lost claim and completion acknowledgements; same live admission across offline restart')
}
assert.equal(db.prepare("SELECT count(DISTINCT result) AS n FROM board_dispatch WHERE state='published'").get().n,
  targets.length, 'each Board must have its own signed result')
if (builtDir && !queued) {
  const { approved, review } = first
  // Independent browser profiles: no shared Basic-auth cache or local state.
  for (const owner of ['grace', 'ada']) {
    const { command, run } = await workspaceChromium(fixture)
    const authorization = 'Basic ' + Buffer.from(owner + ':' + passwords[owner]).toString('base64')
    await command('Network.setExtraHTTPHeaders', { headers: { authorization } })
    if (owner === 'grace') await command('Emulation.setDeviceMetricsOverride',
      { width: 375, height: 800, mobile: true, deviceScaleFactor: 1 })
    const panel = 'document.querySelector("#shared-panel:not([hidden]) article")'
    const open = async () => {
      await command('Page.navigate', { url: base + '/?section=shared&board=team&sharedTask=' + id })
      await until(() => run(panel + '?.innerText.includes("Worker-verified outcome")'), 'verified Shared detail', 8000)
    }
    await open()
    if (owner === 'grace') {
      const href = '/?section=shared&board=team&sharedThread=' + id
      assert.deepEqual(await run(`[...${panel}.querySelectorAll('a')].map(a => a.getAttribute('href'))`), [href])
      await run(panel + '.querySelector("a").click()')
      await until(() => run(panel + '?.innerText.includes("Thread activity")'), 'contributor thread metadata', 8000)
      assert.deepEqual(await run(`[...${panel}.querySelectorAll('a')].map(a => a.getAttribute('href'))`),
        ['/?section=shared&board=team&sharedTask=' + id])
      assert.ok(!(await run('document.documentElement.outerHTML')).includes(approved.taskId))
      continue
    }
    const click = href => run(panel + '.querySelector(\'a[href*="' + href + '"]\').click()')
    await click('task=' + approved.taskId)
    await until(() => run('document.querySelector("[data-task-heading]")?.textContent.includes("Board team #' + id + '")'),
      'exact private execution', 8000)
    await open()
    await click('blueprint=impl')
    await until(() => run(`document.querySelector('[data-testid="capability-row-impl"]')?.open`), 'authorized Blueprint', 8000)
    assert.equal(await run('new URL(location.href).searchParams.get("revision")'), review.catalogRevision)
  }
  console.log('PASS browser: owner execution and Blueprint links; contributor metadata only')
}
if (hold) {
  await checkCompletion()
  assert.deepEqual(writes, ['claim', 'block', 'unblock', 'claim', 'complete'])
  console.log('PASS hold: attributed block, one human decision across restart, same Task and Pi submission, verified epoch 2')
} else console.log(joined
  ? 'PASS joined dispatch: two Boards, equal root IDs, crossed approvals refused, 12 alternating Tasks, interactive reply under load, one worker slot, verified outcomes, private links and restart retry'
  : 'PASS dispatch: two workers, owner approval, one scheduled Task, verified contributor outcome, crash and idempotent retry')
