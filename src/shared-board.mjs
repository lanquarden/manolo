import { pageSize, readBoard } from './board-reader.mjs';
import { isObject } from './http-body.mjs';

const route = /^\/api\/shared\/([a-z][a-z0-9_-]{0,62})\/tasks(?:\/([1-9]\d{0,15}))?$/;
const states = new Set(['waiting', 'ready', 'claimed', 'blocked', 'completed', 'failed', 'canceled']);
const outcomes = new Set(['approved', 'changes_requested', 'passed', 'rejected']);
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
  if (!states.has(task.state) || !Number.isSafeInteger(task.epoch) || task.epoch < 0) reject(503);
  const requested = message.labels?.['manolo.blueprint'];
  return {
    id: message.id, state: task.state, epoch: task.epoch,
    blueprint: grant.blueprints.includes(requested) ? requested : null,
    lead: task.state === 'claimed' ? grant.actors.get(task.claim?.actor) ?? null : null,
    assigned: grant.actors.get(task.for) ?? null,
    outcome: task.state === 'completed' && outcomes.has(task.result) ? task.result : null,
  };
}

export async function inspectBoard(grants, path, search) {
  const match = route.exec(path);
  if (!match || (match[2] && !id(match[2]))) reject(404);
  const [, board, taskId] = match;
  const grant = grants?.get(board);
  if (!grant) reject(403);
  if (taskId) {
    if (search) reject(400);
    const thread = await readBoard(grant, '/messages/' + taskId);
    return { board, task: card(grant, thread?.message, taskId) };
  }

  const query = new URLSearchParams(search);
  const blueprint = query.get('blueprint');
  const after = query.get('after');
  if (query.size !== Number(blueprint !== null) + Number(after !== null)
    || (blueprint !== null && !grant.blueprints.includes(blueprint)) || (after !== null && !id(after))) reject(400);
  const params = new URLSearchParams({ channel: grant.channel, state: 'all', limit: String(pageSize + 1) });
  if (blueprint) params.set('label', 'manolo.blueprint=' + blueprint);
  if (after) params.set('after', after);
  const page = await readBoard(grant, '/tasks?' + params);
  if (!Array.isArray(page?.tasks) || page.tasks.length > pageSize + 1) reject(503);
  // Board local() pages oldest first and accepts the last message ID as
  // "after". Derive the cursor from a displayed root, never an arbitrary URL.
  let previous = Number(after);
  const tasks = page.tasks.map(entry => {
    const item = card(grant, entry?.message);
    if (Number(item.id) <= previous || (blueprint && item.blueprint !== blueprint)) reject(503);
    previous = Number(item.id);
    return item;
  });
  const more = tasks.length > pageSize;
  if (more) tasks.pop();
  return { board, blueprints: grant.blueprints, tasks, next: more ? tasks.at(-1).id : null };
}
