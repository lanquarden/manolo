// Launch only a verified, temporary adaptation of the #298 fixture.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { cpSync, readFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { adapt } from './transform.mjs';

const commit = 'de7f18a716d248fea69dc48575ee416953c2a8a9';
const blobs = {
  'trial.mjs': '4afb5467563517e59e3083d00d5971e8c1fff05a',
  'worker.ts': 'cda5fa169093755d5f3a8e86c7c2898d0a1dc3f5',
};
// Node discovers every .mjs under test/. Discovery must not touch Git or scratch space.
if (import.meta.main && process.argv.length > 2) {
  const mode = process.argv[2];
  assert.ok(['matched', 'stress', 'verify'].includes(mode) && process.argv.length === 3, 'expected matched, stress, or verify');
  await launch(mode);
}

async function launch(mode) {
  const root = realpathSync(fileURLToPath(new URL('../..', import.meta.url)));
  const source = dirname(fileURLToPath(import.meta.url));
  process.umask(0o077);
  const tmp = mkdtempSync('/dev/shm/lnb-');
  try {
    for (const dir of ['home', 'tmp', 'test/fixture']) mkdirSync(join(tmp, dir), { recursive: true });
    const env = {
      PATH: `${dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`, HOME: join(tmp, 'home'),
      TMPDIR: join(tmp, 'tmp'), XDG_RUNTIME_DIR: join(tmp, 'tmp'), LANG: 'C.UTF-8', TZ: 'UTC',
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_NO_REPLACE_OBJECTS: '1',
      GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0',
    };
    const git = (...args) => execFileSync('git', args, { cwd: root, env, encoding: 'utf8', maxBuffer: 128 * 1024, timeout: 5000 });
    assert.equal(git('rev-parse', '--verify', `${commit}^{commit}`).trim(), commit);
    const files = Object.fromEntries(Object.entries(blobs).map(([name, blob]) => {
      assert.equal(git('rev-parse', '--verify', `${commit}:test/lead-stock/${name}`).trim(), blob);
      return [name, git('cat-file', 'blob', blob)];
    }));
    const fixture = join(tmp, 'test/fixture');
    for (const [name, text] of Object.entries(adapt(files))) writeFileSync(join(fixture, name), text, { flag: 'wx' });
    if (mode === 'verify') console.log('Verified exact Git fixture objects and transformation anchors');
    else {
      assert.equal(JSON.parse(readFileSync(join(root, 'node_modules/kurowire/package.json'))).version, '0.16.1');
      cpSync(join(source, 'workload.mjs'), join(fixture, 'workload.mjs'), { errorOnExist: true, force: false });
      symlinkSync(resolve(root, 'node_modules'), join(tmp, 'node_modules'), 'dir');
      env.TRIAL_MODE = mode;
      const child = spawn(process.execPath, ['--import', '@earendil-works/pi-roam/v1/testing/register', join(fixture, 'trial.mjs')], {
        cwd: tmp, env, stdio: 'inherit', detached: true,
      });
      const kill = () => {
        if (!child.pid) return;
        try { process.kill(-child.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
      };
      const timer = setTimeout(kill, 180_000);
      process.on('SIGINT', kill); process.on('SIGTERM', kill);
      try {
        const [code, signal] = await once(child, 'close');
        assert.equal(code, 0, `offline trial exited (${signal ?? code})`);
      } finally {
        clearTimeout(timer);
        process.off('SIGINT', kill); process.off('SIGTERM', kill);
        kill();
      }
    }
  } finally { rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }); }
}
