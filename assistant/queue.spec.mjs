import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Queue } from './plugin/queue.ts';

const start = Date.UTC(2031, 0, 1);
const day = 86400000;
const task = { title: 'Review itinerary', workspace: 'local', brief: 'Check the options.\nDo not book.\n' };
const schedule = { op: 'schedule', requestId: 'schedule', ...task, due: start, repeat: 'once' };
const immediate = { op: 'now', requestId: 'instant', ...task };
const target = ({ id, revision }) => ({ id, revision });
const dispatch = (item) => ({ op: 'run', requestId: 'dispatch', ...target(item) });

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'manolo-queue-'));
  const file = join(dir, 'queue.sqlite');
  const clock = { now: start };
  const handles = new Set();
  function open() {
    const db = new Queue(file, () => clock.now);
    handles.add(db);
    return db;
  }
  t.after(() => {
    for (const handle of handles) handle.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    file,
    clock,
    open,
    q: open(),
    restart(db) {
      db.close();
      handles.delete(db);
      return open();
    },
  };
}

test('reads do not consume; a single dispatch wins across connections and restart never replays', (t) => {
  const { q, open, restart, clock } = fixture(t);
  const other = open();
  const saved = q.mutate('alice', { ...schedule, due: start + 1 });
  const item = saved.items[0];
  assert.equal(item.state, 'scheduled');
  assert.throws(() => q.claim('alice', dispatch(item)), /not due/);
  assert.throws(() => q.mutate('alice', { op: 'skip', ...target(item) }), /not due/);
  clock.now += day;
  assert.equal(other.read('alice').items[0].state, 'due');
  assert.deepEqual(other.read('alice').runs, []);
  const result = q.claim('alice', dispatch(item));
  assert.equal(result.fresh, true);
  assert.equal(result.brief, task.brief);
  assert.equal(result.run.itemId, item.id);
  assert.equal(result.run.status, 'claimed');
  assert.deepEqual(other.read('alice'), { items: [], runs: [result.run] });
  assert.throws(() => other.claim('alice', { ...dispatch(item), requestId: 'other' }), /unavailable/);
  assert.deepEqual(restart(q).claim('alice', dispatch(item)), { fresh: false, brief: '', run: result.run });
  assert.deepEqual(other.mutate('alice', { ...schedule, due: start + 1 }).items, []);
});

test('immediate dispatch is idempotent and permanently bound to one unique session', (t) => {
  const { q, restart } = fixture(t);
  const first = q.claim('alice', immediate);
  const id = first.run.id;
  assert.equal(first.run.itemId, '');
  assert.equal(first.run.session, '');
  assert.throws(() => q.mark('alice', id, 'sent'));
  q.bind('alice', id, 'session-a');
  const reopened = restart(q);
  const duplicate = reopened.claim('alice', immediate);
  assert.deepEqual(duplicate, {
    fresh: false,
    brief: '',
    run: { ...first.run, session: 'session-a', status: 'bound' },
  });
  assert.throws(() => reopened.bind('alice', id, 'session-a'));
  assert.throws(() => reopened.bind('alice', id, 'session-b'));
  reopened.mark('alice', id, 'sent');
  assert.throws(() => reopened.mark('alice', id, 'failed'));
  assert.equal(reopened.claim('alice', immediate).run.status, 'sent');
  const second = reopened.claim('alice', { ...immediate, requestId: 'second' });
  assert.throws(() => reopened.bind('alice', second.run.id, 'session-a'));
  reopened.bind('alice', second.run.id, 'session-b');
  reopened.mark('alice', second.run.id, 'failed');
  assert.equal(reopened.read('alice').runs[0].session, 'session-b');
  assert.throws(() => reopened.mark('alice', second.run.id, 'sent'));
  const third = reopened.claim('alice', { ...immediate, requestId: 'third' });
  reopened.mark('alice', third.run.id, 'failed');
  assert.throws(() => reopened.bind('alice', third.run.id, 'session-c'));
  assert.equal(reopened.claim('alice', { ...immediate, requestId: 'third' }).fresh, false);
});

test('request keys bind to operation and payload; neither schedules nor claims cross owner boundaries', (t) => {
  const { q } = fixture(t);
  const item = q.mutate('alice', schedule).items[0];
  const run = q.claim('alice', immediate).run;
  for (const change of [{ title: 'Other' }, { workspace: 'elsewhere' }, { brief: 'Other' }]) {
    assert.throws(() => q.claim('alice', { ...immediate, ...change }), /already used/);
  }
  assert.throws(() => q.mutate('alice', { ...schedule, due: start + 1 }), /already used/);
  assert.throws(() => q.claim('alice', { ...immediate, requestId: schedule.requestId }), /already used/);
  assert.throws(() => q.mutate('alice', { ...schedule, requestId: immediate.requestId }), /already used/);
  assert.deepEqual(q.read('bob'), { items: [], runs: [] });
  assert.throws(() => q.bind('bob', run.id, 'some-session'));
  assert.throws(() => q.mark('bob', run.id, 'failed'));
  assert.throws(() => q.claim('bob', dispatch(item)));
  assert.throws(() => q.mutate('bob', { op: 'cancel', ...target(item) }));
  assert.equal(q.claim('bob', immediate).fresh, true);
  assert.notEqual(q.mutate('bob', schedule).items[0].id, item.id);
});

for (const [repeat, step] of [
  ['daily', day],
  ['weekly', 7 * day],
]) {
  test(`${repeat}: postpone, skip and run retain cadence and coalesce elapsed occurrences`, (t) => {
    const { q, clock } = fixture(t);
    const item = q.mutate('alice', { ...schedule, repeat }).items[0];
    const later = start + step * 2 + 1;
    const postponed = q.mutate('alice', { op: 'postpone', ...target(item), until: later }).items[0];
    assert.equal(postponed.revision, 2);
    assert.equal(postponed.due, later);
    assert.throws(() => q.mutate('alice', { op: 'postpone', ...target(postponed), until: later }));
    clock.now = later;
    assert.throws(() => q.claim('alice', dispatch(item)), /changed/);
    const skipped = q.mutate('alice', { op: 'skip', ...target(postponed) }).items[0];
    assert.equal(skipped.due, start + 3 * step);
    assert.equal(skipped.revision, 3);
    clock.now = start + 6 * step;
    const claim = q.claim('alice', dispatch(skipped));
    assert.equal(claim.fresh, true);
    const next = q.read('alice').items[0];
    assert.equal(next.due, start + 7 * step);
    assert.equal(next.revision, 4);
    assert.equal(q.claim('alice', dispatch(skipped)).fresh, false);
    assert.throws(() => q.claim('alice', dispatch(next)), /already used/);
    assert.deepEqual(q.mutate('alice', { op: 'cancel', ...target(next) }), { items: [], runs: [claim.run] });
  });
}

test('failure to commit a receipt rolls back consumption; skipping a one-off removes it without a run', (t) => {
  const { q, file } = fixture(t);
  const item = q.mutate('alice', schedule).items[0];
  const db = new DatabaseSync(file);
  try {
    db.exec("CREATE TRIGGER broken BEFORE INSERT ON queue_receipts BEGIN SELECT RAISE(ABORT,'disk fault'); END");
    assert.throws(() => q.claim('alice', dispatch(item)), /disk fault/);
    assert.deepEqual(q.read('alice'), { items: [item], runs: [] });
    assert.deepEqual(q.mutate('alice', { op: 'skip', ...target(item) }), { items: [], runs: [] });
  } finally {
    db.close();
  }
});

test('bounded views do not expire deduplication; invalid fields never leave partial records', () => {
  const q = new Queue(':memory:', () => start);
  try {
    for (const change of [{ title: ' ' }, { brief: 'a'.repeat(8001) }, { workspace: '' }, { requestId: '\0' }]) {
      assert.throws(() => q.claim('alice', { ...immediate, ...change }));
    }
    for (const change of [{ due: NaN }, { due: -1 }, { repeat: 'sometimes' }]) {
      assert.throws(() => q.mutate('alice', { ...schedule, ...change }));
    }
    assert.deepEqual(q.read('alice'), { items: [], runs: [] });
    const original = q.claim('alice', immediate);
    for (let i = 0; i < 100; i++) {
      q.claim('alice', { ...immediate, requestId: `run-${i}` });
      q.mutate('alice', { ...schedule, requestId: `item-${i}` });
    }
    const view = q.read('alice');
    assert.equal(view.items.length, 100);
    assert.equal(view.runs.length, 100);
    assert.ok(!view.runs.some((run) => run.id === original.run.id));
    assert.throws(() => q.mutate('alice', schedule), /Limit/);
    assert.equal(q.claim('alice', immediate).fresh, false);
    assert.equal(q.mutate('bob', schedule).items.length, 1);
  } finally {
    q.close();
  }
});

const pick = {provider:'fixture',providerName:'Test',model:'test',reasoning:true};
const prep = {...task,op:'prepare',original:'  Task: Check the options.\n',provider:'',model:'',proposal:'',requestId:'save'};
const review = ({id,revision,digest})=>({id,revision,digest});

test('only the exact active owner revision can become a run; reload and competing clicks never release a second brief', t=>{
  const {q,open,restart}=fixture(t);
  q.prepare('alice',prep,pick,'policy',{machine:'local',folder:'/fixture'});
  q.prepare('alice',prep,pick,'policy',{machine:'local',folder:'/fixture'});
  const other=open();
  const [v1]=other.plans('alice');
  assert.equal(v1.original,prep.original);
  assert.equal(other.plans('alice').length,1);
  assert.deepEqual(other.plans('bob'),[]);
  assert.throws(()=>other.approve('bob',{...review(v1),requestId:'approve'},'policy'));
  assert.throws(()=>other.prepare('alice',{...prep,brief:'different'},pick,'policy',{machine:'local',folder:'/fixture'}));
  other.prepare('alice',{...prep,base:review(v1),brief:'Revised scope',requestId:'revision'},pick,'policy',{machine:'local',folder:'/fixture'});
  const [v2]=q.plans('alice');
  assert.equal(v2.id,v1.id);
  assert.equal(v2.revision,2);
  assert.equal(v2.original,prep.original);
  assert.notEqual(v2.digest,v1.digest);
  const click={...review(v2),requestId:'approve'};
  assert.throws(()=>q.approve('alice',{...click,...review(v1)},'policy'));
  assert.throws(()=>q.approve('alice',{...click,digest:v1.digest},'policy'));
  assert.throws(()=>q.approve('alice',click,'changed policy'));
  assert.deepEqual(q.read('alice').runs,[]);
  const claim=q.approve('alice',click,'policy');
  assert.equal(claim.run.id,v2.id);
  assert.equal(claim.brief,'Revised scope');
  assert.throws(()=>other.abandon('alice',v2));
  assert.throws(()=>other.approve('alice',{...click,requestId:'second'},'policy'));
  const reopened=restart(other);
  assert.deepEqual(reopened.approve('alice',click,'policy'),{brief:'',fresh:false,run:claim.run});
  assert.deepEqual(reopened.plans('alice'),[]);
});

test('expiry and cancellation fail closed; skipping a due task invalidates its waiting plan',t=>{
  const {q,clock}=fixture(t);
  q.prepare('alice',prep,pick,'policy',{machine:'local',folder:'/fixture'});
  const [v]=q.plans('alice');
  clock.now=v.expires;
  assert.throws(()=>q.approve('alice',{...v,requestId:'x'},'policy'),/expired/);
  q.abandon('alice',v);
  assert.throws(()=>q.approve('alice',{...v,requestId:'x'},'policy'));
  const [item]=q.mutate('alice',schedule).items;
  q.prepare('alice',{...prep,original:item.brief,scheduled:target(item),requestId:'due'},pick,'policy',{machine:'local',folder:'/fixture'});
  const [due]=q.plans('alice');
  q.mutate('alice',{...target(item),op:'skip'});
  assert.throws(()=>q.approve('alice',{...due,requestId:'y'},'policy'));
  assert.deepEqual(q.read('alice').runs,[]);
});
