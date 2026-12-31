import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test('discovery and no-arg launcher need neither fixture objects nor installed packages', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'lead-discovery-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const dir = join(cwd, 'test/lead-native-budgets');
  mkdirSync(dir, { recursive: true });
  for (const name of ['run.mjs', 'transform.mjs', 'workload.mjs']) {
    copyFileSync(new URL(name, import.meta.url), join(dir, name));
  }
  const run = (...args) => spawnSync(process.execPath, args, {
    cwd, env: { HOME: cwd, PATH: '/usr/bin:/bin' }, encoding: 'utf8', timeout: 10000,
  });
  const discovery = run('--test', '--test-reporter=tap');
  assert.equal(discovery.status, 0, discovery.stdout + discovery.stderr);
  assert.match(discovery.stdout, /run\.mjs/);
  const launcher = join(dir, 'run.mjs');
  const idle = run(launcher);
  assert.equal(idle.status, 0, idle.stderr);
  assert.equal(idle.stdout + idle.stderr, '');
  for (const args of [['unknown'], ['verify', 'extra']]) {
    const invalid = run(launcher, ...args);
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /expected matched, stress, or verify/);
    assert.doesNotMatch(invalid.stderr, /fatal:|Command failed: git/);
  }
});
