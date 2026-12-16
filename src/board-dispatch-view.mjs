import { createHash } from 'node:crypto';
import { ownFields } from './http-body.mjs';
import { MAX_TASK_INPUT } from './view-limits.mjs';

const assignment = [
  'instance', 'board', 'channel', 'id', 'agent', 'actor', 'blueprint', 'catalogRevision', 'revision',
  'profile', 'model', 'input', 'digest',
];
const states = new Set([
  'ready', 'queued', 'claiming', 'running', 'waiting', 'held', 'failed', 'cancelled', 'publishing', 'published',
  'conflict', 'unavailable', 'capacity', 'releasing',
]);
const detailStates = new Set([
  'queued', 'claiming', 'running', 'waiting', 'held', 'publishing', 'published', 'conflict', 'unavailable',
  'unknown', 'unblock_unknown', 'release_pending', 'releasing', 'released',
]);
export const boundedDispatchState = value => detailStates.has(value) ? value : undefined;

const alias = value => typeof value === 'string' && /^[a-z][a-z0-9_-]{0,62}$/.test(value);
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

function reject(statusCode) {
  throw Object.assign(new Error('Board dispatch unavailable'), { statusCode });
}

// A reader may see many publishers. Only its own Board principal, profiled as the
// exact configured assignee, can inspect the input or approve this worker's pin.
export function ownsPublisher(grant, publisher, agent) {
  const [principal, boardProfile, extra] = publisher.identity.split('+');
  return publisher.agent === agent && principal === grant.principal && alias(boardProfile) && extra === undefined;
}

// Don't even probe a worker for a contributor with no matching publisher.
export function canDispatch(grants, agent, selector) {
  for (const [board, grant] of grants ?? []) {
    if (selector && board !== selector.board) continue;
    for (const publisher of grant.verification?.publishers.values() ?? []) {
      if (ownsPublisher(grant, publisher, agent)) return true;
    }
  }
  return false;
}

export function boardDispatchView(raw, grants, ownerAgent, preview, selector) {
  if (!ownFields(raw, ...assignment, 'state', 'taskId', 'assigned', 'keyHash', 'url')) reject(503);
  const { instance, board, channel, id, agent, actor, blueprint, catalogRevision, revision,
    profile, model, input, digest, state, taskId, assigned, keyHash, url } = raw;
  if (![agent, actor, blueprint, profile, model, board].every(alias)
      || ![instance, catalogRevision, revision, digest, keyHash].every(hash)
      || typeof id !== 'string' || !/^[1-9]\d{0,15}$/.test(id) || !Number.isSafeInteger(Number(id))
      || typeof input !== 'string' || !input.trim() || input.length > MAX_TASK_INPUT || !input.isWellFormed()
      || /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]|\p{Bidi_Control}/u.test(input)
      || typeof assigned !== 'string' || typeof channel !== 'string' || typeof url !== 'string'
      || !states.has(state) || (taskId !== null && (typeof taskId !== 'string' || !/^[a-f0-9]{32}$/.test(taskId)))) reject(503);

  // Check the exact pair we project, even if a different assignment would also be authorized.
  if (selector && (board !== selector.board || id !== selector.id)) reject(503);
  const grant = grants.get(board);
  const publisher = grant?.verification?.publishers.get(actor);
  if (!publisher || agent !== ownerAgent || !ownsPublisher(grant, publisher, agent)
      || grant.url !== url || grant.channel !== channel || grant.verification.instance !== instance
      || grant.actors.get(assigned) !== actor || publisher.identity !== assigned
      || !grant.blueprints.includes(blueprint)
      || !publisher.allowed.has([blueprint, profile, model].join(':'))
      || createHash('sha256').update(publisher.key.export({ type: 'spki', format: 'der' })).digest('hex') !== keyHash) reject(403);

  // A retry can observe progress, but cannot change the approved assignment or replace an existing Task.
  if (preview && (assignment.some(field => raw[field] !== preview[field])
      || (preview.taskId !== null && taskId !== preview.taskId))) reject(503);
  return { instance, board, channel, id, agent, actor, blueprint, catalogRevision, revision,
    profile, model, input, digest, state, taskId };
}
