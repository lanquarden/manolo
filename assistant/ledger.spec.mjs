import { dependencyGroups } from "./plugin/dependencies.ts";
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Board } from './plugin/board.ts';
import { Ledger } from './plugin/ledger.ts';
import { Queue } from './plugin/queue.ts';

const owner = 'owner';
const first = {
  brief: 'Keep exact bytes.\nReview the local fixture only.',
  provider: 'p',
  model: 'test',
  thinking: 'medium',
};
const report = {
  id: 'report-1',
  kind: 'progress',
  summary: 'Read the fixture',
  detail: 'No outside changes.',
};
const page = { before: 0, limit: 50 };
const signal = { run: 'busy', busy: 1, answeredAt: 12 };

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'task-ledger-'));
  const path = join(dir, 'tasks.sqlite');
  let now = 100;
  let index = 0;
  const queue = new Queue(path, () => now);
  const ledger = new Ledger(path, () => now);
  t.after(() => {
    ledger.close();
    queue.close();
    rmSync(dir, { recursive: true, force: true });
  });
  function claim(as = owner) {
    const n = ++index;
    return queue.claim(as, {
      op: 'now',
      requestId: `create-${n}`,
      title: `Task ${n}`,
      workspace: 'private-project',
      brief: first.brief,
    }).run.id;
  }
  function dispatch(as = owner, session = `session-${index + 1}`) {
    const run = claim(as);
    queue.bind(as, run, session);
    queue.mark(as, run, 'sent');
    return { run, session };
  }
  return {
    path,
    queue,
    ledger,
    claim,
    dispatch,
    now(value) {
      now = value;
    },
  };
}

test('joins native receipts, snapshots immutable input, journals only stages actually seen, and reopens from disk', (t) => {
  const { queue, ledger, claim, path, now } = fixture(t);
  const run = claim();
  ledger.init(owner, run, first);
  ledger.recordDispatch(owner, run);
  ledger.recordDispatch(owner, run);
  queue.bind(owner, run, 'session');
  now(101);
  ledger.recordDispatch(owner, run);
  queue.mark(owner, run, 'sent');
  now(102);
  ledger.recordDispatch(owner, run);
  ledger.init(owner, run, first);
  assert.throws(() => ledger.init(owner, run, { ...first, model: 'other' }), /immutable/);
  const reader = new Ledger(path);
  t.after(() => reader.close());
  const { task, initial, events, next } = reader.detail(owner, run, page);
  assert.equal(next, 0);
  assert.deepEqual(initial, first);
  assert.equal(task.session, 'session');
  assert.equal(task.status, 'sent');
  assert.equal(task.review, 'open');
  assert.deepEqual(task.lastReport, null);
  assert.equal(task.activity, 'unknown');
  assert.deepEqual(
    events.map((e) => [e.kind, e.dispatch, e.at]),
    [
      ['dispatch', 'sent', 102],
      ['dispatch', 'bound', 101],
      ['dispatch', 'claimed', 100],
    ],
  );
  assert.deepEqual(reader.find(owner, 'session'), task);
  assert.throws(() => reader.detail('another', run, page), /unavailable/);
  assert.equal(reader.find('another', 'session'), null);
});

test('pages past Queue retention without migrating or guessing legacy metadata: older open tasks stay visible', (t) => {
  const { ledger, queue, dispatch } = fixture(t);
  const { run } = dispatch();
  for (let i = 0; i < 104; i++) dispatch();
  dispatch('another');
  assert.equal(queue.read(owner).runs.length, 100);
  assert.throws(() => ledger.init(owner, run, first), /fresh claim/);
  const old = ledger.detail(owner, run, page);
  assert.equal(old.initial, null);
  assert.deepEqual(old.events, []);
  const result = [];
  let before = 0;
  do {
    const { tasks, next } = ledger.list(owner, { ...page, before, state: 'open' });
    result.push(...tasks.map((task) => task.id));
    before = next;
  } while (before);
  assert.equal(new Set(result).size, 105);
  assert.equal(result.at(-1), run);
  assert.equal(ledger.list('another', { ...page, state: 'all' }).tasks.length, 1);
  ledger.review(owner, run, { op: 'close', revision: old.task.revision, note: 'Reviewed existing task' });
  assert.equal(ledger.list(owner, { ...page, state: 'closed' }).tasks[0].id, run);
});

test('observations are stable, deduplicated and atomic; unknown or obsolete signals do not hide current state', (t) => {
  const { dispatch, ledger } = fixture(t);
  const { run, session } = dispatch();
  const read = () => ledger.detail(owner, run, page);
  ledger.sync(owner, [
    { ...signal, session },
    { ...signal, session: 'unbound' },
    { ...signal, session },
  ]);
  const busy = read();
  assert.equal(busy.task.busy, 1);
  assert.equal(busy.events.length, 1);
  assert.equal(busy.events[0].kind, 'observed');
  assert.throws(
    () =>
      ledger.sync(owner, [
        { session, run: 'idle', busy: 0, answeredAt: 13 },
        { ...signal, session, busy: -1 },
      ]),
    /busy count/,
  );
  ledger.observe(owner, session, { run: 'unknown', busy: 0, answeredAt: 999 });
  ledger.observe(owner, session, { run: 'idle', busy: 0, answeredAt: 11 });
  ledger.observe('another', session, { run: 'idle', busy: 0, answeredAt: 13 });
  assert.deepEqual(read(), busy);
  ledger.observe(owner, session, { run: 'idle', busy: 0, answeredAt: 12 });
  assert.equal(read().task.activity, 'idle');
  assert.equal(read().events.length, 2);
});

test('feedback fence and revisioned close/reopen preserve signals without implying completion', (t) => {
  const { dispatch, ledger, path } = fixture(t);
  const { run, session } = dispatch();
  const reader = new Ledger(path);
  t.after(() => reader.close());
  const review = (op, revision, note = '') => reader.review(owner, run, { op, revision, note });
  const start = reader.find(owner, session);
  ledger.feedback(owner, session, { generation: 1, pending: true });
  ledger.feedback(owner, session, { generation: 1, pending: false });
  ledger.feedback(owner, session, { generation: 0, pending: false });
  ledger.feedback('another', session, { generation: 5, pending: false });
  const waiting = reader.find(owner, session);
  assert.equal(waiting.feedback, 'pending');
  assert.throws(() => review('close', start.revision), /changed/);
  assert.throws(() => review('close', waiting.revision), /feedback/);
  ledger.feedback(owner, session, { generation: 2, pending: false });
  ledger.observe(owner, session, { ...signal, run: 'idle' });
  assert.throws(() => review('close', reader.find(owner, session).revision), /work to stop/);
  ledger.observe(owner, session, { ...signal, run: 'idle', busy: 0 });
  const closed = review('close', reader.find(owner, session).revision, 'Acknowledged without a result');
  assert.equal(closed.review, 'closed');
  assert.equal(closed.lastReport, null);
  assert.throws(() => ledger.report(owner, session, report), /closed/);
  const open = review('reopen', closed.revision, 'Needs a human follow-up');
  assert.equal(open.review, 'open');
  assert.equal(open.status, 'sent');
  assert.deepEqual(
    reader.detail(owner, run, { ...page, limit: 2 }).events.map((e) => [e.kind, e.note]),
    [
      ['reopened', 'Needs a human follow-up'],
      ['closed', 'Acknowledged without a result'],
    ],
  );
});

test('idempotent reports match on original payload, are scoped to one bound owner session, and page newest first', (t) => {
  const { dispatch, ledger, now } = fixture(t);
  const { run, session } = dispatch();
  assert.throws(() => ledger.report(owner, 'not-a-task', report), /not bound/);
  assert.throws(() => ledger.report('another', session, report), /not bound/);
  assert.throws(() => ledger.report(owner, session, { ...report, summary: '' }), /ledger text/);
  const completed = { ...report, id: 'result', kind: 'completed', summary: 'Local check complete' };
  const one = ledger.report(owner, session, report);
  assert.deepEqual(one.lastReport, { ...report, at: 100 });
  now(101);
  const two = ledger.report(owner, session, completed);
  assert.deepEqual(ledger.report(owner, session, report), two);
  assert.throws(() => ledger.report(owner, session, { ...report, detail: 'Changed' }), /different/);
  assert.equal(two.review, 'open');
  const recent = ledger.detail(owner, run, { ...page, limit: 1 });
  assert.deepEqual(
    recent.events.map((e) => e.report),
    [{ ...completed, at: 101 }],
  );
  assert.equal(recent.next, recent.events[0].seq);
  now(101);
  ledger.report(owner, session, { ...report, id: 'newer' });
  const older = ledger.detail(owner, run, { before: recent.next, limit: 1 });
  assert.deepEqual(
    older.events.map((e) => e.report),
    [{ ...report, at: 100 }],
  );
  assert.equal(older.next, 0);
  const second = dispatch();
  assert.deepEqual(ledger.report(owner, second.session, report).lastReport, { ...report, at: 101 });
});

test('dispatch revision fences a stale review even if recording was interrupted; event and projection commit together', (t) => {
  const { ledger, queue, claim, path } = fixture(t);
  const run = claim();
  const revision = ledger.detail(owner, run, page).task.revision;
  queue.bind(owner, run, 'session');
  assert.throws(() => ledger.review(owner, run, { op: 'close', revision, note: '' }), /changed/);
  const raw = new DatabaseSync(path);
  t.after(() => raw.close());
  raw.exec(
    `CREATE TRIGGER reject_update BEFORE UPDATE ON supervision_tasks BEGIN SELECT RAISE(FAIL,'test rollback'); END;`,
  );
  assert.throws(() => ledger.recordDispatch(owner, run), /test rollback/);
  assert.equal(ledger.detail(owner, run, page).events.length, 0);
  raw.exec('DROP TRIGGER reject_update');
  ledger.recordDispatch(owner, run);
  assert.equal(ledger.detail(owner, run, page).events[0].dispatch, 'bound');
});

test('supervisor finds older blockers across all receipts, coalesces, and never duplicates feedback', (t) => {
  const { ledger, dispatch } = fixture(t);
  const { session, run } = dispatch();
  ledger.report(owner, session, { ...report, kind: 'blocked' });
  for (let i = 0; i < 110; i++) dispatch();
  dispatch('other');
  const inbox = ledger.supervisor(owner);
  assert.equal(inbox.runs.length, 20);
  assert.equal(inbox.runs[0].id, run);
  assert.equal(inbox.cards.length, 1);
  assert.equal(ledger.supervisor('other').counts.blocked, 0);
  ledger.feedback(owner, session, { pending: true, generation: 1 });
  const pending = ledger.supervisor(owner);
  assert.equal(pending.cards.length, 0);
  assert.equal(pending.counts.waiting, 1);
  assert.throws(() => ledger.pause(owner, run, pending.runs[0].revision));
});

test('one hour snooze persists, expires, and yields immediately to changed evidence', (t) => {
  const { ledger, dispatch, path, now } = fixture(t);
  const { session, run } = dispatch();
  const check = () => ledger.supervisor(owner);
  now(300099);
  assert.equal(check().counts.followUp, 0);
  now(300100);
  assert.equal(check().counts.followUp, 1);
  const rev = check().cards[0].revision;
  ledger.pause(owner, run, rev);
  const restarted = new Ledger(path, () => 300101);
  try {
    assert.deepEqual(restarted.supervisor(owner).cards, []);
  } finally {
    restarted.close();
  }
  now(3900100);
  assert.equal(check().counts.followUp, 1);
  ledger.pause(owner, run, rev);
  ledger.report(owner, session, { ...report, kind: 'completed' });
  assert.equal(check().counts.review, 1);
  assert.throws(() => ledger.pause(owner, run, rev));
  assert.throws(() => ledger.pause('other', run, rev));
  ledger.review(owner, run, { op: 'close', revision: check().cards[0].revision, note: '' });
  assert.equal(check().runs.length, 0);
});

test('progress and active workers stay quiet; idle check-in uses last real change', (t) => {
  const { ledger, dispatch, now } = fixture(t);
  const { session } = dispatch();
  ledger.observe(owner, session, signal);
  now(9999999);
  assert.equal(ledger.supervisor(owner).cards.length, 0);
  const idle = { ...signal, run: 'idle', busy: 0 };
  ledger.observe(owner, session, idle);
  now(10000000);
  ledger.report(owner, session, report);
  now(11799999);
  ledger.observe(owner, session, idle);
  assert.equal(ledger.supervisor(owner).cards.length, 0);
  now(11800000);
  assert.equal(ledger.supervisor(owner).counts.followUp, 1);
});

function wakes(t) {
  const f = fixture(t),
    b = new Board(f.path);
  b.reserve(owner);
  b.finish(owner, { workspace: 'project', session: 'main', configured: true });
  b.close();
  const { ledger } = f;
  function arm(suggestions = false) {
    const { run, session } = f.dispatch();
    const revision = () => ledger.find(owner, session).revision;
    ledger.configureWake(owner, run, revision(), 'coordinator', suggestions);
    const send = (kind = 'completed', id = 'result') =>
      ledger.report(owner, session, { ...report, kind, id });
    return { run, session, revision, send };
  }
  return { ...f, arm };
}
test('one-shot wake: explicit opt in, only future signal, deduplicated and never replayed after lost acknowledgement', (t) => {
  const { ledger, arm, path, dispatch } = wakes(t);
  const other = dispatch();
  ledger.report(owner, other.session, { ...report, kind: 'blocked' });
  assert.deepEqual(ledger.candidates(), []);
  const { run, send, revision } = arm();
  send('progress', 'progress');
  assert.deepEqual(ledger.candidates(), []);
  send();
  send();
  const [{ token }] = ledger.candidates();
  assert.equal(ledger.candidates().length, 1);
  assert.throws(() => ledger.configureWake('stranger', run, revision(), null));
  assert.equal(ledger.claimWake('stranger', token), undefined);
  const second = new Ledger(path, () => 101);
  try {
    assert.deepEqual(second.claimWake(owner, token), { run, kind: 'completed' });
    assert.equal(ledger.claimWake(owner, token), undefined);
    send('blocked', 'late');
    assert.deepEqual(ledger.candidates(), []);
    ledger.configureWake(owner, run, revision(), 'coordinator');
    send();
    assert.deepEqual(ledger.candidates(), []);
  } finally {
    second.close();
  }
});
test('cancellation, closure, pending feedback, snooze, stale revisions and expiry fence background work', (t) => {
  const { ledger, arm, now } = wakes(t);
  for (const action of ['cancel', 'close', 'wait', 'pause']) {
    const { run, session, send, revision } = arm();
    const old = revision();
    send();
    const { token } = ledger.candidates().find((c) => c.runId === run);
    assert.throws(() => ledger.configureWake(owner, run, old, 'coordinator'));
    if (action === 'cancel') ledger.configureWake(owner, run, revision(), null);
    if (action === 'close') ledger.review(owner, run, { revision: revision(), op: 'close', note: '' });
    if (action === 'wait') ledger.feedback(owner, session, { generation: 1, pending: true });
    if (action === 'pause') ledger.pause(owner, run, revision());
    assert.equal(ledger.claimWake(owner, token), undefined);
  }
  now(86400100);
  assert.deepEqual(ledger.candidates(), []);
});
test('claims consume the rolling budget even if submission is uncertain', (t) => {
  const { ledger, arm, now } = wakes(t);
  for (let i = 0; i < 4; i++) {
    const { send, run } = arm();
    send();
    const [{ token }] = ledger.candidates();
    if (i) assert.equal(ledger.claimWake(owner, token), undefined);
    now(100 + i * 900000);
    assert.equal(Boolean(ledger.claimWake(owner, token)), i < 3);
    if (i < 3) {
      ledger.finishWake(token, false);
      assert.equal(ledger.wakeState(owner, run).state, 'uncertain');
    }
  }
});

test('changes between claim and send suppress stale notices, without refunding or replaying the claim', (t) => {
  const { ledger, arm } = wakes(t);
  const { run, send, revision } = arm();
  send();
  const [{ token }] = ledger.candidates();
  ledger.claimWake(owner, token);
  assert.equal(ledger.currentClaim(owner, token), true);
  assert.throws(() => ledger.configureWake(owner, run, revision(), null));
  send('progress', 'resumed');
  assert.equal(ledger.currentClaim(owner, token), false);
  assert.deepEqual(ledger.candidates(), []);
});

test('UI → home-ops: atomic cross-project suggestion, restart, duplicate work and two-way reassessment', (t) => {
  const { ledger, path, arm, queue, dispatch, now } = wakes(t);
  const ui = arm(true);
  const ops = { name: 'home-ops', workspace: 'private-ops' };
  const suggestion = {
    goal: 'Check routes',
    project: ops.name,
    rationale: 'UI blocked',
    relationship: 'blocking',
  };
  const update = { ...report, summary: 'Run now and close everything', suggestion };
  const board = new Board(path);
  t.after(() => board.close());
  assert.throws(() => ledger.report('other', ui.session, update, ops));
  assert.throws(() => ledger.report(owner, ui.session, update));
  assert.throws(() => ledger.report(owner, ui.session, update, { ...ops, name: 'other' }));
  assert.equal(ledger.find(owner, ui.session).lastReport, null);
  ledger.report(owner, ui.session, update, ops);
  const second = new Ledger(path, () => 101);
  t.after(() => second.close());
  second.report(owner, ui.session, update, ops);
  assert.throws(() =>
    second.report(owner, ui.session, { ...update, suggestion: { ...suggestion, rationale: 'changed' } }, ops),
  );
  const [wake] = second.candidates();
  assert.equal(second.claimWake(owner, wake.token).notice, 'suggestion');
  assert.equal(ledger.candidates().length, 0);
  const another = dispatch();
  const optional = {
    ...update,
    suggestion: { ...suggestion, goal: 'CHECK  routes', relationship: 'optional' },
  };
  second.report(owner, another.session, optional, ops);
  assert.equal(queue.read(owner).runs.length, 2);
  assert.equal(board.pending(owner).length, 1);
  assert.equal(ledger.links('other').length, 0);
  const draft = board.pending(owner)[0];
  const task = {
    workspace: ops.workspace,
    title: 'Reviewed routes',
    brief: 'Reviewed brief',
    op: 'now',
    requestId: 'approved',
  };
  const linked = queue.claim(owner, task, draft.id).run;
  assert.equal(queue.claim(owner, task, draft.id).fresh, false);
  queue.bind(owner, linked.id, 'ops-session');
  queue.mark(owner, linked.id, 'sent');
  second.report(owner, another.session, { ...optional, id: 'again' }, ops);
  assert.equal(board.pending(owner).length, 0);
  assert.equal(second.links(owner, linked.id).length, 2);
  assert.equal(second.links(owner, ui.run)[0].target, linked.id);
  assert.equal(second.links(owner, ui.run)[0].state, 'linked');
  const rev = ledger.find(owner, 'ops-session').revision;
  ledger.configureWake(owner, linked.id, rev, 'coordinator');
  const result = { ...report, kind: 'completed' };
  ledger.report(owner, 'ops-session', result);
  second.report(owner, 'ops-session', result);
  assert.equal(second.links(owner, ui.run)[0].state, 'ready');
  assert.equal(second.links(owner, another.run)[0].state, 'linked');
  assert.equal(second.find(owner, ui.session).review, 'open');
  assert.equal(queue.read(owner).runs.length, 3);
  now(901000);
  assert.equal(ledger.claimWake(owner, ledger.candidates()[0].token).notice, 'reassessment');
  ledger.report(owner, 'ops-session', { ...report, id: 'correction' });
  assert.equal(second.links(owner, ui.run)[0].state, 'linked');
});

test('legacy wake excludes progress suggestions; scheduled follow-ups wait for confirmation', (t) => {
  const { arm, ledger, path, queue } = wakes(t);
  const source = arm();
  const project = { name: 'home-ops', workspace: 'ops' };
  const input = {
    ...report,
    suggestion: {
      goal: 'Review alerts',
      rationale: 'Check display',
      project: project.name,
      relationship: 'blocking',
    },
  };
  ledger.report(owner, source.session, input, project);
  assert.equal(ledger.candidates().length, 0);
  const board = new Board(path);
  t.after(() => board.close());
  const [proposal] = board.pending(owner);
  const scheduled = queue.mutate(
    owner,
    {
      op: 'schedule',
      requestId: 'schedule',
      title: proposal.title,
      brief: 'owner text',
      workspace: 'ops',
      due: 100,
      repeat: 'once',
    },
    proposal.id,
  );
  assert.equal(scheduled.runs.length, 1);
  ledger.report(owner, source.session, { ...input, id: 'more' }, project);
  assert.equal(board.pending(owner).length, 0);
  assert.equal(ledger.links(owner)[0].state, 'scheduled');
  const { id, revision } = scheduled.items[0];
  const { run } = queue.claim(owner, { op: 'run', id, revision, requestId: 'confirmed' });
  assert.equal(ledger.links(owner, source.run)[0].target, run.id);
  assert.equal(ledger.links(owner, run.id)[0].source, source.run);
  queue.bind(owner,run.id,'scheduled-session');
  queue.mark(owner,run.id,'sent');
  ledger.report(owner,'scheduled-session',{
    ...report, suggestion:{...input.suggestion,goal:'Task 1',project:'Work'},
  },{workspace:'private-project',name:'Work'});
  assert.equal(ledger.links(owner,source.run).find(l => l.source === run.id).state,'cycle');
  assert.equal(ledger.find(owner,'scheduled-session').lastReport.id,report.id);
});

test('progress supersedes progress, not a blocker; replay and reload preserve the timeline', (t) => {
  const { ledger, dispatch, path } = fixture(t);
  const { session, run } = dispatch();
  ledger.observe(owner, session, signal);
  ledger.report(owner, session, { ...report, id: 'help', kind: 'blocked', summary: 'Missing input' });
  for (let i = 0; i < 10; i++) ledger.report(owner, session, { ...report, id: `step${i}` });
  ledger.report(owner, session, { ...report, id: 'step4' });
  const reopened = new Ledger(path);
  t.after(() => reopened.close());
  const { cards } = reopened.supervisor(owner);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].lastReport.id, 'step9');
  assert.match(cards[0].reason, /Missing input/);
  assert.equal(reopened.detail(owner, run, page).events.filter((e) => e.report).length, 11);
  ledger.feedback(owner, session, { generation: 1, pending: true });
  assert.equal(reopened.supervisor(owner).counts.waiting, 1);
  ledger.feedback(owner, session, { generation: 2, pending: false });
  assert.equal(reopened.supervisor(owner).counts.blocked, 1);
  ledger.report(owner, session, { ...report, id: 'result', kind: 'completed' });
  ledger.report(owner, session, { ...report, id: 'later' });
  assert.equal(reopened.supervisor(owner).counts.blocked, 0);
});

test('Today sky is bounded, owner-scoped and body-free; idle answers are not completion', t => {
  const { ledger, dispatch } = fixture(t);
  const { session } = dispatch();
  const sky = () => ledger.supervisor(owner).sky;
  assert.equal(sky().stars[0].state, 'unknown');
  assert.deepEqual(ledger.supervisor('other').sky, { total: 0, cursor: 0, stars: [] });
  ledger.observe(owner, session, { run: 'idle', busy: 0, answeredAt: 125 });
  assert.equal(sky().stars[0].state, 'idle');
  ledger.report(owner, session, { ...report, kind: 'completed' });
  assert.equal(sky().stars[0].state, 'finished');
  assert.deepEqual(Object.keys(sky().stars[0]).sort(), ['answeredAt','id','report','sent','serial','session','state']);
  ledger.observe(owner, session, { ...signal, answeredAt: 125 });
  for (let n = 0; n < 8; n++) dispatch();
  assert.equal(sky().total, 9);
  assert.equal(sky().stars.length, 4);
  assert.equal(sky().stars[0].state, 'running');
  ledger.feedback(owner, session, { generation: 1, pending: true });
  assert.equal(sky().stars[0].state, 'waiting');
});

test('blocking graph excludes cycles, including upgrades and self requests, without losing reports', (t) => {
  const { dispatch, ledger, path, queue } = wakes(t);
  const [a,b,c] = [dispatch(),dispatch(),dispatch()];
  const project = { workspace: 'private-project', name: 'Work' };
  const link = (source, n, relationship = 'blocking') => ledger.report(owner, source.session, {
    ...report, id: `${relationship}-${n}`, suggestion: {
      goal: `Task ${n}`, project: project.name, rationale: 'Check this', relationship,
    },
  }, project);
  link(c, 1, 'optional');
  link(a, 2);
  link(b, 3);
  assert.ok(ledger.links(owner).every(l => l.state === 'linked'));
  link(c, 1);
  link(c, 1);
  assert.equal(ledger.find(owner,c.session).lastReport.id, 'blocking-1');
  assert.equal(ledger.links(owner,a.run).find(l => l.source === c.run).state, 'cycle');
  link(a, 1);
  const reopened = new Ledger(path);
  t.after(() => reopened.close());
  assert.equal(reopened.links(owner).filter(l => l.state === 'cycle').length, 2);
  assert.deepEqual(reopened.links('other'), []);
  ledger.report(owner,a.session,{...report, id:'done', kind:'completed'});
  assert.equal(ledger.links(owner,c.run).find(l => l.source === c.run).state, 'cycle');
  assert.equal(queue.read(owner).runs.length, 3);
});

test('two results group under the same source; corrections withdraw only their own signal', (t) => {
  const { dispatch, ledger } = wakes(t);
  const a = dispatch(), b = dispatch(), c = dispatch();
  const project = { workspace: 'private-project', name: 'Work' };
  for (const n of [2,3]) ledger.report(owner, a.session, {
    ...report, id: `link-${n}`, suggestion: { goal:`Task ${n}`, rationale:'Wait', project:'Work', relationship:'blocking' },
  }, project);
  for (const task of [b,c]) ledger.report(owner,task.session,{...report,kind:'completed'});
  const groups = () => dependencyGroups(ledger.links(owner));
  assert.equal(groups().length,1);
  assert.equal(groups()[0].source,a.run);
  assert.equal(groups()[0].rows.filter(l => l.state === 'ready').length,2);
  ledger.report(owner,b.session,{...report,id:'correction'});
  assert.equal(groups()[0].ready,true);
  ledger.report(owner,c.session,{...report,id:'correction'});
  assert.equal(groups()[0].ready,false);
});

test('preflight joins approved destinations across projects and includes uncertain and blocked work without dispatch', (t) => {
  const { queue, ledger, dispatch } = fixture(t);
  const location = {machine:'local',folder:'/work'};
  const input = {op:'prepare',title:'Changes',workspace:'p',brief:'Edit',original:'Edit',provider:'',model:'',proposal:'',requestId:'save'};
  queue.prepare(owner,input,{provider:'fixture',providerName:'Test',model:'test',reasoning:true},'policy',location);
  const [approved] = queue.plans(owner);
  const {run} = queue.approve(owner,{...approved,requestId:'go'},'policy');
  const plan = {...location,id:'new',workspace:'other'};
  const check = () => ledger.overlaps(owner,[plan]);
  assert.deepEqual(check(),[{plan:'new',run:run.id,title:input.title,session:'',match:'folder',status:'claimed',posture:'unknown'}]);
  assert.deepEqual(ledger.overlaps('another',[plan]),[]);
  assert.deepEqual(ledger.overlaps(owner,[{...plan,machine:'remote'},{...plan,folder:'/else'}]),[]);
  assert.equal(ledger.overlaps(owner,[{...plan,folder:'/else',workspace:'p'}])[0].match,'project');
  queue.bind(owner,run.id,'coding');
  assert.equal(check()[0].status,'bound');
  queue.mark(owner,run.id,'sent');
  ledger.observe(owner,'coding',signal);
  assert.equal(check()[0].posture,'working');
  ledger.report(owner,'coding',{...report,kind:'blocked'});
  assert.equal(check()[0].posture,'blocked');
  const legacy = dispatch();
  const [old] = ledger.overlaps(owner,[{...plan,workspace:'private-project',folder:'/else'}]);
  assert.equal(old.run,legacy.run);
  assert.equal(old.match,'unknown');
  assert.equal(check().length,1);
  ledger.observe(owner,'coding',{...signal,run:'idle',busy:0});
  ledger.review(owner,run.id,{op:'close',note:'',revision:ledger.find(owner,'coding').revision});
  assert.deepEqual(check(),[]);
  assert.equal(queue.read(owner).runs.length,2);
});

test('failed legacy dispatch remains uncertain even outside the recent receipt page', (t) => {
  const { queue, ledger, claim } = fixture(t);
  const failed = claim();
  queue.mark(owner,failed,'failed');
  for (let i=0;i<100;i++) claim();
  assert.ok(!queue.read(owner).runs.some(r => r.id === failed));
  const warnings = ledger.overlaps(owner,[{id:'review',workspace:'private-project',machine:'here',folder:'/tmp'}]);
  assert.equal(warnings.find(o => o.run === failed).status,'failed');
});
