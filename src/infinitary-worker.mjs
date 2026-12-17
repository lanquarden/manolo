#!/usr/bin/env node
import { createHash, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { access, mkdir, realpath, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { isIP } from 'node:net';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ADMISSION_HEADER, OWNER_HEADER, createAdmission } from './authority.mjs';
import { hasBody, isObject, matchingContentType, ownFields, parseUtf8Json, readBoundedBody } from './http-body.mjs';
import { isBrowserOwner } from './principal.mjs';
import { COMPONENT, healthz } from './protocol.mjs';
import { ID, key } from './relay-config.mjs';
import { VOICE_TURN_SOURCE } from './speech.mjs';

const TURN_PATH = /^\/v1\/turns\/([A-Za-z0-9_-]{1,128})$/;
const CONTINUATION = /^inbox-answer-[0-9a-f]{64}$/;
const TELEGRAM_ID = /^[1-9][0-9]{0,15}(?![\s\S])/;
const TOKEN = /^[!-~]{32,256}$/;
const BEARER = /^Bearer ([!-~]{32,256})$/i;
const MAX_HISTORY_BYTES = 2 * 1024 * 1024;
const digest = value => createHash('sha256').update(value, 'utf8').digest();
const canonicalPath = value => typeof value === 'string' && !value.includes('\0') && isAbsolute(value) && resolve(value) === value;
const absolutePath = value => typeof value === 'string' && !value.includes('\0') && isAbsolute(value);
const digits = value => typeof value === 'string' && TELEGRAM_ID.test(value);

function configuration({ identity, token, publicKeys, owners, host, port }) {
  const invalid = () => { throw new TypeError('Invalid Infinitary worker configuration'); };
  if ((!ownFields(identity, 'agent', 'profile', 'owner') && !ownFields(identity, 'agent', 'profile', 'owner', 'telegram')) ||
      !isBrowserOwner(identity.agent) || !isBrowserOwner(identity.owner) || !canonicalPath(identity.profile) ||
      typeof token !== 'string' || !TOKEN.test(token) || !isObject(publicKeys) ||
      typeof host !== 'string' || !(host === 'localhost' || isIP(host)) ||
      !Number.isInteger(port) || port < 0 || port > 65535) invalid();

  const { agent, owner, telegram } = identity;
  const sessions = new Map([[owner, key('web-session', owner, agent)]]);
  if (Object.hasOwn(identity, 'telegram')) {
    if (!ownFields(telegram, 'bot', 'user') || !digits(telegram.bot) || !digits(telegram.user)) invalid();
    const { bot, user } = telegram;
    sessions.set(`telegram:${user}`, key('telegram', bot, user, user, agent));
  }
  if (!Array.isArray(owners) || [...owners].some(principal => !sessions.has(principal)) || new Set(owners).size !== owners.length) invalid();
  // Compile only the active grants. A binding can survive restart while a grant is withdrawn.
  const grants = new Map(owners.map(principal => [principal, sessions.get(principal)]));
  return { agent, grants, expected: digest(token), admission: createAdmission({ publicKeys }) };
}

function ordinaryText(text) {
  // The relay embeds these two synthetic transport/context wrappers in its text field without adding a field.
  return typeof text === 'string' && text.length <= 4000 && text.isWellFormed() && text.trim() &&
    !/^[\p{Cf}\s]*\//u.test(text) && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(text) &&
    !/\[manolo:/iu.test(text) && !text.startsWith(VOICE_TURN_SOURCE) && !text.startsWith('[Continuity ');
}

const singleHeader = (req, name) => {
  const values = req.headersDistinct[name];
  return values?.length === 1 ? values[0] : undefined;
};

function reply(res, status, value, headers) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
    'content-length': Buffer.byteLength(body), ...headers,
  });
  res.end(body);
}

export async function startInfinitaryWorker({ identity, token, publicKeys, turns, host = '127.0.0.1', port = 0, owners }) {
  const { agent, grants, expected, admission } = configuration({ identity, token, publicKeys, owners, host, port });
  if (!turns || !['submit', 'status', 'history'].every(method => typeof turns[method] === 'function')) {
    throw new TypeError('Invalid Infinitary turn store');
  }

  async function handle(req, res) {
    const reject = (status, error, headers) => reply(res, status, { error }, {
      ...headers, ...(!req.readableEnded && hasBody(req) && { connection: 'close' }),
    });
    const get = req.method === 'GET';
    if (get && req.url === '/healthz' && !hasBody(req)) return reply(res, 200, healthz(COMPONENT.worker));
    const match = TURN_PATH.exec(req.url);
    const history = get && req.url === '/v1/conversations';
    if (!history && !(match && (get || req.method === 'PUT'))) return reject(404, 'not found');

    const bearer = BEARER.exec(singleHeader(req, 'authorization') ?? '');
    if (!bearer || !timingSafeEqual(digest(bearer[1]), expected)) {
      return reject(401, 'unauthorized', { 'www-authenticate': 'Bearer' });
    }
    const owner = singleHeader(req, OWNER_HEADER);
    const session = grants.get(owner);
    if (session === undefined) return reject(403, 'forbidden');
    if (Object.keys(req.headersDistinct).some(name => name.startsWith('x-manolo-') &&
      name !== OWNER_HEADER && (get || name !== ADMISSION_HEADER))) return reject(400, 'unsupported request');

    if (get) {
      if (hasBody(req)) return reject(400, 'unsupported request');
      if (history) {
        const payload = { turns: await turns.history(owner) };
        if (Buffer.byteLength(JSON.stringify(payload)) >= MAX_HISTORY_BYTES) return reject(503, 'unavailable');
        return reply(res, 200, payload);
      }
      if (CONTINUATION.test(match[1])) return reject(404, 'not found');
      const current = await turns.status(owner, match[1]);
      return current === undefined ? reject(404, 'not found') : reply(res, 200, current);
    }

    if (!matchingContentType(req, 'application/json', { single: true }) || req.headers['content-encoding'] !== undefined) {
      return reject(415, 'expected JSON');
    }
    const bytes = await readBoundedBody(req, 32 * 1024);
    if (bytes === undefined) return reject(413, 'request too large');
    let body;
    try { body = parseUtf8Json(bytes); } catch { return reject(400, 'invalid turn'); }
    if (!ownFields(body, 'clientId', 'sessionId', 'text') || typeof body.clientId !== 'string' || !ID.test(body.clientId) ||
        typeof body.sessionId !== 'string' || !ordinaryText(body.text)) return reject(400, 'invalid turn');
    if (CONTINUATION.test(body.clientId)) return reject(409, 'turn ID already used');

    const turn = match[1];
    if (turn !== key('web', owner, agent, body.clientId) || body.sessionId !== session) return reject(403, 'admission refused');
    try {
      const token = singleHeader(req, ADMISSION_HEADER);
      if (admission.verify({ token, turn, agent, input: body.text }).owner !== owner) return reject(403, 'admission refused');
    } catch { return reject(403, 'admission refused'); }

    const result = await turns.submit({ owner, clientId: body.clientId, sessionId: session, text: body.text });
    if (result.status === 'conflict') return reject(409, 'turn ID already used');
    // The durable store did not reserve this ID. The relay can retry this pre-admission refusal.
    if (result.status === 'busy') return reject(429, 'worker busy');
    return reply(res, 200, result);
  }

  const server = createServer({ requestTimeout: 8000, headersTimeout: 5000, connectionsCheckingInterval: 1000 }, (req, res) => {
    handle(req, res).catch(() => {
      if (res.destroyed || res.headersSent) return res.destroy();
      // Do not surface profile paths, owner input, AXI output or journal errors.
      reply(res, 503, { error: 'unavailable' }, { connection: 'close' });
    });
  });
  await new Promise((ready, fail) => {
    server.once('error', fail);
    server.listen(port, host, () => { server.off('error', fail); ready(); });
  });
  const { address, family, port: boundPort } = server.address();
  const url = `http://${family === 'IPv6' ? `[${address}]` : address}:${boundPort}`;
  let closing;
  return { url, close: () => (closing ??= new Promise((done, fail) => {
    server.close(error => error ? fail(error) : done());
  })) };
}

const contains = (outer, inner) => {
  const path = relative(outer, inner);
  return path === '' || (path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path));
};

async function run(env) {
  if (env.INFINITARY_AXI_KEY !== undefined || env.FM3000_AXI_KEY !== undefined) throw new Error('Captain shell required');
  const { MANOLO_AGENT_ID: agent, MANOLO_INFINITARY_OWNER: owner, MANOLO_AGENT_TOKEN: token,
    MANOLO_TELEGRAM_BOT_ID: bot, MANOLO_INFINITARY_TELEGRAM_USER: user, MANOLO_OWNERS: enabled,
    MANOLO_DATA_DIR: stateDir, INFINITARY_DATA: profileDir, INFINITARY_AXI: executable,
    HOST: host = '127.0.0.1', PORT: portText = '8080' } = env;
  if (![stateDir, profileDir, executable].every(absolutePath) || (bot === undefined) !== (user === undefined) ||
      typeof enabled !== 'string' || !/^(?:0|[1-9][0-9]{0,4})$/.test(portText)) throw new Error('Invalid startup configuration');
  const owners = enabled.trim() === '' ? [] : enabled.split(',').map(value => value.trim());
  const port = Number(portText);
  const publicKeys = JSON.parse(env.MANOLO_ADMISSION_PUBLIC_KEYS);
  const profile = await realpath(profileDir);
  const identity = { agent, profile, owner, ...(bot !== undefined && { telegram: { bot, user } }) };
  configuration({ identity, token, publicKeys, owners, host, port });
  const binary = await realpath(executable);
  if (!(await stat(binary)).isFile() || !(await stat(profile)).isDirectory()) throw new Error('Invalid startup paths');
  await access(binary, constants.X_OK);

  // Resolve the parent before mkdir, so a misplaced state path never creates anything inside the stock profile.
  const statePath = resolve(stateDir);
  const parent = await realpath(dirname(statePath));
  const candidate = join(parent, basename(statePath));
  if (contains(profile, candidate) || contains(candidate, profile)) throw new Error('State must be separate');
  await mkdir(candidate, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
  const state = await realpath(candidate);
  const info = await stat(state);
  if (contains(profile, state) || contains(state, profile) || !info.isDirectory() || (info.mode & 0o7777) !== 0o700 ||
      info.uid !== process.getuid()) throw new Error('State must be private and separate');

  const { openAxi } = await import('./infinitary-axi.mjs');
  const { openInfinitaryTurns } = await import('./infinitary-turns.mjs');
  const axi = await openAxi({ binary, profile, state });
  const turns = openInfinitaryTurns({ state, identity, axi });
  let worker;
  try { worker = await startInfinitaryWorker({ identity, token, publicKeys, turns, host, port, owners }); }
  catch (error) { await turns.close(); throw error; }
  const stop = async () => {
    const deadline = setTimeout(() => process.exit(1), 20_000).unref();
    try { await worker.close(); } finally { await turns.close(); clearTimeout(deadline); }
  };
  const onSignal = () => {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    void stop().catch(() => { console.error('Infinitary worker shutdown failed'); process.exitCode = 1; });
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  console.log(`infinitary worker listening on ${new URL(worker.url).host}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  run(process.env).catch(() => { console.error('Infinitary worker startup failed'); process.exitCode = 1; });
}
