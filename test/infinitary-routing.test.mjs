import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { connectBridge } from '../pilots/infinitary/bridge.mjs';
import { startRoutingFixture } from '../pilots/infinitary/routing.mjs';

const ALICE = 101;
const BOB = 202;
const UNLINKED = 303;
const FAMILY_CHAT = -1001;
const WRONG_ROOM = -1009;
const canonical = (agent, tag) => `PILOT207 quick question [route207:${agent}:${tag}]: What is 2 + 2?`;
const reply = (agent, tag) => `PILOT207 reply ${agent} ${tag}`;

// Real connectBridge journal/bridge over a deterministic synthetic AXI home: it only answers the exact captain message
// with the stock UUID suffix and returns a tagged completed reply from its transcript.
async function connectHome(root, agent, pendingTags = []) {
  const base = join(root, 'bridges', agent);
  const data = join(base, 'home');
  const state = join(base, 'state');
  await mkdir(data, { recursive: true, mode: 0o700 });
  await mkdir(state, { recursive: true, mode: 0o700 });
  const rounds = [];
  const pending = new Set(pendingTags);
  const calls = { converse: 0, thread: 0 };
  const envelope = (channel, value) => ({ channel, value });
  const call = async (binary, argv, dir, journal) => {
    assert.equal(binary, '/fixture/infinitary-axi');
    assert.equal(dir, data);
    assert.equal(journal, state);
    assert.equal(argv.at(-1), '--json');
    const [verb, channel, ...args] = argv.slice(0, -1);
    assert.equal(verb, 'api');
    if (channel === 'inf:app:healthcheck') {
      return envelope(channel, { version: '0.8.20-alpha.208', protocolVersion: '16.0.0' });
    }
    if (channel === 'inf:converse') {
      calls.converse++;
      assert.equal(args.length, 1);
      const you = JSON.parse(args[0]);
      const route = new RegExp(`^PILOT207 quick question \\[route207:(dm-a|dm-b|family):` +
        `([a-z0-9][a-z0-9-]{0,31})\\]: What is 2 \\+ 2\\?\\n\\n\\[bridge207:[0-9a-f]{8}-[0-9a-f]{4}-4` +
        `[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\\]$`).exec(you);
      assert.ok(route, `exact stock captain message on ${agent}: ${JSON.stringify(you)}`);
      assert.equal(route[1], agent, 'inbound text cannot choose another home');
      rounds.unshift({ id: `round-${agent}-${rounds.length + 1}`, at: 1000 + rounds.length, kind: 'message',
        through: 'command', you, reply: null, tag: route[2] });
      return envelope(channel, { ok: true });
    }
    assert.equal(channel, 'inf:conversation:thread');
    calls.thread++;
    assert.deepEqual(args.map(JSON.parse), [{ limit: 30 }]);
    for (const round of rounds) {
      if (round.reply || pending.delete(round.tag)) continue;
      round.reply = { text: reply(agent, round.tag), eligibility: 'completed', words: 'private stock speech' };
    }
    return envelope(channel, { rounds: structuredClone(rounds), more: false });
  };
  return {
    bridge: await connectBridge({ data, state, binary: '/fixture/infinitary-axi', call }),
    rounds, calls,
  };
}

function assertNoInviteOrSecret(result) {
  assert.doesNotMatch(JSON.stringify(result ?? null) ?? '', /invite|secret|token|password|pairing|credential/i);
}

test('one real relay routes DMs and a family room through real bridge journals, denies misroutes, pairs owners and revokes Alice',
  { timeout: 90_000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'pilot207-routing-'));
    let fixture;
    let updateId = 1;
    const homes = {
      'dm-a': await connectHome(root, 'dm-a', ['alice-dm-1']),
      'dm-b': await connectHome(root, 'dm-b'),
      family: await connectHome(root, 'family'),
    };
    const bridges = Object.fromEntries(Object.entries(homes).map(([agent, home]) => [agent, home.bridge]));
    const pairInvocations = [];
    const pair = async (...args) => {
      pairInvocations.push(args);
      assert.equal(args.length, 1, 'trusted pair receives only the selected agent');
      assert.ok(['dm-a', 'dm-b', 'family'].includes(args[0]));
    };
    const nextId = () => updateId++;
    const privateUpdate = (user, text, { chat = user, ...fields } = {}) => {
      const id = nextId();
      return { update_id: id, message: { message_id: 5000 + id, from: { id: user, is_bot: false },
        chat: { id: chat, type: 'private' }, date: 1_700_000_000, text, ...fields } };
    };
    const roomUpdate = (user, chatId, text, fields = {}) => {
      const id = nextId();
      return { update_id: id, message: { message_id: 5000 + id, from: { id: user, is_bot: false },
        chat: { id: chatId, type: 'supergroup' }, date: 1_700_000_000, text, ...fields } };
    };

    t.after(async () => {
      try { await fixture?.close(); } catch {}
      await rm(root, { force: true, recursive: true });
    });

    async function waitFor(check, description, timeout = 20_000) {
      const deadline = Date.now() + timeout;
      while (Date.now() < deadline) {
        if (await check()) return;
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
      const home = homes[agent];
      const callsBefore = { ...home.calls };
      const roundsBefore = home.rounds.length;
      const deliveriesBefore = fixture.deliveries.length;
      await fixture.update(raw);
      const expectedText = reply(agent, tag);
      await waitFor(() => home.rounds.length === roundsBefore + 1 &&
        fixture.deliveries.slice(deliveriesBefore).some(delivery =>
          delivery.chatId === String(chatId) && delivery.text === expectedText),
      `${agent} route ${tag} to chat ${chatId}`);
      // Positive barrier: the real relay polled, the worker asked the real bridge journal, and Telegram observed the reply.
      assert.equal(home.rounds.length, roundsBefore + 1, `one stock turn for ${tag}`);
      assert.equal(home.rounds[0].tag, tag);
      assert.match(home.rounds[0].you, new RegExp(`^PILOT207 quick question \\[route207:${agent}:${tag}\\]: ` +
        'What is 2 \\+ 2\\?\\n\\n\\[bridge207:[0-9a-f-]{36}\\]$'));
      assert.equal(home.rounds[0].reply?.text, expectedText);
      assert.equal(home.calls.converse, callsBefore.converse + 1, `one converse for ${tag}`);
      assert.ok(home.calls.thread >= callsBefore.thread + (pending ? 2 : 1), `status polled for ${tag}`);
      const matching = fixture.deliveries.slice(deliveriesBefore).filter(delivery =>
        delivery.chatId === String(chatId) && delivery.text === expectedText);
      assert.equal(matching.length, 1, `one reply delivery for ${tag}`);
      assert.deepEqual(matching[0], { chatId: String(chatId), text: expectedText });
      assertDeliveriesSanitized();
    }

    fixture = await startRoutingFixture(root, { bridges, pair });

    // DMs and all-wake family room for both users, with distinct tags and exact delivery chats.
    await expectRoute({ raw: privateUpdate(ALICE, 'PILOT207 route alice-dm-1'),
      agent: 'dm-a', tag: 'alice-dm-1', chatId: '101', pending: true });
    await expectRoute({ raw: privateUpdate(BOB, 'PILOT207 route bob-dm-1'),
      agent: 'dm-b', tag: 'bob-dm-1', chatId: '202' });
    await expectRoute({ raw: roomUpdate(ALICE, FAMILY_CHAT, 'PILOT207 route alice-fam-1'),
      agent: 'family', tag: 'alice-fam-1', chatId: '-1001' });
    await expectRoute({ raw: roomUpdate(BOB, FAMILY_CHAT, 'PILOT207 route bob-fam-1'),
      agent: 'family', tag: 'bob-fam-1', chatId: '-1001' });
    assert.deepEqual(homes['dm-a'].rounds.map(round => round.tag), ['alice-dm-1']);
    assert.deepEqual(homes['dm-b'].rounds.map(round => round.tag), ['bob-dm-1']);
    assert.deepEqual(homes.family.rounds.map(round => round.tag), ['bob-fam-1', 'alice-fam-1']);
    assertOnlyExpectedReplies([
      { chatId: '101', text: reply('dm-a', 'alice-dm-1') },
      { chatId: '202', text: reply('dm-b', 'bob-dm-1') },
      { chatId: '-1001', text: reply('family', 'alice-fam-1') },
      { chatId: '-1001', text: reply('family', 'bob-fam-1') },
    ]);

    // Duplicate Telegram update ID adds no turn or delivery; a later valid update is the positive barrier.
    const duplicateRaw = privateUpdate(ALICE, 'PILOT207 route alice-dup');
    await expectRoute({ raw: duplicateRaw, agent: 'dm-a', tag: 'alice-dup', chatId: '101' });
    const duplicateConverse = homes['dm-a'].calls.converse;
    await fixture.update(structuredClone(duplicateRaw));
    await expectRoute({ raw: privateUpdate(ALICE, 'PILOT207 route alice-after-dup'),
      agent: 'dm-a', tag: 'alice-after-dup', chatId: '101' });
    assert.equal(homes['dm-a'].rounds.filter(round => round.tag === 'alice-dup').length, 1);
    assert.equal(fixture.deliveries.filter(delivery =>
      delivery.chatId === '101' && delivery.text === reply('dm-a', 'alice-dup')).length, 1);
    assert.equal(homes['dm-a'].calls.converse, duplicateConverse + 1);

    // Owner-based pairing only; denied requests never reach the trusted callback and return no invite or secret.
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

    // Unknown/wrong private chat, wrong room, non-member, forwards, malformed text and prompt injection: no home call.
    const deniedTags = ['unlinked-one', 'wrong-private', 'wrong-room', 'nonmember', 'forwarded-fam', 'forwarded-dm',
      'BadTag', 'bad_tag', '-leading', 'inject', 'BadFam'];
    const deniedBefore = Object.fromEntries(Object.entries(homes).map(([agent, home]) => [agent, {
      converse: home.calls.converse, thread: home.calls.thread, rounds: home.rounds.length,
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
    await expectRoute({ raw: privateUpdate(ALICE, 'PILOT207 route alice-barrier-1'),
      agent: 'dm-a', tag: 'alice-barrier-1', chatId: '101' });
    assert.equal(homes['dm-a'].calls.converse, deniedBefore['dm-a'].converse + 1);
    assert.equal(homes['dm-a'].calls.thread, deniedBefore['dm-a'].thread + 1);
    assert.equal(homes['dm-a'].rounds.length, deniedBefore['dm-a'].rounds + 1);
    assert.equal(homes['dm-a'].rounds[0].tag, 'alice-barrier-1');
    for (const agent of ['dm-b', 'family']) {
      assert.equal(homes[agent].calls.converse, deniedBefore[agent].converse, `${agent} got no denied write`);
      assert.equal(homes[agent].calls.thread, deniedBefore[agent].thread, `${agent} got no denied read`);
      assert.equal(homes[agent].rounds.length, deniedBefore[agent].rounds);
    }
    for (const home of Object.values(homes)) {
      assert.ok(home.rounds.every(round => !deniedTags.includes(round.tag)), 'no denied tag reached a home');
    }
    for (const delivery of fixture.deliveries) {
      assert.ok(deniedTags.every(tag => !delivery.text.includes(tag)), 'no denied tag was delivered');
    }

    // Operator restart on the same root after revoking Alice; Bob and the persistent bridge journals are unchanged.
    await fixture.close();
    fixture = await startRoutingFixture(root, { bridges, revoked: true, pair });
    const revokedBefore = Object.fromEntries(Object.entries(homes).map(([agent, home]) => [agent, {
      converse: home.calls.converse, thread: home.calls.thread, rounds: home.rounds.length,
    }]));
    await fixture.update(privateUpdate(ALICE, 'PILOT207 route alice-revoked-dm-1'));
    await fixture.update(roomUpdate(ALICE, FAMILY_CHAT, 'PILOT207 route alice-revoked-fam-1'));
    await expectRoute({ raw: privateUpdate(BOB, 'PILOT207 route bob-after-revoke-dm'),
      agent: 'dm-b', tag: 'bob-after-revoke-dm', chatId: '202' });
    await expectRoute({ raw: roomUpdate(BOB, FAMILY_CHAT, 'PILOT207 route bob-after-revoke-fam'),
      agent: 'family', tag: 'bob-after-revoke-fam', chatId: '-1001' });
    assert.equal(homes['dm-a'].calls.converse, revokedBefore['dm-a'].converse);
    assert.equal(homes['dm-a'].calls.thread, revokedBefore['dm-a'].thread);
    assert.equal(homes['dm-a'].rounds.length, revokedBefore['dm-a'].rounds);
    assert.equal(homes['dm-b'].calls.converse, revokedBefore['dm-b'].converse + 1);
    assert.equal(homes['dm-b'].rounds[0].tag, 'bob-after-revoke-dm');
    assert.equal(homes.family.calls.converse, revokedBefore.family.converse + 1);
    assert.equal(homes.family.rounds[0].tag, 'bob-after-revoke-fam');
    for (const home of Object.values(homes)) {
      assert.ok(home.rounds.every(round => !round.tag.startsWith('alice-revoked-')), 'no revoked Alice tag reached a home');
    }
    for (const delivery of fixture.deliveries) {
      assert.ok(!delivery.text.includes('alice-revoked-'), 'no revoked Alice reply was delivered');
    }
    assertOnlyExpectedReplies([
      { chatId: '202', text: reply('dm-b', 'bob-after-revoke-dm') },
      { chatId: '-1001', text: reply('family', 'bob-after-revoke-fam') },
    ]);
    assertDeliveriesSanitized();

    // Revoked Alice has no browser owner to pair; Bob still pairs, and cross-home pairing remains refused.
    const revokedPairBefore = pairInvocations.length;
    for (const requestedAgent of ['dm-a', 'dm-b', 'family']) {
      const result = await fixture.pairDevice('alice', requestedAgent);
      assert.equal(pairInvocations.length, revokedPairBefore, `revoked Alice pairing refused for ${requestedAgent}`);
      assertNoInviteOrSecret(result);
    }
    const cross = await fixture.pairDevice('bob', 'dm-a');
    assert.equal(pairInvocations.length, revokedPairBefore);
    assertNoInviteOrSecret(cross);
    const bobPair = await fixture.pairDevice('bob', 'dm-b');
    assert.equal(pairInvocations.length, revokedPairBefore + 1);
    assert.deepEqual(pairInvocations.at(-1), ['dm-b']);
    assertNoInviteOrSecret(bobPair);
  });
