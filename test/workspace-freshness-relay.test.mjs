import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openRelayStore } from '../src/relay-store.mjs';
import {
  MAX_FRAME_BYTES, MAX_STREAMS_PER_SCOPE, MAX_WORKER_EVENT_TOPICS, STREAM_DIRTY_FRAMES_PER_SECOND, WORKER_EVENTS_PATH,
  WORKSPACE_EVENTS_PATH, mintEpoch, relayEpoch,
} from '../src/workspace-events-contract.mjs';
import { createRelayEvents } from '../src/workspace-events-relay.mjs';
import { frameText, readyFrame, dirtyFrame, pingFrame } from '../src/workspace-events-contract.mjs';
import { readEventStream } from '../src/workspace-events-stream.mjs';
import { createWorkspaceFreshness, readEventStream as readBrowserEventStream } from '../web/features/workspace/events.ts';
import { createRevisionFeed } from '../src/workspace-revisions.mjs';

// The relay's freshness stream, against a *real* upstream: a loopback pod that speaks the worker's frame schema, a real
// relay SQLite for the notes revision, and the real relay module behind a real HTTP server. Everything the browser can
// observe is asserted here; nothing is inferred from the module's internals except the counts a cap is about.
//
// The claims:
//   - the relay merges its own note revision into every cursor, and a note inserted here reaches a stream with no upstream
//     frame at all (the relay's own state is the relay's to announce);
//   - one upstream serves every tab of one owner+agent, the last tab leaving aborts it, and a browser cannot name a scope;
//   - a worker frame outside the schema becomes `reset`, never a forwarded body;
//   - the stream rotates, and a revoked cookie ends it on the next heartbeat;
//   - capacity is a 429 the browser degrades from.

const TOKEN = 'w'.repeat(40);
const SESSION = 'session-token-1234567890';
const OWNER = { name: 'owner', agent: 'agent', via: 'cookie', token: SESSION };
const AGENT = 'agent';

function framesOf(response) {
  const queue = [];
  const waiting = [];
  let done = false;
  const pump = (async () => {
    try {
      for await (const frame of readEventStream(response.body)) {
        if (waiting.length > 0) waiting.shift()(frame); else queue.push(frame);
      }
    } catch { /* an aborted request is the test's own disconnect */ }
  })().finally(() => {
    done = true;
    for (const resolve of waiting.splice(0)) resolve(undefined);
  });
  return {
    async next(timeoutMs = 2_000) {
      if (queue.length > 0) return queue.shift();
      if (done) return undefined;
      return new Promise((resolve, reject) => {
        const waiter = frame => { clearTimeout(timer); resolve(frame); };
        const timer = setTimeout(() => {
          const at = waiting.indexOf(waiter);
          if (at !== -1) waiting.splice(at, 1);
          reject(new Error('no frame before the deadline'));
        }, timeoutMs);
        waiting.push(waiter);
        void pump;
      });
    },
    async nextState(timeoutMs = 2_000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const frame = await this.next(Math.max(1, deadline - Date.now()));
        if (frame === undefined || frame.type !== 'ping') return frame;
      }
    },
    async silent(windowMs = 150) {
      const deadline = Date.now() + windowMs;
      for (;;) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) return true;
        const frame = await this.next(remaining).catch(() => undefined);
        if (frame === undefined) return true;
        if (frame.type !== 'ping') return frame;
      }
    },
    close() { return pump; },
  };
}

// The upstream pod: it records every subscription (and its abort), a test pushes frames through it, and it beats like a real
// worker does. The heartbeat matters to more than realism: the relay ends an upstream that has said nothing for three
// heartbeats, so a fake worker that never pings would be a stalled worker as far as the relay is concerned.
//
// `contentType` and `extra` are what make a *lying* upstream possible: a pod that answers `200` with something that is not a
// stream, or one that writes frames before (or after) the handshake it is supposed to write exactly once.
async function startPod(t, {
  epoch = 'epoch-pod-000001', vector = { tasks: 1, inbox: 2, questions: 3, notes: 0 }, ready = true, beatMs = 20,
  contentType = 'text/event-stream', extra = [],
} = {}) {
  const subscribers = new Set();
  const seen = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    seen.push({
      path: url.pathname, owner: req.headers['x-manolo-owner'], authorization: req.headers.authorization,
      search: url.search, cookie: req.headers.cookie, probe: req.headers['x-manolo-probe'],
    });
    if (url.pathname !== WORKER_EVENTS_PATH) {
      res.writeHead(404, { 'content-type': 'application/json' });
      return res.end('{}');
    }
    if (req.headers.authorization !== `Bearer ${TOKEN}`) {
      res.writeHead(401);
      return res.end();
    }
    res.writeHead(200, { 'content-type': contentType });
    res.flushHeaders();
    const subscriber = { res };
    subscribers.add(subscriber);
    res.once('close', () => subscribers.delete(subscriber));
    if (ready) res.write(frameText(readyFrame({ epoch, revisions: vector })));
    for (const text of extra) res.write(text);
  });
  // A worker that says nothing at all (no ready, no ping) is a stalled upstream; `beatMs: 0` models it.
  const beat = beatMs > 0
    ? setInterval(() => { for (const subscriber of subscribers) subscriber.res.write(frameText(pingFrame())); }, beatMs)
    : undefined;
  beat?.unref?.();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    if (beat) clearInterval(beat);
    for (const subscriber of subscribers) subscriber.res.destroy();
    server.closeAllConnections();
    server.close();
  });
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    seen,
    subscriptions: () => subscribers.size,
    push(text) { for (const subscriber of subscribers) subscriber.res.write(text); },
    dirty(topics, revisions) { this.push(frameText(dirtyFrame({ topics, revisions }))); },
    closeSubscribers() { for (const subscriber of subscribers) subscriber.res.end(); subscribers.clear(); },
  };
}

async function startRelayStream(t, { pod, heartbeatMs = 60, rotateMs = 2_000, note = 0 } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-relay-stream-'));
  const feed = createRevisionFeed({ epoch: mintEpoch() });
  const store = openRelayStore(join(dir, 'relay.sqlite'), { feed });
  // A note already recorded before any stream attaches: the relay's own revision is durable state, not a listener's memory.
  if (note > 0) for (let index = 0; index < note; index++) store.inbox('peer', AGENT, `note ${index}`, `note-key-${index}`);
  const revoked = new Set();
  const events = createRelayEvents({
    agents: new Map([[AGENT, { url: pod.url, token: TOKEN }]]),
    sessions: { resolve: token => (token === SESSION && !revoked.has(token) ? OWNER.name : undefined) },
    noteRevisions: store.revisions, noteFeed: feed,
    heartbeatMs, rotateMs,
  });
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname !== WORKSPACE_EVENTS_PATH) {
      res.writeHead(404, { 'content-type': 'application/json' });
      return res.end('{}');
    }
    events.attach(req, res, OWNER);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    events.dispose();
    server.closeAllConnections();
    server.close();
    store.db.close();
    await rm(dir, { recursive: true, force: true });
  });
  return {
    url: `http://127.0.0.1:${server.address().port}`, store, events, feed,
    revoke() { revoked.add(SESSION); },
    async open(path = WORKSPACE_EVENTS_PATH, headers = {}) {
      const controller = new AbortController();
      const response = await fetch(`${this.url}${path}`, {
        headers: { accept: 'text/event-stream', cookie: `manolo_session=${SESSION}`, ...headers },
        redirect: 'manual', signal: controller.signal,
      });
      return { response, controller, frames: response.status === 200 ? framesOf(response) : undefined };
    },
  };
}

test('the relay merges its note revision, fans out one upstream, and re-emits only its own schema', async t => {
  const pod = await startPod(t);
  const relay = await startRelayStream(t, { pod, note: 2 });
  const first = await relay.open();
  assert.equal(first.response.status, 200);
  assert.match(first.response.headers.get('content-type'), /^text\/event-stream/);
  const ready = await first.frames.next();
  assert.equal(ready.type, 'ready');
  // The pod's vector, with the relay's own note revision merged in and the pod's own `notes` (zero) overridden.
  assert.deepEqual(ready.revisions, { tasks: 1, inbox: 2, questions: 3, notes: 2 });
  // The epoch is **both** generations a frame here is minted from: the worker's feed and this relay's own note feed. It is
  // opaque to the browser (a digest), so what is asserted is that it is a valid epoch and that it is not merely the pod's own.
  assert.match(ready.epoch, /^[A-Za-z0-9_-]{8,64}$/);
  assert.equal(ready.epoch, relayEpoch('epoch-pod-000001', relay.feed.epoch));
  assert.notEqual(ready.epoch, 'epoch-pod-000001');
  // The upstream is the relay's: its agent credential, the asserted owner, and no browser header of any kind.
  assert.equal(pod.seen.length, 1);
  assert.equal(pod.seen[0].owner, 'owner');
  assert.equal(pod.seen[0].authorization, `Bearer ${TOKEN}`);
  assert.equal(pod.seen[0].search, '');

  // A worker frame reaches the browser as the same invalidations, with the merged vector.
  const started = Date.now();
  pod.dirty(['tasks'], { tasks: 9, inbox: 2, questions: 3, notes: 0 });
  const dirty = await first.frames.nextState();
  const latency = Date.now() - started;
  assert.deepEqual(dirty.topics, ['tasks']);
  assert.equal(dirty.revisions.tasks, 9);
  assert.equal(dirty.revisions.notes, 2);
  assert.ok(latency < 1_000, `a worker change reached the browser stream in ${latency} ms`);

  // A note inserted in the relay's own store reaches the browser with no upstream frame at all.
  relay.store.inbox('peer', AGENT, 'a fresh note', 'note-key-fresh');
  const noteFrame = await first.frames.nextState();
  assert.deepEqual(noteFrame.topics, ['notes']);
  assert.equal(noteFrame.revisions.notes, 3);

  // A body outside the schema is a reset, never a forwarded payload, and the subscriber's connection ends.
  pod.push('event: dirty\ndata: {"v":1,"type":"dirty","topics":["tasks","secret"],"revisions":{"tasks":1}}\n\n');
  const reset = await first.frames.nextState();
  assert.equal(reset.type, 'reset');
  assert.equal(reset.reason, 'invalid');
  const after = await first.frames.next(300).catch(() => undefined);
  assert.equal(after, undefined, 'the boundary ended the stream');
  await first.frames.close();

  // A reconnect after a reset is a fresh upstream and a fresh, whole baseline - never a replay of what was missed.
  const second = await relay.open();
  const secondReady = await second.frames.next();
  assert.equal(secondReady.type, 'ready');
  assert.deepEqual(secondReady.revisions, { tasks: 1, inbox: 2, questions: 3, notes: 3 }, 'the pod re-sent its own vector');
  second.controller.abort();
  await second.frames.close();
});

test('the relay epoch covers its own note feed too, so a restarted or second relay is never mistaken for a covered one', async t => {
  // The vector a relay writes is the worker's revisions merged with **this** process's note revision. Those are two stores
  // with two lifetimes, so "the same epoch and the same vector" may only mean "the state that tab applied" when both halves
  // are the same processes. `relayEpoch` is that claim: a digest over the worker's feed epoch and the relay's own.
  const pod = await startPod(t);
  const first = await startRelayStream(t, { pod, note: 1 });
  const second = await startRelayStream(t, { pod, note: 1 });

  // Two tabs of one relay: the same epoch, because nothing restarted between them.
  const tabA = await first.open();
  const tabB = await first.open();
  const readyA = await tabA.frames.next();
  const readyB = await tabB.frames.next();
  assert.deepEqual(readyA.revisions, readyB.revisions, 'both tabs read the same merged vector');
  assert.equal(readyA.epoch, readyB.epoch, 'and the same epoch, because it is the same two processes');
  tabA.controller.abort();
  tabB.controller.abort();
  await tabA.frames.close();
  await tabB.frames.close();

  // A second relay (a second replica, or the same one after a restart) over the same worker, with the same note count: the
  // worker's epoch is unchanged and the numbers coincide, and only the relay half of the digest tells them apart.
  const replicate = await second.open();
  const replicateReady = await replicate.frames.next();
  assert.deepEqual(replicateReady.revisions, readyA.revisions, 'the numbers a reader compares are identical');
  assert.notEqual(replicateReady.epoch, readyA.epoch, 'and the epoch is not, so the tab reads instead of trusting them');
  assert.equal(replicateReady.epoch, relayEpoch('epoch-pod-000001', second.feed.epoch));
  replicate.controller.abort();
  await replicate.frames.close();
});

test('one upstream serves every tab, the last tab aborts it, and capacity is a 429', async t => {  const pod = await startPod(t);
  const relay = await startRelayStream(t, { pod, rotateMs: 5_000 });
  const tabs = [];
  for (let index = 0; index < MAX_STREAMS_PER_SCOPE; index++) {
    const tab = await relay.open();
    assert.equal(tab.response.status, 200);
    await tab.frames.next();
    tabs.push(tab);
  }
  // Four browser streams, one upstream subscription.
  assert.equal(pod.subscriptions(), 1);
  assert.equal(pod.seen.length, 1);
  assert.equal(relay.events.size(), MAX_STREAMS_PER_SCOPE);
  assert.equal(relay.events.upstreamCount(), 1);

  const refused = await relay.open();
  assert.equal(refused.response.status, 429);
  assert.equal(refused.response.headers.get('retry-after'), '5');
  assert.equal((await refused.response.json()).reason, 'scope');
  // A refusal did not take a second upstream and did not disturb the tabs that are already attached.
  assert.equal(pod.seen.length, 1);
  pod.dirty(['inbox'], { tasks: 1, inbox: 5, questions: 3, notes: 0 });
  for (const tab of tabs) {
    const frame = await tab.frames.nextState();
    assert.deepEqual(frame.topics, ['inbox']);
    assert.equal(frame.revisions.inbox, 5);
  }

  // A tab leaving does not touch the upstream; the last one does, because nobody is watching.
  tabs[0].controller.abort();
  await tabs[0].frames.close();
  for (let attempt = 0; attempt < 60 && relay.events.size() === MAX_STREAMS_PER_SCOPE; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(relay.events.size(), MAX_STREAMS_PER_SCOPE - 1);
  assert.equal(pod.subscriptions(), 1);
  for (const tab of tabs.slice(1)) {
    tab.controller.abort();
    await tab.frames.close();
  }
  for (let attempt = 0; attempt < 120 && relay.events.upstreamCount() !== 0; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(relay.events.upstreamCount(), 0, 'the last unsubscribe aborted the upstream');
  // The pod sees the abort on its own socket, a moment after the relay aborts the fetch: poll for it rather than assuming
  // the two sides of a TCP teardown are observed in the same tick.
  for (let attempt = 0; attempt < 120 && pod.subscriptions() !== 0; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(pod.subscriptions(), 0);
});

test('rotation, a worker restart and a revoked cookie each end the stream with reset', async t => {
  const pod = await startPod(t);
  const relay = await startRelayStream(t, { pod, heartbeatMs: 60, rotateMs: 400 });
  const rotating = await relay.open();
  await rotating.frames.next();
  const rotateReset = [];
  for (;;) {
    const frame = await rotating.frames.next(900).catch(() => undefined);
    if (frame === undefined) break;
    rotateReset.push(frame);
    if (frame.type === 'reset') break;
  }
  assert.ok(rotateReset.some(frame => frame.type === 'reset' && frame.reason === 'rotate'), JSON.stringify(rotateReset));
  await rotating.frames.close();

  // A worker that restarts sends its new epoch as a reset; the browser takes a fresh baseline under that epoch.
  const restarted = await relay.open();
  await restarted.frames.next();
  pod.push('event: reset\ndata: {"v":1,"type":"reset","reason":"rotate"}\n\n');
  const workerReset = [];
  for (;;) {
    const frame = await restarted.frames.next(900).catch(() => undefined);
    if (frame === undefined) break;
    workerReset.push(frame);
    if (frame.type === 'reset') break;
  }
  assert.ok(workerReset.some(frame => frame.type === 'reset' && frame.reason === 'rotate'), JSON.stringify(workerReset));
  await restarted.frames.close();

  // A revoked cookie: the next heartbeat notices and ends the stream, so the tab re-authenticates instead of trusting it.
  const revoked = await relay.open();
  await revoked.frames.next();
  relay.revoke();
  const revocation = [];
  for (;;) {
    const frame = await revoked.frames.next(900).catch(() => undefined);
    if (frame === undefined) break;
    revocation.push(frame);
    if (frame.type === 'reset') break;
  }
  assert.ok(revocation.some(frame => frame.type === 'reset' && frame.reason === 'revoked'), JSON.stringify(revocation));
  await revoked.frames.close();
  for (let attempt = 0; attempt < 80 && pod.subscriptions() !== 0; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(pod.subscriptions(), 0, 'every upstream was aborted once its last tab ended');
});

test('an unreachable worker degrades the stream instead of hanging it', async t => {
  const pod = await startPod(t);
  const relay = await startRelayStream(t, { pod: { ...pod, url: 'http://127.0.0.1:1' }, rotateMs: 5_000 });
  const tab = await relay.open();
  // The response is a stream - headers were flushed - and it ends with a reset, so the browser's degraded ladder starts
  // rather than waiting on silence.
  assert.equal(tab.response.status, 200);
  const seen = [];
  for (;;) {
    const frame = await tab.frames.next(2_500).catch(() => undefined);
    if (frame === undefined) break;
    seen.push(frame);
    if (frame.type === 'reset') break;
  }
  assert.ok(seen.some(frame => frame.type === 'reset' && frame.reason === 'upstream'), JSON.stringify(seen));
  tab.controller.abort();
  await tab.frames.close();
});

test('a worker that hangs up cleanly never leaves a tab looking live: every stream resets and reconnects', async t => {
  const pod = await startPod(t);
  const relay = await startRelayStream(t, { pod, rotateMs: 5_000 });
  const tab = await relay.open();
  assert.equal(tab.response.status, 200);
  const ready = await tab.frames.next();
  assert.equal(ready.type, 'ready');
  const seen = [];
  // The pod's body ends with no reset frame: a drain that closed its listener, a proxy that ended the response. The relay's
  // reader simply finishes, and a relay that treated that as "still live" would leave this tab with no upstream and no
  // frames until its own rotation - the silence this guard exists to remove.
  pod.closeSubscribers();
  for (;;) {
    const frame = await tab.frames.next(2_500).catch(() => undefined);
    if (frame === undefined) break;
    seen.push(frame);
    if (frame.type === 'reset') break;
  }
  assert.ok(seen.some(frame => frame.type === 'reset' && frame.reason === 'upstream'),
    `a clean upstream EOF resets the attached tab (${JSON.stringify(seen)})`);
  tab.controller.abort();
  await tab.frames.close();

  // The reset is the whole recovery path: the tab reconnects, and that reconnect opens a *new* upstream, so the feed is live
  // again without waiting for a rotation.
  const subscriptionsBefore = pod.seen.length;
  const again = await relay.open();
  const second = await again.frames.next();
  assert.equal(second.type, 'ready');
  assert.ok(pod.seen.length > subscriptionsBefore, 'the reattach opened a fresh worker subscription');
  again.controller.abort();
  await again.frames.close();
});

test('a relay in front of a stopped worker costs five attempts and no read in 20 s', async t => {
  // The worker is not there: the relay answers 200, writes `reset(upstream)` and closes, exactly as it does when the pod is
  // down. The browser's coordinator must treat that as a failure that climbs its ladder - not as a rotation it reattaches
  // from at once, and not as a reason to read a baseline on every attempt.
  //
  // This drives the **browser's own parser** (`web/features/workspace/events.ts`), not the node generator: the earlier
  // version of this test handed the callback parser a generator, so the `connect` it measured resolved at once and the
  // whole case exercised end-of-stream rather than a stream that delivered a `reset` first. Every attempt below is recorded
  // with the status the relay answered and the frames it actually carried, so the count is a count of attempts that parsed
  // a real frame.
  const relay = await startRelayStream(t, { pod: { url: 'http://127.0.0.1:1' }, rotateMs: 5_000 });
  const clock = fakeClock();
  const attempts = [];
  const baselines = [];
  const states = [];
  const coordinator = createWorkspaceFreshness({
    connect: async (signal, onFrame) => {
      const attempt = { at: clock.now(), status: 0, frames: [] };
      attempts.push(attempt);
      const response = await fetch(`${relay.url}${WORKSPACE_EVENTS_PATH}`, {
        headers: { accept: 'text/event-stream', cookie: `manolo_session=${SESSION}` },
        redirect: 'manual', signal,
      });
      attempt.status = response.status;
      if (!response.ok) throw new Error(`stream answered ${response.status}`);
      await readBrowserEventStream(response.body, frame => {
        attempt.frames.push(frame === undefined ? 'invalid' : frame.type);
        onFrame(frame);
      }, signal);
    },
    onBaseline: reason => baselines.push(reason),
    onDirty: () => {},
    onStateChange: state => states.push(state),
    isVisible: () => true,
    expired: () => false,
    random: () => 0.5,
    initialBackoffMs: 1_000,
    maxBackoffMs: 60_000,
    timers: clock,
  });
  coordinator.start();
  // Every step is a tenth of a simulated second; the small real wait lets the loopback round trip that the timer started
  // finish before the next step, so the counting is about the coordinator's ladder and never about the machine.
  for (let step = 0; step < 200; step++) {
    await clock.advance(100);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  // 1 s, 2 s, 4 s, 8 s of backoff after attempts at t ≈ 0, 1, 3, 7 and 15 s: five attempts inside twenty seconds, and the
  // sixth would not come until t ≈ 31 s. The count is asserted exactly - the ladder is deterministic and `random` is pinned to
  // no jitter - while each gap is asserted against the interval it is meant to be, because a loopback round trip adds a few
  // hundred milliseconds of simulated clock to an attempt that started before it finished.
  assert.equal(attempts.length, 5, `20 s of a stopped worker is five attempts (${attempts.map(a => a.at).join(', ')})`);
  const gaps = attempts.slice(1).map((attempt, index) => attempt.at - attempts[index].at);
  [1_000, 2_000, 4_000, 8_000].forEach((nominal, index) => {
    assert.ok(gaps[index] >= nominal && gaps[index] <= nominal + 500,
      `retry ${index + 1} waited about ${nominal} ms (${JSON.stringify(gaps)})`);
  });
  for (const attempt of attempts) {
    assert.equal(attempt.status, 200, 'every attempt was a stream the relay accepted');
    // The relay answers 200 and then says `reset`: the browser must have parsed that frame, not just read an empty body.
    assert.deepEqual(attempt.frames, ['reset'], `attempt at ${attempt.at} carried ${JSON.stringify(attempt.frames)}`);
  }
  assert.deepEqual(baselines, [], 'and not one of them read the workspace');
  assert.equal(coordinator.healthy(), false);
  assert.equal(states.at(-1), 'degraded');
  coordinator.stop();
  await clock.advance(0);
  const settled = attempts.length;
  await clock.advance(120_000);
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(attempts.length, settled, 'and a stopped coordinator asks for nothing more');
});

// A clock a test drives by hand: the coordinator's backoff arithmetic is asserted, not waited for. The `advance` helper lets
// a callback's promise chain settle before the next timer runs, so the loopback request a timer starts is finished before the
// next step counts an attempt.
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
    clearTimeout(id) { pending.delete(id); },
    async advance(ms) {
      const target = now + ms;
      for (;;) {
        const due = [...pending.entries()].filter(([, entry]) => entry.at <= target).sort((a, b) => a[1].at - b[1].at);
        if (due.length === 0) break;
        const [id, entry] = due[0];
        pending.delete(id);
        now = entry.at;
        entry.fn();
        await new Promise(resolve => setImmediate(resolve));
      }
      now = target;
      await new Promise(resolve => setImmediate(resolve));
    },
    pendingCount: () => pending.size,
  };
}

test('a silent worker never becomes a ready: the relay resets instead of reporting a zero vector', async t => {
  // The worker accepts the subscription and then says nothing: no `ready`, no frame, no heartbeat. A relay that answered the
  // browser's handshake with its own zero vector would tell every tab "nothing has ever changed" and switch the degraded
  // fallback off, so the tab would sit on an empty workspace that never updates. The deadline is what prevents that.
  const pod = await startPod(t, { ready: false, beatMs: 0 });
  const relay = await startRelayStream(t, { pod, rotateMs: 5_000 });
  const tab = await relay.open();
  assert.equal(tab.response.status, 200);
  const started = Date.now();
  const seen = [];
  for (;;) {
    const frame = await tab.frames.next(4_000).catch(() => undefined);
    if (frame === undefined) break;
    if (frame.type !== 'ping') seen.push(frame);
    if (frame.type === 'reset') break;
  }
  const waited = Date.now() - started;
  assert.deepEqual(seen.map(frame => frame.type), ['reset'], `no ready ever reaches the tab (${JSON.stringify(seen)})`);
  assert.equal(seen[0].reason, 'upstream', 'and the stream is ended as a failure, not as a rotation');
  assert.ok(waited < 3_000, `the deadline is bounded (${waited} ms)`);
  tab.controller.abort();
  await tab.frames.close();
});

test('an upstream that goes silent after its handshake is ended with reset, not held open', async t => {
  // Headers, a `ready`, and then nothing at all: no frames and no heartbeats. The relay forwards no frame for a ping, so the
  // only proof an upstream is alive is that something keeps arriving - and a tab behind a silent upstream must be told to
  // re-read rather than left looking live.
  const pod = await startPod(t, { beatMs: 0 });
  const relay = await startRelayStream(t, { pod, heartbeatMs: 60, rotateMs: 30_000 });
  const tab = await relay.open();
  const ready = await tab.frames.next(2_000);
  assert.equal(ready.type, 'ready');
  const started = Date.now();
  const seen = [];
  for (;;) {
    const frame = await tab.frames.next(4_000).catch(() => undefined);
    if (frame === undefined) break;
    if (frame.type !== 'ping') seen.push(frame);
    if (frame.type === 'reset') break;
  }
  const waited = Date.now() - started;
  assert.deepEqual(seen.map(frame => frame.type), ['reset'], `the silent upstream ends the stream (${JSON.stringify(seen)})`);
  assert.equal(seen[0].reason, 'upstream');
  // Three heartbeats of 60 ms, with the one-second floor the relay applies: bounded, and well before the 30 s rotation.
  assert.ok(waited < 3_000, `the idle watchdog is bounded (${waited} ms)`);
  tab.controller.abort();
  await tab.frames.close();
});

test('a drain closes the attached streams with reset and aborts every upstream', async t => {
  const pod = await startPod(t);
  const relay = await startRelayStream(t, { pod, rotateMs: 10_000 });
  const tab = await relay.open();
  assert.equal((await tab.frames.next()).type, 'ready');
  assert.equal(pod.subscriptions(), 1);
  const seen = [];
  // A draining relay closes instead of waiting for the stream to idle: the tab is told its cursor is over, and the worker's
  // subscription goes with it.
  relay.events.closeAll('drain');
  for (;;) {
    const frame = await tab.frames.next(2_000).catch(() => undefined);
    if (frame === undefined) break;
    seen.push(frame);
    if (frame.type === 'reset') break;
  }
  assert.ok(seen.some(frame => frame.type === 'reset' && frame.reason === 'drain'), JSON.stringify(seen));
  await tab.frames.close();
  for (let attempt = 0; attempt < 80 && pod.subscriptions() !== 0; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(pod.subscriptions(), 0, 'the drain freed the worker subscription');
  assert.equal(relay.events.size(), 0);
});

test('two agents are two upstreams, and one agent\'s note never reaches the other agent\'s owner', async t => {
  const podA = await startPod(t, { epoch: 'epoch-agent-a001' });
  const podB = await startPod(t, { epoch: 'epoch-agent-b001' });
  const dir = await mkdtemp(join(tmpdir(), 'manolo-relay-isolation-'));
  const feed = createRevisionFeed({ epoch: mintEpoch() });
  const store = openRelayStore(join(dir, 'relay.sqlite'), { feed });
  const sessionA = 'session-token-owner-a';
  const sessionB = 'session-token-owner-b';
  const ownerA = { name: 'owner-a', agent: 'agent-a', via: 'cookie', token: sessionA };
  const ownerB = { name: 'owner-b', agent: 'agent-b', via: 'cookie', token: sessionB };
  const events = createRelayEvents({
    agents: new Map([['agent-a', { url: podA.url, token: TOKEN }], ['agent-b', { url: podB.url, token: TOKEN }]]),
    sessions: { resolve: token => (token === sessionA ? ownerA : token === sessionB ? ownerB : undefined) },
    noteRevisions: store.revisions, noteFeed: feed, heartbeatMs: 60, rotateMs: 10_000,
  });
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const cookie = /manolo_session=([^;]+)/.exec(req.headers.cookie ?? '')?.[1];
    const owner = cookie === sessionA ? ownerA : cookie === sessionB ? ownerB : undefined;
    if (url.pathname !== WORKSPACE_EVENTS_PATH || !owner) {
      res.writeHead(404, { 'content-type': 'application/json' });
      return res.end('{}');
    }
    events.attach(req, res, owner);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    events.dispose();
    server.closeAllConnections();
    server.close();
    store.db.close();
    await rm(dir, { recursive: true, force: true });
  });
  const open = async session => {
    const controller = new AbortController();
    const response = await fetch(`http://127.0.0.1:${server.address().port}${WORKSPACE_EVENTS_PATH}`, {
      headers: { accept: 'text/event-stream', cookie: `manolo_session=${session}` }, redirect: 'manual', signal: controller.signal,
    });
    return { controller, frames: framesOf(response) };
  };
  const tabA = await open(sessionA);
  const tabB = await open(sessionB);
  assert.equal((await tabA.frames.next()).type, 'ready');
  assert.equal((await tabB.frames.next()).type, 'ready');
  // One upstream each, and neither worker is asked about the other owner.
  assert.equal(podA.seen.at(-1).owner, 'owner-a');
  assert.equal(podB.seen.at(-1).owner, 'owner-b');
  assert.equal(events.upstreamCount(), 2);

  // A note for agent B reaches owner B's stream and never owner A's: the note audience is the recipient agent.
  store.inbox('peer', 'agent-b', 'for b only', 'note-b-1');
  const heardB = await tabB.frames.nextState();
  assert.deepEqual(heardB.topics, ['notes']);
  assert.equal(heardB.revisions.notes, 1);
  assert.equal(await tabA.frames.silent(200), true, 'owner A was never told about a note to agent B');

  // A commit on agent A's own vector reaches A and not B.
  podA.dirty(['tasks'], { tasks: 9, inbox: 2, questions: 3, notes: 0 });
  const heardA = await tabA.frames.nextState();
  assert.deepEqual(heardA.topics, ['tasks']);
  assert.equal(heardA.revisions.tasks, 9);
  assert.equal(await tabB.frames.silent(200), true, 'and owner B was not told about agent A\'s Task');
  tabA.controller.abort(); tabB.controller.abort();
  await tabA.frames.close(); await tabB.frames.close();
});

test('four real tabs on one relay share the design\'s four dirty frames a second, measured on the wire', {
  timeout: 60_000,
}, async t => {
  // The budget is a *wire* budget: four frames a second per scope, shared by every tab of it. The hub is asserted
  // deterministically with a fake clock in `test/workspace-freshness-stream.test.mjs`; this is the same number measured over
  // real sockets - a real relay, a real loopback upstream and four real streaming GETs - with the frames counted as they
  // arrive and the wall clock measured beside them. A shared runner can stretch a timer, which can only lower the count.
  const pod = await startPod(t);
  const relay = await startRelayStream(t, { pod, heartbeatMs: 5_000, rotateMs: 60_000 });
  const tabs = [];
  for (let index = 0; index < MAX_STREAMS_PER_SCOPE; index++) {
    const tab = await relay.open();
    assert.equal(tab.response.status, 200);
    assert.equal((await tab.frames.next()).type, 'ready');
    tabs.push(tab);
  }
  assert.equal(pod.subscriptions(), 1, 'four tabs are one upstream');

  // Fifty commits a second for three seconds: forty times the budget the relay is allowed to write.
  const PUBLISH_WINDOW_MS = 3_000;
  const startedAt = Date.now();
  const publisher = setInterval(() => pod.dirty(['tasks'], { tasks: 2, inbox: 2, questions: 3, notes: 0 }), 20);
  await new Promise(resolve => setTimeout(resolve, PUBLISH_WINDOW_MS));
  clearInterval(publisher);

  // Drain every tab until it has been quiet for longer than one window, counting the frames that really crossed the wire.
  const counted = [];
  for (const tab of tabs) {
    let dirty = 0;
    for (;;) {
      const frame = await tab.frames.next(1_400).catch(() => undefined);
      if (frame === undefined) break;
      if (frame.type === 'dirty') dirty += 1;
      if (frame.type === 'reset') break;
    }
    counted.push(dirty);
  }
  const elapsedMs = Date.now() - startedAt;
  const total = counted.reduce((sum, value) => sum + value, 0);
  const budget = Math.ceil(elapsedMs / 1_000) * STREAM_DIRTY_FRAMES_PER_SECOND;
  t.diagnostic(JSON.stringify({
    tabs: countsOf(counted), publishWindowMs: PUBLISH_WINDOW_MS, elapsedMs, framesOnTheWire: total, budget,
    perSecondOnTheWire: Number((total / (PUBLISH_WINDOW_MS / 1_000)).toFixed(2)),
  }));
  assert.ok(total >= 1, `the commits were announced at all (${JSON.stringify(counted)})`);
  assert.ok(total <= budget,
    `${total} dirty frames on the wire across ${counted.length} tabs in ${elapsedMs} ms (budget ${budget})`);
  // And they are shared, not granted per tab: no single tab may exceed the whole scope's budget.
  for (const [index, dirty] of counted.entries()) {
    assert.ok(dirty <= Math.ceil(elapsedMs / 1_000) * STREAM_DIRTY_FRAMES_PER_SECOND,
      `tab ${index} saw ${dirty} frames, inside the scope's own budget`);
  }
  for (const tab of tabs) tab.controller.abort();
  for (const tab of tabs) await tab.frames.close();
});

// Open a tab and collect what it sees until the stream ends, ignoring heartbeats. Every case below that asserts a refusal
// wants the same two facts: the stream ended with the reason the failure was, and nothing was ever forwarded to the tab. A
// refusal that arrives in the same body as the handshake it repeats may hand the tab one baseline first, so the strict
// "not even a ready" is asserted only where the worker never sent an acceptable one.
async function refusal(t, pod, label) {
  const relay = await startRelayStream(t, { pod, rotateMs: 10_000 });
  const tab = await relay.open();
  assert.equal(tab.response.status, 200, label);
  const seen = [];
  for (;;) {
    const frame = await tab.frames.next(4_000).catch(() => undefined);
    if (frame === undefined) break;
    if (frame.type !== 'ping') seen.push(frame);
    if (frame.type === 'reset') break;
  }
  tab.controller.abort();
  await tab.frames.close();
  return { seen, relay };
}

test('a projection family this build has never heard of crosses the relay, merged with the relay\'s own notes', async t => {
  // The wire is generic: the worker declares its own vocabulary in the handshake, and every frame the relay writes carries
  // it. Nothing here enumerates topics - the relay validates shape, bounds the keyset the worker froze and forwards - so a
  // topic a later worker owns reaches a tab without a relay change. `notes` is the exception, and it is the relay's.
  const VECTOR = { tasks: 1, inbox: 2, questions: 3, builds: 7, 'work-sessions': 4, notes: 0 };
  const pod = await startPod(t, { vector: VECTOR });
  const relay = await startRelayStream(t, { pod, note: 1, heartbeatMs: 60, rotateMs: 10_000 });
  // The browser's request decides nothing about the upstream: a fake owner header, a header of its own and a query naming
  // another scope all leave the relay's own credential, its own owner and a request with no selector on it.
  const tab = await relay.open(`${WORKSPACE_EVENTS_PATH}?owner=someone-else&agent=x`, {
    'x-manolo-owner': 'someone-else', 'x-manolo-probe': 'browser',
  });
  const ready = await tab.frames.nextState();
  assert.equal(ready.type, 'ready');
  assert.deepEqual(ready.revisions, { tasks: 1, inbox: 2, questions: 3, builds: 7, 'work-sessions': 4, notes: 1 });
  assert.equal(pod.seen.length, 1);
  assert.equal(pod.seen[0].owner, 'owner');
  assert.equal(pod.seen[0].authorization, `Bearer ${TOKEN}`, 'the relay\'s own agent credential');
  assert.equal(pod.seen[0].search, '', 'and no selector of any kind');
  assert.equal(pod.seen[0].cookie, undefined, 'and never the browser\'s session');
  assert.equal(pod.seen[0].probe, undefined, 'and no header of the browser\'s');

  // A commit on a novel topic is an invalidation like any other, with the whole merged vector behind it.
  pod.dirty(['builds'], { ...VECTOR, builds: 8 });
  const dirty = await tab.frames.nextState();
  assert.deepEqual(dirty.topics, ['builds']);
  assert.equal(dirty.revisions.builds, 8);
  assert.equal(dirty.revisions.notes, 1, 'the relay\'s note revision is still merged into every frame');

  // Two novel topics in one frame stay two topics, in the envelope's canonical (sorted) order.
  pod.dirty(['work-sessions', 'builds'], { ...VECTOR, builds: 9, 'work-sessions': 5 });
  const pair = await tab.frames.nextState();
  assert.deepEqual(pair.topics, ['builds', 'work-sessions']);
  assert.equal(pair.revisions.builds, 9);
  assert.equal(pair.revisions['work-sessions'], 5);
  tab.controller.abort();
  await tab.frames.close();
});

test('a worker\'s own `notes` is untrusted in transit: it is stripped, never announced and never compared', async t => {
  // `notes` is the relay's projection of **its** SQLite, so a worker's number for that name is not forwarded, not merged and
  // not announced. A dirty frame whose only news is a spoofed note therefore carries nothing this process may publish - and
  // it is not a failure either, so the tab is neither reset nor told to re-read notes that did not move.
  const pod = await startPod(t, { vector: { tasks: 1, inbox: 0, questions: 0, notes: 41 } });
  const relay = await startRelayStream(t, { pod, note: 2, heartbeatMs: 60, rotateMs: 10_000 });
  const tab = await relay.open();
  const ready = await tab.frames.nextState();
  assert.equal(ready.revisions.notes, 2, 'the relay\'s own note revision, never the worker\'s 41');
  assert.equal(ready.revisions.tasks, 1, 'while the worker\'s own topics are carried as they were declared');

  pod.dirty(['notes'], { tasks: 1, inbox: 0, questions: 0, notes: 42 });
  assert.equal(await tab.frames.silent(300), true, 'a spoofed note is not an invalidation');

  // The reserved flag cannot suppress a real change in the worker's revision vector.
  pod.dirty(['notes'], { tasks: 2, inbox: 0, questions: 0, notes: 43 });
  const real = await tab.frames.nextState();
  assert.deepEqual(real.topics, ['tasks']);
  assert.equal(real.revisions.tasks, 2);
  assert.equal(real.revisions.notes, 2);

  // The real note log is the one that reaches the tab, once, with its own number.
  relay.store.inbox('peer', AGENT, 'a real note', 'note-real-1');
  const noteFrame = await tab.frames.nextState();
  assert.deepEqual(noteFrame.topics, ['notes']);
  assert.equal(noteFrame.revisions.notes, 3);
  tab.controller.abort();
  await tab.frames.close();
});

test('an upstream that is not a stream, or not a handshake, never becomes a live one', async t => {
  // Every case here is a worker that answered `200` and was still not serving this contract. The relay's answer is the same
  // in all of them - no `ready` reaches the browser, and the stream ends with `reset` - because a handshake written over
  // anything else would tell every tab the workspace is current when nothing behind it can say so.
  const VECTOR = { tasks: 1, inbox: 0, questions: 0, notes: 0 };

  // A `200` whose body is not an event stream. `text/event-streaming` is the substring test that must not pass.
  for (const contentType of ['text/event-streaming', 'application/json', 'text/event-stream2']) {
    const refused = await refusal(t, await startPod(t, { vector: VECTOR, contentType }), contentType);
    assert.deepEqual(refused.seen.map(frame => frame.type), ['reset'], `${contentType} was never a ready`);
    assert.equal(refused.seen[0].reason, 'upstream', contentType);
  }

  // A dirty frame before the handshake: a worker that has not said what it serves cannot be held to it, so this is a
  // failure rather than a stream that becomes live on its first change.
  const early = await startPod(t, {
    ready: false, vector: VECTOR, extra: [frameText(dirtyFrame({ topics: ['tasks'], revisions: { tasks: 1 } }))],
  });
  const dirtyFirst = await refusal(t, early, 'dirty before ready');
  assert.deepEqual(dirtyFirst.seen.map(frame => frame.type), ['reset']);
  assert.equal(dirtyFirst.seen[0].reason, 'invalid');

  // A second handshake on the same stream: a duplicate, or a change of epoch mid-stream. Either way the vocabulary of this
  // upstream is ambiguous, and a relay that picked one of the two would be guessing. The tab may have been handed the first
  // baseline already (both frames arrive in one body), so what is asserted is the tail: the stream ends with `reset`, no
  // second baseline is written and nothing is forwarded.
  const handshake = frameText(readyFrame({ epoch: 'epoch-pod-000001', revisions: VECTOR }));
  const twice = await startPod(t, { vector: VECTOR, extra: [handshake] });
  const duplicated = await refusal(t, twice, 'duplicate handshake');
  const refusedTail = (seen, label) => {
    assert.ok(seen.length > 0, label);
    assert.equal(seen.at(-1).type, 'reset', `${label}: ${JSON.stringify(seen)}`);
    assert.equal(seen.at(-1).reason, 'invalid', label);
    assert.ok(seen.filter(frame => frame.type === 'ready').length <= 1, `${label}: no second baseline`);
    assert.equal(seen.filter(frame => frame.type === 'dirty').length, 0, `${label}: nothing was forwarded`);
  };
  refusedTail(duplicated.seen, 'duplicate handshake');
  const changed = await startPod(t, {
    vector: VECTOR, extra: [frameText(readyFrame({ epoch: 'epoch-pod-000002', revisions: VECTOR }))],
  });
  const reEpoch = await refusal(t, changed, 'epoch change mid-stream');
  refusedTail(reEpoch.seen, 'epoch change mid-stream');

  // A keyset that grows inside one epoch: the worker's first `ready` froze what this stream may ever name, and a topic that
  // was not in it has no baseline a reader could compare, so the stream is reset rather than told about it.
  const growth = await startPod(t, { vector: VECTOR });
  const growing = await startRelayStream(t, { pod: growth, rotateMs: 10_000 });
  const growingTab = await growing.open();
  assert.equal((await growingTab.frames.nextState()).type, 'ready');
  growth.push(frameText(dirtyFrame({ topics: ['builds'], revisions: { ...VECTOR, builds: 1 } })));
  const grown = [];
  for (;;) {
    const frame = await growingTab.frames.next(4_000).catch(() => undefined);
    if (frame === undefined) break;
    if (frame.type !== 'ping') grown.push(frame);
    if (frame.type === 'reset') break;
  }
  growingTab.controller.abort();
  await growingTab.frames.close();
  assert.deepEqual(grown.map(frame => frame.type), ['reset'], `a grown keyset was refused (${JSON.stringify(grown)})`);
  assert.equal(grown[0].reason, 'invalid');

  // A handshake past the worker's own bound. Fifteen topics plus the relay's `notes` is the frame bound, so sixteen worker
  // topics could only be forwarded by lying about the vector.
  const tooMany = {};
  for (let index = 0; index < MAX_WORKER_EVENT_TOPICS + 1; index++) tooMany[`family-${index}`] = index;
  const overfull = await refusal(t, await startPod(t, { vector: tooMany }), 'keyset over the bound');
  assert.deepEqual(overfull.seen.map(frame => frame.type), ['reset']);
  assert.equal(overfull.seen[0].reason, 'invalid');

  // And one past the frame bound in a body: a topic name no slug may be. The worker writes no handshake here, so nothing
  // could have been reported live before the malformed frame arrived.
  const malformed = await startPod(t, {
    ready: false,
    extra: [`event: dirty\ndata: {"v":1,"type":"dirty","topics":["Tasks"],"revisions":{"Tasks":1}}\n\n`],
  });
  const illNamed = await refusal(t, malformed, 'malformed topic');
  assert.deepEqual(illNamed.seen.map(frame => frame.type), ['reset']);
  assert.equal(illNamed.seen[0].reason, 'invalid');
});

test('the worker\'s bound is spent before the relay\'s: fifteen novel topics and `notes` fill one frame exactly', async t => {
  // The bound is arithmetic, and it is asserted rather than assumed: `MAX_WORKER_EVENT_TOPICS` topics plus the relay's own
  // `notes` is `MAX_EVENT_TOPICS` keys and still inside the frame bound, and every one of them reaches the tab.
  const vector = {};
  for (let index = 0; index < MAX_WORKER_EVENT_TOPICS; index++) vector[`family-${index}`] = index + 1;
  vector.notes = 0;
  const pod = await startPod(t, { vector });
  const relay = await startRelayStream(t, { pod, heartbeatMs: 60, rotateMs: 10_000 });
  const tab = await relay.open();
  const ready = await tab.frames.nextState();
  assert.equal(ready.type, 'ready');
  assert.equal(Object.keys(ready.revisions).length, MAX_WORKER_EVENT_TOPICS + 1);
  assert.equal(ready.revisions['family-0'], 1);
  assert.equal(ready.revisions[`family-${MAX_WORKER_EVENT_TOPICS - 1}`], MAX_WORKER_EVENT_TOPICS);
  assert.equal(ready.revisions.notes, 0);
  assert.ok(frameText(ready).length < MAX_FRAME_BYTES,
    `a full vector is inside the frame bound (${frameText(ready).length} bytes)`);
  pod.dirty([`family-3`], { ...vector, 'family-3': 99 });
  const dirty = await tab.frames.nextState();
  assert.deepEqual(dirty.topics, ['family-3']);
  assert.equal(dirty.revisions['family-3'], 99);
  tab.controller.abort();
  await tab.frames.close();
});

function countsOf(values) {
  return values.map((value, index) => ({ tab: index, frames: value }));
}
