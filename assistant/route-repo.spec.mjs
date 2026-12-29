import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/pi-roam/v1';
import { Machine } from '@earendil-works/pi-roam/v1/environments';
import { NodeExecutionEnv } from '@earendil-works/pi-roam/v1/server';
import { routeRepo } from './plugin/route-repo.ts';

const ctx = { ...BACKGROUND_CONTEXT, principal: { kind: 'person', person: 'owner', signIn: true } };
function fixture(t, ticks = ['use', 'work']) {
  ctx.get = async () => ({
    machines: {
      watch: async () => ({
        value: { rows: [{ machine: 'machine', agentsWork: ticks.includes('work') }] },
        stop: async () => {},
      }),
    },
  });
  const base = mkdtempSync(join(tmpdir(), 'route-test-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const folder = join(base, 'project $()');
  mkdirSync(folder);
  const env = new NodeExecutionEnv({ cwd: folder });
  const location = { machine: 'machine', folder };
  const repo = routeRepo({
    get: () => ({
      answerOf({ workspace, thing }) {
        assert.equal(workspace, 'private');
        assert.equal(thing, location.machine);
        return { kind: 'test.machine', implements: Machine.name, ticks };
      },
    }),
    registry: () => ({
      value: {
        reach() {
          assert.ok(ticks.includes('use'));
          return { platform: 'posix', env };
        },
      },
    }),
  })('private');
  const git = (...args) =>
    execFileSync('git', args, {
      cwd: folder,
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    }).trim();
  function init() {
    git('init', '-q');
    writeFileSync(join(folder, 'package.json'), '{}');
    writeFileSync(join(folder, 'private-name'), 'private contents');
    git('add', '.');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
    return git('rev-parse', 'HEAD');
  }
  return { ...repo, base, location, git, init, folder };
}

test('Read alone cannot reach a machine', async (t) => {
  const { inspectRepo, location } = fixture(t, ['read']);
  await assert.rejects(inspectRepo(ctx, location), /Machine Use required/);
});

test('ordinary folders are eligible; inspection returns only fixed evidence and leaves the index untouched', async (t) => {
  const { inspectRepo, location, init, folder } = fixture(t);
  assert.equal((await inspectRepo(ctx, location)).head, '');
  const head = init();
  const index = join(folder, '.git/index');
  const before = statSync(index).mtimeMs;
  assert.deepEqual(await inspectRepo(ctx, location), {
    head,
    dirty: false,
    evidence: ['Machine: Git available', 'Machine: Use and agent Work', 'Repository: clean', 'Tracked: package.json'],
  });
  assert.equal(statSync(index).mtimeMs, before);
  writeFileSync(join(folder, 'secret'), 'private');
  assert.equal((await inspectRepo(ctx, location)).dirty, true);
});

test('provision checks the revision, rejects collisions, and creates a detached checkout without hooks', async (t) => {
  const { provision, location, init, folder, base, git } = fixture(t);
  const head = init();
  writeFileSync(join(folder, '.git/hooks/post-checkout'), '#!/bin/sh\ntouch ../ran\n', { mode: 0o755 });
  await assert.rejects(provision(ctx, location, head, '../bad'));
  await assert.rejects(provision(ctx, location, 'a'.repeat(40), 'stale'));
  assert.deepEqual(readdirSync(base), ['project $()']);
  const target = await provision(ctx, location, head, 'task');
  assert.equal(git('-C', target, 'rev-parse', '--abbrev-ref', 'HEAD'), 'HEAD');
  assert.equal(existsSync(join(base, 'ran')), false);
  assert.equal(statSync(target).mode & 0o777, 0o700);
  await assert.rejects(provision(ctx, location, head, 'task'));
  writeFileSync(join(folder, 'package.json'), 'modified');
  const isolated = await provision(ctx, location, head, 'dirty');
  assert.equal(git('-C', isolated, 'status', '--porcelain'), '');
  assert.match(git('status', '--porcelain'), /package.json/);
});

test('repository filters are refused before status or checkout', async (t) => {
  const { inspectRepo, location, init, git } = fixture(t);
  init();
  git('config', 'filter.custom.clean', 'false');
  await assert.rejects(inspectRepo(ctx, location), /Unsupported repository configuration/);
});

test('new agents need Work even when the owner has Use', async (t) => {
  const { inspectRepo, location } = fixture(t, ['use']);
  await assert.rejects(inspectRepo(ctx, location), /need Work/);
});
