import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import { createServer } from 'node:net';
import { EventEmitter, once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { BACKGROUND_CONTEXT as ctx, Workspace, withTicks } from '@earendil-works/pi-roam/v1';
import { inputAuthor } from '@earendil-works/pi-roam/v1/harness';
import { DocumentKind } from '@earendil-works/pi-roam/v1/markdown-documents';
import { AgentConversation, ROOT_MAIN, SessionControl } from '@earendil-works/pi-roam/v1/sessions';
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
import { endpoint } from '../bridge/transport.mjs';
import { homeReceiver } from '../bridge/home.mjs';
import { post } from '../bridge/wire.mjs';
import { personalRoute, serve } from '../bridge/service.mjs';
import { dispatcher } from '../bridge/runtime.mjs';
import { openLedger } from '../bridge/ledger.mjs';

process.umask(0o077);
const base = join(import.meta.dirname, '..');
await mkdir(join(base, '.check'), { recursive: true });
const temp = await mkdtemp(join(base, '.check/dm-'));
process.env.TMPDIR = temp;
process.env.MANOLO_DM_DIR = temp;
const hex = () => randomBytes(32).toString('hex');
const read = (file) => readFileSync(join(temp, file));
const save = (file, value) => writeFileSync(join(temp, file), JSON.stringify(value));
let server, client, receiver, ledger, service;
try {
  const openssl = (args) => execFileSync('openssl', args.split(' '), { cwd: temp, stdio: 'ignore' });
  const make = (name, flags) =>
    openssl(`req -new -newkey rsa:2048 -nodes -subj /CN=${name} -keyout ${name}.key ${flags}`);
  for (const root of ['ca', 'other'])
    make(root, `-x509 -days 1 -addext basicConstraints=critical,CA:TRUE -out ${root}.crt`);
  for (const [name, usage, path] of [
    ['dm-h0', 'serverAuth', 'tls'],
    ['receiver-h0', 'clientAuth', 'dm-client'],
    ['bridge', 'clientAuth', 'bridge'],
    ['home-h0', 'serverAuth', 'home'],
  ]) {
    writeFileSync(join(temp, 'ext'), `subjectAltName=IP:127.0.0.1\nextendedKeyUsage=${usage}\n`);
    make(name, '-out leaf.csr');
    openssl(
      `x509 -req -in leaf.csr -CA ${['home', 'bridge'].includes(path) ? 'other' : 'ca'}.crt -CAkey ${['home', 'bridge'].includes(path) ? 'other' : 'ca'}.key -CAcreateserial -days 1 -extfile ext -out ${path}.crt`,
    );
    writeFileSync(join(temp, `${path}.key`), read(`${name}.key`));
  }
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  probe.close();
  const home = 'h0',
    revision = 'r1',
    key = hex(),
    personalDM = { port, key };
  save('receiver.json', { home, revision, ...personalDM });
  const component = await kurowireArtifact(base);
  const dir = join(temp, component.name);
  for (const { path, content } of component.files) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), Buffer.from(content, 'base64'), { flag: 'wx' });
  }
  const { GridKind } = await import(join(dir, 'contract.ts'));
  const { PersonalDM } = await import(join(dir, 'dm.ts'));
  const { clean, verifyAdmission } = await import(join(dir, 'dm-worker.ts'));
  const { InboxDoc, LiveDoc } = await import('@earendil-works/pi-roam/v1/worker');
  const live = {};
  const writes = [{ mode: 'write' }];
  const tx = {
    scanEntries: async () => ({ items: [] }),
    doc: async (doc) => {
      if (doc === InboxDoc) return { items: writes };
      assert.equal(doc, LiveDoc);
      return live;
    },
  };
  assert.equal(await clean(tx, -1), false);
  writes.pop();
  assert.equal(await clean(tx, -1), true);
  for (const inputs of [undefined, [], ['owner'], ['dm', 'owner']]) {
    live.run = inputs && { inputs };
    await assert.rejects(verifyAdmission(tx, 'dm'), /Mixed admission/);
  }
  live.run = { inputs: ['dm'] };
  await verifyAdmission(tx, 'dm');
  console.log('PASS queued writes and mixed or substituted admissions rejected');
  const workerLoss = process.argv.includes('--worker-loss');
  const faux = join(temp, 'faux-model-provider');
  await cp(TEST_MODEL_PROVIDER, faux, { recursive: true });
  const counter = join(temp, 'attempts');
  writeFileSync(counter, '');
  const providerFile = join(faux, 'worker.ts');
  const marker = 'const answered = context.messages.filter';
  const scripted = readFileSync(providerFile, 'utf8');
  assert.ok(scripted.includes(marker));
  // Count actual provider calls, and keep the last synthetic request in flight
  // until the disposable worker is killed. Never modify the installed provider.
  writeFileSync(
    providerFile,
    `import { appendFileSync } from 'node:fs';\n` +
      scripted.replace(
        marker,
        `
    appendFileSync(${JSON.stringify(counter)}, 'x');
    if (${workerLoss} && JSON.stringify(context.messages).includes('Interrupted')) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10000);
    }
    ${marker}`,
      ),
  );
  server = await testServer({ plugins: [dir], shipped: [faux] }, ctx);
  const by = await owner(server, ctx);
  const store = await thingsStore(server.host, ctx);
  client = await server.client(by, ctx);
  const root = withTicks(await client.get(Workspace, { workspace: store.pi }, ctx), 'make');
  const { workspace } = await root.makeWorkspace(
    { kind: 'pi.coding.project', name: 'Private demo', input: { folder: temp, private: true } },
    ctx,
  );
  const project = withTicks(await client.get(Workspace, { workspace }, ctx), 'make');
  const { thing } = await project.makeThing({ kind: GridKind.name, name: 'Manolo', input: {} }, ctx);
  let grid = withTicks(await client.get(GridKind.contract, { workspace, thing }, ctx), 'edit');
  const provider = await testModelProvider(
    server,
    {
      workspace,
      by,
      name: 'DM',
      script: [
        callAnswer('write', { path: join(temp, 'forbidden'), content: 'blocked' }),
        'Reply',
        '[NO_REPLY]',
        callAnswer('codemode', { code: 'return 42;' }),
        'Third',
        ...Array(12).fill(callAnswer('report_status', { text: 'blocked', state: 'working' })),
        'Foreign',
      ],
    },
    ctx,
  );
  const primaryModel = await testModelProvider(
    server,
    {
      workspace,
      by,
      name: 'Ordinary',
      script: [
        callAnswer('write', { path: join(temp, 'forbidden'), content: 'blocked' }),
        callAnswer('codemode', { code: 'return 42;' }),
        'Status noted',
        callAnswer('assign_task', { tasks: [{ to: 'Whatsapp DM', title: 'Nested', details: 'Should fail' }] }),
        callAnswer('message_agent', { to: 'Whatsapp DM', message: 'Should fail' }),
        callAnswer('codemode', {
          code: "return await tools.manolo__kurowire__grid__check({agent:'Whatsapp DM'})",
        }),
        'No DM access',
      ],
    },
    ctx,
  );
  const ordinaryModel = await testModelProvider(
    server,
    { workspace, by, name: 'Unrelated', script: ['Ordinary'] },
    ctx,
  );
  async function agent(name) {
    const { workspace: session } = await project.makeWorkspace(
      {
        kind: 'pi.sessions.session',
        name,
        input: {
          shared: false,
          model: {
            provider: name === 'Manolo' ? primaryModel : name === 'Unrelated' ? ordinaryModel : provider,
            model: 'faux-1',
            thinking: 'off',
          },
        },
      },
      ctx,
    );
    await grid.adopt({ session, name, operator: false }, ctx);
    return session;
  }
  const primary = await agent('Manolo'),
    channel = await agent('Whatsapp DM');
  const note = await grid.addNote(
    { name: 'Channel instructions', scope: 'linked', text: 'Approved instruction' },
    ctx,
  );
  const link = { a: channel, b: note.id };
  await grid.link(link, ctx);
  const chat = '12345678@s.whatsapp.net',
    account = '99887766@s.whatsapp.net';
  const secret = randomBytes(32);
  const digest = (...parts) => createHmac('sha256', secret).update(JSON.stringify(parts)).digest('hex');
  const grant = hex();
  const binding = {
    home,
    revision,
    owner: by.person,
    project: workspace,
    grid: thing,
    primary,
    channel,
    pin: note.id,
    document: note.thing,
    provider,
    model: 'faux-1',
    conversation: digest('private-v1', account, 'private', home, chat, grant),
    sender: digest('private-sender-v1', account, home, chat, chat),
  };
  const bind = (changes) => save('binding.json', { ...binding, ...changes });
  const outsider = await server.client(await person(server, { name: 'Not owner' }, ctx), ctx);
  await assert.rejects(async () => (await outsider.get(PersonalDM, {}, ctx)).review({}, ctx));
  await outsider.close(ctx);
  let api = await client.get(PersonalDM, {}, ctx);
  const review = () => api.review({}, ctx);
  await assert.rejects(review());
  for (const invalid of [
    { owner: 'other' },
    { channel: primary },
    { project: store.pi },
    { grid: note.thing },
    { pin: 'other' },
    { document: thing },
    { provider: thing },
  ]) {
    bind(invalid);
    await assert.rejects(review());
  }
  bind();
  for (const id of [workspace, primary, channel]) {
    await store.setPrivate({ workspace: id, private: false }, ctx);
    await assert.rejects(review());
    await store.setPrivate({ workspace: id, private: true }, ctx);
  }
  const extra = await agent('Unrelated');
  await grid.link({ a: extra, b: channel }, ctx);
  await assert.rejects(review());
  await grid.unlink({ a: extra, b: channel }, ctx);
  const { Coordination, GridBridge, isStatusEntry } = await import(join(dir, 'coordination.ts'));
  const { Queue } = await import(join(dir, 'queue-contract.ts'));
  const { GrantStore } = await import(join(dir, 'coordination-store.ts'));
  const { Traces } = await import(join(dir, 'trace-store.ts'));
  const { thing: target } = await project.makeThing({ kind: GridKind.name, name: 'Remote team', input: {} }, ctx);
  const remote = withTicks(await client.get(GridKind.contract, { workspace, thing: target }, ctx), 'edit');
  const remoteModel = await testModelProvider(
    server,
    {
      workspace,
      by,
      name: 'Remote',
      script: [
        callAnswer('codemode', {
          code: "return await tools.manolo__kurowire__grid__report_grid_outcome({outcome:'complete'})",
        }),
        'Remote result',
      ],
    },
    ctx,
  );
  const { id: operator } = await remote.addAgent(
    { name: 'Operator', operator: true, model: { provider: remoteModel, model: 'faux-1', thinking: 'off' } },
    ctx,
  );
  const route = { source: thing, agent: channel, target, operator, delegate: true, wake: true, remove: false };
  const reverse = { ...route, source: target, agent: operator, target: thing, operator: channel };
  const grants = () => client.get(Coordination, {}, ctx);
  const control = await grants();
  await control.setGrant(route, ctx);
  await assert.rejects(review());
  await control.setGrant({ ...route, remove: true }, ctx);
  await grid.updateAgent({ id: channel, operator: true }, ctx);
  await control.setGrant(reverse, ctx);
  await grid.updateAgent({ id: channel, operator: false }, ctx);
  await assert.rejects(review()); // dormant target still has a route
  await control.setGrant({ ...reverse, remove: true }, ctx);
  const ordinaryRoute = { ...route, agent: primary };
  await control.setGrant(ordinaryRoute, ctx);
  await remote.setSettings({ frozen: true }, ctx);
  const pendingApproval = await review();
  await server.host.root(async (c) => {
    const binding = await (await c.get(GrantStore, {})).getGrant({ agent: primary, target }, c);
    const request = `manolo:grid:${binding.generation}:pending`;
    const traces = await c.get(Traces, {});
    await traces.begin(
      {
        request,
        agent: primary,
        target,
        operator,
        generation: binding.generation,
        origin: ROOT_MAIN,
        destination: ROOT_MAIN,
        created: Date.now(),
        revision: 0,
        active: true,
        graph: {
          links: [{ session: channel, input: 'native', parent: request, kind: 'task', id: 'pending' }],
          delivered: [],
        },
      },
      c,
    );
    await assert.rejects(api.confirm({ digest: pendingApproval.digest }, ctx));
    await traces.refused({ request }, c);
  }, ctx);
  await remote.setSettings({ frozen: false }, ctx);
  console.log('PASS both existing grant roles and pending frozen delegation block DM confirmation');
  const first = await review();
  assert.match(first.description, /Approved instruction/);
  assert.equal(first.active, false);
  let doc = withTicks(await client.get(DocumentKind.contract, { workspace, thing: note.thing }, ctx), 'write');
  await doc.writeText({ markdown: 'Edited rule' }, ctx);
  await assert.rejects(api.confirm({ digest: first.digest }, ctx));
  const stale = await review();
  await api.revoke({}, ctx);
  await assert.rejects(api.confirm({ digest: stale.digest }, ctx));
  const approved = await review();
  await api.confirm({ digest: approved.digest }, ctx);
  assert.equal((await review()).active, true);
  console.log('PASS owner confirmation, private grid, exclusive link and instruction digest');
  const config = {
    mode: 'receiver',
    home,
    kind: 'adult',
    revision,
    probeHome: home,
    privateChat: true,
    personalDM,
    key: hex(),
  };
  const forward = personalRoute(config, (file) =>
    read(file === 'ca.crt' ? 'other.crt' : file === 'dm-ca.crt' ? 'ca.crt' : file),
  );
  let proxy = 0;
  const options = {
    ...config,
    key: Buffer.from(config.key, 'hex'),
    probe: true,
    path: join(temp, 'claims.sqlite'),
    personalDM: forward,
    permitted: () => true,
    fetchImpl: () => {
      proxy++;
      throw Error();
    },
  };
  receiver = homeReceiver(options);
  const peer = endpoint(options);
  const input = {
    kind: 'adult',
    text: 'untrusted',
    requestId: hex(),
    conversation: binding.conversation,
    sender: binding.sender,
  };
  const send = (changes) => peer.send({ ...input, requestId: hex(), ...changes }, receiver.receive);
  await assert.rejects(send({ sender: hex(), requestId: input.requestId }));
  await assert.rejects(send({ conversation: hex() }));
  await assert.rejects(endpoint({ ...options, home: 'h1' }).send(input, receiver.receive));
  await assert.rejects(
    endpoint({ ...options, kind: 'group' }).send({ ...input, kind: 'group' }, receiver.receive),
  );
  assert.match(await send({ text: 'Buenas Manolo' }), /Prueba/);
  const sidecar = join(temp, 'sidecar');
  await mkdir(sidecar);
  for (const [file, source] of Object.entries({
    'ca.crt': 'other.crt',
    'tls.crt': 'home.crt',
    'tls.key': 'home.key',
    'dm-ca.crt': 'ca.crt',
    'dm-client.crt': 'dm-client.crt',
    'dm-client.key': 'dm-client.key',
  }))
    writeFileSync(join(sidecar, file), read(source));
  save('sidecar/config.json', config);
  const policy = {
    personalDM: true,
    privateChat: true,
    probeHome: home,
    sharedHome: 'shared',
    homes: { h0: 'adult' },
    enabled: true,
    revision,
  };
  save('sidecar/policy.json', policy);
  if (!workerLoss) {
    // Run the previous receiver with this config and a deliberately absent
    // synthetic key. Never look at host credential paths or start a device.
    const legacy = join(temp, 'legacy');
    const missing = join(sidecar, 'absent-key');
    const beforeDM = '3460022eeb4692bed72e607dc7a83997a111cd58';
    await mkdir(join(legacy, 'bridge'), { recursive: true });
    await mkdir(join(legacy, 'gateway'));
    await symlink(join(base, 'bridge/node_modules'), join(legacy, 'bridge/node_modules'), 'dir');
    const modules = [
      'assignments',
      'home',
      'ledger',
      'media',
      'routes',
      'runtime',
      'service',
      'transport',
      'vault',
      'wire',
    ];
    for (const name of [...modules.map((m) => `bridge/${m}`), 'gateway/whatsapp-pair', 'gateway/whatsapp-web']) {
      const source = execFileSync('git', ['show', `${beforeDM}:${name}.mjs`], { cwd: base, encoding: 'utf8' });
      const fixture = source.replaceAll('/etc/manolo-model/api-key', missing);
      assert.ok(!fixture.includes('/etc/manolo-model'));
      await writeFile(join(legacy, `${name}.mjs`), fixture);
    }
    const old = await import(join(legacy, 'bridge/service.mjs'));
    await assert.rejects(old.serve({ root: sidecar, dir: sidecar, host: '127.0.0.1', port: 0 }), {
      code: 'ENOENT',
      path: missing,
    });
    console.log('PASS old receiver cannot start without model credentials');
  }
  service = await serve({ root: sidecar, dir: sidecar, host: '127.0.0.1', port: 0 });
  const exchange = (envelope) =>
    post({
      tls: { ca: read('other.crt'), cert: read('bridge.crt'), key: read('bridge.key'), peer: 'home-h0' },
      url: `https://127.0.0.1:${service.listener.address().port}/exchange`,
      envelope,
    });
  save('sidecar/policy.json', { ...policy, personalDM: false });
  await assert.rejects(peer.send(input, exchange));
  save('sidecar/policy.json', policy);
  const adult = { home, kind: 'adult', chat };
  const ev = new EventEmitter(),
    sent = [];
  ledger = openLedger({ key: randomBytes(32), path: join(temp, 'ledger.sqlite') });
  const run = dispatcher({
    roster: {
      account,
      homes: [
        adult,
        ...[1, 2, 3].map((i) => ({
          home: `h${i}`,
          kind: i === 1 ? 'adult' : 'child',
          chat: `${i}@s.whatsapp.net`,
        })),
        { home: 'shared', kind: 'group', groups: [{ chat: '99@g.us', participants: [chat] }] },
      ],
      verifyChild: () => false,
    },
    key: secret,
    ledger,
    allowed: () => true,
    cutoff: 100,
    privateChat: true,
    probe: adult,
    approval: () => grant,
    submit: (id, message) => {
      assert.equal(id, home);
      return peer.send(message, exchange);
    },
  });
  const detach = run.bind({
    user: { id: account },
    ev,
    async sendMessage(remoteJid, body) {
      sent.push([remoteJid, body]);
      return { key: { remoteJid, fromMe: true, id: 'out' + sent.length } };
    },
  });
  const emit = (remoteJid, id) =>
    ev.emit('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { remoteJid, id, fromMe: false },
          message: { conversation: 'hello ' + id },
          messageTimestamp: Math.floor(Date.now() / 1000) + 1,
        },
      ],
    });
  emit('99@g.us', 'g');
  emit('123@s.whatsapp.net', 'bad');
  emit(chat, 'one');
  emit(chat, 'one');
  await run.drain();
  const history = async (session) =>
    (
      await withTicks(
        await client.get(AgentConversation, { session, conversation: ROOT_MAIN }, ctx),
        'read',
      ).entries({ limit: 60 }, ctx)
    ).items;
  const turns = async (session) => (await history(session)).filter((row) => row.kind === 'pi.harness.input');
  assert.deepEqual(sent, [[chat, { text: 'Reply', linkPreview: null }]]);
  assert.match(JSON.stringify(await history(channel)), /Private channel: tools disabled/);
  assert.match(JSON.stringify(await turns(channel)), /Edited rule/);
  assert.equal((await turns(primary)).length, 0);
  assert.equal(grid.traffic.value.length, 0);
  receiver.close();
  receiver = homeReceiver(options);
  await client.close(ctx);
  server = await server.restart(ctx);
  client = await server.client(by, ctx);
  api = await client.get(PersonalDM, {}, ctx);
  grid = withTicks(await client.get(GridKind.contract, { workspace, thing }, ctx), 'edit');
  doc = withTicks(await client.get(DocumentKind.contract, { workspace, thing: note.thing }, ctx), 'write');
  assert.equal((await review()).active, true);
  await assert.rejects(forward(input)); // even directly, home claim survived restart
  emit(chat, 'two');
  emit(chat, 'three');
  await run.drain();
  detach();
  assert.deepEqual(
    sent.map(([, b]) => b.text),
    ['Reply', 'Third'],
  );
  assert.equal((await turns(channel)).length, 3);
  assert.equal(
    (await history(channel)).filter((e) => JSON.stringify(e).includes('Private channel: tools disabled')).length,
    2,
  );
  assert.equal((await review()).active, true);
  console.log(
    'PASS verified DM → private receiver → mTLS → fenced existing session; dedup, silence, continuity, origin-only replies',
  );
  await grid.unlink(link, ctx);
  await assert.rejects(send({}));
  await grid.link(link, ctx);
  await doc.writeText({ markdown: 'Not approved' }, ctx);
  await assert.rejects(send({}));
  await api.revoke({}, ctx);
  await doc.writeText({ markdown: 'Edited rule' }, ctx);
  await assert.rejects(send({}));
  assert.equal((await review()).active, false);
  assert.equal(proxy, 0);
  assert.equal((await turns(channel)).length, 3);
  console.log('PASS unlink, edit and revocation suppress dispatch without proxy fallback');
  if (!workerLoss) {
    // Real owner and worker contracts, after restart and revocation. A native
    // operator reaches unlinked members; the DM reservation must still win.
    const control = await grants();
    await control.setGrant({ ...ordinaryRoute, remove: true }, ctx);
    await control.setGrant(ordinaryRoute, ctx);
    const receipt = () => {
      const db = new DatabaseSync(join(server.dataDir, 'personal-dm.sqlite'), { readOnly: true });
      try {
        return db.prepare('select cursor,generation,(select count(*) from seen) as claims from channel').get();
      } finally {
        db.close();
      }
    };
    const prior = receipt();
    const entries = (await history(channel)).map((row) => row.id);
    await assert.rejects(control.setGrant(route, ctx), /Private channel/);
    await grid.updateAgent({ id: channel, operator: true }, ctx);
    await assert.rejects(control.setGrant(reverse, ctx), /Private channel/);
    await grid.updateAgent({ id: channel, operator: false }, ctx);
    await grid.updateAgent({ id: primary, operator: true }, ctx);
    const worker = await server.client({ kind: 'worker', session: primary }, ctx);
    const native = withTicks(await worker.get(GridKind.contract, { workspace: primary, thing }, ctx), 'use');
    assert.ok(native.desk.value.peers.some((p) => p.id === channel));
    for (const change of [{ role: 'Other' }, { wish: { model: 'unapproved' } }, { operator: true }])
      await assert.rejects(native.updateAgent({ id: channel, ...change }, ctx), /Private channel/);
    await assert.rejects(native.makeCell({ members: [channel] }, ctx), /Private channel/);
    await assert.rejects(native.moveAgents({ ids: [channel], sector: 'elsewhere' }, ctx), /Private channel/);
    await assert.rejects(native.remove({ ids: [channel], archive: true }, ctx), /Private channel/);
    await assert.rejects(native.stop({ ids: [channel] }, ctx), /Private channel/);
    assert.equal(grid.agents.value.find((a) => a.id === channel).operator, false);
    await assert.rejects(native.check({ id: channel }, ctx), /Private channel/);
    await assert.rejects(
      native.message({ to: channel, text: 'Do not deliver', call: hex() }, ctx),
      /Private channel/,
    );
    await assert.rejects(
      native.assign(
        {
          tasks: [{ to: channel, title: 'Do not assign', details: 'Do not deliver' }],
          call: hex(),
          gather: false,
        },
        ctx,
      ),
      /Private channel/,
    );
    await server.host.root(async (c) => {
      // Simulate delivery already past its server eligibility check, and stale
      // graph/task writes delayed until after confirmation and revocation.
      const { DMFence } = await import(join(dir, 'dm.ts'));
      const { KurowireStore } = await import(join(dir, 'store.ts'));
      const author = { kind: 'agent', session: primary, name: 'Manolo' };
      const message = { requestId: 'native-key', author, text: 'Native test', whenBusy: 'steer' };
      const dm = await c.get(DMFence, { session: channel });
      for (const whenBusy of ['steer', 'followUp'])
        await assert.rejects(dm.native({ ...message, whenBusy }, c), /Private channel/);
      const tasks = await c.get(KurowireStore, {});
      const stale = {
        id: 'stale-task',
        from: primary,
        to: channel,
        title: 'stale',
        details: 'stale',
        state: 'open',
        result: '',
        batch: null,
        at: Date.now(),
        endedAt: null,
      };
      await assert.rejects(
        tasks.putTasks({ grid: thing, tasks: [stale], delivered: false }, c),
        /Private channel/,
      );
      assert.equal(await tasks.task({ id: stale.id }, c), null);
      const traces = await c.get(Traces, {});
      const binding = await (await c.get(GrantStore, {})).getGrant({ agent: primary, target }, c);
      const request = `manolo:grid:${binding.generation}:delayed`;
      const link = { session: channel, input: 'native', parent: request, kind: 'task', id: 'late' };
      const delayed = {
        request,
        agent: primary,
        target,
        operator,
        generation: binding.generation,
        origin: ROOT_MAIN,
        destination: ROOT_MAIN,
        created: Date.now(),
        revision: 0,
        active: true,
        graph: { links: [], delivered: [] },
      };
      for (const patch of [{ agent: channel }, { operator: channel }, { graph: { links: [link], delivered: [] } }])
        await assert.rejects(traces.begin({ ...delayed, ...patch }, c), /Private channel/);
      assert.equal(await traces.find({ request }, c), null);
      await traces.begin(delayed, c);
      await assert.rejects(traces.append({ request, links: [link] }, c), /Private channel/);
      assert.equal((await traces.find({ request }, c)).revision, 0);
      await traces.refused({ request }, c);
      // Same author and id on ordinary workers must collide with the stock
      // SessionControl request, including across steer and follow-up paths.
      const ordinary = await c.get(DMFence, { session: extra });
      await ordinary.native(message, c);
      await (await c.get(SessionControl, { session: extra })).send({ ...message, whenBusy: 'followUp' }, c);
      assert.equal((await turns(extra)).length, 1);
      const queue = await c.get(Queue, { session: channel });
      for (const name of ['Cross-grid status', 'Cross-grid delegation', 'Kurowire']) {
        const author = { kind: 'plugin', plugin: 'manolo.kurowire', name };
        assert.equal(
          await queue.say(
            {
              request: 'manolo:notice:' + hex(),
              author,
              text: 'Stale queue',
              alone: true,
              since: null,
              wakes: false,
            },
            c,
          ),
          'stopped',
        );
      }
    }, ctx);
    const bridge = await worker.get(GridBridge, {}, ctx);
    const ticket = { grid: target, request: 'ordinary' };
    assert.equal((await bridge.delegate({ ...ticket, task: 'Remote count' }, ctx)).state, 'accepted');
    const signal = AbortSignal.timeout(30000);
    while ((await bridge.track(ticket, ctx)).answer !== 'Remote result') await wait(100, undefined, { signal });
    const noted = (entry) => entry.model?.some((m) =>
      m.role === 'assistant' && m.content?.some((part) => part.type === 'text' && part.text === 'Status noted'),
    );
    while (!(await history(primary)).some(noted)) await wait(100, undefined, { signal });
    const rows = (await history(primary)).toSorted((a, b) => a.id - b.id);
    const wakes = rows.filter((entry) => isStatusEntry(entry, inputAuthor(entry)));
    assert.equal(wakes.length, 1);
    const [wake] = wakes;
    const update = wake.model?.find((m) => m.role === 'user')?.content?.find((part) =>
      part.type === 'text' && part.text.startsWith('Cross-grid task update.'),
    );
    assert.ok(update);
    const { grid: wakeGrid, request, event } = JSON.parse(update.text.split('\n').at(-1));
    assert.deepEqual({ grid: wakeGrid, request, event }, { ...ticket, event: 'complete' });
    const finish = rows.find((entry) => entry.id > wake.id && noted(entry));
    assert.ok(finish);
    const wakeTurn = rows.filter((entry) => entry.id > wake.id && entry.id <= finish.id);
    assert.ok(wakeTurn.every((entry) => inputAuthor(entry) === undefined));
    const results = wakeTurn.flatMap((entry) => entry.model ?? []).filter((m) => m.role === 'toolResult');
    assert.deepEqual(results.map(({ toolName, isError }) => [toolName, isError]), [['write', true], ['codemode', true]]);
    for (const result of results) {
      assert.ok(result.content.some((part) => part.type === 'text' &&
        part.text.includes('Cross-grid task update: only exact-ticket track_task is available.')));
    }
    assert.equal(existsSync(join(temp, 'forbidden')), false);
    // Reverse the direction on ordinary endpoints. A delegated operator
    // must not be able to use its implicit reach to extract the DM answer.
    await control.setGrant({ ...reverse, operator: primary, wake: false }, ctx);
    const fromRemote = await server.client({ kind: 'worker', session: operator }, ctx);
    const delegated = await fromRemote.get(GridBridge, {}, ctx);
    const nested = { grid: thing, request: 'nested' };
    assert.equal(
      (await delegated.delegate({ ...nested, task: 'Exercise nested isolation' }, ctx)).state,
      'accepted',
    );
    while ((await delegated.track(nested, ctx)).answer !== 'No DM access') await wait(100, undefined, { signal });
    assert.equal(
      (await history(primary)).filter((e) => JSON.stringify(e.model ?? []).includes('Private channel')).length,
      3,
    );
    assert.doesNotMatch(JSON.stringify(await history(primary)), /Third|hello three/);
    await fromRemote.close(ctx);
    await worker.close(ctx);
    assert.deepEqual(
      (await history(channel)).map((row) => row.id),
      entries,
    );
    assert.deepEqual(receipt(), prior);
    assert.equal(grid.tasks.value.length, 0);
    assert.equal(grid.traffic.value.length, 0);
    assert.equal(sent.length, 2);
    console.log(
      'PASS sealed channel rejects grants, operator access and stale queue after revoke/restart; ordinary primary delegation works and the completion wake denies writes and Code Mode',
    );
  }
  await api.confirm({ digest: (await review()).digest }, ctx);
  const attempts = () => readFileSync(counter).length;
  const before = attempts();
  const interrupted = { ...input, requestId: hex(), text: 'Interrupted' };
  const suppressed = assert.rejects(peer.send(interrupted, exchange));
  const deadline = AbortSignal.timeout(10000);
  while ((await turns(channel)).length < 4) await wait(5, undefined, { signal: deadline });
  if (workerLoss) {
    while (attempts() === before) await wait(5, undefined, { signal: deadline });
    const worker = (await server.workers(ctx))[channel];
    assert.equal(worker.status, 'running');
    assert.ok(worker.pid > 1 && worker.pid !== process.pid);
    process.kill(worker.pid, 'SIGKILL'); // disposable testServer's named channel only
    await suppressed;
    await assert.rejects(peer.send(interrupted, exchange));
    await assert.rejects(forward(interrupted));
    await client.close(ctx);
    server = await server.restart(ctx);
    client = await server.client(by, ctx);
    api = await client.get(PersonalDM, {}, ctx);
    assert.equal((await turns(channel)).length, 4); // force worker reopen and read durable entries
    const reopened = (await server.workers(ctx))[channel];
    assert.equal(reopened.status, 'running');
    assert.notEqual(reopened.pid, worker.pid);
    const result = await server.host.root(async (root) => {
      const control = await root.get(SessionControl, { session: channel });
      const signal = AbortSignal.timeout(8000);
      for (;;) {
        const answer = await control.answer({ conversation: ROOT_MAIN, entries: 100 }, root);
        if (answer.state === 'idle') return answer;
        await wait(50, undefined, { signal });
      }
    }, ctx);
    assert.equal(result.state, 'idle');
    assert.equal(result.answers.at(-1)?.text, 'Third');
    await assert.rejects(review()); // stale cursor must refuse
    await wait(3500); // past Durable's default first retry delay
    assert.equal(attempts(), before + 1);
    console.log('PASS interrupted provider called exactly once after worker reopen; no reply or replay');
  } else {
    const ownerFeed = withTicks(
      await client.get(AgentConversation, { session: channel, conversation: ROOT_MAIN }, ctx),
      'send',
    );
    await ownerFeed.submit({ parts: ['Private owner input'], whenBusy: 'followUp', requestId: 'owner' }, ctx);
    await suppressed;
    await assert.rejects(send({}));
    await assert.rejects(review());
    while ((await turns(channel)).length < 5) await wait(5, undefined, { signal: deadline });
    assert.equal((await turns(channel)).length, 5);
    console.log('PASS concurrent owner input suppresses release and suspends the channel');
  }
  await client.close(ctx);
  await server.stop(ctx);
  await assert.rejects(peer.send({ ...input, requestId: hex() }, exchange));
  assert.equal(proxy, 0);
  console.log('PASS unavailable plugin has no fallback');
} finally {
  await service?.stop();
  ledger?.close();
  receiver?.close();
  await client?.close(ctx);
  await server?.close(ctx);
  await rm(temp, { recursive: true, force: true });
}
