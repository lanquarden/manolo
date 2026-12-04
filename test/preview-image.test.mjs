import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { HTML_DOCUMENT, SVG_DOCUMENT, jpegHeaderBytes, pngBytes, webpHeaderBytes } from '../fixtures/preview-assets.mjs';
import { PREVIEW_VERSION } from '../src/inbox-preview.mjs';
import {
  MAX_PREVIEW_ASSET_BYTES, MAX_PREVIEW_ASSET_PIXELS, MAX_PREVIEW_ASSET_SIDE, MAX_PREVIEW_TASK_ASSETS,
  PREVIEW_ASSET_ID, PREVIEW_ASSET_MIMES, PREVIEW_ASSET_SWEEP_MS, PREVIEW_ASSET_TTL_MS, PREVIEW_ASSET_UNATTACHED_TTL_MS,
  normalisePreviewAsset, rasterSize, sniffRaster, validPreviewAssetId,
} from '../src/preview-image.mjs';
import { openTaskStore } from '../src/task-store.mjs';

// The preview image gate and the ledger's asset rows, proved without a browser and without a pod. Everything here is
// benign synthetic raster data (`fixtures/preview-assets.mjs`): a real 4x3 PNG, and header-only JPEG and WebP byte strings
// that exist only to show that dimensions are read from the bytes. No exploit is built and no real image is read.

const T0 = 1_700_000_000_000;
const ASSET = id => id.repeat(32).slice(0, 32);

function fixture(store, { now = T0, scope = 'scope', key = 'create-1', title = 'Pictures' } = {}) {
  const task = store.create({ owner: 'owner', agent: 'agent', scope, originTurnId: 'turn', title, input: 'Do it', now, key });
  const claimed = store.claim(now);
  const executionId = claimed.execution_id;
  store.recordAdmission({ taskId: task.id, executionId, submissionId: `submission-${key}`, now });
  return { taskId: task.id, executionId, submissionId: `submission-${key}` };
}

const pair = (before, after = before) => ({
  before: { asset: before, alt: 'The screen before the change' },
  after: { asset: after, alt: 'The screen after the change' },
});

function parkWith(store, owner, preview) {
  return store.park({
    taskId: owner.taskId, executionId: owner.executionId, kind: 'report', prompt: 'Review the pair.', preview,
    key: `park-${Math.random()}`, submissionId: owner.submissionId, now: T0 + 1,
  });
}

test('the type and the dimensions come from the bytes, and only inert raster formats are accepted', () => {
  const png = pngBytes(4, 3);
  const jpeg = jpegHeaderBytes(800, 600);
  const webp = webpHeaderBytes(640, 480);
  assert.equal(sniffRaster(png), 'image/png');
  assert.equal(sniffRaster(jpeg), 'image/jpeg');
  assert.equal(sniffRaster(webp), 'image/webp');
  assert.deepEqual(rasterSize(png), { width: 4, height: 3 });
  assert.deepEqual(rasterSize(jpeg), { width: 800, height: 600 });
  assert.deepEqual(rasterSize(webp), { width: 640, height: 480 });

  // A document is not a picture, whatever a producer calls it: SVG and HTML are refused by the sniff alone, and so is a GIF
  // (it can animate) and anything unrecognised.
  const gif = Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'latin1');
  for (const bytes of [SVG_DOCUMENT, HTML_DOCUMENT, gif, Buffer.alloc(0), Buffer.from('not an image at all')]) {
    assert.equal(sniffRaster(bytes), undefined, bytes.subarray(0, 8).toString('latin1'));
    assert.throws(() => normalisePreviewAsset({ bytes }), /must be one of image\/png, image\/jpeg, image\/webp|must be bytes/, 'refused');
  }
  // A header that claims to be a PNG but has no readable IHDR is refused rather than stored as a picture of unknown size.
  const truncated = Buffer.concat([png.subarray(0, 8), Buffer.alloc(40)]);
  assert.equal(sniffRaster(truncated), 'image/png');
  assert.equal(rasterSize(truncated), undefined);
  assert.throws(() => normalisePreviewAsset({ bytes: truncated }), /header cannot be read/);

  // The claimed type is checked against the bytes instead of being trusted in their place.
  assert.throws(() => normalisePreviewAsset({ bytes: png, mime: 'image/jpeg' }), /does not match its bytes/);
  assert.deepEqual(normalisePreviewAsset({ bytes: png, mime: 'image/png' }),
    { mime: 'image/png', width: 4, height: 3, bytes: png });

  assert.deepEqual(PREVIEW_ASSET_MIMES, ['image/png', 'image/jpeg', 'image/webp']);
  assert.equal(validPreviewAssetId(ASSET('a')), true);
  for (const id of ['', 'A'.repeat(32), 'a'.repeat(31), 'a'.repeat(33), `${'a'.repeat(31)}/`, '../' + 'a'.repeat(29), 7]) {
    assert.equal(validPreviewAssetId(id), false, String(id));
  }
  assert.match(String(PREVIEW_ASSET_ID), /\[0-9a-f\]/);
});

test('byte, side and pixel caps are enforced on the bytes before anything is stored or served', () => {
  // One byte over the byte cap: refused by size, before the bytes are sniffed for what they are.
  const large = Buffer.concat([pngBytes(2, 2), Buffer.alloc(MAX_PREVIEW_ASSET_BYTES)]);
  assert.ok(large.length > MAX_PREVIEW_ASSET_BYTES);
  assert.throws(() => normalisePreviewAsset({ bytes: large }), new RegExp(`${MAX_PREVIEW_ASSET_BYTES}`));

  // A small PNG header that claims a huge picture: the pixel cap is decided from the header, so the pod never has to decode
  // it to find out, and the owner's browser is never handed a decompression bomb.
  const wide = Buffer.from(pngBytes(1, 1));
  wide.writeUInt32BE(MAX_PREVIEW_ASSET_SIDE + 1, 16);
  assert.throws(() => normalisePreviewAsset({ bytes: wide }), /a side may be at most/);
  const tall = Buffer.from(pngBytes(1, 1));
  tall.writeUInt32BE(MAX_PREVIEW_ASSET_SIDE, 16);
  tall.writeUInt32BE(MAX_PREVIEW_ASSET_SIDE, 20);
  assert.ok(MAX_PREVIEW_ASSET_SIDE * MAX_PREVIEW_ASSET_SIDE > MAX_PREVIEW_ASSET_PIXELS);
  assert.throws(() => normalisePreviewAsset({ bytes: tall }), /the limit is 2400000 pixels/);

  // The same caps apply to a JPEG and a WebP, because they are parsed from their own headers too.
  assert.throws(() => normalisePreviewAsset({ bytes: jpegHeaderBytes(MAX_PREVIEW_ASSET_SIDE + 1, 10) }), /a side may be at most/);
  assert.throws(() => normalisePreviewAsset({ bytes: webpHeaderBytes(MAX_PREVIEW_ASSET_SIDE + 1, 10) }), /a side may be at most/);
});

test('a capture is stored beside the Task that took it, and only that Task may attach it', () => {
  const store = openTaskStore(new DatabaseSync(':memory:'));
  try {
    const one = fixture(store, { key: 'one' });
    const two = fixture(store, { key: 'two' });
    const asset = store.putPreviewAsset({ taskId: one.taskId, bytes: pngBytes(4, 3), mime: 'image/png', now: T0 });
    assert.match(asset.assetId, /^[0-9a-f]{32}$/);
    assert.deepEqual({ width: asset.width, height: asset.height, mime: asset.mime }, { width: 4, height: 3, mime: 'image/png' });
    assert.equal(store.previewAssetOwner(one.taskId, asset.assetId), true);
    assert.equal(store.previewAssetOwner(two.taskId, asset.assetId), false, 'another Task does not own the capture');

    // Refusals happen at the ledger's own write, so a tool that forgot to validate cannot store a document as a picture.
    assert.throws(() => store.putPreviewAsset({ taskId: one.taskId, bytes: SVG_DOCUMENT, mime: 'image/svg+xml' }), /must be one of/);
    assert.throws(() => store.putPreviewAsset({ taskId: 'f'.repeat(32), bytes: pngBytes(), mime: 'image/png' }), /task not found/);

    // The item names it, and the read resolves owner, Task, item and id together.
    const parked = parkWith(store, one, {
      title: 'Billing', frames: [{ label: 'Before', blocks: [{ kind: 'text', text: 'One.' }], images: pair(asset.assetId) }],
    });
    const read = store.inboxPreviewAsset('scope', one.taskId, parked.itemId, asset.assetId, { now: T0 + 2 });
    assert.equal(read.mime, 'image/png');
    assert.deepEqual([read.width, read.height], [4, 3]);
    assert.ok(read.data.equals(pngBytes(4, 3)));
    // Another owner's scope, another Task, another item, another asset id and an id this item does not name are the same
    // answer, so a caller cannot probe for the difference.
    assert.equal(store.inboxPreviewAsset('other-scope', one.taskId, parked.itemId, asset.assetId, { now: T0 + 2 }), undefined);
    assert.equal(store.inboxPreviewAsset('scope', two.taskId, parked.itemId, asset.assetId, { now: T0 + 2 }), undefined);
    assert.equal(store.inboxPreviewAsset('scope', one.taskId, 'e'.repeat(32), asset.assetId, { now: T0 + 2 }), undefined);
    assert.equal(store.inboxPreviewAsset('scope', one.taskId, parked.itemId, 'd'.repeat(32), { now: T0 + 2 }), undefined);

    // A second capture of the same Task that the payload does not name is not readable through that item either.
    const spare = store.putPreviewAsset({ taskId: one.taskId, bytes: pngBytes(2, 2), mime: 'image/png', now: T0 + 1 });
    assert.equal(store.inboxPreviewAsset('scope', one.taskId, parked.itemId, spare.assetId, { now: T0 + 2 }), undefined);
  } finally {
    store.db.close();
  }
});

test('a payload that names another Task’s picture is refused and opens no item', () => {
  const store = openTaskStore(new DatabaseSync(':memory:'));
  try {
    const one = fixture(store, { key: 'one' });
    const two = fixture(store, { key: 'two' });
    const theirs = store.putPreviewAsset({ taskId: two.taskId, bytes: pngBytes(), mime: 'image/png', now: T0 });
    const preview = { frames: [{ label: 'Before', blocks: [{ kind: 'text', text: 'One.' }], images: pair(theirs.assetId) }] };
    assert.throws(() => parkWith(store, one, preview), /not attached to this Task/);
    assert.equal(store.get('scope', one.taskId).items.length, 0, 'a refused park writes no item');
    // The Task that did capture it can attach it, and only its own item can read it.
    const parked = parkWith(store, two, preview);
    assert.ok(store.inboxPreviewAsset('scope', two.taskId, parked.itemId, theirs.assetId, { now: T0 + 2 }));
  } finally {
    store.db.close();
  }
});

test('routine reads carry the count of pairs and never an asset id, a label or a byte', () => {
  const store = openTaskStore(new DatabaseSync(':memory:'));
  try {
    const one = fixture(store);
    const before = store.putPreviewAsset({ taskId: one.taskId, bytes: pngBytes(), mime: 'image/png', now: T0 });
    const after = store.putPreviewAsset({ taskId: one.taskId, bytes: pngBytes(3, 3, [10, 20, 30]), mime: 'image/png', now: T0 + 1 });
    const parked = parkWith(store, one, {
      title: 'Billing', caption: 'One invoice listed, then two.',
      frames: [
        { label: 'Stage one', blocks: [{ kind: 'text', text: 'One.' }],
          images: { before: { asset: before.assetId, alt: 'BEFORE-ALT' }, after: { asset: after.assetId, alt: 'AFTER-ALT' } } },
        { label: 'Stage two', blocks: [{ kind: 'text', text: 'Two.' }] },
      ],
    });
    const [listed] = store.openItems('scope');
    assert.deepEqual(listed.preview, { version: PREVIEW_VERSION, frames: 2, images: 1, title: 'Billing' });
    assert.equal(JSON.stringify(listed).includes(before.assetId), false, 'a list carries no asset id');
    assert.equal(JSON.stringify(listed).includes('AFTER-ALT'), false);
    const detail = store.get('scope', one.taskId);
    assert.equal(JSON.stringify(detail).includes(after.assetId), false, 'a Task detail carries no asset id');
    assert.equal(JSON.stringify(detail).includes('data:image'), false);
    // The payload itself names the ids, and only the scoped read returns it.
    assert.deepEqual(store.inboxPreview('scope', one.taskId, parked.itemId).frames[0].images.after.asset, after.assetId);
  } finally {
    store.db.close();
  }
});

test('retention drops what nothing attached, what aged out, and what belongs to a Task that is gone', () => {
  const store = openTaskStore(new DatabaseSync(':memory:'));
  try {
    const one = fixture(store, { key: 'one' });
    const attached = store.putPreviewAsset({ taskId: one.taskId, bytes: pngBytes(), mime: 'image/png', now: T0 });
    const parked = parkWith(store, one, {
      frames: [{ label: 'Before', blocks: [{ kind: 'text', text: 'One.' }], images: pair(attached.assetId) }],
    });
    const unattached = store.putPreviewAsset({ taskId: one.taskId, bytes: pngBytes(3, 3), mime: 'image/png', now: T0 });
    const stored = () => store.db.prepare('SELECT id, attached_item_id FROM task_preview_assets ORDER BY rowid').all()
      .map(row => row.id);

    // Before either age has passed, both are kept: the margin is what lets a Task take its second capture and then park.
    store.prunePreviewAssets({ now: T0 + PREVIEW_ASSET_UNATTACHED_TTL_MS - 1 });
    assert.deepEqual(stored(), [attached.assetId, unattached.assetId]);
    // A day later the capture nothing attached is gone; the attached one is still the item's picture.
    store.prunePreviewAssets({ now: T0 + PREVIEW_ASSET_UNATTACHED_TTL_MS + 1 });
    assert.deepEqual(stored(), [attached.assetId]);
    assert.ok(store.inboxPreviewAsset('scope', one.taskId, parked.itemId, attached.assetId,
      { now: T0 + PREVIEW_ASSET_UNATTACHED_TTL_MS + 1 }));
    // The review window ends: the attached picture goes too, and the item's payload still reads (with a 404 for the bytes).
    store.prunePreviewAssets({ now: T0 + PREVIEW_ASSET_TTL_MS + 1 });
    assert.deepEqual(stored(), []);
    assert.equal(store.inboxPreviewAsset('scope', one.taskId, parked.itemId, attached.assetId,
      { now: T0 + PREVIEW_ASSET_TTL_MS + 1 }), undefined);
    assert.ok(store.inboxPreview('scope', one.taskId, parked.itemId), 'the item itself is not touched by retention');

    // A Task row that is gone takes its pictures with it, whatever their age.
    const two = fixture(store, { key: 'two' });
    const orphan = store.putPreviewAsset({ taskId: two.taskId, bytes: pngBytes(), mime: 'image/png', now: T0 });
    store.db.prepare('DELETE FROM task_ledger WHERE id=?').run(two.taskId);
    store.prunePreviewAssets({ now: T0 + 1 });
    assert.equal(store.previewAssetOwner(two.taskId, orphan.assetId), false);
  } finally {
    store.db.close();
  }
});

test('a picture past its window is not served even before anything sweeps it, and a read sweeps at most once an hour', () => {
  const store = openTaskStore(new DatabaseSync(':memory:'));
  try {
    const one = fixture(store);
    const attached = store.putPreviewAsset({ taskId: one.taskId, bytes: pngBytes(), mime: 'image/png', now: T0 });
    const parked = parkWith(store, one, {
      frames: [{ label: 'Before', blocks: [{ kind: 'text', text: 'One.' }], images: pair(attached.assetId) }],
    });
    const rows = () => store.db.prepare('SELECT id FROM task_preview_assets').all().map(row => row.id);
    // The read that stored the capture also swept, so this pod's next sweeping read is an hour later.
    assert.deepEqual(rows(), [attached.assetId]);

    // Expiry is a logical deletion first. A read inside the window serves the picture, and an hour before the window ends
    // nothing has been erased. The read one minute *past* it is within the sweep interval, so the row is still on disk - and
    // it is not served: the read's own predicate is what makes the documented lifetime true, sweep or no sweep. A pod that
    // has been idle for a month therefore cannot answer a picture its retention has ended.
    assert.ok(store.inboxPreviewAsset('scope', one.taskId, parked.itemId, attached.assetId,
      { now: T0 + PREVIEW_ASSET_TTL_MS - 60_000 }));
    assert.equal(store.inboxPreviewAsset('scope', one.taskId, parked.itemId, attached.assetId,
      { now: T0 + PREVIEW_ASSET_TTL_MS + 60_000 }), undefined);
    assert.deepEqual(rows(), [attached.assetId], 'refused, and not yet erased');

    // An hour on, a read is also the sweep: the bytes leave the volume, without a restart and without a timer of its own.
    assert.equal(store.inboxPreviewAsset('scope', one.taskId, parked.itemId, attached.assetId,
      { now: T0 + PREVIEW_ASSET_TTL_MS + 60_000 + PREVIEW_ASSET_SWEEP_MS }), undefined);
    assert.deepEqual(rows(), []);
    // The item is untouched by either half: its payload still reads, and the workspace words the missing picture.
    assert.ok(store.inboxPreview('scope', one.taskId, parked.itemId));
  } finally {
    store.db.close();
  }
});

test('a Task’s capture budget is finite, and it is spent on the oldest capture nothing attached', () => {
  const store = openTaskStore(new DatabaseSync(':memory:'));
  try {
    const one = fixture(store);
    const first = store.putPreviewAsset({ taskId: one.taskId, bytes: pngBytes(), mime: 'image/png', now: T0 });
    for (let index = 1; index < MAX_PREVIEW_TASK_ASSETS; index++) {
      store.putPreviewAsset({ taskId: one.taskId, bytes: pngBytes(), mime: 'image/png', now: T0 + index });
    }
    assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM task_preview_assets WHERE task_id=?').get(one.taskId).count,
      MAX_PREVIEW_TASK_ASSETS);
    // One more capture is accepted by dropping the oldest *unattached* one, never an attached picture: the budget is what
    // makes the feature finite, and a Task can always make room for the pair it is about to show.
    const parked = parkWith(store, one, {
      frames: [{ label: 'Before', blocks: [{ kind: 'text', text: 'One.' }], images: pair(first.assetId) }],
    });
    const next = store.putPreviewAsset({ taskId: one.taskId, bytes: pngBytes(), mime: 'image/png', now: T0 + 100 });
    assert.equal(store.previewAssetOwner(one.taskId, first.assetId), true, 'the attached capture survives');
    assert.equal(store.inboxPreviewAsset('scope', one.taskId, parked.itemId, first.assetId, { now: T0 + 2 }).mime, 'image/png');
    assert.equal(store.previewAssetOwner(one.taskId, next.assetId), true);
    assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM task_preview_assets WHERE task_id=?').get(one.taskId).count,
      MAX_PREVIEW_TASK_ASSETS);
  } finally {
    store.db.close();
  }
});
