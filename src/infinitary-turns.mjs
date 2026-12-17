import { randomUUID } from 'node:crypto';
import { closeSync, lstatSync, mkdirSync, openSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ownFields } from './http-body.mjs';
import { isBrowserOwner } from './principal.mjs';

const DEADLINE = 5 * 60_000;
const HISTORY_BYTES = 2 * 1024 * 1024 - 1024; // Room for the HTTP response envelope.
const DIGITS = /^[1-9][0-9]{0,15}$/;
const name = isBrowserOwner;
const numericId = value => typeof value === 'string' && DIGITS.test(value);
const plainText = (text, max) => typeof text === 'string' && text.length <= max && text.isWellFormed() &&
  text.trim().length > 0 && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(text) &&
  !/\[manolo:/i.test(text);
const marked = row => `${row.text.trim()}\n\n[manolo:${row.marker}]`;
const view = row => row.status === 'done' ? { status: 'done', text: row.reply } : { status: row.status };
const invalid = (status, message) => Object.assign(new Error(message), { status });

function binding(identity) {
  const { agent, profile, owner, telegram } = identity ?? {};
  if ((!ownFields(identity, 'agent', 'profile', 'owner') && !ownFields(identity, 'agent', 'profile', 'owner', 'telegram')) ||
      !name(agent) || !name(owner) || typeof profile !== 'string' || !isAbsolute(profile) ||
      (Object.hasOwn(identity, 'telegram') && (!ownFields(telegram, 'bot', 'user') || !numericId(telegram.bot) || !numericId(telegram.user)))) {
    throw new Error('Invalid Infinitary binding');
  }
  if (realpathSync(profile) !== profile || !lstatSync(profile).isDirectory()) {
    throw new Error('Infinitary profile must be a canonical directory');
  }
  return { agent, profile, owner, ...(telegram === undefined ? {} : { telegram: { bot: telegram.bot, user: telegram.user } }) };
}

const within = (parent, candidate) => {
  const delta = relative(parent, candidate);
  return delta === '' || (!isAbsolute(delta) && delta !== '..' && !delta.startsWith(`..${sep}`));
};

function privateDatabase(state, profile) {
  if (typeof state !== 'string' || !isAbsolute(state) || within(state, profile) || within(profile, state)) {
    throw new Error('Infinitary state must be separate from the profile');
  }
  if (resolve(state) !== state || realpathSync(dirname(state)) !== dirname(state)) {
    throw new Error('Infinitary state must be a private canonical directory');
  }
  try { mkdirSync(state, { mode: 0o700 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const uid = process.getuid();
  const info = lstatSync(state);
  if (realpathSync(state) !== state || !info.isDirectory() || (info.mode & 0o7777) !== 0o700 || info.uid !== uid) {
    throw new Error('Infinitary state must be a private canonical directory');
  }
  const file = join(state, 'turns.sqlite');
  try { closeSync(openSync(file, 'wx', 0o600)); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  for (const suffix of ['', '-journal', '-wal', '-shm']) {
    const stat = lstatSync(file + suffix, { throwIfNoEntry: false });
    if (!stat && suffix !== '') continue;
    if (!stat?.isFile() || stat.nlink !== 1 || stat.uid !== uid || (stat.mode & 0o7777) !== 0o600) {
      throw new Error('Infinitary turn database is not private');
    }
  }
  return new DatabaseSync(file, { timeout: 1000 });
}

export function openInfinitaryTurns({ state, identity, axi, now = Date.now }) {
  const bound = binding(identity);
  const allowed = new Set([bound.owner, ...(bound.telegram ? [`telegram:${bound.telegram.user}`] : [])]);
  if (typeof axi?.send !== 'function' || typeof axi?.read !== 'function') throw new Error('Invalid Infinitary AXI');
  const db = privateDatabase(state, bound.profile);
  try {
    // SQLite commits the immutable fence before any external effect. No outbox or startup scan can dispatch it again.
    db.exec(`PRAGMA synchronous = FULL;
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS binding (id INTEGER PRIMARY KEY CHECK(id = 1), value TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS turns (
        seq INTEGER PRIMARY KEY, owner TEXT NOT NULL, client_id TEXT NOT NULL, session_id TEXT NOT NULL,
        text TEXT NOT NULL, marker TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'failed', 'done')),
        reply TEXT, UNIQUE(owner, client_id), CHECK((status = 'done') = (reply IS NOT NULL))
      ) STRICT;`);
    const serialized = JSON.stringify(bound);
    const stored = db.prepare('SELECT value FROM binding WHERE id = 1').get();
    if (!stored) {
      if (db.prepare('SELECT 1 FROM turns LIMIT 1').get()) throw new Error('Missing Infinitary state binding');
      db.prepare('INSERT INTO binding VALUES (1, ?)').run(serialized);
    } else if (stored.value !== serialized) {
      throw new Error('Infinitary state binding does not match');
    }
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS turns_one_pending ON turns(status) WHERE status = 'pending'; COMMIT;");

    const get = db.prepare('SELECT * FROM turns WHERE owner = ? AND client_id = ?');
    const occupied = db.prepare("SELECT 1 FROM turns WHERE status = 'pending'");
    const insert = db.prepare(`INSERT INTO turns(owner, client_id, session_id, text, marker, created_at) VALUES (?, ?, ?, ?, ?, ?)`);
    const finish = db.prepare("UPDATE turns SET status = ?, reply = ? WHERE seq = ? AND status = 'pending'");
    const expire = db.prepare("UPDATE turns SET status = 'failed' WHERE owner = ? AND status = 'pending' AND created_at <= ?");
    const expireHome = db.prepare("UPDATE turns SET status = 'failed' WHERE status = 'pending' AND created_at <= ?");
    const recent = db.prepare('SELECT * FROM turns WHERE owner = ? ORDER BY seq DESC LIMIT 30');
    const inFlight = new Map();
    const queuedHere = new Set();
    let closed = false;

    const expired = row => now() - row.created_at >= DEADLINE;
    const terminal = (row, status, reply = null) => {
      finish.run(status, reply, row.seq);
      return view(get.get(row.owner, row.client_id));
    };
    const cached = row => row.status === 'pending' && expired(row) ? terminal(row, 'failed') : view(row);

    const recheck = async row => {
      let evidence;
      let unavailable = false;
      try { evidence = await axi.read(marked(row)); }
      catch { unavailable = true; }
      if (closed) return undefined;
      if (expired(row)) return terminal(row, 'failed');
      // A transport error says nothing about whether stock accepted or completed the turn.
      if (unavailable || (ownFields(evidence, 'status') && evidence.status === 'pending')) {
        return view(get.get(row.owner, row.client_id));
      }
      if (ownFields(evidence, 'status', 'text') && evidence.status === 'done' && plainText(evidence.text, 16_000)) {
        return terminal(row, 'done', evidence.text);
      }
      return terminal(row, 'failed');
    };

    return {
      async submit({ owner, clientId, sessionId, text }) {
        if (closed) throw new Error('Infinitary turn store is closed');
        if (!allowed.has(owner)) throw invalid(403, 'Invalid Infinitary owner');
        if (!name(clientId) || !name(sessionId) || !plainText(text, 4000) || /^[\p{Cf}]*\//u.test(text.trimStart())) {
          throw invalid(400, 'Invalid Infinitary text turn');
        }
        // Stock attributes a reply to the latest outstanding ask. Hold one home-wide slot, not one per principal.
        // Time out an old fence and reserve the new one under the same write lock; never read its stock evidence here.
        db.exec('BEGIN IMMEDIATE');
        let reservation;
        let result;
        try {
          const current = get.get(owner, clientId);
          if (current) {
            result = current.session_id !== sessionId || current.text !== text ? { status: 'conflict' } : cached(current);
          } else {
            const createdAt = now();
            if (!Number.isSafeInteger(createdAt) || createdAt < 0 || createdAt > 8.64e15) throw new Error('Invalid turn clock');
            expireHome.run(createdAt - DEADLINE);
            if (occupied.get()) {
              result = { status: 'busy' };
            } else {
              const marker = randomUUID();
              const { lastInsertRowid } = insert.run(owner, clientId, sessionId, text, marker, createdAt);
              reservation = { marker, seq: lastInsertRowid, createdAt };
              result = { status: 'pending' };
            }
          }
          db.exec('COMMIT');
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
        if (reservation) {
          const { marker, seq, createdAt } = reservation;
          queuedHere.add(seq);
          setImmediate(async () => {
            try {
              if (!closed && now() - createdAt < DEADLINE && get.get(owner, clientId).status === 'pending') {
                await axi.send(marked({ text, marker }));
              }
            } catch { /* Lost or invalid ACK: only a later evidence read can settle the turn. */ }
            finally { queuedHere.delete(seq); }
          });
        }
        return result;
      },
      async status(owner, clientId) {
        if (closed || !allowed.has(owner) || !name(clientId)) return undefined;
        const row = get.get(owner, clientId);
        if (!row) return undefined;
        if (row.status !== 'pending' || expired(row) || queuedHere.has(row.seq)) return cached(row);
        if (!inFlight.has(row.seq)) {
          // Install the flight before invoking the adapter and never infer success from the send response.
          const pending = Promise.resolve().then(() => closed ? undefined : recheck(row)).finally(() => inFlight.delete(row.seq));
          inFlight.set(row.seq, pending);
        }
        return inFlight.get(row.seq);
      },
      async history(owner) {
        if (closed || !allowed.has(owner)) return [];
        expire.run(owner, now() - DEADLINE);
        let bytes = 2;
        const history = [];
        for (const row of recent.iterate(owner)) {
          const turn = { id: row.client_id, text: row.text, createdAt: new Date(row.created_at).toISOString(), status: row.status,
            ...(row.status === 'done' && { reply: row.reply }) };
          bytes += Buffer.byteLength(JSON.stringify(turn)) + 1;
          if (bytes > HISTORY_BYTES) break;
          history.push(turn);
        }
        return history.reverse();
      },
      close() {
        if (closed) return;
        closed = true;
        db.close();
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
