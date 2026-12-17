import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { startRoutingFixture } from './routing.mjs';

const HOMES = ['dm-a', 'dm-b', 'family'];
const ALICE = 101, BOB = 202, FAMILY = -1001;
const marker = /^\n\n\[bridge207:[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\](?![\s\S])/;
const prompt = (home, tag) => `PILOT207 quick question [route207:${home}:${tag}]: What is 2 + 2?`;
const reply = (home, tag) => `PILOT207 reply ${home} ${tag}`;
const route = tag => `PILOT207 route ${tag}`;
const own = (value, ...keys) => value !== null && typeof value === 'object' && Reflect.ownKeys(value).length === keys.length &&
  keys.every(key => Object.hasOwn(value, key));
const initial = [[ALICE, ALICE, 'dm-a', 'alice-dm-1'], [BOB, BOB, 'dm-b', 'bob-dm-1'],
  [ALICE, FAMILY, 'family', 'alice-room-1'], [BOB, FAMILY, 'family', 'bob-room-1']];
const remaining = [[BOB, BOB, 'dm-b', 'bob-dm-2'], [BOB, FAMILY, 'family', 'bob-room-2']];

// Only fixture labels and counts go into failures, never callback errors or stock content.
async function safely(label, fn) {
  try { return await fn(); } catch { throw new Error(`Routing proof: ${label} failed`); }
}

async function checkHistory(stocks, routes) {
  for (const home of HOMES) {
    const tags = routes.filter(row => row[2] === home).map(row => row[3]).reverse();
    const page = await safely(`${home} history`, () => stocks[home].history(30));
    assert.ok(page?.more === false && Array.isArray(page.rounds) && page.rounds.length === tags.length,
      `${home}: expected ${tags.length} untruncated rounds`);
    // Stock round IDs are local to a home.
    const ids = new Set(), markers = new Set();
    for (const [i, tag] of tags.entries()) {
      const round = page.rounds[i];
      const label = `${home} round ${i + 1} (${tag})`;
      assert.ok(round?.kind === 'message' && round.through === 'command', `${label}: not a command message`);
      assert.ok(typeof round.id === 'string' && round.id.length > 0 && !ids.has(round.id), `${label}: invalid/duplicate ID`);
      ids.add(round.id);
      const expected = prompt(home, tag);
      const suffix = typeof round.you === 'string' && round.you.startsWith(expected) && round.you.slice(expected.length);
      assert.ok(suffix && marker.test(suffix) && !markers.has(suffix), `${label}: incorrect prompt or journal marker`);
      markers.add(suffix);
      assert.ok(round.reply && typeof round.reply === 'object' && own(round.reply, 'text', 'eligibility') &&
        round.reply.text === reply(home, tag) && round.reply.eligibility === 'completed', `${label}: incorrect public reply`);
    }
  }
}

function checkDeliveries(deliveries, expected) {
  assert.equal(deliveries.length, expected.length, 'Outbound delivery count');
  for (const [i, [chatId, text]] of expected.entries()) {
    const sent = deliveries[i];
    assert.ok(own(sent, 'chatId', 'text') && sent.chatId === chatId && sent.text === text,
      `Outbound delivery ${i + 1} did not match its synthetic chat and reply`);
  }
}

// A single admission window per positive route accounts for every bridge read and write, even if the worker
// swallows a refusal. Negative updates never get a window; unknown IDs cannot read during a positive window.
function watchBridges(stocks) {
  let active, denied = 0;
  const bridges = Object.fromEntries(HOMES.map(home => [home, Object.fromEntries(
    ['matchesMessage', 'send', 'status'].map(method => [method, (...args) => {
      const [id, text] = args;
      const valid = active?.home === home && typeof id === 'string' && id.length > 0 &&
        (text === active.prompt || (text === undefined && method !== 'send' && active.sent)) &&
        (id === active.id || (active.id === undefined && method === 'matchesMessage' && text === active.prompt)) &&
        (method !== 'send' || !active.sent);
      if (!valid) {
        denied++;
        throw new Error('Unexpected routing proof bridge call');
      }
      active.id = id;
      if (method === 'send') active.sent = true;
      if (method === 'status') active.reads++;
      return stocks[home].bridge[method](...args);
    }])
  )]));
  const check = () => assert.equal(denied, 0, 'Unexpected bridge reads or writes');
  return { bridges, check,
    begin(home, tag) { active = { home, prompt: prompt(home, tag), sent: false, reads: 0 }; },
    end() {
      check();
      assert.ok(active.sent && active.reads > 0, 'Expected one bridge send and at least one status read');
      active = undefined;
    },
  };
}

/** Run against a disposable root and three fresh independent { bridge, history(limit) } stocks.
 * Optional trusted operators: pair(home) (dm-b is read-only existing on repeat), revoke('dm-a') after close,
 * and inspect('before-revoke' | 'after-revoke') while the relevant fixture is still open.
 */
export async function proveRouting({ root, stocks, pair, revoke, inspect }) {
  assert.ok(typeof root === 'string' && root.length > 0, 'Use a disposable routing root');
  assert.ok(stocks && [null, Object.prototype].includes(Object.getPrototypeOf(stocks)) && own(stocks, ...HOMES),
    'Supply exactly the dm-a, dm-b and family stocks');
  for (const home of HOMES) {
    assert.ok(typeof stocks[home]?.history === 'function' && ['matchesMessage', 'send', 'status'].every(
      method => typeof stocks[home]?.bridge?.[method] === 'function'), `Incomplete stock for ${home}`);
  }
  assert.equal(new Set(HOMES.map(home => stocks[home].bridge)).size, HOMES.length, 'Use separate stock bridges');
  for (const callback of [pair, revoke, inspect]) {
    assert.ok(callback === undefined || typeof callback === 'function', 'Operators must be functions when supplied');
  }

  const watch = watchBridges(stocks);
  let pairAttempts = 0, pairWindow;
  const pairCallback = async home => {
    pairAttempts++;
    assert.ok(pairWindow && pairWindow.home === home, 'Unexpected pairing callback');
    const request = pairWindow;
    pairWindow = undefined;
    await pair?.(home);
    request.finished = true;
  };
  let id = 2000, fixture, expected;
  const update = (user, chatId, text, fields) => ({ update_id: ++id, message: {
    message_id: id, date: 1_700_000_000, from: { id: user, is_bot: false },
    chat: { id: chatId, type: chatId < 0 ? 'supergroup' : 'private' }, text, ...fields,
  } });
  async function pairing(owner, home, allowed = false) {
    const before = pairAttempts;
    const request = allowed ? { home, finished: false } : undefined;
    pairWindow = request;
    const result = await safely('pairDevice', () => fixture.pairDevice(owner, home));
    pairWindow = undefined;
    assert.ok(result === allowed, 'pairDevice must return only the expected boolean');
    assert.ok(pairAttempts === before + Number(allowed) && (!allowed || request.finished),
      'Pair callback must finish once for authorized requests and never run for denied requests');
  }
  async function deliver(raw, chat, text) {
    expected.push([String(chat), text]);
    await fixture.update(raw);
    const deadline = Date.now() + 60_000;
    while (fixture.deliveries.length < expected.length) {
      watch.check();
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for outbound delivery ${expected.length}`);
      await delay(50);
    }
    checkDeliveries(fixture.deliveries, expected);
  }
  async function positive([user, chat, home, tag]) {
    const raw = update(user, chat, route(tag));
    watch.begin(home, tag);
    await deliver(raw, chat, reply(home, tag));
    watch.end();
    return raw;
  }
  async function inspectPhase(phase, routes) {
    checkDeliveries(fixture.deliveries, expected);
    await checkHistory(stocks, routes);
    await safely(phase, () => inspect?.(phase));
    checkDeliveries(fixture.deliveries, expected);
    watch.check();
  }

  try {
    fixture = await startRoutingFixture(root, { bridges: watch.bridges, pair: pairCallback });
    for (const [owner, home] of [['alice', 'dm-b'], ['bob', 'dm-a'], ['alice', 'family'], ['bob', 'family'],
      ['alice', 'unknown-home'], ['invalid', 'dm-a'], ['Alice', 'dm-a'], ['', 'dm-a']]) await pairing(owner, home);
    await pairing('alice', 'dm-a', true);
    await pairing('bob', 'dm-b', true);

    // Check the relay's exact static refusal separately. Redacted unknown output is never a passing reply.
    expected = [];
    const malformed = ['BadTag', 'bad_tag', '-leading', 'a'.repeat(33)].map(tag => [ALICE, ALICE, route(tag)]);
    malformed.push([ALICE, ALICE, 'PILOT207 route'], [ALICE, ALICE, prompt('dm-b', 'inject')], [BOB, FAMILY, route('BadFam')]);
    for (const [user, chat, text] of malformed) {
      await deliver(update(user, chat, text), chat, 'This turn could not be completed.');
    }
    const refusals = expected.length;
    watch.check();

    // Cursor confirms ingestion; later positive replies are FIFO progress barriers, not sleep-based silence checks.
    for (const raw of [update(303, 303, route('unlinked')), update(ALICE, 999, route('wrong-private')),
      update(ALICE, BOB, route('cross-private')), update(ALICE, -1009, route('wrong-room')),
      update(303, FAMILY, route('nonmember')),
      update(ALICE, FAMILY, route('forwarded-room'), { forward_origin: { type: 'user', date: 1_700_000_000,
        sender_user: { id: BOB, is_bot: false } } }), update(ALICE, ALICE, route('forwarded-dm'), { forward_date: 1_700_000_000 })]) {
      await fixture.update(raw);
    }
    const duplicate = await positive(initial[0]);
    // This repeat is below the mock Bot API cursor. It does NOT prove relay-side deduplication.
    await fixture.update(duplicate);
    for (const row of initial.slice(1)) await positive(row);
    await inspectPhase('before-revoke', initial);
    const before = fixture.deliveries.length - refusals;
    await fixture.close();
    fixture = undefined;
    await safely('revoke dm-a', () => revoke?.('dm-a'));

    fixture = await startRoutingFixture(root, { bridges: watch.bridges, revoked: true, pair: pairCallback });
    expected = [];
    for (const home of HOMES) await pairing('alice', home);
    await pairing('bob', 'dm-a');
    await pairing('bob', 'family');
    await pairing('bob', 'dm-b', true);
    await fixture.update(update(ALICE, ALICE, route('alice-revoked-dm')));
    await fixture.update(update(ALICE, FAMILY, route('alice-revoked-room')));
    for (const row of remaining) await positive(row);
    await inspectPhase('after-revoke', [...initial, ...remaining]);
    assert.equal(pairAttempts, 3, 'Unexpected pairing callback count');
    return { result: 'PASS', deliveries: { before, after: fixture.deliveries.length }, refusals,
      rounds: { 'dm-a': 1, 'dm-b': 2, family: 3 }, pairing: pairAttempts };
  } finally {
    await fixture?.close();
  }
}
