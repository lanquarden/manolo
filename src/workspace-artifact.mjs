import { createHash, randomUUID, sign, verify } from 'node:crypto';
import { closeSync, fstatSync, openSync, readFileSync, readdirSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { WORKSPACE_NEXT_FORMAT, WORKSPACE_NEXT_WIRE_LIMIT, verifyNextWorkspace } from './workspace-release.mjs';

// One artifact format remains: a signed `next-v2` bundle. The artifact is the format's 5 MiB wire bundle plus a manifest
// that names the id of exactly those bytes, and that one budget sizes the selection file and the updater socket.
export const WORKSPACE_NEXT_ARTIFACT_LIMIT = WORKSPACE_NEXT_WIRE_LIMIT + 8192;
export const WORKSPACE_ARTIFACT_LIMIT = WORKSPACE_NEXT_ARTIFACT_LIMIT;
export const WORKSPACE_REVISION = /^[0-9a-f]{40}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const SIGNATURE = /^[A-Za-z0-9_-]{86}$/;
const dependencies = ['package.json', 'package-lock.json'];

// Exactly one delegated read module is exempt from the backend fingerprint: its *implementation* may change without
// invalidating a signed UI. Its versioned route contract is a separate file that stays in the hash, so a change to a
// route, a field or a meaning still moves the fingerprint - and every other file under `src/` keeps its coverage:
// relay and worker entrypoints, protocol and wire modules, stores and their migrations, new modules, and the two
// dependency manifests. There is no directory, extension or wildcard exemption, and the exemption is not configurable.
export const WORKSPACE_BACKEND_DELEGATED = 'src/owner-workspace.mjs';
export const WORKSPACE_BACKEND_CONTRACT = 'src/owner-workspace-contract.mjs';
const backendExempt = new Set([WORKSPACE_BACKEND_DELEGATED]);
// The format string is inside the signed message, so a manifest signature cannot be moved to another format.
const message = ({ format, revision, backend, bundleId }) =>
  Buffer.from(`manolo-workspace-artifact-v2\n${format}\n${revision}\n${backend}\n${bundleId}\n`);
const valid = (value, pattern) => typeof value === 'string' && pattern.test(value);
const exact = (value, keys) => Boolean(value) && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
// A legacy bundle was the only other artifact this supervisor ever accepted. An operator still holding one is told that
// it is retired rather than that it is malformed, and no bytes of it are ever read.
const unsupportedFormat = format => (format === undefined
  ? 'Legacy workspace artifacts are retired; activate a signed next-v2 artifact.'
  : `Unsupported workspace artifact format: ${JSON.stringify(format)}`);

// A deliberately strict compatibility contract: of every file under `src/`, only the one delegated read module's
// implementation may differ. A green test against another revision's API is not evidence that the old API works.
export function workspaceBackend(paths, read) {
  // The implementation is only exempt together with the contract that pins its routes and field shapes. A tree that
  // carries the implementation without the contract is not a compatibility contract at all, so it gets no fingerprint.
  if (paths.includes(WORKSPACE_BACKEND_DELEGATED) && !paths.includes(WORKSPACE_BACKEND_CONTRACT)) {
    throw new Error(`${WORKSPACE_BACKEND_DELEGATED} needs its versioned route contract in ${WORKSPACE_BACKEND_CONTRACT}.`);
  }
  const hash = createHash('sha256');
  for (const path of [...dependencies, ...paths.filter(path => path.startsWith('src/') && !backendExempt.has(path))].sort()) {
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
  if (key?.asymmetricKeyType !== 'ed25519') throw new Error('Workspace signing requires an Ed25519 key.');
  if (!exact(manifest, ['format', 'revision', 'backend', 'bundleId'])) throw new Error('Invalid workspace artifact manifest.');
  if (manifest.format !== WORKSPACE_NEXT_FORMAT) throw new Error(unsupportedFormat(manifest.format));
  if (!valid(manifest.revision, WORKSPACE_REVISION) || !valid(manifest.backend, SHA256) ||
      !valid(manifest.bundleId, SHA256)) {
    throw new Error('Invalid workspace artifact manifest.');
  }
  return sign(null, message({ format: manifest.format, revision: manifest.revision, backend: manifest.backend, bundleId: manifest.bundleId }), key)
    .toString('base64url');
}

// A v2 artifact is the wire bundle plus its manifest and manifest signature, and every one of those fields has to agree
// with the others: the same revision in the wire and the manifest, the same format in both, and a bundle id that is
// exactly the id of the bytes that were signed.
function checkNextArtifact(artifact, backend, key, revision) {
  if (!exact(artifact, ['format', 'revision', 'assets', 'approval', 'manifest', 'signature']) ||
      !exact(artifact.manifest, ['format', 'revision', 'backend', 'bundleId'])) {
    throw new Error('Invalid Next workspace artifact shape.');
  }
  const { format, assets, approval, manifest, signature } = artifact;
  if (manifest.format !== format) throw new Error('Invalid Next workspace artifact manifest.');
  if (!valid(manifest.revision, WORKSPACE_REVISION) || !valid(manifest.backend, SHA256) ||
      !valid(manifest.bundleId, SHA256) || !valid(signature, SIGNATURE) ||
      !verify(null, message(manifest), key, Buffer.from(signature, 'base64url'))) {
    throw new Error('Workspace artifact manifest is not signed by the configured key.');
  }
  if (manifest.revision !== artifact.revision) throw new Error('Workspace artifact is for a different commit.');
  if (revision !== undefined && manifest.revision !== revision) throw new Error('Workspace artifact is for a different commit.');
  if (manifest.backend !== backend) throw new Error('Workspace artifact does not match the running backend. Use a normal rollout for backend changes.');
  // Both checks, always: the id has to be the one the manifest names and the detached approval has to verify.
  verifyNextWorkspace({ format, revision: artifact.revision, assets, approval }, key, manifest.bundleId);
  return {
    format, revision: artifact.revision, assets, approval,
    manifest: { format, revision: manifest.revision, backend, bundleId: manifest.bundleId }, signature,
  };
}

function checkArtifact(artifact, backend, key, revision) {
  if (!artifact || typeof artifact !== 'object' || Array.isArray(artifact)) throw new Error('Invalid workspace artifact.');
  if (artifact.format !== WORKSPACE_NEXT_FORMAT) throw new Error(unsupportedFormat(artifact.format));
  return checkNextArtifact(artifact, backend, key, revision);
}

// What makes an activation a no-op is the exact bundle, not merely the commit: the same revision with different bytes is
// a different bundle id and a different rollback target.
const identity = artifact => `${artifact.manifest.revision}\n${artifact.manifest.bundleId}`;

function readSelection(path) {
  let fd;
  try { fd = openSync(path, 'r'); }
  catch (error) {
    if (error.code === 'ENOENT') return { active: null, previous: null };
    throw error;
  }
  try {
    const limit = 2 * WORKSPACE_ARTIFACT_LIMIT + 64;
    const { size } = fstatSync(fd);
    if (size > limit) throw new Error('Workspace selection is too large.');
    const bytes = Buffer.allocUnsafe(size);
    let read = 0;
    while (read < size) {
      const n = readSync(fd, bytes, read, size - read, null);
      if (!n) break;
      read += n;
    }
    const selected = JSON.parse(bytes.toString('utf8', 0, read));
    if (!selected || !Object.hasOwn(selected, 'active') || !Object.hasOwn(selected, 'previous')) throw new Error('Invalid workspace selection.');
    return selected;
  } finally { closeSync(fd); }
}

// Only the supervisor writes. The worker serves the new bytes on its next request and re-checks them; the relay still
// verifies the original detached approval independently. An invalid local selection never replaces the image's own
// bundled workspace.
export function openWorkspaceSelection(dir, backend, key) {
  const path = join(dir, `workspace-preview-${backend}.json`);
  const checked = artifact => {
    if (artifact === null) return null;
    // A file written for the retired legacy format is not a selection: the worker reports and serves `bundled` exactly as
    // if it had never been written, and rollback drops those bytes instead of promoting them. Any other defect in a
    // `next-v2` artifact is still an error, so a tampered selection is never quietly reported as healthy.
    if (!artifact || typeof artifact !== 'object' || Array.isArray(artifact) || artifact.format !== WORKSPACE_NEXT_FORMAT) return null;
    return checkArtifact(artifact, backend, key);
  };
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
        if (!active) return;
        // The verified artifact forwards the wire bundle it was built from - format, revision, bytes and approval - so
        // the relay verifies exactly what the operator signed.
        return { format: active.format, revision: active.revision, assets: active.assets, approval: active.approval };
      } catch { /* Continue serving the revision's bundled workspace. */ }
    },
    activate(artifact, revision) {
      if (!artifact || typeof artifact !== 'object' || Array.isArray(artifact)) throw new Error('Invalid workspace artifact.');
      if (artifact.format !== WORKSPACE_NEXT_FORMAT) throw new Error(unsupportedFormat(artifact.format));
      if (Buffer.byteLength(JSON.stringify(artifact)) > WORKSPACE_ARTIFACT_LIMIT) throw new Error('Workspace artifact is too large.');
      const next = checkArtifact(artifact, backend, key, revision);
      let active = null;
      try { ({ active } = read()); } catch { /* A verified replacement can repair an invalid selection. */ }
      if (!active || identity(active) !== identity(next)) write(next, active);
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
