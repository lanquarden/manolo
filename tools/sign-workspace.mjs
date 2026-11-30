#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createPrivateKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { approveWorkspace, workspaceBundle } from '../src/workspace-release.mjs';

const [revision, keyPath, ...rest] = process.argv.slice(2);
try {
  if (!/^[0-9a-f]{40}$/.test(revision ?? '') || !keyPath || rest.length) {
    throw new Error('Usage: node tools/sign-workspace.mjs <reviewed-commit> <ed25519-private-key.pem>');
  }
  const { id } = workspaceBundle(name => execFileSync('git', ['show', `${revision}:src/web/${name}`]));
  console.log(approveWorkspace(id, createPrivateKey(readFileSync(keyPath))));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
