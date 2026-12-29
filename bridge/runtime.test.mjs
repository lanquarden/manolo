import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import { initAuthCreds } from 'baileys';
import { device, dispatcher } from './runtime.mjs';
import { openLedger } from './ledger.mjs';

const account = `${10 ** 6}@s.whatsapp.net`;
const people = Array.from({ length: 4 }, (_, i) => ({ home: `h${i}`, kind: i < 2 ? 'adult' : 'child', chat: `${i+1}@s.whatsapp.net` }));
const group = '9@g.us';
const roster = { account, verifyChild: () => true, homes: [...people,
  { home: 'shared', kind: 'group', groups: [{ chat: group, participants: [people[0].chat] }] }] };
function fixture(t, options = {}) {
  const key = randomBytes(32);
  const ledger = openLedger({ key, path: ':memory:' });
  t.after(() => ledger.close());
  const received = [], sent = [], ev = new EventEmitter();
  const socket = { user: { id: account }, ev, async sendMessage(chat, message) {
    sent.push([chat, message]);
    return { key: { remoteJid: chat, fromMe: true, id: `out${sent.length}` } };
  } };
  const run = dispatcher({ roster, key, ledger, allowed: () => true, cutoff: 100,
    submit: async (home, data) => { received.push([home, data]); return options.probe ? '¡Buenas! Prueba de WhatsApp recibida. — Manolo' : 'reply'; }, ...options });
  const detach = run.bind(socket);
  function input(remoteJid, id, participant, messageTimestamp = 101) {
    ev.emit('messages.upsert', { type: 'notify', messages: [{ messageTimestamp,
      key: { remoteJid, participant, id, fromMe: false },
      message: { extendedTextMessage: { text: 'test', contextInfo: { mentionedJid: [account] } } } }] });
  }
  return { ledger, socket, input, received, sent, ev, run, detach };
}

test('all five destinations, own-chat replies, duplicate, cutoff, receipt and scoped pseudonyms', async t => {
  const { ev, input, received, sent, run, ledger } = fixture(t);
  ev.emit('groups.upsert', [{ id: group, participants: [{ id: account }] }]);
  input(people[0].chat, 'old', undefined, 100);
  input('unknown', 'ignored');
  for (const { chat } of people) input(chat, 'a');
  input(people[0].chat, 'a');
  input(group, 'b', people[0].chat);
  input(group, 'c', people[1].chat);
  await run.drain();
  assert.deepEqual(received.map(([home]) => home), roster.homes.map(h => h.home));
  assert.notEqual(received[0][1].sender, received.at(-1)[1].sender);
  assert.ok(!JSON.stringify(received).includes('@'));
  assert.deepEqual(sent.map(([chat]) => chat), [...people.map(p => p.chat), group]);
  ev.emit('messages.update', [{ key: { fromMe: true, remoteJid: people[0].chat, id: 'out1' }, update: { status: 3 } }]);
  assert.equal(ledger.receipt(people[0].chat, 'out1'), false);
  assert.equal(ledger.receipt(people[1].chat, 'out2'), true);
});
for (const reason of ['policy', 'close', 'identity', 'membership']) {
  test(`fence late group answer on ${reason}`, async t => {
    let permitted = true;
    const { ev, input, run, sent, detach, socket } = fixture(t, {
      allowed: () => permitted,
      submit: async () => {
        if (reason === 'policy') permitted = false;
        if (reason === 'identity') socket.user.id = 'other';
        if (reason === 'close') detach();
        if (reason === 'membership') ev.emit('group-participants.update', { id: group, participants: [{ id: account }], action: 'remove' });
        return 'stale';
      },
    });
    ev.emit('groups.upsert', [{ id: group, participants: [{ id: account }] }]);
    input(group, 'b', people[0].chat);
    await run.drain();
    assert.equal(sent.length, 0);
    assert.equal(run.status().blocked, true);
  });
}

test('real pinned socket constructs and tears down without connecting', async () => {
  const vault = { state: { creds: initAuthCreds(), keys: { get: async () => ({}), set: async () => {} } } };
  const d = device({ vault, account, pairOnly: true });
  assert.equal(d.status(), 'idle');
  assert.equal(d.request().status, 409);
  await d.stop();
  assert.equal(d.status(), 'stopped');
});

test('socket reconnect policy, binding lifetime and identity fence', async () => {
  const ev = new EventEmitter();
  let config, count = 0;
  const vault = { state: { creds: { me: { id: account } } }, saveCreds: async () => {} };
  const d = device({ vault, account, make: options => {
    config = options;
    return { ev, connect: async () => ev.emit('connection.update', { connection: 'open' }), destroy: async () => {} };
  }, onReady: () => { count++; return () => count--; } });
  await d.start();
  assert.equal(count, 1);
  ev.emit('connection.update', { connection: 'close' });
  assert.equal(count, 0);
  assert.equal(config.reconnect({ attempt: 1, statusCode: 515 }), 1000);
  for (const statusCode of [401, 403, 440]) assert.equal(config.reconnect({ attempt: 1, statusCode }), false);
  ev.emit('connection.update', { connection: 'open' });
  vault.state.creds.me.id = 'invalid';
  ev.emit('creds.update', {});
  assert.equal(count, 0);
  assert.equal(d.status(), 'stopped');
});

test('restart cannot activate over an unresolved submission', t => {
  const { ledger, run, detach, socket } = fixture(t);
  detach();
  ledger.claim({ chat: 'test', sender: 'synthetic', id: 'one' });
  assert.throws(() => run.bind(socket), /unavailable/);
});

test('private probe confines fresh traffic to a single approved PN and corroborated provider pair', async t => {
  const probe = people[0];
  const { ev, socket, run, received, sent } = fixture(t, { probe });
  const pn = probe.chat, lid = '123@lid', now = Math.floor(Date.now()/1000);
  const input = (remoteJid,id,remoteJidAlt,text='Buenas Manolo',timestamp=now+1) => ev.emit('messages.upsert', {
    type:'notify', messages:[{ key:{ remoteJid,remoteJidAlt,fromMe:false,id,participant:pn },
      message:{ conversation:text }, messageTimestamp:timestamp }] });
  input(pn,'old',undefined,'Buenas Manolo',now);
  input(pn,'wrong',undefined,'Buenas');
  input(group,'group',pn);
  for (const h of people.slice(1)) input(h.chat,'other',pn);
  input(lid,'missing'); input(lid,'unknown',pn);
  const mapping = { getPNForLID:async () => pn, getLIDForPN:async () => '456@lid' };
  socket.signalRepository = { lidMapping:mapping };
  input(lid,'conflict',pn);
  await new Promise(resolve => setImmediate(resolve));
  mapping.getLIDForPN = async (_,options) => options.useUSync === false ? lid : null;
  input(lid,'fresh',pn);
  await new Promise(resolve => setImmediate(resolve));
  input(pn,'fresh');
  await run.drain();
  assert.deepEqual(received.map(([home]) => home), [probe.home]);
  assert.deepEqual(sent, [[pn,{ text:'¡Buenas! Prueba de WhatsApp recibida. — Manolo' }]]);
});

test('probe matches real pinned Baileys reverse mapping with primary device suffix', async t => {
  const { LIDMappingStore } = await import('./node_modules/baileys/lib/Signal/lid-mapping.js');
  const probe = people[0], pn = probe.chat, lid = '123@lid';
  const records = { '1':'123', '123_reverse':'1' };
  const store = new LIDMappingStore({ get:async (_, ids) => Object.fromEntries(ids.map(id=>[id,records[id]])) },
    { trace(){}, debug(){}, warn(){} });
  t.after(() => store.close());
  assert.equal(await store.getPNForLID(lid), '1:0@s.whatsapp.net');
  const { ev, socket, run, sent } = fixture(t, { probe });
  socket.signalRepository = { lidMapping:store };
  const send = (remoteJid,remoteJidAlt,id) => ev.emit('messages.upsert', {type:'notify',messages:[{
    key:{ remoteJid,remoteJidAlt,id,fromMe:false },messageTimestamp:Math.floor(Date.now()/1000)+1,
    message:{conversation:'Buenas Manolo'} }]});
  send(lid,pn,'primary');
  await new Promise(resolve=>setImmediate(resolve));
  await run.drain();
  assert.deepEqual(sent.map(([chat])=>chat),[pn]);
  for (const bad of ['1:1@s.whatsapp.net','2:0@s.whatsapp.net','1:0@hosted','1:00@s.whatsapp.net']) {
    socket.signalRepository.lidMapping = { getPNForLID:async()=>bad, getLIDForPN:async()=>lid };
    send(lid,pn,`bad${sent.length}`);
    await new Promise(resolve=>setImmediate(resolve));
  }
  await run.drain();
  assert.deepEqual(run.status().checks,{ candidates:5, verified:1, admitted:1 });
  assert.equal(sent.length,1);
});

test('private chat confines model replies to a single verified DM and queues rapid alternate messages', async t => {
  const probe = people[0], pn=probe.chat, lid='123@lid';
  const received=[];
  const { ev, socket, run, sent } = fixture(t, { probe, privateChat:true, submit:async (home,data)=>{
    received.push([home,data.text]); return 'answer';
  } });
  socket.signalRepository={lidMapping:{getPNForLID:async()=>pn,getLIDForPN:async()=>lid}};
  const msg=(remoteJid,id,remoteJidAlt)=>({key:{remoteJid,id,remoteJidAlt,fromMe:false,participant:pn},
    message:{conversation:'text '+id},messageTimestamp:Math.floor(Date.now()/1000)+1});
  ev.emit('messages.upsert',{type:'notify',messages:[msg(group,'g'),msg(people[1].chat,'other'),msg(people[2].chat,'minor'),
    msg(lid,'a',pn),msg(lid,'a',pn),msg(lid,'b',pn),msg(lid,'mismatch',people[1].chat)]});
  await new Promise(resolve=>setImmediate(resolve));
  await run.drain();
  assert.deepEqual(received,[[probe.home,'text a'],[probe.home,'text b']]);
  assert.deepEqual(sent,Array(2).fill([pn,{text:'answer',linkPreview:null}]));
  assert.equal(run.status().blocked,false);
});

test('shared replies stay in the group without fetching previews; unsupported frames never become prompts', async t => {
  const marker = randomBytes(12).toString('hex');
  const answer = `https://example.invalid/${marker}`;
  const seen = [];
  const { ev, run, sent } = fixture(t, { submit: async (home, data) => {
    seen.push([home, data.text]);
    return answer;
  } });
  ev.emit('groups.upsert', [{ id: group, participants: [{ id: account }] }]);
  const contextInfo = { mentionedJid: [account] };
  const frames = [
    { audioMessage: { ptt: true, mimetype: 'audio/ogg; codecs=opus' } },
    { imageMessage: { caption: marker, contextInfo } },
    { videoMessage: { caption: marker, contextInfo } },
    ...['application/pdf', 'text/plain', 'application/octet-stream'].map(mimetype =>
      ({ documentMessage: { mimetype, caption: marker, contextInfo, fileLength: 2 ** 30 } })),
    { extendedTextMessage: { text: 'x'.repeat(4097), contextInfo } },
    { extendedTextMessage: { text: marker, contextInfo } },
  ];
  ev.emit('messages.upsert', { type: 'notify', messages: frames.map((message, i) => ({
    messageTimestamp: 101, message,
    key: { remoteJid: group, participant: people[0].chat, id: `frame${i}`, fromMe: false },
  })) });
  await run.drain();
  assert.deepEqual(seen, [['shared', marker]]);
  assert.deepEqual(sent, [[group, { text: answer, linkPreview: null }]]);
});

test('family mode admits exactly the configured group plus original DM, fences other DMs and fetches media only after admission', async t => {
  const probe = people[0], now = Math.floor(Date.now()/1000)+1;
  const calls = [];
  const { ev, run, sent, received } = fixture(t, { probe, family:true, privateChat:true,
    collect: async ({ type }) => { calls.push(type); return { type }; } });
  const send = (remoteJid, participant, id, mentioned = true) => ev.emit('messages.upsert', { type:'notify', messages:[{
    key:{ remoteJid, participant, id, fromMe:false }, messageTimestamp:now,
    message: participant ? { imageMessage:{ contextInfo:{ mentionedJid:mentioned ? [account] : [] } } } : { conversation:'dm' },
  }] });
  send(group,probe.chat,'before');
  ev.emit('groups.upsert', [{ id:group, participants:[{ id:account }] }]);
  send(group,probe.chat,'ignored',false);
  send(group,people[1].chat,'unlisted');
  send('8@g.us',probe.chat,'wrong');
  send(group,probe.chat,'ok'); send(group,probe.chat,'ok');
  for (const { chat } of people) send(chat,undefined,'private');
  await run.drain();
  assert.deepEqual(calls,['image']);
  assert.deepEqual(received.map(([home])=>home).sort(),[probe.home,'shared']);
  assert.deepEqual(sent.map(([chat])=>chat).sort(),[group,probe.chat].sort());
});

test('family LID mapping needs reciprocal local evidence; oversize and unsupported frames get notices, never model calls', async t => {
  const probe = people[0], now = Math.floor(Date.now()/1000)+1;
  const { ev, run, socket, sent, received } = fixture(t,{probe,privateChat:true,family:true});
  socket.signalRepository = { lidMapping:{ getPNForLID:async()=>probe.chat, getLIDForPN:async()=> '123@lid' } };
  ev.emit('groups.upsert',[{ id:group,participants:[{ id:account }] }]);
  const contextInfo = { mentionedJid:[account] };
  function input(id,participant, message) {
    ev.emit('messages.upsert',{ type:'notify',messages:[{key:{remoteJid:group, participant, participantAlt:probe.chat, id, fromMe:false},messageTimestamp:now,message}] });
  }
  for(const id of ['123','456']) input(id,id+'@lid',{extendedTextMessage:{text:'question',contextInfo}});
  input('long',probe.chat,{extendedTextMessage:{text:'x'.repeat(4097),contextInfo}});
  input('unknown',probe.chat,{documentMessage:{mimetype:'application/octet-stream',contextInfo}});
  input('big',probe.chat,{documentMessage:{mimetype:'text/plain',fileLength:9000000,contextInfo}});
  await new Promise(resolve=>setImmediate(resolve)); await run.drain();
  assert.equal(received.length,1);
  assert.equal(received[0][0],'shared');
  assert.equal(sent.length,4);
  assert.ok(sent.every(([chat])=>chat===group));
  const replies = sent.map(([,body])=>body.text).join(' ');
  for (const word of ['Unsupported','too long','too large']) assert.ok(replies.includes(word));
});

test('family context is scoped to membership and approval, never carried across re-pair', async t => {
  const probe = people[0];
  let grant = 'first';
  const { ev, run, received, input } = fixture(t, { probe, family:true, privateChat:true, approval:()=>grant });
  ev.emit('groups.upsert',[{id:group,participants:[{id:account}]}]);
  async function turn(id) {
    input(group,id,probe.chat,Math.floor(Date.now()/1000)+1);
    await run.drain();
    return received.at(-1)[1].conversation;
  }
  const first = await turn('a');
  assert.equal(first,await turn('b'));
  grant = 'second';
  const second = await turn('c');
  assert.notEqual(first,second);
  ev.emit('group-participants.update',{id:group,action:'add',participants:[{id:people[1].chat}]});
  assert.notEqual(second,await turn('d'));
});
