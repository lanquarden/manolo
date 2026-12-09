import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { ownerHeaders, workerEnv } from '../fixtures/admission.mjs';

// The owner-facing Blueprint bundle API, on a real worker: the same five actions the global context store answers, the same
// principal rule (a browser owner of this agent, asserted by the relay's header), and no new auth model. The worker is
// driven directly, so nothing here depends on the relay's own routes.

const cwd = new URL('../', import.meta.url);
const agentId = 'canary';
const owner = 'owner';
const token = randomBytes(24).toString('hex');
const mutation = { 'x-manolo-request': '1' };

const until = async (check, label) => {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(50);
  }
  assert.fail(`Timed out: ${label}`);
};

function request(url, path, { method = 'GET', headers = {}, body } = {}) {
  return fetch(`${url}${path}`, {
    method,
    headers: { ...headers, ...(body !== undefined && { 'content-type': 'application/json' }) },
    ...(body !== undefined && { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(10_000),
  });
}

async function launch(t, env) {
  const child = spawn(process.execPath, ['src/worker.mjs'], {
    cwd, env: { PATH: process.env.PATH, ...workerEnv(), ...env }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', chunk => { log += chunk; });
  child.stderr.on('data', chunk => { log += chunk; });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  const closed = once(child, 'exit');
  t.after(() => closed);
  const port = await until(() => {
    assert.equal(child.exitCode, null, log);
    return Number(/Manolo worker listening on (\d+)/.exec(log)?.[1]) || null;
  }, 'worker listener');
  return { url: `http://127.0.0.1:${port}`, log: () => log };
}

// A GitOps bundle, as the operator's ConfigMap mount presents one: a manifest plus the files it names.
async function gitopsDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-blueprint-api-bundle-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'skills'), { recursive: true });
  await writeFile(join(dir, 'IDENTITY.md'), 'You are a Task agent.\n');
  await writeFile(join(dir, 'manifest.json'), JSON.stringify({
    version: 1,
    profiles: { deep: { description: 'Deep', model: 'fixture-deep', thinkingLevel: 'high' } },
    blueprints: {
      general: { description: 'Generic Task', role: 'task', profile: 'deep', files: ['IDENTITY.md'],
        tools: ['report_progress', 'post_inbox', 'finish'] },
      chat: { description: 'Conversation', role: 'conversation', files: ['IDENTITY.md'], tools: [] },
    },
  }));
  return dir;
}

test('the owner bundle API imports, publishes, lists and restores this agent\'s Blueprint revisions', { timeout: 120_000 }, async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'manolo-blueprint-api-data-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const bundles = await gitopsDir(t);
  const worker = await launch(t, {
    MANOLO_DATA_DIR: dataDir, MANOLO_MODE: 'fixture', MANOLO_AGENT_ID: agentId, MANOLO_AGENT_TOKEN: token,
    PORT: '0', MANOLO_BLUEPRINTS_DIR: bundles, MANOLO_TASK_TICK_MS: '0', MANOLO_FIXTURE_TOOLS: '1',
    // The fixture model only issues a tool call this file drives when a relay is configured; nothing leaves the process.
    MANOLO_RELAY_URL: 'http://127.0.0.1:1',
  });
  const auth = { authorization: `Bearer ${token}`, ...ownerHeaders(owner) };
  const get = path => request(worker.url, path, { headers: auth });
  const send = (method, path, body) => request(worker.url, path, { method, headers: { ...auth, ...mutation }, body });

  // Before an import the GitOps bundle is what the agent runs, and the panel says so. The bundle text is not the panel's
  // to edit: it belongs to the operator until the owner imports it.
  const initial = await get('/v1/blueprints');
  assert.equal(initial.status, 200);
  const before = await initial.json();
  assert.deepEqual([before.source, before.revision, before.previous, before.files], ['gitops', null, null, {}]);
  assert.deepEqual(before.blueprints.map(row => [row.id, row.available]), [['general', true]]);
  assert.equal(before.conversation.id, 'chat');
  assert.deepEqual(before.revisions, []);
  assert.equal(before.profiles[0].available, true);
  assert.deepEqual((await (await get('/v1/blueprints/revisions')).json()).revisions, []);

  // Import is the one moment the GitOps bundle is copied, and it is once.
  const imported = await send('POST', '/v1/blueprints/import', { revision: null });
  assert.equal(imported.status, 200, await imported.clone().text());
  const after = await imported.json();
  assert.deepEqual([after.source, after.origin, after.via, after.previous], ['local', 'published', 'import', null]);
  assert.match(after.revision, /^[0-9a-f]{64}$/);
  assert.deepEqual(Object.keys(after.files).sort(), ['IDENTITY.md', 'manifest.json']);
  assert.equal(after.revisions.length, 1);
  assert.equal(after.revisions[0].active, true);
  assert.equal((await send('POST', '/v1/blueprints/import', { revision: null })).status, 409);

  // A stale editor cannot overwrite the revision another one saved, and the manifest is still judged by the closed schema.
  const files = after.files;
  assert.equal((await send('PUT', '/v1/blueprints', { revision: null, files })).status, 409);
  const edited = JSON.parse(files['manifest.json']);
  edited.blueprints.general.description = 'Edited by the owner';
  const invalid = await send('PUT', '/v1/blueprints', {
    revision: after.revision, files: { ...files, 'manifest.json': JSON.stringify({ ...edited, surprise: true }) },
  });
  assert.equal(invalid.status, 400, await invalid.clone().text());
  const published = await send('PUT', '/v1/blueprints', {
    revision: after.revision, files: { ...files, 'manifest.json': JSON.stringify(edited) },
  });
  assert.equal(published.status, 200, await published.clone().text());
  const second = await published.json();
  assert.deepEqual([second.source, second.via, second.previous], ['local', 'publish', after.revision]);
  assert.notEqual(second.revision, after.revision);
  assert.equal(second.blueprints[0].description, 'Edited by the owner');
  const listed = await (await get('/v1/blueprints/revisions')).json();
  assert.deepEqual(listed.revisions.map(row => [row.revision, row.via, row.active]), [
    [second.revision, 'publish', true], [after.revision, 'import', false],
  ]);

  // Restoring the previous revision is the same content, so the panel is back to the imported bundle.
  const restored = await send('POST', '/v1/blueprints/rollback', { revision: second.revision, target: after.revision });
  assert.equal(restored.status, 200, await restored.clone().text());
  const back = await restored.json();
  assert.deepEqual([back.revision, back.previous], [after.revision, second.revision]);
  assert.equal(back.blueprints[0].description, 'Generic Task');
  assert.equal((await send('POST', '/v1/blueprints/rollback', { revision: after.revision, target: after.revision })).status, 409);

  // The same principal rule as every other owner route: a bearer token and a browser owner, and methods a route does not
  // have are refused rather than guessed.
  assert.equal((await request(worker.url, '/v1/blueprints')).status, 401);
  assert.equal((await request(worker.url, '/v1/blueprints', { headers: { authorization: `Bearer ${token}`, ...ownerHeaders('telegram:101') } })).status, 403);
  assert.equal((await send('DELETE', '/v1/blueprints')).status, 405);
  assert.equal((await request(worker.url, '/v1/blueprints/rollback', { headers: auth, method: 'GET' })).status, 405);
  assert.equal((await request(worker.url, '/v1/blueprints/nowhere', { headers: auth })).status, 404);
});
