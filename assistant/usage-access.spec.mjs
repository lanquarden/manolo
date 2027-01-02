import { Gives, OwnerAccess } from "@earendil-works/pi-roam/v1/server";
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { BACKGROUND_CONTEXT as ctx, PI_WORKSPACE, SelectionList, withTicks, Workspace } from '@earendil-works/pi-roam/v1';
import { owner, person, testServer, thingsStore } from '@earendil-works/pi-roam/v1/testing';
import { kurowireArtifact } from '../updates/scripts/kurowire.mjs';
import { Report } from './usage-proof/contract.ts';
import { authorizedUsageReport } from './usage-proof/usage-access.ts';

// Keep disposable configuration private even under a long checkout. Roam checks
// config ownership and Unix socket lengths, independently of the test runner.
async function isolated(t, grids = false) {
  const dirs = ['MANOLO_STATUS_DIR', 'MANOLO_DM_DIR', 'MANOLO_DISCORD_DIR'];
  const previous = ['TMPDIR', 'MANOLO_USAGE_CONTROLLER', 'MANOLO_STATUS_V1', ...dirs].map((key) => [key, process.env[key]]);
  const dir = mkdtempSync(join(import.meta.dirname, '.ua-'));
  let server;
  t.after(async () => {
    try {
      await server?.close(ctx);
    } finally {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
  process.env.TMPDIR = dir;
  process.env.MANOLO_USAGE_CONTROLLER = '1';
  const plugins = ['assistant/usage-proof'];
  if (grids) {
    process.env.MANOLO_STATUS_V1 = 'disabled';
    for (const key of dirs) process.env[key] = join(dir, 'absent');
    const artifact = await kurowireArtifact(join(import.meta.dirname, '..'));
    const root = join(dir, artifact.name);
    for (const { path, content } of artifact.files) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), Buffer.from(content, 'base64'), { flag: 'wx' });
    }
    plugins.push(root);
  }
  server = await testServer({ plugins, dataDir: join(dir, 'd') }, ctx);
  await new Promise((resolve) => setTimeout(resolve, 150));
  return server;
}

async function makeProject(client,server,name) {
  const pi = withTicks(await client.get(Workspace,{workspace:PI_WORKSPACE},ctx),'make');
  return pi.makeWorkspace({kind:'pi.coding.project',name,
    input:{folder:mkdtempSync(join(server.dataDir,'fixture-')),private:true}},ctx);
}

test('Usage follows signed owner selection and never starts or restores a worker', async (t) => {
  const server = await isolated(t);
  const by = await owner(server, ctx);
  const client = await server.client(by, ctx);
  const report = await client.get(Report, {}, ctx);
  const { workspace } = await makeProject(client,server,'Usage fixture');
  const parent = withTicks(await client.get(Workspace, { workspace }, ctx), 'make', 'move');
  const { workspace: session } = await parent.makeWorkspace(
    {
      kind: 'pi.sessions.session',
      name: 'Private fixture',
      input: { shared: false },
    },
    ctx,
  );
  const guest = await person(server, { name: 'Guest', in: [workspace], role: 'admin' }, ctx);
  const denied = async (who) => {
    await assert.rejects(async () => {
      const other = await server.client(who, ctx);
      const called = await other.get(Report, {}, ctx);
      await called.report(ctx);
    }, /forbidden|owner|Usage unavailable/i);
  };
  await denied(guest);
  await denied({ kind: 'worker', session });
  assert.deepEqual(Object.keys(await server.workers(ctx)), []);
  const second = await server.client(by, ctx);
  const secondReport = JSON.parse((await (await second.get(Report, {}, ctx)).report(ctx)).json);
  assert.equal(secondReport.coverage.visibleSessions, 1);
  const result = JSON.parse((await report.report(ctx)).json);
  assert.equal(result.coverage.visibleSessions, 1);
  assert.equal(result.coverage.missingSessions, 1);
  await parent.archiveWorkspace({ workspace: session, archived: true }, ctx);
  const archived = JSON.parse((await report.report(ctx)).json);
  assert.equal(archived.coverage.visibleSessions, 0);
  assert.equal(archived.coverage.missingSessions, 0);
  assert.equal(archived.totals.requests, 0);
  assert.deepEqual(Object.keys(await server.workers(ctx)), []);
});

test('unsigned or mismatched callers fail before opening the directory', async () => {
  const signed = { kind: 'person', person: 'owner', signIn: 'one' };
  for (const principal of [
    undefined,
    { kind: 'server' },
    { kind: 'worker', session: 's' },
    { kind: 'person', person: 'owner' },
    { ...signed, person: 'guest' },
  ]) {
    await assert.rejects(authorizedUsageReport({ principal }, signed, ''), /Usage unavailable/);
  }
});

test('real live holds fence directory, archive and owner changes before scan and disclosure', async (t) => {
  const server = await isolated(t);
  const store = await thingsStore(server.host, ctx);
  const by = await person(server, { name: 'Temporary owner' }, ctx);
  await store.setOwner({ person: by.person, owner: true }, ctx);
  const client = await server.client(by, ctx);
  const report = await client.get(Report, {}, ctx);
  const { workspace } = await makeProject(client,server,'Temporary project');
  const project = withTicks(await client.get(Workspace, { workspace }, ctx), 'make', 'move', 'rename');
  const { workspace: session } = await project.makeWorkspace(
    { kind: 'pi.sessions.session', name: 'Private session', input: { shared: false } },
    ctx,
  );
  const principal = { ...by, signIn: 'fixture' };
  let calls = 0;
  // Hold a real caller-scoped Selection and real SessionAccess while replacing
  // just the SQLite read with a deterministic pause at a store boundary.
  const read = (mutate) =>
    server.host.root(
      (root) =>
        authorizedUsageReport(root, principal, server.dataDir, async (dir, owner, rows, now, guard, scope) => {
          calls++;
          assert.equal(owner, by.person);
          assert.equal(dir, server.dataDir);
          assert.equal(scope.grids.size, 0);
          assert.deepEqual([...scope.sessions], [session]);
          assert.ok(rows.some((row) => row.row === session));
          guard(session);
          await mutate(guard);
          return { records: [], coverage: { visibleSessions: 1, readSessions: 0, missingSessions: 1, incompatibleSessions: 0, unreadableSessions: 0 }, now };
        }),
      ctx,
      { principal },
    );
  assert.equal((await read(async () => {})).coverage.visibleSessions, 1);
  await assert.rejects(
    read(async (guard) => {
      assert.throws(() => guard('unselected'), /Usage unavailable/);
    }),
    /Usage unavailable/,
  );
  await assert.rejects(
    read(() => project.setName({ name: 'Changed' }, ctx)),
    /Usage unavailable/,
  );
  await assert.rejects(
    read(async (guard) => {
      await project.archiveWorkspace({ workspace: session, archived: true }, ctx);
      // The scanner catches individual store errors. The wrapper must still
      // discard every row and counter, not report this session as missing.
      assert.throws(() => guard(session), /Usage unavailable/);
    }),
    /Usage unavailable/,
  );
  assert.equal(calls, 4);
  await assert.rejects(
    server.host.root(
      (root) =>
        authorizedUsageReport(root, principal, server.dataDir, async (_dir, _owner, _rows, _now) => {
          await store.setOwner({ person: by.person, owner: false }, ctx);
          return { records: [], coverage: { visibleSessions: 0, readSessions: 0, missingSessions: 0, incompatibleSessions: 0, unreadableSessions: 0 }, now: _now };
        }),
      ctx,
      { principal },
    ),
    /Usage unavailable/,
  );
  await assert.rejects(
    read(async () => {}),
    /Usage unavailable/,
  );
  assert.equal(calls, 4);
  await assert.rejects(report.report(ctx));
  assert.deepEqual(Object.keys(await server.workers(ctx)), []);
});

test('attribution scope follows only direct editable managed grids in selected private projects', async (t) => {
  const server = await isolated(t, true);
  const by = await owner(server, ctx);
  const client = await server.client(by, ctx);
  const pi = withTicks(await client.get(Workspace,{workspace:PI_WORKSPACE},ctx),'make');
  const create = name => pi.makeWorkspace({kind:'pi.coding.project', name,
    input:{ folder:mkdtempSync(join(server.dataDir,'fixture-')), private:true }},ctx);
  const { workspace } = await create('Attribution scope');
  const project = withTicks(await client.get(Workspace, { workspace }, ctx), 'make', 'move');
  const { workspace: other } = await create('Shared project');
  const shared = withTicks(await client.get(Workspace, { workspace: other }, ctx), 'make', 'share');
  await shared.setPrivate({ private: false }, ctx);
  await shared.makeWorkspace({ kind: 'pi.sessions.session', name: 'Private', input: { shared: false } }, ctx);
  const { thing } = await project.makeThing(
    { kind: 'manolo.kurowire.grid', name: 'Synthetic grid', input: {} },
    ctx,
  );
  const { workspace: session } = await project.makeWorkspace(
    { kind: 'pi.sessions.session', name: 'Local', input: { shared: false } },
    ctx,
  );
  await project.makeWorkspace({ kind: 'pi.sessions.session', name: 'Shared', input: { shared: true } }, ctx);
  const principal = { ...by, signIn: 'fixture' };
  await server.host.root(
    (root) =>
      authorizedUsageReport(root, principal, server.dataDir, async (_dir, _owner, _rows, _now, guard, scope) => {
        guard(session);
        assert.deepEqual([...scope.grids], [[thing, workspace]]);
        assert.deepEqual([...scope.sessions], [session]);
        return { records: [], coverage: { visibleSessions: 1, readSessions: 0, missingSessions: 0, incompatibleSessions: 0, unreadableSessions: 0 }, now: _now };
      }),
    ctx,
    { principal },
  );
  assert.deepEqual(Object.keys(await server.workers(ctx)), []);
});

function directoryFixture(pages, pause, abortSignal) {
  const principal = { kind: 'person', person: 'owner', signIn: 'fixture' };
  const calls = { gets: 0, pages: 0, holds: 0, stops: 0 };
  const watch = async () => ({ start() {}, closed: new Promise(() => {}), stop() { calls.stops++; } });
  const state = { value: { kind: 'live' } };
  const list = { watch, value: pages[0] };
  const root = { principal, abortSignal, async get(type,params) {
    calls.gets++;
    if (type === OwnerAccess) { if (pause) await pause; return { state, owner: { value: true, watch } }; }
    if (type === SelectionList) return { state, list, async more() {
      const page = pages[++calls.pages];
      if (!page) throw Error('unexpected pagination');
      list.value = page;
    } };
    calls.holds++;
    const info = pages.at(-1)?.rows.find(row => row.row && row.row === params.workspace);
    if (type === Workspace && info) return { state, granted:new Set(['present']),
      info:{value:{...info,workspace:info.row,present:true,private:true}} };
    if (type === Gives && info) return { state, answers:{value:{}} };
    throw Error('unexpected hold');
  } };
  return { calls, read: scan => authorizedUsageReport(root, principal, '/absent', scan) };
}

test('oversize cumulative windows fail before directory holds or further paging', async () => {
  const page = (n, moreAfter) => ({ rows: Array(n).fill({kind:'pi.coding.project'}), moreAfter });
  for (const pages of [[page(10000,false)], [page(256,true)], [page(257,false)], [page(10001,false)], [page(10000,true)], [page(25,true),page(10001,true)],
    [page(25,true),page(10001,false)], [page(25,true),page(25,true)]]) {
    const { read, calls } = directoryFixture(pages);
    await assert.rejects(read(() => assert.fail()), /Usage unavailable/);
    assert.deepEqual(calls, { gets:2, pages:pages.length-1, holds:0, stops:2 });
  }
});

test('reservation precedes all discovery and releases on discovery or reader failure', async () => {
  const { read, calls } = directoryFixture([{ rows: [], moreAfter:false }]);
  const gate = Promise.withResolvers();
  const pending = read(() => gate.promise);
  const other = directoryFixture([]);
  await assert.rejects(other.read(), /Usage unavailable/);
  assert.equal(other.calls.gets, 0);
  gate.reject(Error('synthetic reader failure'));
  await assert.rejects(pending,/synthetic reader failure/);
  assert.equal(await read(() => 123), 123);
  assert.equal(calls.stops,4);
});

test('timed out reader keeps discovery locked until termination resolves', async t => {
  const { Worker } = await import('node:worker_threads');
  const { usageReport } = await import('./usage-proof/usage-server.ts');
  const drained = Promise.withResolvers();
  const terminate = Worker.prototype.terminate;
  t.mock.method(Worker.prototype, 'terminate', async function () {
    await drained.promise;
    return terminate.call(this);
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const other = directoryFixture([{ rows: [], moreAfter:false }]);
  const source = new URL('data:text/javascript,setInterval(()=>{},1000)');
  const pending = usageReport('/absent', 'owner', [], Date.now(), undefined, undefined, source);
  t.mock.timers.tick(15000);
  try {
    await assert.rejects(pending,/Usage unavailable/);
    await assert.rejects(other.read(),/Usage unavailable/);
    assert.equal(other.calls.gets,0);
  } finally {
    drained.resolve();
    await Worker.prototype.terminate.mock.calls[0].result;
  }
  assert.equal(await other.read(() => 123),123);
});


test('deadline and caller cancellation release discovery even with a stalled ctx.get', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const timeout of [true,false]) {
    const gate = Promise.withResolvers();
    const abort = new AbortController();
    const blocked = directoryFixture([],gate.promise,abort.signal);
    const other = directoryFixture([{ rows: [], moreAfter:false }]);
    const pending = blocked.read(() => assert.fail('expired scan'));
    if (timeout) t.mock.timers.tick(15000);
    else abort.abort();
    await assert.rejects(pending,/Usage unavailable/);
    assert.equal(await other.read(() => 123),123);
    gate.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(blocked.calls.gets,1);
  }
});


test('exact 256-row complete window is whole or unavailable; never truncate a 257th row', async () => {
  const rows = Array.from({length:257}, (_,i) => ({kind:'pi.coding.project',row:`p${i}`,parent:'pi',name:`project ${i}`}));
  const complete = directoryFixture([{ rows:rows.slice(0,256), moreAfter:false }]);
  assert.deepEqual(await complete.read((_dir,_owner,selected) => selected), rows.slice(0,256));
  assert.equal(complete.calls.holds,512);
  for (const page of [{rows,moreAfter:false},{rows:rows.slice(0,256),moreAfter:true}]) {
    const over = directoryFixture([page]);
    await assert.rejects(over.read(() => assert.fail('would disclose partial totals')), /Usage unavailable/);
    assert.equal(over.calls.holds,0);
  }
});


test('discovery and reader share one deadline, including cleanup of both watches', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  const fixture = directoryFixture([{ rows: [], moreAfter:false }], gate.promise);
  const pending = fixture.read(async (...args) => {
    started.resolve(args.at(-1));
    return new Promise(() => {});
  });
  t.mock.timers.tick(14000);
  gate.resolve();
  const signal = await started.promise;
  assert.equal(signal.aborted,false);
  t.mock.timers.tick(1000);
  await assert.rejects(pending,/Usage unavailable/);
  assert.equal(signal.aborted,true);
  assert.equal(fixture.calls.stops,2);
  assert.equal(await fixture.read(async () => 123),123);
});

test('older host can load the files but cannot serve the owner report or pass the updater probe',async t => {
  const previous = process.env.MANOLO_USAGE_CONTROLLER;
  delete process.env.MANOLO_USAGE_CONTROLLER;
  let server;
  try {
    server = await testServer({plugins:['assistant/usage-proof']},ctx);
    const origin = `http://127.0.0.1:${server.port}`;
    const probe = await fetch(`${origin}/__manolo/health/manolo.usage`,{headers:{origin},signal:AbortSignal.timeout(6000)});
    assert.deepEqual(await probe.json(),{ok:false});
    const by = await owner(server, ctx);
    const client = await server.client(by,ctx);
    await assert.rejects(async () => (await client.get(Report,{},ctx)).report(ctx));
    assert.deepEqual(Object.keys(await server.workers(ctx)),[]);
  } finally {
    if (previous !== undefined) process.env.MANOLO_USAGE_CONTROLLER = previous;
    await server?.close(ctx);
  }
});
