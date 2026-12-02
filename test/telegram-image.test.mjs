import assert from 'node:assert/strict';
import { test } from 'node:test';
import { xml } from '@xmpp/client';
import { createTelegramTransport } from '../src/telegram.mjs';
import { createTelegramXmppTransport, serveTelegramOverXmpp } from '../src/telegram-xmpp.mjs';
import { IMAGE_CHUNK_BYTES, MAX_IMAGE_BYTES, NO_CAPTION, sniffImage } from '../src/telegram-image.mjs';

// A JPEG that is only its signature: nothing here decodes a picture, and the sniff is what both sides check.
const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 7)]);
const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 3)]);
const bot = '12345';
const token = `${bot}:fixture`;
const baseUrl = 'http://127.0.0.1/api';
const fileId = 'AgACAgIAAxkBAAI-image-file';

const photo = (changes = {}) => ({
  message_id: 11, from: { id: 101, is_bot: false }, chat: { id: 101, type: 'private' },
  photo: [
    { file_id: `${fileId}-small`, file_unique_id: 'u1', width: 90, height: 90, file_size: 1200 },
    { file_id: fileId, file_unique_id: 'u2', width: 1280, height: 720, file_size: 180_000 },
  ],
  ...changes,
});

// One fake Bot API for every poll in this file: `updates` is what the endpoint offers, and each test asserts on the
// envelopes that survive.
function harness(updates, { bytes = jpeg, getFile } = {}) {
  const calls = [];
  const transport = createTelegramTransport({
    token, baseUrl, limit: 10,
    fetchImpl: async (url, opts) => {
      const path = new URL(url).pathname;
      calls.push(path);
      if (path.endsWith('/getUpdates')) return Response.json({ ok: true, result: updates });
      if (path.endsWith('/getFile')) return Response.json({ ok: true, result: getFile ?? { file_path: 'photos/file_1.jpg', file_size: bytes.length } });
      if (path.startsWith('/api/file/bot')) return new Response(bytes);
      return Response.json({ ok: true, result: {} });
    },
  });
  return { transport, calls };
}

test('a photo becomes an image envelope: the largest rung, the caption as its text, and a source line when there is none', async () => {
  const { transport } = harness([
    { update_id: 1, message: photo({ caption: 'what is this?' }) },
    { update_id: 2, message: photo({ message_id: 12 }) },
    { update_id: 3, message: photo({ message_id: 13, chat: { id: 101, type: 'private' }, forward_origin: { type: 'user' } }) },
    { update_id: 4, message: photo({ message_id: 14, from: { id: 101, is_bot: true } }) },
    { update_id: 5, message: photo({ message_id: 15, chat: { id: -100, type: 'group' } }) },
    { update_id: 6, message: photo({ message_id: 16, chat: { id: 202, type: 'private' } }) },
    { update_id: 7, message: photo({ message_id: 17, photo: [{ file_id: 'https://evil.invalid/a', width: 1, height: 1 }] }) },
    { update_id: 8, message: photo({ message_id: 18, photo: [] }) },
  ]);
  const updates = await transport.poll(0);
  assert.deepEqual(updates.map(entry => entry.envelope), [
    { transport: 'telegram', userId: '101', chatId: '101', messageId: 11, text: 'what is this?',
      imageFileId: fileId, imageMime: 'image/jpeg', imageSize: 180_000 },
    { transport: 'telegram', userId: '101', chatId: '101', messageId: 12, text: NO_CAPTION,
      imageFileId: fileId, imageMime: 'image/jpeg', imageSize: 180_000 },
    null, null, null, null, null, null,
  ]);
});

test('an image document is admitted as an image; other documents and file-bearing media fall back to a saved attachment', async () => {
  const doc = (changes = {}) => photo({ message_id: 21, photo: undefined,
    document: { file_id: fileId, mime_type: 'image/png', file_size: 2048 }, ...changes });
  const { transport } = harness([
    { update_id: 1, message: doc() },
    { update_id: 2, message: doc({ document: { file_id: fileId, mime_type: 'video/mp4' } }) },
    { update_id: 3, message: doc({ document: { file_id: fileId, mime_type: 'image/png', animated: true } }) },
    { update_id: 4, message: doc({ document: { file_id: 'https://evil.invalid/a', mime_type: 'image/png' } }) },
    { update_id: 5, message: { message_id: 22, from: { id: 101 }, chat: { id: 101, type: 'private' }, sticker: { file_id: fileId } } },
    { update_id: 6, message: doc({ message_id: 23, document: { file_id: fileId, mime_type: 'image/jpeg' } }) },
  ]);
  const updates = await transport.poll(0);
  // A video, an animated image and a sticker have no dedicated handler, so they take the document fallback: a file id and
  // Telegram's size hint, never a sender-supplied name or a claimed type the rest of the system would trust.
  assert.deepEqual(updates.map(entry => entry.envelope), [
    { transport: 'telegram', userId: '101', chatId: '101', messageId: 21, text: NO_CAPTION,
      imageFileId: fileId, imageMime: 'image/png', imageSize: 2048 },
    { transport: 'telegram', userId: '101', chatId: '101', messageId: 21, text: '', documentFileId: fileId },
    { transport: 'telegram', userId: '101', chatId: '101', messageId: 21, text: '', documentFileId: fileId },
    null,
    { transport: 'telegram', userId: '101', chatId: '101', messageId: 22, text: '', documentFileId: fileId },
    { transport: 'telegram', userId: '101', chatId: '101', messageId: 23, text: NO_CAPTION,
      imageFileId: fileId, imageMime: 'image/jpeg' },
  ]);
});

test('the direct transport downloads an image once, sniffs its type and refuses anything that is not a picture', async () => {
  for (const [bytes, expected] of [[jpeg, 'image/jpeg'], [png, 'image/png'],
    [Buffer.from('%PDF-1.7 not a picture'), undefined]]) {
    const { transport, calls } = harness([], { bytes });
    if (!expected) {
      await assert.rejects(transport.fetchImage({ fileId }), { permanent: true });
      assert.deepEqual(calls, [`/api/bot${token}/getFile`, `/api/file/bot${token}/photos/file_1.jpg`]);
      continue;
    }
    assert.deepEqual(await transport.fetchImage({ fileId }), { mimeType: expected, data: bytes.toString('base64') });
    assert.deepEqual(calls, [`/api/bot${token}/getFile`, `/api/file/bot${token}/photos/file_1.jpg`]);
  }
  // A file Telegram already says is too large, and a path that would escape the bot media route, are refused before any
  // download: neither is worth the bytes.
  const tooLarge = harness([], { getFile: { file_path: 'photos/file_1.jpg', file_size: MAX_IMAGE_BYTES + 1 } });
  await assert.rejects(tooLarge.transport.fetchImage({ fileId }), { permanent: true });
  assert.deepEqual(tooLarge.calls, [`/api/bot${token}/getFile`]);
  const escaping = harness([], { getFile: { file_path: '//evil.invalid/a' } });
  await assert.rejects(escaping.transport.fetchImage({ fileId }), { permanent: true });
  assert.deepEqual(escaping.calls, [`/api/bot${token}/getFile`]);
  await assert.rejects(harness([]).transport.fetchImage({ fileId: 'https://evil.invalid/a' }), { permanent: true });
});

test('sniffing names only the four types a turn can carry', () => {
  assert.equal(sniffImage(jpeg), 'image/jpeg');
  assert.equal(sniffImage(png), 'image/png');
  assert.equal(sniffImage(Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(8)])), 'image/gif');
  assert.equal(sniffImage(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 ')])), 'image/webp');
  assert.equal(sniffImage(Buffer.from('not a picture')), undefined);
  assert.equal(sniffImage(Buffer.alloc(0)), undefined);
});

const ns = 'urn:manolo:telegram-bridge:0';
const core = 'manolo@localhost/core';
const bridge = 'telegram@localhost/bridge';
const xmppEnv = (local, peer) => ({ MANOLO_TELEGRAM_BOT_ID: bot, MANOLO_XMPP_JID: local, MANOLO_XMPP_PEER: peer,
  MANOLO_XMPP_PASSWORD: 'offline-fixture', MANOLO_XMPP_SERVICE: 'xmpps://localhost:5223' });
function parseStanza(encoded) {
  const parser = new xml.Parser();
  let parsed;
  parser.on('element', element => { parsed = element; });
  parser.write(`<stream>${encoded}</stream>`);
  assert.ok(parsed);
  return parsed;
}

test('the image crosses the XMPP bridge in bounded chunks and reassembles into exactly the bytes Telegram served', async () => {
  const bytes = Buffer.concat([jpeg, Buffer.alloc(IMAGE_CHUNK_BYTES + 1_000, 9)]);
  const lifecycle = new AbortController();
  const handlers = new Map();
  const wire = [];
  const downloads = [];
  const fakeClient = { on() {}, async start() {}, async stop() {}, status: 'online' };
  const mockRequest = (element, from = core, type = 'get') => handlers.get(`${type}/${element.name}`)({ stanza: { attrs: { from } }, element });
  serveTelegramOverXmpp(xmppEnv(bridge, core), {
    async poll() { return []; },
    async downloadImage(id) { downloads.push(id); return { mimeType: 'image/jpeg', bytes }; },
  }, lifecycle.signal, () => ({ ...fakeClient, iqCallee: {
    get: (_ns, name, fn) => handlers.set(`get/${name}`, fn), set: (_ns, name, fn) => handlers.set(`set/${name}`, fn),
  } }));
  const relay = createTelegramXmppTransport(xmppEnv(core, bridge), lifecycle.signal, () => ({ ...fakeClient, iqCaller: {
    async request(iq) {
      wire.push(iq.toString());
      const result = await mockRequest(parseStanza(wire.at(-1)).children[0], core, iq.attrs.type);
      return parseStanza(xml('iq', { type: 'result', from: bridge }, result).toString());
    },
  } }));

  // Authentication first: a stranger, another bot id, a malformed file id and a foreign offset are all refused.
  assert.equal((await mockRequest(xml('image', { xmlns: ns, bot, file: fileId, offset: '0' }), 'stranger@localhost/core')).name, 'error');
  assert.equal((await mockRequest(xml('image', { xmlns: ns, bot: '99', file: fileId, offset: '0' }))).name, 'error');
  assert.equal((await mockRequest(xml('image', { xmlns: ns, bot, file: 'https://evil.invalid/a', offset: '0' }))).attrs.result, 'permanent');
  // A malformed request is permanent: the relay's own caller would have to change before it could succeed, so no retry.
  assert.equal((await mockRequest(xml('image', { xmlns: ns, bot, file: fileId, offset: '-1' }))).attrs.result, 'permanent');
  assert.equal((await mockRequest(xml('image', { xmlns: ns, bot, file: fileId, offset: '0' }, xml('extra')))).attrs.result, 'permanent');
  assert.deepEqual(downloads, []);

  assert.deepEqual(await relay.fetchImage({ fileId }), { mimeType: 'image/jpeg', data: bytes.toString('base64') });
  assert.deepEqual(downloads, [fileId], 'one download answered every chunk');
  const chunks = wire.filter(stanza => stanza.includes(`offset`));
  assert.equal(chunks.length, Math.ceil(bytes.length / IMAGE_CHUNK_BYTES));
  for (const stanza of chunks) assert.ok(stanza.length < 70_000, `chunk stanza is ${stanza.length} bytes`);
  assert.ok(chunks.join('').includes(fileId));
  await assert.rejects(relay.fetchImage({ fileId: 'https://evil.invalid/a' }), { permanent: true });
  lifecycle.abort();
});

test('a chunk said to be one type and made of another is refused, not assembled', async () => {
  const lifecycle = new AbortController();
  const handlers = new Map();
  const wire = [];
  const fakeClient = { on() {}, async start() {}, async stop() {}, status: 'online' };
  const mockRequest = element => handlers.get(`get/${element.name}`)({ stanza: { attrs: { from: core } }, element });
  serveTelegramOverXmpp(xmppEnv(bridge, core), {
    async poll() { return []; },
    // A PNG labelled as a JPEG: the sender lied about the document, and only the bytes can be believed.
    async downloadImage() { return { mimeType: 'image/jpeg', bytes: png }; },
  }, lifecycle.signal, () => ({ ...fakeClient, iqCallee: {
    get: (_ns, name, fn) => handlers.set(`get/${name}`, fn), set: (_ns, name, fn) => handlers.set(`set/${name}`, fn),
  } }));
  const relay = createTelegramXmppTransport(xmppEnv(core, bridge), lifecycle.signal, () => ({ ...fakeClient, iqCaller: {
    async request(iq) {
      wire.push(iq.toString());
      const result = await mockRequest(parseStanza(wire.at(-1)).children[0]);
      return parseStanza(xml('iq', { type: 'result', from: bridge }, result).toString());
    },
  } }));
  await assert.rejects(relay.fetchImage({ fileId }), { permanent: true, message: /Unexpected Telegram image content/ });
  lifecycle.abort();
  // A body over the bound is refused at its first chunk, before a single byte of it is kept.
  const oversize = new AbortController();
  const overHandlers = new Map();
  const overWire = [];
  const second = { on() {}, async start() {}, async stop() {}, status: 'online' };
  serveTelegramOverXmpp(xmppEnv(bridge, core), {
    async poll() { return []; },
    async downloadImage() { return { mimeType: 'image/jpeg', bytes: Buffer.concat([jpeg, Buffer.alloc(MAX_IMAGE_BYTES, 1)]) }; },
  }, oversize.signal, () => ({ ...second, iqCallee: {
    get: (_ns, name, fn) => overHandlers.set(`get/${name}`, fn), set: (_ns, name, fn) => overHandlers.set(`set/${name}`, fn),
  } }));
  const secondRelay = createTelegramXmppTransport(xmppEnv(core, bridge), oversize.signal, () => ({ ...second, iqCaller: {
    async request(iq) {
      overWire.push(iq.toString());
      const element = parseStanza(overWire.at(-1)).children[0];
      const result = await overHandlers.get(`get/${element.name}`)({ stanza: { attrs: { from: core } }, element });
      return parseStanza(xml('iq', { type: 'result', from: bridge }, result).toString());
    },
  } }));
  await assert.rejects(secondRelay.fetchImage({ fileId }), { permanent: true, message: /Oversized Telegram image/ });
  assert.equal(overWire.length, 1);
  oversize.abort();
});
