import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as wait } from 'node:timers/promises';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { BACKGROUND_CONTEXT as ctx, Workspace, withTicks, until, withAbortSignal } from '@earendil-works/pi-roam/v1';
import { ROOT_MAIN, SessionControl } from '@earendil-works/pi-roam/v1/sessions';
import { owner, testServer, thingsStore, TEST_MODEL_PROVIDER, testModelProvider, callAnswer } from '@earendil-works/pi-roam/v1/testing';
import { kurowireArtifact } from '../updates/scripts/kurowire.mjs';
import { whatsappRouter } from '../gateway/whatsapp.mjs';
import { whatsappGridFixtures } from './whatsapp-grid.mjs';

process.umask(0o077);
const base = join(import.meta.dirname, '..');
await mkdir(join(base, '.check'), { recursive: true });
const temp = await mkdtemp(join(base, '.check/wa-'));
process.env.TMPDIR = temp;
const db = new DatabaseSync(':memory:');
let server, client, router;
try {
  const component = await kurowireArtifact(base);
  const dir = join(temp, component.name);
  for (const { path, content } of component.files) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), Buffer.from(content, 'base64'), { flag: 'wx' });
  }
  const { GridKind } = await import(join(dir, 'contract.ts'));
  server = await testServer({ plugins: [dir, TEST_MODEL_PROVIDER] }, ctx);
  const by = await owner(server, ctx);
  const store = await thingsStore(server.host, ctx);
  client = await server.client(by, ctx);
  const root = withTicks(await client.get(Workspace, { workspace: store.pi }, ctx), 'make');
  const { workspace } = await root.makeWorkspace({
    kind: 'pi.coding.project', name: 'Private demo', input: { folder: temp, private: true },
  }, ctx);
  const project = withTicks(await client.get(Workspace, { workspace }, ctx), 'make');
  const { thing } = await project.makeThing({ kind: GridKind.name, name: 'Channel', input: {} }, ctx);
  const grid = withTicks(await client.get(GridKind.contract, { workspace, thing }, ctx), 'edit');
  async function agent(name, script) {
    const provider = await testModelProvider(server, { workspace, by, name, script }, ctx);
    const { workspace: session } = await project.makeWorkspace({ kind: 'pi.sessions.session', name,
      input: { shared: false, model: { provider, model: 'faux-1', thinking: 'off' } },
    }, ctx);
    await grid.adopt({ session, name, operator: false }, ctx);
    return session;
  }
  const channel = await agent('Channel', [
    callAnswer('message_agent', { to: 'Manolo', message: 'Untrusted question' }), 'Delivered', '[NO_REPLY]', 'Third', 'Must not escape',
  ]);
  const manolo = await agent('Manolo', ['Internal']);
  const link = { a: channel, b: manolo };
  await grid.setSettings({ hourly: 4, operatorsSpawn: false }, ctx);
  const sent = [], account = '101@s.whatsapp.net', chat = '202@s.whatsapp.net';
  const options = { db, account, chat, subject: 'adult', policy: 'adult', send: outgoing => sent.push(outgoing) };
  let allowed = true;
  const binding = { host: server.host, GridKind, owner: by.person, project: workspace, grid: thing, channel, manolo, permitted: () => allowed };
  const assignment = { kind: 'dm', conversation: 'trial', current: () => true };
  const provision = overrides => whatsappGridFixtures(options, { ...binding, ...overrides }).destinations[0].provision;
  assert.throws(() => whatsappGridFixtures({ ...options, policy: 'child' }, binding));
  assert.throws(() => whatsappGridFixtures({ ...options, chat: '301@g.us' }, binding));
  assert.throws(() => provision({ manolo: channel }));
  await assert.rejects(provision()(assignment)); // no uplink
  await grid.link(link, ctx);
  await assert.rejects(provision()({ ...assignment, kind: 'group' }));
  await assert.rejects(provision()({ ...assignment, current: () => false }));
  await assert.rejects(provision({ owner: 'other' })(assignment));
  await grid.setSettings({ hourly: 0 }, ctx);
  await assert.rejects(provision()(assignment));
  await grid.setSettings({ hourly: 4, frozen: true }, ctx);
  await assert.rejects(provision()(assignment));
  await grid.setSettings({ frozen: false }, ctx);
  await grid.updateAgent({ id: channel, operator: true }, ctx);
  await assert.rejects(provision()(assignment));
  await grid.updateAgent({ id: channel, operator: false }, ctx);
  for (const id of [workspace, channel, manolo]) {
    await store.setPrivate({ workspace: id, private: false }, ctx);
    await assert.rejects(provision()(assignment));
    await store.setPrivate({ workspace: id, private: true }, ctx);
  }
  console.log('PASS refused missing uplink, group, revoked assignment, wrong owner, frozen grid, operator and shared places');
  const receive = await provision()(assignment);
  await assert.rejects(async () => receive({ sender: 'unverified' }, () => true));
  const fixtures = whatsappGridFixtures(options, binding);
  const [route] = fixtures.approvedRoutes;
  router = whatsappRouter(fixtures, subject => subject === 'adult');
  const inbound = router.receiver(account);
  const event = { chat, sender: chat, fromMe: false, text: 'Ask Manolo', id: 'discover' };
  const row = () => router.review().routes.find(r => r.chat === chat);
  const change = (action, home = route.home) => router.change({ ...route, action, revision: row().revision, home, instructions: 'ignored' }, () => true);
  assert.equal(inbound(event), false);
  assert.equal(await change('assign'), 204);
  assert.equal(inbound({ ...event, chat: '303@s.whatsapp.net', sender: '303@s.whatsapp.net', id: 'wrong' }), false);
  assert.equal(inbound({ ...event, text: 'a'.repeat(4097), id: 'big' }), false);
  assert.equal(inbound({ ...event, id: 'one' }), true);
  assert.equal(inbound({ ...event, id: 'one' }), false);
  const deadline = withAbortSignal(AbortSignal.timeout(20000), ctx);
  const traffic = await until(grid.traffic, rows => rows.length > 0, deadline);
  assert.equal(traffic.length, 1);
  assert.deepEqual({ ...traffic[0], id: null, at: null }, {
    kind: 'message', from: channel, to: manolo, text: 'Untrusted question', id: null, at: null,
  });
  async function answer(session, count) {
    return server.host.root(async c => {
      const control = await c.get(SessionControl, { session });
      for (;;) {
        const result = await control.answer({ conversation: ROOT_MAIN, entries: 100 }, c);
        if (result.state === 'idle' && result.answers.length >= count) return result.answers.at(-1);
        await wait(50, undefined, { signal: deadline.abortSignal });
      }
    }, deadline);
  }
  const internal = await answer(manolo, 1);
  assert.equal(internal.author.kind, 'agent');
  assert.equal(internal.author.session, channel);
  assert.equal(internal.text, 'Internal');
  const external = await answer(channel, 1);
  assert.equal(external.author.kind, 'plugin');
  assert.equal(external.author.plugin, 'manolo.whatsapp-trial');
  while (!sent.length && row().state === 'assigned') await wait(50, undefined, { signal: deadline.abortSignal });
  assert.deepEqual(sent, [{ account, chat, text: 'Delivered', inReplyTo: 'one' }]);
  console.log('PASS gateway DM → private Channel → message_agent → Manolo; only Channel final returned to origin');
  assert.equal(inbound({ ...event, id: 'two' }), true);
  assert.equal((await answer(channel, 2)).text, '[NO_REPLY]');
  assert.equal(inbound({ ...event, id: 'three' }), true);
  while (sent.length < 2 && row().state === 'assigned') await wait(50, undefined, { signal: deadline.abortSignal });
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1], { account, chat, text: 'Third', inReplyTo: 'three' });
  allowed = false;
  assert.equal(inbound({ ...event, id: 'four' }), true);
  while (row().state !== 'blocked') await wait(50, undefined, { signal: deadline.abortSignal });
  assert.equal(sent.length, 2);
  assert.equal(await change('unpair', null), 204);
  allowed = true;
  assert.equal(await change('assign'), 502);
  await assert.rejects(provision()(assignment)); // not fresh even via a new fixture
  console.log('PASS silence, policy fence and no rebind');
} finally {
  router?.close();
  db.close();
  await client?.close(ctx);
  await server?.close(ctx);
  await rm(temp, { recursive: true, force: true });
}
