import { accessSync, constants, fstatSync, lstatSync, openSync, realpathSync } from 'node:fs';
import { dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { check } from './protocol.mjs';

// flock(1) locks the *open file description*. Keep both descriptors in
// supervisor AND child until exit, including across abrupt parent death.
export function lock(path, directory = false) {
  check(realpathSync(path) === path);
  const fd = openSync(
    path,
    constants.O_NOFOLLOW |
      constants.O_NONBLOCK |
      (directory ? constants.O_RDONLY | constants.O_DIRECTORY : constants.O_RDWR),
  );
  check(
    spawnSync('/usr/bin/flock', ['-xn', '3'], {
      env: {},
      stdio: ['ignore', 'ignore', 'ignore', fd],
      timeout: 1000,
    }).status === 0,
  );
  return fd;
}

export function retained(file, fd) {
  accessSync(file, constants.R_OK | constants.W_OK);
  accessSync(dirname(file), constants.W_OK | constants.X_OK);
  const prior = fstatSync(fd, { bigint: true });
  const actual = lstatSync(file, { bigint: true });
  return (
    actual.isFile() &&
    actual.nlink === 1n &&
    actual.size > 0n &&
    actual.dev === prior.dev &&
    actual.ino === prior.ino &&
    realpathSync(file) === file
  );
}

// Exact v1 schema. This service never creates or repairs tables, site or
// audit history. Neither a valid header nor quick_check proves continuity.
export const tables = [
  'CREATE TABLE site (id INTEGER PRIMARY KEY CHECK(id=1), digest TEXT NOT NULL, counter INTEGER, boot TEXT)',
  'CREATE TABLE requests (key TEXT PRIMARY KEY, expires INTEGER NOT NULL, state TEXT NOT NULL, trace TEXT NOT NULL)',
  'CREATE TABLE audit (seq INTEGER PRIMARY KEY, at INTEGER, actor TEXT, event TEXT, trace TEXT)',
];
export function verify(db, digest) {
  const schema = db.prepare(`SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL`).all();
  check(schema.length === tables.length && tables.every((sql) => schema.some((r) => r.sql === sql)));
  check(db.prepare('PRAGMA quick_check(1)').get().quick_check === 'ok');
  const site = db.prepare('SELECT * FROM site').all();
  check(
    site.length === 1 &&
      site[0].id === 1 &&
      site[0].digest === digest &&
      Number.isSafeInteger(site[0].counter) &&
      site[0].counter >= 0 &&
      !!site[0].boot,
  );
  const { first, last, count } = db.prepare('SELECT min(seq) first,max(seq) last,count(*) count FROM audit').get();
  check(
    first === 1 &&
      last === count &&
      db
        .prepare("SELECT 1 FROM audit WHERE seq=1 AND actor='broker' AND event IN ('started','provisioned')")
        .get(),
  );
  check(
    !db
      .prepare(
        `SELECT 1 FROM requests WHERE state NOT IN ('pending','reviewed','intent','approved','consumed','dispatched','revoked','retired','finished','unknown') LIMIT 1`,
      )
      .get(),
  );
  check(
    !db.prepare(`SELECT trace FROM requests EXCEPT SELECT trace FROM audit WHERE event='requested' LIMIT 1`).get(),
  );
  check(
    !db.prepare(`SELECT trace FROM audit WHERE event='requested' EXCEPT SELECT trace FROM requests LIMIT 1`).get(),
  );
  return last;
}
