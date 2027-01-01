// Negative witness only. See ./independent-host.md. Bare discovery stays inert.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

if (import.meta.main && process.argv.length > 2) {
  assert.deepEqual(process.argv.slice(2), ['baseline']);
  process.umask(0o077);
  const root = resolve(import.meta.dirname, '../..');
  const temp = mkdtempSync('/tmp/iw.');
  try {
    // No installation, shared dependency mutation, worker bundle patch or home config.
    for (const name of ['pi-roam', 'pi-durable', 'pi-ai']) {
      const file = join(root, 'node_modules/@earendil-works', name, 'package.json');
      assert.equal(JSON.parse(readFileSync(file, 'utf8')).version, '1.12.0');
    }
    cpSync(join(root, 'node_modules'), join(temp, 'node_modules'), { recursive: true, verbatimSymlinks: true });
    const { kurowireArtifact } = await import('../../updates/scripts/kurowire.mjs');
    const grid = await kurowireArtifact(root);
    assert.equal(grid.version, '0.16.1');
    for (const f of grid.files) {
      const path = join(temp, 'grid', f.path);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, Buffer.from(f.content, 'base64'));
    }
    for (const name of ['independent-host-driver.mjs', 'independent-host-worker.ts'])
      cpSync(join(import.meta.dirname, name), join(temp, name));
    // Pin the negative control even during concurrent work on the candidate.
    const baseline = '90febb3bf2324e93d60acabb6ffe68cb72f75d24';
    for (const name of ['lead-guard.ts', 'lead-window.ts']) {
      const source = execFileSync('git', ['show', `${baseline}:assistant/kurowire/managed/${name}`], { cwd: root });
      writeFileSync(join(temp, name), source);
    }
    const child = spawnSync(process.execPath, ['--import', '@earendil-works/pi-roam/v1/testing/register',
      'independent-host-driver.mjs', 'baseline'], {
      cwd: temp, timeout: 95000, stdio: 'inherit',
      env: { HOME: temp, TMPDIR: temp, XDG_RUNTIME_DIR: temp, PATH: '/usr/bin:/bin' },
    });
    if (child.error) throw child.error;
    assert.equal(child.status, 0);
  } finally { rmSync(temp, { recursive: true, force: true }); }
}
