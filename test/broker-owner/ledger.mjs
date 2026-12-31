// Test-only continuity model. The witness represents an independent trust domain.
import { existsSync, lstatSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const snapshot = (db) => JSON.stringify([
  db.prepare('PRAGMA user_version').get(),
  db.prepare('SELECT * FROM requests ORDER BY trace').all(),
  db.prepare('SELECT * FROM audit ORDER BY seq').all(),
]);

export function provision(path) {
  if (existsSync(path)) throw Error('already provisioned');
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA user_version = 1;
    PRAGMA synchronous = FULL;
    CREATE TABLE requests(trace INTEGER PRIMARY KEY, scope TEXT NOT NULL, generation INTEGER NOT NULL,
      expires INTEGER NOT NULL, stage TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0,
      UNIQUE (scope, generation)) STRICT;
    CREATE TABLE audit(seq INTEGER PRIMARY KEY, trace INTEGER NOT NULL REFERENCES requests(trace),
      actor TEXT NOT NULL, disposition TEXT NOT NULL) STRICT;`);
  let checkpoint = snapshot(db);
  db.close();
  let writer, pending;
  return {
    available: true,
    failNextPublish: false,
    acquire() {
      if (!this.available || writer || pending) throw Error('continuity unavailable');
      return writer = Symbol();
    },
    check(lease, actual) {
      if (!this.available || writer !== lease || pending || checkpoint !== actual) throw Error('continuity unavailable');
    },
    reserve(lease, prior) {
      this.check(lease, prior);
      pending = lease;
    },
    publish(lease, next) {
      if (!this.available || writer !== lease || pending !== lease) throw Error('ambiguous commitment');
      if (this.failNextPublish) {
        this.failNextPublish = false;
        throw Error('ambiguous commitment');
      }
      checkpoint = next;
      pending = undefined;
    },
    release(lease) { if (lease === writer) writer = undefined; },
  };
}

function identity(path) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1) throw Error('history path refused');
  return `${stat.dev}:${stat.ino}`;
}

export function openLedger(path, witness) {
  const lease = witness.acquire();
  let db, inode;
  let open = true;
  function close() {
    if (!open) return;
    open = false;
    try { db?.close(); } finally { witness.release(lease); }
  }
  function check() {
    if (!open) throw Error('writer stopped');
    try {
      if (identity(path) !== inode) throw Error('history path changed');
      witness.check(lease, snapshot(db));
    }
    catch (error) { close(); throw error; }
  }
  function change(write) {
    check();
    const prior = snapshot(db);
    try {
      witness.reserve(lease, prior);
      db.exec('BEGIN IMMEDIATE');
      const answer = write();
      db.exec('COMMIT');
      witness.publish(lease, snapshot(db));
      return answer;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      close();
      throw error;
    }
  }
  const audit = (trace, actor, stage) =>
    db.prepare('INSERT INTO audit (trace, actor, disposition) VALUES (?, ?, ?)').run(trace, actor, stage);
  function transition(trace, from, to, actor) {
    const changed = db.prepare('UPDATE requests SET stage = ? WHERE trace = ? AND stage = ?').run(to, trace, from);
    if (changed.changes !== 1) throw Error('invalid transition');
    audit(trace, actor, to);
  }
  try {
    if (!existsSync(path)) throw Error('history absent');
    inode = identity(path);
    db = new DatabaseSync(path);
    if (db.prepare('PRAGMA user_version').get().user_version !== 1)
      throw Error('history format refused');
    db.exec('PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON');
    check();
    // Unknown is global: restoring authority requires independent reconciliation, not a new generation.
    const interrupted = db.prepare("SELECT trace, stage FROM requests WHERE stage IN ('pending', 'consumed', 'dispatched')").all();
    if (interrupted.length) change(() => {
      for (const { trace, stage } of interrupted) {
        transition(trace, stage, stage === 'pending' ? 'retired' : 'unknown', 'broker');
      }
    });
  } catch (error) { close(); throw error; }
  return {
    close,
    ready() {
      check();
      return !db.prepare("SELECT 1 FROM requests WHERE stage = 'unknown' LIMIT 1").get();
    },
    find(scope, generation) {
      check();
      return db.prepare('SELECT * FROM requests WHERE scope = ? AND generation = ?').get(scope, generation);
    },
    propose(scope, generation, expires) {
      return change(() => {
        const { changes, lastInsertRowid } = db.prepare(`INSERT INTO requests(scope, generation, expires, stage)
          SELECT ?, ?, ?, 'pending' WHERE NOT EXISTS (
            SELECT 1 FROM requests WHERE scope = ? AND (expires > ? OR stage IN ('consumed', 'dispatched'))
          ) ON CONFLICT(scope, generation) DO NOTHING`).run(scope, generation, expires, scope, expires - 30);
        if (changes) {
          audit(lastInsertRowid, 'proposer', 'pending');
          return lastInsertRowid;
        }
      });
    },
    transition(trace, from, to, actor = 'broker') { change(() => transition(trace, from, to, actor)); },
    revoke(trace) {
      change(() => {
        const row = db.prepare('SELECT stage, revoked FROM requests WHERE trace = ?').get(trace);
        if (row?.stage === 'pending') transition(trace, 'pending', 'revoked', 'owner');
        if (row && !row.revoked && ['consumed', 'dispatched'].includes(row.stage)) {
          db.prepare('UPDATE requests SET revoked = 1 WHERE trace = ?').run(trace);
          audit(trace, 'owner', 'revoked');
        }
      });
    },
  };
}
