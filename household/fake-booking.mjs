// A separate, durable fake booking destination. It owns its own SQLite file and deduplicates by idempotency key.
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';

export function createFakeBooking({ file, now = () => Date.now(), failAfterCommit = 0 } = {}) {
  if (typeof file !== 'string' || !file) throw new TypeError('file is required');
  const db = new DatabaseSync(file);
  db.exec('PRAGMA busy_timeout = 2000');
  db.exec(`
    CREATE TABLE IF NOT EXISTS effects (
      idempotency_key TEXT PRIMARY KEY,
      receipt_id TEXT NOT NULL,
      date TEXT NOT NULL,
      request_id TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
  `);

  let failRemaining = failAfterCommit;
  const findEffect = db.prepare('SELECT * FROM effects WHERE idempotency_key = ?');
  const insertEffect = db.prepare(
    'INSERT INTO effects (idempotency_key, receipt_id, date, request_id, created_at) VALUES (?, ?, ?, ?, ?)',
  );

  function receiptOf(row) {
    return {
      receiptId: row.receipt_id,
      effectId: row.idempotency_key,
      date: row.date,
      requestId: row.request_id,
      committedAt: Number(row.created_at),
    };
  }

  return {
    async book({ idempotencyKey, requestId, date }) {
      db.exec('BEGIN IMMEDIATE');
      try {
        if (findEffect.get(idempotencyKey) === undefined) {
          insertEffect.run(idempotencyKey, randomUUID(), date, requestId, now());
        }
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
      // The destination committed above; the reply is what was lost.
      if (failRemaining > 0) {
        failRemaining -= 1;
        throw new Error('lost reply');
      }
      return receiptOf(findEffect.get(idempotencyKey));
    },
    lookup(idempotencyKey) {
      const row = findEffect.get(idempotencyKey);
      return row === undefined ? null : receiptOf(row);
    },
    effects() {
      return db
        .prepare('SELECT * FROM effects ORDER BY rowid')
        .all()
        .map(receiptOf);
    },
    failNextReply() {
      failRemaining += 1;
    },
    close() {
      db.close();
    },
  };
}
