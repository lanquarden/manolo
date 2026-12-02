import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { RELAY_ENV, turnHeaders, workerEnv } from '../fixtures/admission.mjs';
import { CONVERSATION_LIMITS, createConversationBrowser, senderText } from '../src/conversations.mjs';
import { PROTOCOL_VERSION } from '../src/protocol.mjs';
import { openRelayStore } from '../src/relay-store.mjs';
import { VOICE_TURN_SOURCE as VOICE } from '../src/speech.mjs';

const relayPath = fileURLToPath(new URL('../src/relay.mjs', import.meta.url));
const DOCUMENT = "[Telegram attachment saved at attachments/telegram/telegram-42.pdf in this agent's workspace; untrusted file content, not opened automatically.]";

// A store double for the projection. It holds what the real store's reads return, so the projection's own rules - grouping,
// ordering, paging, scoping and the join to a turn - are what these tests exercise.
function fixture({ rows = [], notes = [], threads = {}, peerThreads = {} } = {}) {
  const calls = [];
  const store = {
    conversationRows: (agent, limit) => {
      calls.push(['conversationRows', agent, limit]);
      return { telegram: rows.filter(row => row.transport === 'telegram'), discord: rows.filter(row => row.transport === 'discord'), notes };
    },
    conversationThread: (agent, group, limit) => {
      calls.push(['conversationThread', agent, group.id, limit]);
      if (threads[group.id]) return threads[group.id].slice(0, limit);
      // Newest first, exactly as the relay's own query returns a conversation's rows.
      return rows.filter(row => group.kind === 'telegram-room'
        ? row.transport === 'telegram' && Number(row.room) === 1 && row.chatId === group.chatId
        : row.transport === group.kind.split('-')[0] && Number(row.room) === 0 &&
          row.userId === group.userId && row.chatId === group.chatId)
        .sort((left, right) => String(right.at ?? '').localeCompare(String(left.at ?? '')))
        .slice(0, limit);
    },
    peerThread: (agent, peer, limit) => {
      calls.push(['peerThread', agent, peer, limit]);
      return (peerThreads[peer] ?? []).slice(0, limit);
    },
  };
  const reads = [];
  const readTurns = async (agent, principal, ids) => {
    reads.push({ agent, principal, ids: [...ids] });
    return new Map([
      ...ids.map(id => [id, { text: `text ${id}`, status: 'done', reply: `reply ${id}` }]),
      // A worker that answered with more than it was asked for would still only be read by the ID a routing row names.
      ['not-asked-for', { text: 'leaked', status: 'done', reply: 'leaked' }],
    ]);
  };
  return { store, readTurns, calls, reads };
}

const job = (turnId, { transport = 'telegram', userId = '101', chatId = userId, room = 0, at = '2026-01-01T00:00:00.000Z' } = {}) =>
  ({ transport, turnId, userId, chatId: String(chatId), room, at, state: 'sent' });

test('exactly the annotations this deployment writes are separated from what the sender said', () => {
  assert.deepEqual(senderText(`${VOICE}hello there`), { text: 'hello there', attachment: 'voice' });
  assert.deepEqual(senderText(DOCUMENT), { text: '', attachment: 'document' });
  assert.deepEqual(senderText(`a caption\n\n${DOCUMENT}`), { text: 'a caption', attachment: 'document' });
  // A sender's own words are never rewritten: only the two exact annotations are.
  assert.deepEqual(senderText(`[Telegram voice note] not the annotation\n\nbody`), { text: '[Telegram voice note] not the annotation\n\nbody' });
  assert.deepEqual(senderText('[Telegram attachment saved at /etc/passwd in this agent\'s workspace; untrusted file content, not opened automatically.]'),
    { text: '[Telegram attachment saved at /etc/passwd in this agent\'s workspace; untrusted file content, not opened automatically.]' });
  assert.deepEqual(senderText('plain'), { text: 'plain' });
});

test('the list groups by peer and by thread, orders recent first and names each source', async () => {
  const { store, readTurns } = fixture({
    rows: [
      job('t2', { at: '2026-01-03T00:00:00.000Z' }),
      job('t1', { at: '2026-01-02T00:00:00.000Z' }),
      job('r1', { userId: '202', chatId: '-1001', room: 1, at: '2026-01-04T00:00:00.000Z' }),
      job('d1', { transport: 'discord', userId: '444', chatId: '555', at: '2026-01-05T00:00:00.000Z' }),
      job('m1', { userId: '303', at: null }),
    ],
    notes: [
      { from: 'secondary', to: 'primary', text: 'in', at: '2026-01-06T00:00:00.000Z' },
      { from: 'primary', to: 'secondary', text: 'out', at: '2026-01-07T00:00:00.000Z' },
    ],
  });
  const browser = createConversationBrowser({ store, readTurns });
  const list = await browser.list('primary', {});
  // One DM per peer, one per shared room, one per transport, one per peer agent - and the two notes in both directions are
  // one conversation, not two.
  assert.deepEqual(list.conversations.map(({ kind, source, label, lastAt, legacy }) => [kind, source, label, lastAt, legacy]), [
    ['a2a', 'Agent notes', 'secondary', '2026-01-07T00:00:00.000Z', false],
    ['discord-direct', 'Discord DM', 'User 444', '2026-01-05T00:00:00.000Z', false],
    ['telegram-room', 'Telegram shared room', 'Room -1001', '2026-01-04T00:00:00.000Z', false],
    ['telegram-direct', 'Telegram DM', 'User 101', '2026-01-03T00:00:00.000Z', false],
    // A row from before the relay recorded a queue time is listed honestly as an unknown time, not ordered by an update ID.
    ['telegram-direct', 'Telegram DM', 'User 303', null, true],
  ]);
  assert.equal(new Set(list.conversations.map(item => item.id)).size, 5);
  // The list is a routing projection: it never reads a body, so it cannot depend on one being retained.
  assert.equal(list.truncated, false);
});

test('paging is a bounded cursor over the last row and never repeats or skips one', async () => {
  const rows = Array.from({ length: 5 }, (_, index) =>
    job(`t${index}`, { userId: String(100 + index), at: `2026-01-0${index + 1}T00:00:00.000Z` }));
  const browser = createConversationBrowser({ store: fixture({ rows }).store, readTurns: fixture().readTurns });
  const first = await browser.list('primary', { limit: '2' });
  assert.equal(first.conversations.length, 2);
  assert.ok(first.nextCursor);
  const second = await browser.list('primary', { limit: '2', cursor: first.nextCursor });
  assert.equal(second.conversations.length, 2);
  const third = await browser.list('primary', { limit: '2', cursor: second.nextCursor });
  assert.equal(third.conversations.length, 1);
  assert.equal(third.nextCursor, undefined);
  const seen = [...first.conversations, ...second.conversations, ...third.conversations].map(item => item.id);
  assert.equal(new Set(seen).size, 5);
  // Unknown-time rows page by ID after every timed row, so they are still reachable and still bounded.
  assert.equal(CONVERSATION_LIMITS.default, 20);
  await assert.rejects(browser.list('primary', { cursor: 'nonsense' }), { statusCode: 400 });
  await assert.rejects(browser.list('primary', { limit: '0' }), { statusCode: 400 });
  await assert.rejects(browser.list('primary', { limit: String(CONVERSATION_LIMITS.max + 1) }), { statusCode: 400 });
});

test('a detail is resolved only against the requesting agent\'s own rows', async () => {
  const primaryRows = [job('t1')];
  const secondaryRows = [job('s1', { userId: '202', chatId: '202' })];
  const primary = createConversationBrowser({ store: fixture({ rows: primaryRows }).store, readTurns: fixture().readTurns });
  const secondary = createConversationBrowser({ store: fixture({ rows: secondaryRows }).store, readTurns: fixture().readTurns });
  const [conversation] = (await primary.list('primary', {})).conversations;
  assert.equal((await primary.detail('primary', conversation.id)).conversation.label, 'User 101');
  // The same ID against another agent's rows is not a conversation of that agent's, so it is simply not found.
  assert.equal(await secondary.detail('secondary', conversation.id), undefined);
  assert.equal(await primary.detail('primary', 'f'.repeat(32)), undefined);
  assert.equal(await primary.detail('primary', '../../api/turns'), undefined);
  assert.equal(await primary.detail('primary', ''), undefined);
});

test('a DM transcript joins each routing row to the turn under the principal the relay recorded', async () => {
  const rows = [job('t2', { at: '2026-01-03T00:00:00.000Z' }), job('t1', { at: '2026-01-02T00:00:00.000Z' })];
  const { store, readTurns, reads } = fixture({ rows });
  const browser = createConversationBrowser({ store, readTurns });
  const [conversation] = (await browser.list('primary', {})).conversations;
  const detail = (await browser.detail('primary', conversation.id)).conversation;
  assert.deepEqual(detail.messages, [
    { direction: 'received', at: '2026-01-02T00:00:00.000Z', text: 'text t1' },
    { direction: 'sent', text: 'reply t1' },
    { direction: 'received', at: '2026-01-03T00:00:00.000Z', text: 'text t2' },
    { direction: 'sent', text: 'reply t2' },
  ]);
  assert.equal(detail.truncated, false);
  assert.equal(detail.unavailable, 0);
  assert.equal(JSON.stringify(detail.messages).includes('leaked'), false, 'only the IDs the routing rows name are read');
  // The principal is derived from the row, never from the request, and the browser is never addressed as an owner.
  assert.deepEqual(reads, [{ agent: 'primary', principal: 'telegram:101', ids: ['t1', 't2'] }]);
});

test('a shared room keeps who spoke, and a row whose body is not retained is marked rather than guessed', async () => {
  const rows = [
    job('r2', { userId: '202', chatId: '-1001', room: 1, at: '2026-01-03T00:00:00.000Z' }),
    job('r1', { userId: '101', chatId: '-1001', room: 1, at: '2026-01-02T00:00:00.000Z' }),
  ];
  const store = fixture({ rows }).store;
  const readTurns = async (agent, principal, ids) => new Map(
    ids.filter(id => id !== 'r1').map(id => [id, { text: 'second', status: 'pending' }]));
  const browser = createConversationBrowser({ store, readTurns });
  const [conversation] = (await browser.list('primary', {})).conversations;
  const detail = (await browser.detail('primary', conversation.id)).conversation;
  assert.deepEqual(detail.messages, [
    { direction: 'received', at: '2026-01-02T00:00:00.000Z', text: '', unavailable: true, sender: '101' },
    { direction: 'received', at: '2026-01-03T00:00:00.000Z', text: 'second', sender: '202', status: 'pending' },
  ]);
  assert.equal(detail.unavailable, 1);
});

test('a long transcript is truncated from the oldest end and says so', async () => {
  const rows = Array.from({ length: 41 }, (_, index) =>
    job(`t${index}`, { userId: '101', at: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString() }));
  const { store } = fixture({ rows });
  const reads = [];
  const readTurns = async (agent, principal, ids) => {
    reads.push(ids.length);
    return new Map(ids.map(id => [id, { text: `text ${id}`, status: 'done', reply: `reply ${id}` }]));
  };
  const browser = createConversationBrowser({ store, readTurns });
  const [conversation] = (await browser.list('primary', {})).conversations;
  const detail = (await browser.detail('primary', conversation.id)).conversation;
  // One bounded read, never more than a transcript can use and never more than the worker route accepts.
  assert.deepEqual(reads, [40]);
  assert.equal(detail.truncated, true);
  // 40 turns are shown, newest last, so the oldest turn of the conversation is the one left out.
  assert.equal(detail.messages.length, 80);
  assert.equal(detail.messages.at(-1).text, 'reply t40');
  assert.equal(detail.messages.some(message => message.text === 'text t0'), false);
});

test('peer notes are one conversation per peer in both directions, labelled as notes', async () => {
  const notes = [
    { from: 'secondary', to: 'primary', text: 'in later', at: '2026-01-03T00:00:00.000Z' },
    { from: 'primary', to: 'secondary', text: 'out earlier', at: '2026-01-02T00:00:00.000Z' },
  ];
  const { store, readTurns } = fixture({
    notes,
    peerThreads: { secondary: notes },
  });
  const browser = createConversationBrowser({ store, readTurns });
  const [conversation] = (await browser.list('primary', {})).conversations;
  assert.equal(conversation.kind, 'a2a');
  const detail = (await browser.detail('primary', conversation.id)).conversation;
  assert.deepEqual(detail.messages, [
    { direction: 'sent', at: '2026-01-02T00:00:00.000Z', text: 'out earlier' },
    { direction: 'received', at: '2026-01-03T00:00:00.000Z', text: 'in later' },
  ]);
  // Not a delivered transcript: the payload carries no delivery claim of any kind.
  assert.deepEqual(Object.keys(detail).sort(), ['id', 'kind', 'label', 'lastAt', 'legacy', 'messages', 'source', 'truncated', 'unavailable']);
});

test('the relay serves the owner\'s own agent\'s conversations, read-only, and refuses everything else', { timeout: 30_000 }, async t => {
  const tokens = { primary: 'p'.repeat(32), secondary: 's'.repeat(32) };
  const entries = {
    primary: {
      'telegram:101': {
        'tg-1': { text: 'first question', status: 'done', reply: 'first answer' },
        'tg-2': { text: `${VOICE}second question`, status: 'done', reply: 'second answer' },
      },
      'telegram:202': { 'room-1': { text: 'room question from 202', status: 'done', reply: 'room answer' } },
    },
    secondary: { 'discord:900719925474099303': { 'other-1': { text: 'other agent question', status: 'failed' } } },
  };
  const requests = [];
  const worker = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw === '' ? undefined : JSON.parse(raw);
    const agent = req.headers.authorization === `Bearer ${tokens.secondary}` ? 'secondary' : 'primary';
    requests.push({ agent, path: req.url, owner: req.headers['x-manolo-owner'], body });
    if (req.url === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ status: 'ok', component: 'worker', protocol: PROTOCOL_VERSION }));
    }
    if (req.url === '/v1/turn-entries' && req.method === 'POST') {
      const found = (body.ids ?? []).flatMap(id => entries[agent][req.headers['x-manolo-owner']]?.[id]
        ? [{ id, ...entries[agent][req.headers['x-manolo-owner']][id] }] : []);
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ entries: found }));
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{"error":"not_found"}');
  }).listen(0, '127.0.0.1');
  await once(worker, 'listening');
  t.after(() => { worker.closeAllConnections(); worker.close(); });

  const dataDir = await mkdtemp(join(tmpdir(), 'manolo-conversations-'));
  t.after(() => rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  await mkdir(dataDir, { recursive: true });
  const seeded = openRelayStore(join(dataDir, 'relay.sqlite'));
  seeded.bindBot('123456');
  seeded.ingest([
    [1, { transport: 'telegram', kind: 'private', userId: '101', chatId: '101', text: 'first question' }],
    [2, { transport: 'telegram', kind: 'private', userId: '101', chatId: '101', text: 'second question' }],
    [3, { transport: 'telegram', kind: 'room', userId: '202', chatId: '-1001', text: 'room question from 202', mentionedText: 'room question from 202', messageId: 503 }],
  ].map(([updateId, envelope]) => ({ updateId, envelope })), new Map([['["telegram","101","101"]', 'primary']]),
  '123456', new Map([['-1001', { agent: 'primary', wake: 'all', members: new Set(['101', '202']) }]]));
  seeded.ingestDiscord({ transport: 'discord', eventId: '900719925474099301', userId: '900719925474099303', chatId: '900719925474099305', text: 'other agent question' },
    new Map([['["discord","900719925474099303","900719925474099305"]', 'secondary']]), '900719925474099307');
  // The browser sees the turn key, not the worker's: the fake worker's entries are keyed by what the relay recorded.
  for (const [updateId, turnId] of [[1, 'tg-1'], [2, 'tg-2'], [3, 'room-1']]) {
    seeded.db.prepare('UPDATE telegram_jobs SET turn_id=? WHERE update_id=?').run(turnId, updateId);
  }
  seeded.db.prepare("UPDATE discord_jobs SET turn_id='other-1' WHERE event_id='900719925474099301'").run();
  // The queue time is what the projection orders by; the seeded rows are stamped explicitly so the assertions are about the
  // projection and not about how long the test took.
  const stamp = (table, id, at) => seeded.db.prepare(`UPDATE ${table} SET created_at=? WHERE turn_id=?`).run(at, id);
  stamp('telegram_jobs', 'tg-1', '2026-01-01T00:00:00.000Z');
  stamp('telegram_jobs', 'tg-2', '2026-01-02T00:00:00.000Z');
  stamp('telegram_jobs', 'room-1', '2026-01-03T00:00:00.000Z');
  stamp('discord_jobs', 'other-1', '2026-01-04T00:00:00.000Z');
  // Bodies were scrubbed when the jobs became terminal; only the worker still holds them.
  for (const [transport, job] of [['telegram', { update_id: 1 }], ['telegram', { update_id: 2 }], ['telegram', { update_id: 3 }]]) {
    seeded.advance(transport, job, 'sent');
  }
  seeded.advance('discord', { seq: 1 }, 'sent');
  seeded.inbox('primary', 'secondary', 'note from primary', 'k1');
  seeded.inbox('secondary', 'primary', 'note from secondary', 'k2');
  seeded.db.close();
  assert.equal(seeded.db.isOpen, false);

  const config = join(dataDir, 'relay.json');
  await writeFile(config, JSON.stringify({
    agents: {
      primary: { url: `http://127.0.0.1:${worker.address().port}`, tokenEnv: 'PRIMARY_TOKEN' },
      secondary: { url: `http://127.0.0.1:${worker.address().port}`, tokenEnv: 'SECONDARY_TOKEN' },
    },
    owners: {
      owner: { agent: 'primary', passwordEnv: 'OWNER_PASSWORD' },
      other: { agent: 'secondary', passwordEnv: 'OTHER_PASSWORD' },
    },
    routes: [], rooms: [], inbox: [{ from: 'primary', to: 'secondary' }, { from: 'secondary', to: 'primary' }],
  }));
  const child = spawn(process.execPath, [relayPath], {
    cwd: fileURLToPath(new URL('../', import.meta.url)), stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH, ...RELAY_ENV, MANOLO_RELAY_CONFIG: config, MANOLO_DATA_DIR: dataDir,
      PRIMARY_TOKEN: tokens.primary, SECONDARY_TOKEN: tokens.secondary,
      OWNER_PASSWORD: 'o'.repeat(32), OTHER_PASSWORD: 't'.repeat(32), PORT: '0', MANOLO_INTERNAL_PORT: '0',
    },
  });
  t.after(async () => {
    child.kill('SIGKILL');
    await once(child, 'close');
  });
  let logs = '';
  child.stdout.on('data', chunk => { logs += chunk; });
  child.stderr.on('data', chunk => { logs += chunk; });
  let base;
  for (let attempt = 0; attempt < 200 && base === undefined; attempt++) {
    assert.equal(child.exitCode, null, logs);
    const port = /web listening on .*:(\d+)/.exec(logs)?.[1];
    if (port) base = `http://127.0.0.1:${port}`;
    else await sleep(25);
  }
  assert.ok(base, logs);
  const auth = password => ({ authorization: `Basic ${Buffer.from(`owner:${password}`).toString('base64')}` });
  const otherAuth = { authorization: `Basic ${Buffer.from(`other:${'t'.repeat(32)}`).toString('base64')}` };
  const call = (path, { method = 'GET', headers = auth('o'.repeat(32)) } = {}) =>
    fetch(`${base}${path}`, { method, headers, redirect: 'error', signal: AbortSignal.timeout(5000) });

  const ownerList = await call('/api/conversations');
  assert.equal(ownerList.status, 200);
  const ownerPayload = await ownerList.json();
  assert.deepEqual(ownerPayload.conversations.map(({ kind, source, label }) => [kind, source, label]), [
    ['a2a', 'Agent notes', 'secondary'],
    ['telegram-room', 'Telegram shared room', 'Room -1001'],
    ['telegram-direct', 'Telegram DM', 'User 101'],
  ]);
  // A list is routing only: no conversation body was read and no browser owner was ever asserted to a worker.
  assert.deepEqual(requests, []);
  assert.equal(ownerPayload.truncated, false);

  const dm = ownerPayload.conversations.find(item => item.kind === 'telegram-direct');
  const detail = await call(`/api/conversations/${dm.id}`);
  assert.equal(detail.status, 200);
  const { conversation } = await detail.json();
  assert.deepEqual(conversation.messages, [
    { direction: 'received', at: '2026-01-01T00:00:00.000Z', text: 'first question' },
    { direction: 'sent', text: 'first answer' },
    { direction: 'received', at: '2026-01-02T00:00:00.000Z', text: 'second question', attachment: 'voice' },
    { direction: 'sent', text: 'second answer' },
  ]);
  // The worker was read under the transport principal the routing rows recorded, never under the browser owner's name.
  const entryReads = requests.filter(request => request.path === '/v1/turn-entries');
  assert.deepEqual(entryReads.map(request => [request.agent, request.owner]), [['primary', 'telegram:101']]);
  assert.deepEqual(entryReads[0].body, { ids: ['tg-1', 'tg-2'] });
  assert.equal(entryReads.some(request => request.owner === 'owner'), false);

  // The same owner asking for another agent's conversation is not found: an ID resolves only inside its own agent's rows.
  assert.equal((await call(`/api/conversations/${'a'.repeat(32)}`)).status, 404);
  assert.equal((await call('/api/conversations/not-an-id')).status, 404);
  // The other owner sees its own agent's conversation and the shared peer notes, and nothing of the primary's.
  const otherPayload = await (await call('/api/conversations', { headers: otherAuth })).json();
  assert.deepEqual(otherPayload.conversations.map(({ kind, label }) => [kind, label]), [
    ['a2a', 'primary'], ['discord-direct', 'User 900719925474099303'],
  ]);
  assert.equal((await call(`/api/conversations/${dm.id}`, { headers: otherAuth })).status, 404);
  const otherDetail = await (await call(`/api/conversations/${otherPayload.conversations.find(item => item.kind === 'discord-direct').id}`, { headers: otherAuth })).json();
  assert.equal(otherDetail.conversation.messages[0].status, 'failed');
  // A request cannot choose an agent: an extra parameter changes nothing.
  const chosen = await (await call('/api/conversations?agent=secondary')).json();
  assert.deepEqual(chosen, ownerPayload);
  // Read-only: a POST is refused before it reaches the route, and the query is validated rather than ignored.
  assert.equal((await call('/api/conversations', { method: 'POST' })).status, 403);
  assert.equal((await call(`/api/conversations/${dm.id}`, { method: 'POST' })).status, 403);
  assert.equal((await call('/api/conversations?limit=nope')).status, 400);
  assert.equal((await call('/api/conversations?cursor=nope')).status, 400);
  assert.equal((await call('/api/conversations?limit=2')).status, 200);
  // There is no attachment, blob or turn route under a conversation: the detail is the whole surface.
  for (const suffix of ['/image', '/attachments/1', '/turn', '/1']) {
    assert.equal((await call(`/api/conversations/${dm.id}${suffix}`)).status, 404, suffix);
  }
  // An anonymous caller is refused before any of this is reachable.
  assert.equal((await fetch(`${base}/api/conversations`, { redirect: 'error' })).status, 401);
});

test('the worker answers one bounded batch of turn text per asserted owner and nothing else', { timeout: 20_000 }, async t => {
  const token = 'f'.repeat(32);
  const dataDir = await mkdtemp(join(tmpdir(), 'manolo-turn-entries-'));
  t.after(() => rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/worker.mjs', import.meta.url))], {
    env: {
      PATH: process.env.PATH, MANOLO_DATA_DIR: dataDir, MANOLO_MODE: 'fixture', MANOLO_AGENT_ID: 'primary',
      MANOLO_AGENT_TOKEN: token, PORT: '0', ...workerEnv(['owner', 'telegram:101', 'telegram:202']),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  let logs = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { logs += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { logs += chunk; });
  let base;
  for (let attempt = 0; attempt < 200 && base === undefined; attempt++) {
    assert.equal(child.exitCode, null, logs);
    const port = /Manolo worker listening on (\d+)/.exec(logs)?.[1];
    if (port) base = `http://127.0.0.1:${port}`;
    else await sleep(20);
  }
  assert.ok(base, logs);
  const owner = 'telegram:101';
  const admitted = await fetch(`${base}/v1/turns/tg-1`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-manolo-owner': owner, ...turnHeaders({ turn: 'tg-1', owner, agent: 'primary', input: 'hello from telegram' }) },
    body: JSON.stringify({ sessionId: 'session', text: 'hello from telegram' }),
    signal: AbortSignal.timeout(5000),
  });
  assert.ok([200, 202].includes(admitted.status), await admitted.text());
  const entries = async (asserted, body) => {
    const response = await fetch(`${base}/v1/turn-entries`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-manolo-owner': asserted },
      body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
    });
    return { status: response.status, body: await response.json() };
  };
  const own = await entries(owner, { ids: ['tg-1', 'unknown'] });
  assert.equal(own.status, 200);
  assert.equal(own.body.entries.length, 1, 'an ID this owner does not have answers nothing');
  assert.equal(own.body.entries[0].id, 'tg-1');
  assert.equal(own.body.entries[0].text, 'hello from telegram');
  assert.deepEqual(Object.keys(own.body.entries[0]).filter(key => !['id', 'status', 'text', 'createdAt', 'reply'].includes(key)), []);
  // The turn is the transport principal's, so neither another principal nor the browser owner of this same agent sees it.
  assert.deepEqual((await entries('telegram:202', { ids: ['tg-1'] })).body.entries, []);
  assert.deepEqual((await entries('owner', { ids: ['tg-1'] })).body.entries, []);
  // The batch and its IDs are bounded here, before the store is asked anything.
  assert.equal((await entries(owner, { ids: [] })).status, 400);
  assert.equal((await entries(owner, { ids: Array.from({ length: 101 }, (_, index) => `id-${index}`) })).status, 400);
  assert.equal((await entries(owner, { ids: ['../turns'] })).status, 400);
  assert.equal((await entries(owner, { ids: ['tg-1'], extra: true })).status, 400);
  assert.equal((await entries('telegram:999', { ids: ['tg-1'] })).status, 403, 'an owner this worker does not serve');
  const readOnly = await fetch(`${base}/v1/turn-entries`, {
    headers: { authorization: `Bearer ${token}`, 'x-manolo-owner': owner }, signal: AbortSignal.timeout(5000),
  });
  assert.equal(readOnly.status, 405);
});

test('a relay store written before queue times existed still opens and lists its conversations without a time', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-conversations-legacy-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const path = join(dir, 'relay.sqlite');
  const legacy = new DatabaseSync(path);
  // The shape this relay wrote before the Conversations browser: routing and a turn key, no queue time.
  legacy.exec(`CREATE TABLE telegram_jobs (
    update_id INTEGER PRIMARY KEY, turn_id TEXT NOT NULL, session_id TEXT NOT NULL,
    user_id TEXT NOT NULL, chat_id TEXT NOT NULL, agent TEXT NOT NULL, input TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('submit', 'wait', 'send', 'sent', 'dead')),
    output TEXT, attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0,
    voice_file_id TEXT, reply_message_id INTEGER, voice_reply INTEGER NOT NULL DEFAULT 0, room_mentioned INTEGER,
    notify_digest TEXT, image_file_id TEXT, image_mime TEXT, image_size INTEGER, document_file_id TEXT, document_size INTEGER
  );
  CREATE TABLE discord_jobs (
    seq INTEGER PRIMARY KEY, event_id TEXT NOT NULL, bot TEXT NOT NULL, turn_id TEXT NOT NULL, session_id TEXT NOT NULL,
    user_id TEXT NOT NULL, chat_id TEXT NOT NULL, agent TEXT NOT NULL, input TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('submit','wait','send','sent','dead')),
    output TEXT, attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0, notify_digest TEXT,
    UNIQUE(bot,event_id)
  );`);
  legacy.prepare(`INSERT INTO telegram_jobs(update_id,turn_id,session_id,user_id,chat_id,agent,input,state)
    VALUES(1,'legacy-turn','session','101','101','primary','','sent')`).run();
  legacy.close();

  const store = openRelayStore(path);
  try {
    const rows = store.conversationRows('primary', 10);
    assert.deepEqual(rows.telegram.map(({ turnId, at }) => [turnId, at]), [['legacy-turn', null]]);
    const browser = createConversationBrowser({ store, readTurns: fixture().readTurns });
    const list = await browser.list('primary', {});
    assert.deepEqual(list.conversations.map(({ label, lastAt, legacy: unknown }) => [label, lastAt, unknown]),
      [['User 101', null, true]]);
  } finally { store.db.close(); }
});
