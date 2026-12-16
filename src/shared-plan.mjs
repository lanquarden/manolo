import { createHash, createHmac } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { boardTransport } from './board-transport.mjs';

function check(ok, statusCode = 409) {
  if (!ok) throw Object.assign(new Error('Shared plan refused'), { statusCode });
}

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// Stable across JSON object key order, but not a change of destination or policy.
export function sharedGrantHash({ target, token }) {
  // The token is also the claim derivation key. A replacement credential
  // cannot recover an outstanding capability, even for the same actor.
  const fields = Object.keys(target).sort().map(key => [key, target[key]]);
  return createHmac('sha256', token).update(JSON.stringify(['manolo.shared.dispatch.v1', fields])).digest('hex');
}

// Called inside the signed decision transaction, after receipt verification.
// Use the same instance/id namespace as operator-pinned roots (no double booking).
export function bindSharedDispatch(db, shared, receipt, steps, filing) {
  const { ids, grantHash } = receipt;
  const { target, batch } = shared;
  const byKey = new Map(batch.tasks.map(({ key }, i) => [key, ids[i]]));
  const insert = db.prepare(`INSERT INTO board_dispatch(root,grant_hash,decision,approval_hash,snapshot,task_id,state)
    VALUES(?,?,?,?,?,?,'linked')`);
  for (const [i, step] of steps.entries()) {
    const root = digest([target.instance, ids[i]]);
    const decision = digest(['manolo.shared.step.v1', filing.digest, batch.request, root, i]);
    const task = batch.tasks[i];
    const snapshot = { input: task.text, needs: (task.needs ?? []).map(({ key }) => byKey.get(key)),
      inputHash: digest(step.task_input), pin: JSON.parse(step.task_blueprint_snapshot) };
    insert.run(root, grantHash, decision, filing.token_hash, JSON.stringify(snapshot), step.task_id);
  }
}

// Never inherit the dispatch token or turn a private offer into a shared one.
export function readSharedPlanGrant(env, plan, dispatch, mirror) {
  const { MANOLO_SHARED_PLAN_GRANT: raw, MANOLO_SHARED_PLAN_TOKEN: token } = env;
  if (raw === undefined && token === undefined) return;
  check(plan && env.MANOLO_TASK_SLOTS && mirror?.owner !== plan.owner);
  const fields = ['owner', 'agent', 'principal', 'profile', 'instance', 'board', 'channel', 'url'];
  // Upstream 0.75.0 cannot compare-and-set the generation on claim or unblock.
  // Never opt into dispatch on a multi-writer root.
  const count = fields.length + 3;
  check(typeof raw === 'string' && raw.length <= 4096
    && raw.replace(/"(?:[^"\\]|\\.)*"/g, '').match(/:/g)?.length === count);
  const target = JSON.parse(raw);
  check(target.exclusiveWriter === true && Object.keys(target).length === count && fields.every(k => typeof target[k] === 'string')
    && target.owner === plan.owner && target.agent === plan.agent && target.principal === plan.planAgent
    && /^[a-f0-9]{64}$/.test(target.instance) && /^shared\/[a-z][a-z0-9_-]{0,62}$/.test(target.board)
    && target.channel.length <= 128 && target.profile.length <= 32);
  const ids = target.allowedBlueprints;
  check(Number.isSafeInteger(target.maxTasks) && target.maxTasks > 0 && target.maxTasks <= plan.maxTasks
    && Array.isArray(ids) && ids.length && new Set(ids).size === ids.length
    && ids.every(id => plan.allowedBlueprints.includes(id)));
  Object.freeze(ids);
  boardTransport({ ...target, token, id: '1' }); // Same endpoint, channel and credential grammar as dispatch.
  check(token.length >= 32 && token !== env.MANOLO_AGENT_TOKEN && token !== mirror?.token);
  for (const root of dispatch?.assignments ?? (dispatch ? [dispatch] : [])) {
    check(token !== root.token);
    if (target.board === 'shared/' + root.board) {
      check(['instance', 'url', 'principal', 'channel'].every(k => target[k] === root[k])
        && target.profile !== root.profile);
    } else check(target.instance !== root.instance && target.url !== root.url);
  }
  return Object.freeze({ target: Object.freeze(target), token });
}

async function send(target, headers, path, batch) {
  const response = await fetch(target.url + path, {
    method: batch ? 'POST' : 'GET', headers, redirect: 'error', cache: 'no-store',
    signal: AbortSignal.timeout(3000), ...(batch && { body: JSON.stringify(batch) }),
  });
  if (response.status !== 200 && !(batch && response.status === 201)) {
    await response.body?.cancel();
    check(false, [401, 403].includes(response.status) ? 403 : response.status === 409 ? 409 : 503);
  }
  let bytes = 0;
  const chunks = [];
  for await (const chunk of response.body) {
    bytes += chunk.length;
    check(bytes <= 1024 * 1024, 503);
    chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
}

// The batch receipt (request-bound, ordered) supplies IDs only. Neither task
// labels, text, claimed readiness nor a result can supply a pin or an output.
function links({ target, batch }, receipt) {
  const tasks = receipt?.tasks;
  check(Array.isArray(tasks) && tasks.length === batch.tasks.length);
  const ids = tasks.map(t => t?.id);
  check(new Set(ids).size === tasks.length && ids.every(id => typeof id === 'string'
    && /^[1-9]\d{0,15}$/.test(id) && Number.isSafeInteger(Number(id))));
  const byKey = new Map(batch.tasks.map(({ key }, i) => [key, ids[i]]));
  for (const [i, expected] of batch.tasks.entries()) {
    const message = tasks[i];
    const task = message.task;
    const needs = (expected.needs ?? []).map(({ key }) => byKey.get(key));
    check(message.channel === target.channel && message.deleted === false && message.re === null
      && message.text === expected.text && task?.owner === target.principal
      && task.by === expected.for && task.for === expected.for && task.epoch === 0 && task.claim === null
      && task.state === (needs.length ? 'waiting' : 'ready') && Array.isArray(task.needs)
      && isDeepStrictEqual(task.needs.slice().sort(), needs.sort()));
  }
  return ids;
}

// Only a successful round trip may return linkage to the ledger. A caller's
// array of IDs (including one copied out of a Board listing) isn't a receipt.
const verified = new WeakSet();
export function verifiedPlanLinks(receipt, request) {
  check(verified.has(receipt) && receipt.request === request);
  return receipt.ids;
}

export async function fileSharedBatch(grant, shared) {
  try {
    const { target, batch } = shared;
    check(isDeepStrictEqual(target, grant.target));
    const { channel, principal, profile } = target;
    const can = ['read', 'post', 'label'];
    const headers = {
      authorization: 'Bearer ' + grant.token, 'content-type': 'application/json',
      'x-board-profile': profile, 'x-board-can': channel + '=' + can.join(','),
    };
    const me = await send(target, headers, '/me');
    check(me?.principal === principal && me.kind === 'agent' && me.profile === profile
      && me.actor === principal + '+' + profile && isDeepStrictEqual(me.can, { [channel]: can }), 403);
    const ids = links(shared, await send(target, headers, '/tasks/batch', batch));
    const path = '/tasks/batch/' + encodeURIComponent(batch.id) + '?request=' + batch.request;
    check(isDeepStrictEqual(ids, links(shared, await send(target, headers, path))));
    const receipt = Object.freeze({ request: batch.request, grantHash: sharedGrantHash(grant), ids: Object.freeze(ids) });
    verified.add(receipt);
    return receipt;
  } catch (error) {
    check(false, [403, 409].includes(error?.statusCode) ? error.statusCode : 503);
  }
}
