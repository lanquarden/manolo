import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { controller } from './service.mjs';
import { openVault } from './vault.mjs';
import { initiativePeer, outcomes } from './initiative.mjs';
import { openDeferred, proofBytes, acknowledgmentBytes } from './deferred.mjs';

const secret = () => randomBytes(32).toString('hex');
async function fixture(t, fault) {
  const dir = mkdtempSync(join(tmpdir(), 'controller-return-'));
  const homes = ['adult','adult','child','child'].map((kind,i) => ({ kind, home: `h${i}`, chat: `1234567${i}@s.whatsapp.net` }));
  const { home, chat } = homes[0];
  homes.push({ home:'shared', kind:'group', groups:[{ chat:'9@g.us', participants:[chat] }] });
  const keys = { assignments:secret(), auth:secret(), ledger:secret(), pseudonyms:secret(),
    homes:Object.fromEntries(homes.map(h => [h.home,secret()])) };
  const config = { mode:'stage', scope:{ sharedHome:'shared', familyGroup:'9@g.us' }, revision:'r1',
    account:'99999999@s.whatsapp.net', homes, keys, cutoff:100 };
  const ev = new EventEmitter(), sent = [];
  let c, refs, live = true, submits = 0;
  const opts = { config, dir, permitted: () => live, make: () => ({ ev, user: { id:config.account },
    connect: async () => ev.emit('connection.update',{connection:'open'}), destroy:async()=>{},
    async sendMessage(remoteJid, body) {
      sent.push([remoteJid, body.text]);
      if (fault === 'lost' && sent.length === 2) throw Error('ambiguous acceptance');
      const bad = fault === 'ack' && sent.length === 1 || fault === 'result' && sent.length === 2;
      return { key:{ remoteJid:bad ? homes[1].chat : remoteJid, fromMe:true, id:`provider-${sent.length}` } };
    } }), exchange: async () => { submits++; throw Error('unexpected synchronous fallback'); } };
  const stage = controller(opts);
  assert.equal(stage.deferred, undefined);
  for (const { handle } of stage.handle({ op:'review' }).approvals)
    assert.ok(stage.handle({ op:'change', expires:Date.now()+5000, input:{ handle, action:'pair' } }).changed);
  await stage.stop();
  const vault = openVault({ path:join(dir,'device.sqlite'), key:Buffer.from(keys.auth,'hex'), account:config.account });
  vault.state.creds.me = { id:config.account };
  await vault.saveCreds(); vault.close();
  const signer = generateKeyPairSync('ed25519'), authority = generateKeyPairSync('ed25519');
  const resultKey = randomBytes(32), peer = initiativePeer({ home, key:resultKey });
  const deferred = { homeKey:signer.publicKey, controllerKey:authority.privateKey, resultKey,
    dispatchFence(scope, start) {
      if (live && scope.refs.home === home && scope.refs.event === refs.event &&
          !(scope.phase === 'result' && fault === 'late')) start();
      if (scope.phase === 'result' && fault === 'promise-after-start') return Promise.resolve();
    },
    async admit(challenge) {
      refs = { home, event:challenge.event, binding:'binding-secret', generation:'generation-secret',
        thread:'thread-secret', audience:'audience-secret', initiative:'initiative-secret' };
      const signature = sign(null, acknowledgmentBytes(challenge, refs), signer.privateKey);
      if (fault === 'unsigned') signature.fill(0);
      return { refs, signature };
    },
    proveHome(challenge) {
      assert.deepEqual(challenge.refs, refs);
      assert.equal(challenge.code, 'vpn.down');
      if (fault === 'revoke') live = false;
      return sign(null, proofBytes(challenge), signer.privateKey);
    },
  };
  Object.assign(config, { mode:'private', privateChat:true, handoffConfirmed:true, probeHome:home, deferred:true });
  assert.throws(() => controller(opts));
  assert.throws(() => controller({ ...opts, deferred:{ ...deferred, dispatchFence:undefined } }));
  assert.throws(() => controller({ ...opts, deferred:{ ...deferred, homeKey:authority.publicKey } }));
  assert.throws(() => controller({ ...opts, deferred:{ ...deferred, resultKey:Buffer.from(keys.ledger,'hex') } }));
  const open = async () => { c = controller({ ...opts, deferred }); await c.start(); };
  await open();
  t.after(async () => { await c.stop(); rmSync(dir, { recursive:true, force:true }); });
  const emit = remoteJid => ev.emit('messages.upsert', { type:'notify', messages:[{
    key:{ remoteJid, id:'origin', fromMe:false }, message:{ conversation:'Please check my VPN.' },
    messageTimestamp:Math.floor(Date.now()/1000)+1,
  }] });
  emit(homes[1].chat); emit('9@g.us'); emit(chat); emit(chat);
  await tick();
  assert.equal(submits, 0);
  const exchange = request => c.deferred.release(request);
  const settle = () => peer.send({ phase:'result', refs, code:'vpn.down' }, exchange);
  const change = action => c.handle({ op:'change', expires:Date.now()+5000,
    input:{ handle:c.handle({op:'review'}).approvals[0].handle, action } }).changed;
  return { sent, refs, chat, peer, exchange, settle, change,
    otherHome:initiativePeer({ home:'h1', key:resultKey }),
    restart: async () => { await c.stop(); await open(); },
    receiver: () => openDeferred(home, config.revision, { path:join(dir,'sidecar.sqlite'),
      dispatchFence:deferred.dispatchFence, homeKey:signer.publicKey, controllerKey:authority.publicKey, proveHome:deferred.proveHome,
      controllerRoute:() => c.deferred.controllerRoute(),
      proveController:challenge => c.deferred.proveController(challenge), permitted:() => true, resultKey, exchange }),
    ledger: () => readFileSync(join(dir,'ledger.sqlite')) };
}

test('controller ties signed result to original private acknowledgment across restart', async t => {
  const f = await fixture(t);
  assert.equal(f.sent.length, 1);
  await f.restart();
  for (const field of Object.keys(f.refs)) {
    const refs = { ...f.refs, [field]:field === 'home' ? 'h1' : 'different' };
    await assert.rejects(f.peer.send({ phase:'result', refs, code:'vpn.down' }, f.exchange));
  }
  await assert.rejects(f.otherHome.send({ phase:'result', refs:{ ...f.refs, home:'h1' }, code:'vpn.down' }, f.exchange));
  await assert.rejects(f.peer.send({ phase:'result', refs:f.refs, code:'vpn.ok' }, f.exchange));
  const receiver = f.receiver();
  try { assert.equal(await receiver.settle(f.refs,'vpn.down'), 'sent'); } finally { receiver.close(); }
  await f.restart();
  await assert.rejects(f.settle());
  assert.deepEqual(f.sent.slice(1), [[f.chat, outcomes['vpn.down']]]);
  for (const value of [f.chat,'provider-1','provider-2','vpn.down',f.refs.audience,f.refs.initiative])
    assert.equal(f.ledger().includes(value), false);
});

test('controller refuses old mapping after unpair and new assignment', async t => {
  const f = await fixture(t);
  assert.ok(f.change('unpair'));
  await assert.rejects(f.settle());
  assert.ok(f.change('pair'));
  await f.restart();
  await assert.rejects(f.settle());
  assert.equal(f.sent.length, 1);
});
for (const fault of ['unsigned','ack','result','revoke','late','lost','promise-after-start']) test(`no release fallback after ${fault}`, async t => {
  const f = await fixture(t, fault);
  await assert.rejects(f.settle());
  await assert.rejects(f.settle());
  assert.equal(f.sent.length, fault === 'unsigned' ? 0 : ['result','lost','promise-after-start'].includes(fault) ? 2 : 1);
  if (fault !== 'revoke') await assert.rejects(f.restart());
});

test('controller mapping expires after five minutes without a policy write', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const f = await fixture(t);
  assert.equal(f.sent.length, 1);
  now += 300000;
  await assert.rejects(f.settle());
  assert.equal(f.sent.length, 1);
});
