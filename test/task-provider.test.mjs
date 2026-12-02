import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { createWorkerModels, resolveProfiles } from '../src/worker-runtime.mjs';
import { installTasks, TaskWorkspace } from '../src/task-tools.mjs';
import { openTaskGit } from '../src/task-git.mjs';
import { blueprintSnapshot, loadWorkBlueprints, sealBlueprintSnapshot, verifyBlueprintSnapshot } from '../src/work-blueprints.mjs';
import { openTaskStore } from '../src/task-store.mjs';

const durable = name => import(pathToFileURL(join(import.meta.dirname, `../node_modules/@earendil-works/pi-durable/dist/${name}`)));
const { BACKGROUND_CONTEXT: context } = await import(pathToFileURL(join(import.meta.dirname, '../node_modules/@earendil-works/chord/dist/context/index.js')));
const { AgentDoc, configure, createRegistry, defineDocFamily, defineExtension, defineTool, Harness } = await durable('index.js');
const { MemoryStorage } = await durable('storage/memory.js');

// The pinned assignment reaches the model request (design §3 "Create-time verification", §10). These two cases used to be
// driven through the relay's dispatch route; the dispatch is the pod's own now, so the driver is the ledger row and the real
// `installTasks`, with a real Pi harness and a fixture model. Nothing is asserted about a transport: the subject is that the
// snapshot a Task was created with is what the child's conversation is configured with, however the manifest has moved since.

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

// A Task row is the assignment now: create it, claim it, and let the pod's own `dispatch` start the child.
async function startTask(store, tasks, { title, input, snapshot }) {
  const assignment = store.create({
    owner: 'owner', agent: 'agent', scope: 'scope', originTurnId: 'turn', title, input,
    blueprint: snapshot && { id: snapshot.id, revision: snapshot.revision }, blueprintSnapshot: snapshot, finishRequired: true,
  });
  const claimed = store.claim(Date.now());
  assert.equal(claimed.id, assignment.id);
  const dispatched = await tasks.dispatch(claimed);
  return { assignment, claimed, outcome: dispatched.outcome };
}

test('the selected profile reaches the model request and explicitly listed deferred tools are callable', async t => {
  // `relay` is set only because the fixture model refuses to call a tool that is not one of the work-session names unless a
  // relay is configured; nothing in the pod's Task path reads it any more, and no request leaves this process.
  const cfg = { mode: 'fixture', agentId: 'agent', relay: 'http://in-process.invalid' };
  const { models, model } = await createWorkerModels(cfg, {}, ['fixture-deep']);
  const deep = { id: 'deep', description: 'Fixture model', model: 'fixture-deep', thinkingLevel: 'high' };
  const profiles = resolveProfiles({ models, model, profiles: new Map([['deep', deep]]) });
  let deferredCalled = false;
  const deferred = defineExtension({
    name: 'deferred-fixture',
    tools: [defineTool({
      name: 'deferred_fixture', deferred: true, callers: ['model'], replay: 'safe', description: 'Deferred test tool',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => { deferredCalled = true; return { output: [{ type: 'text', text: 'Called' }] }; },
    })],
  });
  const registry = createRegistry();
  registry.install(deferred);
  const store = openTaskStore(new DatabaseSync(':memory:'));
  const tasks = installTasks(registry, {
    store, cfg, model, models, profiles, redact: text => text,
    scopeOfTurn: () => ({ owner: 'owner', scope: 'scope' }), scopeOfOwner: owner => ({ owner, scope: 'scope' }),
  });
  const harness = await Harness.open(new MemoryStorage(), {
    models, registry,
    settings: () => ({ extensions: [deferred], followUpMode: 'one-at-a-time', retry: { baseDelayMs: 1 } }),
  }, context);
  tasks.attach(harness);
  harness.resume();
  t.after(async () => { await harness.close(context); store.db.close(); });
  try {
    const snapshot = sealBlueprintSnapshot({
      id: 'general', role: 'task', description: 'probe', instructions: 'probe', profile: deep,
      tools: ['deferred_fixture', 'report_progress', 'post_inbox', 'finish'], files: [],
    });
    // The pinned provider and reasoning level are what the child's request carries, and the fixture model reports them back
    // in the finish summary the Task records.
    const pinned = await startTask(store, tasks, { title: 'probe', input: 'fixture:finish', snapshot });
    assert.equal(pinned.outcome, 'admitted');
    const finished = await terminal(store, pinned.assignment.id);
    assert.deepEqual([finished.status, finished.outcome], ['done', 'selected:fixture-deep:high']);

    // A deferred tool named by the Blueprint is actually offered through `modelTools`, so the model can call it. The Task
    // still has to complete through `finish`; the summary it records is the child's own text, which the fixture model writes.
    const tool = await startTask(store, tasks, { title: 'deferred', input: 'fixture-tool:{"name":"deferred_fixture","args":{}}', snapshot });
    assert.equal(tool.outcome, 'admitted');
    const toolDone = await terminal(store, tool.assignment.id);
    assert.deepEqual([toolDone.status, toolDone.outcome, deferredCalled], ['done', 'Fixture tool succeeded', true]);
    // A pinned provider identity that does not match the reachable catalog is refused, not substituted: the Task is blocked
    // with the reason and nothing is run under a different model.
    const mismatched = sealBlueprintSnapshot({
      id: 'general', role: 'task', description: 'probe', instructions: 'probe',
      profile: { id: 'deep', description: 'Other provider', provider: 'another-provider', model: 'fixture-deep', thinkingLevel: 'high' },
      tools: ['report_progress', 'post_inbox', 'finish'], files: [],
    });
    const bad = await startTask(store, tasks, { title: 'mismatch', input: 'fixture:finish', snapshot: mismatched });
    assert.equal(bad.outcome, 'blocked');
    const blocked = store.get('scope', bad.assignment.id);
    assert.deepEqual([blocked.status, blocked.blocked], ['running', 'The pinned model profile is temporarily unavailable on this worker. Restore it; the same assignment will resume.']);
    assert.equal(store.meta(bad.assignment.id).submissionId, null, 'no child was admitted under a substituted profile');
  } finally {
    globalThis.fetch = undefined;
  }
});

test('create_task pins opt-in global guidance and dispatch uses that revision and the Task checkout', async t => {
  const root = await mkdtemp(join(tmpdir(), 'manolo-task-context-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const skill = '.pi/skills/collision/SKILL.md';
  await mkdir(join(repo, '.pi/skills/collision'), { recursive: true });
  await writeFile(join(repo, skill), 'Skill from the Task checkout');
  const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
  git('init', '-b', 'main');
  git('add', skill);
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'base');
  await writeFile(join(root, 'IDENTITY.md'), 'Task Blueprint marker.');
  const tools = ['read', 'report_progress', 'post_inbox', 'finish'];
  const recipe = { description: 'Test Task', files: ['IDENTITY.md'], tools };
  await writeFile(join(root, 'manifest.json'), JSON.stringify({
    version: 1,
    repositories: { repo: { remote: repo, base: 'main' } },
    blueprints: { opted: { ...recipe, repository: 'repo', globalContext: true }, plain: { ...recipe, globalContext: false } },
  }));
  const { blueprints } = loadWorkBlueprints(undefined, { dir: root });
  const cfg = { mode: 'fixture', agentId: 'agent', relay: 'http://in-process.invalid', workspaceDir: root };
  const { models, model } = await createWorkerModels(cfg, {});
  const registry = createRegistry();
  const reading = defineExtension({ name: 'fixture-reading', tools: [defineTool({
    name: 'read', callers: ['model'], replay: 'safe', description: 'Fixture read tool',
    parameters: { type: 'object', properties: {} }, execute: async () => ({ output: [] }),
  })] });
  registry.install(reading);
  const store = openTaskStore(new DatabaseSync(':memory:'));
  const taskGit = openTaskGit({ dataDir: join(root, 'data') });
  const Turns = defineDocFamily({ kind: 'test.turns', scope: 'session', version: 1, family: true, initial: () => ({}) });
  const original = 'a'.repeat(64);
  const latest = 'b'.repeat(64);
  let active = original;
  let activeReads = 0;
  const reads = [];
  let oldBundleAvailable = false;
  let now = Date.now();
  const tasks = installTasks(registry, {
    store, cfg, model, models, Turns, blueprints, taskGit, now: () => now, redact: text => text,
    scopeOfTurn: () => ({ owner: 'owner', scope: 'scope' }),
    activeGlobalContext: async () => { activeReads++; return active; },
    readGlobalContext: async args => {
      reads.push(args);
      if (args.revision === original && !oldBundleAvailable) throw new Error('test bundle missing');
      if (args.revision === latest) return 'Latest global context must not reach the original Task.';
      return `Pinned pod guidance. ${await readFile(join(args.workspaceDir, skill), 'utf8')}`;
    },
  });
  const harness = await Harness.open(new MemoryStorage(), { models, registry, settings: () => ({ extensions: [reading] }) }, context);
  tasks.attach(harness);
  harness.resume();
  t.after(async () => { await harness.close(context); store.db.close(); });
  const parentId = await harness.commit(async tx => {
    const { id } = await tx.createConversation({ ownership: { kind: 'ownerless' } });
    await configure(tx, id, { model, extensions: { add: [tasks.orchestrator] } });
    return id;
  }, context);
  const parent = await harness.conversation(parentId, context);
  const create = async (title, blueprint) => {
    const requestId = `create-${title}`;
    const id = await harness.commit(async tx => {
      const submissionId = await parent.admit(tx, {
        type: 'input', requestId,
        content: `fixture-tool:${JSON.stringify({ name: 'create_task', args: { title, task: 'fixture:finish', blueprint } })}`,
      });
      Object.assign(await tx.doc(Turns, requestId, null), { conversationId: parentId, submissionId, workSessions: true });
      return submissionId;
    }, context);
    const submission = await harness.submission(id, context);
    await submission.wait(context);
    return store.list('scope').find(task => task.title === title);
  };
  const assignment = await create('pinned', 'opted');
  const stored = store.task(assignment.id);
  const snapshot = verifyBlueprintSnapshot(JSON.parse(stored.blueprint_snapshot));
  assert.equal(snapshot.revision, stored.blueprint_revision);
  assert.equal(snapshot.globalContextRevision, original);
  const claimed = store.claim(now);
  assert.equal(claimed.id, assignment.id);

  active = undefined;
  assert.equal(await create('resolver unavailable', 'opted'), undefined, 'no Task was created with an invalid pin');
  active = null;
  const empty = await create('empty context', 'opted');
  assert.equal(Object.hasOwn(verifyBlueprintSnapshot(JSON.parse(store.task(empty.id).blueprint_snapshot)), 'globalContextRevision'), false);
  active = latest;
  assert.equal((await tasks.dispatch(claimed)).outcome, 'blocked');
  assert.match(store.get('scope', assignment.id).blocked, /pinned pod global context revision is unavailable/);
  assert.equal(store.meta(assignment.id).submissionId, null);
  assert.deepEqual(reads.map(read => read.revision), [original]);

  oldBundleAvailable = true;
  now += 60_001;
  const [retry] = store.dueIntents(now);
  assert.equal(retry.execution_id, claimed.execution_id);
  assert.equal((await tasks.dispatch(retry)).outcome, 'admitted');
  const readInstructions = async id => {
    // The ledger stores the admission ID as text; MemoryStorage addresses it by number.
    const submission = await harness.submission(Number(store.meta(id).submissionId), context);
    const { conversationId } = await submission.wait(context);
    return {
      agent: await harness.snapshot(AgentDoc, conversationId, context),
      workspace: await harness.snapshot(TaskWorkspace, conversationId, context),
    };
  };
  const { agent, workspace } = await readInstructions(assignment.id);
  assert.deepEqual(reads, Array(2).fill({ revision: original, workspaceDir: workspace.path, tools }));
  assert.notEqual(workspace.path, repo, 'skill lookup used the Task checkout, not the source repository');
  assert.deepEqual(agent.modelTools, tools);
  assert.match(agent.instructions, /executing one durable Task[\s\S]*Task Blueprint marker[\s\S]*Pinned pod guidance\. Skill from the Task checkout/);
  // The admitted child carries the common routing text as well as its Blueprint: the composition this Task really
  // received is what the model request sees.
  assert.match(agent.instructions, /post_inbox kind "report" by default/);
  assert.match(agent.instructions, /post_inbox kind "question" and wait instead of guessing/);
  assert.doesNotMatch(agent.instructions, /Latest global context/);
  assert.equal((await terminal(store, assignment.id)).status, 'done');

  const plain = await create('plain', 'plain');
  assert.deepEqual(JSON.parse(store.task(plain.id).blueprint_snapshot), blueprintSnapshot(blueprints.get('plain')));
  for (const task of [empty, plain]) {
    const row = store.claim(now);
    assert.equal(row.id, task.id);
    assert.equal((await tasks.dispatch(row)).outcome, 'admitted');
    assert.doesNotMatch((await readInstructions(task.id)).agent.instructions, /pod guidance|pod global context/);
    assert.equal((await terminal(store, task.id)).status, 'done');
  }
  assert.equal(reads.length, 2);
  assert.equal(activeReads, 3, 'dispatch and non-opted-in creation do not read the active revision');
  const newAssignment = await create('new context', 'opted');
  assert.equal(verifyBlueprintSnapshot(JSON.parse(store.task(newAssignment.id).blueprint_snapshot)).globalContextRevision, latest);
});

test('a saved snapshot keeps its pinned provider, model, reasoning, tools, and text after the manifest profile changes', async t => {
  const cfg = { mode: 'fixture', agentId: 'agent' };
  const { models, model } = await createWorkerModels(cfg, {}, ['fixture-deep', 'fixture-alt']);
  const registry = createRegistry();
  // No current manifest at all: no blueprints and no profiles are configured on this worker.
  const store = openTaskStore(new DatabaseSync(':memory:'));
  const tasks = installTasks(registry, {
    store, cfg, model, models, profiles: new Map(), blueprints: new Map(), redact: text => text,
    scopeOfTurn: () => ({ owner: 'owner', scope: 'scope' }), scopeOfOwner: owner => ({ owner, scope: 'scope' }),
  });
  const harness = await Harness.open(new MemoryStorage(), {
    models, registry, settings: () => ({ extensions: [], followUpMode: 'one-at-a-time', retry: { baseDelayMs: 1 } }),
  }, context);
  tasks.attach(harness);
  harness.resume();
  t.after(async () => { await harness.close(context); store.db.close(); });
  const pinned = sealBlueprintSnapshot({
    id: 'general', role: 'task', description: 'saved recipe', instructions: 'saved instructions',
    profile: { id: 'deep', description: 'Saved profile', provider: 'manolo-fixture', model: 'fixture-deep', thinkingLevel: 'high' },
    tools: ['report_progress', 'post_inbox', 'finish'], files: [],
  });
  try {
    for (const label of ['removed profile', 're-pointed alias']) {
      const { assignment, outcome } = await startTask(store, tasks, { title: label, input: 'fixture:finish', snapshot: pinned });
      assert.equal(outcome, 'admitted');
      assert.equal((await terminal(store, assignment.id)).outcome, 'selected:fixture-deep:high', label);
    }

    // An edited alias for the same profile id must not redirect an already-pinned Task: the snapshot carries the values.
    const alias = new Map([['deep', { id: 'deep', description: 'Now cheap', model: { provider: 'manolo-fixture', modelId: 'fixture-alt' }, thinkingLevel: 'low' }]]);
    const retargeted = installTasks(createRegistry(), {
      store, cfg, model, models, profiles: alias, blueprints: new Map(), redact: text => text,
      scopeOfTurn: () => ({ owner: 'owner', scope: 'scope' }), scopeOfOwner: owner => ({ owner, scope: 'scope' }),
    });
    retargeted.attach(harness);
    const { assignment, outcome } = await startTask(store, retargeted, { title: 'edited alias', input: 'fixture:finish', snapshot: pinned });
    assert.equal(outcome, 'admitted');
    assert.equal((await terminal(store, assignment.id)).outcome, 'selected:fixture-deep:high');
  } finally {
    globalThis.fetch = undefined;
  }
});
