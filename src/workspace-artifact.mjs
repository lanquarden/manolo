import { createHash, randomUUID, sign, verify } from 'node:crypto';
import { closeSync, openSync, readFileSync, readdirSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { WORKSPACE_FILES, WORKSPACE_WIRE_LIMIT, verifyWorkspace } from './workspace-release.mjs';

export const WORKSPACE_ARTIFACT_LIMIT = WORKSPACE_WIRE_LIMIT + 2048;
export const WORKSPACE_REVISION = /^[0-9a-f]{40}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const SIGNATURE = /^[A-Za-z0-9_-]{86}$/;
const dependencies = ['package.json', 'package-lock.json'];
const assetPaths = new Set(Object.keys(WORKSPACE_FILES).map(name => `src/web/${name}`));
const message = ({ revision, backend, bundleId }) => Buffer.from(`manolo-workspace-artifact-v1\n${revision}\n${backend}\n${bundleId}\n`);

// A deliberately strict compatibility contract: only the six existing UI files may differ.
// A green test against another revision's API is not evidence that the old API works.
export function workspaceBackend(paths, read) {
  const hash = createHash('sha256');
  for (const path of [...dependencies, ...paths.filter(path => path.startsWith('src/') && !assetPaths.has(path))].sort()) {
    hash.update(JSON.stringify([path, createHash('sha256').update(read(path)).digest('hex')]) + '\n');
  }
  return hash.digest('hex');
}

export function workspaceBackendOnDisk(root, dependencyRoot = root) {
  const paths = readdirSync(join(root, 'src'), { recursive: true, withFileTypes: true })
    .filter(entry => !entry.isDirectory()).map(entry => join(entry.parentPath, entry.name).slice(root.length + 1));
  return workspaceBackend(paths, path => readFileSync(join(path.startsWith('src/') ? root : dependencyRoot, path)));
}

export function signWorkspaceManifest(manifest, key) {
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('Workspace signing requires an Ed25519 key.');
  return sign(null, message(manifest), key).toString('base64url');
}

function checkArtifact(artifact, backend, key, revision) {
  const { manifest, assets, approval, signature } = artifact ?? {};
  const valid = (value, pattern) => typeof value === 'string' && pattern.test(value);
  if (!valid(manifest?.revision, WORKSPACE_REVISION) || !valid(manifest.backend, SHA256) ||
      !valid(manifest.bundleId, SHA256) || !valid(signature, SIGNATURE) ||
      !verify(null, message(manifest), key, Buffer.from(signature, 'base64url'))) {
    throw new Error('Workspace artifact manifest is not signed by the configured key.');
  }
  if (revision !== undefined && manifest.revision !== revision) throw new Error('Workspace artifact is for a different commit.');
  if (manifest.backend !== backend) throw new Error('Workspace artifact does not match the running backend. Use a normal rollout for backend changes.');
  const { id } = verifyWorkspace({ assets, approval }, undefined, key);
  if (id !== manifest.bundleId) throw new Error('Workspace artifact bytes do not match its manifest.');
  const { bundleId } = manifest;
  return { manifest: { revision: manifest.revision, backend, bundleId }, assets, approval, signature };
}

function readSelection(path) {
  let fd;
  try { fd = openSync(path, 'r'); }
  catch (error) {
    if (error.code === 'ENOENT') return { active: null, previous: null };
    throw error;
  }
  try {
    const limit = 2 * WORKSPACE_ARTIFACT_LIMIT + 64;
    const bytes = Buffer.allocUnsafe(limit + 1);
    let size = 0;
    while (size <= limit) {
      const n = readSync(fd, bytes, size, bytes.length - size, null);
      if (!n) break;
      size += n;
    }
    if (size > limit) throw new Error('Workspace selection is too large.');
    const selected = JSON.parse(bytes.toString('utf8', 0, size));
    if (!selected || !Object.hasOwn(selected, 'active') || !Object.hasOwn(selected, 'previous')) throw new Error('Invalid workspace selection.');
    return selected;
  } finally { closeSync(fd); }
}

// Only the supervisor writes. The worker serves the new bytes on its next request and re-checks them; the relay still
// verifies the original detached approval independently. An invalid local selection never replaces the bundled UI.
export function openWorkspaceSelection(dir, backend, key) {
  const path = join(dir, `workspace-preview-${backend}.json`);
  const checked = artifact => artifact === null ? null : checkArtifact(artifact, backend, key);
  function read() {
    const { active, previous } = readSelection(path);
    return { active: checked(active), previous: checked(previous) };
  }
  function write(active, previous) {
    const temp = `${path}-${randomUUID()}`;
    try {
      writeFileSync(temp, JSON.stringify({ active, previous }), { flag: 'wx', mode: 0o600, flush: true });
      renameSync(temp, path);
    } finally { rmSync(temp, { force: true }); }
  }
  function status() {
    const { active, previous } = read();
    return { active: active?.manifest ?? 'bundled', previous: previous?.manifest ?? 'bundled' };
  }
  return {
    status,
    serve() {
      try {
        const active = checked(readSelection(path).active);
        if (active) return { assets: active.assets, approval: active.approval };
      } catch { /* Continue serving the revision's bundled workspace. */ }
    },
    activate(artifact, revision) {
      if (Buffer.byteLength(JSON.stringify(artifact ?? null)) > WORKSPACE_ARTIFACT_LIMIT) throw new Error('Workspace artifact is too large.');
      const next = checkArtifact(artifact, backend, key, revision);
      let active = null;
      try { ({ active } = read()); } catch { /* A verified replacement can repair an invalid selection. */ }
      if (active?.manifest.revision !== revision) write(next, active);
      return status();
    },
    rollback() {
      let selected;
      try { selected = read(); } catch { selected = { active: null, previous: null }; }
      write(selected.previous, selected.active);
      return status();
    },
  };
}
