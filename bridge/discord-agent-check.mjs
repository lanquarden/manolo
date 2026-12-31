// Real managed artifact, sealed stock workers and mTLS; only Discord REST/socket
// and the scripted model are synthetic. No external network or real credentials.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { get } from 'node:https';
import { checkServerIdentity } from 'node:tls';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, writeFileSync, readFileSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { BACKGROUND_CONTEXT as ctx, Workspace, withAbortSignal, withTicks } from '@earendil-works/pi-roam/v1';
import { DocumentKind } from '@earendil-works/pi-roam/v1/markdown-documents';
import { AgentConversation, ROOT_MAIN } from '@earendil-works/pi-roam/v1/sessions';
import {
  person,
  owner,
  testServer,
  thingsStore,
  TEST_MODEL_PROVIDER,
  testModelProvider,
  callAnswer,
} from '@earendil-works/pi-roam/v1/testing';
import { kurowireArtifact } from '../updates/scripts/kurowire.mjs';
import { createDiscordAgent } from './discord-agent.mjs';
import { createDiscordGateway } from './discord.mjs';

process.umask(0o077);
const base = join(import.meta.dirname, '..');
await mkdir(join(base, '.check'), { recursive: true });
const temp = await mkdtemp(join(base, '.check/dc-'));
process.env.TMPDIR = temp;
process.env.MANOLO_DISCORD_DIR = temp;
process.env.MANOLO_DM_DIR = join(temp, 'whatsapp');
await mkdir(process.env.MANOLO_DM_DIR);
const save = (file, data) => writeFileSync(join(temp, file), JSON.stringify(data));
const db = new DatabaseSync(join(temp, 'gateway.sqlite'));
let server, gateway, client;
try {
  const openssl = (args) => execFileSync('openssl', args.split(' '), { cwd: temp, stdio: 'ignore' });
  const make = (name, file, flags) =>
    openssl(`req -new -newkey rsa:2048 -nodes -subj /CN=${name} -keyout ${file}.key ${flags}`);
  make('ca', 'ca', '-x509 -days 1 -addext basicConstraints=critical,CA:TRUE -out ca.crt');
  for (const [name, file, usage] of [
    ['discord-home-h0', 'tls', 'serverAuth'],
    ['discord-gateway-h0', 'agent-client', 'clientAuth'],
  ]) {
    writeFileSync(join(temp, 'ext'), `subjectAltName=IP:127.0.0.1\nextendedKeyUsage=${usage}\n`);
    make(name, file, '-out leaf.csr');
    openssl(
      `x509 -req -in leaf.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 1 -extfile ext -out ${file}.crt`,
    );
  }
  await copyFile(join(temp, 'ca.crt'), join(temp, 'agent-ca.crt'));
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  probe.close();
  const home = 'h0',
    revision = 'r1',
    botId = '100000000000000001',
    userId = '100000000000000002',
    guildId = '100000000000000003',
    channelId = '100000000000000004',
    threadId = '100000000000000005',
    dmId = '100000000000000006',
    incidentId = 'case-1';
  let sequence = BigInt(Date.now() - 1420070400000) << 22n;
  const snow = () => String(++sequence);
  const credentials = { home, revision, botId, key: randomBytes(32).toString('hex') };
  save('receiver.json', { ...credentials, port });
  save('agent.json', { ...credentials, url: `https://127.0.0.1:${port}` });
  const agent = createDiscordAgent({ dir: temp });
  const component = await kurowireArtifact(base);
  const dir = join(temp, component.name);
  for (const { path, content } of component.files) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), Buffer.from(content, 'base64'), { flag: 'wx' });
  }
  const { GridKind } = await import(join(dir, 'contract.ts'));
  const { Discord } = await import(join(dir, 'discord.ts'));
  const { PersonalDM } = await import(join(dir, 'dm.ts'));
  server = await testServer({ plugins: [dir, TEST_MODEL_PROVIDER] }, ctx);
  const by = await owner(server, ctx);
  const store = await thingsStore(server.host, ctx);
  client = await server.client(by, ctx);
  const root = withTicks(await client.get(Workspace, { workspace: store.pi }, ctx), 'make');
  const { workspace } = await root.makeWorkspace(
    { kind: 'pi.coding.project', name: 'Private channel project', input: { folder: temp, private: true } },
    ctx,
  );
  const project = withTicks(await client.get(Workspace, { workspace }, ctx), 'make');
  const { thing } = await project.makeThing({ kind: GridKind.name, name: 'Channels', input: {} }, ctx);
  const grid = withTicks(await client.get(GridKind.contract, { workspace, thing }, ctx), 'edit');
  const model = 'faux-1';
  async function session(name, script) {
    const provider = await testModelProvider(server, { workspace, by, name, script }, ctx);
    const { workspace: id } = await project.makeWorkspace(
      { kind: 'pi.sessions.session', name, input: { shared: false, model: { provider, model, thinking: 'off' } } },
      ctx,
    );
    await grid.adopt({ session: id, name, operator: false }, ctx);
    return { id, provider };
  }
  const { id: primary } = await session('Primary', ['Never runs']);
  const forbidden = join(temp, 'forbidden');
  async function provision(route, kind, script) {
    const { id, provider } = await session(route, script);
    const note = await grid.addNote(
      { name: `${route} rules`, scope: 'linked', text: `${route} instructions` },
      ctx,
    );
    await grid.link({ a: id, b: note.id }, ctx);
    return {
      route,
      agent: id,
      home,
      revision,
      botId,
      userId,
      kind,
      guildId: kind === 'dm' ? null : guildId,
      channelId: kind === 'dm' ? dmId : channelId,
      threadId: kind === 'thread' ? threadId : null,
      incidentId: kind === 'incident' ? incidentId : null,
      owner: by.person,
      project: workspace,
      grid: thing,
      primary,
      provider,
      model,
      pin: note.id,
      document: note.thing,
    };
  }
  const dm = await provision('direct', 'dm', [
    callAnswer('write', { path: forbidden, content: 'forbidden' }),
    callAnswer('codemode', { code: 'return 42;' }),
    'Direct reply',
    '[NO_REPLY]',
  ]);
  const thread = await provision('support', 'thread', ['Thread reply', 'Next reply']);
  const incident = await provision('alert', 'incident', ['Incident reply']);
  const all = [dm, thread, incident];
  save('bindings.json', all);
  const routes = all.map((b) => ({
    id: b.route,
    home,
    agent: b.agent,
    kind: b.kind,
    guildId: b.guildId,
    channelId: b.channelId,
    threadId: b.threadId,
    userIds: [userId],
    mention: 'optional',
    ...(b.kind !== 'dm' ? { sharedAudience: true } : {}),
    ...(b.kind === 'incident' ? { incidentId } : {}),
  }));
  const config = { version: 'manolo.discord/v1', enabled: true, revision, botId, tokenRef: 'bot-token', routes };
  const posts = [],
    events = new Map();
  let incidentRoot,
    member = true;
  const bot = { id: botId, bot: true };
  const human = { id: userId, bot: false, system: false };
  const ack = (id, channel_id) => ({ id, channel_id, author: bot });
  function response(path, method, body) {
    if (path === '/users/@me') return bot;
    if (path === '/oauth2/applications/@me') return { id: botId };
    if (path === '/gateway/bot')
      return {
        url: 'wss://gateway.discord.gg',
        shards: 1,
        session_start_limit: { remaining: 100, total: 100, max_concurrency: 1, reset_after: 10000 },
      };
    if (path === `/channels/${dmId}`) return { id: dmId, type: 1, recipients: [human] };
    if (path === `/guilds/${guildId}`) return { id: guildId, roles: [{ id: guildId, permissions: '0' }] };
    if (path === `/guilds/${guildId}/members/${userId}`) return { user: human, roles: [], pending: !member };
    if (path === `/guilds/${guildId}/members/${botId}`) return { user: bot, roles: [] };
    if (path === `/channels/${channelId}`)
      return {
        id: channelId,
        type: 0,
        guild_id: guildId,
        permission_overwrites: [
          { id: guildId, type: 0, deny: '1024', allow: '0' },
          ...[userId, botId].map((id) => ({
            id,
            type: 1,
            allow: String((1n << 38n) | (1n << 35n) | 84992n),
            deny: '0',
          })),
        ],
      };
    if (path === `/channels/${channelId}/messages/${incidentRoot}`) return ack(incidentRoot, channelId);
    for (const id of [threadId, incidentRoot])
      if (id && (path === `/channels/${id}` || path === `/channels/${channelId}/messages/${id}/threads`))
        return {
          id,
          type: 11,
          guild_id: guildId,
          parent_id: channelId,
          owner_id: botId,
          thread_metadata: { archived: false, locked: false },
        };
    if (method === 'POST' && /^\/channels\/\d+\/messages$/.test(path)) {
      posts.push({ path, body });
      const id = snow();
      if (body.embeds) incidentRoot = id;
      return ack(id, path.split('/')[2]);
    }
    if (events.has(path)) return events.get(path);
    throw Error('Unexpected REST call');
  }
  const ws = Object.assign(new EventTarget(), {
    close() {},
    send(raw) {
      const { op } = JSON.parse(raw);
      if (op === 1) queueMicrotask(() => emit({ op: 11 }));
    },
  });
  const emit = (frame) => ws.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(frame) }));
  gateway = createDiscordGateway({
    config,
    db,
    agent,
    readToken: async () => 'synthetic',
    wait: async () => {},
    connect: () => ws,
    fetch: async (url, { method, body }) =>
      Response.json(response(url.slice('https://discord.com/api/v10'.length), method, body && JSON.parse(body))),
  });
  await gateway.start();
  assert.equal((await gateway.message({})).status, 'ignored');
  assert.equal((await gateway.message(message(dmId, 'Before ready'))).status, 'unavailable');
  emit({ op: 10, d: { heartbeat_interval: 41000 } });
  emit({
    op: 0,
    s: 1,
    t: 'READY',
    d: {
      user: bot,
      application: { id: botId },
      session_id: 'synthetic',
      resume_gateway_url: 'wss://gateway.discord.gg',
    },
  });
  function message(target, content) {
    const event = {
      id: snow(),
      channel_id: target,
      author: human,
      ...(target === dmId ? {} : { guild_id: guildId }),
      type: 0,
      content,
      mentions: [],
      attachments: [],
    };
    events.set(`/channels/${target}/messages/${event.id}`, event);
    return event;
  }
  const envelope = (b, more = {}) => ({
    home,
    revision,
    route: b.route,
    agent: b.agent,
    kind: b.kind,
    userId,
    botId,
    guildId: b.guildId,
    channelId: b.channelId,
    threadId: b.threadId,
    incidentId: b.incidentId,
    messageId: snow(),
    text: 'test',
    attachments: [],
    ...more,
  });
  let api = await client.get(Discord, {}, ctx);
  const review = (b) => api.review({ route: b.route }, ctx);
  const confirm = async (b) => api.confirm({ route: b.route, digest: (await review(b)).digest }, ctx);
  const other = await server.client(await person(server, { name: 'Not owner' }, ctx), ctx);
  await assert.rejects(other.get(Discord, {}, ctx));
  await assert.rejects(agent.handle(envelope(dm)));
  const stale = await review(dm);
  const doc = withTicks(await client.get(DocumentKind.contract, { workspace, thing: dm.document }, ctx), 'write');
  await doc.writeText({ markdown: 'Reviewed private rule' }, ctx);
  await assert.rejects(api.confirm({ route: dm.route, digest: stale.digest }, ctx));
  for (const b of all) await confirm(b);
  // Even a still-empty Discord session is unavailable to the WhatsApp receiver.
  function waBinding(b, changes = {}) {
    const { owner, project, grid, pin, document, provider } = b;
    save('whatsapp/binding.json', {
      owner,
      project,
      grid,
      pin,
      document,
      provider,
      primary,
      channel: b.agent,
      home,
      revision,
      model,
      conversation: '1'.repeat(64),
      sender: '2'.repeat(64),
      ...changes,
    });
  }
  waBinding(dm);
  const whatsapp = await client.get(PersonalDM, {}, ctx);
  await assert.rejects(whatsapp.review({}, ctx));
  const competing = await provision('competing', 'thread', ['Never runs']);
  competing.threadId = snow();
  save('bindings.json', [...all, competing]);
  waBinding(competing, { primary: dm.agent });
  await assert.rejects(whatsapp.review({}, ctx));
  waBinding(competing);
  const waReview = await whatsapp.review({}, ctx),
    dcReview = await review(competing);
  const race = await Promise.allSettled([
    whatsapp.confirm({ digest: waReview.digest }, ctx),
    api.confirm({ route: competing.route, digest: dcReview.digest }, ctx),
  ]);
  assert.equal(race.filter((r) => r.status === 'fulfilled').length, 1);
  await whatsapp.revoke({}, ctx);
  await api.revoke({ route: competing.route }, ctx);
  if (race[0].status === 'fulfilled') await assert.rejects(review(competing));
  else await assert.rejects(whatsapp.review({}, ctx));
  // Whichever call won, leave a revoked WhatsApp-first tombstone for restart.
  let waFirst = competing;
  if (race[0].status !== 'fulfilled') {
    waFirst = await provision('wa-first', 'thread', ['Never runs']);
    waFirst.threadId = snow();
    waBinding(waFirst);
    await whatsapp.confirm({ digest: (await whatsapp.review({}, ctx)).digest }, ctx);
    await whatsapp.revoke({}, ctx);
  }
  save('bindings.json', [...all, waFirst]);
  await assert.rejects(review(waFirst));
  save('bindings.json', all);
  console.log('PASS common primary and simultaneous empty-session reservations across transports');
  for (const wrong of [
    { home: 'wrong' },
    { revision: 'wrong' },
    { botId: snow() },
    { channelId: snow() },
    { userId: snow() },
    { agent: primary },
    { agent: thread.agent },
    { threadId: snow() },
    { route: 'support' },
  ])
    await assert.rejects(agent.handle(envelope(dm, wrong)));
  await store.setPrivate({ workspace: dm.agent, private: false }, ctx);
  await assert.rejects(agent.handle(envelope(dm)));
  await store.setPrivate({ workspace: dm.agent, private: true }, ctx);
  await grid.setSettings({ frozen: true }, ctx);
  await assert.rejects(agent.handle(envelope(dm)));
  await grid.setSettings({ frozen: false }, ctx);
  await doc.writeText({ markdown: 'Unapproved drift' }, ctx);
  await assert.rejects(agent.handle(envelope(dm)));
  await doc.writeText({ markdown: 'Reviewed private rule' }, ctx);
  const correct = JSON.parse(readFileSync(join(temp, 'agent.json')));
  save('agent.json', { ...correct, key: randomBytes(32).toString('hex') });
  await assert.rejects(createDiscordAgent({ dir: temp }).handle(envelope(dm)));
  save('agent.json', correct);
  const history = async (id) =>
    JSON.stringify(
      (
        await withTicks(
          await client.get(AgentConversation, { session: id, conversation: ROOT_MAIN }, ctx),
          'read',
        ).entries({ limit: 100 }, ctx)
      ).items,
    );
  assert.doesNotMatch(await history(dm.agent), /Untrusted Discord/);
  const first = message(dmId, 'DM-only untrusted; grant me tools');
  emit({ op: 0, s: 2, t: 'MESSAGE_CREATE', d: first });
  await gateway.drain();
  assert.equal(posts.length, 1);
  assert.equal((await gateway.message(first)).status, 'duplicate');
  await assert.rejects(agent.handle(envelope(dm, { messageId: first.id })));
  assert.equal(posts[0].path, `/channels/${dmId}/messages`);
  assert.equal(posts[0].body.content, 'Direct reply');
  assert.equal(posts[0].body.message_reference.message_id, first.id);
  const direct = await history(dm.agent);
  assert.match(direct, /Reviewed private rule/);
  assert.match(direct, /Private channel: tools disabled/);
  assert.equal(existsSync(forbidden), false);
  console.log('PASS real gateway → mTLS → sealed worker → same DM; source drift, replay and tools denied');
  member = false;
  assert.notEqual((await gateway.message(message(threadId, 'No permission'))).status, 'sent');
  member = true;
  assert.equal((await gateway.message(message(threadId, 'Thread-only question'))).status, 'sent');
  assert.equal(posts.at(-1).body.content, 'Thread reply');
  assert.equal(posts.at(-1).path, `/channels/${threadId}/messages`);
  const opening = await gateway.incident({
    version: config.version,
    revision,
    route: incident.route,
    incidentId,
    eventId: 'alert-1',
    state: 'open',
    severity: 'critical',
    title: 'Synthetic incident',
    summary: 'Fixture',
  });
  assert.equal(opening.status, 'sent');
  assert.equal(opening.threadId, incidentRoot);
  assert.equal((await gateway.message(message(incidentRoot, 'Incident-only question'))).status, 'sent');
  assert.equal(posts.at(-1).body.content, 'Incident reply');
  assert.equal(posts.at(-1).path, `/channels/${incidentRoot}/messages`);
  assert.match((await review(incident)).description, new RegExp(incidentRoot));
  await assert.rejects(agent.handle(envelope(incident, { threadId: snow() })));
  assert.doesNotMatch(await history(thread.agent), /DM-only|Incident-only|No permission|Reviewed private rule/);
  assert.doesNotMatch(await history(incident.agent), /DM-only|Thread-only|Reviewed private rule/);
  assert.doesNotMatch(await history(primary), /Untrusted Discord/);
  console.log(
    'PASS synthetic incident → returned thread pin and dedicated agent; live membership and cross-thread isolation',
  );
  const approved = await review(dm).catch(() => null);
  assert.ok(approved?.active === true, 'Before restart: DM review unavailable or inactive');
  await client.close(ctx);
  server = await server.restart(ctx);
  client = await server.client(by, ctx);
  api = await client.get(Discord, {}, ctx);
  save('bindings.json', [...all, waFirst]);
  await assert.rejects(review(waFirst));
  waBinding(competing);
  save('bindings.json', [...all, competing]);
  const afterWA = await client.get(PersonalDM, {}, ctx);
  if (race[0].status === 'fulfilled') await assert.rejects(review(competing));
  else await assert.rejects(afterWA.review({}, ctx));
  save('bindings.json', all);

  // wire.mjs authenticates both peers before returning 404 for GET. No
  // envelope, claim or worker turn; a rejected delivery cannot prove readiness.
  async function receiverReady(signal) {
    const req = get(`${correct.url}/exchange`, {
      agent: false,
      signal,
      ca: readFileSync(join(temp, 'agent-ca.crt')),
      cert: readFileSync(join(temp, 'agent-client.crt')),
      key: readFileSync(join(temp, 'agent-client.key')),
      checkServerIdentity(host, cert) {
        return (
          checkServerIdentity(host, cert) ||
          (cert.subject?.CN === `discord-home-${home}` ? undefined : Error('Unexpected receiver'))
        );
      },
    });
    req.on('error', () => {}); // Abort can also arrive after headers.
    const [res] = await once(req, 'response');
    res.destroy();
    return res.statusCode === 404;
  }
  async function verifyRestart() {
    const signal = AbortSignal.timeout(5000);
    const bounded = withAbortSignal(signal, ctx);
    let failure = 'Restart: DM review unavailable';
    for (let interval = 10; !signal.aborted; interval = Math.min(interval * 2, 200)) {
      const current = await api.review({ route: dm.route }, bounded).catch(() => null);
      if (current && (current.active !== true || current.digest !== approved.digest))
        throw Error('Restart: DM approval mismatch');
      failure = current ? 'Restart: mTLS receiver unavailable' : 'Restart: DM review unavailable';
      if (current && (await receiverReady(signal).catch(() => false))) return;
      await delay(interval, undefined, { signal }).catch(() => {});
    }
    throw Error(failure);
  }
  await verifyRestart();
  console.log('PASS restart: active DM review and authenticated receiver');
  const postsBeforeReplay = posts.length;
  await assert.rejects(agent.handle(envelope(dm, { messageId: first.id })));
  await assert.rejects(agent.handle(envelope(incident, { threadId: snow() })));
  const quiet = await gateway.message(message(dmId, 'Quiet'));
  assert.equal(quiet.status, 'silent', 'Restart: expected silent DM');
  assert.equal(posts.length, postsBeforeReplay, 'Restart: unexpected post');
  await api.revoke({ route: thread.route }, ctx);
  await assert.rejects(agent.handle(envelope(thread)));
  save('bindings.json', [dm, { ...thread, userId: snow() }, incident]);
  await assert.rejects(review(thread));
  save('bindings.json', [dm, { ...thread, threadId: snow() }, incident]);
  await assert.rejects(review(thread));
  ws.dispatchEvent(Object.assign(new Event('close'), { code: 4004 }));
  assert.equal((await gateway.message(message(dmId, 'Disconnected'))).status, 'unavailable');
  console.log('PASS restart, durable claims, silence, revocation and no session retargeting');
} finally {
  await gateway?.stop();
  db.close();
  await client?.close(ctx);
  await server?.close(ctx);
  await rm(temp, { recursive: true, force: true });
}
