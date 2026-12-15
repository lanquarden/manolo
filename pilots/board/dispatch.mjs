// Opt-in: node pilots/board/dispatch.mjs. Only the model is a fixture. No live credentials or services.
import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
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
const input = 'fixture:finish'
const pin = { blueprint: 'impl', profile: 'standard', model: 'fixture-deep' }
const instance = randomBytes(32).toString('hex')
const { privateKey, publicKey } = generateKeyPairSync('ed25519')
const tokens = newTokens(['ada', 'grace'])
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
const board = await startBoard({ dir, tokens })
cleanup.defer(() => board.close())

async function fileRoot() {
  async function post(path, body) {
    const response = await fetch(board.url + path, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { authorization: `Bearer ${tokens.ada}`, 'content-type': 'application/json' },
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
  const { task: root } = await post('/tasks', { channel, text: input, for: assigned })
  assert.equal(root.task.owner, principal)
  assert.equal(root.task.for, assigned)
  assert.equal(root.task.state, 'ready')
  assert.equal(root.task.epoch, 0)
  assert.match(root.id, /^[1-9]\d*$/)
  return root.id
}

const id = await fileRoot()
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
    MANOLO_BOARD_DISPATCH: JSON.stringify({
      owner: 'ada', agent, instance, board: 'team', url: board.url, channel, id, principal,
      profile: 'impl', actor, blueprint: pin.blueprint, model: pin.model, input,
    }),
    MANOLO_BOARD_DISPATCH_TOKEN: tokens.ada,
    MANOLO_BOARD_DISPATCH_KEY: privateKey.export({ format: 'pem', type: 'pkcs8' }),
  },
})
const worker = start()
const workerUrl = await worker.url()
const other = launchWorker(fixture, join(dir, 'other'), {
  agent: 'grace', owners: ['grace'], token: workers.grace, env: { PATH: process.env.PATH },
})
const { base } = await startRelay(fixture, {
  agents: { primary: workerUrl, grace: await other.url() }, tokens: workers,
  owners: {
    ada: { agent, passwordEnv: 'ADA_PASSWORD' },
    grace: { agent: 'grace', passwordEnv: 'GRACE_PASSWORD' },
  },
  passwords: { ADA_PASSWORD: passwords.ada, GRACE_PASSWORD: passwords.grace }, workAgents: [agent, 'grace'],
  env: { ADA_BOARD_TOKEN: tokens.ada, GRACE_BOARD_TOKEN: tokens.grace },
  sharedBoards: { team: {
    url: board.url, channel, blueprints: [pin.blueprint], actors: { [assigned]: actor },
    readers: {
      ada: { principal, tokenEnv: 'ADA_BOARD_TOKEN' },
      grace: { principal: 'pilot:user:grace', tokenEnv: 'GRACE_BOARD_TOKEN' },
    },
    verification: { instance, publishers: [{
      agent, actor, publicKey: publicKey.export({ format: 'jwk' }).x, pins: [pin],
    }] },
  } },
})

const secrets = [dir, instructions, input, clientId, 'pilot:user:', board.url, channel, instance,
  'PRIVATE KEY', 'manolo.outcome.', ...Object.values(tokens), ...Object.values(workers), ...Object.values(passwords)]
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
  finish_accepted_at, blueprint_revision, blueprint_snapshot FROM task_ledger`).all()
const inspect = () => request('grace', `/api/shared/team/tasks/${id}`)
const ready = { id, state: 'ready', epoch: 0, blueprint: null, lead: null, assigned: actor, outcome: null, needsCount: 0 }
async function noWork() {
  assert.equal(tasks().length, 0, 'no local Task before approval')
  assert.equal(db.prepare('SELECT count(*) AS n FROM board_dispatch').get().n, 0, 'no dispatch receipt before approval')
  assert.deepEqual(await inspect(), { board: 'team', task: ready }, 'no Board claim before approval')
}

await request('ada', '/api/turns', { id: clientId, text: 'fixture:hello' })
const completed = await until(async () => {
  const result = await request('ada', turn)
  return result.status !== 'pending' && result
}, 'private browser turn')
assert.equal(completed.status, 'done')
await noWork()
await request('grace', dispatch, undefined, 403)
const review = await request('ada', dispatch)
assert.equal(review.state, 'ready')
assert.equal(review.taskId, null)
assert.equal(review.id, id)
assert.equal(review.input, input)
assert.match(review.digest, /^[a-f0-9]{64}$/)
await noWork()
const approve = (digest, expected) => request('ada', dispatch, { decision: 'approve', digest }, expected)
await approve('0'.repeat(64), 409)
await noWork()

const approved = await approve(review.digest)
assert.equal(approved.digest, review.digest)
assert.equal(approved.state, 'running')
assert.match(approved.taskId, /^[a-f0-9]{32}$/)
secrets.push(review.digest, approved.taskId)
await request('grace', '/api/tasks/' + approved.taskId, undefined, 404)
const local = await until(() => {
  const rows = tasks()
  assert.equal(rows.length, 1)
  const [row] = rows
  assert.equal(row.id, approved.taskId)
  if (['queued', 'running'].includes(row.status)) return false
  assert.equal(row.status, 'done')
  return row
}, 'scheduler executes the approved Task')
assert.deepEqual([local.owner, local.agent, local.input], ['ada', agent, input])
assert.ok(local.execution_id && local.admitted_submission_id && local.finish_accepted_at)
assert.equal(local.outcome, 'selected:fixture-deep:medium')
assert.equal(local.blueprint_revision, review.revision)
assert.equal(JSON.parse(local.blueprint_snapshot).catalogRevision, review.catalogRevision)
// Short numeric Pi submission IDs can occur inside public hashes; check the closed card shape instead.
secrets.push(local.execution_id, local.outcome)

// Compare the entire public card, including the verified pin against the actual private
// execution. A plain Board result of "passed" must not satisfy this assertion.
const card = await until(async () => {
  const result = await inspect()
  return result.task.state === 'completed' && result
}, 'worker publishes a signed completion')
assert.deepEqual(card, { board: 'team', task: {
  ...ready, state: 'completed', epoch: 1,
  verified: { agent, actor, ...pin, outcome: 'passed', revision: review.revision, catalogRevision: review.catalogRevision },
} })
// Restart even if the worker has not recorded the completion event yet. Reopening
// a finished Task must never run another submission or re-post its outcome.
const stopped = once(worker.child, 'exit')
worker.child.kill('SIGKILL')
await stopped
const restarted = start(Number(new URL(workerUrl).port))
assert.equal(await restarted.url(), workerUrl)
await until(async () => (await request('ada', dispatch)).state === 'published', 'matching completion event')
const retry = await approve(review.digest)
assert.equal(retry.digest, approved.digest)
assert.equal(retry.taskId, approved.taskId)
assert.deepEqual(tasks(), [local], 'retry must not create another Task or execution')
assert.deepEqual(await inspect(), card)
const sharedPath = '/api/shared/team/tasks'
assert.deepEqual(await request('ada', sharedPath + '/' + id), { ...card, ownerTaskId: approved.taskId })
assert.ok(!JSON.stringify(await request('ada', sharedPath)).includes(approved.taskId))
if (builtDir) {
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
console.log('PASS dispatch: two workers, owner approval, one scheduled Task, verified contributor outcome, crash and idempotent retry')
