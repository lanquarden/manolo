import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  BLUEPRINT_WIRE_LIMIT, MAX_REVISIONS, blueprintDigest, openBlueprintStore, readBundleDirectory,
  validateBlueprintFiles,
} from '../src/blueprint-store.mjs';
import { openBlueprintSource } from '../src/blueprint-source.mjs';
import { blueprintSnapshot, loadWorkBlueprints } from '../src/work-blueprints.mjs';

const manifest = (blueprints, { profiles = {}, repositories = {} } = {}) =>
  JSON.stringify({ version: 1, profiles, repositories, blueprints }, null, 2);

const general = (extra = {}) => ({
  description: 'Generic Task',
  role: 'task',
  files: ['IDENTITY.md'],
  tools: ['read', 'report_progress', 'post_inbox', 'finish'],
  ...extra,
});

// One bundle as the owner's editor sends it: the manifest's text plus every file it names.
const bundle = (blueprints, options = {}) => ({
  'manifest.json': manifest(blueprints, options),
  'IDENTITY.md': 'You are a Task agent.\n',
});

async function workspace(t) {
  const root = await mkdtemp(join(tmpdir(), 'manolo-blueprint-store-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

// A GitOps bundle directory, as an operator's ConfigMap mount would present it.
async function gitopsBundle(t, blueprints, options = {}) {
  const dir = await workspace(t);
  for (const [path, text] of Object.entries(bundle(blueprints, options))) await writeFile(join(dir, path), text);
  return dir;
}

// A profile resolver that serves exactly the models a test names, standing in for the proxy catalog.
const catalogOf = (...served) => profiles => new Map([...profiles]
  .filter(([, profile]) => served.includes(profile.model))
  .map(([id, profile]) => [id, {
    id, description: profile.description, model: { provider: 'model-proxy', modelId: profile.model },
    ...(profile.thinkingLevel && { thinkingLevel: profile.thinkingLevel }),
  }]));

test('a revision is content-addressed, published atomically, and restored only to the previous one', async t => {
  const root = await workspace(t);
  const store = openBlueprintStore(root);
  const one = store.save({ revision: null, files: bundle({ general: general() }), via: 'import' });
  assert.match(one.revision, /^[0-9a-f]{64}$/);
  assert.equal(one.revision, blueprintDigest(bundle({ general: general() })));
  assert.deepEqual([one.previous, one.origin, one.via, one.changed], [null, 'published', 'import', false]);
  assert.equal(store.activeRevision(), one.revision);
  // The revision directory is a bundle directory: the loader reads it unchanged.
  assert.equal(loadWorkBlueprints(undefined, { dir: join(root, 'blueprints', 'revisions', one.revision) }).blueprints.get('general').role, 'task');
  assert.equal(await readFile(join(root, 'blueprints', 'revisions', one.revision, 'IDENTITY.md'), 'utf8'), 'You are a Task agent.\n');

  // The same bytes are the same revision: publishing them again changes nothing.
  assert.deepEqual(store.save({ revision: one.revision, files: bundle({ general: general() }) }), one);

  const two = store.save({ revision: one.revision, files: bundle({ general: general({ description: 'Edited' }) }) });
  assert.equal(two.previous, one.revision);
  // A stale editor cannot overwrite the newer save.
  assert.throws(() => store.save({ revision: one.revision, files: bundle({ general: general({ description: 'Third' }) }) }),
    { statusCode: 409 });

  const restored = store.rollback({ revision: two.revision, target: one.revision });
  assert.deepEqual([restored.revision, restored.previous], [one.revision, two.revision]);
  assert.equal(store.revisions().length, 2);
  assert.deepEqual(store.revisions().map(entry => entry.active).sort(), [false, true]);
  // Only the previous revision can be restored, exactly as the global context store allows.
  assert.throws(() => store.rollback({ revision: one.revision, target: one.revision }), { statusCode: 409 });
});

test('the store refuses every bundle the loader or the volume bounds refuse, before anything is published', async t => {
  const root = await workspace(t);
  const store = openBlueprintStore(root);
  const refused = (files, statusCode = 400) => assert.throws(() => store.save({ revision: null, files }), { statusCode }, JSON.stringify(files).slice(0, 120));

  // Unknown fields, unknown profiles, unknown files, duplicate ids: the closed manifest schema, unchanged.
  refused({ 'IDENTITY.md': 'x\n' });
  refused({ 'manifest.json': 'not json' });
  refused({ 'manifest.json': manifest({ general: general({ surprise: true }) }) });
  refused({ 'manifest.json': manifest({ general: general({ profile: 'nowhere' }) }) });
  refused({ 'manifest.json': manifest({ general: general({ files: ['MISSING.md'] }) }), 'IDENTITY.md': 'x\n' });
  // Path traversal, a path that is both a file and a directory, and a control byte in the text.
  refused({ 'manifest.json': manifest({ general: general({ files: ['../escape.md'] }) }), '../escape.md': 'x\n' });
  refused({ 'manifest.json': manifest({ general: general() }), 'IDENTITY.md': 'x\n', 'IDENTITY.md/child': 'x\n' });
  refused({ 'manifest.json': manifest({ general: general() }), 'IDENTITY.md': 'x\u0000\n' });
  refused({ 'manifest.json': manifest({ general: general() }), 'IDENTITY.md': 'x\u202e\n' });
  // The store's own bounds: one oversize file, and a legal bundle that is too large in total.
  refused({ 'manifest.json': manifest({ general: general() }), 'IDENTITY.md': 'x'.repeat(70 * 1024) }, 413);
  assert.throws(() => validateBlueprintFiles({ 'manifest.json': manifest({ general: general() }), 'IDENTITY.md': 'x\n'.repeat(200_000) }), { statusCode: 413 });
  assert.throws(() => validateBlueprintFiles(Object.fromEntries([['manifest.json', '{}'], ...Array.from({ length: 300 }, (_, i) => [`f${i}.md`, 'x'])])), { statusCode: 400 });
  // A refused publish left nothing behind.
  assert.equal(store.activeRevision(), null);
  assert.deepEqual(store.revisions(), []);
});

test('a bundle directory is read the way the loader reads it: no traversal, no escaping symlink, no non-regular file', async t => {
  const root = await workspace(t);
  await writeFile(join(root, 'manifest.json'), manifest({ general: general() }));
  await writeFile(join(root, 'IDENTITY.md'), 'You are a Task agent.\n');
  assert.deepEqual(Object.keys(readBundleDirectory(root)), ['IDENTITY.md', 'manifest.json']);

  // A ConfigMap mount is a tree of symlinks inside the directory, and stays readable.
  await symlink(join(root, 'IDENTITY.md'), join(root, 'LINK.md'));
  await writeFile(join(root, 'manifest.json'), manifest({ general: general({ files: ['LINK.md'] }) }));
  assert.equal(readBundleDirectory(root)['LINK.md'], 'You are a Task agent.\n');

  // A symlink that escapes the bundle, a directory where a file is named, and a reference that is missing.
  const outside = await workspace(t);
  await writeFile(join(outside, 'secret.md'), 'secret\n');
  await rm(join(root, 'LINK.md'));
  await symlink(join(outside, 'secret.md'), join(root, 'LINK.md'));
  assert.throws(() => readBundleDirectory(root), { statusCode: 400 });
  await rm(join(root, 'LINK.md'));
  await mkdir(join(root, 'LINK.md'));
  assert.throws(() => readBundleDirectory(root), { statusCode: 400 });
  await writeFile(join(root, 'manifest.json'), manifest({ general: general({ files: ['NOWHERE.md'] }) }));
  assert.throws(() => readBundleDirectory(root), { statusCode: 400 });
});

test('a revision changed outside the owner UI is recorded as provenance and warned about, never blocked', async t => {
  const root = await workspace(t);
  const source = openBlueprintSource({ dataDir: root, gitopsDir: undefined, legacy: undefined });
  const one = source.publish({ revision: null, files: bundle({ general: general() }) });
  assert.deepEqual([one.origin, one.changed, source.projection().warnings], ['published', false, []]);

  const published = join(root, 'blueprints', 'revisions', one.revision, 'IDENTITY.md');
  await writeFile(published, 'Changed by a shell.\n');
  const after = source.current();
  assert.equal(after.changed, true);
  assert.equal(after.origin, 'changed-on-disk');
  assert.match(after.warnings[0].message, /changed on disk outside the owner UI/);
  // Not blocked: the bytes on disk are what this agent resolves.
  assert.match(after.bundles.blueprints.get('general').instructions, /Changed by a shell/);
  // Recorded, so a later read (and a restart) still says where the revision came from.
  assert.equal(JSON.parse(await readFile(join(root, 'blueprints', 'meta', `${one.revision}.json`), 'utf8')).origin, 'changed-on-disk');
  assert.equal(source.projection().origin, 'changed-on-disk');
  assert.equal(source.projection().warnings[0].code, 'changed-on-disk');
});

test('a full store refuses a new revision instead of evicting one a Task may still pin', async t => {
  const root = await workspace(t);
  const store = openBlueprintStore(root);
  let revision = null;
  for (let index = 0; index < MAX_REVISIONS; index += 1) {
    revision = store.save({ revision, files: bundle({ general: general({ description: `Task ${index}` }) }) }).revision;
  }
  assert.equal(store.revisions().length, MAX_REVISIONS);
  assert.throws(() => store.save({ revision, files: bundle({ general: general({ description: 'One too many' }) }) }),
    { statusCode: 507 });
  // Every retained revision still reads, so every durable pin still resolves.
  for (const entry of store.revisions()) assert.match(store.read(entry.revision).digest, /^[0-9a-f]{64}$/);
  assert.equal(store.activeRevision(), revision);
});

test('an agent sees only its own bundle, and nothing is copied before an owner imports', async t => {
  const gitops = await gitopsBundle(t, { general: general() }, {
    repositories: { sample: { remote: '/srv/git/sample.git', base: 'main' } },
  });
  const one = await workspace(t);
  const two = await workspace(t);
  const resolver = { resolveProfiles: catalogOf('fixture', 'model-proxy-default') };
  const first = openBlueprintSource({ dataDir: one, gitopsDir: gitops, legacy: undefined, ...resolver });
  const second = openBlueprintSource({ dataDir: two, gitopsDir: gitops, legacy: undefined, ...resolver });

  // Nothing is copied at boot: the GitOps bundle is what both agents use, exactly as before this store existed.
  assert.equal(existsSync(join(one, 'blueprints')), false);
  assert.deepEqual([first.activeRevision(), second.activeRevision()], [null, null]);
  assert.equal(first.projection().source, 'gitops');
  assert.equal(first.current().blueprints.get('general').description, 'Generic Task');

  const imported = first.importGitOps({ revision: null });
  assert.equal(first.activeRevision(), imported.revision);
  assert.equal(second.activeRevision(), null, "another agent's store is never visible");
  assert.deepEqual(second.revisions(), []);
  assert.equal(existsSync(join(two, 'blueprints')), false);
  // Import is once: a second import is refused, and a worker with no GitOps bundle has nothing to import.
  assert.throws(() => first.importGitOps({ revision: null }), { statusCode: 409 });
  const noGitops = await workspace(t);
  assert.throws(() => openBlueprintSource({ dataDir: noGitops, gitopsDir: undefined, legacy: undefined }).importGitOps({}), { statusCode: 409 });
});

test('an imported bundle resolves identically to the GitOps bundle at that moment', async t => {
  const blueprints = {
    general: general({ profile: 'deep', repository: 'sample' }),
    other: { description: 'Conversation', role: 'conversation', files: ['IDENTITY.md'], tools: [] },
  };
  const gitops = await gitopsBundle(t, blueprints, {
    profiles: { deep: { description: 'Deep', model: 'fixture-deep', thinkingLevel: 'high' }, dropped: { description: 'Gone', model: 'not-served' } },
    repositories: { sample: { remote: '/srv/git/sample.git', base: 'main', handoff: '/srv/git/sample.git' } },
  });
  const dataDir = await workspace(t);
  const source = openBlueprintSource({ dataDir, gitopsDir: gitops, legacy: undefined, resolveProfiles: catalogOf('fixture-deep') });
  const fromGitops = source.current();
  source.importGitOps({ revision: null });
  const fromLocal = source.current();

  assert.deepEqual([fromGitops.source, fromLocal.source], ['gitops', 'local']);
  // The same pinned snapshots: same revisions, same text, same tools, same profile, same repository.
  for (const id of ['general']) {
    assert.deepEqual(blueprintSnapshot(fromLocal.blueprints.get(id)), blueprintSnapshot(fromGitops.blueprints.get(id)), id);
  }
  assert.deepEqual(
    [...fromLocal.bundles.blueprints].map(([id, blueprint]) => [id, blueprint.revision]).sort(),
    [...fromGitops.bundles.blueprints].map(([id, blueprint]) => [id, blueprint.revision]).sort(),
  );
  assert.equal(fromLocal.conversation.revision, fromGitops.conversation.revision);
  assert.deepEqual([...fromLocal.profiles.keys()], [...fromGitops.profiles.keys()]);
  assert.equal(fromLocal.revision, blueprintDigest(fromLocal.files));
});

test('a local bundle is the only source: a Blueprint it omits is unavailable, with a reason', async t => {
  const gitops = await gitopsBundle(t, { general: general(), repo: general({ description: 'Repo Task' }) });
  const dataDir = await workspace(t);
  const source = openBlueprintSource({ dataDir, gitopsDir: gitops, legacy: undefined });
  source.importGitOps({ revision: null });
  assert.equal(source.current().blueprints.size, 2);

  // Republish without `repo`. The GitOps bundle still defines it, and that must not bring it back.
  const local = source.current().files;
  const manifestText = JSON.parse(local['manifest.json']);
  delete manifestText.blueprints.repo;
  source.publish({ revision: source.activeRevision(), files: { ...local, 'manifest.json': JSON.stringify(manifestText) } });
  const after = source.current();
  assert.deepEqual([...after.blueprints.keys()], ['general']);
  assert.match(source.unavailableReason('repo'), /not in this agent's local Blueprint bundle \(revision [0-9a-f]{64}\)/);
  assert.equal(source.unavailableReason('general'), undefined);
  // A Blueprint nothing defines keeps the caller's own refusal, not this one.
  assert.equal(source.unavailableReason('nothing'), undefined);
});

test('a profile the served catalog dropped leaves its Blueprint unavailable with a reason, never swapped', async t => {
  const dataDir = await workspace(t);
  const source = openBlueprintSource({ dataDir, gitopsDir: undefined, legacy: undefined, resolveProfiles: catalogOf('served-model') });
  source.publish({
    revision: null,
    files: bundle({
      pinned: general({ profile: 'gone' }),
      plain: general({ description: 'No profile' }),
    }, { profiles: { gone: { description: 'Dropped from the proxy policy', model: 'retired-model' } } }),
  });
  const loaded = source.current();
  assert.deepEqual([...loaded.blueprints.keys()], ['plain']);
  assert.match(source.unavailableReason('pinned'), /model profile gone.*does not serve/);
  const rows = source.projection();
  assert.deepEqual(rows.profiles.map(row => [row.id, row.available]), [['gone', false]]);
  // The panel lists every Blueprint the bundle defines, with the reason this worker cannot offer one of them.
  assert.deepEqual(rows.blueprints.map(row => [row.id, row.available]), [['pinned', false], ['plain', true]]);
  assert.match(rows.blueprints.find(row => row.id === 'pinned').reason, /model profile gone/);
  assert.match(rows.blueprints.find(row => row.id === 'plain').description, /No profile/);
});

test('a locally published bundle may only use the operator\'s repositories, unchanged', async t => {
  const gitops = await gitopsBundle(t, { general: general() }, {
    repositories: { sample: { remote: '/srv/git/sample.git', base: 'main' } },
  });
  const dataDir = await workspace(t);
  const source = openBlueprintSource({ dataDir, gitopsDir: gitops, legacy: undefined });
  const permitted = bundle({ general: general({ repository: 'sample' }) }, {
    repositories: { sample: { remote: '/srv/git/sample.git', base: 'main' } },
  });
  assert.equal(source.publish({ revision: null, files: permitted }).revision.length, 64);

  // A different remote under the same name, and a repository the operator never permitted, are both refused.
  const repointed = bundle({ general: general({ repository: 'sample' }) }, {
    repositories: { sample: { remote: '/srv/git/elsewhere.git', base: 'main' } },
  });
  assert.throws(() => source.publish({ revision: source.activeRevision(), files: repointed }), { statusCode: 400, message: /not permitted/ });
  const invented = bundle({ general: general({ repository: 'invented' }) }, {
    repositories: { invented: { remote: 'https://github.com/someone/else.git', base: 'main' } },
  });
  assert.throws(() => source.publish({ revision: source.activeRevision(), files: invented }), { statusCode: 400, message: /not permitted/ });
  // Nothing was published, so the import slot is still empty.
  assert.equal(source.revisions().length, 1);
});

test('the owner projection carries the bundle text, the catalog and the retained revisions', async t => {
  const dataDir = await workspace(t);
  const source = openBlueprintSource({ dataDir, gitopsDir: undefined, legacy: undefined, resolveProfiles: catalogOf('served-model') });
  const published = source.publish({
    revision: null,
    files: bundle({ general: general({ profile: 'main' }) }, {
      profiles: { main: { description: 'Main', model: 'served-model', thinkingLevel: 'medium' } },
    }),
  });
  const projection = source.projection();
  assert.deepEqual([projection.source, projection.revision, projection.origin, projection.via], ['local', published.revision, 'published', 'publish']);
  assert.deepEqual(Object.keys(projection.files).sort(), ['IDENTITY.md', 'manifest.json']);
  assert.equal(projection.blueprints[0].id, 'general');
  assert.deepEqual(projection.blueprints[0].profile, { id: 'main', model: 'model-proxy/served-model', thinkingLevel: 'medium' });
  assert.equal(projection.profiles[0].available, true);
  assert.equal(projection.revisions.length, 1);
  assert.equal(projection.revisions[0].active, true);
  // The projection is a document the relay can carry.
  assert.ok(Buffer.byteLength(JSON.stringify(projection)) < BLUEPRINT_WIRE_LIMIT);
  // An unreadable active revision is reported, and GitOps is never substituted for it.
  await rm(join(dataDir, 'blueprints', 'revisions', published.revision, 'manifest.json'));
  const broken = source.projection();
  assert.equal(broken.source, 'local');
  assert.match(broken.warnings[0].message, /unavailable/);
  assert.deepEqual(broken.blueprints, []);
});
