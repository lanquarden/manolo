// Offline, local filesystem only. Provisioning is test-only and never a recovery path.
import { randomBytes, randomUUID } from 'node:crypto';
import { closeSync, lstatSync, openSync, realpathSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { hash } from '../external/https.mjs';

const schema = `CREATE TABLE policy(id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL,
  body TEXT NOT NULL, digest TEXT NOT NULL) STRICT`;
const digest = (revision, body) => hash(JSON.stringify([revision, body]));
function check(ok) {
  if (!ok) throw Error('unavailable');
}
function identity(file) {
  const stat = lstatSync(file, { bigint: true });
  check(realpathSync(file) === file && stat.isFile() && stat.nlink === 1n && stat.size > 0n);
  return `${stat.dev}:${stat.ino}`;
}

export function provisionPolicy(file, home, epoch, shared) {
  closeSync(openSync(file, 'wx', 0o600));
  const db = new DatabaseSync(file);
  const site = randomUUID();
  try {
    const body = JSON.stringify({ site, home, epoch, shared: [...shared].sort(),
      key: randomBytes(32).toString('hex'), inventory: 0, ownership: 0, fingerprint: null,
      incarnation: 0, rules: [], observed: [] });
    db.exec(`PRAGMA synchronous=FULL; BEGIN IMMEDIATE; ${schema}`);
    db.prepare('INSERT INTO policy VALUES(1,1,?,?)').run(body, digest(1, body));
    db.exec('COMMIT');
    return { file, site, inode: identity(file) };
  } finally { db.close(); }
}

export function policyStore({ file, site, inode }, home, epoch) {
  let highest = 0;
  let previousDigest;
  // Open existing only. No fallback to a new ledger or a prior in-memory answer.
  return function transaction(work) {
    let db;
    try {
      check(identity(file) === inode);
      db = new DatabaseSync(pathToFileURL(file).href + '?mode=rw', { timeout: 500 });
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; BEGIN IMMEDIATE');
      check(identity(file) === inode && db.prepare('PRAGMA journal_mode').get().journal_mode === 'delete');
      const objects = db.prepare('SELECT sql FROM sqlite_schema').all();
      check(objects.length === 1 && objects[0].sql === schema && db.prepare('PRAGMA quick_check').get().quick_check === 'ok');
      const row = db.prepare('SELECT * FROM policy WHERE id=1').get();
      check(row && Number.isSafeInteger(row.revision) && row.revision >= highest && row.revision > 0);
      check(row.digest === digest(row.revision, row.body) && (row.revision !== highest || row.digest === previousDigest));
      const state = JSON.parse(row.body);
      check(state.site === site && state.home === home && state.epoch === epoch && /^[a-f0-9]{64}$/.test(state.key));
      highest = row.revision;
      previousDigest = row.digest;
      const next = work(state, row.revision);
      const body = JSON.stringify(state);
      const revision = next.revision;
      check(Number.isSafeInteger(revision) && revision >= row.revision);
      const checksum = digest(revision, body);
      if (revision !== row.revision) {
        check(db.prepare('UPDATE policy SET revision=?,body=?,digest=? WHERE id=1 AND revision=? AND digest=?')
          .run(revision, body, checksum, row.revision, row.digest).changes === 1);
      } else check(body === row.body);
      check(identity(file) === inode);
      db.exec('COMMIT');
      highest = revision;
      previousDigest = checksum;
      return next.result;
    } catch {
      if (db?.isTransaction) db.exec('ROLLBACK');
      throw Error('unavailable');
    } finally { db?.close(); }
  };
}
