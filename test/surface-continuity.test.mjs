import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { ChannelType, Events, MessageReferenceType, MessageType } from 'discord.js';
import { ADMISSION_HEADER, OWNER_HEADER, createAdmission } from '../src/authority.mjs';
import { createDiscordTransport, envelopeFrom } from '../src/discord.mjs';
import { key, routeKey } from '../src/relay-config.mjs';
import { openRelayStore } from '../src/relay-store.mjs';
import {
  CONTINUITY_CONTEXT_LOST_TEXT,
  CONTINUITY_SURFACES,
  MAX_CONTINUITY_AGE_MS,
  MAX_CONTINUITY_CONTEXT_CHARS,
  MAX_CONTINUITY_RECENT_WINDOW_MS,
  MAX_CONTINUITY_RECORDS,
  MAX_CONTINUITY_REFERENCE_CHARS,
  MAX_CONTINUITY_SUMMARY_CHARS,
  formatContinuityContext,
  formatContinuityReference,
  isContinuityPrincipal,
  openSurfaceContinuity,
} from '../src/surface-continuity.mjs';
import { VOICE_TURN_SOURCE } from '../src/speech.mjs';
import { splitDocumentReference } from '../src/telegram-document.mjs';
import { toEnvelope } from '../src/telegram.mjs';
import { KID, RELAY_ENV, publicKeysJwk } from '../fixtures/admission.mjs';

const addr = port => `http://127.0.0.1:${port}`;
const secret = () => `fixture-credential-${Math.random().toString(36).slice(2)}${'x'.repeat(20)}`;
const verifier = createAdmission({ publicKeys: publicKeysJwk, kid: KID });
const BOT = '123456';

async function until(check, description) {
  for (const deadline = Date.now() + 12_000; Date.now() < deadline; await sleep(40)) {
    const result = await check();
    if (result) return result;
  }
  assert.fail(`Timed out: ${description}`);
}

function launchRelay(t, { config, dir, extra = {} }) {
  const child = spawn(process.execPath, ['src/relay.mjs'], {
    cwd: new URL('../', import.meta.url),
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH,
      ...RELAY_ENV,
      MANOLO_RELAY_CONFIG: config,
      MANOLO_DATA_DIR: dir,
      PORT: '0',
      MANOLO_INTERNAL_PORT: '0',
      ...extra,
    },
  });
  const exited = once(child, 'close');
  let logs = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { logs += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { logs += chunk; });
  const stop = async () => {
    if (child.exitCode !== null) return;
    child.kill('SIGTERM');
    await Promise.race([exited, sleep(3000)]);
    if (child.exitCode === null) {
      child.kill('SIGKILL');
      await exited;
    }
  };
  t.after(stop);
  const listener = name => until(() => {
    assert.equal(child.exitCode, null, logs);
    return new RegExp(`${name} listening on .*:(\\d+)`).exec(logs)?.[1];
  }, `${name} listener`);
  return { logs: () => logs, web: listener('web'), internal: listener('internal'), stop };
}

async function telegramServer(t, { transcribe = 'Can you check that?' } = {}) {
  const sent = [];
  const queue = [];
  const files = new Map();
  let nextMessageId = 70;
  const server = createServer(async (req, res) => {
    if (req.url.includes('/file/bot')) {
      const path = req.url.split(`/file/bot${BOT}:fixture-key-not-real/`)[1];
      const bytes = files.get(path);
      if (!bytes) return res.writeHead(404).end();
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(bytes);
      return;
    }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const data = raw ? JSON.parse(raw) : {};
    res.setHeader('content-type', 'application/json');
    if (req.url.endsWith('/getUpdates')) {
      const served = queue.filter(update => update.update_id >= data.offset);
      queue.length = 0;
      res.end(JSON.stringify({ ok: true, result: served }));
      return;
    }
    if (req.url.endsWith('/getFile')) {
      const filePath = files.has(`doc/${data.file_id}`) ? `doc/${data.file_id}` : `voice/${data.file_id}`;
      res.end(JSON.stringify({ ok: true, result: { file_path: filePath, file_size: files.get(filePath)?.length ?? 16 } }));
      return;
    }
    if (req.url.endsWith('/sendMessage')) {
      const messageId = ++nextMessageId;
      sent.push({ ...data, message_id: messageId });
      res.end(JSON.stringify({ ok: true, result: { message_id: messageId } }));
      return;
    }
    if (req.url.endsWith('/sendChatAction')) {
      res.end(JSON.stringify({ ok: true, result: true }));
      return;
    }
    res.writeHead(404).end(JSON.stringify({ ok: false }));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return {
    base: addr(server.address().port),
    sent,
    files,
    transcribe,
    pushUpdate(update) { queue.push(update); },
  };
}

async function workerServer(t, { reply = 'Acknowledged.', holdAt = null, destroyAt = null } = {}) {
  const turns = [];
  let gate;
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined;
    const owner = req.headers[OWNER_HEADER];
    res.setHeader('content-type', 'application/json');
    const match = /^\/v1\/turns\/([A-Za-z0-9_-]{1,128})$/.exec(req.url);
    if (!match) return res.writeHead(404).end(JSON.stringify({ error: 'not found' }));
    if (req.method === 'PUT') {
      let claims;
      try {
        claims = verifier.verify({
          token: req.headers[ADMISSION_HEADER],
          turn: match[1],
          agent: 'primary',
          input: body.text,
        });
      } catch {
        return res.writeHead(403).end(JSON.stringify({ error: 'admission refused' }));
      }
      if (claims.owner !== owner) return res.writeHead(403).end(JSON.stringify({ error: 'admission refused' }));
      turns.push({ turn: match[1], owner, body });
      // Holding one admission is how a test acts between the question being resolved and the answer being delivered;
      // destroying one is how a test loses the acknowledgement of an admission the worker has already accepted.
      if (holdAt !== null && turns.length - 1 === holdAt) await new Promise(resolve => { gate = resolve; });
      if (destroyAt !== null && turns.length - 1 === destroyAt) return req.destroy();
      return res.end(JSON.stringify({ status: 'done', text: reply }));
    }
    res.writeHead(404).end(JSON.stringify({ error: 'turn not found' }));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { base: addr(server.address().port), turns, release: () => gate?.() };
}

test('1. end-to-end Web -> Telegram notify -> relay restart -> intervening DMs -> reply-to wins over recency without mirroring Web transcript', { timeout: 25_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-continuity-e2e-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const telegram = await telegramServer(t);
  const worker = await workerServer(t, { reply: 'Checked fix for billing webhook.' });
  const env = { PRIMARY_TOKEN: secret(), OWNER_PASSWORD: secret() };
  const config = join(dir, 'relay.json');
  await writeFile(config, JSON.stringify({
    agents: { primary: { url: worker.base, tokenEnv: 'PRIMARY_TOKEN' } },
    owners: { alice: { agent: 'primary', passwordEnv: 'OWNER_PASSWORD' } },
    routes: [{ transport: 'telegram', userId: '101', chatId: '101', agent: 'primary' }],
    rooms: [{ transport: 'telegram', chatId: '-1001', agent: 'primary', wake: 'all', members: ['101'] }],
    inbox: [],
  }));

  // Explicitly link verified personal principals for alice (web) and telegram:101.
  const seeded = openSurfaceContinuity(join(dir, 'continuity.sqlite'));
  seeded.linkIdentity({
    personId: 'person-alice',
    agent: 'primary',
    principal: 'alice',
    surface: 'web',
    verifiedBy: 'operator-test',
  });
  seeded.linkIdentity({
    personId: 'person-alice',
    agent: 'primary',
    principal: 'telegram:101',
    surface: 'telegram',
    verifiedBy: 'operator-test',
  });
  seeded.db.close();

  const relayEnv = {
    ...env,
    MANOLO_TELEGRAM_TOKEN: `${BOT}:fixture-key-not-real`,
    MANOLO_TELEGRAM_BASE_URL: telegram.base,
    MANOLO_TELEGRAM_BOT_USERNAME: 'Manolo_Bot',
  };

  let relay = launchRelay(t, { config, dir, extra: relayEnv });
  let internal = addr(await relay.internal);
  const postNotify = body => fetch(`${internal}/v1/notify`, {
    method: 'POST',
    signal: AbortSignal.timeout(3000),
    headers: { authorization: `Bearer ${env.PRIMARY_TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

  // Room destinations must reject private work correlation.
  const roomReject = await postNotify({
    key: 'room-private-leak',
    transport: 'telegram',
    target: '-1001',
    text: 'Room alert',
    correlation: {
      ownerPrincipal: 'alice',
      workKind: 'task',
      workId: 'task-web-1',
      title: 'Secret web task',
    },
  });
  assert.equal(roomReject.status, 400);

  // Send Web -> Telegram notification with correlation.
  const firstNotice = {
    key: 'web-task-1-notice',
    transport: 'telegram',
    target: '101',
    text: 'Task "Fix billing webhook" failed on invoice.paid.',
    correlation: {
      ownerPrincipal: 'alice',
      workKind: 'task',
      workId: 'task-web-1',
      conversationRef: 'web-conv-1',
      title: 'Fix billing webhook',
      summary: 'Webhook returned 500; secret token Bearer sk_live_1234567890abcdef should be redacted',
    },
  };
  const n1 = await postNotify(firstNotice);
  assert.equal(n1.status, 202);
  assert.deepEqual(await n1.json(), { ok: true, duplicate: false });

  // Duplicate notification delivery under same key+correlation is idempotent; mismatched correlation is 409.
  const n1Dup = await postNotify(firstNotice);
  assert.equal(n1Dup.status, 202);
  assert.deepEqual(await n1Dup.json(), { ok: true, duplicate: true });
  const n1Conflict = await postNotify({
    ...firstNotice,
    correlation: { ...firstNotice.correlation, workId: 'task-web-other' },
  });
  assert.equal(n1Conflict.status, 409);

  await until(() => telegram.sent.length === 1, 'first notification delivered');
  const firstMessageId = telegram.sent[0].message_id;

  // Send a second, newer notification so recency points to task-web-2, not task-web-1.
  const n2 = await postNotify({
    key: 'web-task-2-notice',
    transport: 'telegram',
    target: '101',
    text: 'Task "Rotate CDN cache" finished.',
    correlation: {
      ownerPrincipal: 'alice',
      workKind: 'task',
      workId: 'task-web-2',
      title: 'Rotate CDN cache',
    },
  });
  assert.equal(n2.status, 202);
  await until(() => telegram.sent.length === 2, 'second notification delivered');

  // Verify outbound_message_id persisted in relay.sqlite and single correlation row in continuity.sqlite.
  const relayDb = new DatabaseSync(join(dir, 'relay.sqlite'), { readOnly: true });
  assert.equal(
    relayDb.prepare("SELECT outbound_message_id FROM telegram_jobs WHERE turn_id=?").get(key('notify', 'primary', 'web-task-1-notice')).outbound_message_id,
    String(firstMessageId),
  );
  relayDb.close();

  // Restart the relay process before the inbound Telegram messages arrive.
  await relay.stop();
  relay = launchRelay(t, { config, dir, extra: relayEnv });
  await relay.internal;

  // Intervening unrelated DM message (not a follow-up) and then a reply-to targeting the first notification.
  telegram.pushUpdate({
    update_id: 500,
    message: {
      message_id: 500,
      from: { id: 101, is_bot: false },
      chat: { id: 101, type: 'private' },
      text: 'Good morning',
    },
  });
  await until(() => worker.turns.length === 1, 'unrelated DM delivered');
  assert.equal(worker.turns[0].owner, 'telegram:101');
  assert.equal(worker.turns[0].body.text, 'Good morning');

  // Reply directly to firstMessageId ("Can you fix that?"). Reply-to MUST win over task-web-2 recency!
  telegram.pushUpdate({
    update_id: 501,
    message: {
      message_id: 501,
      from: { id: 101, is_bot: false },
      chat: { id: 101, type: 'private' },
      text: 'Can you fix that?',
      reply_to_message: { message_id: firstMessageId },
    },
  });
  await until(() => worker.turns.length === 2, 'reply-to DM delivered');
  const replyTurn = worker.turns[1];
  // Principal isolation: owner remains telegram:101, never swapped to alice!
  assert.equal(replyTurn.owner, 'telegram:101');
  assert.match(replyTurn.body.text, /Fix billing webhook/);
  assert.match(replyTurn.body.text, /task-web-1/);
  assert.match(replyTurn.body.text, /matched by reply_to/);
  assert.match(replyTurn.body.text, /context-only; not approval/);
  assert.match(replyTurn.body.text, /Can you fix that\?$/);
  assert.doesNotMatch(replyTurn.body.text, /task-web-2/);
  assert.doesNotMatch(replyTurn.body.text, /sk_live_1234567890abcdef/);
  assert.match(replyTurn.body.text, /\[redacted\]/);

  // The user must SEE which work the reply referenced: the delivered answer is captured on the fake Telegram transport,
  // and it names the reply-to work - not the newer recency candidate - in one plain bounded line before the answer. The
  // internal prompt banner, the correlation summary and the redacted secret stay out of what the user receives.
  const replyAnswers = () => telegram.sent.filter(message => message.text.includes('Checked fix for billing webhook.'));
  await until(() => replyAnswers().length === 2, 'both DM answers delivered');
  assert.deepEqual(telegram.sent.map(message => message.chat_id), ['101', '101', '101', '101'], 'only the DM chat is addressed');
  const [unrelatedAnswer, replyAnswer] = replyAnswers();
  assert.equal(unrelatedAnswer.text, 'Checked fix for billing webhook.', 'an unrelated DM carries no reference');
  assert.equal(
    replyAnswer.text,
    `Re: task task-web-1 "Fix billing webhook" (web; matched by your reply; context only, not approval)\n\nChecked fix for billing webhook.`,
  );
  assert.doesNotMatch(replyAnswer.text, /Continuity reference|matched by reply_to|task-web-2|sk_live|Webhook returned 500/);

  // Room message from the same linked user must NEVER receive private continuity context.
  telegram.pushUpdate({
    update_id: 502,
    message: {
      message_id: 502,
      from: { id: 101, is_bot: false },
      chat: { id: -1001, type: 'supergroup' },
      text: 'Can you fix that?',
    },
  });
  await until(() => worker.turns.length === 3, 'room message delivered');
  assert.equal(worker.turns[2].owner, 'telegram:101');
  assert.equal(worker.turns[2].body.text, 'Can you fix that?');

  // Follow-up DM WITHOUT reply-to when 2 distinct recent notifications exist must pass clarification banner.
  telegram.pushUpdate({
    update_id: 503,
    message: {
      message_id: 503,
      from: { id: 101, is_bot: false },
      chat: { id: 101, type: 'private' },
      text: 'Can you check that?',
    },
  });
  await until(() => worker.turns.length === 4, 'ambiguous recent DM delivered');
  assert.equal(worker.turns[3].owner, 'telegram:101');
  assert.match(worker.turns[3].body.text, /Continuity ambiguous \(context-only; not approval\)/);
  // The clarification names none of the candidates: they are private work this turn did not resolve, and the banner is
  // persisted on the job and replayed to the worker on every attempt.
  assert.doesNotMatch(worker.turns[3].body.text, /Fix billing webhook|Rotate CDN cache|task-web-1|task-web-2/);
  // An ambiguous turn resolved nothing, so no work is named back to the user as if it had been.
  await until(() => telegram.sent.length === 6, 'every answer delivered');
  assert.equal(telegram.sent[4].chat_id, '-1001');
  assert.doesNotMatch(telegram.sent[4].text, /^Re: /, 'a room answer never names private work');
  assert.doesNotMatch(telegram.sent[5].text, /^Re: /, 'an ambiguous follow-up names nothing');
});

test('2. Discord MessageType.Reply outbound and inbound correlation through envelopeFrom and relay store', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-continuity-discord-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const USER = '1550000000000000001';
  const BOT_ID = '1550000000000000003';
  const CHAT = '1550000000000000004';
  const OUTBOUND_ID = '1550000000000000088';
  const INBOUND_ID = '1550000000000000089';

  const client = new EventEmitter();
  client.user = { id: BOT_ID };
  client.login = async () => client.emit(Events.ClientReady, client);
  client.destroy = async () => {};
  client.rest = {
    get: async () => ({ type: ChannelType.DM, id: CHAT, recipients: [{ id: USER }] }),
    post: async () => ({ id: OUTBOUND_ID }),
  };

  const discord = createDiscordTransport({ token: 'mock.token.fixture', createClient: () => client });
  t.after(() => discord.stop());
  const received = [];
  await discord.start(env => received.push(env));

  const sent = await discord.send({ chatId: CHAT, userId: USER, eventId: '1550000000000000077', text: 'Report ready' });
  assert.deepEqual(sent, { messageId: OUTBOUND_ID });

  const replyMessage = {
    id: INBOUND_ID,
    channelId: CHAT,
    channel: { type: ChannelType.DM, id: CHAT },
    author: { id: USER },
    type: MessageType.Reply,
    reference: { type: MessageReferenceType.Default, messageId: OUTBOUND_ID },
    content: 'Please re-run that check',
  };
  const directEnvelope = envelopeFrom(replyMessage);
  assert.equal(directEnvelope.replyToMessageId, OUTBOUND_ID);
  client.emit(Events.MessageCreate, replyMessage);
  assert.equal(received.length, 1);
  assert.equal(received[0].replyToMessageId, OUTBOUND_ID);

  // Verify relay-store persistence for Discord notification correlation + reply_to_message_id across reopen.
  const storePath = join(dir, 'relay.sqlite');
  let store = openRelayStore(storePath);
  const correlation = {
    ownerPrincipal: 'alice',
    workKind: 'inbox',
    workId: 'inbox-dc-1',
    title: 'Approve staging deploy',
  };
  store.enqueueNotification({
    agent: 'primary',
    transport: 'discord',
    key: 'dc-notify-1',
    digest: 'd'.repeat(64),
    text: 'Approve staging deploy?',
    sessionId: key('discord', BOT_ID, USER, CHAT, 'primary'),
    userId: USER,
    chatId: CHAT,
    bot: BOT_ID,
    correlation,
  });
  const [notifyJob] = store.discordReady(Date.now(), BOT_ID);
  assert.equal(JSON.parse(notifyJob.notify_correlation).workId, 'inbox-dc-1');
  store.advance('discord', notifyJob, 'sent', { outboundMessageId: OUTBOUND_ID });

  const routes = new Map([[routeKey({ transport: 'discord', userId: USER, chatId: CHAT }), 'primary']]);
  assert.equal(store.ingestDiscord(directEnvelope, routes, BOT_ID), true);
  store.db.close();

  store = openRelayStore(storePath);
  try {
    const [inboundJob] = store.discordReady(Date.now(), BOT_ID);
    assert.equal(inboundJob.reply_to_message_id, OUTBOUND_ID);
    assert.equal(
      store.db.prepare('SELECT outbound_message_id FROM discord_jobs WHERE seq=?').get(notifyJob.seq).outbound_message_id,
      OUTBOUND_ID,
    );
  } finally {
    store.db.close();
  }

  // Verify continuity resolution across Web -> Discord.
  const continuity = openSurfaceContinuity(new DatabaseSync(':memory:'));
  continuity.linkIdentity({ personId: 'p-alice', agent: 'primary', principal: 'alice', surface: 'web', verifiedBy: 'cli' });
  continuity.linkIdentity({ personId: 'p-alice', agent: 'primary', principal: `discord:${USER}`, surface: 'discord', verifiedBy: 'cli' });
  continuity.recordOutbound({
    surface: 'discord',
    chatId: CHAT,
    messageId: OUTBOUND_ID,
    agent: 'primary',
    ownerPrincipal: 'alice',
    workKind: 'inbox',
    workId: 'inbox-dc-1',
    title: 'Approve staging deploy',
  });
  const res = continuity.resolveContinuity({
    agent: 'primary',
    surface: 'discord',
    principal: `discord:${USER}`,
    chatId: CHAT,
    isRoom: false,
    replyToMessageId: OUTBOUND_ID,
    text: 'Please re-run that check',
  });
  assert.equal(res.status, 'resolved');
  assert.equal(res.matchedBy, 'reply_to');
  assert.equal(res.contextOnly, true);
  assert.equal(res.grantsConsent, false);
  assert.equal(res.reference.workId, 'inbox-dc-1');
  assert.equal(res.reference.sourceSurface, 'web');
  continuity.db.close();
});

test('3. WhatsApp contract fixture exercises surface-continuity.mjs contract', () => {
  assert.deepEqual(CONTINUITY_SURFACES, ['web', 'telegram', 'discord', 'whatsapp']);
  const continuity = openSurfaceContinuity(new DatabaseSync(':memory:'));
  try {
    continuity.linkIdentity({ personId: 'p-wa', agent: 'primary', principal: 'alice', surface: 'web', verifiedBy: 'fixture' });
    continuity.linkIdentity({ personId: 'p-wa', agent: 'primary', principal: 'whatsapp:3003', surface: 'whatsapp', verifiedBy: 'fixture' });

    continuity.recordOutbound({
      surface: 'whatsapp',
      chatId: 'wa-dm-3003',
      messageId: 'wamid.HBgLMzAwMxAA',
      agent: 'primary',
      ownerPrincipal: 'alice',
      workKind: 'conversation',
      workId: 'conv-web-42',
      conversationRef: 'web-session-42',
      title: 'Quarterly tax prep',
      summary: 'Collected 3 PDFs for Q4 review',
    });

    // Direct reply-to via WhatsApp contract fixture.
    const replyRes = continuity.resolveContinuity({
      agent: 'primary',
      surface: 'whatsapp',
      principal: 'whatsapp:3003',
      chatId: 'wa-dm-3003',
      isRoom: false,
      replyToMessageId: 'wamid.HBgLMzAwMxAA',
      text: 'Did you check the third PDF?',
    });
    assert.deepEqual(replyRes, {
      status: 'resolved',
      matchedBy: 'reply_to',
      contextOnly: true,
      grantsConsent: false,
      reference: {
        workKind: 'conversation',
        workId: 'conv-web-42',
        conversationRef: 'web-session-42',
        title: 'Quarterly tax prep',
        summary: 'Collected 3 PDFs for Q4 review',
        sourceSurface: 'web',
      },
      // The immutable identity a delivery re-check is pinned to: this exact correlation row, under these principals and
      // these link generations. A later row for the same work id cannot stand in for it.
      identity: {
        surface: 'whatsapp',
        chatId: 'wa-dm-3003',
        messageId: 'wamid.HBgLMzAwMxAA',
        ownerPrincipal: 'alice',
        inboundPrincipal: 'whatsapp:3003',
        personId: 'p-wa',
        inboundLinkGeneration: 1,
        ownerLinkGeneration: 1,
        workKind: 'conversation',
        workId: 'conv-web-42',
      },
    });

    // Room boundary on WhatsApp contract fixture must refuse continuity.
    const roomRes = continuity.resolveContinuity({
      agent: 'primary',
      surface: 'whatsapp',
      principal: 'whatsapp:3003',
      chatId: 'wa-group-99',
      isRoom: true,
      replyToMessageId: 'wamid.HBgLMzAwMxAA',
      text: 'Did you check the third PDF?',
    });
    assert.deepEqual(roomRes, { status: 'none', reason: 'room_boundary', contextOnly: true, grantsConsent: false });
  } finally {
    continuity.db.close();
  }
});

test('4. absent reply metadata: bounded recent resolution when unambiguous, ambiguous clarification when >1', () => {
  let clock = 1_700_000_000_000;
  const continuity = openSurfaceContinuity(new DatabaseSync(':memory:'), { now: () => clock });
  try {
    continuity.linkIdentity({ personId: 'p1', agent: 'primary', principal: 'alice', surface: 'web', verifiedBy: 'test' });
    continuity.linkIdentity({ personId: 'p1', agent: 'primary', principal: 'telegram:1001', surface: 'telegram', verifiedBy: 'test' });

    continuity.recordOutbound({
      surface: 'telegram',
      chatId: '1001',
      messageId: '10',
      agent: 'primary',
      ownerPrincipal: 'alice',
      workKind: 'task',
      workId: 'task-a',
      title: 'Deploy relay canary',
      createdAt: clock,
    });
    // Duplicate notification for the SAME workId does not cause ambiguity.
    continuity.recordOutbound({
      surface: 'discord',
      chatId: '1550000000000000004',
      messageId: '1550000000000000010',
      agent: 'primary',
      ownerPrincipal: 'alice',
      workKind: 'task',
      workId: 'task-a',
      title: 'Deploy relay canary',
      createdAt: clock + 5_000,
    });

    clock += 60_000;
    // Unrelated everyday messages (even with "why", "it", "there") do not falsely trigger continuity.
    for (const text of ['Hello there', 'Why is it raining?', 'It seems sunny outside', 'This coffee is hot']) {
      assert.deepEqual(
        continuity.resolveContinuity({
          agent: 'primary',
          surface: 'telegram',
          principal: 'telegram:1001',
          chatId: '1001',
          isRoom: false,
          text,
        }),
        { status: 'none', reason: 'no_reference', contextOnly: true, grantsConsent: false },
        `unexpected match for ${JSON.stringify(text)}`,
      );
    }

    // Follow-up resolves the single unambiguous work reference.
    const recent = continuity.resolveContinuity({
      agent: 'primary',
      surface: 'telegram',
      principal: 'telegram:1001',
      chatId: '1001',
      isRoom: false,
      text: 'Can you check the status of that?',
    });
    assert.equal(recent.status, 'resolved');
    assert.equal(recent.matchedBy, 'recent');
    assert.equal(recent.contextOnly, true);
    assert.equal(recent.grantsConsent, false);
    assert.equal(recent.reference.workId, 'task-a');

    // Second distinct recent work triggers explicit ambiguous clarification instead of guessing.
    continuity.recordOutbound({
      surface: 'telegram',
      chatId: '1001',
      messageId: '11',
      agent: 'primary',
      ownerPrincipal: 'alice',
      workKind: 'inbox',
      workId: 'inbox-b',
      title: 'Review database migration',
      createdAt: clock,
    });
    const ambiguous = continuity.resolveContinuity({
      agent: 'primary',
      surface: 'telegram',
      principal: 'telegram:1001',
      chatId: '1001',
      isRoom: false,
      text: 'Yes, go ahead with that',
    });
    assert.equal(ambiguous.status, 'ambiguous');
    assert.equal(ambiguous.reason, 'multiple_recent_references');
    assert.equal(ambiguous.contextOnly, true);
    assert.equal(ambiguous.grantsConsent, false);
    assert.equal(ambiguous.candidates.length, 2);
    assert.deepEqual(ambiguous.candidates.map(c => c.workId), ['inbox-b', 'task-a']);

    // The banner names no candidate: the ids and titles are private work this turn did not resolve, and the banner is
    // persisted on the job and replayed to the worker on every attempt.
    const banner = formatContinuityContext(ambiguous);
    assert.match(banner, /Continuity ambiguous/);
    assert.match(banner, /context-only; not approval/);
    assert.doesNotMatch(banner, /Review database migration|Deploy relay canary|inbox-b|task-a/);
    assert.ok(banner.length <= MAX_CONTINUITY_CONTEXT_CHARS);
  } finally {
    continuity.db.close();
  }
});

test('5. expired context and deleted work fail closed cleanly', () => {
  const base = 1_700_000_000_000;
  const continuity = openSurfaceContinuity(new DatabaseSync(':memory:'), { now: () => base });
  try {
    continuity.linkIdentity({ personId: 'p1', agent: 'primary', principal: 'alice', surface: 'web', verifiedBy: 'test' });
    continuity.linkIdentity({ personId: 'p1', agent: 'primary', principal: 'telegram:1001', surface: 'telegram', verifiedBy: 'test' });

    continuity.recordOutbound({
      surface: 'telegram',
      chatId: '1001',
      messageId: '20',
      agent: 'primary',
      ownerPrincipal: 'alice',
      workKind: 'task',
      workId: 'task-expiring',
      title: 'Expiring work',
      createdAt: base,
    });

    // After 30m recent window but before 24h expiry: absent reply-to gives none; reply-to still resolves!
    const afterRecent = base + MAX_CONTINUITY_RECENT_WINDOW_MS + 1000;
    assert.deepEqual(
      continuity.resolveContinuity({
        agent: 'primary',
        surface: 'telegram',
        principal: 'telegram:1001',
        chatId: '1001',
        text: 'Can you fix that?',
        now: afterRecent,
      }),
      { status: 'none', reason: 'no_reference', contextOnly: true, grantsConsent: false },
    );
    assert.equal(
      continuity.resolveContinuity({
        agent: 'primary',
        surface: 'telegram',
        principal: 'telegram:1001',
        chatId: '1001',
        replyToMessageId: '20',
        text: 'Can you fix that?',
        now: afterRecent,
      }).status,
      'resolved',
    );

    // After 24h expiry: both reply-to and absent reply-to fail closed as expired.
    const afterExpiry = base + MAX_CONTINUITY_AGE_MS + 1;
    assert.deepEqual(
      continuity.resolveContinuity({
        agent: 'primary',
        surface: 'telegram',
        principal: 'telegram:1001',
        chatId: '1001',
        replyToMessageId: '20',
        text: 'Can you fix that?',
        now: afterExpiry,
      }),
      { status: 'unavailable', reason: 'expired', contextOnly: true, grantsConsent: false },
    );
    assert.deepEqual(
      continuity.resolveContinuity({
        agent: 'primary',
        surface: 'telegram',
        principal: 'telegram:1001',
        chatId: '1001',
        text: 'Can you fix that?',
        now: afterExpiry,
      }),
      { status: 'none', reason: 'expired', contextOnly: true, grantsConsent: false },
    );

    // Deleted work fails closed with reason: 'deleted' rather than returning stale text.
    continuity.recordOutbound({
      surface: 'telegram',
      chatId: '1001',
      messageId: '21',
      agent: 'primary',
      ownerPrincipal: 'alice',
      workKind: 'task',
      workId: 'task-deleted',
      title: 'Sensitive deleted task',
      summary: 'Must never appear after deletion',
      createdAt: base,
    });
    continuity.markDeleted({ workId: 'task-deleted', deletedAt: base + 1000 });
    const deletedRes = continuity.resolveContinuity({
      agent: 'primary',
      surface: 'telegram',
      principal: 'telegram:1001',
      chatId: '1001',
      replyToMessageId: '21',
      text: 'Status?',
      now: base + 2000,
    });
    assert.deepEqual(deletedRes, { status: 'unavailable', reason: 'deleted', contextOnly: true, grantsConsent: false });
    assert.doesNotMatch(formatContinuityContext(deletedRes), /Sensitive deleted task/);
  } finally {
    continuity.db.close();
  }
});

test('6. duplicate notification delivery is idempotent and retention cap bounds stored rows', () => {
  const continuity = openSurfaceContinuity(new DatabaseSync(':memory:'));
  try {
    const first = continuity.recordOutbound({
      surface: 'telegram',
      chatId: '1001',
      messageId: '30',
      agent: 'primary',
      ownerPrincipal: 'alice',
      workKind: 'task',
      workId: 'task-dup',
      title: 'Idempotent task',
    });
    const dup = continuity.recordOutbound({
      surface: 'telegram',
      chatId: '1001',
      messageId: '30',
      agent: 'primary',
      ownerPrincipal: 'alice',
      workKind: 'task',
      workId: 'task-dup',
      title: 'Idempotent task',
    });
    assert.equal(first.recorded, true);
    assert.equal(first.duplicate, false);
    assert.equal(dup.recorded, false);
    assert.equal(dup.duplicate, true);
    assert.equal(continuity.db.prepare('SELECT count(*) AS n FROM outbound_correlations').get().n, 1);

    // Inserting beyond MAX_CONTINUITY_RECORDS keeps table bounded to MAX_CONTINUITY_RECORDS.
    for (let i = 1; i <= MAX_CONTINUITY_RECORDS + 25; i += 1) {
      continuity.recordOutbound({
        surface: 'telegram',
        chatId: '1001',
        messageId: String(1000 + i),
        agent: 'primary',
        ownerPrincipal: 'alice',
        workKind: 'task',
        workId: `task-cap-${i}`,
        title: `Task ${i}`,
      });
    }
    assert.equal(continuity.db.prepare('SELECT count(*) AS n FROM outbound_correlations').get().n, MAX_CONTINUITY_RECORDS);
  } finally {
    continuity.db.close();
  }
});

test('7 & 8. revocation immediately blocks resolution, and equal bare IDs across surfaces are never inferred', () => {
  const continuity = openSurfaceContinuity(new DatabaseSync(':memory:'));
  try {
    // 8. Equal bare IDs ('1001' vs 'telegram:1001', 'alice' vs 'discord:alice') without explicit link are refused.
    continuity.recordOutbound({
      surface: 'telegram',
      chatId: '1001',
      messageId: '40',
      agent: 'primary',
      ownerPrincipal: '1001',
      workKind: 'task',
      workId: 'task-bare-1001',
      title: 'Browser owner 1001 work',
    });
    assert.deepEqual(
      continuity.resolveContinuity({
        agent: 'primary',
        surface: 'telegram',
        principal: 'telegram:1001',
        chatId: '1001',
        replyToMessageId: '40',
        text: 'Can you fix that?',
      }),
      { status: 'unavailable', reason: 'unlinked_or_revoked', contextOnly: true, grantsConsent: false },
    );

    continuity.recordOutbound({
      surface: 'discord',
      chatId: '1550000000000000004',
      messageId: '1550000000000000040',
      agent: 'primary',
      ownerPrincipal: 'alice',
      workKind: 'task',
      workId: 'task-alice',
      title: 'Browser owner alice work',
    });
    assert.deepEqual(
      continuity.resolveContinuity({
        agent: 'primary',
        surface: 'discord',
        principal: 'discord:alice',
        chatId: '1550000000000000004',
        replyToMessageId: '1550000000000000040',
        text: 'Can you fix that?',
      }),
      { status: 'unavailable', reason: 'unlinked_or_revoked', contextOnly: true, grantsConsent: false },
    );

    // Cross-surface principal spoofing on linkIdentity is rejected.
    assert.throws(
      () => continuity.linkIdentity({ personId: 'p1', agent: 'primary', principal: 'telegram:1001', surface: 'web', verifiedBy: 'test' }),
      TypeError,
    );

    // 7. Explicit link works, and revokeIdentityLink immediately blocks even previously recorded outbound references.
    continuity.linkIdentity({ personId: 'p-alice', agent: 'primary', principal: 'alice', surface: 'web', verifiedBy: 'admin' });
    continuity.linkIdentity({ personId: 'p-alice', agent: 'primary', principal: 'discord:alice', surface: 'discord', verifiedBy: 'admin' });
    assert.equal(
      continuity.resolveContinuity({
        agent: 'primary',
        surface: 'discord',
        principal: 'discord:alice',
        chatId: '1550000000000000004',
        replyToMessageId: '1550000000000000040',
        text: 'Can you fix that?',
      }).status,
      'resolved',
    );

    const revoked = continuity.revokeIdentityLink({ personId: 'p-alice', agent: 'primary', principal: 'discord:alice' });
    assert.equal(revoked.revoked, true);
    assert.deepEqual(
      continuity.resolveContinuity({
        agent: 'primary',
        surface: 'discord',
        principal: 'discord:alice',
        chatId: '1550000000000000004',
        replyToMessageId: '1550000000000000040',
        text: 'Can you fix that?',
      }),
      { status: 'unavailable', reason: 'unlinked_or_revoked', contextOnly: true, grantsConsent: false },
    );
    assert.deepEqual(
      continuity.resolveContinuity({
        agent: 'primary',
        surface: 'discord',
        principal: 'discord:alice',
        chatId: '1550000000000000004',
        text: 'Can you fix that?',
      }),
      { status: 'none', reason: 'no_reference', contextOnly: true, grantsConsent: false },
    );
  } finally {
    continuity.db.close();
  }
});

test('9 & 10. room boundary, context-only/never-consent guarantees, summary/context caps, and adapter replyToMessageId extraction', () => {
  const continuity = openSurfaceContinuity(new DatabaseSync(':memory:'));
  try {
    continuity.linkIdentity({ personId: 'p1', agent: 'primary', principal: 'alice', surface: 'web', verifiedBy: 'admin' });
    continuity.linkIdentity({ personId: 'p1', agent: 'primary', principal: 'telegram:1001', surface: 'telegram', verifiedBy: 'admin' });

    continuity.recordOutbound({
      surface: 'telegram',
      chatId: '1001',
      messageId: '60',
      agent: 'primary',
      ownerPrincipal: 'alice',
      workKind: 'task',
      workId: 'task-long-summary',
      title: 'A'.repeat(200),
      summary: `${'S'.repeat(300)} Bearer secret_token_1234567890abcdef`,
    });

    const resolved = continuity.resolveContinuity({
      agent: 'primary',
      surface: 'telegram',
      principal: 'telegram:1001',
      chatId: '1001',
      isRoom: false,
      replyToMessageId: '60',
      text: 'Yes, approve that',
    });
    assert.equal(resolved.status, 'resolved');
    assert.equal(resolved.contextOnly, true);
    assert.equal(resolved.grantsConsent, false);
    assert.ok(resolved.reference.summary.length <= MAX_CONTINUITY_SUMMARY_CHARS);
    const banner = formatContinuityContext(resolved);
    assert.ok(banner.length <= MAX_CONTINUITY_CONTEXT_CHARS);
    assert.match(banner, /context-only; not approval/);

    // Hard room boundary refuses private continuity regardless of link or replyToMessageId.
    const roomRes = continuity.resolveContinuity({
      agent: 'primary',
      surface: 'telegram',
      principal: 'telegram:1001',
      chatId: '-100999',
      isRoom: true,
      replyToMessageId: '60',
      text: 'Yes, approve that',
    });
    assert.deepEqual(roomRes, { status: 'none', reason: 'room_boundary', contextOnly: true, grantsConsent: false });
    assert.equal(formatContinuityContext(roomRes), '');

    // Even a row recorded with audience='room' is refused for DM resolution.
    continuity.recordOutbound({
      surface: 'telegram',
      chatId: '-100999',
      messageId: '61',
      agent: 'primary',
      ownerPrincipal: 'alice',
      workKind: 'task',
      workId: 'task-room-row',
      title: 'Room-marked row',
      audience: 'room',
    });
    assert.deepEqual(
      continuity.resolveContinuity({
        agent: 'primary',
        surface: 'telegram',
        principal: 'telegram:1001',
        chatId: '-100999',
        isRoom: false,
        replyToMessageId: '61',
        text: 'Status?',
      }),
      { status: 'unavailable', reason: 'unlinked_or_revoked', contextOnly: true, grantsConsent: false },
    );

    // Telegram toEnvelope extracts positive integer replyToMessageId only.
    const tgEnv = toEnvelope({
      from: { id: 1001, is_bot: false },
      chat: { id: 1001, type: 'private' },
      text: 'Check that',
      reply_to_message: { message_id: 60 },
    });
    assert.equal(tgEnv.replyToMessageId, 60);
    assert.equal(
      toEnvelope({
        from: { id: 1001, is_bot: false },
        chat: { id: 1001, type: 'private' },
        text: 'No reply',
      }).replyToMessageId,
      undefined,
    );
  } finally {
    continuity.db.close();
  }
});

test('11. regressions: document/voice continuity preserves attachment path & VOICE_TURN_SOURCE, control-char title & device/foreign-agent notify rejected', { timeout: 25_000 }, async t => {
  assert.equal(isContinuityPrincipal('device:pad-1'), false);
  assert.equal(isContinuityPrincipal('alice'), true);
  assert.equal(isContinuityPrincipal('telegram:101'), true);
  assert.equal(isContinuityPrincipal('discord:202'), true);
  assert.equal(isContinuityPrincipal('whatsapp:303'), true);

  const dir = await mkdtemp(join(tmpdir(), 'manolo-continuity-regressions-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const telegram = await telegramServer(t);
  const worker = await workerServer(t, { reply: 'Handled safely.' });
  const ogg = Buffer.concat([Buffer.from('OggS'), Buffer.alloc(24), Buffer.from('OpusHead')]);
  telegram.files.set('doc/doc_file_1', Buffer.from('%PDF-1.4 sample content'));
  telegram.files.set('voice/voice_file_1', ogg);

  const sttServer = createServer(async (req, res) => {
    for await (const _ of req) {}
    if (req.url.endsWith('/audio/speech')) {
      res.writeHead(200, { 'content-type': 'audio/ogg' });
      res.end(ogg);
      return;
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ text: 'Fix that now' }));
  }).listen(0, '127.0.0.1');
  await once(sttServer, 'listening');
  t.after(() => { sttServer.closeAllConnections(); sttServer.close(); });

  const env = { PRIMARY_TOKEN: secret(), CANARY_TOKEN: secret(), OWNER_PASSWORD: secret(), CANARY_PASSWORD: secret() };
  const config = join(dir, 'relay.json');
  await writeFile(config, JSON.stringify({
    agents: {
      primary: { url: worker.base, tokenEnv: 'PRIMARY_TOKEN' },
      canary: { url: worker.base, tokenEnv: 'CANARY_TOKEN' },
    },
    owners: {
      alice: { agent: 'primary', passwordEnv: 'OWNER_PASSWORD' },
      bob: { agent: 'canary', passwordEnv: 'CANARY_PASSWORD' },
    },
    routes: [{ transport: 'telegram', userId: '101', chatId: '101', agent: 'primary' }],
    inbox: [],
  }));

  const seeded = openSurfaceContinuity(join(dir, 'continuity.sqlite'));
  seeded.linkIdentity({ personId: 'person-alice', agent: 'primary', principal: 'alice', surface: 'web', verifiedBy: 'test' });
  seeded.linkIdentity({ personId: 'person-alice', agent: 'primary', principal: 'telegram:101', surface: 'telegram', verifiedBy: 'test' });
  seeded.db.close();

  const relay = launchRelay(t, {
    config,
    dir,
    extra: {
      ...env,
      MANOLO_TELEGRAM_TOKEN: `${BOT}:fixture-key-not-real`,
      MANOLO_TELEGRAM_BASE_URL: telegram.base,
      MANOLO_STT_BASE_URL: addr(sttServer.address().port),
      MANOLO_TTS_BASE_URL: addr(sttServer.address().port),
    },
  });
  const internal = addr(await relay.internal);
  const postNotify = body => fetch(`${internal}/v1/notify`, {
    method: 'POST',
    signal: AbortSignal.timeout(3000),
    headers: { authorization: `Bearer ${env.PRIMARY_TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

  // Control-char-only / C1 / bidi control titles must be rejected with 400 (never enqueue & retry forever).
  for (const badTitle of ['\u0001', '\u0085', 'Fix \u202e bug', 'Line\nBreak']) {
    const bad = await postNotify({
      key: `bad-title-${Math.random().toString(36).slice(2)}`,
      transport: 'telegram',
      target: '101',
      text: 'Alert',
      correlation: { ownerPrincipal: 'alice', workKind: 'task', workId: 't-bad', title: badTitle },
    });
    assert.equal(bad.status, 400, `expected 400 for title ${JSON.stringify(badTitle)}`);
  }

  // device: principals and foreign-agent ownerPrincipals must be rejected.
  assert.equal((await postNotify({
    key: 'device-principal-reject',
    transport: 'telegram',
    target: '101',
    text: 'Alert',
    correlation: { ownerPrincipal: 'device:pad-1', workKind: 'task', workId: 't-dev', title: 'Device work' },
  })).status, 400);
  assert.equal((await postNotify({
    key: 'foreign-owner-reject',
    transport: 'telegram',
    target: '101',
    text: 'Alert',
    correlation: { ownerPrincipal: 'bob', workKind: 'task', workId: 't-bob', title: 'Canary owner work' },
  })).status, 403);
  assert.equal((await postNotify({
    key: 'foreign-tg-reject',
    transport: 'telegram',
    target: '101',
    text: 'Alert',
    correlation: { ownerPrincipal: 'telegram:999', workKind: 'task', workId: 't-tg', title: 'Unlinked foreign tg' },
  })).status, 403);

  // Send one valid notification so recency is active in the 30m window.
  assert.equal((await postNotify({
    key: 'valid-notice-1',
    transport: 'telegram',
    target: '101',
    text: 'Task failed',
    correlation: { ownerPrincipal: 'alice', workKind: 'task', workId: 'task-1', title: 'Fix billing webhook' },
  })).status, 202);
  await until(() => telegram.sent.length === 1, 'valid notification sent');
  const noticeMsgId = telegram.sent[0].message_id;

  // 1) Unrelated ordinary DM ("Why is it raining?") must NOT receive a continuity banner.
  telegram.pushUpdate({
    update_id: 600,
    message: { message_id: 600, from: { id: 101, is_bot: false }, chat: { id: 101, type: 'private' }, text: 'Why is it raining?' },
  });
  await until(() => worker.turns.length === 1, 'unrelated DM delivered');
  assert.equal(worker.turns[0].body.text, 'Why is it raining?');

  // 2) Un-replied document attachment with no caption must NOT get triggered by "this" in the attachment suffix.
  telegram.pushUpdate({
    update_id: 601,
    message: {
      message_id: 601,
      from: { id: 101, is_bot: false },
      chat: { id: 101, type: 'private' },
      document: { file_id: 'doc_file_1', file_size: 23 },
    },
  });
  await until(() => worker.turns.length === 2, 'un-replied document delivered');
  assert.equal(splitDocumentReference(worker.turns[1].body.text), '');
  assert.doesNotMatch(worker.turns[1].body.text, /Continuity reference/);

  // 3) Document attachment replying to notification with a long caption preserves BOTH continuity banner AND attachment path!
  const longCaption = 'Please check '.padEnd(3900, 'x');
  telegram.pushUpdate({
    update_id: 602,
    message: {
      message_id: 602,
      from: { id: 101, is_bot: false },
      chat: { id: 101, type: 'private' },
      caption: longCaption,
      document: { file_id: 'doc_file_1', file_size: 23 },
      reply_to_message: { message_id: noticeMsgId },
    },
  });
  await until(() => worker.turns.length === 3, 'replied document delivered');
  const docTurnText = worker.turns[2].body.text;
  assert.ok(docTurnText.length <= 4000);
  const extractedCaption = splitDocumentReference(docTurnText);
  assert.notEqual(extractedCaption, undefined, 'trailing Telegram attachment reference must remain intact');
  assert.match(extractedCaption, /^\[Continuity reference \(web task "Fix billing webhook", id: task-1; matched by reply_to; context-only; not approval\)\]/);

  // 4) Voice note replying to notification preserves VOICE_TURN_SOURCE prefix first, with continuity banner after it.
  telegram.pushUpdate({
    update_id: 603,
    message: {
      message_id: 603,
      from: { id: 101, is_bot: false },
      chat: { id: 101, type: 'private' },
      voice: { file_id: 'voice_file_1', duration: 3, file_size: ogg.length },
      reply_to_message: { message_id: noticeMsgId },
    },
  });
  await until(() => worker.turns.length === 4, 'replied voice delivered');
  const voiceTurnText = worker.turns[3].body.text;
  assert.equal(voiceTurnText.startsWith(VOICE_TURN_SOURCE), true, 'VOICE_TURN_SOURCE prefix must stay at start');
  const afterVoicePrefix = voiceTurnText.slice(VOICE_TURN_SOURCE.length);
  assert.match(afterVoicePrefix, /^\[Continuity reference \(web task "Fix billing webhook", id: task-1; matched by reply_to; context-only; not approval\)\]\n\nFix that now$/);
});

test('12. a resolved DM shows the user which work was referenced, and stops showing it once the link is revoked', { timeout: 40_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-continuity-visible-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const telegram = await telegramServer(t);
  // The fourth admission is held so the test can revoke the identity link between the answer and its delivery.
  const worker = await workerServer(t, { reply: 'Here is the fix.', holdAt: 3 });
  const env = { PRIMARY_TOKEN: secret(), OWNER_PASSWORD: secret() };
  const config = join(dir, 'relay.json');
  await writeFile(config, JSON.stringify({
    agents: { primary: { url: worker.base, tokenEnv: 'PRIMARY_TOKEN' } },
    owners: { alice: { agent: 'primary', passwordEnv: 'OWNER_PASSWORD' } },
    routes: [{ transport: 'telegram', userId: '101', chatId: '101', agent: 'primary' }],
    inbox: [],
  }));

  const seedLinks = () => {
    const seeded = openSurfaceContinuity(join(dir, 'continuity.sqlite'));
    seeded.linkIdentity({ personId: 'person-alice', agent: 'primary', principal: 'alice', surface: 'web', verifiedBy: 'test' });
    seeded.linkIdentity({ personId: 'person-alice', agent: 'primary', principal: 'telegram:101', surface: 'telegram', verifiedBy: 'test' });
    seeded.db.close();
  };
  seedLinks();

  const relay = launchRelay(t, {
    config,
    dir,
    extra: {
      ...env,
      MANOLO_TELEGRAM_TOKEN: `${BOT}:fixture-key-not-real`,
      MANOLO_TELEGRAM_BASE_URL: telegram.base,
    },
  });
  const internal = addr(await relay.internal);
  const postNotify = body => fetch(`${internal}/v1/notify`, {
    method: 'POST',
    signal: AbortSignal.timeout(3000),
    headers: { authorization: `Bearer ${env.PRIMARY_TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const dm = (updateId, text, replyToMessageId) => telegram.pushUpdate({
    update_id: updateId,
    message: {
      message_id: updateId,
      from: { id: 101, is_bot: false },
      chat: { id: 101, type: 'private' },
      text,
      ...(replyToMessageId !== undefined && { reply_to_message: { message_id: replyToMessageId } }),
    },
  });
  // Only the answers carry this text; a notification carries its own alert.
  const answers = () => telegram.sent.filter(message => message.text.endsWith('Here is the fix.'));
  const notices = () => telegram.sent.filter(message => !message.text.endsWith('Here is the fix.'));

  // A) Recent resolution (no reply metadata) names the single recent work to the user.
  assert.equal((await postNotify({
    key: 'notice-cdn',
    transport: 'telegram',
    target: '101',
    text: 'Task "Rotate CDN cache" finished.',
    correlation: { ownerPrincipal: 'alice', workKind: 'task', workId: 'task-cdn-1', title: 'Rotate CDN cache' },
  })).status, 202);
  await until(() => notices().length === 1, 'cdn notification delivered');
  dm(700, 'Can you check that?');
  await until(() => answers().length === 1, 'recent-resolution answer delivered');
  assert.equal(
    answers()[0].text,
    'Re: task task-cdn-1 "Rotate CDN cache" (web; matched by recent context; context only, not approval)\n\nHere is the fix.',
  );

  // B) Two recent works make the follow-up ambiguous, so nothing is claimed as referenced.
  assert.equal((await postNotify({
    key: 'notice-db',
    transport: 'telegram',
    target: '101',
    text: 'Inbox item "Review database migration" needs you.',
    correlation: { ownerPrincipal: 'alice', workKind: 'inbox', workId: 'inbox-db-2', title: 'Review database migration' },
  })).status, 202);
  await until(() => notices().length === 2, 'database notification delivered');
  dm(701, 'Can you check that?');
  await until(() => answers().length === 2, 'ambiguous answer delivered');
  assert.equal(answers()[1].text, 'Here is the fix.');
  assert.match(worker.turns[1].body.text, /Continuity ambiguous/);

  // C) A reply-to names that work even with newer recency, and the title is shown as plain text: the agent-supplied
  // title cannot format, mention or link anything on the user's surface.
  assert.equal((await postNotify({
    key: 'notice-markup',
    transport: 'telegram',
    target: '101',
    text: 'Task "Hostile title" failed.',
    correlation: {
      ownerPrincipal: 'alice',
      workKind: 'task',
      workId: 'task-markup-3',
      title: 'Deploy @everyone <b>prod</b> **now** [x](https://evil.example/y)',
    },
  })).status, 202);
  await until(() => notices().length === 3, 'markup notification delivered');
  const markupMessageId = notices()[2].message_id;
  dm(702, 'Please re-run that check', markupMessageId);
  await until(() => answers().length === 3, 'reply-to answer delivered');
  const markupAnswer = answers()[2].text;
  assert.equal(markupAnswer.endsWith('\n\nHere is the fix.'), true);
  const [markupReference] = markupAnswer.split('\n');
  const markupParts = /^Re: task task-markup-3 "([^"]*)" \(web; matched by your reply; context only, not approval\)$/.exec(markupReference);
  assert.notEqual(markupParts, null, `unexpected reference line: ${markupReference}`);
  assert.doesNotMatch(markupParts[1], /[@<>*_~`|#\[\](){}\\"]/u, 'no markup or mention survives into the title');
  assert.doesNotMatch(markupParts[1], /https?:|evil/u);
  assert.ok(markupReference.length <= MAX_CONTINUITY_REFERENCE_CHARS);
  assert.doesNotMatch(markupAnswer, /Continuity reference|Continuity ambiguous|not approval\].*Here is the fix/s);

  // D) Revocation between the resolved question and the queued answer: the answer was produced under context the person
  // may no longer be shown, so it is withheld and one generic reply goes out that names no work and no reason.
  dm(703, 'Please re-run that check again', markupMessageId);
  await until(() => worker.turns.length === 4, 'revocation turn admitted');
  const revoked = openSurfaceContinuity(join(dir, 'continuity.sqlite'));
  const revocation = revoked.revokeIdentityLink({ agent: 'primary', principal: 'telegram:101' });
  assert.equal(revocation.revoked, true);
  revoked.db.close();
  worker.release();
  await until(() => telegram.sent.filter(message => message.text === CONTINUITY_CONTEXT_LOST_TEXT).length === 1,
    'withheld answer reported');
  assert.equal(answers().length, 3, 'the answer produced under revoked context is never delivered');
  assert.equal(telegram.sent.every(message => message.chat_id === '101' || message.chat_id === 101), true);
});

test('13. a delivery re-check is bound to the exact recorded row, never to a work id', () => {
  const base = 1_700_000_000_000;
  let clock = base;
  const continuity = openSurfaceContinuity(new DatabaseSync(':memory:'), { now: () => clock });
  const pinOf = resolution => ({ status: 'resolved', matchedBy: resolution.matchedBy, ...resolution.identity });
  const ask = { agent: 'primary', surface: 'telegram', principal: 'telegram:1001', chatId: '1001' };
  try {
    continuity.linkIdentity({ personId: 'p1', agent: 'primary', principal: 'alice', surface: 'web', verifiedBy: 'test' });
    continuity.linkIdentity({ personId: 'p1', agent: 'primary', principal: 'telegram:1001', surface: 'telegram', verifiedBy: 'test' });
    continuity.recordOutbound({
      surface: 'telegram',
      chatId: '1001',
      messageId: '10',
      agent: 'primary',
      ownerPrincipal: 'alice',
      workKind: 'task',
      workId: 'task-a',
      title: 'Deploy relay canary',
      summary: 'a summary the user never sees',
      createdAt: clock,
    });
    const replyPin = pinOf(continuity.resolveContinuity({ ...ask, isRoom: false, replyToMessageId: '10', text: 'Please re-run that' }));
    const recentPin = pinOf(continuity.resolveContinuity({ ...ask, isRoom: false, text: 'Can you check that?' }));
    assert.equal(recentPin.matchedBy, 'recent');
    assert.deepEqual(
      { surface: replyPin.surface, chatId: replyPin.chatId, messageId: replyPin.messageId, personId: replyPin.personId },
      { surface: 'telegram', chatId: '1001', messageId: '10', personId: 'p1' },
    );

    // Access still holds: the pinned row resolves again at delivery, with its own title and summary.
    const live = continuity.recheckReference(replyPin, ask);
    assert.equal(live.status, 'resolved');
    assert.equal(live.reference.title, 'Deploy relay canary');
    assert.equal(live.reference.summary, 'a summary the user never sees');
    assert.equal(live.contextOnly, true);
    assert.equal(live.grantsConsent, false);
    const reference = formatContinuityReference(live);
    assert.equal(reference, 'Re: task task-a "Deploy relay canary" (web; matched by your reply; context only, not approval)');
    assert.doesNotMatch(reference, /summary the user never sees/);
    assert.equal(continuity.recheckReference(recentPin, ask).status, 'resolved');

    // A later row for the SAME work id is not the pinned row and never stands in for it.
    continuity.recordOutbound({
      surface: 'telegram',
      chatId: '1001',
      messageId: '11',
      agent: 'primary',
      ownerPrincipal: 'alice',
      workKind: 'task',
      workId: 'task-a',
      title: 'A substitute for the same id',
      createdAt: clock,
    });
    const stillOriginal = continuity.recheckReference(replyPin, ask);
    assert.equal(stillOriginal.status, 'resolved');
    assert.equal(stillOriginal.reference.title, 'Deploy relay canary');
    assert.equal(continuity.recheckReference(recentPin, ask).reference.title, 'Deploy relay canary');

    // Deleting the original work leaves the pinned row deleted even though a replacement row for that id is live now.
    continuity.markDeleted({ workId: 'task-a' });
    continuity.recordOutbound({
      surface: 'telegram',
      chatId: '1001',
      messageId: '12',
      agent: 'primary',
      ownerPrincipal: 'alice',
      workKind: 'task',
      workId: 'task-a',
      title: 'Replacement after deletion',
      createdAt: clock,
    });
    assert.equal(continuity.recheckReference(replyPin, ask), null, 'a replacement row after deletion is not a substitute');
    assert.equal(continuity.recheckReference(recentPin, ask), null);

    // Another principal, a room, a malformed pin and a verified second person never inherit it.
    assert.equal(continuity.recheckReference(replyPin, { ...ask, principal: 'telegram:2002', chatId: '2002' }), null);
    continuity.linkIdentity({ personId: 'p2', agent: 'primary', principal: 'telegram:2002', surface: 'telegram', verifiedBy: 'test' });
    assert.equal(continuity.recheckReference(replyPin, { ...ask, principal: 'telegram:2002', chatId: '2002' }), null);
    assert.equal(continuity.recheckReference(replyPin, { ...ask, isRoom: true }), null);
    assert.equal(continuity.recheckReference({ status: 'none' }, ask), null);
    assert.equal(continuity.recheckReference({ ...replyPin, status: 'none' }, ask), null);
    assert.equal(continuity.recheckReference({ ...replyPin, workId: 'task-other' }, ask), null);
    assert.equal(continuity.recheckReference({ ...replyPin, workKind: 'inbox' }, ask), null);
    assert.equal(continuity.recheckReference({ ...replyPin, messageId: '10\nbreak' }, ask), null);
    assert.equal(continuity.recheckReference({ ...replyPin, matchedBy: 'guessed' }, ask), null);
    assert.equal(continuity.recheckReference(null, ask), null);

    // The line itself is plain and bounded, and the context-only disclaimer survives even a maximum-length id.
    const long = formatContinuityReference({
      status: 'resolved', matchedBy: 'reply_to',
      reference: {
        workKind: 'task', workId: 'task-c', sourceSurface: 'discord',
        title: 'x'.repeat(400) + ' @everyone https://evil.example/y',
      },
    });
    assert.ok(long.length <= MAX_CONTINUITY_REFERENCE_CHARS);
    assert.doesNotMatch(long, /@|https?:/u);
    const maximumId = formatContinuityReference({
      status: 'resolved', matchedBy: 'recent',
      reference: { workKind: 'conversation', workId: 'a'.repeat(128), title: 'Rotate CDN cache', sourceSurface: 'whatsapp' },
    });
    assert.ok(maximumId.length <= MAX_CONTINUITY_REFERENCE_CHARS);
    assert.match(maximumId, /\(whatsapp; matched by recent context; context only, not approval\)$/);
    assert.doesNotMatch(maximumId, /a{128}/u, 'an id that cannot fit whole is not shown clipped');
    assert.match(maximumId, /Rotate CDN cache/);
    assert.equal(formatContinuityReference({ status: 'none', reason: 'no_reference' }), '');
    assert.equal(formatContinuityReference({ status: 'ambiguous', candidates: [] }), '');
    assert.equal(formatContinuityReference(null), '');
  } finally {
    continuity.db.close();
  }
});

test('14. a submit pins its resolution once, including its absence, and a send retry re-uses it', () => {
  const store = openRelayStore(':memory:');
  try {
    const insert = updateId => store.db.prepare(`INSERT INTO telegram_jobs
      (update_id,turn_id,session_id,user_id,chat_id,agent,input,state,output,next_at,attempts,created_at)
      VALUES (?,'turn-'||?,'session-1','101','101','primary','Can you fix that?','submit','',0,0,'2024-01-01T00:00:00.000Z')`)
      .run(updateId, String(updateId));
    const job = updateId => store.db.prepare('SELECT * FROM telegram_jobs WHERE update_id=?').get(updateId);
    const pinRow = updateId => {
      const row = store.db.prepare('SELECT continuity_pin, continuity_prompt, continuity_reference FROM telegram_jobs WHERE update_id=?').get(updateId);
      return { ...row };
    };

    // First submit pins the resolution it was given; the retry is never asked to resolve again.
    insert(1);
    let resolutions = 0;
    const first = store.claimContinuity('telegram', job(1), () => {
      resolutions += 1;
      return { prompt: '[Continuity reference (web task "Fix billing webhook", id: task-a; context only)]', reference: '{"status":"resolved","matchedBy":"reply_to","messageId":"70"}' };
    });
    assert.equal(resolutions, 1);
    const retried = store.claimContinuity('telegram', job(1), () => {
      resolutions += 1;
      return { prompt: '[Continuity reference (web task "Rotate CDN cache", id: task-b; context only)]', reference: '{"status":"resolved","matchedBy":"recent","messageId":"71"}' };
    });
    assert.equal(resolutions, 1, 'a retry does not resolve again');
    assert.deepEqual(retried, first);
    assert.equal(pinRow(1).continuity_pin, 1);

    // An initially absent resolution is pinned just as firmly: a retry cannot acquire a reference it never had.
    insert(2);
    const absent = store.claimContinuity('telegram', job(2), () => ({ prompt: '', reference: '{"status":"none"}' }));
    assert.deepEqual(absent, { prompt: '', reference: '{"status":"none"}' });
    const stillAbsent = store.claimContinuity('telegram', job(2), () => ({ prompt: '[Continuity reference now!]', reference: '{"status":"resolved","matchedBy":"recent"}' }));
    assert.deepEqual(stillAbsent, { prompt: '', reference: '{"status":"none"}' });

    // A rejected delivery retries the same send. The answer and the pin both stay as they were, so the next attempt
    // composes the same single line instead of accumulating one per attempt.
    store.advance('telegram', job(1), 'send', 'Here is the fix.', 0, 0);
    store.advance('telegram', job(1), 'send', 'Here is the fix.', Date.now() + 2000, 1);
    const sendRetry = store.db.prepare('SELECT state, output, continuity_pin, continuity_prompt, continuity_reference FROM telegram_jobs WHERE update_id=1').get();
    assert.deepEqual({ ...sendRetry }, {
      state: 'send',
      output: 'Here is the fix.',
      continuity_pin: 1,
      continuity_prompt: first.prompt,
      continuity_reference: first.reference,
    });

    // Delivered: the queue owns nothing more, so the pin leaves the job with the answer.
    store.advance('telegram', job(1), 'sent');
    assert.deepEqual(pinRow(1), { continuity_pin: 0, continuity_prompt: null, continuity_reference: null });
    assert.equal(store.db.prepare('SELECT output, input FROM telegram_jobs WHERE update_id=1').get().input, '');
  } finally {
    store.db.close();
  }
});

test('15. a relink - even to the same person - invalidates a pinned reference', () => {
  const base = 1_700_000_000_000;
  let clock = base;
  const continuity = openSurfaceContinuity(new DatabaseSync(':memory:'), { now: () => clock });
  const pinOf = resolution => ({ status: 'resolved', matchedBy: resolution.matchedBy, ...resolution.identity });
  const ask = { agent: 'primary', surface: 'telegram', principal: 'telegram:1001', chatId: '1001' };
  const resolve = () => pinOf(continuity.resolveContinuity({ ...ask, isRoom: false, replyToMessageId: '10', text: 'Please re-run that' }));
  try {
    assert.equal(continuity.linkIdentity({ personId: 'p1', agent: 'primary', principal: 'alice', surface: 'web', verifiedBy: 'test' }).generation, 1);
    assert.equal(continuity.linkIdentity({ personId: 'p1', agent: 'primary', principal: 'telegram:1001', surface: 'telegram', verifiedBy: 'test' }).generation, 1);
    continuity.recordOutbound({
      surface: 'telegram', chatId: '1001', messageId: '10', agent: 'primary', ownerPrincipal: 'alice',
      workKind: 'task', workId: 'task-a', title: 'Deploy relay canary', createdAt: clock,
    });
    assert.equal(continuity.recheckReference(resolve(), ask).status, 'resolved');

    // Revoked and re-linked to the SAME person: a new generation is not the generation the reference was resolved under.
    const pinned = resolve();
    continuity.revokeIdentityLink({ agent: 'primary', principal: 'telegram:1001' });
    assert.equal(continuity.recheckReference(pinned, ask), null);
    assert.equal(continuity.linkIdentity({ personId: 'p1', agent: 'primary', principal: 'telegram:1001', surface: 'telegram', verifiedBy: 'test' }).generation, 2);
    assert.equal(continuity.recheckReference(pinned, ask), null, 'a re-linked same person does not revive the pinned reference');

    // Re-linked to a different person: neither the reference nor the context follows the principal.
    const afterSamePerson = resolve();
    assert.equal(continuity.recheckReference(afterSamePerson, ask).status, 'resolved');
    continuity.revokeIdentityLink({ agent: 'primary', principal: 'telegram:1001' });
    continuity.linkIdentity({ personId: 'p2', agent: 'primary', principal: 'telegram:1001', surface: 'telegram', verifiedBy: 'test' });
    assert.equal(continuity.recheckReference(afterSamePerson, ask), null);
    assert.equal(continuity.resolveContinuity({ ...ask, isRoom: false, replyToMessageId: '10', text: 'x' }).status, 'unavailable');

    // The owner side relinking is just as fatal: the pin names both generations.
    continuity.linkIdentity({ personId: 'p3', agent: 'primary', principal: 'telegram:1001', surface: 'telegram', verifiedBy: 'test' });
    continuity.linkIdentity({ personId: 'p3', agent: 'primary', principal: 'alice', surface: 'web', verifiedBy: 'test' });
    const ownerLinked = pinOf(continuity.resolveContinuity({ ...ask, isRoom: false, replyToMessageId: '10', text: 'x' }));
    assert.equal(continuity.recheckReference(ownerLinked, ask).status, 'resolved');
    continuity.linkIdentity({ personId: 'p3', agent: 'primary', principal: 'alice', surface: 'web', verifiedBy: 'test' });
    assert.equal(continuity.recheckReference(ownerLinked, ask), null);

    // A reply-to pin lives until the correlation expiry, and no further.
    const freshPin = pinOf(continuity.resolveContinuity({ ...ask, isRoom: false, replyToMessageId: '10', text: 'x' }));
    clock += MAX_CONTINUITY_AGE_MS - 1;
    assert.equal(continuity.recheckReference(freshPin, ask).status, 'resolved');
    clock += 2;
    assert.equal(continuity.recheckReference(freshPin, ask), null);
  } finally {
    continuity.db.close();
  }

  // The same recency bound applies to a recent pin without the reply-to window running out.
  let recentClock = base;
  const recent = openSurfaceContinuity(new DatabaseSync(':memory:'), { now: () => recentClock });
  try {
    recent.linkIdentity({ personId: 'p1', agent: 'primary', principal: 'alice', surface: 'web', verifiedBy: 'test' });
    recent.linkIdentity({ personId: 'p1', agent: 'primary', principal: 'telegram:1001', surface: 'telegram', verifiedBy: 'test' });
    recent.recordOutbound({
      surface: 'telegram', chatId: '1001', messageId: '10', agent: 'primary', ownerPrincipal: 'alice',
      workKind: 'task', workId: 'task-a', title: 'Deploy relay canary', createdAt: recentClock,
    });
    const recentPin = pinOf(recent.resolveContinuity({ ...ask, isRoom: false, text: 'Can you check that?' }));
    assert.equal(recent.recheckReference(recentPin, ask).status, 'resolved');
    recentClock += MAX_CONTINUITY_RECENT_WINDOW_MS + 1;
    assert.equal(recent.recheckReference(recentPin, ask), null, 'a recent reference stops being nameable with its window');
    assert.equal(recent.recheckReference({ ...recentPin, matchedBy: 'reply_to' }, ask).status, 'resolved');
  } finally {
    recent.db.close();
  }
});

// The three acknowledgement-loss tests share one shape: a submit the worker accepted but never acknowledged, and the
// retry that must not let anything which happened in between change the turn. `destroyAt` loses the acknowledgement of
// one admission; `holdAt` holds one so the test can act between the question and the answer.
async function acknowledgementLossFixture(t, { tag, reply = 'Here is the fix.', destroyAt = 0, holdAt = null }) {
  const dir = await mkdtemp(join(tmpdir(), `manolo-continuity-ack-${tag}-`));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const telegram = await telegramServer(t);
  const worker = await workerServer(t, { reply, destroyAt, holdAt });
  const env = { PRIMARY_TOKEN: secret(), OWNER_PASSWORD: secret() };
  const config = join(dir, 'relay.json');
  await writeFile(config, JSON.stringify({
    agents: { primary: { url: worker.base, tokenEnv: 'PRIMARY_TOKEN' } },
    owners: { alice: { agent: 'primary', passwordEnv: 'OWNER_PASSWORD' } },
    routes: [{ transport: 'telegram', userId: '101', chatId: '101', agent: 'primary' }],
    inbox: [],
  }));
  const seeded = openSurfaceContinuity(join(dir, 'continuity.sqlite'));
  seeded.linkIdentity({ personId: 'person-alice', agent: 'primary', principal: 'alice', surface: 'web', verifiedBy: 'test' });
  seeded.linkIdentity({ personId: 'person-alice', agent: 'primary', principal: 'telegram:101', surface: 'telegram', verifiedBy: 'test' });
  seeded.db.close();
  const relay = launchRelay(t, {
    config,
    dir,
    extra: { ...env, MANOLO_TELEGRAM_TOKEN: `${BOT}:fixture-key-not-real`, MANOLO_TELEGRAM_BASE_URL: telegram.base },
  });
  const internal = addr(await relay.internal);
  return {
    dir,
    telegram,
    worker,
    relay,
    postNotify: body => fetch(`${internal}/v1/notify`, {
      method: 'POST',
      signal: AbortSignal.timeout(3000),
      headers: { authorization: `Bearer ${env.PRIMARY_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  };
}

test('16. a lost acknowledgement re-sends the pinned reference, not one re-resolved after a newer correlation', { timeout: 40_000 }, async t => {
  const fixture = await acknowledgementLossFixture(t, { tag: 'pinned' });
  const { telegram, worker, postNotify } = fixture;
  const answers = () => telegram.sent.filter(message => message.text.endsWith('Here is the fix.'));
  const notices = () => telegram.sent.filter(message => !message.text.endsWith('Here is the fix.'));

  assert.equal((await postNotify({
    key: 'notice-a',
    transport: 'telegram',
    target: '101',
    text: 'Task "Fix billing webhook" failed.',
    correlation: { ownerPrincipal: 'alice', workKind: 'task', workId: 'task-a', title: 'Fix billing webhook' },
  })).status, 202);
  await until(() => notices().length === 1, 'first notification delivered');
  telegram.pushUpdate({
    update_id: 800,
    message: {
      message_id: 800,
      from: { id: 101, is_bot: false },
      chat: { id: 101, type: 'private' },
      text: 'Please re-run that check',
      reply_to_message: { message_id: notices()[0].message_id },
    },
  });
  await until(() => worker.turns.length === 1, 'first admission recorded');
  const admitted = worker.turns[0];
  assert.match(admitted.body.text, /task-a/);

  // The acknowledgement of that admission is lost. A newer correlation then arrives, so a fresh resolution would be
  // ambiguous rather than the reply-to the worker may already hold.
  assert.equal((await postNotify({
    key: 'notice-b',
    transport: 'telegram',
    target: '101',
    text: 'Task "Rotate CDN cache" finished.',
    correlation: { ownerPrincipal: 'alice', workKind: 'task', workId: 'task-b', title: 'Rotate CDN cache' },
  })).status, 202);
  await until(() => notices().length === 2, 'intervening notification delivered');
  await until(() => worker.turns.length === 2, 'submit retried');
  const retried = worker.turns[1];
  assert.equal(retried.turn, admitted.turn, 'the retry is the same turn');
  assert.equal(retried.body.text, admitted.body.text, 'the retry re-sends the pinned banner byte for byte');
  assert.match(retried.body.text, /task-a/);
  assert.match(retried.body.text, /matched by reply_to/);
  assert.doesNotMatch(retried.body.text, /task-b|Rotate CDN cache/);
  assert.doesNotMatch(retried.body.text, /Continuity ambiguous/);

  // The pin is durable on the job, and the answer still names the work the worker was given.
  const relayDb = new DatabaseSync(join(fixture.dir, 'relay.sqlite'), { readOnly: true });
  const pinRow = relayDb.prepare(`SELECT continuity_pin, continuity_reference FROM telegram_jobs
    WHERE notify_digest IS NULL AND chat_id='101' ORDER BY update_id DESC LIMIT 1`).get();
  relayDb.close();
  assert.equal(pinRow.continuity_pin, 1);
  assert.match(pinRow.continuity_reference, /"workId":"task-a"/);
  await until(() => answers().length === 1, 'answer delivered');
  assert.equal(
    answers()[0].text,
    'Re: task task-a "Fix billing webhook" (web; matched by your reply; context only, not approval)\n\nHere is the fix.',
  );
});

test('17. a submit that resolved nothing stays unresolved on retry, even after a correlation arrives', { timeout: 40_000 }, async t => {
  const fixture = await acknowledgementLossFixture(t, { tag: 'absent' });
  const { telegram, worker, postNotify } = fixture;
  const answers = () => telegram.sent.filter(message => message.text.endsWith('Here is the fix.'));

  telegram.pushUpdate({
    update_id: 810,
    message: { message_id: 810, from: { id: 101, is_bot: false }, chat: { id: 101, type: 'private' }, text: 'Can you check that?' },
  });
  await until(() => worker.turns.length === 1, 'first admission recorded');
  assert.equal(worker.turns[0].body.text, 'Can you check that?', 'nothing was resolved, so no banner is sent');

  assert.equal((await postNotify({
    key: 'notice-late',
    transport: 'telegram',
    target: '101',
    text: 'Task "Fix billing webhook" failed.',
    correlation: { ownerPrincipal: 'alice', workKind: 'task', workId: 'task-a', title: 'Fix billing webhook' },
  })).status, 202);
  await until(() => telegram.sent.length === 2, 'intervening notification delivered');
  await until(() => worker.turns.length === 2, 'submit retried');
  assert.equal(worker.turns[1].turn, worker.turns[0].turn);
  assert.equal(worker.turns[1].body.text, 'Can you check that?', 'a pinned absence is not replaced by an intervening correlation');

  await until(() => answers().length === 1, 'answer delivered');
  assert.equal(answers()[0].text, 'Here is the fix.', 'an initially unresolved turn names nothing');
});

test('18. a revoked link between submission attempts refuses the retry instead of replaying a spent pin', { timeout: 40_000 }, async t => {
  const fixture = await acknowledgementLossFixture(t, { tag: 'revoked-retry' });
  const { telegram, worker, postNotify } = fixture;
  const lost = () => telegram.sent.filter(message => message.text === CONTINUITY_CONTEXT_LOST_TEXT);
  const answers = () => telegram.sent.filter(message => message.text.endsWith('Here is the fix.'));

  assert.equal((await postNotify({
    key: 'notice-a',
    transport: 'telegram',
    target: '101',
    text: 'Task "Fix billing webhook" failed.',
    correlation: { ownerPrincipal: 'alice', workKind: 'task', workId: 'task-a', title: 'Fix billing webhook' },
  })).status, 202);
  await until(() => telegram.sent.length === 1, 'notification delivered');
  telegram.pushUpdate({
    update_id: 820,
    message: {
      message_id: 820,
      from: { id: 101, is_bot: false },
      chat: { id: 101, type: 'private' },
      text: 'Please re-run that check',
      reply_to_message: { message_id: telegram.sent[0].message_id },
    },
  });
  await until(() => worker.turns.length === 1, 'first admission recorded');
  assert.match(worker.turns[0].body.text, /task-a/, 'the first attempt is admitted under the pinned reference');

  // The acknowledgement is lost, and the link is revoked before the retry. The pin still names work this principal may
  // no longer see, so the retry is refused before the worker ever sees it - and says nothing about what happened.
  const revoked = openSurfaceContinuity(join(fixture.dir, 'continuity.sqlite'));
  assert.equal(revoked.revokeIdentityLink({ agent: 'primary', principal: 'telegram:101' }).revoked, true);
  revoked.db.close();
  await until(() => lost().length === 1, 'retry refused with the generic reply');
  assert.equal(worker.turns.length, 1, 'the spent pin is never resubmitted');
  assert.equal(answers().length, 0, 'no answer is delivered for a turn that was never admitted');
  assert.doesNotMatch(lost()[0].text, /task-a|Fix billing webhook|revoked|deleted|expired/u);
});

test('19. an answer that echoes revoked private context is withheld, not delivered without its line', { timeout: 40_000 }, async t => {
  const privateAnswer = 'Task task-a is fixed: the billing webhook now uses the rotated secret.';
  const fixture = await acknowledgementLossFixture(t, { tag: 'echo', reply: privateAnswer, holdAt: 0 });
  const { telegram, worker, postNotify } = fixture;

  assert.equal((await postNotify({
    key: 'notice-a',
    transport: 'telegram',
    target: '101',
    text: 'Task "Fix billing webhook" failed.',
    correlation: { ownerPrincipal: 'alice', workKind: 'task', workId: 'task-a', title: 'Fix billing webhook' },
  })).status, 202);
  await until(() => telegram.sent.length === 1, 'notification delivered');
  telegram.pushUpdate({
    update_id: 830,
    message: {
      message_id: 830,
      from: { id: 101, is_bot: false },
      chat: { id: 101, type: 'private' },
      text: 'Please re-run that check',
      reply_to_message: { message_id: telegram.sent[0].message_id },
    },
  });
  await until(() => worker.turns.length === 1, 'question admitted under the pinned reference');
  assert.match(worker.turns[0].body.text, /task-a/);

  // The worker holds an answer that repeats the private work id and detail, and the link is revoked before delivery.
  const revoked = openSurfaceContinuity(join(fixture.dir, 'continuity.sqlite'));
  assert.equal(revoked.revokeIdentityLink({ agent: 'primary', principal: 'telegram:101' }).revoked, true);
  revoked.db.close();
  worker.release();
  await until(() => telegram.sent.some(message => message.text === CONTINUITY_CONTEXT_LOST_TEXT), 'generic reply delivered');
  assert.equal(telegram.sent.some(message => message.text.includes('rotated secret')), false,
    'an answer echoing revoked private context is never delivered');
});

test('20. an ambiguous clarification names no candidate and is replayed unchanged after a lost acknowledgement', { timeout: 40_000 }, async t => {
  const fixture = await acknowledgementLossFixture(t, { tag: 'ambiguous' });
  const { telegram, worker, postNotify } = fixture;
  const answers = () => telegram.sent.filter(message => message.text.endsWith('Here is the fix.'));

  assert.equal((await postNotify({
    key: 'notice-cdn',
    transport: 'telegram',
    target: '101',
    text: 'Task "Rotate CDN cache" finished.',
    correlation: { ownerPrincipal: 'alice', workKind: 'task', workId: 'task-cdn', title: 'Rotate CDN cache' },
  })).status, 202);
  assert.equal((await postNotify({
    key: 'notice-db',
    transport: 'telegram',
    target: '101',
    text: 'Inbox item "Review database migration" needs you.',
    correlation: { ownerPrincipal: 'alice', workKind: 'inbox', workId: 'inbox-db', title: 'Review database migration' },
  })).status, 202);
  await until(() => telegram.sent.length === 2, 'both notifications delivered');
  telegram.pushUpdate({
    update_id: 840,
    message: { message_id: 840, from: { id: 101, is_bot: false }, chat: { id: 101, type: 'private' }, text: 'Can you check that?' },
  });
  await until(() => worker.turns.length === 1, 'first admission recorded');
  assert.match(worker.turns[0].body.text, /Continuity ambiguous/);
  assert.doesNotMatch(worker.turns[0].body.text, /Rotate CDN cache|Review database migration|task-cdn|inbox-db/);
  // The banner is persisted as the pin's prompt, so the queue holds no candidate id or title either.
  const relayDb = new DatabaseSync(join(fixture.dir, 'relay.sqlite'), { readOnly: true });
  const storedPrompt = relayDb.prepare(`SELECT continuity_prompt FROM telegram_jobs
    WHERE notify_digest IS NULL AND chat_id='101' ORDER BY update_id DESC LIMIT 1`).get().continuity_prompt;
  relayDb.close();
  assert.match(storedPrompt, /Continuity ambiguous/);
  assert.doesNotMatch(storedPrompt, /Rotate CDN cache|Review database migration|task-cdn|inbox-db/);

  // Deleting one of the two correlations would let a fresh resolution name the other. The lost acknowledgement retries
  // the pinned clarification instead, so no candidate is named to the worker or to the user.
  const moved = openSurfaceContinuity(join(fixture.dir, 'continuity.sqlite'));
  moved.markDeleted({ workId: 'inbox-db' });
  moved.db.close();
  await until(() => worker.turns.length === 2, 'submit retried');
  assert.equal(worker.turns[1].turn, worker.turns[0].turn);
  assert.equal(worker.turns[1].body.text, worker.turns[0].body.text, 'the clarification replays byte for byte');
  await until(() => answers().length === 1, 'answer delivered');
  assert.equal(answers()[0].text, 'Here is the fix.', 'an ambiguous turn names nothing');
});
