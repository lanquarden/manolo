// #98/#101: Board-safe assignment metadata, in the isolated pilot only.
//
//   node assignment.mjs [--json] [--keep]
//
// Everything runs against the pinned upstream Board over its real HTTP API on 127.0.0.1, with
// three principals (two members, one non-member). The metadata block is a versioned schema block
// on a task thread; the Blueprint label filters tasks. The lead is read from the Board's own task
// record, the assignment/revisions/model from a local fixture pin, and a report that disagrees is
// shown as a report - never applied. Nothing here dispatches work and nothing admits it: a pin is
// trusted only when it agrees with the fixture catalog and the public identity allowlist, and
// that verification is the end of this pilot's authority.
//
// The catalog, the resolution and the pin are fixtures standing in for a worker's own pin, not a
// second worker implementation. `src/work-blueprints.mjs` owns the shipped revision formula and
// snapshot verification; this run imports neither it nor any worker, scheduler or projection code.
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  BLUEPRINT_LABEL,
  SCHEMA_ID,
  SCHEMA_NAME,
  SCHEMA_VERSION,
  assignmentBlockText,
  assignmentDefinition,
  blueprintFromLabels,
  blueprintLabel,
  canonical,
  composeAssignmentDisplay,
  digestOf,
  resolveFixturePin,
  verifyPinnedAssignment,
} from './assignment-metadata.mjs'
import { newTokens, startBoard } from './server.mjs'

const args = new Set(process.argv.slice(2))
const keep = args.has('--keep')
const asJson = args.has('--json')
const CHANNEL = 'private/plan'
const BLUEPRINT = 'impl'
const REVIEW = 'review'
const results = []
const scratch = []

// Private recipe content: it must never reach the Board, and each marker proves it did not.
const MARKERS = Object.freeze({
  prompt: 'PRIVATE-PROMPT-MARKER',
  tools: 'PRIVATE-TOOL-MARKER',
  repository: 'PRIVATE-REPOSITORY-MARKER',
  workspace: '/home/ada/.ssh/id_ed25519',
  credential: 'PRIVATE-CREDENTIAL-MARKER',
})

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
  const dir = await mkdtemp(join(tmpdir(), `manolo-board-assignment-${name}-`))
  scratch.push(dir)
  return dir
}

/** A caller per principal, counting the message writes that actually leave this process. */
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
  call.messagePosts = 0
  const post = call
  call.postMessage = async (...args) => {
    call.messagePosts += 1
    return post(...args)
  }
  return call
}

function catalog({ implInstructions = 'Implement the change. PRIVATE-PROMPT-MARKER', model = 'manolo-default', thinkingLevel = 'medium' } = {}) {
  return {
    blueprints: {
      impl: {
        description: 'Implement a change with the repository tools',
        instructions: implInstructions,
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

// The pilot's public identity allowlist (`server.mjs` derives these identities from a bearer
// token). Publishing compares a pin against it, so a grammar-valid stranger is refused.
const IDENTITIES = Object.freeze({
  agents: Object.freeze(['pilot:user:ada', 'pilot:user:grace']),
  actors: Object.freeze(['pilot:user:ada+impl', 'pilot:user:ada+review', 'pilot:user:grace+impl']),
})

const implPin = (base, agent = 'pilot:user:ada', actor = 'pilot:user:ada+impl') =>
  resolveFixturePin(base, { agent, actor, blueprint: BLUEPRINT })
const reviewPin = (base) =>
  resolveFixturePin(base, { agent: 'pilot:user:ada', actor: 'pilot:user:ada+review', blueprint: REVIEW })

async function privatePlan(call) {
  const ada = await call('ada', 'POST', '/grants', { principals: [{ kind: 'user', userId: 'ada' }], can: { [`${CHANNEL}/`]: 'all' } })
  const grace = await call('ada', 'POST', '/grants', { principals: [{ kind: 'user', userId: 'grace' }], can: { [`${CHANNEL}/`]: ['read', 'post', 'label'] } })
  const deny = await call('ada', 'POST', '/grants', { principals: [{ kind: 'everyone' }], can: { [`${CHANNEL}/`]: [] } })
  const created = await call('ada', 'POST', '/channels', { path: CHANNEL })
  check('access', 'operator grants ada manage, grace read/post/label, and closes the channel to everyone', ada.status === 200 && grace.status === 200 && deny.status === 200 && created.status === 201, `grants ${ada.status}/${grace.status}/${deny.status}, channel ${created.status}`)
}

async function registerV1(call) {
  const answer = await call('ada', 'POST', '/schemas', { name: SCHEMA_NAME, version: SCHEMA_VERSION, description: 'The assignment a Manolo worker pinned for a Board task.', schema: assignmentDefinition() })
  check('schema', 'the versioned v1 assignment schema is registered on the Board', (answer.status === 200 || answer.status === 201) && answer.json.created === true, `${answer.status} created=${answer.json.created}`)
  const again = await call('ada', 'POST', '/schemas', { name: SCHEMA_NAME, version: SCHEMA_VERSION, description: 'The assignment a Manolo worker pinned for a Board task.', schema: assignmentDefinition() })
  check('schema', 'registering the same v1 definition again creates nothing', again.status === 200 && again.json.created === false, `${again.status} created=${again.json.created}`)
}

/**
 * Posts the block the way the pod would: a pin that does not agree with the trusted catalog and
 * identity allowlist is refused locally, and nothing is sent.
 */
async function publish(call, who, taskId, pin, catalog, { id } = {}) {
  const block = assignmentBlockText(pin, { catalog, identities: IDENTITIES })
  if (!block.ok) return { status: 0, json: { error: block }, refused: true }
  return call.postMessage(who, 'POST', '/messages', { re: taskId, text: block.text, ...(id ? { id } : {}) })
}

async function createTask(call, { text, blueprint, for: assignee, id }) {
  return call('ada', 'POST', '/tasks', {
    channel: CHANNEL,
    text,
    labels: blueprintLabel(blueprint),
    ...(assignee ? { for: assignee } : {}),
    ...(id ? { id } : {}),
  })
}

const threadOf = async (call, id) => (await call('ada', 'GET', `/messages/${id}`)).json

const messagesOf = (thread) => [thread.message, ...(thread.replies ?? [])].filter(Boolean)

async function boardDump(call) {
  const channel = await call('ada', 'GET', `/messages?channel=${CHANNEL}&limit=500`)
  const tasks = await call('ada', 'GET', `/tasks?channel=${CHANNEL}&state=all`)
  const threads = []
  for (const summary of tasks.json.tasks ?? []) {
    const root = summary.message?.id
    if (root) threads.push((await call('ada', 'GET', `/messages/${root}`)).json)
  }
  return JSON.stringify([channel.json, tasks.json, ...threads])
}

function containsMarkers(text) {
  return Object.values(MARKERS).filter((marker) => text.includes(marker))
}

// --- publish, filter, deny ------------------------------------------------------------------

async function publishScenario() {
  const dir = await scratchDir('publish')
  const base = catalog()
  const impl = implPin(base)
  const review = reviewPin(base)
  const running = await startBoard({ dir, tokens: newTokens(['ada', 'grace', 'mallory']) })
  try {
    const call = callers(running)
    await privatePlan(call)
    await registerV1(call)
    check('pin', 'two Blueprints under one agent resolve to distinct pins and model profiles', impl.ok && review.ok && impl.pin.agent === review.pin.agent && impl.pin.digest !== review.pin.digest && impl.pin.model.model !== review.pin.model.model, impl.ok && review.ok ? `${impl.pin.assignment.blueprint}/${impl.pin.model.model} vs ${review.pin.assignment.blueprint}/${review.pin.model.model}` : impl.code ?? review.code)

    const a = await createTask(call, { text: 'implement the change', blueprint: BLUEPRINT, for: 'pilot:user:ada+impl' })
    const b = await createTask(call, { text: 'review the change', blueprint: REVIEW, for: 'pilot:user:ada+review' })
    check('tasks', 'two concurrent tasks are filed under two Blueprint labels by the same agent', a.status === 201 && b.status === 201 && a.json.task?.task?.owner === 'pilot:user:ada' && b.json.task?.task?.owner === 'pilot:user:ada' && a.json.task?.labels?.[BLUEPRINT_LABEL] === BLUEPRINT && b.json.task?.labels?.[BLUEPRINT_LABEL] === REVIEW, `${a.status}/${b.status} ${a.json.task?.task?.owner}/${b.json.task?.task?.owner}`)
    const taskA = a.json.task
    const taskB = b.json.task
    check('tasks', 'the assignment names a profile of the owning person, and the lead is not implied', taskA.task?.for === 'pilot:user:ada+impl' && taskB.task?.for === 'pilot:user:ada+review' && taskA.task?.claim === null && taskB.task?.claim === null, `${taskA.task?.for} / ${taskB.task?.for}`)

    const publishedA = await publish(call, 'ada', taskA.id, impl.pin, base, { id: 'assignment-impl-1' })
    const publishedB = await publish(call, 'ada', taskB.id, review.pin, base, { id: 'assignment-review-1' })
    const blockA = publishedA.json.message?.blocks?.[0]
    const blockDataA = Object.fromEntries(Object.entries(impl.pin).filter(([key]) => key !== 'digest'))
    check('metadata', 'ada publishes a v1 assignment block on each task thread', publishedA.status === 201 && publishedB.status === 201 && blockA?.schema === SCHEMA_NAME && blockA?.version === SCHEMA_VERSION, `${publishedA.status}/${publishedB.status} ${blockA?.schema}@${blockA?.version}`)
    check('metadata', 'the block reads back exactly what the pod pinned, and only allowlisted keys', canonical(blockA?.data) === canonical(blockDataA) && Object.keys(blockA?.data ?? {}).sort().join(',') === 'actor,agent,assignment,model,version', canonical(blockA?.data))

    const threadA = await threadOf(call, taskA.id)
    const threadB = await threadOf(call, taskB.id)
    const displayA = composeAssignmentDisplay({ root: threadA.message, messages: messagesOf(threadA), pin: impl.pin })
    const displayB = composeAssignmentDisplay({ root: threadB.message, messages: messagesOf(threadB), pin: review.pin })
    check('display', 'ada reads her own report as consistent, with the pinned blueprint, revisions and model', displayA.reported.status === 'consistent' && displayA.assignment.blueprint === BLUEPRINT && displayA.assignment.catalogRevision === impl.pin.assignment.catalogRevision && displayA.assignment.revision === impl.pin.assignment.revision && displayA.assignment.model.model === 'manolo-default', `${displayA.reported.status} ${displayA.assignment.blueprint} ${displayA.assignment.model.model}`)
    check('display', 'the second task keeps the same agent identity with a different Blueprint, revision and model', displayB.reported.status === 'consistent' && displayB.assignment.agent === displayA.assignment.agent && displayB.assignment.blueprint === REVIEW && displayB.assignment.model.model === 'manolo-review' && displayB.assignment.revision !== displayA.assignment.revision, `${displayB.assignment.blueprint} ${displayB.assignment.model.model}`)
    check('display', 'the trusted lead is empty before any claim, so lead and assignment stay separate facts', displayA.lead.actor === null && displayA.assignment.actor === 'pilot:user:ada+impl', JSON.stringify(displayA.lead))

    const implFilter = await call('grace', 'GET', `/tasks?channel=${CHANNEL}&label=${encodeURIComponent(`${BLUEPRINT_LABEL}=${BLUEPRINT}`)}&state=all`)
    const reviewFilter = await call('grace', 'GET', `/tasks?channel=${CHANNEL}&label=${encodeURIComponent(`${BLUEPRINT_LABEL}=${REVIEW}`)}&state=all`)
    const implIds = (implFilter.json.tasks ?? []).map((summary) => summary.message?.id)
    const reviewIds = (reviewFilter.json.tasks ?? []).map((summary) => summary.message?.id)
    check('filter', 'a member filters shared work by the Blueprint label, and each label names its own task', implFilter.status === 200 && reviewFilter.status === 200 && implIds.length === 1 && implIds[0] === taskA.id && reviewIds.length === 1 && reviewIds[0] === taskB.id, `impl ${implIds.join(',')} review ${reviewIds.join(',')}`)
    check('filter', 'filtering does not read the metadata block: a label alone is enough', implFilter.json.tasks?.[0]?.message?.text === 'implement the change' && implFilter.json.tasks?.[0]?.replies === 1 && (implFilter.json.tasks?.[0]?.message?.blocks ?? []).length === 0, `text ${implFilter.json.tasks?.[0]?.message?.text}, replies ${implFilter.json.tasks?.[0]?.replies}`)

    const deniedList = await call('mallory', 'GET', `/tasks?channel=${CHANNEL}&state=all`)
    const deniedReadA = await call('mallory', 'GET', `/messages/${taskA.id}`)
    const trustedBlock = assignmentBlockText(impl.pin, { catalog: base, identities: IDENTITIES })
    const deniedReply = await call('mallory', 'POST', '/messages', { re: taskA.id, text: trustedBlock.text })
    const deniedWrite = await call('mallory', 'POST', '/messages', { channel: CHANNEL, text: trustedBlock.text })
    check('access', 'a non-member lists no task, reads nothing by id and cannot publish metadata', deniedList.status === 200 && (deniedList.json.tasks ?? []).length === 0 && deniedReadA.status === 404 && deniedReply.status === 404 && deniedWrite.status === 403, `list 0/${deniedList.status}, read ${deniedReadA.status}, reply ${deniedReply.status}, write ${deniedWrite.status}`)
    check('access', 'the non-member is told no board content in the refusal', deniedReadA.json.error?.code === 'message_not_found' && deniedReply.json.error?.code === 'message_not_found' && deniedWrite.json.error?.code === 'forbidden', `${deniedReadA.json.error?.code}/${deniedReply.json.error?.code}/${deniedWrite.json.error?.code}`)

    const dump = await boardDump(call)
    const leaked = containsMarkers(dump)
    check('privacy', 'no prompt, tool marker, repository marker, path or credential reaches any Board read', leaked.length === 0, leaked.length === 0 ? 'none of the five markers' : `leaked: ${leaked.join(', ')}`)
    const blocksOnBoard = [threadA, threadB].flatMap(messagesOf).flatMap((message) => message.blocks ?? [])
    check('privacy', 'the only structured payload on the two tasks is the v1 assignment block', blocksOnBoard.length === 2 && blocksOnBoard.every((block) => block.schema === SCHEMA_NAME && block.version === SCHEMA_VERSION), `${blocksOnBoard.length} block(s): ${blocksOnBoard.map((block) => `${block.schema}@${block.version}`).join(', ')}`)
    check('privacy', 'the Blueprint label is readable as a filter and is not a `board.` label', dump.includes(`\"${BLUEPRINT_LABEL}\":\"${BLUEPRINT}\"`) && !Object.hasOwn(threadA.message.labels ?? {}, `board.${BLUEPRINT_LABEL}`), `${BLUEPRINT_LABEL}=${BLUEPRINT}`)
    check('privacy', 'the public block has no prompt, tools, repository, workspace or credential field', !/"(instructions|prompt|tools|repository|workspace|credential|token)"/.test(JSON.stringify(blockA?.data)), JSON.stringify(blockA?.data))

    check('label', 'a label value is not a Blueprint revision and cannot carry private text', blueprintFromLabels({ [BLUEPRINT_LABEL]: 'impl PRIVATE-PROMPT-MARKER' }) === null, blueprintFromLabels({ [BLUEPRINT_LABEL]: 'impl PRIVATE-PROMPT-MARKER' }))
  } finally {
    await running.close()
  }
}

// --- lead versus assignment, and a takeover ------------------------------------------------

async function leadScenario() {
  const dir = await scratchDir('lead')
  const base = catalog()
  const impl = implPin(base)
  const graceImpl = implPin(base, 'pilot:user:grace', 'pilot:user:grace+impl')
  const running = await startBoard({ dir, tokens: newTokens(['ada', 'grace', 'mallory']) })
  try {
    const call = callers(running)
    await privatePlan(call)
    await registerV1(call)
    const filed = await createTask(call, { text: 'take over the change', blueprint: BLUEPRINT, for: 'pilot:user:ada+impl' })
    const task = filed.json.task
    await publish(call, 'ada', task.id, impl.pin, base)

    const claim = await call('ada', 'POST', `/tasks/${task.id}/claim`, { lease: 300 }, { 'x-board-profile': 'impl' })
    check('lead', 'the assigned profile claims the task, so the lead names that actor', claim.status === 200 && claim.json.task?.task?.claim?.actor === 'pilot:user:ada+impl', `${claim.status} ${claim.json.task?.task?.claim?.actor}`)
    let thread = await threadOf(call, task.id)
    let display = composeAssignmentDisplay({ root: thread.message, messages: messagesOf(thread), pin: impl.pin })
    check('lead', 'lead and assignment are reported as separate facts even when they name the same actor', display.lead.actor === 'pilot:user:ada+impl' && display.assignment.actor === 'pilot:user:ada+impl' && display.lead.epoch === 1, `${display.lead.actor} epoch ${display.lead.epoch}`)

    const lead = claim.json.claim
    check('lead', 'the owner releases the claim and returns the task to the pool', (await call('ada', 'POST', `/tasks/${task.id}/release`, { epoch: lead.epoch, token: lead.token }, { 'x-board-profile': 'impl' })).status === 200 && (await call('ada', 'POST', `/tasks/${task.id}/assign`, { for: null })).status === 200)

    const takeover = await call('grace', 'POST', `/tasks/${task.id}/claim`, { lease: 300 })
    thread = await threadOf(call, task.id)
    display = composeAssignmentDisplay({ root: thread.message, messages: messagesOf(thread), pin: impl.pin })
    check('lead', 'a second person takes the lead; the trusted assignment still names the filed Blueprint and actor', takeover.status === 200 && display.lead.actor === 'pilot:user:grace' && display.assignment.actor === 'pilot:user:ada+impl' && display.assignment.blueprint === BLUEPRINT, `${takeover.status} lead ${display.lead.actor}, assignment ${display.assignment.actor}`)
    check('lead', 'the filing label and the published report still agree after the takeover', display.label.status === 'consistent' && display.reported.status === 'consistent', `${display.label.status}/${display.reported.status}`)

    const reply = await call('grace', 'POST', '/messages', { re: task.id, text: 'I can take this from here' })
    const afterReply = await threadOf(call, task.id)
    const afterDisplay = composeAssignmentDisplay({ root: afterReply.message, messages: messagesOf(afterReply), pin: impl.pin })
    check('lead', 'a contributor reply does not change the lead, the assignment or the report', reply.status === 201 && afterReply.message.task?.claim?.actor === 'pilot:user:grace' && afterDisplay.reported.status === 'consistent' && afterDisplay.assignment.revision === impl.pin.assignment.revision, `${afterReply.message.task?.state} ${afterReply.message.task?.claim?.actor}`)

    // Grace's own worker pins its own agent/actor under the same Blueprint and reports it on the
    // shared thread: the block is per agent, and ada's reader must not merge it.
    const gracePost = await publish(call, 'grace', task.id, graceImpl.pin, base)
    thread = await threadOf(call, task.id)
    const adaRead = composeAssignmentDisplay({ root: thread.message, messages: messagesOf(thread), pin: impl.pin })
    const graceRead = composeAssignmentDisplay({ root: thread.message, messages: messagesOf(thread), pin: graceImpl.pin })
    check('identity', 'each agent reads only its own agent block and reports the other as another agent', gracePost.status === 201 && adaRead.reported.status === 'consistent' && adaRead.reported.otherAgent === 1 && graceRead.reported.status === 'consistent' && graceRead.assignment.actor === 'pilot:user:grace+impl', `ada ${adaRead.reported.status}/other ${adaRead.reported.otherAgent}, grace ${graceRead.assignment.actor}`)
    check('identity', 'the same Blueprint keeps the same recipe under two agents, with different actors', adaRead.assignment.revision === graceRead.assignment.revision && adaRead.assignment.actor !== graceRead.assignment.actor, `${adaRead.assignment.actor} / ${graceRead.assignment.actor}`)

    const finalThread = await threadOf(call, task.id)
    const final = composeAssignmentDisplay({ root: finalThread.message, messages: messagesOf(finalThread), pin: impl.pin })
    check('authority', 'the contribution left the Board lead and the trusted pin unchanged', final.lead.actor === 'pilot:user:grace' && final.assignment.digest === impl.pin.digest, `${final.lead.actor} ${final.assignment.digest.slice(0, 12)}`)
  } finally {
    await running.close()
  }
}

// --- forgery: labels, blocks, versions, private data, replay -------------------------------

async function forgeScenario() {
  const dir = await scratchDir('forge')
  const base = catalog()
  const impl = implPin(base)
  const review = reviewPin(base)
  const running = await startBoard({ dir, tokens: newTokens(['ada', 'grace', 'mallory']) })
  try {
    const call = callers(running)
    await privatePlan(call)
    await registerV1(call)
    const filed = await createTask(call, { text: 'guard the pin', blueprint: BLUEPRINT, for: 'pilot:user:ada+impl' })
    const task = filed.json.task
    await publish(call, 'ada', task.id, impl.pin, base, { id: 'assignment-guard-1' })
    const firstThread = await threadOf(call, task.id)
    const before = composeAssignmentDisplay({ root: firstThread.message, messages: messagesOf(firstThread), pin: impl.pin })
    const beforeVerified = verifyPinnedAssignment(impl.pin, base, IDENTITIES)
    check('authority', 'the baseline pin agrees with the trusted catalog and identity allowlist', beforeVerified.ok === true && beforeVerified.pin.digest === impl.pin.digest, beforeVerified.ok ? beforeVerified.pin.model.model : beforeVerified.code)

    const relabel = await call('grace', 'POST', `/messages/${task.id}/labels`, { set: { [BLUEPRINT_LABEL]: REVIEW } })
    const implAfter = await call('grace', 'GET', `/tasks?channel=${CHANNEL}&label=${encodeURIComponent(`${BLUEPRINT_LABEL}=${BLUEPRINT}`)}&state=all`)
    const reviewAfter = await call('grace', 'GET', `/tasks?channel=${CHANNEL}&label=${encodeURIComponent(`${BLUEPRINT_LABEL}=${REVIEW}`)}&state=all`)
    const relabelThread = await threadOf(call, task.id)
    const relabelDisplay = composeAssignmentDisplay({ root: relabelThread.message, messages: messagesOf(relabelThread), pin: impl.pin })
    check('forgery', 'a member can edit the Blueprint label, and the filter follows the label', relabel.status === 200 && (implAfter.json.tasks ?? []).length === 0 && (reviewAfter.json.tasks ?? []).map((one) => one.message?.id).includes(task.id), `impl ${(implAfter.json.tasks ?? []).length}, review ${(reviewAfter.json.tasks ?? []).length}`)
    check('forgery', 'the edited label is reported as divergent and never becomes the trusted Blueprint', relabelDisplay.label.status === 'divergent' && relabelDisplay.label.reported === REVIEW && relabelDisplay.assignment.blueprint === BLUEPRINT, `${relabelDisplay.label.status}: ${relabelDisplay.label.reported} vs ${relabelDisplay.assignment.blueprint}`)

    const trustedData = Object.fromEntries(Object.entries(impl.pin).filter(([key]) => key !== 'digest'))
    // A hostile member does not use this pod's writer: it posts a structurally valid block with
    // another revision, another model and a digest it recomputed itself. The Board accepts it,
    // and the digest proves nothing - only the trusted catalog comparison makes it divergent.
    const forgedData = {
      ...trustedData,
      assignment: { ...trustedData.assignment, revision: review.pin.assignment.revision, catalogRevision: review.pin.assignment.catalogRevision },
      model: { ...review.pin.model },
    }
    const forged = { ...forgedData, digest: digestOf(forgedData) }
    const forgedPost = await call('grace', 'POST', '/messages', { re: task.id, text: '```json#' + SCHEMA_ID + '\n' + JSON.stringify(forgedData) + '\n```' })
    const forgedThread = await threadOf(call, task.id)
    const forgedDisplay = composeAssignmentDisplay({ root: forgedThread.message, messages: messagesOf(forgedThread), pin: impl.pin })
    check('forgery', 'the Board accepts a member-posted block naming ada with another revision and model', forgedPost.status === 201 && forgedDisplay.reported.status === 'divergent', `${forgedPost.status} ${forgedDisplay.reported.status}`)
    check('forgery', 'the divergent report names the forged fields, and the trusted ones do not move', forgedDisplay.reported.fields.includes('assignment.revision') && forgedDisplay.reported.fields.includes('model.model') && forgedDisplay.assignment.revision === impl.pin.assignment.revision && forgedDisplay.assignment.model.model === 'manolo-default', `${forgedDisplay.reported.fields.join(',')} trusted ${forgedDisplay.assignment.revision.slice(0, 12)}`)

    // The same forged pin through this pod's writer is refused locally: a recomputed digest is
    // not agreement with the catalog, and the published model must be the profile's own.
    const forgedThroughWriter = await publish(call, 'grace', task.id, forged, base)
    const modelOnlyForge = { ...trustedData, model: { ...review.pin.model } }
    const modelOnly = { ...modelOnlyForge, digest: digestOf(modelOnlyForge) }
    const modelOnlyThroughWriter = await publish(call, 'grace', task.id, modelOnly, base)
    check('forgery', 'this pod refuses a forged model even when the forger recomputed the digest', forgedThroughWriter.refused && forgedThroughWriter.json.error?.code === 'pinned_revision_unavailable' && modelOnlyThroughWriter.refused && modelOnlyThroughWriter.json.error?.code === 'pinned_model_mismatch' && modelOnlyThroughWriter.json.error?.field === 'model.profile', `${forgedThroughWriter.json.error?.code}/${modelOnlyThroughWriter.json.error?.code} ${modelOnlyThroughWriter.json.error?.field ?? ''}`)
    check('authority', 'the forged-model refusal names the mismatched field and catalog profile, never an untrusted or private value', modelOnlyThroughWriter.json.error?.field === 'model.profile' && modelOnlyThroughWriter.json.error?.observed === 'standard' && !Object.hasOwn(modelOnlyThroughWriter.json.error ?? {}, 'requested') && !JSON.stringify(modelOnlyThroughWriter.json).includes('PRIVATE-'), `${modelOnlyThroughWriter.json.error?.field} observed ${modelOnlyThroughWriter.json.error?.observed}`)

    // A byte-identical copy posted by another person is still not "consistent": authorship is
    // one of the compared facts, and no report is authority either way. A fresh task isolates the
    // copy so the disagreement is authorship and nothing else.
    const copyFiling = await createTask(call, { text: 'a copy on its own thread', blueprint: BLUEPRINT })
    const copy = await publish(call, 'grace', copyFiling.json.task.id, impl.pin, base)
    const copyThread = await threadOf(call, copyFiling.json.task.id)
    const copyDisplay = composeAssignmentDisplay({ root: copyThread.message, messages: messagesOf(copyThread), pin: impl.pin })
    check('forgery', 'a foreign author posting an identical block is divergent on authorship alone', copy.status === 201 && copyDisplay.reported.status === 'divergent' && canonical(copyDisplay.reported.fields) === canonical(['author']) && copyDisplay.assignment.digest === impl.pin.digest, `${copyDisplay.reported.fields.join(',')}`)

    const messagesBefore = (await threadOf(call, task.id)).replies?.length ?? 0
    const leadBlock = assignmentBlockText(impl.pin, { catalog: base, identities: IDENTITIES })
    check('metadata', 'the trusted writer serialises the pin only after the catalog and identity check', leadBlock.ok === true && JSON.parse(leadBlock.text.split('\n')[1]).agent === 'pilot:user:ada', leadBlock.ok ? 'serialised after verification' : leadBlock.code)
    const leadField = await call('grace', 'POST', '/messages', {
      re: task.id,
      text: '```json#' + SCHEMA_ID + '\n' + JSON.stringify({ ...JSON.parse(leadBlock.text.split('\n')[1]), lead: 'pilot:user:grace' }) + '\n```',
    })
    const versionBlock = await call('grace', 'POST', '/messages', {
      re: task.id,
      text: '```json#' + SCHEMA_ID + '\n' + JSON.stringify({ ...JSON.parse(leadBlock.text.split('\n')[1]), version: 2 }) + '\n```',
    })
    const messagesAfterRefused = (await threadOf(call, task.id)).replies?.length ?? 0
    check('forgery', 'a block with a lead/claim field is refused by the Board schema', leadField.status === 400 && leadField.json.error?.code === 'invalid_block', `${leadField.status} ${leadField.json.error?.code}`)
    check('forgery', 'a v1 block claiming version 2 is refused by the Board schema', versionBlock.status === 400 && versionBlock.json.error?.code === 'invalid_block', `${versionBlock.status} ${versionBlock.json.error?.code}`)
    check('forgery', 'neither refused write added a message', messagesAfterRefused === messagesBefore, `${messagesBefore} -> ${messagesAfterRefused}`)

    // The Board can hold a newer version written by a newer worker. This pilot refuses to read it
    // as v1 rather than guessing at its meaning.
    const v2 = { ...assignmentDefinition(), properties: { ...assignmentDefinition().properties, version: { const: 2 }, teammate: { type: 'string', minLength: 1, maxLength: 64 } } }
    v2.required = [...v2.required, 'teammate']
    const registeredV2 = await call('ada', 'POST', '/schemas', { name: SCHEMA_NAME, version: 2, description: 'A newer assignment shape this pilot does not read.', schema: v2 })
    const v2Post = await call('grace', 'POST', '/messages', { re: task.id, text: '```json#' + SCHEMA_NAME + '@2\n' + JSON.stringify({ ...JSON.parse(leadBlock.text.split('\n')[1]), version: 2, teammate: 'pilot:user:grace' }) + '\n```' })
    const v2Thread = await threadOf(call, task.id)
    const v2Display = composeAssignmentDisplay({ root: v2Thread.message, messages: messagesOf(v2Thread), pin: impl.pin })
    check('version', 'a newer schema version can be written on the Board, but this pilot reports it as unsupported', (registeredV2.status === 200 || registeredV2.status === 201) && v2Post.status === 201 && v2Display.reported.unsupported === 1, `${registeredV2.status}/${v2Post.status} unsupported=${v2Display.reported.unsupported}`)
    check('version', 'the unsupported block never changes the trusted assignment', v2Display.assignment.revision === impl.pin.assignment.revision && v2Display.assignment.digest === impl.pin.digest, `${v2Display.assignment.revision.slice(0, 12)} = ${impl.pin.assignment.revision.slice(0, 12)}`)

    const quoted = '````text\n```json#' + SCHEMA_ID + '\n' + JSON.stringify(JSON.parse(leadBlock.text.split('\n')[1])) + '\n```\n````'
    const quotedPost = await call('grace', 'POST', '/messages', { re: task.id, text: quoted })
    check('forgery', 'a fence inside a longer fence is text, not a block, and is never read as metadata', quotedPost.status === 201 && (quotedPost.json.message?.blocks ?? []).length === 0, `${quotedPost.status} blocks=${(quotedPost.json.message?.blocks ?? []).length}`)

    // A value that passes the Board's structural schema but is not a pin this pod can verify is
    // refused before any request is made.
    const postsBeforeInvalid = call.messagePosts
    const badPin = await publish(call, 'ada', task.id, { ...impl.pin, assignment: { ...impl.pin.assignment, revision: 'not-a-revision' } }, base)
    const extraPin = await publish(call, 'ada', task.id, { ...impl.pin, path: MARKERS.workspace }, base)
    const secretPin = await publish(call, 'ada', task.id, { ...impl.pin, model: { ...impl.pin.model, model: 'sk-test-token-marker' } }, base)
    // The review's leak: `sk-` behind a prefix passed the old leading anchor, validated, verified
    // and serialised. It is refused now - on shape and, even if it were shaped like a model, on
    // the catalog comparison.
    const prefixedSecret = { ...impl.pin, model: { ...impl.pin.model, model: 'provider/sk-test-token-marker' } }
    const prefixedSecretPin = await publish(call, 'ada', task.id, prefixedSecret, base)
    check('privacy', 'a malformed revision, a private field and credential-shaped model ids are refused before any write', badPin.refused && badPin.json.error?.code === 'invalid_field' && extraPin.refused && extraPin.json.error?.code === 'unknown_field' && secretPin.refused && secretPin.json.error?.code === 'invalid_field' && prefixedSecretPin.refused && prefixedSecretPin.json.error?.code === 'invalid_field', `${badPin.json.error?.code}/${extraPin.json.error?.code}/${secretPin.json.error?.code}/${prefixedSecretPin.json.error?.code}`)
    check('privacy', 'those four refusals made no Board request at all', call.messagePosts === postsBeforeInvalid, `${postsBeforeInvalid} -> ${call.messagePosts}`)
    check('privacy', 'the refusal never echoes the rejected value', !JSON.stringify([badPin.json, extraPin.json, secretPin.json, prefixedSecretPin.json]).includes('sk-test-token-marker'), 'marker absent')

    // An off-catalog model in an otherwise valid pin is refused by the catalog comparison, not
    // by the credential shape, so a value this file never thought of is still not published or echoed.
    const offCatalogData = { ...trustedData, model: { ...trustedData.model, model: 'vendor/other-model' } }
    const offCatalog = { ...offCatalogData, digest: digestOf(offCatalogData) }
    const offCatalogPin = await publish(call, 'ada', task.id, offCatalog, base)
    check('privacy', 'an off-catalog model id is refused by the trusted catalog, not only by a credential pattern', offCatalogPin.refused && offCatalogPin.json.error?.code === 'pinned_model_mismatch', offCatalogPin.json.error?.code)
    const tokenLikeModelData = { ...trustedData, model: { ...trustedData.model, model: 'ghp_secretToken123456' } }
    const tokenLikeModel = { ...tokenLikeModelData, digest: digestOf(tokenLikeModelData) }
    const tokenLikeVerified = verifyPinnedAssignment(tokenLikeModel, base, IDENTITIES)
    const tokenLikePublished = await publish(call, 'ada', task.id, tokenLikeModel, base)
    check('privacy', 'pinned_model_mismatch never echoes an untrusted token-like model id', tokenLikeVerified.ok === false && tokenLikeVerified.code === 'pinned_model_mismatch' && tokenLikePublished.refused && !JSON.stringify(tokenLikeVerified).includes('ghp_secretToken123456') && !JSON.stringify(tokenLikePublished).includes('ghp_secretToken123456'), `${tokenLikeVerified.code} observed ${tokenLikeVerified.observed}`)

    const pathBlock = await call('grace', 'POST', '/messages', {
      re: task.id,
      text: '```json#' + SCHEMA_ID + '\n' + JSON.stringify({ ...JSON.parse(leadBlock.text.split('\n')[1]), path: MARKERS.workspace }) + '\n```',
    })
    check('privacy', 'a direct post with a path field is refused by the Board schema', pathBlock.status === 400 && pathBlock.json.error?.code === 'invalid_block', `${pathBlock.status} ${pathBlock.json.error?.code}`)

    const replay = await publish(call, 'ada', task.id, impl.pin, base, { id: 'assignment-guard-1' })
    const replayThread = await threadOf(call, task.id)
    const guardPosts = (replayThread.replies ?? []).filter((message) => message.id === replay.json.message?.id)
    check('replay', 'replaying the filing with the same id returns the same message, not a second report', replay.status === 201 && guardPosts.length === 1, `${replay.status} ${replay.json.message?.id}`)

    const afterThread = await threadOf(call, task.id)
    const after = composeAssignmentDisplay({ root: afterThread.message, messages: messagesOf(afterThread), pin: impl.pin })
    const afterVerified = verifyPinnedAssignment(impl.pin, base, IDENTITIES)
    check('authority', 'every forgery leaves the trusted pin byte-identical and still catalog-agreeing', after.assignment.digest === before.assignment.digest && afterVerified.ok === true && afterVerified.pin.digest === impl.pin.digest && beforeVerified.ok === true, `${before.assignment.digest.slice(0, 16)} -> ${after.assignment.digest.slice(0, 16)}`)
    check('authority', 'the Board keeps the forged posts, so the disagreement is visible rather than erased', after.reported.status === 'divergent' && after.reported.count >= 2, `status ${after.reported.status}, ${after.reported.count} matching-agent blocks`)

    const dump = await boardDump(call)
    const leaked = containsMarkers(dump)
    check('privacy', 'after every attempted forgery and private write, no private marker is on the Board', leaked.length === 0, leaked.length === 0 ? 'none of the five markers' : `leaked: ${leaked.join(', ')}`)
  } finally {
    await running.close()
  }
}

// --- two workers, a post-pin bundle edit, and the no-substitution rule ----------------------

async function workersScenario() {
  const base = catalog()
  const impl = implPin(base)
  if (!impl.ok) {
    check('workers', 'the baseline pin resolves', false, impl.code)
    return
  }
  const pinnedRequested = resolveFixturePin(base, { agent: 'pilot:user:ada', actor: 'pilot:user:ada+impl', blueprint: BLUEPRINT, catalogRevision: impl.pin.assignment.catalogRevision })
  check('workers', 'a request naming the in-force catalog revision pins exactly that revision', pinnedRequested.ok && pinnedRequested.pin.digest === impl.pin.digest, pinnedRequested.ok ? pinnedRequested.pin.assignment.catalogRevision : pinnedRequested.code)
  check('workers', 'a malformed requested revision is refused without a pin', (() => { const one = resolveFixturePin(base, { agent: 'pilot:user:ada', actor: 'pilot:user:ada+impl', blueprint: BLUEPRINT, catalogRevision: 'abc' }); return !one.ok && one.code === 'invalid_blueprint_revision' })())
  check('workers', 'a Blueprint this worker does not have is refused, never approximated', (() => { const one = resolveFixturePin(base, { agent: 'pilot:user:ada', actor: 'pilot:user:ada+impl', blueprint: 'deploy' }); return !one.ok && one.code === 'blueprint_not_in_catalog' })())

  const otherWorker = catalog({ implInstructions: 'Implement the change on the other worker. PRIVATE-PROMPT-MARKER' })
  const otherRevision = resolveFixturePin(otherWorker, { agent: 'pilot:user:ada', actor: 'pilot:user:ada+impl', blueprint: BLUEPRINT })
  const refused = verifyPinnedAssignment(impl.pin, otherWorker, IDENTITIES)
  check('workers', 'a second worker with a different recipe cannot serve the first worker’s pin', otherRevision.ok && refused.ok === false && refused.code === 'pinned_revision_unavailable' && refused.requested === impl.pin.assignment.catalogRevision && refused.observed === otherRevision.pin.assignment.catalogRevision, `${refused.code} requested ${String(refused.requested).slice(0, 12)} observed ${String(refused.observed).slice(0, 12)}`)
  check('workers', 'the second worker refuses the pin instead of substituting its own revision', refused.ok === false && refused.code === 'pinned_revision_unavailable', refused.code)
  check('workers', 'the refusal carries hashes and the Blueprint id, never a prompt, path or credential', !JSON.stringify(refused).includes('PRIVATE-') && !JSON.stringify(refused).includes('/home/') && refused.blueprint === BLUEPRINT, JSON.stringify(refused).slice(0, 200))

  const staleRequest = resolveFixturePin(otherWorker, { agent: 'pilot:user:ada', actor: 'pilot:user:ada+impl', blueprint: BLUEPRINT, catalogRevision: impl.pin.assignment.catalogRevision })
  check('workers', 'a filing that requests the old catalog revision gets an actionable mismatch refusal', staleRequest.ok === false && staleRequest.code === 'blueprint_revision_mismatch' && staleRequest.requested === impl.pin.assignment.catalogRevision && staleRequest.observed === otherRevision.pin.assignment.catalogRevision, staleRequest.code)

  const repinned = resolveFixturePin(otherWorker, { agent: 'pilot:user:ada', actor: 'pilot:user:ada+impl', blueprint: BLUEPRINT })
  check('workers', 'a new filing on the updated worker pins a new revision, and is a different task pin', repinned.ok && repinned.pin.digest !== impl.pin.digest, repinned.ok ? repinned.pin.assignment.revision.slice(0, 12) : repinned.code)
  const oldRefusedNow = verifyPinnedAssignment(impl.pin, otherWorker, IDENTITIES)
  check('workers', 'the old task does not drift to the new revision even after the bundle update', oldRefusedNow.ok === false && oldRefusedNow.code === 'pinned_revision_unavailable' && verifyPinnedAssignment(impl.pin, base, IDENTITIES).ok === true, oldRefusedNow.code)

  const profileChanged = catalog({ model: 'manolo-next', thinkingLevel: 'high' })
  const profileRefusal = verifyPinnedAssignment(impl.pin, profileChanged, IDENTITIES)
  check('workers', 'a profile change after pinning is refused by the resolved revision too', profileRefusal.ok === false && profileRefusal.code === 'pinned_revision_unavailable' && profileRefusal.requested === impl.pin.assignment.revision && profileRefusal.observed !== profileRefusal.requested, profileRefusal.code)

  // The review's second finding: a pin whose model is swapped and whose digest is recomputed
  // used to verify - and admit - against a catalog that resolves a different model. The model
  // block is now compared to the catalog's own resolution.
  const swappedData = { ...impl.pin, model: { ...impl.pin.model, model: 'manolo-review' } }
  const swapped = { ...Object.fromEntries(Object.entries(swappedData).filter(([key]) => key !== 'digest')), digest: digestOf(Object.fromEntries(Object.entries(swappedData).filter(([key]) => key !== 'digest'))) }
  const swappedRefusal = verifyPinnedAssignment(swapped, base, IDENTITIES)
  check('workers', 'a swapped model with a recomputed digest is refused against an unchanged catalog', swappedRefusal.ok === false && swappedRefusal.code === 'pinned_model_mismatch' && swappedRefusal.field === 'model.model' && !Object.hasOwn(swappedRefusal, 'requested') && swappedRefusal.observed === 'manolo-default', `${swappedRefusal.code} ${swappedRefusal.field ?? ''}`)
  const swappedLevel = { ...impl.pin, model: { ...impl.pin.model, thinkingLevel: 'high' } }
  const swappedLevelRefusal = verifyPinnedAssignment({ ...Object.fromEntries(Object.entries(swappedLevel).filter(([key]) => key !== 'digest')), digest: digestOf(Object.fromEntries(Object.entries(swappedLevel).filter(([key]) => key !== 'digest'))) }, base, IDENTITIES)
  check('workers', 'a swapped thinking level with a recomputed digest is refused too', swappedLevelRefusal.ok === false && swappedLevelRefusal.code === 'pinned_model_mismatch' && swappedLevelRefusal.field === 'model.thinkingLevel', `${swappedLevelRefusal.code} ${swappedLevelRefusal.field ?? ''}`)
  const swappedProfileData = { ...impl.pin, model: { ...impl.pin.model, profile: 'review' } }
  const swappedProfile = { ...Object.fromEntries(Object.entries(swappedProfileData).filter(([key]) => key !== 'digest')), digest: digestOf(Object.fromEntries(Object.entries(swappedProfileData).filter(([key]) => key !== 'digest'))) }
  const swappedProfileRefusal = verifyPinnedAssignment(swappedProfile, base, IDENTITIES)
  check('workers', 'a swapped profile name with a recomputed digest is refused too', swappedProfileRefusal.ok === false && swappedProfileRefusal.code === 'pinned_model_mismatch' && swappedProfileRefusal.field === 'model.profile', `${swappedProfileRefusal.code} ${swappedProfileRefusal.field ?? ''}`)

  // The identity allowlist is the other half: a pin naming a stranger is not trusted, a pin
  // verified without an allowlist is not trusted, and an actor must belong to its agent.
  const crossActorResolve = resolveFixturePin(base, { agent: 'pilot:user:ada', actor: 'pilot:user:grace+impl', blueprint: BLUEPRINT })
  const crossActorData = { ...Object.fromEntries(Object.entries(impl.pin).filter(([key]) => key !== 'digest')), actor: 'pilot:user:grace+impl' }
  const crossActorPin = { ...crossActorData, digest: digestOf(crossActorData) }
  const crossActorVerify = verifyPinnedAssignment(crossActorPin, base, IDENTITIES)
  const crossActorBlock = assignmentBlockText(crossActorPin, { catalog: base, identities: IDENTITIES })
  check('workers', 'an actor belonging to another agent is refused at resolution, verification, and serialization', crossActorResolve.ok === false && crossActorResolve.code === 'invalid_actor' && crossActorVerify.ok === false && crossActorVerify.code === 'invalid_field' && crossActorVerify.field === 'actor' && crossActorVerify.rule === 'actor_agent_mismatch' && crossActorBlock.ok === false && crossActorBlock.code === 'invalid_field' && crossActorBlock.rule === 'actor_agent_mismatch', `${crossActorResolve.code}/${crossActorVerify.rule}/${crossActorBlock.rule}`)
  const stranger = implPin(base, 'pilot:user:eve', 'pilot:user:eve+impl')
  const strangerRefusal = stranger.ok ? verifyPinnedAssignment(stranger.pin, base, IDENTITIES) : stranger
  check('workers', 'a grammar-valid identity outside the allowlist is not trusted', strangerRefusal.ok === false && strangerRefusal.code === 'agent_not_trusted' && !JSON.stringify(strangerRefusal).includes('eve'), strangerRefusal.code)
  const noAllowlist = verifyPinnedAssignment(impl.pin, base)
  check('workers', 'a verification with no identity allowlist is refused, not assumed', noAllowlist.ok === false && noAllowlist.code === 'identity_allowlist_missing', noAllowlist.code)

  const tampered = { ...impl.pin, assignment: { ...impl.pin.assignment, revision: 'b'.repeat(64) } }
  check('workers', 'a pin whose content no longer matches its digest is refused', (() => { const one = verifyPinnedAssignment(tampered, base, IDENTITIES); return one.ok === false && one.code === 'pin_integrity_failed' })())
}

// --- no admission, no dispatch: verification is not an admitted execution ------------------

async function boundaryScenario() {
  const dir = await scratchDir('boundary')
  const base = catalog()
  const impl = implPin(base)
  const running = await startBoard({ dir, tokens: newTokens(['ada', 'grace', 'mallory']) })
  try {
    const call = callers(running)
    await privatePlan(call)
    await registerV1(call)
    const filed = await createTask(call, { text: 'never dispatched', blueprint: BLUEPRINT, for: 'pilot:user:ada+impl' })
    const task = filed.json.task
    await publish(call, 'ada', task.id, impl.pin, base)
    const claim = await call('ada', 'POST', `/tasks/${task.id}/claim`, { lease: 300 }, { 'x-board-profile': 'impl' })
    const lead = claim.json.task?.task?.claim

    const verified = verifyPinnedAssignment(impl.pin, base, IDENTITIES)
    check('boundary', 'a verified pin names exactly the pinned assignment and nothing executable', verified.ok === true && canonical(verified.content) === canonical(Object.fromEntries(Object.entries(impl.pin).filter(([key]) => key !== 'digest'))) && !Object.hasOwn(verified, 'admitted') && !Object.hasOwn(verified, 'execution') && !Object.hasOwn(verified.pin, 'runner'), verified.ok ? verified.content.assignment.revision.slice(0, 12) : verified.code)
    const missing = verifyPinnedAssignment(undefined, base, IDENTITIES)
    check('boundary', 'a real Board claim and no local pin verifies nothing', claim.status === 200 && lead?.actor === 'pilot:user:ada+impl' && missing.ok === false && missing.code === 'assignment_pin_missing', `${lead?.actor} -> ${missing.code}`)

    const moduleSource = await readFile(new URL('./assignment-metadata.mjs', import.meta.url), 'utf8')
    const scriptSource = await readFile(new URL('./assignment.mjs', import.meta.url), 'utf8')
    // Imports, not prose: the module names `src/work-blueprints.mjs` in a comment on purpose, so
    // these checks read the import specifiers the files actually pull in.
    const specifiersOf = (source) => [...source.matchAll(/^import\b[\s\S]*?\bfrom\s+'([^']+)'/gm)].map((match) => match[1])
    const moduleImports = specifiersOf(moduleSource)
    const scriptImports = specifiersOf(scriptSource)
    const forbiddenImports = [['src', 'worker'].join('/'), ['src', 'task-loop'].join('/'), ['src', 'task-store'].join('/'), ['src', 'board-projection'].join('/'), ['src', 'work-blueprints'].join('/')]
    const imported = forbiddenImports.filter((needle) => moduleImports.some((one) => one.includes(needle)) || scriptImports.some((one) => one.includes(needle)))
    const spawning = [['child', 'process'].join('_'), ['sp', 'awn('].join(''), ['exec', 'File'].join(''), ['exec', 'Sync'].join(''), ['for', 'k('].join('')]
      .filter((needle) => moduleSource.includes(needle) || scriptSource.includes(needle))
    check('dispatch', 'the metadata module and its run import no worker, scheduler, projection or spawn code', imported.length === 0 && spawning.length === 0 && moduleImports.every((one) => one.startsWith('node:')), [...imported, ...spawning].length === 0 ? `module ${moduleImports.join(',')}` : [...imported, ...spawning].join(', '))
    check('dispatch', 'the metadata module imports no Board code, so it cannot read or write a Board at all', !moduleSource.includes('@vercel/board') && moduleImports.includes('node:crypto'), moduleImports.join(', '))
    check('dispatch', 'the metadata module does not import the shipped loader it must not imitate', !moduleImports.some((one) => one.includes('work-blueprints')), 'fixture only')
    check('dispatch', 'the run imports only the pure module, the loopback host and node built-ins', scriptImports.every((specifier) => specifier === './assignment-metadata.mjs' || specifier === './server.mjs' || specifier.startsWith('node:')) && scriptImports.includes('./assignment-metadata.mjs') && scriptImports.includes('./server.mjs'), scriptImports.join(', '))

    // The imitation admission is gone rather than merely unused: no exported decision function,
    // no operator switch, no admitted flag. This is the source fact behind the narrowed claim.
    const removed = [['export function ', 'adm', 'itExecution'].join(''), ['export function ', 'ad', 'mittedFingerprint'].join(''), ['execution', 'Enabled'].join('')]
    const stillThere = removed.filter((needle) => moduleSource.includes(needle))
    check('dispatch', 'the pilot has no admission decision to confuse with a worker admission', stillThere.length === 0 && moduleSource.includes('no admission decision here'), stillThere.length === 0 ? 'no decision function, no fingerprint, no switch' : stillThere.join(', '))
    check('dispatch', 'the metadata module is a pure decision-free module', !moduleSource.includes('await ') && !moduleSource.includes('fetch('), 'no await, no fetch')
  } finally {
    await running.close()
  }
}

try {
  await scenario('publish', publishScenario)
  await scenario('lead', leadScenario)
  await scenario('forge', forgeScenario)
  await scenario('workers', workersScenario)
  await scenario('boundary', boundaryScenario)
} finally {
  if (!keep) await Promise.all(scratch.map((dir) => rm(dir, { recursive: true, force: true })))
}

const failed = results.filter((result) => !result.ok)
if (asJson) {
  console.log(JSON.stringify({ passed: results.length - failed.length, failed: failed.length, results }, null, 2))
} else {
  for (const result of results) console.log(`${result.ok ? 'PASS' : 'FAIL'}  ${result.scope.padEnd(10)} ${result.name}${result.detail ? `\n      ${result.detail}` : ''}`)
  console.log(`\n${results.length - failed.length} passed, ${failed.length} failed${keep ? ' (temporary directories kept)' : ''}`)
}
if (failed.length > 0) process.exitCode = 1
