import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  openWorkspaceSelection, signWorkspaceManifest, WORKSPACE_ARTIFACT_LIMIT, WORKSPACE_LEGACY_ARTIFACT_LIMIT,
  WORKSPACE_NEXT_ARTIFACT_LIMIT, WORKSPACE_REVISION,
} from '../src/workspace-artifact.mjs';
import {
  approveNextWorkspace, approvedNextWorkspace, approveWorkspace, approvedWorkspace, WORKSPACE_NEXT_LIMITS,
  nextWorkspaceBundle, nextWorkspaceType, verifyNextWorkspace, verifyWorkspace, workspaceBundle,
  WORKSPACE_NEXT_FORMAT, WORKSPACE_NEXT_WIRE_LIMIT, WORKSPACE_WIRE_LIMIT,
} from '../src/workspace-release.mjs';

// These tests pin the signed Next workspace format as a strict superset of the legacy one: the same key, the same
// detached-approval idea and the same selection file, with a format string that separates the two everywhere it
// matters - the wire shape, the bundle id preimage, the approval domain and the artifact manifest signature.

const REVISION = 'a'.repeat(40);
const OTHER_REVISION = 'b'.repeat(40);
const BACKEND = 'c'.repeat(64);
const OTHER_BACKEND = 'd'.repeat(64);
const keypair = () => generateKeyPairSync('ed25519');

const nextFiles = (overrides = {}) => ({
  'index.html': Buffer.from('<!doctype html><link rel="stylesheet" href="/_next/static/css/app.css">' +
    '<script src="/_next/static/chunks/main.js"></script>'),
  '_next/static/chunks/main.js': Buffer.from('self.__next_f=self.__next_f||[];'),
  '_next/static/css/app.css': Buffer.from('body{color:#eee}'),
  ...overrides,
});

const legacyFiles = (overrides = {}) => ({
  'index.html': Buffer.from('<script src="/app.js"></script>'),
  'style.css': Buffer.from('body{}'),
  'theme.js': Buffer.from('theme'),
  'app.js': Buffer.from('app'),
  'markdown.mjs': Buffer.from('markdown'),
  'pending-turn.mjs': Buffer.from('pending'),
  ...overrides,
});

// The wire body is exactly what the worker forwards and the relay verifies: no manifest, no signature, no id.
const nextWire = (bundle, privateKey) => ({
  format: bundle.format, revision: bundle.revision, assets: bundle.assets,
  approval: approveNextWorkspace(bundle.id, privateKey),
});

const nextArtifact = (revision, files, backend, privateKey) => {
  const bundle = nextWorkspaceBundle(revision, files);
  const manifest = { format: bundle.format, revision, backend, bundleId: bundle.id };
  return {
    format: bundle.format, revision, assets: bundle.assets,
    approval: approveNextWorkspace(bundle.id, privateKey),
    manifest, signature: signWorkspaceManifest(manifest, privateKey),
  };
};

const legacyArtifact = (revision, backend, privateKey, files = legacyFiles()) => {
  const { id, assets } = workspaceBundle(name => files[name]);
  const manifest = { revision, backend, bundleId: id };
  return { manifest, assets, approval: approveWorkspace(id, privateKey), signature: signWorkspaceManifest(manifest, privateKey) };
};

async function openSelection(t, publicKey, backend = BACKEND) {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-workspace-selection-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, selection: openWorkspaceSelection(dir, backend, publicKey) };
}

test('the legacy bundle, approval and verification are unchanged byte for byte', () => {
  const { privateKey, publicKey } = keypair();
  const baked = workspaceBundle();
  assert.equal(Object.keys(baked.assets).length, 6);
  const { id, files } = verifyWorkspace(baked, baked.id);
  assert.equal(id, baked.id);
  assert.deepEqual(Object.keys(files).sort(), Object.keys(baked.assets).sort());

  const approval = approveWorkspace(baked.id, privateKey);
  assert.equal(approval.length, 86);
  assert.equal(approvedWorkspace(baked.id, approval, publicKey), true);
  assert.equal(approvedWorkspace(REVISION, approval, publicKey), false);
  // A v1 manifest still signs the formatless preimage, and a v2 manifest with the same triple signs different bytes.
  const manifest = { revision: REVISION, backend: BACKEND, bundleId: 'e'.repeat(64) };
  const v1 = signWorkspaceManifest(manifest, privateKey);
  const v2 = signWorkspaceManifest({ format: WORKSPACE_NEXT_FORMAT, ...manifest }, privateKey);
  assert.notEqual(v1, v2);
  assert.equal(v1.length, 86);
  assert.equal(v2.length, 86);
  assert.throws(() => signWorkspaceManifest({ format: 'next-v1', ...manifest }, privateKey), /Unsupported workspace artifact format/);
});

test('a Next bundle round-trips through its id and its detached approval', () => {
  const { privateKey, publicKey } = keypair();
  const files = nextFiles();
  const bundle = nextWorkspaceBundle(REVISION, files);
  assert.equal(bundle.format, WORKSPACE_NEXT_FORMAT);
  assert.equal(bundle.revision, REVISION);
  assert.match(bundle.id, /^[0-9a-f]{64}$/);
  // Canonical: sorted paths and padded standard base64, exactly what the id is computed over.
  assert.deepEqual(Object.keys(bundle.assets), Object.keys(bundle.assets).slice().sort());
  for (const [name, body] of Object.entries(files)) assert.equal(bundle.assets[name], body.toString('base64'));

  const wire = nextWire(bundle, privateKey);
  assert.deepEqual(Object.keys(wire).sort(), ['approval', 'assets', 'format', 'revision']);
  const verified = verifyNextWorkspace(wire, publicKey);
  assert.equal(verified.id, bundle.id);
  assert.equal(verified.revision, REVISION);
  for (const [name, body] of Object.entries(files)) assert.deepEqual(verified.files[name], body);
  // The same call with the id supplied checks both, and succeeds only when both agree.
  assert.equal(verifyNextWorkspace(wire, publicKey, bundle.id).id, bundle.id);
  assert.throws(() => verifyNextWorkspace(wire, publicKey, 'f'.repeat(64)), /does not match the expected id/);
});

test('the local preview may verify integrity only when it names the id explicitly', () => {
  const { privateKey, publicKey } = keypair();
  const bundle = nextWorkspaceBundle(REVISION, nextFiles());
  const wire = nextWire(bundle, privateKey);
  assert.equal(verifyNextWorkspace(wire, undefined, bundle.id).id, bundle.id);
  // The preview artifact carries no approval at all: the bare three-field wire is accepted only without a key, and a
  // key always demands the approval to be present as well as valid.
  const unsigned = { format: wire.format, revision: wire.revision, assets: wire.assets };
  assert.equal(verifyNextWorkspace(unsigned, undefined, bundle.id).id, bundle.id);
  assert.throws(() => verifyNextWorkspace(unsigned, publicKey, bundle.id), /Invalid Next workspace bundle shape/);
  assert.throws(() => verifyNextWorkspace({ ...unsigned, extra: true }, undefined, bundle.id), /Invalid Next workspace bundle shape/);
  assert.throws(() => verifyNextWorkspace(wire, undefined), /needs a public key or an expected bundle id/);
  assert.throws(() => verifyNextWorkspace(wire, undefined, 'not-an-id'), /Invalid expected Next workspace bundle id/);
  // A wire with an id field is ambiguous - the id belongs in the argument, not in the signed body.
  assert.throws(() => verifyNextWorkspace({ ...wire, id: bundle.id }, undefined, bundle.id), /Invalid Next workspace bundle shape/);
  // Tampered bytes are caught by the explicit id even with no key.
  const tampered = { ...wire, assets: { ...wire.assets, '_next/static/chunks/main.js': Buffer.from('evil()').toString('base64') } };
  assert.throws(() => verifyNextWorkspace(tampered, undefined, bundle.id), /does not match the expected id/);
  // With a key present the approval is checked as well, so a valid id and a foreign approval still fail.
  const { publicKey: otherPublic } = keypair();
  assert.throws(() => verifyNextWorkspace(wire, otherPublic, bundle.id), /is not approved/);
});

test('the id binds the bytes, the revision and the format, so none can be swapped for another', () => {
  const { privateKey, publicKey } = keypair();
  const bundle = nextWorkspaceBundle(REVISION, nextFiles());
  const other = nextWorkspaceBundle(OTHER_REVISION, nextFiles());
  const changed = nextWorkspaceBundle(REVISION, nextFiles({ '_next/static/css/app.css': Buffer.from('body{color:red}') }));
  assert.notEqual(bundle.id, other.id);
  assert.notEqual(bundle.id, changed.id);
  assert.equal(bundle.id, nextWorkspaceBundle(REVISION, nextFiles()).id, 'the id must be deterministic');

  // Same bytes and approval, different revision: the approval was computed for another id.
  const wire = nextWire(bundle, privateKey);
  assert.throws(() => verifyNextWorkspace({ ...wire, revision: OTHER_REVISION }, publicKey), /is not approved/);
  // An unknown or missing format is refused rather than treated as legacy.
  assert.throws(() => verifyNextWorkspace({ ...wire, format: 'legacy-v1' }, publicKey), /Unsupported Next workspace bundle format/);
  assert.throws(() => verifyNextWorkspace({ format: wire.format, revision: wire.revision, assets: wire.assets }, publicKey), /Invalid Next workspace bundle shape/);
  assert.throws(() => verifyNextWorkspace({ ...wire, extra: true }, publicKey), /Invalid Next workspace bundle shape/);
  assert.throws(() => verifyNextWorkspace({ ...wire, revision: REVISION.toUpperCase() }, publicKey), /not for a full commit SHA/);
});

test('a legacy approval is not a Next approval and the reverse also fails', () => {
  const { privateKey, publicKey } = keypair();
  const bundle = nextWorkspaceBundle(REVISION, nextFiles());
  const wire = nextWire(bundle, privateKey);
  // The legacy signature domain is `manolo-workspace-v1`; reusing its bytes on the Next wire must not verify.
  assert.equal(approvedNextWorkspace(bundle.id, approveWorkspace(bundle.id, privateKey), publicKey), false);
  assert.throws(() => verifyNextWorkspace({ ...wire, approval: approveWorkspace(bundle.id, privateKey) }, publicKey), /is not approved/);
  // And a Next approval is not a legacy approval for the same legacy bundle id.
  const legacy = workspaceBundle();
  const nextApproval = approveNextWorkspace(legacy.id, privateKey);
  assert.throws(() => verifyWorkspace({ assets: legacy.assets, approval: nextApproval }, undefined, publicKey), /not approved/);
});

test('asset paths and types are the export allowlist, not whatever a bundle names', () => {
  const bad = [
    '/index.html',
    '../index.html',
    'index.html ',
    'Index.html',
    'nested/index.html',
    '_next/static/../main.js',
    '_next/static/chunks/../../index.html',
    '_next/static//main.js',
    '_next/static/',
    '_next/static/chunks/main.js?x=1',
    '_next/static/chunks/main.js#hash',
    '_next/static/chunks/main%2ejs',
    '_next/static/chunks/ma in.js',
    '_next/static/chunks/ma\u00efn.js',
    '_next/static/chunks/main\\js.js',
    '_next/static/chunks/main.js\0',
    '_next/static/chunks/.js',
    '_next/static/media/font.woff2',
    '_next/static/chunks/main.js.map',
    '_next/static/chunks/main.ts',
    '_next/static/chunks/main',
  ];
  for (const name of bad) {
    assert.throws(() => nextWorkspaceBundle(REVISION, nextFiles({ [name]: Buffer.from('x') })),
      /asset path is not allowed/, `expected ${JSON.stringify(name)} to be refused`);
  }
  assert.throws(() => nextWorkspaceBundle(REVISION, { '_next/static/chunks/main.js': Buffer.from('x') }), /has no index.html/);
  assert.throws(() => nextWorkspaceBundle(REVISION, nextFiles({ '_next/static/chunks/main.js': 'not a buffer' })), /is not a Buffer/);
  assert.throws(() => nextWorkspaceBundle('short', nextFiles()), /needs a full commit SHA/);
  assert.throws(() => nextWorkspaceBundle(REVISION, []), /needs a mapping of file name to Buffer/);
  assert.equal(nextWorkspaceType('index.html'), 'text/html; charset=utf-8');
  assert.equal(nextWorkspaceType('_next/static/chunks/main.js'), 'text/javascript; charset=utf-8');
  assert.equal(nextWorkspaceType('_next/static/css/app.css'), 'text/css; charset=utf-8');
  assert.equal(nextWorkspaceType('_next/static/media/font.woff2'), undefined);
  assert.equal(nextWorkspaceType('style.css'), undefined);
});

test('the file count, per-file, total and wire budgets are finite and enforced before decoding', () => {
  assert.deepEqual(WORKSPACE_NEXT_LIMITS, { files: 128, fileBytes: 1024 * 1024, totalBytes: 3 * 1024 * 1024 });
  assert.ok(WORKSPACE_NEXT_WIRE_LIMIT > WORKSPACE_WIRE_LIMIT);
  const many = Object.fromEntries(Array.from({ length: 127 }, (_, index) => [`_next/static/chunks/${index}.js`, Buffer.from('x')]));
  assert.equal(Object.keys(nextWorkspaceBundle(REVISION, { 'index.html': Buffer.from('x'), ...many }).assets).length, 128);
  assert.throws(() => nextWorkspaceBundle(REVISION, nextFiles({
    ...many,
    '_next/static/chunks/extra.js': Buffer.from('x'),
  })), /more than 128 files/);
  assert.throws(() => nextWorkspaceBundle(REVISION, nextFiles({
    '_next/static/chunks/big.js': Buffer.alloc(WORKSPACE_NEXT_LIMITS.fileBytes + 1),
  })), /larger than 1048576 bytes/);
  assert.throws(() => nextWorkspaceBundle(REVISION, nextFiles({
    ...Object.fromEntries(Array.from({ length: 4 }, (_, index) => [`_next/static/chunks/${index}.js`, Buffer.alloc(1024 * 1024)])),
  })), /larger than 3145728 bytes/);

  // A wire is validated by string length first: an oversized base64 field never reaches the decoder.
  const { privateKey, publicKey } = keypair();
  const bundle = nextWorkspaceBundle(REVISION, nextFiles());
  const wire = nextWire(bundle, privateKey);
  // 2 MiB of base64 is 1.5 MiB decoded, so the encoded length alone already exceeds the per-file budget.
  const oversized = { ...wire, assets: { ...wire.assets, '_next/static/chunks/main.js': 'A'.repeat(2 * 1024 * 1024) } };
  assert.throws(() => verifyNextWorkspace(oversized, publicKey), /larger than 1048576 bytes/);
  const wide = {
    ...wire,
    assets: {
      'index.html': wire.assets['index.html'],
      ...Object.fromEntries(Array.from({ length: 4 }, (_, index) => [`_next/static/chunks/${index}.js`, Buffer.alloc(1024 * 1024).toString('base64')])),
    },
  };
  assert.throws(() => verifyNextWorkspace(wide, publicKey), /larger than 3145728 bytes/);
  // Non-canonical encodings are refused even when they decode to the same bytes.
  assert.throws(() => verifyNextWorkspace({ ...wire, assets: { ...wire.assets, '_next/static/css/app.css': 'body{color:#eee}' } }, publicKey),
    /Invalid Next workspace asset encoding/);
  assert.throws(() => verifyNextWorkspace({ ...wire, assets: { ...wire.assets, '_next/static/css/app.css': 'Ym9keXt9' } }, publicKey),
    /does not match the expected id|is not approved/);
});

test('the legacy 512 KiB limit still holds while the Next format accepts a larger bundle', () => {
  const { privateKey, publicKey } = keypair();
  const large = Buffer.alloc(600 * 1024, 0x61);
  assert.throws(() => workspaceBundle(name => name === 'index.html' ? large : legacyFiles()[name]), /too large/);
  const bundle = nextWorkspaceBundle(REVISION, nextFiles({ '_next/static/chunks/main.js': large }));
  assert.equal(verifyNextWorkspace(nextWire(bundle, privateKey), publicKey).files['_next/static/chunks/main.js'].length, large.length);
  assert.ok(Buffer.byteLength(JSON.stringify(bundle.assets)) > WORKSPACE_WIRE_LIMIT);
  assert.ok(Buffer.byteLength(JSON.stringify(bundle.assets)) < WORKSPACE_NEXT_WIRE_LIMIT);
  // The artifact caps follow the formats: the legacy cap is unchanged and the control channel is sized by the larger.
  assert.equal(WORKSPACE_LEGACY_ARTIFACT_LIMIT, WORKSPACE_WIRE_LIMIT + 2048);
  assert.equal(WORKSPACE_ARTIFACT_LIMIT, WORKSPACE_NEXT_ARTIFACT_LIMIT);
  assert.ok(WORKSPACE_ARTIFACT_LIMIT > WORKSPACE_NEXT_WIRE_LIMIT);
  assert.ok(WORKSPACE_REVISION.test(REVISION));
});

test('a formatless artifact still activates and serves exactly its old two-field body', async t => {
  const { privateKey, publicKey } = keypair();
  const { selection } = await openSelection(t, publicKey);
  const artifact = legacyArtifact(REVISION, BACKEND, privateKey);
  assert.deepEqual(selection.status(), { active: 'bundled', previous: 'bundled' });
  assert.equal(selection.serve(), undefined);
  const status = selection.activate(artifact, REVISION);
  assert.deepEqual(status.active, { revision: REVISION, backend: BACKEND, bundleId: artifact.manifest.bundleId });
  const served = selection.serve();
  assert.deepEqual(Object.keys(served).sort(), ['approval', 'assets']);
  assert.equal(served.format, undefined);
  assert.equal(served.revision, undefined);
  assert.deepEqual(served.assets, artifact.assets);
  assert.equal(served.approval, artifact.approval);
});

test('a Next artifact activates and serve forwards format, revision, bytes and approval', async t => {
  const { privateKey, publicKey } = keypair();
  const { selection } = await openSelection(t, publicKey);
  const files = nextFiles();
  const artifact = nextArtifact(REVISION, files, BACKEND, privateKey);
  const status = selection.activate(artifact, REVISION);
  assert.deepEqual(status.active, { format: WORKSPACE_NEXT_FORMAT, revision: REVISION, backend: BACKEND, bundleId: artifact.manifest.bundleId });
  const served = selection.serve();
  assert.deepEqual(Object.keys(served).sort(), ['approval', 'assets', 'format', 'revision']);
  assert.equal(served.format, WORKSPACE_NEXT_FORMAT);
  assert.equal(served.revision, REVISION);
  assert.deepEqual(served.assets, artifact.assets);
  assert.equal(served.approval, artifact.approval);
  // What serve forwards is exactly what the relay verifies, and it yields the same id the manifest names.
  const { id, files: decoded } = verifyNextWorkspace(served, publicKey);
  assert.equal(id, artifact.manifest.bundleId);
  for (const [name, body] of Object.entries(files)) assert.deepEqual(decoded[name], body);
});

test('activate and rollback keep a formatless and a Next artifact for one revision distinct', async t => {
  const { privateKey, publicKey } = keypair();
  const { dir, selection } = await openSelection(t, publicKey);
  const legacy = legacyArtifact(REVISION, BACKEND, privateKey);
  const next = nextArtifact(REVISION, nextFiles(), BACKEND, privateKey);
  assert.notEqual(legacy.manifest.bundleId, next.manifest.bundleId, 'the same revision must have distinct bundle ids');

  assert.equal(selection.activate(legacy, REVISION).active.bundleId, legacy.manifest.bundleId);
  // Same revision, different format: the Next artifact replaces the formatless one and becomes rollback's target.
  const switched = selection.activate(next, REVISION);
  assert.equal(switched.active.format, WORKSPACE_NEXT_FORMAT);
  assert.equal(switched.active.bundleId, next.manifest.bundleId);
  assert.deepEqual(switched.previous, { revision: REVISION, backend: BACKEND, bundleId: legacy.manifest.bundleId });
  assert.equal(selection.serve().format, WORKSPACE_NEXT_FORMAT);
  // Re-activating the identical artifact is a no-op: the rollback target does not change.
  assert.deepEqual(selection.activate(next, REVISION).previous, switched.previous);

  const back = selection.rollback();
  assert.deepEqual(back.active, { revision: REVISION, backend: BACKEND, bundleId: legacy.manifest.bundleId });
  assert.equal(back.previous.format, WORKSPACE_NEXT_FORMAT);
  const served = selection.serve();
  assert.deepEqual(Object.keys(served).sort(), ['approval', 'assets']);
  assert.deepEqual(served.assets, legacy.assets);

  const forward = selection.rollback();
  assert.equal(forward.active.format, WORKSPACE_NEXT_FORMAT);
  assert.deepEqual(forward.active.bundleId, next.manifest.bundleId);
  assert.equal(selection.serve().format, WORKSPACE_NEXT_FORMAT);

  // The selection file is the only state, and it survives a restart of the reader.
  const reopened = openWorkspaceSelection(dir, BACKEND, publicKey);
  assert.equal(reopened.status().active.format, WORKSPACE_NEXT_FORMAT);
  assert.deepEqual(reopened.serve().assets, next.assets);
});

test('a v2 artifact must be signed, for this commit, for this backend and for these exact bytes', async t => {
  const { privateKey, publicKey } = keypair();
  const { publicKey: otherPublic } = keypair();
  const { dir, selection } = await openSelection(t, publicKey);
  const files = nextFiles();
  const artifact = nextArtifact(REVISION, files, BACKEND, privateKey);

  // Another commit, another backend, another key.
  assert.throws(() => selection.activate(nextArtifact(OTHER_REVISION, files, BACKEND, privateKey), REVISION), /different commit/);
  assert.throws(() => selection.activate(nextArtifact(REVISION, files, OTHER_BACKEND, privateKey), REVISION),
    /does not match the running backend/);
  const { publicKey: stranger } = keypair();
  const foreign = nextArtifact(REVISION, files, BACKEND, keypair().privateKey);
  assert.throws(() => openWorkspaceSelection(dir, BACKEND, stranger).activate(foreign, REVISION),
    /not signed by the configured key/);
  assert.throws(() => openWorkspaceSelection(dir, BACKEND, otherPublic).activate(artifact, REVISION),
    /not signed by the configured key/);

  // A v2 manifest signed over the formatless preimage is not a v2 manifest signature.
  const crossSigned = { ...artifact, signature: signWorkspaceManifest({ revision: REVISION, backend: BACKEND, bundleId: artifact.manifest.bundleId }, privateKey) };
  assert.throws(() => selection.activate(crossSigned, REVISION), /not signed by the configured key/);

  // Altered bytes keep the signature but break the id, so the manifest no longer describes the artifact.
  const tampered = { ...artifact, assets: { ...artifact.assets, '_next/static/chunks/main.js': Buffer.from('evil()').toString('base64') } };
  assert.throws(() => selection.activate(tampered, REVISION), /does not match the expected id/);
  // A re-signed manifest over the tampered id still fails, because the approval covers the original bytes.
  const resigned = {
    ...tampered,
    manifest: { ...artifact.manifest, bundleId: nextWorkspaceBundle(REVISION, {
      ...files, '_next/static/chunks/main.js': Buffer.from('evil()'),
    }).id },
  };
  resigned.signature = signWorkspaceManifest(resigned.manifest, privateKey);
  assert.throws(() => selection.activate(resigned, REVISION), /is not approved/);
  // A stale approval over another id is refused.
  assert.throws(() => selection.activate({ ...artifact, approval: approveNextWorkspace('f'.repeat(64), privateKey) }, REVISION),
    /is not approved/);

  // Ambiguous shapes: a format the contract does not define, a manifest whose format disagrees, missing and extra keys.
  assert.throws(() => selection.activate({ ...artifact, format: 'next-v1' }, REVISION), /Unsupported workspace artifact format/);
  assert.throws(() => selection.activate({ ...artifact, manifest: { ...artifact.manifest, format: 'next-v1' } }, REVISION),
    /Invalid Next workspace artifact manifest/);
  assert.throws(() => selection.activate({ ...artifact, extra: 1 }, REVISION), /Invalid Next workspace artifact shape/);
  const { signature, ...unsigned } = artifact;
  assert.throws(() => selection.activate(unsigned, REVISION), /Invalid Next workspace artifact shape/);
  assert.throws(() => selection.activate({ ...artifact, revision: OTHER_REVISION }, REVISION), /different commit/);
  // A formatless artifact may not smuggle a format into its manifest: that preimage would be ambiguous.
  const smuggled = legacyArtifact(REVISION, BACKEND, privateKey);
  assert.throws(() => selection.activate({ ...smuggled, manifest: { ...smuggled.manifest, format: WORKSPACE_NEXT_FORMAT } }, REVISION),
    /Invalid workspace artifact shape/);
  // The legacy artifact itself is still refused without its signature, with its original message.
  assert.throws(() => selection.activate({ manifest: smuggled.manifest, assets: smuggled.assets }, REVISION),
    /not signed by the configured key/);

  // None of the refusals changed the active selection.
  assert.deepEqual(selection.status(), { active: 'bundled', previous: 'bundled' });
});

test('a corrupted selection file falls back to the bundled workspace instead of serving it', async t => {
  const { privateKey, publicKey } = keypair();
  const { dir, selection } = await openSelection(t, publicKey);
  const artifact = nextArtifact(REVISION, nextFiles(), BACKEND, privateKey);
  selection.activate(artifact, REVISION);
  const path = join(dir, `workspace-preview-${BACKEND}.json`);
  const stored = JSON.parse(await readFile(path, 'utf8'));
  stored.active.assets['_next/static/chunks/main.js'] = Buffer.from('swapped()').toString('base64');
  await writeFile(path, JSON.stringify(stored));
  assert.equal(selection.serve(), undefined);
  await writeFile(path, JSON.stringify({ active: { ...stored.active, format: 'next-v1' }, previous: stored.previous }));
  assert.equal(selection.serve(), undefined);
});
