import assert from 'node:assert/strict';
import { test } from 'node:test';
import { COUNT_POLL_MS, COUNT_RETRY_MS, createCountsReader, parseWorkspaceCounts } from './counts.ts';
import { sidebarBadges } from './sidebar-badges.ts';

// The sidebar counts, without a browser: the shape a count must have, the words the rail uses, and the one loop that reads
// them - including what it does when the relay has no such feature, when the pod is unreachable, and while the tab is
// hidden.

const counts = (tasks = { running: 2, paused: 1 }, inbox = { questions: 3, reports: 1 }) => ({ tasks, inbox });
// Let every promise chain of one read settle. `setImmediate` drains the microtask queue without advancing the mocked
// clock, so a read that needs a couple of hops (the aggregate, then the one read queued behind it) is finished when this
// resolves, while a poll timer still only fires on an explicit `t.mock.timers.tick`.
const flush = () => new Promise(resolve => setImmediate(resolve));

test('counts are only read from four whole, non-negative numbers', () => {
  assert.deepEqual(parseWorkspaceCounts({ tasks: { running: 0, paused: 4 }, inbox: { questions: 1, reports: 0 } }), {
    tasks: { running: 0, paused: 4 }, inbox: { questions: 1, reports: 0 },
  });
  for (const payload of [
    null,
    [],
    {},
    { tasks: { running: 1, paused: 0 } },
    { tasks: { running: 1 }, inbox: { questions: 0, reports: 0 } },
    { tasks: { running: -1, paused: 0 }, inbox: { questions: 0, reports: 0 } },
    { tasks: { running: 1.5, paused: 0 }, inbox: { questions: 0, reports: 0 } },
    { tasks: { running: '1', paused: 0 }, inbox: { questions: 0, reports: 0 } },
    { tasks: { running: 1, paused: 0 }, inbox: { questions: 0 } },
  ]) {
    assert.throws(() => parseWorkspaceCounts(payload), /Unexpected counts response/, JSON.stringify(payload));
  }
});

test('the rail spells out each count and state, and claims nothing while they are unknown', () => {
  const tasks = sidebarBadges('tasks', counts());
  assert.deepEqual(tasks.badges, [
    { key: 'running', count: 2, label: 'running' },
    { key: 'paused', count: 1, label: 'paused' },
  ]);
  assert.equal(tasks.description, '2 running tasks, 1 paused task');

  const inbox = sidebarBadges('inbox', counts());
  assert.deepEqual(inbox.badges, [
    { key: 'questions', count: 3, label: 'open questions' },
    { key: 'reports', count: 1, label: 'open reports' },
  ]);
  assert.equal(inbox.description, '3 open questions, 1 open report');

  // One of each reads in the singular, and a genuine zero keeps its chip: "nothing is running" is a fact, and it is what
  // makes the no-chip state of an outage distinguishable from an empty queue.
  const idle = sidebarBadges('tasks', counts({ running: 1, paused: 0 }));
  assert.equal(idle.description, '1 running task, 0 paused tasks');
  assert.deepEqual(idle.badges, [
    { key: 'running', count: 1, label: 'running' },
    { key: 'paused', count: 0, label: 'paused' },
  ]);
  assert.deepEqual(sidebarBadges('tasks', counts({ running: 0, paused: 0 })).badges.map(badge => badge.count), [0, 0]);
  assert.equal(sidebarBadges('inbox', counts(undefined, { questions: 1, reports: 0 })).description, '1 open question, 0 open reports');

  // Unknown is not zero: an outage or a relay without the feature shows no chip and says nothing.
  for (const view of ['tasks', 'inbox']) {
    assert.deepEqual(sidebarBadges(view, undefined), { badges: [], description: '' });
  }
});

function setup(t, read, options = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const snapshots = [];
  const calls = [];
  let visible = true;
  const reader = createCountsReader({
    read: signal => { calls.push(signal); return read(signal); },
    publish: snapshot => snapshots.push(snapshot),
    isVisible: () => visible,
    ...options,
  });
  t.after(() => reader.dispose());
  return { reader, calls, snapshots, latest: () => snapshots.at(-1), setVisible: value => { visible = value; } };
}

test('one read serves the sidebar, and a failure keeps the last true counts instead of zeroing them', async t => {
  let outcome = { counts: counts() };
  const { reader, calls, latest } = setup(t, async () => outcome);
  reader.show();
  await flush();
  assert.deepEqual(latest(), { counts: counts(), error: '' });
  assert.equal(calls.length, 1);

  // A poll that fails publishes the outage with the counts it already had: no badge changes to a false zero.
  outcome = { error: 'Manolo is unreachable right now.' };
  t.mock.timers.tick(COUNT_POLL_MS);
  await flush();
  assert.equal(calls.length, 2);
  assert.deepEqual(latest(), { counts: counts(), error: 'Manolo is unreachable right now.' });

  // A failing read backs off: the next tick is the slow one, and success resumes the ordinary cadence.
  t.mock.timers.tick(COUNT_POLL_MS);
  await flush();
  assert.equal(calls.length, 2);
  outcome = { counts: counts({ running: 0, paused: 0 }, { questions: 0, reports: 0 }) };
  t.mock.timers.tick(COUNT_RETRY_MS - COUNT_POLL_MS);
  await flush();
  assert.equal(calls.length, 3);
  assert.deepEqual(latest(), { counts: counts({ running: 0, paused: 0 }, { questions: 0, reports: 0 }), error: '' });
  t.mock.timers.tick(COUNT_POLL_MS - 1);
  await flush();
  assert.equal(calls.length, 3);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(calls.length, 4);
});

test('a second ask while a read is in flight is one request, and the answer that lands is the newest state', async t => {
  const pending = [];
  const { reader, calls } = setup(t, () => new Promise(resolve => pending.push(resolve)));
  reader.show();
  await flush();
  // A receipt in the Inbox and a poll landing together must not become two competing reads.
  void reader.refresh();
  void reader.refresh();
  await flush();
  assert.equal(calls.length, 1);
  pending.shift()({ counts: counts() });
  await flush();
  // The coalesced reads re-ran once, so the counts describe the state after the response, not before it.
  assert.equal(calls.length, 2);
  pending.shift()({ counts: counts({ running: 1, paused: 0 }) });
  await flush();
  assert.equal(calls.length, 2);
});

test('a hidden tab keeps no loop, and showing it again reads once and re-arms', async t => {
  const { reader, calls, latest, setVisible } = setup(t, async () => ({ counts: counts() }));
  reader.show();
  await flush();
  assert.equal(calls.length, 1);

  setVisible(false);
  reader.hide();
  t.mock.timers.tick(COUNT_POLL_MS * 4);
  await flush();
  assert.equal(calls.length, 1, 'nothing is read while the sidebar is hidden');

  setVisible(true);
  reader.show();
  await flush();
  assert.equal(calls.length, 2);
  assert.deepEqual(latest().counts, counts());
  t.mock.timers.tick(COUNT_POLL_MS);
  await flush();
  assert.equal(calls.length, 3, 'the loop is armed again');
});

test('a disposed reader publishes nothing, even from a read that was already in flight', async t => {
  let settle;
  const snapshots = [];
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const reader = createCountsReader({
    read: () => new Promise(resolve => { settle = resolve; }),
    publish: snapshot => snapshots.push(snapshot),
  });
  reader.show();
  await flush();
  reader.dispose();
  settle({ counts: counts() });
  await flush();
  assert.deepEqual(snapshots, []);
  t.mock.timers.tick(COUNT_POLL_MS * 2);
  await flush();
  assert.deepEqual(snapshots, []);
});

test('a read answers whether it applied: hidden no, failed no, landed yes - and a coalesced caller shares the one that did', async t => {
  // The freshness coordinator records a revision vector as covered only when the readers say their read landed. The badges are
  // one of those readers, so this answer is load-bearing: a `true` for a read that never happened would let a handshake skip
  // the read that fixes the badge.
  let outcome = { counts: counts() };
  const { reader, calls, setVisible } = setup(t, async () => outcome);

  setVisible(false);
  assert.equal(await reader.refresh(), false, 'a hidden tab reads nothing, so it applied nothing');
  assert.equal(calls.length, 0);

  setVisible(true);
  assert.equal(await reader.refresh(), true, 'a read that published is a read that applied');

  outcome = { error: 'Manolo is unreachable right now.' };
  assert.equal(await reader.refresh(), false, 'a failed read is not coverage');

  // One read in flight, a second caller during it: the follower is answered by the read taken after it, so it is covered.
  const pending = [];
  const queued = [];
  const reader2 = createCountsReader({
    read: () => new Promise(resolve => pending.push(resolve)),
    publish: () => { queued.push(1); },
  });
  t.after(() => reader2.dispose());
  const first = reader2.refresh();
  const second = reader2.refresh();
  await flush();
  assert.equal(pending.length, 1, 'one read is on the wire');
  pending.shift()({ counts: counts() });
  await flush();
  assert.equal(pending.length, 1, 'the coalesced caller is answered by one trailing read');
  assert.equal(await first, true);
  pending.shift()({ counts: counts({ running: 1, paused: 0 }) });
  assert.equal(await second, true, 'and that trailing read applied');
});
