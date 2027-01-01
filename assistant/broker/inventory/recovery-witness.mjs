// Offline model: this file lives outside the simulated restored decision db.
// A trusted harness owns both paths. It never restores the witness with the db.
import { closeSync, lstatSync, openSync, realpathSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

function check(ok) { if (!ok) throw Error('unavailable'); }
function identity(file) {
  const s = lstatSync(file, { bigint: true });
  check(realpathSync(file) === file && s.isFile() && s.nlink === 1n);
  return `${s.dev}:${s.ino}`;
}
const open = file => new DatabaseSync(pathToFileURL(file).href + '?mode=rw', { timeout: 500 });
const schema = `CREATE TABLE decision(id INTEGER PRIMARY KEY CHECK(id=1), scope TEXT NOT NULL,
  writer INTEGER NOT NULL, state TEXT NOT NULL) STRICT`;
const states = new Set(['ready', 'review', 'denied', 'spent', 'dispatch', 'done', 'retired', 'unknown']);
const issued = new WeakMap();
function row(db) {
  const found = db.prepare('SELECT scope,writer,state FROM decision WHERE id=1').get();
  check(found && Number.isSafeInteger(found.writer) && found.writer >= 0 && states.has(found.state));
  return found;
}
function initialize(file, scope) {
  closeSync(openSync(file, 'wx', 0o600));
  const db = open(file);
  try {
    db.exec(`PRAGMA synchronous=FULL; ${schema}`);
    db.prepare('INSERT INTO decision VALUES(1,?,0,?)').run(scope, 'ready');
    return identity(file);
  } finally { db.close(); }
}
export function initializeRecovery(file, witness, scope) {
  const local = initialize(file, scope), protectedInode = initialize(witness, scope);
  const binding = Object.freeze({});
  issued.set(binding, { file, local, witness, protectedInode, scope });
  return binding;
}

// Witness first, decision second. A crash or error between commits makes the
// pair disagree and quarantines it. Never heal the witness from local state.
export function openRecovery(binding, file, scope) {
  const pin = issued.get(binding);
  check(pin?.file === file && pin.scope === scope);
  let writer, closed = false;
  function readBoth(fn) {
    check(!closed && identity(file) === pin.local && identity(pin.witness) === pin.protectedInode);
    const authority = open(pin.witness);
    let local;
    try {
      authority.exec('PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; BEGIN IMMEDIATE');
      local = open(file);
      local.exec('PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; BEGIN IMMEDIATE');
      const a = row(authority), b = row(local);
      check(a.scope === scope && b.scope === scope && a.writer === b.writer && a.state === b.state &&
        (writer === undefined || a.writer === writer));
      const next = fn(a);
      if (next) {
        check(Number.isSafeInteger(next.writer) && states.has(next.state));
        for (const db of [authority, local]) {
          check(db.prepare('UPDATE decision SET writer=?,state=? WHERE id=1 AND writer=? AND state=?')
            .run(next.writer, next.state, a.writer, a.state).changes === 1);
        }
        check(identity(file) === pin.local && identity(pin.witness) === pin.protectedInode);
      }
      if (next) {
        authority.exec('COMMIT');
        local.exec('COMMIT');
      }
      return next ?? a;
    } catch { throw Error('unavailable'); }
    finally { local?.close(); authority.close(); }
  }
  writer = readBoth(a => ({ writer: a.writer + 1,
    state: a.state === 'review' ? 'retired' : ['spent', 'dispatch'].includes(a.state) ? 'unknown' : a.state })).writer;
  return {
    state: () => readBoth(() => undefined).state,
    step(from, to) { readBoth(a => { check(a.state === from); return { writer, state: to }; }); },
    confirm(expected, work) {
      readBoth(a => { check(a.state === expected); work(); });
    },
    close() { closed = true; },
  };
}
