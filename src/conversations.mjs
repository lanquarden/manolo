// The Conversations browser: a read-only projection of every retained conversation that involves one agent, for that
// agent's signed-in owner.
//
// The scope is the agent and nothing else. The relay establishes it from the owner's authenticated session (`owner.agent`)
// and every read below is keyed by it, so no request can name an agent, an owner or a principal. The one deliberate grant
// this projection makes is that an agent's owner may read all of that agent's conversations, whatever transport or peer
// they came from - not only the messages one IM sender wrote. There is no per-sender allowlist to keep in step with the
// relay's routing config: what the config admits is what the agent took part in, and the owner of the agent may see it.
//
// Two sources, joined on the server and only where the join is provable:
//
// * A transport conversation. The relay's job table keeps the routing fields (transport, peer, thread, room, the turn key)
//   and the time it queued the message, but its body was scrubbed when the job became terminal. The body exists in one
//   place only: the worker's turn store, under the transport principal (`telegram:<userId>`, `discord:<userId>`) and the
//   turn key the relay admitted it under. So a row is shown with text only when a turn with that exact ID is answered for
//   that exact principal; a row with no such turn is marked as not retained rather than reconstructed or guessed.
// * Peer notes between agents (`relay_inbox`), grouped by peer. These are notes the relay stored, in both directions; they
//   are labelled as notes, never as a delivered conversation, and they are a source in this one list rather than a second
//   navigator.
//
// The Web Chat thread is not here: `/api/turns` is the Chat projection and Chat stays its only view. Delegated work
// sessions are not here either: that backend and the Chat transcript links to it are untouched, and no section promotes
// them into this list.
import { createHash } from 'node:crypto';
import { transportPrincipal } from './principal.mjs';
import { VOICE_TURN_SOURCE } from './speech.mjs';
import { splitDocumentReference } from './telegram-document.mjs';

// A conversation ID is a digest of its provenance, never a sequence number and never something the client composes. The
// detail route resolves an ID against the groups the authenticated agent's own rows produce, so an ID for a peer this
// agent never talked to - or for another agent's thread - resolves to nothing at all.
export const CONVERSATION_ID = /^[0-9a-f]{32}$/;
export const CONVERSATION_LIMITS = Object.freeze({ default: 20, max: 50 });
// `<when>.<id>`: the last conversation of the page, so the next page continues strictly after it. Everything below is
// bounded, including this: a cursor is a position, not a query.
const CURSOR = /^([0-9]{1,16})\.([0-9a-f]{32})$/;
const NAME = /^[A-Za-z0-9_-]{1,128}$/;
// How many routing rows are read per source to build one list. The list reports the bound (`truncated`) instead of
// claiming to be the whole history, and the same scan resolves a detail ID, so nothing is reachable that the list could
// not have shown.
const SCAN_ROWS = 500;
// One conversation's transcript. The detail read asks for one row past the bound so it can say it is truncated.
const DETAIL_TURNS = 40;
const DETAIL_NOTES = 40;
// The display bounds. A transport message was admitted with at most 4000 characters; a model reply may be longer, and is
// bounded here rather than streamed whole into the panel.
const MESSAGE_TEXT = 4000;
const REPLY_TEXT = 8000;
// One worker read carries at most this many turn IDs, and a transcript asks for at most `DETAIL_TURNS` of them. The test
// suite asserts that no read ever carries more than the worker route accepts or more than one transcript can produce.
const TURN_BATCH = 40;

const SOURCES = Object.freeze({
  'telegram-direct': 'Telegram DM',
  'discord-direct': 'Discord DM',
  'telegram-room': 'Telegram shared room',
  a2a: 'Agent notes',
});
const TURN_STATUSES = new Set(['pending', 'done', 'failed']);

const bad = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const bounded = (value, max) => {
  const text = String(value ?? '').toWellFormed();
  return text.length > max ? { text: text.slice(0, max).toWellFormed(), truncated: true } : { text, truncated: false };
};
const conversationId = (kind, parts) =>
  createHash('sha256').update(JSON.stringify(['conversation', kind, ...parts])).digest('hex').slice(0, 32);
const timeOf = item => {
  if (typeof item.lastAt !== 'string') return 0;
  const parsed = Date.parse(item.lastAt);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
};
const byRecency = (left, right) =>
  timeOf(right) - timeOf(left) || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
// The later of two stored times, where an unknown time is never later than a known one.
const laterOf = (left, right) => {
  const known = timeOf({ lastAt: right });
  return known === 0 ? left : known >= timeOf({ lastAt: left }) ? right : left;
};

/**
 * What the sender actually said, as far as it can be told exactly. A turn the relay admitted for a voice note or a
 * document carries an annotation line the relay itself wrote; those two are recognised by their exact text and reported
 * as an attachment, and are never guessed at or pattern-matched beyond what this deployment writes.
 */
export function senderText(value) {
  let text = typeof value === 'string' ? value : '';
  let attachment;
  if (text.startsWith(VOICE_TURN_SOURCE)) {
    text = text.slice(VOICE_TURN_SOURCE.length);
    attachment = 'voice';
  }
  const caption = splitDocumentReference(text);
  if (caption !== undefined) {
    text = caption;
    attachment = 'document';
  }
  return { text, ...(attachment && { attachment }) };
}

function labelOf(group) {
  if (group.kind === 'telegram-room') return `Room ${group.chatId}`;
  if (group.kind === 'a2a') return group.peer;
  return `User ${group.userId}`;
}

function summaryOf(group) {
  const lastAt = typeof group.lastAt === 'string' && group.lastAt !== '' ? group.lastAt : null;
  return { id: group.id, kind: group.kind, source: SOURCES[group.kind], label: labelOf(group), lastAt, legacy: lastAt === null };
}

// The transport a row belongs to, or nothing when the relay's own row does not name a usable principal. A row that fails
// this is still listed (it is a fact about the conversation) but its text can never be shown.
function principalOf(row) {
  try {
    return transportPrincipal(row.transport, row.userId);
  } catch {
    return undefined;
  }
}

function validRow(row) {
  return row && typeof row.turnId === 'string' && NAME.test(row.turnId) &&
    typeof row.userId === 'string' && NAME.test(row.userId) &&
    typeof row.chatId === 'string' && NAME.test(row.chatId);
}

// Group the routing rows by the conversation they belong to. Rows arrive newest-first per source, so the first row seen
// for a group is that group's most recent activity - the relay's own queue time, which is the only clock it keeps.
export function groupRows(agent, scan) {
  const groups = new Map();
  for (const row of [...(scan.telegram ?? []), ...(scan.discord ?? [])]) {
    if (!validRow(row)) continue;
    const kind = row.transport === 'telegram'
      ? (Number(row.room) === 1 ? 'telegram-room' : 'telegram-direct')
      : 'discord-direct';
    const parts = kind === 'telegram-room' ? [row.chatId] : [row.userId, row.chatId];
    const id = conversationId(kind, parts);
    const existing = groups.get(id);
    if (existing) {
      existing.lastAt = laterOf(existing.lastAt, row.at);
      continue;
    }
    groups.set(id, {
      id, kind, parts, transport: row.transport, chatId: row.chatId,
      ...(kind === 'telegram-room' ? {} : { userId: row.userId }),
      lastAt: typeof row.at === 'string' ? row.at : null,
    });
  }
  // Peer notes are grouped by the other agent, in both directions: an agent that sent a note to a peer it never heard
  // from still has that conversation, and its only retained history is the note it sent.
  for (const note of scan.notes ?? []) {
    if (typeof note?.from !== 'string' || !NAME.test(note.from)) continue;
    if (typeof note.to !== 'string' || !NAME.test(note.to)) continue;
    const peer = note.from === agent ? note.to : note.from;
    if (peer === agent) continue;
    const id = conversationId('a2a', [peer]);
    const existing = groups.get(id);
    if (existing) {
      existing.lastAt = laterOf(existing.lastAt, note.at);
      continue;
    }
    groups.set(id, { id, kind: 'a2a', parts: [peer], peer, lastAt: typeof note.at === 'string' ? note.at : null });
  }
  return groups;
}

function readLimit(value) {
  if (value === undefined || value === null || value === '') return CONVERSATION_LIMITS.default;
  if (typeof value !== 'string' || !/^[0-9]{1,3}$/.test(value)) throw bad(400, 'Invalid conversation limit');
  const limit = Number(value);
  if (limit < 1 || limit > CONVERSATION_LIMITS.max) throw bad(400, 'Invalid conversation limit');
  return limit;
}

function readCursor(value) {
  if (value === undefined || value === null || value === '') return undefined;
  const match = typeof value === 'string' ? CURSOR.exec(value) : null;
  if (!match) throw bad(400, 'Invalid conversation cursor');
  return { at: Number(match[1]), id: match[2] };
}

/**
 * `store` is the relay's own state (`conversationRows`, `conversationThread`, `peerThread`), and `readTurns` is the one
 * async read of the worker's turn store: `(agent, principal, ids) -> Map<id, {text, status, reply?}>`. Everything the
 * browser serves is derived from those two, and the worker read is scoped by the principal the relay's own routing row
 * names - the browser never supplies one.
 */
export function createConversationBrowser({ store, readTurns }) {
  function scan(agent) {
    const rows = store.conversationRows(agent, SCAN_ROWS);
    return {
      rows,
      groups: groupRows(agent, rows),
      truncated: (rows.telegram?.length ?? 0) >= SCAN_ROWS || (rows.discord?.length ?? 0) >= SCAN_ROWS ||
        (rows.notes?.length ?? 0) >= SCAN_ROWS,
    };
  }

  // One batch per principal, because that is the scope a worker read has. The batches are bounded and independent.
  async function entriesOf(agent, rows) {
    const byPrincipal = new Map();
    for (const row of rows) {
      const principal = principalOf(row);
      if (principal === undefined) continue;
      const ids = byPrincipal.get(principal) ?? [];
      ids.push(row.turnId);
      byPrincipal.set(principal, ids);
    }
    const answer = new Map();
    await Promise.all([...byPrincipal].map(async ([principal, ids]) => {
      const entries = new Map();
      for (let start = 0; start < ids.length; start += TURN_BATCH) {
        const batch = [...new Set(ids.slice(start, start + TURN_BATCH))];
        for (const [id, entry] of await readTurns(agent, principal, batch)) entries.set(id, entry);
      }
      answer.set(principal, entries);
    }));
    return answer;
  }

  function messagesOf(group, rows, entries) {
    const messages = [];
    let unavailable = 0;
    for (const row of rows) {
      const at = typeof row.at === 'string' && row.at !== '' ? row.at : null;
      const principal = validRow(row) ? principalOf(row) : undefined;
      const entry = principal === undefined ? undefined : entries.get(principal)?.get(row.turnId);
      // A shared room names who spoke; a DM has one peer, which is the conversation's own label.
      const sender = group.kind === 'telegram-room' ? { sender: row.userId } : {};
      if (!entry || typeof entry.text !== 'string') {
        unavailable += 1;
        messages.push({ direction: 'received', at, text: '', unavailable: true, ...sender });
        continue;
      }
      const shown = senderText(entry.text);
      const text = bounded(shown.text, MESSAGE_TEXT);
      messages.push({
        direction: 'received', at, text: text.text, ...sender,
        ...(text.truncated && { truncated: true }),
        ...(shown.attachment && { attachment: shown.attachment }),
        ...(entry.status !== 'done' && TURN_STATUSES.has(entry.status) && { status: entry.status }),
      });
      // The reply is what the worker recorded for that turn. Its own time is not retained by the relay, so the row
      // carries none rather than borrowing the message's.
      if (typeof entry.reply === 'string' && entry.reply.trim() !== '') {
        const reply = bounded(entry.reply, REPLY_TEXT);
        messages.push({ direction: 'sent', text: reply.text, ...(reply.truncated && { truncated: true }) });
      }
    }
    return { messages, unavailable };
  }

  return {
    // Newest first, bounded, and paged by a cursor over `(when, id)` so a second page continues strictly after the first.
    async list(agent, { cursor, limit } = {}) {
      const pageSize = readLimit(limit);
      const after = readCursor(cursor);
      const { groups, truncated } = scan(agent);
      const sorted = [...groups.values()].map(summaryOf).sort(byRecency);
      const remaining = after === undefined ? sorted
        : sorted.filter(item => {
          const at = timeOf(item);
          return at < after.at || (at === after.at && item.id > after.id);
        });
      const conversations = remaining.slice(0, pageSize);
      const last = conversations.at(-1);
      const nextCursor = remaining.length > conversations.length && last ? `${timeOf(last)}.${last.id}` : undefined;
      return { conversations, ...(nextCursor && { nextCursor }), truncated };
    },

    // One conversation, resolved against this agent's own rows. Nothing else can address it: there is no parameter for an
    // agent, an owner or a principal anywhere in this call, and an ID that is not one of the agent's conversations is
    // simply not found.
    async detail(agent, id) {
      if (typeof id !== 'string' || !CONVERSATION_ID.test(id)) return undefined;
      const { groups } = scan(agent);
      const group = groups.get(id);
      if (!group) return undefined;
      const summary = summaryOf(group);
      if (group.kind === 'a2a') {
        const rows = store.peerThread(agent, group.peer, DETAIL_NOTES + 1);
        const truncated = rows.length > DETAIL_NOTES;
        const messages = rows.slice(0, DETAIL_NOTES).reverse().map(note => {
          const text = bounded(note.text, MESSAGE_TEXT);
          const at = typeof note.at === 'string' && note.at !== '' ? note.at : null;
          return {
            direction: note.from === agent ? 'sent' : 'received', at, text: text.text,
            ...(text.truncated && { truncated: true }),
          };
        });
        return { conversation: { ...summary, messages, truncated, unavailable: 0 } };
      }
      const rows = store.conversationThread(agent, group, DETAIL_TURNS + 1);
      const truncated = rows.length > DETAIL_TURNS;
      // Oldest first on screen: the rows are read newest-first, bounded, and reversed for the transcript.
      const selected = rows.slice(0, DETAIL_TURNS).reverse();
      const entries = await entriesOf(agent, selected);
      const { messages, unavailable } = messagesOf(group, selected, entries);
      return { conversation: { ...summary, messages, truncated, unavailable } };
    },
  };
}
