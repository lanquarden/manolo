import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { HTML_DOCUMENT, SVG_DOCUMENT, jpegHeaderBytes, pngBytes, seedRaster, webpHeaderBytes } from '../fixtures/preview-assets.mjs';
import {
  MAX_PREVIEW_ASSET_BYTES, MAX_PREVIEW_ASSET_PIXELS, MAX_PREVIEW_ASSET_SIDE,
  PREVIEW_ASSET_ID, PREVIEW_ASSET_MIMES, PREVIEW_ASSET_SWEEP_MS, PREVIEW_ASSET_TTL_MS, PREVIEW_ASSET_UNATTACHED_TTL_MS,
  normalisePreviewAsset, rasterSize, sniffRaster, validPreviewAssetId,
} from '../src/preview-image.mjs';
import { openTaskStore } from '../src/task-store.mjs';

// The preview image gate and the ledger's asset rows, proved without a browser and without a pod. Everything here is
// benign synthetic raster data (`fixtures/preview-assets.mjs`): a real 4x3 PNG, and header-only JPEG and WebP byte strings
// that exist only to show that dimensions are read from the bytes. No exploit is built and no real image is read.

const T0 = 1_700_000_000_000;
const ASSET = id => id.repeat(32).slice(0, 32);

function postImage(store, key = 'create-1') {
  const { id: taskId } = store.create({ owner: 'owner', agent: 'agent', scope: 'scope', originTurnId: 'turn',
    title: 'Pictures', input: 'Review the picture', now: T0, key });
  const { execution_id: executionId } = store.claim(T0);
  const submissionId = `submission-${key}`;
  store.recordAdmission({ taskId, executionId, submissionId, now: T0 });
  const { itemId } = store.park({
    taskId, executionId, submissionId, kind: 'report', title: 'Picture', body: '![Picture](./picture.png)',
    readImage: () => pngBytes(), key: `park-${key}`, now: T0,
  });
  const asset = store.inboxBody('scope', taskId, itemId).images[0].asset;
  return { taskId, itemId, asset };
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

test('retention drops old snapshots, earlier unattached rows and assets of deleted Tasks', () => {
  const store = openTaskStore(new DatabaseSync(':memory:'));
  try {
    const { taskId, itemId, asset } = postImage(store);
    const unattached = seedRaster(store, taskId, T0);
    const rows = () => store.db.prepare('SELECT id FROM task_preview_assets ORDER BY rowid').all().map(row => row.id);
    store.prunePreviewAssets({ now: T0 + PREVIEW_ASSET_UNATTACHED_TTL_MS - 1 });
    assert.deepEqual(rows(), [asset, unattached]);
    store.prunePreviewAssets({ now: T0 + PREVIEW_ASSET_UNATTACHED_TTL_MS + 1 });
    assert.deepEqual(rows(), [asset]);
    assert.ok(store.inboxAsset('scope', taskId, itemId, asset, { now: T0 + PREVIEW_ASSET_UNATTACHED_TTL_MS + 1 }));
    store.prunePreviewAssets({ now: T0 + PREVIEW_ASSET_TTL_MS + 1 });
    assert.deepEqual(rows(), []);
    assert.ok(store.inboxBody('scope', taskId, itemId), 'the body itself is not touched by retention');

    const other = postImage(store, 'other');
    store.db.prepare('DELETE FROM task_ledger WHERE id=?').run(other.taskId);
    store.prunePreviewAssets({ now: T0 + 1 });
    assert.deepEqual(rows(), []);
  } finally {
    store.db.close();
  }
});

test('an expired picture is not served before its next sweep', () => {
  const store = openTaskStore(new DatabaseSync(':memory:'));
  try {
    const { taskId, itemId, asset } = postImage(store);
    const rows = () => store.db.prepare('SELECT id FROM task_preview_assets').all().map(row => row.id);
    assert.ok(store.inboxAsset('scope', taskId, itemId, asset, { now: T0 + PREVIEW_ASSET_TTL_MS - 60_000 }));
    assert.equal(store.inboxAsset('scope', taskId, itemId, asset, { now: T0 + PREVIEW_ASSET_TTL_MS + 60_000 }), undefined);
    assert.deepEqual(rows(), [asset], 'refused, and not yet erased');
    assert.equal(store.inboxAsset('scope', taskId, itemId, asset,
      { now: T0 + PREVIEW_ASSET_TTL_MS + 60_000 + PREVIEW_ASSET_SWEEP_MS }), undefined);
    assert.deepEqual(rows(), []);
    assert.ok(store.inboxBody('scope', taskId, itemId));
  } finally {
    store.db.close();
  }
});
