import { isBoardState, pageSize, readBoard } from './board-reader.mjs';
import { isOutcomeCode, outcomeLocator, verifiedOutcome } from './board-outcome.mjs';
import { ownsPublisher } from './board-dispatch-view.mjs';
import { isObject, ownFields } from './http-body.mjs';

const route = /^\/api\/shared\/([a-z][a-z0-9_-]{0,62})\/tasks(?:\/([1-9]\d{0,15})(\/thread)?)?$/;
const id = value => typeof value === 'string' && /^[1-9]\d{0,15}$/.test(value) && Number.isSafeInteger(Number(value));

function reject(statusCode) {
  throw Object.assign(new Error('Shared work unavailable'), { statusCode });
}

// Construct, never spread. A Board is not a trusted publisher of prompts, results,
// URLs, identity strings or execution facts. Only configured aliases and closed
// values survive, even when the caller can read the entire upstream thread.
function card(grant, message, expectedId) {
  if (!isObject(message) || !id(message.id) || message.channel !== grant.channel
    || message.re !== null || message.deleted !== false || (expectedId && expectedId !== message.id)
    || !isObject(message.task)) reject(expectedId ? 404 : 503);
  const { task } = message;
  if (!isBoardState(task.state) || !Number.isSafeInteger(task.epoch) || task.epoch < 0) reject(503);
  const requested = message.labels?.['manolo.blueprint'];
  const item = {
    id: message.id, state: task.state, epoch: task.epoch,
    blueprint: grant.blueprints.includes(requested) ? requested : null,
    lead: task.state === 'claimed' ? grant.actors.get(task.claim?.actor) ?? null : null,
    assigned: grant.actors.get(task.for) ?? null,
    outcome: task.state === 'completed' && isOutcomeCode(task.result) ? task.result : null,
  };
  // A Board hold is a report, never a link to an Inbox item or permission to respond.
  if (task.state === 'blocked' && ['execution-hold', 'awaiting-decision'].includes(task.blocked?.kind)) {
    item.hold = task.blocked.kind;
  }
  if (Object.hasOwn(task, 'needs')) {
    const { needs } = task;
    if (!Array.isArray(needs) || needs.some(need => !id(need) || need === message.id)
      || new Set(needs).size !== needs.length) reject(503);
    item.needsCount = needs.length;
  }
  const verified = verifiedOutcome(grant, message);
  if (verified) item.verified = verified;
  return item;
}

// The root and each reply must belong to this same authorized thread.
// No reply can supply a link, a decision, a lead or a worker identity.
function activity(grant, { message, replies }) {
  if (!Array.isArray(replies) || typeof message.thread !== 'string' || !message.thread) reject(503);
  let previous = Number(message.id);
  const recent = [];
  for (const row of replies) {
    if (!isObject(row) || !id(row.id) || Number(row.id) <= previous || row.re !== message.id
      || row.thread !== message.thread || row.channel !== grant.channel || typeof row.deleted !== 'boolean') reject(503);
    previous = Number(row.id);
    if (row.deleted) continue;
    const at = typeof row.createdAt === 'string' ? Date.parse(row.createdAt) : NaN;
    if (!Number.isFinite(at) || at < 0 || new Date(at).toISOString() !== row.createdAt) reject(503);
    recent.push({ actor: grant.actors.get(row.by?.actor) ?? null, at });
  }
  return recent.slice(-pageSize);
}

export async function inspectBoard(grants, path, search, { agent, lookup } = {}) {
  const match = route.exec(path);
  if (!match || (match[2] && !id(match[2]))) reject(404);
  const [, board, taskId] = match;
  const grant = grants?.get(board);
  if (!grant) reject(403);
  if (taskId) {
    if (search) reject(400);
    const thread = await readBoard(grant, '/messages/' + taskId);
    const task = card(grant, thread?.message, taskId);
    if (match[3]) return { board, task, replies: activity(grant, thread) };
    const publisher = task.verified && grant.verification.publishers.get(task.verified.actor);
    if (lookup && publisher && ownsPublisher(grant, publisher, agent)) {
      const locator = outcomeLocator(grant.url, thread.message.task.result);
      // A stale or offline personal worker cannot suppress the shared
      // outcome or substitute a URL. Never send it the task or Board id.
      const link = await lookup(locator).catch(() => undefined);
      if (ownFields(link, 'locator', 'taskId') && link.locator === locator &&
          typeof link.taskId === 'string' && /^[a-f0-9]{32}$/.test(link.taskId)) {
        return { board, task, ownerTaskId: link.taskId };
      }
    }
    return { board, task };
  }

  const query = new URLSearchParams(search);
  const blueprint = query.get('blueprint');
  const state = query.get('state');
  const after = query.get('after');
  if (query.size !== [blueprint, state, after].filter(value => value !== null).length
    || (state !== null && !isBoardState(state))
    || (blueprint !== null && !grant.blueprints.includes(blueprint)) || (after !== null && !id(after))) reject(400);
  const params = new URLSearchParams({ channel: grant.channel, state: state ?? 'all', limit: String(pageSize + 1) });
  if (blueprint) params.set('label', 'manolo.blueprint=' + blueprint);
  if (after) params.set('after', after);
  const page = await readBoard(grant, '/tasks?' + params);
  if (!Array.isArray(page?.tasks) || page.tasks.length > pageSize + 1) reject(503);
  // Board local() pages oldest first and accepts the last message ID as
  // "after". Derive the cursor from a displayed root, never an arbitrary URL.
  let previous = Number(after);
  const tasks = page.tasks.map(entry => {
    const item = card(grant, entry?.message);
    // Board 0.75 can select a lapsed claim for "ready" but still return "claimed".
    // Require the displayed state to match; never infer a transition from a lease.
    if (Number(item.id) <= previous || (blueprint && item.blueprint !== blueprint)
      || (state && item.state !== state)) reject(503);
    previous = Number(item.id);
    return item;
  });
  const more = tasks.length > pageSize;
  if (more) tasks.pop();
  return { board, blueprints: grant.blueprints, tasks, next: more ? tasks.at(-1).id : null };
}
