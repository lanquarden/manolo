// Real managed channel and two isolated Roam test servers. No device or network
// other than loopback. Home callbacks here are assertions, not a second store.
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import { createServer } from 'node:net';
import { EventEmitter, once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readdirSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { BACKGROUND_CONTEXT as ctx, Workspace, withTicks } from '@earendil-works/pi-roam/v1';
import { AgentConversation, ROOT_MAIN } from '@earendil-works/pi-roam/v1/sessions';
import { inputAuthor } from '@earendil-works/pi-roam/v1/harness';
import {
  TEST_MODEL_PROVIDER,
  owner,
  testServer,
  thingsStore,
  testModelProvider,
} from '@earendil-works/pi-roam/v1/testing';
import { kurowireArtifact } from '../updates/scripts/kurowire.mjs';
import { endpoint } from '../bridge/transport.mjs';
import { homeReceiver } from '../bridge/home.mjs';
import { listen, post } from '../bridge/wire.mjs';
import { personalRoute } from '../bridge/service.mjs';
import { personalSource } from '../bridge/runtime.mjs';
import { initiativePeer, outcomes } from '../test/initiative-routing/initiative.mjs';
import { initiativeGateway, diagnostic } from '../test/initiative-routing/initiative-gateway.mjs';
import { handoff, deliver, deliverDeferred, settlementChannel } from './initiative-dm.mjs';
export async function runInitiativeDM(options = {}) {
  return run(options, false);
}

async function run({ installScopedFixture, configureHome, restartHomes }, race) {
  const mask = process.umask(0o077);
  const base = join(import.meta.dirname, '..');
  mkdirSync(join(base, '.check'), { recursive: true });
  const temp = mkdtempSync(join(base, '.check/i-'));
  // Isolate all managed provisioning before loading even the optional installer.
  const isolated = {
    MANOLO_DM_DIR: join(temp, 'empty-dm'),
    MANOLO_DISCORD_DIR: join(temp, 'empty-discord'),
    MANOLO_STATUS_DIR: join(temp, 'empty-status'),
    MANOLO_STATUS_V1: 'disabled',
  };
  const saved = new Map(Object.keys(isolated).map((name) => [name, process.env[name]]));
  const cleanup = [];
  const account = '99999999@s.whatsapp.net',
    sourceKey = randomBytes(32),
    key = randomBytes(32);
  const hex = () => randomBytes(32).toString('hex');
  const ev = new EventEmitter(),
    sent = [];
  const socket = {
    ev,
    user: { id: account },
    async sendMessage(remoteJid, body) {
      sent.push([remoteJid, body.text]);
      return { key: { fromMe: true, remoteJid, id: hex() } };
    },
  };
  let gateway;
  async function homeFixture(home, chat, dir) {
    const tempHome = join(temp, home);
    mkdirSync(tempHome);
    const read = (file) => readFileSync(join(tempHome, file));
    const save = (file, data) => writeFileSync(join(tempHome, file), JSON.stringify(data));
    const openssl = (args) => execFileSync('openssl', args.split(' '), { cwd: tempHome, stdio: 'ignore' });
    const make = (name, flags) =>
      openssl(
        `req -new -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -subj /CN=${name} -keyout ${name}.key ${flags}`,
      );
    for (const root of ['ca', 'bridge'])
      make(root, `-x509 -days 1 -addext basicConstraints=critical,CA:TRUE -out ${root}.crt`);
    for (const [name, usage, path, ca] of [
      [`dm-${home}`, 'serverAuth', 'tls', 'ca'],
      [`receiver-${home}`, 'clientAuth', 'dm-client', 'ca'],
      ['gateway', 'serverAuth,clientAuth', 'gateway', 'bridge'],
      [home, 'serverAuth,clientAuth', 'peer', 'bridge'],
    ]) {
      writeFileSync(join(tempHome, 'ext'), `subjectAltName=IP:127.0.0.1\nextendedKeyUsage=${usage}\n`);
      make(name, '-out leaf.csr');
      openssl(
        `x509 -req -in leaf.csr -CA ${ca}.crt -CAkey ${ca}.key -CAcreateserial -days 1 -extfile ext -out ${path}.crt`,
      );
      writeFileSync(join(tempHome, `${path}.key`), read(`${name}.key`));
    }
    const probe = createServer().listen(0, '127.0.0.1');
    await once(probe, 'listening');
    const port = probe.address().port;
    probe.close();
    const revision = 'r1',
      personalDM = { port, key: hex() };
    save('receiver.json', { home, revision, ...personalDM });
    process.env.MANOLO_DM_DIR = tempHome;
    const { GridKind } = await import(join(dir, 'contract.ts'));
    const { PersonalDM, DMFence } = await import(join(dir, 'dm.ts'));
    const server = await testServer(
      { shipped: [TEST_MODEL_PROVIDER], plugins: [dir], dataDir: join(tempHome, 'd') },
      ctx,
    );
    cleanup.push(() => server.close(ctx));
    const by = await owner(server, ctx),
      store = await thingsStore(server.host, ctx);
    const client = await server.client(by, ctx);
    cleanup.push(() => client.close(ctx));
    const root = withTicks(await client.get(Workspace, { workspace: store.pi }, ctx), 'make');
    const folder = join(tempHome, 'workspace');
    mkdirSync(folder);
    const { workspace } = await root.makeWorkspace(
      { kind: 'pi.coding.project', name: 'Private demo', input: { folder, private: true } },
      ctx,
    );
    const project = withTicks(await client.get(Workspace, { workspace }, ctx), 'make');
    const { thing } = await project.makeThing({ kind: GridKind.name, name: 'Manolo', input: {} }, ctx);
    const grid = withTicks(await client.get(GridKind.contract, { workspace, thing }, ctx), 'edit');
    async function agent(name, answer) {
      const provider = await testModelProvider(server, { workspace, by, name, script: [answer] }, ctx);
      const { workspace: session } = await project.makeWorkspace(
        {
          kind: 'pi.sessions.session',
          name,
          input: { shared: false, model: { provider, model: 'faux-1', thinking: 'off' } },
        },
        ctx,
      );
      await grid.adopt({ session, name, operator: false }, ctx);
      return { session, provider };
    }
    const { session: primary } = await agent('Manolo', `web-only-${home}`);
    const { session: channel, provider } = await agent('WhatsApp DM', `do not forward: private-${home}`);
    const note = await grid.addNote(
      { name: 'Instructions', scope: 'linked', text: `channel-only-${home}` },
      ctx,
    );
    await grid.link({ a: channel, b: note.id }, ctx);
    const grant = hex(),
      source = personalSource(sourceKey, { account, home, chat, grant });
    save('binding.json', {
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
      ...source,
    });
    const api = await client.get(PersonalDM, {}, ctx);
    await api.confirm({ digest: (await api.review({}, ctx)).digest }, ctx);
    const receipt = () => {
      const db = new DatabaseSync(join(server.dataDir, 'personal-dm.sqlite'), { readOnly: true });
      try {
        return db.prepare('select cursor,generation,digest from channel').get();
      } finally {
        db.close();
      }
    };
    const start = receipt(),
      { generation } = start;
    const feed = async (session, tick) =>
      withTicks(await client.get(AgentConversation, { session, conversation: ROOT_MAIN }, ctx), tick);
    const history = async (session) =>
      (await (await feed(session, 'read')).entries({ limit: 60, order: 'ascending' }, ctx)).items;
    const config = {
      home,
      mode: 'receiver',
      kind: 'adult',
      probeHome: home,
      privateChat: true,
      personalDM,
      key: hex(),
      revision,
    };
    const readRoute = file => read(file === 'ca.crt' ? 'bridge.crt' : file === 'dm-ca.crt' ? 'ca.crt' : file);
    const forward = personalRoute(config, readRoute);
    const origin = { home, binding: hex(), generation, audience: hex(), thread: hex() };
    const events = [],
      errors = [];
    let verified, refs, native, terminal;

    // Before claim there is no initiative and no worker receipt. Revalidate
    // both the authenticated event and current local consent, not DM history.
    const authorizeOrigin = async (current) => {
      if (!verified || !isDeepStrictEqual(current, verified)) return false;
      try {
        return (
          (await api.review({}, ctx)).active &&
          receipt().generation === generation &&
          gateway.current(verified)
        );
      } catch {
        return false;
      }
    };
    const permitted = async (current) =>
      !!refs && isDeepStrictEqual(current, refs) && (await authorizeOrigin(verified));
    async function readNative(current) {
      assert.deepEqual(current, refs);
      assert.equal(receipt().generation, generation);
      const [entry] = await history(channel);
      const name = inputAuthor(entry)?.name;
      const requestId = `personal-dm:${refs.event}`;
      const answer = await server.host.root(async (root) => {
        const fence = await root.get(DMFence, { session: channel });
        await assert.rejects(fence.settled({ requestId: hex(), name, cursor: start.cursor }, root));
        return fence.settled({ requestId, name, cursor: start.cursor }, root);
      }, ctx);
      assert.equal(answer, receipt().cursor);
      assert.ok(
        Number.isSafeInteger(entry.id) && entry.id >= 0 && Number.isSafeInteger(answer) && answer > entry.id,
      );
      return Object.freeze({ session: channel, conversation: ROOT_MAIN, entry: entry.id, answer, requestId });
    }
    const resultKey = randomBytes(32),
      peer = initiativePeer({ home, key: resultKey }),
      remote = initiativePeer({ home, key: resultKey });
    const transport = settlementChannel({ peer, exchange: (envelope) => exchange(envelope) });
    const hooks =
      (await configureHome?.({
        server,
        dir,
        workspace,
        by,
        client,
        home,
        origin: Object.freeze(origin),
        channel,
        primary,
        authorizeOrigin,
        permitted,
        readNative,
        verifySettlement: transport.verifySettlement,
      })) ?? {};
    cleanup.push(() => hooks.beforeClose?.(refs));
    // The standalone regression pauses a supplemental proof at each irreversible
    // boundary. Revoke the *real* owner grant while the callback is suspended.
    const paused = Promise.withResolvers();
    const resume = Promise.withResolvers();
    if (race) {
      hooks.permitted = async () => {
        if (events.at(-1) === (home === 'h0' ? 'claim-ack' : 'sent-ack')) {
          paused.resolve();
          await resume.promise;
        }
        return true;
      };
    }
    const options = {
      ...config,
      key: Buffer.from(config.key, 'hex'),
      probe: true,
      path: join(tempHome, 'claims.sqlite'),
      permitted: () => true,
    };
    const receiver = homeReceiver({
      ...options,
      personalDM: async (message) => {
        try {
          assert.equal(message.conversation, source.conversation);
          assert.equal(message.sender, source.sender);
          assert.equal(message.text, diagnostic);
          assert.equal(receipt().generation, generation);
          assert.equal(start.cursor, -1);
          assert.equal(verified, undefined); // one new origin per disposable home
          verified = Object.freeze({ ...origin, event: message.requestId });
          assert.equal(await authorizeOrigin({ ...verified, audience: hex() }), false);
          assert.equal(await authorizeOrigin({ ...verified, event: hex() }), false);
          assert.ok(await authorizeOrigin(verified));
          const { initiative } = hooks.claimOrigin
            ? await hooks.claimOrigin(verified)
            : { initiative: hex() };
          refs = Object.freeze({ ...verified, initiative });
          assert.ok(await permitted(refs));
          events.push('origin');
          await forward(message); // deliberately discard sealed model text
          native = await readNative(refs);
          assert.ok(await permitted(refs));
          return refs.initiative;
        } catch (error) {
          errors.push(error);
          throw error;
        }
      },
    });
    cleanup.push(() => receiver.close());
    const homePeer = endpoint(options);
    async function wire(handle, inbound) {
      const tls = (server) => {
        const leaf = server === inbound ? 'peer' : 'gateway';
        return {
          ca: read('bridge.crt'),
          key: read(`${leaf}.key`),
          cert: read(`${leaf}.crt`),
          peer: leaf === 'peer' ? 'gateway' : home,
        };
      };
      const listener = await listen({ tls: tls(true), host: '127.0.0.1', port: 0, handle });
      cleanup.push(() => new Promise((resolve) => listener.close(resolve)));
      return (envelope) =>
        post({ tls: tls(false), url: `https://127.0.0.1:${listener.address().port}/exchange`, envelope });
    }
    const submit = await wire(receiver.receive, true);
    const exchange = await wire((envelope) => gateway.receive(home, envelope), false);
    const callbacks = {
      channel: transport,
      permitted: async (current) =>
        (!hooks.permitted || (await hooks.permitted(current)) === true) && (await permitted(current)),
      linkNative(current, link) {
        assert.equal(current, refs);
        assert.equal(link, native);
        events.push('link');
        return hooks.linkNative ? hooks.linkNative(current, link) : true;
      },
      claimDelivery(current, phase, ...extra) {
        const [code] = extra;
        assert.deepEqual(current, refs);
        if (phase === 'result' && (!terminal || code !== terminal)) return false;
        events.push(`claim-${phase}`);
        return hooks.claimDelivery ? hooks.claimDelivery(current, phase, ...extra) : true;
      },
      settleDelivery(current, phase, state, ...extra) {
        assert.deepEqual(current, refs);
        events.push(`${state}-${phase}`);
        return hooks.settleDelivery
          ? hooks.settleDelivery(current, phase, state, ...extra)
          : state === 'uncertain' || transport.verifySettlement(current, phase, state, ...extra);
      },
      reserveWork(current, op) {
        assert.equal(current, refs);
        assert.equal(op, 'vpn.read');
        assert.equal(events.at(-1), 'sent-ack');
        events.push(op);
        return hooks.reserveWork ? hooks.reserveWork(current, op) : true;
      },
    };
    const route = {
      ...origin,
      chat,
      peer: remote,
      current: () => grant,
      submit: (message) => homePeer.send(message, submit),
      async confirm(ticket) {
        try {
          assert.equal(ticket, refs.event);
          assert.equal(await handoff({ ...callbacks, refs, native }), true);
          await hooks.afterAck?.(refs);
        } catch (error) {
          errors.push(error);
          throw error;
        }
      },
    };
    return {
      route,
      errors,
      events,
      async web() {
        await (
          await feed(primary, 'send')
        ).submit({ parts: [`unrelated-${home}`], whenBusy: 'followUp', requestId: hex() }, ctx);
      },
      async outcome(code) {
        terminal = hooks.awaitOutcome ? await hooks.awaitOutcome(refs) : code;
        assert.ok(Object.hasOwn(outcomes, terminal));
        return terminal;
      },
      async stopHome() {
        await hooks.stopHome();
        await server.stop(ctx);
        // The parent keeps only the gateway side of this test transport active.
        // Reopened servers receive no ingress keys or original proof callbacks.
        return {
          home, dataDir: server.dataDir, binding: JSON.parse(read('binding.json')),
          current: (r) => r.home === home && typeof r.initiative === 'string' && gateway.current(r),
          openReturn: proofs => personalRoute({ ...config, deferred: true }, readRoute, {
            ...proofs, resultKey, exchange, path: join(tempHome, 'return.sqlite'),
          }).deferred,
        };
      },
      deferred: !!hooks.claimDeferredResult,
      async denyOtherRoute(other) {
        // A correctly authenticated result carrying the other live DM's
        // audience or thread must fail even before either grant is revoked.
        for (const field of ['audience', 'thread']) {
          const swapped = { ...refs, [field]: other.route[field] };
          assert.equal(await permitted(swapped), false);
          await assert.rejects(peer.send({ refs: swapped, phase: 'result', code: terminal }, exchange));
        }
      },
      async finish() {
        if (hooks.claimDeferredResult) {
          terminal = undefined;
          return deliverDeferred({ ...callbacks, refs, claimDeferredResult: hooks.claimDeferredResult });
        }
        await deliver({ ...callbacks, refs, phase: 'result', code: terminal });
      },
      async verify() {
        const dm = JSON.stringify(await history(channel)),
          web = JSON.stringify(await history(primary));
        assert.match(dm, new RegExp(`private-${home}`));
        assert.doesNotMatch(dm, /web-only|unrelated/);
        assert.match(web, new RegExp(`web-only-${home}`));
        assert.doesNotMatch(web, /private-h|channel-only|VPN/);
        assert.equal(grid.traffic.value.length, 0);
      },
      revoke: () => api.revoke({}, ctx),
      async revokeDuringProof(signal) {
        await Promise.race([
          paused.promise,
          wait(60000, undefined, { signal, ref: false }).then(() => {
            throw Error('Permission callback not reached');
          }),
        ]);
        try {
          await api.revoke({}, ctx);
        } finally {
          resume.resolve();
        }
      },
    };
  }
  try {
    for (const [name, value] of Object.entries(isolated)) {
      if (name.endsWith('_DIR')) mkdirSync(value);
      process.env[name] = value;
    }
    const component = await kurowireArtifact(base),
      dir = join(temp, component.name);
    for (const { path, content } of component.files) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), Buffer.from(content, 'base64'), { flag: 'wx' });
    }
    await installScopedFixture?.(dir);
    const a = await homeFixture('h0', '12345678@s.whatsapp.net', dir),
      b = await homeFixture('h1', '12345679@s.whatsapp.net', dir);
    const homes = [a, b];
    const start = () =>
      initiativeGateway({
        path: join(temp, 'gateway.sqlite'),
        sourceKey,
        key,
        account,
        routes: homes.map((h) => h.route),
        socket,
        epoch: 1,
        cutoff,
      });
    const cutoff = Math.floor(Date.now() / 1000) - 1;
    gateway = start();
    ev.emit('messages.upsert', {
      type: 'notify',
      messages: [{
        key: { remoteJid: '99@g.us', participant: a.route.chat, id: 'group', fromMe: false },
        message: { conversation: diagnostic },
        messageTimestamp: cutoff + 1,
      }],
    });
    const signal = AbortSignal.timeout(60000);
    while (gateway.pending) await wait(25, undefined, { signal });
    assert.deepEqual(sent, []);
    for (const h of homes) assert.deepEqual(h.events, []);
    for (const { route } of homes)
      ev.emit('messages.upsert', {
        type: 'notify',
        messages: [
          {
            key: { remoteJid: route.chat, id: 'same', fromMe: false },
            message: { conversation: diagnostic },
            messageTimestamp: cutoff + 1,
          },
        ],
      });
    await Promise.all(homes.map((h) => h.web()));
    if (race) await Promise.all(homes.map((h) => h.revokeDuringProof(signal)));
    while (gateway.pending) await wait(25, undefined, { signal });
    if (race) {
      for (const h of homes) {
        assert.equal(h.errors.length, 1);
        assert.match(h.errors[0].message, /Initiative refused/);
      }
      assert.deepEqual(a.events, ['origin', 'link', 'claim-ack', 'uncertain-ack']);
      assert.deepEqual(b.events, ['origin', 'link', 'claim-ack', 'sent-ack']);
      assert.deepEqual(
        sent.map(([chat]) => chat),
        [b.route.chat],
      );
      console.log('PASS revoke during suspended proofs: no h0 send; no reservation in either home');
      return;
    }
    for (const h of homes) {
      if (h.errors.length) throw h.errors[0];
      assert.deepEqual(h.events, ['origin', 'link', 'claim-ack', 'sent-ack', 'vpn.read']);
    }
    assert.deepEqual(sent.map(([chat]) => chat).sort(), [a.route.chat, b.route.chat].sort());
    gateway.close();
    gateway = undefined;
    gateway = start();
    const [code] = await Promise.all([a.outcome('vpn.ok'), b.outcome('vpn.down')]);
    if (restartHomes) {
      const stopped = await Promise.all(homes.map(h => h.stopHome()));
      await restartHomes({ stopped, dir, temp, sent });
      return;
    }
    await a.denyOtherRoute(b);
    assert.equal(sent.length, 2);
    await b.revoke();
    await assert.rejects(b.finish());
    await a.finish();
    if (a.deferred) await assert.rejects(a.finish(), /Initiative refused/);
    assert.equal(sent.length, 3);
    assert.deepEqual(sent.at(-1), [a.route.chat, outcomes[code]]);
    assert.doesNotMatch(JSON.stringify(sent), /private-h|unrelated|web-only|channel-only/);
    for (const h of homes) await h.verify();
    console.log(
      'PASS two isolated managed homes, exact sealed receipt, signed ack before work, unrelated web, restart, revoked and delayed origin-only result',
    );
  } finally {
    const failures = [];
    if (gateway && !gateway.pending) cleanup.push(() => gateway.close());
    for (const close of cleanup.reverse())
      try {
        await close();
      } catch (e) {
        failures.push(e);
      }
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    process.umask(mask);
    rmSync(temp, { recursive: true, force: true });
    if (failures.length) throw new AggregateError(failures);
  }
}
// Check isolation at installation, both shutdown hooks and restoration.
async function regressions() {
  const names = ['MANOLO_STATUS_DIR', 'MANOLO_DISCORD_DIR', 'MANOLO_DM_DIR'];
  const ambient = Object.fromEntries([...names, 'MANOLO_STATUS_V1'].map((name) => [name, process.env[name]]));
  const checkEmpty = (name) => {
    assert.ok(process.env[name] && process.env[name] !== ambient[name]);
    assert.deepEqual(readdirSync(process.env[name]), []);
  };
  let closed = 0;
  await run(
    {
      installScopedFixture() {
        assert.equal(process.env.MANOLO_STATUS_V1, 'disabled');
        names.forEach(checkEmpty);
      },
      configureHome() {
        return {
          beforeClose() {
            assert.equal(process.env.MANOLO_STATUS_V1, 'disabled');
            checkEmpty('MANOLO_STATUS_DIR');
            checkEmpty('MANOLO_DISCORD_DIR');
            closed++;
          },
        };
      },
    },
    true,
  );
  assert.equal(closed, 2);
  for (const [name, value] of Object.entries(ambient)) assert.ok(process.env[name] === value);
  console.log('PASS isolated managed provisioning through shutdown and restored caller environment');
}
if (import.meta.main) {
  if (process.argv.includes('--revoke-during-proof')) await regressions();
  else await runInitiativeDM();
}
