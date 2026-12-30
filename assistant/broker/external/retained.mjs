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

// Exact status-v1 ledger format 2. This service never creates or repairs tables, site or
// audit history. Neither a valid header nor quick_check proves continuity.
export const tables = [
  'CREATE TABLE site (id INTEGER PRIMARY KEY CHECK(id=1), digest TEXT NOT NULL, counter INTEGER, boot TEXT, audit_head INTEGER NOT NULL)',
  'CREATE TABLE requests (key TEXT PRIMARY KEY, expires INTEGER NOT NULL, state TEXT NOT NULL, trace TEXT NOT NULL UNIQUE)',
  'CREATE TABLE audit (seq INTEGER PRIMARY KEY, at INTEGER, actor TEXT, event TEXT, trace TEXT)',
];
export function verify(db, digest) {
  check(db.prepare('PRAGMA user_version').get().user_version === 2);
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
  const head = site[0].audit_head;
  check(Number.isSafeInteger(head) && head >= 1);
  replay(db, head);
  return head;
}

// Only durable events define the fence. Observations never change it, and
// repeated reads/challenges are valid; reusing any transition is not.
function replay(db, head) {
  const states = new Map();
  const retiring = new Set();
  let seq = 0,
    booted = false,
    blocked = false,
    current,
    running;
  for (const row of db.prepare('SELECT * FROM audit ORDER BY seq').iterate()) {
    const { actor, event, trace } = row;
    check(row.seq === ++seq && Number.isSafeInteger(row.at) && row.at > 0);
    if (seq === 1) {
      check(trace === null && actor === 'broker' && event === 'provisioned');
      continue;
    }
    if (trace === null) {
      if (actor === 'broker' && event === 'started') {
        // Recovery emits unknown before starting a new boot; only unspent
        // work is implicitly retired by the boot transaction.
        check(!running);
        current = undefined;
        for (const id of retiring) states.set(id, 'retired');
        retiring.clear();
        booted = true;
      } else check(booted && event === 'denied' && ['owner', 'workload'].includes(actor));
      continue;
    }
    check(booted && typeof trace === 'string' && /^[a-f0-9-]{36}$/.test(trace));
    if (event !== 'requested' && event !== 'too-late') check(trace === current);
    const prior = states.get(trace);
    const authorized = actor === 'today' || actor === 'owner';
    const unspent = retiring.has(trace);
    switch (event) {
      case 'requested':
        check(actor === 'workload' && !prior && !blocked);
        current = trace;
        states.set(trace, 'pending');
        retiring.add(trace);
        break;
      case 'reviewed':
        check(actor === 'today' && (unspent || prior === 'consumed'));
        if (prior === 'pending') states.set(trace, 'reviewed');
        break;
      case 'intent':
        check(actor === 'today' && prior === 'reviewed');
        states.set(trace, 'intent');
        break;
      case 'challenge':
        check(actor === 'owner' && ['intent', 'challenged'].includes(prior));
        states.set(trace, 'challenged');
        break;
      case 'approved':
        check(actor === 'owner' && prior === 'challenged');
        states.set(trace, 'approved');
        break;
      case 'consumed':
        check(actor === 'workload' && prior === 'approved' && !blocked);
        retiring.delete(trace);
        states.set(trace, 'consumed');
        blocked = true;
        running = trace;
        break;
      case 'dispatched':
        check(actor === 'broker' && prior === 'consumed');
        states.set(trace, 'dispatched');
        break;
      case 'revoked':
        check(authorized && (unspent || prior === 'consumed'));
        if (prior === 'consumed') {
          blocked = false;
          running = undefined;
        }
        retiring.delete(trace);
        states.set(trace, 'revoked');
        break;
      case 'failed':
      case 'succeeded':
      case 'unknown':
        check(actor === 'broker' && (prior === 'dispatched' || (prior === 'consumed' && event !== 'succeeded')));
        running = undefined;
        blocked = event === 'unknown';
        states.set(trace, blocked ? 'unknown' : 'finished');
        break;
      case 'inspected':
        check(authorized && (unspent || prior === 'consumed' || (actor === 'owner' && prior === 'dispatched')));
        break;
      case 'too-late':
        check(authorized && ['dispatched', 'finished', 'unknown'].includes(prior));
        break;
      default:
        check(false);
    }
  }
  check(seq === head);
  for (const { trace, state, key, expires } of db.prepare('SELECT * FROM requests').iterate()) {
    const expected = states.get(trace);
    check(
      expected &&
        state === (expected === 'challenged' ? 'intent' : expected) &&
        typeof key === 'string' &&
        /^[a-f0-9]{64}$/.test(key) &&
        Number.isSafeInteger(expires) &&
        expires > 0,
    );
    states.delete(trace);
  }
  check(states.size === 0);
}
