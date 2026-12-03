import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  openWorkspaceSelection, signWorkspaceManifest, workspaceBackend, workspaceBackendOnDisk,
  WORKSPACE_BACKEND_CONTRACT, WORKSPACE_BACKEND_DELEGATED,
} from '../src/workspace-artifact.mjs';
import {
  approveNextWorkspace, approveWorkspace, nextWorkspaceBundle, workspaceBundle, WORKSPACE_FILES,
  WORKSPACE_NEXT_FORMAT,
} from '../src/workspace-release.mjs';

// One narrow compatibility slice: the backend fingerprint still covers the relay/worker wire, the runtime and the
// dependency manifests exactly as it always did, plus the versioned route contract of the one delegated read module.
// Only the *implementation* of that module is outside the hash. So an implementation-only change keeps a signed UI
// artifact compatible, while a changed contract, a new route module, a new store migration, an entrypoint or a
// dependency still moves the fingerprint and still forces the UI to match the worker.

const app = resolve(import.meta.dirname, '..');
const REVISION = 'a'.repeat(40);
const SHA256 = /^[0-9a-f]{64}$/;

// A tree with the same classes of file the real one has: both dependency manifests, the relay and worker entrypoints,
// the wire protocol, a store with its migration, the delegated read module and its contract, and one UI asset. Only the
// delegated module's bytes are allowed to move the artifact's compatibility.
const tree = (overrides = {}) => ({
  'package.json': Buffer.from('{"name":"manolo","dependencies":{}}'),
  'package-lock.json': Buffer.from('{"lockfileVersion":3,"packages":{}}'),
  'src/relay.mjs': Buffer.from("import './worker.mjs';"),
  'src/worker.mjs': Buffer.from("import './protocol.mjs';"),
  'src/protocol.mjs': Buffer.from('export const PROTOCOL_VERSION = 1;'),
  'src/task-store.mjs': Buffer.from('CREATE TABLE IF NOT EXISTS task_ledger (id TEXT PRIMARY KEY);'),
  'src/web/app.js': Buffer.from('self.app = 1;'),
  [WORKSPACE_BACKEND_CONTRACT]: Buffer.from('export const OWNER_WORKSPACE_VERSION = 1;'),
  [WORKSPACE_BACKEND_DELEGATED]: Buffer.from('export const readOwnerWorkspace = () => ({ turns: 0 });'),
  ...overrides,
});

const without = (files, ...names) =>
  Object.fromEntries(Object.entries(files).filter(([name]) => !names.includes(name)));
const backend = files => workspaceBackend(Object.keys(files), path => files[path]);

// The pre-change algorithm, verbatim: the two dependency manifests plus every file under `src/` except the six UI
// assets. Kept here so "the hash is unchanged" is measured against the code that produced the old fingerprints, not
// against the current implementation restating itself.
const assetPaths = new Set(Object.keys(WORKSPACE_FILES).map(name => `src/web/${name}`));
function legacyBackend(files, exempt = new Set()) {
  const hash = createHash('sha256');
  const paths = ['package.json', 'package-lock.json', ...Object.keys(files)
    .filter(path => path.startsWith('src/') && !assetPaths.has(path) && !exempt.has(path))].sort();
  for (const path of paths) {
    hash.update(JSON.stringify([path, createHash('sha256').update(files[path]).digest('hex')]) + '\n');
  }
  return hash.digest('hex');
}

// The real checkout, read the same way `workspaceBackendOnDisk` reads it.
function diskTree(root) {
  const files = {};
  for (const entry of readdirSync(join(root, 'src'), { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    const path = join(entry.parentPath, entry.name);
    files[path.slice(root.length + 1)] = readFileSync(path);
  }
  for (const name of ['package.json', 'package-lock.json']) files[name] = readFileSync(join(root, name));
  return files;
}

function selection(t, runningBackend, publicKey) {
  const dir = mkdtempSync(join(tmpdir(), 'manolo-owner-workspace-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return openWorkspaceSelection(dir, runningBackend, publicKey);
}

// The legacy v1 artifact exactly as the artifact tool prints it: manifest, assets, detached approval and signature.
function legacyArtifact(backendHash, privateKey) {
  const { id, assets } = workspaceBundle();
  const manifest = { revision: REVISION, backend: backendHash, bundleId: id };
  return { manifest, assets, approval: approveWorkspace(id, privateKey), signature: signWorkspaceManifest(manifest, privateKey) };
}

// The next-v2 artifact: the wire bundle plus its manifest and manifest signature.
function nextArtifact(backendHash, privateKey, files = { 'index.html': Buffer.from('<!doctype html><p>workspace</p>') }) {
  const bundle = nextWorkspaceBundle(REVISION, files);
  const manifest = { format: WORKSPACE_NEXT_FORMAT, revision: REVISION, backend: backendHash, bundleId: bundle.id };
  return {
    format: bundle.format, revision: REVISION, assets: bundle.assets, manifest,
    approval: approveNextWorkspace(bundle.id, privateKey), signature: signWorkspaceManifest(manifest, privateKey),
  };
}

test('the fingerprint is byte for byte the pre-change one, minus only the delegated implementation', () => {
  const files = tree();
  // With the module present, the new hash is exactly the old algorithm over the same tree with that one path dropped.
  assert.equal(backend(files), legacyBackend(files, new Set([WORKSPACE_BACKEND_DELEGATED])));
  // And on a tree from before the module existed, it is the untouched old hash: no rewrite, no extra salt.
  const before = without(files, WORKSPACE_BACKEND_DELEGATED, WORKSPACE_BACKEND_CONTRACT);
  assert.equal(backend(before), legacyBackend(before));
  // The same equality holds for the real checkout, so no already-signed manifest changes meaning for it either.
  assert.equal(workspaceBackendOnDisk(app), legacyBackend(diskTree(app), new Set([WORKSPACE_BACKEND_DELEGATED])));
  assert.match(workspaceBackendOnDisk(app), SHA256);
});

test('an implementation-only change in the one delegated module keeps the fingerprint', () => {
  const pinned = backend(tree());
  const implementations = [
    'export const readOwnerWorkspace = async () => ({ turns: 3, since: 7 });',
    'export function readOwnerWorkspace() { return {}; }',
    'export const readOwnerWorkspace = () => ({});\n// a comment is still the same contract',
    '',
  ];
  for (const source of implementations) {
    assert.equal(backend(tree({ [WORKSPACE_BACKEND_DELEGATED]: Buffer.from(source) })), pinned, source);
  }
  // UI bytes were never part of the backend fingerprint, before or after this slice: the signed bundle covers those.
  assert.equal(backend(tree({ 'src/web/app.js': Buffer.from('self.app = 2;') })), pinned);
});

test('a contract, route, migration, entrypoint, wire or dependency change still moves the fingerprint', () => {
  const pinned = backend(tree());
  const moved = new Map(Object.entries({
    'a contract version bump': tree({
      [WORKSPACE_BACKEND_CONTRACT]: Buffer.from('export const OWNER_WORKSPACE_VERSION = 2;'),
    }),
    'a new field in the contract': tree({
      [WORKSPACE_BACKEND_CONTRACT]: Buffer.from('export const OWNER_WORKSPACE_VERSION = 1;\n' +
        "export const OWNER_WORKSPACE_TASK_FIELDS = ['id', 'title', 'status'];"),
    }),
    'a renamed delegated module': tree({ 'src/owner-workspace-impl.mjs': Buffer.from('export const read = () => 1;') }),
    'a new route module beside it': tree({ 'src/owner-workspace-routes.mjs': Buffer.from('export const routes = [];') }),
    'a new store and its migration': tree({
      'src/owner-workspace-store.mjs': Buffer.from('CREATE TABLE IF NOT EXISTS owner_reads (id TEXT PRIMARY KEY);'),
    }),
    'the relay entrypoint': tree({ 'src/relay.mjs': Buffer.from("import './worker.mjs';\nimport './owner-workspace.mjs';") }),
    'the worker entrypoint': tree({ 'src/worker.mjs': Buffer.from("import './protocol.mjs';\n// a changed worker") }),
    'the wire protocol': tree({ 'src/protocol.mjs': Buffer.from('export const PROTOCOL_VERSION = 2;') }),
    'package.json': tree({ 'package.json': Buffer.from('{"name":"manolo","dependencies":{"x":"1.0.0"}}') }),
    'package-lock.json': tree({ 'package-lock.json': Buffer.from('{"lockfileVersion":3,"packages":{"x":{}}}') }),
    // The exemption is one exact path, not a file name or a directory: a lookalike is still hashed.
    'a lookalike name': tree({ 'src/owner-workspace.mjs.bak': Buffer.from('export const read = () => 1;') }),
    'the same name in a subdirectory': tree({ 'src/delegated/owner-workspace.mjs': Buffer.from('export const read = () => 1;') }),
    'a non-UI file under src/web': tree({ 'src/web/owner-workspace.mjs': Buffer.from('export const read = () => 1;') }),
    'a differently cased name': tree({ 'src/Owner-Workspace.mjs': Buffer.from('export const read = () => 1;') }),
  }));
  for (const [name, files] of moved) {
    assert.notEqual(backend(files), pinned, `${name} must move the fingerprint`);
  }
});

test('the delegated module without its contract gets no fingerprint at all', () => {
  // Fail closed: the exemption is only meaningful next to the contract that pins the routes and field shapes.
  assert.throws(() => backend(without(tree(), WORKSPACE_BACKEND_CONTRACT)), /needs its versioned route contract/);
  // The contract alone is just another hashed file, so a tree from before the module existed still fingerprints.
  assert.match(backend(without(tree(), WORKSPACE_BACKEND_DELEGATED)), SHA256);
});

test('the signed v1 and v2 preimages are unchanged', () => {
  const { privateKey } = generateKeyPairSync('ed25519');
  const manifest = { revision: REVISION, backend: 'e'.repeat(64), bundleId: 'f'.repeat(64) };
  const v1 = signWorkspaceManifest(manifest, privateKey);
  assert.equal(v1, sign(null, Buffer.from(
    `manolo-workspace-artifact-v1\n${manifest.revision}\n${manifest.backend}\n${manifest.bundleId}\n`
  ), privateKey).toString('base64url'));
  const v2 = signWorkspaceManifest({ format: WORKSPACE_NEXT_FORMAT, ...manifest }, privateKey);
  assert.equal(v2, sign(null, Buffer.from(
    `manolo-workspace-artifact-v2\n${WORKSPACE_NEXT_FORMAT}\n${manifest.revision}\n${manifest.backend}\n${manifest.bundleId}\n`
  ), privateKey).toString('base64url'));
  assert.notEqual(v1, v2);
});

test('a signed artifact for the old equivalent implementation activates on the new one, in both formats', t => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const oldBackend = backend(tree());
  const implementationOnly = tier => backend(tree({ [WORKSPACE_BACKEND_DELEGATED]: Buffer.from(`export const read = () => ${tier};`) }));
  const movedContract = backend(tree({
    [WORKSPACE_BACKEND_CONTRACT]: Buffer.from('export const OWNER_WORKSPACE_VERSION = 2;'),
  }));
  assert.equal(implementationOnly(1), oldBackend);
  assert.equal(implementationOnly(2), oldBackend);
  assert.notEqual(movedContract, oldBackend);

  const legacy = legacyArtifact(oldBackend, privateKey);
  const next = nextArtifact(oldBackend, privateKey);
  assert.deepEqual(Object.keys(legacy).sort(), ['approval', 'assets', 'manifest', 'signature']);
  assert.deepEqual(Object.keys(next).sort(), ['approval', 'assets', 'format', 'manifest', 'revision', 'signature']);

  // The worker after the implementation-only change reports the same fingerprint, so both formats activate unchanged.
  const after = selection(t, implementationOnly(2), publicKey);
  assert.deepEqual(after.status(), { active: 'bundled', previous: 'bundled' });
  assert.deepEqual(after.activate(legacy, REVISION).active, { revision: REVISION, backend: oldBackend, bundleId: legacy.manifest.bundleId });
  assert.deepEqual(Object.keys(after.serve()).sort(), ['approval', 'assets']);
  const switched = after.activate(next, REVISION);
  assert.deepEqual(switched.active, { format: WORKSPACE_NEXT_FORMAT, revision: REVISION, backend: oldBackend, bundleId: next.manifest.bundleId });
  assert.deepEqual(Object.keys(after.serve()).sort(), ['approval', 'assets', 'format', 'revision']);

  // A worker that runs a changed contract no longer accepts the same signed bytes, in either format.
  const moved = selection(t, movedContract, publicKey);
  assert.throws(() => moved.activate(legacy, REVISION), /does not match the running backend/);
  assert.throws(() => moved.activate(next, REVISION), /does not match the running backend/);
  // And a UI built for the new contract is refused by the older worker: the match is exact in both directions.
  assert.throws(() => selection(t, oldBackend, publicKey).activate(legacyArtifact(movedContract, privateKey), REVISION),
    /does not match the running backend/);
  assert.throws(() => selection(t, oldBackend, publicKey).activate(nextArtifact(movedContract, privateKey), REVISION),
    /does not match the running backend/);
});
