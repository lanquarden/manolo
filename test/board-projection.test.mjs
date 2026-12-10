import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { BOARD_ENDPOINT_PATH, BOARD_STATUSES, openBoardProjection, readBoardConfig } from '../src/board-projection.mjs';
import { openTaskStore } from '../src/task-store.mjs';

// The Board projection, proved without a Board. Its whole contract is three facts and one request: the Task id, the status
// the ledger committed, and the timestamp that commit used. Every assertion below is about what leaves the pod, so a test
// that would still pass after a title or an owner rode along is not one of these.

const ENDPOINT = `https://board.example.com${BOARD_ENDPOINT_PATH}`;
const TOKEN = 'board-write-only-token';
// Two derived-scope-shaped strings: the module refuses anything that is not the turn store's sha256 hex, because the scope
// is interpolated into the ledger triggers.
const SCOPE = 'a'.repeat(64);
const OTHER_SCOPE = 'b'.repeat(64);
const CONFIG = Object.freeze({ url: ENDPOINT, token: TOKEN, owner: 'pepijn' });

function store() {
  return openTaskStore(new DatabaseSync(':memory:'));
}

// A Task in the ledger, created through the real store so the INSERT trigger under test is the one a create fires.
function task(ledger, { scope = SCOPE, title = 'a task', key } = {}) {
  return ledger.create({ owner: 'pepijn', agent: 'agent', scope, originTurnId: 'turn', title, input: 'the private input', key: key ?? `create-${Math.random()}` }).id;
}
const move = (ledger, id, status, at) =>
  ledger.db.prepare('UPDATE task_ledger SET status=?, updated_at=? WHERE id=?').run(status, at, id);
const outbox = ledger => ledger.db.prepare('SELECT seq, task_id, status, created_at, attempts, next_at FROM task_board_outbox ORDER BY seq').all();

// A receiver that records the request it was given and answers by the call index, so a test can stay about the payload and
// a failure can be introduced exactly once.
function receiver(answer = () => ({ ok: true, status: 204 })) {
  const calls = [];
  const fetch = async (url, init) => {
    const call = { url, init, body: init.body, headers: init.headers, at: calls.length + 1 };
    calls.push(call);
    return answer(call);
  };
  return { calls, fetch };
}

function projection(ledger, remote, options = {}) {
  return openBoardProjection({
    db: ledger.db, scope: SCOPE, config: CONFIG, fetch: remote.fetch, intervalMs: 0, ...options,
  });
}

test('the Board is off unless the deployment names one owner, one endpoint and one token', () => {
  assert.equal(readBoardConfig({}), undefined);
  assert.equal(readBoardConfig({ MANOLO_BOARD_TASK_URL: '', MANOLO_BOARD_TASK_TOKEN: '', MANOLO_BOARD_TASK_OWNER: '' }), undefined);
  const full = { MANOLO_BOARD_TASK_URL: ENDPOINT, MANOLO_BOARD_TASK_TOKEN: TOKEN, MANOLO_BOARD_TASK_OWNER: 'pepijn' };
  assert.deepEqual(readBoardConfig(full), { url: ENDPOINT, token: TOKEN, owner: 'pepijn' });

  // Half a mirror is a wiring error, not a default: a URL with no token would post nothing, a token with no owner would
  // file under a scope nobody chose.
  for (const partial of [
    { MANOLO_BOARD_TASK_URL: ENDPOINT },
    { MANOLO_BOARD_TASK_TOKEN: TOKEN },
    { MANOLO_BOARD_TASK_OWNER: 'pepijn' },
    { MANOLO_BOARD_TASK_URL: ENDPOINT, MANOLO_BOARD_TASK_TOKEN: TOKEN },
    { MANOLO_BOARD_TASK_URL: ENDPOINT, MANOLO_BOARD_TASK_OWNER: 'pepijn' },
  ]) {
    assert.throws(() => readBoardConfig(partial), /must be set together/);
  }
  // The owner is exactly one principal. A list is the shape this refuses, because a list would widen the exported scope.
  for (const owner of ['pepijn,other', 'pepijn other', '', 'a:b:c']) {
    assert.throws(() => readBoardConfig({ ...full, MANOLO_BOARD_TASK_OWNER: owner }), /MANOLO_BOARD_TASK_OWNER|set together/);
  }
  // The endpoint is the endpoint: a fixed path, no query, no credentials in the URL, and HTTPS unless it is cluster-local.
  for (const [url, why] of [
    [`https://board.example.com/other${BOARD_ENDPOINT_PATH}`, /must end at/],
    [`https://board.example.com${BOARD_ENDPOINT_PATH}/extra`, /must end at/],
    [`https://board.example.com${BOARD_ENDPOINT_PATH}?owner=x`, /query or fragment/],
    [`https://user:pass@board.example.com${BOARD_ENDPOINT_PATH}`, /credentials/],
    [`http://board.example.com${BOARD_ENDPOINT_PATH}`, /HTTPS/],
    ['not a url', /absolute/],
    [`ftp://board.example.com${BOARD_ENDPOINT_PATH}`, /http/],
  ]) {
    assert.throws(() => readBoardConfig({ ...full, MANOLO_BOARD_TASK_URL: url }), why);
  }
  // A token with a space or a control character is not a bearer value.
  for (const token of ['has space', 'line\nbreak', '']) {
    assert.throws(() => readBoardConfig({ ...full, MANOLO_BOARD_TASK_TOKEN: token }), /MANOLO_BOARD_TASK_TOKEN|set together/);
  }
  // In-cluster plain HTTP is allowed, and the endpoint stays the deployment's choice of host and port.
  for (const url of [
    `http://board.default.svc${BOARD_ENDPOINT_PATH}`,
    `http://board.default.svc.cluster.local:8080${BOARD_ENDPOINT_PATH}`,
    `http://127.0.0.1:9000${BOARD_ENDPOINT_PATH}`,
    `http://10.42.0.7${BOARD_ENDPOINT_PATH}`,
    `http://192.168.1.9${BOARD_ENDPOINT_PATH}`,
    `http://localhost${BOARD_ENDPOINT_PATH}`,
  ]) {
    assert.equal(readBoardConfig({ ...full, MANOLO_BOARD_TASK_URL: url }).url, url);
  }
});

test('one transition is one request carrying exactly the Task id, the committed status and its timestamp', async () => {
  const ledger = store();
  const remote = receiver();
  const board = projection(ledger, remote);
  // The create is a transition too (the INSERT trigger), and it is reported with the row's own creation time.
  const id = task(ledger, { key: 'create-one' });
  await board.pass();
  assert.equal(remote.calls.length, 1);
  assert.deepEqual(JSON.parse(remote.calls[0].body), {
    taskId: id, status: 'queued', updatedAt: ledger.db.prepare('SELECT created_at FROM task_ledger WHERE id=?').get(id).created_at,
  });
  move(ledger, id, 'running', '2023-11-14T22:13:20.123Z');
  await board.pass();

  assert.equal(remote.calls.length, 2);
  const call = remote.calls[1];
  assert.equal(call.url, ENDPOINT, 'the configured endpoint is the fixed one, with no path or query added');
  assert.equal(call.init.method, 'POST');
  assert.equal(call.init.redirect, 'manual', 'a redirect is never followed with the bearer token');
  assert.deepEqual(call.headers, { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' });
  // The whole body, byte for byte: three keys, in the contract's order, with the ledger's own timestamp canonicalised.
  assert.equal(call.body, '{"taskId":"' + id + '","status":"running","updatedAt":"2023-11-14T22:13:20.123Z"}');
  const payload = JSON.parse(call.body);
  assert.deepEqual(Object.keys(payload), ['taskId', 'status', 'updatedAt']);
  // Nothing else about the Task is reachable through this payload: no title, input, owner, scope, blueprint or progress.
  for (const secret of ['a task', 'the private input', 'pepijn', SCOPE, 'turn']) assert.ok(!call.body.includes(secret), `body leaked ${secret}`);
  assert.ok(!call.body.includes(TOKEN));
  // The outbox row is spent, so the same transition is never offered twice.
  assert.deepEqual(outbox(ledger), []);
  assert.deepEqual((await board.pass()).sent, 0);
  assert.equal(remote.calls.length, 2);
});

test('only the configured owner scope is recorded at all; another scope never reaches the outbox or the wire', async () => {
  const ledger = store();
  const remote = receiver();
  const board = projection(ledger, remote);
  const mine = task(ledger, { key: 'mine' });
  const theirs = task(ledger, { scope: OTHER_SCOPE, key: 'theirs' });
  move(ledger, theirs, 'done', '2023-11-14T22:13:25.000Z');
  move(ledger, mine, 'waiting', '2023-11-14T22:13:30.000Z');
  // The trigger named one scope, so the other owner's two transitions were never recorded at all.
  assert.deepEqual(outbox(ledger).map(row => [row.task_id, row.status]), [[mine, 'queued'], [mine, 'waiting']]);
  await board.pass();

  assert.deepEqual(remote.calls.map(call => JSON.parse(call.body)), [
    { taskId: mine, status: 'queued', updatedAt: ledger.db.prepare('SELECT created_at FROM task_ledger WHERE id=?').get(mine).created_at },
    { taskId: mine, status: 'waiting', updatedAt: '2023-11-14T22:13:30.000Z' },
  ]);
  for (const call of remote.calls) assert.ok(!call.body.includes(theirs), 'another owner\'s Task never reaches the wire');
});

test('a first enable makes one bounded snapshot of the newest Tasks of that owner, and only once', async () => {
  const ledger = store();
  const older = task(ledger, { key: 'older' });
  const newest = task(ledger, { key: 'newest' });
  task(ledger, { scope: OTHER_SCOPE, key: 'elsewhere' });
  move(ledger, older, 'queued', '2023-11-14T22:13:10.000Z');
  move(ledger, newest, 'queued', '2023-11-14T22:13:20.000Z');
  // The rows that exist before the projection opens have no trigger history; the snapshot is what stops the Board being
  // blank until the next Task moves.
  const remote = receiver();
  const board = projection(ledger, remote, { seedLimit: 1 });
  const seeded = outbox(ledger);
  assert.deepEqual(seeded.map(row => row.task_id), [newest], 'the newest Task is the snapshot, oldest-of-the-limit first');
  assert.deepEqual(seeded.map(row => row.status), ['queued']);
  await board.pass();
  assert.deepEqual(JSON.parse(remote.calls[0].body), { taskId: newest, status: 'queued', updatedAt: seeded[0].created_at });

  // A restart keeps the marker: history is not replayed, and the undelivered rows a previous process left are still there.
  move(ledger, older, 'failed', '2023-11-14T22:14:00.000Z');
  const reopened = projection(ledger, receiver(), { seedLimit: 1 });
  assert.deepEqual(outbox(ledger).map(row => [row.task_id, row.status]), [[older, 'failed']]);
  await reopened.pass();
});

test('an unreachable Board keeps the transition, retries it behind a backoff, and never loses its order', async () => {
  const ledger = store();
  let now = Date.UTC(2023, 10, 14, 22, 13, 20);
  const attempts = [];
  const remote = receiver(call => {
    attempts.push(call);
    if (attempts.length === 1) throw new Error('connection refused');
    return { ok: call.at === 2 ? false : true, status: call.at === 2 ? 401 : 204 };
  });
  const id = task(ledger, { key: 'outage' });
  move(ledger, id, 'running', '2023-11-14T22:13:20.000Z');
  // Opened after the move, so the snapshot is exactly one row and the backoff assertions are about one delivery.
  const board = projection(ledger, remote, { now: () => now });

  // First pass: the network fails, the row stays and is scheduled behind a one-second backoff.
  const first = await board.pass();
  assert.deepEqual(first, { sent: 0, failed: 1, dropped: 0 });
  const [pending] = outbox(ledger);
  assert.deepEqual([pending.task_id, pending.status, pending.attempts], [id, 'running', 1]);
  assert.ok(pending.next_at > now);
  // A pass before the backoff is due does nothing at all: an unhealthy Board is not hammered.
  now += 500;
  assert.equal((await board.pass()).sent, 0);
  assert.equal(remote.calls.length, 1);
  // A non-2xx is a failure for the same reason: the ledger's transition is not silently assumed delivered.
  now += 1_000;
  await board.pass();
  assert.equal(remote.calls.length, 2);
  assert.equal(outbox(ledger).length, 1);
  // Once the receiver accepts it the row is spent, and the retries had kept the exact same event.
  now += 10_000;
  assert.equal((await board.pass()).sent, 1);
  assert.deepEqual(outbox(ledger), []);
  const [firstCall, secondCall, thirdCall] = remote.calls;
  assert.deepEqual([firstCall.body, secondCall.body, thirdCall.body], [firstCall.body, firstCall.body, firstCall.body]);
});

test('a pass is one bounded, non-overlapping batch in ledger order', async () => {
  const ledger = store();
  const remote = receiver();
  const board = projection(ledger, remote);
  const id = task(ledger, { key: 'order' });
  ledger.claim(Date.UTC(2023, 10, 14, 22, 13, 20));
  move(ledger, id, 'done', '2023-11-14T22:13:30.000Z');

  const first = board.pass();
  const second = board.pass();
  await Promise.all([first, second]);
  assert.deepEqual(remote.calls.map(call => JSON.parse(call.body).status), ['queued', 'running', 'done']);
  // One in flight at a time: the second caller joined the first pass instead of starting a second batch.
  assert.equal(remote.calls.length, 3);
});

test('a pass never waits on the ledger write path: a Board that does not answer cannot hold a claim', async () => {
  const ledger = store();
  let release;
  const answered = new Promise(resolve => { release = resolve; });
  const remote = receiver(() => answered);
  const board = projection(ledger, remote);
  const id = task(ledger, { key: 'not-blocking' });

  const pass = board.pass();
  // The request is in flight and unanswerable, and the ledger still commits a claim synchronously: no scheduler step awaits
  // this loop, so a slow or dead Board is a delayed projection and nothing else.
  const claimed = ledger.claim(Date.UTC(2023, 10, 14, 22, 13, 20));
  assert.equal(claimed?.id, id);
  assert.equal(ledger.db.prepare('SELECT status FROM task_ledger WHERE id=?').get(id).status, 'running');
  assert.equal(remote.calls.length, 1);
  // The second transition is queued behind the first, never sent out of order.
  assert.deepEqual(outbox(ledger).map(row => row.status), ['queued', 'running']);
  release({ ok: true, status: 204 });
  await pass;
  assert.equal((await board.pass()).sent, 1);
  assert.deepEqual(remote.calls.map(call => JSON.parse(call.body).status), ['queued', 'running']);
});

test('a row the contract cannot express is dropped instead of retried forever', async () => {
  const ledger = store();
  const remote = receiver();
  const board = projection(ledger, remote);
  const insert = ledger.db.prepare('INSERT INTO task_board_outbox(task_id, status, created_at) VALUES(?,?,?)');
  insert.run('not an id', 'queued', '2023-11-14T22:13:20.000Z');
  insert.run('a'.repeat(32), 'archived', '2023-11-14T22:13:20.000Z');
  insert.run('b'.repeat(32), 'done', 'yesterday');
  assert.deepEqual(await board.pass(), { sent: 0, failed: 0, dropped: 3 });
  assert.equal(remote.calls.length, 0);
  assert.deepEqual(outbox(ledger), []);
});

test('the timestamp is the ledger row\'s own, canonicalised, never the time of the read', async () => {
  const ledger = store();
  const remote = receiver();
  const id = task(ledger, { key: 'canonical' });
  move(ledger, id, 'waiting', '2023-11-14T22:13:20Z');
  const board = projection(ledger, remote, { now: () => Date.UTC(2024, 0, 1) });
  await board.pass();
  assert.equal(JSON.parse(remote.calls[0].body).updatedAt, '2023-11-14T22:13:20.000Z');
});

test('a scope that is not the derived key is refused before any trigger is written', () => {
  const ledger = store();
  const remote = receiver();
  // The scope is interpolated into the ledger triggers, so anything that is not the turn store's sha256 hex is refused
  // here rather than becoming SQL.
  for (const scope of ['scope', 'a'.repeat(63), 'A'.repeat(64), `a${'b'.repeat(63)}'`, '']) {
    assert.throws(() => openBoardProjection({ db: ledger.db, scope, config: CONFIG, fetch: remote.fetch }), TypeError);
  }
  assert.throws(() => openBoardProjection({ db: ledger.db, scope: SCOPE, config: {}, fetch: remote.fetch }), TypeError);
  assert.throws(() => openBoardProjection({ db: ledger.db, scope: SCOPE, config: CONFIG, fetch: 'not-a-function' }), TypeError);
  // A refused open writes nothing: no outbox, no trigger, no state.
  assert.equal(ledger.db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name LIKE 'task_board%'").get().n, 0);
});

test('a loop stops cleanly and a second start is not a second loop', async () => {
  const ledger = store();
  const remote = receiver();
  const board = projection(ledger, remote); // intervalMs 0: start fires one pass and no tick
  const id = task(ledger, { key: 'after-stop' });
  board.start();
  board.start();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(remote.calls.length, 1, 'one start, one pass: the second start joined the loop rather than adding one');
  board.stop();
  move(ledger, id, 'done', '2023-11-14T22:13:30.000Z');
  assert.deepEqual(await board.pass(), { sent: 0, failed: 0, dropped: 0 });
  assert.equal(remote.calls.length, 1, 'nothing runs after stop');
});

test('every status the ledger can hold is one the receiver accepts', () => {
  // The closed sets are the same list, so no projection can invent a status or silently map one away.
  const ledger = store();
  for (const status of BOARD_STATUSES) {
    assert.equal(ledger.db.prepare("SELECT sql FROM sqlite_master WHERE name='task_ledger'").get().sql.includes(`'${status}'`), true);
  }
});
