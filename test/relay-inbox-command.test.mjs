import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { ADMISSION_HEADER, OWNER_HEADER, createAdmission } from '../src/authority.mjs';
import { INBOX_UNAVAILABLE_TEXT } from '../src/inbox-command.mjs';
import { KID, RELAY_ENV, publicKeysJwk } from '../fixtures/admission.mjs';

// The explicitly requested Web Inbox, measured on the outbound text a relay process actually sends: a real relay, a real
// queue, a real worker stand-in that records what it was admitted, and one stand-in per transport. The Telegram stand-in is
// the Bot API itself (polling, sendMessage, sendChatAction); the Discord stand-in replaces only the adapter boundary, as
// `relay.test.mjs` does, so the relay's own routing, queue and delivery still run.
//
// What the criterion asks for: `/inbox` in an admitted private chat is answered by the relay with the configured workspace
// address and no model turn; the same request with no configured address is answered neutrally; a room is not that surface;
// and a request from a principal the route does not admit is answered by nothing at all.

const addr = port => `http://127.0.0.1:${port}`;
const secret = () => `fixture-credential-${Math.random().toString(36).slice(2)}${'x'.repeat(20)}`;
const verifier = createAdmission({ publicKeys: publicKeysJwk, kid: KID });
const BOT = '123456';
const INBOX_ORIGIN = 'https://manolo.example';
const INBOX_TEXT = `Your Web Inbox: ${INBOX_ORIGIN}/?section=inbox\n`
  + 'Sign in there to read and answer it. A reply in this chat is not a decision.';

async function until(check, description) {
  for (const deadline = Date.now() + 15000; Date.now() < deadline; await sleep(40)) {
    const result = await check();
    if (result) return result;
  }
  assert.fail(`Timed out: ${description}`);
}

function launch(t, { config, dir, extra = {} }) {
  const child = spawn(process.execPath, ['src/relay.mjs'], {
    cwd: new URL('../', import.meta.url), stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, ...RELAY_ENV, MANOLO_RELAY_CONFIG: config, MANOLO_DATA_DIR: dir,
      PORT: '0', MANOLO_INTERNAL_PORT: '0', ...extra },
  });
  const exited = once(child, 'close');
  let logs = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { logs += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { logs += chunk; });
  t.after(async () => { child.kill('SIGKILL'); await exited; });
  const listener = name => until(() => {
    assert.equal(child.exitCode, null, logs);
    return new RegExp(`${name} listening on .*:(\\d+)`).exec(logs)?.[1];
  }, `${name} listener`);
  return { logs: () => logs, web: listener('web'), internal: listener('internal') };
}

// The transport queue the relay wrote, read from outside it: a command leaves no notification row and no job waiting on a
// worker once it is delivered.
function queued(dir) {
  const db = new DatabaseSync(join(dir, 'relay.sqlite'), { readOnly: true });
  try {
    const rows = table => (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table)
      ? db.prepare(`SELECT state, (notify_digest IS NOT NULL) AS notify, input FROM ${table}`).all() : []);
    return { telegram: rows('telegram_jobs'), discord: rows('discord_jobs') };
  } finally {
    db.close();
  }
}

// A Telegram Bot API stand-in: it serves the given inbound updates once, records every sendMessage and typing action.
async function telegramApi(t, updates) {
  const sent = [];
  const typing = [];
  let pending = updates;
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const data = raw ? JSON.parse(raw) : {};
    res.setHeader('content-type', 'application/json');
    if (req.url.endsWith('/getUpdates')) {
      const served = pending.filter(update => update.update_id >= data.offset);
      pending = [];
      res.end(JSON.stringify({ ok: true, result: served }));
      return;
    }
    if (req.url.endsWith('/sendMessage')) {
      sent.push(data);
      res.end(JSON.stringify({ ok: true, result: { message_id: sent.length } }));
      return;
    }
    if (req.url.endsWith('/sendChatAction')) {
      typing.push(data);
      res.end(JSON.stringify({ ok: true, result: true }));
      return;
    }
    res.writeHead(404).end(JSON.stringify({ ok: false }));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { base: addr(server.address().port), sent, typing };
}

// The agent's pod as the relay sees it: verifies the relay's admission, asserts the owner it was given, answers a turn.
async function workerApi(t, { reply }) {
  const turns = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined;
    const owner = req.headers[OWNER_HEADER];
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/conversations') return res.end(JSON.stringify({ turns: [] }));
    const match = /^\/v1\/turns\/([A-Za-z0-9_-]{1,128})$/.exec(req.url);
    if (!match) return res.writeHead(404).end(JSON.stringify({ error: 'not found' }));
    if (req.method === 'PUT') {
      let claims;
      try {
        claims = verifier.verify({ token: req.headers[ADMISSION_HEADER], turn: match[1], agent: 'primary', input: body.text });
      } catch {
        return res.writeHead(403).end(JSON.stringify({ error: 'admission refused' }));
      }
      if (claims.owner !== owner) return res.writeHead(403).end(JSON.stringify({ error: 'admission refused' }));
      turns.push({ turn: match[1], owner, body });
      return res.end(JSON.stringify({ status: 'done', text: reply }));
    }
    res.writeHead(404).end(JSON.stringify({ error: 'turn not found' }));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { base: addr(server.address().port), turns };
}

// A Discord adapter stand-in, substituted by a resolve hook in the relay child exactly as the relay's own test does. It
// hands the relay the envelopes a gateway would hand it and posts every delivery back to this process.
async function discordFixture(t, { dir, envelopes }) {
  const sent = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    if (req.url === '/mock-discord-reply') {
      sent.push(JSON.parse(raw));
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404).end('{}');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const loader = join(dir, 'load-fixture.mjs');
  await writeFile(loader, `import { registerHooks } from 'node:module';
    registerHooks({ resolve(specifier, context, next) {
      if (specifier === './discord.mjs' && context.parentURL.endsWith('/src/relay.mjs')) {
        return { url: new URL('./fake-discord.mjs', import.meta.url).href, shortCircuit: true };
      }
      return next(specifier, context);
    }});`);
  await writeFile(join(dir, 'fake-discord.mjs'), `export function createDiscordTransport() {
    const { promise: closed, resolve } = Promise.withResolvers();
    return { closed, stop: resolve, async start(onEnvelope, signal) {
      signal.addEventListener('abort', resolve, { once: true });
      for (const envelope of ${JSON.stringify(envelopes)}) onEnvelope(envelope);
      console.log('Discord fixture ready: 1');
    }, async send(data, signal) {
      await fetch(${JSON.stringify(addr(server.address().port))} + '/mock-discord-reply', {
        method: 'POST', body: JSON.stringify(data), signal,
      });
    } };
  }`);
  return { sent, NODE_OPTIONS: `--import=${loader}` };
}

// A room update needs its own message id (the room reply is threaded to it); a private text message does not, so the same
// shape carries one for both.
const telegramUpdate = (id, user, text, type = 'private') => ({
  update_id: id,
  message: {
    message_id: 900 + id, from: { id: user, is_bot: false },
    chat: { id: type === 'group' ? -1001 : user, type }, text,
  },
});
const telegramMessage = message => ({ chat_id: String(message.chat_id), text: message.text });

const discordEnvelope = (userId, eventId, text) => ({
  transport: 'discord', userId, chatId: '223456789012345678', eventId, text,
});

test('an admitted Telegram DM asking for /inbox is answered by the relay, not by a turn, and a room is untouched', {
  timeout: 30000,
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-inbox-command-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // The owner's own DM, an unrouted user's DM asking the same thing, and the same request in a room.
  const telegram = await telegramApi(t, [
    telegramUpdate(1, 101, '/inbox'),
    telegramUpdate(2, 999, '/inbox'),
    telegramUpdate(3, 101, '/inbox', 'group'),
  ]);
  const worker = await workerApi(t, { reply: 'The agent answered.' });
  const env = { PRIMARY_TOKEN: secret(), OWNER_PASSWORD: secret() };
  const config = join(dir, 'relay.json');
  await writeFile(config, JSON.stringify({
    agents: { primary: { url: worker.base, tokenEnv: 'PRIMARY_TOKEN' } },
    owners: { owner: { agent: 'primary', passwordEnv: 'OWNER_PASSWORD' } },
    routes: [{ transport: 'telegram', userId: '101', chatId: '101', agent: 'primary' }],
    rooms: [{ transport: 'telegram', chatId: '-1001', agent: 'primary', wake: 'all', members: ['101'] }],
    inbox: [],
  }));
  launch(t, { config, dir, extra: { ...env, MANOLO_TELEGRAM_TOKEN: `${BOT}:fixture-key-not-real`,
    MANOLO_TELEGRAM_BASE_URL: telegram.base, MANOLO_PUBLIC_URL: INBOX_ORIGIN } });

  // The DM's answer is text this process wrote, delivered by the same queue a turn's reply uses.
  await until(() => telegram.sent.some(message => String(message.chat_id) === '101' && message.text === INBOX_TEXT),
    'the /inbox answer is delivered');
  // The room's identical message is an ordinary turn: the agent answers it, and the answer is the agent's.
  await until(() => telegram.sent.some(message => String(message.chat_id) === '-1001'), 'the room turn is delivered');
  assert.equal(telegram.sent.find(message => String(message.chat_id) === '-1001').text, 'The agent answered.');
  // Exactly two deliveries: the unrouted user's request was answered by nothing at all.
  assert.deepEqual(telegram.sent.map(telegramMessage).sort((a, b) => a.chat_id.localeCompare(b.chat_id)), [
    { chat_id: '-1001', text: 'The agent answered.' },
    { chat_id: '101', text: INBOX_TEXT },
  ]);
  // The command asked no model: the one turn admitted is the room's message, word for word.
  assert.deepEqual(worker.turns.map(turn => [turn.owner, turn.body.text]), [['telegram:101', '/inbox']]);
  // It is not a notification either, and it named no card: the answer is the workspace origin alone.
  const rows = queued(dir);
  assert.equal(rows.telegram.some(row => row.notify), false);
  assert.equal(rows.telegram.every(row => row.state === 'sent'), true);
  assert.equal(telegram.sent.find(message => String(message.chat_id) === '101').text.includes('inbox=task:'), false);
});

test('an admitted Discord DM asking for /inbox is answered by the relay, not by a turn', { timeout: 30000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-inbox-command-discord-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const userId = '123456789012345678';
  const discord = await discordFixture(t, {
    dir,
    envelopes: [
      discordEnvelope(userId, '623456789012345671', '/inbox'),
      discordEnvelope('123456789012345679', '623456789012345672', '/inbox'),
    ],
  });
  const worker = await workerApi(t, { reply: 'The agent answered.' });
  const env = { PRIMARY_TOKEN: secret(), OWNER_PASSWORD: secret() };
  const config = join(dir, 'relay.json');
  await writeFile(config, JSON.stringify({
    agents: { primary: { url: worker.base, tokenEnv: 'PRIMARY_TOKEN' } },
    owners: { owner: { agent: 'primary', passwordEnv: 'OWNER_PASSWORD' } },
    routes: [{ transport: 'discord', userId, chatId: '223456789012345678', agent: 'primary' }],
    inbox: [],
  }));
  launch(t, { config, dir, extra: { ...env, MANOLO_PUBLIC_URL: INBOX_ORIGIN,
    MANOLO_DISCORD_TOKEN: `${Buffer.from('999456789012345678').toString('base64url')}.fake.token`, ...discord } });
  await until(() => discord.sent.length >= 1, 'the /inbox answer is delivered');
  // One delivery, for the routed user, with the same text Telegram gets; the unrouted sender is answered by nothing.
  assert.deepEqual(discord.sent.map(delivery => [delivery.userId, delivery.text]), [[userId, INBOX_TEXT]]);
  assert.equal(worker.turns.length, 0, 'a command is answered without a model turn');
  const rows = queued(dir);
  assert.equal(rows.discord.some(row => row.notify), false);
  assert.equal(rows.discord.every(row => row.state === 'sent'), true);
});

test('/inbox is answered neutrally when the deployment has no public workspace address', { timeout: 30000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-inbox-command-none-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const telegram = await telegramApi(t, [telegramUpdate(1, 101, '/inbox')]);
  const worker = await workerApi(t, { reply: 'The agent answered.' });
  const env = { PRIMARY_TOKEN: secret(), OWNER_PASSWORD: secret() };
  const config = join(dir, 'relay.json');
  await writeFile(config, JSON.stringify({
    agents: { primary: { url: worker.base, tokenEnv: 'PRIMARY_TOKEN' } },
    owners: { owner: { agent: 'primary', passwordEnv: 'OWNER_PASSWORD' } },
    routes: [{ transport: 'telegram', userId: '101', chatId: '101', agent: 'primary' }],
    inbox: [],
  }));
  launch(t, { config, dir, extra: { ...env, MANOLO_TELEGRAM_TOKEN: `${BOT}:fixture-key-not-real`,
    MANOLO_TELEGRAM_BASE_URL: telegram.base } });
  await until(() => telegram.sent.length >= 1, 'the neutral answer is delivered');
  assert.deepEqual(telegram.sent.map(telegramMessage), [{ chat_id: '101', text: INBOX_UNAVAILABLE_TEXT }]);
  assert.equal(telegram.sent[0].text.includes('http'), false, 'no link is promised');
  assert.equal(worker.turns.length, 0, 'a command is answered without a model turn');
  assert.equal(queued(dir).telegram.some(row => row.notify), false);
});
