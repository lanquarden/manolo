import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { controller } from './service.mjs';
import { homeReceiver } from './home.mjs';
import { openVault } from './vault.mjs';
const secret = () => randomBytes(32).toString('hex');
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const homes = ['adult','adult','child','child'].map((kind,i) => ({ kind, home: `h${i}`, chat: `${i+1}@s.whatsapp.net` }));
  homes.push({ home: 'shared', kind: 'group', groups: [{ chat: '9@g.us', participants: [homes[0].chat] }] });
  const keys = { assignments: secret(), auth: secret(), ledger: secret(), pseudonyms: secret(), homes: Object.fromEntries(homes.map(h => [h.home,secret()])) };
  const config = { mode: 'stage', scope: { sharedHome:'shared', familyGroup:'9@g.us' }, revision: 'r1', account: `${10**6}@s.whatsapp.net`, homes, keys, cutoff: 100 };
  const opts = { config, dir, permitted: () => true, make: () => { throw Error('unexpected connection'); } };
  return opts;
}
const change = (c, handle, action) => c.handle({ op: 'change', expires: Date.now()+3000, input: { handle, action } }).changed;
test('staging cannot connect, pair a device, accept expired changes or bypass handoff', async t => {
  const opts = fixture(t);
  const c = controller(opts);
  await c.start();
  assert.equal(c.status().phase, 'inactive');
  assert.equal(c.handle({ op: 'qr' }).status, 409);
  assert.throws(() => c.handle({ op: 'change', expires: 0 }));
  await c.stop();
  for (const mode of ['pair','serve','unknown']) assert.throws(() => controller({ ...opts, config: { ...opts.config, mode } }));
});
test('staged approvals survive restart, signed home replies stay in chat and re-pair fences a delayed answer', async t => {
  const opts = fixture(t);
  const { dir, config } = opts;
  const stage = controller(opts);
  const review = c => c.handle({ op: 'review' }).approvals;
  for (const row of review(stage)) assert.ok(change(stage,row.handle,'pair'));
  await stage.stop();
  const vault = openVault({ path: join(dir,'device.sqlite'), account: config.account, key: Buffer.from(config.keys.auth,'hex') });
  vault.state.creds.me = { id: config.account };
  await vault.saveCreds(); vault.close();
  const ev = new EventEmitter(), sent = [];
  const socket = { ev, user: { id: config.account }, connect: async () => ev.emit('connection.update',{ connection:'open' }),
    destroy: async () => {}, sendMessage: async (chat, body) => { sent.push({ chat, body }); return { key: { remoteJid: chat, fromMe:true, id:'ack' } }; } };
  let c, calls = 0;
  const home = homeReceiver({ home:'h0',kind:'adult',revision:'r1',key:Buffer.from(config.keys.homes.h0,'hex'),path:join(dir,'claims.sqlite'),
    model:'mock',apiKey:secret(),baseUrl:'https://mock.invalid',permitted:()=>true,fetchImpl:async () => {
      if (++calls === 2) { change(c,review(c)[0].handle,'unpair'); change(c,review(c)[0].handle,'pair'); }
      return Response.json({ choices:[{finish_reason:'stop',message:{role:'assistant',content:'safe'}}] });
    } });
  t.after(home.close);
  c = controller({ ...opts, config:{...config,mode:'serve',handoffConfirmed:true},make:()=>socket,
    exchange: ({tls,envelope}) => { assert.equal(tls.peer,'home-h0'); return home.receive(envelope); } });
  await c.start();
  const chat = config.homes[0].chat;
  const send = id => ev.emit('messages.upsert',{ type:'notify',messages:[{key:{remoteJid:chat,fromMe:false,id},messageTimestamp:101,message:{conversation:'hello'}}] });
  send('a'); send('a'); send('b');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(sent,[{chat,body:{text:'safe'}}]);
  assert.equal(calls,2); assert.equal(c.status().blocked,true);
  await c.stop();
});

test('reject group substitution, extra groups, private destinations and DM entry on shared home', t => {
  for (const edit of [
    c => c.homes[4].groups[0].chat = '8@g.us',
    c => c.homes[4].groups.push({ chat:'8@g.us', participants:[c.homes[0].chat] }),
    c => c.scope.sharedHome = c.homes[0].home,
    c => c.homes[4].chat = c.homes[0].chat,
    c => c.scope.familyGroup = '*',
    c => delete c.scope,
  ]) {
    const opts = fixture(t);
    edit(opts.config);
    assert.throws(() => controller(opts), /rejected/);
  }
});

test('pair-only mode refuses missing operator grants before opening provider state', t => {
  const opts = fixture(t);
  opts.config.mode = 'pair';
  opts.config.handoffConfirmed = true;
  let constructed = false;
  opts.make = () => { constructed = true; throw Error(); };
  assert.throws(() => controller(opts), /refused/);
  assert.equal(constructed, false);
});

test('pair on demand: approval review never connects, expired attempt can be retried without a process restart', { timeout: 3000 }, async t => {
  const opts = fixture(t);
  const stage = controller(opts);
  for (const row of stage.handle({ op:'review' }).approvals) change(stage,row.handle,'pair');
  await stage.stop();
  const sockets = [];
  const c = controller({ ...opts, config: { ...opts.config, mode:'pair', handoffConfirmed:true }, make: () => {
    const ev = new EventEmitter();
    let reject;
    const pending = new Promise((_, no) => { reject = no; });
    const expire = () => { ev.emit('connection.update', { connection:'close' }); reject(Error('expired')); };
    sockets.push({ ev, expire });
    return { ev, connect: () => { setImmediate(() => ev.emit('connection.update',{ qr:'synthetic' })); return pending; },
      destroy: async () => { reject(Error('closed')); } };
  } });
  t.after(() => c.stop());
  await c.start();
  const review = () => c.handle({ op:'review' }).device;
  assert.equal(review(), 'ready');
  assert.equal(sockets.length, 0);
  const qr = () => c.handle({ op:'qr' });
  const row = c.handle({ op:'review' }).approvals[0];
  assert.ok(change(c,row.handle,'unpair'));
  assert.equal((await qr()).status, 409);
  assert.equal(sockets.length, 0);
  assert.ok(change(c,c.handle({ op:'review' }).approvals[0].handle,'pair'));
  const first = qr();
  assert.equal((await qr()).status, 409);
  assert.equal((await first).status, 200);
  sockets[0].expire();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(review(), 'ready');
  assert.equal((await qr()).status, 200);
  assert.equal(sockets.length, 2);
});

test('linked probe uses approved adult receiver only, survives duplicate across incoming events', {timeout:3000}, async t => {
  const opts = fixture(t), { config, dir } = opts;
  const owner = config.homes[0];
  owner.chat = `${10**6+1}@s.whatsapp.net`;
  config.homes[4].groups[0].participants = [owner.chat];
  const stage = controller(opts);
  for (const row of stage.handle({ op:'review' }).approvals) change(stage,row.handle,'pair');
  await stage.stop();
  const vault = openVault({ path:join(dir,'device.sqlite'), key:Buffer.from(config.keys.auth,'hex'), account:config.account });
  vault.state.creds.me = { id:config.account };
  await vault.saveCreds(); vault.close();
  const ev = new EventEmitter(), sent = [];
  const rx = homeReceiver({ home:owner.home, kind:'adult', revision:config.revision, probe:true,
    key:Buffer.from(config.keys.homes[owner.home],'hex'), path:join(dir,'claims.sqlite'),
    permitted:()=>true, model:'unused', apiKey:'unused', baseUrl:'http://unused.invalid' });
  t.after(rx.close);
  const c = controller({ ...opts,config:{ ...config, mode:'probe', handoffConfirmed:true,probeHome:owner.home },
    make:()=>({ev,user:{id:config.account},connect:async()=>ev.emit('connection.update',{connection:'open'}),destroy:async()=>{},
      sendMessage:async(chat,body)=>{sent.push(chat);return {key:{fromMe:true,remoteJid:chat,id:'response'}};} }),
    exchange:({envelope})=>rx.receive(envelope) });
  await c.start();
  const message = remoteJid => ({key:{remoteJid,fromMe:false,id:'fresh'},message:{conversation:'Buenas Manolo'},
    messageTimestamp:Math.floor(Date.now()/1000)+1});
  ev.emit('messages.upsert',{type:'notify',messages:[...config.homes.slice(0,4).map(h=>message(h.chat)),message(owner.chat)]});
  await new Promise(resolve=>setImmediate(resolve));
  await c.stop();
  assert.deepEqual(sent,[owner.chat]);
});

import { familyPermit } from './service.mjs';
test('dual consent for family, no extra DM authorization from group participant approval', t => {
  const {config} = fixture(t);
  Object.assign(config,{ mode:'family', probeHome:'h0' });
  const p = { family:true, enabled:true, revision:'r1', sharedHome:'shared', scope:config.scope,
    homes:{ shared:'group', h0:'adult', h1:'adult', h2:'child' }, privateChat:true, probeHome:'h0', childParticipants:['h2'] };
  const ok = (home,kind,changes={}) => familyPermit(config,{...p,...changes},home,kind,'r1');
  assert.ok(ok('shared','group') && ok('h0','adult') && ok('h2','participant'));
  assert.ok(!ok('h1','adult') && !ok('h2','child') && !ok('h2','participant',{childParticipants:[]}));
  for (const changes of [{ family:false },{ enabled:false },{ revision:'old' },{ sharedHome:'h0' },{ probeHome:'h1' }]) assert.ok(!ok('shared','group',changes));
  assert.throws(()=>ok('shared','group',{scope:{...config.scope,familyGroup:'8@g.us'}}));
  const receiver = { mode:'receiver', home:'shared', family:true };
  assert.ok(familyPermit(receiver,p,'shared','group','r1'));
  assert.ok(!familyPermit({...receiver,family:false},p,'shared','group','r1'));
});
