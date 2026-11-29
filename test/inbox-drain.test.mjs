import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { createInboxDrainer } from '../src/inbox-drain.mjs';
import { openInboxStore } from '../src/inbox-store.mjs';
import { openTurnStore } from '../src/turn-store.mjs';

// Stage 8 of slice S1 (design §8 "Handoff windows"): the Inbox continuation drainer must not be able to take the worker
// down. It runs on a timer, `void`-ed, with no caller to catch anything, so a rejection is an unhandled one and a process
// exit - and the exit interrupts every in-flight turn of the pod, which is far worse than the answer it was recording.
//
// The defect this closes was exact: the per-intent catch called `inbox.retry` *inside* the same catch block, so a database
// that was locked during a failing admission made the bookkeeping throw too. The throw escaped the loop, the `finally`
// cleared the guard, the `void`-ed promise rejected, and the worker died restarting. These tests drive the drain with a
// real store and real database - only the two things that can fail are injected, so the assertion is about the loop rather
// than about a mock's shape.
const agentId = 'canary';
const owner = 'owner';

async function store(t) {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-inbox-drain-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const turns = openTurnStore(join(dir, 'harness.sqlite'));
  t.after(() => { try { turns.db.close(); } catch { /* a case closed it already */ } });
  const inbox = openInboxStore(turns.db);
  return { turns, inbox };
}

// One answered question: the receipt and the continuation intent committed together, which is what the drainer owes a turn
// for. The prompt is the owner's own words, and the test asserts they never reach a log line.
const answer = 'YES-MARKER: yes, water the garden';
// A second question is a second parent turn and a second key, which is what makes it a separate obligation.
function owed(inbox, variant = '1') {
  const asked = inbox.ask({
    agent: agentId, owner, parentTurn: variant.repeat(64), parentClientId: `parent-${variant}`,
    prompt: 'Shall I water the garden?', idempotencyKey: `ask-${variant}`,
  });
  const receipt = inbox.respond({ owner, agent: agentId, id: asked.id, answer });
  assert.ok(receipt.continuationTurnId, 'an answer owes exactly one continuation');
  return receipt.continuationTurnId;
}

function quiet() {
  const lines = [];
  return { lines, log: { error: message => lines.push(message) } };
}

test('a retry that itself throws cannot reject the drain or lose the intent', async t => {
  const { turns, inbox } = await store(t);
  const continuation = owed(inbox);
  const { lines, log } = quiet();
  // The admission fails, and the bookkeeping that records the failure fails the same way: the exact sequence that used to
  // end the process.
  const failing = {
    ...inbox,
    retry() { throw new Error('database is locked'); },
  };
  const drainer = createInboxDrainer({
    inbox: failing, turns: { put: async () => { throw new Error('database is locked'); } },
    store: turns, agent: agentId, record: () => {}, log,
  });

  // Driven the way the worker drives it: `void`-ed, so a rejection would be an unhandled one. None may occur.
  const unhandled = [];
  const onUnhandled = error => unhandled.push(error);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));
  for (let tick = 0; tick < 3; tick += 1) {
    void drainer.drain();
    await sleep(10);
  }
  await Promise.allSettled([]);
  assert.deepEqual(unhandled, [], 'a failing tick is not an unhandled rejection');

  // The obligation is untouched and still pending, which is what makes the next tick a retry rather than a lost answer.
  const intent = inbox.intent(continuation);
  assert.equal(intent.state, 'pending');
  assert.equal(intent.attempts, 0, 'the retry that could not be recorded records nothing, and loses nothing');
  // Reported once per intent rather than once per tick, and never with the answer's text in it.
  assert.equal(lines.length, 1, 'one line, however many ticks fail');
  assert.ok(!lines.some(line => line.includes('YES-MARKER')), 'never the answer text');
});

test('a failed admission is recorded once, and the intent stays pending with a retry deadline', async t => {
  const { turns, inbox } = await store(t);
  const continuation = owed(inbox);
  const { lines, log } = quiet();
  const drainer = createInboxDrainer({
    inbox, turns: { put: async () => { throw new Error('turn service refused'); } },
    store: turns, agent: agentId, record: () => {}, log,
  });
  await drainer.drain();
  await drainer.drain();
  await drainer.drain();
  const intent = inbox.intent(continuation);
  assert.equal(intent.state, 'pending');
  assert.equal(intent.attempts, 1, 'each tick that fails records one attempt');
  assert.ok(intent.next_at > Date.now() - 1, 'and a local backoff deadline, so a failure is not a spin');
  assert.equal(lines.length, 1);
  assert.ok(!lines.some(line => line.includes('YES-MARKER')));
});

test('a store that fails after the turn was accepted leaves the intent pending too', async t => {
  const { turns, inbox } = await store(t);
  const continuation = owed(inbox);
  const { lines, log } = quiet();
  // The turn service accepted the turn; the row that records it failed. The continuation is idempotent under its own ID, so
  // admitting it again is safe - which is exactly why the intent must survive.
  const drainer = createInboxDrainer({
    inbox, turns: { put: async () => ({ status: 'pending' }) },
    store: { ...turns, admit() { throw new Error('database is locked'); } },
    agent: agentId, record: () => {}, log,
  });
  await drainer.drain();
  assert.equal(inbox.intent(continuation).state, 'pending');
  assert.equal(inbox.intent(continuation).attempts, 1);
  assert.equal(lines.length, 1);
});

test('a database that is closed under the drainer is a failed tick, not a dead process', async t => {
  const { turns, inbox } = await store(t);
  const continuation = owed(inbox);
  const { log } = quiet();
  const drainer = createInboxDrainer({
    inbox, turns: { put: async () => ({ status: 'pending' }) }, store: turns, agent: agentId, record: () => {}, log,
  });
  // Nothing can be read or written any more: `pending()` itself throws, which is the top of the loop.
  turns.db.close();
  await drainer.drain();
  assert.ok(continuation);
});

test('a discharged intent is admitted once and stops being drained', async t => {
  const { turns, inbox } = await store(t);
  const continuation = owed(inbox);
  const admitted = [];
  const { lines, log } = quiet();
  const drainer = createInboxDrainer({
    inbox, turns: { put: async () => ({ status: 'pending' }) },
    store: { ...turns, admit: args => admitted.push(args) },
    agent: agentId, record: () => {}, log,
  });
  await drainer.drain();
  await drainer.drain();
  assert.equal(admitted.length, 1, 'one continuation, however many ticks see it');
  // It is admitted under its own ID as the idempotency key, as the work-session continuation it is.
  assert.equal(admitted[0].clientId, continuation);
  assert.equal(admitted[0].continuation, true);
  assert.equal(inbox.intent(continuation).state, 'admitted');
  assert.deepEqual(lines, []);
});

// With no tick - `MANOLO_INBOX_DRAIN_MS=0` - traffic is the only thing that drains. A pass that read `pending()` before an
// answer committed would miss it, so a request that lands during a pass asks for one more pass instead of being dropped;
// this is what turns an ordinary turn or Inbox read into a guarantee rather than a race.
test('an obligation that commits during a pass is drained by the same drain, not a later one', async t => {
  const { turns, inbox } = await store(t);
  const first = owed(inbox);
  let second;
  let passes = 0;
  const drainer = createInboxDrainer({
    inbox,
    turns: {
      put: async () => {
        passes += 1;
        // The second answer commits while the first is being admitted, which the running pass's snapshot cannot contain.
        second ??= owed(inbox, 'b');
        return { status: 'pending' };
      },
    },
    store: turns, agent: agentId, record: () => {}, log: quiet().log,
  });
  await drainer.drain();
  assert.equal(inbox.intent(first).state, 'admitted');
  assert.equal(inbox.intent(second).state, 'admitted', 'the coalesced pass discharged what arrived mid-pass');
  assert.ok(passes >= 2, 'the second pass is the one that saw it');
});
