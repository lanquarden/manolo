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
  // Stripping the capability under the old revision is a hash mismatch; a resealed no-flag snapshot is simply a
  // non-orchestrator Task, which is the shape older pins already have.
  assert.throws(() => verifyBlueprintSnapshot(withoutFlag), /revision does not match/);
  assert.equal(Object.hasOwn(verifyBlueprintSnapshot(sealBlueprintSnapshot(withoutFlag)), 'orchestrator'), false);
  assert.throws(() => verifyBlueprintSnapshot({ ...pinned, tools: [...pinned.tools, 'create_task'] }), /revision does not match/);
  assert.throws(() => verifyBlueprintSnapshot(sealBlueprintSnapshot({ ...pinned, tools: null })), /Invalid Blueprint snapshot/);
});

test('orchestrator survives a global-context pin alongside the replacement revision', async t => {
  const { manifest, load, save } = await bundle(t);
  const contextRevision = 'c'.repeat(64);
  const plain = blueprintSnapshot(load().blueprints.get('general'));

  manifest.blueprints.general.orchestrator = true;
  await save(manifest);
  const orchestrated = load().blueprints.get('general');
  assert.throws(() => blueprintSnapshot(orchestrated, { globalContextRevision: contextRevision }),
    /does not opt in to a global context revision/);

  manifest.blueprints.general.globalContext = true;
  await save(manifest);
  const both = load().blueprints.get('general');
  assert.equal(both.globalContext, true);
  assert.equal(both.orchestrator, true);
  const pinned = blueprintSnapshot(both, { globalContextRevision: contextRevision });
  assert.equal(pinned.orchestrator, true);
  assert.equal(pinned.globalContextRevision, contextRevision);
  assert.equal(verifyBlueprintSnapshot(pinned).orchestrator, true);
  assert.notEqual(pinned.revision, plain.revision);
  assert.throws(() => verifyBlueprintSnapshot({ ...pinned, globalContextRevision: 'd'.repeat(64) }), /revision does not match/);
  // The empty global context still pins orchestration; only the revision is dropped.
  const empty = blueprintSnapshot(both, { globalContextRevision: null });
  assert.equal(Object.hasOwn(empty, 'globalContextRevision'), false);
  assert.equal(verifyBlueprintSnapshot(empty).orchestrator, true);
  assert.notEqual(empty.revision, plain.revision);
  assert.throws(() => verifyBlueprintSnapshot(sealBlueprintSnapshot({ ...pinned, orchestrator: false })),
    /Invalid Blueprint snapshot/);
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
