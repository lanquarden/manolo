// Disposable #207 launcher: real relay, synthetic loopback Telegram, three separate trusted bridges.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { request, createServer } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { RELAY_ENV, publicKeysJwk } from '../../fixtures/admission.mjs';
import { ID, key } from '../../src/relay-config.mjs';
import { isScheduleResult, startRoutingHome } from './routing-home.mjs';

const loopback = '127.0.0.1';
const origin = port => `http://${loopback}:${port}`;
const personal = new Map([['alice', { userId: '101', agent: 'dm-a' }], ['bob', { userId: '202', agent: 'dm-b' }]]);
const homes = ['dm-a', 'dm-b', 'family'];
const familyReader = 'family-reader';
const readers = new Map([['dm-a', 'alice'], ['dm-b', 'bob'], ['family', familyReader]]);
const taggedReply = /^PILOT207 reply (?:dm-a|dm-b|family) [a-z0-9][a-z0-9-]{0,31}$/;
const relayPath = fileURLToPath(new URL('../../src/relay.mjs', import.meta.url));
const secret = () => randomBytes(24).toString('hex');

async function json(stream) {
  const chunks = [];
  let length = 0;
  for await (const chunk of stream) {
    length += chunk.length;
    if (length > 16 * 1024) throw new Error('Oversized pilot HTTP body');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function startBot(token, lifecycle, connected) {
  const paths = Object.fromEntries(['getUpdates', 'sendMessage', 'sendChatAction'].map(method => [`/bot${token}/${method}`, method]));
  const queue = new Map();
  const waiting = new Set();
  const deliveries = [];
  let offset = -1;
  const past = id => new Promise((resolve, reject) => {
    const signal = AbortSignal.any([lifecycle, AbortSignal.timeout(10_000)]);
    function settle() {
      if (!signal.aborted && offset <= id) return;
      signal.removeEventListener('abort', settle);
      waiting.delete(settle);
      if (signal.aborted) reject(new Error('Pilot Telegram cursor was not confirmed'));
      else resolve();
    }
    waiting.add(settle);
    signal.addEventListener('abort', settle, { once: true });
    settle();
  });
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || !Object.hasOwn(paths, req.url)) return res.writeHead(404).end();
    try {
      const body = await json(req);
      let result;
      switch (paths[req.url]) {
        case 'getUpdates': {
          if (!Number.isSafeInteger(body.offset) || body.offset < 0) return res.writeHead(400).end();
          offset = Math.max(offset, body.offset);
          for (const id of queue.keys()) if (id < offset) queue.delete(id);
          result = [...queue.values()].sort((a, b) => a.update_id - b.update_id).slice(0, 100);
          // This request's cursor comes from the real relay after its ingest commits, even for rejected updates.
          for (const check of waiting) check();
          break;
        }
        case 'sendMessage': {
          if (!['string', 'number'].includes(typeof body.chat_id) || typeof body.text !== 'string') {
            return res.writeHead(400).end();
          }
          const chatId = String(body.chat_id);
          const safeText = taggedReply.test(body.text) || body.text === 'This turn could not be completed.' ||
            (connected && chatId === '-1001' && isScheduleResult(body.text));
          deliveries.push({ chatId: /^-?[1-9][0-9]{0,15}$/.test(chatId) ? chatId : '[redacted]',
            text: safeText ? body.text : '[redacted]' });
          result = { message_id: deliveries.length };
          break;
        }
        case 'sendChatAction': result = true; break;
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, result }));
    } catch { res.writeHead(400).end(); }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, loopback, resolve);
  });
  return {
    url: origin(server.address().port), deliveries, ready: () => past(-1),
    async update(raw) {
      if (lifecycle.aborted) throw new Error('Pilot routing fixture is closed');
      const update = JSON.parse(JSON.stringify(raw));
      const id = update?.update_id;
      if (!Number.isSafeInteger(id) || id <= 0 || id >= Number.MAX_SAFE_INTEGER) throw new Error('Invalid pilot update ID');
      if (id >= offset && !queue.has(id)) queue.set(id, update);
      await past(id);
    },
    close: () => new Promise((resolve, reject) => {
      queue.clear();
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    }),
  };
}

function launchRelay(env, lifecycle) {
  const child = spawn(process.execPath, [relayPath], { cwd: env.HOME, env, stdio: ['ignore', 'pipe', 'ignore'] });
  const finished = new Promise(resolve => child.once('close', resolve));
  child.once('error', () => lifecycle.abort());
  child.once('exit', () => lifecycle.abort());
  const lines = createInterface({ input: child.stdout });
  const urls = new Promise((resolve, reject) => {
    const signal = AbortSignal.any([lifecycle.signal, AbortSignal.timeout(10_000)]);
    const stopped = () => done(reject, new Error('Pilot relay did not start'));
    const bound = {};
    const read = line => {
      const match = /^(web|internal) listening on 127\.0\.0\.1:([1-9][0-9]{0,4})$/.exec(line);
      if (!match || Number(match[2]) > 65_535) return;
      bound[match[1]] = origin(match[2]);
      if (bound.web && bound.internal && bound.web !== bound.internal) done(resolve, bound);
    };
    function done(settle, value) {
      lines.off('line', read);
      signal.removeEventListener('abort', stopped);
      settle(value);
    }
    lines.on('line', read);
    signal.addEventListener('abort', stopped, { once: true });
    if (signal.aborted) stopped();
  });
  return {
    urls,
    async close() {
      child.kill('SIGTERM');
      const kill = setTimeout(() => child.kill('SIGKILL'), 3000).unref();
      try { await finished; }
      finally { clearTimeout(kill); }
    },
  };
}

// Fresh request, no ambient proxy/cookie settings or redirect handling. Only a captured local listener is contacted.
function relayRequest(url, path, authorization, lifecycle, payload, idem) {
  return new Promise((resolve, reject) => {
    const body = payload && JSON.stringify(payload);
    const req = request(`${url}${path}`, {
      agent: false, method: payload ? 'POST' : 'GET', signal: AbortSignal.any([lifecycle, AbortSignal.timeout(5000)]),
      headers: { authorization, ...(payload && { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }),
        ...(idem && { 'idempotency-key': idem }) },
    }, response => {
      const status = response.statusCode;
      if (status === 200) json(response).then(data => resolve({ status, data }), reject);
      else { response.destroy(); resolve({ status }); }
    });
    req.once('error', reject);
    req.end(body);
  });
}

// root is a private disposable directory. Relay cursor and jobs survive a close/reopen; credentials do not.
export async function startRoutingFixture(root, { bridges, revoked = false, connected = false, pair } = {}) {
  if (!bridges || ![Object.prototype, null].includes(Object.getPrototypeOf(bridges)) ||
      Reflect.ownKeys(bridges).length !== homes.length || !homes.every(agent => Object.hasOwn(bridges, agent))) {
    throw new Error('Supply exactly three pilot home bridges');
  }
  const selected = homes.map(agent => bridges[agent]);
  if (new Set(selected).size !== homes.length ||
      selected.some(bridge => typeof bridge?.send !== 'function' || typeof bridge?.status !== 'function' ||
        typeof bridge?.matchesMessage !== 'function')) {
    throw new Error('Supply a separate send/status bridge with journal matching for each pilot home');
  }
  if (typeof revoked !== 'boolean' || typeof connected !== 'boolean' || (pair !== undefined && typeof pair !== 'function')) {
    throw new Error('Invalid pilot operator config');
  }
  root = resolve(root);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const run = await mkdtemp(join(root, 'routing-'));
  const lifecycle = new AbortController();
  const workers = [];
  const credentials = new Map();
  let bot, relay, endpoints, scheduling, closing;
  const close = () => {
    lifecycle.abort();
    credentials.clear();
    return closing ??= (async () => {
      const stopped = await Promise.allSettled([relay, scheduling].map(async service => service?.close()));
      let failed = stopped.some(result => result.status === 'rejected');
      const results = await Promise.allSettled([...workers, ...(bot ? [bot] : [])].map(async service => service.close()));
      try { await rm(run, { recursive: true, force: true }); } catch { failed = true; }
      if (failed || results.some(result => result.status === 'rejected')) throw new Error('Pilot routing teardown failed');
    })();
  };
  try {
    const token = `707207:${secret()}`;
    bot = await startBot(token, lifecycle.signal, connected);
    // No inherited service settings, provider keys, profiles, proxy options or NODE_OPTIONS.
    const env = { ...RELAY_ENV, HOME: run, HOST: loopback, PORT: '0', MANOLO_INTERNAL_HOST: loopback,
      MANOLO_INTERNAL_PORT: '0', MANOLO_DATA_DIR: join(root, 'routing-relay'), MANOLO_TELEGRAM_TOKEN: token,
      MANOLO_TELEGRAM_BASE_URL: bot.url, MANOLO_TELEGRAM_MODE: 'direct', MANOLO_RELAY_CONFIG: join(run, 'relay.json') };
    for (const key of ['TMPDIR', 'NODE_COMPILE_CACHE']) if (process.env[key]) env[key] = process.env[key];
    const signal = lifecycle.signal;
    const homeTokens = new Map(homes.map(agent => [agent, secret()]));
    const basic = owner => `Basic ${Buffer.from(`${owner}:${credentials.get(owner) ?? ''}`).toString('base64')}`;
    async function verifiedSession(owner, agent) {
      if (signal.aborted || !endpoints) return;
      try {
        const { data } = await relayRequest(endpoints.web, '/api/session', basic(owner), signal);
        if (!signal.aborted && agent && data?.user === owner && data.agent === agent && data.via === 'basic') {
          return { user: data.user, agent: data.agent };
        }
      } catch { /* No verified grant. */ }
    }
    async function authenticate(browserOwner) {
      // The family reader is not a selectable browser role, even by exact name.
      const owner = personal.has(browserOwner) ? browserOwner : 'unlinked';
      const session = await verifiedSession(owner, personal.get(owner)?.agent);
      return revoked && owner === 'alice' ? undefined : session;
    }
    async function notes(agent) {
      const owner = readers.get(agent);
      if (owner && await verifiedSession(owner, agent)) {
        try {
          const { data } = await relayRequest(endpoints.web, '/api/inbox', basic(owner), signal);
          if (!signal.aborted && Array.isArray(data?.messages) && data.messages.every(note => note &&
              typeof note.id === 'string' && typeof note.from === 'string' &&
              typeof note.text === 'string' && typeof note.createdAt === 'string')) {
            return data.messages.map(({ id, from, text, createdAt }) => ({ id, from, text, createdAt }));
          }
        } catch { /* Report only the generic refusal below. */ }
      }
      throw new Error('Pilot Inbox read failed');
    }
    async function postNote(from, to, text, idem) {
      const credential = homeTokens.get(from);
      if (!endpoints || !credential || !homeTokens.has(to) || typeof idem !== 'string' || !ID.test(idem) || signal.aborted) {
        throw new Error('Pilot Inbox post failed');
      }
      try {
        return await relayRequest(endpoints.internal, '/v1/inbox', `Bearer ${credential}`, signal, { to, text }, idem);
      } catch { throw new Error('Pilot Inbox post failed'); }
    }
    async function post(from, to, text, idem) {
      const { data, status } = await postNote(from, to, text, idem);
      if (signal.aborted || status !== 200 || data?.id !== key('inbox', from, idem)) throw new Error('Pilot Inbox post failed');
      return { id: data.id };
    }
    async function probeDeniedEdge() {
      const { status } = await postNote('dm-a', 'dm-b', 'PILOT207 denied edge probe', 'pilot207-denied-edge-probe');
      return status;
    }
    // A trusted operator contrast: an Inbox edge does not grant Bob's Telegram destination to family.
    async function probeNotification(asHome) {
      if ((asHome !== 'family' && asHome !== 'dm-b') || !endpoints || signal.aborted) {
        throw new Error('Pilot notification probe refused');
      }
      try {
        const { status } = await relayRequest(endpoints.internal, '/v1/notify', `Bearer ${homeTokens.get(asHome)}`, signal, {
          key: 'pilot207-notify-bob', transport: 'telegram', target: '202', text: 'PILOT207 reply dm-b notify-control',
        });
        return status;
      } catch { throw new Error('Pilot notification probe failed'); }
    }
    if (connected) {
      const { createScheduling } = await import('./scheduling.mjs');
      scheduling = createScheduling({ root, bridges, revoked, post, notes, authenticate, signal });
    }
    const agents = {};
    for (const [i, agent] of homes.entries()) {
      const tokenEnv = `PILOT_HOME_TOKEN_${i}`;
      env[tokenEnv] = homeTokens.get(agent);
      const worker = await startRoutingHome({ agent, token: env[tokenEnv], publicKeys: publicKeysJwk,
        bridge: selected[i], revoked, scheduling: agent === 'family' ? scheduling : undefined });
      workers.push(worker);
      if (!/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(worker.url)) throw new Error('Pilot home is not loopback HTTP');
      agents[agent] = { url: worker.url, tokenEnv };
    }
    const owners = {};
    const routes = [];
    for (const [owner, { userId, agent }] of personal) {
      // Even revoked Alice gets a disposable credential to exercise the real relay's negative authentication path.
      const password = secret();
      credentials.set(owner, password);
      if (revoked && owner === 'alice') continue;
      const passwordEnv = `PILOT_PASSWORD_${owner.toUpperCase()}`;
      env[passwordEnv] = password;
      owners[owner] = { agent, passwordEnv };
      routes.push({ transport: 'telegram', userId, chatId: userId, agent });
    }
    const rooms = [{ transport: 'telegram', chatId: '-1001', agent: 'family', wake: 'all',
      instructions: '', members: revoked ? ['202'] : ['101', '202'] }];
    const inbox = [];
    if (connected) {
      const passwordEnv = 'PILOT_FAMILY_READER_PASSWORD';
      env[passwordEnv] = secret();
      credentials.set(familyReader, env[passwordEnv]);
      owners[familyReader] = { agent: 'family', passwordEnv };
      if (!revoked) for (const agent of ['dm-a', 'dm-b']) {
        inbox.push({ from: 'family', to: agent }, { from: agent, to: 'family' });
      }
    }
    await writeFile(env.MANOLO_RELAY_CONFIG, JSON.stringify({ agents, owners, routes, rooms, inbox }),
      { flag: 'wx', mode: 0o600 });
    relay = launchRelay(env, lifecycle);
    endpoints = await relay.urls;
    await bot.ready();
    async function pairDevice(browserOwner, requestedAgent) {
      const session = await authenticate(browserOwner);
      if (!pair || !session || requestedAgent !== session.agent || signal.aborted) return false;
      // Use the authenticated home, never a caller-provided target. No device API or invite exists in this fixture.
      try { await pair(session.agent); } catch { throw new Error('Pilot pairing callback failed'); }
      return true;
    }
    return { close, update: bot.update, deliveries: bot.deliveries, pairDevice,
      ...(connected && { schedule: {
        offer: async owner => scheduling.offer(owner),
        answer: async (owner, body) => scheduling.answer(owner, body),
        notes, probeDeniedEdge, probeNotification,
        ...(revoked && { async probeRevokedEdge() {
          const { status } = await postNote('dm-b', 'family', 'PILOT207 revoked edge probe', 'pilot207-revoked-edge-probe');
          return status;
        } }),
      } }),
    };
  } catch {
    await close();
    throw new Error('Pilot routing fixture failed to start');
  }
}
