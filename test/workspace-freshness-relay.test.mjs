import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openRelayStore } from '../src/relay-store.mjs';
import {
  MAX_STREAMS_PER_SCOPE, WORKER_EVENTS_PATH, WORKSPACE_EVENTS_PATH, mintEpoch,
} from '../src/workspace-events-contract.mjs';
import { createRelayEvents } from '../src/workspace-events-relay.mjs';
import { frameText, readyFrame, dirtyFrame } from '../src/workspace-events-contract.mjs';
import { readEventStream } from '../src/workspace-events-stream.mjs';
import { createWorkspaceFreshness } from '../web/features/workspace/events.ts';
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

// The upstream pod: it records every subscription (and its abort), and a test pushes frames through it.
async function startPod(t, { epoch = 'epoch-pod-000001', vector = { tasks: 1, inbox: 2, questions: 3, notes: 0 } } = {}) {
  const subscribers = new Set();
  const seen = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    seen.push({ path: url.pathname, owner: req.headers['x-manolo-owner'], authorization: req.headers.authorization, search: url.search });
    if (url.pathname !== WORKER_EVENTS_PATH) {
      res.writeHead(404, { 'content-type': 'application/json' });
      return res.end('{}');
    }
    if (req.headers.authorization !== `Bearer ${TOKEN}`) {
      res.writeHead(401);
      return res.end();
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.flushHeaders();
    const subscriber = { res };
    subscribers.add(subscriber);
    res.once('close', () => subscribers.delete(subscriber));
    res.write(frameText(readyFrame({ epoch, revisions: vector })));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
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
    async open(path = WORKSPACE_EVENTS_PATH) {
      const controller = new AbortController();
      const response = await fetch(`${this.url}${path}`, {
        headers: { accept: 'text/event-stream', cookie: `manolo_session=${SESSION}` },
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
  assert.equal(ready.epoch, 'epoch-pod-000001');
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

test('one upstream serves every tab, the last tab aborts it, and capacity is a 429', async t => {
  const pod = await startPod(t);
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

test('a relay in front of a stopped worker costs a handful of attempts and no read in 20 s', async t => {
  // The worker is not there: the relay answers 200, writes `reset(upstream)` and closes, exactly as it does when the pod is
  // down. The browser's coordinator must treat that as a failure that climbs its ladder - not as a rotation it reattaches
  // from at once, and not as a reason to read a baseline on every attempt.
  const relay = await startRelayStream(t, { pod: { url: 'http://127.0.0.1:1' }, rotateMs: 5_000 });
  const clock = fakeClock();
  const attempts = [];
  const baselines = [];
  const states = [];
  const coordinator = createWorkspaceFreshness({
    connect: async (signal, onFrame) => {
      attempts.push(clock.now());
      const response = await fetch(`${relay.url}${WORKSPACE_EVENTS_PATH}`, {
        headers: { accept: 'text/event-stream', cookie: `manolo_session=${SESSION}` },
        redirect: 'manual', signal,
      });
      if (!response.ok) throw new Error(`stream answered ${response.status}`);
      await readEventStream(response.body, onFrame, signal);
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
  // Every step is a simulated second; the small real wait lets the loopback round trip that the timer started finish before
  // the next step, so the counting is about the coordinator's ladder and never about the machine.
  for (let second = 0; second < 20; second++) {
    await clock.advance(1_000);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.ok(attempts.length >= 3, `the tab kept trying (${attempts.length})`);
  assert.ok(attempts.length <= 6, `20 s of a stopped worker is a handful of attempts, not twenty (${attempts.length})`);
  assert.deepEqual(baselines, [], 'and not one of them read the workspace');
  assert.equal(coordinator.healthy(), false);
  assert.equal(states.at(-1), 'degraded');
  // The ladder is a ladder: the gap between attempts grows.
  const gaps = attempts.slice(1).map((at, index) => at - attempts[index]);
  assert.ok(gaps.at(-1) > gaps[0], `the retry interval grows (${JSON.stringify(gaps)})`);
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
  podA.dirty(['tasks'], { tasks: 9, inbox: 1, questions: 0, notes: 0 });
  const heardA = await tabA.frames.nextState();
  assert.deepEqual(heardA.topics, ['tasks']);
  assert.equal(heardA.revisions.tasks, 9);
  assert.equal(await tabB.frames.silent(200), true, 'and owner B was not told about agent A\'s Task');
  tabA.controller.abort(); tabB.controller.abort();
  await tabA.frames.close(); await tabB.frames.close();
});
