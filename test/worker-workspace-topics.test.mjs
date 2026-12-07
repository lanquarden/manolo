import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openInboxStore } from '../src/inbox-store.mjs';
import { openTaskStore } from '../src/task-store.mjs';
import {
  INBOX_TOPIC, QUESTIONS_TOPIC, TASKS_TOPIC, WORKER_WORKSPACE_TOPICS, validateWorkerTopics,
} from '../src/worker-workspace-topics.mjs';
import { NOTES_TOPIC, mintEpoch } from '../src/workspace-events-contract.mjs';
import { createWorkerEvents } from '../src/workspace-events-worker.mjs';
import {
  bindRevisionPublisher, configuredRevisionTopics, createRevisionFeed, openRevisions,
} from '../src/workspace-revisions.mjs';

// The worker-owned topic registry: one explicit set that the stores, the revision table, the feed and the private endpoint
// all read. These cases drive real SQLite transactions and the real stream hub; there is no relay and no compatibility
// projection here, because the worker's private vector is its own registry.

const EXTRA = 'fixture-activity';
const SCOPE = 'owner';
const T0 = 1_700_000_000_000;

function recordingFeed(topics) {
  const heard = [];
  const feed = createRevisionFeed({ epoch: mintEpoch(), topics });
  feed.subscribe(({ scope, topics: moved }) => heard.push({ scope, topics: [...moved] }));
  return { feed, heard };
}

function fakeResponse() {
  const chunks = [];
  return {
    chunks,
    writableLength: 0,
    writeHead() {},
    flushHeaders() {},
    write(text) { chunks.push(text); return true; },
    end() {},
    once() {},
    frames() {
      return chunks.join('').split('\n\n').filter(Boolean).map(block => {
        const data = block.split('\n').find(line => line.startsWith('data:'));
        return data === undefined ? undefined : JSON.parse(data.slice(5).trimStart());
      });
    },
  };
}

const tick = () => new Promise(resolve => setTimeout(resolve, 20));

test('the worker registry is explicit, bounded and keeps notes out', () => {
  assert.deepEqual(WORKER_WORKSPACE_TOPICS, [TASKS_TOPIC, INBOX_TOPIC, QUESTIONS_TOPIC]);
  assert.ok(Object.isFrozen(WORKER_WORKSPACE_TOPICS));
  assert.equal(WORKER_WORKSPACE_TOPICS.includes(NOTES_TOPIC), false);

  // A future worker topic is a valid registry addition; the legacy writer topics must stay, and the relay's key may not.
  assert.deepEqual(validateWorkerTopics([...WORKER_WORKSPACE_TOPICS, EXTRA]), [...WORKER_WORKSPACE_TOPICS, EXTRA]);
  assert.throws(() => validateWorkerTopics([...WORKER_WORKSPACE_TOPICS, NOTES_TOPIC]), /notes/i);
  assert.throws(() => validateWorkerTopics([TASKS_TOPIC, INBOX_TOPIC]), /questions/);
  assert.throws(() => validateWorkerTopics([TASKS_TOPIC, INBOX_TOPIC, QUESTIONS_TOPIC, TASKS_TOPIC]), /Duplicate/);
  assert.throws(() => validateWorkerTopics([TASKS_TOPIC, INBOX_TOPIC, QUESTIONS_TOPIC, 'Not A Topic']), /Unknown/);
  assert.throws(() => validateWorkerTopics([TASKS_TOPIC, INBOX_TOPIC, QUESTIONS_TOPIC, '__proto__']), /Unknown/);
  assert.throws(
    () => validateWorkerTopics([TASKS_TOPIC, INBOX_TOPIC, QUESTIONS_TOPIC, ...Array.from({ length: 16 }, (_, at) => `topic-${at}`)]),
    /at most/,
  );
});

test('a configured extra worker topic commits in the same SQLite transaction and is read back by scope', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const topics = validateWorkerTopics([...WORKER_WORKSPACE_TOPICS, EXTRA]);
    const { feed, heard } = recordingFeed(topics);
    const revisions = openRevisions(db, { topics });
    const publisher = bindRevisionPublisher(db, { revisions, feed });

    publisher.transaction(() => publisher.bump(SCOPE, EXTRA));
    // The vector is the configured keyset in its configured order: no `notes`, and the new topic present from the start.
    const vector = revisions.read(SCOPE);
    assert.deepEqual(vector, { tasks: 0, inbox: 0, questions: 0, [EXTRA]: 1 });
    assert.deepEqual(Object.keys(vector), topics);
    assert.equal(Object.hasOwn(vector, NOTES_TOPIC), false);
    assert.deepEqual(heard, [{ scope: SCOPE, topics: [EXTRA] }]);

    // The committed row is in the same database as the change, not a memory-side announcement.
    assert.deepEqual(
      db.prepare('SELECT topic, revision FROM workspace_revisions WHERE scope=? ORDER BY topic').all(SCOPE).map(row => ({ ...row })),
      [{ topic: EXTRA, revision: 1 }],
    );

    // A topic outside the configured set is neither durable nor announced.
    publisher.transaction(() => publisher.bump(SCOPE, 'unregistered-topic'));
    assert.equal(Object.hasOwn(revisions.read(SCOPE), 'unregistered-topic'), false);
    assert.equal(heard.length, 1);

    // The same rows read through a legacy direct-store fixture: the pinned default is the contract's original vocabulary.
    assert.deepEqual(openRevisions(db).read(SCOPE), { tasks: 0, inbox: 0, questions: 0, notes: 0 });
  } finally {
    db.close();
  }
});

test('the Task ledger commits its registry topic through a real feed', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const { feed, heard } = recordingFeed(WORKER_WORKSPACE_TOPICS);
    const store = openTaskStore(db, { feed });
    store.create({ owner: SCOPE, agent: 'agent', scope: 'scope', originTurnId: 'turn', title: 't', input: 'i', key: 'create-1', now: T0 });
    // The ledger keys a Task's revision by its owner, which is the scope the owner's stream reads.
    assert.deepEqual(heard, [{ scope: SCOPE, topics: [TASKS_TOPIC] }]);
    const vector = openRevisions(db, { topics: WORKER_WORKSPACE_TOPICS }).read(SCOPE);
    assert.deepEqual(vector, { tasks: 1, inbox: 0, questions: 0 });
    assert.equal(Object.hasOwn(vector, NOTES_TOPIC), false);
  } finally {
    db.close();
  }
});

test('the question store commits questions, never notes', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const { feed } = recordingFeed(WORKER_WORKSPACE_TOPICS);
    openInboxStore(db, { feed });
    // The store's own configured revisions are the registry's: a notes row is not even representable through it.
    const revisions = openRevisions(db, { topics: WORKER_WORKSPACE_TOPICS });
    assert.deepEqual(revisions.read(SCOPE), { tasks: 0, inbox: 0, questions: 0 });
    assert.equal(revisions.accepts(NOTES_TOPIC), false);
  } finally {
    db.close();
  }
});

test('the private worker stream writes the registry vector with no notes and carries a new topic', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    const topics = validateWorkerTopics([...WORKER_WORKSPACE_TOPICS, EXTRA]);
    const { feed } = recordingFeed(topics);
    const revisions = openRevisions(db, { topics });
    const publisher = bindRevisionPublisher(db, { revisions, feed });
    const events = createWorkerEvents({ feed, revisions, heartbeatMs: 60_000, rotateMs: 60_000, dirtyWindowMs: 0 });
    const res = fakeResponse();
    const attached = events.attach({ res, scope: SCOPE });
    assert.equal(attached.ok, true);

    const ready = res.frames().at(-1);
    assert.equal(ready.type, 'ready');
    assert.deepEqual(ready.revisions, { tasks: 0, inbox: 0, questions: 0, [EXTRA]: 0 });
    assert.equal(Object.hasOwn(ready.revisions, NOTES_TOPIC), false);

    publisher.transaction(() => publisher.bump(SCOPE, EXTRA));
    await tick();
    const dirty = res.frames().at(-1);
    assert.equal(dirty.type, 'dirty');
    assert.deepEqual(dirty.topics, [EXTRA]);
    assert.equal(dirty.revisions[EXTRA], 1);
    assert.equal(Object.hasOwn(dirty.revisions, NOTES_TOPIC), false);
    events.dispose();
  } finally {
    db.close();
  }
});

test('a configured revision topic set refuses an unsafe or duplicated vocabulary', () => {
  assert.deepEqual(configuredRevisionTopics(['tasks']), ['tasks']);
  assert.throws(() => configuredRevisionTopics([]), /required/);
  assert.throws(() => configuredRevisionTopics(['tasks', 'tasks']), /Duplicate/);
  assert.throws(() => configuredRevisionTopics(['tasks', 'constructor']), /Unknown/);
});
