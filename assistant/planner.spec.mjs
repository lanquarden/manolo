import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Planner } from './plugin/planner.ts';

const start = Date.UTC(2031, 0, 1);
const day = 86400000;
const create = {
  op: 'create',
  title: 'Review itinerary',
  detail: 'Which day?',
  choices: ['Saturday', 'Sunday'],
  sourceSession: 'example-session',
  due: start,
  repeat: 'once',
};
const target = ({ id, revision }) => ({ id, revision });

function fixture(t) {
  const dir = mkdtempSync(join(import.meta.dirname, '.planner-test-'));
  const file = join(dir, 'planner.sqlite');
  const clock = { now: start };
  const connections = new Set();
  const open = () => {
    const db = new Planner(file, () => clock.now);
    connections.add(db);
    return db;
  };
  const close = (db) => {
    db.close();
    connections.delete(db);
  };
  t.after(() => {
    for (const db of connections) db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { file, clock, open, close };
}

test('due on read, ordered and persistent: read does not consume, enqueue or acknowledge', (t) => {
  const { open, close, clock } = fixture(t);
  const db = open();
  db.mutate('a', { ...create, due: start + day, sourceSession: '', choices: [] });
  const plan = db.mutate('a', { ...create, due: start + 1 });
  const [first, second] = plan.items;
  assert.equal(first.state, 'scheduled');
  assert.equal(first.sourceSession, create.sourceSession);
  assert.deepEqual(second.choices, ['Done']);
  assert.equal(second.sourceSession, '');
  const answer = { op: 'answer', ...target(first), choice: 'Saturday' };
  assert.throws(() => db.mutate('a', answer), /not yet due/);
  close(db);
  clock.now++;
  const restarted = open();
  const due = restarted.read('a');
  assert.deepEqual(due.items, [{ ...first, state: 'due' }, second]);
  assert.deepEqual(due.history, plan.history);
  assert.deepEqual(restarted.read('a'), due);
  const answered = restarted.mutate('a', answer);
  assert.deepEqual(answered.items, [second]);
  assert.deepEqual(answered.history[0], {
    id: first.id,
    title: first.title,
    at: start + 1,
    action: 'answered',
    choice: 'Saturday',
  });
  close(restarted);
  const again = open();
  assert.deepEqual(again.read('a'), answered);
  assert.throws(() => again.mutate('a', answer), /changed or unavailable/);
});

test('owners are isolated, including history, and stale clients cannot overwrite newer decisions', (t) => {
  const { open, clock } = fixture(t);
  const first = open(),
    second = open();
  const [item] = first.mutate('a', create).items;
  const other = second.mutate('b', create);
  const dismiss = { op: 'dismiss', ...target(item) };
  assert.throws(() => second.mutate('b', dismiss), /changed or unavailable/);
  const snooze = { op: 'snooze', ...target(item), until: start + day };
  const after = first.mutate('a', snooze);
  assert.equal(after.items[0].revision, item.revision + 1);
  assert.equal(after.items[0].state, 'scheduled');
  clock.now += day;
  for (const action of [dismiss, snooze, { op: 'answer', ...target(item), choice: 'Saturday' }]) {
    assert.throws(() => second.mutate('a', action), /changed or unavailable/);
  }
  const done = second.mutate('a', { op: 'dismiss', ...target(after.items[0]) });
  assert.deepEqual(done.items, []);
  assert.deepEqual(
    done.history.map((e) => e.action),
    ['dismissed', 'snoozed', 'created'],
  );
  assert.deepEqual(first.read('b'), other);
  assert.deepEqual(first.read('c'), { items: [], history: [], drafts: [] });
});

for (const [repeat, period] of [
  ['daily', day],
  ['weekly', day * 7],
]) {
  test(`${repeat} keeps its original cadence through snooze and skips missed occurrences`, (t) => {
    const { open, clock, close } = fixture(t);
    const db = open();
    const [item] = db.mutate('a', { ...create, repeat }).items;
    const until = start + period * 2 + 15;
    const [later] = db.mutate('a', { op: 'snooze', ...target(item), until }).items;
    close(db);
    clock.now = until;
    const again = open();
    const answer = { op: 'answer', ...target(later), choice: 'Sunday' };
    const [next] = again.mutate('a', answer).items;
    assert.deepEqual(next, { ...later, due: start + period * 3, revision: later.revision + 1 });
    clock.now = start + period * 20;
    assert.throws(() => again.mutate('a', answer), /changed or unavailable/);
    const [advanced] = again.mutate('a', { ...answer, ...target(next) }).items;
    assert.equal(advanced.due, start + period * 21);
    again.mutate('a', { op: 'dismiss', ...target(advanced) });
    clock.now += period * 2;
    assert.deepEqual(again.read('a').items, []);
  });
}

test('invalid inputs and action choices leave both item and history unchanged', (t) => {
  const db = fixture(t).open();
  for (const owner of ['', ' ', 'a\0b', 'a ', '\ud800']) assert.throws(() => db.mutate(owner, create));
  for (const invalid of [
    { title: ' ' },
    { title: 'x'.repeat(161) },
    { detail: 'x'.repeat(2001) },
    { choices: ['A', ' A '] },
    { choices: [''] },
    { choices: ['x'.repeat(81)] },
    { choices: Array(7).fill('x') },
    { choices: [null] },
    { repeat: 'monthly' },
    { due: -1 },
    { due: NaN },
    { due: 0.1 },
    { due: 253402300800000 },
    { sourceSession: 'x'.repeat(129) },
  ])
    assert.throws(() => db.mutate('a', { ...create, ...invalid }));
  assert.deepEqual(db.read('a'), { items: [], history: [], drafts: [] });
  const plan = db.mutate('a', create);
  const ref = target(plan.items[0]);
  for (const action of [
    { op: 'answer', choice: 'Other' },
    { op: 'snooze', until: start },
    { op: 'snooze', until: Infinity },
    { op: 'execute' },
    { op: 'dismiss', revision: '1' },
  ])
    assert.throws(() => db.mutate('a', { ...ref, ...action }));
  assert.deepEqual(db.read('a'), plan);
});

test('history insert failure rolls back the item mutation', (t) => {
  const { file, open } = fixture(t);
  const db = open();
  const before = db.mutate('a', create);
  const probe = new DatabaseSync(file);
  try {
    probe.exec(
      `CREATE TRIGGER reject_event BEFORE INSERT ON planner_events BEGIN SELECT RAISE(ABORT,'test failure'); END`,
    );
    assert.throws(() => db.mutate('a', { op: 'dismiss', ...target(before.items[0]) }), /test failure/);
    assert.deepEqual(db.read('a'), before);
  } finally {
    probe.close();
  }
});

test('active and history limits are per owner; history is newest first even on timestamp ties', (t) => {
  const { open, file } = fixture(t);
  const db = open();
  db.mutate('b', create);
  for (let i = 0; i < 100; i++) db.mutate('a', { ...create, title: String(i) });
  assert.throws(() => db.mutate('a', create), /100 active/);
  const { items, history } = db.read('a');
  assert.equal(items.length, 100);
  assert.deepEqual(
    history.map((e) => e.title),
    Array.from({ length: 50 }, (_, i) => String(99 - i)),
  );
  assert.equal(db.mutate('b', create).history.length, 2);
  const probe = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(probe.prepare('SELECT count(*) AS n FROM planner_events').get().n, 52);
  } finally {
    probe.close();
  }
});

test('coordinator drafts are not scheduled before approval; acceptance is atomic and owner-scoped', (t) => {
  const { open } = fixture(t),
    db = open();
  const { id } = db.propose('a', create);
  assert.equal(db.read('a').items.length, 0);
  assert.equal(db.read('b').drafts.length, 0);
  const approve = { ...create, draft: id };
  assert.throws(() => db.mutate('b', approve));
  assert.throws(() => db.mutate('a', { ...approve, title: '' }));
  assert.equal(db.read('a').drafts.length, 1);
  assert.equal(db.mutate('a', approve).drafts.length, 0);
  assert.throws(() => db.mutate('a', approve));
  assert.equal(db.read('a').items.length, 1);
  const next = db.propose('a', create);
  assert.equal(db.mutate('a', { op: 'declineDraft', id: next.id }).drafts.length, 0);
});
