import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { basic, PRIMARY_TOKEN, startRelay } from '../fixtures/workspace-freshness.mjs';
import {
  MAX_EVENT_TOPICS, WORKER_EVENTS_PATH, WORKSPACE_EVENTS_PATH, mintEpoch, parseEventFrame as parseRelayFrame,
} from '../src/workspace-events-contract.mjs';
import { readEventStream } from '../src/workspace-events-stream.mjs';
import { createWorkerEvents } from '../src/workspace-events-worker.mjs';
import { bindRevisionPublisher, createRevisionFeed, openRevisions } from '../src/workspace-revisions.mjs';
import { MAX_EVENT_TOPICS as BROWSER_MAX_TOPICS, parseEventFrame as parseBrowserFrame } from '../web/features/workspace/events.ts';

test('the browser accepts the relay’s bounded extensible topic vocabulary', () => {
  assert.equal(BROWSER_MAX_TOPICS, MAX_EVENT_TOPICS);
  for (const [topic, valid] of [
    ['future-activity', true], ['a'.repeat(24), true], ['a'.repeat(25), false],
    ['constructor', false], ['prototype', false], ['__proto__', false], ['a_b', false],
  ]) {
    const body = JSON.stringify({ v: 1, type: 'dirty', topics: [topic], revisions: { [topic]: 1 } });
    assert.equal(Boolean(parseRelayFrame(body)), valid, `relay: ${topic}`);
    assert.equal(Boolean(parseBrowserFrame(body)), valid, `browser: ${topic}`);
  }
});

// One real relay process. Replace only the worker feed, then publish an extra topic from a real SQLite commit.
// Two tabs share the same upstream to the new worker feed.
test('changing the worker topic registry does not require restarting or changing the relay', { timeout: 45_000 }, async t => {
  const db = new DatabaseSync(':memory:');
  const owner = 'owner';
  const scope = owner;
  const original = ['tasks', 'inbox', 'questions'];
  const extra = 'fixture-activity';
  let current;
  let opened = 0;
  const startFeed = topics => {
    current?.events.dispose();
    const feed = createRevisionFeed({ epoch: mintEpoch(), topics });
    const revisions = openRevisions(db, { topics });
    current = {
      events: createWorkerEvents({ feed, revisions, heartbeatMs: 200 }),
      publisher: bindRevisionPublisher(db, { revisions, feed }),
    };
  };
  const worker = createServer((req, res) => {
    if (req.url !== WORKER_EVENTS_PATH) { res.writeHead(404).end(); return; }
    if (req.method !== 'GET' || req.headers.authorization !== `Bearer ${PRIMARY_TOKEN}` || req.headers['x-manolo-owner'] !== owner) {
      res.writeHead(403).end(); return;
    }
    opened++;
    const attached = current.events.attach({ req, res, scope });
    if (!attached.ok) res.writeHead(429).end();
  });
  startFeed(original);
  worker.listen(0, '127.0.0.1');
  await once(worker, 'listening');
  t.after(() => {
    current.events.dispose();
    worker.closeAllConnections();
    worker.close();
    db.close();
  });
  const { base } = await startRelay(t, { workerUrl: `http://127.0.0.1:${worker.address().port}` });
  const controllers = [];
  try {
    const open = async () => {
      const stop = new AbortController();
      controllers.push(stop);
      const response = await fetch(`${base}${WORKSPACE_EVENTS_PATH}`, {
        headers: { ...basic, accept: 'text/event-stream' },
        signal: AbortSignal.any([stop.signal, AbortSignal.timeout(8_000)]),
      });
      assert.equal(response.status, 200);
      const frames = readEventStream(response.body)[Symbol.asyncIterator]();
      return { async next() {
        for (;;) {
          const { value, done } = await frames.next();
          assert.ok(!done && value, 'the stream should deliver a valid frame');
          if (value.type !== 'ping') return value;
        }
      } };
    };
    const initial = await open();
    const baseline = await initial.next();
    assert.equal(baseline.type, 'ready');
    assert.equal(Object.hasOwn(baseline.revisions, extra), false);
    assert.equal(opened, 1);

    startFeed([...original, extra]);
    assert.equal((await initial.next()).type, 'reset');
    const [first, second] = await Promise.all([open(), open()]);
    const [ready, secondReady] = await Promise.all([first.next(), second.next()]);
    assert.equal(ready.type, 'ready');
    assert.notEqual(ready.epoch, baseline.epoch);
    assert.deepEqual({ ...ready.revisions }, { tasks: 0, inbox: 0, questions: 0, notes: 0, [extra]: 0 });
    assert.deepEqual(secondReady, ready);
    assert.equal(opened, 2, 'the two clients should reuse one upstream to the new worker feed');

    const bump = topic => current.publisher.transaction(() => current.publisher.bump(scope, topic));
    bump(extra);
    const [novel, secondNovel] = await Promise.all([first.next(), second.next()]);
    assert.equal(novel.type, 'dirty');
    assert.deepEqual(novel.topics, [extra]);
    assert.equal(novel.revisions[extra], 1);
    assert.deepEqual(secondNovel, novel);
    bump('tasks');
    const [known, secondKnown] = await Promise.all([first.next(), second.next()]);
    assert.equal(known.type, 'dirty');
    assert.deepEqual(known.topics, ['tasks']);
    assert.equal(known.revisions.tasks, 1);
    assert.equal(known.revisions[extra], 1);
    assert.deepEqual(secondKnown, known);
  } finally {
    for (const controller of controllers) controller.abort();
  }
});
