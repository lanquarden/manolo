import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { RELAY_ENV } from '../fixtures/admission.mjs';
import { parseTaskDetail, taskFactLines } from '../web/features/tasks/model.ts';

// The owner Task detail's two revisions, read the way the workspace reads them: through this checkout's relay, then through
// the Task detail's own parser, then into the fact lines the owner sees.
//
// It is a route test rather than a parser test on purpose. A requested catalog revision becomes visible only if it crosses
// every door - the worker records it in the sealed snapshot, the relay's `taskRowView` forwards it on the detail route and
// never on the list, and the workspace parses it - so asserting the parser alone would pass while the relay still stripped
// the field. The pod is synthetic: one HTTP fixture answers the worker routes the relay forwards to, and nothing here
// reaches a model, a snapshot or a provider.

const relayPath = fileURLToPath(new URL('../src/relay.mjs', import.meta.url));
const PASSWORD = 'p'.repeat(32);
const PRIMARY_TOKEN = 't'.repeat(32);
const authorization = `Basic ${Buffer.from(`owner:${PASSWORD}`).toString('base64')}`;
const PINNED = '1'.repeat(32);
const UNPINNED = '2'.repeat(32);
const LEGACY = '3'.repeat(32);
const MALFORMED = '4'.repeat(32);
// The sealed snapshot's own digest, and the catalog revision a create asked for: two different hashes by construction.
const RESOLVED = 'b'.repeat(64);
const REQUESTED = 'c'.repeat(64);
const UNPINNED_RESOLVED = 'e'.repeat(64);
const LEGACY_REVISION = 'd'.repeat(64);

// The pod's rows, in the worker's own shapes. The pinned row carries both hashes and the profile values its snapshot sealed;
// the unpinned row carries the resolved digest alone; the legacy row never had a snapshot, so its catalog revision is its
// revision. The list deliberately carries a stray `catalogRevision` on the pinned row, so the relay's detail gate is proven
// by dropping it rather than by the fixture never sending one.
function fixture() {
  const rows = [
    { id: PINNED, title: 'Pinned task', status: 'done', scheduled: false, createdAt: '2026-01-01T08:00:00.000Z',
      blueprint: { id: 'general', revision: RESOLVED, catalogRevision: REQUESTED },
      profile: { id: 'deep', model: 'fixture-deep', thinkingLevel: 'high' }, outcome: 'Sent the summary.' },
    { id: UNPINNED, title: 'Unpinned task', status: 'done', scheduled: false, createdAt: '2026-01-02T08:00:00.000Z',
      blueprint: { id: 'general', revision: UNPINNED_RESOLVED },
      profile: { id: 'fast', model: 'fixture-fast', thinkingLevel: 'low' }, outcome: 'Done.' },
    { id: LEGACY, title: 'Legacy task', status: 'done', scheduled: false, createdAt: '2026-01-03T08:00:00.000Z',
      blueprint: { id: 'review', revision: LEGACY_REVISION }, outcome: 'Reviewed.' },
  ];
  const detail = row => ({ ...row, input: 'Do the work.', items: [], progress: [] });
  const seen = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    seen.push({ path: url.pathname, query: url.search });
    let payload;
    const id = /^\/v1\/tasks\/([0-9a-f]{32})$/.exec(url.pathname)?.[1];
    if (url.pathname === '/v1/tasks') {
      // A list row is the resolved revision and nothing else; sending the stray field here is the relay's test, not the
      // workspace's.
      payload = { active: [], history: rows, blueprints: ['general', 'review'] };
    } else if (id === MALFORMED) {
      // A row a build with a corrupted snapshot could answer with: a revision that is not a content hash.
      payload = { task: { ...detail(rows[0]), id: MALFORMED,
        blueprint: { id: 'general', revision: RESOLVED, catalogRevision: 'not-a-content-hash' } }, transcript: [] };
    } else if (id !== undefined) {
      const row = rows.find(entry => entry.id === id);
      if (row) payload = { task: detail(row), transcript: [] };
    }
    res.writeHead(payload ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload ?? { error: 'not_found' }));
  });
  return { server, seen };
}

async function startRelay(t, workerUrl) {
  const dataDir = await mkdtemp(join(tmpdir(), 'manolo-task-detail-revisions-'));
  const config = join(dataDir, 'relay.json');
  await writeFile(config, JSON.stringify({
    agents: { primary: { url: workerUrl, tokenEnv: 'PRIMARY_TOKEN' } },
    owners: { owner: { agent: 'primary', passwordEnv: 'OWNER_PASSWORD' } },
    routes: [], inbox: [],
  }));
  const child = spawn(process.execPath, [relayPath], {
    cwd: fileURLToPath(new URL('../', import.meta.url)), stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH, ...RELAY_ENV, MANOLO_RELAY_CONFIG: config, MANOLO_DATA_DIR: dataDir,
      MANOLO_DEMO: '1', MANOLO_COOKIE_SECURE: '0', MANOLO_WORK_SESSION_AGENT: 'primary',
      PRIMARY_TOKEN, OWNER_PASSWORD: PASSWORD, PORT: '0', MANOLO_INTERNAL_PORT: '0',
    },
  });
  t.after(async () => {
    child.kill('SIGKILL');
    await once(child, 'close');
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  let logs = '';
  child.stdout.on('data', (chunk) => { logs += chunk; });
  child.stderr.on('data', (chunk) => { logs += chunk; });
  for (let attempt = 0; attempt < 400; attempt += 1) {
    assert.equal(child.exitCode, null, logs);
    const port = /web listening on .*:(\d+)/.exec(logs)?.[1];
    if (port) return { base: `http://127.0.0.1:${port}` };
    await sleep(25);
  }
  assert.fail(`Relay did not listen: ${logs}`);
}

test('the owner detail reports a requested catalog revision beside the resolved digest, and the list never does', {
  timeout: 60_000,
}, async (t) => {
  const pod = fixture();
  pod.server.listen(0, '127.0.0.1');
  await once(pod.server, 'listening');
  t.after(() => { pod.server.closeAllConnections(); pod.server.close(); });
  const { base } = await startRelay(t, `http://127.0.0.1:${pod.server.address().port}`);
  const read = (path, headers = { authorization }) => fetch(new URL(path, base), {
    headers, signal: AbortSignal.timeout(10_000),
  });

  // 1. The list is the resolved revision alone. The pod sent a stray `catalogRevision` and the relay's detail gate dropped
  //    it, so a list row can never stand in for the detail read.
  const list = await read('/api/tasks');
  assert.equal(list.status, 200);
  const listed = (await list.json()).history.find(row => row.id === PINNED);
  assert.deepEqual(listed.blueprint, { id: 'general', revision: RESOLVED });
  assert.equal('catalogRevision' in listed.blueprint, false);

  // 2. The owner detail is the one read that carries both hashes, beside the pinned profile values.
  const detailResponse = await read(`/api/tasks/${PINNED}?live=1`);
  assert.equal(detailResponse.status, 200);
  const payload = await detailResponse.json();
  assert.deepEqual(payload.task.blueprint, { id: 'general', revision: RESOLVED, catalogRevision: REQUESTED });
  assert.notEqual(payload.task.blueprint.revision, payload.task.blueprint.catalogRevision);
  assert.deepEqual(payload.task.profile, { id: 'deep', model: 'fixture-deep', thinkingLevel: 'high' });
  // The relay made the detail read the surface makes, not a list read.
  assert.ok(pod.seen.some(({ path, query }) => path === `/v1/tasks/${PINNED}` && query === '?live=1'));

  // 3. An unpinned create and a legacy Blueprint report one revision: no second hash is inferred from the row.
  const unpinned = (await (await read(`/api/tasks/${UNPINNED}`)).json()).task;
  assert.deepEqual(unpinned.blueprint, { id: 'general', revision: UNPINNED_RESOLVED });
  const legacy = (await (await read(`/api/tasks/${LEGACY}`)).json()).task;
  assert.deepEqual(legacy.blueprint, { id: 'review', revision: LEGACY_REVISION });

  // 4. A value that is not a content hash never crosses: the relay drops it instead of printing it beside the digest.
  const malformed = (await (await read(`/api/tasks/${MALFORMED}`)).json()).task;
  assert.deepEqual(malformed.blueprint, { id: 'general', revision: RESOLVED });

  // 5. The detail is the signed-in owner's read: no credentials, no answer, and no worker was addressed for it.
  const seenBefore = pod.seen.length;
  assert.equal((await read(`/api/tasks/${PINNED}`, {})).status, 401);
  assert.equal(pod.seen.length, seenBefore, 'an unauthenticated read reached the worker');

  // 6. The page's side: parse the projection the way the detail does, then read the lines the owner sees. The two hashes
  //    are separate words, and the pinned profile is named once.
  const { task } = parseTaskDetail(payload);
  const lines = taskFactLines(task, { revisions: true });
  assert.ok(lines.includes('Blueprint: general'));
  assert.ok(lines.includes(`Blueprint revision: ${RESOLVED}`));
  assert.ok(lines.includes(`Requested catalog revision: ${REQUESTED}`));
  assert.ok(lines.includes('Profile: deep · fixture-deep · high'));
  // A list row's Quick view reads the same helper without the revision option and prints neither hash.
  const quick = taskFactLines(task);
  assert.equal(quick.some((line) => line.includes(RESOLVED) || line.includes(REQUESTED)), false);
});
