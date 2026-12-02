// Image build only: build a packaged export and reuse the signed-artifact packer's asset validation, without git or a key.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { WORKSPACE_REVISION } from '../src/workspace-artifact.mjs';
import { nextWorkspaceBundle } from '../src/workspace-release.mjs';
import { readNextExport } from './workspace-artifact.mjs';

const [, , command, directory, output, ref = '', ...extra] = process.argv;
if (extra.length || !directory || !output || !['build', 'pack'].includes(command) ||
    ((command === 'pack' || ref !== '') && !WORKSPACE_REVISION.test(ref))) {
  throw new Error('Usage: node tools/build-bundled-next.mjs build <web-dir> <bundle-json> [commit-sha]\n' +
    '   or: node tools/build-bundled-next.mjs pack <export-dir> <bundle-json> <revision>');
}

function* buildInputs(root, dir = root) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    // The builder stage has only source from .dockerignore and a fresh lockfile install.
    if (dir === root && entry.name === 'node_modules') continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* buildInputs(root, path);
    else if (entry.isFile()) yield path;
    else throw new Error(`Not a regular web build input: ${path}`);
  }
}

function build(root, commit) {
  // Even at the same commit, an image build and a signed build must not share immutable asset URLs. Domain-separate
  // the image revision and fingerprint the copied inputs so a plain docker build has a stable, source-specific namespace.
  const hash = createHash('sha256');
  hash.update(JSON.stringify(['manolo-bundled-next-v1', commit, process.version, process.platform, process.arch]) + '\n');
  for (const path of [...buildInputs(root)].sort()) {
    hash.update(JSON.stringify([relative(root, path), createHash('sha256').update(readFileSync(path)).digest('hex')]) + '\n');
  }
  const revision = hash.digest('hex').slice(0, 40);
  execFileSync('npm', ['run', 'build'], {
    cwd: root,
    env: { ...process.env, NEXT_WORKSPACE_REVISION: revision },
    stdio: 'inherit',
  });
  return revision;
}

const root = resolve(directory);
const revision = command === 'build' ? build(root, ref) : ref;
const exportDir = command === 'build' ? join(root, 'out') : root;
const bundle = nextWorkspaceBundle(revision, Object.fromEntries(readNextExport(exportDir, revision)));
writeFileSync(output, JSON.stringify(bundle));
