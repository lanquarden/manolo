import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { OWNER_HEADER } from '../src/authority.mjs';
import {
  OWNER_WORKSPACE_ASSET_PATH, OWNER_WORKSPACE_BODY_PATH, OWNER_WORKSPACE_COUNTS_PATH, OWNER_WORKSPACE_INBOX_PREFIX,
  OWNER_WORKSPACE_ITEM_PARAM, OWNER_WORKSPACE_LIMITS, OWNER_WORKSPACE_PREFIX, OWNER_WORKSPACE_TASKS_PATH,
} from '../src/owner-workspace-contract.mjs';
import { INBOX_BODY_VERSION, normaliseInboxBody } from '../src/inbox-body.mjs';
import { MAX_PREVIEW_ASSET_BYTES, normalisePreviewAsset } from '../src/preview-image.mjs';
import { openTaskStore } from '../src/task-store.mjs';
import { workerEnv } from '../fixtures/admission.mjs';
import { pngBytes, seedRaster } from '../fixtures/preview-assets.mjs';

// The Inbox item's two delegated reads, as the *worker* answers them: the rich Markdown body of one item and one picture it
// names. The point of the routes is that they live where a relay that has never heard of them already forwards -
// `/api/agent-workspace/v2/<segments>` becomes `/v2/owner-workspace/<segments>` - so the browser-facing path is asserted
// here too, exactly as the workspace spells it, and everything else is the ledger's own scoping under a real worker process
// with a real ledger.
//
// The claims:
//   - a body read is the owner's own item, in the contract's shape, with `no-store` on it;
//   - a picture read is one bounded base64 envelope, and the bytes decode back to exactly the snapshot the Task posted;
//   - another owner, another Task, another item, an id that item never named, and an id that is gone are one 404, so a
//     caller cannot probe for what exists;
//   - the routes are reads: another method is a 405 that names GET, and a browser-only owner is required;
//   - the versioned prefix is new, so no unversioned or v1 spelling answers.

const workerPath = fileURLToPath(new URL('../src/worker.mjs', import.meta.url));
const token = 'fixture-body-delegation-token';
const agentId = 'canary';
const T0 = 1_700_000_000_000;
const scopeOf = owner => createHash('sha256').update(JSON.stringify(['web-session', owner, agentId])).digest('hex');
const id = () => randomBytes(16).toString('hex');

async function until(check, label, timeout = 10_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(25);
  }
  assert.fail(`Timed out: ${label}`);
}

function launch(t, dir) {
  const child = spawn(process.execPath, [workerPath], {
    env: {
      MANOLO_DATA_DIR: dir, MANOLO_MODE: 'fixture', MANOLO_AGENT_ID: agentId, MANOLO_AGENT_TOKEN: token,
      MANOLO_CODING_TOOLS: '0', PORT: '0', MANOLO_INBOX_DRAIN_MS: '0', MANOLO_TASK_TICK_MS: '0',
      // One configured owner is a transport principal, to prove the delegated reads are browser-only.
      ...workerEnv(['owner', 'tester', 'telegram:77']),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { log += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { log += chunk; });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  return {
    logs: () => log,
    async url() {
      const port = await until(() => {
        assert.equal(child.exitCode, null, log);
        return /Manolo worker listening on (\d+)/.exec(log)?.[1];
      }, 'worker listener');
      return `http://127.0.0.1:${port}`;
    },
  };
}

function call(base, path, { method = 'GET', owner, body, headers = {} } = {}) {
  return fetch(`${base}${path}`, {
    method, signal: AbortSignal.timeout(5000),
    headers: {
      authorization: `Bearer ${token}`, ...(owner && { [OWNER_HEADER]: owner }),
      ...(body !== undefined && { 'content-type': 'application/json' }), ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

// Tasks mid-run, each holding one report with a rich Markdown body that names a real (tiny, flat-colour) PNG. Written the
// way the scheduler writes it: create, claim, record the admission, park.
function seed(dir) {
  const store = openTaskStore(new DatabaseSync(join(dir, 'harness.sqlite')));
  const create = owner => store.create({
    owner, agent: agentId, scope: scopeOf(owner), originTurnId: 'turn-origin', title: 'Latency report',
    input: 'Write the latency report', finishRequired: false, key: `seed-${owner}-${id()}`, now: T0,
  });
  const park = (owner, taskId, markdown, bytes) => {
    const claimed = store.claim(Date.now());
    assert.equal(claimed.id, taskId, 'the seeded claim is the Task the report belongs to');
    const submissionId = `submission-${taskId}`;
    store.recordAdmission({ taskId, executionId: claimed.execution_id, submissionId, now: Date.now() });
    return store.park({
      taskId, executionId: claimed.execution_id, kind: 'report', title: 'Review the latency report.',
      body: normaliseInboxBody(markdown), readImage(source) {
        assert.equal(source, './latency.png');
        return normalisePreviewAsset({ bytes });
      },
      key: `park-${taskId}`, submissionId, now: Date.now(),
    });
  };

  const task = create('owner');
  const markdown = '## Latency by step\n\nMedian fell to **120 ms**.\n\n![Checkout latency](./latency.png)';
  const bodyBytes = pngBytes(7, 5, [20, 50, 180]);
  const parked = park('owner', task.id, markdown, bodyBytes);

  // Another owner's Task with its own body and its own picture: the pair a scope must never mix up.
  const foreignTask = create('tester');
  const foreignParked = park('tester', foreignTask.id, '## Tester\n\n![Tester chart](./latency.png)', pngBytes(5, 3, [200, 30, 30]));

  // A report whose picture has been swept from the ledger: the body still reads, and the picture is an ordinary 404.
  const prunedTask = create('owner');
  const prunedParked = park('owner', prunedTask.id, '## Pruned\n\n![Gone chart](./latency.png)', pngBytes(4, 3, [10, 10, 10]));
  store.db.prepare('DELETE FROM task_preview_assets WHERE task_id=?').run(prunedTask.id);

  const result = {
    taskId: task.id, itemId: parked.itemId, markdown, bodyBytes,
    assetId: store.inboxBody(scopeOf('owner'), task.id, parked.itemId).images[0].asset,
    foreignTaskId: foreignTask.id, foreignItemId: foreignParked.itemId,
    foreignAsset: store.inboxBody(scopeOf('tester'), foreignTask.id, foreignParked.itemId).images[0].asset,
    prunedTaskId: prunedTask.id, prunedItemId: prunedParked.itemId,
    unattached: seedRaster(store, task.id, Date.now()),
  };
  store.db.close();
  return result;
}

// The browser-facing spelling of both routes, built the way the workspace builds it: under the delegated prefix, with the
// item as the one query parameter and the picture's id as the fourth segment.
const bodyPath = (taskId, itemId) => `${OWNER_WORKSPACE_INBOX_PREFIX}/${taskId}/body?${OWNER_WORKSPACE_ITEM_PARAM}=${itemId}`;
const assetPath = (taskId, itemId, assetId) =>
  `${OWNER_WORKSPACE_INBOX_PREFIX}/${taskId}/assets/${assetId}?${OWNER_WORKSPACE_ITEM_PARAM}=${itemId}`;

test('the delegated body shapes are the ones the workspace spells, under the v2 prefix', () => {
  // The contract's declared templates and the workspace's own string builders have to name the same routes: the versioned
  // prefix, a 32-hex Task id, `body` or `assets/{assetId}`, with the item in the query.
  assert.equal(OWNER_WORKSPACE_PREFIX, '/v2/owner-workspace');
  assert.equal(OWNER_WORKSPACE_INBOX_PREFIX, `${OWNER_WORKSPACE_PREFIX}/inbox`);
  assert.equal(OWNER_WORKSPACE_COUNTS_PATH, `${OWNER_WORKSPACE_PREFIX}/counts`);
  assert.equal(OWNER_WORKSPACE_TASKS_PATH, `${OWNER_WORKSPACE_PREFIX}/tasks`);
  assert.equal(OWNER_WORKSPACE_BODY_PATH, `${OWNER_WORKSPACE_INBOX_PREFIX}/{taskId}/body`);
  assert.equal(OWNER_WORKSPACE_ASSET_PATH, `${OWNER_WORKSPACE_INBOX_PREFIX}/{taskId}/assets/{assetId}`);
  assert.equal(OWNER_WORKSPACE_ITEM_PARAM, 'item');
  assert.equal(OWNER_WORKSPACE_LIMITS.previewAssetBytes, MAX_PREVIEW_ASSET_BYTES);
  // The envelope is the exact base64 expansion of the byte cap plus room for the fields around it, and it stays inside the
  // relay's generic answer cap - which is what makes one picture a document the passthrough already forwards.
  assert.equal(OWNER_WORKSPACE_LIMITS.previewAssetEnvelope, 4 * Math.ceil(MAX_PREVIEW_ASSET_BYTES / 3) + 512);
  assert.ok(OWNER_WORKSPACE_LIMITS.previewAssetEnvelope < 1_048_576);
  assert.equal(bodyPath('a'.repeat(32), 'b'.repeat(32)), `/v2/owner-workspace/inbox/${'a'.repeat(32)}/body?item=${'b'.repeat(32)}`);
  assert.equal(assetPath('a'.repeat(32), 'b'.repeat(32), 'c'.repeat(32)),
    `/v2/owner-workspace/inbox/${'a'.repeat(32)}/assets/${'c'.repeat(32)}?item=${'b'.repeat(32)}`);
});

test('a Markdown body and its picture are read under the delegated prefix, scoped to the owner', { timeout: 60_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-body-delegated-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const seeded = seed(dir);
  const base = await launch(t, dir).url();

  // --- The body. It is the stored snapshot, in the contract's shape, and it is not cacheable.
  const bodyResponse = await call(base, bodyPath(seeded.taskId, seeded.itemId), { owner: 'owner' });
  assert.equal(bodyResponse.status, 200);
  assert.equal(bodyResponse.headers.get('cache-control'), 'no-store');
  const { body } = await bodyResponse.json();
  assert.deepEqual(body, {
    version: INBOX_BODY_VERSION, markdown: seeded.markdown,
    images: [{ source: './latency.png', asset: seeded.assetId }],
  });

  // --- One picture: one bounded base64 envelope, and the bytes are the snapshot the Task posted.
  const picture = await call(base, assetPath(seeded.taskId, seeded.itemId, seeded.assetId), { owner: 'owner' });
  assert.equal(picture.status, 200);
  assert.equal(picture.headers.get('cache-control'), 'no-store');
  const envelope = await picture.json();
  assert.deepEqual(Object.keys(envelope), ['asset']);
  assert.deepEqual(Object.keys(envelope.asset), ['mime', 'width', 'height', 'bytes', 'data']);
  assert.equal(envelope.asset.mime, 'image/png');
  assert.deepEqual([envelope.asset.width, envelope.asset.height], [7, 5]);
  assert.equal(envelope.asset.bytes, seeded.bodyBytes.length);
  assert.equal(envelope.asset.data, seeded.bodyBytes.toString('base64'));
  assert.ok(envelope.asset.data.length <= OWNER_WORKSPACE_LIMITS.previewAssetEnvelope);
  assert.deepEqual(Buffer.from(envelope.asset.data, 'base64'), seeded.bodyBytes);

  // The ordinary list exposes the plain title and none of the prose or the path.
  const open = await call(base, '/v1/tasks/inbox', { owner: 'owner' });
  assert.equal(open.status, 200);
  const { items } = await open.json();
  const item = items.find(row => row.id === seeded.itemId);
  assert.equal(item.title, 'Review the latency report.');
  assert.equal('prompt' in item, false);
  assert.equal('hasBody' in item, false);
  assert.doesNotMatch(JSON.stringify(items), /latency\.png|Median fell/);

  // --- Every mismatch the ledger refuses is the same 404.
  for (const [path, owner] of [
    [bodyPath(seeded.taskId, seeded.itemId), 'tester'],
    [bodyPath(seeded.foreignTaskId, seeded.foreignItemId), 'owner'],
    [bodyPath(seeded.foreignTaskId, seeded.itemId), 'owner'],
    [bodyPath(seeded.taskId, id()), 'owner'],
    [bodyPath(seeded.taskId, 'not-an-item'), 'owner'],
    [`${OWNER_WORKSPACE_INBOX_PREFIX}/${seeded.taskId}/body`, 'owner'],
    [`${bodyPath(seeded.taskId, seeded.itemId)}&item=${seeded.itemId}`, 'owner'],
    [assetPath(seeded.taskId, seeded.itemId, seeded.assetId), 'tester'],
    [assetPath(seeded.taskId, seeded.foreignItemId, seeded.assetId), 'owner'],
    [assetPath(seeded.taskId, seeded.itemId, seeded.foreignAsset), 'owner'],
    [assetPath(seeded.foreignTaskId, seeded.foreignItemId, seeded.foreignAsset), 'owner'],
    [assetPath(seeded.taskId, seeded.itemId, seeded.unattached), 'owner'],
    [assetPath(seeded.taskId, seeded.itemId, id()), 'owner'],
    [`${OWNER_WORKSPACE_INBOX_PREFIX}/${seeded.taskId}/assets/${seeded.assetId}`, 'owner'],
  ]) {
    const refused = await call(base, path, { owner });
    assert.equal(refused.status, 404, `${owner} ${path}`);
  }

  // A picture that is gone is the same 404, while the body that names it still reads normally: the body is text the owner
  // keeps, and the picture is an asset with its own window.
  const prunedBody = await call(base, bodyPath(seeded.prunedTaskId, seeded.prunedItemId), { owner: 'owner' });
  assert.equal(prunedBody.status, 200);
  const prunedAsset = (await prunedBody.json()).body.images[0].asset;
  assert.equal((await call(base, assetPath(seeded.prunedTaskId, seeded.prunedItemId, prunedAsset), { owner: 'owner' })).status, 404);

  // --- Reads only, and browser owners only.
  for (const path of [bodyPath(seeded.taskId, seeded.itemId), assetPath(seeded.taskId, seeded.itemId, seeded.assetId)]) {
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const refused = await call(base, path, { method, owner: 'owner', body: method === 'DELETE' ? undefined : {} });
      assert.equal(refused.status, 405, `${method} ${path}`);
      assert.equal(refused.headers.get('allow'), 'GET', `${method} ${path}`);
    }
    assert.equal((await fetch(`${base}${path}`)).status, 401, path);
    assert.equal((await call(base, path, { owner: 'nobody' })).status, 403, path);
    assert.equal((await call(base, path, { owner: 'telegram:77' })).status, 403, path);
  }

  // --- The version moved with the shape: an old spelling under v1 is not this contract's route.
  for (const prefix of ['/v1/owner-workspace/inbox', '/owner-workspace/inbox']) {
    const path = `${prefix}/${seeded.taskId}/body?item=${seeded.itemId}`;
    assert.equal((await call(base, path, { owner: 'owner' })).status, 404, path);
  }
});
