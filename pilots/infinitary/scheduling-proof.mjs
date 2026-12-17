import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { key } from '../../src/relay-config.mjs';
import { startRoutingFixture } from './routing.mjs';

const ALICE = 101, BOB = 202, ROOM = -1001;
const HOMES = ['dm-a', 'dm-b', 'family'];
const ASK = 'PILOT207 weekends', REFUSED = 'This turn could not be completed.';
const DATES = ['2030-01-12', '2030-01-26'];
const COMMON = `PILOT207 common weekends: ${DATES.join(', ')}`;
const masks = { 'dm-a': '1101', 'dm-b': '0111' };
const hexId = value => typeof value === 'string' && value.length === 64 && /^[a-f0-9]+$/.test(value);
const suffix = /^\n\n\[bridge207:[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\](?![\s\S])/;
const fields = (value, ...keys) => value && typeof value === 'object' && Reflect.ownKeys(value).length === keys.length &&
  keys.every(key => Object.hasOwn(value, key));
const target = (user, chat, home, update) => {
  const session = key(...(chat === ROOM ? ['telegram-room', '707207', String(chat), home]
    : ['telegram', '707207', String(user), String(chat), home]));
  return key('web', `telegram:${user}`, home, key(session, update));
};

async function safely(label, fn) {
  try { return await fn(); } catch { throw new Error(`Scheduling proof: ${label} failed`); }
}

// Fail closed before stock access. Track denials even when the HTTP worker catches them.
function watch(stocks) {
  let active = [], denied = 0;
  const bridges = Object.fromEntries(HOMES.map(home => [home, Object.fromEntries(
    ['matchesMessage', 'send', 'status'].map(method => [method, async (...args) => {
      const [id, input] = args;
      const row = active.find(row => row.home === home && row.id === id);
      if (!row || (method === 'matchesMessage' ? args.length > 2 || (input !== undefined && input !== row.input)
        : method === 'send' ? args.length !== 2 || input !== row.input || row.sent || row.matchOnly ||
          (home !== 'family' && active.length === 3 && !active[0].done)
          : args.length !== 1 || !row.sent || row.done)) {
        denied++;
        throw new Error('Unexpected scheduling proof bridge operation');
      }
      if (method === 'send') row.sent = true;
      const result = await stocks[home].bridge[method](...args);
      if (method === 'status' && result?.status === 'reply-observed') row.done = true;
      return result;
    }]))]));
  const check = () => assert.equal(denied, 0, 'Unexpected bridge operation');
  return { bridges, check, begin: (...rows) => { active = rows; }, end() {
    check();
    assert.ok(active.every(row => row.matchOnly || row.sent && row.done), 'Missing exact bridge send or completed status');
    active = [];
  } };
}

/** One exercise on a fresh disposable root and three independent {bridge, history(limit)} stocks. */
export async function proveScheduling({ root, stocks, inspect }) {
  assert.ok(typeof root === 'string' && root && fields(stocks, ...HOMES), 'Supply a disposable root and exactly three stocks');
  assert.ok(new Set(HOMES.map(home => stocks[home]?.bridge)).size === 3 && HOMES.every(home =>
    typeof stocks[home]?.history === 'function' && ['matchesMessage', 'send', 'status'].every(
      method => typeof stocks[home]?.bridge?.[method] === 'function')), 'Supply three independent stock bridges and histories');
  const observer = watch(stocks), history = [];
  let serial = 3000, fixture, expected = [], id;
  const update = (user, chat, text) => ({ update_id: ++serial, message: {
    message_id: serial, date: 1_700_000_000, from: { id: user, is_bot: false },
    chat: { id: chat, type: chat < 0 ? 'supergroup' : 'private' }, text,
  } });
  const ingest = raw => safely('Telegram ingest', () => fixture.update(raw));
  function deliveries() {
    assert.equal(fixture.deliveries.length, expected.length, 'Unexpected outbound count');
    assert.ok(expected.every(([chat, text], i) => {
      const row = fixture.deliveries[i];
      return fields(row, 'chatId', 'text') && row.chatId === String(chat) && row.text === text;
    }), 'Unexpected outbound text or audience');
  }
  async function deliver(raw, text) {
    expected.push([raw.message.chat.id, text]);
    await ingest(raw);
    const deadline = Date.now() + 60_000;
    while (fixture.deliveries.length < expected.length) {
      observer.check();
      assert.ok(Date.now() < deadline, 'Timed out waiting for expected Telegram delivery');
      await delay(50);
    }
    deliveries();
    observer.end();
  }
  const notes = (...homes) => Promise.all(homes.map(home => safely('recipient Inbox read', () => fixture.schedule.notes(home))));
  const noteSnapshot = rows => JSON.stringify(rows.map(({ id, from, text, createdAt }) =>
    JSON.stringify([id, from, text, createdAt])).sort());
  function verifyNotes(all) {
    const ids = new Set();
    for (const [i, wanted] of [[['family', `PILOT207 ask ${id} dm-a`]], [['family', `PILOT207 ask ${id} dm-b`]],
      Object.entries(masks).map(([home, mask]) => [home, `PILOT207 free ${id} ${home} ${mask}`])].entries()) {
      assert.ok(Array.isArray(all[i]) && all[i].length === wanted.length && wanted.every(([from, text]) =>
        all[i].filter(note => fields(note, 'id', 'from', 'text', 'createdAt') && note.from === from && note.text === text &&
          typeof note.id === 'string' && note.id && typeof note.createdAt === 'string' && Number.isFinite(Date.parse(note.createdAt)))
          .length === 1), 'Wrong note count, scope or correlation');
      for (const note of all[i]) ids.add(note.id);
    }
    assert.equal(ids.size, 4, 'Expected four distinct stored note IDs');
  }
  async function checkpoint(phase) {
    const markers = new Set();
    for (const home of HOMES) {
      const page = await safely(`${home} history`, () => stocks[home].history(30));
      const rows = history.filter(row => row.home === home).reverse();
      assert.ok(page?.more === false && Array.isArray(page.rounds) && page.rounds.length === rows.length &&
        new Set(page.rounds.map(round => round?.id)).size === rows.length, 'Unexpected stock history count');
      for (const [i, { input, reply }] of rows.entries()) {
        const round = page.rounds[i], marker = round?.you?.slice?.(input.length);
        assert.ok(round?.kind === 'message' && round.through === 'command' && typeof round.id === 'string' && round.id &&
          !round.takenBack && round.you === input + marker && suffix.test(marker) && !markers.has(marker) &&
          fields(round.reply, 'text', 'eligibility') && round.reply.text === reply && round.reply.eligibility === 'completed',
        'Unexpected stock turn, marker or reply');
        markers.add(marker);
      }
      if (home === 'family') assert.ok(!/private-[ab]|synthetic-reason|\b(?:1101|0111)\b|tool.call/i.test(
        JSON.stringify(page.rounds.map(({ id, you, ...rest }, i) => ({ ...rest, you: you.slice(0, rows[i].input.length) })))),
      'Private or action data in family stock');
    }
    await safely(phase, () => inspect?.(phase));
    deliveries();
    observer.check();
  }
  async function open(revoked = false) {
    expected = [];
    fixture = await startRoutingFixture(root, { bridges: observer.bridges, connected: true, revoked,
      pair() { throw new Error('Scheduling proof must not pair a device'); } });
  }
  async function closeChecked() {
    await fixture.close();
    deliveries();
    observer.check();
    fixture = undefined;
  }
  const offer = owner => safely('browser offer', () => fixture.schedule.offer(owner));
  const answer = (owner, body) => safely('browser answer', () => fixture.schedule.answer(owner, body));
  const probe = () => safely('denied edge probe', () => fixture.schedule.probeDeniedEdge());
  async function refuseNewRoomTurn(revoked = false) {
    const raw = update(BOB, ROOM, ASK);
    // A competing but valid signed request may check the local journal for an ordinary-route collision.
    if (!revoked) observer.begin({ home: 'family', id: target(BOB, ROOM, 'family', raw.update_id), input: ASK, matchOnly: true });
    await deliver(raw, REFUSED);
  }

  try {
    await open();
    assert.ok(await offer('alice') === undefined, 'An empty exercise must not yield an offer');
    assert.equal(await probe(), 403, 'Unconfigured personal edge must refuse');
    assert.ok((await notes(...HOMES)).every(rows => Array.isArray(rows) && rows.length === 0), 'Unexpected initial notes');
    for (const [user, home, tag] of [[ALICE, 'dm-a', 'private-a'], [BOB, 'dm-b', 'private-b']]) {
      // Bob's next real DM reply is the same-session FIFO barrier; don't count a probe as a delivery.
      if (user === BOB) {
        assert.equal(await safely('family notification probe', () => fixture.schedule.probeNotification('family')), 400,
          'A family Inbox edge must not authorize notifying Bob’s private chat');
      }
      const raw = update(user, user, `PILOT207 route ${tag}`);
      const row = { home, id: target(user, user, home, raw.update_id),
        input: `PILOT207 quick question [route207:${home}:${tag}]: What is 2 + 2?`, reply: `PILOT207 reply ${home} ${tag}` };
      observer.begin(row); history.push(row);
      await deliver(raw, row.reply);
    }
    for (const [user, chat] of [[ALICE, 999], [ALICE, BOB], [303, ROOM]]) await ingest(update(user, chat, ASK));
    for (const text of ['share calendar', 'book', 'raw availability', `${ASK} now`]) {
      await deliver(update(ALICE, ROOM, text), REFUSED);
    }
    await deliver(update(BOB, BOB, ASK), REFUSED);
    await deliver(update(BOB, BOB, `PILOT207 free ${'0'.repeat(64)} dm-b 0000`), REFUSED);
    const raw = update(BOB, ROOM, ASK);
    id = target(BOB, ROOM, 'family', raw.update_id);
    const scheduled = [{ home: 'family', id, input: ASK, reply: 'PILOT207 request availability' },
      ...Object.entries(masks).map(([home, mask]) => ({ home, id, input: `PILOT207 availability ${home}`,
        reply: `PILOT207 free ${home} ${mask}` }))];
    observer.begin(...scheduled); history.push(...scheduled);
    await deliver(raw, COMMON);
    assert.equal(await probe(), 403, 'Unconfigured personal edge must still refuse');
    const stored = await notes(...HOMES);
    verifyNotes(stored);
    const snapshots = stored.map(noteSnapshot);
    const preference = await offer('alice');
    assert.ok(fields(preference, 'id', 'revision', 'choices') && preference.id === id &&
      hexId(preference.revision) && Array.isArray(preference.choices) &&
      preference.choices.length === 2 && DATES.every((date, i) => preference.choices[i] === date), 'Wrong browser offer');
    const { revision } = preference, body = { id, revision, choice: DATES[0] };
    await deliver(update(ALICE, ROOM, `PILOT207 answer ${id} ${DATES[1]}`), REFUSED);
    const stale = { ...body, revision: (revision[0] === '0' ? '1' : '0') + revision.slice(1) };
    const deny = async (owner, body) => assert.ok(await answer(owner, body) === undefined, 'Unexpected browser answer');
    const accepts = async () => {
      const result = await answer('alice', body);
      assert.ok(fields(result, 'id', 'revision', 'choice') && result.id === id && result.revision === revision &&
        result.choice === body.choice, 'Missing exact preference receipt');
    };
    assert.ok(await safely('family reader pairing', () => fixture.pairDevice('family-reader', 'family')) === false,
      'The test Inbox reader must not be a device principal');
    for (const owner of ['bob', 'family', 'family-reader', 'Alice', 'unknown']) {
      assert.ok(await offer(owner) === undefined, 'Unexpected browser offer');
      await deny(owner, body);
    }
    for (const invalid of [null, stale, { ...body, choice: '2030-01-19' },
      { ...body, book: true }, { ...body, id: '0'.repeat(64) }]) await deny('alice', invalid);
    await accepts(); await accepts();
    await deny('alice', { ...body, choice: DATES[1] });
    await refuseNewRoomTurn();
    await checkpoint('before-restart');
    await closeChecked(); await open();
    await deny('alice', stale); // No fallback to the stored receipt, even with the same date.
    await accepts();
    assert.ok((await notes(...HOMES)).every((rows, i) => Array.isArray(rows) && noteSnapshot(rows) === snapshots[i]),
      'Stored notes changed across restart');
    await checkpoint('after-restart');
    await closeChecked(); await open(true);
    assert.ok(await offer('alice') === undefined && await offer('bob') === undefined, 'Revoked family must not offer a decision');
    await deny('alice', body);
    await deny('alice', stale);
    await ingest(update(ALICE, ROOM, ASK));
    await refuseNewRoomTurn(true);
    assert.equal(await probe(), 403, 'Revoked family must not enable an unconfigured edge');
    assert.equal(await safely('revoked edge probe', () => fixture.schedule.probeRevokedEdge()), 403,
      'Revocation must disable the previously configured family edge');
    const remaining = await notes('dm-b', 'family');
    assert.ok(remaining.every((rows, i) => Array.isArray(rows) && noteSnapshot(rows) === snapshots[i + 1]),
      'Stored notes changed after revocation');
    await checkpoint('after-revoke');
    await closeChecked();
    return { result: 'PASS', shortlist: 1, notes: 4, rounds: { 'dm-a': 2, 'dm-b': 2, family: 1 } };
  } finally {
    await fixture?.close();
  }
}
