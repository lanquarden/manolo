import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  blueprintSnapshot, loadWorkBlueprints, sealBlueprintSnapshot, verifyBlueprintSnapshot, verifyProfileSnapshot,
} from '../src/work-blueprints.mjs';

async function bundle(t) {
  const root = await mkdtemp(join(tmpdir(), 'manolo-blueprints-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'IDENTITY.md'), 'You are the repository Task agent.\n');
  await writeFile(join(root, 'AGENTS.md'), 'Prefer small commits.\n');
  await writeFile(join(root, 'CONVERSATION.md'), 'You are the main Manolo conversation.\n');
  const manifest = {
    version: 1,
    profiles: {
      deep: { description: 'Deep work', model: 'fixture-deep', thinkingLevel: 'high' },
      fast: { description: 'Cheap work', model: 'fixture-fast', thinkingLevel: 'low' },
    },
    repositories: {
      sample: { remote: '/srv/git/sample.git', base: 'main', handoff: '/srv/git/sample.git' },
    },
    blueprints: {
      general: {
        description: 'Generic repository Task', role: 'task', profile: 'deep', repository: 'sample',
        files: ['IDENTITY.md', 'AGENTS.md'],
        tools: ['read', 'bash', 'report_progress', 'post_inbox', 'finish'],
      },
      main: { description: 'Main conversation', role: 'conversation', files: ['CONVERSATION.md'], tools: [] },
    },
  };
  await writeFile(join(root, 'manifest.json'), JSON.stringify(manifest));
  return { root, manifest };
}

test('a Blueprint bundle pins explicit text, tools, profile, and repository, content-addressed', async t => {
  const { root } = await bundle(t);
  const loaded = loadWorkBlueprints(undefined, { dir: root });
  const general = loaded.blueprints.get('general');
  assert.equal(general.role, 'task');
  assert.equal(general.profile.id, 'deep');
  assert.deepEqual(general.tools, ['read', 'bash', 'report_progress', 'post_inbox', 'finish']);
  assert.match(general.instructions, /You are the repository Task agent/);
  assert.match(general.instructions, /AGENTS\.md/);
  assert.match(general.instructions, /guidance only/);
  assert.equal(general.repositoryConfig.handoff, '/srv/git/sample.git');
  assert.match(general.revision, /^[0-9a-f]{64}$/);
  // Sizes for the owner's review stay outside the pinned revision, so an existing manifest keeps its revision.
  assert.deepEqual(general.fileBytes, [
    { path: 'IDENTITY.md', bytes: Buffer.byteLength('You are the repository Task agent.\n') },
    { path: 'AGENTS.md', bytes: Buffer.byteLength('Prefer small commits.\n') },
  ]);
  assert.equal(loaded.conversation.id, 'main');

  const snapshot = blueprintSnapshot(general);
  assert.equal(verifyBlueprintSnapshot(snapshot).revision, general.revision);
  assert.throws(() => blueprintSnapshot(loaded.conversation), /task Blueprint/);
  assert.throws(() => verifyBlueprintSnapshot({ ...snapshot, tools: ['read', 'bash', 'report_progress', 'post_inbox', 'finish', 'create_task'] }),
    /revision does not match/);
  assert.throws(() => verifyBlueprintSnapshot({ ...snapshot, instructions: 'tampered' }), /revision does not match/);

  // Editing the repository file is a new revision; the old pinned snapshot still verifies and keeps its text.
  await writeFile(join(root, 'IDENTITY.md'), 'You are a changed agent.\n');
  const changed = loadWorkBlueprints(undefined, { dir: root }).blueprints.get('general');
  assert.notEqual(changed.revision, general.revision);
  assert.match(verifyBlueprintSnapshot(snapshot).instructions, /repository Task agent/);

  // Overriding a profile seals a new snapshot with the exact profile values.
  const profile = loaded.profiles.get('fast');
  const pinned = sealBlueprintSnapshot({ ...snapshot, profile: { id: profile.id, description: profile.description, model: profile.model, thinkingLevel: profile.thinkingLevel } });
  assert.equal(verifyBlueprintSnapshot(pinned).profile.id, 'fast');
  assert.notEqual(pinned.revision, snapshot.revision);
  assert.equal(verifyProfileSnapshot(pinned.profile).thinkingLevel, 'low');
});

test('Task global context is opt-in and changes only opted-in snapshots', async t => {
  const { root, manifest } = await bundle(t);
  const load = () => loadWorkBlueprints(undefined, { dir: root }).blueprints.get('general');
  const original = blueprintSnapshot(load());
  const save = () => writeFile(join(root, 'manifest.json'), JSON.stringify(manifest));
  manifest.blueprints.general.globalContext = false;
  await save();
  assert.deepEqual(blueprintSnapshot(load()), original);
  assert.equal(Object.hasOwn(original, 'globalContextRevision'), false);

  manifest.blueprints.general.globalContext = true;
  await save();
  const optedIn = load();
  assert.equal(optedIn.globalContext, true);
  assert.throws(() => blueprintSnapshot(optedIn), /global context revision/i);
  const empty = blueprintSnapshot(optedIn, { globalContextRevision: null });
  assert.deepEqual(verifyBlueprintSnapshot(empty), original);
  const revision = 'a'.repeat(64);
  const pinned = blueprintSnapshot(optedIn, { globalContextRevision: revision });
  assert.equal(verifyBlueprintSnapshot(pinned).globalContextRevision, revision);
  assert.notEqual(pinned.revision, original.revision);
  assert.throws(() => verifyBlueprintSnapshot({ ...pinned, globalContextRevision: 'b'.repeat(64) }), /revision does not match/);
  for (const bad of [[], 'A'.repeat(64), 'a'.repeat(63), `${revision}\n`]) {
    assert.throws(() => blueprintSnapshot(optedIn, { globalContextRevision: bad }), /global context revision/i);
    assert.throws(() => verifyBlueprintSnapshot(sealBlueprintSnapshot({ ...pinned, globalContextRevision: bad })), /Invalid Blueprint snapshot/);
  }
  assert.throws(() => verifyBlueprintSnapshot(sealBlueprintSnapshot({ ...pinned, globalContextRevision: null })), /Invalid Blueprint snapshot/);
});

test('invalid bundles fail closed: lifecycle tools, profiles, paths, and non-owned GitHub handoffs', async t => {
  const { root, manifest } = await bundle(t);
  const write = async value => writeFile(join(root, 'manifest.json'), JSON.stringify(value));
  const invalid = async (mutate, pattern) => {
    const value = structuredClone(manifest);
    mutate(value);
    await write(value);
    assert.throws(() => loadWorkBlueprints(undefined, { dir: root }), pattern);
  };
  await invalid(value => { value.blueprints.general.tools = ['read', 'bash']; }, /lifecycle tool/);
  await invalid(value => { value.blueprints.general.profile = 'missing'; }, /unknown profile/);
  await invalid(value => { value.blueprints.general.files = ['../outside.md']; }, /relative path/);
  await invalid(value => { value.blueprints.general.repository = 'missing'; }, /unknown repository/);
  await invalid(value => { value.repositories.sample.handoff = 'https://github.com/someone-else/fork.git'; }, /not an owned account/);
  await invalid(value => { value.blueprints.general.tools.push('read'); }, /repeats a tool/);
  await invalid(value => { value.blueprints.general.globalContext = 'true'; }, /globalContext.*boolean/);
  await invalid(value => { value.blueprints.main.globalContext = true; }, /globalContext.*task/);
  await invalid(value => { value.blueprints.main.globalContext = false; }, /globalContext.*task/);

  await symlink('/etc/hostname', join(root, 'LINK.md'));
  await invalid(value => { value.blueprints.general.files = ['LINK.md']; }, /regular file|stay inside/);

  // A duplicate member name survives JSON.parse (last wins), so the raw text is checked: two Blueprints may not share
  // an id, whatever a parser would do with them.
  const raw = JSON.stringify(manifest).replace('"general":', '"review":').replace('"blueprints":{', '"blueprints":{"review":' + JSON.stringify(manifest.blueprints.general) + ',');
  await writeFile(join(root, 'manifest.json'), raw);
  assert.throws(() => loadWorkBlueprints(undefined, { dir: root }), /repeats a member name/);

  // Base branch strings are validated as Git refs at config load, not at fetch time.
  await write(manifest);
  for (const base of ['main//release', 'release/', '..', 'a/../b', '.hidden', 'main.lock', 'ma in']) {
    await invalid(value => { value.repositories.sample.base = base; }, /safe base branch/);
  }
  await write(manifest);
  for (const base of ['main', 'release/2026-01', 'feature/task-blueprint-bundles']) {
    const value = structuredClone(manifest);
    value.repositories.sample.base = base;
    await write(value);
    assert.equal(loadWorkBlueprints(undefined, { dir: root }).repositories.get('sample').base, base);
  }
  await write(manifest);

  // The legacy map still loads beside a bundle directory, and duplicate ids are refused.
  await write(manifest);
  const legacy = JSON.stringify({ review: { description: 'Review', instructions: 'Short.' } });
  assert.equal(loadWorkBlueprints(legacy, { dir: root }).blueprints.get('review').tools, null);
  const duplicate = structuredClone(manifest);
  duplicate.blueprints.review = { description: 'Duplicate', role: 'task', files: ['IDENTITY.md'], tools: ['finish', 'post_inbox', 'report_progress'] };
  await write(duplicate);
  assert.throws(() => loadWorkBlueprints(legacy, { dir: root }), /defined twice/);
});

test('a memory namespace is optional on either role, pinned exactly, and old manifests keep their revision', async t => {
  const { root, manifest } = await bundle(t);
  const load = () => loadWorkBlueprints(undefined, { dir: root });
  const write = value => writeFile(join(root, 'manifest.json'), JSON.stringify(value));
  const baseline = load().blueprints.get('general');
  assert.equal(Object.hasOwn(baseline, 'memoryNamespace'), false);
  assert.equal(verifyBlueprintSnapshot(blueprintSnapshot(baseline)).revision, baseline.revision);
  // A pin taken before the field existed has no namespace key at all and still verifies.
  const { memoryNamespace: _absent, ...legacyPin } = blueprintSnapshot(baseline);
  assert.equal(Object.hasOwn(legacyPin, 'memoryNamespace'), false);

  // Both roles may declare one: the conversation Blueprint is prompt context and never pinned, but the manifest still
  // accepts and validates it.
  manifest.blueprints.general.memoryNamespace = 'manolo/general';
  manifest.blueprints.main.memoryNamespace = 'manolo/main';
  await write(manifest);
  const scoped = load();
  assert.equal(scoped.blueprints.get('general').memoryNamespace, 'manolo/general');
  assert.equal(scoped.blueprints.get('main').memoryNamespace, 'manolo/main');
  assert.throws(() => blueprintSnapshot(scoped.conversation), /task Blueprint/);

  const general = scoped.blueprints.get('general');
  // The namespace is part of the content-addressed revision: it is a new pin, not the old one with an extra hint.
  assert.notEqual(general.revision, baseline.revision);
  const snapshot = blueprintSnapshot(general);
  assert.equal(snapshot.memoryNamespace, 'manolo/general');
  assert.equal(snapshot.revision, general.revision);
  assert.deepEqual(verifyBlueprintSnapshot(snapshot), snapshot);
  // The pin is part of what the stored revision covers, so altering or stripping it under the old revision fails.
  assert.throws(() => verifyBlueprintSnapshot({ ...snapshot, memoryNamespace: 'manolo/other' }), /revision does not match/);
  const { memoryNamespace: _field, ...withoutNamespace } = snapshot;
  assert.throws(() => verifyBlueprintSnapshot(withoutNamespace), /revision does not match/);
  // A resealed pin without the field is simply an unscoped Task, which is the shape older pins already have.
  assert.equal(Object.hasOwn(verifyBlueprintSnapshot(sealBlueprintSnapshot(withoutNamespace)), 'memoryNamespace'), false);
  // Handcrafted snapshots cannot smuggle an invalid namespace past the verifier, whatever their revision.
  for (const bad of ['', '  ', '///', null, 1, 'a'.repeat(257), 'manolo/\u0001general']) {
    assert.throws(() => verifyBlueprintSnapshot(sealBlueprintSnapshot({ ...withoutNamespace, memoryNamespace: bad })),
      /Invalid Blueprint snapshot/);
  }
  // Presence is what the verifier inspects, matching the rest of this snapshot contract.
  assert.throws(() => verifyBlueprintSnapshot({ ...withoutNamespace, memoryNamespace: undefined }), /Invalid Blueprint snapshot/);
  assert.throws(() => verifyBlueprintSnapshot(sealBlueprintSnapshot({ ...withoutNamespace, memoryNamespace: undefined })),
    /Invalid Blueprint snapshot/);
  assert.throws(() => verifyBlueprintSnapshot({ ...snapshot, description: 'Tampered' }), /revision does not match/);

  // Removing the field from the manifest returns the exact earlier revision, so a queued old Task still resolves.
  delete manifest.blueprints.general.memoryNamespace;
  await write(manifest);
  assert.equal(load().blueprints.get('general').revision, baseline.revision);
});

test('the memory namespace participates in a global-context pin and is bounded by Memini byte rules', async t => {
  const { root, manifest } = await bundle(t);
  const write = value => writeFile(join(root, 'manifest.json'), JSON.stringify(value));
  const load = () => loadWorkBlueprints(undefined, { dir: root });
  const contextRevision = 'e'.repeat(64);

  manifest.blueprints.general.globalContext = true;
  await write(manifest);
  const unscoped = blueprintSnapshot(load().blueprints.get('general'), { globalContextRevision: contextRevision });
  assert.equal(Object.hasOwn(unscoped, 'memoryNamespace'), false);

  manifest.blueprints.general.memoryNamespace = 'manolo/project/deep';
  await write(manifest);
  const scoped = blueprintSnapshot(load().blueprints.get('general'), { globalContextRevision: contextRevision });
  assert.equal(scoped.memoryNamespace, 'manolo/project/deep');
  assert.equal(scoped.globalContextRevision, contextRevision);
  assert.notEqual(scoped.revision, unscoped.revision);
  // Two equally sealed pins differ by the namespace alone, and the seal still covers it.
  const { memoryNamespace: _ns, ...scopedWithout } = scoped;
  assert.deepEqual(sealBlueprintSnapshot(scopedWithout), unscoped);
  assert.throws(() => verifyBlueprintSnapshot({ ...scoped, memoryNamespace: 'manolo/project/shallow' }), /revision does not match/);

  // The header must be printable ASCII, and 256 bytes is the Memini cap.
  const atCap = 'a'.repeat(256);
  const overCap = 'a'.repeat(257);
  for (const [value, accepted] of [[atCap, true], [overCap, false], ['mémoires', false]]) {
    const next = structuredClone(manifest);
    next.blueprints.general.memoryNamespace = value;
    await write(next);
    if (accepted) assert.equal(load().blueprints.get('general').memoryNamespace, value);
    else assert.throws(load, /memoryNamespace must be an explicit Memini namespace/);
  }
});

test('invalid memory namespaces fail closed and a legacy pin can never carry one', async t => {
  const { root, manifest } = await bundle(t);
  const write = value => writeFile(join(root, 'manifest.json'), JSON.stringify(value));
  const invalid = async (value, pattern = /memoryNamespace must be an explicit Memini namespace/) => {
    const next = structuredClone(manifest);
    next.blueprints.general.memoryNamespace = value;
    await write(next);
    assert.throws(() => loadWorkBlueprints(undefined, { dir: root }), pattern);
  };
  // Absent is the only way to omit it: an empty, blank, slash-only, non-string, or control-bearing value is refused.
  for (const value of ['', '   ', '///', '//   //', '/ns', 'ns/', 'parent//ns', ' ns ', null, true, 0, [], {}, ['ns'], 'ns\u0000null', 'ns\nheader']) {
    await invalid(value);
  }
  // The same rules hold on the conversation role, and the error names the field rather than echoing the value.
  const next = structuredClone(manifest);
  next.blueprints.main.memoryNamespace = '///';
  await write(next);
  assert.throws(() => loadWorkBlueprints(undefined, { dir: root }),
    error => /Blueprint main memoryNamespace/.test(error.message) && !error.message.includes('///'));

  // A legacy text Blueprint has no namespace policy; the pin and the verifier both refuse the combination.
  const legacy = loadWorkBlueprints(JSON.stringify({ review: { description: 'Review', instructions: 'Review locally.' } }))
    .blueprints.get('review');
  assert.equal(legacy.legacy, true);
  assert.equal(Object.hasOwn(legacy, 'memoryNamespace'), false);
  assert.throws(() => blueprintSnapshot({ ...legacy, memoryNamespace: 'manolo/review' }),
    /A legacy Blueprint cannot pin a memory namespace/);
  const resealed = sealBlueprintSnapshot({
    id: 'review', role: 'task', description: 'Review', instructions: 'Review locally.',
    tools: null, files: [], legacy: true, memoryNamespace: 'manolo/review',
  });
  assert.throws(() => verifyBlueprintSnapshot(resealed), /A legacy Blueprint cannot pin a memory namespace/);
  // The rejection is the legacy marker alone: the same pin without it is a perfectly valid scoped Task.
  const { legacy: _legacy, ...withoutLegacy } = resealed;
  assert.equal(verifyBlueprintSnapshot(sealBlueprintSnapshot(withoutLegacy)).memoryNamespace, 'manolo/review');
});
