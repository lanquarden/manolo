// Opt-in wire check against the pinned Board. No credentials or task content in output.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { boardTransport } from '../../src/board-transport.mjs'
import { newTokens, principalOf, startBoard } from './server.mjs'

const dir = await mkdtemp(join(tmpdir(), 'manolo-transport-'))
const tokens = newTokens()
const channel = 'private/plan'
const principal = principalOf('ada').id
const profile = 'impl'
const actor = `${principal}+${profile}`
let running
try {
  running = await startBoard({ dir, tokens })
  const { url } = running
  async function post(path, body) {
    const response = await fetch(url + path, {
      method: 'POST', redirect: 'error', headers: { authorization: `Bearer ${tokens.ada}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    assert.ok(response.ok)
    return response.json()
  }
  await post('/channels', { path: channel })
  const { task: { id } } = await post('/tasks', { channel, text: 'transport fixture', for: actor })
  await post('/messages', { re: id, text: 'not the task' })
  const token = randomBytes(32).toString('base64url')
  const config = { input: 'transport fixture', url, channel, principal, profile, token: tokens.ada, id }
  const transport = boardTransport(config)
  const root = await transport.read()
  assert.equal(root.task.state, 'ready')
  assert.equal(root.text, 'transport fixture')
  assert.ok(!('replies' in root))
  await assert.rejects(boardTransport({ ...config, token: tokens.grace }).claim(), { statusCode: 403 })
  const first = await transport.claim(token)
  assert.deepEqual(await transport.claim(token), first, 'same token recovers the first claim')
  const held = await transport.read()
  assert.deepEqual(held.task.claim, { actor, until: new Date(first.until).toISOString() })
  assert.equal(held.task.epoch, first.epoch)
  const renewed = await transport.renew(first)
  assert.ok(renewed.epoch === first.epoch && renewed.until >= first.until)
  assert.equal(await transport.released(renewed), false)
  await transport.release(renewed)
  assert.equal(await transport.released(renewed), true)
  assert.equal(await transport.released({ epoch: renewed.epoch + 1 }), false)
  await assert.rejects(transport.claim(token), { statusCode: 409 })
  await assert.rejects(transport.complete(renewed, 'stale'), { statusCode: 409 })
  const { task: second } = await post('/tasks', { channel, text: config.input, for: actor })
  const writer = boardTransport({ ...config, id: second.id })
  const next = await writer.claim(randomBytes(32).toString('base64url'))
  const result = 'verified fixture'
  assert.equal(await writer.confirmed(next, result), false)
  await writer.complete(next, result)
  assert.equal(await writer.confirmed(next, result), true)
  assert.equal(await writer.confirmed(next, result + '!'), false)
  assert.equal(await transport.confirmed(first, result), false)
  const { task } = await writer.read()
  assert.equal(task.state, 'completed')
  assert.equal(task.result, result)
  assert.equal(task.claim, null)
  console.log('Board transport: read, denial, claim, renew, release, epoch fencing, complete and confirmation passed')
} finally {
  await running?.close()
  await rm(dir, { recursive: true, force: true })
}
