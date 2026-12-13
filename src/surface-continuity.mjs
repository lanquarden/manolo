import { DatabaseSync } from 'node:sqlite';
import { isBrowserOwner } from './principal.mjs';
import { withImmediateTransaction } from './sqlite.mjs';
import { MAX_TASK_TITLE } from './view-limits.mjs';

export const CONTINUITY_SURFACES = Object.freeze(['web', 'telegram', 'discord', 'whatsapp']);
export const CONTINUITY_WORK_KINDS = Object.freeze(['task', 'inbox', 'conversation']);
export const CONTINUITY_AUDIENCES = Object.freeze(['dm', 'room']);

export const MAX_CONTINUITY_AGE_MS = 24 * 60 * 60_000;
export const MAX_CONTINUITY_RECENT_WINDOW_MS = 30 * 60_000;
export const MAX_CONTINUITY_RECORDS = 500;
export const MAX_CONTINUITY_SUMMARY_CHARS = 240;
export const MAX_CONTINUITY_CONTEXT_CHARS = 600;
export const MAX_CONTINUITY_REFERENCE_CHARS = 160;

// The one reply a turn's person gets when the context that turn was pinned to can no longer be verified. It names no work,
// no title and no reason: a revocation, a relink, a deletion, an expiry and a replaced row all read the same to the user,
// because telling them which one happened is itself a disclosure about work they may no longer see.
export const CONTINUITY_CONTEXT_LOST_TEXT = 'I could not use the earlier context for this message, so I did not act on it. Please send your request again with the details you want me to use.';

const IDENTIFIER = /^[A-Za-z0-9_-]{1,128}$/;
const WORK_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const TRANSPORT_CONTINUITY_PRINCIPAL = /^(?:telegram|discord|whatsapp):[A-Za-z0-9_-]{1,128}$/;
export const UNSAFE_CONTINUITY_CONTROLS = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
const CONTROL_CHARS_GLOBAL = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;
const COLLAPSE_SPACE = /\s+/g;
// Invisible joiners and directional marks survive no surface's renderer, and they are how a plain string starts looking
// like formatted text. A visible reference is plain text on the user's surface, so they are stripped before anything else.
const INVISIBLE_MARKS = /[\u200b-\u200d\u2060-\u2064\ufeff]/gu;
// Every character that starts formatting, a mention or a link on Telegram (Markdown/HTML), Discord (Markdown) or WhatsApp.
// A title is agent-supplied correlation text, so it is not trusted to be plain: it is reduced to plain before it is shown.
const MARKUP_AND_MENTION = /[<>&*_~`|@#"()[\]{}\\]+/gu;
const LINK_TEXT = /\bhttps?:\/\/\S+/giu;
const MAX_CANDIDATES = 5;

const SECRET_PATTERNS = [
  /Bearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /\b[1-9][0-9]{4,15}:[A-Za-z0-9_-]{20,}\b/g,
  /\b[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{20,}\b/g,
  /\b(?:sk|pk|ghp|gho|xoxb|xoxp|manolo)[_-][A-Za-z0-9_-]{10,}\b/gi,
  /https?:\/\/[^/\s:@]+:[^/\s@]+@/gi,
];

const FOLLOW_UP_PHRASE = /\b(?:(?:fix|retry|re-?run|check|explain|describe|summarize|summarise|continue|resume|approve|decline|confirm|cancel|abort|ship|deploy|investigate|debug|update|status\s+of|progress\s+on|details?\s+(?:on|of|about)|follow[- ]?up(?:\s+on)?|what\s+about|how\s+about|about)\s+(?:that|this|it|those|these|them|the\s+(?:task|inbox|report|issue|error|failure|build|pr|deploy|one))|(?:that|this|the)\s+(?:task|inbox|report|conversation)|go\s+ahead|sounds\s+good|looks\s+good|do\s+it|ship\s+it|same\s+one|the\s+previous\s+one|that\s+one|this\s+one|any\s+update\??|what\s+happened\??|why\s+did\s+(?:it|that|this)\s+fail)\b|^\s*(?:status|update|progress|details)\??\s*$/i;
const TITLE_STOPWORDS = new Set(['about', 'after', 'before', 'could', 'from', 'have', 'into', 'just', 'more', 'need', 'only', 'other', 'over', 'some', 'such', 'than', 'that', 'their', 'them', 'then', 'there', 'these', 'they', 'this', 'those', 'very', 'want', 'were', 'what', 'when', 'where', 'which', 'while', 'will', 'with', 'work', 'would', 'your']);

function clipSafe(text, limit) {
  if (typeof text !== 'string') return '';
  const wellFormed = text.toWellFormed();
  if (wellFormed.length <= limit) return wellFormed;
  return wellFormed.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, '');
}

export function redactContinuityText(value) {
  let text = String(value ?? '').toWellFormed();
  for (const pattern of SECRET_PATTERNS) {
    text = text.replace(pattern, '[redacted]');
  }
  return text;
}

export function normalizeContinuityPlain(value, maxChars, { redact = false } = {}) {
  if (typeof value !== 'string') return '';
  const raw = redact ? redactContinuityText(value) : value;
  const cleaned = raw.toWellFormed().replace(CONTROL_CHARS_GLOBAL, ' ').replace(COLLAPSE_SPACE, ' ').trim();
  return clipSafe(cleaned, maxChars).trim();
}

function assertSurface(surface) {
  if (!CONTINUITY_SURFACES.includes(surface)) {
    throw new TypeError(`Unsupported continuity surface: ${String(surface)}`);
  }
  return surface;
}

function assertIdentifier(value, label) {
  if (typeof value !== 'string' || !IDENTIFIER.test(value)) {
    throw new TypeError(`Invalid ${label}`);
  }
  return value;
}

function assertSafeTextId(value, label) {
  const text = typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? String(value)
    : value;
  if (typeof text !== 'string' || text.length === 0 || text.length > 128 || UNSAFE_CONTINUITY_CONTROLS.test(text) || !text.trim()) {
    throw new TypeError(`Invalid ${label}`);
  }
  return text.toWellFormed();
}

export function isContinuityPrincipal(principal, surface) {
  if (typeof principal !== 'string') return false;
  if (surface === undefined) {
    return isBrowserOwner(principal) || TRANSPORT_CONTINUITY_PRINCIPAL.test(principal);
  }
  assertSurface(surface);
  if (surface === 'web') return isBrowserOwner(principal);
  return new RegExp(`^${surface}:[A-Za-z0-9_-]{1,128}$`).test(principal);
}

function assertPrincipal(principal, surface, label = 'principal') {
  if (!isContinuityPrincipal(principal, surface)) {
    throw new TypeError(`Invalid ${label}`);
  }
  return principal;
}

function parseTimestampMs(value, fallbackMs) {
  if (value === undefined) return fallbackMs;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) throw new TypeError('Invalid timestamp');
    return Math.trunc(value);
  }
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (!Number.isFinite(parsed) || parsed < 0) throw new TypeError('Invalid timestamp');
    return Math.trunc(parsed);
  }
  throw new TypeError('Invalid timestamp');
}

function inferSurfaceFromPrincipal(principal) {
  if (typeof principal !== 'string') return undefined;
  if (isBrowserOwner(principal)) return 'web';
  const colon = principal.indexOf(':');
  if (colon <= 0) return undefined;
  const prefix = principal.slice(0, colon);
  return CONTINUITY_SURFACES.includes(prefix) ? prefix : undefined;
}

function looksLikeFollowUp(text, references) {
  if (text === undefined) return true;
  if (typeof text !== 'string') return false;
  const normalized = text.trim();
  if (!normalized) return false;
  if (FOLLOW_UP_PHRASE.test(normalized)) return true;
  const tokens = new Set((normalized.toLowerCase().match(/[a-z0-9_-]{2,}/g) ?? []));
  for (const ref of references) {
    const workIdPattern = new RegExp(`(?<![A-Za-z0-9_.:-])${RegExp.escape(ref.work_id)}(?![A-Za-z0-9_.:-])`, 'i');
    if (workIdPattern.test(normalized)) return true;
    const words = ref.title.toLowerCase().split(/[^a-z0-9_-]+/).filter(word => word.length >= 4 && !TITLE_STOPWORDS.has(word));
    if (words.some(word => tokens.has(word))) return true;
  }
  return false;
}

/**
 * Format a compact, bounded, context-only continuity banner for a resolved or ambiguous
 * cross-surface reference. Never includes full transcripts and never implies consent.
 */
export function formatContinuityContext(resolution) {
  if (!resolution || resolution.status === 'none') return '';
  if (resolution.status === 'resolved' && resolution.reference) {
    const ref = resolution.reference;
    const summaryPart = ref.summary ? ` — ${ref.summary}` : '';
    const line = `[Continuity reference (${ref.sourceSurface} ${ref.workKind} "${ref.title}", id: ${ref.workId}; matched by ${resolution.matchedBy}; context-only; not approval)${summaryPart}]`;
    if (line.length <= MAX_CONTINUITY_CONTEXT_CHARS) return line;
    const base = `[Continuity reference (${ref.sourceSurface} ${ref.workKind} "${ref.title}", id: ${ref.workId}; matched by ${resolution.matchedBy}; context-only; not approval)]`;
    if (base.length <= MAX_CONTINUITY_CONTEXT_CHARS && ref.summary) {
      const room = MAX_CONTINUITY_CONTEXT_CHARS - base.length - 3;
      if (room > 16) {
        const clippedSummary = clipSafe(ref.summary, room);
        return `[Continuity reference (${ref.sourceSurface} ${ref.workKind} "${ref.title}", id: ${ref.workId}; matched by ${resolution.matchedBy}; context-only; not approval) — ${clippedSummary}]`;
      }
      return base;
    }
    return clipSafe(line, MAX_CONTINUITY_CONTEXT_CHARS);
  }
  if (resolution.status === 'ambiguous') {
    // The candidate ids and their agent-supplied titles are private work this turn did not resolve, and this banner is
    // persisted on the job and replayed to the worker on every attempt. So it names none of them, and cannot go stale:
    // the clarification is the whole instruction, and it says the same thing before and after any correlation moves.
    const note = '[Continuity ambiguous (context-only; not approval): more than one recent reference may match, and none is named here. Ask the user which one they mean before acting.]';
    return clipSafe(note, MAX_CONTINUITY_CONTEXT_CHARS);
  }
  if (resolution.status === 'unavailable') {
    const detail = resolution.reason === 'deleted'
      ? 'the referenced item has been deleted and is no longer available'
      : resolution.reason === 'expired'
        ? 'the referenced context has expired'
        : 'cross-surface identity link is missing or revoked';
    return clipSafe(`[Continuity unavailable (${resolution.reason}): ${detail}; context-only; not approval]`, MAX_CONTINUITY_CONTEXT_CHARS);
  }
  return '';
}

/**
 * Reduce an agent-supplied title to characters that cannot format, mention or link anything on any surface. This is what
 * makes the visible reference plain text rather than a rendering of someone else's markup.
 */
function plainVisibleTitle(value) {
  if (typeof value !== 'string') return '';
  const stripped = value.toWellFormed()
    .replace(CONTROL_CHARS_GLOBAL, ' ')
    .replace(INVISIBLE_MARKS, '')
    .replace(LINK_TEXT, ' ')
    .replace(MARKUP_AND_MENTION, ' ');
  return stripped.replace(COLLAPSE_SPACE, ' ').trim();
}

/**
 * Format the short, deterministic, plain line the *user* sees when their message was resolved to earlier work. It names
 * the work and how it was matched, never the prompt banner, the summary, a transcript or an approval. It is a pure
 * function of the resolution, so re-delivering a queued reply renders the same line rather than a second one.
 */
export function formatContinuityReference(resolution) {
  if (!resolution || resolution.status !== 'resolved' || !resolution.reference) return '';
  const ref = resolution.reference;
  const kind = CONTINUITY_WORK_KINDS.includes(ref.workKind) ? ref.workKind : 'work';
  const source = CONTINUITY_SURFACES.includes(ref.sourceSurface) ? ref.sourceSurface : 'another surface';
  const how = resolution.matchedBy === 'recent' ? 'recent context' : 'your reply';
  const head = `Re: ${kind}`;
  // The disclaimer is the part of the line that must always survive: whatever does not fit around it is what gets dropped,
  // never the sentence that says this is context and not approval.
  const tail = ` (${source}; matched by ${how}; context only, not approval)`;
  const room = MAX_CONTINUITY_REFERENCE_CHARS - head.length - tail.length - 1;
  const id = typeof ref.workId === 'string' && WORK_ID.test(ref.workId) ? ref.workId : '';
  const title = plainVisibleTitle(ref.title);
  // An id is shown whole or not at all: a clipped id names a different work. The title takes what is left.
  let label = id && room > id.length ? id : '';
  const titleRoom = room - (label ? label.length + 1 : 0);
  if (title && titleRoom >= 10) label += `${label ? ' ' : ''}"${clipSafe(title, titleRoom - 2).trim()}"`;
  return `${head}${label ? ` ${label}` : ''}${tail}`;
}

/**
 * Open or initialize the durable SQLite cross-surface continuity store.
 */
export function openSurfaceContinuity(pathOrDb, {
  maxAgeMs = MAX_CONTINUITY_AGE_MS,
  recentWindowMs = MAX_CONTINUITY_RECENT_WINDOW_MS,
  maxRecords = MAX_CONTINUITY_RECORDS,
  now = () => Date.now(),
} = {}) {
  const db = typeof pathOrDb === 'string' ? new DatabaseSync(pathOrDb) : pathOrDb;
  if (!(db instanceof DatabaseSync)) throw new TypeError('Expected a SQLite path or DatabaseSync instance');

  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS identity_links (
      person_id TEXT NOT NULL,
      agent TEXT NOT NULL,
      principal TEXT NOT NULL,
      surface TEXT NOT NULL CHECK(surface IN ('web', 'telegram', 'discord', 'whatsapp')),
      verified_at TEXT NOT NULL,
      verified_by TEXT NOT NULL,
      revoked_at TEXT,
      generation INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (agent, principal)
    );
    CREATE INDEX IF NOT EXISTS identity_links_person ON identity_links(agent, person_id, revoked_at);
    CREATE TABLE IF NOT EXISTS outbound_correlations (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      surface TEXT NOT NULL CHECK(surface IN ('web', 'telegram', 'discord', 'whatsapp')),
      chat_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      agent TEXT NOT NULL,
      owner_principal TEXT NOT NULL,
      person_id TEXT,
      work_kind TEXT NOT NULL CHECK(work_kind IN ('task', 'inbox', 'conversation')),
      work_id TEXT NOT NULL,
      conversation_ref TEXT,
      title TEXT NOT NULL,
      summary TEXT,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      deleted_at INTEGER,
      audience TEXT NOT NULL CHECK(audience IN ('dm', 'room')),
      UNIQUE(surface, chat_id, message_id)
    );
    CREATE INDEX IF NOT EXISTS outbound_correlations_recent
      ON outbound_correlations(agent, audience, expires_at, created_at, seq);
    CREATE INDEX IF NOT EXISTS outbound_correlations_work ON outbound_correlations(work_id);
  `);
  // A store written before link generations existed is migrated in place: generation 0 is a link with no recorded
  // relink, and the next `linkIdentity` moves it to 1.
  const linkColumns = new Set(db.prepare('PRAGMA table_info(identity_links)').all().map(row => row.name));
  if (!linkColumns.has('generation')) db.exec('ALTER TABLE identity_links ADD COLUMN generation INTEGER NOT NULL DEFAULT 0');

  const upsertLinkStmt = db.prepare(`
    INSERT INTO identity_links (person_id, agent, principal, surface, verified_at, verified_by, revoked_at, generation)
    VALUES (?, ?, ?, ?, ?, ?, NULL, 1)
    ON CONFLICT(agent, principal) DO UPDATE SET
      person_id = excluded.person_id,
      surface = excluded.surface,
      verified_at = excluded.verified_at,
      verified_by = excluded.verified_by,
      revoked_at = NULL,
      generation = identity_links.generation + 1
  `);
  const activeLinkStmt = db.prepare(`
    SELECT person_id, surface, verified_at, verified_by, generation
    FROM identity_links
    WHERE agent = ? AND principal = ? AND revoked_at IS NULL
  `);
  const insertOutboundStmt = db.prepare(`
    INSERT INTO outbound_correlations (
      surface, chat_id, message_id, agent, owner_principal, person_id,
      work_kind, work_id, conversation_ref, title, summary,
      created_at, expires_at, deleted_at, audience
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
    ON CONFLICT(surface, chat_id, message_id) DO NOTHING
  `);
  const pruneCapacityStmt = db.prepare(`
    DELETE FROM outbound_correlations
    WHERE seq NOT IN (
      SELECT seq FROM outbound_correlations ORDER BY seq DESC LIMIT ?
    )
  `);
  const lookupReplyToStmt = db.prepare(`
    SELECT * FROM outbound_correlations
    WHERE surface = ? AND chat_id = ? AND message_id = ?
  `);
  const listAgentDmStmt = db.prepare(`
    SELECT * FROM outbound_correlations
    WHERE agent = ? AND audience = 'dm' AND deleted_at IS NULL
    ORDER BY created_at DESC, seq DESC
  `);

  function isAuthorizedPair(agent, inboundPrincipal, outboundOwnerPrincipal) {
    const ownerLink = activeLinkStmt.get(agent, outboundOwnerPrincipal);
    if (inboundPrincipal === outboundOwnerPrincipal) {
      // One principal addressing its own outbound work needs no link at all, and a link it does have is the same link.
      return { authorized: true, ownerLink, inboundLink: ownerLink, personId: ownerLink?.person_id ?? null };
    }
    const inboundLink = activeLinkStmt.get(agent, inboundPrincipal);
    if (!inboundLink || !ownerLink || inboundLink.person_id !== ownerLink.person_id) {
      return { authorized: false, ownerLink, inboundLink, personId: ownerLink?.person_id ?? null };
    }
    return { authorized: true, ownerLink, inboundLink, personId: ownerLink.person_id };
  }

  /**
   * The immutable identity a resolution rests on: which recorded correlation row, whose work, under which principals,
   * for which person, under which generation of each identity link. A later row for the same work id, a relink or a
   * revocation cannot satisfy it, because none of those reproduce this row under these links.
   */
  function correlationIdentity(row, principal, auth) {
    return {
      surface: row.surface,
      chatId: row.chat_id,
      messageId: row.message_id,
      ownerPrincipal: row.owner_principal,
      inboundPrincipal: principal,
      personId: auth.personId ?? null,
      inboundLinkGeneration: auth.inboundLink?.generation ?? null,
      ownerLinkGeneration: auth.ownerLink?.generation ?? null,
      workKind: row.work_kind,
      workId: row.work_id,
    };
  }

  function toReference(row, ownerLink) {
    const sourceSurface = ownerLink?.surface ?? inferSurfaceFromPrincipal(row.owner_principal) ?? row.surface;
    return {
      workKind: row.work_kind,
      workId: row.work_id,
      ...(row.conversation_ref !== null && { conversationRef: row.conversation_ref }),
      title: row.title,
      ...(row.summary !== null && { summary: row.summary }),
      sourceSurface,
    };
  }

  function linkIdentity({ personId, agent, principal, surface, verifiedAt, verifiedBy = 'explicit' }) {
    const validPerson = assertIdentifier(personId, 'personId');
    const validAgent = assertIdentifier(agent, 'agent');
    const validSurface = assertSurface(surface);
    const validPrincipal = assertPrincipal(principal, validSurface);
    const validVerifier = normalizeContinuityPlain(verifiedBy, 128);
    if (!validVerifier) throw new TypeError('Invalid verifiedBy');
    const verifiedAtIso = new Date(parseTimestampMs(verifiedAt, now())).toISOString();

    withImmediateTransaction(db, () => {
      upsertLinkStmt.run(validPerson, validAgent, validPrincipal, validSurface, verifiedAtIso, validVerifier);
    });
    return {
      personId: validPerson,
      agent: validAgent,
      principal: validPrincipal,
      surface: validSurface,
      verifiedAt: verifiedAtIso,
      verifiedBy: validVerifier,
      revokedAt: null,
      generation: activeLinkStmt.get(validAgent, validPrincipal)?.generation ?? null,
    };
  }

  function revokeIdentityLink({ personId, agent, principal, revokedAt }) {
    if (personId !== undefined) assertIdentifier(personId, 'personId');
    const validAgent = assertIdentifier(agent, 'agent');
    const validPrincipal = assertPrincipal(principal);
    const revokedAtIso = new Date(parseTimestampMs(revokedAt, now())).toISOString();

    const changes = withImmediateTransaction(db, () => {
      if (personId !== undefined) {
        return db.prepare(`
          UPDATE identity_links SET revoked_at = ?
          WHERE agent = ? AND principal = ? AND person_id = ? AND revoked_at IS NULL
        `).run(revokedAtIso, validAgent, validPrincipal, personId).changes;
      }
      return db.prepare(`
        UPDATE identity_links SET revoked_at = ?
        WHERE agent = ? AND principal = ? AND revoked_at IS NULL
      `).run(revokedAtIso, validAgent, validPrincipal).changes;
    });

    return {
      revoked: changes > 0,
      ...(personId !== undefined && { personId }),
      agent: validAgent,
      principal: validPrincipal,
      revokedAt: revokedAtIso,
    };
  }

  function recordOutbound(entry) {
    if (!entry || typeof entry !== 'object') throw new TypeError('Invalid outbound correlation entry');
    const surface = assertSurface(entry.surface);
    const chatId = assertSafeTextId(entry.chatId, 'chatId');
    const messageId = assertSafeTextId(entry.messageId, 'messageId');
    const agent = assertIdentifier(entry.agent, 'agent');
    const ownerPrincipal = assertPrincipal(entry.ownerPrincipal, undefined, 'ownerPrincipal');
    if (!CONTINUITY_WORK_KINDS.includes(entry.workKind)) throw new TypeError('Invalid workKind');
    if (typeof entry.workId !== 'string' || !WORK_ID.test(entry.workId)) throw new TypeError('Invalid workId');
    const conversationRef = entry.conversationRef === undefined || entry.conversationRef === null
      ? null
      : assertSafeTextId(entry.conversationRef, 'conversationRef');
    const title = normalizeContinuityPlain(entry.title, MAX_TASK_TITLE, { redact: true });
    if (!title) throw new TypeError('Invalid title');
    const summary = entry.summary === undefined || entry.summary === null
      ? null
      : (normalizeContinuityPlain(entry.summary, MAX_CONTINUITY_SUMMARY_CHARS, { redact: true }) || null);
    const audience = entry.audience ?? 'dm';
    if (!CONTINUITY_AUDIENCES.includes(audience)) throw new TypeError('Invalid audience');

    const createdAt = parseTimestampMs(entry.createdAt, now());
    const expiresAt = parseTimestampMs(entry.expiresAt, createdAt + maxAgeMs);

    return withImmediateTransaction(db, () => {
      let personId = entry.personId !== undefined && entry.personId !== null
        ? assertIdentifier(entry.personId, 'personId')
        : null;
      if (personId === null) {
        personId = activeLinkStmt.get(agent, ownerPrincipal)?.person_id ?? null;
      }
      const result = insertOutboundStmt.run(
        surface, chatId, messageId, agent, ownerPrincipal, personId,
        entry.workKind, entry.workId, conversationRef, title, summary,
        createdAt, expiresAt, audience,
      );
      if (result.changes === 1) {
        pruneCapacityStmt.run(maxRecords);
      }
      return {
        recorded: result.changes === 1,
        duplicate: result.changes === 0,
        surface,
        chatId,
        messageId,
        workId: entry.workId,
      };
    });
  }

  function markDeleted({ workId, deletedAt }) {
    if (typeof workId !== 'string' || !WORK_ID.test(workId)) throw new TypeError('Invalid workId');
    const deletedAtMs = parseTimestampMs(deletedAt, now());
    const result = withImmediateTransaction(db, () => db.prepare(`
      UPDATE outbound_correlations
      SET deleted_at = COALESCE(deleted_at, ?)
      WHERE work_id = ?
    `).run(deletedAtMs, workId));
    return { updated: result.changes, workId, deletedAt: deletedAtMs };
  }

  function resolveContinuity({
    agent,
    surface,
    principal,
    chatId,
    isRoom = false,
    replyToMessageId,
    text,
    now: nowOverride,
  }) {
    const validAgent = assertIdentifier(agent, 'agent');
    const validSurface = assertSurface(surface);
    const validPrincipal = assertPrincipal(principal, validSurface);
    const validChatId = assertSafeTextId(chatId, 'chatId');
    const currentNow = parseTimestampMs(nowOverride, now());

    // Hard room boundary: shared rooms never inherit private context, history, or tools.
    if (isRoom === true) {
      return { status: 'none', reason: 'room_boundary', contextOnly: true, grantsConsent: false };
    }

    // 1. Direct reply-to ALWAYS takes precedence over recency.
    if (replyToMessageId !== undefined && replyToMessageId !== null) {
      const msgId = assertSafeTextId(replyToMessageId, 'replyToMessageId');
      const row = lookupReplyToStmt.get(validSurface, validChatId, msgId);
      if (!row) {
        return { status: 'none', reason: 'no_reference', contextOnly: true, grantsConsent: false };
      }
      if (row.agent !== validAgent || row.audience !== 'dm') {
        return { status: 'unavailable', reason: 'unlinked_or_revoked', contextOnly: true, grantsConsent: false };
      }
      const auth = isAuthorizedPair(validAgent, validPrincipal, row.owner_principal);
      if (!auth.authorized) {
        return { status: 'unavailable', reason: 'unlinked_or_revoked', contextOnly: true, grantsConsent: false };
      }
      if (row.deleted_at !== null) {
        return { status: 'unavailable', reason: 'deleted', contextOnly: true, grantsConsent: false };
      }
      if (currentNow > row.expires_at) {
        return { status: 'unavailable', reason: 'expired', contextOnly: true, grantsConsent: false };
      }
      return {
        status: 'resolved',
        matchedBy: 'reply_to',
        contextOnly: true,
        grantsConsent: false,
        reference: toReference(row, auth.ownerLink),
        identity: correlationIdentity(row, validPrincipal, auth),
      };
    }

    // 2. Bounded recent relevant context (when replyToMessageId is absent).
    const rows = listAgentDmStmt.all(validAgent);
    const authorizedRows = [];
    for (const row of rows) {
      const auth = isAuthorizedPair(validAgent, validPrincipal, row.owner_principal);
      if (auth.authorized) authorizedRows.push({ row, auth });
    }

    const activeRecent = [];
    let sawExpired = false;
    const seenWork = new Set();
    for (const item of authorizedRows) {
      const { row } = item;
      if (currentNow > row.expires_at) {
        sawExpired = true;
        continue;
      }
      if (currentNow - row.created_at > recentWindowMs) continue;
      const workKey = `${row.work_kind}:${row.work_id}`;
      if (seenWork.has(workKey)) continue;
      seenWork.add(workKey);
      activeRecent.push(item);
    }

    if (activeRecent.length === 0) {
      return {
        status: 'none',
        reason: sawExpired ? 'expired' : 'no_reference',
        contextOnly: true,
        grantsConsent: false,
      };
    }

    if (!looksLikeFollowUp(text, activeRecent.map(item => item.row))) {
      return { status: 'none', reason: 'no_reference', contextOnly: true, grantsConsent: false };
    }

    if (activeRecent.length === 1) {
      const [{ row, auth }] = activeRecent;
      return {
        status: 'resolved',
        matchedBy: 'recent',
        contextOnly: true,
        grantsConsent: false,
        reference: toReference(row, auth.ownerLink),
        identity: correlationIdentity(row, validPrincipal, auth),
      };
    }

    return {
      status: 'ambiguous',
      reason: 'multiple_recent_references',
      contextOnly: true,
      grantsConsent: false,
      candidates: activeRecent.slice(0, MAX_CANDIDATES).map(({ row, auth }) => {
        const ref = toReference(row, auth.ownerLink);
        return {
          workKind: ref.workKind,
          workId: ref.workId,
          ...(ref.conversationRef !== undefined && { conversationRef: ref.conversationRef }),
          title: ref.title,
          sourceSurface: ref.sourceSurface,
        };
      }),
    };
  }

  function hasActiveLink({ agent, principal }) {
    const validAgent = assertIdentifier(agent, 'agent');
    if (!isContinuityPrincipal(principal)) return false;
    return activeLinkStmt.get(validAgent, principal) !== undefined;
  }

  /**
   * Re-check, at delivery time, that the reference pinned when the question was resolved is still one this principal may
   * be shown. The pin names the exact recorded correlation row and the link generation it was authorized under, so a
   * later row that reuses the same work id, a relink to the same or another person, a revocation, a deletion and an
   * expiry all fail closed: none of them reproduce that row under those links.
   */
  function recheckReference(pin, { agent, surface, principal, chatId, isRoom = false, now: nowOverride } = {}) {
    if (isRoom === true) return null;
    if (!pin || typeof pin !== 'object' || pin.status !== 'resolved') return null;
    if (pin.matchedBy !== 'reply_to' && pin.matchedBy !== 'recent') return null;
    if (!CONTINUITY_WORK_KINDS.includes(pin.workKind)) return null;
    if (typeof pin.workId !== 'string' || !WORK_ID.test(pin.workId)) return null;
    let validAgent;
    let validSurface;
    let validPrincipal;
    let row;
    try {
      validAgent = assertIdentifier(agent, 'agent');
      validSurface = assertSurface(surface);
      validPrincipal = assertPrincipal(principal, validSurface);
      // The delivery chat is not the identity: the pin names the row, and the row names its own chat. The chat is
      // validated only so a malformed call cannot read as a resolved reference.
      assertSafeTextId(chatId, 'chatId');
      row = lookupReplyToStmt.get(
        assertSurface(pin.surface),
        assertSafeTextId(pin.chatId, 'chatId'),
        assertSafeTextId(pin.messageId, 'messageId'),
      );
      assertPrincipal(pin.ownerPrincipal, undefined, 'ownerPrincipal');
      assertPrincipal(pin.inboundPrincipal, undefined, 'inboundPrincipal');
    } catch {
      return null;
    }
    if (!row) return null;
    // The pinned row itself has to be the work the pin names, in the account and chat the pin was made for.
    if (row.agent !== validAgent || row.audience !== 'dm') return null;
    if (row.work_kind !== pin.workKind || row.work_id !== pin.workId) return null;
    if (row.owner_principal !== pin.ownerPrincipal) return null;
    if (pin.inboundPrincipal !== validPrincipal) return null;
    if (row.deleted_at !== null) return null;
    const currentNow = parseTimestampMs(nowOverride, now());
    if (currentNow > row.expires_at) return null;
    // A recent reference lives inside the same window as the recency it came from, so a long-delayed delivery stops
    // naming it rather than reviving context the store no longer considers recent.
    if (pin.matchedBy === 'recent' && currentNow - row.created_at > recentWindowMs) return null;

    const auth = isAuthorizedPair(validAgent, validPrincipal, row.owner_principal);
    if (!auth.authorized) return null;
    const pinnedPerson = pin.personId ?? null;
    if (pinnedPerson === null) {
      // Resolved without a verified cross-surface link: only that same principal may be shown its own work.
      if (row.owner_principal !== validPrincipal) return null;
    } else {
      if (auth.personId !== pinnedPerson) return null;
      if (!auth.inboundLink || !auth.ownerLink) return null;
      if (auth.inboundLink.person_id !== pinnedPerson || auth.ownerLink.person_id !== pinnedPerson) return null;
      if ((auth.inboundLink.generation ?? null) !== (pin.inboundLinkGeneration ?? null)) return null;
      if ((auth.ownerLink.generation ?? null) !== (pin.ownerLinkGeneration ?? null)) return null;
    }
    return {
      status: 'resolved',
      matchedBy: pin.matchedBy,
      contextOnly: true,
      grantsConsent: false,
      reference: toReference(row, auth.ownerLink),
    };
  }

  return {
    db,
    hasActiveLink,
    linkIdentity,
    revokeIdentityLink,
    recordOutbound,
    markDeleted,
    resolveContinuity,
    recheckReference,
  };
}
