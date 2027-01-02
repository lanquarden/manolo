// No calls to native inspect, session controls, transcripts or a live model.
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile, readFile, readdir, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { BACKGROUND_CONTEXT as ctx, Workspace, withTicks } from '@earendil-works/pi-roam/v1';
import { Things } from '@earendil-works/pi-roam/v1/server';
import {
  person,
  owner,
  testServer,
  thingsStore,
  TEST_MODEL_PROVIDER,
  testModelProvider,
} from '@earendil-works/pi-roam/v1/testing';
import { kurowireArtifact } from '../../updates/scripts/kurowire.mjs';
process.umask(0o077);
const base = join(import.meta.dirname, '../..');
await mkdir(join(base, '.check'), { recursive: true });
const temp = await mkdtemp(join(base, '.check/lc-'));
process.env.TMPDIR = temp;
process.env.MANOLO_STATUS_V1 = 'disabled';
for (const key of ['MANOLO_DISCORD_DIR', 'MANOLO_DM_DIR', 'MANOLO_STATUS_DIR'])
  process.env[key] = join(temp, 'missing');
const folder = join(temp, 'fixture');
let server, client;
try {
  await mkdir(folder);
  execFileSync('git', ['init', '-q', folder], {
    env: { PATH: process.env.PATH, HOME: temp, GIT_CONFIG_NOSYSTEM: '1' },
  });
  await writeFile(join(folder, '.gitignore'), 'private-*');
  await writeFile(join(folder, 'private-ignored'), 'secret');
  await writeFile(join(folder, 'untracked'), 'secret');
  async function files() {
    return Promise.all(
      (await readdir(folder, { recursive: true })).sort().map(async (path) => {
        const f = join(folder, path);
        const info = await stat(f);
        return [path, info.mtimeMs, info.isDirectory() ? null : await readFile(f)];
      }),
    );
  }
  const component = await kurowireArtifact(base);
  assert.equal(component.version, '0.16.5');
  const dir = join(temp, component.name);
  for (const { path, content } of component.files) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), Buffer.from(content, 'base64'), { flag: 'wx' });
  }
  const web = await build({
    entryPoints: [join(dir, 'web.tsx')],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    packages: 'external',
    write: false,
    outdir: join(temp, 'bundle'),
  });
  assert.ok(web.outputFiles.some((f) => f.text.includes('Check retirement blockers')));
  const { gitEvidence, blockers } = await import(join(dir, 'lifecycle-evidence.ts'));
  assert.equal(gitEvidence().match(/unknown/g).length, 5);
  const squash = gitEvidence({
    ignored: 2,
    dirty: 1,
    unique: 3,
    ancestor: false,
    sameTree: true,
    paths: ['secret'],
  });
  assert.match(squash, /Ignored files: 2.*Unique commits: 3.*ancestor: no.*tree match: yes/);
  assert.doesNotMatch(squash, /secret|safe|clearance/);
  assert.match(
    gitEvidence({ ancestor: true, sameTree: false, ignored: -1 }),
    /Ignored files: unknown.*ancestor: yes.*tree match: no/,
  );
  const tasks = [
    ['a', 'b', 'open', false],
    ['b', 'a', 'done', false],
    ['a', 'b', 'done', true],
    ['b', 'c', 'open', false],
  ].map(([from, to, state, delivered]) => ({ task: { from, to, state }, delivered }));
  const questions = [
    { session: 'a', left: [1], sendings: [{ delivered: false }], closed: null },
    { session: 'a', left: [], sendings: [], closed: { seen: false } },
  ];
  const runs = ['running', 'done'].map((state) => ({
    kept: { run: { session: 'a', state, hidden: true }, wake: true },
  }));
  const traces = [
    ['a', 'b', 'c'],
    ['b', 'a', 'c'],
    ['b', 'c', 'a'],
    ['b', 'c', 'd'],
  ].map(([agent, operator, session]) => ({ agent, operator, graph: { links: [{ session }] } }));
  assert.deepEqual(blockers(['a'], { tasks, questions, runs, daemons: [{ to: 'a', on: false }], traces }), {
    assignments: 1,
    returns: 1,
    decisions: 1,
    answers: 1,
    unseen: 1,
    jobs: 1,
    wakes: 1,
    daemons: 0,
    delegations: 3,
  });
  console.log(
    'PASS isolated squash vs ancestry, unknowns, hidden runs, recorded-but-undelivered work and both trace directions',
  );
  const { GridKind } = await import(join(dir, 'contract.ts'));
  const { Lifecycle } = await import(join(dir, 'lifecycle.ts'));
  const { KurowireStore } = await import(join(dir, 'store.ts'));
  server = await testServer({ plugins: [dir, TEST_MODEL_PROVIDER] }, ctx);
  const by = await owner(server, ctx);
  const store = await thingsStore(server.host, ctx);
  client = await server.client(by, ctx);
  const root = withTicks(await client.get(Workspace, { workspace: store.pi }, ctx), 'make');
  const { workspace } = await root.makeWorkspace(
    { kind: 'pi.coding.project', name: 'Private', input: { folder, private: true } },
    ctx,
  );
  const project = withTicks(await client.get(Workspace, { workspace }, ctx), 'make');
  const { thing } = await project.makeThing({ kind: GridKind.name, name: 'Sector trial', input: {} }, ctx);
  const grid = withTicks(await client.get(GridKind.contract, { workspace, thing }, ctx), 'edit');
  const params = { project: workspace, grid: thing };
  const other = await server.client(await person(server, { name: 'Not owner' }, ctx), ctx);
  await assert.rejects(other.get(Lifecycle, params, ctx));
  const api = await client.get(Lifecycle, params, ctx);
  const preview = (members = [], revision = api.revision.value, sector = 'core') =>
    api.preview({ members, revision, sector }, ctx);
  const first = await preview();
  assert.equal(first.members, 0);
  assert.equal(first.location, 'shared');
  const provider = await testModelProvider(server, { workspace, by, name: 'Unused', script: ['Never runs'] }, ctx);
  const { workspace: session } = await project.makeWorkspace(
    {
      kind: 'pi.sessions.session',
      name: 'secret agent',
      input: { shared: false, model: { provider, model: 'faux-1', thinking: 'off' } },
    },
    ctx,
  );
  await grid.adopt({ session, name: 'secret agent', operator: false }, ctx);
  const old = api.revision.value;
  await grid.putDaemon(
    {
      name: 'secret daemon',
      prompt: 'secret prompt',
      to: session,
      rule: { kind: 'every', minutes: 10080 },
      on: true,
    },
    ctx,
  );
  await assert.rejects(preview([session], old));
  await assert.rejects(preview([]));
  await assert.rejects(preview([session], api.revision.value, 'bogus'));
  const snapshot = () =>
    server.host.root(async (c) => {
      const things = await c.get(Things, {}),
        ku = await c.get(KurowireStore, {});
      return [
        await things.factsOf({ rows: [session] }, c),
        await ku.read({ grid: thing }, c),
        await ku.tasks.live.page({}, 100, c),
        await files(),
      ];
    }, ctx);
  const before = await snapshot();
  const result = await preview([session]);
  assert.equal(result.members, 1);
  assert.equal(result.daemons, 1);
  assert.equal(result.working, 0);
  assert.doesNotMatch(JSON.stringify(result), /secret|ignored|untracked|fixture/);
  await preview([session]);
  assert.deepEqual(await snapshot(), before);
  console.log(
    'PASS private owner, scoped aggregates, stale/mismatched rejection, unchanged session facts, board, tasks, git and ignored files',
  );
  await store.setPrivate({ workspace: session, private: false }, ctx);
  await assert.rejects(preview([session]));
  await store.setPrivate({ workspace: session, private: true }, ctx);
  await store.setArchived({ parent: workspace, workspace: session, archived: true }, ctx);
  await assert.rejects(preview([session]));
  await store.setArchived({ parent: workspace, workspace: session, archived: false }, ctx);
  await store.setPrivate({ workspace, private: false }, ctx);
  await assert.rejects(preview([session]));
  await store.setPrivate({ workspace, private: true }, ctx);
  const { workspace: primary } = await project.makeWorkspace(
    {
      kind: 'pi.sessions.session',
      name: 'Primary',
      input: { shared: false, model: { provider, model: 'faux-1', thinking: 'off' } },
    },
    ctx,
  );
  const { GrantStore } = await import(join(dir, 'coordination-store.ts'));
  await server.host.root(
    async (c) => (await c.get(GrantStore, {})).excludeChannel({ session, primary, reserve: true }, c),
    ctx,
  );
  await assert.rejects(preview([session]));
  console.log('PASS held preview refuses privacy loss, archive and sealed-channel reservation');
} finally {
  await client?.close(ctx);
  await server?.close(ctx);
  await rm(temp, { recursive: true, force: true });
}
