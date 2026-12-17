// Disposable #207 launcher: real relay, synthetic loopback Telegram, three separate trusted bridges.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { get, createServer } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { RELAY_ENV, publicKeysJwk } from '../../fixtures/admission.mjs';
import { startRoutingHome } from './routing-home.mjs';

const loopback = '127.0.0.1';
const origin = port => `http://${loopback}:${port}`;
const personal = new Map([['alice', { userId: '101', agent: 'dm-a' }], ['bob', { userId: '202', agent: 'dm-b' }]]);
const homes = ['dm-a', 'dm-b', 'family'];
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

async function startBot(token, lifecycle) {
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
          const safeText = taggedReply.test(body.text) || body.text === 'This turn could not be completed.';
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
  const url = new Promise((resolve, reject) => {
    const signal = AbortSignal.any([lifecycle.signal, AbortSignal.timeout(10_000)]);
    const stopped = () => done(reject, new Error('Pilot relay did not start'));
    const read = line => {
      const port = /^web listening on 127\.0\.0\.1:(\d+)$/.exec(line)?.[1];
      if (port) done(resolve, origin(port));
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
    url,
    async close() {
      child.kill('SIGTERM');
      const kill = setTimeout(() => child.kill('SIGKILL'), 3000).unref();
      try { await finished; }
      finally { clearTimeout(kill); }
    },
  };
}

// Fresh request, no ambient proxy/cookie settings and no redirect handling. Only the local relay is contacted.
function browserSession(url, authorization, lifecycle) {
  return new Promise((resolve, reject) => {
    const request = get(`${url}/api/session`, {
      agent: false, headers: { authorization }, signal: AbortSignal.any([lifecycle, AbortSignal.timeout(5000)]),
    }, response => {
      if (response.statusCode === 200) json(response).then(resolve, reject);
      else { response.destroy(); resolve(undefined); }
    });
    request.once('error', reject);
  });
}

// root is a private disposable directory. Relay cursor and jobs survive a close/reopen; credentials do not.
export async function startRoutingFixture(root, { bridges, revoked = false, pair } = {}) {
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
  if (typeof revoked !== 'boolean' || (pair !== undefined && typeof pair !== 'function')) throw new Error('Invalid pilot operator config');
  root = resolve(root);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const run = await mkdtemp(join(root, 'routing-'));
  const lifecycle = new AbortController();
  const workers = [];
  const credentials = new Map();
  let bot, relay, closing;
  const close = () => {
    lifecycle.abort();
    credentials.clear();
    return closing ??= (async () => {
      let failed = false;
      try { await relay?.close(); } catch { failed = true; }
      const results = await Promise.allSettled([...workers, ...(bot ? [bot] : [])].map(async service => service.close()));
      try { await rm(run, { recursive: true, force: true }); } catch { failed = true; }
      if (failed || results.some(result => result.status === 'rejected')) throw new Error('Pilot routing teardown failed');
    })();
  };
  try {
    const token = `707207:${secret()}`;
    bot = await startBot(token, lifecycle.signal);
    // No inherited service settings, provider keys, profiles, proxy options or NODE_OPTIONS.
    const env = { ...RELAY_ENV, HOME: run, HOST: loopback, PORT: '0', MANOLO_INTERNAL_HOST: loopback,
      MANOLO_INTERNAL_PORT: '0', MANOLO_DATA_DIR: join(root, 'routing-relay'), MANOLO_TELEGRAM_TOKEN: token,
      MANOLO_TELEGRAM_BASE_URL: bot.url, MANOLO_TELEGRAM_MODE: 'direct', MANOLO_RELAY_CONFIG: join(run, 'relay.json') };
    for (const key of ['TMPDIR', 'NODE_COMPILE_CACHE']) if (process.env[key]) env[key] = process.env[key];
    const agents = {};
    for (const [i, agent] of homes.entries()) {
      const tokenEnv = `PILOT_HOME_TOKEN_${i}`;
      env[tokenEnv] = secret();
      const worker = await startRoutingHome({ agent, token: env[tokenEnv], publicKeys: publicKeysJwk,
        bridge: selected[i], revoked });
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
    await writeFile(env.MANOLO_RELAY_CONFIG, JSON.stringify({ agents, owners, routes, rooms, inbox: [] }),
      { flag: 'wx', mode: 0o600 });
    relay = launchRelay(env, lifecycle);
    const [web] = await Promise.all([relay.url, bot.ready()]);
    async function pairDevice(browserOwner, requestedAgent) {
      if (lifecycle.signal.aborted) return false;
      const owner = personal.has(browserOwner) ? browserOwner : 'unlinked';
      const auth = `Basic ${Buffer.from(`${owner}:${credentials.get(owner) ?? ''}`).toString('base64')}`;
      let session;
      try { session = await browserSession(web, auth, lifecycle.signal); } catch { return false; }
      const permitted = personal.get(owner)?.agent;
      if (!pair || !permitted || (revoked && owner === 'alice') || lifecycle.signal.aborted ||
          requestedAgent !== permitted || session?.user !== owner || session.agent !== permitted || session.via !== 'basic') return false;
      // Use the authenticated home, never a caller-provided target. No device API or invite exists in this fixture.
      try { await pair(session.agent); } catch { throw new Error('Pilot pairing callback failed'); }
      return true;
    }
    return { close, update: bot.update, deliveries: bot.deliveries, pairDevice };
  } catch {
    await close();
    throw new Error('Pilot routing fixture failed to start');
  }
}
