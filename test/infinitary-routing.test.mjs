import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { startRoutingFixture } from '../pilots/infinitary/routing.mjs';

const ALICE = 101;
const BOB = 202;
const UNLINKED = 303;
const FAMILY_CHAT = -1001;
const WRONG_ROOM = -1009;
const canonical = (agent, tag) => `PILOT207 quick question [route207:${agent}:${tag}]: What is 2 + 2?`;
const reply = (agent, tag) => `PILOT207 reply ${agent} ${tag}`;
const promptPattern = (agent, tag) => `^PILOT207 quick question \\[route207:${agent}:${tag}\\]: What is 2 \\+ 2\\?$`;
const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';

// Deterministic stock bridge spy. It implements only send/status: send adds the stock UUID suffix and records the exact
// operation, status throws for an ID that was never sent, and a reply-observed result carries extra stock evidence that
// must never be forwarded to Telegram.
function createBridgeSpy(agent, { pendingTags = [] } = {}) {
  const intents = new Map();
  const pending = new Set(pendingTags);
  const sends = [];
  const reads = [];
  const unexpected = [];
  let rounds = 0;
  return {
    sends,
    reads,
    unexpected,
    async send(id, text) {
      if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(id)) {
        unexpected.push({ kind: 'send', id, text });
        throw new Error('Bridge spy refused an invalid operation ID');
      }
      const prefix = `PILOT207 quick question [route207:${agent}:`;
      const suffix = ']: What is 2 + 2?';
      const tag = typeof text === 'string' && text.startsWith(prefix) && text.endsWith(suffix)
        ? text.slice(prefix.length, text.length - suffix.length) : undefined;
      if (!tag || !new RegExp(promptPattern(agent, tag)).test(text) ||
          !/^[a-z0-9][a-z0-9-]{0,31}$/.test(tag)) {
        unexpected.push({ kind: 'send', id, text });
        throw new Error('Bridge spy only answers the exact route207 question for its own home');
      }
      if (intents.has(id)) {
        if (intents.get(id).text !== text) {
          unexpected.push({ kind: 'resend', id, text });
          throw new Error('Bridge spy refused changed text for one operation ID');
        }
        return { status: 'already-attempted', id };
      }
      const token = randomUUID();
      const captain = `${text}\n\n[bridge207:${token}]`;
      if (!new RegExp(`^PILOT207 quick question \\[route207:${agent}:[a-z0-9][a-z0-9-]{0,31}\\]: ` +
          `What is 2 \\+ 2\\?\\n\\n\\[bridge207:${uuid}\\]$`).test(captain)) {
        unexpected.push({ kind: 'captain', id, captain });
        throw new Error('Bridge spy built a non-stock captain message');
      }
      intents.set(id, { text, tag, token });
      sends.push({ id, text, tag, captain });
      return { status: 'acknowledged', id };
    },
    async status(id) {
      reads.push(id);
      if (typeof id !== 'string' || !intents.has(id)) throw new Error('No message intent for that ID.');
      const intent = intents.get(id);
      if (pending.delete(intent.tag)) {
        return {
          id, ackRecorded: true, inspected: 1, olderRounds: false, status: 'awaiting-reply',
          round: { id: `round-${agent}-pending`, reply: null },
          nativeMarker: '[native207:fixture]', continuation: { status: 'not-observed' },
        };
      }
      rounds++;
      return {
        id, ackRecorded: true, inspected: 1, olderRounds: false, status: 'reply-observed',
        round: {
          id: `round-${agent}-${rounds}`,
          reply: {
            text: reply(agent, intent.tag), eligibility: 'completed',
            words: 'PILOT207-PRIVATE-STOCK-WORDS',
          },
        },
        nativeMarker: 'PILOT207-PRIVATE-STOCK-MARKER',
        continuation: {
          status: 'observed', id: `continuation-${rounds}`,
          reply: { text: 'PILOT207 private continuation must not cross', eligibility: 'completed' },
        },
      };
    },
  };
}

function assertNoInviteOrSecret(result) {
  const serialized = JSON.stringify(result ?? null) ?? '';
  assert.doesNotMatch(serialized, /invite|secret|token|password|pairing|credential/i);
}

test('one real relay routes DMs and a family room across three homes, denies misroutes, pairs only owners and revokes Alice after reopen',
  { timeout: 90_000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'pilot207-routing-'));
    let fixture;
    let updateId = 1;
    const bridges = {
      'dm-a': createBridgeSpy('dm-a', { pendingTags: ['alice-dm-1'] }),
      'dm-b': createBridgeSpy('dm-b'),
      family: createBridgeSpy('family'),
    };
    const pairInvocations = [];
    const pair = async (...args) => {
      pairInvocations.push(args);
      assert.equal(args.length, 1, 'the trusted pair callback receives only the selected agent');
      assert.ok(['dm-a', 'dm-b', 'family'].includes(args[0]));
    };
    const nextId = () => updateId++;
    const privateUpdate = (user, text, { chat = user, ...fields } = {}) => {
      const id = nextId();
      return {
        update_id: id,
        message: {
          message_id: 5000 + id, from: { id: user, is_bot: false },
          chat: { id: chat, type: 'private' }, date: 1_700_000_000, text, ...fields,
        },
      };
    };
    const roomUpdate = (user, chatId, text, fields = {}) => {
      const id = nextId();
      return {
        update_id: id,
        message: {
          message_id: 5000 + id, from: { id: user, is_bot: false },
          chat: { id: chatId, type: 'supergroup' }, date: 1_700_000_000, text, ...fields,
        },
      };
    };

    t.after(async () => {
      try { await fixture?.close(); } catch {}
      await rm(root, { force: true, recursive: true });
    });

    async function waitFor(check, description, timeout = 20_000) {
      const deadline = Date.now() + timeout;
      while (Date.now() < deadline) {
        for (const [agent, spy] of Object.entries(bridges)) {
          if (spy.unexpected.length) {
            assert.fail(`Bridge spy ${agent} saw unexpected input: ${JSON.stringify(spy.unexpected)}`);
          }
        }
        const found = await check();
        if (found) return found;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      assert.fail(`Timed out waiting for ${description}`);
    }

    function assertDeliveriesSanitized() {
      for (const delivery of fixture.deliveries) {
        assert.deepEqual(Object.keys(delivery).sort(), ['chatId', 'text']);
        assert.equal(typeof delivery.chatId, 'string');
        assert.equal(typeof delivery.text, 'string');
      }
    }

    function assertOnlyExpectedReplies(expected) {
      const observed = fixture.deliveries.filter(delivery => delivery.text.startsWith('PILOT207 reply '));
      for (const delivery of observed) {
        assert.ok(expected.some(entry => entry.chatId === delivery.chatId && entry.text === delivery.text),
          `unexpected reply delivery ${JSON.stringify(delivery)}`);
      }
      for (const entry of expected) {
        assert.equal(observed.filter(delivery =>
          delivery.chatId === entry.chatId && delivery.text === entry.text).length, 1,
        `expected exactly one reply delivery ${JSON.stringify(entry)}`);
      }
    }

    async function expectRoute({ raw, agent, tag, chatId, pending = false }) {
      const spy = bridges[agent];
      const sendsBefore = spy.sends.length;
      const readsBefore = spy.reads.length;
      const deliveriesBefore = fixture.deliveries.length;
      await fixture.update(raw);
      const expectedText = reply(agent, tag);
      await waitFor(() => spy.sends.length >= sendsBefore + 1 &&
        fixture.deliveries.slice(deliveriesBefore).some(delivery =>
          delivery.chatId === String(chatId) && delivery.text === expectedText),
      `${agent} route ${tag} to chat ${chatId}`);
      // fixture.update only confirms the poll cursor passed the update; this positive barrier also confirms routing,
      // bridge reconciliation and outbound delivery through the real relay.
      const addedSends = spy.sends.slice(sendsBefore);
      assert.equal(addedSends.length, 1, `one bridge send for ${tag}`);
      assert.equal(addedSends[0].text, canonical(agent, tag));
      assert.equal(addedSends[0].tag, tag);
      assert.match(addedSends[0].captain, new RegExp(`${uuid}\\]$`));
      assert.equal(spy.sends.filter(send => send.id === addedSends[0].id).length, 1, `no resend for ${tag}`);
      const addedReads = spy.reads.slice(readsBefore);
      assert.ok(addedReads.length >= (pending ? 2 : 1), `status observed for ${tag}`);
      assert.ok(addedReads.every(id => id === addedSends[0].id), 'status only reconciles the admitted turn');
      const matching = fixture.deliveries.slice(deliveriesBefore).filter(delivery =>
        delivery.chatId === String(chatId) && delivery.text === expectedText);
      assert.equal(matching.length, 1, `one reply delivery for ${tag}`);
      assert.deepEqual(matching[0], { chatId: String(chatId), text: expectedText });
      assertDeliveriesSanitized();
      return { raw, id: addedSends[0].id };
    }

    fixture = await startRoutingFixture(root, { bridges, pair });

    // Authorized DMs and the shared all-wake family room. Each tag is distinct, so a foreign route or tag is visible.
    await expectRoute({
      raw: privateUpdate(ALICE, 'PILOT207 route alice-dm-1'),
      agent: 'dm-a', tag: 'alice-dm-1', chatId: '101', pending: true,
    });
    await expectRoute({
      raw: privateUpdate(BOB, 'PILOT207 route bob-dm-1'),
      agent: 'dm-b', tag: 'bob-dm-1', chatId: '202',
    });
    await expectRoute({
      raw: roomUpdate(ALICE, FAMILY_CHAT, 'PILOT207 route alice-fam-1'),
      agent: 'family', tag: 'alice-fam-1', chatId: '-1001',
    });
    await expectRoute({
      raw: roomUpdate(BOB, FAMILY_CHAT, 'PILOT207 route bob-fam-1'),
      agent: 'family', tag: 'bob-fam-1', chatId: '-1001',
    });
    assert.deepEqual(bridges['dm-a'].sends.map(send => [send.tag, send.text]),
      [['alice-dm-1', canonical('dm-a', 'alice-dm-1')]]);
    assert.deepEqual(bridges['dm-b'].sends.map(send => [send.tag, send.text]),
      [['bob-dm-1', canonical('dm-b', 'bob-dm-1')]]);
    assert.deepEqual(bridges.family.sends.map(send => [send.tag, send.text]), [
      ['alice-fam-1', canonical('family', 'alice-fam-1')],
      ['bob-fam-1', canonical('family', 'bob-fam-1')],
    ]);
    assertOnlyExpectedReplies([
      { chatId: '101', text: reply('dm-a', 'alice-dm-1') },
      { chatId: '202', text: reply('dm-b', 'bob-dm-1') },
      { chatId: '-1001', text: reply('family', 'alice-fam-1') },
      { chatId: '-1001', text: reply('family', 'bob-fam-1') },
    ]);

    // Replaying the exact same Telegram update ID changes nothing. A later valid message is the positive barrier.
    const duplicateRaw = privateUpdate(ALICE, 'PILOT207 route alice-dup');
    const duplicate = await expectRoute({
      raw: duplicateRaw, agent: 'dm-a', tag: 'alice-dup', chatId: '101',
    });
    const duplicateSends = bridges['dm-a'].sends.filter(send => send.tag === 'alice-dup').length;
    const duplicateReads = bridges['dm-a'].reads.filter(id => id === duplicate.id).length;
    const duplicateDeliveries = fixture.deliveries.filter(delivery =>
      delivery.chatId === '101' && delivery.text === reply('dm-a', 'alice-dup')).length;
    await fixture.update(structuredClone(duplicateRaw));
    await expectRoute({
      raw: privateUpdate(ALICE, 'PILOT207 route alice-after-dup'),
      agent: 'dm-a', tag: 'alice-after-dup', chatId: '101',
    });
    assert.equal(bridges['dm-a'].sends.filter(send => send.tag === 'alice-dup').length, duplicateSends);
    assert.equal(bridges['dm-a'].reads.filter(id => id === duplicate.id).length, duplicateReads);
    assert.equal(fixture.deliveries.filter(delivery =>
      delivery.chatId === '101' && delivery.text === reply('dm-a', 'alice-dup')).length, duplicateDeliveries);

    // Owner-based pairing: only the authenticated owner of the requested personal home reaches the trusted callback.
    const pairBefore = pairInvocations.length;
    for (const [browserOwner, requestedAgent] of [
      ['alice', 'dm-b'], ['bob', 'dm-a'], ['alice', 'family'], ['bob', 'family'],
      ['alice', 'unknown-home'], ['invalid', 'dm-a'], ['Alice', 'dm-a'], ['', 'dm-a'],
    ]) {
      const result = await fixture.pairDevice(browserOwner, requestedAgent);
      assert.equal(pairInvocations.length, pairBefore, `pairing refused for ${browserOwner} -> ${requestedAgent}`);
      assertNoInviteOrSecret(result);
    }
    for (const [browserOwner, requestedAgent] of [['alice', 'dm-a'], ['bob', 'dm-b'], ['alice', 'dm-a']]) {
      const before = pairInvocations.length;
      const result = await fixture.pairDevice(browserOwner, requestedAgent);
      assert.equal(pairInvocations.length, before + 1, `one pair for ${browserOwner} -> ${requestedAgent}`);
      assert.deepEqual(pairInvocations.at(-1), [requestedAgent]);
      assertNoInviteOrSecret(result);
    }

    // Updates the relay must not route: unknown/wrong private chat, wrong room, non-member, forwards, malformed text and
    // an inbound attempt to spell a canonical prompt. The bridge spies must observe no write or read for any of them.
    const deniedTags = [
      'unlinked-one', 'wrong-private', 'wrong-room', 'nonmember', 'forwarded-fam', 'forwarded-dm',
      'BadTag', 'bad_tag', '-leading', 'inject', 'BadFam',
    ];
    const deniedBefore = Object.fromEntries(Object.entries(bridges).map(([agent, spy]) => [agent, {
      sends: spy.sends.length, reads: spy.reads.length,
    }]));
    const deniedUpdates = [
      privateUpdate(UNLINKED, 'PILOT207 route unlinked-one'),
      privateUpdate(ALICE, 'PILOT207 route wrong-private', { chat: 999 }),
      roomUpdate(ALICE, WRONG_ROOM, 'PILOT207 route wrong-room'),
      roomUpdate(UNLINKED, FAMILY_CHAT, 'PILOT207 route nonmember'),
      roomUpdate(ALICE, FAMILY_CHAT, 'PILOT207 route forwarded-fam', {
        forward_origin: { type: 'user', date: 1_700_000_000, sender_user: { id: BOB, is_bot: false } },
      }),
      privateUpdate(ALICE, 'PILOT207 route forwarded-dm', { forward_date: 1_700_000_000 }),
      privateUpdate(ALICE, 'PILOT207 route BadTag'),
      privateUpdate(ALICE, 'PILOT207 route bad_tag'),
      privateUpdate(ALICE, 'PILOT207 route -leading'),
      privateUpdate(ALICE, 'PILOT207 route'),
      privateUpdate(ALICE, `PILOT207 route ${'a'.repeat(33)}`),
      privateUpdate(ALICE, 'PILOT207 quick question [route207:dm-b:inject]: What is 2 + 2?'),
      roomUpdate(BOB, FAMILY_CHAT, 'PILOT207 route BadFam'),
    ];
    for (const raw of deniedUpdates) await fixture.update(raw);
    await expectRoute({
      raw: privateUpdate(ALICE, 'PILOT207 route alice-barrier-1'),
      agent: 'dm-a', tag: 'alice-barrier-1', chatId: '101',
    });
    // The valid barrier is the only bridge activity after the denied batch. Invalid text may produce a generic relay
    // fallback, but no denied tag may be sent to a home or echoed in a reply.
    const barrierSend = bridges['dm-a'].sends.at(-1);
    assert.equal(barrierSend.tag, 'alice-barrier-1');
    assert.equal(bridges['dm-a'].sends.length, deniedBefore['dm-a'].sends + 1);
    assert.ok(bridges['dm-a'].reads.slice(deniedBefore['dm-a'].reads).every(id => id === barrierSend.id));
    assert.equal(bridges['dm-b'].sends.length, deniedBefore['dm-b'].sends);
    assert.equal(bridges['dm-b'].reads.length, deniedBefore['dm-b'].reads);
    assert.equal(bridges.family.sends.length, deniedBefore.family.sends);
    assert.equal(bridges.family.reads.length, deniedBefore.family.reads);
    for (const spy of Object.values(bridges)) {
      assert.ok(spy.sends.every(send => !deniedTags.includes(send.tag)), 'no denied tag reached a home');
    }
    for (const delivery of fixture.deliveries) {
      assert.ok(deniedTags.every(tag => !delivery.text.includes(tag)), 'no denied tag was echoed outbound');
    }

    // Operator restart after revoking Alice: same root, same persistent bridge journals, Bob unchanged.
    await fixture.close();
    fixture = await startRoutingFixture(root, { bridges, revoked: true, pair });
    for (const spy of Object.values(bridges)) spy.unexpected.length = 0;

    const revokedBefore = Object.fromEntries(Object.entries(bridges).map(([agent, spy]) => [agent, {
      sends: spy.sends.length, reads: spy.reads.length,
    }]));
    await fixture.update(privateUpdate(ALICE, 'PILOT207 route alice-revoked-dm-1'));
    await fixture.update(roomUpdate(ALICE, FAMILY_CHAT, 'PILOT207 route alice-revoked-fam-1'));
    await expectRoute({
      raw: privateUpdate(BOB, 'PILOT207 route bob-after-revoke-dm'),
      agent: 'dm-b', tag: 'bob-after-revoke-dm', chatId: '202',
    });
    await expectRoute({
      raw: roomUpdate(BOB, FAMILY_CHAT, 'PILOT207 route bob-after-revoke-fam'),
      agent: 'family', tag: 'bob-after-revoke-fam', chatId: '-1001',
    });
    assert.equal(bridges['dm-a'].sends.length, revokedBefore['dm-a'].sends, 'revoked Alice has no DM home access');
    assert.equal(bridges['dm-a'].reads.length, revokedBefore['dm-a'].reads);
    assert.equal(bridges['dm-b'].sends.length, revokedBefore['dm-b'].sends + 1);
    assert.equal(bridges['dm-b'].sends.at(-1).tag, 'bob-after-revoke-dm');
    assert.equal(bridges.family.sends.length, revokedBefore.family.sends + 1);
    assert.equal(bridges.family.sends.at(-1).tag, 'bob-after-revoke-fam');
    for (const spy of Object.values(bridges)) {
      assert.ok(spy.sends.every(send => !send.tag.startsWith('alice-revoked-')), 'no revoked Alice tag was routed');
    }
    for (const delivery of fixture.deliveries) {
      assert.ok(!delivery.text.includes('alice-revoked-'), 'no revoked Alice reply was delivered');
    }
    assertOnlyExpectedReplies([
      { chatId: '202', text: reply('dm-b', 'bob-after-revoke-dm') },
      { chatId: '-1001', text: reply('family', 'bob-after-revoke-fam') },
    ]);
    assertDeliveriesSanitized();

    // Alice's browser owner is gone, so even direct pairing is refused before the trusted callback; Bob still pairs.
    const revokedPairBefore = pairInvocations.length;
    for (const requestedAgent of ['dm-a', 'dm-b', 'family']) {
      const result = await fixture.pairDevice('alice', requestedAgent);
      assert.equal(pairInvocations.length, revokedPairBefore, `revoked Alice pairing refused for ${requestedAgent}`);
      assertNoInviteOrSecret(result);
    }
    const crossBefore = pairInvocations.length;
    const cross = await fixture.pairDevice('bob', 'dm-a');
    assert.equal(pairInvocations.length, crossBefore);
    assertNoInviteOrSecret(cross);
    const bobPair = await fixture.pairDevice('bob', 'dm-b');
    assert.equal(pairInvocations.length, crossBefore + 1);
    assert.deepEqual(pairInvocations.at(-1), ['dm-b']);
    assertNoInviteOrSecret(bobPair);
  });
