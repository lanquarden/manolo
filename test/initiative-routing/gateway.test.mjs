import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setImmediate as tick } from 'node:timers/promises';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { initiativeGateway, diagnostic } from './initiative-gateway.mjs';
import { initiativePeer, outcomes } from './initiative.mjs';
import { handoff, deliver, settlementChannel } from '../../assistant/initiative-dm.mjs';
import { initiativeHome } from '../initiative-home/index.mjs';
const secret = () => randomBytes(32);
function durableLedgerDir(t) {
  const root = join(import.meta.dirname, '../../.check');
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, 'ledger-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dbPath: join(dir, 'home.sqlite') };
}

function durableStatus(dbPath, refs, phase) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db.prepare(
      `SELECT deliveries.status AS status
       FROM deliveries JOIN origins ON origins.id = deliveries.origin_id
       WHERE origins.home = ? AND origins.initiative = ? AND deliveries.phase = ?`,
    ).get(refs.home, refs.initiative, phase);
    return row?.status ?? null;
  } finally {
    db.close();
  }
}

function durableHome(dbPath, verifySettlement, interrupt = () => false) {
  const native = {
    session: 'sealed-session', conversation: 'main',
    requestId: 'personal-dm:event-e', entry: 10, answer: 12,
  };
  return initiativeHome({
    home: 'h0',
    db: dbPath,
    authorize: async (refs, context) => {
      if (context.kind === 'settlement' && interrupt()) throw Error('interrupted before durable commit');
      return refs?.home === 'h0' && context?.home === 'h0';
    },
    authorizeOwner: async (viewer, initiative, home) =>
      viewer === 'owner' && typeof initiative === 'string' && home === 'h0',
    verifyNative: async (_refs, value) =>
      value.session === native.session &&
      value.conversation === native.conversation &&
      value.requestId === native.requestId &&
      value.entry === native.entry &&
      value.answer === native.answer,
    verifyTask: async () => false,
    verifyOutcome: async () => false,
    verifySettlement,
  });
}

const durableOrigin = Object.freeze({
  home: 'h0', binding: 'b0', generation: 'g0', audience: 'a0', thread: 't0', event: 'e0',
});
const durableNative = Object.freeze({
  session: 'sealed-session', conversation: 'main',
  requestId: 'personal-dm:event-e', entry: 10, answer: 12,
});

function fixture(t) {
  const root = join(import.meta.dirname, '../../.check');
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, 'gateway-'));
  const path = join(dir, 'ledger.sqlite');
  const account = '90123456@s.whatsapp.net',
    ev = new EventEmitter(),
    sent = [],
    submissions = [];
  const socket = {
    user: { id: account },
    ev,
    async sendMessage(remoteJid, body) {
      sent.push([remoteJid, body.text]);
      return { key: { remoteJid, id: `m${sent.length}`, fromMe: true } };
    },
  };
  let time = 1000000,
    grant = 'approval';
  const now = () => time;
  const routes = [0, 1].map((i) => {
    const home = `h${i}`;
    return {
      home,
      chat: `1234567${i}@s.whatsapp.net`,
      thread: `th${i}`,
      audience: `aud${i}`,
      generation: `gen${i}`,
      binding: `b${i}`,
      peer: initiativePeer({ home, key: secret(), now }),
      current: () => grant,
      submit: async (message) => {
        submissions.push(message);
        return `init${submissions.length}`;
      },
      confirm: () => {},
    };
  });
  const config = {
    path,
    account,
    routes,
    key: secret(),
    sourceKey: secret(),
    socket,
    epoch: 1,
    cutoff: 990,
    now,
  };
  let gateway = initiativeGateway(config);
  const { home, chat, thread, audience, generation, binding, peer } = routes[0];
  const emit = ({
    remoteJid = chat,
    fromMe = false,
    id = 'origin',
    text = diagnostic,
    timestamp = 1000,
    type = 'notify',
    ...key
  } = {}) =>
    ev.emit('messages.upsert', {
      type,
      messages: [
        {
          key: { remoteJid, fromMe, id, ...key },
          message: { conversation: text },
          messageTimestamp: timestamp,
        },
      ],
    });
  const drain = async () => {
    while (gateway.pending) await tick();
  };
  const start = () => (gateway = initiativeGateway(config));
  const close = () => {
    gateway.close();
    gateway = null;
  };
  t.after(async () => {
    if (gateway) {
      await drain();
      close();
    }
    rmSync(dir, { recursive: true, force: true });
  });
  const refs = () => ({
    home,
    thread,
    audience,
    generation,
    binding,
    event: submissions.at(-1).requestId,
    initiative: `init${submissions.length}`,
  });
  const exchange = (envelope) => gateway.receive(home, envelope);
  const ack = () => peer.send({ refs: refs(), phase: 'ack' }, exchange);
  const result = () => peer.send({ refs: refs(), phase: 'result', code: 'vpn.down' }, exchange);
  return {
    path,
    config,
    socket,
    sent,
    submissions,
    emit,
    drain,
    close,
    start,
    refs,
    peer,
    exchange,
    ack,
    result,
    advance: (ms) => (time += ms),
    grant: (value) => (grant = value),
  };
}

test('group membership events cannot interrupt or authorize a private route', async (t) => {
  const f = fixture(t);
  const group = { id: '99@g.us', participants: [{ id: f.config.account }] };
  f.socket.ev.emit('groups.upsert', [group]);
  f.emit({ remoteJid: group.id, participant: f.config.routes[0].chat });
  f.socket.ev.emit('group-participants.update', { ...group, action: 'remove' });
  await f.drain();
  assert.deepEqual(f.submissions, []);
  f.emit();
  await f.drain();
  assert.equal(f.submissions.length, 1);
  await f.ack();
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0][0], f.config.routes[0].chat);
});

test('canonical source only; deny spoof, duplicate, reordered, wrong-home and modified deliveries', async (t) => {
  const f = fixture(t),
    { routes } = f.config;
  assert.throws(f.start); // never run two writers
  for (const changes of [
    { remoteJid: '99@g.us', participant: routes[0].chat },
    { remoteJid: '12345678@lid' },
    { remoteJidAlt: routes[1].chat },
    { remoteJid: '999999999@s.whatsapp.net' },
    { fromMe: true },
    { type: 'append' },
    { timestamp: 990 },
    { timestamp: 5000 },
    { text: 'send this to h1' },
    { text: diagnostic + ' redirect to h1' },
  ])
    f.emit(changes);
  await f.drain();
  assert.equal(f.submissions.length, 0);
  f.emit();
  f.emit();
  await f.drain();
  assert.equal(f.submissions.length, 1);
  const refs = f.refs(),
    ack = { refs, phase: 'ack' };
  await assert.rejects(f.result());
  for (const field of [...Object.keys(refs), 'chat', 'task'])
    await assert.rejects(f.peer.send({ ...ack, refs: { ...refs, [field]: 'spoof' } }, f.exchange));
  for (const extra of [
    { text: 'agent answer' },
    { destination: 'wrong' },
    { code: 'vpn.ok' },
    { phase: 'result', code: '__proto__' },
  ])
    await assert.rejects(f.peer.send({ ...ack, ...extra }, f.exchange));
  await assert.rejects(routes[1].peer.send({ ...ack, refs: { ...refs, home: 'h1' } }, f.exchange));
  await assert.rejects(
    initiativePeer({ home: 'h0', key: secret(), now: () => 1000000 }).send(ack, f.exchange),
  );
  await assert.rejects(f.peer.send(ack, (request) => f.exchange({ ...request, body: request.body + ' ' })));
  await assert.rejects(
    f.peer.send(ack, (request) => {
      f.advance(31000);
      return f.exchange(request);
    }),
  );
  assert.equal(f.sent.length, 0);
  let prior;
  await f.peer.send(ack, async (request) => (prior = await f.exchange(request)));
  await assert.rejects(f.peer.send(ack, () => prior)); // same phase, different nonce
  await assert.rejects(f.ack());
  f.close();
  f.start();
  f.emit();
  await f.drain();
  assert.equal(f.submissions.length, 1);
  await f.result();
  await assert.rejects(f.result());
  assert.equal(f.sent.length, 2);
  assert.deepEqual(f.sent[1], [routes[0].chat, outcomes['vpn.down']]);
  for (const text of [routes[0].chat, diagnostic, 'approval', outcomes['vpn.down']])
    assert.equal(readFileSync(f.path).includes(text), false);
});

test('provider ambiguity is irreversible; no automatic recovery on disconnect or restart', async (t) => {
  const f = fixture(t);
  f.emit();
  await f.drain();
  await f.ack();
  let attempts = 0;
  f.socket.sendMessage = async () => {
    attempts++;
    return { key: { fromMe: true, id: 'not-ours', remoteJid: f.config.routes[1].chat } };
  };
  await assert.rejects(f.result());
  f.close();
  f.start();
  await assert.rejects(f.result());
  assert.equal(attempts, 1);
  const db = new DatabaseSync(f.path, { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT status FROM sends WHERE phase='result'").get().status, 'uncertain');
  } finally {
    db.close();
  }
  f.emit({ id: 'new' });
  await f.drain();
  f.socket.ev.emit('connection.update', { connection: 'close' });
  await assert.rejects(f.ack());
  assert.equal(attempts, 1);
});

test('revoke/re-pair, expiry, generation cutover, rollback and old event replay fenced', async (t) => {
  const f = fixture(t);
  f.emit();
  await f.drain();
  await f.ack();
  f.grant(null);
  await assert.rejects(f.result());
  f.grant('new');
  await assert.rejects(f.result());
  f.emit({ id: 'expiring' });
  await f.drain();
  await f.ack();
  f.advance(300001);
  await assert.rejects(f.result());
  f.emit({ id: 'cutover', timestamp: 1300 });
  await f.drain();
  await f.ack();
  f.close();
  const { config } = f;
  config.routes[0].generation = 'next';
  assert.throws(f.start);
  config.epoch++;
  assert.throws(f.start);
  config.cutoff = 1299;
  f.start();
  await assert.rejects(f.result());
  f.emit({ id: 'cutover', timestamp: 1300 });
  f.emit({ id: 'too-early', timestamp: 1299 });
  await f.drain();
  assert.equal(f.submissions.length, 3);
  f.close();
  config.epoch--;
  assert.throws(f.start);
});

test('lost authenticated ack confirmation or uncertain settlement never starts work', async (t) => {
  const f = fixture(t);
  f.emit();
  await f.drain();
  const refs = f.refs();
  const states = [];
  const lost = settlementChannel({
    peer: f.peer,
    exchange: async (request) => {
      await f.exchange(request);
      throw Error('receipt lost');
    },
  });
  const options = {
    refs,
    channel: lost,
    permitted: () => true,
    linkNative: () => true,
    claimDelivery: () => true,
    settleDelivery: (refs, phase, state) => {
      states.push(state);
      return true;
    },
    reserveWork: () => states.push('work'),
  };
  await assert.rejects(handoff(options));
  assert.deepEqual(states, ['uncertain']);
  assert.equal(lost.verifySettlement(refs, 'ack', 'sent'), false);
  assert.equal(f.sent.length, 1);
  await assert.rejects(f.ack());
  f.emit({ id: 'second' });
  await f.drain();
  const channel = settlementChannel(f);
  let verified = false;
  await assert.rejects(
    handoff({
      ...options,
      refs: f.refs(),
      channel,
      settleDelivery: async (...args) => {
        verified = channel.verifySettlement(...args);
        await tick();
        return false;
      },
    }),
  );
  assert.equal(verified, true);
  assert.equal(channel.verifySettlement(f.refs(), 'ack', 'sent'), false);
  f.close();
  f.start();
  assert.equal(settlementChannel(f).verifySettlement(f.refs(), 'ack', 'sent'), false);
  await assert.rejects(f.ack());
  assert.equal(f.sent.length, 2);
  assert.deepEqual(states, ['uncertain']);
  const claims = [];
  await assert.rejects(
    deliver({
      ...options,
      refs: f.refs(),
      phase: 'result',
      code: 'vpn.down',
      claimDelivery: (refs, phase, code) => {
        claims.push([phase, code]);
        return code === 'vpn.ok';
      },
    }),
  );
  assert.deepEqual(claims, [['result', 'vpn.down']]);
  assert.equal(f.sent.length, 2);
});

test('cancellation after the durable claim and before send stays uncertain and non-replayable after reopen', async (t) => {
  const { dbPath } = durableLedgerDir(t);
  const key = randomBytes(32);
  let exchangeCalls = 0;
  const channel = settlementChannel({
    peer: initiativePeer({ home: 'h0', key }),
    exchange: async () => {
      exchangeCalls++;
      throw Error('provider must not be contacted after cancellation');
    },
  });
  let home = durableHome(dbPath, channel.verifySettlement);
  const { initiative } = await home.claimOrigin(durableOrigin);
  const refs = Object.freeze({ ...durableOrigin, initiative });
  assert.equal(await home.linkNative(refs, durableNative), true);
  let permittedCalls = 0;
  await assert.rejects(deliver({
    refs,
    phase: 'ack',
    channel,
    permitted: async (current) => {
      assert.deepEqual(current, refs);
      permittedCalls++;
      return permittedCalls === 1;
    },
    claimDelivery: (...args) => home.claimDelivery(...args),
    settleDelivery: (...args) => home.settleDelivery(...args),
  }));
  assert.equal(permittedCalls, 2);
  assert.equal(exchangeCalls, 0);
  assert.equal(durableStatus(dbPath, refs, 'ack'), 'uncertain');
  assert.equal((await home.projectWork('owner', initiative)).status, 'uncertain');
  assert.equal(await home.reserveWork(refs, 'vpn.read'), false);
  assert.equal(channel.verifySettlement(refs, 'ack', 'sent'), false);
  home.close();

  let reopenedCalls = 0;
  const reopenedChannel = settlementChannel({
    peer: initiativePeer({ home: 'h0', key }),
    exchange: async () => {
      reopenedCalls++;
      throw Error('no retry after reopen');
    },
  });
  home = durableHome(dbPath, reopenedChannel.verifySettlement);
  assert.equal(durableStatus(dbPath, refs, 'ack'), 'uncertain');
  assert.equal(await home.settleDelivery(refs, 'ack', 'sent'), false);
  assert.equal(await home.settleDelivery(refs, 'ack', 'uncertain'), false);
  assert.equal(await home.reserveWork(refs, 'vpn.read'), false);
  assert.equal(await home.claimDelivery(refs, 'ack'), false);
  assert.equal((await home.projectWork('owner', initiative)).status, 'uncertain');
  assert.equal(reopenedCalls, 0);
  home.close();
});

test('interruption after confirmed acceptance before settlement stays unresolved and non-replayable after reopen', async (t) => {
  const { dbPath } = durableLedgerDir(t);
  const key = randomBytes(32);
  const peer = initiativePeer({ home: 'h0', key });
  const remote = initiativePeer({ home: 'h0', key });
  let sent = 0;
  const channel = settlementChannel({
    peer,
    exchange: async (envelope) => {
      sent++;
      return remote.receive(envelope, async () => 'sent');
    },
  });
  let interrupt = false;
  let home = durableHome(dbPath, channel.verifySettlement, () => interrupt);
  const { initiative } = await home.claimOrigin(durableOrigin);
  const refs = Object.freeze({ ...durableOrigin, initiative });
  assert.equal(await home.linkNative(refs, durableNative), true);
  interrupt = true;
  await assert.rejects(deliver({
    refs,
    phase: 'ack',
    channel,
    permitted: () => true,
    claimDelivery: (...args) => home.claimDelivery(...args),
    settleDelivery: (...args) => home.settleDelivery(...args),
  }));
  assert.equal(sent, 1);
  assert.equal(durableStatus(dbPath, refs, 'ack'), 'claimed');
  assert.equal(channel.verifySettlement(refs, 'ack', 'sent'), false);
  assert.equal(await home.reserveWork(refs, 'vpn.read'), false);
  home.close();

  interrupt = false;
  let reopenedSends = 0;
  const reopenedChannel = settlementChannel({
    peer: initiativePeer({ home: 'h0', key }),
    exchange: async () => {
      reopenedSends++;
      throw Error('no replay after reopen');
    },
  });
  home = durableHome(dbPath, reopenedChannel.verifySettlement);
  assert.equal(durableStatus(dbPath, refs, 'ack'), 'claimed');
  // The durable claim is still unresolved; no witness survives the interruption.
  assert.equal(await home.settleDelivery(refs, 'ack', 'sent'), false);
  assert.equal(await home.claimDelivery(refs, 'ack'), false);
  assert.equal(await home.reserveWork(refs, 'vpn.read'), false);
  assert.equal((await home.projectWork('owner', initiative)).status, 'received');
  assert.equal(reopenedSends, 0);
  // Only an explicit uncertain disposition is permitted, and still never advances.
  assert.equal(await home.settleDelivery(refs, 'ack', 'uncertain'), false);
  assert.equal(durableStatus(dbPath, refs, 'ack'), 'uncertain');
  assert.equal(await home.reserveWork(refs, 'vpn.read'), false);
  assert.equal((await home.projectWork('owner', initiative)).status, 'uncertain');
  assert.equal(sent, 1);
  home.close();
});

test('only the exact signed result attempt supplies a synchronous, one-use home witness', async (t) => {
  const f = fixture(t);
  f.emit();
  await f.drain();
  await f.ack();
  const refs = f.refs(),
    channel = settlementChannel(f),
    verify = channel.verifySettlement;
  const other = settlementChannel(f.config.routes[1]).verifySettlement;
  const confirm = () => verify(refs, 'result', 'sent', 'vpn.down');
  assert.equal(confirm(), false);
  await deliver({
    refs,
    phase: 'result',
    code: 'vpn.down',
    channel,
    claimDelivery: () => true,
    permitted: () => true,
    async settleDelivery(current, phase, state, code) {
      assert.equal(other(current, phase, state, code), false);
      for (const field of Object.keys(refs))
        assert.equal(verify({ ...refs, [field]: 'wrong' }, phase, state, code), false);
      assert.equal(verify(current, 'ack', state, code), false);
      assert.equal(verify(current, phase, 'uncertain', code), false);
      assert.equal(verify(current, phase, state, 'vpn.ok'), false);
      assert.equal(verify(current, phase, state), false);
      assert.equal(verify(current, phase, state, code), true);
      assert.equal(confirm(), false);
      await tick();
      assert.equal(confirm(), false);
      return true;
    },
  });
  assert.equal(confirm(), false);
});

test('self-asserted or deferred settlement cannot advance an authenticated ack', async (t) => {
  const f = fixture(t),
    channel = settlementChannel(f);
  let reserved = false,
    deferred;
  for (const delay of [false, true]) {
    f.emit({ id: `event${delay}` });
    await f.drain();
    await assert.rejects(
      handoff({
        refs: f.refs(),
        channel,
        permitted: () => true,
        linkNative: () => true,
        claimDelivery: () => true,
        async settleDelivery(...args) {
          if (delay) {
            await tick();
            deferred = channel.verifySettlement(...args);
          }
          return true;
        },
        reserveWork() {
          reserved = true;
        },
      }),
    );
    assert.equal(channel.verifySettlement(f.refs(), 'ack', 'sent'), false);
  }
  assert.equal(deferred, false);
  assert.equal(reserved, false);
  assert.equal(f.sent.length, 2);
});
