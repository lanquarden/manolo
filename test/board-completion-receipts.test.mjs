import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openCompletionReceipts, reconcile } from '../pilots/board/completion-receipts.mjs';

// The completion-receipt helper's own guard rails, proved without a Board and without a clock. Two overlapping
// reconciles must produce one write, and that has to hold when the two calls are *independent handles* on the same
// receipt file and when the competitor's own read fails, is refused or proves something. Every case below is
// deterministic: the interleaving is decided by explicit gates, never by timing.

const BOARD = 'pilot-board:test';
const ACTOR = 'pilot:user:ada';
const TASK = 'task-1';
const LEASE = Object.freeze({ epoch: 1, actor: ACTOR, until: '2099-01-01T00:00:00.000Z' });

const claimed = (overrides = {}) => ({ id: TASK, epoch: 1, state: 'claimed', claim: { ...LEASE }, ...overrides });
const completed = (result, overrides = {}) => ({ id: TASK, epoch: 1, state: 'completed', result, ...overrides });
const accepted = (id = TASK) => ({ status: 200, json: { task: { task: { id, state: 'completed' } } } });
// The Board's own completion event for this operation's exact bytes at this exact epoch.
const completion = (publishedText, actor = ACTOR, id = TASK) => ({
  type: 'task.completed',
  payload: { id, epoch: 1, result: publishedText, by: { actor } },
});

/** Wait until `predicate` holds. Gates decide the interleaving; this only waits for a synchronous state change. */
async function until(predicate) {
  for (let attempt = 0; attempt < 2000; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error('the expected state never arrived');
}

/** A deferred promise the test resolves itself, so no case depends on how fast anything runs. */
function gate() {
  let open;
  const promise = new Promise((resolve) => { open = resolve; });
  return { promise, open };
}

/** Answers the reads in order, repeating the last one. Used to make an authoritative read return a foreign task. */
function sequence(answers) {
  let index = 0;
  return async () => answers[Math.min(index++, answers.length - 1)];
}

/**
 * A synthetic Board for one operation: the task reads back `claimed` until this operation's publication lands, then
 * `completed` with (and only with) this operation's exact published bytes. `publish` counts the writes it really
 * received, so "one write" is an observation rather than a claim.
 */
function boardFor(text, { id = TASK, readEvents = null } = {}) {
  const state = { writes: 0, published: false };
  return {
    state,
    readTask: async () => (state.published ? completed(text, { id }) : claimed({ id })),
    readEvents: readEvents ?? (async () => (state.published ? [completion(text)] : [])),
    publish: async () => {
      state.writes += 1;
      state.published = true;
      return accepted(id);
    },
  };
}

test('a competing lease refusal cannot release a live publication reservation', async () => {
  const store = openCompletionReceipts(':memory:');
  try {
    const record = store.prepare({ board: BOARD, actor: ACTOR, taskId: TASK, epoch: 1, now: 1 });
    const board = boardFor(record.published_text);
    // The publisher's write is held open; its authoritative read runs only after the write is released.
    const held = gate();
    const publish = () => {
      board.state.writes += 1;
      held.promise.then(() => { board.state.published = true; });
      return held.promise.then(() => accepted());
    };
    const firstRead = gate();
    let reads = 0;
    const readTask = () => {
      reads += 1;
      return reads === 1 ? firstRead.promise : board.readTask();
    };
    const competitorTask = gate();

    // Both calls read the receipt while it is still `prepared`; the publisher then reserves the attempt first and the
    // competitor reaches its conclusion with that stale read.
    const publisher = reconcile(store, record.operation_id, {
      board: BOARD,
      lease: LEASE,
      readTask,
      readEvents: board.readEvents,
      publish,
      now: 2,
    });
    const competitor = reconcile(store, record.operation_id, {
      board: BOARD,
      lease: { ...LEASE, epoch: 2 },
      readTask: () => competitorTask.promise,
      publish: () => assert.fail('the competitor must never publish'),
      now: 2,
    });
    firstRead.open(claimed());
    await until(() => store.inFlight(record.operation_id));
    competitorTask.open(claimed());

    const refused = await competitor;
    assert.equal(refused.state, 'publishing');
    assert.equal(refused.reason, 'publish-in-flight');
    assert.equal(refused.posted, 0);
    assert.equal(store.read(record.operation_id).state, 'publishing', 'the live reservation is still the durable state');
    assert.notEqual(store.read(record.operation_id).reserve, null);
    assert.equal(store.inFlight(record.operation_id), true);

    // The third call of the reproduction: it must find the reservation, not a cleared receipt.
    const again = await reconcile(store, record.operation_id, {
      board: BOARD,
      lease: LEASE,
      readTask: async () => claimed(),
      publish,
      now: 2,
    });
    assert.equal(again.reason, 'publish-in-flight');
    assert.equal(board.state.writes, 1, 'one publication attempt, not two');

    held.open();
    const settled = await publisher;
    assert.equal(settled.state, 'published');
    assert.equal(settled.posted, 1);
    assert.equal(board.state.writes, 1);
    assert.equal(store.read(record.operation_id).state, 'published');
    assert.equal(store.inFlight(record.operation_id), false);
  } finally {
    store.close();
  }
});

test('a competing read failure is refused instead of settling the live attempt', async () => {
  const store = openCompletionReceipts(':memory:');
  try {
    const record = store.prepare({ board: BOARD, actor: ACTOR, taskId: TASK, epoch: 1, now: 1 });
    const board = boardFor(record.published_text);
    const firstRead = gate();
    const held = gate();
    let reads = 0;
    const publisher = reconcile(store, record.operation_id, {
      board: BOARD,
      lease: LEASE,
      readTask: () => {
        reads += 1;
        return reads === 1 ? firstRead.promise : board.readTask();
      },
      readEvents: board.readEvents,
      publish: () => {
        board.state.writes += 1;
        held.promise.then(() => { board.state.published = true; });
        return held.promise.then(() => accepted());
      },
      now: 2,
    });
    // A competitor that read the receipt as `prepared` and whose authoritative read then fails.
    const down = gate();
    const competitor = reconcile(store, record.operation_id, {
      board: BOARD,
      lease: LEASE,
      readTask: async () => { await down.promise; throw new Error('the board went away'); },
      publish: () => assert.fail('the competitor must never publish'),
      now: 2,
    });
    firstRead.open(claimed());
    await until(() => store.inFlight(record.operation_id));
    down.open();

    const refused = await competitor;
    assert.equal(refused.reason, 'publish-in-flight');
    // An outage is normally `board-unreachable`; here it must not be written at all, because that would release the
    // attempt that is still out and let a third call send a second write.
    assert.equal(store.read(record.operation_id).state, 'publishing');
    assert.equal(store.attempts(record.operation_id).some((row) => row.reason.startsWith('board-unreachable')), false);

    held.open();
    assert.equal((await publisher).state, 'published');
    assert.equal(board.state.writes, 1);
  } finally {
    store.close();
  }
});

test('a competing proof is refused while the live attempt holds the reservation', async () => {
  const store = openCompletionReceipts(':memory:');
  try {
    const record = store.prepare({ board: BOARD, actor: ACTOR, taskId: TASK, epoch: 1, now: 1 });
    const board = boardFor(record.published_text);
    const firstRead = gate();
    const held = gate();
    let reads = 0;
    const publisher = reconcile(store, record.operation_id, {
      board: BOARD,
      lease: LEASE,
      readTask: () => {
        reads += 1;
        return reads === 1 ? firstRead.promise : board.readTask();
      },
      readEvents: board.readEvents,
      publish: () => {
        board.state.writes += 1;
        held.promise.then(() => { board.state.published = true; });
        return held.promise.then(() => accepted());
      },
      now: 2,
    });
    const proven = gate();
    const competitor = reconcile(store, record.operation_id, {
      board: BOARD,
      lease: LEASE,
      // Proof of the effect is read here, before the attempt that made it has concluded.
      readTask: async () => { await proven.promise; return completed(record.published_text); },
      readEvents: async () => [completion(record.published_text)],
      publish: () => assert.fail('the competitor must never publish'),
      now: 2,
    });
    firstRead.open(claimed());
    await until(() => store.inFlight(record.operation_id));
    proven.open();

    const refused = await competitor;
    assert.equal(refused.reason, 'publish-in-flight');
    assert.equal(store.read(record.operation_id).state, 'publishing');

    held.open();
    assert.equal((await publisher).state, 'published');
    assert.equal(store.attempts(record.operation_id).filter((row) => row.kind === 'publish' && row.outcome === 'in-flight').length, 1);
  } finally {
    store.close();
  }
});

test('two independent handles on one receipt file cannot publish or settle each other\'s attempt', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-completion-receipts-'));
  const file = join(dir, 'completion.sqlite');
  const publisher = openCompletionReceipts(file);
  const outsider = openCompletionReceipts(file);
  try {
    const record = publisher.prepare({ board: BOARD, actor: ACTOR, taskId: TASK, epoch: 1, now: 1 });
    assert.equal(outsider.read(record.operation_id).state, 'prepared', 'both handles see the same durable receipt');
    const board = boardFor(record.published_text);
    const firstRead = gate();
    const held = gate();
    let reads = 0;
    const first = reconcile(publisher, record.operation_id, {
      board: BOARD,
      lease: LEASE,
      readTask: () => {
        reads += 1;
        return reads === 1 ? firstRead.promise : board.readTask();
      },
      readEvents: board.readEvents,
      publish: () => {
        board.state.writes += 1;
        held.promise.then(() => { board.state.published = true; });
        return held.promise.then(() => accepted());
      },
      now: 2,
    });
    firstRead.open(claimed());
    await until(() => publisher.inFlight(record.operation_id));

    // The second handle shares the file's live reservations, so it sees a live attempt rather than a crash.
    assert.equal(outsider.inFlight(record.operation_id), true);
    const attempted = await reconcile(outsider, record.operation_id, {
      board: BOARD,
      lease: LEASE,
      readTask: async () => claimed(),
      readEvents: board.readEvents,
      publish: () => assert.fail('the second handle must never publish'),
      now: 2,
    });
    assert.equal(attempted.reason, 'publish-in-flight');
    assert.equal(attempted.posted, 0);
    assert.equal(board.state.writes, 1);
    assert.equal(outsider.read(record.operation_id).state, 'publishing', 'the second handle did not clear the marker');

    // The store itself refuses a conclusion from any caller that cannot present the reservation, and writes nothing.
    assert.equal(outsider.record(record.operation_id, 'unresolved', { reason: 'board-unreachable' }), false);
    assert.equal(publisher.read(record.operation_id).state, 'publishing');

    held.open();
    const settled = await first;
    assert.equal(settled.state, 'published');
    const afterwards = await reconcile(outsider, record.operation_id, {
      board: BOARD,
      lease: LEASE,
      readTask: async () => completed(record.published_text),
      readEvents: board.readEvents,
      publish: () => assert.fail('a settled receipt is never published again'),
      now: 2,
    });
    assert.equal(afterwards.reason, 'settled');
    assert.equal(board.state.writes, 1);
  } finally {
    publisher.close();
    outsider.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('an interrupted attempt is repaired by reading, and no elapsed time is treated as proof of death', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-completion-receipts-'));
  const file = join(dir, 'completion.sqlite');
  let store = openCompletionReceipts(file);
  try {
    const record = store.prepare({ board: BOARD, actor: ACTOR, taskId: TASK, epoch: 1, now: 1 });
    assert.equal(typeof store.claimPublication(record.operation_id, { now: 2 }), 'string');
    assert.equal(store.inFlight(record.operation_id), true);
    // The crash: the handle that owned the reservation is gone, the durable marker is not.
    store.close();
    store = openCompletionReceipts(file);
    assert.equal(store.read(record.operation_id).state, 'publishing');
    assert.equal(store.inFlight(record.operation_id), false);

    const board = boardFor(record.published_text);
    // A century later the reservation is still repaired by reading, never by a clock-driven takeover: nothing here
    // reads the clock to decide that a writer is dead. The lease is live at that instant, so nothing but the
    // reservation's ownership can decide.
    const laterLease = { ...LEASE, until: '2199-01-01T00:00:00.000Z' };
    const readTask = async () => (board.state.published ? completed(record.published_text) : claimed({ claim: { ...laterLease } }));
    const farFuture = Date.parse('2130-01-01T00:00:00.000Z');
    const repaired = await reconcile(store, record.operation_id, { board: BOARD, lease: laterLease, readTask, readEvents: board.readEvents, publish: board.publish, now: farFuture });
    assert.equal(repaired.state, 'unresolved');
    assert.equal(repaired.reason, 'interrupted-publication');
    assert.equal(repaired.posted, 0);
    assert.equal(board.state.writes, 0);

    const published = await reconcile(store, record.operation_id, { board: BOARD, lease: laterLease, readTask, readEvents: board.readEvents, publish: board.publish, now: farFuture });
    assert.equal(published.state, 'published');
    assert.equal(published.posted, 1);
    assert.equal(board.state.writes, 1);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a publication answered for another task is never claimed as published', async () => {
  const store = openCompletionReceipts(':memory:');
  try {
    const wrongTask = store.prepare({ board: BOARD, actor: ACTOR, taskId: TASK, epoch: 1, now: 1 });
    const answered = await reconcile(store, wrongTask.operation_id, {
      board: BOARD,
      lease: LEASE,
      readTask: async () => claimed(),
      readEvents: async () => [completion(wrongTask.published_text)],
      publish: async () => accepted('another-task'),
      now: 2,
    });
    assert.equal(answered.state, 'unresolved');
    assert.equal(answered.reason, 'publication-mismatch');
    assert.equal(answered.posted, 1);
    assert.equal(store.read(wrongTask.operation_id).state, 'unresolved');
    assert.match(answered.note, /another task/);

    // The write was answered for this task, but the authoritative read is another task: still not a proof.
    const second = store.prepare({ board: BOARD, actor: ACTOR, taskId: 'task-2', epoch: 1, now: 1, submission: 'pilot-submission:verified-result:2' });
    let writes = 0;
    const read = await reconcile(store, second.operation_id, {
      board: BOARD,
      lease: LEASE,
      readTask: sequence([claimed({ id: 'task-2' }), completed(second.published_text, { id: 'task-1' })]),
      readEvents: async () => [completion(second.published_text)],
      publish: async () => { writes += 1; return accepted('task-2'); },
      now: 2,
    });
    assert.equal(read.state, 'unresolved');
    assert.equal(read.reason, 'accepted-unverified');
    assert.equal(read.posted, 1);
    assert.equal(writes, 1);
    assert.equal(store.read(second.operation_id).state, 'unresolved');
  } finally {
    store.close();
  }
});

test('a completion event naming another actor stays unresolved, not published-unattributed', async () => {
  const store = openCompletionReceipts(':memory:');
  try {
    const conflicting = store.prepare({ board: BOARD, actor: ACTOR, taskId: TASK, epoch: 1, now: 1 });
    const conflict = await reconcile(store, conflicting.operation_id, {
      board: BOARD,
      lease: LEASE,
      readTask: sequence([claimed(), completed(conflicting.published_text)]),
      readEvents: async () => [completion(conflicting.published_text, 'pilot:user:grace')],
      publish: async () => accepted(),
      now: 2,
    });
    assert.equal(conflict.state, 'unresolved');
    assert.equal(conflict.reason, 'attribution-conflict');
    assert.equal(conflict.posted, 1);
    assert.equal(store.read(conflicting.operation_id).state, 'unresolved');

    const ambiguous = store.prepare({ board: BOARD, actor: ACTOR, taskId: 'task-2', epoch: 1, now: 1, submission: 'pilot-submission:verified-result:2' });
    const both = await reconcile(store, ambiguous.operation_id, {
      board: BOARD,
      lease: LEASE,
      readTask: sequence([claimed({ id: 'task-2' }), completed(ambiguous.published_text, { id: 'task-2' })]),
      readEvents: async () => [completion(ambiguous.published_text, ACTOR, 'task-2'), completion(ambiguous.published_text, 'pilot:user:grace', 'task-2')],
      publish: async () => accepted('task-2'),
      now: 2,
    });
    assert.equal(both.state, 'unresolved');
    assert.equal(both.reason, 'attribution-ambiguous');
    assert.equal(store.read(ambiguous.operation_id).state, 'unresolved');

    // No readable attribution at all is still the documented uncertainty, not an assumed publication.
    const unheard = store.prepare({ board: BOARD, actor: ACTOR, taskId: 'task-3', epoch: 1, now: 1, submission: 'pilot-submission:verified-result:3' });
    const unproven = await reconcile(store, unheard.operation_id, {
      board: BOARD,
      lease: LEASE,
      readTask: sequence([claimed({ id: 'task-3' }), completed(unheard.published_text, { id: 'task-3' })]),
      readEvents: async () => [],
      publish: async () => accepted('task-3'),
      now: 2,
    });
    assert.equal(unproven.state, 'published-unattributed');
    assert.equal(unproven.reason, 'attribution-unavailable');
    assert.equal(store.read(unheard.operation_id).state, 'published-unattributed');
  } finally {
    store.close();
  }
});

test('a settle that loses the race to a settled receipt reports the settled state instead of throwing', async () => {
  const store = openCompletionReceipts(':memory:');
  try {
    const record = store.prepare({ board: BOARD, actor: ACTOR, taskId: TASK, epoch: 1, now: 1 });
    const competitorTask = gate();
    // The competitor reads `prepared` and then waits; the receipt settles underneath it.
    const competitor = reconcile(store, record.operation_id, {
      board: BOARD,
      lease: { ...LEASE, epoch: 2 },
      readTask: () => competitorTask.promise,
      publish: () => assert.fail('the competitor must never publish'),
      now: 2,
    });
    const board = boardFor(record.published_text);
    const publisher = await reconcile(store, record.operation_id, {
      board: BOARD,
      lease: LEASE,
      readTask: board.readTask,
      readEvents: board.readEvents,
      publish: board.publish,
      now: 2,
    });
    assert.equal(publisher.state, 'published');
    competitorTask.open(claimed());
    const late = await competitor;
    assert.equal(late.state, 'published');
    assert.equal(late.reason, 'settled');
    assert.equal(late.posted, 0);
    assert.equal(store.read(record.operation_id).state, 'published');
  } finally {
    store.close();
  }
});
