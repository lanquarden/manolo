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
  OWNER_WORKSPACE_BODY_PATH, OWNER_WORKSPACE_INBOX_PREFIX, OWNER_WORKSPACE_LIMITS, OWNER_WORKSPACE_PREVIEW_ASSET_PATH,
  OWNER_WORKSPACE_PREVIEW_ITEM_PARAM, OWNER_WORKSPACE_PREVIEW_PATH,
} from '../src/owner-workspace-contract.mjs';
import { normaliseInboxBody } from '../src/inbox-body.mjs';
import { MAX_PREVIEW_ASSET_BYTES, normalisePreviewAsset } from '../src/preview-image.mjs';
import { openTaskStore } from '../src/task-store.mjs';
import { workerEnv } from '../fixtures/admission.mjs';
import { pngBytes } from '../fixtures/preview-assets.mjs';

// The Inbox preview's reads, as the *worker* answers them under the delegated prefix: the payload of one item and one
// picture of it. The point of the routes is that they live where a relay that has never heard of them already forwards -
// `/api/agent-workspace/v1/<segments>` becomes `/v1/owner-workspace/<segments>` - so the browser-facing path is asserted
// here too, exactly as the workspace spells it, and everything else is the ledger's own scoping under a real worker
// process with a real ledger.
//
// The claims:
//   - a payload read is the owner's own item, in the contract's shape, with `no-store` on it;
//   - a picture read is one bounded base64 envelope, and the bytes decode back to exactly what the Task captured;
//   - another owner, another Task, another item, an id that item never named, and an id that is gone are one 404, so a
//     caller cannot probe for what exists;
//   - the routes are reads: another method is a 405 that names GET, and a browser-only owner is required;
//   - the legacy `/v1/tasks/...` preview routes keep answering exactly as before.

const workerPath = fileURLToPath(new URL('../src/worker.mjs', import.meta.url));
const token = 'fixture-preview-delegation-token';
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
      // One configured owner is a transport principal, to prove the preview reads are browser-only while the legacy
      // routes keep answering any principal the relay serves.
      ...workerEnv(['owner', 'tester', 'telegram:77']),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { log += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { log += chunk; });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  return {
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

// A Task that is mid-run, holding one report whose mockup names a labelled pair of real (tiny, flat-colour) PNGs and an
// ordinary two-node Mermaid flowchart. Written the way the scheduler writes it: create, claim, record the admission, park.
function seed(dir) {
  const store = openTaskStore(new DatabaseSync(join(dir, 'harness.sqlite')));
  const create = owner => store.create({
    owner, agent: agentId, scope: scopeOf(owner), originTurnId: 'turn-origin', title: 'Checkout review',
    input: 'Compare the two stages', finishRequired: false, key: `seed-${owner}-${id()}`, now: T0,
  });
  const park = (owner, taskId, preview, extra = {}) => {
    const claimed = store.claim(Date.now());
    assert.equal(claimed.id, taskId, 'the seeded claim is the Task the preview belongs to');
    const submissionId = `submission-${taskId}`;
    store.recordAdmission({ taskId, executionId: claimed.execution_id, submissionId, now: Date.now() });
    return store.park({
      taskId, executionId: claimed.execution_id, kind: 'report', prompt: 'Compare the two stages, then answer.',
      preview, key: `park-${taskId}`, submissionId, now: Date.now(), ...extra,
    });
  };

  const task = create('owner');
  const before = store.putPreviewAsset({ taskId: task.id, bytes: pngBytes(6, 4, [40, 120, 60]), now: Date.now() });
  const after = store.putPreviewAsset({ taskId: task.id, bytes: pngBytes(6, 4, [40, 60, 180]), now: Date.now() });
  const markdown = '## Latency by step\n\n![Checkout latency](./latency.png)';
  const bodyBytes = pngBytes(7, 5, [20, 50, 180]);
  const parked = park('owner', task.id, {
    title: 'Checkout review',
    caption: 'One step, then the same step after the change.',
    frames: [{
      label: 'Before',
      blocks: [
        { kind: 'text', text: 'The first step is one panel.' },
        { kind: 'mermaid', title: 'Flow', source: 'flowchart LR\n  A[Start] --> B[End]' },
      ],
      images: {
        before: { asset: before.assetId, alt: 'Checkout panel before the change' },
        after: { asset: after.assetId, alt: 'Checkout panel after the change' },
      },
    }],
  }, {
    body: normaliseInboxBody(markdown),
    readImage(source) {
      assert.equal(source, './latency.png');
      return normalisePreviewAsset({ bytes: bodyBytes });
    },
  });

  // Another owner's Task with its own preview and its own picture: the pair a scope must never mix up.
  const foreignTask = create('tester');
  const foreignAsset = store.putPreviewAsset({ taskId: foreignTask.id, bytes: pngBytes(5, 5, [200, 30, 30]), now: Date.now() });
  const foreignParked = park('tester', foreignTask.id, {
    frames: [{ blocks: [{ kind: 'text', text: 'Tester’s own report.' }], images: {
      before: { asset: foreignAsset.assetId, alt: 'Tester before' }, after: { asset: foreignAsset.assetId, alt: 'Tester after' },
    } }],
  });

  // A Task with a preview but a picture that is no longer in the ledger, so "gone" is provable without waiting out a
  // retention window: the payload still names it, and the read has to answer 404 rather than half an envelope.
  const prunedTask = create('owner');
  const prunedAsset = store.putPreviewAsset({ taskId: prunedTask.id, bytes: pngBytes(4, 3, [10, 10, 10]), now: Date.now() });
  const prunedParked = park('owner', prunedTask.id, {
    frames: [{ blocks: [{ kind: 'text', text: 'A stage whose picture has been swept.' }], images: {
      before: { asset: prunedAsset.assetId, alt: 'Gone before' }, after: { asset: prunedAsset.assetId, alt: 'Gone after' },
    } }],
  });
  store.db.prepare('DELETE FROM task_preview_assets WHERE id=?').run(prunedAsset.assetId);
  const bytes = new Map([[before.assetId, pngBytes(6, 4, [40, 120, 60])], [after.assetId, pngBytes(6, 4, [40, 60, 180])]]);
  const result = {
    taskId: task.id, itemId: parked.itemId, before: before.assetId, after: after.assetId, bytes, markdown, bodyBytes,
    foreignTaskId: foreignTask.id, foreignItemId: foreignParked.itemId, foreignAsset: foreignAsset.assetId,
    prunedTaskId: prunedTask.id, prunedItemId: prunedParked.itemId, prunedAsset: prunedAsset.assetId,
    unattached: store.putPreviewAsset({ taskId: task.id, bytes: pngBytes(3, 3, [1, 2, 3]), now: Date.now() }).assetId,
    preview: {
      title: 'Checkout review',
      caption: 'One step, then the same step after the change.',
      frames: [{
        label: 'Before',
        blocks: [
          { kind: 'text', text: 'The first step is one panel.' },
          { kind: 'mermaid', title: 'Flow', source: 'flowchart LR\n  A[Start] --> B[End]' },
        ],
        images: {
          before: { asset: before.assetId, alt: 'Checkout panel before the change' },
          after: { asset: after.assetId, alt: 'Checkout panel after the change' },
        },
      }],
    },
  };
  store.db.close();
  return result;
}

// The browser-facing spelling of both routes, built the way the workspace builds it: under the delegated prefix, with the
// item as the one query parameter and the picture's id as the fourth segment.
const bodyPath = (taskId, itemId) => `${OWNER_WORKSPACE_INBOX_PREFIX}/${taskId}/body?${OWNER_WORKSPACE_PREVIEW_ITEM_PARAM}=${itemId}`;
const payloadPath = (taskId, itemId) => `${OWNER_WORKSPACE_INBOX_PREFIX}/${taskId}/preview?${OWNER_WORKSPACE_PREVIEW_ITEM_PARAM}=${itemId}`;
const picturePath = (taskId, itemId, assetId) =>
  `${OWNER_WORKSPACE_INBOX_PREFIX}/${taskId}/preview/${assetId}?${OWNER_WORKSPACE_PREVIEW_ITEM_PARAM}=${itemId}`;

test('the delegated preview shapes are the ones the workspace spells', () => {
  // The contract's declared templates and the workspace's own string builders have to name the same routes: a suffix, a
  // 32-hex Task id, `preview`, and one optional fourth segment, with the item in the query.
  assert.equal(OWNER_WORKSPACE_BODY_PATH, `${OWNER_WORKSPACE_INBOX_PREFIX}/{taskId}/body`);
  assert.equal(OWNER_WORKSPACE_PREVIEW_PATH, `${OWNER_WORKSPACE_INBOX_PREFIX}/{taskId}/preview`);
  assert.equal(OWNER_WORKSPACE_PREVIEW_ASSET_PATH, `${OWNER_WORKSPACE_PREVIEW_PATH}/{assetId}`);
  assert.equal(OWNER_WORKSPACE_PREVIEW_ITEM_PARAM, 'item');
  assert.equal(OWNER_WORKSPACE_LIMITS.previewAssetBytes, MAX_PREVIEW_ASSET_BYTES);
  // The envelope is the exact base64 expansion of the byte cap plus room for the fields around it, and it stays inside the
  // relay's generic answer cap - which is what makes one picture a document the passthrough already forwards.
  assert.equal(OWNER_WORKSPACE_LIMITS.previewAssetEnvelope, 4 * Math.ceil(MAX_PREVIEW_ASSET_BYTES / 3) + 512);
  assert.ok(OWNER_WORKSPACE_LIMITS.previewAssetEnvelope < 1_048_576);
  assert.equal(payloadPath('a'.repeat(32), 'b'.repeat(32)), `/v1/owner-workspace/inbox/${'a'.repeat(32)}/preview?item=${'b'.repeat(32)}`);
  assert.equal(picturePath('a'.repeat(32), 'b'.repeat(32), 'c'.repeat(32)),
    `/v1/owner-workspace/inbox/${'a'.repeat(32)}/preview/${'c'.repeat(32)}?item=${'b'.repeat(32)}`);
});

test('a preview, Markdown body and their pictures are read under the delegated prefix, scoped to the owner', { timeout: 60_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-preview-delegated-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const seeded = seed(dir);
  const base = await launch(t, dir).url();

  // --- The payload. It is the stored preview, in the contract's shape, and it is not cacheable.
  const payload = await call(base, payloadPath(seeded.taskId, seeded.itemId), { owner: 'owner' });
  assert.equal(payload.status, 200);
  assert.equal(payload.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await payload.json(), { preview: seeded.preview });

  // --- One picture: one bounded base64 envelope, and the bytes are the ones the Task captured.
  const picture = await call(base, picturePath(seeded.taskId, seeded.itemId, seeded.before), { owner: 'owner' });
  assert.equal(picture.status, 200);
  assert.equal(picture.headers.get('cache-control'), 'no-store');
  const envelope = await picture.json();
  const expected = seeded.bytes.get(seeded.before);
  assert.deepEqual(Object.keys(envelope), ['asset']);
  assert.deepEqual(Object.keys(envelope.asset), ['mime', 'width', 'height', 'bytes', 'data']);
  assert.equal(envelope.asset.mime, 'image/png');
  assert.deepEqual([envelope.asset.width, envelope.asset.height], [6, 4]);
  assert.equal(envelope.asset.bytes, expected.length);
  assert.equal(envelope.asset.data, expected.toString('base64'));
  assert.ok(envelope.asset.data.length <= OWNER_WORKSPACE_LIMITS.previewAssetEnvelope);
  assert.deepEqual(Buffer.from(envelope.asset.data, 'base64'), expected);
  // The second side of the pair is its own read, and only the stage that draws it asks.
  const second = await call(base, picturePath(seeded.taskId, seeded.itemId, seeded.after), { owner: 'owner' });
  assert.equal(second.status, 200);
  assert.deepEqual(Buffer.from((await second.json()).asset.data, 'base64'), seeded.bytes.get(seeded.after));

  // A Markdown body and a mockup can coexist on the same item. The ordinary list exposes only a presence flag;
  // the existing picture route serves the exact snapshot named by the delegated body read.
  const open = await call(base, '/v1/tasks/inbox', { owner: 'owner' });
  assert.equal(open.status, 200);
  const { items } = await open.json();
  const item = items.find(row => row.id === seeded.itemId);
  assert.equal(item.hasBody, true);
  assert.doesNotMatch(JSON.stringify(item), /latency\.png|Latency by step/);
  assert.equal('hasBody' in items.find(row => row.id === seeded.prunedItemId), false);
  const bodyResponse = await call(base, bodyPath(seeded.taskId, seeded.itemId), { owner: 'owner' });
  assert.equal(bodyResponse.status, 200);
  assert.equal(bodyResponse.headers.get('cache-control'), 'no-store');
  const { body } = await bodyResponse.json();
  const assetId = body.images[0].asset;
  assert.match(assetId, /^[0-9a-f]{32}$/);
  assert.deepEqual(body, { version: 1, markdown: seeded.markdown, images: [{ source: './latency.png', asset: assetId }] });
  const bodyPicture = await call(base, picturePath(seeded.taskId, seeded.itemId, assetId), { owner: 'owner' });
  assert.equal(bodyPicture.status, 200);
  assert.deepEqual(Buffer.from((await bodyPicture.json()).asset.data, 'base64'), seeded.bodyBytes);
  for (const [path, owner] of [
    [bodyPath(seeded.taskId, seeded.itemId), 'tester'],
    [bodyPath(seeded.taskId, seeded.prunedItemId), 'owner'],
    [bodyPath(seeded.prunedTaskId, seeded.prunedItemId), 'owner'],
    [`${bodyPath(seeded.taskId, seeded.itemId)}&item=${seeded.itemId}`, 'owner'],
    [picturePath(seeded.taskId, seeded.itemId, assetId), 'tester'],
    [picturePath(seeded.taskId, seeded.foreignItemId, assetId), 'owner'],
  ]) assert.equal((await call(base, path, { owner })).status, 404, `${owner} ${path}`);

  // --- Every mismatch the ledger refuses is the same 404: another owner asking for this item, this owner asking for
  // another owner's item, another Task's id with this item's, and an item that is not this Task's at all.
  for (const [path, owner] of [
    [payloadPath(seeded.taskId, seeded.itemId), 'tester'],
    [payloadPath(seeded.foreignTaskId, seeded.foreignItemId), 'owner'],
    [payloadPath(seeded.foreignTaskId, seeded.itemId), 'owner'],
    [payloadPath(seeded.taskId, id()), 'owner'],
    [payloadPath(seeded.taskId, 'not-an-item'), 'owner'],
    [`${OWNER_WORKSPACE_INBOX_PREFIX}/${seeded.taskId}/preview`, 'owner'],
    [`${OWNER_WORKSPACE_INBOX_PREFIX}/${seeded.taskId}/preview?item=${seeded.itemId}&item=${seeded.foreignItemId}`, 'owner'],
  ]) {
    const refused = await call(base, path, { owner });
    assert.equal(refused.status, 404, `${owner} ${path}`);
  }
  for (const [path, owner] of [
    [picturePath(seeded.taskId, seeded.itemId, seeded.foreignAsset), 'owner'],
    [picturePath(seeded.foreignTaskId, seeded.foreignItemId, seeded.foreignAsset), 'owner'],
    [picturePath(seeded.taskId, seeded.itemId, seeded.unattached), 'owner'],
    [picturePath(seeded.taskId, seeded.itemId, id()), 'owner'],
    [picturePath(seeded.taskId, seeded.itemId, seeded.before), 'tester'],
    [picturePath(seeded.taskId, seeded.foreignItemId, seeded.before), 'owner'],
    [picturePath(seeded.prunedTaskId, seeded.prunedItemId, seeded.prunedAsset), 'owner'],
  ]) {
    const refused = await call(base, path, { owner });
    assert.equal(refused.status, 404, `${owner} ${path}`);
  }
  // A preview that is gone is the same 404 as one that never existed, and the item text still reads normally.
  assert.equal((await call(base, payloadPath(seeded.prunedTaskId, seeded.prunedItemId), { owner: 'owner' })).status, 200);

  // --- Reads only, and browser owners only.
  for (const path of [payloadPath(seeded.taskId, seeded.itemId), picturePath(seeded.taskId, seeded.itemId, seeded.before)]) {
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const refused = await call(base, path, { method, owner: 'owner', body: method === 'DELETE' ? undefined : {} });
      assert.equal(refused.status, 405, `${method} ${path}`);
      assert.equal(refused.headers.get('allow'), 'GET', `${method} ${path}`);
    }
    assert.equal((await fetch(`${base}${path}`)).status, 401, path);
    assert.equal((await call(base, path, { owner: 'nobody' })).status, 403, path);
    assert.equal((await call(base, path, { owner: 'telegram:77' })).status, 403, path);
  }

  // --- The legacy routes the relay gained with the feature keep answering the same state: dropping them would be a
  // silent loss for a browser on an older bundle, and the delegated routes are an addition, not a move.
  const legacy = await call(base, `/v1/tasks/${seeded.taskId}/inbox/${seeded.itemId}/preview`, { owner: 'owner' });
  assert.equal(legacy.status, 200);
  assert.deepEqual(await legacy.json(), { preview: seeded.preview });
  const legacyPicture = await call(base, `/v1/tasks/${seeded.taskId}/inbox/${seeded.itemId}/preview/${seeded.before}`, { owner: 'owner' });
  assert.equal(legacyPicture.status, 200);
  assert.equal(legacyPicture.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await legacyPicture.arrayBuffer()), seeded.bytes.get(seeded.before));
});
