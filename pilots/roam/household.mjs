import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';

const MAX_BODY = 16 * 1024;
const MAX_TEXT = 4096;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FIELDS = { add: ['op', 'id', 'revision', 'text'], check: ['op', 'id', 'revision', 'item'] };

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
function parsePayload(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (value.op !== 'add' && value.op !== 'check') return null;
  const fields = FIELDS[value.op];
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

export async function startHousehold({ file, members, port = 0 } = {}) {
  if (typeof file !== 'string' || !file) throw new TypeError('file is required');
  if (!members || typeof members !== 'object' || Array.isArray(members)) throw new TypeError('members is required');

  const tokens = new Map();
  const names = new Set();
  for (const [name, token] of Object.entries(members)) {
    const badName = typeof name !== 'string' || !name || name.length > 128;
    const badToken = typeof token !== 'string' || !token || token.length > 1024 || tokens.has(token);
    if (badName || badToken) throw new TypeError('invalid members');
    tokens.set(token, name);
    names.add(name);
  }

  const db = new DatabaseSync(file);
  db.exec('PRAGMA busy_timeout = 2000');
  db.exec(`
    CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY CHECK (id = 1), revision INTEGER NOT NULL);
    INSERT OR IGNORE INTO state (id, revision) VALUES (1, 0);
    CREATE TABLE IF NOT EXISTS items (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, text TEXT NOT NULL, done INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS deliveries (member TEXT NOT NULL, request_id TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY (member, request_id));
    CREATE TABLE IF NOT EXISTS revocations (member TEXT PRIMARY KEY);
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

  const isRevoked = (name) => revokedStmt.get(name) !== undefined;
  const snapshot = () => ({
    revision: Number(getRevision.get().revision),
    items: listItems.all().map(({ id, text, done }) => ({ id, text, done: Boolean(done) })),
  });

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

  async function handle(req, res) {
    const match = /^Bearer ([^\s]+)$/i.exec(req.headers.authorization ?? '');
    const member = match && tokens.get(match[1]);
    if (!member) return drainFail(req, res, 401, 'unauthorized');
    if (isRevoked(member)) return drainFail(req, res, 403, 'revoked');
    if (req.url !== '/list') return drainFail(req, res, 404, 'not found');
    if (req.method === 'GET') {
      req.resume();
      return sendJson(res, 200, snapshot());
    }
    if (req.method !== 'POST') return drainFail(req, res, 405, 'method not allowed');

    // A client waiting to send its body now knows that initial admission has completed.
    if (req.headers.expect === '100-continue') res.writeContinue();
    const text = await readBody(req);
    if (text === null) return fail(res, 400, 'invalid payload');
    let payload;
    try {
      payload = parsePayload(JSON.parse(text));
    } catch {}
    if (!payload) return fail(res, 400, 'invalid payload');

    const result = mutation(member, payload);
    if (result.status !== 200) return fail(res, result.status, result.error);
    return sendJson(res, 200, result.body);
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
      server.listen(port, '127.0.0.1', resolve);
    });
  } catch (err) { db.close(); throw err; }

  const url = `http://127.0.0.1:${server.address().port}`;
  function revoke(name) {
    if (!names.has(name)) throw new Error('unknown member');
    revokeStmt.run(name);
  }
  let closing;
  async function close() {
    closing ??= new Promise((resolve, rejectClose) => {
      server.close((err) => (err ? rejectClose(err) : resolve()));
      server.closeAllConnections?.();
    }).then(() => db.close());
    return closing;
  }
  return { url, close, revoke };
}
