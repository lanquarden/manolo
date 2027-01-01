import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { proofBytes } from '../../bridge/deferred.mjs';
import { personalRoute, serve } from '../../bridge/service.mjs';
import { initiativeGateway, diagnostic } from './initiative-gateway.mjs';
import { initiativePeer, outcomes } from './initiative.mjs';

const secret = () => randomBytes(32);
function disposition(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try { return db.prepare('SELECT status FROM personal_results').all().map(row => row.status); }
  finally { db.close(); }
}
function fixture(t, now = Date.now) {
  const dir = mkdtempSync(join(tmpdir(), 'deferred-'));
  const cert = (name, cn) => execFileSync('openssl', ['req', '-new', '-x509', '-newkey', 'ec',
    '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1', '-subj', `/CN=${cn}`,
    '-addext', 'extendedKeyUsage=clientAuth', '-keyout', `${name}.key`, '-out', `${name}.crt`],
  { cwd: dir, stdio: 'ignore' });
  cert('dm-client', 'receiver-h0');
  cert('ca', 'other');
  const read = name => readFileSync(join(dir, name === 'dm-ca.crt' ? 'dm-client.crt' : name));
  const home = 'h0', revision = 'r1', account = '987654321@s.whatsapp.net';
  const config = { mode: 'receiver', home, revision, kind: 'adult', probeHome: home, privateChat: true,
    key: secret().toString('hex'), personalDM: { port: 23456, key: secret().toString('hex') } };
  const resultKey = secret();
  const peer = initiativePeer({ home, key: resultKey });
  const socket = { user: { id: account }, ev: new EventEmitter(), async sendMessage(remoteJid, body) {
    sent.push([remoteJid, body.text]);
    return { key: { remoteJid, fromMe: true, id: `m${sent.length}` } };
  } };
  const sent = [];
  let refs, grant = 'live';
  const routes = [0, 1].map(i => {
    const origin = { home: `h${i}`, generation: `gen${i}`, audience: `aud${i}`, thread: `thread${i}`, binding: `binding${i}` };
    return { ...origin, chat: `1234567${i}@s.whatsapp.net`, current: () => grant,
      peer: i ? initiativePeer({ home: origin.home, key: secret() }) : peer,
      async submit({ requestId }) {
        refs = { ...origin, event: requestId, initiative: `id${i}` };
        return refs.initiative;
      }, confirm() {} };
  });
  const cutoff = Math.floor(Date.now()/1000) - 1;
  const gateway = initiativeGateway({ path: join(dir, 'gateway.sqlite'), routes, account, socket,
    key: secret(), sourceKey: secret(), cutoff, epoch: 1, now });
  const exchange = request => gateway.receive(home, request);
  async function admit() {
    socket.ev.emit('messages.upsert', { type: 'notify', messages: [{
      key: { remoteJid: routes[0].chat, id: 'm', fromMe: false },
      message: { conversation: diagnostic }, messageTimestamp: cutoff + 1,
    }] });
    while (gateway.pending) await tick();
    await peer.send({ refs, phase: 'ack' }, exchange);
    return refs;
  }
  const homeSigner = generateKeyPairSync('ed25519'), controller = generateKeyPairSync('ed25519');
  const signed = (signer, bytes) => sign(null, bytes, signer.privateKey);
  const path = join(dir, 'return.sqlite');
  const options = { path, resultKey, homeKey: homeSigner.publicKey, controllerKey: controller.publicKey,
    permitted: () => true,
    dispatchFence(scope, start) {
      if (gateway.current(scope.refs) && scope.code === 'vpn.down') start();
    },
    // Synthetic stand-ins for the independently authenticated live proof RPCs.
    proveHome: challenge => {
      assert.deepEqual(challenge.refs, refs);
      assert.equal(challenge.code, 'vpn.down');
      return signed(homeSigner, proofBytes(challenge));
    },
    proveController: challenge => {
      assert.ok(gateway.current(challenge.refs));
      return signed(controller, proofBytes(challenge));
    }, exchange };
  const opened = [];
  t.after(() => { for (const route of opened) route.close(); gateway.close(); rmSync(dir, { recursive: true, force: true }); });
  const open = (overrides = {}) => {
    const route = personalRoute({ ...config, deferred: true }, read, { ...options, ...overrides }).deferred;
    assert.ok(route);
    opened.push(route);
    return route;
  };
  return { dir, config, read, admit, open, options, path, sent, revoke: () => { grant = null; } };
}

test('personal route stays synchronous by default; unsupported opt-in refuses before startup', async t => {
  const f = fixture(t);
  writeFileSync(join(f.dir, 'config.json'), JSON.stringify({ ...f.config, deferred: true }));
  await assert.rejects(serve({ root: f.dir, dir: f.dir, host: '127.0.0.1', port: 0 }), /Bridge configuration rejected/);
  assert.equal(personalRoute(f.config, f.read).deferred, undefined);
  assert.equal(personalRoute({ ...f.config, deferred: false }, f.read, f.options).deferred, undefined);
  for (const change of [{ kind: 'group' }, { privateChat: false }, { mode: 'serve' }, { probeHome: 'other' }])
    assert.throws(() => personalRoute({ ...f.config, ...change, deferred: true }, f.read, f.options));
  assert.throws(() => personalRoute({ ...f.config, deferred: true }, f.read));
  assert.throws(() => personalRoute({ ...f.config, deferred: 'yes' }, f.read, f.options));
  assert.throws(() => f.open({ controllerKey: f.options.homeKey }));
  assert.throws(() => f.open({ resultKey: Buffer.from(f.config.key, 'hex') }));
  assert.throws(() => f.open({ path: ':memory:' }));
  assert.throws(() => f.open({ proveHome: undefined }));
  assert.throws(() => f.open({ dispatchFence: undefined }));
});

test('signed origin only; one winner and one exact receipt across reopen', async t => {
  const f = fixture(t), refs = await f.admit();
  const first = f.open();
  for (const k of Object.keys(refs)) await assert.rejects(first.settle({ ...refs, [k]: 'wrong' }, 'vpn.down'));
  await assert.rejects(first.settle({ ...refs, chat: '9@g.us' }, 'vpn.down'));
  await assert.rejects(first.settle(refs, 'vpn.ok'));
  await assert.rejects(first.settle(refs, 'model text'));
  await assert.rejects(f.open({ proveHome: () => true }).settle(refs, 'vpn.down'));
  await assert.rejects(f.open({ proveController: f.options.proveHome }).settle(refs, 'vpn.down'));
  await assert.rejects(f.open({ permitted: async () => true }).settle(refs, 'vpn.down'));
  assert.deepEqual(disposition(f.path), []);
  assert.equal(f.sent.length, 1);
  first.close();
  const attempts = await Promise.allSettled([f.open(), f.open()].map(r => r.settle(refs, 'vpn.down')));
  assert.deepEqual(attempts.filter(x => x.status === 'fulfilled').map(x => x.value), ['sent']);
  assert.deepEqual(disposition(f.path), ['sent']);
  const reopened = f.open();
  await assert.rejects(reopened.settle(refs, 'vpn.down'));
  assert.deepEqual(f.sent.slice(1), [['12345670@s.whatsapp.net', outcomes['vpn.down']]]);
  for (const value of [...Object.values(refs).filter(v => v.length > 5), f.options.resultKey, 'vpn.down'])
    assert.equal(readFileSync(f.path).includes(value), false);
});

for (const fault of ['lost', 'unsigned', 'revoke', 'stale']) test(`no retry after ${fault} at release`, async t => {
  const f = fixture(t), refs = await f.admit();
  let calls = 0, cached, proofs = 0;
  const route = f.open({
    proveHome(challenge) {
      if (++proofs === 2 && fault === 'revoke') f.revoke();
      if (cached && fault === 'stale') return cached;
      return cached = f.options.proveHome(challenge);
    },
    async exchange(request) {
      calls++;
      await f.options.exchange(request);
      if (fault === 'lost') throw Error('private');
      return 'sent';
    },
  });
  await assert.rejects(route.settle(refs, 'vpn.down'), /Deferred settlement refused/);
  route.close();
  assert.deepEqual(disposition(f.path), ['uncertain']);
  let retries = 0;
  await assert.rejects(f.open({ exchange: () => { retries++; } }).settle(refs, 'vpn.down'));
  assert.equal(retries, 0);
  assert.equal(calls, ['lost', 'unsigned'].includes(fault) ? 1 : 0);
  assert.equal(f.sent.length, calls + 1);
});

test('home revocation during final controller proof prevents exchange despite valid signatures', async t => {
  const f = fixture(t), refs = await f.admit();
  let homeLive = true, proofs = 0, exchanges = 0;
  const route = f.open({
    proveController(challenge) {
      const signature = f.options.proveController(challenge);
      if (++proofs === 2) homeLive = false;
      return signature;
    },
    dispatchFence(scope, start) { if (homeLive) f.options.dispatchFence(scope, start); },
    exchange: request => { exchanges++; return f.options.exchange(request); },
  });
  await assert.rejects(route.settle(refs, 'vpn.down'));
  assert.equal(proofs, 2);
  assert.equal(exchanges, 0);
  assert.deepEqual(disposition(f.path), ['uncertain']);
  route.close();
  await assert.rejects(f.open().settle(refs, 'vpn.down'));
  assert.equal(f.sent.length, 1);
});

test('simultaneous first open: two connections, one claim and one exchange', async t => {
  const f = fixture(t), refs = await f.admit();
  const barrier = new Int32Array(new SharedArrayBuffer(8));
  const workerData = { barrier, refs, path:f.path, key:secret(),
    home:generateKeyPairSync('ed25519'), controller:generateKeyPairSync('ed25519') };
  const workers = [0,1].map(() => new Worker(new URL('./first-open.mjs', import.meta.url), { workerData }));
  const ready = workers.map(w => once(w,'message'));
  const exits = workers.map(w => once(w,'exit'));
  assert.deepEqual(await Promise.all(ready), [['ready'],['ready']]);
  const answers = workers.map(w => once(w,'message'));
  Atomics.store(barrier,0,1);
  Atomics.notify(barrier,0);
  assert.deepEqual((await Promise.all(answers)).flat().sort(), ['refused','sent']);
  assert.deepEqual(await Promise.all(exits), [[0],[0]]);
  assert.equal(Atomics.load(barrier,1), 1);
  assert.deepEqual(disposition(f.path), ['sent']);
});

test('a delayed authorization callback cannot escape the dispatch boundary', async t => {
  const f = fixture(t), refs = await f.admit();
  let later;
  const route = f.open({ dispatchFence: (_, start) => { later = start; } });
  await assert.rejects(route.settle(refs, 'vpn.down'));
  assert.throws(later);
  assert.equal(f.sent.length, 1);
  assert.deepEqual(disposition(f.path), ['uncertain']);
});

test('locked first open fails closed rather than using a volatile claim', async t => {
  const f = fixture(t);
  await f.admit();
  const lock = new DatabaseSync(f.path);
  try {
    lock.exec('BEGIN EXCLUSIVE');
    assert.throws(() => f.open(), /Deferred settlement refused/);
    assert.equal(f.sent.length, 1);
  } finally { lock.close(); }
});

test('an async permission reply cannot start a send after refusal', async t => {
  const f = fixture(t), refs = await f.admit();
  const route = f.open({ async dispatchFence(_, start) { await tick(); start(); } });
  await assert.rejects(route.settle(refs, 'vpn.down'));
  await tick();
  assert.equal(f.sent.length, 1);
  assert.deepEqual(disposition(f.path), ['uncertain']);
});

test('Promise returned after synchronous start is uncertain, not a prevented exchange', async t => {
  const f = fixture(t), refs = await f.admit();
  let exchanges = 0;
  const route = f.open({
    dispatchFence(scope, start) {
      f.options.dispatchFence(scope, start);
      return Promise.resolve();
    },
    exchange(request) { exchanges++; return f.options.exchange(request); },
  });
  await assert.rejects(route.settle(refs, 'vpn.down'));
  assert.equal(exchanges, 1);
  assert.deepEqual(disposition(f.path), ['uncertain']);
  route.close();
  await assert.rejects(f.open().settle(refs, 'vpn.down'));
  assert.equal(f.sent.length, 2);
});

for (const expiry of ['route', 'proof']) test(`time alone expires the ${expiry} at dispatch`, async t => {
  const issued = Date.now();
  let now = issued, exchanges = 0, fenced = false;
  t.mock.method(Date, 'now', () => now);
  let gatewayTime = issued;
  const f = fixture(t, () => gatewayTime), refs = await f.admit();
  const route = f.open({
    dispatchFence(scope, start) {
      fenced = true;
      if (expiry === 'route') gatewayTime += 300000;
      else now += 5001;
      f.options.dispatchFence(scope, start);
    },
    exchange() { exchanges++; },
  });
  await assert.rejects(route.settle(refs, 'vpn.down'));
  assert.ok(fenced);
  assert.equal(exchanges, 0);
  assert.deepEqual(disposition(f.path), ['uncertain']);
  assert.equal(f.sent.length, 1);
});
