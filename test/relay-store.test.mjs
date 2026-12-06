import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { key, loadRelayConfig, routeKey } from '../src/relay-config.mjs';
import { openRelayStore } from '../src/relay-store.mjs';

const userId = '1234567890123456789';
const chatId = '1234567890123456790';
const bot = '1234567890123456791';
const otherBot = '1234567890123456792';
const event = (suffix, extra) => ({
  transport: 'discord', userId, chatId, eventId: `123456789012345${suffix}`, text: `message ${suffix}`, ...extra,
});

const workspace = t => {
  const root = mkdtempSync(join(tmpdir(), 'manolo-store-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
};

test('Discord routes retain full snowflakes and reject imprecise or unknown input', t => {
  const path = join(workspace(t), 'config.json');
  const route = { transport: 'discord', userId, chatId, agent: 'canary' };
  const check = routes => {
    writeFileSync(path, JSON.stringify({
      agents: { canary: { url: 'http://127.0.0.1:12345', tokenEnv: 'TEST_TOKEN' } }, owners: {}, inbox: [], routes,
    }));
    return loadRelayConfig(path, { TEST_TOKEN: 'fixture-token-'.padEnd(32, 'q') });
  };
  const config = check([route, { transport: 'telegram', userId: '123', chatId: '123', agent: 'canary' }]);
  assert.deepEqual([...config.transports], ['discord', 'telegram']);
  assert.equal(config.routes.get(routeKey(route)), 'canary');
  assert.throws(() => check([{ ...route, userId: Number(userId) }]), /snowflakes as strings/);
  assert.throws(() => check([{ ...route, transport: 'xmpp' }]), /Unknown transport/);
  assert.throws(() => check([route, route]), /Duplicate transport route/);
});

test('Discord admission deduplicates events, persists pending sends, and keeps bot and routes separate', t => {
  const path = join(workspace(t), 'store.sqlite');
  const routes = new Map([[routeKey(event('0001')), 'primary']]);
  let store = openRelayStore(path);
  assert.equal(store.ingestDiscord(event('0000', { chatId: bot }), routes, bot), false);
  assert.equal(store.ingestDiscord(event('0000', { userId: bot }), routes, bot), false);
  assert.equal(store.ingestDiscord(event('0000', { text: '   ' }), routes, bot), false);
  assert.equal(store.ingestDiscord(event('0001'), routes, bot), true);
  assert.equal(store.ingestDiscord(event('0001'), routes, bot), false);
  assert.equal(store.ingestDiscord(event('0002'), routes, bot), true);
  assert.equal(store.ingestDiscord(event('0001'), routes, otherBot), true);
  const [first] = store.discordReady(Date.now(), bot);
  assert.equal(store.discordReady(Date.now(), bot).length, 1, 'later messages wait for the earlier one');
  assert.notEqual(first.session_id, store.discordReady(Date.now(), otherBot)[0].session_id);
  assert.equal(first.event_id, event('0001').eventId);
  assert.equal(first.chat_id, chatId);
  store.advance('discord', first, 'send', 'right reply');
  store.db.close();

  store = openRelayStore(path);
  try {
    const [pending] = store.discordReady(Date.now(), bot);
    assert.equal(pending.state, 'send');
    assert.equal(pending.output, 'right reply');
    assert.equal(pending.turn_id, first.turn_id);
    store.advance('discord', pending, 'sent');
    assert.equal(store.discordReady(Date.now(), bot)[0].event_id, event('0002').eventId);
    assert.equal(store.ingestDiscord(event('0001'), routes, bot), false);
    assert.equal(store.db.prepare('SELECT input FROM discord_jobs WHERE seq=?').get(first.seq).input, '');
  } finally { store.db.close(); }
});

// The relay holds no turn state any more (design §2, §9/S1). This replaced a test that proved the relay's own turn rows:
// their ordering, their bound to 30, the conflict on a reused ID, and the transcript plus tool-image split. All of that
// behaviour is the worker's now (`src/turn-store.mjs`, proven by `test/turn-store.test.mjs`); what the relay must prove
// instead is that it has none of it - no table, no row, and no entrypoint that could write one.
const tableNames = db => db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map(row => row.name);
// The relay's own tables: the transport queues, the agent-to-agent inbox, and - additive with the workspace freshness feed -
// the note log's revision, which is the relay's own state and commits in the same transaction as a note.
const RELAY_TABLES = ['discord_jobs', 'relay_inbox', 'telegram_jobs', 'telegram_state', 'workspace_revisions'];

test('the relay store holds no turn state: neither turn table exists and no turn surface is exposed', t => {
  const store = openRelayStore(join(workspace(t), 'store.sqlite'));
  try {
    for (const table of ['web_turns', 'web_tool_images']) {
      assert.deepEqual(store.db.prepare(`PRAGMA table_info(${table})`).all(), [], `${table} is not in the schema`);
    }
    // The Inbox question is the pod's state too (design §2, §9/S1): the relay keeps no table for one, because only the
    // worker holds the turn that scopes it. This is the positive assertion that the move is complete - not merely that a
    // surface went unused.
    assert.deepEqual(store.db.prepare('PRAGMA table_info(relay_inbox_questions)').all(), [],
      'relay_inbox_questions is not in the relay schema');
    // Everything that is not a Task table (which S2 moves) is the state the relay still owns: the transport queues and the
    // agent-to-agent inbox, which becomes A2A in S4.
    assert.deepEqual(tableNames(store.db).filter(name => !name.startsWith('task')),
      RELAY_TABLES);
    for (const dead of ['webSubmit', 'webTurn', 'webHistory', 'webReady', 'webAdvance', 'webImage', 'webTurnRow',
      'webClientTurnId', 'openInboxQuestion', 'inboxQuestions', 'respondInboxQuestion']) {
      assert.equal(store[dead], undefined, `${dead} is not part of the relay store`);
    }
    // What survives still works: the session key a worker turn is filed under, and the transport queue.
    assert.equal(store.webSession('owner', 'primary'), key('web-session', 'owner', 'primary'));
    assert.equal(store.due(Date.now()).length, 0);
    assert.equal(store.discordReady(Date.now(), bot).length, 0);
  } finally { store.db.close(); }
});

// This replaced a test that proved the relay gained a `tools` column on its own turn table and kept serving an earlier
// transcript. There is no such table to migrate: the guarantee is now the opposite one, exercised against a store that
// still has the old shape. A relay may not read a turn row back - not to answer a history load and not to recover who
// asked an Inbox question - so the tables are dropped and a question that only that row could scope is not resurrected.
test('a relay database from before the split drops its turn tables and never reads them back', t => {
  const path = join(workspace(t), 'legacy.sqlite');
  const legacy = new DatabaseSync(path);
  legacy.exec(`CREATE TABLE web_turns (
    seq INTEGER PRIMARY KEY, id TEXT NOT NULL, owner TEXT NOT NULL, agent TEXT NOT NULL,
    turn_id TEXT UNIQUE NOT NULL, session_id TEXT NOT NULL, input TEXT NOT NULL, created_at TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('submit','wait','done','failed')),
    output TEXT, tools TEXT, attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE web_tool_images (
    turn_seq INTEGER NOT NULL, idx INTEGER NOT NULL, mime TEXT NOT NULL, data BLOB NOT NULL,
    PRIMARY KEY (turn_seq, idx)
  );
  CREATE TABLE runtime_devices (
    id TEXT PRIMARY KEY, agent TEXT NOT NULL, name TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE, UNIQUE(agent,name)
  );
  CREATE TABLE relay_inbox_questions (
    id TEXT PRIMARY KEY NOT NULL, parent_turn_id TEXT NOT NULL UNIQUE, prompt_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','answered','declined')), answer_json TEXT,
    continuation_turn_id TEXT UNIQUE REFERENCES web_turns(turn_id)
  );`);
  legacy.prepare(`INSERT INTO web_turns(id,owner,agent,turn_id,session_id,input,created_at,state,output,tools)
    VALUES('old','owner','primary',?,?,'earlier question','2026-01-01T00:00:00.000Z','done','earlier answer','[]')`)
    .run(key('web', 'owner', 'primary', 'old'), key('web-session', 'owner', 'primary'));
  legacy.prepare('INSERT INTO web_tool_images(turn_seq,idx,mime,data) VALUES(1,0,?,?)').run('image/png', Buffer.from([0]));
  legacy.prepare("INSERT INTO runtime_devices(id,agent,name,key_hash) VALUES('device','primary','beast',?)").run('h'.repeat(64));
  legacy.prepare('INSERT INTO relay_inbox_questions(id,parent_turn_id,prompt_json) VALUES(?,?,?)')
    .run('q'.repeat(64), key('web', 'owner', 'primary', 'old'), JSON.stringify({ prompt: 'Which date?' }));
  legacy.close();
  let store = openRelayStore(path);
  try {
    assert.deepEqual(tableNames(store.db).filter(name => !name.startsWith('task')),
      RELAY_TABLES);
    // The stale turn rows, their images, the relay's device registry and its Inbox questions are gone rather than merely
    // unread. Only the pod can say which owner a question belongs to, and reading a stale copy of a turn to recover it is
    // exactly the fallback this slice removes - so an open decision from before the cutover is dropped (§11 prices it).
    for (const table of ['web_turns', 'web_tool_images', 'runtime_devices', 'relay_inbox_questions']) {
      assert.deepEqual(store.db.prepare(`PRAGMA table_info(${table})`).all(), [], `${table} was dropped`);
    }
    assert.equal(store.inboxQuestions, undefined, 'no relay read could resurrect one');
  } finally { store.db.close(); }
  // Re-opening an already migrated store is a no-op: a restart is not a second migration, and it drops nothing twice.
  store = openRelayStore(path);
  try {
    assert.deepEqual(store.db.prepare('PRAGMA table_info(web_turns)').all(), []);
    assert.deepEqual(store.db.prepare('PRAGMA table_info(relay_inbox_questions)').all(), []);
    assert.deepEqual(tableNames(store.db).filter(name => !name.startsWith('task')),
      RELAY_TABLES);
  } finally { store.db.close(); }
});

test('a notification is one idempotent row in the transport queue its destination already uses', t => {
  const store = openRelayStore(join(workspace(t), 'store.sqlite'));
  try {
    const digest = 'a'.repeat(64);
    const telegramJob = { agent: 'canary', transport: 'telegram', key: 'task-1', digest, text: 'Decision needed',
      sessionId: key('telegram', '123456', '101', '101', 'canary'), userId: '101', chatId: '101', bot: null };
    assert.deepEqual(store.enqueueNotification(telegramJob), { duplicate: false });
    assert.deepEqual(store.enqueueNotification(telegramJob), { duplicate: true });
    // The digest is what the relay computed over the payload: another payload under the same key is a conflict.
    assert.throws(() => store.enqueueNotification({ ...telegramJob, digest: 'c'.repeat(64), text: 'Different' }), { statusCode: 409 });
    // It is drained by the messaging loop as an outbound job, with no conversation turn behind it and no author.
    const [pending] = store.due(Date.now());
    assert.equal(pending.state, 'send');
    assert.equal(pending.output, 'Decision needed');
    assert.equal(pending.input, '');
    assert.equal(pending.room_mentioned, null);
    assert.equal(pending.reply_message_id, null);
    store.advance('telegram', pending, 'sent');
    // A key is one message across transports: the same key on Discord is the same enqueue, and a different payload is not.
    assert.deepEqual(store.enqueueNotification(telegramJob), { duplicate: true });
    const discordJob = { agent: 'canary', transport: 'discord', key: 'task-2', digest: 'b'.repeat(64), text: 'Heads up',
      sessionId: key('discord', bot, userId, chatId, 'canary'), userId, chatId, bot };
    assert.deepEqual(store.enqueueNotification(discordJob), { duplicate: false });
    assert.deepEqual(store.enqueueNotification(discordJob), { duplicate: true });
    assert.throws(() => store.enqueueNotification({ ...discordJob, digest }), { statusCode: 409 });
    const [outbound] = store.discordReady(Date.now(), bot);
    assert.equal(outbound.output, 'Heads up');
    assert.equal(outbound.bot, bot);
    assert.match(outbound.event_id, /^[1-9][0-9]{16,19}$/);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM telegram_jobs WHERE notify_digest IS NOT NULL').get().n, 1);
  } finally { store.db.close(); }
});
