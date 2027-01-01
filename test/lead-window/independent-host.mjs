// Independent receiver witness. See ./independent-host.md. Bare discovery stays inert.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

if (import.meta.main && process.argv.length > 2) {
  const mode = process.argv[2];
  assert.ok(process.argv.length === 3 && ['baseline', 'candidate'].includes(mode));
  process.umask(0o077);
  const root = resolve(import.meta.dirname, '../..');
  const temp = mkdtempSync('/tmp/iw.');
  try {
    // The host patch is restricted to this private copy.
    for (const name of ['pi-roam', 'pi-durable', 'pi-ai']) {
      const file = join(root, 'node_modules/@earendil-works', name, 'package.json');
      assert.equal(JSON.parse(readFileSync(file, 'utf8')).version, '1.12.0');
    }
    cpSync(join(root, 'node_modules'), join(temp, 'node_modules'), { recursive: true, verbatimSymlinks: true });
    const sha = path => createHash('sha256').update(readFileSync(path)).digest('hex');
    const inputs = {};
    if (mode === 'candidate') {
      const patchPath = new URL('../lead-host/patch.mjs', import.meta.url);
      inputs.patch = sha(patchPath);
      const { patch } = await import('../lead-host/patch.mjs');
      patch(temp);
      assert.equal(sha(patchPath), inputs.patch);
      inputs.gate = sha(join(temp, 'node_modules/@earendil-works/pi-roam/dist/gate.mjs'));
      cpSync(new URL('../lead-host/authority.mjs', import.meta.url), join(temp, 'authority.mjs'));
      inputs.authority = sha(join(temp, 'authority.mjs'));
      inputs.evidence = sha(join(temp, 'evidence.mjs'));
      inputs.enrollment = sha(join(temp, 'lead-enrollment.ts'));
    }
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
      const path = `assistant/kurowire/managed/${name}`;
      const source = mode === 'baseline' ? execFileSync('git', ['show', `${baseline}:${path}`], { cwd: root })
        : readFileSync(join(root, path));
      writeFileSync(join(temp, name), source);
      inputs[name] = sha(join(temp, name));
    }
    console.error(JSON.stringify({ mode, sha256: inputs }));
    const child = spawnSync(process.execPath, ['--import', '@earendil-works/pi-roam/v1/testing/register',
      'independent-host-driver.mjs', mode], {
      cwd: temp, timeout: 95000, stdio: 'inherit',
      env: { HOME: temp, TMPDIR: temp, XDG_RUNTIME_DIR: temp, PATH: '/usr/bin:/bin' },
    });
    if (child.error) throw child.error;
    assert.equal(child.status, 0);
    if (mode === 'candidate') {
      // A concurrent edit must not let us attribute observations to newer code.
      for (const [key, hash] of Object.entries(inputs)) {
        const path = key === 'enrollment' || key.endsWith('.ts')
          ? join(root, 'assistant/kurowire/managed', key === 'enrollment' ? 'lead-enrollment.ts' : key)
          : join(root, 'test/lead-host', key + '.mjs');
        assert.equal(sha(path), hash, `${key} changed during trial; rerun`);
      }
    }
  } finally { rmSync(temp, { recursive: true, force: true }); }
}
