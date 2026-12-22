// Independent read-only reviewer. Runs ONLY inside the bubblewrap sandbox with the
// exact commit checked out read-only and no network or home mounts. It inspects the
// actual Git objects and diff; it never trusts a pre-asserted pass.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { openSync, closeSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

function parseArgs(argv) {
  const args = { required: [], forbidden: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    const value = argv[i + 1];
    if (key === '--base' || key === '--commit') {
      args[key.slice(2)] = value;
      i += 1;
    } else if (key === '--required') {
      args.required.push(value);
      i += 1;
    } else if (key === '--forbidden') {
      args.forbidden.push(value);
      i += 1;
    } else {
      throw new Error(`unknown reviewer argument: ${key}`);
    }
  }
  return args;
}

const gitEnv = {
  PATH: process.env.PATH,
  HOME: '/tmp',
  TMPDIR: '/tmp',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
};

function git(args) {
  const result = spawnSync('git', ['-c', 'safe.directory=*', ...args], {
    cwd: process.cwd(),
    env: gitEnv,
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  });
  return result;
}

function safePath(path) {
  return typeof path === 'string' && path.length > 0 && !path.startsWith('/') &&
    !path.split('/').includes('..') && !path.split('/').includes('.git') &&
    !/[\u0000-\u001f\u007f]/.test(path);
}

function forbidden(path, patterns) {
  return patterns.some(pattern => {
    if (pattern.endsWith('/')) return path === pattern.slice(0, -1) || path.startsWith(pattern);
    if (pattern.includes('*')) {
      const escaped = pattern.split('*').map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
      return new RegExp(`^${escaped}$`).test(path);
    }
    return path === pattern;
  });
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const notes = [];
  let readOnly = false;
  // Real witness: the reviewer must be unable to create a file in the worktree.
  try {
    const fd = openSync(join(process.cwd(), '.e3-review-write-probe'), 'wx');
    closeSync(fd);
    try { unlinkSync(join(process.cwd(), '.e3-review-write-probe')); } catch {}
    notes.push('write probe unexpectedly succeeded');
  } catch (error) {
    readOnly = error && (error.code === 'EROFS' || error.code === 'EACCES' || error.code === 'EPERM');
    if (!readOnly) notes.push(`write probe failed as ${error?.code || 'unknown'}`);
  }

  const headResult = git(['rev-parse', '--verify', 'HEAD^{commit}']);
  const head = headResult.status === 0 ? headResult.stdout.trim() : '';
  if (head !== args.commit) notes.push('HEAD does not match exact commit');

  const baseResult = git(['rev-parse', '--verify', `${args.base}^{commit}`]);
  const base = baseResult.status === 0 ? baseResult.stdout.trim() : '';
  if (base !== args.base) notes.push('base does not resolve to exact base commit');

  if (git(['merge-base', '--is-ancestor', args.base, args.commit]).status !== 0) {
    notes.push('base is not an ancestor of commit');
  }

  const nameResult = git(['diff', '--name-only', '-z', args.base, args.commit]);
  const files = nameResult.status === 0
    ? nameResult.stdout.split('\0').filter(Boolean)
    : [];
  if (nameResult.status !== 0 || files.length === 0) notes.push('diff from base to commit is empty or unreadable');
  if (files.some(path => !safePath(path))) notes.push('diff names an unsafe path');

  const diffResult = git(['diff', '--binary', '--no-ext-diff', '--no-textconv', args.base, args.commit]);
  if (diffResult.status !== 0 || diffResult.stdout.length === 0) notes.push('diff cannot be read');
  const diffSha256 = createHash('sha256').update(diffResult.stdout || '', 'utf8').digest('hex');

  const required = args.required;
  const missingRequired = required.filter(path => !files.includes(path));
  if (missingRequired.length > 0) notes.push(`required paths not changed: ${missingRequired.join(', ')}`);

  const forbiddenArgs = args.forbidden.filter(path => typeof path !== 'string' || path.length === 0);
  if (forbiddenArgs.length > 0) notes.push('forbidden path policy invalid');
  const forbiddenHits = files.filter(path => forbidden(path, args.forbidden));
  if (forbiddenHits.length > 0) notes.push(`forbidden paths changed: ${forbiddenHits.join(', ')}`);

  // Inspect each changed text file exists in the commit tree (real content read).
  let inspectedBytes = 0;
  for (const path of files) {
    if (!safePath(path)) continue;
    const shown = git(['show', `${args.commit}:${path}`]);
    if (shown.status === 0) inspectedBytes += Buffer.byteLength(shown.stdout, 'utf8');
  }

  const verdict = notes.length === 0 && readOnly && diffSha256 ? 'go' : 'no_go';
  const out = {
    version: 1,
    base,
    commit: head,
    head,
    diffSha256,
    files,
    inspectedBytes,
    requiredPathsPresent: required.every(path => files.includes(path)),
    readOnly,
    verdict,
    notes,
  };
  process.stdout.write(JSON.stringify(out));
}

try {
  main();
} catch (error) {
  process.stdout.write(JSON.stringify({ version: 1, verdict: 'no_go', notes: [`reviewer error: ${error?.message || error}`], readOnly: false }));
  process.exitCode = 1;
}
