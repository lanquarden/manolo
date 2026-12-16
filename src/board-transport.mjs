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
    && Array.isArray(task.needs) && task.needs.length === 0;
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

  async function mutate(action, lease, result, beforeClaim) {
    const claiming = action === 'claim';
    const { epoch, token: secret, until } = lease ?? {};
    if (!claiming && (!validEpoch(epoch) || !claimToken(secret) || !Number.isSafeInteger(until) || until <= Date.now())) {
      throw new BoardError(409);
    }
    if (action === 'complete' && !note(result)) throw new BoardError();
    return operation(true, async send => {
      // Board fences token and epoch, not actor. Recheck the public claim before disclosing the proof.
      const message = await read(send);
      const { task } = message;
      if (!matchesAssignment(config, message)) throw new BoardError(409);
      const body = claiming ? { token: secret } : { epoch, token: secret };
      if (claiming) {
        if (!/^[\w-]{43}$/.test(secret)) throw new BoardError(409);
        if (task.state === 'claimed' && task.epoch === 1) liveUntil(task, actor);
        else if (task.state !== 'ready' || task.claim !== null || task.epoch !== 0) throw new BoardError(409);
      } else if (task.epoch !== epoch || until <= Date.now() || liveUntil(task, actor) < until) {
        // A lost renewal acknowledgement can leave Board's expiry later than the locally known one.
        throw new BoardError(409);
      }
      if (claiming || action === 'renew') body.lease = LEASE_SECONDS;
      if (action === 'complete') body.result = result;
      // No await between the worker's final capacity/cancellation check
      // and the POST. Undefined means this attempt sent no mutation.
      if (claiming && beforeClaim && beforeClaim() !== true) return;
      const answer = await send(`/tasks/${id}/${action}`, body);
      const updated = root(answer?.task).task;
      if (claiming) {
        const proof = granted(answer, updated, actor);
        if (!validEpoch(proof.epoch) || proof.token !== secret) throw new BoardError();
        return proof;
      }
      if (updated.epoch !== epoch) throw new BoardError();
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
    claim: (token, beforeClaim) => mutate('claim', { token }, undefined, beforeClaim),
    renew: lease => mutate('renew', lease),
    complete: (lease, result) => mutate('complete', lease, result),
    release: lease => mutate('release', lease),
    confirmed: (lease, result) => confirmed('task.completed', lease, result),
    released: lease => confirmed('task.released', lease),
  };
}
