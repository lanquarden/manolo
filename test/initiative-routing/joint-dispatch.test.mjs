// No phone, provider, credentials, channel or live grant. Exercise both real
// dispatch guards with local SQLite policy and an in-process fake transport.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual as same } from 'node:util';
import { acknowledgmentBytes, controllerReturns, openDeferred, proofBytes } from '../../bridge/deferred.mjs';
import { openLedger } from '../../bridge/ledger.mjs';
import { outcomes } from '../../bridge/initiative.mjs';
import { deliverDeferred, settlementChannel } from '../../assistant/initiative-dm.mjs';
import { initiativeHome } from '../initiative-home/index.mjs';
import { jointAuthority, pinDispatch } from './joint-authority.mjs';

async function fixture(t, fault = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'joint-'));
  const path = join(dir, 'home.sqlite'), resultPath = join(dir, 'receiver.sqlite');
  const db = new DatabaseSync(path);
  const homeKey = generateKeyPairSync('ed25519'), controllerKey = generateKeyPairSync('ed25519');
  const resultKey = randomBytes(32), key = randomBytes(32);
  const home = 'homeA', chat = 'recipientA', account = 'accountA', revision = 'rev1', grant = 'route1';
  const sent = [];
  const open = () => openLedger({ path:join(dir, 'controller.sqlite'), key, deferred:true });
  let controllerLedger = open(), ledger, receiver, authority, controller;
  t.after(() => {
    receiver?.close(); controllerLedger.close(); authority?.close(); ledger?.close(); db.close();
    rmSync(dir, { recursive:true, force:true });
  });
  const event = controllerLedger.claim({ chat, sender:chat, id:'one' });
  assert.ok(controllerLedger.mark(event, 'submitted'));
  const origin = { home, binding:'dm1', generation:'dmGen1', audience:'adultA', thread:'privateA', event };
  const native = { session:'channel1', conversation:'main', requestId:`personal-dm:${event}`, entry:1, answer:2 };
  const route = { home, account, recipient:chat, routeGeneration:grant, revision };
  let refs, pin, task, evidence;
  const current = d => JSON.parse(d.prepare('SELECT policy FROM live').get().policy);
  const permitted = async r => same(r, refs) && same(current(db), pin);
  const channel = settlementChannel({ peer:{ send: delivery => receiver.settle(delivery.refs, delivery.code) } });
  let ackWitness = false;
  const openHome = () => initiativeHome({ home, db:path,
    authorize: r => r.initiative ? permitted(r) : same(r, origin), authorizeOwner: () => false,
    verifySettlement(...args) {
      if (args[1] !== 'ack') return channel.verifySettlement(...args);
      if (!ackWitness || !same(args, [refs,'ack','sent'])) return false;
      ackWitness = false;
      return true;
    },
    verifyNative: (r, n) => same(n, native) && permitted(r),
    verifyTask: (r, v) => same(task, v) && permitted(r),
    verifyOutcome: (r, v, code, e) => same(task, v) && code === 'vpn.down' && same(evidence, e) && permitted(r),
    resolveAction(r, n, intent) {
      if (same(r, refs) && same(n, native) && intent === pin.operation && same(current(db), pin))
        return { key:pin.key, target:pin.target, revision:pin.authorityGeneration };
    },
  });
  ledger = openHome();
  refs = { ...origin, ...await ledger.claimOrigin(origin) };
  pin = { refs, owner:'ownerA', operation:'vpn.read', key:'action1', target:'grid1', operator:'operator1',
    authorityGeneration:'auth1', channel:native.session, recipient:chat, account, routeGeneration:grant, revision };
  Object.assign(pin, fault.policy);
  Object.assign(route, fault.policy);
  db.exec('CREATE TABLE live(policy TEXT NOT NULL)');
  const store = p => db.prepare('UPDATE live SET policy=?').run(JSON.stringify(p));
  db.prepare('INSERT INTO live VALUES(?)').run(JSON.stringify(pin));
  pinDispatch(db, pin);
  assert.ok(await ledger.linkNative(refs, native));
  assert.ok(await ledger.claimDelivery(refs, 'ack'));
  const status = phase => db.prepare('SELECT status FROM deliveries WHERE phase=?').get(phase)?.status;
  function connect() {
    authority = jointAuthority(path, current, () => route, resultKey);
    function fence(scope, start) {
      if (fault.at === `${scope.phase}:${scope.boundary}`) fault.change({ store, pin, route });
      if (fault.swap === `${scope.phase}:${scope.boundary}`) scope = { ...scope, route:'0'.repeat(64) };
      authority.dispatchFence(scope, start);
    }
    function prove(boundary) {
      return async ({ role, ...scope }) => {
        assert.equal(role, 'home');
        await authority.prove({ ...scope, phase:'result', boundary }, async () =>
          await ledger.readVerifiedOutcome(scope.refs) === scope.code);
        return sign(null, proofBytes({ role, ...scope }), homeKey.privateKey);
      };
    }
    controller = controllerReturns({ home, chat, account: fault.account ?? account, revision, cutoff:1, ledger:controllerLedger,
      current: () => grant, block() {},
      async send(text) {
        sent.push(text);
        if (fault.lost) throw Error('ambiguous synthetic response');
        return { fromMe:true, remoteJid:chat, id:'response' };
      },
      adapters:{ homeKey:homeKey.publicKey, controllerKey:controllerKey.privateKey, resultKey,
        dispatchFence:fence, proveHome:prove('provider'),
        async admit(c) {
          await authority.prove({ refs, revision, route:c.route, issued:c.issued, nonce:c.nonce, phase:'ack', boundary:'provider' },
            () => permitted(refs));
          return { refs, signature:sign(null, acknowledgmentBytes(c, refs), homeKey.privateKey) };
        } },
    });
    receiver = openDeferred(home, revision, { path:resultPath, homeKey:homeKey.publicKey,
      controllerKey:controllerKey.publicKey, resultKey, proveHome:prove('exchange'),
      controllerRoute:controller.controllerRoute, proveController:controller.proveController, dispatchFence:fence, permitted:() => true,
      exchange:envelope => controller.release(envelope) });
  }
  connect();
  const restart = () => {
    receiver.close(); authority.close(); controllerLedger.close(); ledger.close();
    controllerLedger = open(); ledger = openHome(); connect();
  };
  async function ack() {
    try {
      const a = await controller.prepare(event, { conversation:'main', sender:'sender' }, grant);
      const id = await a.submit(async () => { sent.push(a.text); return 'ack1'; });
      a.commit(id);
      ackWitness = true;
      assert.ok(await ledger.settleDelivery(refs, 'ack', 'sent'));
    } catch (error) {
      controllerLedger.mark(event, 'uncertain');
      await ledger.settleDelivery(refs, 'ack', 'uncertain');
      throw error;
    }
  }
  async function work() {
    assert.deepEqual((await Promise.all([1,2].map(() => ledger.reserveWork(refs, 'vpn.read')))).sort(), [false,true]);
    const hash = createHash('sha256').update(JSON.stringify(refs)).digest('hex');
    task = { session:pin.operator, grid:pin.target, conversation:'main', generation:pin.authorityGeneration,
      request:`manolo:grid:${pin.authorityGeneration}:${hash}` };
    assert.ok(await ledger.linkTask(refs, task));
    evidence = { session:task.session, conversation:'main', requestId:task.request, entry:4, answer:5 };
  }
  const result = () => ledger.recordOutcome(refs, 'vpn.down', evidence);
  const release = () => deliverDeferred({ ...ledger, refs, channel, permitted });
  return { ack, work, result, release, sent, status, restart, pin, store,
    retry: () => receiver.settle(refs, 'vpn.down'), blocked: () => controllerLedger.unresolved() };
}

test('joint: restart before delayed result, race continuations, settle once and reject replay', async t => {
  const f = await fixture(t);
  await f.ack(); await f.work(); f.restart();
  assert.ok(await f.result());
  assert.equal(await f.result(), false);
  const attempts = await Promise.allSettled([f.release(), f.release()]);
  assert.equal(attempts.filter(a => a.status === 'fulfilled').length, 1, attempts[0].reason?.stack);
  f.restart();
  await assert.rejects(f.release()); await assert.rejects(f.retry());
  assert.equal(f.status('result'), 'sent');
  assert.deepEqual(f.sent.slice(1), [outcomes['vpn.down']]);
  assert.equal(f.blocked(), 0);
});

for (const field of ['operation','owner','key','target','operator','authorityGeneration','channel',
  'recipient','account','routeGeneration','revision','binding','generation','home','audience','thread','event','initiative']) {
  test(`joint: missing ${field} denies ack; committed change at provider quarantines result`, async t => {
    function change({ store, pin }, remove) {
      const p = structuredClone(pin);
      const record = Object.hasOwn(p, field) ? p : p.refs;
      if (remove) delete record[field];
      else record[field] = 'replacement';
      store(p);
    }
    // Independent of the data_version race fence: start the proof with the
    // field already absent. No commit occurs during this attempt.
    const missing = await fixture(t);
    change(missing, true);
    await assert.rejects(missing.ack());
    assert.equal(missing.sent.length, 0);
    const a = await fixture(t, { at:'ack:provider', change: x => change(x, true) });
    await assert.rejects(a.ack());
    assert.equal(a.status('ack'), 'uncertain');
    assert.equal(a.blocked(), 1);
    assert.equal(a.sent.length, 0);
    const b = await fixture(t, { at:'result:provider', change });
    await b.ack(); await b.work(); assert.ok(await b.result());
    await assert.rejects(b.release());
    assert.equal(b.status('result'), 'uncertain');
    assert.equal(b.blocked(), 1);
    b.store(b.pin); b.restart();
    await assert.rejects(b.release()); await assert.rejects(b.retry());
    assert.equal(b.blocked(), 1);
    assert.equal(b.sent.length, 1);
  });
}

for (const at of ['result:exchange', 'result:provider']) {
  test(`joint: controller recipient changes independently at ${at}`, async t => {
    const f = await fixture(t, { at, change({ route }) { route.recipient = 'another'; } });
    await f.ack(); await f.work(); assert.ok(await f.result());
    await assert.rejects(f.release());
    assert.equal(f.status('result'), 'uncertain');
    assert.equal(f.sent.length, 1);
    assert.equal(f.blocked(), at === 'result:provider' ? 1 : 0);
  });
}

test('joint: committed revoke and restore between proof and exchange invalidates the snapshot', async t => {
  const f = await fixture(t, { at:'result:exchange', change({ store, pin }) {
    store({ ...pin, owner:null }); store(pin);
  } });
  await f.ack(); await f.work(); assert.ok(await f.result());
  await assert.rejects(f.release());
  assert.equal(f.status('result'), 'uncertain');
  assert.equal(f.sent.length, 1);
});

test('joint: ambiguous provider acceptance is blocked across reopen', async t => {
  const f = await fixture(t, { lost:true });
  await f.ack(); await f.work(); assert.ok(await f.result());
  await assert.rejects(f.release()); f.restart();
  assert.equal(f.status('result'), 'uncertain');
  assert.equal(f.blocked(), 1);
  await assert.rejects(f.release()); await assert.rejects(f.retry());
  assert.equal(f.sent.length, 2);
});

for (const [label, fault] of [
  ['recipient', { policy:{ recipient:'different-recipient' } }],
  ['account', { account:'other-account' }],
  ['assignment generation', { policy:{ routeGeneration:'other-generation' } }],
]) test(`joint: trusted controller disagrees with matching policy and route: ${label}`, async t => {
  const f = await fixture(t, fault);
  await assert.rejects(f.ack());
  assert.deepEqual(f.sent, []);
  assert.equal(f.status('ack'), 'uncertain');
});

test('joint: policy ABA before first deferred proof survives restart and denies release', async t => {
  const f = await fixture(t);
  await f.ack(); await f.work(); assert.ok(await f.result());
  f.store({ ...f.pin, owner:null }); f.store(f.pin);
  f.restart();
  await assert.rejects(f.release());
  assert.equal(f.status('result'), 'uncertain');
  assert.equal(f.sent.length, 1);
  await assert.rejects(f.retry());
});

for (const swap of ['ack:provider','result:exchange','result:provider']) {
  test(`joint: route commitment replacement after proof denies ${swap}`, async t => {
    const f = await fixture(t, { swap });
    if (swap === 'ack:provider') {
      await assert.rejects(f.ack());
      assert.equal(f.sent.length, 0);
      return;
    }
    await f.ack(); await f.work(); assert.ok(await f.result());
    await assert.rejects(f.release());
    assert.equal(f.status('result'), 'uncertain');
    assert.equal(f.sent.length, 1);
  });
}
