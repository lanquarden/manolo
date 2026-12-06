import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEGRADED_COUNTS_POLL_MS, DEGRADED_INBOX_POLL_MS, DEGRADED_TASKS_POLL_MS, DIRTY_WINDOW_MS, EVENT_TOPICS,
  MAX_EVENT_BYTES, createWorkspaceFreshness, parseEventFrame, readEventStream,
} from '../web/features/workspace/events.ts';

// The browser's freshness state machine, driven without a browser: an injected clock, an injected stream and an injected
// visibility source. Every case below is a property a tab has to hold whatever the network does, and every one of them is
// deterministic - no sleep, no wall clock, no server.
//
// The three claims the panels rely on:
//   - while the stream is healthy the coordinator asks for **one** baseline and then only what a commit names;
//   - a batch is coalesced, with one trailing batch, so a burst of commits is one read;
//   - every way a stream can be missing ends in the same place - bounded fallback polling and a backoff with jitter - and
//     never in a loop of catch-up readstorm or a stream that retries behind an ended sign-in.

// A clock a test drives by hand. It runs the callbacks due at each step, in time order, so backoff arithmetic is asserted
// rather than waited for.
function fakeClock() {
  let now = 0;
  let nextId = 1;
  const pending = new Map();
  return {
    now: () => now,
    setTimeout(fn, ms) {
      const id = nextId++;
      pending.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimeout(id) {
      pending.delete(id);
    },
    async advance(ms) {
      const target = now + ms;
      for (;;) {
        const due = [...pending.entries()].filter(([, entry]) => entry.at <= target).sort((a, b) => a[1].at - b[1].at);
        if (due.length === 0) break;
        const [id, entry] = due[0];
        pending.delete(id);
        now = entry.at;
        entry.fn();
        // A callback may start a promise chain (an attach); let it settle before the next timer.
        await new Promise(resolve => setImmediate(resolve));
      }
      now = target;
      await new Promise(resolve => setImmediate(resolve));
    },
    pendingCount: () => pending.size,
  };
}

function harness({ visible = true, expired = false, connect } = {}) {
  const clock = fakeClock();
  const baselines = [];
  const dirty = [];
  const states = [];
  const visibility = new Set();
  const online = new Set();
  let attempts = 0;
  const streams = [];
  const coordinator = createWorkspaceFreshness({
    connect: (signal, onFrame) => {
      attempts += 1;
      if (connect) return connect({ signal, onFrame, attempts, clock });
      // The default: a stream that stays open until the test ends it, and reports ready at once.
      return new Promise(resolve => {
        const stream = {
          signal, onFrame, ended: resolve, epoch: 'epoch-abc12345',
          vector: { tasks: 0, inbox: 0, questions: 0, notes: 0 },
          ready(revisions = { tasks: 1 }) {
            this.vector = { ...this.vector, ...revisions };
            onFrame({ type: 'ready', epoch: this.epoch, revisions: this.vector });
          },
          dirty(topics, revisions) {
            if (revisions) this.vector = { ...this.vector, ...revisions };
            onFrame({ type: 'dirty', topics, revisions: this.vector });
          },
          reset: reason => onFrame({ type: 'reset', reason }),
          end: () => resolve(),
        };
        streams.push(stream);
      });
    },
    onBaseline: reason => baselines.push(reason),
    onDirty: topics => dirty.push([...topics]),
    onStateChange: state => states.push(state),
    isVisible: () => visible,
    watchVisibility: listener => { visibility.add(listener); return () => visibility.delete(listener); },
    watchOnline: listener => { online.add(listener); return () => online.delete(listener); },
    expired: () => expired,
    random: () => 0.5,
    dirtyWindowMs: DIRTY_WINDOW_MS,
    initialBackoffMs: 1_000,
    maxBackoffMs: 60_000,
    timers: clock,
  });
  return {
    coordinator, clock, baselines, dirty, states, streams, attempts: () => attempts,
    show() { visible = true; for (const listener of [...visibility]) listener(); },
    hide() { visible = false; for (const listener of [...visibility]) listener(); },
    // Browsers fire `online` when connectivity returns; the shell passes it through unchanged.
    goOnline() { for (const listener of [...online]) listener(); },
    // The shell calls this once when the sign-in latch closes.
    expire() { expired = true; coordinator.expire(); },
  };
}

test('frames are small, typed and validated; anything else is undefined', () => {
  assert.deepEqual(parseEventFrame('{"v":1,"type":"ping"}'), { type: 'ping' });
  assert.deepEqual(parseEventFrame('{"v":1,"type":"reset","reason":"rotate"}'), { type: 'reset', reason: 'rotate' });
  assert.deepEqual(parseEventFrame('{"v":1,"type":"ready","epoch":"epoch-abc12345","revisions":{"tasks":3}}'),
    { type: 'ready', epoch: 'epoch-abc12345', revisions: { tasks: 3, inbox: 0, questions: 0, notes: 0 } });
  assert.deepEqual(parseEventFrame('{"v":1,"type":"dirty","topics":["notes","tasks"],"revisions":{"tasks":4}}'),
    { type: 'dirty', topics: ['tasks', 'notes'], revisions: { tasks: 4, inbox: 0, questions: 0, notes: 0 } });
  for (const refused of [
    '', '{}', '{"v":2,"type":"ready","epoch":"epoch-abc12345","revisions":{}}',
    '{"v":1,"type":"payload"}', '{"v":1,"type":"dirty","topics":[],"revisions":{}}',
    '{"v":1,"type":"dirty","topics":["secrets"],"revisions":{}}',
    '{"v":1,"type":"ready","epoch":"short","revisions":{}}',
    '{"v":1,"type":"ready","epoch":"epoch-abc12345","revisions":{"tasks":-1}}',
    `{"v":1,"type":"ready","epoch":"epoch-abc12345","revisions":{},"x":"${'y'.repeat(MAX_EVENT_BYTES)}"}`,
  ]) {
    assert.equal(parseEventFrame(refused), undefined, refused.slice(0, 40));
  }
  assert.deepEqual(EVENT_TOPICS, ['tasks', 'inbox', 'questions', 'notes']);
});

test('the SSE reader yields frames and drops an unparsable event as undefined', async () => {
  const stream = new ReadableStream({
    start(controller) {
      const encoder = new TextEncoder();
      controller.enqueue(encoder.encode('event: ready\ndata: {"v":1,"type":"ready","epoch":"epoch-abc12345","revisions":{"tasks":2}}\n\n'));
      controller.enqueue(encoder.encode(': a comment is not a frame\nevent: dirty\ndata: {"v":1,"type":"dirty","topics":["inbox"],"revisions":{}}\n\n'));
      controller.close();
    },
  });
  const seen = [];
  await readEventStream(stream, frame => seen.push(frame));
  assert.equal(seen.length, 2);
  assert.equal(seen[0].type, 'ready');
  assert.deepEqual(seen[1], { type: 'dirty', topics: ['inbox'], revisions: { tasks: 0, inbox: 0, questions: 0, notes: 0 } });
  // An unparsable event is a frame the reader does not speak, and the caller degrades on it.
  await readEventStream(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: not json\n\n'));
      controller.close();
    },
  }), frame => seen.push(frame));
  assert.equal(seen.at(-1), undefined);
});

test('a healthy stream: one baseline, coalesced dirty batches, one trailing batch', async () => {
  const run = harness();
  run.coordinator.start();
  await run.clock.advance(0);
  assert.equal(run.attempts(), 1);
  assert.deepEqual(run.states, ['connecting']);
  run.streams[0].ready();
  await run.clock.advance(0);
  assert.deepEqual(run.states, ['connecting', 'live']);
  assert.deepEqual(run.baselines, ['ready'], 'one baseline on the handshake');
  assert.equal(run.coordinator.healthy(), true);

  // A burst inside one batch window is one read, named by the topics it touched.
  run.streams[0].dirty(['tasks']);
  run.streams[0].dirty(['inbox']);
  run.streams[0].dirty(['tasks']);
  assert.deepEqual(run.dirty, [], 'nothing is delivered before the window closes');
  await run.clock.advance(DIRTY_WINDOW_MS);
  assert.deepEqual(run.dirty, [['tasks', 'inbox']], 'a burst is one batch, in vocabulary order');

  // A change that arrives inside a pending batch joins it - there is no batch that can drop a topic - and one that arrives
  // after a batch closed starts the next.
  run.streams[0].dirty(['questions']);
  await run.clock.advance(100);
  run.streams[0].dirty(['notes']);
  await run.clock.advance(DIRTY_WINDOW_MS - 100);
  assert.deepEqual(run.dirty.at(-1), ['questions', 'notes'], 'a change inside the window is in that batch, never lost');
  run.streams[0].dirty(['inbox']);
  await run.clock.advance(DIRTY_WINDOW_MS);
  assert.deepEqual(run.dirty.at(-1), ['inbox'], 'and a later change is its own batch');

  // Heartbeats are not changes, and neither is anything else while the tab is idle.
  run.streams[0].onFrame({ type: 'ping' });
  await run.clock.advance(5_000);
  assert.equal(run.dirty.length, 3);
  assert.deepEqual(run.baselines, ['ready'], 'no periodic baseline while the stream is healthy');
  assert.equal(run.attempts(), 1, 'no reconnect while the stream is open');
});

test('a rotation costs one batch, not three, and the handshake that follows reads nothing', async () => {
  const run = harness();
  run.coordinator.start();
  await run.clock.advance(0);
  run.streams[0].ready({ tasks: 1 });
  await run.clock.advance(0);
  assert.deepEqual(run.baselines, ['ready']);

  // The server's planned close: a reset that names the rotation, then the socket ending. A reset is not itself a read any
  // more - the catch-up read happens once, when the stream is known to have ended.
  run.streams[0].reset('rotate');
  await run.clock.advance(0);
  assert.deepEqual(run.baselines, ['ready'], 'a reset reads nothing by itself');
  run.streams[0].end();
  await run.clock.advance(0);
  assert.deepEqual(run.baselines, ['ready', 'reconnect'], 'exactly one catch-up read for the closed stream');
  assert.equal(run.states.at(-1), 'degraded');

  // The tab reattaches at once, because a rotation is a planned close rather than a failure.
  await run.clock.advance(60);
  assert.equal(run.attempts(), 2, 'a rotation reattaches without a backoff');
  run.streams[1].ready({ tasks: 1 });
  await run.clock.advance(0);
  assert.equal(run.coordinator.healthy(), true);
  // The handshake reports the vector this tab has just read, in the same epoch: nothing committed, so nothing is re-read.
  assert.deepEqual(run.baselines, ['ready', 'reconnect'], 'the handshake adds no second read after a rotation');
});

test('a handshake over a changed vector reads once, and a new epoch always does', async () => {
  const run = harness();
  run.coordinator.start();
  await run.clock.advance(0);
  run.streams[0].ready({ tasks: 1 });
  await run.clock.advance(0);

  // A commit landed while the stream was closing, so the vector the tab read against is behind the one the handshake reports.
  run.streams[0].reset('rotate');
  run.streams[0].end();
  await run.clock.advance(0);
  await run.clock.advance(60);
  run.streams[1].ready({ tasks: 2 });
  await run.clock.advance(0);
  assert.deepEqual(run.baselines, ['ready', 'reconnect', 'ready'], 'a missed commit is read once on the handshake');

  // A restart discards the cursor: the read belongs to the handshake that knows the new epoch's vector, and there is one.
  const fresh = harness();
  fresh.coordinator.start();
  await fresh.clock.advance(0);
  fresh.streams[0].ready({ tasks: 1 });
  await fresh.clock.advance(0);
  fresh.streams[0].reset('restart');
  fresh.streams[0].end();
  await fresh.clock.advance(0);
  await fresh.clock.advance(1_000);
  assert.deepEqual(fresh.baselines, ['ready'], 'a discarded cursor reads on the handshake, not twice');
  fresh.streams[1].epoch = 'epoch-restarted-1';
  fresh.streams[1].ready({ tasks: 1 });
  await fresh.clock.advance(0);
  assert.deepEqual(fresh.baselines, ['ready', 'reset'], 'a new epoch is a fresh baseline, once');
});

test('a failed attach degrades, backoff grows and jitters, and a tab that was never live does not re-read', async () => {
  const run = harness({ connect: async () => { throw new Error('refused'); } });
  run.coordinator.start();
  await run.clock.advance(0);
  assert.equal(run.attempts(), 1);
  assert.equal(run.states.at(-1), 'degraded');
  assert.deepEqual(run.baselines, [], 'a tab that never reached live has nothing to catch up on');
  assert.equal(run.coordinator.healthy(), false);

  // 1 s, 2 s, 4 s, 8 s: doubling from the initial interval, and ±20 % of a 0.5 random draw is no jitter at all. The first
  // attempt is the one `start` made, so the counts below are the retries it earned.
  const at = [];
  for (const step of [1_000, 2_000, 4_000, 8_000]) {
    await run.clock.advance(step);
    at.push(run.attempts());
  }
  assert.deepEqual(at, [2, 3, 4, 5]);
  // The cap holds however long the route stays missing.
  for (let round = 0; round < 6; round++) await run.clock.advance(60_000);
  assert.ok(run.attempts() <= 12, `retries stay bounded (${run.attempts()} attempts)`);
  assert.deepEqual(run.baselines, [], 'and none of them re-read the workspace');
  run.coordinator.stop();
  const after = run.attempts();
  await run.clock.advance(120_000);
  assert.equal(run.attempts(), after, 'a stopped coordinator retries nothing');
});

test('a live stream that ends reads once, then falls back', async () => {
  const run = harness();
  run.coordinator.start();
  await run.clock.advance(0);
  run.streams[0].ready();
  await run.clock.advance(0);
  run.streams[0].end();
  await run.clock.advance(0);
  assert.deepEqual(run.baselines, ['ready', 'reconnect'], 'the tab that was live catches up exactly once');
  assert.equal(run.states.at(-1), 'degraded');
  await run.clock.advance(1_000);
  assert.equal(run.attempts(), 2);
});

test('visibility: hidden closes the stream and keeps no loop; foreground reads once and reattaches', async () => {
  const run = harness();
  run.coordinator.start();
  await run.clock.advance(0);
  run.streams[0].ready();
  await run.clock.advance(0);
  assert.equal(run.coordinator.state(), 'live');

  run.hide();
  await run.clock.advance(0);
  assert.equal(run.coordinator.state(), 'idle');
  assert.equal(run.streams[0].signal.aborted, true, 'the hidden tab closed its stream');
  assert.equal(run.clock.pendingCount(), 0, 'and holds no timer');

  // Nothing reconnects while it is hidden, however long that is.
  await run.clock.advance(120_000);
  assert.equal(run.attempts(), 1);
  assert.deepEqual(run.baselines, ['ready']);

  run.show();
  await run.clock.advance(0);
  assert.deepEqual(run.baselines, ['ready', 'foreground'], 'showing the tab rechecks its state');
  assert.equal(run.attempts(), 2, 'and reattaches');
});

test('an ended sign-in stops the loop for good', async () => {
  const run = harness({ connect: async () => { throw new Error('challenge'); } });
  run.coordinator.start();
  await run.clock.advance(0);
  assert.equal(run.states.at(-1), 'degraded');
  run.expire();
  await run.clock.advance(0);
  assert.equal(run.coordinator.state(), 'idle');
  const attempts = run.attempts();
  await run.clock.advance(300_000);
  assert.equal(run.attempts(), attempts, 'no retry behind an ended sign-in');
  assert.equal(run.clock.pendingCount(), 0);
});

test('the degraded cadences are the design ones', () => {
  assert.equal(DEGRADED_TASKS_POLL_MS, 5_000);
  assert.equal(DEGRADED_INBOX_POLL_MS, 10_000);
  assert.equal(DEGRADED_COUNTS_POLL_MS, 10_000);
  // A minute of each, per visible tab: 12 Tasks reads, 6 Inbox, 6 counts.
  assert.equal(60_000 / DEGRADED_TASKS_POLL_MS, 12);
  assert.equal(60_000 / DEGRADED_INBOX_POLL_MS, 6);
  assert.equal(60_000 / DEGRADED_COUNTS_POLL_MS, 6);
});
