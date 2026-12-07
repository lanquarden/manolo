import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEGRADED_COUNTS_POLL_MS, DEGRADED_INBOX_POLL_MS, DEGRADED_TASKS_POLL_MS, DIRTY_WINDOW_MS, EVENT_TOPICS,
  EVENT_TOPIC_NAME, MAX_EVENT_BYTES, MAX_EVENT_TOPICS, createWorkspaceFreshness, parseEventFrame, readEventStream,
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

function harness({ visible = true, expired = false, connect, handshakeTimeoutMs, idleTimeoutMs } = {}) {
  const clock = fakeClock();
  const baselines = [];
  const dirty = [];
  const states = [];
  const visibility = new Set();
  const online = new Set();
  let attempts = 0;
  const streams = [];
  const details = [];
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
        // A real `fetch` body ends when its request is aborted, so a stream that ignored the signal would let a hidden tab
        // keep a read (and a watchdog) armed that the browser would have dropped.
        signal.addEventListener('abort', () => resolve(), { once: true });
        streams.push(stream);
      });
    },
    // The readers answer that they applied what they read, which is what makes a vector count as covered.
    onBaseline: reason => { baselines.push(reason); return true; },
    onDirty: topics => dirty.push([...topics]),
    onStateChange: (state, detail) => { states.push(state); details.push({ state, ...detail }); },
    isVisible: () => visible,
    watchVisibility: listener => { visibility.add(listener); return () => visibility.delete(listener); },
    watchOnline: listener => { online.add(listener); return () => online.delete(listener); },
    expired: () => expired,
    random: () => 0.5,
    dirtyWindowMs: DIRTY_WINDOW_MS,
    initialBackoffMs: 1_000,
    maxBackoffMs: 60_000,
    ...(handshakeTimeoutMs !== undefined && { handshakeTimeoutMs }),
    ...(idleTimeoutMs !== undefined && { idleTimeoutMs }),
    timers: clock,
  });
  return {
    coordinator, clock, baselines, dirty, states, details, streams, attempts: () => attempts,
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
  // A dirty frame may only name topics its own vector carries, so the four-topic shape is spelled out here in full.
  assert.deepEqual(
    parseEventFrame('{"v":1,"type":"dirty","topics":["notes","tasks"],"revisions":{"tasks":4,"inbox":0,"questions":0,"notes":0}}'),
    { type: 'dirty', topics: ['tasks', 'notes'], revisions: { tasks: 4, inbox: 0, questions: 0, notes: 0 } });
  for (const refused of [
    '', '{}', '{"v":2,"type":"ready","epoch":"epoch-abc12345","revisions":{}}',
    '{"v":1,"type":"payload"}', '{"v":1,"type":"dirty","topics":[],"revisions":{}}',
    // A topic the frame's vector does not carry has no revision to compare, so the frame is refused rather than read.
    '{"v":1,"type":"dirty","topics":["notes","tasks"],"revisions":{"tasks":4}}',
    '{"v":1,"type":"dirty","topics":["secrets"],"revisions":{}}',
    '{"v":1,"type":"ready","epoch":"short","revisions":{}}',
    '{"v":1,"type":"ready","epoch":"epoch-abc12345","revisions":{"tasks":-1}}',
    `{"v":1,"type":"ready","epoch":"epoch-abc12345","revisions":{},"x":"${'y'.repeat(MAX_EVENT_BYTES)}"}`,
  ]) {
    assert.equal(parseEventFrame(refused), undefined, refused.slice(0, 40));
  }
  assert.deepEqual(EVENT_TOPICS, ['tasks', 'inbox', 'questions', 'notes']);
});

test('the wire vocabulary is generic: unknown topics are validated and then ignored by a build that does not render them', () => {
  // Any process may carry a valid topic name beside this build's four; the reader keeps the coordinates it renders and drops
  // the rest, so nothing downstream ever names a topic it has no consumer for. No header, no negotiation, no second parser.
  assert.deepEqual(
    parseEventFrame('{"v":1,"type":"ready","epoch":"epoch-abc12345","revisions":{"tasks":3,"runtimes":2,"notes":1}}'),
    { type: 'ready', epoch: 'epoch-abc12345', revisions: { tasks: 3, inbox: 0, questions: 0, notes: 1 } });

  // A dirty frame whose every name is unknown to this build is a *valid* frame - "something else moved, not you" - with an
  // empty topic list for this build. It is not a frame the reader does not speak, so it neither resets nor degrades the tab.
  assert.deepEqual(
    parseEventFrame('{"v":1,"type":"dirty","topics":["runtimes"],"revisions":{"tasks":3,"runtimes":2}}'),
    { type: 'dirty', topics: [], revisions: { tasks: 3, inbox: 0, questions: 0, notes: 0 } });

  // Mixed: the known names survive in vocabulary order, the unknown one does not.
  assert.deepEqual(
    parseEventFrame('{"v":1,"type":"dirty","topics":["runtimes","inbox","tasks"],"revisions":{"tasks":4,"inbox":1,"runtimes":2}}'),
    { type: 'dirty', topics: ['tasks', 'inbox'], revisions: { tasks: 4, inbox: 1, questions: 0, notes: 0 } });

  // The vector is read for *every* name: a vector of unknown topics still reports the known topics it carries, so a known
  // revision the sender did not flag is one the coordinator's own diff catches.
  assert.deepEqual(
    parseEventFrame('{"v":1,"type":"dirty","topics":["runtimes"],"revisions":{"runtimes":7}}').revisions,
    { tasks: 0, inbox: 0, questions: 0, notes: 0 });

  // The envelope's bound is sixteen names, and a frame at the bound is still a frame.
  const names = Array.from({ length: MAX_EVENT_TOPICS }, (_, at) => `topic-${at}`);
  const atBound = parseEventFrame(JSON.stringify({
    v: 1, type: 'dirty', topics: names.slice(0, 3),
    revisions: Object.fromEntries(names.map((name, at) => [name, at])),
  }));
  assert.equal(atBound.type, 'dirty', 'sixteen names is the bound, not over it');
  assert.deepEqual(atBound.topics, [], 'and none of them is a topic this build renders');
  assert.equal(MAX_EVENT_TOPICS, 16);
  assert.equal(EVENT_TOPIC_NAME.test('a'.repeat(24)), true, 'the longest name the shape allows');
  assert.equal(EVENT_TOPIC_NAME.test('a'.repeat(25)), false);
});

test('the generic envelope still refuses a malformed name, number, count, duplicate or unlisted dirty topic', () => {
  const refused = [
    // A name the wire shape does not allow: capitalised, a leading digit, an underscore, empty, or over 24 characters.
    '{"v":1,"type":"ready","epoch":"epoch-abc12345","revisions":{"Tasks":1}}',
    '{"v":1,"type":"ready","epoch":"epoch-abc12345","revisions":{"1tasks":1}}',
    '{"v":1,"type":"ready","epoch":"epoch-abc12345","revisions":{"_tasks":1}}',
    '{"v":1,"type":"ready","epoch":"epoch-abc12345","revisions":{"":1}}',
    `{"v":1,"type":"ready","epoch":"epoch-abc12345","revisions":{"${'a'.repeat(25)}":1}}`,
    // Names that are JavaScript prototype hazards rather than coordinates.
    '{"v":1,"type":"ready","epoch":"epoch-abc12345","revisions":{"constructor":1}}',
    '{"v":1,"type":"ready","epoch":"epoch-abc12345","revisions":{"prototype":1}}',
    // A value that is not a revision: fractional, negative, a string, a null - under a known name and an unknown one alike.
    '{"v":1,"type":"ready","epoch":"epoch-abc12345","revisions":{"runtimes":1.5}}',
    '{"v":1,"type":"ready","epoch":"epoch-abc12345","revisions":{"runtimes":-1}}',
    '{"v":1,"type":"ready","epoch":"epoch-abc12345","revisions":{"runtimes":"2"}}',
    '{"v":1,"type":"ready","epoch":"epoch-abc12345","revisions":{"runtimes":null}}',
    '{"v":1,"type":"dirty","topics":["tasks"],"revisions":{"tasks":1,"runtimes":1.5}}',
    // More names than the envelope may carry.
    JSON.stringify({
      v: 1, type: 'ready', epoch: 'epoch-abc12345',
      revisions: Object.fromEntries(Array.from({ length: MAX_EVENT_TOPICS + 1 }, (_, at) => [`topic-${at}`, 1])),
    }),
    // A dirty name the same frame's vector does not carry, a duplicate name, and a list element that is not a string.
    '{"v":1,"type":"dirty","topics":["runtimes"],"revisions":{"tasks":3}}',
    '{"v":1,"type":"dirty","topics":["runtimes","runtimes"],"revisions":{"runtimes":2}}',
    '{"v":1,"type":"dirty","topics":[1],"revisions":{"tasks":2}}',
  ];
  for (const frame of refused) assert.equal(parseEventFrame(frame), undefined, frame.slice(0, 48));
});

test('the SSE reader yields frames and drops an unparsable event as undefined', async () => {
  const stream = new ReadableStream({
    start(controller) {
      const encoder = new TextEncoder();
      controller.enqueue(encoder.encode('event: ready\ndata: {"v":1,"type":"ready","epoch":"epoch-abc12345","revisions":{"tasks":2}}\n\n'));
      controller.enqueue(encoder.encode(': a comment is not a frame\nevent: dirty\ndata: {"v":1,"type":"dirty","topics":["inbox"],"revisions":{"inbox":1}}\n\n'));
      controller.close();
    },
  });
  const seen = [];
  await readEventStream(stream, frame => seen.push(frame));
  assert.equal(seen.length, 2);
  assert.equal(seen[0].type, 'ready');
  assert.deepEqual(seen[1], { type: 'dirty', topics: ['inbox'], revisions: { tasks: 0, inbox: 1, questions: 0, notes: 0 } });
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

test('an unchanged rotation costs no read at all, and the handshake that follows adds none', async () => {
  const run = harness();
  run.coordinator.start();
  await run.clock.advance(0);
  run.streams[0].ready({ tasks: 1 });
  await run.clock.advance(0);
  assert.deepEqual(run.baselines, ['ready']);

  // The server's planned close: a reset that names the rotation, then the socket ending. Neither is a read: the vector is
  // durable and the epoch is unchanged, so the handshake that follows is what decides whether the tab is behind. Reading at
  // the close is what the review measured as two counts reads and two detail GETs for one rotation that changed nothing.
  run.streams[0].reset('rotate');
  await run.clock.advance(0);
  assert.deepEqual(run.baselines, ['ready'], 'a reset reads nothing by itself');
  run.streams[0].end();
  await run.clock.advance(0);
  assert.deepEqual(run.baselines, ['ready'], 'and a planned close reads nothing either');
  assert.equal(run.states.at(-1), 'degraded');
  assert.deepEqual(run.details.at(-1), { state: 'degraded', plannedClose: true },
    'and it says the close was planned, so the shell re-arms nothing');

  // The tab reattaches at once, because a rotation is a planned close rather than a failure.
  await run.clock.advance(60);
  assert.equal(run.attempts(), 2, 'a rotation reattaches without a backoff');
  run.streams[1].ready({ tasks: 1 });
  await run.clock.advance(0);
  assert.equal(run.coordinator.healthy(), true);
  // The handshake reports the vector this tab already has, in the same epoch: nothing committed, so nothing is read. An
  // unchanged rotation therefore costs **zero** reads - not one, and not three.
  assert.deepEqual(run.baselines, ['ready'], 'an unchanged rotation reads nothing at all');
});

test('a handshake over a changed vector reads once, and a new epoch always does', async () => {
  const run = harness();
  run.coordinator.start();
  await run.clock.advance(0);
  run.streams[0].ready({ tasks: 1 });
  await run.clock.advance(0);

  // A commit landed while the stream was closing, so the vector the tab holds is behind the one the handshake reports: the
  // handshake reads it once, and the planned close itself still read nothing.
  run.streams[0].reset('rotate');
  run.streams[0].end();
  await run.clock.advance(0);
  await run.clock.advance(60);
  run.streams[1].ready({ tasks: 2 });
  await run.clock.advance(0);
  assert.deepEqual(run.baselines, ['ready', 'ready'], 'a missed commit is read once, by the handshake');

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

test('coverage is a read that was applied, not one that was dispatched', async () => {
  // A read that failed leaves this tab without that state. If the coordinator remembered the dispatch, the next rotation
  // would compare equal and skip the read - and the tab would sit on a baseline it never received.
  const clock = fakeClock();
  const baselines = [];
  let applied = false;
  const streams = [];
  const coordinator = createWorkspaceFreshness({
    connect: (signal, onFrame) => new Promise(resolve => {
      const stream = {
        epoch: 'epoch-abc12345',
        ready(revisions = { tasks: 1 }) { onFrame({ type: 'ready', epoch: this.epoch, revisions }); },
        reset: reason => onFrame({ type: 'reset', reason }),
        end: resolve,
      };
      signal.addEventListener('abort', () => resolve(), { once: true });
      streams.push(stream);
    }),
    // The read is dispatched and fails: `false` says this tab does not hold that vector.
    onBaseline: reason => { baselines.push(reason); return applied; },
    onDirty: () => {},
    isVisible: () => true,
    random: () => 0.5,
    timers: clock,
  });
  coordinator.start();
  await clock.advance(0);
  streams[0].ready({ tasks: 1 });
  await clock.advance(0);
  assert.deepEqual(baselines, ['ready'], 'the handshake read once');

  // The rotation reports the same vector, but the tab never applied the earlier read - so it reads again.
  streams[0].reset('rotate');
  streams[0].end();
  await clock.advance(0);
  await clock.advance(60);
  streams[1].ready({ tasks: 1 });
  await clock.advance(0);
  assert.deepEqual(baselines, ['ready', 'ready'], 'a read that failed is not coverage');

  // The read that failed did not cover the vector, so this handshake reads again - and this time it lands.
  applied = true;
  streams[1].reset('rotate');
  streams[1].end();
  await clock.advance(0);
  await clock.advance(60);
  streams[2].ready({ tasks: 1 });
  await clock.advance(0);
  assert.deepEqual(baselines, ['ready', 'ready', 'ready'], 'a handshake after a failed read reads');

  // Now that read was applied, so the next rotation over the same vector reads nothing - the saving a dispatch-based record
  // only pretended to make.
  streams[2].reset('rotate');
  streams[2].end();
  await clock.advance(0);
  await clock.advance(60);
  streams[3].ready({ tasks: 1 });
  await clock.advance(0);
  assert.deepEqual(baselines, ['ready', 'ready', 'ready'], 'a read that was applied covers its vector');
  coordinator.stop();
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

test('visibility: hidden closes the stream, drops its pending batch and keeps no loop; foreground reads once', async () => {
  const run = harness();
  run.coordinator.start();
  await run.clock.advance(0);
  run.streams[0].ready();
  await run.clock.advance(0);
  assert.equal(run.coordinator.state(), 'live');

  // A batch that was coalesced just before the tab was hidden is dropped rather than delivered: hiding is not a moment to
  // read, and the foreground catch-up takes what mattered. Nothing is left armed behind a hidden tab.
  run.streams[0].dirty(['tasks']);
  run.hide();
  await run.clock.advance(0);
  assert.equal(run.coordinator.state(), 'idle');
  assert.equal(run.streams[0].signal.aborted, true, 'the hidden tab closed its stream');
  assert.equal(run.clock.pendingCount(), 0, 'and holds no timer');
  await run.clock.advance(5_000);
  assert.deepEqual(run.dirty, [], 'the pending batch was dropped, not delivered to a tab nobody is looking at');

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

test('a stream that never hands over a handshake degrades the tab instead of reporting it live', async () => {
  // The relay writes `ready` as soon as its worker's own ready arrives. A response that never says anything is a proxy
  // buffering it or a socket nobody is writing to - not a live stream - so the watchdog ends the attempt and the bounded
  // fallback takes over.
  const run = harness({
    handshakeTimeoutMs: 8_000,
    // A connect that opens and then says nothing at all.
    connect: ({ signal }) => new Promise(resolve => { signal.addEventListener('abort', () => resolve(), { once: true }); }),
  });
  run.coordinator.start();
  await run.clock.advance(0);
  assert.equal(run.coordinator.state(), 'connecting');
  await run.clock.advance(7_999);
  assert.equal(run.coordinator.state(), 'connecting', 'the tab waits for the handshake it was promised');
  await run.clock.advance(1);
  assert.equal(run.coordinator.state(), 'degraded', 'and degrades when it never arrives');
  assert.equal(run.coordinator.healthy(), false);
  assert.deepEqual(run.baselines, [], 'a tab that never reached live reads nothing on the failure itself');
  assert.deepEqual(run.details.at(-1), { state: 'degraded', plannedClose: false },
    'and the close was not planned, so the shell re-arms its fallback');
  // It climbs the ordinary ladder rather than the rotation's immediate reattach.
  await run.clock.advance(1_000);
  assert.equal(run.attempts(), 2);
  run.coordinator.stop();
});

test('a stream that goes silent after its handshake degrades the tab, and a heartbeat keeps it live', async () => {
  const run = harness({ idleTimeoutMs: 40_000 });
  run.coordinator.start();
  await run.clock.advance(0);
  run.streams[0].ready();
  await run.clock.advance(0);
  assert.equal(run.coordinator.healthy(), true);

  // Heartbeats are not changes, but they are proof the connection is being written to: a live stream that keeps pinging
  // stays live however long the tab sits there.
  for (let beat = 0; beat < 12; beat++) {
    await run.clock.advance(10_000);
    run.streams[0].onFrame({ type: 'ping' });
  }
  assert.equal(run.coordinator.healthy(), true, 'a heartbeat is enough to keep the stream live');
  assert.deepEqual(run.dirty, [], 'and it is never a read');

  // Then the frames stop: the socket is half-open, the pod froze, a proxy swallowed it. Silence for the idle limit ends the
  // attempt, so the tab's fallback is what keeps it current.
  await run.clock.advance(40_000);
  assert.equal(run.coordinator.healthy(), false);
  assert.equal(run.states.at(-1), 'degraded');
  assert.deepEqual(run.details.at(-1), { state: 'degraded', plannedClose: false });
  assert.equal(run.streams[0].signal.aborted, true, 'the silent attempt was aborted rather than held open');
  run.coordinator.stop();
});

test('the degraded cadences are the design ones', () => {
  assert.equal(DEGRADED_TASKS_POLL_MS, 5_000);  assert.equal(DEGRADED_INBOX_POLL_MS, 10_000);
  assert.equal(DEGRADED_COUNTS_POLL_MS, 10_000);
  // A minute of each, per visible tab: 12 Tasks reads, 6 Inbox, 6 counts.
  assert.equal(60_000 / DEGRADED_TASKS_POLL_MS, 12);
  assert.equal(60_000 / DEGRADED_INBOX_POLL_MS, 6);
  assert.equal(60_000 / DEGRADED_COUNTS_POLL_MS, 6);
});

// ---- The vector decides, not the frame's own flags; and a read that did not land is owed ---------------------------

test('what moved is the difference, not the topics a frame names', async () => {
  // The relay forwards a worker's coalesced flags, and the worker computes them beside the commit it published. If a flag is
  // missing - a publisher that bumped `tasks` and announced `inbox`, which a local probe reproduced - a reader that trusted
  // the flags would fold the new `tasks` revision into its cursor unread and never ask again for the life of the page. The
  // numbers cannot lie in that way: the vector moved, so the topic moved.
  const run = harness();
  run.coordinator.start();
  await run.clock.advance(0);
  run.streams[0].ready({ tasks: 1 });
  await run.clock.advance(0);
  assert.deepEqual(run.baselines, ['ready']);

  // A frame that names only `inbox` while `tasks` moved from 1 to 2.
  run.streams[0].dirty(['inbox'], { tasks: 2, inbox: 1 });
  await run.clock.advance(DIRTY_WINDOW_MS);
  assert.deepEqual(run.dirty.at(-1), ['tasks', 'inbox'],
    'a topic the vector moved is read even when the frame did not name it');

  // And the union never loses the flag either: a frame that names a topic whose number it did not change is still a change
  // (the sender may know something the numbers cannot show, such as a commit that moved and settled between two frames).
  run.streams[0].dirty(['questions'], { tasks: 2, inbox: 1, questions: 1 });
  await run.clock.advance(DIRTY_WINDOW_MS);
  assert.deepEqual(run.dirty.at(-1), ['questions'], 'a named topic is always read');
});

test('a vector that goes backwards is a discontinuity: every topic is read and the cursor is discarded', async () => {
  const run = harness();
  run.coordinator.start();
  await run.clock.advance(0);
  run.streams[0].ready({ tasks: 5, inbox: 2 });
  await run.clock.advance(0);
  assert.deepEqual(run.baselines, ['ready']);

  // A relay that lost its note table, a scope renumbered, a copy of the database from before: the difference between the two
  // vectors means nothing any more, so guessing which topic moved would be guessing.
  run.streams[0].dirty(['notes'], { tasks: 1, inbox: 0, notes: 0 });
  await run.clock.advance(DIRTY_WINDOW_MS);
  assert.deepEqual(run.dirty.at(-1), ['tasks', 'inbox', 'questions', 'notes'], 'every topic is read, not the named one');

  // The cursor was discarded with it, so the handshake that follows takes a fresh baseline rather than comparing.
  run.streams[0].reset('rotate');
  run.streams[0].end();
  await run.clock.advance(0);
  await run.clock.advance(60);
  run.streams[1].ready({ tasks: 1, inbox: 0, notes: 0 });
  await run.clock.advance(0);
  assert.deepEqual(run.baselines, ['ready', 'reset'], 'a discontinuous vector reads a fresh baseline');
  run.coordinator.stop();
});

test('a batch whose read did not land is re-dispatched, while a landed one is not', async () => {
  // The cursor moves when the frame arrives; the *coverage* is the read. A read that failed - a 5xx, an aborted request, a
  // tab that could not reach the pod - would otherwise leave the list, the detail or the badge behind a revision nothing asks
  // about again, because no later frame mentions a change the cursor already passed.
  const clock = fakeClock();
  const batches = [];
  const baselines = [];
  const streams = [];
  let landNext = false;
  const coordinator = createWorkspaceFreshness({
    connect: (signal, onFrame) => new Promise(resolve => {
      const stream = {
        onFrame,
        epoch: 'epoch-owed-000001',
        ready(revisions = { tasks: 1 }) { onFrame({ type: 'ready', epoch: this.epoch, revisions }); },
        dirty(topics, revisions) { onFrame({ type: 'dirty', topics, revisions }); },
        reset: reason => onFrame({ type: 'reset', reason }),
        end: resolve,
      };
      signal.addEventListener('abort', () => resolve(), { once: true });
      streams.push(stream);
    }),
    onBaseline: reason => { baselines.push(reason); return true; },
    onDirty: topics => { batches.push([...topics]); return landNext; },
    isVisible: () => true,
    random: () => 0.5,
    timers: clock,
    owedRetryMs: 1_000,
    owedRetryMaxMs: 10_000,
  });
  coordinator.start();
  await clock.advance(0);
  streams[0].ready({ tasks: 1 });
  await clock.advance(0);
  assert.deepEqual(batches, [], 'the handshake is a baseline, not a batch');

  // A batch whose readers say the read did not land.
  streams[0].dirty(['tasks'], { tasks: 2 });
  await clock.advance(DIRTY_WINDOW_MS);
  assert.deepEqual(batches, [['tasks']], 'the batch was dispatched');
  // ...and it is dispatched again after the first rung of the ladder, with no newer frame to prompt it.
  await clock.advance(1_000);
  assert.deepEqual(batches, [['tasks'], ['tasks']], 'a read that did not land is owed and retried');
  // The ladder backs off: the next attempt is 2 s later, not 1.
  await clock.advance(1_500);
  assert.equal(batches.length, 2, 'no attempt before the backoff elapses');
  await clock.advance(500);
  assert.deepEqual(batches, [['tasks'], ['tasks'], ['tasks']], 'and then it tries again');

  // The next attempt lands, and the ladder stops.
  landNext = true;
  await clock.advance(4_000);
  assert.equal(batches.length, 4);
  // The stream keeps beating so the idle watchdog is not what ends this attempt: what is asserted here is the ladder, not
  // the watchdog (a live stream writes a heartbeat every 10 s, and 30 s of it is proof no retry was armed underneath).
  for (let beat = 0; beat < 3; beat++) {
    await clock.advance(10_000);
    streams[0].onFrame({ type: 'ping' });
  }
  assert.equal(batches.length, 4, 'a batch that landed is not retried');

  // A baseline covers every topic, so it clears whatever was owed.
  landNext = false;
  streams[0].dirty(['inbox'], { tasks: 2, inbox: 1 });
  await clock.advance(DIRTY_WINDOW_MS);
  assert.deepEqual(batches.at(-1), ['inbox']);
  streams[0].reset('rotate');
  streams[0].end();
  await clock.advance(0);
  await clock.advance(60);
  streams[1].ready({ tasks: 2, inbox: 1 });
  landNext = true;
  await clock.advance(0);
  assert.deepEqual(baselines, ['ready', 'ready']);
  const after = batches.length;
  for (let beat = 0; beat < 3; beat++) {
    await clock.advance(10_000);
    streams[1].onFrame({ type: 'ping' });
  }
  assert.equal(batches.length, after, 'an applied baseline leaves nothing owed');
  coordinator.stop();
});

test('hiding the tab drops what is owed: the foreground catch-up is the read', async () => {
  const clock = fakeClock();
  const batches = [];
  const baselines = [];
  let visible = true;
  const visibility = new Set();
  const streams = [];
  const coordinator = createWorkspaceFreshness({
    connect: (signal, onFrame) => new Promise(resolve => {
      const stream = {
        onFrame,
        epoch: 'epoch-owed-000002',
        ready(revisions = { tasks: 1 }) { onFrame({ type: 'ready', epoch: this.epoch, revisions }); },
        dirty(topics, revisions) { onFrame({ type: 'dirty', topics, revisions }); },
        end: resolve,
      };
      signal.addEventListener('abort', () => resolve(), { once: true });
      streams.push(stream);
    }),
    onBaseline: reason => { baselines.push(reason); return true; },
    onDirty: topics => { batches.push([...topics]); return false; },
    isVisible: () => visible,
    watchVisibility: listener => { visibility.add(listener); return () => visibility.delete(listener); },
    random: () => 0.5,
    timers: clock,
  });
  coordinator.start();
  await clock.advance(0);
  streams[0].ready({ tasks: 1 });
  await clock.advance(0);
  streams[0].dirty(['tasks'], { tasks: 2 });
  await clock.advance(DIRTY_WINDOW_MS);
  assert.equal(batches.length, 1, 'the batch was dispatched and did not land');
  visible = false;
  for (const listener of [...visibility]) listener();
  await clock.advance(0);
  assert.equal(clock.pendingCount(), 0, 'a hidden tab keeps no retry armed');
  await clock.advance(60_000);
  assert.equal(batches.length, 1, 'and issues no retry while it is hidden');
  visible = true;
  for (const listener of [...visibility]) listener();
  await clock.advance(0);
  assert.deepEqual(baselines, ['ready', 'foreground'], 'showing it again is the one read that takes what was owed');
  coordinator.stop();
});

// ---- Round-5 blockers: `live` is a fact about applied coverage, and debt is per generation and vector.

// One stream, injected, with the frame verbs each case below needs.
function streamFactory(streams, epoch = 'epoch-live-000001') {
  return (signal, onFrame) => new Promise(resolve => {
    const stream = {
      onFrame,
      epoch,
      ready(revisions = { tasks: 1 }) { onFrame({ type: 'ready', epoch: this.epoch, revisions }); },
      dirty(topics, revisions) { onFrame({ type: 'dirty', topics, revisions }); },
      reset: reason => onFrame({ type: 'reset', reason }),
      end: resolve,
    };
    signal.addEventListener('abort', () => resolve(), { once: true });
    streams.push(stream);
  });
}

test('a handshake whose baseline did not land is not live, and that baseline is retried', async () => {
  // The review's first blocker: `live` was published on the `ready` frame, before the baseline it asks for had landed. A
  // baseline that failed then left the tab live-looking - no fallback, no retry - until the stream's next rotation, a minute
  // of showing state the stream already said had moved.
  const clock = fakeClock();
  const baselines = [];
  const states = [];
  let land = false;
  const streams = [];
  const coordinator = createWorkspaceFreshness({
    connect: streamFactory(streams),
    onBaseline: reason => { baselines.push(reason); return land; },
    onDirty: () => true,
    onStateChange: state => states.push(state),
    isVisible: () => true,
    random: () => 0.5,
    owedRetryMs: 1_000,
    owedRetryMaxMs: 10_000,
    timers: clock,
  });
  coordinator.start();
  await clock.advance(0);
  streams[0].ready({ tasks: 1 });
  await clock.advance(0);
  assert.deepEqual(baselines, ['ready'], 'the handshake dispatched one baseline');
  assert.equal(coordinator.healthy(), false, 'a dispatched baseline is not a covered one');
  assert.equal(states.at(-1), 'degraded', 'so the tab is on its bounded fallback, not live');

  // The retry is the owed ladder's own first rung (1 s), and it is the *baseline* read, not a batch of topics.
  await clock.advance(1_000);
  assert.deepEqual(baselines, ['ready', 'degraded'], 'the failed baseline is retried instead of waiting for a rotation');
  land = true;
  await clock.advance(2_000);
  assert.deepEqual(baselines, ['ready', 'degraded', 'degraded'], 'the second rung backs off to 2 s');
  assert.equal(coordinator.healthy(), true, 'and the tab is live once a baseline really landed');
  await clock.advance(30_000);
  assert.equal(baselines.length, 3, 'a covered vector stops the ladder');
  coordinator.stop();
});

test('a baseline that lands late cannot erase debt a newer commit created', async () => {
  // The review's second blocker: an older baseline success cleared the owed list, so a commit that arrived *while* that read
  // was in flight was folded into the cursor unread - for the life of the page.
  const clock = fakeClock();
  const baselines = [];
  const batches = [];
  let landBaseline;
  let landBatch = false;
  const streams = [];
  const coordinator = createWorkspaceFreshness({
    connect: streamFactory(streams, 'epoch-debt-000001'),
    onBaseline: reason => {
      baselines.push(reason);
      return new Promise(resolve => { landBaseline = () => resolve(true); });
    },
    onDirty: topics => { batches.push([...topics]); return landBatch; },
    isVisible: () => true,
    random: () => 0.5,
    owedRetryMs: 1_000,
    owedRetryMaxMs: 10_000,
    timers: clock,
  });
  coordinator.start();
  await clock.advance(0);
  streams[0].ready({ tasks: 1 });
  await clock.advance(0);
  assert.deepEqual(baselines, ['ready'], 'the baseline is still in flight');

  // A newer commit arrives while that read is in flight, and its own batch read fails: this is debt created *after* the
  // baseline was dispatched, at a revision above the one the baseline covers.
  streams[0].dirty(['tasks'], { tasks: 2 });
  await clock.advance(DIRTY_WINDOW_MS);
  assert.deepEqual(batches, [['tasks']], 'the newer change was read and did not land');

  // Now the older read lands. It covers `tasks: 1`, which is below the cursor: the tab is not current, and the debt stands.
  landBaseline();
  await clock.advance(0);
  assert.equal(coordinator.healthy(), false, 'coverage at tasks:1 while the cursor says 2 is not a current tab');
  assert.equal(batches.length, 1, 'and nothing was retried yet: the ladder is armed, not fired');

  landBatch = true;
  await clock.advance(1_000);
  assert.deepEqual(batches, [['tasks'], ['tasks']], 'the newer change is still owed after the older read landed');
  assert.equal(coordinator.healthy(), true, 'and applying it is what makes the tab live');
  coordinator.stop();
});

test('an applied batch covers its vector, so the rotation that follows costs no read', async () => {
  // The review's fourth blocker: coverage was only ever recorded by a baseline, so a rotation after a batch that *had* been
  // applied re-read everything for nothing.
  const clock = fakeClock();
  const baselines = [];
  const batches = [];
  const streams = [];
  const coordinator = createWorkspaceFreshness({
    connect: streamFactory(streams, 'epoch-cover-000001'),
    onBaseline: reason => { baselines.push(reason); return true; },
    onDirty: topics => { batches.push([...topics]); return true; },
    isVisible: () => true,
    random: () => 0.5,
    timers: clock,
  });
  coordinator.start();
  await clock.advance(0);
  streams[0].ready({ tasks: 1 });
  await clock.advance(0);
  assert.deepEqual(baselines, ['ready']);
  assert.equal(coordinator.healthy(), true);

  streams[0].dirty(['tasks'], { tasks: 2 });
  await clock.advance(DIRTY_WINDOW_MS);
  assert.deepEqual(batches, [['tasks']], 'the commit was read once');
  assert.equal(coordinator.healthy(), true);

  // The planned close and the handshake that follows report the vector the batch already applied: no read.
  streams[0].reset('rotate');
  streams[0].end();
  await clock.advance(0);
  await clock.advance(60);
  streams[1].ready({ tasks: 2 });
  await clock.advance(0);
  assert.deepEqual(baselines, ['ready'], 'a covered vector costs nothing at the rotation');
  assert.equal(coordinator.healthy(), true, 'and the tab is live again at once');
  coordinator.stop();
});

test('a retry rung defers to a batch that is already armed, so one window costs one read', async () => {
  // The review asked for the baseline retry to be *coalesced* with the work the tab is already doing rather than added to
  // it. The ladder therefore never dispatches while a batch is armed: the batch reads those topics in a moment, and the
  // rung arms again for when it has answered. Here the batch window (2 s) is longer than the first rung (0.5 s), so the rung
  // definitely fires while the batch is still pending.
  const clock = fakeClock();
  const baselines = [];
  const batches = [];
  const states = [];
  const streams = [];
  let landBaseline = false;
  const coordinator = createWorkspaceFreshness({
    connect: streamFactory(streams, 'epoch-coalesce-0001'),
    onBaseline: reason => { baselines.push(reason); return landBaseline; },
    onDirty: topics => { batches.push([...topics]); return true; },
    onStateChange: state => states.push(state),
    isVisible: () => true,
    random: () => 0.5,
    dirtyWindowMs: 2_000,
    owedRetryMs: 500,
    owedRetryMaxMs: 10_000,
    timers: clock,
  });
  coordinator.start();
  await clock.advance(0);
  streams[0].ready({ tasks: 1 });
  await clock.advance(0);
  assert.deepEqual(baselines, ['ready'], 'the handshake read and did not land');
  assert.equal(coordinator.healthy(), false, 'and the tab is not live on a dispatch');

  // A commit arrives: its batch is armed for the 2 s window.
  streams[0].dirty(['tasks'], { tasks: 2 });
  assert.deepEqual(batches, [], 'the batch is coalescing, not dispatched yet');
  // The first rung (0.5 s) would have read a baseline. It defers to the armed batch instead, and re-arms itself.
  await clock.advance(500);
  assert.deepEqual(baselines, ['ready'], 'the rung did not add a baseline read beside an armed batch');
  assert.deepEqual(batches, [], 'and it did not dispatch the batch early either');

  // The batch fires when its window closes, and it is what makes the tab live: an applied read at the reported vector.
  await clock.advance(1_500);
  assert.deepEqual(batches, [['tasks']], 'the coalesced batch read once');
  assert.equal(coordinator.healthy(), true, 'an applied batch covers the vector, so the tab is live');
  assert.deepEqual(baselines, ['ready'], 'and no baseline was ever read twice for the same handshake');
  coordinator.stop();
});

// ---- Slice D: the wire's vocabulary is generic; this build's vocabulary is not.

test('an unknown-topic-only dirty frame is not a read, a loss or a degradation, and the heartbeat keeps the tab live', async () => {
  const run = harness();
  // These frames go through the real parser, so what is asserted is both halves: what the wire may carry, and what a tab does
  // with the part of it that it kept.
  const feed = (text, at = 0) => {
    const parsed = parseEventFrame(text);
    assert.notEqual(parsed, undefined, `the frame under test parses: ${text.slice(0, 48)}`);
    run.streams[at].onFrame(parsed);
  };
  run.coordinator.start();
  await run.clock.advance(0);
  feed('{"v":1,"type":"ready","epoch":"epoch-abc12345","revisions":{"tasks":1,"runtimes":3}}');
  await run.clock.advance(0);
  assert.equal(run.coordinator.healthy(), true);
  assert.deepEqual(run.baselines, ['ready'], 'the handshake reads the four topics it renders');

  // A change to a topic this build has no consumer for: a valid frame, and no read, no baseline, no debt, no degradation. The
  // tab is not behind on anything it renders.
  feed('{"v":1,"type":"dirty","topics":["runtimes"],"revisions":{"tasks":1,"runtimes":4}}');
  await run.clock.advance(DIRTY_WINDOW_MS);
  assert.deepEqual(run.dirty, [], 'a topic with no consumer here costs no read');
  assert.deepEqual(run.baselines, ['ready'], 'and it is not the reset a baseline would answer');
  assert.equal(run.coordinator.state(), 'live', 'and it is not a degradation');
  assert.equal(run.attempts(), 1, 'and the stream it arrived on is the same one');

  // The heartbeat keeps arriving, and the tab stays live with nothing owed behind it.
  for (let beat = 0; beat < 3; beat += 1) {
    await run.clock.advance(10_000);
    feed('{"v":1,"type":"ping"}');
  }
  assert.equal(run.coordinator.healthy(), true, 'unknown-topic frames did not end the stream, and the heartbeat keeps it live');
  assert.deepEqual(run.dirty, []);
  assert.deepEqual(run.baselines, ['ready']);

  // Mixed: the unknown name is still ignored, and the known revision beside it is read - once, and only that topic.
  feed('{"v":1,"type":"dirty","topics":["runtimes","inbox"],"revisions":{"tasks":1,"inbox":1,"runtimes":5}}');
  await run.clock.advance(DIRTY_WINDOW_MS);
  assert.deepEqual(run.dirty, [['inbox']], 'the known topic is read, the unknown one is not guessed at');

  // A known revision the frame did not name is still caught, because what moved is the difference and not the flags: an
  // unknown-only frame that carries a moved `tasks` cannot fold it into the cursor unread.
  feed('{"v":1,"type":"dirty","topics":["runtimes"],"revisions":{"tasks":2,"inbox":1,"runtimes":6}}');
  await run.clock.advance(DIRTY_WINDOW_MS);
  assert.deepEqual(run.dirty.at(-1), ['tasks'], 'a known change is read even when the frame named only an unknown topic');

  // An unknown topic's own number going backwards is not this build's discontinuity: it has no coordinate here, so the vector
  // this tab renders is unchanged. Nothing is read, nothing is discarded, and the tab stays live.
  feed('{"v":1,"type":"dirty","topics":["runtimes"],"revisions":{"tasks":2,"inbox":1,"runtimes":0}}');
  await run.clock.advance(DIRTY_WINDOW_MS);
  assert.equal(run.dirty.length, 2, 'an unknown topic that went back to zero costs nothing');
  assert.equal(run.coordinator.healthy(), true);

  // The cursor is intact, so the rotation that follows still reports the vector this tab applied and costs no read at all.
  run.streams[0].reset('rotate');
  run.streams[0].end();
  await run.clock.advance(0);
  await run.clock.advance(60);
  assert.equal(run.attempts(), 2, 'a planned close reattaches at once');
  feed('{"v":1,"type":"ready","epoch":"epoch-abc12345","revisions":{"tasks":2,"inbox":1,"runtimes":9}}', 1);
  await run.clock.advance(0);
  assert.deepEqual(run.baselines, ['ready'], 'an unchanged rotation after unknown-topic frames still costs no read');
  assert.equal(run.coordinator.healthy(), true);

  // A known revision going backwards is caught whatever the frame named: the difference is computed on the vector this tab
  // renders, so "the sender did not mention it" cannot hide a discontinuity either.
  feed('{"v":1,"type":"dirty","topics":["runtimes"],"revisions":{"tasks":1,"inbox":1,"runtimes":10}}', 1);
  await run.clock.advance(DIRTY_WINDOW_MS);
  assert.deepEqual(run.dirty.at(-1), ['tasks', 'inbox', 'questions', 'notes'],
    'a known revision that regressed is read as a discontinuity, not as an unknown-topic frame');
  run.coordinator.stop();
});

test('a frame the generic envelope cannot validate is a reset, not an empty frame', async () => {
  const run = harness();
  run.coordinator.start();
  await run.clock.advance(0);
  run.streams[0].ready({ tasks: 1 });
  await run.clock.advance(0);
  assert.equal(run.coordinator.healthy(), true);

  // The parser refuses each of these, so what reaches the coordinator is `undefined`: "not a frame I speak". None of them may
  // be read as "nothing moved" - that is the failure this guards.
  for (const text of [
    '{"v":1,"type":"dirty","topics":["runtimes","runtimes"],"revisions":{"runtimes":2}}',
    '{"v":1,"type":"dirty","topics":["Runtimes"],"revisions":{"Runtimes":2}}',
    '{"v":1,"type":"dirty","topics":["runtimes"],"revisions":{"runtimes":1.5}}',
    '{"v":1,"type":"dirty","topics":["secrets"],"revisions":{"tasks":1}}',
  ]) {
    assert.equal(parseEventFrame(text), undefined, text.slice(0, 48));
  }
  run.streams[0].onFrame(parseEventFrame('{"v":1,"type":"dirty","topics":["secrets"],"revisions":{"tasks":1}}'));
  await run.clock.advance(0);
  assert.equal(run.states.at(-1), 'degraded', 'a frame this build does not speak degrades the tab');
  assert.deepEqual(run.dirty, [], 'and it reads no topic: a refused frame is not a diff');
  assert.deepEqual(run.baselines, ['ready'], 'the cursor was discarded, so the read belongs to the next handshake');
  assert.equal(run.streams[0].signal.aborted, true, 'and the attempt was ended');
  await run.clock.advance(1_000);
  assert.equal(run.attempts(), 2, 'it reattaches on the failure ladder, not at a rotation');
  run.streams[1].ready({ tasks: 1 });
  await run.clock.advance(0);
  assert.deepEqual(run.baselines, ['ready', 'reset'], 'and the handshake after a discarded cursor reads once');
  assert.equal(run.coordinator.healthy(), true);
  run.coordinator.stop();
});
