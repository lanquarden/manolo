import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { pngBytes, seedRaster } from '../fixtures/preview-assets.mjs';
import {
  INBOX_BODY_VERSION, MAX_INBOX_BODY_IMAGES, inboxBodyImageRefs, normaliseInboxBody, redactInboxBody, storedInboxBody,
} from '../src/inbox-body.mjs';
import { readTaskWorkspaceImage } from '../src/inbox-image-file.mjs';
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
    seedRaster(store, id, NOW, { attachedItemId: 'earlier-item' });
  }
  const readImage = source => readTaskWorkspaceImage(dir, source);

  assert.throws(() => store.park({
    taskId: id, executionId, kind: 'report', title: 'Two pictures',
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
    taskId: id, executionId, kind: 'report', title: 'One picture', body: '![one](./charts/one.png)',
    readImage, key: 'park-budget-ok', submissionId, now: NOW + 3,
  });
  const body = store.inboxBody('scope', id, parked.itemId);
  assert.equal(body.images.length, 1);
  assert.ok(store.inboxAsset('scope', id, parked.itemId, body.images[0].asset), 'the id the body names is answerable');
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM task_preview_assets WHERE task_id=? AND attached_item_id=?')
    .get(id, 'earlier-item').count, 31, 'no earlier picture was taken');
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
    taskId: id, executionId, kind: 'report', title: 'Review the latency chart.',
    body: '## Latency\n\n![Chart](./charts/latency.png)\n\nMedian fell to 120 ms.', readImage,
    key, submissionId, now: NOW,
  });
  const parked = park('park-1', source => { reads += 1; return readTaskWorkspaceImage(dir, source); });
  assert.equal(reads, 1);

  // The routine projection carries the title and nothing of the body.
  const detail = store.get('scope', id);
  assert.equal(detail.items[0].title, 'Review the latency chart.');
  assert.equal(JSON.stringify(detail.items).includes('Median fell'), false);
  assert.equal(JSON.stringify(store.openItems('scope')).includes('latency.png'), false);
  assert.equal(JSON.stringify(detail.activeItem ?? {}).includes('Median fell'), false);

  // The scoped read is the body, with the ledger's own picture id beside the exact source the Markdown names.
  const body = store.inboxBody('scope', id, parked.itemId);
  assert.equal(body.markdown.includes('Median fell to 120 ms.'), true);
  assert.deepEqual(body.images.map(image => image.source), ['./charts/latency.png']);
  assert.match(body.images[0].asset, /^[0-9a-f]{32}$/);
  const asset = store.inboxAsset('scope', id, parked.itemId, body.images[0].asset);
  assert.ok(asset.data.equals(chart), 'the exact bytes the file held when the item was parked');

  // Snapshot, not a link: rewriting and then deleting the file changes nothing the owner reads.
  writeFileSync(join(dir, 'charts', 'latency.png'), pngBytes(3, 3, [200, 10, 10]));
  assert.ok(store.inboxAsset('scope', id, parked.itemId, body.images[0].asset).data.equals(chart));
  rmSync(join(dir, 'charts', 'latency.png'));
  assert.ok(store.inboxAsset('scope', id, parked.itemId, body.images[0].asset).data.equals(chart));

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
    taskId: id, executionId, kind: 'report', title: 'Two images',
    body: '![ok](./charts/latency.png)\n\n![bad](./notes.txt)', readImage, key: 'park-bad', submissionId, now: NOW,
  }), error => error.statusCode === 400);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM task_inbox_items').get().count, 0);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM task_preview_assets').get().count, 0);
  assert.equal(store.get('scope', id).items.length, 0);

  // A body whose picture the pod cannot read at all is the same refusal.
  assert.throws(() => store.park({
    taskId: id, executionId, kind: 'report', title: 'Gone', body: '![x](./charts/missing.png)', readImage,
    key: 'park-missing', submissionId, now: NOW + 1,
  }), error => error.statusCode === 400);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM task_inbox_items').get().count, 0);

  // The good park, then every scope mismatch is the same absence.
  const parked = store.park({
    taskId: id, executionId, kind: 'report', title: 'One image', body: '![Chart](./charts/latency.png)', readImage,
    key: 'park-ok', submissionId, now: NOW + 2,
  });
  const assetId = store.inboxBody('scope', id, parked.itemId).images[0].asset;
  assert.equal(store.inboxBody('other-scope', id, parked.itemId), undefined);
  assert.equal(store.inboxBody('scope', 'f'.repeat(32), parked.itemId), undefined);
  assert.equal(store.inboxBody('scope', id, 'e'.repeat(32)), undefined);
  assert.equal(store.inboxAsset('other-scope', id, parked.itemId, assetId), undefined);
  assert.equal(store.inboxAsset('scope', 'f'.repeat(32), parked.itemId, assetId), undefined);
  assert.equal(store.inboxAsset('scope', id, 'e'.repeat(32), assetId), undefined);
  // An id the item never named is not answerable through it, even though the Task does hold it.
  const stray = seedRaster(store, id, NOW + 3);
  assert.equal(store.inboxAsset('scope', id, parked.itemId, stray), undefined);
  // A body without pictures is stored with an empty image list.
  const other = openLedger();
  t.after(() => other.store.db.close());
  const plain = other.store.park({
    taskId: other.taskId, executionId: other.executionId, kind: 'question', title: 'Prose only.',
    body: '## Notes\n\nNo pictures here.', key: 'park-plain', submissionId: other.submissionId, now: NOW + 4,
  });
  assert.deepEqual(other.store.inboxBody('scope', other.taskId, plain.itemId).images, []);
  assert.equal(other.store.get('scope', other.taskId).items[0].title, 'Prose only.');
});
