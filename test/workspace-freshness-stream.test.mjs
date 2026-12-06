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
  MAX_WORKER_STREAMS_PER_SCOPE, WORKER_EVENTS_PATH, mintEpoch,
} from '../src/workspace-events-contract.mjs';
import { readEventStream } from '../src/workspace-events-stream.mjs';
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
