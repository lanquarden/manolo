// The opt-in recovery test for the first isolated #100 slice: the **lost completion acknowledgement**.
// It is standalone and not part of `npm run check` or the pilot run - no `*.test.mjs` name, no root test
// discovery, no runtime path. It drives the real pinned upstream Board through its real HTTP API on
// loopback (the same `startBoard` the #101 pilot uses) and never dispatches work: every "verified result"
// is the synthetic fixture committed by `completion-receipts.mjs`.
//
//   node recovery.mjs [--json] [--keep]
//
// The faults are injected at the one place an effect can be lost - the publication call:
//
//   crash before publication   the receipt exists and the process that would publish is gone
//   interrupted publication    the durable attempt marker survives, the write's outcome does not
//   outage                     the Board is unreachable when reconciliation runs
//   lost acknowledgement       the Board committed, the reply never came back, the client restarted cold
//   foreign claim              a new epoch settles the task with a different result, or with byte-identical text
//   guards                     a newer or older lease, a malformed lease, an untrusted thrown message, a
//                              re-entrant reconcile
//
// Every case counts the POSTs that reached the Board and reads the Board's own events, so "one effect"
// is an observation (one `task.completed`, one accepted write) and not a claim. A case the Board cannot
// prove is recorded as uncertainty, never as success - and a case where the receipt store claims more than
// the Board proves, or where a stale or malformed input produces a write, is a failure.
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  SYNTHETIC_RESULT_BODY,
  SYNTHETIC_SUBMISSION,
  openCompletionReceipts,
  operationIdentity,
  publishedTextFor,
  reconcile,
  resultCommitment,
} from './completion-receipts.mjs'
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
const results = []
const scratch = []
let posts = 0
let completes = 0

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
  const dir = await mkdtemp(join(tmpdir(), `manolo-board-recovery-${name}-`))
  scratch.push(dir)
  return dir
}

const secondsFromNow = (until) => Math.round((Date.parse(until) - Date.now()) / 1000)

/**
 * The public metadata of a granted claim, which is all `reconcile` is given: no token. The token stays in
 * the publish closure that `connect().publishAs` builds.
 */
const leaseMeta = (claim, actor) => ({ epoch: claim.epoch, actor, until: claim.until })

/**
 * A caller bound to one running Board. It counts every POST and every completion POST that actually left
 * this process, and it exposes the three things reconciliation is allowed to do: read the task, read the
 * events, and publish once.
 */
function connect(running, counter = { posts: 0, completes: 0, reads: 0 }) {
  const call = async (who, method, path, body) => {
    if (method === 'GET') counter.reads = (counter.reads ?? 0) + 1
    if (method === 'POST') {
      counter.posts += 1
      posts += 1
      if (String(path).includes('/complete')) {
        counter.completes += 1
        completes += 1
      }
    }
    const response = await fetch(`${running.url}${path}`, {
      method,
      headers: { authorization: `Bearer ${running.tokens[who]}`, 'content-type': 'application/json' },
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
    /** The authoritative task view, read by ID, with the message id bound so its identity is checkable. */
    async readTask(taskId) {
      const answer = await call('ada', 'GET', `/messages/${taskId}`)
      const message = answer.json?.message
      if (!message?.task) return undefined
      return { id: message.id, ...message.task }
    },
    /** The Board's own event stream for the channel, `after=0` so nothing is hidden by a stale cursor. */
    async readEvents() {
      const answer = await call('ada', 'GET', `/events?channel=${channel}&after=0`)
      return answer.json?.events ?? []
    },
    /**
     * The publication closure `reconcile` calls. The claim token lives here, in the caller's memory, and
     * never crosses into the receipt store or its arguments.
     */
    publishAs(who, lease, { fault = 'none' } = {}) {
      return async (record) => {
        if (fault === 'throw-marker') throw new Error('test-token-marker')
        const answer = await call(who, 'POST', `/tasks/${record.task_id}/complete`, { epoch: record.epoch, token: lease.token, result: record.published_text })
        if (fault === 'lose-ack') throw new Error('the reply was lost after the board committed')
        return answer
      }
    },
  }
}

/** Creates the private channel and grants, the way the Board's own docs allow when a host makes its grants. */
async function privatePlan(call) {
  await call('ada', 'POST', '/grants', { principals: [{ kind: 'everyone' }], can: { [`${channel}/`]: [] } })
  await call('ada', 'POST', '/grants', { principals: [{ kind: 'user', userId: 'ada' }], can: { [`${channel}/`]: 'all' } })
  await call('ada', 'POST', '/grants', { principals: [{ kind: 'user', userId: 'grace' }], can: { [`${channel}/`]: ['read', 'post', 'label'] } })
  await call('ada', 'POST', '/channels', { path: channel })
}

/** Files a Board task and claims it as ada, returning the task id and the granted lease. */
async function claimedTask(client, text = 'publish the pilot result') {
  const task = (await client.call('ada', 'POST', '/tasks', { channel, text })).json.task
  const lease = (await client.call('ada', 'POST', `/tasks/${task.id}/claim`, { lease: 300 })).json.claim
  return { taskId: task.id, lease }
}

/** Returns the task to the pool and lets grace take it as a new epoch. */
async function handOver(client, taskId, lease) {
  await client.call('ada', 'POST', `/tasks/${taskId}/release`, { epoch: lease.epoch, token: lease.token })
  await client.call('ada', 'POST', `/tasks/${taskId}/assign`, { for: null })
  return (await client.call('grace', 'POST', `/tasks/${taskId}/claim`, { lease: 300 })).json.claim
}

const completedEvents = (events, taskId) => (Array.isArray(events) ? events : [])
  .filter((event) => event?.type === 'task.completed' && String(event?.payload?.id) === String(taskId))

/** Every byte the receipt store kept, so a leaked token or thrown message would be visible rather than assumed absent. */
async function receiptBytes(file) {
  const parts = []
  for (const name of [file, `${file}-wal`, `${file}-shm`]) {
    if (existsSync(name)) parts.push(await readFile(name, 'latin1'))
  }
  return parts.join('\n')
}

async function crashBeforePublication() {
  const scope = 'crash-before-publish'
  const dir = await scratchDir('crash')
  const receiptsFile = join(await scratchDir('crash-receipts'), 'completion.sqlite')
  const running = await startBoard({ dir, tokens: newTokens(['ada', 'grace', 'mallory']) })
  let store
  try {
    const client = connect(running)
    await privatePlan(client.call)
    const { taskId, lease } = await claimedTask(client)
    const meta = leaseMeta(lease, ADA)
    check(scope, 'the board grants a live claim to publish under', lease?.epoch === 1 && secondsFromNow(lease.until) >= 295, `epoch ${lease?.epoch}, ${secondsFromNow(lease?.until)} s`)

    store = openCompletionReceipts(receiptsFile)
    const record = store.prepare({ board: BOARD, actor: ADA, taskId, epoch: lease.epoch })
    check(scope, 'the verified-result fixture is committed to the receipt before any publication', record.state === 'prepared' && record.result_body === SYNTHETIC_RESULT_BODY && record.submission === SYNTHETIC_SUBMISSION, `${record.state} ${record.result_commitment.slice(0, 16)}`)
    check(scope, 'the committed result carries this operation\'s exact correlation marker', record.published_text === publishedTextFor(SYNTHETIC_RESULT_BODY, record.operation_id), record.published_text.slice(-32))
    check(scope, 'the operation identity is scoped by board, task, epoch and the result commitment', record.operation_id === operationIdentity({ board: BOARD, taskId, epoch: lease.epoch, resultCommitment: resultCommitment(SYNTHETIC_SUBMISSION, SYNTHETIC_RESULT_BODY) }), record.operation_id.slice(0, 16))
    const otherCommitment = resultCommitment(SYNTHETIC_SUBMISSION, `${SYNTHETIC_RESULT_BODY} (different run)`)
    const identities = new Set([
      record.operation_id,
      operationIdentity({ board: BOARD, taskId, epoch: lease.epoch + 1, resultCommitment: record.result_commitment }),
      operationIdentity({ board: `${BOARD}-other`, taskId, epoch: lease.epoch, resultCommitment: record.result_commitment }),
      operationIdentity({ board: BOARD, taskId, epoch: lease.epoch, resultCommitment: otherCommitment }),
    ])
    check(scope, 'a different board, epoch or commitment is a different operation, so nothing can be conflated', identities.size === 4, `${identities.size} distinct identities`)
    let duplicateEpoch = false
    try {
      store.prepare({ board: BOARD, actor: ADA, taskId, epoch: lease.epoch, body: `${SYNTHETIC_RESULT_BODY} (second)` })
    } catch {
      duplicateEpoch = true
    }
    check(scope, 'one claim epoch holds one completion operation: a second prepare with other bytes is refused', duplicateEpoch && store.list().length === 1, `${store.list().length} operation(s)`)
    const identityAfterCrash = record.operation_id

    // The crash: the receipt store and the publication client are gone, nothing was published.
    store.close()
    store = undefined
    check(scope, 'the crash happened before publication', client.counter.completes === 0, `${client.counter.completes} completion POST(s) before the crash`)

    store = openCompletionReceipts(receiptsFile)
    const survived = store.read(identityAfterCrash)
    check(scope, 'the receipt survives the crash and keeps one operation identity', survived?.state === 'prepared' && survived.published_text === record.published_text, survived?.state)
    const replay = store.prepare({ board: BOARD, actor: ADA, taskId, epoch: lease.epoch })
    check(scope, 'a replayed prepare is the same operation, not a second one', replay.operation_id === identityAfterCrash && store.list().length === 1, `${store.list().length} operation(s)`)

    const withoutLease = await reconcile(store, identityAfterCrash, { board: BOARD, readTask: () => client.readTask(taskId), readEvents: () => client.readEvents() })
    check(scope, 'a receipt holds no claim token, so recovery without a live claim writes nothing', withoutLease.state === 'unresolved' && withoutLease.reason === 'no-live-lease' && withoutLease.posted === 0 && client.counter.completes === 0, `${withoutLease.reason}, ${withoutLease.posted} write(s)`)
    check(scope, 'that case says a new claim cannot publish this operation, and never advises reclaiming it', /A new claim is a new epoch and cannot publish this operation/.test(withoutLease.note ?? '') && !/re-?claim/i.test(withoutLease.note ?? ''), withoutLease.note)
    const againWithout = await reconcile(store, identityAfterCrash, { board: BOARD, readTask: () => client.readTask(taskId), readEvents: () => client.readEvents() })
    check(scope, 'a second reconcile without a claim is still zero writes', againWithout.posted === 0 && client.counter.completes === 0, `${againWithout.state}, ${client.counter.completes} completion POST(s)`)

    const repaired = await reconcile(store, identityAfterCrash, { board: BOARD, readTask: () => client.readTask(taskId), readEvents: () => client.readEvents(), lease: meta, publish: client.publishAs('ada', lease) })
    check(scope, 'with a live claim the operation publishes exactly once', repaired.state === 'published' && repaired.posted === 1 && client.counter.completes === 1, `${repaired.state}, ${repaired.posted} write(s), ${client.counter.completes} completion POST(s)`)

    const boardTask = await client.readTask(taskId)
    const events = await client.readEvents()
    const completions = completedEvents(events, taskId)
    check(scope, 'the board is completed with this operation\'s exact bytes at this operation\'s epoch', boardTask?.state === 'completed' && boardTask?.result === record.published_text && boardTask?.epoch === lease.epoch, `${boardTask?.state} epoch ${boardTask?.epoch}`)
    check(scope, 'the board holds one completion event for it, and its own actor record names the publisher', completions.length === 1 && completions[0].payload.by.actor === ADA && completions[0].payload.result === record.published_text, `${completions.length} task.completed, by ${completions[0]?.payload?.by?.actor}`)

    const settled = await reconcile(store, identityAfterCrash, { board: BOARD, readTask: () => client.readTask(taskId), readEvents: () => client.readEvents(), lease: meta, publish: client.publishAs('ada', lease) })
    check(scope, 'reconciling a settled receipt sends nothing, so there is no duplicate completion', settled.state === 'published' && settled.reason === 'settled' && settled.posted === 0 && client.counter.completes === 1, `${settled.state}, ${client.counter.completes} completion POST(s)`)
    check(scope, 'the board still holds exactly one completion event after that reconcile', completedEvents(await client.readEvents(), taskId).length === 1, `${completedEvents(await client.readEvents(), taskId).length} task.completed`)

    const bytes = await receiptBytes(receiptsFile)
    const attempts = store.attempts(identityAfterCrash)
    check(scope, 'the receipt records the attempt history, not a retry loop', attempts.length >= 4 && attempts[0].kind === 'prepare' && attempts.at(-1).outcome === 'published', attempts.map((row) => `${row.kind}:${row.outcome}`).join(' '))
    check(scope, 'no claim token reaches the receipt file or its rows', !bytes.includes(lease.token) && !JSON.stringify(store.list()).includes(lease.token) && !JSON.stringify(attempts).includes(lease.token), `${attempts.length} attempt row(s) scanned`)
  } finally {
    store?.close()
    await running.close()
  }
}

async function outage() {
  const scope = 'outage'
  const dir = await scratchDir('outage')
  const receiptsFile = join(await scratchDir('outage-receipts'), 'completion.sqlite')
  const tokens = newTokens(['ada', 'grace', 'mallory'])
  let running = await startBoard({ dir, tokens })
  const store = openCompletionReceipts(receiptsFile)
  try {
    const first = connect(running)
    await privatePlan(first.call)
    const { taskId, lease } = await claimedTask(first)
    const meta = leaseMeta(lease, ADA)
    const record = store.prepare({ board: BOARD, actor: ADA, taskId, epoch: lease.epoch })
    const identity = record.operation_id
    const counter = first.counter

    await running.close()
    let unreachable = false
    try {
      await first.readTask(taskId)
    } catch {
      unreachable = true
    }
    check(scope, 'the board is unreachable while its backend is closed', unreachable)

    const during = await reconcile(store, identity, { board: BOARD, readTask: () => first.readTask(taskId), readEvents: () => first.readEvents(), lease: meta, publish: first.publishAs('ada', lease) })
    check(scope, 'an outage is unresolved with no write, so it cannot become a duplicate effect', during.state === 'unresolved' && during.reason === 'board-unreachable' && during.posted === 0 && counter.completes === 0, `${during.reason}, ${counter.completes} completion POST(s)`)
    const duringAgain = await reconcile(store, identity, { board: BOARD, readTask: () => first.readTask(taskId), readEvents: () => first.readEvents(), lease: meta, publish: first.publishAs('ada', lease) })
    check(scope, 'reconciling through the outage keeps retrying nothing', duringAgain.posted === 0 && counter.completes === 0, `${duringAgain.state}, ${counter.completes} completion POST(s)`)
    const heldDuringOutage = store.read(identity)
    check(scope, 'the outage neither settles nor discards the receipt: its commitment is unchanged', heldDuringOutage.state === 'unresolved' && heldDuringOutage.result_body === SYNTHETIC_RESULT_BODY && heldDuringOutage.published_text === record.published_text, `${heldDuringOutage.state}, commitment ${heldDuringOutage.result_commitment.slice(0, 16)}`)

    running = await startBoard({ dir, tokens })
    const recovered = connect(running, counter)
    const afterRestart = await reconcile(store, identity, { board: BOARD, readTask: () => recovered.readTask(taskId), readEvents: () => recovered.readEvents(), lease: meta, publish: recovered.publishAs('ada', lease) })
    const boardTask = await recovered.readTask(taskId)
    const completions = completedEvents(await recovered.readEvents(), taskId)
    check(scope, 'the operation identity is unchanged by the restart, because it never named a URL or a port', store.read(identity).operation_id === identity && store.list().length === 1, `${store.list().length} operation(s)`)
    check(scope, 'after the board is back the same receipt publishes once and is proved by the board', afterRestart.state === 'published' && afterRestart.posted === 1 && counter.completes === 1, `${afterRestart.state}, ${counter.completes} completion POST(s)`)
    check(scope, 'the board holds one completion at this operation\'s epoch with its actor recorded', boardTask?.state === 'completed' && boardTask?.result === record.published_text && completions.length === 1 && completions[0].payload.by.actor === ADA, `${completions.length} task.completed, epoch ${boardTask?.epoch}`)
    const noMore = await reconcile(store, identity, { board: BOARD, readTask: () => recovered.readTask(taskId), readEvents: () => recovered.readEvents(), lease: meta, publish: recovered.publishAs('ada', lease) })
    check(scope, 'the recovery itself is not repeated on the next reconcile', noMore.posted === 0 && counter.completes === 1, `${noMore.state}, ${counter.completes} completion POST(s)`)
  } finally {
    store.close()
    await running.close()
  }
}

async function lostAcknowledgement() {
  const scope = 'lost-ack'
  const dir = await scratchDir('lost-ack')
  const receiptsFile = join(await scratchDir('lost-ack-receipts'), 'completion.sqlite')
  const running = await startBoard({ dir, tokens: newTokens(['ada', 'grace', 'mallory']) })
  let store
  try {
    const client = connect(running)
    await privatePlan(client.call)
    const { taskId, lease } = await claimedTask(client)
    const meta = leaseMeta(lease, ADA)
    store = openCompletionReceipts(receiptsFile)
    const record = store.prepare({ board: BOARD, actor: ADA, taskId, epoch: lease.epoch })
    const identity = record.operation_id

    const lost = await reconcile(store, identity, { board: BOARD, readTask: () => client.readTask(taskId), readEvents: () => client.readEvents(), lease: meta, publish: client.publishAs('ada', lease, { fault: 'lose-ack' }) })
    check(scope, 'a lost acknowledgement is recorded as an unknown outcome, not as success', lost.state === 'unresolved' && lost.reason === 'publication-outcome-unknown' && lost.posted === 1 && client.counter.completes === 1, `${lost.reason}, ${client.counter.completes} completion POST(s)`)
    check(scope, 'the receipt does not claim publication it never saw acknowledged', store.read(identity).state === 'unresolved', store.read(identity).state)
    const committed = await client.readTask(taskId)
    check(scope, 'the board did commit that write, which is exactly why a blind retry would duplicate it', committed?.state === 'completed' && committed?.result === record.published_text, `${committed?.state}`)

    // Cold client restart: a new receipt handle and a new Board client, the same file and the same counter.
    store.close()
    store = openCompletionReceipts(receiptsFile)
    const restarted = connect(running, client.counter)
    const recovered = await reconcile(store, identity, { board: BOARD, readTask: () => restarted.readTask(taskId), readEvents: () => restarted.readEvents(), lease: meta, publish: restarted.publishAs('ada', lease) })
    check(scope, 'after a cold restart the lost acknowledgement is repaired by proof, with no second write', recovered.state === 'published' && recovered.posted === 0 && restarted.counter.completes === 1, `${recovered.state}, ${recovered.posted} write(s), ${restarted.counter.completes} completion POST(s)`)
    const completions = completedEvents(await restarted.readEvents(), taskId)
    check(scope, 'repair leaves exactly one completion and one result', completions.length === 1 && completions[0].payload.result === record.published_text && completions[0].payload.by.actor === ADA, `${completions.length} task.completed, by ${completions[0]?.payload?.by?.actor}`)

    const afterwards = await reconcile(store, identity, { board: BOARD, readTask: () => restarted.readTask(taskId), readEvents: () => restarted.readEvents(), lease: meta, publish: restarted.publishAs('ada', lease) })
    check(scope, 'nothing is repaired twice: a settled receipt writes nothing', afterwards.posted === 0 && restarted.counter.completes === 1, `${afterwards.state}, ${restarted.counter.completes} completion POST(s)`)
    check(scope, 'the total number of writes this case ever sent is one', restarted.counter.completes === 1, `${restarted.counter.completes} completion POST(s), ${restarted.counter.posts} POST(s) total`)

    const bytes = await receiptBytes(receiptsFile)
    check(scope, 'the lost-acknowledgement history holds no claim token', !bytes.includes(lease.token) && !JSON.stringify(store.attempts(identity)).includes(lease.token), `${store.attempts(identity).length} attempt row(s)`)
  } finally {
    store?.close()
    await running.close()
  }
}

async function foreignClaim() {
  const scope = 'foreign-claim'
  const dir = await scratchDir('foreign')
  const receiptsFile = join(await scratchDir('foreign-receipts'), 'completion.sqlite')
  const running = await startBoard({ dir, tokens: newTokens(['ada', 'grace', 'mallory']) })
  let store
  try {
    const client = connect(running)
    await privatePlan(client.call)

    // Case 1: another claimant settles the task with a different result.
    const one = await claimedTask(client)
    store = openCompletionReceipts(receiptsFile)
    const recordOne = store.prepare({ board: BOARD, actor: ADA, taskId: one.taskId, epoch: one.lease.epoch })
    store.close()
    store = openCompletionReceipts(receiptsFile)
    const second = await handOver(client, one.taskId, one.lease)
    check(scope, 'a new epoch is granted to the second person', second?.epoch === 2, JSON.stringify(second && { epoch: second.epoch }))

    const staleLease = await reconcile(store, recordOne.operation_id, { board: BOARD, readTask: () => client.readTask(one.taskId), readEvents: () => client.readEvents(), lease: leaseMeta(one.lease, ADA), publish: client.publishAs('ada', one.lease) })
    check(scope, 'a stale lease never publishes against a newer epoch: the helper writes nothing', staleLease.state === 'unresolved' && staleLease.reason === 'task-epoch-mismatch' && staleLease.posted === 0 && client.counter.completes === 0, `${staleLease.reason}, ${client.counter.completes} completion POST(s)`)
    const direct = await client.call('ada', 'POST', `/tasks/${one.taskId}/complete`, { epoch: one.lease.epoch, token: one.lease.token, result: recordOne.published_text })
    const heldByGrace = await client.readTask(one.taskId)
    check(scope, 'the board\'s own fence refuses that write and the newer claim is untouched', direct.status === 409 && direct.json?.error?.code === 'claim_lost' && heldByGrace?.state === 'claimed' && heldByGrace?.epoch === 2, `${direct.status} ${direct.json?.error?.code} ${heldByGrace?.state} epoch ${heldByGrace?.epoch}`)

    const other = await client.call('grace', 'POST', `/tasks/${one.taskId}/complete`, { epoch: second.epoch, token: second.token, result: 'grace: 11/12 pilot checks pass' })
    const afterOther = await reconcile(store, recordOne.operation_id, { board: BOARD, readTask: () => client.readTask(one.taskId), readEvents: () => client.readEvents(), lease: leaseMeta(one.lease, ADA), publish: client.publishAs('ada', one.lease) })
    const boardOne = await client.readTask(one.taskId)
    const completionsOne = completedEvents(await client.readEvents(), one.taskId)
    check(scope, 'a foreign completion is recorded as superseded, never as published', other.status === 200 && afterOther.state === 'superseded' && afterOther.reason === 'superseded-foreign-epoch' && afterOther.posted === 0, `${afterOther.reason}, ${afterOther.posted} write(s)`)
    check(scope, 'this operation\'s bytes are absent from the board and it stays the other person\'s result', boardOne?.result === 'grace: 11/12 pilot checks pass' && boardOne?.epoch === 2 && completionsOne.length === 1 && !completionsOne.some((event) => event.payload.result === recordOne.published_text), `${completionsOne.length} task.completed, epoch ${boardOne?.epoch}`)
    check(scope, 'the superseded receipt explains why it will never publish', /identical text is not authorship/.test(afterOther.note ?? ''), afterOther.note)

    // Case 2: another claimant settles it with *this operation's exact bytes*. Text equality is not authorship.
    const two = await claimedTask(client)
    const recordTwo = store.prepare({ board: BOARD, actor: ADA, taskId: two.taskId, epoch: two.lease.epoch })
    const graceTwo = await handOver(client, two.taskId, two.lease)
    const copy = await client.call('grace', 'POST', `/tasks/${two.taskId}/complete`, { epoch: graceTwo.epoch, token: graceTwo.token, result: recordTwo.published_text })
    const afterCopy = await reconcile(store, recordTwo.operation_id, { board: BOARD, readTask: () => client.readTask(two.taskId), readEvents: () => client.readEvents(), lease: leaseMeta(two.lease, ADA), publish: client.publishAs('ada', two.lease) })
    const boardTwo = await client.readTask(two.taskId)
    const completionsTwo = completedEvents(await client.readEvents(), two.taskId)
    check(scope, 'a copied identical result at a new epoch is not this operation\'s publication', copy.status === 200 && afterCopy.state === 'superseded' && afterCopy.posted === 0, `${afterCopy.state}, ${afterCopy.posted} write(s)`)
    check(scope, 'the board holds those exact bytes, and its own event names the foreign actor', boardTwo?.result === recordTwo.published_text && completionsTwo.length === 1 && completionsTwo[0].payload.by.actor === GRACE && completionsTwo[0].payload.epoch === graceTwo.epoch, `by ${completionsTwo[0]?.payload?.by?.actor}, epoch ${completionsTwo[0]?.payload?.epoch}`)
    check(scope, 'identical text is not authorship: the receipt stays out of the published state', store.read(recordTwo.operation_id).state === 'superseded' && /identical text is not authorship/.test(afterCopy.note ?? ''), afterCopy.note)

    // Case 3: this pod's own write landed, but the records a reader can see do not attribute it.
    const three = await claimedTask(client)
    const recordThree = store.prepare({ board: BOARD, actor: ADA, taskId: three.taskId, epoch: three.lease.epoch })
    const lostHere = await reconcile(store, recordThree.operation_id, { board: BOARD, readTask: () => client.readTask(three.taskId), readEvents: () => client.readEvents(), lease: leaseMeta(three.lease, ADA), publish: client.publishAs('ada', three.lease, { fault: 'lose-ack' }) })
    const unproven = await reconcile(store, recordThree.operation_id, { board: BOARD, readTask: () => client.readTask(three.taskId), readEvents: () => [], lease: leaseMeta(three.lease, ADA), publish: client.publishAs('ada', three.lease) })
    const boardThree = await client.readTask(three.taskId)
    check(scope, 'our own committed bytes without a readable completion event are reported as unproven authorship', lostHere.state === 'unresolved' && unproven.state === 'published-unattributed' && unproven.reason === 'attribution-unavailable' && unproven.posted === 0, `${unproven.reason}, ${unproven.posted} write(s)`)
    check(scope, 'the uncertainty is stated rather than resolved by the visible text', /uncertainty/.test(unproven.note ?? '') && boardThree?.result === recordThree.published_text, unproven.note)
    check(scope, 'nothing is republished on the strength of a matching string', store.read(recordThree.operation_id).state === 'published-unattributed' && completedEvents(await client.readEvents(), three.taskId).length === 1, `${completedEvents(await client.readEvents(), three.taskId).length} task.completed`)
  } finally {
    store?.close()
    await running.close()
  }
}

/**
 * The guard cases the pilot's own lease semantics expose: a real newer claim, a real older claim, malformed
 * leases, an untrusted thrown message, an interrupted publication and a re-entrant reconcile. Each must end
 * with zero stale completion POSTs.
 */
async function guards() {
  const scope = 'guards'
  const dir = await scratchDir('guards')
  const receiptsFile = join(await scratchDir('guards-receipts'), 'completion.sqlite')
  const running = await startBoard({ dir, tokens: newTokens(['ada', 'grace', 'mallory']) })
  let store
  try {
    const client = connect(running)
    await privatePlan(client.call)
    store = openCompletionReceipts(receiptsFile)

    // A real newer lease (epoch 2, held by grace) against an older receipt (epoch 1, ada's).
    const one = await claimedTask(client, 'guards: newer lease')
    const recordOne = store.prepare({ board: BOARD, actor: ADA, taskId: one.taskId, epoch: one.lease.epoch })
    const graceOne = await handOver(client, one.taskId, one.lease)
    const beforeNewer = client.counter.completes
    const newer = await reconcile(store, recordOne.operation_id, { board: BOARD, readTask: () => client.readTask(one.taskId), readEvents: () => client.readEvents(), lease: leaseMeta(graceOne, GRACE), publish: client.publishAs('grace', graceOne) })
    check(scope, 'a real newer lease against an old receipt publishes nothing', newer.state === 'unresolved' && newer.reason === 'lease-epoch-mismatch' && newer.posted === 0 && client.counter.completes === beforeNewer, `${newer.reason}, ${client.counter.completes - beforeNewer} completion POST(s)`)
    check(scope, 'the task is still the second person\'s live claim, unsettled', (await client.readTask(one.taskId))?.state === 'claimed' && completedEvents(await client.readEvents(), one.taskId).length === 0, (await client.readTask(one.taskId))?.state)

    // A real older lease (epoch 1, ada's) against a newer receipt (epoch 2, grace's).
    const two = await claimedTask(client, 'guards: older lease')
    const graceTwo = await handOver(client, two.taskId, two.lease)
    const recordTwo = store.prepare({ board: BOARD, actor: GRACE, taskId: two.taskId, epoch: graceTwo.epoch })
    const older = await reconcile(store, recordTwo.operation_id, { board: BOARD, readTask: () => client.readTask(two.taskId), readEvents: () => client.readEvents(), lease: leaseMeta(two.lease, ADA), publish: client.publishAs('ada', two.lease) })
    check(scope, 'a real older lease against a newer receipt publishes nothing', older.state === 'unresolved' && older.reason === 'lease-epoch-mismatch' && older.posted === 0, `${older.reason}, ${older.posted} write(s)`)
    const wrongActor = await reconcile(store, recordTwo.operation_id, { board: BOARD, readTask: () => client.readTask(two.taskId), readEvents: () => client.readEvents(), lease: leaseMeta(graceTwo, ADA), publish: client.publishAs('ada', graceTwo) })
    check(scope, 'the right epoch under another actor is refused before any write', wrongActor.state === 'unresolved' && wrongActor.reason === 'lease-actor-mismatch' && wrongActor.posted === 0, `${wrongActor.reason}, ${wrongActor.posted} write(s)`)

    // Malformed leases: none may reach a publication, and none may appear in the receipt.
    const three = await claimedTask(client, 'guards: malformed lease')
    const recordThree = store.prepare({ board: BOARD, actor: ADA, taskId: three.taskId, epoch: three.lease.epoch })
    const malformed = [
      ['an unparseable expiry', { epoch: three.lease.epoch, actor: ADA, until: 'not-a-date' }, 'lease-expiry-invalid'],
      ['a missing expiry', { epoch: three.lease.epoch, actor: ADA }, 'lease-expiry-invalid'],
      ['a numeric expiry', { epoch: three.lease.epoch, actor: ADA, until: 1767225600000 }, 'lease-expiry-invalid'],
      ['an expired lease', { epoch: three.lease.epoch, actor: ADA, until: '1970-01-01T00:00:00.000Z' }, 'lease-expired'],
      ['a fractional epoch', { epoch: 1.5, actor: ADA, until: three.lease.until }, 'lease-epoch-invalid'],
      ['a string epoch', { epoch: '1', actor: ADA, until: three.lease.until }, 'lease-epoch-invalid'],
      ['a zero epoch', { epoch: 0, actor: ADA, until: three.lease.until }, 'lease-epoch-invalid'],
      ['a missing actor', { epoch: three.lease.epoch, until: three.lease.until }, 'lease-actor-missing'],
      ['no lease at all', null, 'no-live-lease'],
    ]
    const beforeMalformed = client.counter.completes
    const reasons = []
    for (const [label, candidate, expected] of malformed) {
      const answer = await reconcile(store, recordThree.operation_id, { board: BOARD, readTask: () => client.readTask(three.taskId), readEvents: () => client.readEvents(), lease: candidate, publish: client.publishAs('ada', three.lease) })
      reasons.push(`${label}: ${answer.reason}${answer.reason === expected ? '' : ` (expected ${expected})`}${answer.posted === 0 ? '' : ` +${answer.posted} write`}`)
      check(scope, `${label} publishes nothing`, answer.state === 'unresolved' && answer.reason === expected && answer.posted === 0, `${answer.reason}, ${answer.posted} write(s)`)
    }
    check(scope, 'malformed leases never reach a publication', client.counter.completes === beforeMalformed, `${client.counter.completes - beforeMalformed} completion POST(s) across ${malformed.length} cases`)
    check(scope, 'no malformed lease value is stored in the receipt', !(await receiptBytes(receiptsFile)).includes('not-a-date') && !JSON.stringify(store.attempts(recordThree.operation_id)).includes('not-a-date'), reasons.join('; '))

    // Identity binds: another board, another task's read, or no board at all settles nothing.
    const wrongBoard = await reconcile(store, recordThree.operation_id, { board: `${BOARD}-other`, readTask: () => client.readTask(three.taskId), readEvents: () => client.readEvents(), lease: leaseMeta(three.lease, ADA), publish: client.publishAs('ada', three.lease) })
    const noBoard = await reconcile(store, recordThree.operation_id, { readTask: () => client.readTask(three.taskId), readEvents: () => client.readEvents(), lease: leaseMeta(three.lease, ADA), publish: client.publishAs('ada', three.lease) })
    const otherTask = await claimedTask(client, 'guards: another task')
    const wrongTask = await reconcile(store, recordThree.operation_id, { board: BOARD, readTask: () => client.readTask(otherTask.taskId), readEvents: () => client.readEvents(), lease: leaseMeta(three.lease, ADA), publish: client.publishAs('ada', three.lease) })
    check(scope, 'a foreign board identity settles nothing', wrongBoard.reason === 'board-identity-mismatch' && wrongBoard.posted === 0, wrongBoard.reason)
    check(scope, 'no board identity at all settles nothing', noBoard.reason === 'board-identity-missing' && noBoard.posted === 0, noBoard.reason)
    check(scope, 'a read of another task cannot settle this operation', wrongTask.reason === 'task-identity-mismatch' && wrongTask.posted === 0, wrongTask.reason)
    check(scope, 'none of those identity refusals reached the board as a write', completedEvents(await client.readEvents(), three.taskId).length === 0 && completedEvents(await client.readEvents(), otherTask.taskId).length === 0, `${completedEvents(await client.readEvents(), three.taskId).length}/${completedEvents(await client.readEvents(), otherTask.taskId).length} task.completed`)

    // An untrusted thrown message, an untrusted Board error code and an untrusted reader failure: none may
    // be stored, returned or logged.
    const four = await claimedTask(client, 'guards: untrusted message')
    const recordFour = store.prepare({ board: BOARD, actor: ADA, taskId: four.taskId, epoch: four.lease.epoch })
    const thrown = await reconcile(store, recordFour.operation_id, { board: BOARD, readTask: () => client.readTask(four.taskId), readEvents: () => client.readEvents(), lease: leaseMeta(four.lease, ADA), publish: client.publishAs('ada', four.lease, { fault: 'throw-marker' }) })
    const refused = await reconcile(store, recordFour.operation_id, { board: BOARD, readTask: () => client.readTask(four.taskId), readEvents: () => client.readEvents(), lease: leaseMeta(four.lease, ADA), publish: async () => ({ status: 409, json: { error: { code: 'test-token-marker', message: 'test-token-marker' } } }) })
    const unreadable = await reconcile(store, recordFour.operation_id, { board: BOARD, readTask: async () => { throw new Error('test-token-marker') }, readEvents: () => client.readEvents(), lease: leaseMeta(four.lease, ADA), publish: client.publishAs('ada', four.lease) })
    let reasonGuard = false
    try {
      store.record(recordFour.operation_id, 'unresolved', { reason: 'test-token-marker', note: 'test-token-marker' })
    } catch {
      reasonGuard = true
    }
    const untrustedBytes = await receiptBytes(receiptsFile)
    const untrustedRows = JSON.stringify([store.list(), store.attempts(recordFour.operation_id)])
    check(scope, 'a thrown message becomes a closed reason, not a stored string', thrown.state === 'unresolved' && thrown.reason === 'publication-outcome-unknown' && thrown.posted === 1, `${thrown.reason}, ${thrown.posted} write(s)`)
    check(scope, 'a Board refusal is recorded by our own code only', refused.reason === 'board-refused', refused.reason)
    check(scope, 'an unreadable board is a closed reason, not the reader\'s message', unreadable.reason === 'board-unreachable', unreadable.reason)
    check(scope, 'no untrusted message, error code or lease field reaches the receipt or the returned notes', !untrustedBytes.includes('test-token-marker') && !untrustedRows.includes('test-token-marker') && ![thrown, refused, unreadable].some((answer) => String(answer.note).includes('test-token-marker')), `${untrustedRows.length} bytes of rows scanned`)
    check(scope, 'a reason code outside the vocabulary is refused by the store itself', reasonGuard && !JSON.stringify(store.attempts(recordFour.operation_id)).includes('test-token-marker'), String(reasonGuard))
    check(scope, 'no completion reached the board in the untrusted-message cases', completedEvents(await client.readEvents(), four.taskId).length === 0, `${completedEvents(await client.readEvents(), four.taskId).length} task.completed`)

    // An interrupted publication: the durable attempt marker survives, the write's outcome does not.
    const five = await claimedTask(client, 'guards: interrupted publication')
    const recordFive = store.prepare({ board: BOARD, actor: ADA, taskId: five.taskId, epoch: five.lease.epoch })
    // The crash is a cold restart: the durable attempt marker survives, the in-memory owner of it does not.
    store.claimPublication(recordFive.operation_id)
    store.close()
    store = openCompletionReceipts(receiptsFile)
    const beforeInterrupted = client.counter.completes
    check(scope, 'the interrupted attempt is durable while its owner is gone', store.read(recordFive.operation_id).state === 'publishing' && store.inFlight(recordFive.operation_id) === false, store.read(recordFive.operation_id).state)
    const repairedByRead = await reconcile(store, recordFive.operation_id, { board: BOARD, readTask: () => client.readTask(five.taskId), readEvents: () => client.readEvents(), lease: leaseMeta(five.lease, ADA), publish: client.publishAs('ada', five.lease) })
    check(scope, 'a receipt left mid-publication is repaired by a read only, never by writing in the same call', repairedByRead.state === 'unresolved' && repairedByRead.reason === 'interrupted-publication' && repairedByRead.posted === 0 && client.counter.completes === beforeInterrupted, `${repairedByRead.reason}, ${client.counter.completes - beforeInterrupted} completion POST(s)`)
    const afterRead = await reconcile(store, recordFive.operation_id, { board: BOARD, readTask: () => client.readTask(five.taskId), readEvents: () => client.readEvents(), lease: leaseMeta(five.lease, ADA), publish: client.publishAs('ada', five.lease) })
    check(scope, 'only a later reconcile, after that read, publishes once', afterRead.state === 'published' && afterRead.posted === 1 && client.counter.completes === beforeInterrupted + 1, `${afterRead.state}, ${client.counter.completes - beforeInterrupted} completion POST(s)`)

    // Re-entrant settlement: a second reconcile while the first holds the durable attempt marker.
    const six = await claimedTask(client, 'guards: re-entrant reconcile')
    const recordSix = store.prepare({ board: BOARD, actor: ADA, taskId: six.taskId, epoch: six.lease.epoch })
    let release
    const gate = new Promise((resolve) => { release = resolve })
    const beforeReentrant = client.counter.completes
    const slow = reconcile(store, recordSix.operation_id, { board: BOARD, readTask: () => client.readTask(six.taskId), readEvents: () => client.readEvents(), lease: leaseMeta(six.lease, ADA), publish: async (record) => { await gate; return client.publishAs('ada', six.lease)(record) } })
    while (store.read(recordSix.operation_id).state !== 'publishing') await new Promise((resolve) => setTimeout(resolve, 1))
    const readsBefore = client.counter.reads
    const reentrant = await reconcile(store, recordSix.operation_id, { board: BOARD, readTask: () => client.readTask(six.taskId), readEvents: () => client.readEvents(), lease: leaseMeta(six.lease, ADA), publish: client.publishAs('ada', six.lease) })
    const readsDuringReentrant = client.counter.reads - readsBefore
    release()
    const settledOnce = await slow
    check(scope, 'a re-entrant reconcile finds the attempt reserved and sends and reads nothing', reentrant.reason === 'publish-in-flight' && reentrant.posted === 0 && readsDuringReentrant === 0, `${reentrant.reason}, ${reentrant.posted} write(s), ${readsDuringReentrant} read(s)`)
    check(scope, 'the two overlapping reconciles produce exactly one write and one completion', settledOnce.state === 'published' && settledOnce.posted === 1 && client.counter.completes === beforeReentrant + 1 && completedEvents(await client.readEvents(), six.taskId).length === 1, `${settledOnce.state}, ${client.counter.completes - beforeReentrant} completion POST(s), ${completedEvents(await client.readEvents(), six.taskId).length} task.completed`)

    // Monotonicity: a settled receipt never regresses, and the store refuses the transition.
    let regressed = false
    try {
      store.record(recordSix.operation_id, 'prepared', { reason: 'settled' })
    } catch {
      regressed = true
    }
    const afterSettled = await reconcile(store, recordSix.operation_id, { board: BOARD, readTask: () => client.readTask(six.taskId), readEvents: () => client.readEvents(), lease: leaseMeta(six.lease, ADA), publish: client.publishAs('ada', six.lease) })
    check(scope, 'a published receipt cannot regress to an earlier state', regressed && store.read(recordSix.operation_id).state === 'published', `${store.read(recordSix.operation_id).state}`)
    check(scope, 'a settled receipt is not re-read or re-written on the next reconcile', afterSettled.reason === 'settled' && afterSettled.posted === 0 && client.counter.completes === beforeReentrant + 1, `${afterSettled.reason}, ${client.counter.completes - beforeReentrant} completion POST(s)`)
  } finally {
    store?.close()
    await running.close()
  }
}

try {
  await scenario('crash-before-publish', crashBeforePublication)
  await scenario('outage', outage)
  await scenario('lost-ack', lostAcknowledgement)
  await scenario('foreign-claim', foreignClaim)
  await scenario('guards', guards)
} finally {
  if (!keep) await Promise.all(scratch.map((dir) => rm(dir, { recursive: true, force: true })))
}

const failed = results.filter((result) => !result.ok)
const summary = { name: 'board-lost-completion-ack', passed: results.length - failed.length, failed: failed.length, completionPosts: completes, posts, results }
if (asJson) {
  console.log(JSON.stringify(summary, null, 2))
} else {
  for (const result of results) console.log(`${result.ok ? 'PASS' : 'FAIL'}  ${result.scope.padEnd(20)} ${result.name}${result.detail ? `\n      ${result.detail}` : ''}`)
  console.log(`\n${summary.passed} passed, ${summary.failed} failed; ${completes} completion POST(s), ${posts} POST(s) in total${keep ? ' (temporary directories kept)' : ''}`)
}
if (failed.length > 0) process.exitCode = 1
