// #98 rendered card and filter, in the isolated pilot only.
//
// One server per principal, on 127.0.0.1, with no client script and no write route. Every page
// load re-reads the real upstream Board over its own HTTP API with that principal's bearer token,
// held in this process only, so the Board's grants - not the viewer - decide what a read returns.
// The browser holds no Board credential: the pages it loads contain no token, and every request it
// makes is a plain GET to the viewer. There is no write path and no credential in a URL, a log or
// the HTML.
//
// The card is composed from `composeAssignmentDisplay()` over the pin this worker already holds.
// Without a pin (a contributor's view) the validated v1 report is shown as reported and checked
// against this viewer's catalog, never called resolved. Thread links stay inside this viewer's own
// authorization. Blueprint detail, execution and trace links are not available and are rendered as
// text, never as an href.
import { createServer } from 'node:http'
import {
  BLUEPRINT_LABEL,
  blueprintFromLabels,
  composeAssignmentDisplay,
  digestOf,
  readAssignmentReports,
  verifyPinnedAssignment,
  validateAssignmentMetadata,
  SCHEMA_NAME,
  SCHEMA_VERSION,
} from './assignment-metadata.mjs'

/** A Board task/message id this viewer will put in a path, and nothing else. */
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
/** A Blueprint id, the only filter value this viewer accepts. */
const BLUEPRINT = /^[a-z][a-z0-9-]{0,31}$/
const BOARD_TIMEOUT_MS = 5_000

const safeCardId = (id) => {
  if (typeof id !== 'string' && typeof id !== 'number') return null
  const value = String(id)
  return ID.test(value) ? value : null
}
const errorStatus = (status) => (status === 0 ? 503 : (status >= 400 && status <= 599 ? status : 502))

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
const esc = (value) => String(value).replace(/[&<>"']/g, (character) => ESCAPES[character])
const oneLine = (value) => String(value).replace(/\s+/g, ' ').trim()

const STYLE = `body{font:14px/1.5 system-ui,sans-serif;margin:2rem auto;max-width:52rem;padding:0 1rem;color:#1b1b1b}
h1{font-size:1.25rem;margin:0 0 1rem}h2{font-size:1rem;margin:0 0 .5rem}
header{border-bottom:1px solid #ddd;padding-bottom:.75rem;margin-bottom:1.5rem}
p{margin:.35rem 0}dl{display:grid;grid-template-columns:15rem 1fr;gap:.25rem 1rem;margin:.5rem 0 1rem}
dt{color:#555}dd{margin:0;overflow-wrap:anywhere}code{font-size:.85em}
article{border:1px solid #ddd;border-radius:.4rem;padding:.75rem 1rem;margin:0 0 1rem}
.text{white-space:pre-wrap}.meta{color:#555}.refused{border-color:#b00;color:#800}
form{display:flex;gap:.5rem;align-items:end;margin:0 0 1rem}input{padding:.25rem .4rem}`

const page = ({ principal, channel, title, body }) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><style>${STYLE}</style></head>
<body><header>
<p>Viewing as <strong data-field="viewer">${esc(principal)}</strong> · channel <code>${esc(channel)}</code></p>
<p data-note="read-only">Read-only pilot view. Every page load re-reads the Board as this principal; the browser holds no Board credential and there is no write route.</p>
</header><main>${body}</main></body></html>`

const send = (response, status, body) => {
  response.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'self'",
  })
  response.end(body)
}

/** `requested` and `resolved` side by side: equal is the only agreement this view reports. */
const agreement = (requested, resolved) =>
  requested === null && resolved === null ? 'none'
    : requested === resolved ? `agree (${requested})` : `differ (requested ${requested}, resolved ${resolved})`

function profileOfActor(actor) {
  if (typeof actor !== 'string') return null
  const plus = actor.indexOf('+')
  return plus > 0 && plus < actor.length - 1 ? actor.slice(plus + 1) : null
}

function leadOf(root) {
  const claim = root.task?.claim ?? null
  return {
    actor: typeof claim?.actor === 'string' ? claim.actor : null,
    epoch: Number.isSafeInteger(root.task?.epoch) ? root.task.epoch : 0,
    until: typeof claim?.until === 'string' ? claim.until : null,
  }
}

const leadText = (lead) => lead.actor === null
  ? 'none'
  : `${lead.actor} (epoch ${lead.epoch}${lead.until === null ? '' : `, until ${lead.until}`})`

function outcomeOf(task) {
  if (typeof task?.result === 'string' && task.result.trim().length > 0) return task.result
  if (typeof task?.reason === 'string' && task.reason.trim().length > 0) {
    const state = typeof task?.state === 'string' && task.state.trim().length > 0 ? task.state.trim() : 'stopped'
    return `${state}: ${task.reason.trim()}`
  }
  return 'none'
}

/** The rows every view shares: the Board's own task record, never the pin. */
function boardRows(root) {
  const requested = blueprintFromLabels(root.labels)
  const outcome = outcomeOf(root.task)
  return `<dl>
<dt>state</dt><dd data-field="state">${esc(root.task?.state ?? 'unknown')}</dd>
<dt>shared outcome</dt><dd data-field="outcome">${esc(outcome)}</dd>
<dt>lead (Board claim)</dt><dd data-field="lead">${esc(leadText(leadOf(root)))}</dd>
<dt>requested Blueprint (label)</dt><dd data-field="requested-blueprint">${esc(requested ?? 'none')}</dd>
<dt>requested Board assignment</dt><dd data-field="requested-assignment">${esc(root.task?.for ?? 'none')}</dd>
<dt>requested Board profile (not a model selector)</dt><dd data-field="requested-board-profile">${esc(profileOfActor(root.task?.for) ?? 'none')}</dd>
</dl>`
}

const unavailable = `<p data-unavailable="blueprint">Blueprint detail: not available in this pilot. A Blueprint is a worker-local bundle, and this viewer has no read path to it.</p>
<p data-unavailable="execution">Execution: not available. No execution record is published to the Board, and this viewer does not read a ledger or a trace.</p>
<p data-unavailable="trace">Trace: not linked. Following a trace needs an independent authorization this viewer does not hold, so no href is rendered.</p>`

/** The owner's card: the trusted pin is resolved locally and the Board report is beside it. */
function resolvedRows(display) {
  const { assignment, reported } = display
  return `<dl>
<dt>agent (person)</dt><dd data-field="agent">${esc(assignment.agent)}</dd>
<dt>Board actor (profile)</dt><dd data-field="board-actor">${esc(assignment.actor)}</dd>
<dt>resolved Blueprint</dt><dd data-field="resolved-blueprint">${esc(assignment.blueprint)}</dd>
<dt>catalog revision</dt><dd data-field="catalog-revision"><code>${esc(assignment.catalogRevision)}</code></dd>
<dt>resolved revision</dt><dd data-field="resolved-revision"><code>${esc(assignment.revision)}</code></dd>
<dt>inference profile</dt><dd data-field="model-profile">${esc(assignment.model.profile)}</dd>
<dt>model</dt><dd data-field="model">${esc(assignment.model.model)}</dd>
<dt>thinking level</dt><dd data-field="thinking-level">${esc(assignment.model.thinkingLevel ?? 'default')}</dd>
<dt>Board report</dt><dd data-field="report">${esc(reported.status)} (${reported.count} matching block(s)${reported.otherAgent > 0 ? `, ${reported.otherAgent} other agent` : ''})</dd>
<dt>pin</dt><dd data-field="pin">verified <code>${esc(assignment.digest.slice(0, 16))}…</code></dd>
</dl>
<p>Blueprint: <span data-field="blueprint-agreement">${esc(agreement(display.label.reported, assignment.blueprint))}</span></p>`
}

/** A contributor's card: no local pin, so the validated Board report is shown as reported. */
function reportedRows(root, catalog, identities, reports) {
  const requested = blueprintFromLabels(root.labels)
  const report = reports.reports.find((one) => one.value.assignment.blueprint === requested) ?? reports.reports[0]
  if (!report) {
    return `<p data-field="report">No <code>${esc(BLUEPRINT_LABEL)}</code> assignment report is visible to this principal.</p>
<p>Blueprint: <span data-field="blueprint-agreement">none reported</span></p>`
  }
  const value = report.value
  // The report is a member-writable message. Checking it against this viewer's own catalog is the
  // only trust this view can establish, and a disagreement is reported as a refusal.
  const check = verifyPinnedAssignment({ ...value, digest: digestOf(value) }, catalog, identities)
  const checkText = check.ok ? 'agrees with this viewer’s catalog' : `refused: ${check.code}${check.field ? ` (${check.field})` : ''}`
  return `<dl>
<dt>reported agent (person)</dt><dd data-field="reported-agent">${esc(value.agent)}</dd>
<dt>reported Board actor (profile)</dt><dd data-field="reported-board-actor">${esc(value.actor)}</dd>
<dt>reported Blueprint</dt><dd data-field="reported-blueprint">${esc(value.assignment.blueprint)}</dd>
<dt>reported catalog revision</dt><dd data-field="reported-catalog-revision"><code>${esc(value.assignment.catalogRevision)}</code></dd>
<dt>reported resolved revision</dt><dd data-field="reported-revision"><code>${esc(value.assignment.revision)}</code></dd>
<dt>reported inference profile</dt><dd data-field="reported-model-profile">${esc(value.model.profile)}</dd>
<dt>reported model</dt><dd data-field="reported-model">${esc(value.model.model)}</dd>
<dt>reported thinking level</dt><dd data-field="reported-thinking-level">${esc(value.model.thinkingLevel ?? 'default')}</dd>
<dt>reported by</dt><dd data-field="reported-by">${esc(report.principal ?? 'unknown')}</dd>
<dt>catalog check</dt><dd data-field="catalog-check">${esc(checkText)}</dd>
<dt>pin</dt><dd data-field="pin">none: this principal holds no local pin for this task</dd>
<dt>Board report count</dt><dd data-field="report">${esc(String(reports.reports.length))} valid block(s), ${esc(String(reports.unsupported))} unsupported, ${esc(String(reports.invalid))} invalid</dd>
</dl>
<p>Blueprint: <span data-field="blueprint-agreement">${esc(agreement(requested, value.assignment.blueprint))}</span></p>`
}

/**
 * Starts one read-only viewer on an ephemeral loopback port. `pins` is this worker's own pin per
 * task id; a task with no entry is a contributor's view. `catalog` and `identities` are the
 * viewer's trusted fixture catalog and allowlist, never Board content.
 */
export async function startCardViewer({ url, token, principal, channel, pins = {}, catalog, identities }) {
  if (!url || !token || !principal) throw new Error('startCardViewer needs a board url, a token and a principal')
  if (!catalog || !identities) throw new Error('startCardViewer needs the viewer catalog and identity allowlist')

  const read = async (path) => {
    try {
      const answer = await fetch(`${url}${path}`, {
        method: 'GET',
        headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(BOARD_TIMEOUT_MS),
      })
      if (!answer.ok) {
        const body = await answer.json().catch(() => null)
        return { status: answer.status, body: null, code: body?.error?.code ?? null }
      }
      return { status: answer.status, body: await answer.json(), code: null }
    } catch {
      // Names only. A failed read must not echo the URL, the request or the credential.
      return { status: 0, body: null, code: null }
    }
  }

  const filterValue = (blueprint) => `${BLUEPRINT_LABEL}=${blueprint}`
  const taskList = async (blueprint) => {
    const label = blueprint === undefined ? '' : `&label=${encodeURIComponent(filterValue(blueprint))}`
    return read(`/tasks?channel=${encodeURIComponent(channel)}&state=all${label}`)
  }
  const threadOf = async (id) => read(`/messages/${encodeURIComponent(id)}`)
  const base = { principal, channel }

  const denied = ({ status, code, action }) => page({
    ...base,
    title: 'Not visible',
    body: `<h1>Not visible to this principal</h1>
<p data-denied="board">The Board refused this ${esc(action)} (${status === 0 ? 'unavailable' : `HTTP ${esc(status)}`}).</p>
${code == null ? '' : `<p>Board reason: <code data-denied-code="${esc(code)}">${esc(code)}</code></p>`}
<p data-note="fail-closed">No task text, assignment metadata or link is shown.</p>
<p><a href="/" data-link="list">Back to the shared list</a></p>`,
  })

  const summary = (entry) => {
    const root = entry.message ?? {}
    const cardId = safeCardId(root.id)
    const requested = blueprintFromLabels(root.labels)
    const lead = leadOf(root)
    const title = esc(oneLine(root.text ?? ''))
    const heading = cardId === null
      ? title
      : `<a href="/card/${esc(encodeURIComponent(cardId))}" data-link="card">${title}</a>`
    return `<article${cardId === null ? '' : ` data-task-id="${esc(cardId)}"`}>
<h2>${heading}</h2>
<p>state <code data-field="state">${esc(root.task?.state ?? 'unknown')}</code> · Blueprint <code data-field="requested-blueprint">${esc(requested ?? 'none')}</code> · lead <code data-field="lead">${esc(leadText(lead))}</code></p>
</article>`
  }

  const listing = (blueprint, answer) => {
    if (answer.status !== 200) return denied({ status: answer.status, code: answer.code, action: blueprint === undefined ? 'list read' : 'filter read' })
    const tasks = answer.body?.tasks ?? []
    const filter = blueprint === undefined
      ? '<p data-read="board-list">Every shared task the Board returned for this principal.</p>'
      : `<p data-read="board-filter">The Board returned ${esc(String(tasks.length))} task(s) for label <code>${esc(filterValue(blueprint))}</code>.</p>`
    const empty = tasks.length === 0 ? '<p data-empty="list">No shared work is visible to this principal.</p>' : ''
    const presets = Object.keys(catalog.blueprints ?? {})
      .filter((name) => BLUEPRINT.test(name))
      .map((name) => `<a href="/filter?label=${esc(name)}" data-link="filter">${esc(name)}</a>`)
      .join(' · ')
    return page({
      ...base,
      title: 'Shared tasks',
      body: `<h1>Shared tasks</h1>
<form method="get" action="/filter"><label>Blueprint <input name="label" size="12" placeholder="impl"></label><button>Filter</button></form>
<p>Presets: ${presets || 'none'}</p>
${filter}${empty}<section>${tasks.map(summary).join('')}</section>`,
    })
  }

  const card = (root, messages) => {
    const cardId = safeCardId(root?.id)
    const requested = blueprintFromLabels(root.labels)
    const pin = cardId !== null && Object.hasOwn(pins, cardId) ? pins[cardId] : undefined
    const threadLink = cardId === null
      ? '<p data-unavailable="thread">Thread link unavailable: invalid task id.</p>'
      : `<p><a href="/card/${esc(encodeURIComponent(cardId))}/thread" data-link="thread">Open the thread</a></p>`
    let assignment
    let note = ''
    if (pin !== undefined) {
      const verified = verifyPinnedAssignment(pin, catalog, identities)
      if (!verified.ok) {
        return page({
          ...base,
          title: 'Assignment refused',
          body: `<h1>${esc(oneLine(root.text ?? ''))}</h1>${boardRows(root)}
<section class="refused"><p data-refused="pin" data-refused-code="${esc(verified.code)}">Assignment refused: <code>${esc(verified.code)}</code>${verified.field ? ` on <code>${esc(verified.field)}</code>` : ''}.</p>
<p data-note="no-substitution">No resolved revision, model or pin is shown: this view does not substitute the catalog's own value.</p></section>
${threadLink}${unavailable}`,
        })
      }
      assignment = resolvedRows(composeAssignmentDisplay({ root, messages, pin: verified.pin }))
    } else {
      assignment = reportedRows(root, catalog, identities, readAssignmentReports(messages))
      note = '<p data-note="reported-only">This principal holds no local pin for this task: the assignment below is reported on the Board, not resolved by this viewer.</p>'
    }
    return page({
      ...base,
      title: 'Task card',
      body: `<h1 data-field="title">${esc(oneLine(root.text ?? ''))}</h1>${boardRows(root)}${note}${assignment}
<p data-field="label-agreement">Blueprint label: ${esc(requested ?? 'none')} reported on the task</p>
${threadLink}${unavailable}`,
    })
  }

  const renderAssignmentBlock = (block) => {
    if (block.version !== SCHEMA_VERSION) {
      const id = `${block.schema}@${block.version ?? 'unknown'}`
      return `<p class="note" data-block-unsupported="${esc(id)}">Unsupported assignment block (${esc(id)}).</p>`
    }
    const checked = validateAssignmentMetadata(block.data)
    if (!checked.ok) {
      return `<p class="note" data-block-invalid="${esc(checked.code)}">Invalid assignment block (${esc(checked.code)}).</p>`
    }
    const data = checked.value
    return `<dl data-block="${esc(`${SCHEMA_NAME}@${SCHEMA_VERSION}`)}">
<dt>agent (person)</dt><dd data-field="block-agent">${esc(data.agent)}</dd>
<dt>Board actor (profile)</dt><dd data-field="block-actor">${esc(data.actor)}</dd>
<dt>Blueprint</dt><dd data-field="block-blueprint">${esc(data.assignment.blueprint)}</dd>
<dt>catalog revision</dt><dd data-field="block-catalog-revision"><code>${esc(data.assignment.catalogRevision)}</code></dd>
<dt>resolved revision</dt><dd data-field="block-revision"><code>${esc(data.assignment.revision)}</code></dd>
<dt>inference profile</dt><dd data-field="block-model-profile">${esc(data.model.profile)}</dd>
<dt>model</dt><dd data-field="block-model">${esc(data.model.model)}</dd>
</dl>`
  }

  const thread = (root, messages) => {
    const cardId = safeCardId(root?.id)
    const backLink = cardId === null
      ? '<p data-unavailable="card">Card link unavailable: invalid task id.</p>'
      : `<p><a href="/card/${esc(encodeURIComponent(cardId))}" data-link="card">Back to the card</a></p>`
    const rows = messages.map((message) => {
      const blocks = (message.blocks ?? []).filter((one) => one?.schema === SCHEMA_NAME)
      const body = blocks.length === 0
        ? `<p class="text" data-message-text>${esc(message.text ?? '')}</p>`
        : blocks.map(renderAssignmentBlock).join('')
      return `<article data-message="${esc(message.id)}"><p class="meta">by <code>${esc(message.by?.principal ?? 'unknown')}</code></p>${body}</article>`
    })
    return page({
      ...base,
      title: 'Thread',
      body: `<h1>Thread: ${esc(oneLine(root.text ?? ''))}</h1>
${backLink}
${rows.join('')}${unavailable}`,
    })
  }

  const handler = async (request, response) => {
    if (request.method !== 'GET') {
      return send(response, 405, page({
        ...base,
        title: 'Read-only',
        body: '<h1>Read-only</h1><p data-note="no-write">This viewer has no write route and answered no request to the Board.</p>',
      }))
    }
    const at = new URL(request.url ?? '/', 'http://127.0.0.1')
    const parts = at.pathname.split('/').filter(Boolean)
    if (parts.length === 0) {
      const answer = await taskList()
      if (answer.status !== 200) {
        return send(response, errorStatus(answer.status), denied({ status: answer.status, code: answer.code, action: 'list read' }))
      }
      return send(response, 200, listing(undefined, answer))
    }
    if (parts[0] === 'filter' && parts.length === 1) {
      const label = at.searchParams.get('label')
      if (label === null || !BLUEPRINT.test(label)) {
        return send(response, 400, page({
          ...base,
          title: 'Unsupported filter',
          body: '<h1>Unsupported filter</h1><p data-refused="filter">Only a Blueprint id filters this pilot view, and the value is not one.</p>',
        }))
      }
      const answer = await taskList(label)
      if (answer.status !== 200) {
        return send(response, errorStatus(answer.status), denied({ status: answer.status, code: answer.code, action: 'filter read' }))
      }
      return send(response, 200, listing(label, answer))
    }
    if (parts[0] === 'card' && (parts.length === 2 || (parts.length === 3 && parts[2] === 'thread'))) {
      const id = parts[1]
      if (!ID.test(id)) {
        return send(response, 404, page({
          ...base,
          title: 'Not found',
          body: '<h1>Not found</h1><p data-refused="id">No task id this view can read was named.</p>',
        }))
      }
      const answer = await threadOf(id)
      if (answer.status !== 200) return send(response, answer.status === 0 ? 503 : 404, denied({ status: answer.status, code: answer.code, action: 'thread read' }))
      const messages = [answer.body.message, ...(answer.body.replies ?? [])].filter(Boolean)
      return send(response, 200, parts.length === 2 ? card(answer.body.message, messages) : thread(answer.body.message, messages))
    }
    return send(response, 404, page({
      ...base,
      title: 'Not found',
      body: '<h1>Not found</h1><p data-refused="route">This viewer serves only its list, filter, card and thread.</p>',
    }))
  }

  const server = createServer((request, response) => {
    handler(request, response).catch(() => {
      if (response.headersSent) return response.destroy()
      send(response, 503, page({ ...base, title: 'Unavailable', body: '<h1>Unavailable</h1><p data-note="fail-closed">The read failed and nothing was rendered.</p>' }))
    })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    address: server.address(),
    async close() {
      server.closeAllConnections?.()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}
