import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { BACKGROUND_CONTEXT as ctx, withTicks, Workspace } from '@earendil-works/pi-roam/v1';
import { owner, person, testServer, thingsStore } from '@earendil-works/pi-roam/v1/testing';
import { kurowireArtifact } from '../updates/scripts/kurowire.mjs';
import { Dashboard } from './plugin/contract.ts';
import { authorizedUsage } from './plugin/usage-access.ts';

// Keep disposable configuration private even under a long checkout. Roam checks
// config ownership and Unix socket lengths, independently of the test runner.
async function isolated(t, grids = false) {
  const dirs = ['MANOLO_STATUS_DIR', 'MANOLO_DM_DIR', 'MANOLO_DISCORD_DIR'];
  const previous = ['TMPDIR', 'MANOLO_STATUS_V1', ...dirs].map((key) => [key, process.env[key]]);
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
  const plugins = ['assistant/plugin'];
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
  return server;
}

test('Usage follows signed owner selection and never starts or restores a worker', async (t) => {
  const server = await isolated(t);
  const by = await owner(server, ctx);
  const client = await server.client(by, ctx);
  const dash = await client.get(Dashboard, {}, ctx);
  const { workspace } = await dash.createProject({ name: 'Usage fixture' }, ctx);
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
    const other = await server.client(who, ctx);
    await assert.rejects(async () => (await other.get(Dashboard, {}, ctx)).usage(ctx));
  };
  await denied(guest);
  await denied({ kind: 'worker', session });
  assert.deepEqual(Object.keys(await server.workers(ctx)), []);
  const second = await server.client(by, ctx);
  assert.equal((await (await second.get(Dashboard, {}, ctx)).usage(ctx)).sessions, 1);
  const result = await dash.usage(ctx);
  assert.equal(result.sessions, 1);
  assert.equal(result.missing, 1);
  await parent.archiveWorkspace({ workspace: session, archived: true }, ctx);
  const archived = await dash.usage(ctx);
  assert.equal(archived.sessions, 0);
  assert.equal(archived.missing, 0);
  assert.deepEqual(archived.rows, []);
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
    await assert.rejects(authorizedUsage({ principal }, signed, ''), /Usage unavailable/);
  }
});

test('real live holds fence directory, archive and owner changes before scan and disclosure', async (t) => {
  const server = await isolated(t);
  const store = await thingsStore(server.host, ctx);
  const by = await person(server, { name: 'Temporary owner' }, ctx);
  await store.setOwner({ person: by.person, owner: true }, ctx);
  const client = await server.client(by, ctx);
  const dash = await client.get(Dashboard, {}, ctx);
  const { workspace } = await dash.createProject({ name: 'Temporary project' }, ctx);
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
        authorizedUsage(root, principal, server.dataDir, async (dir, owner, rows, now, guard, scope) => {
          calls++;
          assert.equal(owner, by.person);
          assert.equal(dir, server.dataDir);
          assert.equal(scope.grids.size, 0);
          assert.deepEqual([...scope.sessions], [session]);
          assert.ok(rows.some((row) => row.row === session));
          guard(session);
          await mutate(guard);
          return { sessions: 1, missing: 1, skipped: 0, unmetered: 0, rows: [] };
        }),
      ctx,
      { principal },
    );
  assert.equal((await read(async () => {})).sessions, 1);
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
        authorizedUsage(root, principal, server.dataDir, async () => {
          await store.setOwner({ person: by.person, owner: false }, ctx);
          return { sessions: 0, missing: 0, skipped: 0, unmetered: 0, rows: [] };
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
  await assert.rejects(dash.usage(ctx));
  assert.deepEqual(Object.keys(await server.workers(ctx)), []);
});

test('attribution scope follows only direct editable managed grids in selected private projects', async (t) => {
  const server = await isolated(t, true);
  const by = await owner(server, ctx);
  const client = await server.client(by, ctx);
  const dash = await client.get(Dashboard, {}, ctx);
  const { workspace } = await dash.createProject({ name: 'Attribution scope' }, ctx);
  const project = withTicks(await client.get(Workspace, { workspace }, ctx), 'make', 'move');
  const { workspace: other } = await dash.createProject({ name: 'Shared project' }, ctx);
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
      authorizedUsage(root, principal, server.dataDir, async (_dir, _owner, _rows, _now, guard, scope) => {
        guard(session);
        assert.deepEqual([...scope.grids], [[thing, workspace]]);
        assert.deepEqual([...scope.sessions], [session]);
        return { sessions: 1, rows: [] };
      }),
    ctx,
    { principal },
  );
  assert.deepEqual(Object.keys(await server.workers(ctx)), []);
});
