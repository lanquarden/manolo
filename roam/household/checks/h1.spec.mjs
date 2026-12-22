import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomUUID, randomBytes } from 'node:crypto';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startHousehold } from '../service.mjs';
import { createFakeBooking } from '../fake-booking.mjs';
import { discloseAvailability } from '../disclosure.mjs';

const BASE = Date.parse('2030-01-01T00:00:00Z');
const D1 = '2030-01-05';
const D2 = '2030-01-12';
const D3 = '2030-01-19';

function tokens() {
  return { alice: randomBytes(24).toString('hex'), bob: randomBytes(24).toString('hex') };
}

async function tempPaths(t) {
  const dir = await mkdtemp(join(tmpdir(), 'roam-household-h1-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'household.sqlite');
  const bookingFile = join(dir, 'booking.sqlite');
  return { dir, file, bookingFile };
}

async function call(url, token, path, { method = 'GET', body } = {}) {
  const headers = {};
  if (token !== undefined) headers.authorization = `Bearer ${token}`;
  let payload;
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = typeof body === 'string' ? body : JSON.stringify(body);
  }
  const res = await fetch(`${url}${path}`, { method, headers, body: payload });
  let data = null;
  try {
    data = await res.json();
  } catch {}
  return { status: res.status, data };
}

function createRequest(id, { candidates = [D1, D2], expiresAt = BASE + 60_000, contributionExpiresAt = BASE + 30_000 } = {}) {
  return {
    op: 'create',
    id,
    type: 'common-weekends',
    recipients: ['alice', 'bob'],
    candidates,
    expiresAt,
    contributionExpiresAt,
  };
}

function respond(request, dates) {
  return { op: 'respond', id: randomUUID(), request, dates };
}

function decline(request) {
  return { op: 'respond', id: randomUUID(), request, decline: true };
}

function prefer(request, date) {
  return { op: 'prefer', id: randomUUID(), request, date };
}

function book(request, date) {
  return { op: 'book', id: randomUUID(), request, date };
}

async function setup(t, { now = () => BASE, booking } = {}) {
  const paths = await tempPaths(t);
  const members = tokens();
  const house = await startHousehold({
    file: paths.file,
    bookingFile: paths.bookingFile,
    members,
    owner: 'alice',
    now,
    booking,
  });
  t.after(() => house.close());
  return { ...paths, members, house };
}

test('keeps the pilot list contract: auth, serialized revisions, deliveries and persistence', async (t) => {
  const { file, members, house } = await setup(t);
  assert.equal((await call(house.url, undefined, '/list')).status, 401);
  assert.equal((await call(house.url, 'wrong', '/list')).status, 401);
  assert.deepEqual((await call(house.url, members.alice, '/list')).data, { revision: 0, items: [] });

  const itemId = randomUUID();
  const addBody = { op: 'add', id: itemId, revision: 0, text: 'milk' };
  const [a, b] = await Promise.all([
    call(house.url, members.alice, '/list', { method: 'POST', body: addBody }),
    call(house.url, members.bob, '/list', { method: 'POST', body: { op: 'add', id: randomUUID(), revision: 0, text: 'bread' } }),
  ]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  const winner = a.status === 200 ? a.data : b.data;
  assert.equal(winner.revision, 1);
  const loser = a.status === 200 ? 'bob' : 'alice';
  assert.equal((await call(house.url, members[loser], '/list', { method: 'POST', body: addBody })).status, 409);
  const replay = await call(house.url, members[loser], '/list', { method: 'POST', body: addBody });
  assert.equal(replay.status, 409);

  const checkId = randomUUID();
  const checkBody = { op: 'check', id: checkId, revision: 1, item: winner.items[0].id };
  assert.equal((await call(house.url, members.alice, '/list', { method: 'POST', body: checkBody })).status, 200);
  assert.equal((await call(house.url, members.alice, '/list', { method: 'POST', body: checkBody })).data.revision, 2);
  await house.close();

  const reopened = await startHousehold({ file, members, owner: 'alice' });
  t.after(() => reopened.close());
  const restored = await call(reopened.url, members.bob, '/list');
  assert.equal(restored.status, 200);
  assert.equal(restored.data.revision, 2);
  assert.equal(restored.data.items.length, 1);
  assert.equal(restored.data.items[0].done, true);
  assert.equal((await call(reopened.url, members.alice, '/list', { method: 'POST', body: checkBody })).data.revision, 2);
});

test('publishes only the common shortlist and never private event markers', async (t) => {
  const markerA = `ALICE-PRIVATE-${randomUUID()}`;
  const markerB = `BOB-PRIVATE-${randomUUID()}`;
  const aliceCalendar = {
    events: [
      { date: D2, busy: true, title: markerA, marker: markerA },
      { date: D3, busy: true, title: markerA, marker: markerA },
    ],
  };
  const bobCalendar = {
    events: [
      { date: D1, busy: false, title: markerB, marker: markerB },
      { date: D2, busy: true, title: markerB, marker: markerB },
    ],
  };
  const aliceDisclosure = discloseAvailability({
    requestId: 'r',
    operationId: 'o',
    candidates: [D1, D2],
    calendar: { events: [{ date: D2, busy: true, title: markerA, marker: markerA }] },
    policy: { maxDates: 1 },
  });
  assert.deepEqual(aliceDisclosure.dates, [D1]);
  assert.ok(!JSON.stringify(aliceDisclosure).includes(markerA));

  const { file, members, house } = await setup(t);
  const requestId = randomUUID();
  const created = await call(house.url, members.alice, '/schedule/requests', {
    method: 'POST',
    body: createRequest(requestId, { candidates: [D1, D2, D3], expiresAt: BASE + 60_000, contributionExpiresAt: BASE + 30_000 }),
  });
  assert.equal(created.status, 200);
  assert.equal(created.data.requests[0].status, 'pending');

  const aliceBody = discloseAvailability({
    requestId,
    operationId: randomUUID(),
    candidates: [D1, D2, D3],
    calendar: aliceCalendar,
    policy: { maxDates: 8 },
  });
  const bobBody = discloseAvailability({
    requestId,
    operationId: randomUUID(),
    candidates: [D1, D2, D3],
    calendar: bobCalendar,
    policy: { maxDates: 8 },
  });
  assert.ok(!JSON.stringify(aliceBody).includes(markerA));
  assert.ok(!JSON.stringify(bobBody).includes(markerB));

  assert.equal((await call(house.url, members.alice, `/schedule/requests/${requestId}/respond`, { method: 'POST', body: aliceBody })).status, 200);
  const beforeBob = await call(house.url, members.bob, '/schedule/requests');
  assert.equal(beforeBob.status, 200);
  const pendingView = beforeBob.data.requests[0];
  assert.equal(pendingView.status, 'pending');
  assert.deepEqual(pendingView.pending, ['bob']);
  assert.deepEqual(pendingView.shortlist, []);
  assert.equal(pendingView.canBook, false);
  assert.equal((await call(house.url, members.alice, `/schedule/requests/${requestId}/book`, { method: 'POST', body: book(requestId, D1) })).status, 409);

  assert.equal((await call(house.url, members.bob, `/schedule/requests/${requestId}/respond`, { method: 'POST', body: bobBody })).status, 200);
  const aliceView = (await call(house.url, members.alice, '/schedule/requests')).data.requests[0];
  const bobView = (await call(house.url, members.bob, '/schedule/requests')).data.requests[0];
  assert.equal(aliceView.status, 'shortlist');
  assert.equal(bobView.status, 'shortlist');
  assert.deepEqual(aliceView.shortlist, [D1]);
  assert.deepEqual(bobView.shortlist, [D1]);
  assert.equal(aliceView.canBook, true);
  assert.equal(bobView.canBook, false);

  await house.close();
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const responseCount = db.prepare('SELECT COUNT(*) AS n FROM schedule_responses').get().n;
    assert.equal(Number(responseCount), 0);
    const stored = db.prepare('SELECT shortlist FROM schedule_requests WHERE id = ?').get(requestId);
    assert.deepEqual(JSON.parse(stored.shortlist), [D1]);
  } finally {
    db.close();
  }
  const bytes = await readFile(file);
  const fileText = bytes.toString('utf8');
  for (const marker of [markerA, markerB]) {
    assert.ok(!fileText.includes(marker), 'private marker leaked into shared storage');
  }
  for (const view of [aliceView, bobView]) {
    assert.ok(!JSON.stringify(view).includes(markerA));
    assert.ok(!JSON.stringify(view).includes(markerB));
  }
});

test('shows pending for an offline participant and records a decline without a shortlist', async (t) => {
  const { members, house } = await setup(t);
  const requestId = randomUUID();
  await call(house.url, members.alice, '/schedule/requests', { method: 'POST', body: createRequest(requestId) });
  assert.equal((await call(house.url, members.alice, `/schedule/requests/${requestId}/respond`, { method: 'POST', body: respond(requestId, [D1, D2]) })).status, 200);
  const offline = (await call(house.url, members.alice, '/schedule/requests')).data.requests[0];
  assert.equal(offline.status, 'pending');
  assert.deepEqual(offline.pending, ['bob']);
  assert.deepEqual(offline.shortlist, []);
  assert.equal((await call(house.url, members.alice, `/schedule/requests/${requestId}/book`, { method: 'POST', body: book(requestId, D1) })).status, 409);

  assert.equal((await call(house.url, members.bob, `/schedule/requests/${requestId}/respond`, { method: 'POST', body: decline(requestId) })).status, 200);
  const declined = (await call(house.url, members.alice, '/schedule/requests')).data.requests[0];
  assert.equal(declined.status, 'declined');
  assert.deepEqual(declined.declinedBy, ['bob']);
  assert.deepEqual(declined.shortlist, []);
  assert.equal((await call(house.url, members.alice, `/schedule/requests/${requestId}/book`, { method: 'POST', body: book(requestId, D1) })).status, 409);
  assert.equal(house.booking.effects().length, 0);
});

test('expires contributions and decisions; replayed preference cannot book', async (t) => {
  let clock = BASE;
  const { members, house } = await setup(t, { now: () => clock });
  const requestId = randomUUID();
  await call(house.url, members.alice, '/schedule/requests', {
    method: 'POST',
    body: createRequest(requestId, { expiresAt: BASE + 10_000, contributionExpiresAt: BASE + 5_000 }),
  });
  await call(house.url, members.alice, `/schedule/requests/${requestId}/respond`, { method: 'POST', body: respond(requestId, [D1, D2]) });
  await call(house.url, members.bob, `/schedule/requests/${requestId}/respond`, { method: 'POST', body: respond(requestId, [D1, D2]) });
  const shortlist = (await call(house.url, members.alice, '/schedule/requests')).data.requests[0];
  assert.deepEqual(shortlist.shortlist, [D1, D2]);
  assert.equal(shortlist.canBook, true);

  const pref = prefer(requestId, D1);
  assert.equal((await call(house.url, members.alice, `/schedule/requests/${requestId}/prefer`, { method: 'POST', body: pref })).status, 200);
  assert.equal((await call(house.url, members.alice, `/schedule/requests/${requestId}/prefer`, { method: 'POST', body: pref })).status, 200);
  assert.equal((await call(house.url, members.alice, `/schedule/requests/${requestId}/prefer`, { method: 'POST', body: { ...pref, date: D2 } })).status, 409);
  assert.equal(house.booking.effects().length, 0);

  const request2 = randomUUID();
  await call(house.url, members.alice, '/schedule/requests', {
    method: 'POST',
    body: createRequest(request2, { expiresAt: BASE + 20_000, contributionExpiresAt: BASE + 5_000 }),
  });
  await call(house.url, members.alice, `/schedule/requests/${request2}/respond`, { method: 'POST', body: respond(request2, [D1]) });
  clock = BASE + 5_001;
  assert.equal((await call(house.url, members.bob, `/schedule/requests/${request2}/respond`, { method: 'POST', body: respond(request2, [D1]) })).status, 410);
  // Completed shortlist still has an open request, but expired contributions cannot book.
  const expiredContribution = (await call(house.url, members.alice, '/schedule/requests')).data.requests.find(
    (r) => r.id === requestId,
  );
  assert.equal(expiredContribution.status, 'shortlist');
  assert.equal(expiredContribution.canBook, false);
  assert.equal((await call(house.url, members.alice, `/schedule/requests/${requestId}/book`, { method: 'POST', body: book(requestId, D1) })).status, 410);
  assert.equal(house.booking.effects().length, 0);

  clock = BASE + 10_001;
  assert.equal((await call(house.url, members.alice, `/schedule/requests/${requestId}/book`, { method: 'POST', body: book(requestId, D1) })).status, 410);
  const expired = (await call(house.url, members.alice, '/schedule/requests')).data.requests.find((r) => r.id === requestId);
  assert.equal(expired.status, 'expired');
  assert.deepEqual(expired.shortlist, []);
  assert.equal((await call(house.url, members.alice, `/schedule/requests/${requestId}/prefer`, { method: 'POST', body: prefer(requestId, D1) })).status, 410);
  assert.equal(house.booking.effects().length, 0);
});

test('invalidates the round on membership change and rejects a removed member queued answer', async (t) => {
  const { file, members, house } = await setup(t);
  const requestId = randomUUID();
  await call(house.url, members.alice, '/schedule/requests', { method: 'POST', body: createRequest(requestId) });
  await call(house.url, members.alice, `/schedule/requests/${requestId}/respond`, { method: 'POST', body: respond(requestId, [D1, D2]) });

  const queuedBody = JSON.stringify(respond(requestId, [D1, D2]));
  const queued = await new Promise((resolve, reject) => {
    const url = new URL(`${house.url}/schedule/requests/${requestId}/respond`);
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname,
        method: 'POST',
        headers: {
          authorization: `Bearer ${members.bob}`,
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
    req.once('continue', () => {
      house.revoke('bob');
      req.end(queuedBody);
    });
    req.flushHeaders();
  });
  assert.equal(queued.status, 403);
  assert.equal((await call(house.url, members.bob, '/schedule/requests')).status, 403);
  const invalidated = (await call(house.url, members.alice, '/schedule/requests')).data.requests[0];
  assert.equal(invalidated.status, 'invalidated');
  assert.deepEqual(invalidated.shortlist, []);
  assert.equal((await call(house.url, members.alice, `/schedule/requests/${requestId}/book`, { method: 'POST', body: book(requestId, D1) })).status, 409);
  assert.equal(house.booking.effects().length, 0);
  await house.close();

  const reopened = await startHousehold({ file, members, owner: 'alice' });
  t.after(() => reopened.close());
  assert.equal((await call(reopened.url, members.bob, '/schedule/requests')).status, 403);
  const after = (await call(reopened.url, members.alice, '/schedule/requests')).data.requests[0];
  assert.equal(after.status, 'invalidated');
  assert.deepEqual(after.shortlist, []);
});

test('separates owner-approved booking from preference and reconciles one lost reply', async (t) => {
  const paths = await tempPaths(t);
  const members = tokens();
  // An explicit destination handle lets the test inspect the one effect and lose a reply.
  const booking = createFakeBooking({ file: paths.bookingFile, now: () => BASE });
  t.after(() => booking.close());
  const house = await startHousehold({
    file: paths.file,
    members,
    owner: 'alice',
    now: () => BASE,
    booking,
  });
  t.after(() => house.close());

  const requestId = randomUUID();
  await call(house.url, members.alice, '/schedule/requests', { method: 'POST', body: createRequest(requestId) });
  await call(house.url, members.alice, `/schedule/requests/${requestId}/respond`, { method: 'POST', body: respond(requestId, [D1, D2]) });
  await call(house.url, members.bob, `/schedule/requests/${requestId}/respond`, { method: 'POST', body: respond(requestId, [D1, D2]) });
  const pref = prefer(requestId, D1);
  assert.equal((await call(house.url, members.alice, `/schedule/requests/${requestId}/prefer`, { method: 'POST', body: pref })).status, 200);
  assert.equal((await call(house.url, members.alice, `/schedule/requests/${requestId}/prefer`, { method: 'POST', body: pref })).status, 200);
  assert.equal(booking.effects().length, 0);
  assert.equal((await call(house.url, members.bob, `/schedule/requests/${requestId}/book`, { method: 'POST', body: book(requestId, D1) })).status, 403);
  assert.equal(booking.effects().length, 0);

  booking.failNextReply();
  const bookOp = book(requestId, D1);
  const lost = await call(house.url, members.alice, `/schedule/requests/${requestId}/book`, { method: 'POST', body: bookOp });
  assert.equal(lost.status, 202);
  assert.equal(lost.data.requests[0].bookingStatus, 'pending');
  assert.equal(booking.effects().length, 1);
  const bookingId = lost.data.requests[0].bookingId;
  assert.ok(bookingId);

  // Replaying the same approval never creates a second effect.
  assert.equal((await call(house.url, members.alice, `/schedule/requests/${requestId}/book`, { method: 'POST', body: bookOp })).status, 202);
  assert.equal(booking.effects().length, 1);
  assert.equal((await call(house.url, members.alice, `/schedule/requests/${requestId}/book`, { method: 'POST', body: { ...bookOp, date: D2 } })).status, 409);
  assert.equal(booking.effects().length, 1);
  await house.close();

  const reopened = await startHousehold({
    file: paths.file,
    members,
    owner: 'alice',
    now: () => BASE,
    booking,
  });
  t.after(() => reopened.close());
  const pendingAfterRestart = (await call(reopened.url, members.alice, '/schedule/requests')).data.requests[0];
  assert.equal(pendingAfterRestart.bookingStatus, 'pending');
  assert.equal((await call(reopened.url, members.bob, `/schedule/bookings/${bookingId}/reconcile`, { method: 'POST', body: { op: 'reconcile', id: randomUUID(), booking: bookingId } })).status, 403);
  const reconciled = await call(reopened.url, members.alice, `/schedule/bookings/${bookingId}/reconcile`, { method: 'POST', body: { op: 'reconcile', id: randomUUID(), booking: bookingId } });
  assert.equal(reconciled.status, 200);
  const receipt = reconciled.data.requests[0];
  assert.equal(receipt.bookingStatus, 'reconciled');
  assert.equal(receipt.bookingReceiptId, booking.effects()[0].receiptId);
  assert.ok(receipt.bookingReconciledAt > 0);
  assert.equal(booking.effects().length, 1);

  assert.equal((await call(reopened.url, members.alice, `/schedule/bookings/${bookingId}/reconcile`, { method: 'POST', body: { op: 'reconcile', id: randomUUID(), booking: bookingId } })).status, 200);
  assert.equal((await call(reopened.url, members.alice, `/schedule/requests/${requestId}/book`, { method: 'POST', body: bookOp })).status, 200);
  assert.equal((await call(reopened.url, members.alice, `/schedule/requests/${requestId}/book`, { method: 'POST', body: book(requestId, D2) })).status, 409);
  assert.equal(booking.effects().length, 1);
});

test('plugin disclosure is self-contained and bounds synthetic local calendars', async () => {
  const pluginDisclosure = await import('../plugin/disclosure.ts');
  const marker = `PLUGIN-PRIVATE-${randomUUID()}`;
  const body = pluginDisclosure.discloseAvailability({
    requestId: 'request-1',
    operationId: 'operation-1',
    candidates: [D1, D2, D3],
    calendar: { events: [{ date: D2, busy: true, title: marker, marker }] },
    policy: { mode: 'free-dates', maxDates: 1 },
  });
  assert.deepEqual(body, { op: 'respond', id: 'operation-1', request: 'request-1', dates: [D1] });
  assert.ok(!JSON.stringify(body).includes(marker));
  const declined = pluginDisclosure.discloseAvailability({
    requestId: 'request-1',
    operationId: 'operation-2',
    candidates: [D1],
    calendar: { events: [{ date: D1, title: marker, marker }] },
    policy: { mode: 'decline' },
  });
  assert.deepEqual(declined, { op: 'respond', id: 'operation-2', request: 'request-1', decline: true });
});
