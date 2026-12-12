import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { createRegistry, Harness } from '../node_modules/@earendil-works/pi-durable/dist/index.js';
import { MemoryStorage } from '../node_modules/@earendil-works/pi-durable/dist/storage/memory.js';
import { BACKGROUND_CONTEXT as context } from '../node_modules/@earendil-works/chord/dist/context/index.js';
import { createWorkerModels, resolveProfiles } from '../src/worker-runtime.mjs';
import { createTaskPod } from '../fixtures/task-pod-harness.mjs';
import { installTasks } from '../src/task-tools.mjs';
import { sealBlueprintSnapshot, verifyBlueprintSnapshot } from '../src/work-blueprints.mjs';
import { openTaskStore } from '../src/task-store.mjs';
import { openBlueprintSource } from '../src/blueprint-source.mjs';
import { blueprintSnapshot } from '../src/work-blueprints.mjs';

// The pin is the whole guarantee: a Task records the Blueprint revision *and* the resolved profile values when it is created,
// and dispatch reads those, never the bundle. These cases drive the real `installTasks` against the real ledger with a
// fixture model, and publish a new agent-local revision between the two Tasks, so a mid-run edit is proven not to reach a
// Task that was already pinned.

const until = async (check, label) => {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(10);
  }
  assert.fail(`Timed out: ${label}`);
};
const terminal = (store, id) => until(() => {
  const task = store.get('scope', id);
  return ['done', 'failed', 'cancelled'].includes(task?.status) && task;
}, `terminal Task ${id}`);

async function startTask(store, tasks, { title, input, snapshot }) {
  const assignment = store.create({
    owner: 'owner', agent: 'agent', scope: 'scope', originTurnId: 'turn', title, input,
    blueprint: { id: snapshot.id, revision: snapshot.revision }, blueprintSnapshot: snapshot, finishRequired: true,
  });
  const claimed = store.claim(Date.now());
  assert.equal(claimed.id, assignment.id);
  const dispatched = await tasks.dispatch(claimed);
  return { assignment, outcome: dispatched.outcome };
}

// A GitOps bundle directory: one Task Blueprint on the fixture's "deep" profile, and a second one on "fast".
async function gitopsBundle(t) {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-pinning-gitops-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'IDENTITY.md'), 'You are a Task agent.\n');
  await writeFile(join(dir, 'manifest.json'), JSON.stringify({
    version: 1,
    profiles: {
      deep: { description: 'Deep reasoning', model: 'fixture-deep', thinkingLevel: 'high' },
      fast: { description: 'Fast reasoning', model: 'fixture-fast', thinkingLevel: 'low' },
    },
    blueprints: {
      general: { description: 'Generic Task', role: 'task', profile: 'deep', files: ['IDENTITY.md'],
        tools: ['report_progress', 'post_inbox', 'finish'] },
      other: { description: 'Other Task', role: 'task', profile: 'fast', files: ['IDENTITY.md'],
        tools: ['report_progress', 'post_inbox', 'finish'] },
    },
  }));
  return dir;
}

// The bundle as the owner's editor would send it, changed under `general`: a different profile and a different tool list.
const edited = files => {
  const manifest = JSON.parse(files['manifest.json']);
  manifest.blueprints.general = { ...manifest.blueprints.general, description: 'Edited Task', profile: 'fast' };
  return { ...files, 'manifest.json': JSON.stringify(manifest) };
};

test('a create_task replay answers its committed receipt after the Blueprint has left the bundle', async t => {
  // The real tool against the real ledger with Pi faked. The catalog is a reader, as the worker passes it, so the test can
  // take the Blueprint away between the call and its replay.
  const worker = sealBlueprintSnapshot({
    id: 'worker', role: 'task', description: 'Does Task work', instructions: 'Do the work.', tools: ['finish'], files: [],
  });
  let catalog = new Map([['worker', worker]]);
  const pod = await createTaskPod(t, { blueprints: () => catalog });
  // A root Conversation turn as the pod places it: the input is in Pi's live doc, and the durable turn opted into Tasks.
  pod.docs.set('pi.live:conversation-root', { run: { inputs: ['input-1'] }, tools: [{ taskId: 'create-call' }, { taskId: 'create-call-2' }] });
  pod.pi.submissions.set('input-1', { id: 'input-1', conversationId: 'conversation-root', state: 'placed', content: 'create a Task' });
  pod.docs.set('manolo.turns:request', { conversationId: 'conversation-root', submissionId: 'input-1', workSessions: true });
  const api = { conversationId: 'conversation-root', taskId: 'create-call', commit: pod.harness.commit, now: () => pod.clock.now };
  const tool = pod.tasks.orchestrator.tools.find(entry => entry.name === 'create_task');
  const args = { title: 'Pinned', task: 'fixture:finish', blueprint: 'worker' };
  const created = JSON.parse((await tool.execute({ ...args }, api, {})).output[0].text);
  assert.deepEqual([pod.row(created.id).blueprint_id, pod.row(created.id).blueprint_revision], ['worker', worker.revision]);

  // The Blueprint is gone before the acknowledgement is repeated - a publish that dropped it, or a profile the catalog no
  // longer serves - and the ledger restart is a new handle and a new Task module. The replay is the same operation, so it
  // answers what the ledger committed, byte for byte, instead of resolving again.
  catalog = new Map();
  pod.restart();
  const replayedTool = pod.tasks.orchestrator.tools.find(entry => entry.name === 'create_task');
  const replay = JSON.parse((await replayedTool.execute({ ...args }, api, {})).output[0].text);
  assert.equal(replay.id, created.id);
  assert.deepEqual(replay, created, 'a replay answers the exact receipt the create committed, across a restart');
  assert.equal(pod.store.list(pod.scope).length, 1, 'a replay never writes a second Task');
  // A different call is still a new operation, and it fails closed on the Blueprint that is no longer there.
  await assert.rejects(() => replayedTool.execute({ ...args }, { ...api, taskId: 'create-call-2' }, {}), /Unknown work blueprint/);
  assert.equal(pod.store.list(pod.scope).length, 1);
});

test('a Task pins its Blueprint revision and profile values, so a mid-run publish changes neither', { timeout: 60_000 }, async t => {
  const cfg = { mode: 'fixture', agentId: 'agent' };
  const { models, model } = await createWorkerModels(cfg, {}, ['fixture-deep', 'fixture-fast']);
  const gitopsDir = await gitopsBundle(t);
  const dataDir = await mkdtemp(join(tmpdir(), 'manolo-pinning-data-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const source = openBlueprintSource({
    dataDir, gitopsDir, legacy: undefined,
    resolveProfiles: declared => resolveProfiles({ models, model, profiles: declared }),
  });
  source.importGitOps({ revision: null });
  const first = source.current();
  assert.equal(first.source, 'local');

  const registry = createRegistry();
  const store = openTaskStore(new DatabaseSync(':memory:'));
  const tasks = installTasks(registry, {
    store, cfg, model, models, redact: text => text,
    // The worker's own wiring: the catalog is read per call, so a publish applies to the next Task and nothing else.
    blueprints: () => source.current().blueprints,
    profiles: () => source.current().profiles,
    blueprintReason: id => source.unavailableReason(id),
    scopeOfTurn: () => ({ owner: 'owner', scope: 'scope' }), scopeOfOwner: owner => ({ owner, scope: 'scope' }),
  });
  const harness = await Harness.open(new MemoryStorage(), {
    models, registry, settings: () => ({ extensions: [], followUpMode: 'one-at-a-time', retry: { baseDelayMs: 1 } }),
  }, context);
  tasks.attach(harness);
  harness.resume();
  t.after(async () => { await harness.close(context); store.db.close(); });

  // The snapshot is exactly what `create_task` pins: the loaded Blueprint, by value, with its content-addressed revision.
  const pinnedBefore = blueprintSnapshot(source.current().blueprints.get('general'));
  assert.equal(pinnedBefore.profile.model, 'fixture-deep');
  const before = await startTask(store, tasks, { title: 'pinned before', input: 'fixture:finish', snapshot: pinnedBefore });
  assert.equal(before.outcome, 'admitted');
  assert.equal((await terminal(store, before.assignment.id)).outcome, 'selected:fixture-deep:high');

  // The owner publishes: `general` moves to the other profile, another revision.
  const published = source.publish({ revision: source.activeRevision(), files: edited(source.current().files) });
  assert.notEqual(published.revision, first.revision);
  assert.deepEqual([source.current().revision, source.current().previous], [published.revision, first.revision]);

  // A Task created now pins the new revision and the new profile values.
  const pinnedAfter = blueprintSnapshot(source.current().blueprints.get('general'));
  assert.notEqual(pinnedAfter.revision, pinnedBefore.revision);
  assert.equal(pinnedAfter.profile.model, 'fixture-fast');
  const after = await startTask(store, tasks, { title: 'pinned after', input: 'fixture:finish', snapshot: pinnedAfter });
  assert.equal(after.outcome, 'admitted');
  assert.equal((await terminal(store, after.assignment.id)).outcome, 'selected:fixture-fast:low');

  // The Task pinned before the edit runs - and a retry of it re-runs - on exactly what it pinned. Nothing re-resolves it,
  // and nothing substitutes the new profile for the old one.
  const replay = await startTask(store, tasks, {
    title: 'pinned before, retried', input: 'fixture:finish', snapshot: pinnedBefore,
  });
  assert.equal(replay.outcome, 'admitted');
  assert.equal((await terminal(store, replay.assignment.id)).outcome, 'selected:fixture-deep:high');

  // Rolling back restores the earlier bundle, and `general` resolves to the profile it had then - by value, not by alias.
  source.rollback({ revision: source.activeRevision(), target: source.current().previous });
  assert.equal(source.current().revision, first.revision);
  assert.equal(blueprintSnapshot(source.current().blueprints.get('general')).profile.model, 'fixture-deep');
  assert.deepEqual(source.revisions().map(entry => entry.via).sort(), ['import', 'publish']);
});

// --- the requested revision on a new create ---------------------------------------------------------------
//
// A create may name the exact Blueprint revision it wants. These cases drive the real tool against the real ledger while
// the catalog is a live reader over an agent-local bundle store, so "the revision in force" is the store's own revision
// and a publish between two calls is an owner's edit, not a stub.

const pinningBundleFiles = ({ general, other }) => ({
  'IDENTITY.md': 'Version one instructions.\n',
  'manifest.json': JSON.stringify({
    version: 1,
    profiles: {
      deep: { description: 'Deep reasoning', model: 'fixture-deep', thinkingLevel: 'high' },
      fast: { description: 'Fast reasoning', model: 'fixture-fast', thinkingLevel: 'low' },
    },
    repositories: {
      manolo: { remote: 'https://github.com/lanquarden/manolo.git', base: 'main' },
    },
    blueprints: {
      general: { description: 'Generic Task', role: 'task', profile: 'deep', files: ['IDENTITY.md'],
        tools: ['report_progress', 'post_inbox', 'finish'], ...general },
      other: { description: 'Other Task', role: 'task', profile: 'fast', files: ['IDENTITY.md'],
        tools: ['report_progress', 'post_inbox', 'finish'], ...other },
    },
  }),
});

// The published revision is incompatible on two axes the pin must not follow: the profile behind each Blueprint, and the
// instruction text an instruction-bearing file renders.
const publishedBundleFiles = files => ({
  ...files,
  'IDENTITY.md': 'Version two instructions.\n',
  'manifest.json': JSON.stringify((() => {
    const manifest = JSON.parse(files['manifest.json']);
    manifest.blueprints.general = { ...manifest.blueprints.general, profile: 'fast' };
    manifest.blueprints.other = { ...manifest.blueprints.other, profile: 'deep' };
    return manifest;
  })()),
});

async function pinningSource(t, { relay = false, bundles = {} } = {}) {
  const cfg = { mode: 'fixture', agentId: 'agent', ...(relay && { relay: true }) };
  const { models, model } = await createWorkerModels(cfg, {}, ['fixture-deep', 'fixture-fast']);
  const gitopsDir = await mkdtemp(join(tmpdir(), 'manolo-pinning-pin-gitops-'));
  const dataDir = await mkdtemp(join(tmpdir(), 'manolo-pinning-pin-data-'));
  t.after(() => rm(gitopsDir, { recursive: true, force: true }));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const files = pinningBundleFiles(bundles);
  await writeFile(join(gitopsDir, 'IDENTITY.md'), files['IDENTITY.md']);
  await writeFile(join(gitopsDir, 'manifest.json'), files['manifest.json']);
  const source = openBlueprintSource({
    dataDir, gitopsDir, legacy: undefined,
    resolveProfiles: declared => resolveProfiles({ models, model, profiles: declared }),
  });
  source.importGitOps({ revision: null });
  return { source, files, models, model, dataDir };
}

// The tool the test drives, with the fake Pi turn that authorizes it. Each new operation names its own call id, so the
// replay and the later, different calls are distinguishable exactly as Pi's own call ids would be.
function createTaskTool(pod, ids) {
  pod.docs.set('pi.live:conversation-root', {
    run: { inputs: ['input-1'] }, tools: ids.map(taskId => ({ taskId })),
  });
  pod.pi.submissions.set('input-1', { id: 'input-1', conversationId: 'conversation-root', state: 'placed', content: 'create a Task' });
  pod.docs.set('manolo.turns:request', { conversationId: 'conversation-root', submissionId: 'input-1', workSessions: true });
  return {
    tool: pod.tasks.orchestrator.tools.find(entry => entry.name === 'create_task'),
    api: taskId => ({ conversationId: 'conversation-root', taskId, commit: pod.harness.commit, now: () => pod.clock.now }),
  };
}

test('create_task requires the exact requested Blueprint revision and refuses without substituting', async t => {
  const { source, files, models } = await pinningSource(t);
  const v1 = source.current().blueprints.get('general');
  const other1 = source.current().blueprints.get('other');
  assert.notEqual(v1.revision, other1.revision);
  const pod = await createTaskPod(t, {
    blueprints: () => source.current().blueprints,
    profiles: () => source.current().profiles,
    models,
    blueprintReason: id => source.unavailableReason(id),
  });
  const ids = ['pin-1', 'pin-2', 'pin-3', 'pin-4', 'pin-5', 'pin-6', 'pin-7', 'pin-8'];
  const { tool, api } = createTaskTool(pod, ids);
  // Discovery is safe and complete: every offered id carries the content hash a caller may ask for, and only a caller that
  // was already allowed to create Tasks is told it. No instruction text rides along with the hash.
  assert.match(tool.description, new RegExp(`general \\(catalog revision ${v1.revision}; Generic Task\\)`));
  assert.match(tool.description, new RegExp(`other \\(catalog revision ${other1.revision}; Other Task\\)`));
  assert.doesNotMatch(tool.description, /Version one instructions/);

  const create = async (callId, args) => JSON.parse((await tool.execute(args, api(callId), {})).output[0].text);
  const refused = async (callId, args) => {
    try { await tool.execute(args, api(callId), {}); }
    // The new pin refusals are JSON so a caller reads a stable code; the pre-existing ones are sentences and stay so.
    catch (error) {
      let body;
      try { body = JSON.parse(error.message); } catch { body = undefined; }
      return { error, body };
    }
    assert.fail('the create was expected to be refused');
  };

  // A create that names the revision in force pins exactly that recipe, by value, in the real ledger: its instructions and
  // resolved profile values are the bundle's, and its own revision is the assignment's content hash rather than an alias.
  const first = await create(ids[0], { title: 'pinned at v1', task: 'do the work', blueprint: 'general', blueprintRevision: v1.revision });
  const firstRow = pod.row(first.id);
  const firstPin = JSON.parse(firstRow.blueprint_snapshot);
  assert.equal(firstRow.blueprint_id, 'general');
  assert.deepEqual([firstPin.instructions.includes('Version one instructions.'), firstPin.instructions.includes('Version two instructions.'), firstPin.profile.model], [true, false, 'fixture-deep']);
  assert.equal(firstPin.revision, firstRow.blueprint_revision);
  // The answer separates the catalog revision the create validated from the resolved snapshot digest, and the sealed content
  // records the catalog revision it validated so the two can never be confused in the ledger.
  assert.equal(first.blueprint.catalogRevision, v1.revision);
  assert.notEqual(first.blueprint.revision, first.blueprint.catalogRevision);
  assert.equal(firstPin.catalogRevision, v1.revision);
  // The authorized read of that Task exposes the safe id, both hashes and the pinned profile, and none of the private
  // recipe text. `revision` is the resolved snapshot digest, `catalogRevision` is the revision the create asked for.
  const firstView = pod.store.get('scope', first.id);
  assert.deepEqual(firstView.blueprint, {
    id: 'general', revision: firstRow.blueprint_revision, catalogRevision: v1.revision,
  });
  assert.notEqual(firstView.blueprint.revision, firstView.blueprint.catalogRevision);
  assert.deepEqual(firstView.profile, { id: 'deep', model: 'fixture-deep', thinkingLevel: 'high' });
  assert.doesNotMatch(JSON.stringify(firstView), /Version one instructions/);
  // The list projection of the same Task keeps the resolved revision alone: a requested revision is a detail fact.
  assert.deepEqual(pod.store.list('scope').find(row => row.id === first.id).blueprint,
    { id: 'general', revision: firstRow.blueprint_revision });

  // The owner publishes an incompatible bundle: both Blueprints change profile and the instruction text changes.
  const published = source.publish({ revision: source.activeRevision(), files: publishedBundleFiles(files) });
  const v2 = source.current().blueprints.get('general');
  assert.notEqual(v2.revision, v1.revision);
  assert.notEqual(source.current().blueprints.get('other').revision, other1.revision);

  // The stale revision is refused with a stable code and the safe facts, nothing is written, and the message never quotes
  // the instructions it declined to run.
  const stale = await refused(ids[1], { title: 'stale pin', task: 'do the work', blueprint: 'general', blueprintRevision: v1.revision });
  assert.equal(stale.body.code, 'blueprint_revision_mismatch');
  // The contract's own shape: one stable code, the rule responsible, the affected parameter, the safe facts as measured
  // input and the typed moves that remain. The old sentence is unchanged beside them.
  assert.deepEqual(Object.keys(stale.body), ['code', 'rule', 'parameters', 'faults', 'observed', 'passes', 'actions', 'error']);
  assert.equal(stale.body.rule, 'create_task.blueprint_revision');
  assert.deepEqual(stale.body.parameters, ['blueprintRevision']);
  assert.deepEqual([stale.body.observed.blueprint, stale.body.observed.requestedRevision, stale.body.observed.availableRevision], ['general', v1.revision, v2.revision]);
  assert.deepEqual(stale.body.passes, ['blueprint']);
  assert.deepEqual(stale.body.actions.map(action => action.type), ['retry', 'inspect', 'ask_owner']);
  assert.deepEqual(stale.body.actions[0].parameters, ['blueprintRevision']);
  assert.equal(stale.body.faults[0].code, 'revision_not_in_force');
  assert.doesNotMatch(stale.error.message, /Version (one|two) instructions/);
  assert.match(stale.error.message, new RegExp(`blueprintRevision ${v2.revision}`));
  // The remedy is the exact catalog revision or an authorized change, never dropping or swapping a required one.
  assert.match(stale.error.message, /exact catalog revision/);
  assert.match(stale.error.message, /explicitly authorized change/);
  assert.doesNotMatch(stale.error.message, /omit blueprintRevision|pin whatever this worker serves/);
  assert.equal(pod.store.list('scope').length, 1, 'a refused create writes no Task');

  // The same revision under the wrong id is the same refusal: the pair is what is checked, not the revision alone.
  const crossed = await refused(ids[2], { title: 'crossed pin', task: 'do the work', blueprint: 'general', blueprintRevision: source.current().blueprints.get('other').revision });
  assert.equal(crossed.body.code, 'blueprint_revision_mismatch');
  assert.equal(pod.store.list('scope').length, 1);

  // The revision in force is admitted and pins the published recipe; there is no substitution in either direction.
  const second = await create(ids[3], { title: 'pinned at v2', task: 'do the work', blueprint: 'general', blueprintRevision: v2.revision });
  const secondRow = pod.row(second.id);
  const secondPin = JSON.parse(secondRow.blueprint_snapshot);
  assert.equal(secondRow.blueprint_id, 'general');
  assert.notEqual(secondRow.blueprint_revision, firstRow.blueprint_revision);
  assert.deepEqual([secondPin.instructions.includes('Version two instructions.'), secondPin.profile.model], [true, 'fixture-fast']);
  assert.equal(secondPin.revision, secondRow.blueprint_revision);
  assert.equal(second.blueprint.catalogRevision, v2.revision);
  assert.equal(pod.store.list('scope').length, 2);

  // A replay of the first call answers the committed Task after its revision left the catalog - the receipt precedes any
  // re-resolution - and a different call against the same stale revision is still refused.
  const replayed = await create(ids[0], { title: 'pinned at v1', task: 'do the work', blueprint: 'general', blueprintRevision: v1.revision });
  assert.equal(replayed.id, first.id);
  assert.equal(pod.store.list('scope').length, 2);

  // Malformed and incomplete requests carry their own stable, actionable codes and write nothing.
  const malformed = await refused(ids[4], { title: 'bad revision', task: 'do the work', blueprint: 'general', blueprintRevision: 'v1' });
  assert.equal(malformed.body.code, 'invalid_blueprint_revision');
  const orphan = await refused(ids[5], { title: 'no blueprint', task: 'do the work', blueprintRevision: v2.revision });
  assert.equal(orphan.body.code, 'blueprint_revision_requires_blueprint');
  assert.equal(pod.store.list('scope').length, 2);

  // An id the catalog does not define keeps the existing unknown-Blueprint refusal: a revision cannot make it resolvable.
  const unknown = await refused(ids[6], { title: 'missing blueprint', task: 'do the work', blueprint: 'missing', blueprintRevision: v2.revision });
  assert.match(unknown.error.message, /Unknown work blueprint/);
  assert.equal(pod.store.list('scope').length, 2);

  // The resolved snapshot digest is never accepted as a catalog pin: a round-trip that used it is refused with the same
  // stable mismatch, while the persisted catalog revision round-trips to a new Task only while it is in force.
  const resolvedAsPin = await refused(ids[7], { title: 'resolved digest', task: 'do the work', blueprint: 'general', blueprintRevision: first.blueprint.revision });
  assert.equal(resolvedAsPin.body.code, 'blueprint_revision_mismatch');
  assert.equal(pod.store.list('scope').length, 2);

  assert.equal(source.current().revision, published.revision);
  // The two rows keep the recipes they were admitted with, and neither follows the catalog to the other's revision.
  assert.notEqual(pod.row(first.id).blueprint_revision, pod.row(second.id).blueprint_revision);
  assert.equal(JSON.parse(pod.row(first.id).blueprint_snapshot).instructions.includes('Version one instructions.'), true);
});

test('two Tasks under different Blueprints keep one agent identity and their own pinned tools, profile and workspace', { timeout: 60_000 }, async t => {
  // One agent, two Tasks, two Blueprints that differ in profile, tool set and workspace binding. Both are created before
  // the owner publishes an incompatible bundle, so dispatch is the only reader left and it must answer from each pin.
  const cfg = { mode: 'fixture', agentId: 'agent' };
  const { models, model } = await createWorkerModels(cfg, {}, ['fixture-deep', 'fixture-fast']);
  const gitopsDir = await mkdtemp(join(tmpdir(), 'manolo-pinning-concurrent-gitops-'));
  const dataDir = await mkdtemp(join(tmpdir(), 'manolo-pinning-concurrent-data-'));
  t.after(() => rm(gitopsDir, { recursive: true, force: true }));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const files = pinningBundleFiles({
    general: { repository: 'manolo' },
    other: { orchestrator: true, tools: ['create_task', 'report_progress', 'post_inbox', 'finish'] },
  });
  await writeFile(join(gitopsDir, 'IDENTITY.md'), files['IDENTITY.md']);
  await writeFile(join(gitopsDir, 'manifest.json'), files['manifest.json']);
  const source = openBlueprintSource({
    dataDir, gitopsDir, legacy: undefined,
    resolveProfiles: declared => resolveProfiles({ models, model, profiles: declared }),
  });
  source.importGitOps({ revision: null });
  const first = source.current();

  const deep = blueprintSnapshot(first.blueprints.get('general'));
  const fast = blueprintSnapshot(first.blueprints.get('other'));
  assert.deepEqual([deep.profile.model, fast.profile.model], ['fixture-deep', 'fixture-fast']);
  assert.deepEqual([deep.tools, fast.tools], [
    ['report_progress', 'post_inbox', 'finish'],
    ['create_task', 'report_progress', 'post_inbox', 'finish'],
  ]);
  assert.equal(deep.repository?.remote, 'https://github.com/lanquarden/manolo.git');
  assert.equal(fast.repository, undefined);
  assert.notEqual(deep.revision, fast.revision);

  // Every workspace request dispatch makes, so the two pins can be read as two bindings rather than two rows.
  const workspaces = [];
  const taskGit = {
    prepare: async (taskId, repository) => {
      workspaces.push({ kind: 'worktree', taskId, remote: repository?.remote });
      return { kind: 'worktree', path: `/tmp/pinned-${taskId}`, branch: 'task', baseSha: 'b'.repeat(40), expectedHead: 'a'.repeat(40) };
    },
    prepareScratch: async taskId => {
      workspaces.push({ kind: 'scratch', taskId });
      return { kind: 'scratch', path: `/tmp/pinned-${taskId}` };
    },
    prepareReview: async taskId => {
      workspaces.push({ kind: 'review', taskId });
      return { kind: 'worktree', path: `/tmp/pinned-${taskId}`, branch: 'review', baseSha: 'b'.repeat(40), expectedHead: 'a'.repeat(40) };
    },
    assertWorkspace: async () => {},
    checkFinish: async () => ({ ok: true, commit: 'a'.repeat(40), base: 'b'.repeat(40) }),
    cleanup: async () => ({ removed: false }),
  };

  const registry = createRegistry();
  const store = openTaskStore(new DatabaseSync(':memory:'));
  const tasks = installTasks(registry, {
    store, cfg, model, models, redact: text => text, taskGit,
    blueprints: () => source.current().blueprints,
    profiles: () => source.current().profiles,
    blueprintReason: id => source.unavailableReason(id),
    scopeOfTurn: () => ({ owner: 'owner', scope: 'scope' }), scopeOfOwner: owner => ({ owner, scope: 'scope' }),
  });
  const harness = await Harness.open(new MemoryStorage(), {
    models, registry, settings: () => ({ extensions: [], followUpMode: 'one-at-a-time', retry: { baseDelayMs: 1 } }),
  }, context);
  tasks.attach(harness);
  harness.resume();
  t.after(async () => { await harness.close(context); store.db.close(); });

  const file = (snapshot, title) => ({
    owner: 'owner', agent: 'agent', scope: 'scope', originTurnId: 'turn', title, input: 'fixture:finish',
    blueprint: { id: snapshot.id, revision: snapshot.revision }, blueprintSnapshot: snapshot, finishRequired: true,
    key: `create-${title}`, now: Date.now(),
  });
  const pinned = store.create(file(deep, 'deep work'));
  const other = store.create(file(fast, 'fast work'));

  // A publish that would change both recipes if either Task re-resolved. Neither may.
  source.publish({ revision: source.activeRevision(), files: publishedBundleFiles(files) });
  assert.deepEqual(
    [source.current().blueprints.get('general').profile.id, source.current().blueprints.get('other').profile.id],
    ['fast', 'deep'],
  );

  const claimedFirst = store.claim(Date.now());
  const claimedSecond = store.claim(Date.now());
  assert.deepEqual([claimedFirst.id, claimedSecond.id].sort(), [pinned.id, other.id].sort());
  const admitted = await Promise.all([tasks.dispatch(claimedFirst), tasks.dispatch(claimedSecond)]);
  assert.deepEqual(admitted.map(entry => entry.outcome), ['admitted', 'admitted']);

  const [firstDone, secondDone] = await Promise.all([terminal(store, pinned.id), terminal(store, other.id)]);
  // Each execution selected the profile its own pin holds, never the profile the catalog now serves for that id.
  assert.deepEqual([firstDone.outcome, secondDone.outcome], ['selected:fixture-deep:high', 'selected:fixture-fast:low']);
  // One agent identity, one owner, one scope: the Blueprint specialization never became a second principal.
  for (const id of [pinned.id, other.id]) {
    const row = store.task(id);
    assert.deepEqual([row.owner, row.agent, row.scope], ['owner', 'agent', 'scope']);
  }
  assert.deepEqual([firstDone.blueprint.id, secondDone.blueprint.id], ['general', 'other']);
  assert.notEqual(firstDone.blueprint.revision, secondDone.blueprint.revision);

  // Two workspace bindings, one per pin: the repository Blueprint asked for its repository, the other for scratch.
  const boundFirst = workspaces.find(entry => entry.taskId === pinned.id);
  const boundSecond = workspaces.find(entry => entry.taskId === other.id);
  assert.deepEqual([boundFirst.kind, boundSecond.kind], ['worktree', 'scratch']);
  assert.equal(boundFirst.remote, 'https://github.com/lanquarden/manolo.git');
  assert.notEqual(`/tmp/pinned-${pinned.id}`, `/tmp/pinned-${other.id}`);
  assert.equal(new Set(workspaces.map(entry => entry.taskId)).size, 2);
});

test('the create answer separates the catalog revision from the resolved snapshot digest, and only the catalog revision round-trips', async t => {
  const { source, files, models } = await pinningSource(t);
  const v1 = source.current().blueprints.get('general');
  const pod = await createTaskPod(t, {
    blueprints: () => source.current().blueprints,
    profiles: () => source.current().profiles,
    models,
    blueprintReason: id => source.unavailableReason(id),
  });
  const { tool, api } = createTaskTool(pod, ['rt-1', 'rt-2', 'rt-3', 'rt-4']);
  const create = async (callId, args) => JSON.parse((await tool.execute(args, api(callId), {})).output[0].text);

  const pinned = await create('rt-1', { title: 'requested', task: 'do the work', blueprint: 'general', blueprintRevision: v1.revision });
  const row = pod.row(pinned.id);
  const snapshot = JSON.parse(row.blueprint_snapshot);
  // Two distinct hashes, one on each side of the same answer: the recipe this worker validated, and the assignment digest
  // that also covers the resolved profile.
  assert.equal(pinned.blueprint.catalogRevision, v1.revision);
  assert.notEqual(pinned.blueprint.revision, pinned.blueprint.catalogRevision);
  assert.equal(pinned.blueprint.revision, row.blueprint_revision);
  assert.equal(snapshot.catalogRevision, v1.revision);
  assert.equal(snapshot.revision, row.blueprint_revision);
  // The sealed content still verifies, so the new field is inside the digest rather than alongside it.
  assert.equal(verifyBlueprintSnapshot(snapshot).revision, row.blueprint_revision);

  // The catalog revision round-trips to a new Task while it is in force.
  const roundTripped = await create('rt-2', { title: 'round trip', task: 'do the work', blueprint: 'general', blueprintRevision: pinned.blueprint.catalogRevision });
  assert.equal(roundTripped.blueprint.catalogRevision, v1.revision);
  assert.equal(JSON.parse(pod.row(roundTripped.id).blueprint_snapshot).catalogRevision, v1.revision);

  // The resolved digest never does: it is an assignment hash, not a catalog revision, and nothing here accepts it as one.
  await assert.rejects(
    () => tool.execute({ title: 'resolved digest', task: 'do the work', blueprint: 'general', blueprintRevision: pinned.blueprint.revision }, api('rt-3'), {}),
    error => JSON.parse(error.message).code === 'blueprint_revision_mismatch',
  );
  assert.equal(pod.store.list('scope').length, 2);

  // An unpinned create keeps the pre-existing seal exactly: no catalogRevision in the content, and the same verification.
  const unpinned = await create('rt-4', { title: 'unpinned', task: 'do the work', blueprint: 'general' });
  const unpinnedSnapshot = JSON.parse(pod.row(unpinned.id).blueprint_snapshot);
  assert.equal(Object.hasOwn(unpinnedSnapshot, 'catalogRevision'), false);
  assert.equal(unpinned.blueprint.catalogRevision, v1.revision);
  assert.notEqual(unpinned.blueprint.revision, unpinned.blueprint.catalogRevision);
  assert.equal(verifyBlueprintSnapshot(unpinnedSnapshot).revision, pod.row(unpinned.id).blueprint_revision);

  // The answer's second hash is metadata of the committed receipt, not a decoration applied after the write. Publishing an
  // incompatible bundle moves the catalog on, and a restart replaces the ledger handle and the Task module: the replay is
  // still the identical answer, and it writes no third Task.
  source.publish({ revision: source.activeRevision(), files: publishedBundleFiles(files) });
  pod.restart();
  const replayTool = pod.tasks.orchestrator.tools.find(entry => entry.name === 'create_task');
  const replayed = JSON.parse((await replayTool.execute(
    { title: 'requested', task: 'do the work', blueprint: 'general', blueprintRevision: v1.revision }, api('rt-1'), {},
  )).output[0].text);
  assert.deepEqual(replayed, pinned, 'a replay answers the receipt the create committed, including catalogRevision');
  assert.equal(pod.store.list('scope').length, 3, 'a replay never writes a fourth Task');

  // Older snapshots (no optional field) and tampered ones are still judged by the same rule.
  const older = sealBlueprintSnapshot({ ...blueprintSnapshot(v1), catalogRevision: undefined });
  assert.throws(() => verifyBlueprintSnapshot(older), /Invalid Blueprint snapshot/);
  const sealed = sealBlueprintSnapshot({ ...blueprintSnapshot(v1), catalogRevision: v1.revision });
  assert.equal(verifyBlueprintSnapshot(sealed).catalogRevision, v1.revision);
  assert.throws(() => verifyBlueprintSnapshot({ ...sealed, catalogRevision: '0'.repeat(64) }), /revision does not match/);
});

// The owner-authorized Task detail is the one read that reports a **requested** catalog revision. It is a fact of the
// sealed snapshot, so it exists only for a create that named one: an unpinned create and a legacy Blueprint report their
// resolved revision and nothing else, and no reader can mistake one hash for the other.
test('the Task detail reports a requested catalog revision beside the resolved digest, and infers one for nobody else', async t => {
  const { source, models } = await pinningSource(t);
  const v1 = source.current().blueprints.get('general');
  const pod = await createTaskPod(t, {
    blueprints: () => source.current().blueprints,
    profiles: () => source.current().profiles,
    models,
    blueprintReason: id => source.unavailableReason(id),
  });
  const { tool, api } = createTaskTool(pod, ['read-1', 'read-2']);
  const create = async (callId, args) => JSON.parse((await tool.execute(args, api(callId), {})).output[0].text);

  // A requested pin: the detail separates the two hashes and names the pinned profile values.
  const pinned = await create('read-1', { title: 'requested', task: 'do the work', blueprint: 'general', blueprintRevision: v1.revision });
  const pinnedDetail = pod.store.get('scope', pinned.id);
  assert.deepEqual(pinnedDetail.blueprint, {
    id: 'general', revision: pod.row(pinned.id).blueprint_revision, catalogRevision: v1.revision,
  });
  assert.notEqual(pinnedDetail.blueprint.revision, pinnedDetail.blueprint.catalogRevision);
  assert.deepEqual(pinnedDetail.profile, { id: 'deep', model: 'fixture-deep', thinkingLevel: 'high' });

  // An unpinned create answers with the catalog revision in force, but records none: the detail shows the resolved digest
  // alone rather than inferring a request from the answer metadata it never sealed.
  const unpinned = await create('read-2', { title: 'unpinned', task: 'do the work', blueprint: 'general' });
  assert.equal(unpinned.blueprint.catalogRevision, v1.revision, 'the create answer still names the catalog revision');
  const unpinnedDetail = pod.store.get('scope', unpinned.id);
  assert.deepEqual(unpinnedDetail.blueprint, { id: 'general', revision: unpinned.blueprint.revision });
  assert.equal(Object.hasOwn(unpinnedDetail.blueprint, 'catalogRevision'), false);

  // A legacy text Blueprint has no sealed snapshot at all: the row keeps the catalog revision as its revision and the
  // detail adds no second hash.
  const legacyRevision = createHash('sha256').update(JSON.stringify(['legacy', 'Legacy Task', 'Work locally.'])).digest('hex');
  const legacy = pod.store.create({
    owner: 'owner', agent: 'agent', scope: 'scope', originTurnId: 'turn', title: 'legacy', input: 'do the work',
    blueprint: { id: 'legacy', revision: legacyRevision }, finishRequired: true,
  });
  assert.deepEqual(pod.store.get('scope', legacy.id).blueprint, { id: 'legacy', revision: legacyRevision });

  // A row whose snapshot was tampered with carries no valid revision, so the detail drops it instead of printing it.
  pod.store.db.prepare('UPDATE task_ledger SET blueprint_snapshot=? WHERE id=?').run(
    JSON.stringify({ ...JSON.parse(pod.row(pinned.id).blueprint_snapshot), catalogRevision: 'not-a-content-hash' }), pinned.id,
  );
  assert.deepEqual(pod.store.get('scope', pinned.id).blueprint, { id: 'general', revision: pod.row(pinned.id).blueprint_revision });

  // The detail is the owner's scope alone: another scope sees no row, not a redacted one.
  assert.equal(pod.store.get('other-scope', pinned.id), undefined);
  assert.equal(pod.store.get('other-scope', legacy.id), undefined);
  // Nothing of the sealed recipe crossed any read: no instructions, tool names, files or paths.
  for (const detail of [pinnedDetail, unpinnedDetail]) {
    assert.doesNotMatch(JSON.stringify(detail), /Version one instructions|IDENTITY\.md|\/synthetic-private/);
  }
});

// A filesystem failure while reading the worker's own catalog is an operator fact, never a model-visible one. It must not
// travel through merely because it carries an error `code`: `EACCES`, `ENOTDIR` and `ENOENT` are exactly that, and their
// messages name the volume. Each is refused with the stable code, writes nothing, and echoes no path.
test('a filesystem failure while reading a catalog is refused safely and never echoed', async t => {
  const { source, models } = await pinningSource(t);
  const v1 = source.current().blueprints.get('general');
  const hidden = '/synthetic-private/blueprints/active.json';
  const fsError = code => Object.assign(new Error(`${code}: permission denied, open '${hidden}'`), {
    code, errno: -13, syscall: 'open', path: hidden,
  });
  // Readers that fail the way a volume does. The catalog is read per call, as the worker passes it, so one fault can be
  // switched on for a single call and off for the next.
  let blueprintFault;
  let profileFault;
  const pod = await createTaskPod(t, {
    blueprints: () => {
      if (blueprintFault) throw fsError(blueprintFault);
      return source.current().blueprints;
    },
    profiles: () => {
      if (profileFault) throw fsError(profileFault);
      return source.current().profiles;
    },
    models,
    blueprintReason: id => source.unavailableReason(id),
  });
  const { tool, api } = createTaskTool(pod, ['fs-1', 'fs-2', 'fs-3', 'fs-4', 'fs-5']);
  const refused = async (callId, args) => {
    try { await tool.execute(args, api(callId), {}); }
    catch (error) {
      const body = JSON.parse(error.message);
      assert.equal(body.code, 'blueprint_catalog_unavailable');
      assert.doesNotMatch(error.message, /synthetic-private|\/blueprints\/|permission denied|EACCES|ENOTDIR|ENOENT/);
      assert.equal(pod.store.list('scope').length, 0, 'a refused catalog read writes no Task');
      return body;
    }
    assert.fail('the create was expected to be refused');
  };
  for (const [index, code] of ['EACCES', 'ENOTDIR', 'ENOENT'].entries()) {
    blueprintFault = code;
    await refused(`fs-${index + 1}`, { title: `fault ${code}`, task: 'do the work', blueprint: 'general', blueprintRevision: v1.revision });
  }
  // The profile catalog is the same boundary and gets the same answer.
  blueprintFault = undefined;
  profileFault = 'EACCES';
  await refused('fs-4', { title: 'profile fault', task: 'do the work', blueprint: 'general', profile: 'deep' });
  // The refusal is not sticky and never substitutes: once the catalog is readable, the same exact pin is admitted.
  profileFault = undefined;
  const created = JSON.parse((await tool.execute(
    { title: 'healthy', task: 'do the work', blueprint: 'general', blueprintRevision: v1.revision }, api('fs-5'), {},
  )).output[0].text);
  assert.equal(created.blueprint.catalogRevision, v1.revision);
  assert.equal(pod.store.list('scope').length, 1);
});

// The real Pi boundary: the harness repairs and validates a model's arguments before execute(), so these cases go through a
// dispatched Task whose fixture model calls create_task, exactly as a model's tool call would.
test('the Pi boundary refuses a null or wrongly shaped pin and never echoes it, and a broken catalog stays safe', { timeout: 60_000 }, async t => {
  // `relay` lets the fixture model invoke create_task from inside a Task, which is the branch a real Orchestrator uses.
  const { source, models, model, dataDir } = await pinningSource(t, {
    relay: true,
    // The dispatched parent is an Orchestrator so create_task is one of its pinned tools, exactly as the tool authority
    // that reaches this boundary in production.
    bundles: { other: { orchestrator: true, tools: ['create_task', 'report_progress', 'post_inbox', 'finish'] } },
  });
  const first = source.current();
  const orchestrator = blueprintSnapshot(first.blueprints.get('other'));
  const general = first.blueprints.get('general');

  const registry = createRegistry();
  const store = openTaskStore(new DatabaseSync(':memory:'));
  const tasks = installTasks(registry, {
    store, cfg: { mode: 'fixture', relay: true, agentId: 'agent' }, model, models, redact: text => text,
    blueprints: () => source.current().blueprints,
    profiles: () => source.current().profiles,
    blueprintReason: id => source.unavailableReason(id),
    scopeOfTurn: () => ({ owner: 'owner', scope: 'scope' }), scopeOfOwner: owner => ({ owner, scope: 'scope' }),
  });
  const harness = await Harness.open(new MemoryStorage(), {
    models, registry, settings: () => ({ extensions: [], followUpMode: 'one-at-a-time', retry: { baseDelayMs: 1 } }),
  }, context);
  tasks.attach(harness);
  harness.resume();
  t.after(async () => { await harness.close(context); store.db.close(); });

  let outerSeq = 0;
  let innerSeq = 0;
  // One dispatched parent per case: the pinned Orchestrator blueprint is the tool authority, and its input is the directive
  // the fixture model turns into the tool call the harness repairs, validates and runs.
  const runOuter = async args => {
    const outer = store.create({
      owner: 'owner', agent: 'agent', scope: 'scope', originTurnId: 'turn', title: `outer-${++outerSeq}`,
      input: `fixture-tool:${JSON.stringify({ name: 'create_task', args })}`,
      blueprint: { id: orchestrator.id, revision: orchestrator.revision }, blueprintSnapshot: orchestrator, finishRequired: true,
      key: `outer-${outerSeq}`, now: Date.now(),
    });
    // An earlier case may have left its created child queued; drive whatever the scheduler claims first so this case's
    // parent is the one that runs next, exactly as one scheduler pass would.
    let claimed = store.claim(Date.now());
    for (let attempt = 0; claimed && claimed.id !== outer.id && attempt < 8; attempt += 1) {
      await tasks.dispatch(claimed).catch(() => {});
      claimed = store.claim(Date.now());
    }
    assert.equal(claimed?.id, outer.id);
    await tasks.dispatch(claimed);
    await terminal(store, outer.id);
    const transcript = await tasks.detailedTranscript(outer.id);
    return transcript.entries.flatMap(entry => entry.tools ?? []).find(entry => entry.name === 'create_task');
  };
  const inner = overrides => ({ title: `inner-${++innerSeq}`, task: 'synthetic work', blueprint: 'general', ...overrides });
  const children = () => store.list('scope').filter(row => row.title.startsWith('inner-'));
  // What the owner reads back: a refusal is projected as the facts it retained (`src/refusals.mjs`), and the model's JSON
  // is not repeated beside them. A record that is not exactly one of those contracts keeps the failed call's own text, so
  // every case below asserts on the projection rather than on a string the row happened to carry.
  const refused = row => {
    assert.equal(row.output, undefined, `the model’s JSON is not repeated in the owner’s row (${row.status})`);
    assert.ok(row.refusal, 'the refused call carries its retained facts');
    return row.refusal;
  };

  // null would be coerced by Pi to "property absent", which would silently pin the revision in force for a call that named
  // one as null. The repair boundary refuses it instead, with this tool's own code and no private argument echoed.
  const nil = await runOuter(inner({ blueprintRevision: null }));
  assert.equal(nil.status, 'error');
  assert.equal(refused(nil).code, 'invalid_blueprint_revision');
  // The refusal asks for the exact revision; it never suggests dropping or swapping the one the caller required.
  assert.match(refused(nil).error, /exact catalog revision/);
  assert.doesNotMatch(JSON.stringify(refused(nil)), /omit blueprintRevision|pin whatever this worker serves/);
  assert.deepEqual(children(), []);

  // A wrong-shaped or oversized value is refused before the schema can echo the call's whole private argument object.
  const shaped = await runOuter(inner({ blueprintRevision: { marker: 'synthetic-private-marker' } }));
  assert.equal(refused(shaped).code, 'invalid_blueprint_revision');
  assert.doesNotMatch(JSON.stringify(refused(shaped)), /synthetic-private-marker/);
  const oversized = await runOuter(inner({ blueprintRevision: '/synthetic-private/'.repeat(10) }));
  assert.equal(refused(oversized).code, 'invalid_blueprint_revision');
  assert.doesNotMatch(JSON.stringify(refused(oversized)), /synthetic-private/);
  assert.deepEqual(children(), []);

  // The exact pin is still admitted through the same boundary, and its answer carries both revisions.
  const exact = await runOuter(inner({ blueprintRevision: general.revision }));
  assert.equal(exact.status, 'ok');
  const exactAnswer = JSON.parse(exact.output);
  assert.equal(exactAnswer.blueprint.catalogRevision, general.revision);
  assert.notEqual(exactAnswer.blueprint.revision, general.revision);
  const [child] = children();
  assert.equal(JSON.parse(store.task(child.id).blueprint_snapshot).catalogRevision, general.revision);

  // A cooling profile is refused with the cooldown sentence and the profiles that are open, read from the live catalog.
  store.profiles.cool({ profileId: 'deep', reason: 'probe', until: Date.now() + 60_000, now: Date.now() });
  const cooling = await runOuter(inner({}));
  assert.equal(cooling.status, 'error');
  assert.equal(refused(cooling).code, 'profile_cooling');
  assert.match(refused(cooling).error, /cooling down/);
  assert.match(refused(cooling).error, /Profiles that are not cooling: fast/);
  assert.doesNotMatch(JSON.stringify(refused(cooling)), /profiles\.values is not a function/);
  assert.equal(children().length, 1);

  // A catalog this worker cannot read is a worker fault whose own message names the volume and the offline repair. The model
  // is shown a stable code instead, with no local path.
  await rm(join(dataDir, 'blueprints', 'revisions', source.activeRevision(), 'manifest.json'));
  const broken = await runOuter(inner({ blueprintRevision: general.revision }));
  assert.equal(broken.status, 'error');
  assert.equal(refused(broken).code, 'blueprint_catalog_unavailable');
  assert.doesNotMatch(JSON.stringify(refused(broken)), new RegExp(dataDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.doesNotMatch(JSON.stringify(refused(broken)), /active\.json|publish the bundle again|offline owner action/);
  assert.equal(children().length, 1);
});
