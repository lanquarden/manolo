import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { publicKeysJwk, turnHeaders } from '../fixtures/admission.mjs';
import { connectBridge } from '../pilots/infinitary/bridge.mjs';
import { startRoutingHome } from '../pilots/infinitary/routing-home.mjs';
import { ADMISSION_HEADER, OWNER_HEADER } from '../src/authority.mjs';
import { COMPONENT, healthz } from '../src/protocol.mjs';
import { key } from '../src/relay-config.mjs';

const token = 'synthetic-home-token';
const alice = 'telegram:101';
const bob = 'telegram:202';
const dmSession = (agent, user) => key('telegram', '707207', user, user, agent);
const familySession = key('telegram-room', '707207', '-1001', 'family');

async function fixture(t, agent) {
  const scratch = await mkdtemp(join(tmpdir(), 'routing-home-'));
  const data = join(scratch, 'home');
  const state = join(scratch, 'journal');
  await mkdir(data, { mode: 0o700 });
  await mkdir(state, { mode: 0o700 });
  const rounds = [];
  let reads = 0;
  let brokenAck = false;
  let available = true;
  let server;
  t.after(async () => {
    await server?.close();
    await rm(scratch, { recursive: true, force: true });
  });
  async function start(revoked = false) {
    await server?.close();
    server = undefined;
    const bridge = await connectBridge({ data, state, binary: '/fixture/infinitary-axi', async call(_binary, argv) {
      const [verb, channel, value] = argv;
      assert.equal(verb, 'api');
      assert.equal(argv.at(-1), '--json');
      const envelope = value => ({ channel, value });
      if (channel === 'inf:app:healthcheck') return envelope({ version: '0.8.20-alpha.208', protocolVersion: '16.0.0' });
      if (channel === 'inf:converse') {
        const you = JSON.parse(value);
        assert.match(you, new RegExp(`^PILOT207 quick question \\[route207:${agent}:[a-z0-9][a-z0-9-]{0,31}\\]: ` +
          'What is 2 \\+ 2\\?\\n\\n\\[bridge207:[a-f0-9-]{36}\\]$'));
        rounds.unshift({ id: `round-${rounds.length + 1}`, at: 1000, kind: 'message', through: 'command', you, reply: null });
        if (brokenAck) throw new Error('simulated lost ACK after acceptance');
        return envelope({ ok: true });
      }
      assert.equal(channel, 'inf:conversation:thread');
      reads++;
      if (!available) throw new Error('simulated home unavailable');
      return envelope({ rounds, more: false });
    } });
    server = await startRoutingHome({ agent, token, publicKeys: publicKeysJwk, bridge, revoked });
  }
  await start();
  return {
    start, rounds, get reads() { return reads; },
    async corruptIntent(owner, clientId, value) {
      const id = key('web', owner, agent, clientId);
      const digest = createHash('sha256').update(id).digest('hex');
      await writeFile(join(state, `message-${digest}.json`), JSON.stringify(value && { home: data, ...value }));
    },
    set brokenAck(value) { brokenAck = value; }, set available(value) { available = value; },
    async request(path, { method = 'GET', owner, body, headers = {}, bearer = token } = {}) {
      const res = await fetch(`${server.url}${path}`, {
        method, headers: { authorization: `Bearer ${bearer}`, ...(owner && { [OWNER_HEADER]: owner }),
          ...(body !== undefined && { 'content-type': 'application/json' }), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(5000),
      });
      return [res.status, await res.json()];
    },
    put({ owner = alice, clientId, sessionId, tag = 'round-a', room, extra, signAs = {}, headers, bearer, target }) {
      const body = { sessionId, clientId, text: `PILOT207 route ${tag}`, ...(room !== undefined && { room }), ...extra };
      const turn = target ?? key('web', owner, agent, clientId);
      return this.request(`/v1/turns/${turn}`, { method: 'PUT', owner, bearer, body,
        headers: { ...turnHeaders({ turn, owner, agent, input: body.text, ...signAs }), ...headers } });
    },
    get(owner, clientId, options) { return this.request(`/v1/turns/${clientId}`, { owner, ...options }); },
  };
}

const status = async (result, code) => assert.equal((await result)[0], code);
const pending = [200, { status: 'pending' }];
const done = (agent, tag) => [200, { status: 'done', text: `PILOT207 reply ${agent} ${tag}` }];

function reply(round, text, eligibility = 'completed') {
  round.reply = { text, eligibility, words: 'private stock speech' };
}

test('routing home rejects unsigned, wrong-owner, wrong-home and out-of-scope HTTP before the bridge', async t => {
  const home = await fixture(t, 'dm-a');
  const sessionId = dmSession('dm-a', '101');
  const clientId = key(sessionId, 17);
  const grant = { sessionId, clientId };
  assert.deepEqual(await home.request('/healthz', { bearer: 'invalid' }), [200, healthz(COMPONENT.worker)]);
  await status(home.put({ ...grant, bearer: `${token}-not-exact` }), 401);
  await status(home.put({ ...grant, headers: { [ADMISSION_HEADER]: '' } }), 403);
  await status(home.put({ ...grant, signAs: { owner: bob } }), 403);
  await status(home.put({ ...grant, signAs: { agent: 'dm-b' } }), 403);
  await status(home.put({ ...grant, signAs: { turn: 'foreign-turn' } }), 403);
  await status(home.put({ ...grant, signAs: { input: 'PILOT207 route changed' } }), 403);
  await status(home.put({ ...grant, owner: bob }), 403);
  await status(home.put({ ...grant, owner: 'telegram:303' }), 403);
  await status(home.put({ ...grant, owner: 'device:alice' }), 403);
  await status(home.put({ ...grant, sessionId: dmSession('dm-a', '202') }), 403);
  await status(home.put({ ...grant, sessionId: familySession }), 403);
  await status(home.put({ ...grant, room: { instructions: '' } }), 400);
  await status(home.put({ ...grant, clientId: 'not-a-telegram-job-id' }), 403);
  await status(home.put({ ...grant, target: key('web', bob, 'dm-a', clientId) }), 403);
  await status(home.put({ ...grant, tag: 'ONE' }), 400);
  await status(home.put({ ...grant, tag: 'x'.repeat(33) }), 400);
  await status(home.put({ ...grant, tag: 'one\n' }), 400);
  await status(home.put({ ...grant, extra: { images: [] } }), 400);
  await status(home.get(alice, clientId, { bearer: 'invalid' }), 401);
  await status(home.get(bob, clientId), 404);
  await status(home.get(alice, clientId), 404);
  assert.equal(home.rounds.length, 0);
  assert.equal(home.reads, 0);
});

test('lost ACK and a racing changed payload never repeat a converse, including across restart', async t => {
  const home = await fixture(t, 'dm-a');
  const sessionId = dmSession('dm-a', '101');
  const clientId = key(sessionId, 18);
  const grant = { sessionId, clientId };
  home.brokenAck = true;
  const results = await Promise.all(['first', 'second', 'first'].map(tag => home.put({ ...grant, tag })));
  assert.equal(home.rounds.length, 1);
  const [round] = home.rounds;
  const tag = /\[route207:dm-a:(first|second)\]/.exec(round.you)[1];
  const other = tag === 'first' ? 'second' : 'first';
  assert.deepEqual(results, ['first', 'second', 'first'].map(candidate => candidate === tag ? pending : [409, { error: 'Request refused' }]));
  assert.deepEqual(await home.get(alice, clientId), pending);
  await home.start();
  home.available = false;
  assert.deepEqual(await home.put({ ...grant, tag }), pending);
  await status(home.put({ ...grant, tag: other }), 409);
  assert.equal(home.rounds.length, 1);
  home.available = true;
  reply(round, `PILOT207 reply dm-a ${tag}`, 'queued');
  assert.deepEqual(await home.get(alice, clientId), pending);
  for (const text of [`PILOT207 reply dm-b ${tag}`, `PILOT207 reply dm-a ${other}`, `PILOT207 reply dm-a ${tag}\nprivate`]) {
    reply(round, text);
    assert.deepEqual(await home.get(alice, clientId), [409, { error: 'Request refused' }]);
  }
  reply(round, `PILOT207 reply dm-a ${tag}`);
  assert.deepEqual(await home.get(alice, clientId), done('dm-a', tag));
  await status(home.get('alice', clientId), 404);
  await home.start(true);
  await status(home.get(alice, clientId), 404);
  await status(home.get('alice', clientId), 404);
  await status(home.put({ ...grant, tag }), 403);
  assert.equal(home.rounds.length, 1);
});

test('an unreadable or malformed journal intent is never treated as permission to send', async t => {
  const home = await fixture(t, 'dm-a');
  const sessionId = dmSession('dm-a', '101');
  const clientId = key(sessionId, 20);
  const grant = { sessionId, clientId };
  assert.deepEqual(await home.put(grant), pending);
  for (const corrupt of [null, { token: 'bad', textHash: 'bad' }]) {
    await home.corruptIntent(alice, clientId, corrupt);
    await home.start();
    await status(home.get(alice, clientId), 503);
    await status(home.put(grant), 503);
  }
  assert.equal(home.rounds.length, 1);
  assert.equal(home.reads, 0);
});

test('family grants admit only room members and scope even shared-home status by original principal', async t => {
  const home = await fixture(t, 'family');
  const clientId = key(familySession, 29);
  const grant = { sessionId: familySession, clientId, room: { instructions: '' } };
  await status(home.put({ ...grant, room: undefined }), 400);
  await status(home.put({ ...grant, room: { instructions: 'not allowed' } }), 403);
  await status(home.put({ ...grant, room: { instructions: '', chatId: '-1002' } }), 403);
  await status(home.put({ ...grant, owner: 'bob' }), 403);
  await status(home.put({ ...grant, owner: 'telegram:303' }), 403);
  await status(home.put({ ...grant, sessionId: dmSession('dm-a', '101') }), 403);
  assert.deepEqual(await home.put(grant), pending);
  const [first] = home.rounds;
  reply(first, 'PILOT207 reply family round-a');
  assert.deepEqual(await home.get(alice, clientId), done('family', 'round-a'));
  await status(home.get(bob, clientId), 404);
  await home.start(true);
  await status(home.put(grant), 403);
  await status(home.get(alice, clientId), 404);
  assert.deepEqual(await home.put({ ...grant, owner: bob, tag: 'b' }), pending);
  assert.equal(home.rounds.length, 2);
  reply(home.rounds[0], 'PILOT207 reply family b');
  assert.deepEqual(await home.get(bob, clientId), done('family', 'b'));
  await status(home.get(alice, clientId), 404);
});

test('personal browser grant is bound to the web session and unchanged for Bob after Alice revocation', async t => {
  const home = await fixture(t, 'dm-b');
  const clientId = 'browser-one';
  const grant = { owner: 'bob', sessionId: key('web-session', 'bob', 'dm-b'), clientId, tag: 'web' };
  await status(home.put({ ...grant, sessionId: dmSession('dm-b', '202') }), 403);
  await status(home.put({ ...grant, owner: 'alice' }), 403);
  await status(home.put({ ...grant, owner: bob }), 403);
  assert.deepEqual(await home.put(grant), pending);
  reply(home.rounds[0], 'PILOT207 reply dm-b web');
  await home.start(true);
  assert.deepEqual(await home.get('bob', clientId), done('dm-b', 'web'));
  await status(home.get(bob, clientId), 404);
  await status(home.get('alice', clientId), 404);
  assert.equal(home.rounds.length, 1);
});
