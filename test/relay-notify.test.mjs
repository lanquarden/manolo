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
import { key } from '../src/relay-config.mjs';
import { KID, RELAY_ENV, publicKeysJwk } from '../fixtures/admission.mjs';

const addr = port => `http://127.0.0.1:${port}`;
const basic = (name, pw) => `Basic ${Buffer.from(`${name}:${pw}`).toString('base64')}`;
const secret = () => `fixture-credential-${Math.random().toString(36).slice(2)}${'x'.repeat(20)}`;
const verifier = createAdmission({ publicKeys: publicKeysJwk, kid: KID });
const BOT = '123456';

async function until(check, description) {
  for (const deadline = Date.now() + 10000; Date.now() < deadline; await sleep(40)) {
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

// The relay's own durable rows, read from outside the relay process. `web` used to count the relay's turn rows; those
// tables are gone, so the same slot now reports every turn table it can still find, and must always be empty.
function notifyRows(dir) {
  const db = new DatabaseSync(join(dir, 'relay.sqlite'), { readOnly: true });
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name);
    return {
      telegram: db.prepare('SELECT count(*) AS n FROM telegram_jobs WHERE notify_digest IS NOT NULL').get().n,
      turnTables: ['web_turns', 'web_tool_images'].filter(table => tables.includes(table)),
    };
  } finally {
    db.close();
  }
}

// A Telegram Bot API stand-in: it serves one inbound update, records deliveries and answers every other call generically.
async function telegramApi(t, initial) {
  const sent = [];
  const typing = [];
  let updates = initial;
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const data = raw ? JSON.parse(raw) : {};
    res.setHeader('content-type', 'application/json');
    if (req.url.endsWith('/getUpdates')) {
      const served = updates.filter(update => update.update_id >= data.offset);
      updates = [];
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

// A stand-in for the agent's pod: it verifies the relay's admission, asserts the owner it was given and answers a turn.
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

const update = (id, user, text) => ({ update_id: id, message: { from: { id: user, is_bot: false }, chat: { id: user, type: 'private' }, text } });

test('an agent notification is enqueued once by key and delivered by the transport queue', { timeout: 20000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-notify-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const telegram = await telegramApi(t, []);
  const worker = await workerApi(t, { reply: 'unused' });
  const env = { PRIMARY_TOKEN: secret(), OWNER_PASSWORD: secret() };
  const config = join(dir, 'relay.json');
  await writeFile(config, JSON.stringify({
    agents: { primary: { url: worker.base, tokenEnv: 'PRIMARY_TOKEN' } },
    owners: { owner: { agent: 'primary', passwordEnv: 'OWNER_PASSWORD' } },
    routes: [{ transport: 'telegram', userId: '101', chatId: '101', agent: 'primary' }],
    rooms: [{ transport: 'telegram', chatId: '-1001', agent: 'primary', wake: 'all', members: ['101'] }],
    inbox: [],
  }));
  const relay = launch(t, { config, dir, extra: { ...env, MANOLO_TELEGRAM_TOKEN: `${BOT}:fixture-key-not-real`,
    MANOLO_TELEGRAM_BASE_URL: telegram.base } });
  const internal = addr(await relay.internal);
  const web = addr(await relay.web);
  const notify = (body, authorization = `Bearer ${env.PRIMARY_TOKEN}`) => fetch(`${internal}/v1/notify`, {
    method: 'POST', signal: AbortSignal.timeout(3000),
    headers: { authorization, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  // Worker-authenticated: no bearer, and a bearer that is not this relay's worker, are both refused.
  assert.equal((await notify({ key: 'task-1-notice', transport: 'telegram', target: '101', text: 'Decision needed' }, '')).status, 401);
  assert.equal((await notify({ key: 'task-1-notice', transport: 'telegram', target: '101', text: 'Decision needed' }, 'Bearer nope')).status, 401);
  const notice = { key: 'task-1-notice', transport: 'telegram', target: '101', text: 'The task needs a decision from you.' };
  const first = await notify(notice);
  assert.equal(first.status, 202);
  assert.deepEqual(await first.json(), { ok: true, duplicate: false });
  // A retry of the same payload is a no-op, not a second message: one durable job, still 202.
  const retry = await notify(notice);
  assert.equal(retry.status, 202);
  assert.deepEqual(await retry.json(), { ok: true, duplicate: true });
  assert.equal(notifyRows(dir).telegram, 1);
  // The destination was validated against this agent's configured route, so the queue can deliver it as it is.
  await until(() => telegram.sent.some(message => message.text === notice.text), 'the notification is delivered');
  assert.deepEqual(telegram.sent.map(message => message.chat_id), ['101']);
  // The same key with a different payload is a conflict, never a second message under a key that already means something.
  const changed = await notify({ ...notice, text: 'A different decision' });
  assert.equal(changed.status, 409);
  assert.equal((await notify({ ...notice, target: '-1001' })).status, 409);
  assert.equal(notifyRows(dir).telegram, 1);
  // A room is a destination too: the same queue, the room's chat, and no reply target.
  assert.equal((await notify({ key: 'room-notice', transport: 'telegram', target: '-1001', text: 'Household notice' })).status, 202);
  await until(() => telegram.sent.some(message => message.chat_id === '-1001'), 'the room notification is delivered');
  assert.equal(telegram.sent.find(message => message.chat_id === '-1001').text, 'Household notice');
  assert.equal(notifyRows(dir).telegram, 2);
  // Shape and destination are bounded and validated, and an unknown one is never enqueued.
  for (const bad of [
    { ...notice, key: 'k'.repeat(129) },
    { ...notice, key: '' },
    { ...notice, text: 'x'.repeat(4001) },
    { ...notice, text: '   ' },
    { ...notice, transport: 'signal' },
    { ...notice, target: '999' },
    { ...notice, target: '-1002' },
    { ...notice, target: ['101'] },
    { ...notice, extra: 'field' },
  ]) assert.equal((await notify(bad)).status, 400, JSON.stringify(bad));
  assert.equal(notifyRows(dir).telegram, 2);
  // A browser session is not a worker: the owner credential cannot reach the intake at all.
  assert.equal((await fetch(`${internal}/v1/notify`, {
    method: 'POST', signal: AbortSignal.timeout(3000),
    headers: { authorization: basic('owner', env.OWNER_PASSWORD), 'content-type': 'application/json' },
    body: JSON.stringify({ ...notice, key: 'browser-notice' }),
  })).status, 401);
  // Nothing above touched the web shell, and the delivery carried no turn.
  assert.equal((await fetch(`${web}/api/turns`, { headers: { authorization: basic('owner', env.OWNER_PASSWORD) } })).status, 200);
  assert.equal(worker.turns.length, 0);
});

test('the messaging loop still dispatches a turn after the web queue was removed', { timeout: 20000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-messaging-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const telegram = await telegramApi(t, [update(1, 101, 'how are you')]);
  const worker = await workerApi(t, { reply: 'I am well.' });
  const env = { PRIMARY_TOKEN: secret(), OWNER_PASSWORD: secret() };
  const config = join(dir, 'relay.json');
  await writeFile(config, JSON.stringify({
    agents: { primary: { url: worker.base, tokenEnv: 'PRIMARY_TOKEN' } },
    owners: { owner: { agent: 'primary', passwordEnv: 'OWNER_PASSWORD' } },
    routes: [{ transport: 'telegram', userId: '101', chatId: '101', agent: 'primary' }], inbox: [],
  }));
  launch(t, { config, dir, extra: { ...env, MANOLO_TELEGRAM_TOKEN: `${BOT}:fixture-key-not-real`, MANOLO_TELEGRAM_BASE_URL: telegram.base } });
  await until(() => telegram.sent.some(message => message.text === 'I am well.'), 'the reply is delivered');
  assert.deepEqual(telegram.sent.map(message => [message.chat_id, message.text]), [['101', 'I am well.']]);
  // The turn went to the worker owned by the *transport principal* - `telegram:<id>`, never the bare user id, which is
  // also a legal browser owner name - and under the relay-scoped key derived from it. The durable job's id is the ID the
  // thread knows, and it travels as the client-visible one.
  assert.equal(worker.turns.length, 1);
  assert.equal(worker.turns[0].owner, 'telegram:101');
  assert.equal(worker.turns[0].body.text, 'how are you');
  const clientId = key(key('telegram', BOT, '101', '101', 'primary'), 1);
  assert.equal(worker.turns[0].body.clientId, clientId);
  assert.equal(worker.turns[0].turn, key('web', 'telegram:101', 'primary', clientId));
});

test('a browser submit with an unreachable worker is refused and leaves no relay turn row', { timeout: 15000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-no-queue-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // A port that was bound and released: the agent is configured and unreachable, which is an outage, not a version skew.
  const placeholder = createServer().listen(0, '127.0.0.1');
  await once(placeholder, 'listening');
  const { port } = placeholder.address();
  await new Promise(resolve => placeholder.close(resolve));
  const env = { PRIMARY_TOKEN: secret(), OWNER_PASSWORD: secret() };
  const config = join(dir, 'relay.json');
  await writeFile(config, JSON.stringify({
    agents: { primary: { url: addr(port), tokenEnv: 'PRIMARY_TOKEN' } },
    owners: { owner: { agent: 'primary', passwordEnv: 'OWNER_PASSWORD' } }, routes: [], inbox: [],
  }));
  const relay = launch(t, { config, dir, extra: env });
  const web = addr(await relay.web);
  const owner = { authorization: basic('owner', env.OWNER_PASSWORD), 'x-manolo-request': '1', 'content-type': 'application/json' };
  const submitted = await fetch(`${web}/api/turns`, { method: 'POST', headers: owner, body: JSON.stringify({ id: 'queued', text: 'unreachable' }) });
  assert.equal(submitted.status, 503);
  const read = await fetch(`${web}/api/turns/queued`, { headers: { authorization: basic('owner', env.OWNER_PASSWORD) } });
  assert.equal(read.status, 503);
  // The relay holds no turn row and no queue, so there is nothing left to replay when the worker returns.
  assert.deepEqual(notifyRows(dir), { telegram: 0, turnTables: [] });
});
