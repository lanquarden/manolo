import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { initializeEnrollment, openEnrollment } from '../../assistant/kurowire/managed/lead-enrollment.ts';

const owner = Symbol('owner');
const targets = ['MD', 'Home Ops', 'Personal Brand'].map((scope, i) => ({
  scope, session: 'session' + i, workspace: 'project' + i, grid: 'grid' + i,
  provider: 'provider', model: 'model', endpoint: 'http://127.0.0.1:4123/v1',
}));
const target = targets[0], id = target.session;
const route = { ...target, conversation: '1' };
function fixture(t) {
  const dir = mkdtempSync('/tmp/enroll.');
  t.after(() => rmSync(dir, { recursive: true }));
  const clock = { time: 100 };
  const evidence = targets.map(b => ({ ...b, private: true, member: true, operator: true,
    owner: 'owner', home: 'home', main: '1', revision: 'r1' }));
  const opts = { path: join(dir, 'inventory'), targets, stock: ['stock'], ownerId: 'owner', home: 'home',
    owner: actor => actor === owner ? 'owner' : null, now: () => clock.time,
    live: session => evidence[targets.findIndex(t => t.session === session)] };
  const db = initializeEnrollment(opts);
  return { db, opts, clock, evidence, prepare: () => db.prepare(id, '1') };
}

test('exact catalog, canonical loopback, stock only by positive classification', t => {
  const { db, opts, prepare } = fixture(t);
  const { grid, model, ...rest } = target;
  for (const bad of [rest, { ...rest, 'grid,model': 'wrong' }, { ...target, model: true },
    { ...target, scope: 'lead' }, { ...target, workspace: '' }, { ...target, extra: true },
    ...['http://127x0x0x1:4123/v1', 'https://127.0.0.1:4123/v1', 'http://127.0.0.1:65536/v1',
      'http://127.0.0.1:0/v1', 'http://127.0.0.1:4123/v1?a', 'http://127.0.0.1:4123@localhost/v1']
      .map(endpoint => ({ ...target, endpoint }))]) {
    assert.throws(() => openEnrollment({ ...opts, targets: [bad] }));
  }
  for (const bad of [{ targets: [] }, { targets: null }, { targets: [target, target] }, { stock: [id] }])
    assert.throws(() => openEnrollment({ ...opts, ...bad }));
  assert.equal(prepare().kind, 'denied');
  assert.equal(db.prepare('unknown', '1').kind, 'denied');
  assert.equal(db.prepare('stock', '1').kind, 'stock');
  assert.throws(() => initializeEnrollment(opts));
});

test('all three private scopes: exact one-shot route, independent generation and owner-only withdrawal', t => {
  const { db, opts } = fixture(t);
  assert.throws(() => db.inventory(Symbol('owner')));
  assert.throws(() => db.enroll({ owner: true }, id, 0, 1000));
  assert.deepEqual(db.inventory(owner).map(r => r.scope), targets.map(b => b.scope));
  for (const binding of targets) {
    const { session } = binding;
    db.enroll(owner, session, 0, 10000);
    const p = db.prepare(session, '1');
    assert.equal(p.kind, 'target');
    assert.deepEqual(p.binding, binding);
    const r = { ...binding, conversation: '1' };
    let starts = 0;
    const start = () => ++starts;
    assert.throws(() => db.dispatch({ ...p.permit }, r, start));
    assert.throws(() => openEnrollment(opts).dispatch(p.permit, r, start));
    assert.equal(db.dispatch(p.permit, r, start), 1);
    assert.throws(() => db.dispatch(p.permit, r, start));
    for (const field of Object.keys(r)) {
      const retry = db.prepare(session, '1');
      assert.throws(() => db.dispatch(retry.permit, { ...r, [field]: 'other' }, start));
      assert.throws(() => db.dispatch(retry.permit, r, start));
    }
    assert.equal(starts, 1);
    const late = db.prepare(session, '1');
    assert.throws(() => db.withdraw({}, session, 1));
    assert.throws(() => db.withdraw(owner, session, 0));
    const second = openEnrollment(opts);
    second.withdraw(owner, session, 1);
    assert.equal(db.prepare(session, '1').kind, 'denied');
    assert.throws(() => db.enroll(owner, session, 1, 20000));
    second.enroll(owner, session, 2, 20000);
    assert.throws(() => db.dispatch(late.permit, r, start));
    assert.equal(db.prepare(session, '1').generation, 3);
  }
});

test('loss of any predicate, expiry, retry and thrown synchronous start burn authorization', t => {
  const { db, clock, evidence: [live], prepare } = fixture(t);
  assert.throws(() => db.enroll(owner, id, 0, 100));
  assert.throws(() => db.enroll(owner, id, 0, 3600101));
  db.enroll(owner, id, 0, 9000);
  for (const c of ['', '01', '2', 1, undefined]) assert.equal(db.prepare(id, c).kind, 'denied');
  let starts = 0;
  for (const key of Object.keys(live)) {
    const pin = prepare(), old = live[key];
    live[key] = typeof old === 'boolean' ? false : 'wrong';
    assert.equal(prepare().kind, 'denied');
    assert.throws(() => db.dispatch(pin.permit, route, () => starts++));
    live[key] = old;
    assert.throws(() => db.dispatch(pin.permit, route, () => starts++));
  }
  const attempt = prepare();
  assert.throws(() => db.dispatch(attempt.permit, route, () => {
    assert.throws(() => db.withdraw(owner, id, 1));
    throw Error('uncertain');
  }), /uncertain/);
  assert.throws(() => db.dispatch(attempt.permit, route, () => starts++));
  const old = prepare();
  clock.time += 5000;
  assert.throws(() => db.dispatch(old.permit, route, () => starts++));
  const last = prepare();
  clock.time = 9000;
  assert.throws(() => db.dispatch(last.permit, route, () => starts++));
  assert.equal(prepare().kind, 'denied');
  assert.equal(starts, 0);
});

for (const suffix of ['', '.seal']) test('loss denies only targets: ' + (suffix || 'inventory'), t => {
  const { db, opts, prepare } = fixture(t);
  db.enroll(owner, id, 0, 2000);
  const pin = prepare();
  const file = opts.path + suffix;
  renameSync(file, file + '.lost');
  assert.throws(() => db.dispatch(pin.permit, route, () => true));
  const reopened = openEnrollment(opts);
  assert.equal(reopened.prepare(id, '1').kind, 'denied');
  assert.equal(reopened.prepare('stock', '1').kind, 'stock');
  assert.equal(existsSync(file), false);
});

test('stale inventory alone cannot restore authority; asynchronous proofs fail closed', async t => {
  const { db, opts } = fixture(t);
  db.enroll(owner, id, 0, 2000);
  for (const key of ['now', 'owner', 'live']) {
    const broken = openEnrollment({ ...opts, [key]: async () => { throw Error('unavailable'); } });
    assert.throws(() => broken.enroll(owner, id, 1, 3000));
  }
  const old = readFileSync(opts.path);
  db.withdraw(owner, id, 1);
  db.close();
  writeFileSync(opts.path, old);
  assert.equal(openEnrollment(opts).prepare(id, '1').kind, 'denied');
  await new Promise(resolve => setImmediate(resolve));
});
