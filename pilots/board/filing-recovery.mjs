// The opt-in recovery test for the second isolated #100 slice: **crash after filing, before linking**.
// It is standalone and not part of `npm run check` or the pilot run - no `*.test.mjs` name, no root test
// discovery, no runtime path. It drives the real pinned upstream Board through its real HTTP API on
// loopback (the same `startBoard` the #101 pilot uses), uses that Board's own native idempotency key and
// `GET /posts/:id` replay proof, and never dispatches work or admits an execution: every "filed task" is
// the synthetic fixture below.
//
//   node filing-recovery.mjs [--json] [--keep]
//
// The faults are injected where a filing can be lost:
//
//   crash after filing      a separate process files, then exits before the link is written
//   crash before filing     the receipt exists and the process that would file is gone
//   lost acknowledgement    the Board committed, the reply never came back, the client restarted cold
//   changed payload         the key was used for another write (by a direct request or a buggy writer)
//   unproven write          the writer used another key, so this receipt's key holds nothing
//   reassigned              the task was reassigned in the crash window or after the post
//   ambiguous evidence      a copy of the exact text makes the one filed task undecidable
//   malformed evidence      a proof post or channel entry that is not a task with typed fields
//   unreadable evidence     the proof is there, a channel read is failed or bodyless
//   transient reads         a 5xx answers the key read before or after a write
//   outage                  the Board is unreachable, then restarts on another port
//   foreign principal       another person cannot replay the qualified key
//
// Every case counts the POSTs that reached the Board and reads the Board's own tasks and `GET /posts/:id`,
// so "one assignment" is an observation, not a claim. A case the Board cannot prove is recorded as
// uncertainty or a conflict, never as success - and a case where the receipt claims more than the Board
// shows, or where a stale or malformed input produces a write, is a failure.
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  filingIdentity,
  nativeIdempotencyKey,
  openFilingReceipts,
  payloadCommitment,
  reconcileFiling,
} from './filing-receipts.mjs'
import { newTokens, startBoard } from './server.mjs'

const args = new Set(process.argv.slice(2))
const keep = args.has('--keep')
const asJson = args.has('--json')
const channel = 'private/plan'
// A stable board identifier the caller owns. It is deliberately not the loopback URL: an operation whose
// identity moved with the port or the process could never be reconciled after a restart.
const BOARD = 'pilot-board:private-plan'
const ADA = 'pilot:user:ada'
const GRACE = 'pilot:user:grace'
const PROFILE = 'pilot:user:ada+reviewer'
const TEXT = [
  'pilot filing (synthetic fixture, not a Manolo execution)',
  'obligation: file one coordination task for one local obligation',
  'checks: pilots/board/filing-recovery.mjs',
].join('\n')
const results = []
const scratch = []
let writes = 0
let proofs = 0
let evidenceReads = 0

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
  const dir = await mkdtemp(join(tmpdir(), `manolo-board-filing-${name}-`))
  scratch.push(dir)
  return dir
}

/** Creates the private channel and grants, the way the Board's own docs allow when a host makes its grants. */
async function privatePlan(call) {
  await call('ada', 'POST', '/grants', { principals: [{ kind: 'everyone' }], can: { [`${channel}/`]: [] } })
  await call('ada', 'POST', '/grants', { principals: [{ kind: 'user', userId: 'ada' }], can: { [`${channel}/`]: 'all' } })
  await call('ada', 'POST', '/grants', { principals: [{ kind: 'user', userId: 'grace' }], can: { [`${channel}/`]: ['read', 'post'] } })
  await call('ada', 'POST', '/channels', { path: channel })
}

/**
 * A caller bound to one running Board. It counts every POST, every proof read under a key, and every
 * channel task read, and it exposes the three things reconciliation is allowed to do: read the operation's
 * post by key, read the channel's tasks, and file once.
 */
function connect(running, tokens, counter = { writes: 0, proofs: 0, evidence: 0 }) {
  const call = async (who, method, path, body) => {
    if (method === 'POST') {
      counter.writes += 1
      writes += 1
    }
    if (method === 'GET' && String(path).startsWith('/posts/')) {
      counter.proofs += 1
      proofs += 1
    }
    if (method === 'GET' && String(path).startsWith('/tasks?')) {
      counter.evidence += 1
      evidenceReads += 1
    }
    const response = await fetch(`${running.url}${path}`, {
      method,
      headers: { authorization: `Bearer ${tokens[who]}`, 'content-type': 'application/json' },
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
  /**
   * The channel read `reconcileFiling` calls, exposed by path so a scenario can feed the same adapter a
   * failed status or a body without tasks. A read the Board did not answer throws instead of becoming an
   * empty channel: absence is only what a 2xx body with no matching task says.
   */
  async function readChannelFrom(path) {
    const answer = await call('ada', 'GET', path)
    if (!(answer.status >= 200 && answer.status < 300) || !Array.isArray(answer.json?.tasks)) {
      throw new Error('the channel read was not answered')
    }
    return answer.json.tasks
  }
  return {
    counter,
    call,
    readChannelFrom,
    /** The Board's own replay proof: the post this principal made under this client ID, or 404. */
    readFiled: (idempotencyKey) => call('ada', 'GET', `/posts/${encodeURIComponent(idempotencyKey)}`),
    /** The channel's tasks, roots included, as the one place a "one filed task" claim can be observed. */
    readChannel: () => readChannelFrom(`/tasks?channel=${encodeURIComponent(channel)}&state=all&limit=500`),
    /**
     * The filing closure `reconcileFiling` calls. The principal's token stays here, in the caller's
     * memory. It sends the receipt's committed bytes; the `changed` fault deliberately does not, so the
     * helper's own verification is exercised.
     */
    fileAs(who, { fault = 'none' } = {}) {
      return async (record) => {
        if (fault === 'throw') throw new Error('test-token-marker')
        const answer = await call(who, 'POST', '/tasks', {
          channel: record.channel,
          text: fault === 'changed' ? `${record.text} (changed)` : record.text,
          ...(record.assign_to === null ? {} : { for: record.assign_to }),
          id: record.idempotency_key,
        })
        if (fault === 'lose-ack') throw new Error('the reply was lost after the board committed')
        return answer
      }
    },
  }
}

/** Every byte the receipt store kept, so a leaked token or thrown message would be visible rather than assumed absent. */
async function receiptBytes(file) {
  const parts = []
  for (const name of [file, `${file}-wal`, `${file}-shm`]) {
    if (existsSync(name)) parts.push(await readFile(name, 'latin1'))
  }
  return parts.join('\n')
}

const tasksWithText = (tasks, text, owner = ADA) => (Array.isArray(tasks) ? tasks : [])
  .filter((entry) => entry?.message?.text === text && entry?.message?.task?.owner === owner)

/**
 * Files one task in a **separate process** and exits after the Board committed but before the link was
 * written. The parent prepared the same receipt; this process only does what a worker would do, then dies
 * in the crash window. Its stdout is one JSON line the parent uses as evidence.
 */
async function crashChild() {
  const [, , , receiptsFile, obligation, customText] = process.argv
  const url = process.env.PILOT_BOARD_URL
  const token = process.env.PILOT_BOARD_TOKEN
  if (!receiptsFile || !obligation || !url || !token) process.exit(4)
  // The receipt file is closed on exit, not before: the `filing` marker must survive as a crash would.
  const store = openFilingReceipts(receiptsFile)
  const record = store.prepare({ board: BOARD, principal: ADA, obligation, channel, text: customText ?? TEXT, assignTo: PROFILE })
  if (!store.claimFiling(record.filing_id)) process.exit(5)
  const response = await fetch(`${url}/tasks`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ channel: record.channel, text: record.text, for: record.assign_to, id: record.idempotency_key }),
  })
  const status = response.status
  await response.arrayBuffer().catch(() => {})
  process.stdout.write(JSON.stringify({ status, filingId: record.filing_id }))
  // The crash: the Board kept the task, this process exits before the link is written.
  process.exit(status === 201 ? 0 : 2)
}

/** Runs the crash child against a live Board and returns its exit code and one JSON line. */
function spawnCrashChild(running, tokens, receiptsFile, obligation, text = TEXT) {
  const script = fileURLToPath(import.meta.url)
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, '--crash-child', receiptsFile, obligation, text], {
      env: { ...process.env, PILOT_BOARD_URL: running.url, PILOT_BOARD_TOKEN: tokens.ada },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    let err = ''
    child.stdout.on('data', (chunk) => { out += chunk })
    child.stderr.on('data', (chunk) => { err += chunk })
    const timer = setTimeout(() => child.kill('SIGKILL'), 20000)
    child.on('close', (code) => {
      clearTimeout(timer)
      let line = null
      try {
        line = JSON.parse(out.trim())
      } catch {
        line = null
      }
      resolve({ code, line, err })
    })
  })
}

/**
 * The deterministic part: identity, commitment, the native key's shape, the uniqueness rules and the
 * receipt transitions. No Board is involved, so this half runs everywhere.
 */
async function receipts() {
  const scope = 'receipts'
  const file = join(await scratchDir('receipts'), 'filing.sqlite')
  const obligation = 'issue-100:file-and-link:1'
  let store = openFilingReceipts(file)
  try {
    const record = store.prepare({ board: BOARD, principal: ADA, obligation, channel, text: TEXT, assignTo: PROFILE })
    check(scope, 'the filing is committed to the receipt before any request', record.state === 'prepared' && record.text === TEXT && record.channel === channel && record.assign_to === PROFILE, `${record.state} ${record.payload_commitment.slice(0, 16)}`)
    check(scope, 'the payload commitment binds the exact channel, text and assignment target', record.payload_commitment === payloadCommitment({ channel, text: TEXT, assignTo: PROFILE }), record.payload_commitment.slice(0, 16))
    check(scope, 'the filing identity is scoped by board, obligation, principal and payload', record.filing_id === filingIdentity({ board: BOARD, obligation, principal: ADA, commitment: record.payload_commitment }), record.filing_id.slice(0, 16))
    check(scope, 'the idempotency key is the upstream native shape, qualified by the filing principal', record.idempotency_key === nativeIdempotencyKey({ principal: ADA, filingId: record.filing_id }) && new RegExp(`^key:${ADA}:[0-9a-f]{32}$`).test(record.idempotency_key) && record.idempotency_key.length <= 200, record.idempotency_key.slice(0, 24))
    const identities = new Set([
      record.filing_id,
      filingIdentity({ board: `${BOARD}-other`, obligation, principal: ADA, commitment: record.payload_commitment }),
      filingIdentity({ board: BOARD, obligation, principal: GRACE, commitment: record.payload_commitment }),
      filingIdentity({ board: BOARD, obligation, principal: ADA, commitment: payloadCommitment({ channel, text: `${TEXT} (different)`, assignTo: PROFILE }) }),
    ])
    check(scope, 'a different board, principal or payload is a different operation, so nothing can be conflated', identities.size === 4, `${identities.size} distinct identities`)

    const replay = store.prepare({ board: BOARD, principal: ADA, obligation, channel, text: TEXT, assignTo: PROFILE })
    check(scope, 'a replayed prepare is the same operation, not a second one', replay.filing_id === record.filing_id && store.list().length === 1, `${store.list().length} operation(s)`)
    let changedPayload = false
    try {
      store.prepare({ board: BOARD, principal: ADA, obligation, channel, text: `${TEXT} (changed)`, assignTo: PROFILE })
    } catch {
      changedPayload = true
    }
    check(scope, 'a changed payload for the same obligation is refused before any request', changedPayload && store.list().length === 1, `${store.list().length} operation(s)`)
    let otherPrincipal = false
    try {
      store.prepare({ board: BOARD, principal: GRACE, obligation, channel, text: TEXT, assignTo: PROFILE })
    } catch {
      otherPrincipal = true
    }
    check(scope, 'another principal cannot prepare the same obligation on the same board', otherPrincipal && store.list().length === 1, `${store.list().length} operation(s)`)
    const second = store.prepare({ board: BOARD, principal: ADA, obligation: `${obligation}-b`, channel, text: TEXT, assignTo: PROFILE })
    check(scope, 'another obligation is another operation with another native key', second.filing_id !== record.filing_id && second.idempotency_key !== record.idempotency_key && store.list().length === 2, `${store.list().length} operation(s)`)
    check(scope, 'the attempt history starts with the committed prepare, not with a write', store.attempts(record.filing_id).length === 1 && store.attempts(record.filing_id)[0].kind === 'prepare', store.attempts(record.filing_id).map((row) => row.kind).join(' '))

    const reserve = store.claimFiling(record.filing_id)
    check(scope, 'claiming the filing writes the durable attempt marker and returns a reservation', typeof reserve === 'string' && store.read(record.filing_id).state === 'filing' && store.inFlight(record.filing_id) === true, store.read(record.filing_id).state)
    check(scope, 'a second claim on the same receipt is refused while the attempt is live', store.claimFiling(record.filing_id) === false, store.read(record.filing_id).state)
    const secondHandle = openFilingReceipts(file)
    check(scope, 'a second handle on the same receipt file sees the same live reservation', secondHandle.inFlight(record.filing_id) === true && secondHandle.claimFiling(record.filing_id) === false, `${secondHandle.inFlight(record.filing_id)}`)
    const refusedByOther = secondHandle.record(record.filing_id, 'linked', { reason: 'linked', taskId: '9', assignment: PROFILE })
    check(scope, 'a handle that does not hold the reservation cannot conclude it', refusedByOther === false && store.read(record.filing_id).state === 'filing', `${refusedByOther}`)
    const linked = store.record(record.filing_id, 'linked', { reason: 'linked', taskId: '9', assignment: PROFILE, reserve, kind: 'proof', outcome: 'linked' })
    check(scope, 'the holder links the one task id and the assignment the Board showed', linked.state === 'linked' && linked.task_id === '9' && linked.task_assignment === PROFILE, `${linked.state} ${linked.task_id}`)
    let regressed = false
    try {
      store.record(record.filing_id, 'unresolved', { reason: 'board-unreachable' })
    } catch {
      regressed = true
    }
    check(scope, 'a linked filing cannot regress to an earlier state', regressed, store.read(record.filing_id).state)
    check(scope, 'the store reports whether a Board task is already linked on this board', store.taskLinked(BOARD, '9') === true && store.taskLinked(BOARD, '9', record.filing_id) === false && store.taskLinked(BOARD, '10') === false, `${store.taskLinked(BOARD, '9')}/${store.taskLinked(BOARD, '9', record.filing_id)}`)
    let duplicateLink = false
    try {
      store.record(second.filing_id, 'linked', { reason: 'linked', taskId: '9', assignment: PROFILE })
    } catch {
      duplicateLink = true
    }
    check(scope, 'one Board task is linked by at most one receipt on a board', duplicateLink && store.read(second.filing_id).state === 'prepared' && store.read(second.filing_id).task_id === null, `${duplicateLink}, ${store.read(second.filing_id).state}`)
    let unknownReason = false
    try {
      store.record(second.filing_id, 'unresolved', { reason: 'test-token-marker', note: 'test-token-marker' })
    } catch {
      unknownReason = true
    }
    check(scope, 'a reason code outside the closed vocabulary is refused by the store itself', unknownReason && !JSON.stringify(store.attempts(second.filing_id)).includes('test-token-marker'), `${unknownReason}`)

    store.close()
    secondHandle.close()
    store = openFilingReceipts(file)
    check(scope, 'the link survives a cold reopen and no reservation is left live', store.read(record.filing_id).state === 'linked' && store.read(record.filing_id).task_id === '9' && store.inFlight(record.filing_id) === false, store.read(record.filing_id).state)
    const otherBoard = store.prepare({ board: 'pilot-board:other', principal: ADA, obligation, channel, text: TEXT, assignTo: PROFILE })
    check(scope, 'the same obligation on another board is another operation', otherBoard.filing_id !== record.filing_id && otherBoard.idempotency_key !== record.idempotency_key, otherBoard.filing_id.slice(0, 16))
    const bytes = await receiptBytes(file)
    check(scope, 'no thrown message reaches the receipt file or its attempt rows', !bytes.includes('test-token-marker') && !JSON.stringify(store.list()).includes('test-token-marker'), `${bytes.length} bytes scanned`)
  } finally {
    store.close()
  }
}

/**
 * The upstream behaviour the helper relies on, observed rather than assumed: the native key replays the
 * first task even when the second request's text differs, and the Board takes a `key:` id only from the
 * principal it names.
 */
async function nativeIdempotency() {
  const scope = 'native-idempotency'
  const dir = await scratchDir('native')
  const tokens = newTokens(['ada', 'grace'])
  const running = await startBoard({ dir, tokens })
  const store = openFilingReceipts(join(await scratchDir('native-receipts'), 'filing.sqlite'))
  try {
    const client = connect(running, tokens)
    await privatePlan(client.call)
    const record = store.prepare({ board: BOARD, principal: ADA, obligation: 'issue-100:native-idempotency:1', channel, text: TEXT, assignTo: PROFILE })
    const body = { channel, text: TEXT, for: PROFILE, id: record.idempotency_key }
    const one = await client.call('ada', 'POST', '/tasks', body)
    const two = await client.call('ada', 'POST', '/tasks', body)
    check(scope, 'the same key and the same write land one task', one.status === 201 && two.status === 201 && one.json?.task?.id === two.json?.task?.id, `${one.status}/${two.status} ${one.json?.task?.id}`)
    check(scope, 'the channel holds exactly that one task', tasksWithText(await client.readChannel(), TEXT).length === 1, `${tasksWithText(await client.readChannel(), TEXT).length} task(s)`)
    const changed = await client.call('ada', 'POST', '/tasks', { ...body, text: `${TEXT} (changed)` })
    check(scope, 'a repeated key with different text replays the first task: the native key is by write, not by bytes', changed.status === 201 && changed.json?.task?.id === one.json?.task?.id && changed.json?.task?.text === TEXT, `${changed.status} ${changed.json?.task?.text?.slice(0, 24)}`)
    check(scope, 'and it makes no second task', tasksWithText(await client.readChannel(), TEXT).length === 1, `${tasksWithText(await client.readChannel(), TEXT).length} task(s)`)
    const proof = await client.readFiled(record.idempotency_key)
    check(scope, "the Board's own post read returns the task the key landed", proof.status === 200 && proof.json?.message?.id === one.json?.task?.id && proof.json?.message?.text === TEXT, `${proof.status} ${proof.json?.message?.id}`)
    const foreign = await client.call('grace', 'POST', '/tasks', { channel, text: 'grace tries ada\'s key', id: record.idempotency_key })
    check(scope, 'the Board refuses a key under another principal', foreign.status === 400 && foreign.json?.error?.code === 'invalid_request', `${foreign.status} ${foreign.json?.error?.code}`)
    const foreignProof = await client.call('grace', 'GET', `/posts/${encodeURIComponent(record.idempotency_key)}`)
    check(scope, "and another principal's post read finds nothing under it", foreignProof.status === 404, `${foreignProof.status}`)
    check(scope, 'grace made no task', tasksWithText(await client.readChannel(), 'grace tries ada\'s key', GRACE).length === 0, '0 task(s)')
  } finally {
    store.close()
    await running.close()
  }
}

/**
 * The slice's main case: a separate process files the task and dies before the link. The repair reads the
 * Board's own post by the native key and links the task, sending no second write.
 */
async function crashAfterFiling() {
  const scope = 'crash-after-filing'
  const dir = await scratchDir('after-filing')
  const tokens = newTokens(['ada', 'grace'])
  const running = await startBoard({ dir, tokens })
  const receiptsFile = join(await scratchDir('after-filing-receipts'), 'filing.sqlite')
  let store = openFilingReceipts(receiptsFile)
  try {
    const obligation = 'issue-100:crash-after-filing:1'
    const prepared = store.prepare({ board: BOARD, principal: ADA, obligation, channel, text: TEXT, assignTo: PROFILE })
    const filingId = prepared.filing_id
    store.close()

    const child = await spawnCrashChild(running, tokens, receiptsFile, obligation)
    check(scope, 'a separate process filed the task and exited in the crash window', child.code === 0 && child.line?.status === 201 && child.line?.filingId === filingId, `exit ${child.code}, ${child.line?.status}, ${child.err.slice(0, 120)}`)

    store = openFilingReceipts(receiptsFile)
    const interrupted = store.read(filingId)
    check(scope, 'the receipt survives the crash as an interrupted filing with no linked task', interrupted.state === 'filing' && interrupted.task_id === null && store.inFlight(filingId) === false, `${interrupted.state}, task ${interrupted.task_id}`)
    const client = connect(running, tokens)
    const filed = tasksWithText(await client.readChannel(), TEXT)
    check(scope, 'the Board holds exactly one task with the committed text and owner', filed.length === 1 && filed[0].message.task.for === PROFILE, `${filed.length} task(s), for ${filed[0]?.message?.task?.for}`)

    const before = client.counter.writes
    const repaired = await reconcileFiling(store, filingId, { board: BOARD, principal: ADA, readFiled: () => client.readFiled(prepared.idempotency_key), readChannel: () => client.readChannel(), file: client.fileAs('ada') })
    check(scope, "the repair reads the Board's own post and sends no second write", repaired.state === 'linked' && repaired.posted === 0 && client.counter.writes === before, `${repaired.state}, posted ${repaired.posted}, ${client.counter.writes - before} write(s)`)
    check(scope, 'the linked task is the one task the Board holds, not a copy', repaired.taskId === filed[0].message.id && store.read(filingId).task_id === filed[0].message.id, `${repaired.taskId}`)
    check(scope, 'the link records the assignment the Board showed', store.read(filingId).task_assignment === PROFILE, store.read(filingId).task_assignment)
    check(scope, 'the channel still holds exactly one assignment for this filing', tasksWithText(await client.readChannel(), TEXT).length === 1, `${tasksWithText(await client.readChannel(), TEXT).length} task(s)`)
    check(scope, 'the attempt history records the one file attempt and the proof link, with no replay write', ['prepare', 'file', 'proof'].every((kind) => store.attempts(filingId).some((row) => row.kind === kind)) && store.attempts(filingId).filter((row) => row.kind === 'file').length === 1 && !store.attempts(filingId).some((row) => row.kind === 'replay'), store.attempts(filingId).map((row) => row.kind).join(' '))

    const readsBefore = client.counter.proofs + client.counter.evidence
    const again = await reconcileFiling(store, filingId, { board: BOARD, principal: ADA, readFiled: () => client.readFiled(prepared.idempotency_key), readChannel: () => client.readChannel(), file: client.fileAs('ada') })
    check(scope, 'a settled filing is not read or written again', again.state === 'linked' && again.reason === 'settled' && again.posted === 0 && client.counter.proofs + client.counter.evidence === readsBefore && client.counter.writes === before, `${again.reason}, ${client.counter.writes - before} write(s)`)
  } finally {
    store.close()
    await running.close()
  }
}

/** A crash before any request: the receipt is committed, the process that would file is gone. */
async function crashBeforeFiling() {
  const scope = 'crash-before-filing'
  const dir = await scratchDir('before-filing')
  const tokens = newTokens(['ada', 'grace'])
  const running = await startBoard({ dir, tokens })
  const receiptsFile = join(await scratchDir('before-filing-receipts'), 'filing.sqlite')
  let store = openFilingReceipts(receiptsFile)
  try {
    const client = connect(running, tokens)
    await privatePlan(client.call)
    const obligation = 'issue-100:crash-before-filing:1'
    const record = store.prepare({ board: BOARD, principal: ADA, obligation, channel, text: TEXT, assignTo: PROFILE })
    const baseline = client.counter.writes
    store.close()
    store = openFilingReceipts(receiptsFile)
    check(scope, 'the receipt is still prepared after the crash, so nothing was sent', store.read(record.filing_id).state === 'prepared' && client.counter.writes === baseline, `${store.read(record.filing_id).state}, ${client.counter.writes - baseline} write(s)`)
    const filed = await reconcileFiling(store, record.filing_id, { board: BOARD, principal: ADA, readFiled: () => client.readFiled(record.idempotency_key), readChannel: () => client.readChannel(), file: client.fileAs('ada') })
    check(scope, 'the first reconcile files the committed bytes once and links the task', filed.state === 'linked' && filed.posted === 1 && client.counter.writes === baseline + 1 && tasksWithText(await client.readChannel(), TEXT).length === 1, `${filed.state}, ${client.counter.writes - baseline} write(s)`)
    const again = await reconcileFiling(store, record.filing_id, { board: BOARD, principal: ADA, readFiled: () => client.readFiled(record.idempotency_key), readChannel: () => client.readChannel(), file: client.fileAs('ada') })
    check(scope, 'a settled filing sends nothing more and adds no task', again.reason === 'settled' && client.counter.writes === baseline + 1 && tasksWithText(await client.readChannel(), TEXT).length === 1, `${again.reason}, ${client.counter.writes - baseline} write(s)`)
  } finally {
    store.close()
    await running.close()
  }
}

/** The Board committed, the reply never came back, and the client restarted cold. */
async function lostAcknowledgement() {
  const scope = 'lost-ack'
  const dir = await scratchDir('lost-ack')
  const tokens = newTokens(['ada', 'grace'])
  const running = await startBoard({ dir, tokens })
  const receiptsFile = join(await scratchDir('lost-ack-receipts'), 'filing.sqlite')
  let store = openFilingReceipts(receiptsFile)
  try {
    const client = connect(running, tokens)
    await privatePlan(client.call)
    const record = store.prepare({ board: BOARD, principal: ADA, obligation: 'issue-100:lost-ack:1', channel, text: TEXT, assignTo: PROFILE })
    const lost = await reconcileFiling(store, record.filing_id, { board: BOARD, principal: ADA, readFiled: () => client.readFiled(record.idempotency_key), readChannel: () => client.readChannel(), file: client.fileAs('ada', { fault: 'lose-ack' }) })
    check(scope, 'a lost acknowledgement is an unknown outcome, not a link', lost.state === 'unresolved' && lost.reason === 'filing-outcome-unknown' && lost.posted === 1 && lost.taskId === null, `${lost.reason}, posted ${lost.posted}`)
    check(scope, 'the Board did keep the task, which is exactly why a blind retry would duplicate it', tasksWithText(await client.readChannel(), TEXT).length === 1, `${tasksWithText(await client.readChannel(), TEXT).length} task(s)`)

    // Cold restart: a new receipt handle and a new Board client, the same file and the same counter.
    store.close()
    store = openFilingReceipts(receiptsFile)
    const restarted = connect(running, tokens, client.counter)
    const before = restarted.counter.writes
    const repaired = await reconcileFiling(store, record.filing_id, { board: BOARD, principal: ADA, readFiled: () => restarted.readFiled(record.idempotency_key), readChannel: () => restarted.readChannel(), file: restarted.fileAs('ada') })
    check(scope, 'after a cold restart the lost reply is repaired by proof, with no second write', repaired.state === 'linked' && repaired.posted === 0 && restarted.counter.writes === before, `${repaired.state}, ${restarted.counter.writes - before} write(s)`)
    check(scope, 'repair leaves exactly one task and one link', tasksWithText(await restarted.readChannel(), TEXT).length === 1 && store.read(record.filing_id).task_id === repaired.taskId, `${tasksWithText(await restarted.readChannel(), TEXT).length} task(s)`)
    const afterwards = await reconcileFiling(store, record.filing_id, { board: BOARD, principal: ADA, readFiled: () => restarted.readFiled(record.idempotency_key), readChannel: () => restarted.readChannel(), file: restarted.fileAs('ada') })
    check(scope, 'nothing is repaired twice', afterwards.reason === 'settled' && restarted.counter.writes === before, `${afterwards.reason}, ${restarted.counter.writes - before} write(s)`)
  } finally {
    store.close()
    await running.close()
  }
}

/**
 * The key was used for another write, by a direct request or by a buggy writer, and the filing was
 * reassigned in the crash window. None may be linked; all are visible and terminal.
 */
async function changedPayload() {
  const scope = 'changed-payload'
  const dir = await scratchDir('changed')
  const tokens = newTokens(['ada', 'grace'])
  const running = await startBoard({ dir, tokens })
  const receiptsFile = join(await scratchDir('changed-receipts'), 'filing.sqlite')
  let store = openFilingReceipts(receiptsFile)
  try {
    const client = connect(running, tokens)
    await privatePlan(client.call)

    // Case 1: the key was used for another write before this pod linked.
    const textA = `${TEXT}\ncase: key reused for another write`
    const recordA = store.prepare({ board: BOARD, principal: ADA, obligation: 'issue-100:changed-payload:key', channel, text: textA, assignTo: PROFILE })
    const other = await client.call('ada', 'POST', '/tasks', { channel, text: `${textA} (other)`, for: PROFILE, id: recordA.idempotency_key })
    const beforeA = client.counter.writes
    const refusedA = await reconcileFiling(store, recordA.filing_id, { board: BOARD, principal: ADA, readFiled: () => client.readFiled(recordA.idempotency_key), readChannel: () => client.readChannel(), file: client.fileAs('ada') })
    check(scope, 'a key already used for another write is a terminal payload conflict', other.status === 201 && refusedA.state === 'conflict' && refusedA.reason === 'payload-mismatch' && refusedA.posted === 0 && refusedA.taskId === null, `${refusedA.reason}, posted ${refusedA.posted}`)
    check(scope, 'the conflict links nothing and sends nothing', store.read(recordA.filing_id).state === 'conflict' && store.read(recordA.filing_id).task_id === null && client.counter.writes === beforeA, `${store.read(recordA.filing_id).state}, ${client.counter.writes - beforeA} write(s)`)
    check(scope, 'the task under that key is the other write, and it is the only one', tasksWithText(await client.readChannel(), `${textA} (other)`).length === 1 && tasksWithText(await client.readChannel(), textA).length === 0, `${tasksWithText(await client.readChannel(), textA).length} committed task(s)`)
    const afterA = await reconcileFiling(store, recordA.filing_id, { board: BOARD, principal: ADA, readFiled: () => client.readFiled(recordA.idempotency_key), readChannel: () => client.readChannel(), file: client.fileAs('ada') })
    check(scope, 'a conflict is not retried behind the operator', afterA.reason === 'settled' && client.counter.writes === beforeA, `${afterA.reason}`)

    // Case 2: the writer closure itself sends other bytes under a fresh key.
    const textB = `${TEXT}\ncase: buggy writer sends other bytes`
    const recordB = store.prepare({ board: BOARD, principal: ADA, obligation: 'issue-100:changed-payload:writer', channel, text: textB, assignTo: PROFILE })
    const beforeB = client.counter.writes
    const refusedB = await reconcileFiling(store, recordB.filing_id, { board: BOARD, principal: ADA, readFiled: () => client.readFiled(recordB.idempotency_key), readChannel: () => client.readChannel(), file: client.fileAs('ada', { fault: 'changed' }) })
    check(scope, 'a writer that sends other bytes is caught by the receipt, not linked', refusedB.state === 'conflict' && refusedB.reason === 'payload-mismatch' && refusedB.posted === 1 && client.counter.writes === beforeB + 1, `${refusedB.reason}, posted ${refusedB.posted}`)
    check(scope, 'the changed write is visible on the Board and unlinked locally', tasksWithText(await client.readChannel(), `${textB} (changed)`).length === 1 && store.read(recordB.filing_id).task_id === null, `${tasksWithText(await client.readChannel(), `${textB} (changed)`).length} changed task(s)`)

    // Case 3: the committed assignment changed in the crash window.
    const textC = `${TEXT}\ncase: reassigned before linking`
    const recordC = store.prepare({ board: BOARD, principal: ADA, obligation: 'issue-100:changed-payload:assignment', channel, text: textC, assignTo: PROFILE })
    store.close()
    const child = await spawnCrashChild(running, tokens, receiptsFile, 'issue-100:changed-payload:assignment', textC)
    store = openFilingReceipts(receiptsFile)
    const filed = tasksWithText(await client.readChannel(), textC)
    await client.call('ada', 'POST', `/tasks/${filed[0]?.message?.id}/assign`, { for: null })
    const beforeC = client.counter.writes
    const refusedC = await reconcileFiling(store, recordC.filing_id, { board: BOARD, principal: ADA, readFiled: () => client.readFiled(recordC.idempotency_key), readChannel: () => client.readChannel(), file: client.fileAs('ada') })
    check(scope, 'a task reassigned in the crash window is a conflict for an operator, not a silent link', child.code === 0 && refusedC.state === 'conflict' && refusedC.reason === 'assignment-mismatch' && refusedC.posted === 0 && client.counter.writes === beforeC, `${refusedC.reason}, posted ${refusedC.posted}`)
    check(scope, 'the assignment conflict links nothing', store.read(recordC.filing_id).task_id === null && store.read(recordC.filing_id).state === 'conflict', store.read(recordC.filing_id).state)
  } finally {
    store.close()
    await running.close()
  }
}

/**
 * Malformed evidence is not evidence. A proof post or a channel entry that does not carry its fields in
 * their committed shapes is unreadable: not a conflict against a commitment that was never compared, and
 * never a link. `{id:'3'}` is not a post in another channel, `[{}]` is not a channel with no task, and a
 * task id `['3']` is not the proof's `'3'`. Each stays unresolved, writes nothing, and repairs on a read.
 * These cases need no Board: they are the reader's own answers, and the receipt store is the observer.
 */
async function malformedEvidence() {
  const scope = 'malformed-evidence'
  const store = openFilingReceipts(join(await scratchDir('malformed-receipts'), 'filing.sqlite'))
  try {
    let posted = 0
    const file = async () => { posted += 1; return { status: 500 } }
    const reconcile = (record, readFiled, readChannel) => reconcileFiling(store, record.filing_id, { board: BOARD, principal: ADA, readFiled, readChannel, file })
    const proofOf = (post) => async () => ({ status: 200, json: { message: post } })

    const proofText = `${TEXT}\ncase: a proof post that is not a post`
    const proofed = store.prepare({ board: BOARD, principal: ADA, obligation: 'issue-100:malformed:proof', channel, text: proofText, assignTo: PROFILE })
    const filed = { id: 'task-3', channel, text: proofText, task: { owner: ADA, for: PROFILE } }
    const bare = await reconcile(proofed, proofOf({ id: 'task-3' }), async () => [])
    check(scope, 'a proof post carrying only an id is unreadable, not a channel conflict', bare.state === 'unresolved' && bare.reason === 'proof-unreadable' && bare.taskId === null, `${bare.state}/${bare.reason}`)
    const wrongTypes = [
      await reconcile(proofed, proofOf({ ...filed, text: 3 }), async () => []),
      await reconcile(proofed, proofOf({ ...filed, task: {} }), async () => []),
      await reconcile(proofed, proofOf({ ...filed, id: 3 }), async () => []),
    ]
    check(scope, 'a proof post with a non-string text, owner or id is unreadable too', wrongTypes.every((one) => one.state === 'unresolved' && one.reason === 'proof-unreadable' && one.taskId === null), wrongTypes.map((one) => one.reason).join('/'))

    const channelText = `${TEXT}\ncase: a channel entry that is not a task`
    const channelled = store.prepare({ board: BOARD, principal: ADA, obligation: 'issue-100:malformed:channel', channel, text: channelText, assignTo: PROFILE })
    const channelledProof = proofOf({ ...filed, id: 'task-4', text: channelText })
    const entries = [
      await reconcile(channelled, channelledProof, async () => [{}]),
      await reconcile(channelled, channelledProof, async () => [{ message: { id: 'task-4', channel, text: channelText, task: { owner: 3 } } }]),
      await reconcile(channelled, channelledProof, async () => [{ message: { id: 'task-4', channel, text: channelText, task: { owner: ADA, for: 3 } } }]),
    ]
    check(scope, 'a channel entry with no message, a non-string owner or a non-string assignment is unreadable, not evidence-missing', entries.every((one) => one.state === 'unresolved' && one.reason === 'evidence-unreadable' && one.taskId === null && one.posted === 0), entries.map((one) => one.reason).join('/'))
    const coercedId = await reconcile(channelled, proofOf({ ...filed, id: 'task-5', text: channelText }), async () => [{ message: { id: ['task-5'], channel, text: channelText, task: { owner: ADA, for: PROFILE } } }])
    check(scope, 'a channel task id that is not a string does not coerce onto the proof id and link', coercedId.state === 'unresolved' && coercedId.reason === 'evidence-unreadable' && coercedId.taskId === null && store.read(channelled.filing_id).task_id === null, `${coercedId.state}/${coercedId.reason}, task ${store.read(channelled.filing_id).task_id}`)
    const repaired = await reconcile(channelled, proofOf({ ...filed, id: 'task-5', text: channelText }), async () => [{ message: { id: 'task-5', channel, text: channelText, task: { owner: ADA, for: PROFILE } } }])
    check(scope, 'a well-formed read then links that same receipt, so the malformed reads only left it repairable', repaired.state === 'linked' && repaired.taskId === 'task-5' && posted === 0, `${repaired.state}/${repaired.taskId}, ${posted} write(s)`)

    // The other direction is unchanged: well-formed evidence that contradicts the commitment is terminal.
    const elsewhereText = `${TEXT}\ncase: a well-formed channel conflict`
    const elsewhere = store.prepare({ board: BOARD, principal: ADA, obligation: 'issue-100:malformed:elsewhere', channel, text: elsewhereText, assignTo: PROFILE })
    const elsewhereResult = await reconcile(elsewhere, proofOf({ ...filed, id: 'task-6', channel: 'private/elsewhere', text: elsewhereText }), async () => [])
    const absentText = `${TEXT}\ncase: a well-formed channel without the task`
    const absent = store.prepare({ board: BOARD, principal: ADA, obligation: 'issue-100:malformed:absent', channel, text: absentText, assignTo: PROFILE })
    const absentResult = await reconcile(absent, proofOf({ ...filed, id: 'task-7', text: absentText }), async () => [{ message: { id: 'task-7', channel, text: `${absentText} (other)`, task: { owner: ADA, for: PROFILE } } }])
    check(scope, 'well-formed evidence that contradicts the commitment is still a terminal conflict', elsewhereResult.state === 'conflict' && elsewhereResult.reason === 'channel-mismatch' && absentResult.state === 'conflict' && absentResult.reason === 'evidence-missing', `${elsewhereResult.reason}/${absentResult.reason}`)
    check(scope, 'no malformed read ever sent a filing', posted === 0, `${posted} write(s)`)
  } finally {
    store.close()
  }
}

/**
 * The proof names one task, but the shared record cannot tell the obligation which one. The link fails
 * closed; an unreadable channel does not link either, and is repaired by reading again.
 */
async function ambiguousEvidence() {
  const scope = 'ambiguous-evidence'
  const dir = await scratchDir('ambiguous')
  const tokens = newTokens(['ada', 'grace'])
  const running = await startBoard({ dir, tokens })
  const receiptsFile = join(await scratchDir('ambiguous-receipts'), 'filing.sqlite')
  let store = openFilingReceipts(receiptsFile)
  try {
    const client = connect(running, tokens)
    await privatePlan(client.call)

    const textA = `${TEXT}\ncase: a copy of the exact text`
    const recordA = store.prepare({ board: BOARD, principal: ADA, obligation: 'issue-100:ambiguous:copy', channel, text: textA, assignTo: PROFILE })
    store.close()
    const child = await spawnCrashChild(running, tokens, receiptsFile, 'issue-100:ambiguous:copy', textA)
    store = openFilingReceipts(receiptsFile)
    // A second, independent task with the exact same bytes and owner, made without this operation's key.
    const copy = await client.call('ada', 'POST', '/tasks', { channel, text: textA, for: PROFILE })
    const beforeA = client.counter.writes
    const refusedA = await reconcileFiling(store, recordA.filing_id, { board: BOARD, principal: ADA, readFiled: () => client.readFiled(recordA.idempotency_key), readChannel: () => client.readChannel(), file: client.fileAs('ada') })
    check(scope, 'two tasks with the exact committed bytes and owner are ambiguous, not linked', child.code === 0 && copy.status === 201 && refusedA.state === 'conflict' && refusedA.reason === 'ambiguous-evidence' && refusedA.posted === 0 && refusedA.taskId === null, `${refusedA.reason}, posted ${refusedA.posted}`)
    check(scope, 'the ambiguity is visible on the Board and links nothing locally', tasksWithText(await client.readChannel(), textA).length === 2 && store.read(recordA.filing_id).task_id === null && client.counter.writes === beforeA, `${tasksWithText(await client.readChannel(), textA).length} task(s)`)

    const textB = `${TEXT}\ncase: evidence read unavailable`
    const recordB = store.prepare({ board: BOARD, principal: ADA, obligation: 'issue-100:ambiguous:read', channel, text: textB, assignTo: PROFILE })
    store.close()
    const childB = await spawnCrashChild(running, tokens, receiptsFile, 'issue-100:ambiguous:read', textB)
    store = openFilingReceipts(receiptsFile)
    const unreadable = await reconcileFiling(store, recordB.filing_id, { board: BOARD, principal: ADA, readFiled: () => client.readFiled(recordB.idempotency_key), readChannel: async () => { throw new Error('test-token-marker') }, file: client.fileAs('ada') })
    check(scope, 'a proved post with an unreadable channel stays unresolved and unlinked', childB.code === 0 && unreadable.state === 'unresolved' && unreadable.reason === 'evidence-unavailable' && unreadable.posted === 0 && unreadable.taskId === null, `${unreadable.reason}, posted ${unreadable.posted}`)
    const repaired = await reconcileFiling(store, recordB.filing_id, { board: BOARD, principal: ADA, readFiled: () => client.readFiled(recordB.idempotency_key), readChannel: () => client.readChannel(), file: client.fileAs('ada') })
    check(scope, 'reading again links the one proved task without a second write', repaired.state === 'linked' && repaired.posted === 0 && tasksWithText(await client.readChannel(), textB).length === 1, `${repaired.state}, posted ${repaired.posted}`)
    const bytes = await receiptBytes(receiptsFile)
    check(scope, 'the unreadable reader\'s thrown message never reaches the receipt', !bytes.includes('test-token-marker'), `${bytes.length} bytes scanned`)
  } finally {
    store.close()
    await running.close()
  }
}

/**
 * An accepted write is not its own proof. A writer that uses another key leaves this receipt's key
 * empty, so nothing may be linked - and a second obligation whose writer repeats the bug must not link
 * the same Board task either.
 */
async function unprovenWrite() {
  const scope = 'unproven-write'
  const dir = await scratchDir('unproven')
  const tokens = newTokens(['ada', 'grace'])
  const running = await startBoard({ dir, tokens })
  const receiptsFile = join(await scratchDir('unproven-receipts'), 'filing.sqlite')
  let store = openFilingReceipts(receiptsFile)
  try {
    const client = connect(running, tokens)
    await privatePlan(client.call)
    // The bug is a writer that keeps the Board's accepted key shape but names another write than the
    // receipt's. The POD's key stays empty while the Board keeps a task the writer did not name.
    const otherKey = (key) => `${key.slice(0, -2)}${key.endsWith('ab') ? 'cd' : 'ab'}`
    const wrongKeyWriter = (record) => client.call('ada', 'POST', '/tasks', {
      channel: record.channel,
      text: record.text,
      ...(record.assign_to === null ? {} : { for: record.assign_to }),
      id: otherKey(record.idempotency_key),
    })
    const text = `${TEXT}\ncase: writer used another key`
    const recordA = store.prepare({ board: BOARD, principal: ADA, obligation: 'issue-100:unproven:1', channel, text, assignTo: PROFILE })
    const beforeA = client.counter.writes
    const unproven = await reconcileFiling(store, recordA.filing_id, { board: BOARD, principal: ADA, readFiled: () => client.readFiled(recordA.idempotency_key), readChannel: () => client.readChannel(), file: wrongKeyWriter })
    const written = tasksWithText(await client.readChannel(), text)
    const proof = await client.readFiled(recordA.idempotency_key)
    check(scope, 'a write the receipt key does not hold is unproven, not linked', unproven.state === 'conflict' && unproven.reason === 'filing-unproven' && unproven.posted === 1 && unproven.taskId === null, `${unproven.reason}, posted ${unproven.posted}`)
    check(scope, "the receipt's own key still shows nothing, so the accepted task cannot be named", proof.status === 404 && written.length === 1 && store.read(recordA.filing_id).task_id === null, `${proof.status}, ${written.length} task(s)`)
    const afterA = await reconcileFiling(store, recordA.filing_id, { board: BOARD, principal: ADA, readFiled: () => client.readFiled(recordA.idempotency_key), readChannel: () => client.readChannel(), file: client.fileAs('ada') })
    check(scope, 'the unproven write is terminal and is not sent again', afterA.reason === 'settled' && client.counter.writes === beforeA + 1, `${afterA.reason}, ${client.counter.writes - beforeA} write(s)`)

    const recordB = store.prepare({ board: BOARD, principal: ADA, obligation: 'issue-100:unproven:2', channel, text, assignTo: PROFILE })
    const unprovenB = await reconcileFiling(store, recordB.filing_id, { board: BOARD, principal: ADA, readFiled: () => client.readFiled(recordB.idempotency_key), readChannel: () => client.readChannel(), file: wrongKeyWriter })
    const writtenAfter = tasksWithText(await client.readChannel(), text)
    check(scope, 'a second obligation with the same writer bug links nothing either', unprovenB.state === 'conflict' && unprovenB.reason === 'filing-unproven' && store.read(recordB.filing_id).task_id === null, `${unprovenB.reason}`)
    check(scope, 'no filing claims either task the wrong key created', writtenAfter.length === 2 && store.list().every((row) => row.state !== 'linked') && store.taskLinked(BOARD, writtenAfter[0]?.message?.id) === false && store.taskLinked(BOARD, writtenAfter[1]?.message?.id) === false, `${writtenAfter.length} task(s), ${store.list().map((row) => row.state).join(' ')}`)
  } finally {
    store.close()
    await running.close()
  }
}

/**
 * The assignment is read again with the channel evidence. A task reassigned after the post but before the
 * link is a conflict; the receipt never records the assignment an earlier post showed.
 */
async function staleAssignment() {
  const scope = 'stale-assignment'
  const dir = await scratchDir('stale')
  const tokens = newTokens(['ada', 'grace'])
  const running = await startBoard({ dir, tokens })
  const store = openFilingReceipts(join(await scratchDir('stale-receipts'), 'filing.sqlite'))
  try {
    const client = connect(running, tokens)
    await privatePlan(client.call)
    const text = `${TEXT}\ncase: reassigned after the post`
    const record = store.prepare({ board: BOARD, principal: ADA, obligation: 'issue-100:stale-assignment:1', channel, text, assignTo: PROFILE })
    const before = client.counter.writes
    const stale = await reconcileFiling(store, record.filing_id, {
      board: BOARD,
      principal: ADA,
      readFiled: () => client.readFiled(record.idempotency_key),
      readChannel: async () => {
        // The proof still shows the committed assignment. A concurrent owner reassigns before the channel
        // read, and that read is the latest evidence this link is allowed to use.
        const listed = await client.readChannel()
        const named = listed.find((entry) => entry?.message?.text === text)
        await client.call('ada', 'POST', `/tasks/${named?.message?.id}/assign`, { for: null })
        return client.readChannel()
      },
      file: client.fileAs('ada'),
    })
    check(scope, 'a reassignment between the post and the channel read is a conflict, not a stale link', stale.state === 'conflict' && stale.reason === 'assignment-mismatch' && stale.taskId === null, `${stale.reason}`)
    check(scope, 'the receipt links nothing and records no assignment', store.read(record.filing_id).task_id === null && store.read(record.filing_id).task_assignment === null, `${store.read(record.filing_id).task_id}/${store.read(record.filing_id).task_assignment}`)
    const shown = tasksWithText(await client.readChannel(), text)
    check(scope, 'the latest Board assignment is what the conflict compares', shown.length === 1 && shown[0].message.task.for === null && client.counter.writes === before + 2, `${shown[0]?.message?.task?.for}, ${client.counter.writes - before} write(s)`)
  } finally {
    store.close()
    await running.close()
  }
}

/**
 * A read the Board does not answer is unresolved, never an absence and never a terminal conflict. This
 * covers the key read before a filing, the key read that verifies an accepted write, and the channel
 * adapter, which must not turn a failed response into an empty channel.
 */
async function transientReads() {
  const scope = 'transient-reads'
  const dir = await scratchDir('transient')
  const tokens = newTokens(['ada', 'grace'])
  const running = await startBoard({ dir, tokens })
  const receiptsFile = join(await scratchDir('transient-receipts'), 'filing.sqlite')
  let store = openFilingReceipts(receiptsFile)
  try {
    const client = connect(running, tokens)
    await privatePlan(client.call)

    const textA = `${TEXT}\ncase: key read unavailable before filing`
    const recordA = store.prepare({ board: BOARD, principal: ADA, obligation: 'issue-100:transient:before', channel, text: textA, assignTo: PROFILE })
    const beforeA = client.counter.writes
    const duringA = await reconcileFiling(store, recordA.filing_id, { board: BOARD, principal: ADA, readFiled: async () => ({ status: 503 }), readChannel: () => client.readChannel(), file: client.fileAs('ada') })
    check(scope, 'an unreadable key before filing is unresolved and sends nothing', duringA.state === 'unresolved' && duringA.reason === 'proof-unavailable' && duringA.posted === 0 && client.counter.writes === beforeA, `${duringA.reason}, ${client.counter.writes - beforeA} write(s)`)
    const repairedA = await reconcileFiling(store, recordA.filing_id, { board: BOARD, principal: ADA, readFiled: () => client.readFiled(recordA.idempotency_key), readChannel: () => client.readChannel(), file: client.fileAs('ada') })
    check(scope, 'the next reconcile files once and links', repairedA.state === 'linked' && repairedA.posted === 1 && client.counter.writes === beforeA + 1, `${repairedA.state}, ${client.counter.writes - beforeA} write(s)`)

    const textB = `${TEXT}\ncase: verification read unavailable after a write`
    const recordB = store.prepare({ board: BOARD, principal: ADA, obligation: 'issue-100:transient:after', channel, text: textB, assignTo: PROFILE })
    let keyReads = 0
    const flakyProof = async () => { keyReads += 1; return keyReads === 1 ? { status: 404 } : { status: 503 } }
    const beforeB = client.counter.writes
    const duringB = await reconcileFiling(store, recordB.filing_id, { board: BOARD, principal: ADA, readFiled: flakyProof, readChannel: () => client.readChannel(), file: client.fileAs('ada') })
    check(scope, 'a write whose key read cannot be answered stays unresolved', duringB.state === 'unresolved' && duringB.reason === 'proof-unavailable' && duringB.posted === 1 && duringB.taskId === null && client.counter.writes === beforeB + 1, `${duringB.reason}, posted ${duringB.posted}`)
    const repairedB = await reconcileFiling(store, recordB.filing_id, { board: BOARD, principal: ADA, readFiled: () => client.readFiled(recordB.idempotency_key), readChannel: () => client.readChannel(), file: client.fileAs('ada') })
    check(scope, 'the unresolved write is repaired by reading the key, with no second write', repairedB.state === 'linked' && repairedB.posted === 0 && client.counter.writes === beforeB + 1, `${repairedB.state}, ${client.counter.writes - beforeB} write(s)`)

    const textC = `${TEXT}\ncase: channel read unavailable or malformed`
    const recordC = store.prepare({ board: BOARD, principal: ADA, obligation: 'issue-100:transient:channel', channel, text: textC, assignTo: PROFILE })
    store.close()
    const child = await spawnCrashChild(running, tokens, receiptsFile, 'issue-100:transient:channel', textC)
    store = openFilingReceipts(receiptsFile)
    const beforeC = client.counter.writes
    const failedRead = await reconcileFiling(store, recordC.filing_id, { board: BOARD, principal: ADA, readFiled: () => client.readFiled(recordC.idempotency_key), readChannel: () => client.readChannelFrom('/not-a-board-route'), file: client.fileAs('ada') })
    const malformed = await reconcileFiling(store, recordC.filing_id, { board: BOARD, principal: ADA, readFiled: () => client.readFiled(recordC.idempotency_key), readChannel: () => client.readChannelFrom('/grants'), file: client.fileAs('ada') })
    check(scope, 'a failed or bodyless channel read is unresolved, not evidence-missing', child.code === 0 && failedRead.reason === 'evidence-unavailable' && malformed.reason === 'evidence-unavailable' && failedRead.taskId === null && malformed.taskId === null && client.counter.writes === beforeC, `${failedRead.reason}/${malformed.reason}, ${client.counter.writes - beforeC} write(s)`)
    const repairedC = await reconcileFiling(store, recordC.filing_id, { board: BOARD, principal: ADA, readFiled: () => client.readFiled(recordC.idempotency_key), readChannel: () => client.readChannel(), file: client.fileAs('ada') })
    check(scope, 'reading again links the proved task without a write', repairedC.state === 'linked' && repairedC.posted === 0 && client.counter.writes === beforeC, `${repairedC.state}, ${client.counter.writes - beforeC} write(s)`)
  } finally {
    store.close()
    await running.close()
  }
}

/**
 * A delayed 404 is a stale read: after a lost acknowledgement another reconcile may file again. The Board's
 * native key replays the write, and the post-write key read proves the one task, so the retry links that
 * task instead of trusting either the stale read or the reply.
 */
async function delayedProof() {
  const scope = 'delayed-proof'
  const dir = await scratchDir('delayed')
  const tokens = newTokens(['ada', 'grace'])
  const running = await startBoard({ dir, tokens })
  const store = openFilingReceipts(join(await scratchDir('delayed-receipts'), 'filing.sqlite'))
  try {
    const client = connect(running, tokens)
    await privatePlan(client.call)
    const text = `${TEXT}\ncase: delayed 404 after a lost acknowledgement`
    const record = store.prepare({ board: BOARD, principal: ADA, obligation: 'issue-100:delayed-proof:1', channel, text, assignTo: PROFILE })
    const before = client.counter.writes
    let releaseProof
    const proofGate = new Promise((resolve) => { releaseProof = resolve })
    let paused = false
    const slowProof = async () => {
      const answer = await client.readFiled(record.idempotency_key)
      if (!paused) {
        paused = true
        await proofGate
      }
      return answer
    }
    const slow = reconcileFiling(store, record.filing_id, { board: BOARD, principal: ADA, readFiled: slowProof, readChannel: () => client.readChannel(), file: client.fileAs('ada') })
    while (!paused) await new Promise((resolve) => setImmediate(resolve))
    const lost = await reconcileFiling(store, record.filing_id, {
      board: BOARD,
      principal: ADA,
      readFiled: () => client.readFiled(record.idempotency_key),
      readChannel: () => client.readChannel(),
      file: async (one) => {
        await client.fileAs('ada')(one)
        throw new Error('the reply was lost after the board committed')
      },
    })
    check(scope, 'the concurrent reconcile records the lost acknowledgement without a link', lost.state === 'unresolved' && lost.reason === 'filing-outcome-unknown' && lost.posted === 1, `${lost.reason}, posted ${lost.posted}`)
    releaseProof()
    const stale = await slow
    const written = tasksWithText(await client.readChannel(), text)
    const proof = await client.readFiled(record.idempotency_key)
    check(scope, 'the stale 404 retry links the one task the Board kept, not a second one', stale.state === 'linked' && written.length === 1 && stale.taskId === written[0]?.message?.id, `${stale.state}, ${written.length} task(s)`)
    check(scope, 'the key read after the write is what proved it, not the stale read', proof.status === 200 && proof.json?.message?.id === stale.taskId && store.read(record.filing_id).task_id === stale.taskId, `${proof.status}, ${stale.taskId}`)
    check(scope, 'the replay request reached the Board and still made one task', client.counter.writes === before + 2 && tasksWithText(await client.readChannel(), text).length === 1, `${client.counter.writes - before} POST(s)`)
  } finally {
    store.close()
    await running.close()
  }
}

/**
 * The Board is unreachable while reconciliation runs, then comes back on another loopback port over the
 * same directory. The stable board identity and the receipt's key are what make repair possible; neither
 * named the URL.
 */
async function outageRestart() {
  const scope = 'outage-restart'
  const dir = await scratchDir('outage')
  const tokens = newTokens(['ada', 'grace'])
  const receiptsFile = join(await scratchDir('outage-receipts'), 'filing.sqlite')
  let running = await startBoard({ dir, tokens })
  let store = openFilingReceipts(receiptsFile)
  try {
    const client = connect(running, tokens)
    await privatePlan(client.call)
    const textA = `${TEXT}\ncase: outage after filing`
    const recordA = store.prepare({ board: BOARD, principal: ADA, obligation: 'issue-100:outage:filed', channel, text: textA, assignTo: PROFILE })
    store.close()
    const child = await spawnCrashChild(running, tokens, receiptsFile, 'issue-100:outage:filed', textA)
    store = openFilingReceipts(receiptsFile)
    const textB = `${TEXT}\ncase: outage before filing`
    const recordB = store.prepare({ board: BOARD, principal: ADA, obligation: 'issue-100:outage:prepared', channel, text: textB, assignTo: PROFILE })

    await running.close()
    const before = client.counter.writes
    const duringA = await reconcileFiling(store, recordA.filing_id, { board: BOARD, principal: ADA, readFiled: () => client.readFiled(recordA.idempotency_key), readChannel: () => client.readChannel(), file: client.fileAs('ada') })
    const duringB = await reconcileFiling(store, recordB.filing_id, { board: BOARD, principal: ADA, readFiled: () => client.readFiled(recordB.idempotency_key), readChannel: () => client.readChannel(), file: client.fileAs('ada') })
    check(scope, 'an outage is unresolved with no write, in either state', child.code === 0 && duringA.state === 'unresolved' && duringA.reason === 'board-unreachable' && duringB.state === 'unresolved' && duringB.reason === 'board-unreachable' && client.counter.writes === before, `${duringA.reason}/${duringB.reason}, ${client.counter.writes - before} write(s)`)
    check(scope, 'the outage neither settles nor discards either receipt', store.read(recordA.filing_id).state === 'unresolved' && store.read(recordB.filing_id).state === 'unresolved' && store.read(recordB.filing_id).text === textB, `${store.read(recordA.filing_id).state}/${store.read(recordB.filing_id).state}`)

    running = await startBoard({ dir, tokens })
    const recovered = connect(running, tokens, client.counter)
    const afterA = await reconcileFiling(store, recordA.filing_id, { board: BOARD, principal: ADA, readFiled: () => recovered.readFiled(recordA.idempotency_key), readChannel: () => recovered.readChannel(), file: recovered.fileAs('ada') })
    const afterB = await reconcileFiling(store, recordB.filing_id, { board: BOARD, principal: ADA, readFiled: () => recovered.readFiled(recordB.idempotency_key), readChannel: () => recovered.readChannel(), file: recovered.fileAs('ada') })
    check(scope, 'after the Board is back, the filed receipt links by proof and the prepared one files once', afterA.state === 'linked' && afterA.posted === 0 && afterB.state === 'linked' && afterB.posted === 1, `${afterA.state}/${afterB.state}, posted ${afterA.posted}/${afterB.posted}`)
    check(scope, 'the operation identity and key are unchanged by the restart, because neither named the URL or the port', store.read(recordA.filing_id).idempotency_key === recordA.idempotency_key && store.read(recordB.filing_id).idempotency_key === recordB.idempotency_key && store.list().length === 2, `${store.list().length} operation(s)`)
    check(scope, 'each obligation has exactly one task on the Board', tasksWithText(await recovered.readChannel(), textA).length === 1 && tasksWithText(await recovered.readChannel(), textB).length === 1, `${tasksWithText(await recovered.readChannel(), textA).length}/${tasksWithText(await recovered.readChannel(), textB).length} task(s)`)
  } finally {
    store.close()
    await running.close()
  }
}

/** Another person, or no identity at all, cannot replay the qualified key, and never reaches the Board. */
async function foreignPrincipal() {
  const scope = 'foreign-principal'
  const dir = await scratchDir('foreign')
  const tokens = newTokens(['ada', 'grace'])
  const running = await startBoard({ dir, tokens })
  const store = openFilingReceipts(join(await scratchDir('foreign-receipts'), 'filing.sqlite'))
  try {
    const client = connect(running, tokens)
    await privatePlan(client.call)
    const record = store.prepare({ board: BOARD, principal: ADA, obligation: 'issue-100:foreign:1', channel, text: TEXT, assignTo: PROFILE })
    const before = { writes: client.counter.writes, proofs: client.counter.proofs, evidence: client.counter.evidence }
    const asGrace = await reconcileFiling(store, record.filing_id, { board: BOARD, principal: GRACE, readFiled: () => client.readFiled(record.idempotency_key), readChannel: () => client.readChannel(), file: client.fileAs('grace') })
    const withoutPrincipal = await reconcileFiling(store, record.filing_id, { board: BOARD, readFiled: () => client.readFiled(record.idempotency_key), readChannel: () => client.readChannel(), file: client.fileAs('ada') })
    const wrongBoard = await reconcileFiling(store, record.filing_id, { board: `${BOARD}-other`, principal: ADA, readFiled: () => client.readFiled(record.idempotency_key), readChannel: () => client.readChannel(), file: client.fileAs('ada') })
    const withoutProof = await reconcileFiling(store, record.filing_id, { board: BOARD, principal: ADA, readChannel: () => client.readChannel(), file: client.fileAs('ada') })
    const withoutEvidence = await reconcileFiling(store, record.filing_id, { board: BOARD, principal: ADA, readFiled: () => client.readFiled(record.idempotency_key), file: client.fileAs('ada') })
    const withoutWriter = await reconcileFiling(store, record.filing_id, { board: BOARD, principal: ADA, readFiled: () => client.readFiled(record.idempotency_key), readChannel: () => client.readChannel() })
    check(scope, 'another principal is refused before any read or write', asGrace.state === 'unresolved' && asGrace.reason === 'principal-mismatch' && asGrace.posted === 0, asGrace.reason)
    check(scope, 'no principal is refused before any read or write', withoutPrincipal.reason === 'principal-missing' && withoutPrincipal.posted === 0, withoutPrincipal.reason)
    check(scope, 'a foreign board identity is refused before any read or write', wrongBoard.reason === 'board-identity-mismatch' && wrongBoard.posted === 0, wrongBoard.reason)
    check(scope, 'a missing proof reader, evidence reader or writer is a closed refusal', withoutProof.reason === 'no-reader' && withoutEvidence.reason === 'no-evidence-reader' && withoutWriter.reason === 'no-writer', `${withoutProof.reason}/${withoutEvidence.reason}/${withoutWriter.reason}`)
    check(scope, 'none of the identity refusals reached the Board at all', client.counter.writes === before.writes && client.counter.proofs === before.proofs && client.counter.evidence === before.evidence, `${client.counter.writes - before.writes} write(s), ${client.counter.proofs - before.proofs} proof read(s)`)
    check(scope, 'the Board holds no task that the receipt did not link', tasksWithText(await client.readChannel(), TEXT).length === 0, `${tasksWithText(await client.readChannel(), TEXT).length} task(s)`)
  } finally {
    store.close()
    await running.close()
  }
}

if (process.argv[2] === '--crash-child') {
  await crashChild()
} else {
  try {
    await scenario('receipts', receipts)
    await scenario('native-idempotency', nativeIdempotency)
    await scenario('crash-after-filing', crashAfterFiling)
    await scenario('crash-before-filing', crashBeforeFiling)
    await scenario('lost-ack', lostAcknowledgement)
    await scenario('changed-payload', changedPayload)
    await scenario('ambiguous-evidence', ambiguousEvidence)
    await scenario('malformed-evidence', malformedEvidence)
    await scenario('unproven-write', unprovenWrite)
    await scenario('stale-assignment', staleAssignment)
    await scenario('transient-reads', transientReads)
    await scenario('delayed-proof', delayedProof)
    await scenario('outage-restart', outageRestart)
    await scenario('foreign-principal', foreignPrincipal)
  } finally {
    if (!keep) await Promise.all(scratch.map((dir) => rm(dir, { recursive: true, force: true })))
  }

  const failed = results.filter((result) => !result.ok)
  const summary = { name: 'board-filing-link', passed: results.length - failed.length, failed: failed.length, posts: writes, proofs, evidenceReads, results }
  if (asJson) {
    console.log(JSON.stringify(summary, null, 2))
  } else {
    for (const result of results) console.log(`${result.ok ? 'PASS' : 'FAIL'}  ${result.scope.padEnd(22)} ${result.name}${result.detail ? `\n      ${result.detail}` : ''}`)
    console.log(`\n${summary.passed} passed, ${summary.failed} failed; ${writes} POST(s), ${proofs} proof read(s), ${evidenceReads} channel read(s)${keep ? ' (temporary directories kept)' : ''}`)
  }
  if (failed.length > 0) process.exitCode = 1
}
