// Offline server-only experiment. Contract and limits: ../../../docs/lead-enrollment.md
// Never accept this catalog, live state, clock or authenticated principal from a worker.
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual, types } from 'node:util';

const scopes = ['MD', 'Home Ops', 'Personal Brand'] as const;
export type Binding = Readonly<{
  scope: (typeof scopes)[number]; session: string; workspace: string; grid: string;
  provider: string; model: string; endpoint: string;
}>;
export type Route = Binding & { readonly conversation: string };
export type Live = Binding & Readonly<{
  home: string; owner: string; main: string; revision: string;
  private: boolean; member: boolean; operator: boolean;
}>;
export type Options = {
  path: string; home: string; ownerId: string; targets: readonly Binding[]; stock: readonly string[];
  now: () => number; owner: (principal: unknown) => string | null;
  live: (session: string) => Live | null;
};
export type Row = Readonly<{
  session: string; scope: Binding['scope']; generation: number;
  state: 'pending' | 'active' | 'withdrawn'; expires: number;
}>;
declare const brand: unique symbol;
export type Permit = { readonly [brand]: true };
export type Decision = { kind: 'stock' } | { kind: 'denied' } |
  { kind: 'target'; permit: Permit; binding: Binding; generation: number };

function check(ok: unknown): asserts ok {
  if (!ok) throw Error('Lead enrollment unavailable');
}
const text = (x: unknown) => typeof x === 'string' && x.length > 0 && x.length <= 512 && x.trim() === x && !x.includes('\0');
const hash = (x: unknown) => createHash('sha256').update(JSON.stringify(x)).digest('hex');
function sync<T>(x: T): T {
  if (types.isPromise(x)) { Promise.prototype.then.call(x, undefined, () => {}); check(false); }
  return x;
}
function snapshot<T extends object>(value: T): T {
  check(value && !types.isProxy(value) && Object.getPrototypeOf(value) === Object.prototype);
  check(Reflect.ownKeys(value).every(k => {
    const d = Object.getOwnPropertyDescriptor(value, k);
    return typeof k === 'string' && d?.enumerable && Object.hasOwn(d, 'value');
  }));
  return Object.freeze({ ...value });
}
const keys = ['endpoint', 'grid', 'model', 'provider', 'scope', 'session', 'workspace'] as const;
function catalog(options: Options) {
  check(Array.isArray(options.targets) && options.targets.length && Array.isArray(options.stock));
  const targets = new Map<string, Binding>();
  for (const supplied of options.targets) {
    const b = snapshot(supplied);
    check(Object.keys(b).length === keys.length && keys.every(k => Object.hasOwn(b, k) && text(b[k])) && scopes.includes(b.scope));
    const url = new URL(b.endpoint);
    check(b.endpoint === 'http://127.0.0.1:' + url.port + '/v1' && Number(url.port) > 0);
    check(!targets.has(b.session) && ![...targets.values()].some(t => t.scope === b.scope));
    targets.set(b.session, b);
  }
  const stock = new Set(options.stock);
  check(stock.size === options.stock.length && [...stock].every(id => text(id) && !targets.has(id)));
  return { targets, stock };
}

// Explicit first provisioning only. Opening a lost inventory must never create it.
export function initializeEnrollment(options: Options) { return create(options, true); }
export function openEnrollment(options: Options) { return create(options, false); }
function create(options: Options, init: boolean) {
  const { path, home, ownerId, now, owner, live } = options;
  const seal = path + '.seal';
  const { targets, stock } = catalog(options);
  check(text(home) && text(ownerId) && isAbsolute(path));
  const installed = hash([home, ownerId, [...targets.values()].map(b => Object.keys(b).sort().map(k => b[k as keyof Binding])), [...stock]]);
  if (init) {
    for (const file of [path, seal]) closeSync(openSync(file, 'wx', 0o600));
    const db = new DatabaseSync(path);
    try {
      db.exec('CREATE TABLE inventory(session TEXT PRIMARY KEY, generation INTEGER, state TEXT, issued INTEGER, expires INTEGER, revision TEXT) STRICT');
      for (const id of targets.keys()) db.prepare("INSERT INTO inventory VALUES(?,0,'pending',0,0,'')").run(id);
      db.exec('CREATE TABLE installation(id TEXT PRIMARY KEY) STRICT');
      db.prepare('INSERT INTO installation VALUES(?)').run(randomUUID());
      witness(db);
    } finally { db.close(); }
  }
  let closed = false, busy = false;
  const permits = new WeakMap<Permit, { binding: Binding; generation: number; stamp: string; at: number }>();
  function stamp(db: DatabaseSync) {
    return hash([installed, db.prepare('SELECT id FROM installation').all(), db.prepare('SELECT * FROM inventory ORDER BY session').all()]);
  }
  // Separate trusted witness. A torn update denies rather than certifying an old DB.
  function witness(db: DatabaseSync) {
    const fd = openSync(seal, 'r+');
    try { writeFileSync(fd, stamp(db)); fsyncSync(fd); } finally { closeSync(fd); }
  }
  function locked<T>(fn: (db: DatabaseSync, stamp: string) => T): T {
    check(!closed && !busy);
    busy = true;
    let db: DatabaseSync | undefined;
    try {
      for (const file of [path, seal]) {
        const info = lstatSync(file);
        check(info.isFile() && info.nlink === 1 && !(info.mode & 0o077));
      }
      db = new DatabaseSync(path);
      db.exec('PRAGMA synchronous=FULL; BEGIN IMMEDIATE');
      const before = stamp(db);
      check(readFileSync(seal, 'utf8') === before);
      const result = fn(db, before);
      if (stamp(db) !== before) witness(db);
      db.exec('COMMIT');
      return result;
    } finally {
      try { db?.close(); } finally { busy = false; }
    }
  }
  function principal(actor: unknown) { check(sync(owner(actor)) === ownerId); }
  function clock() { const n = sync(now()); check(Number.isSafeInteger(n) && n >= 0); return n; }
  function current(binding: Binding) {
    const proof = sync(live(binding.session));
    check(proof);
    const state = snapshot(proof);
    check(text(state.revision) && isDeepStrictEqual(state, { ...binding, home, owner: ownerId,
      main: '1', revision: state.revision, private: true, member: true, operator: true }));
    return state.revision;
  }
  function get(db: DatabaseSync, session: string) {
    const binding = targets.get(session);
    check(binding);
    const row = db.prepare('SELECT * FROM inventory WHERE session=?').get(session) as
      { generation: number; state: Row['state']; issued: number; expires: number; revision: string } | undefined;
    check(row && Number.isSafeInteger(row.generation));
    return { binding, row };
  }
  function describe(db: DatabaseSync, session: string): Row {
    const { binding, row } = get(db, session);
    return Object.freeze({ session, scope: binding.scope, generation: row.generation, state: row.state, expires: row.expires });
  }
  function change(actor: unknown, session: string, generation: number, active: boolean, expires: number) {
    return locked(db => {
      principal(actor);
      const { binding, row } = get(db, session);
      check(row.generation === generation && Number.isSafeInteger(generation + 1));
      const revision = active ? current(binding) : '';
      const issued = clock();
      if (active) check(Number.isSafeInteger(expires) && expires > issued && expires - issued <= 3600000);
      else check(row.state === 'active');
      check(db.prepare('UPDATE inventory SET generation=generation+1,state=?,issued=?,expires=?,revision=? WHERE session=? AND generation=?')
        .run(active ? 'active' : 'withdrawn', issued, expires, revision, session, generation).changes === 1);
      return describe(db, session);
    });
  }
  function active(db: DatabaseSync, session: string) {
    const { binding, row } = get(db, session);
    check(row.state === 'active' && current(binding) === row.revision);
    const at = clock();
    check(at >= row.issued && at < row.expires);
    return { binding, generation: row.generation, at };
  }
  return Object.freeze({
    inventory(actor: unknown) {
      return locked(db => { principal(actor); return [...targets.keys()].map(id => describe(db, id)); });
    },
    enroll: (actor: unknown, id: string, generation: number, expires: number) => change(actor, id, generation, true, expires),
    withdraw: (actor: unknown, id: string, generation: number) => change(actor, id, generation, false, 0),
    prepare(session: string, conversation: string): Decision {
      if (closed || !text(conversation)) return { kind: 'denied' };
      if (stock.has(session)) return { kind: 'stock' };
      if (!targets.has(session) || conversation !== '1') return { kind: 'denied' };
      try {
        return locked((db, stamp) => {
          const info = active(db, session);
          const permit = Object.freeze({}) as Permit;
          permits.set(permit, { ...info, stamp });
          return { kind: 'target', permit, binding: info.binding, generation: info.generation } as const;
        });
      } catch { return { kind: 'denied' }; }
    },
    dispatch<T>(permit: Permit, route: Route, start: () => T): T {
      const pin = permits.get(permit);
      permits.delete(permit);
      check(pin && isDeepStrictEqual(snapshot(route), { ...pin.binding, conversation: '1' }));
      return locked((db, stamp) => {
        check(pin.stamp === stamp);
        const info = active(db, pin.binding.session);
        check(info.generation === pin.generation && info.at >= pin.at && info.at - pin.at < 5000);
        return start();
      });
    },
    close() { check(!busy); closed = true; },
  });
}
