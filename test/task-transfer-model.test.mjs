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
function find(s, id) {
  const matches = s.tasks.filter(t => t.id === id);
  assert.equal(matches.length, 1, 'missing task or duplicate task');
  return matches[0];
}

function unique(ids, kind) {
  assert.ok(ids.every(id => typeof id === 'string' && id.length), 'invalid ' + kind);
  assert.equal(new Set(ids).size, ids.length, 'duplicate ' + kind);
}

function validate(s) {
  unique(s.tasks.map(t => t.id), 'task');
  unique(s.tasks.map(t => t.run), 'run');
  unique(s.events.map(e => e.id), 'event');
  unique(s.changes.map(c => c.key), 'command');
  for (const e of s.events) find(s, e.task);
}

const move = { key: 'replace', actor: 'A', from: 'old', to: 'new', children: [['one', 0], ['two', 0]] };

function ancestry(s, id, owner) {
  const seen = new Set();
  for (;;) {
    assert.ok(typeof id === 'string' && id && !seen.has(id), 'invalid ancestry');
    seen.add(id);
    const matches = s.tasks.filter(t => t.id === id);
    assert.equal(matches.length, 1, 'missing or ambiguous ancestry');
    const [t] = matches;
    assert.equal(t.owner, owner, 'foreign ancestry');
    assert.equal(t.state, 'running', 'inactive ancestry');
    if (t.parent === null) return seen;
    id = t.parent;
  }
}

// Each transition represents one serialized commit. A throw leaves the input intact.
function transfer(state, command = move) {
  validate(state);
  const s = reopen(state);
  const { key, actor, from, to, children } = command;
  assert.equal(actor, 'A');
  unique([key], 'command');
  const receipt = s.changes.find(c => c.key === key);
  if (receipt) {
    assert.deepEqual(receipt, command);
    return s;
  }
  assert.ok(children.length && from !== to);
  ancestry(s, from, actor);
  const destination = ancestry(s, to, actor);
  assert.ok(!destination.has(from), 'replacement must survive retirement');
  unique(children.map(([id]) => id), 'child');
  const selected = children.map(([id, epoch]) => {
    const t = find(s, id);
    assert.equal(t.owner, actor);
    assert.equal(t.parent, from);
    assert.equal(t.epoch, epoch);
    assert.equal(t.state, 'running');
    assert.ok(!s.events.some(e => e.task === id && e.status === 'uncertain'));
    assert.ok(!destination.has(id));
    return t;
  });
  for (const t of selected) {
    t.parent = to;
    t.epoch++;
  }
  s.changes.push(reopen(command));
  return s;
}

function route(state, destination, revision) {
  validate(state);
  assert.equal(state.revision, revision);
  assert.ok(['web', 'mock-dm'].includes(destination));
  assert.ok(!state.events.some(e => e.status === 'uncertain'));
  return { ...reopen(state), route: destination, revision: revision + 1 };
}

function finish(state, id) {
  validate(state);
  const s = reopen(state), t = find(s, id);
  if (t.state === 'done') return s;
  assert.equal(t.state, 'running');
  ancestry(s, id, t.owner);
  assert.ok(!s.tasks.some(c => c.parent === id && c.state === 'running'));
  checkRetirement(s, new Set([id]));
  t.state = 'done';
  if (t.parent !== null) {
    const wake = 'final-' + t.run;
    assert.ok(!s.events.some(e => e.id === wake), 'duplicate event');
    s.events.push({ id: wake, task: id, kind: 'wake', status: 'pending' });
  }
  return s;
}

// A terminal child's unresolved work must drain, not disappear with its parent.
function checkRetirement(s, retiring) {
  for (const e of s.events) {
    if (e.status !== 'pending' && e.status !== 'uncertain') continue;
    const source = find(s, e.task);
    if (retiring.has(source.parent)) assert.ok(retiring.has(source.id), 'drain before retirement');
    if (retiring.has(source.id)) assert.notEqual(e.status, 'uncertain');
  }
}

function cancel(state, id, parent, epoch) {
  validate(state);
  const s = reopen(state), t = find(s, id);
  assert.equal(t.parent, parent);
  assert.equal(t.epoch, epoch);
  assert.equal(t.state, 'running');
  ancestry(s, id, t.owner);
  const retiring = new Set([id]);
  for (const supervisor of retiring) {
    for (const c of s.tasks.filter(c => c.parent === supervisor && c.state === 'running')) {
      ancestry(s, c.id, t.owner);
      retiring.add(c.id);
    }
  }
  checkRetirement(s, retiring);
  for (const child of retiring) find(s, child).state = 'cancelled';
  for (const e of s.events) {
    if (e.status === 'pending' && retiring.has(e.task)) e.status = 'withdrawn';
  }
  return s;
}

function ticket(s, id) {
  validate(s);
  const e = s.events.find(row => row.id === id), t = find(s, e.task);
  return { id, parent: t.parent, epoch: t.epoch, route: s.route, revision: s.revision };
}
function consume(state, claim, uncertain = false) {
  const s = reopen(state), e = s.events.find(row => row.id === claim.id);
  assert.deepEqual(claim, ticket(s, claim.id));
  assert.equal(e.status, 'pending');
  ancestry(s, claim.parent, find(s, e.task).owner);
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
  assert.ok(cancel(fixture(), 'old', null, 0).events.every(e => e.status === 'withdrawn'));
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

test('restart: drain completed child notices and wake before retiring either supervisor', () => {
  for (const [initial, parent] of [[fixture(), 'old'], [transfer(fixture()), 'new']]) {
    const s = reopen(finish(initial, 'two'));
    const wake = ticket(s, 'final-run-two');
    const retire = state => cancel(state, parent, null, 0);
    assert.throws(() => retire(s));
    const drained = reopen(consume(s, ticket(s, 'progress')));
    assert.throws(() => retire(drained));
    assert.throws(() => retire(reopen(consume(drained, wake, true))));
    const retired = reopen(retire(reopen(consume(drained, wake))));
    assert.equal(find(retired, parent).state, 'cancelled');
    assert.throws(() => consume(retired, wake));
    for (const status of ['cancelled', 'done']) {
      const stale = reopen(drained);
      find(stale, parent).state = status;
      assert.throws(() => consume(stale, wake));
    }
  }
});

test('restart: an unmoved sibling subtree cannot host the replacement', () => {
  for (const to of ['one', 'nested']) {
    const s = fixture();
    assert.throws(() => transfer(reopen(s), { ...move, to, children: [['two', 0]] }));
    assert.deepEqual(s, fixture());
  }
});

test('restart: both supervisor chains require explicit roots and unique ancestors', () => {
  for (const id of ['old', 'new']) {
    for (const parent of ['missing', undefined, id, 'loop']) {
      const s = fixture();
      find(s, id).parent = parent;
      s.tasks.push({ ...find(s, id), id: 'loop', run: 'run-loop', parent: id });
      assert.throws(() => transfer(reopen(s)), /ancestry/);
    }
  }
});

test('restart: grandchild wake blocks ancestor cascade, then receipt survives retirement', () => {
  const s = reopen(finish(fixture(), 'nested'));
  assert.throws(() => cancel(s, 'old', null, 0));
  assert.throws(() => finish(s, 'one'));
  const drained = reopen(consume(s, ticket(s, 'final-run-nested')));
  const retired = reopen(cancel(drained, 'old', null, 0));
  assert.equal(find(retired, 'one').state, 'cancelled');
  assert.equal(retired.events.at(-1).status, 'settled');
});

test('root completion and replay emit no parent wake, including after replacement', () => {
  for (const [s, id] of [[fixture(), 'new'], [transfer(fixture()), 'old']]) {
    const done = reopen(finish(s, id));
    assert.equal(find(done, id).state, 'done');
    assert.deepEqual(done.events, s.events);
    assert.deepEqual(finish(done, id), done);
    assert.throws(() => cancel(done, id, null, 0));
  }
});

test('all transitions reject duplicate task IDs even outside the selected batch', () => {
  for (const id of ['one', 'two', 'old', 'new', 'nested', 'foreign']) {
    const s = fixture(), claim = ticket(s, 'question');
    s.tasks.push({ ...find(s, id), run: 'other-run' });
    const before = reopen(s);
    for (const attempt of [transfer, x => finish(x, 'two'), x => cancel(x, 'old', null, 0),
      x => route(x, 'mock-dm', 0), x => consume(x, claim), x => ticket(x, 'question')]) {
      assert.throws(() => attempt(s), /duplicate task/);
      assert.deepEqual(s, before);
    }
  }
});

test('missing children, ambiguous receipts, events and run collisions fail closed', () => {
  const missing = fixture();
  missing.tasks = missing.tasks.filter(t => t.id !== 'two');
  missing.events = [];
  assert.throws(() => transfer(missing), /missing task/);
  assert.equal(find(missing, 'one').parent, 'old');
  const moved = reopen(transfer(fixture()));
  moved.changes.push(reopen(move));
  assert.throws(() => transfer(moved), /duplicate command/);
  const s = fixture(), claim = ticket(s, 'question');
  s.events.push(reopen(s.events[0]));
  assert.throws(() => consume(s, claim), /duplicate event/);
  const conflict = fixture();
  find(conflict, 'two').run = 'run-one';
  assert.throws(() => finish(conflict, 'two'), /duplicate run/);
  const collision = fixture();
  collision.events[0].id = 'final-run-two';
  assert.throws(() => finish(collision, 'two'), /duplicate event/);
});
