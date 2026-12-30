import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { incidentReceiver } from './discord-service.mjs';
import { post } from './wire.mjs';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDiscordGateway } from './discord.mjs';
import { configure } from './discord-policy.mjs';
import { discordSocket } from './discord-socket.mjs';

const now = 1700000000000;
const flake = (i) => (((BigInt(now) - 1420070400000n) << 22n) + BigInt(i)).toString();
const [botId, user, guild, parent, root, msg] = [1, 2, 3, 4, 5, 6].map(flake);
const version = 'manolo.discord/v1',
  revision = 'r1';
const route = {
  id: 'primary',
  agent: 'aca9988c-385d-457c-aa6d-441fb0298891',
  home: 'alpha',
  kind: 'incident',
  guildId: guild,
  channelId: parent,
  threadId: null,
  userIds: [user],
  mention: 'required',
  sharedAudience: true,
  incidentId: 'case-1',
};
const config = { version, revision, enabled: true, botId, tokenRef: 'synthetic', routes: [route] };
const event = {
  version,
  revision,
  route: route.id,
  incidentId: 'case-1',
  eventId: 'open',
  state: 'open',
  severity: 'critical',
  title: 'Test @everyone',
  summary: 'Test summary',
};
const update = { ...event, eventId: 'next', state: 'update' };
const bot = { id: botId, bot: true },
  author = { id: user, bot: false };
const message = {
  id: msg,
  channel_id: root,
  guild_id: guild,
  type: 0,
  author,
  mentions: [bot],
  content: `<@!${botId}> hello`,
  attachments: [],
};
const thread = {
  id: root,
  type: 11,
  guild_id: guild,
  parent_id: parent,
  owner_id: botId,
  thread_metadata: { locked: false, archived: false },
};
const room = {
  id: parent,
  guild_id: guild,
  type: 0,
  permission_overwrites: [
    { id: guild, type: 0, allow: '0', deny: '1024' },
    ...[user, botId].map((id) => ({ id, type: 1, allow: '309237730304', deny: '0' })),
  ],
};
const discovery = () => ({
  url: 'wss://gateway.discord.gg',
  shards: 1,
  session_start_limit: { remaining: 5, max_concurrency: 1 },
});
class Socket extends EventTarget {
  sent = [];
  send(data) {
    this.sent.push(JSON.parse(data));
  }
  packet(op, d, s, t) {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ op, d, s, t }) }));
  }
  close(code) {
    this.dispatchEvent(new CloseEvent('close', { code }));
  }
}
function hello(socket) {
  socket.packet(10, { heartbeat_interval: 41000 });
}
function ready(socket) {
  hello(socket);
  socket.packet(
    0,
    { user: bot, application: { id: botId }, session_id: 's1', resume_gateway_url: 'wss://gateway-eu.discord.gg' },
    1,
    'READY'
  );
}
function sandbox(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'discord-'));
  let db, gateway;
  const h = {
    writes: [],
    calls: [],
    waits: [],
    room: structuredClone(room),
    thread: structuredClone(thread),
    source: structuredClone(message),
    agent: async () => ({ text: 'answer @here' }),
    root: { id: root, channel_id: parent, author: bot },
    authorized: true,
    roles: [{ id: guild, permissions: '0' }],
  };
  async function fetch(url, opts) {
    assert.equal(opts.redirect, 'error');
    if (url.startsWith('https://cdn.discordapp.com/')) {
      assert.equal(opts.headers, undefined);
      assert.equal(opts.credentials, 'omit');
      h.downloaded = true;
      return h.download();
    }
    assert.equal(opts.headers.Authorization, 'Bot synthetic');
    assert.ok(url.startsWith('https://discord.com/api/v10/'));
    const path = url.slice('https://discord.com/api/v10'.length);
    if (opts.method === 'POST') {
      const body = JSON.parse(opts.body);
      h.writes.push({ path, body });
      const custom = await h.onWrite?.(path, body);
      if (custom) return custom;
      if (path.endsWith('/threads')) return Response.json(h.thread);
      const id = path.split('/')[2];
      return Response.json(
        id === parent && !body.content ? h.root : { id: flake(30 + h.writes.length), channel_id: id, author: bot }
      );
    }
    if (path === `/channels/${parent}`) await h.pause?.();
    if (path === `/channels/${h.source.channel_id}/messages/${h.source.id}`) return Response.json(h.source);
    const data = {
      '/users/@me': bot,
      '/oauth2/applications/@me': { id: botId },
      '/gateway/bot': discovery(),
      [`/channels/${parent}`]: h.room,
      [`/channels/${root}`]: h.thread,
      [`/channels/${parent}/messages/${root}`]: h.root,
      [`/guilds/${guild}`]: { id: guild, roles: h.roles },
      [`/guilds/${guild}/members/${user}`]: { user: h.member ?? author, roles: [] },
      [`/guilds/${guild}/members/${botId}`]: { user: bot, roles: [] },
    };
    return Response.json(data[path] ?? {}, { status: data[path] ? 200 : 404 });
  }
  h.start = async (configOverride = config) => {
    db = h.db = new DatabaseSync(join(dir, 'db'));
    gateway = createDiscordGateway({
      config: configOverride,
      db,
      agent: {
        handle: async (input) => {
          h.calls.push(input);
          return h.agent(input);
        },
      },
      connect: () => (h.socket = new Socket()),
      fetch,
      readToken: (ref) => ref,
      permitted: () => h.authorized,
      now: () => now,
      wait: async (ms) => h.waits.push(ms),
      ...options,
    });
    await gateway.start();
    if (!h.offline) ready(h.socket);
    return gateway;
  };
  h.stop = async () => {
    await gateway?.stop();
    if (db?.isOpen) db.close();
  };
  t.after(async () => {
    await h.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  return h;
}

test('synthetic incident opens one verified thread, survives restart, replies only there, updates then resolves permanently', async (t) => {
  const h = sandbox(t);
  let g = await h.start();
  for (const item of [
    { ...event, channelId: parent },
    { ...event, route: 'other' },
    { ...event, incidentId: 'other' },
    { ...event, revision: 'old' },
    { ...event, summary: '\0' },
  ])
    assert.equal((await g.incident(item)).status, 'rejected');
  assert.equal((await g.message(message)).status, 'ignored');
  const result = await Promise.all([g.incident(event), g.incident(event)]);
  assert.deepEqual(result, [
    { status: 'sent', threadId: root },
    { status: 'duplicate', threadId: root },
  ]);
  assert.equal((await g.incident({ ...event, title: 'conflict' })).status, 'conflict');
  assert.equal(h.writes.length, 2);
  assert.equal(h.writes[0].path, `/channels/${parent}/messages`);
  assert.equal(h.writes[0].body.embeds[0].title, 'Test ＠everyone');
  assert.equal(h.writes[1].path, `/channels/${parent}/messages/${root}/threads`);
  await h.stop();
  g = await h.start();
  assert.equal((await g.incident(event)).status, 'duplicate');
  assert.equal((await g.message(message)).status, 'sent');
  assert.deepEqual(h.calls, [
    {
      home: route.home,
      agent: route.agent,
      kind: 'incident',
      route: route.id,
      botId,
      guildId: guild,
      channelId: parent,
      threadId: root,
      userId: user,
      messageId: msg,
      incidentId: route.incidentId,
      revision,
      text: 'hello',
      attachments: [],
    },
  ]);
  assert.equal((await g.message(message)).status, 'duplicate');
  assert.equal((await g.incident(update)).status, 'sent');
  assert.equal((await g.incident({ ...update, eventId: 'done', state: 'resolved' })).status, 'sent');
  assert.equal((await g.message({ ...message, id: flake(13) })).status, 'ignored');
  for (const item of [event, update])
    assert.equal((await g.incident({ ...item, eventId: item.eventId + '2' })).status, 'rejected');
  assert.equal(h.writes.length, 5);
  for (const { path } of h.writes.slice(2)) assert.equal(path, `/channels/${root}/messages`);
  assert.equal(h.writes[2].body.message_reference.message_id, msg);
  const nonces = new Set();
  for (const { body } of h.writes.filter((w) => w.path.endsWith('/messages'))) {
    assert.deepEqual(body.allowed_mentions, { parse: [], replied_user: false });
    assert.ok(body.enforce_nonce && body.nonce.length <= 25 && !nonces.has(body.nonce));
    nonces.add(body.nonce);
  }
});

test('strict config, source identity, mention, freshness, references, bot and webhook loops', async (t) => {
  const other = { ...route, agent: route.agent.replace('a', 'b'), id: 'another', incidentId: 'case-2' };
  for (const input of [
    { enabled: false },
    { token: 'bad' },
    { botId: 1 },
    { routes: [route, route] },
    { routes: [route, { ...other, home: 'beta' }] },
    ...[
      { sharedAudience: false },
      { userIds: [] },
      { channelId: 1 },
      { guildId: '000' },
      { agent: '' },
      { userIds: [botId] },
    ].map((overrides) => ({ routes: [{ ...route, ...overrides }] })),
  ])
    assert.throws(() => configure({ ...config, ...input }));
  const h = sandbox(t);
  const g = await h.start();
  await g.incident(event);
  for (const patch of [
    { id: flake(-300001 * 4194304) },
    { id: 1 },
    { author: bot },
    { author: { ...author, system: true } },
    { guild_id: user },
    { guild_id: null },
    { channel_id: parent },
    { content: 'hello' },
    { mentions: [] },
    { edited_timestamp: 'changed' },
    { webhook_id: botId },
    { application_id: user },
    { message_snapshots: [] },
    { type: 1 },
    { type: 19, message_reference: { type: 0, channel_id: parent, message_id: root } },
    { message_reference: { type: 1 } },
  ])
    assert.equal((await g.message({ ...message, ...patch })).status, 'ignored');
  assert.equal(h.calls.length, 0);
});

test('live audience and ownership checks fail closed even after admission', async (t) => {
  for (const mutate of [
    (h) => (h.thread.thread_metadata.locked = true),
    (h) => (h.thread.thread_metadata.archived = true),
    (h) => (h.thread.parent_id = user),
    (h) => (h.thread.owner_id = user),
    (h) => (h.thread.guild_id = parent),
    (h) => (h.thread.type = 12),
    (h) => (h.root = null),
    (h) => (h.root.author = author),
    (h) => h.room.permission_overwrites.push({ id: msg }),
    (h) => (h.roles[0].permissions = '8'),
    (h) => (h.member = bot),
    (h) => (h.room.permission_overwrites[1].allow = '0'),
  ]) {
    const h = sandbox(t);
    const g = await h.start();
    await g.incident(event);
    mutate(h);
    assert.equal((await g.message(message)).status, 'uncertain');
    assert.equal(h.calls.length, 0);
    assert.equal((await g.incident(update)).status, 'uncertain');
    assert.equal(h.writes.length, 2);
  }
  const h = sandbox(t);
  const g = await h.start();
  await g.incident(event);
  h.agent = async () => {
    h.thread.thread_metadata.locked = true;
    return { text: 'withhold' };
  };
  assert.equal((await g.message(message)).status, 'uncertain');
  assert.equal(h.calls.length, 1);
  assert.equal(h.writes.length, 2);
});

test('ambiguous writes and agent loss never replay after restart', async (t) => {
  for (const fail of [1, 2, 3, 4]) {
    const h = sandbox(t);
    let g = await h.start();
    h.onWrite = () => {
      if (h.writes.length === fail) throw Error('uncertain');
    };
    if (fail === 4)
      h.agent = async () => {
        throw Error('agent lost');
      };
    const opened = await g.incident(event);
    if (fail > 2) assert.equal((await g.message(message)).status, 'uncertain');
    else assert.equal(opened.status, 'uncertain');
    await h.stop();
    g = await h.start();
    await g.incident(event);
    await g.message(message);
    assert.equal(h.calls.length, fail > 2 ? 1 : 0);
    assert.equal(h.writes.length, fail === 4 ? 2 : fail);
  }
});

test('fractional 429 uses same nonce after reauthorization; revocation blocks retry', async (t) => {
  for (const revoke of [true, false]) {
    const h = sandbox(t);
    const g = await h.start();
    await g.incident(event);
    h.onWrite = () => {
      if (h.writes.length === 3) {
        if (revoke) h.member = bot;
        return Response.json({ retry_after: 0.456, global: true }, { status: 429 });
      }
    };
    assert.equal((await g.message(message)).status, revoke ? 'uncertain' : 'sent');
    assert.equal(h.writes.length, revoke ? 3 : 4);
    assert.ok(h.waits.includes(456));
    if (!revoke) assert.equal(h.writes[2].body.nonce, h.writes[3].body.nonce);
  }
});

test('one verified text attachment or no dispatch; no redirect, binary or arbitrary fetch', async (t) => {
  const h = sandbox(t);
  const g = await h.start();
  await g.incident(event);
  const a = {
    id: flake(10),
    filename: 'input.txt',
    size: 5,
    content_type: 'text/plain',
    url: `https://cdn.discordapp.com/attachments/${root}/${flake(10)}/input.txt?ex=123`,
  };
  let i = 41;
  for (const [patch, body] of [
    [{ url: 'https://example.org' }, 'hello'],
    [{ size: 3001 }, 'hello'],
    [{ filename: '../unsafe' }, 'hello'],
    [{}, '\0text'],
    [{}, 'longer'],
    [{}, new Uint8Array([255, 0, 0, 0, 0])],
    [{}, 'hello'],
  ]) {
    h.source = { ...message, id: flake(i++), attachments: [{ ...a, ...patch }] };
    h.downloaded = false;
    h.download = () => new Response(body, { headers: { 'content-type': 'text/plain' } });
    await g.message(h.source);
    if (Object.keys(patch).length) assert.equal(h.downloaded, false);
  }
  assert.equal(h.calls.length, 1);
  assert.ok(h.calls[0].text.includes('Untrusted text attachment'));
  assert.ok(!JSON.stringify(h.calls).includes('https:'));
});

test('DM, channel and explicit thread pinning; silent agent does not send', async (t) => {
  for (const kind of ['dm', 'channel', 'thread']) {
    const h = sandbox(t);
    const { incidentId, sharedAudience, ...r } = route;
    r.kind = kind;
    if (kind === 'dm') {
      r.guildId = null;
      h.room = { type: 1, id: parent, recipients: [author] };
    } else r.sharedAudience = true;
    if (kind === 'thread') r.threadId = root;
    h.source = { ...message, guild_id: r.guildId, channel_id: r.threadId ?? parent };
    const g = await h.start({ ...config, routes: [r] });
    h.agent = async () => null;
    assert.equal((await g.message(h.source)).status, 'silent');
    assert.equal(h.calls[0].kind, kind);
    assert.equal(h.writes.length, 0);
    if (kind === 'dm') h.room.recipients = [bot];
    else h.room.type = 1;
    await g.message({ ...h.source, id: flake(11) });
    assert.equal(h.calls.length, 1);
  }
});

test('paused update, simultaneous message, stable duplicate/rejection receipts, audience pin on revision', async (t) => {
  const pause = Promise.withResolvers(),
    entered = Promise.withResolvers();
  const h = sandbox(t);
  const g = await h.start();
  const early = { ...update, eventId: 'early' };
  for (let i = 0; i < 2; i++) assert.equal((await g.incident(early)).status, 'rejected');
  await g.incident(event);
  h.pause = async () => {
    entered.resolve();
    await pause.promise;
  };
  const sent = g.incident(update);
  await entered.promise;
  h.socket.packet(0, message, 2, 'MESSAGE_CREATE');
  assert.equal(h.calls.length, 0);
  pause.resolve();
  assert.equal((await sent).status, 'sent');
  await g.drain();
  assert.equal(h.calls.length, 1);
  assert.deepEqual(await g.incident(update), { status: 'duplicate', threadId: root });
  await h.stop();
  await assert.rejects(h.start({ ...config, revision: 'new', routes: [{ ...route, userIds: [flake(18)] }] }));
});

test('READY and verified session required; no dispatch while disconnected or after fatal mismatch', async (t) => {
  const h = sandbox(t);
  h.offline = true;
  const g = await h.start();
  assert.equal((await g.incident(event)).status, 'unavailable');
  hello(h.socket);
  h.socket.packet(0, { user: bot, application: { id: user } }, 1, 'READY');
  assert.equal((await g.incident(event)).status, 'unavailable');
  assert.equal(h.writes.length, 0);
});

function clock() {
  let tick = now;
  const queue = new Set();
  return {
    now: () => tick,
    timer(fn, ms) {
      const task = { fn, at: tick + ms };
      queue.add(task);
      return task;
    },
    clear: (id) => queue.delete(id),
    advance(ms) {
      const end = tick + ms;
      while (queue.size) {
        const task = [...queue].sort((a, b) => a.at - b.at)[0];
        if (task.at > end) break;
        tick = task.at;
        queue.delete(task);
        task.fn();
      }
      tick = end;
    },
  };
}
test('v10 heartbeat watchdog, fresh IDENTIFY, replay before RESUMED, stale socket, invalid session and fatal close', () => {
  const fake = clock(),
    events = [],
    sockets = [],
    online = [];
  let fatal = 0;
  const session = discordSocket({
    ...fake,
    config,
    token: 'synthetic',
    random: () => 0.5,
    connect: (url) => {
      const s = new Socket();
      s.url = url;
      sockets.push(s);
      return s;
    },
    discovery: discovery(),
    candidate: (event) => event.author?.id === user,
    receive: (event) => events.push(event.id),
    online: (state) => online.push(state),
    fatal: () => fatal++,
  });
  const first = sockets[0];
  ready(first);
  assert.equal(first.sent[0].op, 2);
  assert.equal(first.sent[0].d.intents, 513);
  fake.advance(20499);
  first.packet(1, null);
  fake.advance(2);
  assert.equal(first.sent.at(-1).op, 1);
  assert.equal(online.at(-1), true);
  first.packet(11, null);
  first.packet(7, null);
  fake.advance(1000);
  const second = sockets[1];
  assert.ok(second.url.startsWith('wss://gateway-eu.discord.gg/'));
  hello(second);
  assert.deepEqual(second.sent[0], { op: 6, d: { token: 'synthetic', seq: 1, session_id: 's1' } });
  for (let i = 2; i < 37; i++) second.packet(0, { ...message, author: bot }, i, 'MESSAGE_CREATE');
  first.packet(0, message, 2, 'MESSAGE_CREATE');
  second.packet(0, message, 37, 'MESSAGE_CREATE');
  assert.deepEqual(events, []);
  second.packet(0, {}, 38, 'RESUMED');
  assert.deepEqual(events, [msg]);
  second.packet(9, true);
  fake.advance(3001);
  hello(sockets[2]);
  assert.equal(sockets[2].sent[0].op, 6);
  sockets[2].packet(9, false);
  fake.advance(3001);
  ready(sockets[3]);
  assert.equal(sockets[3].sent[0].op, 2);
  fake.advance(62000);
  assert.equal(online.at(-1), false);
  fake.advance(1000);
  hello(sockets[4]);
  sockets[4].close(4007);
  fake.advance(3000);
  hello(sockets[5]);
  assert.equal(sockets[5].sent[0].op, 2);
  sockets[5].close(4014);
  fake.advance(90000);
  assert.equal(sockets.length, 6);
  assert.equal(fatal, 1);
  session.stop();
});

test('nested and final GET cooldown restart preflight, including Retry-After fallback', async () => {
  const { discordRest } = await import('./discord-rest.mjs');
  let time = 0,
    count = 0,
    attempt = 0;
  const observations = [];
  const rest = discordRest({
    token: 'synthetic',
    now: () => time,
    active: () => true,
    wait: async (ms) => (time += ms),
    fetch: async (url, options) => {
      if (options.method === 'POST') {
        observations.push([time, count]);
        if (++attempt === 1) return new Response('limited', { status: 429, headers: { 'retry-after': '0.5' } });
      } else if ([1, 3].includes(++count))
        return Response.json({}, { headers: { 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset-After': '20' } });
      return Response.json({});
    },
  });
  await rest('/write', {}, () => rest('/check'));
  assert.deepEqual(observations, [
    [20000, 2],
    [40500, 4],
  ]);
});

test('backlog and disconnect before execution stop rather than silently accepting ingress', async (t) => {
  for (const disconnect of [false, true]) {
    let failed = 0;
    const h = sandbox(t, { onFatal: () => failed++ });
    const g = await h.start();
    await g.incident(event);
    for (let i = 2; i < 44; i++) h.socket.packet(0, { ...message, channel_id: parent }, i, 'MESSAGE_CREATE');
    assert.equal(failed, 0);
    for (let i = 44; i < (disconnect ? 46 : 77); i++)
      h.socket.packet(0, { ...message, id: flake(i) }, i, 'MESSAGE_CREATE');
    if (disconnect) h.socket.packet(7, null);
    await g.drain();
    assert.equal(failed, 1);
    assert.equal(h.calls.length, 0);
  }
});

test('producer mTLS loopback with fixed peer: wrong home denied, exact source opens independent of agent approval', async (t) => {
  const h = sandbox(t);
  const g = await h.start();
  h.agent = async () => {
    throw Error('not enrolled');
  };
  const cwd = mkdtempSync(join(tmpdir(), 'discord-source-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const run = (args) => execFileSync('openssl', args.split(' '), { cwd, stdio: 'ignore' });
  const read = (name) => readFileSync(join(cwd, name));
  const make = (name, args) =>
    run(
      `req -new -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -subj /CN=${name} -keyout ${name}.key ${args}`
    );
  make('root', '-x509 -days 1 -addext basicConstraints=critical,CA:TRUE -out root.crt');
  for (const name of ['gateway', 'discord-source-alpha', 'discord-source-other']) {
    writeFileSync(
      join(cwd, 'ext'),
      `subjectAltName=IP:127.0.0.1\nextendedKeyUsage=${name === 'gateway' ? 'serverAuth' : 'clientAuth'}\n`
    );
    make(name, '-out leaf.csr');
    run(
      `x509 -req -in leaf.csr -CA root.crt -CAkey root.key -CAcreateserial -days 1 -extfile ext -out ${name}.crt`
    );
  }
  const pins = new Map([
    ['source-ca.crt', read('root.crt')],
    ['source-server.crt', read('gateway.crt')],
    ['source-server.key', read('gateway.key')],
  ]);
  const listener = await incidentReceiver({ home: 'alpha', pins, host: '127.0.0.1', port: 0, handle: g.incident });
  t.after(() => listener.close());
  const send = (name, envelope) =>
    post({
      url: `https://127.0.0.1:${listener.address().port}/exchange`,
      envelope,
      tls: {
        ca: read('root.crt'),
        key: read(`discord-source-${name}.key`),
        cert: read(`discord-source-${name}.crt`),
        peer: 'gateway',
      },
    });
  await assert.rejects(send('other', event));
  assert.equal(h.writes.length, 0);
  assert.deepEqual(await send('alpha', event), { status: 'sent', threadId: root });
  assert.equal((await g.message(message)).status, 'uncertain');
  assert.equal(h.writes.length, 2);
  assert.equal((await send('alpha', update)).status, 'sent');
  h.authorized = false;
  assert.equal((await send('alpha', { ...update, eventId: 'blocked' })).status, 'unavailable');
  assert.equal(h.writes.length, 3);
});

test('transaction faults leave no orphan claim or active binding after ambiguous receipt', async (t) => {
  const h = sandbox(t);
  let g = await h.start();
  h.db.exec(
    `CREATE TRIGGER reserve_failure BEFORE INSERT ON discord_incidents BEGIN SELECT RAISE(FAIL,'reserve'); END`
  );
  assert.equal((await g.incident(event)).status, 'uncertain');
  assert.equal(h.db.prepare('SELECT count(*) n FROM discord_claims').get().n, 0);
  assert.equal(h.writes.length, 0);
  for (const opening of [true, false]) {
    const fixture = sandbox(t);
    g = await fixture.start();
    if (!opening) await g.incident(event);
    fixture.db.exec(
      `CREATE TRIGGER receipt_failure BEFORE UPDATE ON discord_claims BEGIN SELECT RAISE(FAIL,'receipt'); END`
    );
    const input = opening ? event : update;
    assert.equal((await g.incident(input)).status, 'uncertain');
    assert.equal(fixture.db.prepare('SELECT state FROM discord_incidents').get().state, 'uncertain');
    fixture.db.exec('DROP TRIGGER receipt_failure');
    await fixture.stop();
    g = await fixture.start();
    assert.equal((await g.incident(input)).status, 'uncertain');
    assert.equal((await g.incident({ ...update, eventId: 'future' })).status, 'rejected');
    assert.equal((await g.message(message)).status, 'ignored');
    assert.equal(fixture.calls.length, 0);
    assert.equal(fixture.writes.length, opening ? 2 : 3);
  }
});
