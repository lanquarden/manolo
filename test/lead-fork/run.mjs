// Run only with an offline source build made from the exact fork tree.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
const manolo = '565017f94188d210b7c5da113d68b1ba543dc92d';
const fork = 'a5f694019ac4df830fc6727d5ceb085eb32c3666';
const file = 'assistant/kurowire/managed/lead-window.ts';
const blob = 'c4cda35ca352c0a12c083c2e0fc8ce4abe0e8136';
const root = resolve(import.meta.dirname, '../..');
async function main() {
  const [, , forkGit, sourceTree, scope = 'MD'] = process.argv;
  assert.ok(forkGit && sourceTree && process.argv.length <= 5, 'run.mjs <fork object repo> <offline source build> [scope]');
  const source = realpathSync(sourceTree);
  assert.match(source, /^\/tmp\/mp\.[\w]{6}$/u, 'only a disposable source build');
  process.umask(0o077);
  const temp = mkdtempSync('/tmp/mf.');
  try {
    const env = { HOME: temp, TMPDIR: temp, XDG_RUNTIME_DIR: temp, PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
      LANG: 'C.UTF-8', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
    const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, maxBuffer: 8 * 1024 * 1024, timeout: 5000 });
    assert.equal(git(root, 'rev-parse', `${manolo}:${file}`).toString().trim(), blob);
    assert.equal(git(forkGit, 'rev-parse', `${fork}^{commit}`).toString().trim(), fork);
    // Check every tracked source selected by the reviewed tree, not the existing fork worktree.
    for (const row of git(forkGit, 'ls-tree', '-r', '-z', fork).toString().split('\0').filter(Boolean)) {
      const [meta, path] = row.split('\t');
      const [mode, kind, expected] = meta.split(' ');
      if (!path.startsWith("apps/roam/") && !path.startsWith("packages/") && !["package.json", "package-lock.json"].includes(path)) continue;
      assert.ok(['100644', '100755', '120000'].includes(mode) && kind === 'blob');
      if (mode === '120000') continue; // Only source/data below are read by this fixture.
      const data = readFileSync(join(source, path));
      assert.equal(createHash('sha1').update(`blob ${data.length}\0`).update(data).digest('hex'), expected, path);
    }
    const modelData = join(source, 'packages/ai/src/providers/data/.manifest.json');
    assert.equal(createHash('sha256').update(readFileSync(modelData)).digest('hex'),
      '2ac370ac3dfcdf1c7207e67865d3d2ab33627806230f81adefbbe6bdf07ed075');
    for (const name of ['entry.ts', 'policy.ts', 'observer.ts', 'driver.mjs', 'policy.test.mjs']) cpSync(join(import.meta.dirname, name), join(temp, name));
    writeFileSync(join(temp, 'projection.ts'), git(root, 'cat-file', 'blob', blob), { flag: 'wx' });
    symlinkSync(source, join(temp, 'fork'), 'dir');
    symlinkSync(join(source, 'node_modules'), join(temp, 'node_modules'), 'dir');
    assert.equal(JSON.parse(readFileSync(join(root, 'node_modules/kurowire/package.json'), 'utf8')).version, '0.18.0');
    mkdirSync(join(temp, 'shipped'));
    cpSync(join(root, 'node_modules/kurowire'), join(temp, 'shipped/grid'), { recursive: true });
    const args = scope === 'unit' ? ['--test', join(temp, 'policy.test.mjs')] : [join(temp, 'driver.mjs'), scope];
    const result = spawnSync(process.execPath, ['--conditions=source', '--disable-warning=ExperimentalWarning',
      '--import', '@earendil-works/pi-roam/v1/testing/register', ...args],
    { cwd: temp, env, timeout: 90_000, killSignal: 'SIGTERM', stdio: 'inherit' });
    if (result.error) throw result.error;
    assert.equal(result.status, 0);
  } finally { rmSync(temp, { force: true, recursive: true }); }
}
if (import.meta.main) await main();
