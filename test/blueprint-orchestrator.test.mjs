import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  blueprintSnapshot, loadWorkBlueprints, sealBlueprintSnapshot, verifyBlueprintSnapshot,
} from '../src/work-blueprints.mjs';

// A minimal bundle whose only varying part is the manifest, so a revision difference can only come from the manifest.
async function bundle(t) {
  const root = await mkdtemp(join(tmpdir(), 'manolo-orchestrator-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'IDENTITY.md'), 'You are the orchestrated Task agent.\n');
  const manifest = {
    version: 1,
    profiles: { deep: { description: 'Deep work', model: 'fixture-deep', thinkingLevel: 'high' } },
    repositories: { sample: { remote: '/srv/git/sample.git', base: 'main' } },
    blueprints: {
      general: {
        description: 'Orchestrated repository Task',
        role: 'task',
        profile: 'deep',
        repository: 'sample',
        files: ['IDENTITY.md'],
        tools: ['read', 'report_progress', 'post_inbox', 'finish'],
      },
    },
  };
  await writeFile(join(root, 'manifest.json'), JSON.stringify(manifest));
  const load = () => loadWorkBlueprints(undefined, { dir: root });
  const save = value => writeFile(join(root, 'manifest.json'), JSON.stringify(value));
  return { root, manifest, load, save };
}

test('an unchanged manifest keeps the revision it had before orchestrator existed', async t => {
  const { load } = await bundle(t);
  // Literal hash produced by the module before this field existed: adding an opt-in flag may not re-key old Tasks.
  assert.equal(load().blueprints.get('general').revision,
    '650d2002fe6a0af9a26a37a59a8c5c52f462a1fcf9ea03dcb4d37124698416ea');
});

test('orchestrator is a pinned Task capability: true differs, false and omission are identical', async t => {
  const { manifest, load, save } = await bundle(t);
  const original = load().blueprints.get('general');
  assert.equal(Object.hasOwn(original, 'orchestrator'), false);
  const snapshot = blueprintSnapshot(original);
  assert.equal(Object.hasOwn(snapshot, 'orchestrator'), false);
  assert.equal(verifyBlueprintSnapshot(snapshot).revision, original.revision);

  manifest.blueprints.general.orchestrator = false;
  await save(manifest);
  const explicitFalse = load().blueprints.get('general');
  assert.equal(explicitFalse.revision, original.revision);
  assert.equal(Object.hasOwn(explicitFalse, 'orchestrator'), false);
  assert.deepEqual(blueprintSnapshot(explicitFalse), snapshot);

  manifest.blueprints.general.orchestrator = true;
  await save(manifest);
  const orchestrated = load().blueprints.get('general');
  assert.equal(orchestrated.orchestrator, true);
  assert.notEqual(orchestrated.revision, original.revision);
  // The capability never widens the tool list: the exact tools array is still what the worker gets.
  assert.deepEqual(orchestrated.tools, original.tools);
  assert.deepEqual(orchestrated.tools, ['read', 'report_progress', 'post_inbox', 'finish']);

  const pinned = blueprintSnapshot(orchestrated);
  assert.equal(pinned.orchestrator, true);
  assert.deepEqual(verifyBlueprintSnapshot(pinned), pinned);
  // Dropping the flag or flipping it is refused even when the revision is recomputed: only the true form is canonical.
  assert.throws(() => verifyBlueprintSnapshot({ ...pinned, orchestrator: false }), /Invalid Blueprint snapshot/);
  assert.throws(() => verifyBlueprintSnapshot({ ...pinned, orchestrator: 'true' }), /Invalid Blueprint snapshot/);
  assert.throws(() => verifyBlueprintSnapshot(sealBlueprintSnapshot({ ...pinned, orchestrator: false })),
    /Invalid Blueprint snapshot/);
  const { orchestrator, ...withoutFlag } = pinned;
  // Presence is what the verifier inspects: an explicitly-present undefined is not the omitted field, even though the
  // seal hashes it exactly like an absent one.
  assert.throws(() => verifyBlueprintSnapshot({ ...pinned, orchestrator: undefined }), /Invalid Blueprint snapshot/);
  assert.throws(() => verifyBlueprintSnapshot({ ...withoutFlag, orchestrator: undefined }), /Invalid Blueprint snapshot/);
  assert.throws(() => verifyBlueprintSnapshot(sealBlueprintSnapshot({ ...withoutFlag, orchestrator: undefined })),
    /Invalid Blueprint snapshot/);
  assert.throws(() => verifyBlueprintSnapshot({ ...pinned, orchestrator: null }), /Invalid Blueprint snapshot/);
  // Stripping the capability under the old revision is a hash mismatch; a resealed no-flag snapshot is simply a
  // non-orchestrator Task, which is the shape older pins already have.
  assert.throws(() => verifyBlueprintSnapshot(withoutFlag), /revision does not match/);
  assert.equal(Object.hasOwn(verifyBlueprintSnapshot(sealBlueprintSnapshot(withoutFlag)), 'orchestrator'), false);
  assert.throws(() => verifyBlueprintSnapshot({ ...pinned, tools: [...pinned.tools, 'create_task'] }), /revision does not match/);
  assert.throws(() => verifyBlueprintSnapshot(sealBlueprintSnapshot({ ...pinned, tools: null })), /Invalid Blueprint snapshot/);
});

test('orchestrator is refused on a legacy Blueprint pin, including a resealed handcrafted snapshot', async t => {
  const legacy = loadWorkBlueprints(JSON.stringify({ review: { description: 'Review', instructions: 'Review locally.' } }))
    .blueprints.get('review');
  assert.equal(legacy.legacy, true);
  const exactTools = ['read', 'report_progress', 'post_inbox', 'finish'];
  // Creating the pin refuses the combination instead of emitting a snapshot that pins both markers.
  assert.throws(() => blueprintSnapshot({ ...legacy, tools: exactTools, orchestrator: true }),
    /A legacy Blueprint cannot be an Orchestrator Blueprint/);
  // A handcrafted snapshot can carry the exact tools array, both markers, and a matching seal; verification refuses it.
  const resealed = sealBlueprintSnapshot({
    id: 'review', role: 'task', description: 'Review', instructions: 'Review locally.',
    tools: exactTools, files: [], legacy: true, orchestrator: true,
  });
  assert.throws(() => verifyBlueprintSnapshot(resealed), /A legacy Blueprint cannot be an Orchestrator Blueprint/);
  // The rejection is the combination alone: the same pin without the legacy marker is a valid Orchestrator snapshot.
  const { legacy: _legacy, ...withoutLegacy } = resealed;
  const restored = verifyBlueprintSnapshot(sealBlueprintSnapshot(withoutLegacy));
  assert.equal(restored.orchestrator, true);
  assert.equal(Object.hasOwn(restored, 'legacy'), false);
});

test('orchestrator survives a global-context pin alongside the replacement revision', async t => {
  const { manifest, load, save } = await bundle(t);
  const contextRevision = 'c'.repeat(64);

  manifest.blueprints.general.orchestrator = true;
  await save(manifest);
  const orchestrated = load().blueprints.get('general');
  assert.throws(() => blueprintSnapshot(orchestrated, { globalContextRevision: contextRevision }),
    /does not opt in to a global context revision/);

  // The control opts in to the same global context without the capability, so both pins below are sealed the same way
  // and can differ only by orchestration.
  manifest.blueprints.general.globalContext = true;
  delete manifest.blueprints.general.orchestrator;
  await save(manifest);
  const control = blueprintSnapshot(load().blueprints.get('general'), { globalContextRevision: contextRevision });
  assert.equal(control.globalContextRevision, contextRevision);
  assert.equal(Object.hasOwn(control, 'orchestrator'), false);
  assert.deepEqual(verifyBlueprintSnapshot(control), control);

  manifest.blueprints.general.orchestrator = true;
  await save(manifest);
  const both = load().blueprints.get('general');
  assert.equal(both.globalContext, true);
  assert.equal(both.orchestrator, true);
  const pinned = blueprintSnapshot(both, { globalContextRevision: contextRevision });
  assert.equal(pinned.orchestrator, true);
  assert.equal(pinned.globalContextRevision, contextRevision);
  assert.equal(verifyBlueprintSnapshot(pinned).orchestrator, true);
  // Equally sealed pins with the same context revision: the revision difference is the capability alone.
  assert.notEqual(pinned.revision, control.revision);
  const { orchestrator: _capability, ...withoutCapability } = pinned;
  assert.deepEqual(sealBlueprintSnapshot(withoutCapability), control);
  assert.throws(() => verifyBlueprintSnapshot({ ...pinned, globalContextRevision: 'd'.repeat(64) }), /revision does not match/);
  // The empty global context still pins orchestration; only the revision is dropped.
  const empty = blueprintSnapshot(both, { globalContextRevision: null });
  assert.equal(Object.hasOwn(empty, 'globalContextRevision'), false);
  assert.equal(verifyBlueprintSnapshot(empty).orchestrator, true);
  assert.throws(() => verifyBlueprintSnapshot(sealBlueprintSnapshot({ ...pinned, orchestrator: false })),
    /Invalid Blueprint snapshot/);
  // A resealed empty pin cannot claim the legacy marker either.
  assert.throws(() => verifyBlueprintSnapshot(sealBlueprintSnapshot({ ...empty, legacy: true })),
    /A legacy Blueprint cannot be an Orchestrator Blueprint/);
});

test('invalid orchestrator manifests fail closed by role and type', async t => {
  const { manifest, save, load } = await bundle(t);
  const invalid = async (mutate, pattern) => {
    const value = structuredClone(manifest);
    mutate(value);
    await save(value);
    assert.throws(load, pattern);
  };
  manifest.blueprints.main = {
    description: 'Main conversation', role: 'conversation', files: ['IDENTITY.md'], tools: [],
  };
  await save(manifest);
  assert.equal(load().conversation.id, 'main');
  // Presence itself is refused on a conversation Blueprint, not just the true form.
  for (const value of [true, false]) {
    await invalid(manifestValue => { manifestValue.blueprints.main.orchestrator = value; }, /orchestrator is only allowed for the task role/);
  }
  for (const bad of ['true', 1, null, [], {}]) {
    await invalid(value => { value.blueprints.general.orchestrator = bad; }, /orchestrator must be a boolean/);
  }
  // The Task blueprint still loads with the flag set, so the failures above came from validation, not the fixture.
  manifest.blueprints.general.orchestrator = true;
  await save(manifest);
  assert.equal(load().blueprints.get('general').orchestrator, true);
});
