import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const IMAGE = 'image';
export const COMMIT = /^[0-9a-f]{40}$/;
export const UPSTREAM = 'https://github.com/lanquarden/manolo.git';
const UNCHANGED = [
  'Dockerfile', '.dockerignore', 'package.json', 'package-lock.json', 'deploy/', 'archive/pi/', 'tools/',
  'src/protocol.mjs', 'src/worker-update-control.mjs', 'src/*-store.mjs',
  'src/relay*.mjs', 'src/relay-web/', 'src/web-session.mjs', 'src/workspace-release.mjs', 'src/workspace-artifact.mjs',
];

export function openReleases(app, data, base) {
  if (!COMMIT.test(base)) throw new Error('This image needs MANOLO_BUILD_REVISION set to its exact upstream main commit at build time.');
  const root = resolve(data, '.manolo-update');
  const releases = join(root, base);
  mkdirSync(releases, { recursive: true, mode: 0o700 });
  const selection = join(releases, 'selected.json');
  const checkout = revision => revision === IMAGE ? app : join(releases, revision);
  const available = revision => revision === IMAGE || (typeof revision === 'string' && COMMIT.test(revision) && existsSync(join(checkout(revision), 'src/worker.mjs')));
  return {
    base, releases, root, socket: join(root, 'control.sock'), app, checkout, available,
    read() {
      if (!existsSync(selection)) return { active: IMAGE, previous: IMAGE };
      const value = JSON.parse(readFileSync(selection, 'utf8'));
      const revision = id => id === IMAGE || (typeof id === 'string' && COMMIT.test(id));
      if (!revision(value.active) || !revision(value.previous)) throw new Error('Invalid saved worker selection.');
      return value;
    },
    select(active, previous) {
      const temp = join(releases, `selection-${randomUUID()}`);
      try {
        writeFileSync(temp, `${JSON.stringify({ active, previous })}\n`, { flag: 'wx', mode: 0o600, flush: true });
        renameSync(temp, selection);
      } finally { rmSync(temp, { force: true }); }
    },
  };
}

// Stage a tree, not a checkout. No hooks, npm, build scripts, or candidate code run here. The only dependency
// tree a release may load is the one shipped by this image. The operator still reviews storage/wire semantics.
export function stageRelease(store, revision, upstream = UPSTREAM) {
  if (!COMMIT.test(revision)) throw new Error('stage needs the full reviewed upstream main commit SHA.');
  const temp = mkdtempSync(join(store.releases, 'staging-'));
  const repo = join(temp, 'git');
  const payload = join(temp, 'release');
  const { PATH } = process.env;
  const env = { PATH, HOME: temp, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' };
  const git = (...args) => execFileSync('git', args, {
    env, timeout: 60_000, maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const inRepo = (...args) => git('--git-dir', repo, ...args);
  const ancestor = (ref, tip, message) => {
    try { inRepo('merge-base', '--is-ancestor', ref, tip); } catch { throw new Error(message); }
  };
  try {
    git('init', '--bare', repo);
    inRepo('fetch', '--no-tags', upstream, 'refs/heads/main:refs/heads/main');
    if (!inRepo('rev-list', '--first-parent', 'refs/heads/main').toString().trim().split('\n').includes(revision)) {
      throw new Error('Revision is not on the first-parent history of upstream main.');
    }
    ancestor(store.base, revision, 'Revision must descend from this image’s build commit.');
    const differences = inRepo('diff', '--no-renames', '--name-only', '-z', store.base, revision, '--', ...UNCHANGED)
      .toString().split('\0').filter(Boolean);
    if (differences.length) throw new Error(`Use a normal deployment for changes to: ${differences.join(', ')}`);
    if (store.available(revision)) return;
    const files = inRepo('ls-tree', '-r', '-z', revision, '--', 'src').toString().split('\0').filter(Boolean);
    if (!files.every(file => /^100(?:644|755) blob /.test(file) && !/(?:\/|\t)\.gitattributes$/.test(file)) || !files.some(file => file.endsWith('\tsrc/worker.mjs'))) {
      throw new Error('The worker source tree must contain worker.mjs, no Git export attributes, and only regular files.');
    }
    mkdirSync(payload);
    // Archive an explicit tree, with no candidate .gitattributes controlling export-ignore/export-subst.
    execFileSync('tar', ['-xf', '-', '-C', payload], {
      input: inRepo('archive', '--format=tar', '--prefix=src/', `${revision}:src`), timeout: 30_000,
    });
    const archived = join(payload, 'src/worker.mjs');
    if (!existsSync(archived)) throw new Error('Archive omitted the worker entrypoint.');
    symlinkSync(join(store.app, 'node_modules'), join(payload, 'node_modules'), 'dir');
    symlinkSync(join(store.app, 'package.json'), join(payload, 'package.json'));
    // An accidentally broken entrypoint should fail before a maintainer has to drain their worker.
    execFileSync(process.execPath, ['--check', archived], { env, timeout: 10_000 });
    try { renameSync(payload, store.checkout(revision)); }
    catch (error) { if (!store.available(revision)) throw error; }
  } finally { rmSync(temp, { recursive: true, force: true }); }
}
