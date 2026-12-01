import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSessionListReader, indexSessions, parseSessionList } from './session-list.ts';

const session = (id, parentTurnId, status = 'running', title = id) => ({ id, parentTurnId, status, title, target: 'pod' });
const running = session('running-id', 'turn-one');
const ended = session('ended-id', 'turn-one', 'done');
const list = (...sessions) => ({ sessions });
const flush = () => Promise.resolve();

function setup(t, read) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const snapshots = [];
  const calls = [];
  const reader = createSessionListReader({
    now: Date.now,
    read: signal => { calls.push(signal); return read(signal); },
    publish: snapshot => snapshots.push(snapshot),
  });
  t.after(() => reader.dispose());
  return { reader, calls, latest: () => snapshots.at(-1) };
}

test('index uses the exact relay parentTurnId, including ended sessions and preserving wire order', () => {
  const other = session('other-id', 'turn-two', 'failed', running.title);
  const unattributed = session('unattributed-id', undefined);
  const invalidParent = session('invalid-parent-id', '../turn-one');
  const indexed = indexSessions(parseSessionList(list(ended, other, unattributed, running, invalidParent)));
  assert.deepEqual([...indexed], [['turn-one', [ended, running]], ['turn-two', [other]]]);
  assert.equal(indexed.has('TURN-ONE'), false);
  assert.equal(indexed.has('running-id'), false);
  assert.throws(() => parseSessionList(list(session('../sessions', 'turn-one'))), /Unexpected session response/);
});

test('a pending turn polls at 2s, backs off to 15s on failure, keeps links, and stops at the deadline', async t => {
  let outcome = list(running);
  const { reader, calls, latest } = setup(t, async () => outcome);
  reader.refreshForTurn(18_000);
  await flush();
  assert.deepEqual(latest().sessions, [running]);
  assert.equal(calls.length, 1);

  outcome = { error: 'Transient failure', blocked: false };
  t.mock.timers.tick(1_999);
  assert.equal(calls.length, 1);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(calls.length, 2);
  assert.deepEqual(latest().sessions, [running]);
  assert.equal(latest().error, 'Transient failure');

  outcome = list(ended);
  t.mock.timers.tick(14_999);
  assert.equal(calls.length, 2);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(calls.length, 3);
  assert.deepEqual(latest().sessions, [ended]);
  t.mock.timers.tick(2_000);
  assert.equal(calls.length, 3, 'the next tick is past the deadline');
});

test('settlement queues one final read behind an in-flight list read and does not continue polling', async t => {
  const replies = [];
  const { reader, calls, latest } = setup(t, () => new Promise(resolve => replies.push(resolve)));
  reader.refreshForTurn(60_000);
  reader.refreshForTurn(60_000); // A history refresh also wants a new read.
  reader.refreshForTurn(0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].aborted, false);
  replies[0](list(running));
  await flush();
  assert.equal(calls.length, 2);
  replies[1](list(ended));
  await flush();
  assert.deepEqual(latest().sessions, [ended]);
  t.mock.timers.tick(60_000);
  assert.equal(calls.length, 2);
});

test('authorization/unavailable drops links and suppresses automatic reads until manual Refresh', async t => {
  let outcome = list(running);
  const { reader, calls, latest } = setup(t, async () => outcome);
  reader.refreshForTurn(60_000);
  await flush();

  outcome = { error: 'Sign in as an owner and try again.', blocked: true };
  t.mock.timers.tick(2_000);
  await flush();
  assert.equal(latest().sessions, undefined);
  assert.equal(latest().blocked, true);
  t.mock.timers.tick(20_000);
  await reader.refresh();
  reader.refreshForTurn(0);
  assert.equal(calls.length, 2);

  outcome = list(ended);
  const forced = reader.refresh({ force: true });
  assert.equal(latest().forced, true);
  await forced;
  assert.equal(calls.length, 3);
  assert.deepEqual(latest(), { sessions: [ended], error: '', blocked: false, forced: false });
});

test('dispose aborts outstanding reads and ignores any late outcome', async t => {
  let resolve;
  const { reader, calls, latest } = setup(t, () => new Promise(settle => { resolve = settle; }));
  reader.refreshForTurn(60_000);
  reader.dispose();
  assert.equal(calls[0].aborted, true);
  resolve(list(running));
  await flush();
  assert.equal(latest(), undefined);
  t.mock.timers.tick(60_000);
  assert.equal(calls.length, 1);
});
