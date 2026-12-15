// Opt-in acceptance pilot: Basic owner -> real relay -> pinned loopback Board. No live credentials.
import test from 'node:test'
import { workspaceChromium } from '../../fixtures/workspace-chromium.mjs'
import { basic, builtDir, launchWorker, startRelay as workspaceRelay, until } from '../../fixtures/workspace-freshness.mjs'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { channel } from 'node:diagnostics_channel'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import { RELAY_ENV } from '../../fixtures/admission.mjs'
import { newTokens, startBoard } from './server.mjs'

const plan = 'private/plan'
const sibling = 'private/other'
const tasks = '/api/shared/team/tasks'
const blueprints = ['impl', 'review']
const marker = 'private-text-never-return'
const tokens = newTokens()
const passwords = newTokens()
const workerTokens = newTokens()
const root = await mkdtemp(join(tmpdir(), 'manolo-inspection-'))
let board, relay, exited, web, workerCalls = 0
const worker = createServer((req, res) => {
  workerCalls++
  res.writeHead(500).end(marker)
})

async function upstream(path, body, name = 'ada') {
  const response = await fetch(board.url + path, {
    method: body ? 'POST' : 'GET',
    headers: { authorization: `Bearer ${tokens[name]}`, 'content-type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
  })
  assert.ok(response.ok, `Board fixture ${path}: ${response.status}`)
  return response.json()
}

async function setup(path) {
  const grant = (principal, rights) => upstream('/grants', {
    principals: [principal], can: { [`${path}/`]: rights },
  })
  await grant({ kind: 'user', userId: 'ada' }, 'all')
  const { grant: grace } = await grant({ kind: 'user', userId: 'grace' }, ['read', 'post'])
  await grant({ kind: 'everyone' }, [])
  await upstream('/channels', { path })
  return grace.id
}

async function file(path, blueprint) {
  const { task } = await upstream('/tasks', {
    channel: path, text: marker, labels: { 'manolo.blueprint': blueprint },
  })
  assert.equal(task.task.owner, 'pilot:user:ada')
  return task.id
}

async function startRelay() {
  worker.listen(0, '127.0.0.1')
  await once(worker, 'listening')
  const config = join(root, 'relay.json')
  const agents = {}, owners = {}, credentials = {}
  for (const name of Object.keys(passwords)) {
    const passwordEnv = 'PASSWORD_' + name.toUpperCase()
    const tokenEnv = 'WORKER_' + name.toUpperCase()
    agents[name] = { url: `http://127.0.0.1:${worker.address().port}`, tokenEnv }
    owners[name] = { agent: name, passwordEnv }
    credentials[passwordEnv] = passwords[name]
    credentials[tokenEnv] = workerTokens[name]
  }
  await writeFile(config, JSON.stringify({
    agents, owners, routes: [], inbox: [],
    sharedBoards: { team: {
      url: board.url, channel: plan, blueprints, actors: { 'pilot:user:ada': 'ada' },
      readers: {
        grace: { principal: 'pilot:user:grace', tokenEnv: 'GRACE_BOARD_TOKEN' },
        mallory: { principal: 'pilot:user:mallory', tokenEnv: 'MALLORY_BOARD_TOKEN' },
      },
    } },
  }))
  relay = spawn(process.execPath, [fileURLToPath(new URL('../../src/relay.mjs', import.meta.url))], {
    cwd: root, stdio: ['ignore', 'pipe', 'pipe'], env: {
      ...RELAY_ENV, MANOLO_RELAY_CONFIG: config, MANOLO_DATA_DIR: join(root, 'data'), MANOLO_DEMO: '1',
      PORT: '0', MANOLO_INTERNAL_PORT: '0', ...credentials,
      GRACE_BOARD_TOKEN: tokens.grace, MALLORY_BOARD_TOKEN: tokens.mallory,
    },
  })
  exited = once(relay, 'close')
  let log = ''
  relay.stdout.on('data', chunk => { log += chunk })
  relay.stderr.on('data', chunk => { log += chunk })
  for (let i = 0; i < 200; i++) {
    const port = /web listening on .*:(\d+)/.exec(log)?.[1]
    if (port) return `http://127.0.0.1:${port}`
    if (relay.exitCode !== null) break
    await sleep(50)
  }
  throw new Error(`Relay did not start (exit ${relay.exitCode})`)
}

// Observe the actual HTTP requests without intercepting or replacing Board authentication or routing.
const requests = channel('http.server.request.start')
let reader, reads = 0, violations = 0
function observe({ request }) {
  if (request.socket.localPort !== Number(new URL(board.url).port) || !reader) return
  reads++
  if (request.method !== 'GET' || request.headers.authorization !== `Bearer ${tokens[reader]}`
      || request.headers['x-board-can'] !== `${plan}=read` || request.headers['x-board-profile']) violations++
}

async function check(name, path, status, method = 'GET', extra = {}) {
  const headers = { ...extra }
  if (name) headers.authorization = `Basic ${Buffer.from(`${name}:${passwords[name]}`).toString('base64')}`
  reader = name ?? 'anonymous'
  try {
    const response = await fetch(web + path, { method, headers, redirect: 'manual', signal: AbortSignal.timeout(8000) })
    const body = await response.text()
    const wire = JSON.stringify([...response.headers]) + body
    for (const secret of [marker, 'pilot:user:', board.url, plan, sibling, ...Object.values(workerTokens), ...Object.values(tokens), ...Object.values(passwords)]) {
      assert.ok(!wire.includes(secret), `private data leaked: ${path}`)
    }
    assert.equal(response.status, status, `${name} ${method} ${path}: ${response.status} expected ${status}`)
    assert.equal(workerCalls, 0, 'unexpected worker request')
    assert.equal(violations, 0, 'Board call was not a narrowed GET as the signed-in reader')
    if (status === 200) return JSON.parse(body)
  } finally {
    reader = undefined
  }
}

try {
  board = await startBoard({ dir: root, tokens })
  const grant = await setup(plan)
  await setup(sibling)
  const other = await file(sibling, 'impl')
  // Grace can see both on Board itself. A sibling denial at the relay must therefore be real narrowing.
  const direct = await upstream(`/tasks?channel=${sibling}&state=all`, undefined, 'grace')
  assert.ok(direct.tasks.some(row => row.message.id === other))
  const id = await file(plan, 'impl')
  const { claim } = await upstream(`/tasks/${id}/claim`, { lease: 300 })
  const detail = `${tasks}/${id}`
  const claimed = { id, state: 'claimed', epoch: 1, blueprint: 'impl', lead: 'ada', assigned: null, outcome: null, needsCount: 0 }
  const completed = { ...claimed, state: 'completed', lead: null, outcome: 'passed' }
  const page = cards => ({ board: 'team', blueprints, tasks: cards, next: null })
  web = await startRelay()
  requests.subscribe(observe)
  await check(null, tasks, 401)
  assert.ok(!Object.hasOwn(await check('ada', '/api/session', 200), 'sharedBoards'))
  assert.deepEqual((await check('grace', '/api/session', 200)).sharedBoards, ['team'])
  assert.deepEqual((await check('mallory', '/api/session', 200)).sharedBoards, ['team'])
  assert.equal(reads, 0, 'session discovery must stay local')
  await check('ada', tasks, 403)
  await check('grace', `${tasks}/999999`, 404)
  assert.deepEqual(await check('grace', detail, 200), { board: 'team', task: claimed })
  const thread = detail + '/thread'
  assert.deepEqual((await check('grace', thread, 200)).replies, [])
  const { message } = await upstream('/messages', { re: id, text: marker }, 'grace')
  const { message: response } = await upstream('/messages', { re: id, text: marker })
  assert.deepEqual(await check('grace', thread, 200), { board: 'team', task: claimed, replies: [
    { actor: null, at: Date.parse(message.createdAt) }, { actor: 'ada', at: Date.parse(response.createdAt) },
  ] })
  await check('mallory', thread, 403)
  await check('grace', tasks + '/' + other + '/thread', 404)
  assert.ok(reads > 0)
  await check('grace', `${tasks}/${other}`, 404)
  await check('mallory', tasks, 403)
  await check('mallory', detail, 403, 'GET', { 'x-board-can': `${plan}/=all`, 'x-board-profile': 'ada', 'x-manolo-owner': 'grace' })
  await check('grace', `${tasks}?owner=ada`, 400)
  await check('grace', `${tasks}?after=01`, 400)
  await check('grace', `${detail}?blueprint=impl`, 400)
  await check('grace', `${detail}/claim`, 405, 'POST', { 'x-manolo-request': '1' })
  await check('grace', tasks, 405, 'POST', { 'x-manolo-request': '1' })

  await upstream(`/tasks/${id}/complete`, { epoch: claim.epoch, token: claim.token, result: 'passed' })
  assert.deepEqual(await check('grace', detail, 200), { board: 'team', task: completed })
  const expected = [completed]
  for (let i = 0; i < 25; i++) {
    const review = await file(plan, 'review')
    expected.push({ id: review, state: 'ready', epoch: 0, blueprint: 'review', lead: null, assigned: null, outcome: null, needsCount: 0 })
  }
  assert.deepEqual(await check('grace', `${tasks}?blueprint=impl`, 200), page([completed]))
  assert.deepEqual(await check('grace', `${tasks}?state=completed&blueprint=impl`, 200), page([completed]))
  assert.deepEqual(await check('grace', `${tasks}?state=ready`, 200), page(expected.slice(1)))
  const first = await check('grace', tasks, 200)
  assert.deepEqual(first, { ...page(expected.slice(0, 25)), next: expected[24].id })
  assert.deepEqual(await check('grace', `${tasks}?after=${first.next}`, 200), page(expected.slice(25)))
  assert.deepEqual(await check('grace', detail, 200), { board: 'team', task: completed })
  const held = await file(plan, 'review')
  const { claim: heldClaim } = await upstream(`/tasks/${held}/claim`, { lease: 300 })
  await upstream(`/tasks/${held}/block`, {
    epoch: heldClaim.epoch, token: heldClaim.token, kind: 'awaiting-decision', reason: marker,
  })
  const { task: waiting } = await upstream('/tasks', {
    channel: plan, text: marker, needs: [held], labels: { 'manolo.blueprint': 'review' },
  })
  const review = { blueprint: 'review', lead: null, assigned: null, outcome: null }
  assert.deepEqual(await check('grace', `${tasks}?state=blocked`, 200),
    page([{ ...review, id: held, epoch: 1, state: 'blocked', hold: 'awaiting-decision', needsCount: 0 }]))
  assert.deepEqual(await check('grace', `${tasks}/${waiting.id}`, 200),
    { board: 'team', task: { ...review, id: waiting.id, epoch: 0, state: 'waiting', needsCount: 1 } })
  const revoke = async () => assert.equal((await upstream(`/grants/${grant}/revoke`, {})).revoked, true)
  if (!builtDir) await revoke()
  else await test('Chromium reads a contributor outcome and loses it after real revocation', async t => {
    // The shell needs its own personal worker. Keep the API pilot's worker trap separate.
    const local = launchWorker(t, join(root, 'personal'))
    const { base } = await workspaceRelay(t, {
      workerUrl: await local.url(), env: { GRACE_BOARD_TOKEN: tokens.grace },
      sharedBoards: { team: {
        url: board.url, channel: plan, blueprints, actors: {},
        readers: { owner: { principal: 'pilot:user:grace', tokenEnv: 'GRACE_BOARD_TOKEN' } },
      } },
    })
    const { command, run, requests: traffic } = await workspaceChromium(t)
    await command('Network.setExtraHTTPHeaders', { headers: basic })
    reader = 'grace'
    await command('Page.navigate', { url: base + '/?section=shared&board=team&blueprint=impl' })
    const panel = 'document.querySelector("#shared-panel:not([hidden])")'
    await until(() => run(`${panel}?.querySelector('li a')?.innerText === 'Board task #${id}'`), 'real Board list', 8000)
    assert.equal(await run(`${panel}.querySelectorAll('li').length`), 1)
    await run(`${panel}.querySelector('li a').click()`)
    await until(() => run(`${panel}?.querySelector('article')?.innerText.includes('passed')`), 'real result', 8000)
    await run(`${panel}.querySelector('article a[href*="sharedThread"]').click()`)
    await until(() => run(`${panel}?.querySelectorAll('ol li').length === 2`), 'redacted thread', 8000)
    const html = await run('document.documentElement.outerHTML')
    for (const secret of [marker, board.url, tokens.grace, 'pilot:user:']) assert.ok(!html.includes(secret))
    reader = undefined
    await revoke()
    reader = 'grace'
    await run(`[...${panel}.querySelectorAll('button')].find(b => b.innerText === 'Refresh').click()`)
    await until(() => run(`${panel}?.innerText.includes('do not have access')`), 'grant revoked', 8000)
    assert.equal(await run(`${panel}.innerText.includes('passed')`), false)
    assert.equal(violations, 0)
    assert.ok(!traffic.some(r => r.url.startsWith(board.url)))
    assert.deepEqual(traffic.filter(r => r.url.startsWith(base + tasks)).map(r => r.method + ' ' + r.url.slice(base.length)),
      [`GET ${tasks}?blueprint=impl`, `GET ${detail}`, `GET ${thread}`, `GET ${thread}`])
    reader = undefined
  })
  await check('grace', thread, 403)
  await check('grace', detail, 403)
  await check('grace', tasks, 403)
  await board.close()
  await check('grace', tasks, 503)
  await check('grace', detail, 503)
  console.log(`PASS inspection: ${reads} narrowed Board reads, no mutations or worker calls; revocation and outage fail closed`)
} finally {
  requests.unsubscribe(observe)
  relay?.kill('SIGKILL')
  await exited
  worker.closeAllConnections()
  worker.close()
  await board?.close()
  await rm(root, { recursive: true, force: true })
}
