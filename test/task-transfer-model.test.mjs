// #54: finite design oracle only. No product imports, identities, effects or exports.
import assert from 'node:assert/strict';
import test from 'node:test';

const reopen = state => JSON.parse(JSON.stringify(state));
function fixture() {
  const task = (id, parent = null, owner = 'A') => ({
    id, owner, origin: parent, parent, epoch: 0, run: 'run-' + id, state: 'running',
  });
  return {
    route: 'web', revision: 0, changes: [],
    tasks: [task('old'), task('new'), task('foreign', null, 'B'), task('one', 'old'),
      task('two', 'old'), task('nested', 'one')],
    events: [{ id: 'question', task: 'one', kind: 'inbox', status: 'pending' },
      { id: 'progress', task: 'two', kind: 'notice', status: 'pending' }],
  };
}
const find = (s, id) => s.tasks.find(t => t.id === id);
const move = { key: 'replace', actor: 'A', from: 'old', to: 'new', children: [['one', 0], ['two', 0]] };

// Each transition represents one serialized commit. A throw leaves the input intact.
function transfer(state, command = move) {
  const s = reopen(state);
  const { key, actor, from, to, children } = command;
  assert.equal(actor, 'A');
  const receipt = s.changes.find(c => c.key === key);
  if (receipt) {
    assert.deepEqual(receipt, command);
    return s;
  }
  assert.ok(children.length && from !== to);
  for (const id of [from, to]) {
    const parent = find(s, id);
    assert.equal(parent.owner, actor);
    assert.equal(parent.state, 'running');
  }
  for (const [id, epoch] of children) {
    const t = find(s, id);
    assert.equal(t.owner, actor);
    assert.equal(t.parent, from);
    assert.equal(t.epoch, epoch);
    assert.equal(t.state, 'running');
    assert.ok(!s.events.some(e => e.task === id && e.status === 'uncertain'));
    for (let p = find(s, to); p; p = find(s, p.parent)) assert.notEqual(p.id, id);
    t.parent = to;
    t.epoch++;
  }
  s.changes.push(reopen(command));
  return s;
}

function route(state, destination, revision) {
  assert.equal(state.revision, revision);
  assert.ok(['web', 'mock-dm'].includes(destination));
  assert.ok(!state.events.some(e => e.status === 'uncertain'));
  return { ...reopen(state), route: destination, revision: revision + 1 };
}

function finish(state, id) {
  const s = reopen(state), t = find(s, id);
  if (t.state === 'done') return s;
  assert.equal(t.state, 'running');
  t.state = 'done';
  s.events.push({ id: 'final-' + t.run, task: id, kind: 'wake', status: 'pending' });
  return s;
}

function cancel(state, id, parent, epoch) {
  const s = reopen(state), t = find(s, id);
  assert.equal(t.parent, parent);
  assert.equal(t.epoch, epoch);
  assert.equal(t.state, 'running');
  assert.ok(!s.events.some(e => e.task === id && e.status === 'uncertain'));
  t.state = 'cancelled';
  for (const child of s.tasks.filter(c => c.parent === id && c.state === 'running')) {
    assert.ok(!s.events.some(e => e.task === child.id && e.status === 'uncertain'));
    child.state = 'cancelled'; // one direct cascade step only
  }
for (const e of s.events) if (e.status === "pending" && find(s, e.task).state === "cancelled") e.status = "withdrawn";
  return s;
}

function ticket(s, id) {
  const e = s.events.find(row => row.id === id), t = find(s, e.task);
  return { id, parent: t.parent, epoch: t.epoch, route: s.route, revision: s.revision };
}
function consume(state, claim, uncertain = false) {
  const s = reopen(state), e = s.events.find(row => row.id === claim.id);
  assert.deepEqual(claim, ticket(s, claim.id));
  assert.equal(e.status, 'pending');
  assert.notEqual(find(s, e.task).state, 'cancelled');
  e.status = uncertain ? 'uncertain' : 'settled';
  e.receipt = reopen(claim);
  return s;
}

test('delivery rebind fences stale notices without moving tasks, including after restart', () => {
  const before = fixture(), old = ticket(before, 'progress');
  const s = reopen(route(before, 'mock-dm', 0));
  assert.deepEqual(s.tasks, before.tasks);
  assert.deepEqual(s.changes, []);
  assert.throws(() => route(s, 'web', 0));
  assert.throws(() => route(s, 'unverified', 1));
  assert.throws(() => consume(s, old));
  const current = ticket(s, 'progress');
  assert.equal(current.route, 'mock-dm');
  assert.throws(() => consume(reopen(consume(s, current)), current));
});

test('replacement preserves lineage and runs; retry is idempotent and key reuse fails', () => {
  const before = fixture(), s = reopen(transfer(before));
  for (const [id] of move.children) {
    assert.deepEqual(find(s, id), { ...find(before, id), parent: 'new', epoch: 1 });
  }
  assert.deepEqual(find(s, 'nested'), find(before, 'nested'));
  assert.equal(s.route, 'web');
  assert.deepEqual(s.changes, [move]);
  assert.deepEqual(transfer(s), s);
  assert.throws(() => transfer(s, { ...move, to: 'old' }));
  assert.throws(() => transfer(s, { ...move, key: 'stale' }));
});

test('unauthorized, cross-owner, cyclic or partly stale batches never partially commit', () => {
  const s = fixture();
  for (const patch of [{ actor: 'B' }, { to: 'foreign' }, { to: 'one' }, { to: 'nested' },
    { children: [['one', 0], ['two', 1]] }, { children: [['one', 0], ['one', 0]] }]) {
    assert.throws(() => transfer(s, { ...move, ...patch }));
    assert.deepEqual(s, fixture());
  }
});

test('finish before transfer blocks batch; finish after transfer wakes replacement once', () => {
  for (const first of [true, false]) {
    const s = reopen(finish(first ? fixture() : reopen(transfer(fixture())), 'two'));
    if (first) assert.throws(() => transfer(s));
    const wake = ticket(s, 'final-run-two');
    assert.equal(wake.parent, first ? 'old' : 'new');
    const done = reopen(consume(s, wake));
    assert.deepEqual(finish(done, 'two'), done);
    assert.throws(() => consume(done, wake));
    assert.equal(done.events.filter(e => e.kind === 'wake').length, 1);
  }
});

test('cancel first prevents replacement; old parent and stale cascades cannot stop moved work', () => {
assert.ok(cancel(fixture(), "old", null, 0).events.every(e => e.status === "withdrawn"));
  assert.throws(() => transfer(reopen(cancel(fixture(), 'old', null, 0))));
  const s = reopen(cancel(transfer(fixture()), 'old', null, 0));
  for (const [id] of move.children) {
    assert.equal(find(s, id).state, 'running');
    assert.throws(() => cancel(s, id, 'old', 0));
  }
  assert.equal(find(cancel(s, 'two', 'new', 1), 'two').state, 'cancelled');
});

test('pending Inbox and notices follow new parent; settled and uncertain claims never replay', () => {
  for (const id of ['question', 'progress']) {
    const before = fixture(), claim = ticket(before, id), moved = reopen(transfer(before));
    assert.throws(() => consume(moved, claim));
    const current = ticket(moved, id);
    assert.equal(current.parent, 'new');
    assert.throws(() => consume(reopen(consume(moved, current)), current));
    const settled = reopen(transfer(consume(before, claim)));
    assert.throws(() => consume(settled, ticket(settled, id)));
    const unknown = reopen(consume(before, claim, true));
    assert.throws(() => transfer(unknown));
    assert.throws(() => route(unknown, 'mock-dm', 0));
    assert.throws(() => consume(unknown, claim));
  }
});
