import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { RELAY_ENV, publicKeysJwk, turnHeaders } from '../fixtures/admission.mjs';
import { OWNER_HEADER } from '../src/authority.mjs';
import { healthz } from '../src/protocol.mjs';
import { key } from '../src/relay-config.mjs';

const loopback = '127.0.0.1';
const agent = 'inf-home';
const owner = 'alice';
const botId = '123456';
const dmUser = '101';
const workerScript = fileURLToPath(new URL('../src/infinitary-worker.mjs', import.meta.url));
const relayScript = fileURLToPath(new URL('../src/relay.mjs', import.meta.url));
const axiFixture = fileURLToPath(new URL('./fixtures/infinitary-worker-axi.mjs', import.meta.url));
const secret = () => randomBytes(24).toString('hex');
const basic = (user, password) => `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;
const MARKER = /^([\s\S]+)\n\n\[manolo:([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\]$/;
const ALLOWED_ROW_KEYS = ['createdAt', 'id', 'reply', 'status', 'text'];
const HEALTH = 'inf:app:healthcheck';
const CONVERSE = 'inf:converse';
const THREAD = 'inf:conversation:thread';

async function until(check, description, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(50);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

async function call(url, path, { method = 'GET', auth, headers = {}, body } = {}) {
  const response = await fetch(`${url}${path}`, {
    method, redirect: 'error',
    headers: {
      ...(auth !== undefined && { authorization: auth }),
      ...(body !== undefined && { 'content-type': 'application/json' }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
  });
  const text = await response.text();
  let data;
  try { data = JSON.parse(text); } catch { /* A refusal may not be JSON. */ }
  return { status: response.status, text, data };
}

async function jsonl(path) {
  try {
    const raw = await readFile(path, 'utf8');
    if (!raw.trim()) return [];
    return raw.trim().split('\n').flatMap(line => {
      try { return [JSON.parse(line)]; } catch { return []; }
    });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

function cleanEnv(extra) {
  const env = { PATH: process.env.PATH };
  for (const name of ['TMPDIR', 'NODE_COMPILE_CACHE']) if (process.env[name] !== undefined) env[name] = process.env[name];
  return { ...env, ...extra };
}

function launch(script, env) {
  const child = spawn(process.execPath, [script], { cwd: env.HOME, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.on('data', chunk => { log += chunk; });
  child.stderr.on('data', chunk => { log += chunk; });
  const exited = once(child, 'exit');
  const end = async (signal = 'SIGTERM') => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill(signal);
      const kill = setTimeout(() => child.kill('SIGKILL'), 3000);
      kill.unref();
      try { await exited; } finally { clearTimeout(kill); }
    } else {
      await exited;
    }
  };
  const wait = async (pattern, description) => {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`${description} exited: ${log}`);
      }
      const match = pattern.exec(log);
      if (match) return match;
      await sleep(25);
    }
    throw new Error(`Timed out waiting for ${description}`);
  };
  return { child, end, wait };
}

async function startBot(token) {
  const available = [];
  const offsets = [];
  const sent = [];
  const methods = new Map(['getUpdates', 'sendMessage', 'sendChatAction']
    .map(method => [`/bot${token}/${method}`, method]));
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || !methods.has(req.url)) return res.writeHead(404).end();
    try {
      const chunks = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 16 * 1024) return res.writeHead(413).end();
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      let result;
      switch (methods.get(req.url)) {
        case 'getUpdates':
          if (!Number.isSafeInteger(body.offset) || body.offset < 0) return res.writeHead(400).end();
          offsets.push(body.offset);
          result = available.filter(update => update.update_id >= body.offset);
          break;
        case 'sendMessage':
          if (typeof body.text !== 'string' || !['string', 'number'].includes(typeof body.chat_id)) {
            return res.writeHead(400).end();
          }
          sent.push({ chat_id: String(body.chat_id), text: body.text,
            ...(body.reply_parameters && { reply_message_id: body.reply_parameters.message_id }) });
          result = { message_id: sent.length };
          break;
        case 'sendChatAction':
          result = true;
          break;
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, result }));
    } catch {
      res.writeHead(400).end();
    }
  });
  server.listen(0, loopback);
  await once(server, 'listening');
  return {
    url: `http://${loopback}:${server.address().port}`,
    available, offsets, sent,
    close: () => new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    }),
  };
}

test('real relay and Infinitary CLI worker keep an isolated private text flow across restart', { timeout: 35_000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'infinitary-worker-relay-')));
  const profile = join(root, 'profile');
  const state = join(root, 'worker-state');
  await mkdir(profile, { mode: 0o700 });
  await mkdir(join(root, 'relay-state'), { mode: 0o700 });
  const axiBinary = join(root, 'synthetic-axi.mjs');
  await writeFile(axiBinary,
    `#!${process.execPath}\nimport ${JSON.stringify(pathToFileURL(axiFixture).href)};\n`, { mode: 0o700 });

  const workerToken = secret();
  const alicePassword = secret();
  const telegramToken = `${botId}:${secret()}`;
  const webText = '  ordinary browser question  ';
  const telegramText = 'ordinary telegram question';
  const webReply = 'Synthetic stock reply 1: ordinary browser question';
  const telegramReply = 'Synthetic stock reply 2: ordinary telegram question';
  const stub = join(profile, '.axi-worker-stub');
  const callsPath = join(stub, 'calls.jsonl');
  const stubCalls = () => jsonl(callsPath);

  const resources = { worker: undefined, relay: undefined, bot: undefined };
  t.after(async () => {
    await resources.worker?.end('SIGKILL').catch(() => {});
    await resources.relay?.end('SIGKILL').catch(() => {});
    await resources.bot?.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  });

  resources.bot = await startBot(telegramToken);
  const bot = resources.bot;

  const workerEnv = cleanEnv({
    HOME: root,
    MANOLO_AGENT_ID: agent,
    MANOLO_AGENT_TOKEN: workerToken,
    MANOLO_ADMISSION_PUBLIC_KEYS: JSON.stringify(publicKeysJwk),
    MANOLO_OWNERS: `${owner},telegram:${dmUser}`,
    MANOLO_INFINITARY_OWNER: owner,
    MANOLO_TELEGRAM_BOT_ID: botId,
    MANOLO_INFINITARY_TELEGRAM_USER: dmUser,
    MANOLO_DATA_DIR: state,
    INFINITARY_DATA: profile,
    INFINITARY_AXI: axiBinary,
    HOST: loopback,
    PORT: '0',
  });

  async function startWorker(port = 0) {
    const env = { ...workerEnv, PORT: String(port) };
    const proc = launch(workerScript, env);
    resources.worker = proc;
    const match = await proc.wait(/infinitary worker listening on 127\.0\.0\.1:(\d+)/, 'Infinitary worker startup');
    const bound = Number(match[1]);
    assert.ok(bound > 0 && bound <= 65_535);
    return { process: proc, port: bound, url: `http://${loopback}:${bound}` };
  }

  let worker = await startWorker();
  const workerUrl = worker.url;
  const workerTokenAuth = { authorization: `Bearer ${workerToken}` };
  const workerHeaders = (principal, extra = {}) => ({
    ...workerTokenAuth, [OWNER_HEADER]: principal, ...extra,
  });

  const configPath = join(root, 'relay.json');
  await writeFile(configPath, JSON.stringify({
    agents: { [agent]: { url: workerUrl, tokenEnv: 'WORKER_TOKEN' } },
    owners: { [owner]: { agent, passwordEnv: 'ALICE_PASSWORD' } },
    routes: [{ transport: 'telegram', userId: dmUser, chatId: dmUser, agent }],
    inbox: [],
  }), { mode: 0o600 });
  const relayEnv = cleanEnv({
    ...RELAY_ENV,
    HOME: root,
    HOST: loopback,
    PORT: '0',
    MANOLO_INTERNAL_HOST: loopback,
    MANOLO_INTERNAL_PORT: '0',
    MANOLO_DATA_DIR: join(root, 'relay-state'),
    MANOLO_RELAY_CONFIG: configPath,
    MANOLO_TELEGRAM_TOKEN: telegramToken,
    MANOLO_TELEGRAM_BASE_URL: bot.url,
    MANOLO_TELEGRAM_MODE: 'direct',
    WORKER_TOKEN: workerToken,
    ALICE_PASSWORD: alicePassword,
  });
  const relayProcess = launch(relayScript, relayEnv);
  resources.relay = relayProcess;
  const webPort = Number((await relayProcess.wait(/web listening on 127\.0\.0\.1:(\d+)/, 'relay web startup'))[1]);
  const web = `http://${loopback}:${webPort}`;
  const alice = basic(owner, alicePassword);
  const mutation = { 'x-manolo-request': '1' };

  // The worker speaks only the exact worker protocol and refuses caller-selected
  // owners even with the right bearer token and a valid signature.
  const health = await call(workerUrl, '/healthz');
  assert.equal(health.status, 200);
  assert.deepEqual(health.data, healthz('worker'));
  assert.equal((await call(workerUrl, '/v1/capabilities', { headers: workerHeaders(owner) })).status, 404);
  assert.equal((await call(workerUrl, '/v1/conversations', { headers: { ...workerHeaders(owner), authorization: 'Bearer wrong' } })).status, 401);
  const signedPut = (principal, clientId, text) => {
    const sessionId = principal.startsWith('telegram:')
      ? key('telegram', botId, principal.slice('telegram:'.length), principal.slice('telegram:'.length), agent)
      : key('web-session', principal, agent);
    const turn = key('web', principal, agent, clientId);
    const body = { sessionId, clientId, text };
    return call(workerUrl, `/v1/turns/${turn}`, {
      method: 'PUT', headers: { ...workerHeaders(principal), ...turnHeaders({ turn, owner: principal, agent, input: text }) }, body,
    });
  };
  assert.equal((await signedPut('bob', 'bob-note', 'blocked browser owner')).status, 403);
  assert.equal((await signedPut('telegram:202', 'unlinked-note', 'blocked unlinked DM')).status, 403);
  assert.equal((await call(workerUrl, '/v1/turns/browser-note-1', { headers: workerHeaders('bob') })).status, 403);
  assert.equal((await call(workerUrl, '/v1/turns/browser-note-1', { headers: workerHeaders('telegram:202') })).status, 403);
  assert.equal((await call(workerUrl, '/v1/turns/unknown-turn', { headers: workerHeaders(owner) })).status, 404);

  // Relay authentication and an ordinary browser turn with no fixture tag.
  assert.equal((await call(web, '/api/turns')).status, 401);
  assert.equal((await call(web, '/api/turns', { auth: basic('bob', secret()) })).status, 401);
  const firstPost = await call(web, '/api/turns', {
    method: 'POST', auth: alice, headers: mutation, body: { id: 'browser-note-1', text: webText },
  });
  assert.equal(firstPost.status, 200, firstPost.text);
  assert.deepEqual(firstPost.data, { status: 'pending', activity: 'queued' });
  await until(async () => (await stubCalls()).filter(entry => entry.channel === CONVERSE).length === 1,
    'first synthetic stock dispatch');
  const firstConverse = (await stubCalls()).find(entry => entry.channel === CONVERSE);
  await until(async () => {
    try {
      await access(firstConverse.inputPath);
      return false;
    } catch {
      return true;
    }
  }, 'private synthetic input file cleanup');
  const pendingTurn = await call(web, '/api/turns/browser-note-1', { auth: alice });
  assert.equal(pendingTurn.status, 200);
  assert.deepEqual(pendingTurn.data, { status: 'pending' });

  // Stop while pending. A fresh worker on the same state and stock profile must
  // not resend the turn, and an identical repeat must stay one durable row.
  await worker.process.end();
  worker = await startWorker(worker.port);
  assert.equal(worker.url, workerUrl);
  await sleep(250);
  assert.equal((await stubCalls()).filter(entry => entry.channel === CONVERSE).length, 1,
    'restart must not auto-resubmit a pending turn');
  const duplicatePending = await call(web, '/api/turns', {
    method: 'POST', auth: alice, headers: mutation, body: { id: 'browser-note-1', text: webText },
  });
  assert.equal(duplicatePending.status, 200, duplicatePending.text);
  assert.deepEqual(duplicatePending.data, { status: 'pending', activity: 'queued' });
  await sleep(200);
  assert.equal((await stubCalls()).filter(entry => entry.channel === CONVERSE).length, 1,
    'identical duplicate must not dispatch again');

  // Authenticated polling reconciles only the pending turn once stock has a
  // completed exact reply; the ACK is never returned as a result.
  await mkdir(stub, { recursive: true, mode: 0o700 });
  await writeFile(join(stub, 'allow-reply'), 'ready\n', { mode: 0o600 });
  const completed = await until(async () => {
    const response = await call(web, '/api/turns/browser-note-1', { auth: alice });
    assert.equal(response.status, 200);
    return response.data?.status === 'done' ? response.data : undefined;
  }, 'authenticated poll receives completed stock reply');
  assert.deepEqual(completed, { status: 'done', text: webReply });
  assert.equal((await stubCalls()).filter(entry => entry.channel === CONVERSE).length, 1);

  const duplicateDone = await call(web, '/api/turns', {
    method: 'POST', auth: alice, headers: mutation, body: { id: 'browser-note-1', text: webText },
  });
  assert.equal(duplicateDone.status, 200, duplicateDone.text);
  assert.deepEqual(duplicateDone.data, { status: 'done', text: webReply });
  assert.equal((await call(web, '/api/turns', {
    method: 'POST', auth: alice, headers: mutation, body: { id: 'browser-note-1', text: `${webText} changed` },
  })).status, 409);
  assert.equal((await stubCalls()).filter(entry => entry.channel === CONVERSE).length, 1);

  const webHistory = await call(web, '/api/turns', { auth: alice });
  assert.equal(webHistory.status, 200);
  assert.ok(Buffer.byteLength(webHistory.text) < 2 * 1024 * 1024);
  assert.equal(webHistory.data.turns.length, 1);
  const webRow = webHistory.data.turns[0];
  assert.deepEqual(Object.keys(webRow).sort(), ALLOWED_ROW_KEYS);
  assert.equal(webRow.id, 'browser-note-1');
  assert.equal(webRow.text, webText);
  assert.equal(webRow.status, 'done');
  assert.equal(webRow.reply, webReply);
  assert.equal(webRow.createdAt, new Date(webRow.createdAt).toISOString());
  for (const forbidden of ['[manolo:', 'SYNTHETIC_PRIVATE_WORDS', telegramText, workerToken, profile, state, '"ok":true']) {
    assert.equal(webHistory.text.includes(forbidden), false, `web history leaked ${forbidden}`);
  }
  const workerAlice = await call(workerUrl, '/v1/conversations', { headers: workerHeaders(owner) });
  assert.equal(workerAlice.status, 200);
  assert.deepEqual(workerAlice.data.turns.map(({ id, text, status, reply }) => ({ id, text, status, reply })),
    [{ id: 'browser-note-1', text: webText, status: 'done', reply: webReply }]);

  // A linked Telegram private DM shares the synthetic stock thread but has its
  // own readback. An unconfigured sender is ignored and never reaches AXI.
  const linkedUpdate = {
    update_id: 11,
    message: { message_id: 501, date: 1_700_000_000, from: { id: 101, is_bot: false },
      chat: { id: 101, type: 'private' }, text: telegramText },
  };
  const unlinkedUpdate = {
    update_id: 12,
    message: { message_id: 502, date: 1_700_000_001, from: { id: 202, is_bot: false },
      chat: { id: 202, type: 'private' }, text: 'unlinked private sender must not route' },
  };
  bot.available.push(linkedUpdate, unlinkedUpdate);
  await until(() => bot.offsets.includes(13), 'relay ingests linked and unlinked updates');
  await until(() => bot.sent.length >= 1, 'linked Telegram private reply');
  await sleep(300);
  assert.equal(bot.sent.length, 1);
  assert.deepEqual(bot.sent[0], { chat_id: dmUser, text: telegramReply });
  const callsAfterTelegram = await stubCalls();
  assert.equal(callsAfterTelegram.filter(entry => entry.channel === CONVERSE).length, 2);
  assert.equal(JSON.stringify(callsAfterTelegram).includes('unlinked private sender'), false);

  const telegramSession = key('telegram', botId, dmUser, dmUser, agent);
  const telegramTurnId = key(telegramSession, 11);
  const workerTelegram = await call(workerUrl, '/v1/conversations', { headers: workerHeaders(`telegram:${dmUser}`) });
  assert.equal(workerTelegram.status, 200);
  assert.equal(workerTelegram.data.turns.length, 1);
  const telegramRow = workerTelegram.data.turns[0];
  assert.deepEqual(Object.keys(telegramRow).sort(), ALLOWED_ROW_KEYS);
  assert.equal(telegramRow.id, telegramTurnId);
  assert.equal(telegramRow.text, telegramText);
  assert.equal(telegramRow.status, 'done');
  assert.equal(telegramRow.reply, telegramReply);
  assert.equal(JSON.stringify(workerTelegram.data).includes('browser question'), false);
  assert.equal(JSON.stringify(workerTelegram.data).includes('[manolo:'), false);
  assert.equal(JSON.stringify(workerTelegram.data).includes('SYNTHETIC_PRIVATE_WORDS'), false);
  const webHistoryAgain = await call(web, '/api/turns', { auth: alice });
  assert.equal(webHistoryAgain.data.turns.length, 1);
  assert.equal(webHistoryAgain.text.includes(telegramText), false);

  // Every observed CLI call stayed in the synthetic profile and worker state,
  // used only the three public captain channels, and carried one exact marker
  // suffix per dispatched turn.
  const calls = await stubCalls();
  assert.ok(calls.length > 0);
  for (const entry of calls) {
    assert.equal(entry.data, profile);
    assert.equal(entry.cwd, state);
    assert.ok([HEALTH, CONVERSE, THREAD].includes(entry.channel));
  }
  const healthCalls = calls.filter(entry => entry.channel === HEALTH);
  assert.ok(healthCalls.length >= 2);
  for (const entry of healthCalls) assert.deepEqual(entry.argv, ['api', HEALTH, '--json']);
  const converseCalls = calls.filter(entry => entry.channel === CONVERSE);
  assert.equal(converseCalls.length, 2);
  const markers = [];
  for (const [index, entry] of converseCalls.entries()) {
    assert.deepEqual(entry.argv, ['api', CONVERSE, '--input', entry.inputPath, '--json']);
    assert.ok(isAbsolute(entry.inputPath));
    assert.equal(entry.inputs.length, 1);
    const message = entry.inputs[0];
    const match = MARKER.exec(message);
    assert.ok(match, 'converse input carries one exact marker suffix');
    assert.equal(match[1], (index === 0 ? webText : telegramText).trim());
    assert.equal(message.includes('[manolo:'), true);
    assert.equal(message.split('[manolo:').length, 2);
    markers.push(match[2]);
  }
  assert.equal(new Set(markers).size, 2, 'each dispatched turn uses a distinct UUIDv4 marker');
  const threadCalls = calls.filter(entry => entry.channel === THREAD);
  assert.ok(threadCalls.length >= 2);
  for (const entry of threadCalls) {
    assert.deepEqual(entry.argv, ['api', THREAD, '{"limit":30}', '--json']);
    assert.deepEqual(entry.query, { limit: 30 });
  }
  assert.equal(JSON.stringify(calls).includes('PILOT207'), false);
  assert.equal(JSON.stringify(calls).includes('bridge207'), false);

  await worker.process.end();
  await relayProcess.end();
});
