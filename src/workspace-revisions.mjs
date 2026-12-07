/**
 * The durable revision substrate and the in-process feed that publishes it.
 *
 * A **revision** is a per-scope, per-topic counter that commits in the same SQLite transaction as the change it describes.
 * It is not a queue, not an audit log and not a projection: nothing reads the history of the number, and the only question
 * anybody asks of it is "is it still the value I last saw?". That is what makes it safe to keep beside the state the pod
 * already owns:
 *
 *  - **same transaction, one write.** The upsert runs on the connection the mutation already holds an immediate
 *    transaction on (`withImmediateTransaction`), so a rollback takes the revision with it and there is no window in which
 *    a change is committed and its revision is not. Nothing commits the revision afterwards: that is the crash window the
 *    design calls "commit before notify".
 *  - **notify only after commit.** The in-process listener runs from the transaction wrapper's `finally`, after `COMMIT`
 *    returned, and only when the transaction committed. Socket work never runs inside a transaction, and a refused
 *    mutation, a no-op idempotent replay or an exception publishes nothing.
 *  - **a read never publishes.** `read` is a `SELECT`; attaching a watcher, listing Tasks or answering a GET cannot make
 *    the feed dirty. (A feed that publishes on reads would turn every `dirty` frame into the poll it replaced.)
 *  - **scope is the owner.** The worker holds one agent and many owners, so an owner is the unit that has to be kept apart:
 *    owner A's revision never advances owner B's cursor, and the relay's note revision is keyed by the recipient agent,
 *    which is exactly the audience `/api/inbox` reads.
 *
 * Two connections to one SQLite file is the normal case here (the ledger opens its own handle beside the turn store's), so
 * this module is opened once per connection and shares the table. Only the *feed* has to be shared, because a listener is
 * a process fact and not a database fact; the worker creates one and hands it to both stores.
 */
import { ALL_TOPICS, MAX_EVENT_TOPICS, isEventTopic } from './workspace-events-contract.mjs';
import { withImmediateTransaction } from './sqlite.mjs';

// Object keys this module must never mint: writing one of these into a vector would change the object's prototype rather
// than record a revision. The contract's topic grammar already refuses them; this is the same guard on the store's side.
const UNSAFE_TOPICS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * The explicit topic set a store or a feed publishes. It is validated once, here, so the revision table, the feed and the
 * stream cannot hold three slightly different vocabularies: every topic is a valid event topic, no topic appears twice, and
 * the set fits the wire's bound. Order is preserved so one store's read is deterministic, while the frame serializer
 * canonicalises the order a frame carries.
 */
export function configuredRevisionTopics(topics = ALL_TOPICS) {
  if (!Array.isArray(topics) || topics.length === 0) throw new TypeError('A revision topic set is required');
  if (topics.length > MAX_EVENT_TOPICS) throw new TypeError(`A revision topic set holds at most ${MAX_EVENT_TOPICS} topics`);
  const seen = new Set();
  for (const topic of topics) {
    if (UNSAFE_TOPICS.has(topic) || !isEventTopic(topic)) throw new TypeError(`Unknown revision topic: ${String(topic)}`);
    if (seen.has(topic)) throw new TypeError(`Duplicate revision topic: ${topic}`);
    seen.add(topic);
  }
  return Object.freeze([...topics]);
}

// One row per scope and topic. `revision` is the only value that matters; `updated_at` is a local audit aid for an operator
// reading the table by hand, never compared across rows or processes.
const TABLE = `CREATE TABLE IF NOT EXISTS workspace_revisions (
  scope TEXT NOT NULL,
  topic TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (scope, topic)
)`;

export function openRevisions(db, { topics = ALL_TOPICS } = {}) {
  const configured = configuredRevisionTopics(topics);
  const held = new Set(configured);
  db.exec(TABLE);
  const read = db.prepare('SELECT topic, revision FROM workspace_revisions WHERE scope=?');
  const bump = db.prepare(`INSERT INTO workspace_revisions(scope, topic, revision, updated_at) VALUES(?,?,1,?)
    ON CONFLICT(scope, topic) DO UPDATE SET revision = revision + 1, updated_at = excluded.updated_at`);
  const stamp = () => new Date().toISOString();
  return {
    /** The validated topic set this connection writes and reads. */
    topics: configured,
    /** Whether a topic is part of this store's configured set. A caller can ask instead of guessing the vocabulary. */
    accepts(topic) {
      return held.has(topic);
    },
    /**
     * Advance each topic of one scope by exactly one, inside the caller's transaction. A topic this store was not
     * configured with is not its business and is ignored; returns nothing: a caller that needs to know whether it wrote
     * is the caller that already guarded on `changes === 1`.
     */
    bump(scope, topics) {
      const owner = requireScope(scope);
      for (const topic of Array.isArray(topics) ? topics : [topics]) {
        if (!held.has(topic)) continue;
        bump.run(owner, topic, stamp());
      }
    },
    /**
     * The scope's vector over the configured topic set, in that set's order. A read: it never writes, and an unknown scope
     * is all zeros. Building it from the configured list (rather than from the rows found) is what makes the keyset
     * stable: a topic with no row yet is a zero, and a row for a topic this store no longer publishes is not projected.
     */
    read(scope) {
      const values = new Map(read.all(requireScope(scope)).map(row => [row.topic, Number(row.revision)]));
      const vector = {};
      for (const topic of configured) vector[topic] = values.get(topic) ?? 0;
      return vector;
    },
    /** Every topic of every scope this database has ever seen. Only a test and an operator's sqlite3 shell ask. */
    all() {
      return db.prepare('SELECT scope, topic, revision FROM workspace_revisions ORDER BY scope, topic').all()
        .map(row => ({ scope: row.scope, topic: row.topic, revision: Number(row.revision) }));
    },
  };
}

function requireScope(scope) {
  if (typeof scope !== 'string' || scope.length === 0 || scope.length > 128) throw new TypeError('A revision scope is required');
  return scope;
}

/**
 * One process's listeners. It carries the epoch - which changes whenever the process that minted it starts again, so an
 * old cursor is a `reset` - and nothing durable: a crash loses the listeners, not the revisions, and the next `ready`
 * reports the committed numbers.
 */
export function createRevisionFeed({ epoch, topics = ALL_TOPICS, now = () => Date.now() } = {}) {
  if (typeof epoch !== 'string' || epoch.length < 8 || epoch.length > 64) throw new TypeError('A feed epoch is required');
  const configured = configuredRevisionTopics(topics);
  const listeners = new Set();
  return {
    epoch,
    /** The validated topic set this feed publishes, in the order a frame lists it. */
    topics: configured,
    /**
     * Publish committed topics for one scope. The caller has already committed; this only tells whoever is listening. A
     * topic outside this feed's configured set is not published - the worker's registry is the authority on what it
     * writes, and a listener is never told about a topic the endpoint would not carry. A listener that throws is a
     * listener's own bug and must not stop the others or reach the mutation that committed.
     */
    publish(scope, topics) {
      const moved = new Set(Array.isArray(topics) ? topics : [topics]);
      const listed = configured.filter(topic => moved.has(topic));
      if (listed.length === 0) return;
      for (const listener of [...listeners]) {
        try { listener({ scope, topics: listed, at: now() }); }
        catch { /* A subscriber's failure is not the writer's. */ }
      }
    },
    /** A listener while it is attached, and no publication just for attaching. */
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    size() {
      return listeners.size;
    },
  };
}

/**
 * The transaction wrapper that turns "a mutation bumped a topic" into "a committed change is announced".
 *
 * `withImmediateTransaction` is the only transaction boundary in these stores, and every publishing mutation already runs
 * inside it. Wrapping it here means a bump is collected while the transaction is open and published afterwards, and that
 * three cases publish nothing:
 *
 *  - a mutation that throws (ROLLBACK takes the revision with it, and the pending topics are dropped);
 *  - a mutation that returns early on a replay or a conflict (it never bumps);
 *  - a read (it never opens a transaction and never bumps).
 *
 * A nested call is impossible: `withImmediateTransaction` issues `BEGIN IMMEDIATE` itself, so the outer call is the only
 * one, and the depth counter is a guard against a future edit rather than a licence to nest.
 */
export function bindRevisionPublisher(db, { revisions, feed }) {
  let depth = 0;
  let pending = new Map();
  const flush = committed => {
    const collected = pending;
    pending = new Map();
    if (!committed || !feed) return;
    for (const [scope, topics] of collected) feed.publish(scope, [...topics]);
  };
  return {
    bump(scope, topics) {
      requireScope(scope);
      const listed = Array.isArray(topics) ? topics : [topics];
      revisions.bump(scope, listed);
      if (!feed) return;
      const set = pending.get(scope) ?? new Set();
      for (const topic of listed) if (revisions.accepts(topic)) set.add(topic);
      if (set.size > 0) pending.set(scope, set);
    },
    transaction(run) {
      depth += 1;
      let committed = false;
      try {
        const result = withImmediateTransaction(db, run);
        committed = true;
        return result;
      } finally {
        depth -= 1;
        if (depth === 0) flush(committed);
      }
    },
  };
}
