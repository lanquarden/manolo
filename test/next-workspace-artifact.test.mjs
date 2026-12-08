import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  openWorkspaceSelection, signWorkspaceManifest, WORKSPACE_ARTIFACT_LIMIT, WORKSPACE_NEXT_ARTIFACT_LIMIT,
  WORKSPACE_REVISION,
} from '../src/workspace-artifact.mjs';
import {
  approveNextWorkspace, approvedNextWorkspace, WORKSPACE_NEXT_LIMITS,
  nextWorkspaceBundle, nextWorkspaceType, verifyNextWorkspace,
  WORKSPACE_NEXT_FORMAT, WORKSPACE_NEXT_WIRE_LIMIT,
} from '../src/workspace-release.mjs';

// These tests pin the one signed workspace format there is. The v1 shell bundle - six fixed names, a formatless manifest and
// a `manolo-workspace-v1` approval - was removed with the legacy renderer, so the negative cases below are the whole v1
// story: nothing formatless is an artifact, a selection or a page.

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

async function openSelection(t, publicKey, backend = BACKEND) {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-workspace-selection-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, selection: openWorkspaceSelection(dir, backend, publicKey) };
}

test('a formatless artifact is not an artifact: the v1 shape has no way in', () => {
  const { privateKey } = keypair();
  // The v1 manifest signed the formatless preimage, and its approval lived in the `manolo-workspace-v1` domain. Both are
  // gone: a manifest without a format is no longer signable, so no v1 artifact can be produced at all.
  const manifest = { revision: REVISION, backend: BACKEND, bundleId: 'e'.repeat(64) };
  assert.throws(() => signWorkspaceManifest(manifest, privateKey), /Invalid workspace artifact manifest/);
  assert.throws(() => signWorkspaceManifest({ format: 'legacy-v1', ...manifest }, privateKey), /Unsupported workspace artifact format/);
  // And a Next manifest signs exactly the v2 message, which is a different preimage from anything v1 ever signed.
  const signed = signWorkspaceManifest({ format: WORKSPACE_NEXT_FORMAT, ...manifest }, privateKey);
  assert.equal(signed.length, 86);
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

test('a v1-shaped selection is refused rather than read as a page', () => {
  const { privateKey, publicKey } = keypair();
  const bundle = nextWorkspaceBundle(REVISION, nextFiles());
  const wire = nextWire(bundle, privateKey);
  // A format string the contract does not define is refused, not treated as the old format.
  assert.throws(() => verifyNextWorkspace({ ...wire, format: 'legacy-v1' }, publicKey), /Unsupported Next workspace bundle format/);
  // A body with no format at all is not a Next wire either: the shape check runs first, so a v1 `{assets, approval}` pair
  // can never be handed to a Next verifier and accepted for lack of a field.
  assert.throws(() => verifyNextWorkspace({ assets: bundle.assets, approval: wire.approval }, publicKey),
    /Invalid Next workspace bundle shape/);
  // The approval domain is the bundle id, so an approval minted for anything else does not verify here.
  assert.equal(approvedNextWorkspace(bundle.id, approveNextWorkspace(bundle.id, privateKey), publicKey), true);
  assert.throws(() => verifyNextWorkspace({ ...wire, approval: approveNextWorkspace('f'.repeat(64), privateKey) }, publicKey),
    /is not approved/);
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
    // An image that can carry script stays out of the artifact even though the relay has a MIME entry for it.
    '_next/static/media/icon.svg',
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
  // The page's own icon travels inside the artifact, so the raster formats are typed and SVG is not.
  assert.equal(nextWorkspaceType('_next/static/media/icon.png'), 'image/png');
  assert.equal(nextWorkspaceType('_next/static/media/icon.woff2'), undefined);
  assert.equal(nextWorkspaceType('_next/static/media/icon.svg'), undefined);
  assert.equal(nextWorkspaceType('_next/static/media/font.woff2'), undefined);
  assert.equal(nextWorkspaceType('style.css'), undefined);
});

test('the file count, per-file, total and wire budgets are finite and enforced before decoding', () => {
  assert.deepEqual(WORKSPACE_NEXT_LIMITS, { files: 128, fileBytes: 1024 * 1024, totalBytes: 3 * 1024 * 1024 });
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

test('the Next format accepts a bundle far larger than the retired shell could carry', () => {
  const { privateKey, publicKey } = keypair();
  const large = Buffer.alloc(600 * 1024, 0x61);
  const bundle = nextWorkspaceBundle(REVISION, nextFiles({ '_next/static/chunks/main.js': large }));
  assert.equal(verifyNextWorkspace(nextWire(bundle, privateKey), publicKey).files['_next/static/chunks/main.js'].length, large.length);
  assert.ok(Buffer.byteLength(JSON.stringify(bundle.assets)) < WORKSPACE_NEXT_WIRE_LIMIT);
  // The control channel is sized by that wire, and the artifact cap sits above it: one cap, one format.
  assert.equal(WORKSPACE_ARTIFACT_LIMIT, WORKSPACE_NEXT_ARTIFACT_LIMIT);
  assert.ok(WORKSPACE_ARTIFACT_LIMIT > WORKSPACE_NEXT_WIRE_LIMIT);
  assert.ok(WORKSPACE_REVISION.test(REVISION));
});

test('a formatless artifact cannot be activated at all', async t => {
  const { privateKey, publicKey } = keypair();
  const { selection } = await openSelection(t, publicKey);
  const bundle = nextWorkspaceBundle(REVISION, nextFiles());
  // The old two-field envelope the v1 control channel forwarded. Without a format there is nothing to check it against, so
  // the selection refuses it instead of guessing it is the retired format.
  assert.throws(() => selection.activate({ assets: bundle.assets, approval: approveNextWorkspace(bundle.id, privateKey) }, REVISION),
    /Legacy workspace artifacts are retired/);
  assert.deepEqual(selection.status(), { active: 'bundled', previous: 'bundled' });
  assert.equal(selection.serve(), undefined);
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

test('activate and rollback keep one revision distinct, and the selection survives a restart', async t => {
  const { privateKey, publicKey } = keypair();
  const { dir, selection } = await openSelection(t, publicKey);
  const first = nextArtifact(REVISION, nextFiles({ '_next/static/css/app.css': Buffer.from('body{color:red}') }), BACKEND, privateKey);
  const second = nextArtifact(OTHER_REVISION, nextFiles(), BACKEND, privateKey);
  assert.notEqual(first.manifest.bundleId, second.manifest.bundleId);

  assert.deepEqual(selection.activate(first, REVISION).active, {
    format: WORKSPACE_NEXT_FORMAT, revision: REVISION, backend: BACKEND, bundleId: first.manifest.bundleId,
  });
  const switched = selection.activate(second, OTHER_REVISION);
  assert.deepEqual(switched.previous, { format: WORKSPACE_NEXT_FORMAT, revision: REVISION, backend: BACKEND, bundleId: first.manifest.bundleId });
  assert.equal(selection.serve().assets['_next/static/css/app.css'], second.assets['_next/static/css/app.css']);
  // Re-activating the identical artifact is a no-op: the rollback target does not change.
  assert.deepEqual(selection.activate(second, OTHER_REVISION).previous, switched.previous);

  const back = selection.rollback();
  assert.deepEqual(back.active, { format: WORKSPACE_NEXT_FORMAT, revision: REVISION, backend: BACKEND, bundleId: first.manifest.bundleId });
  assert.equal(back.previous.revision, OTHER_REVISION);
  assert.deepEqual(selection.serve().assets, first.assets);

  const forward = selection.rollback();
  assert.equal(forward.active.revision, OTHER_REVISION);
  assert.equal(selection.serve().format, WORKSPACE_NEXT_FORMAT);

  // The selection file is the only state, and it survives a restart of the reader.
  const reopened = openWorkspaceSelection(dir, BACKEND, publicKey);
  assert.equal(reopened.status().active.revision, OTHER_REVISION);
  assert.deepEqual(reopened.serve().assets, second.assets);

  // A formatless entry in the persisted file is not a selection either: the reader drops it rather than serving it.
  const path = join(dir, `workspace-preview-${BACKEND}.json`);
  const stored = JSON.parse(await readFile(path, 'utf8'));
  await writeFile(path, JSON.stringify({ active: { ...stored.active, format: undefined }, previous: stored.previous }));
  assert.equal(openWorkspaceSelection(dir, BACKEND, publicKey).serve(), undefined);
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

  // A v1 preimage cannot be signed at all any more, so there is no cross-domain signature an artifact could carry: the
  // manifest must name the one format the control channel has, and every other name is refused at signing time.
  assert.throws(() => signWorkspaceManifest(
    { revision: REVISION, backend: BACKEND, bundleId: artifact.manifest.bundleId }, privateKey), /Invalid workspace artifact manifest/);
  assert.throws(() => signWorkspaceManifest({ format: 'legacy-v1', revision: REVISION, backend: BACKEND,
    bundleId: artifact.manifest.bundleId }, privateKey), /Unsupported workspace artifact format/);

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
  // A v1-shaped envelope - assets and an approval, no format - is not this artifact, whatever it carries.
  assert.throws(() => selection.activate({ manifest: { revision: REVISION, backend: BACKEND, bundleId: artifact.manifest.bundleId },
    assets: artifact.assets }, REVISION), /Legacy workspace artifacts are retired/);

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
