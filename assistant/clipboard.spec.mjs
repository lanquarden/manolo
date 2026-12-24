import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clipboardFiles, clipboardImage, MAX_IMAGE_BYTES, takesImages } from './plugin/clipboard.ts';

const png = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const file = (bytes, type) => new File([bytes], 'clipboard-private-name', { type });
const noop = async () => {};

test('takes clipboard files once, falls back to item-only paste, and ignores text-only paste', () => {
  const image = file(png, 'image/png');
  const items = [{ kind: 'string' }, { kind: 'file', getAsFile: () => image }, { kind: 'file', getAsFile: () => null }];
  assert.deepEqual(clipboardFiles({ files: [image], items }), [image]);
  assert.deepEqual(clipboardFiles({ files: [], items }), [image]);
  assert.deepEqual(clipboardFiles({ files: [], items: items.slice(0, 1) }), []);
});

test('checks size, declared type, signature and decoding; preserves the accepted original bytes', async () => {
  const samples = [
    ['image/png', png, 'png'],
    ['image/jpeg', Uint8Array.of(255, 216, 255), 'jpg'],
    ['image/webp', Buffer.from('RIFF0000WEBP'), 'webp'],
  ];
  for (const [type, bytes, extension] of samples) {
    const source = file(bytes, type);
    const result = await clipboardImage(source, 'test', async (input) => assert.equal(input, source));
    assert.equal(result.file.name, `pasted-test.${extension}`);
    assert.equal(result.file.type, type);
    assert.ok(Buffer.from(await result.file.arrayBuffer()).equals(Buffer.from(bytes)));
  }
  const notDecoded = async () => assert.fail('invalid input should not be decoded');
  assert.match((await clipboardImage(file(png, 'image/svg+xml'), 'test', notDecoded)).error, /PNG, JPEG or WebP/);
  assert.match((await clipboardImage(file(png, 'image/jpeg'), 'test', noop)).error, /did not match/);
  assert.match((await clipboardImage(file([], 'image/png'), 'test', noop)).error, /damaged/);
  assert.match((await clipboardImage(file(new Uint8Array(MAX_IMAGE_BYTES + 1), 'image/png'), 'test', noop)).error, /8 MiB/);
  assert.match((await clipboardImage(file(png, 'image/png'), 'test', async () => { throw Error('private data'); })).error, /damaged/);
});

test('vision is opt-in via the effective definition, not the model name or provider', () => {
  assert.equal(takesImages({ input: ['text', 'image'] }), true);
  for (const definition of [{ name: 'vision', input: ['text'] }, {}, { input: 'image' }, null]) {
    assert.equal(takesImages(definition), false);
  }
});
