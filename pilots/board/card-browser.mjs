// #98 rendered card and filter evidence, in the isolated pilot only.
//
//   node card-browser.mjs [--json] [--keep]
//
// Drives a real Chromium over the loopback-only card viewer (`card-viewer.mjs`), which reads the
// pinned upstream Board with one principal's token on every page load. The assertions read the
// rendered DOM: the filter result, the task card, the thread, the requested-versus-resolved rows,
// and the refusal pages. No API JSON is used as the evidence for a rendered claim.
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { workspaceChromium } from '../../fixtures/workspace-chromium.mjs'
import { newTokens, startBoard } from './server.mjs'
import {
  BLUEPRINT_LABEL,
  assignmentBlockText,
  assignmentDefinition,
  blueprintLabel,
  resolveFixturePin,
  SCHEMA_NAME,
  SCHEMA_VERSION,
} from './assignment-metadata.mjs'
import { startCardViewer } from './card-viewer.mjs'

const args = new Set(process.argv.slice(2))
const keep = args.has('--keep')
const asJson = args.has('--json')
const CHANNEL = 'private/plan'
const results = []
const scratch = []
const visited = []

function check(scope, name, ok, detail) {
  results.push({ scope, name, ok: Boolean(ok), ...(detail === undefined ? {} : { detail: String(detail).slice(0, 700) }) })
}

async function scenario(name, body) {
  try {
    await body()
  } catch (error) {
    check(name, 'scenario ran to the end', false, error.stack ?? error)
  }
}

async function scratchDir(name) {
  const dir = await mkdtemp(join(tmpdir(), `manolo-board-card-${name}-`))
  scratch.push(dir)
  return dir
}

function callers(running) {
  const call = async (who, method, path, body, headers = {}) => {
    const response = await fetch(`${running.url}${path}`, {
      method,
      headers: { authorization: `Bearer ${running.tokens[who]}`, 'content-type': 'application/json', ...headers },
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
  return call
}

const MARKERS = Object.freeze({
  prompt: 'PRIVATE-PROMPT-MARKER',
  tools: 'PRIVATE-TOOL-MARKER',
  repository: 'PRIVATE-REPOSITORY-MARKER',
  workspace: '/home/ada/.ssh/id_ed25519',
  credential: 'PRIVATE-CREDENTIAL-MARKER',
})

const IDENTITIES = Object.freeze({
  agents: Object.freeze(['pilot:user:ada', 'pilot:user:grace']),
  actors: Object.freeze(['pilot:user:ada+impl', 'pilot:user:ada+review', 'pilot:user:grace+impl']),
})

function catalog({ model = 'manolo-default', thinkingLevel = 'medium' } = {}) {
  return {
    blueprints: {
      impl: {
        description: 'Implement a change with the repository tools',
        instructions: 'Implement the change. PRIVATE-PROMPT-MARKER',
        tools: ['read', 'write', 'edit', 'bash', 'finish', 'PRIVATE-TOOL-MARKER'],
        repository: { name: 'manolo', remote: 'git@example.invalid:PRIVATE-REPOSITORY-MARKER/manolo.git', base: 'main' },
        profile: 'standard',
        workspace: MARKERS.workspace,
      },
      review: {
        description: 'Review a change without editing it',
        instructions: 'Review the diff. PRIVATE-PROMPT-MARKER review',
        tools: ['read', 'bash', 'finish'],
        profile: 'deep',
      },
    },
    profiles: {
      standard: { id: 'standard', description: 'Default Task profile', provider: 'model-proxy', model, thinkingLevel },
      deep: { id: 'deep', description: 'Review profile', provider: 'model-proxy', model: 'manolo-review', thinkingLevel: 'high' },
    },
  }
}

const implPin = (base, agent = 'pilot:user:ada', actor = 'pilot:user:ada+impl') =>
  resolveFixturePin(base, { agent, actor, blueprint: 'impl' })
const reviewPin = (base) =>
  resolveFixturePin(base, { agent: 'pilot:user:ada', actor: 'pilot:user:ada+review', blueprint: 'review' })

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** A browser page load, tolerating the brief window where a navigation has no execution context. */
async function visit(browser, viewer, path) {
  const url = `${viewer.url}${path}`
  const answer = await browser.command('Page.navigate', { url })
  if (answer?.errorText) throw new Error(`navigation failed for ${path}: ${answer.errorText}`)
  for (let attempt = 0; attempt < 240; attempt += 1) {
    try {
      if (await browser.run('document.readyState') === 'complete' && await browser.run('location.href') === url) {
        const page = {
          path,
          href: await browser.run('location.href'),
          text: await browser.run('document.body.innerText'),
          html: await browser.run('document.documentElement.outerHTML'),
          anchors: await browser.run('[...document.querySelectorAll("a")].map((one) => one.getAttribute("href"))'),
          scripts: await browser.run('document.scripts.length'),
          frames: await browser.run('document.querySelectorAll("iframe").length'),
        }
        visited.push({ ...page, viewer: viewer.url })
        return page
      }
    } catch (error) {
      if (!/context|Cannot find|Execution context/i.test(error.message)) throw error
    }
    await sleep(25)
  }
  throw new Error(`page did not finish loading: ${path}`)
}

const field = (browser, name) =>
  browser.run(`(() => { const el = document.querySelector(${JSON.stringify(`[data-field="${name}"]`)}); return el === null ? null : el.textContent.trim() })()`)
const attr = (browser, selector, name) =>
  browser.run(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); return el === null ? null : el.getAttribute(${JSON.stringify(name)}) })()`)
const count = (browser, selector) => browser.run(`document.querySelectorAll(${JSON.stringify(selector)}).length`)

// --- one real Board, two principals, three views -------------------------------------------

async function setupBoard(call, base) {
  const impl = implPin(base)
  const review = reviewPin(base)
  check('pin', 'the impl and review fixture pins resolve against the trusted catalog', impl.ok && review.ok && impl.pin.digest !== review.pin.digest, impl.ok && review.ok ? `${impl.pin.assignment.revision.slice(0, 12)} / ${review.pin.assignment.revision.slice(0, 12)}` : impl.code ?? review.code)
  if (!impl.ok || !review.ok) throw new Error(`pin fixture failed: ${impl.code ?? review.code}`)
  const grants = await call('ada', 'POST', '/grants', { principals: [{ kind: 'user', userId: 'ada' }], can: { [`${CHANNEL}/`]: 'all' } })
  const grace = await call('ada', 'POST', '/grants', { principals: [{ kind: 'user', userId: 'grace' }], can: { [`${CHANNEL}/`]: ['read', 'post', 'label'] } })
  const deny = await call('ada', 'POST', '/grants', { principals: [{ kind: 'everyone' }], can: { [`${CHANNEL}/`]: [] } })
  const channel = await call('ada', 'POST', '/channels', { path: CHANNEL })
  const schema = await call('ada', 'POST', '/schemas', { name: SCHEMA_NAME, version: SCHEMA_VERSION, description: 'The assignment a Manolo worker pinned for a Board task.', schema: assignmentDefinition() })
  check('access', 'operator grants ada manage and grace read/post/label, and closes the channel to everyone', grants.status === 200 && grace.status === 200 && deny.status === 200 && channel.status === 201 && [200, 201].includes(schema.status), `grants ${grants.status}/${grace.status}/${deny.status}, channel ${channel.status}, schema ${schema.status}`)

  const filedA = await call('ada', 'POST', '/tasks', { channel: CHANNEL, text: 'implement the change', labels: blueprintLabel('impl'), for: 'pilot:user:ada+impl' })
  const filedB = await call('ada', 'POST', '/tasks', { channel: CHANNEL, text: 'review the change', labels: blueprintLabel('review'), for: 'pilot:user:ada+review' })
  const taskA = filedA.json.task
  const taskB = filedB.json.task
  check('filing', 'two tasks are filed under two Blueprint labels for one agent', filedA.status === 201 && filedB.status === 201 && taskA.task.owner === 'pilot:user:ada' && taskB.task.owner === 'pilot:user:ada', `${filedA.status}/${filedB.status} ${taskA.task?.owner}`)

  for (const [task, pin] of [[taskA, impl.pin], [taskB, review.pin]]) {
    const block = assignmentBlockText(pin, { catalog: base, identities: IDENTITIES })
    const posted = block.ok ? await call('ada', 'POST', '/messages', { re: task.id, text: block.text }) : { status: 0, json: { error: block } }
    check('filing', `the ${pin.assignment.blueprint} task carries its published assignment block`, posted.status === 201, `${posted.status}`)
  }

  const claim = await call('ada', 'POST', `/tasks/${taskA.id}/claim`, { lease: 300 }, { 'x-board-profile': 'impl' })
  check('filing', 'ada leads the impl task as the Board actor the assignment names', claim.status === 200 && claim.json.task?.task?.claim?.actor === 'pilot:user:ada+impl', `${claim.status} ${claim.json.task?.task?.claim?.actor}`)
  const reply = await call('grace', 'POST', '/messages', { re: taskA.id, text: 'I can review this from here' })
  const afterReply = await call('grace', 'GET', `/messages/${taskA.id}`)
  check('filing', 'grace contributes a reply without taking the lead', reply.status === 201 && afterReply.json.message?.task?.claim?.actor === 'pilot:user:ada+impl', `${reply.status} lead ${afterReply.json.message?.task?.claim?.actor}`)
  return { taskA, taskB, graceGrant: grace.json.grant?.id, impl: impl.pin, review: review.pin }
}

// --- rendered owner and contributor views ---------------------------------------------------

async function renderScenario(browser, viewers, tasks) {
  const { taskA, taskB } = tasks
  const { impl, review } = tasks

  await scenario('ada-card', async () => {
    const page = await visit(browser, viewers.ada, `/card/${taskA.id}`)
    check('owner', 'ada opens the impl task card in Chromium', page.text.includes('implement the change') && !page.text.includes('Shared tasks'), page.href)
    check('owner', 'the card shows the Board state and the lead separately from the assignment', await field(browser, 'state') === 'claimed' && (await field(browser, 'lead')).startsWith('pilot:user:ada+impl (epoch 1'), `${await field(browser, 'state')} / ${await field(browser, 'lead')}`)
    check('owner', 'the card shows the requested label and the requested Board assignment', await field(browser, 'requested-blueprint') === 'impl' && await field(browser, 'requested-assignment') === 'pilot:user:ada+impl', `${await field(browser, 'requested-blueprint')} / ${await field(browser, 'requested-assignment')}`)
    check('owner', 'the requested Board profile is shown as a Board profile, not a model selector', await field(browser, 'requested-board-profile') === 'impl', await field(browser, 'requested-board-profile'))
    check('owner', 'the agent, its Board actor and the resolved Blueprint are three separate facts', await field(browser, 'agent') === 'pilot:user:ada' && await field(browser, 'board-actor') === 'pilot:user:ada+impl' && await field(browser, 'resolved-blueprint') === 'impl', `${await field(browser, 'agent')} / ${await field(browser, 'board-actor')} / ${await field(browser, 'resolved-blueprint')}`)
    check('owner', 'the card shows the pinned revisions and the resolved model profile', await field(browser, 'catalog-revision') === impl.assignment.catalogRevision && await field(browser, 'resolved-revision') === impl.assignment.revision && await field(browser, 'model-profile') === 'standard' && await field(browser, 'model') === 'manolo-default' && await field(browser, 'thinking-level') === 'medium', `${String(await field(browser, 'resolved-revision')).slice(0, 12)} ${await field(browser, 'model')}`)
    check('owner', 'the card shows the Board report as consistent and the pin as verified', (await field(browser, 'report')).startsWith('consistent') && (await field(browser, 'pin')).startsWith('verified'), `${await field(browser, 'report')} / ${await field(browser, 'pin')}`)
    check('owner', 'requested and resolved Blueprint agree on the owned card', await field(browser, 'blueprint-agreement') === 'agree (impl)', await field(browser, 'blueprint-agreement'))
    check('owner', 'the thread is the only link on the card, and Blueprint, execution and trace are text', page.anchors.length === 1 && page.anchors[0] === `/card/${taskA.id}/thread` && await count(browser, '[data-unavailable="blueprint"]') === 1 && await count(browser, '[data-unavailable="execution"]') === 1 && await count(browser, '[data-unavailable="trace"]') === 1, JSON.stringify(page.anchors))
  })

  await scenario('ada-review', async () => {
    await visit(browser, viewers.ada, `/card/${taskB.id}`)
    check('owner', 'the review task keeps the same agent with its own Blueprint, revision and model', await field(browser, 'agent') === 'pilot:user:ada' && await field(browser, 'board-actor') === 'pilot:user:ada+review' && await field(browser, 'resolved-blueprint') === 'review' && await field(browser, 'model-profile') === 'deep' && await field(browser, 'model') === 'manolo-review', `${await field(browser, 'board-actor')} ${await field(browser, 'model')}`)
    check('owner', 'the second task pins a different revision under the same agent identity', await field(browser, 'resolved-revision') === review.assignment.revision && review.assignment.revision !== impl.assignment.revision, String(await field(browser, 'resolved-revision')).slice(0, 12))
  })

  await scenario('grace-filter', async () => {
    const list = await visit(browser, viewers.grace, '/')
    check('contributor', 'grace sees the shared list with both tasks', await count(browser, 'article[data-task-id]') === 2 && list.text.includes('implement the change') && list.text.includes('review the change'), `${await count(browser, 'article[data-task-id]')} task(s)`)
    await visit(browser, viewers.grace, '/filter?label=impl')
    check('contributor', 'the impl filter renders exactly the impl task from a real Board label read', await count(browser, 'article[data-task-id]') === 1 && await attr(browser, 'article[data-task-id]', 'data-task-id') === taskA.id && (await field(browser, 'requested-blueprint')) === 'impl', (await browser.run('document.querySelector("article[data-task-id]")?.textContent')) ?? 'none')
    await visit(browser, viewers.grace, '/filter?label=review')
    check('contributor', 'the review filter renders exactly the review task', await count(browser, 'article[data-task-id]') === 1 && await attr(browser, 'article[data-task-id]', 'data-task-id') === taskB.id && (await field(browser, 'requested-blueprint')) === 'review', (await browser.run('document.querySelector("article[data-task-id]")?.textContent')) ?? 'none')
  })

  await scenario('grace-card', async () => {
    await visit(browser, viewers.grace, `/card/${taskA.id}`)
    check('contributor', 'grace sees the requested Board facts and the reported assignment metadata', await field(browser, 'state') === 'claimed' && await field(browser, 'requested-blueprint') === 'impl' && await field(browser, 'reported-blueprint') === 'impl' && await field(browser, 'reported-agent') === 'pilot:user:ada' && await field(browser, 'reported-board-actor') === 'pilot:user:ada+impl', `${await field(browser, 'state')} ${await field(browser, 'reported-blueprint')}`)
    check('contributor', 'grace sees the reported revisions and model, checked against her own catalog', await field(browser, 'reported-catalog-revision') === impl.assignment.catalogRevision && await field(browser, 'reported-revision') === impl.assignment.revision && await field(browser, 'reported-model-profile') === 'standard' && await field(browser, 'catalog-check') === 'agrees with this viewer’s catalog', `${String(await field(browser, 'reported-revision')).slice(0, 12)} ${await field(browser, 'catalog-check')}`)
    check('contributor', 'her view is labelled reported-only, and holds no pin of its own', await count(browser, '[data-note="reported-only"]') === 1 && (await field(browser, 'pin')).startsWith('none:'), await field(browser, 'pin'))
    check('contributor', 'grace gets no execution or trace link, only the same-authorized thread', (await browser.run('[...document.querySelectorAll("a")].map((one) => one.getAttribute("href"))')).join(',') === `/card/${taskA.id}/thread` && await count(browser, '[data-unavailable="trace"]') === 1, (await browser.run('[...document.querySelectorAll("a")].map((one) => one.getAttribute("href"))')).join(','))
    await visit(browser, viewers.grace, `/card/${taskA.id}/thread`)
    check('contributor', 'the thread renders the root, the assignment block author and the contributor reply', await browser.run('document.querySelectorAll("article[data-message]").length') === 3 && await browser.run('document.querySelector("[data-block=\\"manolo.assignment@1\\"]") !== null') && await field(browser, 'block-agent') === 'pilot:user:ada' && await field(browser, 'block-model') === 'manolo-default' && (await browser.run('document.body.innerText')).includes('I can review this from here'), `${await browser.run('document.querySelectorAll("article[data-message]").length')} message(s)`)
    check('contributor', 'the thread shows the reported assignment values, not a resolved pin', (await field(browser, 'block-revision')) === impl.assignment.revision && (await browser.run('document.body.innerText')).includes('Execution: not available'), (await browser.run('document.body.innerText')).includes('Trace: not linked') ? 'trace text present' : 'trace text missing')
  })
}

// --- a hostile reply is text, not markup or a link -----------------------------------------

async function hostileScenario(browser, viewers, call, tasks) {
  const { taskA } = tasks
  const hostile = '<script>window.pwned = 1</script> http://127.0.0.1:9/trace/secret'
  const posted = await call('grace', 'POST', '/messages', { re: taskA.id, text: hostile })
  check('hostile', 'a member can post hostile text to the shared thread', posted.status === 201, `${posted.status}`)
  await visit(browser, viewers.grace, `/card/${taskA.id}/thread`)
  const text = await browser.run('document.body.innerText')
  check('hostile', 'the hostile text is rendered escaped, not as an element', text.includes('<script>window.pwned = 1</script>') && await browser.run('window.pwned') === undefined, 'literal text present')
  check('hostile', 'the page holds no script or frame, and the trace-shaped URL is not a link', await count(browser, 'script') === 0 && await count(browser, 'iframe') === 0 && (await browser.run('[...document.querySelectorAll("a")].filter((one) => /trace|execution|blueprint|https?:/.test(one.getAttribute("href"))).length')) === 0, `scripts ${await count(browser, 'script')}, iframes ${await count(browser, 'iframe')}`)
  check('hostile', 'a URL in message text is not turned into an anchor', await browser.run('[...document.querySelectorAll("a[href]")].every((one) => one.getAttribute("href").startsWith("/card/"))') === true, (await browser.run('[...document.querySelectorAll("a[href]")].map((one) => one.getAttribute("href")).join(",")')) || 'none')
}

// --- every load is a fresh Board read, and a label is not authority ------------------------

async function freshnessScenario(browser, viewers, call, tasks) {
  const { taskA } = tasks
  const impl = tasks.impl
  await visit(browser, viewers.grace, '/filter?label=impl')
  check('freshness', 'the impl filter shows the impl task before the label changes', await count(browser, 'article[data-task-id]') === 1, `${await count(browser, 'article[data-task-id]')}`)
  const relabel = await call('grace', 'POST', `/messages/${taskA.id}/labels`, { set: { [BLUEPRINT_LABEL]: 'review' } })
  await visit(browser, viewers.grace, '/filter?label=impl')
  check('freshness', 'the same viewer page reload follows the relabel with no restart or cache', relabel.status === 200 && await count(browser, 'article[data-task-id]') === 0 && await count(browser, '[data-empty="list"]') === 1, `articles ${await count(browser, 'article[data-task-id]')}`)
  await visit(browser, viewers.grace, '/filter?label=review')
  check('freshness', 'the review filter now returns both tasks from the Board', await count(browser, 'article[data-task-id]') === 2, `${await count(browser, 'article[data-task-id]')}`)

  await visit(browser, viewers.ada, `/card/${taskA.id}`)
  check('authority', 'the owner card reports the edited label as divergent from the resolved Blueprint', (await field(browser, 'blueprint-agreement')) === 'differ (requested review, resolved impl)' && (await field(browser, 'report')).startsWith('consistent') && (await field(browser, 'resolved-revision')) === impl.assignment.revision, `${await field(browser, 'blueprint-agreement')} / ${await field(browser, 'report')}`)
  await visit(browser, viewers.grace, `/card/${taskA.id}`)
  check('authority', 'the contributor card shows the same requested-versus-reported disagreement', (await field(browser, 'blueprint-agreement')) === 'differ (requested review, resolved impl)' && (await field(browser, 'reported-revision')) === impl.assignment.revision, await field(browser, 'blueprint-agreement'))

  const restore = await call('grace', 'POST', `/messages/${taskA.id}/labels`, { set: { [BLUEPRINT_LABEL]: 'impl' } })
  await visit(browser, viewers.grace, '/filter?label=impl')
  check('freshness', 'restoring the label restores the filter on the next load', restore.status === 200 && await count(browser, 'article[data-task-id]') === 1, `${await count(browser, 'article[data-task-id]')}`)
}

// --- unsupported v2, invalid v1 and multi-block messages fail closed on the thread ----------

async function blocksScenario(browser, viewers, call, base, tasks) {
  const filedC = await call('ada', 'POST', '/tasks', { channel: CHANNEL, text: 'check malformed assignment blocks' })
  const taskC = filedC.json.task
  const v2Schema = {
    type: 'object',
    additionalProperties: false,
    required: ['version', 'note'],
    properties: {
      version: { const: 2 },
      note: { type: 'string' },
    },
  }
  const registeredV2 = await call('ada', 'POST', '/schemas', {
    name: SCHEMA_NAME,
    version: 2,
    description: 'A newer assignment shape this viewer does not read.',
    schema: v2Schema,
  })
  const v2Post = await call('grace', 'POST', '/messages', {
    re: taskC.id,
    text: `\`\`\`json#${SCHEMA_NAME}@2\n${JSON.stringify({ version: 2, note: 'future-v2-marker' })}\n\`\`\``,
  })
  const invalidV1Data = {
    version: 1,
    agent: 'not-a-pilot-person',
    actor: 'pilot:user:grace+impl',
    assignment: {
      blueprint: 'review',
      catalogRevision: 'a'.repeat(64),
      revision: 'b'.repeat(64),
    },
    model: {
      profile: 'deep',
      model: 'provider/sk-test-token-invalid',
    },
  }
  const invalidV1Post = await call('grace', 'POST', '/messages', {
    re: taskC.id,
    text: `\`\`\`json#${SCHEMA_NAME}@1\n${JSON.stringify(invalidV1Data)}\n\`\`\``,
  })
  check('blocks', 'v2 schema registers and both v2 and invalid v1 blocks post to the task thread', filedC.status === 201 && [200, 201].includes(registeredV2.status) && v2Post.status === 201 && invalidV1Post.status === 201, `${filedC.status}/${registeredV2.status}/${v2Post.status}/${invalidV1Post.status}`)

  const threadRes = await fetch(`${viewers.grace.url}/card/${taskC.id}/thread`)
  const threadPage = await visit(browser, viewers.grace, `/card/${taskC.id}/thread`)
  check('blocks', 'an unsupported v2 block renders a fail-closed note on /card/:id/thread with HTTP 200', threadRes.status === 200 && await count(browser, '[data-block-unsupported="manolo.assignment@2"]') === 1 && !threadPage.html.includes('future-v2-marker'), `status ${threadRes.status}`)
  check('blocks', 'an invalid v1 block renders a fail-closed note and never renders [data-block="manolo.assignment@1"] or raw fields', threadRes.status === 200 && await count(browser, '[data-block-invalid="invalid_field"]') === 1 && await count(browser, '[data-block="manolo.assignment@1"]') === 0 && !threadPage.html.includes('not-a-pilot-person') && !threadPage.html.includes('sk-test-token-invalid'), `invalid ${await count(browser, '[data-block-invalid]')}, v1 ${await count(browser, '[data-block="manolo.assignment@1"]')}`)

  const filedD = await call('ada', 'POST', '/tasks', { channel: CHANNEL, text: 'check multi-block message rendering' })
  const taskD = filedD.json.task
  const validBlock = assignmentBlockText(tasks.impl, { catalog: base, identities: IDENTITIES })
  const mixedText = `Here is context before blocks\n\n\`\`\`json#${SCHEMA_NAME}@2\n${JSON.stringify({ version: 2, note: 'mixed-v2' })}\n\`\`\`\n\n${validBlock.ok ? validBlock.text : ''}`
  const mixedPost = await call('ada', 'POST', '/messages', { re: taskD.id, text: mixedText })
  const mixedRes = await fetch(`${viewers.grace.url}/card/${taskD.id}/thread`)
  await visit(browser, viewers.grace, `/card/${taskD.id}/thread`)
  check('blocks', 'a message with both an unsupported v2 block and a valid v1 block renders both cleanly with HTTP 200', filedD.status === 201 && mixedPost.status === 201 && mixedRes.status === 200 && await count(browser, '[data-block-unsupported="manolo.assignment@2"]') === 1 && await count(browser, '[data-block="manolo.assignment@1"]') === 1, `status ${mixedRes.status}`)
}

// --- a refusal is shown, never a substitution ---------------------------------------------

async function staleScenario(browser, running, base, tasks) {
  const other = catalog({ model: 'manolo-next', thinkingLevel: 'high' })
  const stale = implPin(other)
  if (!stale.ok) throw new Error(`stale pin fixture failed: ${stale.code}`)
  const viewer = await startCardViewer({
    url: running.url,
    token: running.tokens.ada,
    principal: 'pilot:user:ada',
    channel: CHANNEL,
    pins: { [tasks.taskA.id]: stale.pin },
    catalog: base,
    identities: IDENTITIES,
  })
  try {
    await visit(browser, viewer, `/card/${tasks.taskA.id}`)
    check('refusal', 'a pin from another catalog is refused in the rendered card', await attr(browser, '[data-refused="pin"]', 'data-refused-code') === 'pinned_revision_unavailable', await attr(browser, '[data-refused="pin"]', 'data-refused-code'))
    check('refusal', 'the card substitutes no revision, model or pin for the refused assignment', await count(browser, '[data-field="resolved-revision"]') === 0 && await count(browser, '[data-field="model"]') === 0 && await count(browser, '[data-field="pin"]') === 0, `${await count(browser, '[data-field="resolved-revision"]')} resolved row(s)`)
  } finally {
    await viewer.close()
  }
}

// --- denied, forged and write-refused reads fail closed -----------------------------------

async function denyScenario(browser, viewers, running, base, call, tasks) {
  const { taskA } = tasks
  const list = await visit(browser, viewers.mallory, '/')
  check('denial', 'a non-member sees an empty shared list and no task text', await count(browser, 'article[data-task-id]') === 0 && await count(browser, '[data-empty="list"]') === 1 && !list.text.includes('implement the change'), `${await count(browser, 'article[data-task-id]')} task(s)`)
  const card = await visit(browser, viewers.mallory, `/card/${taskA.id}`)
  check('denial', 'a non-member reading the task id by URL gets a denial page with no metadata', await count(browser, '[data-denied="board"]') === 1 && await attr(browser, '[data-denied-code]', 'data-denied-code') === 'message_not_found' && !card.text.includes('implement the change') && !card.text.includes('pilot:user:ada+impl') && await count(browser, '[data-field]') === 1, `${await count(browser, '[data-field]')} metadata field(s)`)
  await visit(browser, viewers.mallory, '/filter?label=impl')
  check('denial', 'the non-member filter renders empty rather than the impl task', await count(browser, 'article[data-task-id]') === 0 && await count(browser, '[data-empty="list"]') === 1, `${await count(browser, 'article[data-task-id]')}`)

  const forged = await fetch(`${viewers.grace.url}/card/9999`)
  const traversal = await fetch(`${viewers.grace.url}/card/..%2F..%2Fetc%2Fpasswd`)
  const badFilter = await fetch(`${viewers.grace.url}/filter?label=impl%20PRIVATE-PROMPT-MARKER`)
  check('forgery', 'an unknown id, a traversal-shaped id and an invalid filter all fail closed', forged.status === 404 && traversal.status === 404 && badFilter.status === 400 && !(await badFilter.text()).includes('PRIVATE-PROMPT-MARKER') && !(await traversal.text()).includes('/etc/passwd'), `${forged.status}/${traversal.status}/${badFilter.status}`)

  const before = (await call('ada', 'GET', `/messages/${taskA.id}`)).json.replies?.length ?? 0
  const writes = await Promise.all(['POST', 'PUT', 'DELETE', 'PATCH'].map((method) => fetch(`${viewers.grace.url}/card/${taskA.id}`, { method })))
  const after = (await call('ada', 'GET', `/messages/${taskA.id}`)).json.replies?.length ?? 0
  check('write', 'the viewer refuses every write method and makes no Board write', writes.every((one) => one.status === 405) && before === after, `${writes.map((one) => one.status).join('/')} replies ${before} -> ${after}`)

  const source = await readFile(new URL('./card-viewer.mjs', import.meta.url), 'utf8')
  const specs = [...source.matchAll(/^import\b[\s\S]*?\bfrom\s+'([^']+)'/gm)].map((match) => match[1])
  const forbidden = ['@vercel/board', "'POST'", 'postMessage', 'console.', 'process.env']
  const present = forbidden.filter((needle) => source.includes(needle))
  check('write', 'the viewer imports no Board client, has no POST literal and logs nothing', specs.length === 2 && specs.includes('node:http') && specs.includes('./assignment-metadata.mjs') && present.length === 0, `${specs.join(', ')}${present.length ? ` present: ${present.join(', ')}` : ''}`)
  check('write', 'the viewer binds loopback only', /server\.listen\(0, '127\.0\.0\.1'/.test(source) && viewers.grace.address.address === '127.0.0.1', `${viewers.grace.address.address}:${viewers.grace.address.port}`)

  const badTokenViewer = await startCardViewer({
    url: running.url,
    token: 'invalid-or-revoked-token',
    principal: 'pilot:user:grace',
    channel: CHANNEL,
    catalog: base,
    identities: IDENTITIES,
  })
  try {
    const deniedList = await fetch(`${badTokenViewer.url}/`)
    const deniedListBody = await deniedList.text()
    const deniedFilter = await fetch(`${badTokenViewer.url}/filter?label=impl`)
    const deniedFilterBody = await deniedFilter.text()
    check('denial', 'an unauthorized list or filter read returns non-200 HTTP status with a fail-closed body', deniedList.status === 401 && deniedFilter.status === 401 && deniedListBody.includes('data-denied="board"') && deniedListBody.includes('data-note="fail-closed"') && deniedFilterBody.includes('data-denied="board"') && !deniedListBody.includes('implement the change'), `${deniedList.status}/${deniedFilter.status}`)
  } finally {
    await badTokenViewer.close()
  }

  let stubStatus = 403
  let stubPayload = { error: { code: 'forbidden' } }
  const stubBoard = createServer((_request, response) => {
    response.writeHead(stubStatus, { 'content-type': 'application/json' })
    response.end(JSON.stringify(stubPayload))
  })
  await new Promise((resolve) => stubBoard.listen(0, '127.0.0.1', resolve))
  const stubPort = stubBoard.address().port
  const stubViewer = await startCardViewer({
    url: `http://127.0.0.1:${stubPort}`,
    token: 'stub-token',
    principal: 'pilot:user:grace',
    channel: CHANNEL,
    catalog: base,
    identities: IDENTITIES,
  })
  try {
    const forbiddenList = await fetch(`${stubViewer.url}/`)
    const forbiddenBody = await forbiddenList.text()
    const forbiddenFilter = await fetch(`${stubViewer.url}/filter?label=impl`)
    check('denial', 'a 403 Board list or filter refusal returns HTTP 403 with fail-closed body', forbiddenList.status === 403 && forbiddenFilter.status === 403 && forbiddenBody.includes('data-denied="board"') && forbiddenBody.includes('data-denied-code="forbidden"') && forbiddenBody.includes('data-note="fail-closed"'), `${forbiddenList.status}/${forbiddenFilter.status}`)

    stubStatus = 200
    stubPayload = { tasks: [{ message: { id: '../evil', text: 'unexpected board id' } }] }
    const badIdList = await fetch(`${stubViewer.url}/`)
    const badIdBody = await badIdList.text()
    check('forgery', 'an unexpected Board task id never produces an href breaking out of /card/<id>', badIdList.status === 200 && badIdBody.includes('unexpected board id') && !badIdBody.includes('/card/../evil') && !badIdBody.includes('data-link="card"'), `status ${badIdList.status}`)
  } finally {
    await stubViewer.close()
    await new Promise((resolve) => stubBoard.close(resolve))
  }

  const outageViewer = await startCardViewer({
    url: `http://127.0.0.1:${stubPort}`,
    token: 'stub-token',
    principal: 'pilot:user:grace',
    channel: CHANNEL,
    catalog: base,
    identities: IDENTITIES,
  })
  try {
    const outageList = await fetch(`${outageViewer.url}/`)
    const outageBody = await outageList.text()
    check('denial', 'an unreachable Board list read returns HTTP 503 with fail-closed body', outageList.status === 503 && outageBody.includes('data-denied="board"') && outageBody.includes('data-note="fail-closed"') && !outageBody.includes('data-denied-code="undefined"'), `status ${outageList.status}`)
  } finally {
    await outageViewer.close()
  }
}

// --- revocation holds on the next page load -----------------------------------------------

async function revokeScenario(browser, viewers, call, tasks) {
  const { taskA } = tasks
  await visit(browser, viewers.grace, `/card/${taskA.id}`)
  check('revocation', 'grace reads the card before the grant is revoked', await field(browser, 'reported-blueprint') === 'impl', await field(browser, 'reported-blueprint'))
  const revoked = await call('ada', 'POST', `/grants/${tasks.graceGrant}/revoke`, {})
  const after = await visit(browser, viewers.grace, `/card/${taskA.id}`)
  check('revocation', 'the same viewer port is denied on the next load, with no cached metadata', revoked.json.revoked === true && await count(browser, '[data-denied="board"]') === 1 && !after.text.includes('implement the change') && !after.text.includes('pilot:user:ada+impl'), revoked.json.revoked === true ? `${await count(browser, '[data-denied="board"]')} denial` : 'not revoked')
  const revokedFilter = await visit(browser, viewers.grace, '/filter?label=impl')
  check('revocation', 'the revoked member filter is empty or denied on the next load', await count(browser, 'article[data-task-id]') === 0 && (await count(browser, '[data-empty="list"]') === 1 || await count(browser, '[data-denied="board"]') === 1) && !revokedFilter.text.includes('implement the change'), `${await count(browser, 'article[data-task-id]')} article(s)`)
}

// --- no credential or private marker reaches a page or the browser ------------------------

async function privacyScenario(browser, running, viewers) {
  const tokens = Object.values(running.tokens)
  const leakedTokens = visited.filter((page) => tokens.some((token) => page.html.includes(token) || page.text.includes(token) || page.href.includes(token)))
  check('privacy', 'no page HTML, rendered text or URL carries a Board bearer token', leakedTokens.length === 0, leakedTokens.length === 0 ? `${visited.length} page(s) checked` : leakedTokens.map((one) => one.path).join(', '))
  const markerPages = visited.filter((page) => /PRIVATE-|\/home\/ada\/\.ssh|sk-test-token/.test(page.html) || /PRIVATE-|\/home\/ada\/\.ssh|sk-test-token/.test(page.text))
  check('privacy', 'no page renders a private prompt, tool, repository, workspace or credential marker', markerPages.length === 0, markerPages.length === 0 ? 'none of the markers' : markerPages.map((one) => one.path).join(', '))

  const ports = new Set([...Object.values(viewers).map((viewer) => new URL(viewer.url).port), ...visited.map((page) => new URL(page.viewer).port)])
  const foreign = browser.requests.filter((entry) => {
    const at = new URL(entry.url)
    return at.hostname !== '127.0.0.1' || !ports.has(at.port) || entry.method !== 'GET'
  })
  check('privacy', 'every browser request goes to a loopback viewer, and every one is a GET', foreign.length === 0, foreign.length === 0 ? `${browser.requests.length} request(s)` : foreign.map((one) => `${one.method} ${one.url}`).join(', '))
  const boardRequests = browser.requests.filter((entry) => entry.url.startsWith(running.url))
  check('privacy', 'the browser never calls the Board directly', boardRequests.length === 0, `${boardRequests.length} Board request(s)`)

  const cardPages = visited.filter((page) => /^\/card\/[^/]+$/.test(page.path) && page.html.includes('data-field="title"'))
  const hrefs = cardPages.flatMap((page) => page.anchors ?? [])
  check('privacy', 'no rendered card links to a trace, an execution, a Blueprint or another origin', hrefs.every((href) => /^\/card\/[A-Za-z0-9_-]+\/thread$/.test(href)), hrefs.join(', ') || 'no card pages')
  check('privacy', 'no visited page links off the viewer origin', visited.every((page) => (page.anchors ?? []).every((href) => typeof href === 'string' && href.startsWith('/'))), 'all relative')
}

// --- run ----------------------------------------------------------------------------------

const cleanups = []
const context = { after: (fn) => cleanups.push(fn) }
let browser
const viewers = {}
let running
const dir = await scratchDir('card')

try {
  const base = catalog()
  running = await startBoard({ dir, tokens: newTokens(['ada', 'grace', 'mallory']) })
  const call = callers(running)
  const tasks = await setupBoard(call, base)
  if (!tasks.graceGrant) throw new Error('the grace grant has no id')

  viewers.ada = await startCardViewer({
    url: running.url, token: running.tokens.ada, principal: 'pilot:user:ada', channel: CHANNEL,
    pins: { [tasks.taskA.id]: tasks.impl, [tasks.taskB.id]: tasks.review },
    catalog: base, identities: IDENTITIES,
  })
  viewers.grace = await startCardViewer({
    url: running.url, token: running.tokens.grace, principal: 'pilot:user:grace', channel: CHANNEL,
    catalog: base, identities: IDENTITIES,
  })
  viewers.mallory = await startCardViewer({
    url: running.url, token: running.tokens.mallory, principal: 'pilot:user:mallory', channel: CHANNEL,
    catalog: base, identities: IDENTITIES,
  })
  check('processes', 'three loopback viewers (owner, contributor, non-member) and one Board are started', Object.values(viewers).every((viewer) => viewer.address.address === '127.0.0.1'), Object.values(viewers).map((viewer) => `${viewer.address.address}:${viewer.address.port}`).join(', '))

  browser = await workspaceChromium(context)
  await scenario('render', () => renderScenario(browser, viewers, tasks))
  await scenario('hostile', () => hostileScenario(browser, viewers, call, tasks))
  await scenario('freshness', () => freshnessScenario(browser, viewers, call, tasks))
  await scenario('blocks', () => blocksScenario(browser, viewers, call, base, tasks))
  await scenario('stale', () => staleScenario(browser, running, base, tasks))
  await scenario('deny', () => denyScenario(browser, viewers, running, base, call, tasks))
  await scenario('privacy', () => privacyScenario(browser, running, viewers))
  await scenario('revoke', () => revokeScenario(browser, viewers, call, tasks))
} finally {
  for (const viewer of Object.values(viewers)) await viewer.close().catch(() => {})
  if (running) await running.close()
  for (const fn of cleanups.reverse()) await fn()
  if (!keep) await Promise.all(scratch.map((one) => rm(one, { recursive: true, force: true })))
}

const failed = results.filter((result) => !result.ok)
if (asJson) {
  console.log(JSON.stringify({ passed: results.length - failed.length, failed: failed.length, results }, null, 2))
} else {
  for (const result of results) console.log(`${result.ok ? 'PASS' : 'FAIL'}  ${result.scope.padEnd(12)} ${result.name}${result.detail ? `\n      ${result.detail}` : ''}`)
  console.log(`\n${results.length - failed.length} passed, ${failed.length} failed${keep ? ' (temporary directories kept)' : ''}`)
}
if (failed.length > 0) process.exitCode = 1
