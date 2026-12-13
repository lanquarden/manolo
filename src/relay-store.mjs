import { DatabaseSync } from 'node:sqlite';
import { validTranscript, validVoiceFileId, VOICE_TURN_SOURCE } from './speech.mjs';
import { validImageFileId, validImageMime } from './telegram-image.mjs';
import { validDocumentFileId } from './telegram-document.mjs';
import { key, routeKey, SNOWFLAKE } from './relay-config.mjs';
import { withImmediateTransaction } from './sqlite.mjs';
import { admittedRoom, ROOM_BACKLOG_LIMIT } from './telegram-room.mjs';
import { NOTES_TOPIC } from './workspace-events-contract.mjs';
import { bindRevisionPublisher, openRevisions } from './workspace-revisions.mjs';

const active = "('submit','wait','send')";
const notifyConflict = () => Object.assign(new Error('Notification key was already used'), { statusCode: 409 });
// The relay holds no Inbox question (design §2, §9/S1). A question is scoped to a turn that lives in the agent's pod, so
// only the pod can say who asked it; what the relay keeps is the routing config that decides which owner it may address for
// which agent. The table below is dropped on open, in the same pass as the turn tables, so a stale copy can never be served
// as a fallback.

export function openRelayStore(path, { feed } = {}) {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS telegram_state (id INTEGER PRIMARY KEY CHECK(id=1), cursor INTEGER NOT NULL, bot TEXT);
    INSERT OR IGNORE INTO telegram_state(id,cursor) VALUES (1, 0);
    CREATE TABLE IF NOT EXISTS telegram_jobs (
      update_id INTEGER PRIMARY KEY, turn_id TEXT NOT NULL, session_id TEXT NOT NULL,
      user_id TEXT NOT NULL, chat_id TEXT NOT NULL, agent TEXT NOT NULL, input TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('submit', 'wait', 'send', 'sent', 'dead')),
      output TEXT, attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0,
      created_at TEXT
    );
    CREATE INDEX IF NOT EXISTS telegram_due ON telegram_jobs(state, next_at);
    CREATE INDEX IF NOT EXISTS telegram_session ON telegram_jobs(session_id, update_id);
    CREATE INDEX IF NOT EXISTS telegram_active_session ON telegram_jobs(session_id, update_id) WHERE state IN ${active};
    CREATE TABLE IF NOT EXISTS discord_jobs (
      seq INTEGER PRIMARY KEY, event_id TEXT NOT NULL, bot TEXT NOT NULL,
      turn_id TEXT NOT NULL, session_id TEXT NOT NULL,
      user_id TEXT NOT NULL, chat_id TEXT NOT NULL, agent TEXT NOT NULL, input TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('submit','wait','send','sent','dead')),
      output TEXT, attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0,
      created_at TEXT, UNIQUE(bot,event_id)
    );
    CREATE INDEX IF NOT EXISTS discord_due ON discord_jobs(bot,state,next_at);
    CREATE INDEX IF NOT EXISTS discord_session ON discord_jobs(session_id,seq);
    CREATE TABLE IF NOT EXISTS relay_inbox (
      id TEXT PRIMARY KEY, sender TEXT NOT NULL, recipient TEXT NOT NULL, body TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS relay_inbox_recipient ON relay_inbox(recipient, created_at);
  `);
  const columns = new Set(db.prepare('PRAGMA table_info(telegram_jobs)').all().map(row => row.name));
  withImmediateTransaction(db, () => {
    if (!columns.has('voice_file_id')) db.exec('ALTER TABLE telegram_jobs ADD COLUMN voice_file_id TEXT');
    if (!columns.has('reply_message_id')) db.exec('ALTER TABLE telegram_jobs ADD COLUMN reply_message_id INTEGER');
    if (!columns.has('voice_reply')) db.exec('ALTER TABLE telegram_jobs ADD COLUMN voice_reply INTEGER NOT NULL DEFAULT 0');
    // NULL is a private job; 0/1 records a room job's original entity wake signal.
    if (!columns.has('room_mentioned')) db.exec('ALTER TABLE telegram_jobs ADD COLUMN room_mentioned INTEGER CHECK(room_mentioned IN (0,1))');
    // A notification is an outbound job in the same durable queue, with no conversation turn and no inbound author.
    // `notify_digest` is what marks it as one: it is the hash of the payload the key was first used for, so a replay of
    // that payload is a no-op and a different payload under the same key is a conflict rather than a second message.
    if (!columns.has('notify_digest')) db.exec('ALTER TABLE telegram_jobs ADD COLUMN notify_digest TEXT');
    // An image job carries a file id and the sender's claimed type, never the bytes: the relay fetches them when it submits
    // the turn and keeps no copy, exactly as it keeps no voice note. `image_size` is Telegram's own report, used only to
    // refuse a hopeless download before it starts.
    if (!columns.has('image_file_id')) db.exec('ALTER TABLE telegram_jobs ADD COLUMN image_file_id TEXT');
    if (!columns.has('image_mime')) db.exec('ALTER TABLE telegram_jobs ADD COLUMN image_mime TEXT');
    if (!columns.has('image_size')) db.exec('ALTER TABLE telegram_jobs ADD COLUMN image_size INTEGER');
    // A document job is queued the same way an image is - file id and Telegram's size hint, never the bytes and never the
    // sender's file name or claimed type. The worker writes the bytes into its own workspace when the turn is admitted.
    if (!columns.has('document_file_id')) db.exec('ALTER TABLE telegram_jobs ADD COLUMN document_file_id TEXT');
    if (!columns.has('document_size')) db.exec('ALTER TABLE telegram_jobs ADD COLUMN document_size INTEGER');
    // When the relay queued the message. This is routing metadata, not a copy of the body: the Conversations browser needs
    // one clock the relay itself knows to order conversations across transports, and a job's body is scrubbed when it
    // becomes terminal. Rows written before this column existed stay NULL and are reported as an unknown time rather than
    // guessed from a Telegram update id or a queue position.
    if (!columns.has('created_at')) db.exec('ALTER TABLE telegram_jobs ADD COLUMN created_at TEXT');
    if (!columns.has('reply_to_message_id')) db.exec('ALTER TABLE telegram_jobs ADD COLUMN reply_to_message_id INTEGER');
    if (!columns.has('notify_correlation')) db.exec('ALTER TABLE telegram_jobs ADD COLUMN notify_correlation TEXT');
    if (!columns.has('outbound_message_id')) db.exec('ALTER TABLE telegram_jobs ADD COLUMN outbound_message_id TEXT');
    // What this inbound turn was pinned to, if anything: the immutable identity of the recorded correlation row (surface,
    // chat, message, owner and inbound principal, person and the generation of each identity link) plus how it matched, or
    // `{"status":"none"}` for a turn that resolved nothing. The work title and summary are not part of it; they are read
    // back from continuity.sqlite when the resolved banner is formatted, and only the pinned identities are re-checked.
    if (!columns.has('continuity_reference')) db.exec('ALTER TABLE telegram_jobs ADD COLUMN continuity_reference TEXT');
    // The resolution a submit was *given*, pinned once before the first admission and reused verbatim on every retry, so
    // a lost acknowledgement cannot make a retry answer a different reference than the turn the worker may already hold.
    // `continuity_pin` is the claim (NULL-resolution included), and `continuity_prompt` is the exact banner the worker was
    // sent - the only way a replay can be byte-identical after the continuity store moved on. That copy does carry the
    // resolved title while the job lives; it is cleared with the pin when the job is terminal.
    if (!columns.has('continuity_pin')) db.exec('ALTER TABLE telegram_jobs ADD COLUMN continuity_pin INTEGER NOT NULL DEFAULT 0');
    if (!columns.has('continuity_prompt')) db.exec('ALTER TABLE telegram_jobs ADD COLUMN continuity_prompt TEXT');
    const discordColumns = new Set(db.prepare('PRAGMA table_info(discord_jobs)').all().map(row => row.name));
    if (!discordColumns.has('notify_digest')) db.exec('ALTER TABLE discord_jobs ADD COLUMN notify_digest TEXT');
    if (!discordColumns.has('created_at')) db.exec('ALTER TABLE discord_jobs ADD COLUMN created_at TEXT');
    if (!discordColumns.has('reply_to_message_id')) db.exec('ALTER TABLE discord_jobs ADD COLUMN reply_to_message_id TEXT');
    if (!discordColumns.has('notify_correlation')) db.exec('ALTER TABLE discord_jobs ADD COLUMN notify_correlation TEXT');
    if (!discordColumns.has('outbound_message_id')) db.exec('ALTER TABLE discord_jobs ADD COLUMN outbound_message_id TEXT');
    if (!discordColumns.has('continuity_reference')) db.exec('ALTER TABLE discord_jobs ADD COLUMN continuity_reference TEXT');
    if (!discordColumns.has('continuity_pin')) db.exec('ALTER TABLE discord_jobs ADD COLUMN continuity_pin INTEGER NOT NULL DEFAULT 0');
    if (!discordColumns.has('continuity_prompt')) db.exec('ALTER TABLE discord_jobs ADD COLUMN continuity_prompt TEXT');
    // The Conversations browser reads one agent's rows in queue time order. These indexes are created after the column is
    // known to exist, so opening a store written before this column was added is a migration and not an error.
    db.exec(`CREATE INDEX IF NOT EXISTS telegram_agent ON telegram_jobs(agent, created_at);
      CREATE INDEX IF NOT EXISTS discord_agent ON discord_jobs(agent, created_at);
      CREATE INDEX IF NOT EXISTS relay_inbox_sender ON relay_inbox(sender, created_at);`);
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS telegram_notify ON telegram_jobs(turn_id) WHERE notify_digest IS NOT NULL`);
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS discord_notify ON discord_jobs(turn_id) WHERE notify_digest IS NOT NULL`);
    // The state the relay is no longer allowed to hold, and a stale copy is what a fallback would serve: turns, their tool
    // images, and the runtime pairing registry (the worker keeps `runtime_devices` on its own volume). `DROP` is the only
    // thing the relay still does with any of these three, and it does it once, on open.
    db.exec('DROP TABLE IF EXISTS web_tool_images');
    db.exec('DROP TABLE IF EXISTS web_turns');
    db.exec('DROP TABLE IF EXISTS runtime_devices');
    // The Inbox question table is the pod's now (design §2/§9 S1). Opening a store that still has one drops it: a relay may
    // not read a question back to answer a list load or an answer, so keeping the table would only be a fallback nobody may
    // use. §11 prices the cutover in: open decisions are lost rather than resurrected from state the relay cannot scope.
    db.exec('DROP TABLE IF EXISTS relay_inbox_questions');
    // So is the Task ledger (design §4/S2). The relay held it while it drove the scheduler; it now holds no Task row, no
    // notice and no receipt, and the tables are dropped on open for the same reason the turn tables are: a copy would only
    // be a fallback that reads as truth. Production held zero Tasks at the cutover, so nothing is migrated.
    for (const table of ['task_events', 'task_operations', 'task_progress', 'task_inbox_items', 'tasks']) {
      db.exec(`DROP TABLE IF EXISTS ${table}`);
    }
  });
  const cursor = () => db.prepare('SELECT cursor FROM telegram_state WHERE id=1').get().cursor;
  // The relay's own freshness revision: its note log is the only workspace state this process still owns, and its revision
  // commits with the note on this connection. The topic is keyed by the recipient agent, which is exactly the audience
  // `/api/inbox` reads (`store.messages(agent)`): a note to another agent never moves this owner's cursor.
  const revisions = openRevisions(db);
  const publisher = bindRevisionPublisher(db, { revisions, feed });
  const queuedAt = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
  const add = db.prepare(`INSERT INTO telegram_jobs
    (update_id,turn_id,session_id,user_id,chat_id,agent,input,voice_file_id,reply_message_id,voice_reply,room_mentioned,image_file_id,image_mime,image_size,document_file_id,document_size,reply_to_message_id,state,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'submit',${queuedAt})`);
  const roomBacklog = db.prepare(`SELECT count(*) AS n FROM telegram_jobs WHERE session_id=? AND state IN ${active}`);
  const selection = (table, extra, sequence, states) => db.prepare(`SELECT j.* FROM ${table} j WHERE j.state IN ${states} AND j.next_at<=? ${extra}
    AND NOT EXISTS(SELECT 1 FROM ${table} p WHERE p.session_id=j.session_id AND p.${sequence}<j.${sequence} AND p.state IN ${states})
    ORDER BY j.${sequence} LIMIT 10`);
  const discordReady = selection('discord_jobs', 'AND j.bot=?', 'seq', active);
  const notifyLookup = db.prepare(`SELECT notify_digest AS digest FROM telegram_jobs WHERE turn_id=?
    UNION ALL SELECT notify_digest AS digest FROM discord_jobs WHERE turn_id=?`);
  const nextNotifyUpdateId = db.prepare('SELECT COALESCE(MIN(update_id), 0) - 1 AS id FROM telegram_jobs');
  const addNotifyTelegram = db.prepare(`INSERT INTO telegram_jobs
    (update_id,turn_id,session_id,user_id,chat_id,agent,input,state,output,next_at,attempts,notify_digest,notify_correlation,created_at)
    VALUES (?,?,?,?,?,?,'','send',?,0,0,?,?,${queuedAt})`);
  const addNotifyDiscord = db.prepare(`INSERT INTO discord_jobs
    (event_id,bot,turn_id,session_id,user_id,chat_id,agent,input,state,output,next_at,attempts,notify_digest,notify_correlation,created_at)
    VALUES (?,?,?,?,?,?,?,'','send',?,0,0,?,?,${queuedAt})`);
  const webSession = (owner, agent) => key('web-session', owner, agent);

  return {
    db,
    cursor,
    bindBot(bot) {
      if (!/^[1-9][0-9]*$/.test(bot ?? '')) throw new Error('Expected a Telegram bot token with a numeric bot ID');
      db.prepare('UPDATE telegram_state SET bot=? WHERE id=1 AND bot IS NULL').run(bot);
      if (db.prepare('SELECT bot FROM telegram_state WHERE id=1').get().bot !== bot) {
        throw new Error('This relay data directory is already bound to another Telegram bot');
      }
    },
    ingest(updates, routes, botScope, rooms) {
      withImmediateTransaction(db, () => {
        let next = cursor();
        for (const { updateId, envelope } of updates) {
          if (!Number.isSafeInteger(updateId) || updateId < next || updateId >= Number.MAX_SAFE_INTEGER) continue;
          next = updateId + 1;
          if (envelope?.transport !== 'telegram') continue;
          const { userId, chatId, voiceFileId, messageId, text } = envelope;
          if (envelope.kind === 'room') {
            const room = rooms?.get(chatId);
            const { mentionedText } = envelope;
            const mentioned = typeof mentionedText === 'string' && !!mentionedText.trim();
            // A shared room is text only, for the same reason the worker's own room admission refuses an attachment: nobody
            // in the room agreed to carry a picture, and its instructions are not a place to show one.
            if (!admittedRoom(room, userId, mentioned) || voiceFileId !== undefined || envelope.imageFileId !== undefined ||
                envelope.documentFileId !== undefined ||
                !Number.isSafeInteger(messageId) || messageId <= 0) continue;
            const input = room.wake === 'mentions' ? mentionedText : text;
            if (typeof input !== 'string' || !input.trim() || input.length > 4000) continue;
            const session = key('telegram-room', botScope, chatId, room.agent);
            // Drop overflow silently, still advancing the Telegram cursor.
            if (roomBacklog.get(session).n >= ROOM_BACKLOG_LIMIT) continue;
            add.run(updateId, key(session, updateId), session, userId, chatId, room.agent,
              input, null, messageId, 0, Number(mentioned), null, null, null, null, null, null);
            continue;
          }
          const agent = routes.get(routeKey(envelope));
          if (agent) {
            const session = key('telegram', botScope, userId, chatId, agent);
            const { imageFileId, imageMime, imageSize, documentFileId, documentSize } = envelope;
            const replyToMessageId = Number.isSafeInteger(envelope.replyToMessageId) && envelope.replyToMessageId > 0
              ? envelope.replyToMessageId : null;
            if (validVoiceFileId(voiceFileId) && envelope.userId === envelope.chatId && Number.isSafeInteger(messageId) && messageId > 0) {
              add.run(updateId, key(session, updateId), session, userId, chatId, agent, '', voiceFileId, messageId, 1, null, null, null, null, null, null, replyToMessageId);
            } else if (validImageFileId(imageFileId) && validImageMime(imageMime) && envelope.userId === envelope.chatId &&
                typeof text === 'string' && text.trim() && text.length <= 4000 &&
                Number.isSafeInteger(messageId) && messageId > 0 &&
                (imageSize === undefined || (Number.isSafeInteger(imageSize) && imageSize > 0))) {
              // The image is queued by reference. Its bytes are fetched when the turn is submitted, so the queue holds no
              // picture and a restart costs one download rather than a lost attachment.
              add.run(updateId, key(session, updateId), session, userId, chatId, agent, text, null, messageId, 0, null,
                imageFileId, imageMime, imageSize ?? null, null, null, replyToMessageId);
            } else if (validDocumentFileId(documentFileId) && envelope.userId === envelope.chatId &&
                typeof text === 'string' && text.length <= 4000 && text.toWellFormed() === text &&
                Number.isSafeInteger(messageId) && messageId > 0 &&
                (documentSize === undefined || (Number.isSafeInteger(documentSize) && documentSize > 0))) {
              // A document is queued the same way: a file id survives a restart, and the caption is stored as the sender
              // wrote it. The path the turn names does not exist yet, so it is not invented here.
              add.run(updateId, key(session, updateId), session, userId, chatId, agent, text, null, messageId, 0, null,
                null, null, null, documentFileId, documentSize ?? null, replyToMessageId);
            } else if (typeof text === 'string' && text.length > 0 && text.length <= 4000) {
              add.run(updateId, key(session, updateId), session, userId, chatId, agent, text, null, null, 0, null, null, null, null, null, null, replyToMessageId);
            }
          }
        }
        db.prepare('UPDATE telegram_state SET cursor=? WHERE id=1').run(next);
      });
    },
    ingestDiscord(envelope, routes, bot) {
      const { transport, eventId, userId, chatId, text, replyToMessageId } = envelope;
      if (transport !== 'discord' || ![eventId, userId, chatId, bot].every(value => typeof value === 'string' && SNOWFLAKE.test(value)) ||
          typeof text !== 'string' || !text.trim() || text.length > 4000) return false;
      const agent = routes.get(routeKey(envelope));
      if (!agent) return false;
      const session = key(transport, bot, userId, chatId, agent);
      const replyTo = typeof replyToMessageId === 'string' && SNOWFLAKE.test(replyToMessageId) ? replyToMessageId : null;
      return db.prepare(`INSERT INTO discord_jobs
        (event_id,bot,turn_id,session_id,user_id,chat_id,agent,input,reply_to_message_id,state,created_at) VALUES (?,?,?,?,?,?,?,?,?,'submit',${queuedAt})
        ON CONFLICT(bot,event_id) DO NOTHING`).run(eventId, bot, key(session, eventId), session, userId, chatId, agent, text, replyTo).changes === 1;
    },
    due(now) {
      return db.prepare(`SELECT j.* FROM telegram_jobs j WHERE j.state IN ${active} AND j.next_at<=?
        AND NOT EXISTS(SELECT 1 FROM telegram_jobs p WHERE p.session_id=j.session_id AND p.update_id<j.update_id AND p.state IN ${active})
        ORDER BY j.update_id LIMIT 10`).all(now);
    },
    discordReady(now, bot) { return discordReady.all(now, bot); },
    transcribed(job, text) {
      if (!validTranscript(text)) throw new TypeError('Invalid stored transcript');
      // Persist the exact worker input before submission so a retry uses the same payload.
      const transcript = text.slice(0, 4000 - VOICE_TURN_SOURCE.length).replace(/[\uD800-\uDBFF]$/u, '');
      db.prepare(`UPDATE telegram_jobs SET input=?, voice_file_id=NULL, next_at=0, attempts=0 WHERE update_id=? AND voice_file_id IS NOT NULL`)
        .run(VOICE_TURN_SOURCE + transcript, job.update_id);
    },
    voiceFallback(job, text) {
      db.prepare(`UPDATE telegram_jobs SET state='send', voice_file_id=NULL, voice_reply=0, output=?, next_at=0, attempts=0 WHERE update_id=?`)
        .run(text, job.update_id);
    },
    advance(transport, job, state, outputOrOptions = null, next = 0, attempts = 0, extra = undefined) {
      const [table, column, id] = transport === 'telegram'
        ? ['telegram_jobs', 'update_id', job.update_id] : ['discord_jobs', 'seq', job.seq];
      const hasOptions = outputOrOptions !== null && typeof outputOrOptions === 'object' && !Array.isArray(outputOrOptions);
      const output = hasOptions ? null : outputOrOptions;
      const options = hasOptions ? outputOrOptions : (extra ?? {});
      const terminal = ['sent', 'dead'].includes(state);
      const outboundMessageId = state === 'sent' && options?.outboundMessageId != null
        ? String(options.outboundMessageId) : undefined;
      // A finished job keeps its file ids for nothing: the attachment is spent, and the column is the only place a stale
      // reference to somebody's picture could outlive the turn. The continuity pin goes with them: a delivered answer owns
      // nothing, and once the job is terminal the continuity store is the only authority left on the reference.
      const cleanup = terminal
        ? ", input=''" + (transport === 'telegram' ? ', voice_file_id=NULL, reply_message_id=NULL, voice_reply=0, image_file_id=NULL, image_mime=NULL, image_size=NULL, document_file_id=NULL, document_size=NULL' : '') + ', continuity_reference=NULL, continuity_prompt=NULL, continuity_pin=0'
        : '';
      if (outboundMessageId !== undefined) {
        db.prepare(`UPDATE ${table} SET state=?, output=?, next_at=?, attempts=?, outbound_message_id=?${cleanup} WHERE ${column}=?`)
          .run(state, terminal ? null : output, next, attempts, outboundMessageId, id);
      } else {
        db.prepare(`UPDATE ${table} SET state=?, output=?, next_at=?, attempts=?${cleanup} WHERE ${column}=?`)
          .run(state, terminal ? null : output, next, attempts, id);
      }
    },
    // Pin the resolution this submit is given, once. `create` is only asked on the first attempt; every later attempt - a
    // retry after a lost acknowledgement, or a duplicate delivery - reads back what the first attempt pinned, including a
    // pin that resolved nothing. The claim is a single conditional UPDATE, so two writers cannot both win it.
    claimContinuity(transport, job, create) {
      const [table, column, id] = transport === 'telegram'
        ? ['telegram_jobs', 'update_id', job.update_id] : ['discord_jobs', 'seq', job.seq];
      const read = db.prepare(`SELECT continuity_pin AS pinned, continuity_prompt AS prompt, continuity_reference AS reference
        FROM ${table} WHERE ${column}=?`);
      const current = read.get(id);
      if (current?.pinned === 1) return { prompt: current.prompt ?? '', reference: current.reference ?? null };
      const claimed = create();
      const changes = db.prepare(`UPDATE ${table} SET continuity_pin=1, continuity_prompt=?, continuity_reference=?
        WHERE ${column}=? AND continuity_pin=0`).run(claimed.prompt ?? '', claimed.reference ?? null, id).changes;
      if (changes === 1) return { prompt: claimed.prompt ?? '', reference: claimed.reference ?? null };
      const settled = read.get(id);
      return { prompt: settled?.prompt ?? '', reference: settled?.reference ?? null };
    },
    webSession,
    // The note log's revision, for the relay's stream: a read, so a frame is never made dirty by being observed.
    revisions,
    inbox(from, to, text, idempotencyKey) {
      const id = key('inbox', from, idempotencyKey);
      const createdAt = new Date().toISOString();
      return publisher.transaction(() => {
        const existing = db.prepare('SELECT recipient,body FROM relay_inbox WHERE id=?').get(id);
        if (existing) {
          // A replay of the same note is not a change: it writes nothing and announces nothing. A different note under a
          // used key is still the 409 it always was.
          if (existing.recipient !== to || existing.body !== text) throw Object.assign(new Error('Duplicate inbox key'), { statusCode: 409 });
          return { id };
        }
        db.prepare('INSERT INTO relay_inbox VALUES (?,?,?,?,?)').run(id, from, to, text, createdAt);
        publisher.bump(to, NOTES_TOPIC);
        return { id };
      });
    },
    messages(agent) {
      return db.prepare(`SELECT id, sender AS "from", body AS text, created_at AS createdAt
        FROM relay_inbox WHERE recipient=? ORDER BY created_at DESC, rowid DESC LIMIT 50`).all(agent);
    },
    // The routing rows behind the Conversations browser, newest first per source. A notification is an outbound job with no
    // conversation turn behind it (`notify_digest` is set, there is no author and nothing was admitted), so it is not part
    // of this projection. The rows are bounded per source; the caller reports the bound instead of pretending the list is
    // complete. Nothing here is a message body: what was said is only ever read from the worker's turn store.
    conversationRows(agent, limit) {
      const columns = 'turn_id AS turnId, user_id AS userId, chat_id AS chatId, created_at AS at, state';
      return {
        telegram: db.prepare(`SELECT 'telegram' AS transport, ${columns}, (room_mentioned IS NOT NULL) AS room
          FROM telegram_jobs WHERE agent=? AND notify_digest IS NULL
          ORDER BY created_at DESC, update_id DESC LIMIT ?`).all(agent, limit),
        discord: db.prepare(`SELECT 'discord' AS transport, ${columns}, 0 AS room
          FROM discord_jobs WHERE agent=? AND notify_digest IS NULL
          ORDER BY created_at DESC, seq DESC LIMIT ?`).all(agent, limit),
        notes: db.prepare(`SELECT sender AS "from", recipient AS "to", body AS text, created_at AS at
          FROM relay_inbox WHERE sender=? OR recipient=? ORDER BY created_at DESC, rowid DESC LIMIT ?`)
          .all(agent, agent, limit),
      };
    },
    // The rows of one transport conversation, newest first. The peer and the thread are matched exactly as they were
    // recorded; a room is every message that woke this agent in that room, whoever in it spoke.
    conversationThread(agent, { transport, kind, userId, chatId } = {}, limit) {
      const columns = 'turn_id AS turnId, user_id AS userId, chat_id AS chatId, created_at AS at, state';
      if (transport === 'telegram' && kind === 'telegram-room') {
        return db.prepare(`SELECT 'telegram' AS transport, ${columns}, 1 AS room FROM telegram_jobs
          WHERE agent=? AND notify_digest IS NULL AND room_mentioned IS NOT NULL AND chat_id=?
          ORDER BY created_at DESC, update_id DESC LIMIT ?`).all(agent, chatId, limit);
      }
      if (transport === 'telegram' && kind === 'telegram-direct') {
        return db.prepare(`SELECT 'telegram' AS transport, ${columns}, 0 AS room FROM telegram_jobs
          WHERE agent=? AND notify_digest IS NULL AND room_mentioned IS NULL AND user_id=? AND chat_id=?
          ORDER BY created_at DESC, update_id DESC LIMIT ?`).all(agent, userId, chatId, limit);
      }
      if (transport === 'discord' && kind === 'discord-direct') {
        return db.prepare(`SELECT 'discord' AS transport, ${columns}, 0 AS room FROM discord_jobs
          WHERE agent=? AND notify_digest IS NULL AND user_id=? AND chat_id=?
          ORDER BY created_at DESC, seq DESC LIMIT ?`).all(agent, userId, chatId, limit);
      }
      return [];
    },
    // The peer notes this agent exchanged with one other agent, newest first, in both directions. `relay_inbox` is the
    // relay's stored note log, so these are notes and not a delivered transcript.
    peerThread(agent, peer, limit) {
      return db.prepare(`SELECT sender AS "from", recipient AS "to", body AS text, created_at AS at
        FROM relay_inbox WHERE (sender=? AND recipient=?) OR (sender=? AND recipient=?)
        ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(agent, peer, peer, agent, limit);
    },
    // An agent-initiated notification, enqueued into the transport queue the messaging loop already drains. Nothing is
    // invented here: a notification is an outbound job (`state='send'` with its text as `output`) in the table that
    // transport already uses, marked by `notify_digest` so the enqueue is idempotent by key across transports.
    enqueueNotification({ agent, transport, key: notifyKey, digest, text, sessionId, userId, chatId, bot, room = false, correlation = null }) {
      return withImmediateTransaction(db, () => {
        const turnId = key('notify', agent, notifyKey);
        const previous = notifyLookup.get(turnId, turnId);
        if (previous) {
          if (previous.digest !== digest) throw notifyConflict();
          return { duplicate: true };
        }
        const serializedCorrelation = !room && correlation ? JSON.stringify(correlation) : null;
        if (transport === 'telegram') {
          // Telegram update IDs are positive and durable, so a notification takes the next negative one: it can never be
          // mistaken for an inbound update or collide with one. A room notification is not a room *job* - there is no
          // message it woke on and none it replies to - so `room_mentioned` and `reply_message_id` stay NULL and the
          // room is named by `chat_id` alone.
          addNotifyTelegram.run(nextNotifyUpdateId.get().id, turnId, sessionId, room ? chatId : userId, chatId, agent,
            text, digest, serializedCorrelation);
        } else {
          // Discord carries a per-message idempotency nonce and requires it to be a snowflake, so one is derived from
          // the key. It is stable across retries of the same key, which is the only property the nonce needs.
          const eventId = `1${BigInt(`0x${key('notify-event', turnId).slice(0, 15)}`).toString().padStart(18, '0').slice(0, 18)}`;
          addNotifyDiscord.run(eventId, bot, turnId, sessionId, userId, chatId, agent, text, digest, serializedCorrelation);
        }
        return { duplicate: false };
      });
    },
  };
}
