// The only application protocol between a Discord gateway and one home.
// Transport identities, keys and MAC domains are distinct from WhatsApp.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { post } from './wire.mjs';

const version = 'manolo.discord/v1';
const fail = () => {
  throw Error('Discord channel unavailable');
};
const exact = (obj, keys) => obj && Object.keys(obj).sort().join(',') === keys;
const matches = (v, pattern) => typeof v === 'string' && pattern.test(v);
const flake = (v) => matches(v, /^[1-9][0-9]{16,19}$/) && BigInt(v) <= 18446744073709551615n;
const label = (v) => matches(v, /^[a-zA-Z0-9_-]{1,80}$/);
const digest = (v) => matches(v, /^[0-9a-f]{64}$/);
const text = (v, max) =>
  typeof v === 'string' && v.trim() && v.isWellFormed() && v.length <= max && !v.includes('\0');

export function validateAudience(a, reserve = false) {
  const { home, revision, botId, agent, route, kind, guildId, channelId, threadId, userId, incidentId } = a;
  if (
    !matches(home, /^[a-z][a-z0-9-]{0,40}$/) ||
    !label(revision) ||
    !label(route) ||
    !matches(agent, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/) ||
    ![botId, userId, channelId].every(flake) ||
    botId === userId ||
    !['dm', 'channel', 'thread', 'incident'].includes(kind) ||
    (kind === 'dm' ? guildId !== null : !flake(guildId)) ||
    (kind === 'incident' ? !label(incidentId) : incidentId !== null) ||
    (kind === 'thread' || (kind === 'incident' && !reserve)
      ? !flake(threadId) || threadId === channelId
      : threadId !== null)
  )
    fail();
}

function validate(message) {
  if (
    !exact(
      message,
      'agent,attachments,botId,channelId,guildId,home,incidentId,kind,messageId,revision,route,text,threadId,userId',
    )
  )
    fail();
  validateAudience(message);
  const { messageId, attachments, text: content } = message;
  if (!flake(messageId) || !text(content, 4000) || !Array.isArray(attachments) || attachments.length > 1) fail();
  for (const meta of attachments) {
    if (
      !exact(meta, 'contentType,id,name,size') ||
      !flake(meta.id) ||
      !matches(meta.name, /^[A-Za-z0-9_-]{1,60}\.txt$/) ||
      !Number.isInteger(meta.size) ||
      meta.size < 1 ||
      meta.size > 3000 ||
      meta.contentType !== 'text/plain'
    )
      fail();
  }
}

export function discordPeer({ home, revision, botId, key }) {
  if (!digest(key) || !flake(botId) || !label(revision) || !matches(home, /^[a-z][a-z0-9-]{0,40}$/)) fail();
  const sign = (direction, body) =>
    createHmac('sha256', Buffer.from(key, 'hex'))
      .update(JSON.stringify([version, home, revision, botId, direction, body]))
      .digest();
  function seal(direction, value) {
    const body = JSON.stringify([Date.now(), value]);
    return { body, mac: sign(direction, body).toString('hex') };
  }
  function open(direction, envelope) {
    const { body, mac } = envelope ?? {};
    if (
      !digest(mac) ||
      typeof body !== 'string' ||
      body.length > 32000 ||
      !timingSafeEqual(sign(direction, body), Buffer.from(mac, 'hex'))
    )
      fail();
    const [at, value] = JSON.parse(body);
    if (!Number.isSafeInteger(at) || at > Date.now() + 5000 || Date.now() - at > 30000) fail();
    return value;
  }
  function inbound(message) {
    validate(message);
    if (message.home !== home || message.botId !== botId || message.revision !== revision) fail();
  }
  return {
    async send(message, exchange) {
      inbound(message);
      const request = seal('in', message);
      const { reference, reply } = open('out', await exchange(request));
      if (reference !== request.mac || !text(reply, 2000)) fail();
      return reply === '[NO_REPLY]' ? null : { text: reply };
    },
    async receive(envelope, answer) {
      const message = open('in', envelope);
      inbound(message);
      const reply = await answer(message);
      if (!text(reply, 2000)) fail();
      return seal('out', { reference: envelope.mac, reply });
    },
  };
}

export function createDiscordAgent({ dir }) {
  const read = (file) => readFileSync(join(dir, file));
  const snapshot = read('agent.json');
  const config = JSON.parse(snapshot);
  if (!exact(config, 'botId,home,key,revision,url')) fail();
  const peer = discordPeer(config);
  const tls = {
    ca: read('agent-ca.crt'),
    cert: read('agent-client.crt'),
    key: read('agent-client.key'),
    peer: `discord-home-${config.home}`,
  };
  return {
    async handle(message) {
      try {
        if (!snapshot.equals(read('agent.json'))) fail();
        const result = await peer.send(message, (envelope) => post({ tls, url: config.url, envelope }));
        if (!snapshot.equals(read('agent.json'))) fail();
        return result;
      } catch {
        fail();
      }
    },
  };
}
