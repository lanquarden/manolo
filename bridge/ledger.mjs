import { createHmac } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

function requireId(value) {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError('Expected a nonempty identifier');
}

/**
 * Synchronous, at-most-once ledger. Keep the same private SQLite path and
 * random 32-byte Buffer key across restarts. On errors, stop dispatch.
 *
 * claim({chat,sender,id}) commits before returning an opaque ticket. Null
 * means duplicate or busy chat; do not dispatch. Claimed, submitted and
 * uncertain block that chat indefinitely, including after a crash.
 * mark(ticket, status[, outgoingId]) advances submitted -> sent -> delivered,
 * or records uncertain on failure or noReply for an intentional non-send.
 * Only confirmed delivery can resolve uncertainty. Stale updates return false.
 * Supply outgoingId with sent to enable receipt(chat, outgoingId), which
 * returns true only for the first matching sent -> delivered transition.
 * close() releases the connection. No content, raw IDs or retry queue persist.
 */
export function openLedger({ path, key, deferred = false }) {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new TypeError('Expected a 32-byte ledger key');
  requireId(path);
  const secret = Buffer.from(key);
  const digest = (...parts) => createHmac('sha256', secret).update(JSON.stringify(parts)).digest('hex');
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS ledger_key (singleton INTEGER PRIMARY KEY CHECK(singleton = 1), tag TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS messages (
        ticket TEXT PRIMARY KEY NOT NULL,
        chat TEXT NOT NULL,
        status TEXT NOT NULL,
        outgoing TEXT,
        UNIQUE(chat, outgoing)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS busy_chat ON messages(chat)
        WHERE status IN ('claimed', 'submitted', 'uncertain');
    `);
    const tag = digest('ledger-key-v1');
    db.prepare('INSERT INTO ledger_key VALUES (1, ?) ON CONFLICT DO NOTHING').run(tag);
    if (db.prepare('SELECT tag FROM ledger_key WHERE singleton = 1').get()?.tag !== tag) {
      throw new Error('Ledger key mismatch');
    }

    // Both dedup and chat exclusion are enforced by the same atomic insert.
    const insert = db.prepare(`INSERT INTO messages(ticket, chat, status)
      VALUES (?, ?, 'claimed') ON CONFLICT DO NOTHING`);
    const transitions = new Map([
      ['submitted', ['claimed']],
      ['sent', ['claimed', 'submitted']],
      ['delivered', ['claimed', 'submitted', 'uncertain', 'sent']],
      ['uncertain', ['claimed', 'submitted']],
      ['noReply', ['claimed', 'submitted']],
    ]);
    const updates = new Map();
    for (const [status, from] of transitions) {
      const slots = from.map(() => '?').join(', ');
      updates.set(status, db.prepare(`UPDATE messages SET status = ?, outgoing = coalesce(?, outgoing)
        WHERE ticket = ? AND status IN (${slots})`));
    }
    const deliver = db.prepare(`UPDATE messages SET status = 'delivered'
      WHERE chat = ? AND outgoing = ? AND status = 'sent'`);
    const unresolved = db.prepare("SELECT count(*) AS n FROM messages WHERE status IN ('claimed','submitted','uncertain')");
    // Separate opt-in: the acknowledgment and its origin become durable in
    // one transaction. A result uses the ordinary busy-chat and receipt fences.
    let returns;
    if (deferred) {
      if (!path.startsWith('/')) throw Error('Persistent ledger required');
      db.exec(`CREATE TABLE IF NOT EXISTS personal_origins (
        ticket TEXT PRIMARY KEY, initiative TEXT NOT NULL UNIQUE, pin TEXT NOT NULL, expires INTEGER NOT NULL
      ) WITHOUT ROWID`);
      const record = db.prepare('INSERT INTO personal_origins VALUES (?,?,?,?)');
      const sent = db.prepare(`UPDATE messages SET status='sent',outgoing=?
        WHERE ticket=? AND chat=? AND status='submitted'`);
      const lookup = db.prepare(`SELECT pin,expires,outgoing FROM personal_origins JOIN messages USING(ticket)
        WHERE ticket=? AND chat=? AND status IN ('sent','delivered') AND outgoing IS NOT NULL`);
      const used = db.prepare('SELECT 1 FROM messages WHERE ticket=?');
      const pin = (scope, outgoing, expires) => digest('personal-origin-v1', scope, outgoing, expires);
      const result = ticket => digest('personal-result-v1', ticket);
      function matches(ticket, chat, scope) {
        const row = lookup.get(ticket, digest('chat', chat));
        return !!row && row.expires > Date.now() && row.pin === pin(scope, row.outgoing, row.expires);
      }
      returns = {
        acknowledge(ticket, chat, scope, initiative, outgoingId) {
          requireId(outgoingId);
          const outgoing = digest('outgoing', outgoingId), expires = Date.now() + 300000;
          db.exec('BEGIN IMMEDIATE');
          try {
            if (sent.run(outgoing, ticket, digest('chat', chat)).changes !== 1) throw Error('Missing submission');
            record.run(ticket, digest('initiative', initiative), pin(scope, outgoing, expires), expires);
            db.exec('COMMIT');
          } catch (error) { db.exec('ROLLBACK'); throw error; }
        },
        matches,
        available: (ticket, chat, scope) => matches(ticket, chat, scope) && !used.get(result(ticket)),
        claim(ticket, chat, scope) {
          const id = result(ticket);
          return matches(ticket, chat, scope) && insert.run(id, digest('chat', chat)).changes ? id : null;
        },
      };
    }
    return {
      ...(returns && { returns }),
      unresolved: () => unresolved.get().n,
      claim({ chat, sender, id }) {
        [chat, sender, id].forEach(requireId);
        const ticket = digest('event', chat, sender, id);
        return insert.run(ticket, digest('chat', chat)).changes ? ticket : null;
      },
      mark(ticket, status, outgoingId) {
        const from = transitions.get(status);
        if (!from) throw new TypeError('Invalid ledger status');
        let outgoing = null;
        if (outgoingId !== undefined) {
          if (status !== 'sent') throw new TypeError('Outgoing ID requires sent status');
          requireId(outgoingId);
          outgoing = digest('outgoing', outgoingId);
        }
        return updates.get(status).run(status, outgoing, ticket, ...from).changes === 1;
      },
      receipt(chat, outgoingId) {
        requireId(chat);
        requireId(outgoingId);
        return deliver.run(digest('chat', chat), digest('outgoing', outgoingId)).changes === 1;
      },
      close() {
        if (db.isOpen) db.close();
        secret.fill(0);
      },
    };
  } catch (error) {
    db.close();
    secret.fill(0);
    throw error;
  }
}
