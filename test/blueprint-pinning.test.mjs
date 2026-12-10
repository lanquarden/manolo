import assert from 'node:assert/strict';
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
import { sealBlueprintSnapshot } from '../src/work-blueprints.mjs';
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
  // longer serves. The replay is the same operation, so it answers what the ledger committed instead of resolving again.
  catalog = new Map();
  const replay = JSON.parse((await tool.execute({ ...args }, api, {})).output[0].text);
  assert.equal(replay.id, created.id);
  assert.equal(pod.store.list(pod.scope).length, 1, 'a replay never writes a second Task');
  // A different call is still a new operation, and it fails closed on the Blueprint that is no longer there.
  await assert.rejects(() => tool.execute({ ...args }, { ...api, taskId: 'create-call-2' }, {}), /Unknown work blueprint/);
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
