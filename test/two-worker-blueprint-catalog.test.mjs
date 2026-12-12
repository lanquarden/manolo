import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { turnHeaders, workerEnv } from '../fixtures/admission.mjs';

// Two real workers with incompatible Blueprint catalogs, driven through their own HTTP surfaces. What this file proves,
// in the issue's own terms:
//
//   * the same Blueprint id is a different recipe on each worker - its own instruction text, profile and tool list - and a
//     Task filed on one worker pins that worker's catalog revision, never the other's;
//   * a filing that names the other worker's revision is refused with `blueprint_revision_mismatch` and the two revisions it
//     compared, and nothing is written: no Task row, no workspace, no substitution;
//   * after an owner publishes a new revision through the owner API, a filing that still names the old revision is refused
//     the same way, while the replay of the original filing answers the exact receipt it committed - the same Task, the same
//     ids and the same pinned facts - and writes no second Task. That replay is the worker's admission of the same filing
//     (the same turn ID and text), so Pi answers the recorded turn and no model request or tool call runs again; the
//     tool-call-level receipt (one Pi tool call re-executed) is the in-process case in `test/blueprint-pinning.test.mjs`,
//     and this file adds the externally visible half.
//   * the Task that was pinned before the publish still executes the recipe it pinned: its own profile values, and its own
//     Blueprint instructions read at admission, not the newer bundle;
//   * two concurrent Tasks created from one identity under two Blueprints keep that one identity while their tool sets and
//     their workspaces stay separate, proven by the same scripted `bash` call being unavailable in one Task and writing a
//     file into the other Task's own workspace.
//
// Nothing here is a mock of a decision: both processes are `src/worker.mjs` in fixture mode with their own volumes and
// their own GitOps bundles, the Tasks are filed by Pi's real `create_task` call inside a real Conversation turn, the publish
// is the owner's `PUT /v1/blueprints`, and every pin is read back from the worker's own Task ledger. The fixture's relay
// URL is a loopback listener that only satisfies the worker's own configuration check for model-scripted tool calls; no
// request in these cases reaches it.

const workerPath = fileURLToPath(new URL('../src/worker.mjs', import.meta.url));
const token = 'fixture-two-worker-blueprint-token';
const owner = 'owner';
const derive = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const sessionKey = agent => derive('web-session', owner, agent);
const scopedTurn = (agent, clientId) => derive('web', owner, agent, clientId);

// Markers only the bundle that defines them can render, so "which recipe ran" is a fact of the text and not an inference.
const ALPHA_V1 = 'ALPHA-IDENTITY-VERSION-ONE';
const ALPHA_V2 = 'ALPHA-IDENTITY-VERSION-TWO';
const BETA_ONLY = 'BETA-ONLY-IDENTITY';

async function until(check, label, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(25);
  }
  assert.fail(`Timed out: ${label}`);
}

async function tempDir(t, prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}

// A GitOps bundle directory, written out exactly as an operator's checked-in bundle is. Files are named per bundle so the
// two workers cannot accidentally share one.
async function bundle(t, prefix, files) {
  const dir = await tempDir(t, prefix);
  for (const [name, text] of Object.entries(files)) {
    await writeFile(join(dir, name), text);
  }
  return dir;
}

async function startWorker(t, { agent, dataDir, gitopsDir }) {
  const child = spawn(process.execPath, [workerPath], {
    env: {
      MANOLO_DATA_DIR: dataDir, MANOLO_MODE: 'fixture', MANOLO_AGENT_ID: agent, MANOLO_AGENT_TOKEN: token,
      MANOLO_BLUEPRINTS_DIR: gitopsDir, PORT: '0',
      // Model-scripted tool calls (`fixture-tool:`) are admitted only on a worker configured with a loopback relay. The
      // listener below answers nothing, and every call this file scripted is a real tool of the worker itself.
      MANOLO_RELAY_URL: relay, MANOLO_FIXTURE_TOOLS: '1', MANOLO_FIXTURE_INSPECT_SETUP: '1',
      ...workerEnv(),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  let log = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { log += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { log += chunk; });
  const closed = once(child, 'close');
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
    await closed;
  };
  t.after(stop);
  const base = await until(() => {
    assert.equal(child.exitCode, null, log);
    const port = /Manolo worker listening on (\d+)/.exec(log)?.[1];
    return port && `http://127.0.0.1:${port}`;
  }, `worker ${agent} listener`);
  return {
    agent, base, log: () => log,
    // The owner a relay would have asserted, and this worker's own bearer token: the same pair every owner route reads.
    async call(path, { method = 'GET', body } = {}) {
      const response = await fetch(`${base}${path}`, {
        method, signal: AbortSignal.timeout(30_000),
        headers: {
          authorization: `Bearer ${token}`, 'x-manolo-owner': owner,
          ...(body !== undefined && { 'content-type': 'application/json' }),
        },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: await response.json() };
    },
    // A Conversation turn admitted exactly as the relay admits one, and the settled read of it.
    async filing(clientId, args, { workSessions = true } = {}) {
      const text = `fixture-tool:${JSON.stringify({ name: 'create_task', args })}`;
      const scoped = scopedTurn(agent, clientId);
      const response = await fetch(`${base}/v1/turns/${scoped}`, {
        method: 'PUT', signal: AbortSignal.timeout(30_000),
        headers: {
          authorization: `Bearer ${token}`, 'content-type': 'application/json',
          ...turnHeaders({ turn: scoped, owner, agent, input: text }),
        },
        body: JSON.stringify({ sessionId: sessionKey(agent), text, clientId, workSessions }),
      });
      // 202 for a new admission, 200 for the replay of one this worker already recorded. The body is the same receipt.
      const body = await response.clone().text();
      assert.ok([200, 202].includes(response.status), body);
      assert.equal(JSON.parse(body).status, response.status === 200 ? 'done' : 'pending', body);
      return { text, scoped };
    },
    async settledTurn(clientId) {
      return until(async () => {
        const { status, body } = await this.call(`/v1/turns/${clientId}`);
        assert.equal(status, 200, JSON.stringify(body));
        return body.status !== 'pending' && body;
      }, `settled turn ${clientId}`);
    },
    async task(id) {
      const { status, body } = await this.call(`/v1/tasks/${id}`);
      assert.equal(status, 200, JSON.stringify(body));
      return body.task;
    },
    async detail(id) {
      const { status, body } = await this.call(`/v1/tasks/${id}?details=1`);
      assert.equal(status, 200, JSON.stringify(body));
      return body;
    },
    async blueprints() {
      const { status, body } = await this.call('/v1/blueprints');
      assert.equal(status, 200, JSON.stringify(body));
      return body;
    },
    ledger() {
      return new DatabaseSync(join(dataDir, 'harness.sqlite'), { readOnly: true });
    },
    workspaces() {
      const dir = join(dataDir, 'task-workspaces');
      return existsSync(dir) ? readdir(dir) : Promise.resolve([]);
    },
    dataDir,
    workspaceFile(taskId, name) {
      return join(dataDir, 'task-workspaces', taskId, name);
    },
    workspaceMeta(taskId) {
      return join(dataDir, 'task-worktrees', `${taskId}.json`);
    },
    // The exact instructions this worker configured the child's own conversation with, read from the durable ledger the
    // fixture provider was served from - not from the bundle, so a re-resolved recipe would show up here.
    childPrompt(taskId) {
      const db = new DatabaseSync(join(dataDir, 'harness.sqlite'), { readOnly: true });
      try {
        const row = db.prepare('SELECT task_session_id FROM task_ledger WHERE id=?').get(taskId);
        assert.ok(row?.task_session_id, `the Task has a bound session: ${JSON.stringify(row)}`);
        const revision = db.prepare(`SELECT r.content FROM document_revisions r JOIN documents d ON d.id = r.document_id
          WHERE d.kind = ? AND d.owner_id = ? ORDER BY r.seq DESC LIMIT 1`)
          .get(JSON.stringify('pi.agent'), Number(row.task_session_id));
        assert.ok(revision?.content, 'the child conversation has its configured agent document');
        const configured = JSON.parse(revision.content);
        return { instructions: configured.instructions, tools: configured.tools, model: configured.model, thinkingLevel: configured.thinkingLevel };
      } finally { db.close(); }
    },
  };
}

// The refusal an owner can read: `create_task`'s refusal is persisted as the result's one error diagnostic, and the settled
// turn projects the result text verbatim. The contract is JSON so this reads the stable code and the measured facts.
function refusalOf(tool) {
  assert.ok(tool, 'the turn has a create_task row');
  assert.equal(tool.status, 'error', `the create was expected to be refused: ${tool.output}`);
  const match = /^<harness>\n\[error\] (\{[\s\S]*\})\n<\/harness>$/.exec(tool.output ?? '');
  assert.ok(match, `the refused call's facts are the result text: ${tool.output}`);
  return JSON.parse(match[1]);
}

const createTaskTool = turn => {
  const tool = turn.tools?.find(entry => entry.name === 'create_task');
  assert.ok(tool, `the turn carries its create_task call: ${JSON.stringify(turn.tools)}`);
  return tool;
};

const answerOf = turn => JSON.parse(createTaskTool(turn).output);
const toolCalls = detail => detail.entries.flatMap(entry => entry.tools ?? []);

// One loopback listener for the whole file: it exists only so the fixture's model-scripted tool calls have the configured
// relay the worker requires, and every scenario below talks to a worker's own tool.
let relay;
let relayServer;
test.before(async () => {
  relayServer = createServer((request, response) => response.writeHead(404, { 'content-type': 'application/json' }).end('{}'));
  relayServer.listen(0, '127.0.0.1');
  await once(relayServer, 'listening');
  relay = `http://127.0.0.1:${relayServer.address().port}`;
});
test.after(() => relayServer?.close());

// Worker A's catalog: two Blueprints with different profiles, instruction files and tool lists.
const alphaManifest = () => JSON.stringify({
  version: 1,
  profiles: {
    deep: { description: 'Deep reasoning', model: 'fixture-deep', thinkingLevel: 'high' },
    fast: { description: 'Fast reasoning', model: 'fixture-fast', thinkingLevel: 'low' },
  },
  blueprints: {
    general: {
      description: 'Generic Task', role: 'task', profile: 'deep', files: ['IDENTITY.md'],
      tools: ['report_progress', 'post_inbox', 'finish'],
    },
    wide: {
      description: 'Wide Task', role: 'task', profile: 'fast', files: ['WIDE.md'],
      tools: ['bash', 'read', 'report_progress', 'post_inbox', 'finish'],
    },
  },
});
const alphaBundleFiles = marker => ({
  'IDENTITY.md': `${marker} instructions for the generic Task.\n`,
  'WIDE.md': 'WIDE instructions for the repository-shaped Task.\n',
  'manifest.json': alphaManifest(),
});
// The owner's published revision: the same two Blueprint ids, a different recipe for `general` - instruction text, profile
// and tools all move - and `wide` untouched, so the change is attributable to one Blueprint.
const alphaPublishedFiles = files => {
  const manifest = JSON.parse(files['manifest.json']);
  manifest.blueprints.general = {
    ...manifest.blueprints.general, profile: 'fast', tools: ['read', 'report_progress', 'post_inbox', 'finish'],
  };
  return { ...files, 'IDENTITY.md': `${ALPHA_V2} instructions for the generic Task.\n`, 'manifest.json': JSON.stringify(manifest) };
};

// Worker B's catalog: the same Blueprint id `general` is a different recipe on every axis the issue names, and `wide` does
// not exist there at all.
const betaBundleFiles = () => ({
  'BETA.md': `${BETA_ONLY} instructions for the generic Task.\n`,
  'manifest.json': JSON.stringify({
    version: 1,
    profiles: { only: { description: 'Beta reasoner', model: 'fixture-fast', thinkingLevel: 'low' } },
    blueprints: {
      general: {
        description: 'Beta generic Task', role: 'task', profile: 'only', files: ['BETA.md'],
        tools: ['read', 'report_progress', 'post_inbox', 'finish'],
      },
    },
  }),
});

async function alphaWorker(t, options = {}) {
  const dataDir = await tempDir(t, 'manolo-two-worker-alpha-data-');
  const gitopsDir = await bundle(t, 'manolo-two-worker-alpha-gitops-', alphaBundleFiles(ALPHA_V1));
  return startWorker(t, { agent: 'alpha-worker', dataDir, gitopsDir, ...options });
}

async function betaWorker(t) {
  const dataDir = await tempDir(t, 'manolo-two-worker-beta-data-');
  const gitopsDir = await bundle(t, 'manolo-two-worker-beta-gitops-', betaBundleFiles());
  return startWorker(t, { agent: 'beta-worker', dataDir, gitopsDir });
}

test('the same Blueprint id is a different recipe on each worker, and the other catalog\'s revision is refused without writing anything', { timeout: 120_000 }, async t => {
  const alpha = await alphaWorker(t);
  const beta = await betaWorker(t);

  // A Task filed on the alpha worker pins that worker's own catalog revision, profile and instruction text.
  await alpha.filing('alpha-general', { title: 'Alpha general', task: 'fixture:finish', blueprint: 'general' });
  const alphaTurn = await alpha.settledTurn('alpha-general');
  const alphaCreated = answerOf(alphaTurn);
  const alphaCatalogRevision = alphaCreated.blueprint.catalogRevision;
  assert.match(alphaCatalogRevision, /^[a-f0-9]{64}$/);
  assert.deepEqual(alphaCreated.blueprint.id, 'general');
  assert.deepEqual(alphaCreated.profile, { id: 'deep', model: 'fixture-deep', thinkingLevel: 'high' });
  const alphaTask = await until(async () => (await alpha.task(alphaCreated.id)).status === 'done' && alpha.task(alphaCreated.id),
    'alpha Task settles');
  assert.equal(alphaTask.outcome, 'selected:fixture-deep:high', 'the alpha pin ran the alpha profile');

  // The same id on the beta worker is a different recipe: its own catalog revision, profile and text.
  await beta.filing('beta-own', { title: 'Beta general', task: 'fixture:finish', blueprint: 'general' });
  const betaTurn = await beta.settledTurn('beta-own');
  const betaCreated = answerOf(betaTurn);
  const betaCatalogRevision = betaCreated.blueprint.catalogRevision;
  assert.match(betaCatalogRevision, /^[a-f0-9]{64}$/);
  assert.notEqual(betaCatalogRevision, alphaCatalogRevision, 'two catalogs, two revisions for one Blueprint id');
  assert.deepEqual(betaCreated.profile, { id: 'only', model: 'fixture-fast', thinkingLevel: 'low' });
  const betaTask = await until(async () => (await beta.task(betaCreated.id)).status === 'done' && beta.task(betaCreated.id),
    'beta Task settles');
  assert.equal(betaTask.outcome, 'selected:fixture-fast:low', 'the beta pin ran the beta profile');
  // The two rows are different sealed recipes, not one recipe recorded twice: the separate catalog revisions travel inside
  // the snapshot each worker sealed, and only each worker's own ledger holds them.
  assert.notEqual(alphaTask.blueprint.revision, betaTask.blueprint.revision);

  // A filing on beta that names the alpha worker's revision is refused with the two revisions it compared, and nothing is
  // written: no Task row, no workspace, and no substitution of the beta recipe that was in force.
  const rowsBefore = beta.ledger();
  const betaTasksBefore = rowsBefore.prepare('SELECT count(*) AS n FROM task_ledger').get().n;
  rowsBefore.close();
  const workspacesBefore = await beta.workspaces();
  const betaBefore = await beta.task(betaCreated.id);
  await beta.filing('beta-stale', {
    title: 'Beta stale', task: 'fixture:finish', blueprint: 'general', blueprintRevision: alphaCatalogRevision,
  });
  const staleTurn = await beta.settledTurn('beta-stale');
  const refusal = refusalOf(createTaskTool(staleTurn));
  assert.equal(refusal.code, 'blueprint_revision_mismatch');
  assert.equal(refusal.rule, 'create_task.blueprint_revision');
  assert.deepEqual(refusal.observed, {
    blueprint: 'general', requestedRevision: alphaCatalogRevision, availableRevision: betaCatalogRevision,
  });
  assert.deepEqual(refusal.passes, ['blueprint']);
  // The refusal is actionable and carries no recipe text: the instruction marker of neither worker's bundle appears in it.
  assert.ok(refusal.actions.some(action => action.type === 'retry' && action.parameters.includes('blueprintRevision')));
  assert.ok(refusal.actions.some(action => action.type === 'ask_owner'));
  assert.doesNotMatch(JSON.stringify(refusal), new RegExp(`${ALPHA_V1}|${BETA_ONLY}`));
  const rowsAfter = beta.ledger();
  assert.equal(rowsAfter.prepare('SELECT count(*) AS n FROM task_ledger').get().n, betaTasksBefore,
    'a refused cross-catalog pin writes no Task row');
  rowsAfter.close();
  const workspacesAfter = await beta.workspaces();
  assert.deepEqual(workspacesAfter.filter(dir => !workspacesBefore.includes(dir)), [],
    'a refused cross-catalog pin creates no workspace');
  // The beta Task that already exists is untouched by the refusal, and so is its pinned recipe.
  assert.deepEqual((await beta.task(betaCreated.id)).blueprint, betaBefore.blueprint);
});

test('an owner publish moves the catalog, never a pinned Task: the replay answers the same Task and the old revision is refused', { timeout: 120_000 }, async t => {
  const alpha = await alphaWorker(t);

  // A mismatch is how a caller learns the revision in force without any private read: the refusal names it.
  await alpha.filing('learn-revision', { title: 'Learn', task: 'fixture:finish', blueprint: 'general', blueprintRevision: 'f'.repeat(64) });
  const learned = refusalOf(createTaskTool(await alpha.settledTurn('learn-revision')));
  assert.equal(learned.code, 'blueprint_revision_mismatch');
  const v1 = learned.observed.availableRevision;
  assert.match(v1, /^[a-f0-9]{64}$/);

  // A Task pinned at that exact revision, held inside its first model call so the publish happens while it is still
  // running. Its prompt text is read from the ledger afterwards, so "which recipe ran" is the worker's own record.
  const gate = join(await tempDir(t, 'manolo-two-worker-gate-'), 'open');
  const instructionArgs = { title: 'Pinned at v1', task: `fixture:gate:${gate}\nfixture:finish`, blueprint: 'general', blueprintRevision: v1 };
  await alpha.filing('pinned-v1', instructionArgs);
  const pinnedTurn = await alpha.settledTurn('pinned-v1');
  const pinned = answerOf(pinnedTurn);
  assert.equal(pinned.blueprint.catalogRevision, v1);
  assert.notEqual(pinned.blueprint.revision, pinned.blueprint.catalogRevision, 'the sealed digest and the catalog revision are different facts');
  const running = await until(async () => {
    const { body } = await alpha.call('/v1/tasks');
    return [...body.active, ...body.history].find(row => row.id === pinned.id)?.status === 'running' && alpha.task(pinned.id);
  }, 'the pinned Task runs before the publish');
  assert.equal(running.blueprint.catalogRevision, v1);

  // The owner publishes through the owner API: import the GitOps bundle, then save the changed bundle over the revision
  // that was read. This is the same five actions the owner panel uses.
  const gitops = await alpha.blueprints();
  assert.equal(gitops.source, 'gitops');
  const imported = await alpha.call('/v1/blueprints/import', { method: 'POST', body: { revision: null } });
  assert.equal(imported.status, 200, JSON.stringify(imported.body));
  assert.equal(imported.body.source, 'local');
  const v2 = await alpha.call('/v1/blueprints', {
    method: 'PUT', body: { revision: imported.body.revision, files: alphaPublishedFiles(imported.body.files) },
  });
  assert.equal(v2.status, 200, JSON.stringify(v2.body));
  assert.notEqual(v2.body.revision, imported.body.revision);
  const publishedGeneral = v2.body.blueprints.find(entry => entry.id === 'general');
  assert.equal(publishedGeneral.profile.id, 'fast', 'the catalog now serves a different profile for the same id');
  assert.deepEqual(publishedGeneral.tools, ['read', 'report_progress', 'post_inbox', 'finish']);
  const v2Revision = await refusalAvailableRevision(alpha, 'after-publish-probe', v1);
  assert.notEqual(v2Revision, v1);

  // The replay of the original filing answers the exact receipt it committed - one Task, the same ids - even though the
  // catalog moved on. A lost acknowledgement cannot turn a committed filing into a new Task or a different recipe.
  const usageBefore = (await alpha.call('/v1/turns/pinned-v1/usage')).body;
  await alpha.filing('pinned-v1', instructionArgs);
  const replayedTurn = await alpha.settledTurn('pinned-v1');
  assert.deepEqual(createTaskTool(replayedTurn), createTaskTool(pinnedTurn), 'the replay answers the same receipt byte for byte');
  const replayedUsage = (await alpha.call('/v1/turns/pinned-v1/usage')).body;
  assert.deepEqual(replayedUsage.steps, usageBefore.steps, 'a replay answers the recorded turn instead of generating another');
  const afterReplay = alpha.ledger();
  assert.equal(afterReplay.prepare('SELECT count(*) AS n FROM task_ledger').get().n, 1, 'a replay writes no second Task');
  afterReplay.close();

  // The old revision can no longer be requested - a requested revision is a constraint, never a hint - and nothing is
  // written for it.
  await alpha.filing('stale-after-publish', { title: 'Stale', task: 'fixture:finish', blueprint: 'general', blueprintRevision: v1 });
  const stale = refusalOf(createTaskTool(await alpha.settledTurn('stale-after-publish')));
  assert.equal(stale.code, 'blueprint_revision_mismatch');
  assert.deepEqual(stale.observed, { blueprint: 'general', requestedRevision: v1, availableRevision: v2Revision });
  const afterStale = alpha.ledger();
  assert.equal(afterStale.prepare('SELECT count(*) AS n FROM task_ledger').get().n, 1, 'the refused stale revision writes no Task');
  afterStale.close();

  // A create that names the revision now in force is a new Task on the new recipe.
  await alpha.filing('pinned-v2', { title: 'Pinned at v2', task: 'fixture:finish', blueprint: 'general', blueprintRevision: v2Revision });
  const pinnedV2 = answerOf(await alpha.settledTurn('pinned-v2'));
  assert.equal(pinnedV2.blueprint.catalogRevision, v2Revision);
  assert.deepEqual(pinnedV2.profile, { id: 'fast', model: 'fixture-fast', thinkingLevel: 'low' });

  // Release the held Task. It executes the recipe it pinned: its own profile values and its own instructions.
  await writeFile(gate, 'open\n');
  const v1Done = await until(async () => (await alpha.task(pinned.id)).status === 'done' && alpha.task(pinned.id),
    'the held v1 Task finishes');
  assert.equal(v1Done.outcome, 'selected:fixture-deep:high', 'the pinned profile is what the execution selected');
  const v1Detail = await alpha.detail(pinned.id);
  assert.deepEqual(v1Done.blueprint,
    { id: 'general', revision: pinned.blueprint.revision, catalogRevision: v1 }, 'the detail still reports the requested revision');
  assert.equal(v1Detail.model, 'manolo-fixture/fixture-deep');
  assert.equal(v1Detail.thinkingLevel, 'high');
  // The child's own persisted prompt is the pinned instruction text, even though the catalog now serves the published one.
  const v1Prompt = alpha.childPrompt(pinned.id);
  assert.match(v1Prompt.instructions, new RegExp(ALPHA_V1), 'the Task ran the instruction text it pinned');
  assert.doesNotMatch(v1Prompt.instructions, new RegExp(ALPHA_V2));
  assert.deepEqual(v1Prompt.tools, ['report_progress', 'post_inbox', 'finish'], 'the pinned tool list reached the child');
  assert.deepEqual([v1Prompt.model.modelId, v1Prompt.thinkingLevel], ['fixture-deep', 'high']);

  const v2Done = await until(async () => (await alpha.task(pinnedV2.id)).status === 'done' && alpha.task(pinnedV2.id),
    'the v2 Task finishes');
  assert.equal(v2Done.outcome, 'selected:fixture-fast:low');
  const v2Detail = await alpha.detail(pinnedV2.id);
  assert.deepEqual(v2Done.blueprint,
    { id: 'general', revision: pinnedV2.blueprint.revision, catalogRevision: v2Revision });
  assert.equal(v2Detail.model, 'manolo-fixture/fixture-fast');
  assert.equal(v2Detail.thinkingLevel, 'low');
  const v2Prompt = alpha.childPrompt(pinnedV2.id);
  assert.match(v2Prompt.instructions, new RegExp(ALPHA_V2), 'the later Task ran the published text');
  assert.doesNotMatch(v2Prompt.instructions, new RegExp(ALPHA_V1));
  assert.deepEqual(v2Prompt.tools, ['read', 'report_progress', 'post_inbox', 'finish']);
  assert.deepEqual([v2Prompt.model.modelId, v2Prompt.thinkingLevel], ['fixture-fast', 'low']);
});

// The revision in force, learned from the refusal's own safe facts. Used where a second probe keeps the assertion about the
// new catalog revision explicit instead of threading a value the test guessed.
async function refusalAvailableRevision(worker, clientId, requested) {
  await worker.filing(clientId, { title: 'Probe', task: 'fixture:finish', blueprint: 'general', blueprintRevision: requested });
  const facts = refusalOf(createTaskTool(await worker.settledTurn(clientId)));
  assert.equal(facts.code, 'blueprint_revision_mismatch');
  return facts.observed.availableRevision;
}

test('two concurrent Tasks from one identity keep separate tool sets and workspaces under two Blueprints', { timeout: 120_000 }, async t => {
  const alpha = await alphaWorker(t);
  // One script for both children: a single `bash` call that writes a file into whichever workspace it runs in. `general`
  // does not offer `bash`, `wide` does, so the same call is unavailable in one Task and effective in the other.
  const root = await tempDir(t, 'manolo-two-worker-script-');
  const script = join(root, 'script.json');
  await writeFile(script, JSON.stringify({ steps: [{ name: 'bash', args: { command: 'printf scripted > scripted.txt' } }] }));
  // One gate per child, so each execution is held inside its first model call - which is after the ledger bound its
  // workspace and admitted its submission - and the two can be released independently once both bindings were observed.
  const narrowGate = join(root, 'narrow-gate');
  const broadGate = join(root, 'broad-gate');

  await alpha.filing('narrow', {
    title: 'Narrow work', task: `fixture:gate:${narrowGate}\nfixture-tool-script:${script}`, blueprint: 'general',
  });
  const narrow = answerOf(await alpha.settledTurn('narrow'));
  await alpha.filing('broad', {
    title: 'Broad work', task: `fixture:gate:${broadGate}\nfixture-tool-script:${script}`, blueprint: 'wide',
  });
  const broad = answerOf(await alpha.settledTurn('broad'));

  // Both executions are in flight at one instant, from one owner, one agent and one scope: the Blueprint specializes the
  // work without creating a second identity. A `running` row alone is not that instant: the claim commits `running` before
  // the dispatch prepares the workspace, so a row can be running while its directory does not exist yet. The gate makes the
  // proof independent of that window - it waits for each row to be running *and* bound to a session *and* to have recorded
  // its admitted submission *and* to have both its workspace directory and record on disk, which together is the state a
  // child reaches only after its workspace was prepared. Both children stay there until the assertion and release below.
  const both = await until(async () => {
    const db = alpha.ledger();
    try {
      const rows = db.prepare(`SELECT id, status, owner, agent, scope, blueprint_id, task_session_id,
        admitted_submission_id FROM task_ledger`).all();
      const workspaces = await alpha.workspaces();
      return rows.length === 2 && rows.every(row => row.status === 'running'
        && row.task_session_id !== null && row.admitted_submission_id !== null
        && workspaces.includes(row.id) && existsSync(alpha.workspaceMeta(row.id))) && rows;
    } finally { db.close(); }
  }, 'both Tasks run concurrently with their workspace bound and their submission admitted');
  assert.deepEqual(new Set(both.map(row => `${row.owner}/${row.agent}/${row.scope}`)).size, 1, 'one identity');
  assert.deepEqual(both.map(row => row.blueprint_id).sort(), ['general', 'wide']);
  // Two workspaces are prepared while both run, one per Task, before either terminal reconciliation can clean one up.
  assert.deepEqual([...(await alpha.workspaces())].sort(), [narrow.id, broad.id].sort());

  // The gate is load-bearing, not decoration: both gates are still closed, so neither child can have settled - the two
  // workspaces just read are both live, not one live directory beside a leftover of a Task that already finished.
  const held = alpha.ledger();
  try {
    const rows = held.prepare('SELECT status, admitted_submission_id FROM task_ledger').all();
    assert.equal(rows.length, 2);
    assert.ok(rows.every(row => row.status === 'running' && row.admitted_submission_id !== null),
      `both children are still held inside their first model call: ${JSON.stringify(rows)}`);
  } finally { held.close(); }

  // Release both held children now that both workspaces were observed prepared at the same instant. Everything below is
  // about what each child did with its own workspace and its own tool set.
  await writeFile(narrowGate, 'open\n');
  await writeFile(broadGate, 'open\n');

  const narrowDone = await until(async () => (await alpha.task(narrow.id)).status === 'done' && alpha.task(narrow.id), 'narrow settles');
  const broadDone = await until(async () => (await alpha.task(broad.id)).status === 'done' && alpha.task(broad.id), 'broad settles');
  assert.equal(narrowDone.outcome, 'corrective finish');
  assert.equal(broadDone.outcome, 'corrective finish');
  assert.notEqual(narrowDone.blueprint.revision, broadDone.blueprint.revision, 'two pins, two recipes');

  // The tool sets are the Blueprints': the same scripted `bash` call is refused as unavailable in the narrow Task and ran
  // in the broad one, which is why only the broad workspace holds the file it wrote.
  const narrowDetail = await alpha.detail(narrow.id);
  const broadDetail = await alpha.detail(broad.id);
  const narrowBash = toolCalls(narrowDetail).find(tool => tool.name === 'bash');
  const broadBash = toolCalls(broadDetail).find(tool => tool.name === 'bash');
  assert.equal(narrowBash?.status, 'error', 'a Blueprint that does not offer bash cannot run it');
  assert.match(JSON.stringify(narrowBash), /not available/);
  assert.equal(broadBash?.status, 'ok', 'the Blueprint that offers bash runs it');
  assert.ok(existsSync(alpha.workspaceFile(broad.id, 'scripted.txt')), 'the broad Task wrote into its own workspace');
  assert.equal(existsSync(alpha.workspaceFile(narrow.id, 'scripted.txt')), false, 'the narrow Task has no such workspace effect');

  // Each workspace is this pod's own scratch directory for exactly one Task: the record names that Task and that path, so
  // the two bindings are distinguishable rather than two readings of one directory. Neither is a repository worktree,
  // because neither Blueprint binds a repository.
  const recordOf = async id => JSON.parse(await readFile(alpha.workspaceMeta(id), 'utf8'));
  const broadRecord = await recordOf(broad.id);
  const narrowRecord = await recordOf(narrow.id);
  assert.deepEqual([broadRecord.taskId, broadRecord.path], [broad.id, join(alpha.dataDir, 'task-workspaces', broad.id)]);
  assert.deepEqual([narrowRecord.taskId, narrowRecord.path], [narrow.id, join(alpha.dataDir, 'task-workspaces', narrow.id)]);
  assert.notEqual(broadRecord.path, narrowRecord.path);
  assert.notEqual(alpha.workspaceFile(narrow.id, 'scripted.txt'), alpha.workspaceFile(broad.id, 'scripted.txt'));
  assert.equal(existsSync(join(alpha.dataDir, 'task-worktrees', narrow.id)), false, 'no repository binding, no worktree');
  assert.equal(existsSync(join(alpha.dataDir, 'task-worktrees', broad.id)), false);
});
