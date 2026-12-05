import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { pngBytes } from '../fixtures/preview-assets.mjs';
import {
  INBOX_BODY_VERSION, MAX_INBOX_BODY_IMAGES, inboxBodyImageRefs, normaliseInboxBody, redactInboxBody, storedInboxBody,
} from '../src/inbox-body.mjs';
import { readTaskWorkspaceImage } from '../src/inbox-image-file.mjs';
import { PREVIEW_ASSET_UNATTACHED_TTL_MS } from '../src/preview-image.mjs';
import { openTaskStore } from '../src/task-store.mjs';

// The rich Markdown body of an Inbox item, at the three layers the feature has: the admission gate, the bounded read from
// the Task's own workspace, and the ledger's park. Everything here is ordinary, benign data - a real 4x3 flat-colour PNG, two
// temporary directories, and an ordinary text file that is not a picture.
//
// The claims:
//   - only a real Markdown parse decides what is an image: code blocks and inline code are examples, never reads;
//   - a source is a plain path inside the Task's own workspace, and a replaced or symlinked root cannot redefine that;
//   - what is stored is a snapshot - rewriting or deleting the file afterwards changes nothing;
//   - a replayed park re-reads nothing, and a refused body leaves no item and no picture behind;
//   - reading a body and its picture stays scoped to owner + Task + item.

const taskId = 'a'.repeat(32);
const T0 = 1_700_000_000_000;
const workspace = () => {
  const dir = mkdtempSync(join(tmpdir(), 'manolo-body-workspace-'));
  mkdirSync(join(dir, 'charts'), { recursive: true });
  return dir;
};

// --- The gate -------------------------------------------------------------------------------------------------------

test('the body gate parses Markdown, not text: code is an example, and only real image tokens are reads', () => {
  const markdown = [
    '## Latency', '', '![Chart](./charts/latency.png)', '',
    '`![inline](./nope.png)`', '',
    '```', '![fenced](./nope-2.png)', '```', '',
    '    ![indented](./nope-3.png)', '',
    '<img src="./html.png">', '',
    '![same file again](./charts/latency.png)',
  ].join('\n');
  const body = normaliseInboxBody(markdown);
  assert.equal(body.version, INBOX_BODY_VERSION);
  assert.deepEqual(body.images, [{ source: './charts/latency.png' }]);
  assert.equal(body.markdown.includes('nope'), true, 'the examples stay in the text the owner reads');
  // A repeated reference is one stored source but two renders, so the occurrence cap is what is enforced.
  assert.throws(() => normaliseInboxBody(Array.from({ length: MAX_INBOX_BODY_IMAGES + 1 }, () => '![](./a.png)').join('\n')),
    /names 9 images; the limit is 8/);
  assert.equal(normaliseInboxBody(Array.from({ length: MAX_INBOX_BODY_IMAGES }, () => '![](./a.png)').join('\n')).images.length, 1);
});

test('a source must be a plain relative path inside the workspace', () => {
  for (const source of ['https://example.test/a.png', '/etc/a.png', '../a.png', './charts/../../a.png', 'charts\\a.png',
    'a.png?x=1', 'a.png#frag', '%2e%2e/a.png', '', './charts//a.png', 'data:image/png;base64,AAAA']) {
    assert.throws(() => normaliseInboxBody(`![x](${source})`), /image|file/i, source);
  }
  // A leading `./` is retained exactly as the Markdown wrote it, and the reference form resolves like any other.
  assert.deepEqual(normaliseInboxBody('![x](./a.png)').images, [{ source: './a.png' }]);
  assert.deepEqual(normaliseInboxBody('![x][r]\n\n[r]: charts/b.png').images, [{ source: 'charts/b.png' }]);
  // The redacted text is what the sources are taken from, so a stored body always names what it shows.
  assert.deepEqual(redactInboxBody('![x](./charts/K7.png)', text => text.replace('K7', '**')).images, [{ source: './charts/**.png' }]);
});

test('a stored body is only a body if its Markdown and its sources still agree', () => {
  const stored = JSON.stringify({ version: 1, markdown: '![x](./a.png)', images: [{ source: './a.png', asset: 'b'.repeat(32) }] });
  const body = storedInboxBody(stored);
  assert.deepEqual(body.images, [{ source: './a.png', asset: 'b'.repeat(32) }]);
  assert.deepEqual(inboxBodyImageRefs(body), ['b'.repeat(32)]);
  assert.equal(storedInboxBody(JSON.stringify({ ...body, images: [{ source: './other.png', asset: 'b'.repeat(32) }] })), undefined);
  assert.equal(storedInboxBody(JSON.stringify({ ...body, images: [{ source: './a.png', asset: 'not-an-id' }] })), undefined);
  assert.equal(storedInboxBody(JSON.stringify({ ...body, version: 2 })), undefined);
  assert.equal(storedInboxBody('{'), undefined);
  assert.deepEqual(storedInboxBody(JSON.stringify({ version: 1, markdown: 'plain', images: [] })).images, []);
});

// --- The read -------------------------------------------------------------------------------------------------------

test('a picture is read from the Task workspace, and a replaced or escaped root is refused', t => {
  const dir = workspace();
  const outside = mkdtempSync(join(tmpdir(), 'manolo-body-outside-'));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); });
  const chart = pngBytes(4, 3, [10, 120, 200]);
  writeFileSync(join(dir, 'charts', 'latency.png'), chart);
  writeFileSync(join(dir, 'notes.txt'), 'not a picture');

  assert.ok(readTaskWorkspaceImage(dir, './charts/latency.png').bytes.equals(chart));
  assert.ok(readTaskWorkspaceImage(dir, 'charts/latency.png').bytes.equals(chart));
  // A file that is not a raster, and a path that is not a file, are the same refusal - and it names no path.
  assert.throws(() => readTaskWorkspaceImage(dir, './notes.txt'), /must be one of image\/png, image\/jpeg, image\/webp/);
  assert.throws(() => readTaskWorkspaceImage(dir, './missing.png'), /could not be read from this Task workspace/);
  assert.throws(() => readTaskWorkspaceImage(dir, './charts'), /could not be read/);
  let refusal;
  try { readTaskWorkspaceImage(dir, './notes.txt'); } catch (error) { refusal = error; }
  assert.match(refusal.message, /must be one of image\/png, image\/jpeg, image\/webp/);
  assert.equal(refusal.message.includes('notes'), false, 'the refusal names the rule, not the file');

  // An ordinary directory symlink inside the root that points outside it is refused: the descriptor's own path is not under
  // the root, whatever the string said.
  const linkDir = workspace();
  t.after(() => rmSync(linkDir, { recursive: true, force: true }));
  writeFileSync(join(outside, 'latency.png'), chart);
  rmSync(join(linkDir, 'charts'), { recursive: true, force: true });
  symlinkSync(outside, join(linkDir, 'charts'), 'dir');
  assert.throws(() => readTaskWorkspaceImage(linkDir, './charts/latency.png'), /could not be read/);

  // A *replaced root* is the sharper case: if the Task's directory is a symlink, realpath answers a different directory, and
  // the authorized root is fixed before anything is opened - so it is refused rather than silently redefined.
  const linkedRoot = join(tmpdir(), `manolo-body-root-link-${process.pid}-${Date.now()}`);
  symlinkSync(dir, linkedRoot, 'dir');
  t.after(() => rmSync(linkedRoot, { force: true }));
  assert.throws(() => readTaskWorkspaceImage(linkedRoot, './charts/latency.png'), /could not be read/);
});

// --- The Task workspace root -----------------------------------------------------------------------------------------

test('the Task workspace root is the one this pod generated, not the path a record names', async t => {
  const { openTaskGit } = await import('../src/task-git.mjs');
  const { resolve } = await import('node:path');
  const dataDir = mkdtempSync(join(tmpdir(), 'manolo-body-git-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const git = openTaskGit({ dataDir });
  const created = await git.prepareScratch(taskId);
  assert.equal(git.workspaceRoot(taskId), resolve(join(dataDir, 'task-workspaces', taskId)));
  // A record that now names another path, another Task, or a cleaned workspace answers nothing at all: the path is generated,
  // so a rewritten record can only disagree with it.
  const metaPath = join(dataDir, 'task-worktrees', `${taskId}.json`);
  for (const meta of [{ ...created, path: '/etc' }, { ...created, taskId: 'b'.repeat(32) }, { ...created, kind: 'cleaned' }]) {
    writeFileSync(metaPath, JSON.stringify(meta));
    assert.equal(git.workspaceRoot(taskId), undefined, JSON.stringify(meta));
  }
  assert.equal(git.workspaceRoot('b'.repeat(32)), undefined, 'a Task with no record has no workspace');
});

test('a configured data directory that is a symlink keeps its logical paths and still yields a canonical image root', async t => {
  const { openTaskGit } = await import('../src/task-git.mjs');
  const { resolve } = await import('node:path');
  const { realpathSync } = await import('node:fs');
  const real = mkdtempSync(join(tmpdir(), 'manolo-body-git-real-'));
  const link = `${real}-link`;
  t.after(() => { rmSync(real, { recursive: true, force: true }); rmSync(link, { force: true }); });
  symlinkSync(real, link, 'dir');
  const git = openTaskGit({ dataDir: link });
  const created = await git.prepareScratch(taskId);
  // Every existing behaviour keeps the logical path the operator configured, records included.
  assert.equal(created.path, resolve(join(link, 'task-workspaces', taskId)));
  const meta = JSON.parse((await import('node:fs')).readFileSync(join(real, 'task-worktrees', `${taskId}.json`), 'utf8'));
  assert.equal(meta.path, created.path);
  // The root the picture reader is handed is the canonical equivalent, so its own fail-closed check holds on both spellings.
  const root = git.workspaceRoot(taskId);
  assert.equal(root, realpathSync(join(real, 'task-workspaces', taskId)));
  writeFileSync(join(root, 'chart.png'), pngBytes(4, 3));
  assert.ok(readTaskWorkspaceImage(root, './chart.png').bytes.length > 0);
});

// A picture this Task captured in an earlier call, bound to an earlier item - what fills a near-full pool.
const attachTo = (store, taskId, itemId) => store.db
  .prepare('UPDATE task_preview_assets SET attached_item_id=? WHERE task_id=?').run(itemId, taskId);

test('a body whose pictures no longer fit the Task budget is refused whole, and no picture is evicted to make room', t => {
  const dir = workspace();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'charts', 'one.png'), pngBytes(4, 3, [1, 2, 3]));
  writeFileSync(join(dir, 'charts', 'two.png'), pngBytes(4, 3, [4, 5, 6]));
  const { store, taskId: id, executionId, submissionId } = openLedger();
  t.after(() => store.db.close());
  const NOW = Date.now();
  // One below the count limit, every row attached to an earlier item: there is no spare capture to reclaim, so a two-picture
  // body can fit its first picture and not its second.
  for (let index = 0; index < 31; index += 1) {
    store.putPreviewAsset({ taskId: id, bytes: pngBytes(4, 3, [index, 8, 90]), mime: 'image/png', now: NOW });
  }
  attachTo(store, id, 'earlier-item');
  const readImage = source => readTaskWorkspaceImage(dir, source);

  assert.throws(() => store.park({
    taskId: id, executionId, kind: 'report', prompt: 'two pictures',
    body: '![one](./charts/one.png)\n\n![two](./charts/two.png)',
    readImage, key: 'park-budget', submissionId, now: NOW + 2,
  }), error => error.statusCode === 429);
  // Nothing changed by the refusal: no item, no body naming a picture that was rolled back, no fresh asset, and no earlier
  // binding moved.
  assert.equal(store.get('scope', id).items.length, 0);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM task_inbox_items').get().count, 0);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM task_preview_assets WHERE task_id=?').get(id).count, 31);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM task_preview_assets WHERE task_id=? AND attached_item_id=?')
    .get(id, 'earlier-item').count, 31);

  // One picture fits the single remaining slot, and the post stores exactly what it named - the id it answers is real.
  const parked = store.park({
    taskId: id, executionId, kind: 'report', prompt: 'one picture', body: '![one](./charts/one.png)',
    readImage, key: 'park-budget-ok', submissionId, now: NOW + 3,
  });
  const body = store.inboxBody('scope', id, parked.itemId);
  assert.equal(body.images.length, 1);
  assert.ok(store.inboxPreviewAsset('scope', id, parked.itemId, body.images[0].asset), 'the id the body names is answerable');
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM task_preview_assets WHERE task_id=? AND attached_item_id=?')
    .get(id, 'earlier-item').count, 31, 'no earlier picture was taken');
});

test('a mixed preview and body keeps every named legacy asset attached, or refuses as one transaction', t => {
  const dir = workspace();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'charts', 'one.png'), pngBytes(4, 3, [7, 7, 7]));
  const NOW = Date.now();
  const readImage = source => readTaskWorkspaceImage(dir, source);
  const previewOf = assetId => ({ frames: [{ blocks: [{ kind: 'text', text: 'Checkout panel.' }],
    images: { before: { asset: assetId, alt: 'Before' }, after: { asset: assetId, alt: 'After' } } }] });

  // A pool one below the limit with a single reclaimable capture, and a legacy preview reference that is still unattached when
  // the park starts - exactly the reference a naive sweep would drop to make room for the body's picture.
  const first = openLedger();
  t.after(() => first.store.db.close());
  for (let index = 0; index < 30; index += 1) {
    first.store.putPreviewAsset({ taskId: first.taskId, bytes: pngBytes(4, 3, [index, 3, 3]), mime: 'image/png', now: NOW });
  }
  attachTo(first.store, first.taskId, 'earlier-item');
  const spare = first.store.putPreviewAsset({ taskId: first.taskId, bytes: pngBytes(3, 3, [1, 1, 1]), mime: 'image/png', now: NOW + 1 });
  const named = first.store.putPreviewAsset({ taskId: first.taskId, bytes: pngBytes(5, 4, [9, 9, 200]), mime: 'image/png', now: NOW + 2 });
  const parked = first.store.park({
    taskId: first.taskId, executionId: first.executionId, kind: 'report', prompt: 'preview and body',
    preview: previewOf(named.assetId), body: '![one](./charts/one.png)', readImage,
    key: 'park-mixed', submissionId: first.submissionId, now: NOW + 3,
  });
  // Both payloads' pictures are answerable: the preview's reference survived, the body's snapshot is there, and the only row
  // the budget reclaimed was the unattached capture.
  assert.equal(first.store.inboxPreviewAsset('scope', first.taskId, parked.itemId, named.assetId).height, 4);
  const bodyAsset = first.store.inboxBody('scope', first.taskId, parked.itemId).images[0].asset;
  assert.ok(first.store.inboxPreviewAsset('scope', first.taskId, parked.itemId, bodyAsset));
  assert.equal(first.store.previewAssetOwner(first.taskId, spare.assetId), false, 'only the spare capture was reclaimed');
  assert.equal(first.store.db.prepare('SELECT COUNT(*) AS count FROM task_preview_assets WHERE task_id=? AND attached_item_id=?')
    .get(first.taskId, parked.itemId).count, 2);

  // Now with no slot at all: the whole park is refused as one transaction. The item is not written, no asset is created, and
  // the earlier item's bindings are exactly as they were.
  const second = openLedger();
  t.after(() => second.store.db.close());
  for (let index = 0; index < 32; index += 1) {
    second.store.putPreviewAsset({ taskId: second.taskId, bytes: pngBytes(4, 3, [index, 4, 4]), mime: 'image/png', now: NOW });
  }
  attachTo(second.store, second.taskId, 'earlier-item');
  const stranded = second.store.db.prepare('SELECT id FROM task_preview_assets WHERE task_id=? ORDER BY rowid LIMIT 1').get(second.taskId);
  assert.throws(() => second.store.park({
    taskId: second.taskId, executionId: second.executionId, kind: 'report', prompt: 'no room',
    preview: previewOf(stranded.id), body: '![one](./charts/one.png)', readImage,
    key: 'park-full', submissionId: second.submissionId, now: NOW + 4,
  }), error => error.statusCode === 429);
  assert.equal(second.store.get('scope', second.taskId).items.length, 0);
  assert.equal(second.store.db.prepare('SELECT COUNT(*) AS count FROM task_inbox_items').get().count, 0);
  assert.equal(second.store.db.prepare('SELECT COUNT(*) AS count FROM task_preview_assets WHERE task_id=?').get(second.taskId).count, 32);
  assert.equal(second.store.db.prepare('SELECT COUNT(*) AS count FROM task_preview_assets WHERE task_id=? AND attached_item_id=?')
    .get(second.taskId, 'earlier-item').count, 32);
  assert.equal(second.store.db.prepare('SELECT COUNT(*) AS count FROM task_preview_assets WHERE task_id=? AND attached_item_id IS NULL')
    .get(second.taskId).count, 0);
});

test('a legacy preview reference older than retention is refused, never revived by the post that names it', t => {
  const dir = workspace();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'charts', 'one.png'), pngBytes(4, 3, [5, 5, 5]));
  const { store, taskId: id, executionId, submissionId } = openLedger();
  t.after(() => store.db.close());
  const NOW = Date.now();
  // A capture from an earlier call that has already left its unattached window. No later insert sweeps it, so the row is still
  // on disk when the park starts - exactly the state a routine read would already refuse.
  const stale = store.putPreviewAsset({
    taskId: id, bytes: pngBytes(4, 3, [9, 9, 9]), mime: 'image/png', now: NOW - PREVIEW_ASSET_UNATTACHED_TTL_MS - 60_000,
  });
  const preview = { frames: [{ blocks: [{ kind: 'text', text: 'Checkout panel.' }],
    images: { before: { asset: stale.assetId, alt: 'Before' }, after: { asset: stale.assetId, alt: 'After' } } }] };

  // Naming it does not resurrect it: retention is applied before the reference is checked, so this is an ordinary missing id.
  assert.throws(() => store.park({
    taskId: id, executionId, kind: 'report', prompt: 'stale reference', preview,
    body: '![one](./charts/one.png)', readImage: source => readTaskWorkspaceImage(dir, source),
    key: 'park-stale', submissionId, now: NOW,
  }), error => error.statusCode === 400);
  // The whole park is atomic with it: no item, no body snapshot, and the aged row is exactly as it was - still there, still
  // unattached, and never revived by a post that named it (the retention pass that removed it ran inside the refused
  // transaction, so nothing about it changed either).
  assert.equal(store.get('scope', id).items.length, 0);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM task_inbox_items').get().count, 0);
  const aged = store.db.prepare('SELECT attached_item_id FROM task_preview_assets WHERE id=?').get(stale.assetId);
  assert.equal(aged.attached_item_id, null, 'the stale reference is not pre-attached');
  assert.equal(store.previewAssetOwner(id, stale.assetId), true, 'the row itself is untouched by the refusal');
  // A fresh capture and the same body still park normally afterwards.
  const fresh = store.putPreviewAsset({ taskId: id, bytes: pngBytes(4, 3, [8, 8, 8]), mime: 'image/png', now: NOW + 1 });
  const parked = store.park({
    taskId: id, executionId, kind: 'report', prompt: 'fresh reference',
    preview: { frames: [{ blocks: [{ kind: 'text', text: 'Checkout panel.' }],
      images: { before: { asset: fresh.assetId, alt: 'Before' }, after: { asset: fresh.assetId, alt: 'After' } } }] },
    body: '![one](./charts/one.png)', readImage: source => readTaskWorkspaceImage(dir, source),
    key: 'park-fresh', submissionId, now: NOW + 2,
  });
  assert.ok(store.inboxPreviewAsset('scope', id, parked.itemId, fresh.assetId));
  assert.ok(store.inboxPreviewAsset('scope', id, parked.itemId, store.inboxBody('scope', id, parked.itemId).images[0].asset));
});

// --- The ledger's park ----------------------------------------------------------------------------------------------

function openLedger() {
  const store = openTaskStore(new DatabaseSync(':memory:'));
  const created = store.create({
    owner: 'owner', agent: 'agent', scope: 'scope', originTurnId: 'turn-origin', title: 'Body report',
    input: 'write a report', finishRequired: false, key: 'create-1', now: T0,
  });
  const claimed = store.claim(T0);
  assert.equal(claimed.id, created.id);
  const submissionId = 'submission-1';
  store.recordAdmission({ taskId: created.id, executionId: claimed.execution_id, submissionId, now: T0 });
  return { store, taskId: created.id, executionId: claimed.execution_id, submissionId };
}

test('a body is stored with its picture, is immutable afterwards, and a replay reads nothing', t => {
  const dir = workspace();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const chart = pngBytes(6, 4, [30, 90, 60]);
  writeFileSync(join(dir, 'charts', 'latency.png'), chart);
  const { store, taskId: id, executionId, submissionId } = openLedger();
  t.after(() => store.db.close());
  // Every park is stamped with the real clock: a picture's retention window is measured from the item, so a body posted
  // "now" is answerable for the review window, exactly as a captured one is.
  const NOW = Date.now();
  let reads = 0;
  const park = (key, readImage) => store.park({
    taskId: id, executionId, kind: 'report', prompt: 'Review the latency chart.',
    body: '## Latency\n\n![Chart](./charts/latency.png)\n\nMedian fell to 120 ms.', readImage,
    key, submissionId, now: NOW,
  });
  const parked = park('park-1', source => { reads += 1; return readTaskWorkspaceImage(dir, source); });
  assert.equal(reads, 1);

  // The item says it has a body; nothing routine carries the text or the path.
  const detail = store.get('scope', id);
  assert.equal(detail.items[0].hasBody, true);
  assert.equal(JSON.stringify(detail.items).includes('Median fell'), false);
  assert.equal(JSON.stringify(store.openItems('scope')).includes('latency.png'), false);
  assert.equal(JSON.stringify(detail.activeItem ?? {}).includes('Median fell'), false);

  // The scoped read is the body, with the ledger's own picture id beside the exact source the Markdown names.
  const body = store.inboxBody('scope', id, parked.itemId);
  assert.equal(body.markdown.includes('Median fell to 120 ms.'), true);
  assert.deepEqual(body.images.map(image => image.source), ['./charts/latency.png']);
  assert.match(body.images[0].asset, /^[0-9a-f]{32}$/);
  const asset = store.inboxPreviewAsset('scope', id, parked.itemId, body.images[0].asset);
  assert.ok(asset.data.equals(chart), 'the exact bytes the file held when the item was parked');

  // Snapshot, not a link: rewriting and then deleting the file changes nothing the owner reads.
  writeFileSync(join(dir, 'charts', 'latency.png'), pngBytes(3, 3, [200, 10, 10]));
  assert.ok(store.inboxPreviewAsset('scope', id, parked.itemId, body.images[0].asset).data.equals(chart));
  rmSync(join(dir, 'charts', 'latency.png'));
  assert.ok(store.inboxPreviewAsset('scope', id, parked.itemId, body.images[0].asset).data.equals(chart));

  // And a replay of the same park returns the same receipt without touching the file at all.
  const replay = park('park-1', () => { throw new Error('a replay must not read the workspace'); });
  assert.deepEqual(replay, parked);
  assert.equal(reads, 1);
  assert.equal(store.get('scope', id).items.length, 1);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM task_preview_assets').get().count, 1);
});

test('a refused body opens no item and stores no picture, and the pictures stay scoped', t => {
  const dir = workspace();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'charts', 'latency.png'), pngBytes(4, 3));
  writeFileSync(join(dir, 'notes.txt'), 'not a picture');
  const { store, taskId: id, executionId, submissionId } = openLedger();
  t.after(() => store.db.close());
  const readImage = source => readTaskWorkspaceImage(dir, source);
  const NOW = Date.now();

  // Two images, the second not a raster: the whole park is refused, so not even the first picture is left behind.
  assert.throws(() => store.park({
    taskId: id, executionId, kind: 'report', prompt: 'two images',
    body: '![ok](./charts/latency.png)\n\n![bad](./notes.txt)', readImage, key: 'park-bad', submissionId, now: NOW,
  }), error => error.statusCode === 400);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM task_inbox_items').get().count, 0);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM task_preview_assets').get().count, 0);
  assert.equal(store.get('scope', id).items.length, 0);

  // A body whose picture the pod cannot read at all is the same refusal.
  assert.throws(() => store.park({
    taskId: id, executionId, kind: 'report', prompt: 'gone', body: '![x](./charts/missing.png)', readImage,
    key: 'park-missing', submissionId, now: NOW + 1,
  }), error => error.statusCode === 400);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM task_inbox_items').get().count, 0);

  // The good park, then every scope mismatch is the same absence.
  const parked = store.park({
    taskId: id, executionId, kind: 'report', prompt: 'one image', body: '![Chart](./charts/latency.png)', readImage,
    key: 'park-ok', submissionId, now: NOW + 2,
  });
  const assetId = store.inboxBody('scope', id, parked.itemId).images[0].asset;
  assert.equal(store.inboxBody('other-scope', id, parked.itemId), undefined);
  assert.equal(store.inboxBody('scope', 'f'.repeat(32), parked.itemId), undefined);
  assert.equal(store.inboxBody('scope', id, 'e'.repeat(32)), undefined);
  assert.equal(store.inboxPreviewAsset('other-scope', id, parked.itemId, assetId), undefined);
  assert.equal(store.inboxPreviewAsset('scope', 'f'.repeat(32), parked.itemId, assetId), undefined);
  assert.equal(store.inboxPreviewAsset('scope', id, 'e'.repeat(32), assetId), undefined);
  // An id the item never named is not answerable through it, even though the Task does hold it.
  const stray = store.putPreviewAsset({ taskId: id, bytes: pngBytes(2, 2), mime: 'image/png', now: NOW + 3 });
  assert.equal(store.inboxPreviewAsset('scope', id, parked.itemId, stray.assetId), undefined);
  // A body without pictures is stored as such, and an item written before this feature simply has no `hasBody`.
  const other = openLedger();
  t.after(() => other.store.db.close());
  const plain = other.store.park({
    taskId: other.taskId, executionId: other.executionId, kind: 'question', prompt: 'Prose only.',
    body: '## Notes\n\nNo pictures here.', key: 'park-plain', submissionId: other.submissionId, now: NOW + 4,
  });
  assert.deepEqual(other.store.inboxBody('scope', other.taskId, plain.itemId).images, []);
  const legacy = other.store.db.prepare('SELECT id FROM task_inbox_items WHERE id=?').get(plain.itemId);
  other.store.db.prepare('UPDATE task_inbox_items SET body=NULL WHERE id=?').run(legacy.id);
  assert.equal(other.store.get('scope', other.taskId).items[0].hasBody, undefined, 'an item without a body says nothing');
  assert.equal(other.store.inboxBody('scope', other.taskId, plain.itemId), undefined);
});
