import { isDeepStrictEqual } from 'node:util';
import { isBoardState } from './board-reader.mjs';
import { isObject } from './http-body.mjs';

const MAX_BYTES = 1024 * 1024;
const LEASE_SECONDS = 300;
const EVENTS = 100;
const alias = value => typeof value === 'string' && /^[a-z][a-z0-9_-]{0,62}$/.test(value);
const validEpoch = value => Number.isSafeInteger(value) && value > 0;
const claimToken = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const note = value => typeof value === 'string' && value.length <= 1000 && value.trim().length > 0
  && !value.includes('\0') && value.isWellFormed();

class BoardError extends Error {
  constructor(statusCode = 503) {
    super('Board operation failed');
    this.statusCode = statusCode;
  }
}

async function request(url, options, body) {
  const response = await fetch(url, body === undefined ? options : {
    ...options, method: 'POST', headers: { ...options.headers, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  if (response.status !== 200) {
    await response.body?.cancel();
    if ([401, 403].includes(response.status)) throw new BoardError(403);
    if ([404, 409].includes(response.status)) throw new BoardError(response.status);
    throw new BoardError();
  }
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let text = '';
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > MAX_BYTES) throw new BoardError();
    text += decoder.decode(chunk, { stream: true });
  }
  return JSON.parse(text + decoder.decode());
}

function liveUntil(task, actor) {
  const value = task.claim?.until;
  const until = typeof value === 'string' && Date.parse(value);
  if (task.state !== 'claimed' || task.claim?.actor !== actor || !(until > Date.now())
      || new Date(until).toISOString() !== value) throw new BoardError(409);
  return until;
}

// Claim returns {claim: {epoch, token, until}}. Renew normally returns only {until} beside task.
function granted(answer, task, actor, previous) {
  const proof = previous && answer.claim === undefined ? answer : answer.claim;
  const until = liveUntil(task, actor);
  if (!isObject(proof) || proof.until !== task.claim.until || until > Date.now() + LEASE_SECONDS * 1000 + 5000
      || (previous && until < previous.until) || (proof.actor !== undefined && proof.actor !== actor)
      || ((!previous || proof.epoch !== undefined) && proof.epoch !== task.epoch)) throw new BoardError();
  const token = proof.token === undefined ? previous?.token : proof.token;
  if (!claimToken(token)) throw new BoardError();
  return { token, epoch: task.epoch, until };
}

export function matchesAssignment(g, message) {
  const task = message?.task;
  return message?.id === g.id && message.channel === g.channel && message.deleted === false && message.re === null
    && message.text === g.input && task?.owner === g.principal && task.for === g.principal + '+' + g.profile
    && Array.isArray(task.needs) && (g.planNeeds === undefined ? task.needs.length === 0
      : task.by === g.assigned && isDeepStrictEqual(task.needs.slice().sort(), g.planNeeds.slice().sort()));
}

// One operator-bound root. Never accept a path, channel or identity from a task or lease.
export function boardTransport(config) {
  const { url, channel, principal, profile, token, id } = config ?? {};
  const base = typeof url === 'string' && URL.parse(url);
  if (!base || !(base.protocol === 'https:' || (base.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(base.hostname)))
      || !(url === base.origin || (url === base.origin + base.pathname && /^(?:\/[a-zA-Z0-9_-]+)+$/.test(base.pathname)))
      || typeof channel !== 'string' || channel.length > 255 || !channel.split('/').every(alias)
      || typeof principal !== 'string' || !/^[a-zA-Z0-9:_.@/-]{1,192}$/.test(principal) || principal.startsWith('board:')
      || principal === 'everyone' || !alias(profile) || typeof token !== 'string' || !/^[!-~]{1,4096}$/.test(token)
      || typeof id !== 'string' || !/^[1-9]\d{0,15}$/.test(id) || !Number.isSafeInteger(Number(id))) throw new BoardError();
  const actor = `${principal}+${profile}`;

  function root(message) {
    if (message?.id !== id || message.channel !== channel || message.re !== null || message.deleted !== false
        || typeof message.text !== 'string' || 'replies' in message || !isObject(message.task)
        || !isBoardState(message.task.state) || !Number.isSafeInteger(message.task.epoch) || message.task.epoch < 0) {
      throw new BoardError();
    }
    return message;
  }

  async function operation(write, run) {
    const can = write ? ['read', 'label'] : ['read'];
    const options = {
      method: 'GET', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(2500),
      headers: { authorization: `Bearer ${token}`, 'x-board-profile': profile, 'x-board-can': `${channel}=${can.join(',')}` },
    };
    const send = (path, body) => request(url + path, options, body);
    try {
      const me = await send('/me');
      if (me?.kind !== 'agent' || me.principal !== principal || me.profile !== profile || me.actor !== actor
          || !isDeepStrictEqual(me.can, { [channel]: can })) throw new BoardError(403);
      return await run(send);
    } catch (error) {
      // Neither parser diagnostics, credentials, response bytes nor uncertain writes escape or retry.
      if (error instanceof BoardError) throw error;
      throw new BoardError();
    }
  }

  // 0.75.0 includes replies even on reads by ID. Request the minimum and discard the envelope.
  const read = async send => root((await send(`/messages/${id}?limit=1`))?.message);

  // 0.75.0 hydrates events with TODAY'S message, not an epoch snapshot.
  // Bound the cycle by the attributed claim cursor. The block event may
  // disappear on unblock, so journal its cursor before sending anything.
  async function holdProof(send, stop, released) {
    const page = await send(`/events?channel=${encodeURIComponent(channel)}&re=${id}&last=${EVENTS}`);
    if (!Array.isArray(page?.events) || page.events.length > EVENTS) throw new BoardError();
    const events = page.events.filter(e => e?.payload?.id === id);
    const claims = events.filter(e => e.type === 'task.claimed' && e.payload.epoch === stop.epoch);
    const cursor = e => typeof e.cursor === 'string' && /^[1-9]\d{0,15}$/.test(e.cursor) && validEpoch(Number(e.cursor));
    const attributed = e => matchesAssignment(config, e?.message)
      && (e.message.task.epoch === stop.epoch || (stop.unblock_cursor && e.message.task.epoch === stop.epoch + 1))
      && e.payload.by?.actor === actor
      && e.payload.by.principal === principal && e.payload.by.profile === profile
      && cursor(e);
    if (claims.length !== 1 || !attributed(claims[0])) throw new BoardError();
    const changes = events.filter(e => ['task.blocked', 'task.unblocked'].includes(e.type));
    if (!changes.every(cursor)) throw new BoardError();
    const cycle = changes.filter(e => Number(e.cursor) > Number(claims[0].cursor));
    const blocks = cycle.filter(e => e.type === 'task.blocked');
    const lifts = cycle.filter(e => e.type === 'task.unblocked');
    if (blocks.length > 1 || lifts.length > 1) throw new BoardError(409);
    const block = blocks[0];
    if (block && (!attributed(block) || block.payload.kind !== stop.kind || block.payload.reason !== stop.reason
        || (stop.block_cursor && block.cursor !== stop.block_cursor))) throw new BoardError(409);
    if (!released) {
      if (!block || lifts.length) throw new BoardError();
      return block.cursor;
    }
    const lift = lifts[0];
    if (!lift) throw new BoardError();
    if (!attributed(lift) || !stop.unblock_at || !(Date.parse(lift.createdAt) >= stop.unblock_at)
        || !(Number(lift.cursor) > Number(stop.block_cursor) && Number(stop.block_cursor) > Number(claims[0].cursor))
        || (stop.unblock_cursor && lift.cursor !== stop.unblock_cursor)) throw new BoardError(409);
    return lift.cursor;
  }

  function inspectHold(stop, released, reserve) {
    return operation(!!reserve, async send => {
      const cursor = await holdProof(send, stop, released);
      const message = await read(send);
      const t = message.task;
      if (!matchesAssignment(config, message) || t.epoch !== stop.epoch || t.claim !== null
          || (released ? t.state !== 'ready' || t.blocked !== null
            : t.state !== 'blocked' || t.blocked?.kind !== stop.kind || t.blocked.reason !== stop.reason)) {
        throw new BoardError(409);
      }
      if (!reserve) return cursor;
      // No CAS upstream. Only the creating profile, never an elevation to
      // principal/manager. Single writer, final fresh read, one durable send.
      if (t.by !== actor || cursor !== stop.block_cursor || stop.unblock_at != null) throw new BoardError(409);
      if (reserve() === true) await send(`/tasks/${id}/unblock`, {});
    });
  }

  async function mutate(action, lease, result, beforeSend, previousStop) {
    const claiming = action === 'claim';
    const { epoch, token: secret, until } = lease ?? {};
    if (!claiming && (!validEpoch(epoch) || !claimToken(secret) || !Number.isSafeInteger(until) || until <= Date.now())) {
      throw new BoardError(409);
    }
    if (action === 'complete' && !note(result)) throw new BoardError();
    return operation(true, async send => {
      if (claiming && previousStop) {
        if (!previousStop.unblock_cursor) throw new BoardError(409);
        await holdProof(send, previousStop, true);
      }
      // Board fences token and epoch, not actor. Recheck the public claim before disclosing the proof.
      const message = await read(send);
      const { task } = message;
      if (!matchesAssignment(config, message)) throw new BoardError(409);
      const body = claiming ? { token: secret } : { epoch, token: secret };
      if (claiming) {
        if (!/^[\w-]{43}$/.test(secret)) throw new BoardError(409);
        if (previousStop && (task.by !== actor || task.blocked !== null)) throw new BoardError(409);
        const prior = previousStop?.epoch ?? 0;
        if (task.state === 'claimed' && task.epoch === prior + 1) liveUntil(task, actor);
        else if (task.state !== 'ready' || task.claim !== null || task.epoch !== prior) throw new BoardError(409);
      } else if (task.epoch !== epoch || until <= Date.now() || liveUntil(task, actor) < until) {
        // A lost renewal acknowledgement can leave Board's expiry later than the locally known one.
        throw new BoardError(409);
      }
      if (claiming || action === 'renew') body.lease = LEASE_SECONDS;
      if (action === 'complete') body.result = result;
      if (action === 'block') {
        if (!['execution-hold', 'awaiting-decision'].includes(result.kind)
            || !/^manolo\.hold\.v1:[a-f0-9]{64}$/.test(result.reason)) throw new BoardError();
        body.kind = result.kind;
        body.reason = result.reason;
      }
      // No await between the worker's final capacity/cancellation check
      // and the POST. Undefined means this attempt sent no mutation.
      if (beforeSend && beforeSend() !== true) return;
      const answer = await send(`/tasks/${id}/${action}`, body);
      const updated = root(answer?.task).task;
      if (claiming) {
        const proof = granted(answer, updated, actor);
        if (!validEpoch(proof.epoch) || proof.token !== secret) throw new BoardError();
        return proof;
      }
      if (updated.epoch !== epoch) throw new BoardError();
      if (action === 'block') {
        if (updated.state !== 'blocked' || updated.claim !== null
            || updated.blocked?.kind !== result.kind || updated.blocked.reason !== result.reason) throw new BoardError();
        return;
      }
      if (action === 'renew') return granted(answer, updated, actor, { token: secret, until });
      if (updated.claim !== null || (action === 'complete'
        ? updated.state !== 'completed' || updated.result !== result : updated.state !== 'ready')) throw new BoardError();
    });
  }

  // Historical proof needs no live token. The caller separately verifies the current root.
  function confirmed(type, lease, result) {
    const epoch = lease?.epoch;
    if (!validEpoch(epoch) || (type === 'task.completed' && !note(result))) return false;
    return operation(false, async send => {
      const page = await send(`/events?channel=${encodeURIComponent(channel)}&re=${id}&last=${EVENTS}`);
      if (!Array.isArray(page?.events) || page.events.length > EVENTS) return false;
      const matches = page.events.filter(event => event?.type === type
        && event.payload?.id === id && event.payload.epoch === epoch);
      if (matches.length !== 1) return false;
      const { message, payload } = matches[0];
      return message?.channel === channel && message.id === id && (type === 'task.released' || payload.result === result) && payload.by?.actor === actor
        && (payload.by.principal === undefined || payload.by.principal === principal)
        && (payload.by.profile === undefined || payload.by.profile === profile);
    });
  }

  return {
    read: () => operation(false, read),
    claim: (token, beforeClaim, previousStop) => mutate('claim', { token }, undefined, beforeClaim, previousStop),
    block: (lease, stop, before) => mutate('block', lease, stop, before),
    inspectHold,
    unblock: (stop, reserve) => inspectHold(stop, false, reserve),
    renew: lease => mutate('renew', lease),
    complete: (lease, result) => mutate('complete', lease, result),
    release: lease => mutate('release', lease),
    confirmed: (lease, result) => confirmed('task.completed', lease, result),
    released: lease => confirmed('task.released', lease),
  };
}
