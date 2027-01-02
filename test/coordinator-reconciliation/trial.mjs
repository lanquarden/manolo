import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { cp, mkdir, readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { BACKGROUND_CONTEXT as ctx, Workspace, withTicks, callerKeyOf } from '@earendil-works/pi-roam/v1';
import { inputAuthor } from '@earendil-works/pi-roam/v1/harness';
import { SessionAccess } from '@earendil-works/pi-roam/v1/server';
import { ROOT_MAIN, AgentConversation, AgentKind } from '@earendil-works/pi-roam/v1/sessions';
import {
  owner,
  thingsStore,
  testServer,
  TEST_MODEL_PROVIDER,
  testModelProvider,
  callAnswer,
} from '@earendil-works/pi-roam/v1/testing';
import { kurowireArtifact } from '../../updates/scripts/kurowire.mjs';
import { install } from './install.mjs';
import { checklist, direct, dispatchFor } from './reconcile.mjs';
process.umask(0o077);
const lost = process.argv.includes('--loss');
const base = join(import.meta.dirname, '../..');
await mkdir(join(base, '.check'), { recursive: true });
const temp = await mkdtemp(join(base, '.check/r-'));
process.env.TMPDIR = temp;
process.env.MANOLO_STATUS_V1 = 'disabled';
for (const key of ['MANOLO_STATUS_DIR', 'MANOLO_DM_DIR', 'MANOLO_DISCORD_DIR']) {
  process.env[key] = join(temp, key);
  await mkdir(process.env[key]);
}
let server, client;
const root = (fn) => server.host.root(fn, ctx);
const until = async (fn) => {
  for (let n = 0; n < 400; n++) {
    if (await fn()) return;
    await wait(100);
  }
  throw Error('Timeout: ' + fn.toString());
};
try {
  const component = await kurowireArtifact(base),
    dir = join(temp, component.name);
  for (const { path, content } of component.files) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), Buffer.from(content, 'base64'), { flag: 'wx' });
  }
  await install(dir);
  const faux = join(temp, 'faux-model-provider');
  await cp(TEST_MODEL_PROVIDER, faux, { recursive: true });
  const worker = join(faux, 'worker.ts'),
    source = await readFile(worker, 'utf8');
  const marker = 'const answered = context.messages.filter';
  assert.equal(source.split(marker).length, 2);
  const hold = join(temp, 'hold'),
    release = join(temp, 'release'),
    busy = join(temp, 'busy'),
    resume = join(temp, 'resume');
  await writeFile(
    worker,
    `import {existsSync,writeFileSync} from 'node:fs';\n` +
      source.replace(
        marker,
        `
 if(script.includes('PRIVATE_RESULT_DO_NOT_EXECUTE')&&context.messages.filter(m=>m.role==='assistant').length===script.length-1){
 writeFileSync(${JSON.stringify(hold)},'');
 for(let n=0;!existsSync(${JSON.stringify(release)})&&n<600;n++)Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,100);
 }
 if(script.includes('Status noted')&&context.messages.some(m=>JSON.stringify(m).includes('Cross-grid task update.'))&&!existsSync(${JSON.stringify(resume)})){
 writeFileSync(${JSON.stringify(busy)},'');
 faux.setResponses([async()=>{for(let n=0;!existsSync(${JSON.stringify(resume)})&&n<600;n++)await new Promise(r=>setTimeout(r,100));return ${lost}?fauxAssistantMessage('',{stopReason:'error',errorMessage:'Synthetic failure'}):answerOf(script[2]);}]);
 return faux.provider.streamSimple(model,context,options);
 }
 ${marker}`,
      ),
  );
  server = await testServer({ plugins: [dir], shipped: [faux], dataDir: join(temp, 'd') }, ctx);
  const by = await owner(server, ctx);
  client = await server.client(by, ctx);
  const load = (file) => import(join(dir, file + '.ts'));
  const { GridKind } = await load('contract'),
    { Coordination } = await load('coordination'),
    { GrantStore } = await load('coordination-store');
  const { Traces } = await load('trace-store'),
    { Queue } = await load('queue-contract');
  const store = await thingsStore(server.host, ctx);
  const home = withTicks(await client.get(Workspace, { workspace: store.pi }, ctx), 'make');
  const folder = join(temp, 'project');
  await mkdir(folder);
  const { workspace } = await home.makeWorkspace(
    { kind: 'pi.coding.project', name: 'Private demo', input: { folder, private: true } },
    ctx,
  );
  const project = withTicks(await client.get(Workspace, { workspace }, ctx), 'make');
  const grid = async (thing) =>
    withTicks(await client.get(GridKind.contract, { workspace, thing }, ctx), 'edit');
  async function create(name, script) {
    const { thing } = await project.makeThing({ kind: GridKind.name, name, input: {} }, ctx);
    const provider = await testModelProvider(server, { workspace, by, name, script }, ctx);
    const { workspace: session } = await project.makeWorkspace(
      {
        kind: 'pi.sessions.session',
        name,
        input: { shared: false, model: { provider, model: 'faux-1', thinking: 'off' } },
      },
      ctx,
    );
    await (await grid(thing)).adopt({ session, name, operator: true }, ctx);
    return { thing, session };
  }
  const code = (code) => callAnswer('codemode', { code });
  const branch = process.argv.includes('--branch');
  const decision = process.argv.includes('--decision');
  const b = await create('Lead', [
    ...(branch
      ? [
          callAnswer('assign_task', { tasks: [{ to: 'Builder', title: 'Review', details: 'Check sample' }] }),
          'Early acknowledgement',
        ]
      : []),
    ...(decision
      ? [
          callAnswer('ask_person', {
            about: 'Fixture question',
            questions: [{ question: 'Review sample?' }],
            meanwhile: 'Continue offline',
          }),
        ]
      : []),
    code(`return await tools.manolo__kurowire__grid__report_grid_outcome({outcome:'complete'})`),
    'PRIVATE_RESULT_DO_NOT_EXECUTE',
  ]);
  const slug = 'runtime-observability-01';
  const forbidden = join(folder, 'forbidden');
  const a = await create('Coordinator', [
    code(dispatchFor(b.thing, slug)),
    'Delegated',
    callAnswer('write', { path: forbidden, content: 'forbidden' }),
    code('return 42;'),
    'Status noted',
  ]);
  const grant = {
    agent: a.session,
    source: a.thing,
    operator: b.session,
    target: b.thing,
    delegate: true,
    wake: true,
    remove: false,
  };
  const setGrant = async (remove) =>
    (await client.get(Coordination, {}, ctx)).setGrant({ ...grant, remove }, ctx);
  await setGrant(false);
  const binding = await root(async (r) =>
    (await r.get(GrantStore, {})).getGrant({ agent: a.session, target: b.thing }, r),
  );
  let opted = false;
  const open = () => checklist({ dir, owner: by.person, binding, slug, allowed: () => opted });
  let list = await open();
  await assert.rejects(root(list.arm));
  opted = true;
  assert.equal(await root(list.arm), true);
  assert.equal(await root(list.arm), false);
  if (branch) {
    const provider = await testModelProvider(
      server,
      { workspace, by, name: 'Builder', script: ['Worker finished'] },
      ctx,
    );
    await (
      await grid(b.thing)
    ).addAgent({ name: 'Builder', model: { provider, model: 'faux-1', thinking: 'off' } }, ctx);
  }
  const feed = async (session, tick) =>
    withTicks(await client.get(AgentConversation, { session, conversation: ROOT_MAIN }, ctx), tick);
  const history = async (session) =>
    (await (await feed(session, 'read')).entries({ order: 'ascending', limit: 60 }, ctx)).items;
  const read = async () => root(async (r) => (await r.get(Traces, {})).inspect({ request: list.request }, r));
  const state = async (session) => root(async (r) => (await r.get(Queue, { session })).context({}, r));
  const view = () => root((r) => list.view(r, by.person));
  const run = () => root(list.reconcile);
  await (
    await feed(a.session, 'send')
  ).submit({ parts: ['Inspect synthetic sample'], requestId: 'owner-start', whenBusy: 'followUp' }, ctx);
  await until(() => existsSync(hold));
  assert.equal((await read()).state, 'armed');
  assert.equal(await run(), false);
  assert.equal(await view(), null);
  await writeFile(release, '');
  const trace = () => root(async (r) => (await r.get(Traces, {})).find({ request: list.request }, r));
  await until(() => existsSync(busy));
  await until(async () => !(await trace()).active);
  if (!branch && !decision) {
    assert.equal((await read()).state, 'pending');
    assert.equal((await state(a.session)).busy, true);
    await assert.rejects(run());
  }
  await writeFile(resume, '');
  if (lost) {
    await until(async () => (await state(a.session)).inputs.length === 0);
    await assert.rejects(run());
    assert.equal(await view(), null);
    const pending = await read();
    assert.equal(pending.state, 'pending');
    await client.close(ctx);
    server = await server.restart(ctx);
    client = await server.client(by, ctx);
    await assert.rejects(run());
    assert.deepEqual(await read(), pending);
    assert.equal(
      (await history(a.session)).filter((e) => inputAuthor(e)?.name === 'Cross-grid status').length,
      1,
    );
    console.log(
      'PASS terminal notice failure after admission stays unverified after restart, no duplicate prompt',
    );
  } else {
    await until(async () => !(await state(a.session)).busy);
    const before = await history(a.session);
    assert.equal(before.filter((e) => inputAuthor(e)?.kind === 'person').length, 1);
    assert.equal(before.filter((e) => inputAuthor(e)?.name === 'Cross-grid status').length, 1);
    assert.equal(before.filter((e) => JSON.stringify(e.model).includes('only exact-ticket track_task is available')).length, 2);
    assert.equal(existsSync(forbidden), false);
    assert.doesNotMatch(JSON.stringify(before), /PRIVATE_RESULT/);
    assert.match(JSON.stringify(await history(b.session)), /PRIVATE_RESULT/);
    if (branch || decision) {
      const row = await trace();
      assert.ok(row.graph.links.some((l) => l.kind === (branch ? 'return' : 'question')));
      assert.equal(row.graph.links.at(-1).kind, 'lead-v1-complete');
      if (decision) {
        const { AskedStore } = await load('questions/store');
        const { items } = await root(async (r) => (await r.get(AskedStore, {})).asked.live.page({}, 2, r));
        assert.equal(items.length, 1);
        assert.equal(items[0].waits, false);
        assert.equal(items[0].session, b.session);
        assert.deepEqual(items[0].left, [0]);
      } else assert.ok(row.graph.links.some((l) => l.kind === 'task'));
      assert.equal(direct(row, { ...binding, request: list.request }), false);
      assert.equal((await read()).state, 'armed');
      assert.equal(await run(), false);
      assert.equal(await view(), null);
      console.log(
        'PASS no false checklist update:',
        branch ? 'real delegated worker return' : 'unresolved native meanwhile decision',
      );
    } else {
      console.log(
        'PASS delayed direct Lead and locked status notice; busy hold; no automatic coordinator tools',
      );
      const pending = await read();
      await client.close(ctx);
      server = await server.restart(ctx);
      client = await server.client(by, ctx);
      list = await open();
      assert.deepEqual(await read(), pending);
      opted = false;
      await assert.rejects(run());
      opted = true;
      const things = await thingsStore(server.host, ctx);
      for (const session of [a.session, b.session]) {
        await things.setPrivate({ workspace: session, private: false }, ctx);
        await assert.rejects(run());
        await things.setPrivate({ workspace: session, private: true }, ctx);
      }
      await (await grid(b.thing)).setSettings({ frozen: true }, ctx);
      await assert.rejects(run());
      await (await grid(b.thing)).setSettings({ frozen: false }, ctx);
      const access = await root(
        async (r) =>
          (await r.get(SessionAccess, { session: b.session, callerKey: callerKeyOf(by) })).answer.value
            .agentThing,
      );
      const settings = withTicks(
        await client.get(AgentKind.contract, { workspace: b.session, thing: access }, ctx),
        'setMain',
      );
      await settings.setMain({ conversation: '2' }, ctx);
      await assert.rejects(run());
      await settings.setMain({ conversation: ROOT_MAIN }, ctx);
      const row = await trace();
      for (const field of ['request', 'generation', 'target', 'agent', 'operator', 'origin', 'destination'])
        assert.equal(direct({ ...row, [field]: 'swapped' }, { ...binding, request: list.request }), false);
      assert.equal(
        direct({ ...row, graph: { ...row.graph, delivered: [] } }, { ...binding, request: list.request }),
        false,
      );
      assert.equal(
        await root(async (r) =>
          (await r.get(Traces, {})).available(
            { request: list.request, revision: pending.revision, ref: 'wrong' },
            r,
          ),
        ),
        false,
      );
      await assert.rejects(
        root(async (r) =>
          (await r.get(Queue, { session: b.session })).fixtureReceipt(
            { main: ROOT_MAIN, request: 'missing', owner: by.person, notice: false, dispatch: '' },
            r,
          ),
        ),
      );
      assert.deepEqual(await read(), pending);
      const decisions = await Promise.all([run(), run()]);
      assert.deepEqual(decisions.sort(), [false, true]);
      assert.equal(await run(), false);
      assert.deepEqual(await view(), { ref: pending.ref, state: 'result-available' });
      assert.deepEqual(await history(a.session), before);
      const committed = await read();
      await client.close(ctx);
      server = await server.restart(ctx);
      client = await server.client(by, ctx);
      list = await open();
      assert.equal(await run(), false);
      assert.deepEqual(await read(), committed);
      assert.deepEqual(await history(a.session), before);
      assert.deepEqual(await view(), { ref: pending.ref, state: 'result-available' });
      console.log(
        'PASS durable restart, opt-in, private endpoints, freeze, concurrent scans, one result-available CAS',
      );
      await assert.rejects(root((r) => list.view(r, 'unrelated')));
      await setGrant(true);
      await assert.rejects(view());
      await setGrant(false);
      await assert.rejects(view());
      console.log('PASS revoked and replaced routes cannot project stale evidence');
    }
  }
} finally {
  await client?.close(ctx);
  await server?.close(ctx);
  await rm(temp, { recursive: true, force: true });
}
