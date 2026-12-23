// Durable H1 household service: the pilot shared list plus private weekend scheduling,
// home-local bounded disclosure results, shortlist-only publication, and owner-approved
// fake booking with durable reconciliation.
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { createFakeBooking } from './fake-booking.mjs';

const MAX_BODY = 16 * 1024;
const MAX_TEXT = 4096;
const MAX_CANDIDATES = 8;
const MAX_RECIPIENTS = 128;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const LIST_FIELDS = { add: ['op', 'id', 'revision', 'text'], check: ['op', 'id', 'revision', 'item'] };

function isDate(value) {
  if (typeof value !== 'string') return false;
  const match = DATE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const time = Date.UTC(year, month - 1, day);
  const check = new Date(time);
  return check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === day;
}

function hashCanonical(canonical) {
  return createHash('sha256').update(canonical).digest('hex');
}

function sendJson(res, status, body) {
  const data = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': data.length });
  res.end(data);
}
const fail = (res, status, error) => sendJson(res, status, { error });
function drainFail(req, res, status, error) {
  req.resume();
  fail(res, status, error);
}
const reject = (status, error) => {
  throw Object.assign(new Error(error), { status });
};

function parseListPayload(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (value.op !== 'add' && value.op !== 'check') return null;
  const fields = LIST_FIELDS[value.op];
  if (Object.keys(value).length !== fields.length || !fields.every((key) => Object.hasOwn(value, key))) return null;
  if (typeof value.id !== 'string' || !UUID.test(value.id)) return null;
  if (!Number.isSafeInteger(value.revision) || value.revision < 0) return null;

  const normalized = { op: value.op, id: value.id.toLowerCase(), revision: value.revision };
  if (value.op === 'add') {
    if (typeof value.text !== 'string' || !value.text.trim() || value.text.length > MAX_TEXT) return null;
    normalized.text = value.text;
  } else if (typeof value.item === 'string' && UUID.test(value.item)) {
    normalized.item = value.item.toLowerCase();
  } else return null;
  return { ...normalized, canonical: JSON.stringify(normalized) };
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function exactKeys(value, allowed, required) {
  const keys = Object.keys(value);
  if (keys.some((key) => !allowed.includes(key))) return false;
  return required.every((key) => Object.hasOwn(value, key));
}

function parseCreate(value) {
  if (!isPlainObject(value) || value.op !== 'create') return null;
  const allowed = ['op', 'id', 'type', 'recipients', 'candidates', 'expiresAt', 'contributionExpiresAt', 'retentionMs'];
  if (!exactKeys(value, allowed, ['op', 'id', 'type', 'candidates', 'expiresAt'])) return null;
  if (typeof value.id !== 'string' || !UUID.test(value.id)) return null;
  if (value.type !== 'common-weekends') return null;
  if (!Array.isArray(value.candidates) || value.candidates.length < 1 || value.candidates.length > MAX_CANDIDATES) return null;
  if (value.candidates.some((date) => !isDate(date)) || new Set(value.candidates).size !== value.candidates.length) return null;
  if (!Number.isSafeInteger(value.expiresAt) || value.expiresAt <= 0) return null;
  const contributionExpiresAt = value.contributionExpiresAt ?? value.expiresAt;
  if (!Number.isSafeInteger(contributionExpiresAt) || contributionExpiresAt <= 0 || contributionExpiresAt > value.expiresAt) return null;
  const retentionMs = value.retentionMs ?? 60_000;
  if (!Number.isSafeInteger(retentionMs) || retentionMs < 0 || retentionMs > 86_400_000) return null;

  let recipients = null;
  if (value.recipients !== undefined) {
    if (!Array.isArray(value.recipients) || value.recipients.length < 1 || value.recipients.length > MAX_RECIPIENTS) return null;
    if (value.recipients.some((name) => typeof name !== 'string' || !name || name.length > 128)) return null;
    if (new Set(value.recipients).size !== value.recipients.length) return null;
    recipients = [...value.recipients].sort();
  }
  const normalized = {
    op: 'create',
    id: value.id.toLowerCase(),
    type: 'common-weekends',
    recipients,
    candidates: [...value.candidates],
    expiresAt: value.expiresAt,
    contributionExpiresAt,
    retentionMs,
  };
  return { ...normalized, canonical: JSON.stringify(normalized) };
}

function parseRespond(value) {
  if (!isPlainObject(value) || value.op !== 'respond') return null;
  if (typeof value.id !== 'string' || !UUID.test(value.id)) return null;
  if (typeof value.request !== 'string' || !UUID.test(value.request)) return null;
  const hasDates = Object.hasOwn(value, 'dates');
  const hasDecline = Object.hasOwn(value, 'decline');
  if (hasDates === hasDecline) return null;
  const allowed = ['op', 'id', 'request', hasDates ? 'dates' : 'decline'];
  if (!exactKeys(value, allowed, ['op', 'id', 'request', hasDates ? 'dates' : 'decline'])) return null;

  const normalized = { op: 'respond', id: value.id.toLowerCase(), request: value.request.toLowerCase() };
  if (hasDates) {
    if (!Array.isArray(value.dates) || value.dates.length > MAX_CANDIDATES) return null;
    if (value.dates.some((date) => !isDate(date)) || new Set(value.dates).size !== value.dates.length) return null;
    normalized.dates = [...value.dates].sort();
  } else {
    if (value.decline !== true) return null;
    normalized.decline = true;
  }
  return { ...normalized, canonical: JSON.stringify(normalized) };
}

function parseDateOp(op) {
  return function parse(value) {
    if (!isPlainObject(value) || value.op !== op) return null;
    if (!exactKeys(value, ['op', 'id', 'request', 'date'], ['op', 'id', 'request', 'date'])) return null;
    if (typeof value.id !== 'string' || !UUID.test(value.id)) return null;
    if (typeof value.request !== 'string' || !UUID.test(value.request)) return null;
    if (!isDate(value.date)) return null;
    const normalized = {
      op,
      id: value.id.toLowerCase(),
      request: value.request.toLowerCase(),
      date: value.date,
    };
    return { ...normalized, canonical: JSON.stringify(normalized) };
  };
}
const parsePrefer = parseDateOp('prefer');
const parseBook = parseDateOp('book');

function parseReconcile(value) {
  if (!isPlainObject(value) || value.op !== 'reconcile') return null;
  if (!exactKeys(value, ['op', 'id', 'booking'], ['op', 'id', 'booking'])) return null;
  if (typeof value.id !== 'string' || !UUID.test(value.id)) return null;
  if (typeof value.booking !== 'string' || !UUID.test(value.booking)) return null;
  const normalized = { op: 'reconcile', id: value.id.toLowerCase(), booking: value.booking.toLowerCase() };
  return { ...normalized, canonical: JSON.stringify(normalized) };
}

async function readBody(req) {
  let size = 0;
  let tooLarge = false;
  const chunks = [];
  try {
    for await (const chunk of req) {
      size += chunk.length;
      if (tooLarge || size > MAX_BODY) tooLarge = true;
      else chunks.push(chunk);
    }
    if (tooLarge) return null;
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    return null;
  }
}

function normalizeReceipt(receipt, { date, requestId, idempotencyKey }, nowMs, reconciledAt = 0) {
  return {
    receiptId: String(receipt?.receiptId ?? ''),
    effectId: String(receipt?.effectId ?? idempotencyKey),
    date,
    requestId,
    idempotencyKey,
    committedAt: Number(receipt?.committedAt ?? nowMs),
    reconciledAt,
  };
}

export async function startHousehold({
  file,
  members,
  port = 0,
  host = '127.0.0.1',
  owner,
  now = () => Date.now(),
  booking,
  bookingFile,
  retentionMs: _retentionMs = 60_000,
} = {}) {
  if (typeof file !== 'string' || !file) throw new TypeError('file is required');
  if (!members || typeof members !== 'object' || Array.isArray(members)) throw new TypeError('members is required');
  if (typeof now !== 'function') throw new TypeError('now must be a function');

  const tokens = new Map();
  const names = new Set();
  for (const [name, token] of Object.entries(members)) {
    const badName = typeof name !== 'string' || !name || name.length > 128;
    const badToken = typeof token !== 'string' || !token || token.length > 1024 || tokens.has(token);
    if (badName || badToken) throw new TypeError('invalid members');
    tokens.set(token, name);
    names.add(name);
  }
  const ownerName = owner ?? Object.keys(members)[0];
  if (typeof ownerName !== 'string' || !names.has(ownerName)) throw new TypeError('invalid owner');

  let ownsBooking = false;
  let destination = booking;
  if (destination === undefined) {
    destination = createFakeBooking({ file: bookingFile ?? `${file}.booking.sqlite`, now });
    ownsBooking = true;
  } else if (
    typeof destination.book !== 'function' ||
    typeof destination.lookup !== 'function' ||
    typeof destination.effects !== 'function'
  ) {
    throw new TypeError('invalid booking adapter');
  }

  const db = new DatabaseSync(file);
  db.exec('PRAGMA busy_timeout = 2000');
  db.exec(`
    CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY CHECK (id = 1), revision INTEGER NOT NULL);
    INSERT OR IGNORE INTO state (id, revision) VALUES (1, 0);
    CREATE TABLE IF NOT EXISTS items (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, text TEXT NOT NULL, done INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS deliveries (member TEXT NOT NULL, request_id TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY (member, request_id));
    CREATE TABLE IF NOT EXISTS revocations (member TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS schedule_requests (
      id TEXT PRIMARY KEY,
      creator TEXT NOT NULL,
      type TEXT NOT NULL,
      recipients TEXT NOT NULL,
      candidates TEXT NOT NULL,
      status TEXT NOT NULL,
      membership_version INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      contribution_expires_at INTEGER NOT NULL,
      retention_ms INTEGER NOT NULL,
      shortlist TEXT,
      declined_by TEXT NOT NULL,
      respond_count INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS schedule_responses (
      request_id TEXT NOT NULL,
      member TEXT NOT NULL,
      op_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      dates TEXT,
      responded_at INTEGER NOT NULL,
      PRIMARY KEY (request_id, member)
    );
    CREATE TABLE IF NOT EXISTS schedule_ops (
      member TEXT NOT NULL,
      op_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      canonical_hash TEXT NOT NULL,
      target TEXT NOT NULL,
      PRIMARY KEY (member, op_id)
    );
    CREATE TABLE IF NOT EXISTS schedule_preferences (
      request_id TEXT NOT NULL,
      member TEXT NOT NULL,
      date TEXT NOT NULL,
      op_id TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (request_id, member)
    );
    CREATE TABLE IF NOT EXISTS bookings (
      id TEXT PRIMARY KEY,
      request_id TEXT NOT NULL UNIQUE,
      date TEXT NOT NULL,
      approved_by TEXT NOT NULL,
      op_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL,
      receipt TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);

  const getRevision = db.prepare('SELECT revision FROM state WHERE id = 1');
  const listItems = db.prepare('SELECT id, text, done FROM items ORDER BY seq');
  const revokedStmt = db.prepare('SELECT 1 FROM revocations WHERE member = ?');
  const findDelivery = db.prepare('SELECT payload FROM deliveries WHERE member = ? AND request_id = ?');
  const insertItem = db.prepare('INSERT OR IGNORE INTO items (id, text, done) VALUES (?, ?, 0)');
  const markDone = db.prepare('UPDATE items SET done = 1 WHERE id = ? AND done = 0');
  const bumpRevision = db.prepare('UPDATE state SET revision = ? WHERE id = 1');
  const insertDelivery = db.prepare('INSERT INTO deliveries (member, request_id, payload) VALUES (?, ?, ?)');
  const revokeStmt = db.prepare('INSERT OR IGNORE INTO revocations (member) VALUES (?)');

  const metaGet = db.prepare('SELECT value FROM meta WHERE key = ?');
  const metaSet = db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)');
  const getRequest = db.prepare('SELECT * FROM schedule_requests WHERE id = ?');
  const allRequests = db.prepare('SELECT * FROM schedule_requests ORDER BY created_at, id');
  const listResponses = db.prepare('SELECT member, kind FROM schedule_responses WHERE request_id = ?');
  const getResponse = db.prepare('SELECT * FROM schedule_responses WHERE request_id = ? AND member = ?');
  const insertResponse = db.prepare(
    'INSERT INTO schedule_responses (request_id, member, op_id, kind, dates, responded_at) VALUES (?, ?, ?, ?, ?, ?)',
  );
  const deleteResponses = db.prepare('DELETE FROM schedule_responses WHERE request_id = ?');
  const purgeAllResponses = db.prepare('DELETE FROM schedule_responses');
  const updateRespondCount = db.prepare('UPDATE schedule_requests SET respond_count = respond_count + 1 WHERE id = ?');
  const completeUpdate = db.prepare(
    "UPDATE schedule_requests SET status = ?, shortlist = ?, declined_by = ? WHERE id = ?",
  );
  const invalidateAllOpen = db.prepare(
    "UPDATE schedule_requests SET status = 'invalidated', shortlist = NULL WHERE status IN ('pending', 'shortlist')",
  );
  const invalidateOne = db.prepare("UPDATE schedule_requests SET status = 'invalidated', shortlist = NULL WHERE id = ?");
  const expireOpen = db.prepare(
    "UPDATE schedule_requests SET status = 'expired', shortlist = NULL WHERE status IN ('pending', 'shortlist') AND expires_at <= ?",
  );
  const purgeExpiredResponses = db.prepare(
    "DELETE FROM schedule_responses WHERE request_id IN (SELECT id FROM schedule_requests WHERE expires_at <= ?)",
  );
  const insertRequest = db.prepare(`
    INSERT INTO schedule_requests
      (id, creator, type, recipients, candidates, status, membership_version, created_at,
       expires_at, contribution_expires_at, retention_ms, shortlist, declined_by, respond_count)
    VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, NULL, '[]', 0)
  `);
  const getOp = db.prepare('SELECT kind, canonical_hash, target FROM schedule_ops WHERE member = ? AND op_id = ?');
  const insertOp = db.prepare(
    'INSERT INTO schedule_ops (member, op_id, kind, canonical_hash, target) VALUES (?, ?, ?, ?, ?)',
  );
  const getPreference = db.prepare('SELECT date FROM schedule_preferences WHERE request_id = ? AND member = ?');
  const setPreference = db.prepare(`
    INSERT INTO schedule_preferences (request_id, member, date, op_id, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(request_id, member) DO UPDATE SET date = excluded.date, op_id = excluded.op_id, updated_at = excluded.updated_at
  `);
  const getBookingByRequest = db.prepare('SELECT * FROM bookings WHERE request_id = ?');
  const getBookingById = db.prepare('SELECT * FROM bookings WHERE id = ?');
  const insertBooking = db.prepare(`
    INSERT INTO bookings
      (id, request_id, date, approved_by, op_id, idempotency_key, status, receipt, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?)
  `);
  const confirmBooking = db.prepare(
    "UPDATE bookings SET status = 'confirmed', receipt = ?, updated_at = ? WHERE id = ? AND status = 'pending'",
  );
  const reconcileBooking = db.prepare(
    "UPDATE bookings SET status = 'reconciled', receipt = ?, updated_at = ? WHERE id = ? AND status = 'pending'",
  );

  metaSet.run('membership_version', metaGet.get('membership_version')?.value ?? '0');

  const isRevoked = (name) => revokedStmt.get(name) !== undefined;
  const getMembershipVersion = () => Number(metaGet.get('membership_version').value);

  function transact(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  function sweep(nowMs) {
    expireOpen.run(nowMs);
    purgeExpiredResponses.run(nowMs);
  }

  function invalidateOpenRounds() {
    invalidateAllOpen.run();
    purgeAllResponses.run();
  }

  // Detect membership changes made while the service was stopped.
  const currentNames = JSON.stringify([...names].sort());
  const savedNames = metaGet.get('member_names');
  if (savedNames === undefined) {
    metaSet.run('member_names', currentNames);
  } else if (savedNames.value !== currentNames) {
    transact(() => {
      metaSet.run('membership_version', String(getMembershipVersion() + 1));
      metaSet.run('member_names', currentNames);
      invalidateOpenRounds();
    });
  }

  const snapshot = () => ({
    revision: Number(getRevision.get().revision),
    items: listItems.all().map(({ id, text, done }) => ({ id, text, done: Boolean(done) })),
  });

  function mutation(member, payload) {
    try {
      const body = transact(() => {
        if (isRevoked(member)) reject(403, 'revoked');
        // A retry can arrive after other edits. Never apply it again or send an older snapshot.
        const prior = findDelivery.get(member, payload.id);
        if (prior !== undefined) {
          if (prior.payload !== payload.canonical) reject(409, 'conflict');
          return snapshot();
        }
        const current = Number(getRevision.get().revision);
        if (payload.revision !== current) reject(409, 'conflict');
        if (payload.op === 'add') {
          if (Number(insertItem.run(payload.id, payload.text).changes) !== 1) reject(409, 'conflict');
        } else if (Number(markDone.run(payload.item).changes) !== 1) reject(409, 'conflict');
        bumpRevision.run(current + 1);
        insertDelivery.run(member, payload.id, payload.canonical);
        return snapshot();
      });
      return { status: 200, body };
    } catch (err) {
      if (err.status) return { status: err.status, error: err.message };
      throw err;
    }
  }

  function replayOp(member, opId, kind, hash, target) {
    const prior = getOp.get(member, opId);
    if (prior === undefined) return null;
    if (prior.kind !== kind || prior.canonical_hash !== hash || prior.target !== target) reject(409, 'conflict');
    return prior;
  }

  function completeRound(requestId, row) {
    const responses = listResponses.all(requestId);
    const declined = responses
      .filter((response) => response.kind === 'decline')
      .map((response) => response.member)
      .sort();
    if (declined.length > 0) {
      completeUpdate.run('declined', null, JSON.stringify(declined), requestId);
    } else {
      const candidates = JSON.parse(row.candidates);
      const sets = responses.map((response) => {
        const stored = getResponse.get(requestId, response.member);
        return new Set(JSON.parse(stored?.dates ?? '[]'));
      });
      const shortlist = candidates.filter((date) => sets.every((set) => set.has(date)));
      completeUpdate.run('shortlist', JSON.stringify(shortlist), '[]', requestId);
    }
    deleteResponses.run(requestId);
  }

  function bookingFields(row) {
    const bookingRow = getBookingByRequest.get(row.id);
    if (bookingRow === undefined) {
      return {
        bookingId: '',
        bookingDate: '',
        bookingStatus: 'none',
        bookingReceiptId: '',
        bookingReconciledAt: 0,
      };
    }
    let receipt = null;
    try {
      receipt = bookingRow.receipt ? JSON.parse(bookingRow.receipt) : null;
    } catch {}
    return {
      bookingId: bookingRow.id,
      bookingDate: bookingRow.date,
      bookingStatus: bookingRow.status,
      bookingReceiptId: typeof receipt?.receiptId === 'string' ? receipt.receiptId : '',
      bookingReconciledAt: Number(receipt?.reconciledAt ?? 0),
    };
  }

  function requestView(row, caller, nowMs, membershipVersion) {
    const recipients = JSON.parse(row.recipients);
    let status = row.status;
    if (row.membership_version !== membershipVersion && status !== 'invalidated' && status !== 'expired') {
      status = 'invalidated';
    }
    if ((status === 'pending' || status === 'shortlist') && nowMs >= Number(row.expires_at)) status = 'expired';

    const responseRows = status === 'pending' ? listResponses.all(row.id) : [];
    const responded = new Set(responseRows.map((response) => response.member));
    const pending = status === 'pending' ? recipients.filter((name) => !responded.has(name)) : [];
    const youResponded =
      status === 'shortlist' || status === 'declined'
        ? recipients.includes(caller)
        : status === 'pending'
          ? responded.has(caller)
          : false;
    const shortlist = status === 'shortlist' ? JSON.parse(row.shortlist ?? '[]') : [];
    const declinedBy = status === 'declined' ? JSON.parse(row.declined_by ?? '[]') : [];
    const preference = getPreference.get(row.id, caller)?.date ?? '';
    const booking = bookingFields(row);
    const canRespond =
      status === 'pending' &&
      recipients.includes(caller) &&
      !youResponded &&
      nowMs < Number(row.expires_at) &&
      nowMs < Number(row.contribution_expires_at);
    const canBook =
      caller === ownerName &&
      status === 'shortlist' &&
      recipients.includes(caller) &&
      nowMs < Number(row.expires_at) &&
      nowMs < Number(row.contribution_expires_at) &&
      booking.bookingStatus === 'none';

    return {
      id: row.id,
      type: row.type,
      creator: row.creator,
      recipients,
      candidates: JSON.parse(row.candidates),
      status,
      pending,
      declinedBy,
      shortlist,
      preference,
      canRespond,
      canBook,
      isOwner: caller === ownerName,
      youResponded,
      expiresAt: Number(row.expires_at),
      contributionExpiresAt: Number(row.contribution_expires_at),
      ...booking,
    };
  }

  function scheduleSnapshotFor(member, nowMs = now(), membershipVersion = getMembershipVersion()) {
    const requests = [];
    for (const row of allRequests.all()) {
      const recipients = JSON.parse(row.recipients);
      if (!recipients.includes(member)) continue;
      requests.push(requestView(row, member, nowMs, membershipVersion));
    }
    return { requests };
  }

  function readSchedule(member) {
    return transact(() => {
      if (isRevoked(member)) reject(403, 'revoked');
      const nowMs = now();
      sweep(nowMs);
      return scheduleSnapshotFor(member, nowMs, getMembershipVersion());
    });
  }

  function handleCreate(member, payload) {
    return transact(() => {
      if (isRevoked(member)) reject(403, 'revoked');
      const nowMs = now();
      sweep(nowMs);
      const hash = hashCanonical(payload.canonical);
      const prior = replayOp(member, payload.id, 'create', hash, payload.id);
      if (prior !== null) return { status: 200, body: scheduleSnapshotFor(member, nowMs, getMembershipVersion()) };

      if (payload.expiresAt <= nowMs || payload.contributionExpiresAt <= nowMs) reject(400, 'invalid payload');
      let recipients;
      if (payload.recipients === null) {
        recipients = [...names].filter((name) => !isRevoked(name)).sort();
      } else {
        recipients = payload.recipients;
        if (!recipients.includes(member)) reject(400, 'invalid recipients');
        for (const name of recipients) {
          if (!names.has(name) || isRevoked(name)) reject(400, 'invalid recipients');
        }
      }
      if (!recipients.includes(member)) reject(400, 'invalid recipients');
      insertRequest.run(
        payload.id,
        member,
        payload.type,
        JSON.stringify(recipients),
        JSON.stringify(payload.candidates),
        getMembershipVersion(),
        nowMs,
        payload.expiresAt,
        payload.contributionExpiresAt,
        payload.retentionMs,
      );
      insertOp.run(member, payload.id, 'create', hash, payload.id);
      return { status: 200, body: scheduleSnapshotFor(member, nowMs, getMembershipVersion()) };
    });
  }

  function handleRespond(member, requestId, payload) {
    return transact(() => {
      if (isRevoked(member)) reject(403, 'revoked');
      const nowMs = now();
      sweep(nowMs);
      const hash = hashCanonical(payload.canonical);
      const prior = replayOp(member, payload.id, 'respond', hash, requestId);
      if (prior !== null) return { status: 200, body: scheduleSnapshotFor(member, nowMs, getMembershipVersion()) };

      const row = getRequest.get(requestId);
      if (row === undefined) reject(404, 'not found');
      const recipients = JSON.parse(row.recipients);
      if (!recipients.includes(member)) reject(403, 'forbidden');
      if (row.membership_version !== getMembershipVersion()) {
        invalidateOne.run(requestId);
        deleteResponses.run(requestId);
        reject(409, 'invalidated');
      }
      if (row.status === 'invalidated') reject(409, 'invalidated');
      if (row.status === 'expired' || nowMs >= Number(row.expires_at)) reject(410, 'expired');
      if (nowMs >= Number(row.contribution_expires_at)) reject(410, 'expired');
      if (row.status !== 'pending') reject(409, 'conflict');
      if (getResponse.get(requestId, member) !== undefined) reject(409, 'conflict');

      if (payload.dates !== undefined) {
        const candidates = JSON.parse(row.candidates);
        if (payload.dates.some((date) => !candidates.includes(date))) reject(400, 'invalid payload');
      }
      insertResponse.run(
        requestId,
        member,
        payload.id,
        payload.decline ? 'decline' : 'dates',
        payload.dates ? JSON.stringify(payload.dates) : null,
        nowMs,
      );
      insertOp.run(member, payload.id, 'respond', hash, requestId);
      updateRespondCount.run(requestId);
      const updated = getRequest.get(requestId);
      if (Number(updated.respond_count) === recipients.length) completeRound(requestId, updated);
      return { status: 200, body: scheduleSnapshotFor(member, nowMs, getMembershipVersion()) };
    });
  }

  function handlePrefer(member, requestId, payload) {
    return transact(() => {
      if (isRevoked(member)) reject(403, 'revoked');
      const nowMs = now();
      sweep(nowMs);
      const hash = hashCanonical(payload.canonical);
      const prior = replayOp(member, payload.id, 'prefer', hash, requestId);
      if (prior !== null) return { status: 200, body: scheduleSnapshotFor(member, nowMs, getMembershipVersion()) };

      const row = getRequest.get(requestId);
      if (row === undefined) reject(404, 'not found');
      const recipients = JSON.parse(row.recipients);
      if (!recipients.includes(member)) reject(403, 'forbidden');
      if (row.membership_version !== getMembershipVersion()) {
        invalidateOne.run(requestId);
        deleteResponses.run(requestId);
        reject(409, 'invalidated');
      }
      if (row.status === 'expired' || nowMs >= Number(row.expires_at)) reject(410, 'expired');
      if (row.status !== 'shortlist') reject(409, 'conflict');
      const shortlist = JSON.parse(row.shortlist ?? '[]');
      if (!shortlist.includes(payload.date)) reject(409, 'conflict');
      insertOp.run(member, payload.id, 'prefer', hash, requestId);
      setPreference.run(requestId, member, payload.date, payload.id, nowMs);
      return { status: 200, body: scheduleSnapshotFor(member, nowMs, getMembershipVersion()) };
    });
  }

  async function handleBook(member, requestId, payload) {
    const hash = hashCanonical(payload.canonical);
    let action;
    try {
      action = transact(() => {
        if (isRevoked(member)) reject(403, 'revoked');
        const nowMs = now();
        sweep(nowMs);
        const prior = replayOp(member, payload.id, 'book', hash, requestId);
        if (prior !== null) {
          const bookingRow = getBookingByRequest.get(requestId);
          return {
            kind: 'replay',
            status: bookingRow?.status === 'pending' ? 202 : 200,
          };
        }
        if (member !== ownerName) reject(403, 'forbidden');
        const row = getRequest.get(requestId);
        if (row === undefined) reject(404, 'not found');
        const recipients = JSON.parse(row.recipients);
        if (row.membership_version !== getMembershipVersion()) {
          invalidateOne.run(requestId);
          deleteResponses.run(requestId);
          reject(409, 'invalidated');
        }
        if (row.status === 'invalidated') reject(409, 'invalidated');
        if (
          row.status === 'expired' ||
          nowMs >= Number(row.expires_at) ||
          nowMs >= Number(row.contribution_expires_at)
        ) {
          reject(410, 'expired');
        }
        if (row.status !== 'shortlist') reject(409, 'conflict');
        // Recheck current membership and availability before committing an external intent.
        for (const name of recipients) {
          if (!names.has(name) || isRevoked(name)) {
            invalidateOne.run(requestId);
            deleteResponses.run(requestId);
            reject(409, 'invalidated');
          }
        }
        const shortlist = JSON.parse(row.shortlist ?? '[]');
        if (!shortlist.includes(payload.date)) reject(409, 'conflict');
        if (getBookingByRequest.get(requestId) !== undefined) reject(409, 'conflict');

        const bookingId = randomUUID();
        const idempotencyKey = `household:${requestId}:${payload.date}`;
        insertBooking.run(
          bookingId,
          requestId,
          payload.date,
          member,
          payload.id,
          idempotencyKey,
          nowMs,
          nowMs,
        );
        insertOp.run(member, payload.id, 'book', hash, requestId);
        return {
          kind: 'call',
          bookingId,
          idempotencyKey,
          date: payload.date,
        };
      });
    } catch (err) {
      if (err.status) return { status: err.status, error: err.message };
      throw err;
    }

    if (action.kind === 'replay') {
      return { status: action.status, body: readSchedule(member) };
    }

    try {
      const receipt = await destination.book({
        idempotencyKey: action.idempotencyKey,
        requestId,
        date: action.date,
      });
      const nowMs = now();
      const normalized = normalizeReceipt(
        receipt,
        { date: action.date, requestId, idempotencyKey: action.idempotencyKey },
        nowMs,
      );
      transact(() => {
        confirmBooking.run(JSON.stringify(normalized), nowMs, action.bookingId);
      });
      return { status: 200, body: readSchedule(member) };
    } catch {
      // The destination may have committed; keep the durable intent pending for reconciliation.
      return { status: 202, body: readSchedule(member) };
    }
  }

  async function handleReconcile(member, bookingId, payload) {
    void payload;
    let bookingRow;
    try {
      bookingRow = transact(() => {
        if (isRevoked(member)) reject(403, 'revoked');
        const nowMs = now();
        sweep(nowMs);
        if (member !== ownerName) reject(403, 'forbidden');
        const row = getBookingById.get(bookingId);
        if (row === undefined) reject(404, 'not found');
        return row;
      });
    } catch (err) {
      if (err.status) return { status: err.status, error: err.message };
      throw err;
    }

    if (bookingRow.status === 'confirmed' || bookingRow.status === 'reconciled') {
      return { status: 200, body: readSchedule(member) };
    }

    let effect = null;
    try {
      effect = await destination.lookup(bookingRow.idempotency_key);
    } catch {
      effect = null;
    }
    if (effect === null || effect === undefined) return { status: 409, error: 'not found' };

    const nowMs = now();
    const normalized = normalizeReceipt(
      effect,
      {
        date: bookingRow.date,
        requestId: bookingRow.request_id,
        idempotencyKey: bookingRow.idempotency_key,
      },
      nowMs,
      nowMs,
    );
    transact(() => {
      reconcileBooking.run(JSON.stringify(normalized), nowMs, bookingId);
    });
    return { status: 200, body: readSchedule(member) };
  }

  async function handle(req, res) {
    const match = /^Bearer ([^\s]+)$/i.exec(req.headers.authorization ?? '');
    const member = match && tokens.get(match[1]);
    if (!member) return drainFail(req, res, 401, 'unauthorized');
    if (isRevoked(member)) return drainFail(req, res, 403, 'revoked');

    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    const method = req.method;

    if (pathname === '/list') {
      if (method === 'GET') {
        req.resume();
        return sendJson(res, 200, snapshot());
      }
      if (method !== 'POST') return drainFail(req, res, 405, 'method not allowed');
    } else if (pathname === '/schedule/requests') {
      if (method === 'GET') {
        req.resume();
        try {
          return sendJson(res, 200, readSchedule(member));
        } catch (err) {
          if (err.status) return fail(res, err.status, err.message);
          throw err;
        }
      }
      if (method !== 'POST') return drainFail(req, res, 405, 'method not allowed');
    } else {
      const requestRoute = /^\/schedule\/requests\/([^/]+)\/(respond|prefer|book)$/.exec(pathname);
      const reconcileRoute = /^\/schedule\/bookings\/([^/]+)\/reconcile$/.exec(pathname);
      if (!requestRoute && !reconcileRoute) return drainFail(req, res, 404, 'not found');
      if (method !== 'POST') return drainFail(req, res, 405, 'method not allowed');
      const id = (requestRoute ?? reconcileRoute)[1];
      if (!UUID.test(id)) return drainFail(req, res, 404, 'not found');
    }

    // A client waiting to send its body now knows that initial admission has completed.
    if (req.headers.expect === '100-continue') res.writeContinue();
    const text = await readBody(req);
    if (text === null) return fail(res, 400, 'invalid payload');
    let raw;
    try {
      raw = JSON.parse(text);
    } catch {
      return fail(res, 400, 'invalid payload');
    }

    if (pathname === '/list') {
      const payload = parseListPayload(raw);
      if (!payload) return fail(res, 400, 'invalid payload');
      const result = mutation(member, payload);
      if (result.status !== 200) return fail(res, result.status, result.error);
      return sendJson(res, 200, result.body);
    }

    try {
      if (pathname === '/schedule/requests') {
        const payload = parseCreate(raw);
        if (!payload) return fail(res, 400, 'invalid payload');
        const result = handleCreate(member, payload);
        return sendJson(res, result.status, result.body);
      }

      const requestRoute = /^\/schedule\/requests\/([^/]+)\/(respond|prefer|book)$/.exec(pathname);
      if (requestRoute) {
        const [, requestId, action] = requestRoute;
        if (action === 'respond') {
          const payload = parseRespond(raw);
          if (!payload || payload.request !== requestId.toLowerCase()) return fail(res, 400, 'invalid payload');
          const result = handleRespond(member, payload.request, payload);
          return sendJson(res, result.status, result.body);
        }
        if (action === 'prefer') {
          const payload = parsePrefer(raw);
          if (!payload || payload.request !== requestId.toLowerCase()) return fail(res, 400, 'invalid payload');
          const result = handlePrefer(member, payload.request, payload);
          return sendJson(res, result.status, result.body);
        }
        const payload = parseBook(raw);
        if (!payload || payload.request !== requestId.toLowerCase()) return fail(res, 400, 'invalid payload');
        const result = await handleBook(member, payload.request, payload);
        if (result.error) return fail(res, result.status, result.error);
        return sendJson(res, result.status, result.body);
      }

      const reconcileRoute = /^\/schedule\/bookings\/([^/]+)\/reconcile$/.exec(pathname);
      if (reconcileRoute) {
        const payload = parseReconcile(raw);
        if (!payload || payload.booking !== reconcileRoute[1].toLowerCase()) return fail(res, 400, 'invalid payload');
        const result = await handleReconcile(member, payload.booking, payload);
        if (result.error) return fail(res, result.status, result.error);
        return sendJson(res, result.status, result.body);
      }
      return fail(res, 404, 'not found');
    } catch (err) {
      if (err.status) return fail(res, err.status, err.message);
      throw err;
    }
  }

  function dispatch(req, res) {
    handle(req, res).catch(() => {
      if (!res.headersSent) fail(res, 500, 'internal error');
      else res.destroy();
    });
  }
  const server = http.createServer(dispatch);
  server.on('checkContinue', dispatch);
  try {
    await new Promise((resolve, rejectListen) => {
      server.once('error', rejectListen);
      server.listen(port, host, resolve);
    });
  } catch (err) {
    db.close();
    if (ownsBooking) destination.close();
    throw err;
  }

  const address = server.address();
  const urlHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
  const url = `http://${urlHost}:${address.port}`;
  function revoke(name) {
    if (!names.has(name)) throw new Error('unknown member');
    transact(() => {
      const inserted = Number(revokeStmt.run(name).changes);
      if (inserted === 1) {
        metaSet.run('membership_version', String(getMembershipVersion() + 1));
        invalidateOpenRounds();
      }
    });
  }
  let closing;
  async function close() {
    closing ??= new Promise((resolve, rejectClose) => {
      server.close((err) => (err ? rejectClose(err) : resolve()));
      server.closeAllConnections?.();
    }).then(() => {
      db.close();
      if (ownsBooking) destination.close();
    });
    return closing;
  }
  return { url, close, revoke, removeMember: revoke, booking: destination };
}
