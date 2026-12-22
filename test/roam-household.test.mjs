import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomUUID, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startHousehold } from '../pilots/roam/household.mjs';

function tokens() {
  return { alice: randomBytes(24).toString('hex'), bob: randomBytes(24).toString('hex') };
}

async function tempFile(t) {
  const dir = await mkdtemp(join(tmpdir(), 'roam-household-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, 'household.sqlite');
}

async function call(url, token, { method = 'GET', body } = {}) {
  const headers = {};
  if (token !== undefined) headers.authorization = `Bearer ${token}`;
  let payload;
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = typeof body === 'string' ? body : JSON.stringify(body);
  }
  const res = await fetch(`${url}/list`, { method, headers, body: payload });
  let data = null;
  try {
    data = await res.json();
  } catch {}
  return { status: res.status, data };
}

function add(id, revision, text) {
  return { op: 'add', id, revision, text };
}

function check(id, revision, item) {
  return { op: 'check', id, revision, item };
}

test('authenticates reads and writes and rejects malformed payloads', async (t) => {
  const file = await tempFile(t);
  const members = tokens();
  const house = await startHousehold({ file, members });
  t.after(() => house.close());

  assert.equal((await call(house.url, undefined)).status, 401);
  assert.equal((await call(house.url, 'not-a-token')).status, 401);

  const initial = await call(house.url, members.alice);
  assert.equal(initial.status, 200);
  assert.deepEqual(initial.data, { revision: 0, items: [] });

  const validAdd = add(randomUUID(), 0, 'milk');
  assert.equal((await call(house.url, undefined, { method: 'POST', body: validAdd })).status, 401);
  assert.equal((await call(house.url, 'wrong', { method: 'POST', body: validAdd })).status, 401);

  const badBodies = [
    'not json',
    'null',
    '[]',
    '{}',
    { ...validAdd, op: 'remove' },
    { ...validAdd, op: ['add'] },
    { ...validAdd, text: '   ' },
    { op: 'add', id: validAdd.id, revision: 0 },
    { ...validAdd, extra: true },
    { ...validAdd, member: 'bob' },
    { ...validAdd, id: 'not-a-uuid' },
    { ...validAdd, revision: -1 },
    { ...validAdd, revision: 1.5 },
    { ...validAdd, revision: '0' },
    { ...validAdd, text: '' },
    { ...validAdd, text: 'x'.repeat(5000) },
    { op: 'check', id: randomUUID(), revision: 0 },
    { op: 'check', id: randomUUID(), revision: 0, item: 'nope' },
    { ...validAdd, text: 'x'.repeat(20000) },
    { op: 'check', id: randomUUID(), revision: 0, item: randomUUID(), extra: 1 },
  ];
  for (const body of badBodies) {
    const res = await call(house.url, members.alice, { method: 'POST', body });
    assert.equal(res.status, 400, `expected 400 for ${typeof body === 'string' ? body.slice(0, 40) : JSON.stringify(body).slice(0, 80)}`);
  }

  const after = await call(house.url, members.bob);
  assert.deepEqual(after.data, { revision: 0, items: [] });
});

test('serializes two concurrent writers at the same revision', async (t) => {
  const file = await tempFile(t);
  const members = tokens();
  const house = await startHousehold({ file, members });
  t.after(() => house.close());

  const [first, second] = await Promise.all([
    call(house.url, members.alice, { method: 'POST', body: add(randomUUID(), 0, 'from alice') }),
    call(house.url, members.bob, { method: 'POST', body: add(randomUUID(), 0, 'from bob') }),
  ]);
  assert.deepEqual([first.status, second.status].sort(), [200, 409]);

  const winner = first.status === 200 ? first.data : second.data;
  const loser = first.status === 200 ? 'bob' : 'alice';
  assert.equal(winner.revision, 1);
  assert.equal(winner.items.length, 1);

  const snapshot = await call(house.url, members.alice);
  assert.equal(snapshot.status, 200);
  assert.equal(snapshot.data.revision, 1);
  assert.equal(snapshot.data.items.length, 1);

  const stale = await call(house.url, members.bob, {
    method: 'POST',
    body: add(randomUUID(), 0, 'stale retry'),
  });
  assert.equal(stale.status, 409);
  assert.equal((await call(house.url, members.alice)).data.revision, 1);
  const retried = await call(house.url, members[loser], {
    method: 'POST', body: add(randomUUID(), snapshot.data.revision, `from ${loser}`),
  });
  assert.equal(retried.status, 200);
  assert.deepEqual(retried.data.items.map(item => item.text).sort(), ['from alice', 'from bob']);
});

test('replays duplicate delivery after restart without a second mutation', async (t) => {
  const file = await tempFile(t);
  const members = tokens();
  let house = await startHousehold({ file, members });

  const itemId = randomUUID();
  const addRequest = add(itemId, 0, 'milk');
  const checkRequest = check(randomUUID(), 1, itemId);

  try {
    const added = await call(house.url, members.alice, { method: 'POST', body: addRequest });
    assert.equal(added.status, 200);
    assert.equal(added.data.revision, 1);
    assert.deepEqual(added.data.items, [{ id: itemId, text: 'milk', done: false }]);

    const checked = await call(house.url, members.alice, { method: 'POST', body: checkRequest });
    assert.equal(checked.status, 200);
    assert.equal(checked.data.revision, 2);
    assert.deepEqual(checked.data.items, [{ id: itemId, text: 'milk', done: true }]);
  } finally {
    await house.close();
  }

  house = await startHousehold({ file, members });
  t.after(() => house.close());

  const restored = await call(house.url, members.bob);
  assert.equal(restored.status, 200);
  assert.deepEqual(restored.data, {
    revision: 2,
    items: [{ id: itemId, text: 'milk', done: true }],
  });

  const replayedAdd = await call(house.url, members.alice, { method: 'POST', body: addRequest });
  assert.equal(replayedAdd.status, 200);
  assert.equal(replayedAdd.data.revision, 2);
  assert.equal(replayedAdd.data.items.length, 1);

  const replayedCheck = await call(house.url, members.alice, { method: 'POST', body: checkRequest });
  assert.equal(replayedCheck.status, 200);
  assert.equal(replayedCheck.data.revision, 2);
  assert.equal(replayedCheck.data.items.length, 1);

  const mismatchedText = await call(house.url, members.alice, {
    method: 'POST',
    body: { ...addRequest, text: 'bread' },
  });
  assert.equal(mismatchedText.status, 409);

  const mismatchedRevision = await call(house.url, members.alice, {
    method: 'POST',
    body: { ...addRequest, revision: 1 },
  });
  assert.equal(mismatchedRevision.status, 409);

  const mismatchedOp = await call(house.url, members.alice, {
    method: 'POST',
    body: check(addRequest.id, 0, itemId),
  });
  assert.equal(mismatchedOp.status, 409);

  const mismatchedCheck = await call(house.url, members.alice, {
    method: 'POST',
    body: { ...checkRequest, item: randomUUID() },
  });
  assert.equal(mismatchedCheck.status, 409);

  const nextAdd = await call(house.url, members.bob, {
    method: 'POST',
    body: add(randomUUID(), 2, 'bread'),
  });
  assert.equal(nextAdd.status, 200);
  assert.equal(nextAdd.data.revision, 3);
  assert.equal(nextAdd.data.items.length, 2);
});

test('revocation is persisted and rejects a delivery queued before the body finishes', async (t) => {
  const file = await tempFile(t);
  const members = tokens();
  let house = await startHousehold({ file, members });

  t.after(() => house.close());
  assert.throws(() => house.revoke('nobody'), /unknown member/);

  const queuedPayload = add(randomUUID(), 0, 'queued before revoke');
  const queuedBody = JSON.stringify(queuedPayload);
  const queued = await new Promise((resolve, reject) => {
    const url = new URL(`${house.url}/list`);
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname,
        method: 'POST',
        headers: {
          authorization: `Bearer ${members.alice}`,
          expect: '100-continue',
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(queuedBody),
        },
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => resolve({ status: res.statusCode, data }));
      },
    );
    req.on('error', reject);
    // Revoke between the service accepting this member and committing the mutation.
    req.once('continue', () => {
      house.revoke('alice');
      req.end(queuedBody);
    });
    req.flushHeaders();
  });
  assert.equal(queued.status, 403);

  assert.equal((await call(house.url, members.alice)).status, 403);
  const aliceWrite = await call(house.url, members.alice, {
    method: 'POST',
    body: add(randomUUID(), 0, 'after revoke'),
  });
  assert.equal(aliceWrite.status, 403);

  const bobBefore = await call(house.url, members.bob);
  assert.equal(bobBefore.status, 200);
  assert.deepEqual(bobBefore.data, { revision: 0, items: [] });

  const bobAdd = await call(house.url, members.bob, {
    method: 'POST',
    body: add(randomUUID(), 0, 'bob item'),
  });
  assert.equal(bobAdd.status, 200);
  assert.equal(bobAdd.data.revision, 1);
  assert.equal(bobAdd.data.items[0].text, 'bob item');

  await house.close();

  house = await startHousehold({ file, members });
  assert.equal((await call(house.url, members.alice)).status, 403);
  const bobAfter = await call(house.url, members.bob);
  assert.equal(bobAfter.status, 200);
  assert.equal(bobAfter.data.revision, 1);
  assert.equal(bobAfter.data.items.length, 1);
  assert.equal(bobAfter.data.items[0].text, 'bob item');
});
