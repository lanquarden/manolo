import { createHash, createPublicKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { BROWSER_OWNER } from './principal.mjs';
import { isRoomChatId, isRoomMemberId, normalizeRoomInstructions } from './telegram-room.mjs';

export const ID = /^[A-Za-z0-9_-]{1,128}$/;
const TG_ID = /^[1-9][0-9]{0,15}$/;
export const SNOWFLAKE = /^[1-9][0-9]{16,19}$/;
const ENV_NAME = /^[A-Z][A-Z0-9_]*$/;
const CREDENTIAL = /^[\x21-\x7e]{32,256}$/;
const DEMO_CREDENTIAL = /^[\x21-\x7e]{1,256}$/;
export const key = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
export const routeKey = ({ transport, userId, chatId }) => JSON.stringify([transport, userId, chatId]);
export const edgeKey = (from, to) => JSON.stringify([from, to]);

function invariant(ok, message) {
  if (!ok) throw new Error(message);
}

function object(value, label, shape) {
  invariant(value && typeof value === 'object' && !Array.isArray(value), `Expected object: ${label}`);
  if (shape) invariant(Object.keys(value).length === shape.length && shape.every(k => Object.hasOwn(value, k)), `Invalid fields: ${label}`);
  return value;
}

function identifier(value, label) {
  invariant(typeof value === 'string' && ID.test(value), `Invalid identifier: ${label}`);
  return value;
}

// A browser owner is the one principal that may never carry a namespace prefix: `telegram:<id>` and `device:<subject>` are
// transport and device principals, and a browser session that could spell one would make an unrelated browser owner
// indistinguishable from that transport user (design §4, §7). Refused here, at config load, rather than left to whichever
// surface happens to compare the string first.
function browserOwner(value, label) {
  invariant(!String(value).includes(':'), `Browser owner names must not contain a colon: ${label}`);
  invariant(typeof value === 'string' && BROWSER_OWNER.test(value), `Invalid identifier: ${label}`);
  return value;
}

// A reader is an existing browser owner, not a way to acquire an agent. The public
// names are operator-chosen aliases; Board-authored prose is never a display name.
const alias = value => typeof value === 'string' && /^[a-z][a-z0-9_-]{0,62}$/.test(value);

// Only public verification material. The configured actor maps to one personal
// agent and a closed set of public Blueprint / profile / model combinations.
function boardVerification(config, actors, blueprints) {
  object(config, 'Board verification', ['instance', 'publishers']);
  const { instance, publishers: entries } = config;
  invariant(typeof instance === 'string' && /^[a-f0-9]{64}$/.test(instance), 'Invalid Board instance');
  invariant(Array.isArray(entries) && entries.length, 'Expected Board publishers');
  const publishers = new Map();
  const keyOwners = new Map();
  const identities = new Map([...actors].map(([id, name]) => [name, id]));
  for (const entry of entries) {
    object(entry, 'Board publisher', ['actor', 'agent', 'publicKey', 'pins']);
    const { actor, agent, publicKey, pins } = entry;
    invariant(identities.has(actor) && !publishers.has(actor) && alias(agent), 'Invalid Board publisher');
    invariant(typeof publicKey === 'string' && /^[A-Za-z0-9_-]{43}$/.test(publicKey)
      && Buffer.from(publicKey, 'base64url').toString('base64url') === publicKey
      && publicKey !== 'A'.repeat(43) && publicKey !== 'AQ' + 'A'.repeat(41), 'Invalid Board verification key');
    invariant(!keyOwners.has(publicKey) || keyOwners.get(publicKey) === agent, 'Shared publisher key');
    keyOwners.set(publicKey, agent);
    const key = createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519', x: publicKey } });
    invariant(Array.isArray(pins) && pins.length, 'Expected Board publisher pins');
    const allowed = new Set();
    for (const pin of pins) {
      object(pin, 'Board publisher pin', ['blueprint', 'profile', 'model']);
      invariant(blueprints.includes(pin.blueprint) && alias(pin.profile) && alias(pin.model), 'Invalid public pin');
      allowed.add([pin.blueprint, pin.profile, pin.model].join(':'));
    }
    invariant(allowed.size === pins.length, 'Duplicate public pin');
    publishers.set(actor, { agent, key, identity: identities.get(actor), allowed });
  }
  return { instance, publishers };
}

function boardReaders(entries, owners, credential) {
  const grants = new Map();
  const identities = new Map();
  for (const [board, entry] of Object.entries(object(entries, 'sharedBoards'))) {
    invariant(alias(board), 'Invalid shared Board name');
    const verify = Object.hasOwn(entry ?? {}, 'verification');
    object(entry, 'shared Board', ['url', 'channel', 'blueprints', 'actors', 'readers', ...(verify ? ['verification'] : [])]);
    const { url, channel, blueprints } = entry;
    const base = typeof url === 'string' && URL.parse(url);
    invariant(base && (base.protocol === 'https:' || (base.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(base.hostname)))
      && (url === base.origin || (url === base.origin + base.pathname && /^(?:\/[a-zA-Z0-9_-]+)+$/.test(base.pathname))),
    'Use a canonical HTTPS Board base URL without credentials, query, fragment or trailing slash');
    invariant(typeof channel === 'string' && channel.length <= 255 && channel.split('/').every(alias), 'Invalid shared Board channel');
    invariant(Array.isArray(blueprints) && blueprints.every(alias) && new Set(blueprints).size === blueprints.length,
      'Invalid public Blueprint names');
    const actors = new Map(Object.entries(object(entry.actors, 'shared Board actors')));
    invariant([...actors].every(([actor, name]) => /^[a-zA-Z0-9:_.@+/-]{1,256}$/.test(actor) && alias(name))
      && new Set(actors.values()).size === actors.size, 'Invalid public Board actor aliases');
    const verification = verify ? boardVerification(entry.verification, actors, blueprints) : undefined;
    const readers = Object.entries(object(entry.readers, 'shared Board readers'));
    invariant(readers.length, 'Expected Board readers');
    for (const [owner, reader] of readers) {
      invariant(owners.has(owner), 'Unknown Board reader');
      object(reader, 'Board reader', ['principal', 'tokenEnv']);
      const { principal, tokenEnv } = reader;
      invariant(typeof principal === 'string' && /^[a-zA-Z0-9:_.@/-]{1,256}$/.test(principal)
        && !principal.startsWith('board:') && principal !== 'everyone', 'Invalid Board principal');
      const identity = JSON.stringify([base.origin, principal]);
      invariant(!identities.has(identity) || identities.get(identity) === owner, 'Do not share a Board principal');
      identities.set(identity, owner);
      const token = credential(tokenEnv);
      invariant(CREDENTIAL.test(token), 'Invalid Board credential');
      if (!grants.has(owner)) grants.set(owner, new Map());
      grants.get(owner).set(board, { url, channel, principal, token, actors, blueprints, board, verification });
    }
  }
  return grants;
}

/**
 * `demo` relaxes only the 32-character minimum on owner passwords. The relay
 * enables it for loopback-only listeners so a local smoke test can use short
 * credentials without weakening an ordinary deployment.
 */
export function loadRelayConfig(path, env = process.env, { demo = false } = {}) {
  if (!path) throw new Error('Set MANOLO_RELAY_CONFIG to a JSON config file');
  const raw = object(JSON.parse(readFileSync(path, 'utf8')), 'config');
  object(raw, 'config', ['agents', 'owners', 'routes', 'inbox', ...(Object.hasOwn(raw, 'rooms') ? ['rooms'] : []),
    ...(Object.hasOwn(raw, 'sharedBoards') ? ['sharedBoards'] : [])]);
  const secrets = new Set();
  function credential(name) {
    invariant(typeof name === 'string' && ENV_NAME.test(name), 'Invalid credentials env var name');
    const value = env[name];
    invariant(typeof value === 'string' && (demo ? DEMO_CREDENTIAL : CREDENTIAL).test(value),
      demo ? `Set ${name} to a printable ASCII demo credential` : `Set ${name} to an independent 32–256 character credential`);
    invariant(!secrets.has(value), `Reused credential: ${name}`);
    secrets.add(value);
    return value;
  }
  const agents = new Map(Object.entries(object(raw.agents, 'agents')).map(([id, entry]) => {
    identifier(id, 'agent');
    object(entry, 'agent', ['url', 'tokenEnv']);
    const url = typeof entry.url === 'string' ? URL.parse(entry.url) : null;
    invariant(url && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash, 'Agent URL must be an HTTP(S) origin');
    return [id, { url: url.origin, token: credential(entry.tokenEnv) }];
  }));
  invariant(agents.size > 0, 'Configure at least one agent');
  function agentId(id) {
    invariant(agents.has(identifier(id, 'agent reference')), 'Unknown agent reference');
    return id;
  }
  const owners = new Map(Object.entries(object(raw.owners, 'owners')).map(([name, entry]) => {
    browserOwner(name, 'owner');
    object(entry, 'owner', ['agent', 'passwordEnv']);
    return [name, { agent: agentId(entry.agent), password: credential(entry.passwordEnv) }];
  }));
  invariant(new Set([...owners.values()].map(owner => owner.agent)).size === owners.size, 'One browser owner per agent in the PoC');
  const routes = new Map();
  invariant(Array.isArray(raw.routes) && Array.isArray(raw.inbox), 'Expected routes and inbox arrays');
  for (const entry of raw.routes) {
    object(entry, 'route', ['transport', 'userId', 'chatId', 'agent']);
    const { transport, userId, chatId } = entry;
    if (transport === 'telegram') {
      invariant(typeof userId === 'string' && TG_ID.test(userId) && chatId === userId && Number.isSafeInteger(Number(userId)), 'Configure an exact Telegram private user/chat pair');
    } else if (transport === 'discord') {
      invariant(typeof userId === 'string' && SNOWFLAKE.test(userId) && typeof chatId === 'string' && SNOWFLAKE.test(chatId), 'Configure exact Discord user and DM channel snowflakes as strings');
    } else throw new Error('Unknown transport in route');
    const id = routeKey(entry);
    invariant(!routes.has(id), 'Duplicate transport route');
    routes.set(id, agentId(entry.agent));
  }
  const rooms = new Map();
  const roomEntries = Object.hasOwn(raw, 'rooms') ? raw.rooms : [];
  invariant(Array.isArray(roomEntries), 'Expected rooms array');
  for (const entry of roomEntries) {
    object(entry, 'room');
    object(entry, 'room', ['transport', 'chatId', 'agent', 'wake', 'members',
      ...(Object.hasOwn(entry, 'instructions') ? ['instructions'] : [])]);
    const { transport, chatId, agent, wake, members, instructions = '' } = entry;
    invariant(transport === 'telegram' && isRoomChatId(chatId), 'Configure a negative Telegram room chat ID as a string');
    invariant(!rooms.has(chatId), 'Configure only one agent per Telegram room');
    invariant(wake === 'all' || wake === 'mentions', 'Telegram room wake must be all or mentions');
    invariant(Array.isArray(members) && members.length > 0 && members.every(isRoomMemberId) &&
      new Set(members).size === members.length, 'Configure a nonempty Telegram room member allowlist of unique positive user ID strings');
    rooms.set(chatId, { agent: agentId(agent), wake, members: new Set(members), instructions: normalizeRoomInstructions(instructions) });
  }
  const inbox = new Set();
  for (const entry of raw.inbox) {
    object(entry, 'inbox edge', ['from', 'to']);
    const from = agentId(entry.from);
    const to = agentId(entry.to);
    invariant(from !== to, 'Inbox edges must connect different agents');
    inbox.add(edgeKey(from, to));
  }
  const transports = new Set(raw.routes.map(route => route.transport));
  if (rooms.size) transports.add('telegram');
  const sharedBoards = boardReaders(Object.hasOwn(raw, 'sharedBoards') ? raw.sharedBoards : {}, owners, credential);
  return { agents, owners, routes, rooms, inbox, transports, sharedBoards };
}
