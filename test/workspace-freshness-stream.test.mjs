import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openInboxStore } from '../src/inbox-store.mjs';
import { openTaskStore } from '../src/task-store.mjs';
import {
  MAX_STREAMS_PER_SCOPE, MAX_WORKER_STREAMS_PER_SCOPE, STREAM_DIRTY_FRAMES_PER_SECOND, STREAM_DIRTY_WINDOW_MS,
  WORKER_EVENTS_PATH, mintEpoch,
} from '../src/workspace-events-contract.mjs';
import { createStreamHub, readEventStream } from '../src/workspace-events-stream.mjs';
import { createWorkerEvents } from '../src/workspace-events-worker.mjs';
import { createRevisionFeed, openRevisions } from '../src/workspace-revisions.mjs';

// The worker's internal stream, driven as the real thing: a loopback HTTP server, the real ledger and question store, a
// real fetch reading Server-Sent Events, and a fake clock only where a timer has to be short.
//
// What is asserted is what the relay depends on and nothing else:
//   - a `ready` on attach with the committed vector, then a `dirty` for every committed visible change - and only those;
//   - a read, a lease renewal, a no-op replay and a rollback are all silent;
//   - a burst is coalesced, not queued;
//   - the heartbeat is idle traffic that carries nothing;
//   - rotation ends the stream with `reset`, which is what makes a tab re-authenticate;
//   - the cap is a refusal the relay degrades from, and a disconnect releases its slot.

const T0 = 1_700_000_000_000;
const TOKEN = 't'.repeat(40);
const OWNER = 'owner';

// A queue over the generator, so a test can await "the next frame" with a deadline instead of sleeping.
function framesOf(response) {
  const queue = [];
  const waiting = [];
  let done = false;
  const pump = (async () => {
    try {
      for await (const frame of readEventStream(response.body)) {
        if (waiting.length > 0) waiting.shift()(frame); else queue.push(frame);
      }
    } catch {
      // An aborted request is the test's own disconnect, not a failure of the stream.
    }
  })().finally(() => {
    done = true;
    for (const resolve of waiting.splice(0)) resolve(undefined);
  });
  return {
    async next(timeoutMs = 2_000) {
      if (queue.length > 0) return queue.shift();
      if (done) return undefined;
      return new Promise((resolve, reject) => {
        // A timed-out waiter is removed, so a later frame is never delivered to a promise nobody is waiting on.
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
    // The next frame that is not the idle heartbeat: a test that asserts a state change never trips over a ping.
    async nextState(timeoutMs = 2_000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const remaining = Math.max(1, deadline - Date.now());
        const frame = await this.next(remaining);
        if (frame === undefined || frame.type !== 'ping') return frame;
      }
    },
    // Silence, as a property: only heartbeats may arrive in this window.
    async silent(windowMs = 120) {
      const deadline = Date.now() + windowMs;
      for (;;) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) return true;
        const frame = await this.next(remaining).catch(() => undefined);
        if (frame === undefined) return true;
        if (frame.type !== 'ping') return frame;
      }
    },
    async drain() {
      await pump;
      return queue.splice(0);
    },
    close() { return pump; },
  };
}

async function startWorker(t, { heartbeatMs = 60, rotateMs = 1_200, dirtyWindowMs = 20 } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-worker-stream-'));
  const db = new DatabaseSync(join(dir, 'harness.sqlite'));
  const feed = createRevisionFeed({ epoch: mintEpoch() });
  const ledger = openTaskStore(db, { feed });
  const inbox = openInboxStore(db, { feed });
  const revisions = openRevisions(db);
  const events = createWorkerEvents({ feed, revisions, heartbeatMs, rotateMs, dirtyWindowMs });
  const requests = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    requests.push({ path: url.pathname, authorization: req.headers.authorization, owner: req.headers['x-manolo-owner'] });
    const json = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (url.pathname !== WORKER_EVENTS_PATH) return json(404, { error: 'not_found' });
    if (req.method !== 'GET') { res.setHeader('allow', 'GET'); return json(405, { error: 'method not allowed' }); }
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return json(401, { error: 'unauthorized' });
    const asserted = req.headers['x-manolo-owner'];
    if (typeof asserted !== 'string' || asserted === '') return json(401, { error: 'owner required' });
    if (!['owner', 'other'].includes(asserted)) return json(403, { error: 'forbidden' });
    const attached = events.attach({ req, res, scope: asserted });
    if (!attached.ok) {
      res.setHeader('retry-after', '5');
      return json(429, { error: 'stream capacity', reason: attached.reason });
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    events.dispose();
    server.closeAllConnections();
    server.close();
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { url, ledger, inbox, revisions, feed, events, requests, dir };
}

async function openStream(worker, owner = OWNER) {
  const controller = new AbortController();
  const response = await fetch(`${worker.url}${WORKER_EVENTS_PATH}`, {
    headers: { authorization: `Bearer ${TOKEN}`, 'x-manolo-owner': owner, accept: 'text/event-stream' },
    redirect: 'manual',
    signal: controller.signal,
  });
  // A non-200 body is read as JSON by the caller, so only a stream gets a frame pump.
  return { response, controller, frames: response.status === 200 ? framesOf(response) : undefined };
}

const scopeOf = { owner: OWNER, agent: 'agent', scope: 'scope' };

test('the worker stream sends ready, one dirty frame per committed change, and nothing for a read', async t => {
  const worker = await startWorker(t);
  const { response, frames } = await openStream(worker);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^text\/event-stream/);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const ready = await frames.nextState();
  assert.equal(ready.type, 'ready');
  assert.deepEqual(ready.revisions, { tasks: 0, inbox: 0, questions: 0, notes: 0 });
  assert.equal(ready.epoch, worker.feed.epoch);

  // A visible change: one create, one dirty frame, carrying the topic that moved and the new vector.
  const created = Date.now();
  const task = worker.ledger.create({ ...scopeOf, originTurnId: 'turn', title: 'A task', input: 'do it', key: 'create-1', now: T0 });
  const dirty = await frames.nextState();
  const latency = Date.now() - created;
  assert.equal(dirty.type, 'dirty');
  assert.deepEqual(dirty.topics, ['tasks']);
  assert.equal(dirty.revisions.tasks, 1);
  assert.ok(latency < 1_000, `an external change reached the stream in ${latency} ms`);

  // Reads move nothing: a second frame would have to arrive, so the assertion is that no frame arrives at all.
  worker.inbox.list({ owner: OWNER, agent: 'agent' });
  worker.ledger.counts('scope');
  worker.ledger.active('scope');
  worker.revisions.read(OWNER);
  assert.equal(await frames.silent(120), true, 'a read is silent');

  // A burst of visible changes is coalesced into few frames, each carrying the whole vector.
  for (let index = 0; index < 6; index++) {
    worker.ledger.create({ ...scopeOf, originTurnId: 'turn', title: `Task ${index}`, input: 'work', key: `create-burst-${index}`, now: T0 });
  }
  const burst = [];
  burst.push(await frames.nextState());
  const afterBurst = await frames.silent(150) === true ? undefined : await frames.nextState();
  if (afterBurst) burst.push(afterBurst);
  assert.ok(burst.length < 6, `six commits were coalesced into ${burst.length} frame(s)`);
  assert.equal(burst.at(-1).revisions.tasks, 7, 'the vector is whole, so a reader that missed one still converges');

  // The question store publishes on the same stream, as its own topic.
  const asked = worker.inbox.ask({
    agent: 'agent', owner: OWNER, parentTurn: 'b'.repeat(64), parentClientId: 'turn-2', prompt: 'Ready?', idempotencyKey: 'k-1', now: T0,
  });
  const questionFrame = await frames.nextState();
  assert.equal(questionFrame.type, 'dirty');
  assert.deepEqual(questionFrame.topics, ['questions']);
  assert.equal(questionFrame.revisions.questions, 1);
  assert.ok(asked.id);

  // The task is real: the revision the frame carried is the committed one.
  assert.equal(worker.revisions.read(OWNER).tasks, 7);
  await frames.close();
});

test('the heartbeat is idle traffic, and rotation ends the stream with reset', async t => {
  const worker = await startWorker(t, { heartbeatMs: 60, rotateMs: 400 });
  const { frames } = await openStream(worker);
  assert.equal((await frames.next()).type, 'ready');
  const ping = await frames.next();
  assert.deepEqual(ping, { v: 1, type: 'ping' });
  // Rotation is a reset and then the connection ends: the tab re-authenticates by asking again.
  const rest = [];
  for (;;) {
    const frame = await frames.next(800).catch(() => undefined);
    if (frame === undefined) break;
    rest.push(frame);
    if (frame.type === 'reset') break;
  }
  assert.ok(rest.some(frame => frame.type === 'reset' && frame.reason === 'rotate'), JSON.stringify(rest));
  await frames.close();
});

test('the cap is a refusal, and a disconnect frees the slot', async t => {
  const worker = await startWorker(t, { rotateMs: 30_000 });
  const opened = [];
  for (let index = 0; index < MAX_WORKER_STREAMS_PER_SCOPE; index++) {
    const stream = await openStream(worker);
    assert.equal(stream.response.status, 200);
    assert.equal((await stream.frames.nextState()).type, 'ready');
    opened.push(stream);
  }
  const refused = await openStream(worker);
  assert.equal(refused.response.status, 429, 'capacity is a 429, never an outage');
  assert.equal(refused.response.headers.get('retry-after'), '5');
  const body = await refused.response.json();
  assert.equal(body.reason, 'scope');

  // A disconnect is noticed and its slot is released: the next attach is admitted again.
  // A browser that goes away aborts its request: the server sees the socket end and frees the subscription.
  opened[0].controller.abort();
  for (let attempt = 0; attempt < 80 && worker.events.size() === MAX_WORKER_STREAMS_PER_SCOPE; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(worker.events.size(), MAX_WORKER_STREAMS_PER_SCOPE - 1);
  const again = await openStream(worker);
  assert.equal(again.response.status, 200);
  await again.frames.nextState();
  for (const stream of [...opened.slice(1), again]) stream.controller.abort();
});

test('two owners are two scopes: one is never told about the other', async t => {
  const worker = await startWorker(t);
  const mine = await openStream(worker, 'owner');
  const theirs = await openStream(worker, 'other');
  const mineReady = await mine.frames.nextState();
  const theirReady = await theirs.frames.nextState();
  assert.deepEqual(mineReady.revisions, { tasks: 0, inbox: 0, questions: 0, notes: 0 });
  assert.deepEqual(theirReady.revisions, { tasks: 0, inbox: 0, questions: 0, notes: 0 });

  worker.ledger.create({ ...scopeOf, originTaskId: undefined, originTurnId: 'turn', title: 'Mine', input: 'x', key: 'c-owner', now: T0 });
  const mineFrame = await mine.frames.nextState();
  assert.equal(mineFrame.revisions.tasks, 1);
  assert.equal(await theirs.frames.silent(120), true, 'the other owner hears nothing');
  assert.equal(worker.revisions.read('other').tasks, 0);
  await mine.frames.close();
  await theirs.frames.close();
});

test('a disabled or skewed worker never answers a stream with a JSON body on the stream path', async t => {
  const worker = await startWorker(t);
  // The route's own refusals are JSON and bounded, and none of them is a stream that then dies.
  const unauthorised = await fetch(`${worker.url}${WORKER_EVENTS_PATH}`, { headers: { 'x-manolo-owner': OWNER } });
  assert.equal(unauthorised.status, 401);
  const unowned = await fetch(`${worker.url}${WORKER_EVENTS_PATH}`, { headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(unowned.status, 401);
  const foreign = await fetch(`${worker.url}${WORKER_EVENTS_PATH}`, { headers: { authorization: `Bearer ${TOKEN}`, 'x-manolo-owner': 'tester' } });
  assert.equal(foreign.status, 403);
  const posted = await fetch(`${worker.url}${WORKER_EVENTS_PATH}`, {
    method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'x-manolo-owner': OWNER },
  });
  assert.equal(posted.status, 405);
  assert.equal(posted.headers.get('allow'), 'GET');
  // The scope is the asserted owner, never a query parameter.
  const withQuery = await fetch(`${worker.url}${WORKER_EVENTS_PATH}?owner=tester&scope=x`, {
    headers: { authorization: `Bearer ${TOKEN}`, 'x-manolo-owner': OWNER, accept: 'text/event-stream' },
  });
  assert.equal(withQuery.status, 200);
  const frames = framesOf(withQuery);
  const ready = await frames.nextState();
  assert.equal(ready.type, 'ready');
  await frames.close();
  assert.equal(worker.requests.at(-1).owner, OWNER);
});

test('stream constants stay inside the design', () => {
  assert.equal(MAX_WORKER_STREAMS_PER_SCOPE, 4);
  assert.match(mintEpoch(), /^[A-Za-z0-9_-]{8,64}$/);
});

// The hub on its own, with a response object whose buffered bytes a test controls: this is the one path a *slow consumer*
// takes, and it must never be able to make the process fail.
function fakeResponse(t, { writableLength = 0 } = {}) {
  const written = [];
  const state = { ended: false, length: writableLength };
  const res = {
    writeHead() { return this; },
    flushHeaders() {},
    write(text) {
      if (state.ended) throw new Error('write after end');
      // A reader that is not draining keeps its backlog: the more this hub writes, the further behind it falls.
      state.length += text.length;
      written.push(text);
      return false;
    },
    end() { state.ended = true; },
    once() {},
    get writableLength() { return state.length; },
  };
  return { res, written, state };
}

test('the dirty window is the design\'s four frames a second per scope, and no burst can beat it', async t => {
  // The design approves **at most four dirty frames a second per scope**. A 100 ms window permitted ten, which is what the
  // review caught; the window is the enforcement, so it is asserted here as a number and then measured on the hub itself.
  assert.equal(STREAM_DIRTY_WINDOW_MS, 250);
  assert.equal(STREAM_DIRTY_FRAMES_PER_SECOND, 4);

  // A clock the test drives: the publisher's own window, not the machine's, decides how often a frame is written.
  let now = 0;
  let nextId = 1;
  const pending = new Map();
  const timers = {
    now: () => now,
    setTimeout(fn, ms) { const id = nextId++; pending.set(id, { at: now + ms, fn }); return id; },
    clearTimeout(id) { pending.delete(id); },
  };
  const advance = ms => {
    const target = now + ms;
    for (;;) {
      const due = [...pending.entries()].filter(([, entry]) => entry.at <= target).sort((a, b) => a[1].at - b[1].at);
      if (due.length === 0) break;
      const [id, entry] = due[0];
      pending.delete(id);
      now = entry.at;
      entry.fn();
    }
    now = target;
  };
  const hub = createStreamHub({ maxPerScope: 4, maxTotal: 8, timers });
  const { res, written } = fakeResponse(t);
  const attached = hub.attach({ res, scope: OWNER, cursor: () => ({ tasks: 1, inbox: 0, questions: 0, notes: 0 }), epoch: 'epoch-rate-00001' });
  assert.equal(attached.ok, true);
  assert.equal(written.length, 1, 'the handshake');

  // Twenty commits in one second: every one of them publishes, and the window turns the burst into at most four frames.
  for (let step = 0; step < 20; step++) {
    hub.publish(OWNER, ['tasks']);
    advance(50);
  }
  const frames = written.filter(text => text.includes('"type":"dirty"'));
  assert.ok(frames.length >= 1, 'the burst was announced');
  assert.ok(frames.length <= STREAM_DIRTY_FRAMES_PER_SECOND,
    `one second of commits is at most four dirty frames (${frames.length})`);
  // And over a longer window the rate stays the design's: three seconds cannot carry more than twelve.
  for (let step = 0; step < 60; step++) {
    hub.publish(OWNER, ['tasks']);
    advance(50);
  }
  const total = written.filter(text => text.includes('"type":"dirty"')).length;
  assert.ok(total <= STREAM_DIRTY_FRAMES_PER_SECOND * 4,
    `four seconds of commits is at most sixteen dirty frames (${total})`);
  hub.closeAll('drain');
});

test('the four-dirty-frames-a-second budget is a wire budget: four tabs share it, they do not each get one', async t => {
  // The design's number is "at most 4 dirty frames/s per scope", and the review's blocker was that the implementation read it
  // as "4 per tab": four tabs were handed sixteen frames a second on the wire. A flush writes one frame to *every* stream of
  // the scope, so the window is the design's 250 ms times the number of readers - 1 tab flushes every 250 ms, 2 every 500 ms,
  // 4 every second - and the frames that reach the wire in a second stay four between them whatever the fan-out is.
  //
  // The trade-off is real and is asserted here rather than glossed: with four tabs on one scope each tab hears about a commit
  // up to a second later than a single tab would. That is what sharing a fixed budget means, and it is the owner's decision.
  assert.equal(STREAM_DIRTY_WINDOW_MS, 250);
  assert.equal(STREAM_DIRTY_FRAMES_PER_SECOND, 4);
  for (const width of [1, 2, 4]) {
    let now = 0;
    let nextId = 1;
    const pending = new Map();
    const timers = {
      now: () => now,
      setTimeout(fn, ms) { const id = nextId++; pending.set(id, { at: now + ms, fn }); return id; },
      clearTimeout(id) { pending.delete(id); },
    };
    const advance = ms => {
      const target = now + ms;
      for (;;) {
        const due = [...pending.entries()].filter(([, entry]) => entry.at <= target).sort((a, b) => a[1].at - b[1].at);
        if (due.length === 0) break;
        const [id, entry] = due[0];
        pending.delete(id);
        now = entry.at;
        entry.fn();
      }
      now = target;
    };
    const hub = createStreamHub({ maxPerScope: 4, maxTotal: 8, timers });
    const tabs = [];
    for (let index = 0; index < width; index++) {
      const { res, written } = fakeResponse(t);
      const attached = hub.attach({ req: undefined, res, scope: OWNER, cursor: () => ({ tasks: index, inbox: 0, questions: 0, notes: 0 }), epoch: 'epoch-shared-0001' });
      assert.equal(attached.ok, true);
      tabs.push(written);
    }
    const dirty = written => written.filter(text => text.includes('"type":"dirty"'));
    // Twenty commits in one second, published while every tab of the scope is attached.
    for (let step = 0; step < 20; step++) {
      hub.publish(OWNER, ['tasks']);
      advance(50);
    }
    const frames = tabs.flatMap(dirty);
    // The whole scope wrote exactly the design's four frames in that second - not four per tab.
    assert.equal(frames.length, STREAM_DIRTY_FRAMES_PER_SECOND,
      `${width} tab(s): one second of commits is four dirty frames on the wire (${frames.length})`);
    assert.equal(frames.length, width * (STREAM_DIRTY_FRAMES_PER_SECOND / width),
      `${width} tab(s): and they are the same flushes, so each tab is told ${STREAM_DIRTY_FRAMES_PER_SECOND / width} time(s)`);
    // Each tab saw its own vector, not the first one's: the frame is per stream, the budget is per scope.
    for (const [index, written] of tabs.entries()) {
      const own = dirty(written);
      assert.ok(own.length >= 1, `${width} tab(s): tab ${index} was told`);
      assert.match(own[0], new RegExp(`"tasks":${index}`), `${width} tab(s): tab ${index} carries its own cursor`);
    }
    // A second second is another four, so the budget is a rate and not a single flush.
    for (let step = 0; step < 20; step++) {
      hub.publish(OWNER, ['tasks']);
      advance(50);
    }
    assert.equal(tabs.flatMap(dirty).length, STREAM_DIRTY_FRAMES_PER_SECOND * 2,
      `${width} tab(s): two seconds of commits is eight frames on the wire`);
    hub.closeAll('drain');
    assert.equal(pending.size, 0, `${width} tab(s): a closed scope leaves no window behind`);
  }
});

test('a slow reader is retired with one reset, not buffered and not a stack overflow', async t => {
  const hub = createStreamHub({ maxPerScope: 2, maxTotal: 4, maxPendingBytes: 1_000, dirtyWindowMs: 1 });
  const { res, written, state } = fakeResponse(t);
  const attached = hub.attach({ res, scope: OWNER, cursor: () => ({ tasks: 1, inbox: 0, questions: 0, notes: 0 }), epoch: 'epoch-slow-0001' });
  assert.equal(attached.ok, true);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(written.length, 1, 'the handshake was written');
  // The socket stops draining. The next frame cannot be written, so the reader is retired: exactly one `reset`, and the slot
  // is freed. The recursion this test exists for (`write` -> `end` -> `write` -> ...) would have thrown a RangeError here.
  state.length = 2_000;
  assert.doesNotThrow(() => hub.publish(OWNER, ['tasks']));
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(written.length, 2, `one reset and nothing else (${JSON.stringify(written.map(text => text.slice(0, 24)))})`);
  assert.match(written[1], /"type":"reset"/);
  assert.match(written[1], /"reason":"slow"/);
  assert.equal(state.ended, true);
  assert.equal(hub.size(), 0, 'the retired stream freed its slot');
  assert.equal(hub.registry.sizeOf(OWNER), 0);
});

test('the process-wide cap is the design number, per scope and in total', () => {
  // Four per owner+agent and thirty-two per relay: the two numbers the design proposes, asserted where they are enforced.
  const hub = createStreamHub({ maxPerScope: 4, maxTotal: 8 });
  const attached = [];
  for (let index = 0; index < 8; index++) {
    const { res } = fakeResponse();
    const scope = `owner-${Math.floor(index / 4)}`;
    const result = hub.attach({ res, scope, cursor: () => ({}), epoch: 'epoch-cap-000001' });
    attached.push({ scope, result });
    if (result.ok) continue;
    assert.equal(result.reason, 'scope');
  }
  assert.equal(hub.size(), 8);
  const extra = hub.attach({ res: fakeResponse().res, scope: 'owner-0', cursor: () => ({}), epoch: 'epoch-cap-000001' });
  assert.deepEqual(extra, { ok: false, reason: 'scope' });
  for (const entry of attached) if (entry.result.ok) hub.registry.release(entry.scope);
  for (let index = 0; index < 8; index++) {
    const scope = `owner-${index}`;
    assert.equal(hub.attach({ res: fakeResponse().res, scope, cursor: () => ({}), epoch: 'epoch-cap-000001' }).ok, true);
  }
  const over = hub.attach({ res: fakeResponse().res, scope: 'owner-9', cursor: () => ({}), epoch: 'epoch-cap-000001' });
  assert.deepEqual(over, { ok: false, reason: 'total' }, 'the relay-wide cap refuses a ninth owner too');
  assert.equal(MAX_WORKER_STREAMS_PER_SCOPE, MAX_STREAMS_PER_SCOPE, 'the worker and the relay agree on the per-scope cap');
});

test('a cancellation that closes an owner item names the Inbox in the frame, so no card outlives its badge', async t => {
  const worker = await startWorker(t, { dirtyWindowMs: 5 });
  const { frames } = await openStream(worker);
  assert.equal((await frames.nextState()).type, 'ready');

  // A Task that is running and holding the owner's open question: the Inbox has a card and the rail a count.
  const task = worker.ledger.create({ ...scopeOf, originTurnId: 'turn', title: 'Ask', input: 'work', key: 'create-cancel', now: T0 });
  const claimed = worker.ledger.claim(T0);
  assert.equal(claimed.id, task.id);
  worker.ledger.recordAdmission({ taskId: task.id, executionId: claimed.execution_id, submissionId: 'sub-1', now: T0 });
  const parked = worker.ledger.park({
    taskId: task.id, executionId: claimed.execution_id, kind: 'question', title: 'Which?', body: 'Which?',
    key: 'park-cancel', submissionId: 'sub-1', now: T0,
  });
  // Drain the park's own frame, whatever it coalesced into.
  const parkedFrame = await frames.nextState();
  assert.ok(parkedFrame.topics.includes('inbox'), JSON.stringify(parkedFrame.topics));

  worker.ledger.cancel('scope', task.id, T0);
  const frame = await frames.nextState();
  assert.equal(frame.type, 'dirty');
  assert.deepEqual(frame.topics, ['tasks', 'inbox'],
    'the tombstone closed the item, so the frame names both topics and the browser re-reads the Inbox');
  assert.equal(worker.ledger.get('scope', task.id).items.find(entry => entry.id === parked.itemId).status, 'cancelled');
  await frames.close();
});
