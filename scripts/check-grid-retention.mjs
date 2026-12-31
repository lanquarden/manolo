// Run from the old archive and then the candidate: each process must load
// exactly one version of Roam, including its testing registry and contracts.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, symlink, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { BACKGROUND_CONTEXT as ctx, withTicks, Workspace } from '@earendil-works/pi-roam/v1';
import { testServer, owner, thingsStore } from '@earendil-works/pi-roam/v1/testing';

const [, , mode, root, kind] = process.argv;
if (!mode) {
  const dir = await mkdtemp(join(tmpdir(), 'retained-'));
  try {
    for (const edition of ['standalone', 'managed']) {
      for (const [phase, cwd] of [['seed', '.check/base'], ['read', '.']]) {
        execFileSync(process.execPath, ['--import', '@earendil-works/pi-roam/v1/testing/register',
          '--input-type=module', '-', phase, dir, edition], {
          cwd, input: await readFile(import.meta.filename), stdio: ['pipe', 'inherit', 'inherit'],
          env: { HOME: dir, TMPDIR: dir, PATH: process.env.PATH, MANOLO_STATUS_V1: 'disabled',
            MANOLO_DM_DIR: join(dir, 'no-dm'), MANOLO_DISCORD_DIR: join(dir, 'no-discord') },
        });
      }
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
} else {
  const old = mode === 'seed';
  const stage = await mkdtemp(join(root, `${kind}-${mode}-`));
  await symlink(resolve('node_modules'), join(stage, 'node_modules'));
  const plugin = join(stage, 'plugin');
  if (kind === 'managed') {
    const { build } = await import(resolve('updates/scripts/publish.mjs'));
    const artifact = (await build()).find(a => a.name === 'manolo.kurowire');
    assert.equal(artifact.version, old ? '0.14.0' : '0.16.1');
    for (const { path, content } of artifact.files) {
      await mkdir(dirname(join(plugin, path)), { recursive: true });
      await writeFile(join(plugin, path), Buffer.from(content, 'base64'), { flag: 'wx' });
    }
  } else {
    const { cp } = await import('node:fs/promises');
    await cp(resolve('node_modules/kurowire'), plugin, { recursive: true });
  }
  const { GridKind } = await import(join(plugin, 'contract.ts'));
  const fixture = join(root, kind + '.json');
  const prior = old ? {} : JSON.parse(await readFile(fixture, 'utf8'));
  const server = await testServer({ plugins: [plugin], dataDir: prior.dataDir }, ctx);
  try {
    const by = await owner(server, ctx);
    const client = await server.client(by, ctx);
    const { pi } = await thingsStore(server.host, ctx);
    const top = withTicks(await client.get(Workspace, { workspace: pi }, ctx), 'make');
    const { workspace } = old ? await top.makeWorkspace({ kind: 'pi.coding.project', name: 'Retained',
      input: { folder: root, private: true } }, ctx) : prior;
    const project = withTicks(await client.get(Workspace, { workspace }, ctx), 'make');
    const { thing } = old ? await project.makeThing({ kind: GridKind.name, name: 'Retained', input: {} }, ctx) : prior;
    const grid = withTicks(await client.get(GridKind.contract, { workspace, thing }, ctx), 'edit');
    if (old) {
      await grid.setSettings({ frozen: true }, ctx);
      await writeFile(fixture, JSON.stringify({ dataDir: server.dataDir, person: by.person, workspace, thing }));
    } else {
      assert.equal(by.person, prior.person);
      assert.equal(grid.settings.value.frozen, true);
      await grid.setSettings({ frozen: false }, ctx);
      assert.equal(grid.settings.value.frozen, false);
      console.log(`PASS ${kind} retained owner, project, grid and writable settings`);
    }
  } finally { await server.stop(ctx); }
}
