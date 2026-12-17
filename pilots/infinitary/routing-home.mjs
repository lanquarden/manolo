import { once } from 'node:events';
import { createServer } from 'node:http';
import { ADMISSION_HEADER, OWNER_HEADER, createAdmission } from '../../src/authority.mjs';
import { hasBody, matchingContentType, ownFields, parseUtf8Json, readBoundedBody } from '../../src/http-body.mjs';
import { COMPONENT, healthz } from '../../src/protocol.mjs';
import { ID, key } from '../../src/relay-config.mjs';

const bot = '707207';
const roomChat = '-1001';
const people = [
  { browser: 'alice', user: '101', home: 'dm-a' },
  { browser: 'bob', user: '202', home: 'dm-b' },
];
const tagPattern = '([a-z0-9][a-z0-9-]{0,31})';
const routeText = new RegExp(`^PILOT207 route ${tagPattern}$`);
const telegramId = /^[a-f0-9]{64}$/;
const requestSchedule = 'PILOT207 weekends';
const schedulePrefix = 'PILOT207 common weekends: ';
const candidates = ['2030-01-05', '2030-01-12', '2030-01-19', '2030-01-26'];
const prompt = (agent, tag) => `PILOT207 quick question [route207:${agent}:${tag}]: What is 2 + 2?`;

function grant(agent, owner, revoked) {
  const person = people.find(({ browser, user }) => owner === browser || owner === `telegram:${user}`);
  if (!person || (revoked && person.browser === 'alice')) return;
  const { browser, user, home } = person;
  if (agent === 'family' && owner === `telegram:${user}`) return key('telegram-room', bot, roomChat, agent);
  if (agent !== home) return;
  return owner === browser ? key('web-session', owner, agent) : key('telegram', bot, user, user, agent);
}

function header(req, name) {
  const values = req.headersDistinct[name];
  if (values?.length === 1) return values[0];
}

function json(res, status, data = { error: 'Request refused' }) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(data));
}

async function readTurn(req) {
  const bytes = await readBoundedBody(req, 1024);
  if (bytes === undefined) return;
  try { return parseUtf8Json(bytes); } catch { return undefined; }
}

const pending = res => json(res, 200, { status: 'pending' });

export function isScheduleResult(text) {
  if (typeof text !== 'string' || !text.startsWith(schedulePrefix)) return false;
  const suffix = text.slice(schedulePrefix.length);
  const choices = suffix.split(', ');
  return suffix === 'none' || (!!suffix && candidates.filter(date => choices.includes(date)).join(', ') === suffix);
}

function scheduleResult(res, result, revoked) {
  if (!revoked && result?.status === 'pending') return pending(res);
  if (!revoked && result?.status === 'done' && isScheduleResult(result.text)) {
    return json(res, 200, { status: 'done', text: result.text });
  }
  return json(res, 409);
}

async function submit(res, bridge, id, text) {
  const saved = await bridge.matchesMessage(id, text);
  if (saved === false) return json(res, 409);
  if (saved === undefined) {
    const result = await bridge.send(id, text);
    if (result?.id !== id || !['acknowledged', 'uncertain', 'already-attempted'].includes(result.status)) return json(res, 503);
    // Two first requests can race, but only the journal winner can send.
    // Recheck the winning bytes even when no ACK came back.
    const winner = await bridge.matchesMessage(id, text);
    if (winner !== true) return json(res, winner === false ? 409 : 503);
  } else if (saved !== true) {
    return json(res, 503);
  }
  return pending(res);
}

async function readResult(res, bridge, id, agent, replyText) {
  if (await bridge.matchesMessage(id) !== true) return json(res, 404);
  const result = await bridge.status(id);
  if (result?.id !== undefined && result.id !== id) return json(res, 503);
  if (['not-observed', 'awaiting-reply', 'queued'].includes(result?.status)) return pending(res);
  const { round } = result ?? {};
  if (result?.status !== 'reply-observed' || typeof round?.id !== 'string' || !round.id ||
      round.reply?.withdrawn || round.reply?.problem || round.reply?.eligibility !== 'completed') return json(res, 409);
  const candidate = round.reply.text;
  const [text, tag] = typeof candidate === 'string' ? replyText.exec(candidate) ?? [] : [];
  // The reply cannot choose its own tag: reconstruct the prompt and demand
  // the journal's exact hash for this ID. Nothing else crosses the boundary.
  if (!tag || text !== candidate || await bridge.matchesMessage(id, prompt(agent, tag)) !== true) return json(res, 409);
  return json(res, 200, { status: 'done', text });
}

// A pilot-only HTTP surface for the real relay. The trusted home bridge owns
// the durable write-once fence; no worker process state authorizes a replay.
export async function startRoutingHome({ agent, token, publicKeys, bridge, revoked = false, scheduling }) {
  if (!['dm-a', 'dm-b', 'family'].includes(agent) || typeof token !== 'string' || !/^[\x21-\x7e]{1,256}$/.test(token) ||
      typeof revoked !== 'boolean' || typeof bridge?.send !== 'function' || typeof bridge?.status !== 'function' ||
      typeof bridge?.matchesMessage !== 'function' || (scheduling !== undefined &&
        (agent !== 'family' || typeof scheduling?.submit !== 'function' || typeof scheduling?.status !== 'function'))) {
    throw new TypeError('Invalid routing home configuration');
  }
  const admission = createAdmission({ publicKeys });
  const replyText = new RegExp(`^PILOT207 reply ${agent} ${tagPattern}$`);
  // The scheduling ledger and ordinary bridge journal share the worker ID namespace.
  // Serialize only competing PUTs for one ID across the two admission paths.
  const writes = new Map();
  async function submitConnected(res, id, schedulingTurn, tag) {
    const run = (writes.get(id) ?? Promise.resolve()).then(async () => {
      if (schedulingTurn) {
        if (revoked) return json(res, 409);
        const saved = await bridge.matchesMessage(id, requestSchedule);
        if (saved !== undefined && saved !== true) return json(res, 409);
        return scheduleResult(res, await scheduling.submit(id), revoked);
      }
      if (await scheduling.status(id) !== undefined) return json(res, 409);
      return submit(res, bridge, id, prompt(agent, tag));
    });
    const settled = run.catch(() => {});
    writes.set(id, settled);
    try { return await run; }
    finally { if (writes.get(id) === settled) writes.delete(id); }
  }
  const server = createServer({ headersTimeout: 5000, requestTimeout: 10_000 }, async (req, res) => {
    try {
      if (req.method === 'GET' && req.url === '/healthz' && !hasBody(req)) {
        return json(res, 200, healthz(COMPONENT.worker));
      }
      if (header(req, 'authorization') !== `Bearer ${token}`) return json(res, 401);
      const target = /^\/v1\/turns\/([A-Za-z0-9_-]{1,128})$/.exec(req.url)?.[1];
      if (!target || !['GET', 'PUT'].includes(req.method)) return json(res, 404);
      const owner = header(req, OWNER_HEADER);
      const session = grant(agent, owner, revoked);
      if (!session) return json(res, req.method === 'GET' ? 404 : 403);
      const isTelegram = owner.startsWith('telegram:');

      if (req.method === 'GET') {
        if (hasBody(req) || (isTelegram && !telegramId.test(target))) return json(res, 404);
        const id = key('web', owner, agent, target);
        if (scheduling) {
          const result = await scheduling.status(id);
          if (result !== undefined) return scheduleResult(res, result, revoked);
        }
        return await readResult(res, bridge, id, agent, replyText);
      }

      if (!matchingContentType(req, 'application/json', { single: true })) return json(res, 415);
      const body = await readTurn(req);
      const shape = agent === 'family' ? ['sessionId', 'text', 'clientId', 'room'] : ['sessionId', 'text', 'clientId'];
      if (!ownFields(body, ...shape) || typeof body.clientId !== 'string' || !ID.test(body.clientId) ||
          typeof body.text !== 'string') return json(res, 400);
      if (body.sessionId !== session || target !== key('web', owner, agent, body.clientId) ||
          (isTelegram && !telegramId.test(body.clientId)) || (agent === 'family' &&
            (!ownFields(body.room, 'instructions') || body.room.instructions !== ''))) return json(res, 403);
      const schedulingTurn = Boolean(scheduling && isTelegram && body.text === requestSchedule);
      const [text, tag] = routeText.exec(body.text) ?? [];
      if (!schedulingTurn && (!tag || text !== body.text)) return json(res, 400);
      try {
        const claim = admission.verify({ token: header(req, ADMISSION_HEADER), turn: target, agent, input: body.text });
        if (claim.owner !== owner) return json(res, 403);
      } catch { return json(res, 403); }
      if (scheduling) return await submitConnected(res, target, schedulingTurn, tag);
      return await submit(res, bridge, target, prompt(agent, tag));
    } catch { return json(res, 503); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())),
  };
}
