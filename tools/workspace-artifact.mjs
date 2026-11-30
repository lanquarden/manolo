#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createPrivateKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { WORKSPACE_ARTIFACT_LIMIT, WORKSPACE_REVISION, signWorkspaceManifest, workspaceBackend } from '../src/workspace-artifact.mjs';
import { approveWorkspace, workspaceBundle } from '../src/workspace-release.mjs';

const [command, revision, keyFile, ...rest] = process.argv.slice(2);
try {
  if (command !== 'build' || !WORKSPACE_REVISION.test(revision ?? '') || rest.length) {
    throw new Error('Usage: node tools/workspace-artifact.mjs build <full-commit-sha> [private-key-file]');
  }
  const git = (...args) => execFileSync('git', args, { maxBuffer: 8 * 1024 * 1024 });
  const read = path => git('show', `${revision}:${path}`);
  const paths = git('ls-tree', '-r', '-z', '--name-only', revision, '--', 'src').toString('utf8').split('\0');
  const { id, assets } = workspaceBundle(name => read(`src/web/${name}`));
  const manifest = { revision, backend: workspaceBackend(paths, read), bundleId: id };
  const artifact = { manifest, assets };
  if (keyFile !== undefined) {
    const key = createPrivateKey(readFileSync(keyFile));
    artifact.approval = approveWorkspace(id, key);
    artifact.signature = signWorkspaceManifest(manifest, key);
  }
  const output = `${JSON.stringify(artifact)}\n`;
  if (Buffer.byteLength(output) > WORKSPACE_ARTIFACT_LIMIT) throw new Error('Workspace artifact is too large.');
  process.stdout.write(output);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
