// The #101 pilot, against the pinned upstream Board over its real HTTP API and an isolated
// temporary local SQLite backend. It proves only read/coordination facts: membership and grants,
// a contributor reply that changes no lead, a claim's renewal, loss and survival of a backend
// reopen in this same process, and that private work - the pod's own Task ledger on its own file -
// does not wait on the Board. It does not dispatch work: a Board task's result here is synthetic
// pilot content, not a verified Manolo execution.
//
//   node pilot.mjs [--json] [--keep]
//
// Every temporary directory is removed at the end unless --keep, and no credential prints.
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openPrivateWork } from './private-work.mjs'
import { newTokens, startBoard } from './server.mjs'

const args = new Set(process.argv.slice(2))
const keep = args.has('--keep')
const asJson = args.has('--json')
const channel = 'private/plan'
const results = []
const scratch = []

function check(scope, name, ok, detail) {
  results.push({ scope, name, ok: Boolean(ok), ...(detail === undefined ? {} : { detail: String(detail).slice(0, 600) }) })
}

/** Runs one scenario; a throw is a failed check, not a crash, so the rest still runs. */
async function scenario(name, body) {
  try {
    await body()
  } catch (error) {
    check(name, 'scenario ran to the end', false, error.stack ?? error)
  }
}

async function scratchDir(name) {
  const dir = await mkdtemp(join(tmpdir(), `manolo-board-pilot-${name}-`))
  scratch.push(dir)
  return dir
}

/** A caller for each principal's token, plus one that carries nothing and one that carries junk. */
function callers(running) {
  const call = async (who, method, path, body, headers = {}) => {
    const token = running.tokens[who]
    const response = await fetch(`${running.url}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const text = await response.text()
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      parsed = { text }
    }
    return { status: response.status, json: parsed }
  }
  call.anonymous = async (path) => {
    const response = await fetch(`${running.url}${path}`)
    return { status: response.status, json: await response.json() }
  }
  call.stranger = async (path) => {
    const response = await fetch(`${running.url}${path}`, { headers: { authorization: 'Bearer not-a-pilot-token' } })
    return { status: response.status, json: await response.json() }
  }
  return call
}

const seconds = (from, to) => Math.round((Date.parse(to) - Date.parse(from)) / 1000)

/** Creates the private channel the way the board's own docs allow when a host makes its grants. */
async function privatePlan(call) {
  const ada = await call('ada', 'POST', '/grants', { principals: [{ kind: 'user', userId: 'ada' }], can: { [`${channel}/`]: 'all' } })
  const grace = await call('ada', 'POST', '/grants', { principals: [{ kind: 'user', userId: 'grace' }], can: { [`${channel}/`]: ['read', 'post', 'label'] } })
  const deny = await call('ada', 'POST', '/grants', { principals: [{ kind: 'everyone' }], can: { [`${channel}/`]: [] } })
  const created = await call('ada', 'POST', '/channels', { path: channel })
  check('access', 'operator grants ada manage, grace read/post/label, and closes the channel to everyone', ada.status === 200 && grace.status === 200 && deny.status === 200 && created.status === 201, `grants ${ada.status}/${grace.status}/${deny.status}, channel ${created.status}`)
  return { adaGrant: ada.json.grant?.id, graceGrant: grace.json.grant?.id }
}

async function accessScenario() {
  const dir = await scratchDir('access')
  const running = await startBoard({ dir, tokens: newTokens(['ada', 'grace', 'mallory']) })
  try {
    const call = callers(running)

    // Blocked upstream conveniences, recorded as evidence rather than worked around.
    const privateRoute = await call('ada', 'POST', '/channels', { path: 'private/two', private: true })
    check('blocked', 'POST /channels has no `private` key (upstream refuses it)', privateRoute.status === 400 && privateRoute.json.error?.code === 'invalid_request', `${privateRoute.status} ${privateRoute.json.error?.code}`)
    try {
      await running.team.createChannel('private/three', { private: true })
      check('blocked', 'the board handle can create a private channel', false, 'it did')
    } catch (error) {
      check('blocked', "the board's own handle cannot create a private channel (no own principal)", error.code === 'no_own_principal', error.code)
    }

    const { graceGrant } = await privatePlan(call)

    check('access', 'a non-member reads an empty page, never content', (await call('mallory', 'GET', `/messages?channel=${channel}`)).json.messages?.length === 0)
    const adaPost = await call('ada', 'POST', '/messages', { channel, text: 'plan: rotate the key' })
    check('access', 'a member posts', adaPost.status === 201 && adaPost.json.message?.by?.principal === 'pilot:user:ada', adaPost.status)
    const messageId = adaPost.json.message?.id
    check('access', 'a non-member is refused a write', (await call('mallory', 'POST', '/messages', { channel, text: 'let me in' })).status === 403)
    check('access', 'a non-member reads nothing by ID', (await call('mallory', 'GET', `/messages/${messageId}`)).status === 404)
    const graceRead = await call('grace', 'GET', `/messages?channel=${channel}`)
    check('access', 'the second principal reads the member channel', graceRead.json.messages?.length === 1 && graceRead.json.messages[0].id === messageId)
    check('access', 'the second principal writes as herself', (await call('grace', 'POST', '/messages', { channel, text: 'ack' })).json.message?.by?.actor === 'pilot:user:grace')

    const narrowed = await call('ada', 'GET', `/messages?channel=${channel}`, undefined, { 'x-board-can': `${channel}/=read` })
    const narrowedWrite = await call('ada', 'POST', '/messages', { channel, text: 'narrowed write' }, { 'x-board-can': `${channel}/=read` })
    check('narrowing', 'x-board-can narrows a member to read, and refuses the write', narrowed.status === 200 && narrowedWrite.status === 403, `read ${narrowed.status}, post ${narrowedWrite.status}`)
    const widened = await call('mallory', 'GET', `/messages?channel=${channel}`, undefined, { 'x-board-can': `${channel}/=all` })
    const widenedWrite = await call('mallory', 'POST', '/messages', { channel, text: 'widened' }, { 'x-board-can': `${channel}/=all` })
    check('narrowing', 'x-board-can never widens a non-member', widened.json.messages?.length === 0 && widenedWrite.status === 403, `read ${widened.status} with ${widened.json.messages?.length ?? '?'} messages, post ${widenedWrite.status}`)

    const revoked = await call('ada', 'POST', `/grants/${graceGrant}/revoke`, {})
    const afterRead = await call('grace', 'GET', `/messages?channel=${channel}`)
    const afterWrite = await call('grace', 'POST', '/messages', { channel, text: 'after revoke' })
    check('revocation', 'a revoked member keeps no read and no write from the next request', revoked.json.revoked === true && afterRead.json.messages?.length === 0 && afterWrite.status === 403, `revoked ${revoked.status}, read ${afterRead.json.messages?.length ?? '?'}, write ${afterWrite.status}`)

    check('admission', 'no token is 401', (await call.anonymous('/me')).status === 401)
    check('admission', 'an unknown token is 401', (await call.stranger('/me')).status === 401)
    check('admission', 'the refused token is told nothing about the board', (await call.stranger('/me')).json.error?.code === 'unauthorized')
  } finally {
    await running.close()
  }
}

async function taskScenario() {
  const dir = await scratchDir('tasks')
  const tokens = newTokens(['ada', 'grace', 'mallory'])
  let running = await startBoard({ dir, tokens })
  try {
    let call = callers(running)
    await privatePlan(call)
    const task = (await call('ada', 'POST', '/tasks', { channel, text: 'fix the flaky test' })).json.task
    check('tasks', 'ada files an obligation as a Board task', task?.labels?.['board.task'] === 'ready' && task?.task?.owner === 'pilot:user:ada', `${task?.labels?.['board.task']} ${task?.task?.owner}`)

    const reply = await call('grace', 'POST', '/messages', { re: task.id, text: 'I can reproduce it' })
    check('lead', 'a contributor replies in the task thread', reply.status === 201 && reply.json.message?.by?.principal === 'pilot:user:grace', reply.status)
    const before = (await call('ada', 'GET', `/messages/${task.id}`)).json.message.task
    check('lead', 'that reply leaves the state, epoch and claim unchanged', before.state === 'ready' && before.epoch === 0 && before.claim === null, JSON.stringify({ state: before.state, epoch: before.epoch, claim: before.claim }))

    const claimed = (await call('ada', 'POST', `/tasks/${task.id}/claim`, { lease: 300 })).json
    const lead = claimed.claim
    check('lead', 'ada claims leadership with a 300 s lease', lead?.epoch === 1 && seconds(new Date().toISOString(), lead.until) >= 295, JSON.stringify(lead))
    check('lead', 'grace cannot take a held lead', (await call('grace', 'POST', `/tasks/${task.id}/claim`, { lease: 300 })).json.error?.code === 'task_claimed')

    const renewed = await call('ada', 'POST', `/tasks/${task.id}/renew`, { epoch: lead.epoch, token: lead.token, lease: 600 })
    check('renewal', 'renewal extends this claim from now', renewed.status === 200 && seconds(lead.until, renewed.json.until) >= 290, `${lead.until} -> ${renewed.json.until}`)
    check('renewal', 'a write with the wrong claim token is fenced', (await call('ada', 'POST', `/tasks/${task.id}/renew`, { epoch: lead.epoch, token: 'wrong', lease: 600 })).json.error?.code === 'claim_lost')

    check('authority', 'a Board label under board. cannot be set by a message', (await call('ada', 'POST', '/messages', { channel, text: 'done?', labels: { 'board.task': 'completed' } })).json.error?.code === 'reserved_label')
    const forged = await call('grace', 'POST', '/messages', { re: task.id, text: 'as ada' }, { 'x-board-profile': 'ada' })
    check('authority', 'a forged profile is a profile of its own principal, never another person', forged.json.message?.by?.principal === 'pilot:user:grace' && forged.json.message?.by?.actor === 'pilot:user:grace+ada', JSON.stringify(forged.json.message?.by))

    const assigned = await call('ada', 'POST', `/tasks/${task.id}/assign`, { for: 'pilot:user:ada+reviewer' })
    check('authority', 'assignment names an actor of the owner', assigned.status === 200)
    check('authority', 'a contributor cannot claim another person’s assigned task', (await call('grace', 'POST', `/tasks/${task.id}/claim`, { lease: 300 })).json.error?.code === 'task_assigned')
    check('authority', 'a contributor cannot change ownership', (await call('grace', 'POST', `/tasks/${task.id}/assign`, { for: 'pilot:user:ada+reviewer' })).json.error?.code === 'task_not_owned')
    const foreign = await call('ada', 'POST', `/tasks/${task.id}/assign`, { for: 'pilot:user:grace' })
    check('authority', 'a task cannot be assigned to another principal', foreign.status === 400 && foreign.json.error?.code === 'invalid_request', `${foreign.status} ${foreign.json.error?.message}`)

    check('lead', 'the owner releases the lead', (await call('ada', 'POST', `/tasks/${task.id}/release`, { epoch: lead.epoch, token: lead.token })).status === 200)
    check('lead', 'the owner returns it to the pool', (await call('ada', 'POST', `/tasks/${task.id}/assign`, { for: null })).status === 200)
    const handover = (await call('grace', 'POST', `/tasks/${task.id}/claim`, { lease: 300 })).json.claim
    check('lead', 'the second person takes the released lead, as a new epoch', handover?.epoch === 2, JSON.stringify(handover))
    check('lead', 'the previous claim cannot settle newer work', (await call('ada', 'POST', `/tasks/${task.id}/complete`, { epoch: lead.epoch, token: lead.token, result: 'stale' })).json.error?.code === 'claim_lost')
    await call('grace', 'POST', '/messages', { re: task.id, text: 'log: 3 of 12 tests pass' })
    const held = (await call('ada', 'GET', `/messages/${task.id}`)).json.message.task
    check('lead', 'a contributor reply under a new lead changes no state', held.state === 'claimed' && held.epoch === 2 && held.claim?.actor === 'pilot:user:grace', JSON.stringify({ state: held.state, epoch: held.epoch, claim: held.claim }))

    await running.close()
    running = await startBoard({ dir, tokens })
    call = callers(running)
    const survived = (await call('ada', 'GET', `/messages/${task.id}`)).json.message.task
    check('restart', 'the task, epoch, claimant and lease survive reopening the backend in this process', survived.state === 'claimed' && survived.epoch === 2 && survived.claim?.actor === 'pilot:user:grace' && survived.claim?.until === handover.until, JSON.stringify(survived.claim))
    const done = await call('grace', 'POST', `/tasks/${task.id}/complete`, { epoch: handover.epoch, token: handover.token, result: 'shipped: 12/12 tests pass' })
    check('restart', 'the same claim settles the result after the backend reopened in this process', done.status === 200 && done.json.task?.task?.state === 'completed', `${done.status} ${done.json.task?.task?.state}`)
    const replay = await call('grace', 'POST', `/tasks/${task.id}/complete`, { epoch: handover.epoch, token: handover.token, result: 'again' })
    const final = (await call('ada', 'GET', `/messages/${task.id}`)).json.message.task
    check('restart', 'a replayed completion is refused and keeps the first result', replay.json.error?.code === 'claim_lost' && final.result === 'shipped: 12/12 tests pass', `${replay.json.error?.code} ${final.result}`)
    const events = (await call('ada', 'GET', `/events?channel=${channel}&after=0`)).json.events ?? []
    check('restart', 'the board holds exactly one completion event (an event count, not a claim about duplicate execution)', events.filter((event) => event.type === 'task.completed').length === 1, `${events.filter((event) => event.type === 'task.completed').length} task.completed of ${events.length} events`)
  } finally {
    await running.close()
  }
}

async function expiryScenario() {
  const dir = await scratchDir('expiry')
  const running = await startBoard({ dir, tokens: newTokens(['ada', 'grace', 'mallory']) })
  try {
    const call = callers(running)
    await privatePlan(call)
    const task = (await call('ada', 'POST', '/tasks', { channel, text: 'lease expiry' })).json.task
    const first = (await call('grace', 'POST', `/tasks/${task.id}/claim`, { lease: 30 })).json.claim
    check('expiry', 'the local board grants the 30 s lease asked for', seconds(new Date().toISOString(), first.until) <= 35, first.until)
    const wait = Math.max(0, Date.parse(first.until) - Date.now()) + 1500
    await new Promise((resolve) => setTimeout(resolve, wait))
    const second = (await call('ada', 'POST', `/tasks/${task.id}/claim`, { lease: 30 })).json.claim
    check('expiry', 'once the lease is over another person claims it', second?.epoch === 2, JSON.stringify(second))
    const late = await call('grace', 'POST', `/tasks/${task.id}/complete`, { epoch: first.epoch, token: first.token, result: 'too late' })
    check('expiry', 'the expired claim cannot settle it', late.json.error?.code === 'claim_lost')
    const events = (await call('ada', 'GET', `/events?channel=${channel}&after=0`)).json.events ?? []
    check('expiry', 'the board recorded the expiry as its own event', events.filter((event) => event.type === 'task.expired').length >= 1, `${events.filter((event) => event.type === 'task.expired').length} task.expired`)
  } finally {
    await running.close()
  }
}

async function outageScenario() {
  const dir = await scratchDir('outage')
  const privateFile = join(await scratchDir('private'), 'private.sqlite')
  const tokens = newTokens(['ada', 'grace', 'mallory'])
  const t0 = Date.now()
  // The pod's own ledger, on its own file: never the Board's SQLite database, and not opened by it.
  let work = openPrivateWork(privateFile)
  let running = await startBoard({ dir, tokens })
  try {
    let call = callers(running)
    await privatePlan(call)
    // A Board task the pilot files and completes itself. Its result is synthetic pilot content: nothing
    // was executed, and no Manolo verification happened behind it.
    const task = (await call('ada', 'POST', '/tasks', { channel, text: 'publish the result' })).json.task
    const lead = (await call('ada', 'POST', `/tasks/${task.id}/claim`, { lease: 300 })).json.claim
    await call('ada', 'POST', `/tasks/${task.id}/complete`, { epoch: lead.epoch, token: lead.token, result: 'synthetic: 12/12 pilot checks pass' })

    const filing = { title: 'private: publish the result', input: 'Publish it locally', key: 'private-create-1', now: t0 }
    const filed = work.file(filing)
    const replayed = work.file(filing)
    check('private work', 'a replayed file returns the private Task it already filed, not a second one', replayed.id === filed.id && work.list(t0).length === 1, `${work.list(t0).length} private Task(s), ${filed.id} = ${replayed.id}`)
    const privateTask = work.claim(t0)
    check('private work', 'the private Task is claimed with one execution identity', privateTask?.id === filed.id && typeof privateTask.execution_id === 'string', `${privateTask?.id} ${privateTask?.execution_id}`)
    check('private work', 'the private Task admits the one submission that writes it', work.admit({ taskId: filed.id, executionId: privateTask.execution_id, now: t0 }) === true)
    for (const step of [1, 2, 3]) work.progress({ taskId: filed.id, executionId: privateTask.execution_id, note: `private step ${step}`, key: `private-progress-${step}`, now: t0 + step })
    check('private work', 'private steps are recorded while coordination is up', work.read(filed.id, t0 + 3).progress.length === 3, `${work.read(filed.id, t0 + 3).progress.length} notes`)

    await running.close()
    let unreachable = false
    try {
      await fetch(`${running.url}/me`, { headers: { authorization: `Bearer ${tokens.ada}` } })
    } catch {
      unreachable = true
    }
    check('outage', 'the shared Board is unreachable after its backend closed in this process', unreachable)
    for (const step of [4, 5, 6]) work.progress({ taskId: filed.id, executionId: privateTask.execution_id, note: `private step ${step}`, key: `private-progress-${step}`, now: t0 + step })
    check('outage', 'private work does not stall while the Board is down', work.read(filed.id, t0 + 6).progress.length === 6, `${work.read(filed.id, t0 + 6).progress.length} notes`)

    running = await startBoard({ dir, tokens })
    call = callers(running)
    const after = await call('ada', 'GET', `/messages/${task.id}`)
    const events = (await call('ada', 'GET', `/events?channel=${channel}&after=0`)).json.events ?? []
    check('outage', 'after recovery the Board still holds the one task the pilot filed, with its synthetic result', after.json.message?.task?.state === 'completed' && after.json.message?.task?.result === 'synthetic: 12/12 pilot checks pass', `${after.json?.message?.task?.state} ${after.json?.message?.task?.result}`)
    check('outage', 'the Board holds exactly one completion event (an event count, not a claim about duplicate execution)', events.filter((event) => event.type === 'task.completed').length === 1, `${events.filter((event) => event.type === 'task.completed').length} task.completed of ${events.length} events`)

    // Reopening the private ledger from disk is the persistence proof: a new handle, the same Task,
    // the same execution, every note, and no second Task for the replayed create.
    work.close()
    work = openPrivateWork(privateFile)
    const reopened = work.read(filed.id, t0 + 7)
    check('persistence', 'the private Task, its execution and all six notes survive reopening the ledger', reopened?.status === 'running' && reopened.executionId === privateTask.execution_id && reopened.progress.length === 6, JSON.stringify({ status: reopened?.status, executionId: reopened?.executionId, notes: reopened?.progress.length }))
    const replayedAfterReopen = work.file({ ...filing, now: t0 + 7 })
    check('persistence', 'a replayed file after reopening is the same Task and the ledger still holds one', replayedAfterReopen.id === filed.id && work.list(t0 + 7).length === 1, `${work.list(t0 + 7).length} private Task(s)`)
    const continued = work.progress({ taskId: filed.id, executionId: privateTask.execution_id, note: 'private step 7', key: 'private-progress-7', now: t0 + 7 })
    check('persistence', 'the reopened ledger still names that execution as the writer', continued?.ok === true && work.read(filed.id, t0 + 7).progress.length === 7, `${JSON.stringify(continued)} ${work.read(filed.id, t0 + 7).progress.length} notes`)

    await running.close()
    await rm(dir, { recursive: true, force: true })
    check('rollback', 'dropping the coordination store leaves the private ledger intact', work.read(filed.id, t0 + 7).progress.length === 7, `${work.read(filed.id, t0 + 7).progress.length} notes`)
    const source = await readFile(new URL('./private-work.mjs', import.meta.url), 'utf8')
    check('rollback', 'the private ledger imports no Board code, so nothing dispatches from it', !source.includes('@vercel/board'))
  } finally {
    work.close()
    await running.close()
  }
}

try {
  await scenario('access', accessScenario)
  await scenario('tasks', taskScenario)
  await scenario('expiry', expiryScenario)
  await scenario('outage', outageScenario)
} finally {
  if (!keep) await Promise.all(scratch.map((dir) => rm(dir, { recursive: true, force: true })))
}

const failed = results.filter((result) => !result.ok)
if (asJson) {
  console.log(JSON.stringify({ passed: results.length - failed.length, failed: failed.length, results }, null, 2))
} else {
  for (const result of results) console.log(`${result.ok ? 'PASS' : 'FAIL'}  ${result.scope.padEnd(12)} ${result.name}${result.detail ? `\n      ${result.detail}` : ''}`)
  console.log(`\n${results.length - failed.length} passed, ${failed.length} failed${keep ? ' (temporary directories kept)' : ''}`)
}
if (failed.length > 0) process.exitCode = 1
