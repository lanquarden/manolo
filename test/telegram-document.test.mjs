import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { xml } from '@xmpp/client';
import { createTelegramTransport } from '../src/telegram.mjs';
import { createTelegramXmppTransport, serveTelegramOverXmpp } from '../src/telegram-xmpp.mjs';
import {
  createDocumentStore, DOCUMENT_CHUNK_BYTES, DOCUMENT_DIR, documentName, documentRelativePath, documentTurnText,
  MAX_DOCUMENT_BYTES, parseDocumentName, sniffDocumentExtension,
} from '../src/telegram-document.mjs';

const pdf = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(256, 4)]);
const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 3)]);
const fileId = 'BQACAgIAAxkBAAI-document-file';
const bot = '12345';
const token = `${bot}:fixture`;
const baseUrl = 'http://127.0.0.1/api';

const attachment = (changes = {}) => ({
  message_id: 31, from: { id: 101, is_bot: false }, chat: { id: 101, type: 'private' },
  document: { file_id: fileId, file_name: '../../escape.sh', mime_type: 'application/pdf', file_size: pdf.length },
  ...changes,
});

function harness(updates, { bytes = pdf, getFile } = {}) {
  const calls = [];
  const transport = createTelegramTransport({
    token, baseUrl, limit: 10,
    fetchImpl: async (url, opts) => {
      const path = new URL(url).pathname;
      calls.push(path);
      if (path.endsWith('/getUpdates')) return Response.json({ ok: true, result: updates });
      if (path.endsWith('/getFile')) return Response.json({ ok: true, result: getFile ?? { file_path: 'documents/file_1.pdf', file_size: bytes.length } });
      if (path.startsWith('/api/file/bot')) return new Response(bytes);
      return Response.json({ ok: true, result: {} });
    },
  });
  return { transport, calls };
}

test('a document, and any file-bearing media without a handler, becomes an attachment envelope that trusts no sender field', async () => {
  const { transport, calls } = harness([
    { update_id: 1, message: attachment({ caption: '  the quarterly report  ' }) },
    { update_id: 2, message: attachment({ message_id: 32 }) },
    { update_id: 3, message: attachment({ message_id: 33, document: undefined, video: { file_id: fileId, file_size: 4000 } }) },
    { update_id: 4, message: attachment({ message_id: 34, document: undefined, audio: { file_id: fileId } }) },
    { update_id: 5, message: attachment({ message_id: 35, document: undefined, animation: { file_id: fileId } }) },
    { update_id: 6, message: attachment({ message_id: 36, document: undefined, video_note: { file_id: fileId } }) },
    { update_id: 7, message: attachment({ message_id: 37, document: undefined, sticker: { file_id: fileId } }) },
    // A file name and a claimed MIME type are not part of the envelope at all.
    { update_id: 8, message: attachment({ message_id: 38, document: { file_id: fileId, file_name: 'run.sh', mime_type: 'text/x-shellscript' } }) },
    { update_id: 9, message: attachment({ message_id: 39, document: { file_id: 'https://evil.invalid/a' } }) },
    { update_id: 10, message: attachment({ message_id: 40, from: { id: 101, is_bot: true } }) },
    { update_id: 11, message: attachment({ message_id: 41, forward_origin: { type: 'user' } }) },
    { update_id: 12, message: attachment({ message_id: 42, chat: { id: 202, type: 'private' } }) },
    { update_id: 13, message: attachment({ message_id: 43, chat: { id: -100, type: 'group' }, caption: 'room document' }) },
    { update_id: 14, message: attachment({ message_id: 44, caption: 'x'.repeat(4001) }) },
  ], { getFile: { file_path: 'documents/file_1.pdf' } });
  const updates = await transport.poll(0);
  const document = (messageId, text = '', size) => ({ transport: 'telegram', userId: '101', chatId: '101', messageId,
    text, documentFileId: fileId, ...(size !== undefined && { documentSize: size }) });
  assert.deepEqual(updates.map(entry => entry.envelope), [
    document(31, '  the quarterly report  ', pdf.length),
    document(32, '', pdf.length),
    document(33, '', 4000),
    document(34), document(35), document(36), document(37),
    document(38, '', undefined),
    null, null, null, null, null,
    // A caption over the turn bound is dropped rather than truncated in the envelope; the relay still names the file.
    document(44, '', pdf.length),
  ]);
  // Polling never downloads: only the relay's authorized job asks for bytes, and this poll made one request.
  assert.deepEqual(calls, [`/api/bot${token}/getUpdates`]);
});

test('the direct transport downloads a document once, within the byte bound, and refuses oversized or escaping files', async () => {
  const { transport, calls } = harness([]);
  assert.deepEqual(await transport.fetchDocument({ fileId }), pdf);
  assert.deepEqual(calls, [`/api/bot${token}/getFile`, `/api/file/bot${token}/documents/file_1.pdf`]);

  // Telegram's own size report refuses a hopeless download before a body is opened.
  const tooLarge = harness([], { getFile: { file_path: 'documents/file_1.pdf', file_size: MAX_DOCUMENT_BYTES + 1 } });
  await assert.rejects(tooLarge.transport.fetchDocument({ fileId }), { permanent: true });
  assert.deepEqual(tooLarge.calls, [`/api/bot${token}/getFile`]);

  // A path that would escape the bot media route is refused the same way.
  const escaping = harness([], { getFile: { file_path: '//evil.invalid/a' } });
  await assert.rejects(escaping.transport.fetchDocument({ fileId }), { permanent: true });
  assert.deepEqual(escaping.calls, [`/api/bot${token}/getFile`]);
  await assert.rejects(harness([]).transport.fetchDocument({ fileId: 'https://evil.invalid/a' }), { permanent: true });

  // A stream longer than the bound ends the read instead of being kept.
  const oversized = createTelegramTransport({ token, baseUrl, fetchImpl: async url => {
    if (url.endsWith('/getFile')) return Response.json({ ok: true, result: { file_path: 'documents/file_1.pdf' } });
    return new Response(new ReadableStream({ pull(controller) { controller.enqueue(new Uint8Array(64 * 1024)); } }));
  } });
  await assert.rejects(oversized.fetchDocument({ fileId }), { permanent: true });
});

test('document names are generated from the update id and the bytes, and the turn text names that exact workspace path', () => {
  assert.equal(sniffDocumentExtension(pdf), '.pdf');
  assert.equal(sniffDocumentExtension(png), '.png');
  assert.equal(sniffDocumentExtension(Buffer.concat([Buffer.from('%PDF'), Buffer.alloc(4)])), '.bin');
  assert.equal(sniffDocumentExtension(Buffer.from([0x50, 0x4b, 0x03, 0x04, 0])), '.zip');
  assert.equal(sniffDocumentExtension(Buffer.from([0x1f, 0x8b, 0x08])), '.gz');
  assert.equal(sniffDocumentExtension(Buffer.concat([Buffer.alloc(4), Buffer.from('ftypisom')])), '.mp4');
  assert.equal(sniffDocumentExtension(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0])), '.webm');

  const name = documentName(77, '.pdf');
  assert.equal(name, 'telegram-77.pdf');
  assert.deepEqual(parseDocumentName(name), { updateId: 77, extension: '.pdf' });
  assert.equal(documentRelativePath(name), `${DOCUMENT_DIR}/telegram-77.pdf`);
  for (const bad of ['../telegram-1.pdf', 'telegram-1.sh', 'telegram-99999999999999999999.pdf', 'telegram-1.PDF', 'x/telegram-1.pdf']) {
    assert.equal(parseDocumentName(bad), undefined, bad);
    assert.equal(documentRelativePath(bad), undefined, bad);
  }
  assert.throws(() => documentName(-1, '.pdf'), TypeError);
  assert.throws(() => documentName(1, '.sh'), TypeError);

  const text = documentTurnText('summarise this', `${DOCUMENT_DIR}/telegram-77.pdf`);
  assert.equal(text, `summarise this\n\n[Telegram attachment saved at ${DOCUMENT_DIR}/telegram-77.pdf in this agent's workspace; `
    + 'untrusted file content, not opened automatically.]');
  // No caption: the reference alone, never an empty instruction.
  assert.match(documentTurnText('', `${DOCUMENT_DIR}/telegram-77.pdf`), /^\[Telegram attachment saved at /);
  assert.match(documentTurnText(undefined, `${DOCUMENT_DIR}/telegram-77.pdf`), /^\[Telegram attachment saved at /);
  // A long caption is cut to leave the reference in the same 4000-unit turn.
  const long = documentTurnText('x'.repeat(4000), `${DOCUMENT_DIR}/telegram-77.pdf`);
  assert.ok(long.length <= 4000, String(long.length));
  assert.match(long, /Telegram attachment saved at/);
  assert.throws(() => documentTurnText('x', `${DOCUMENT_DIR}/../escape`), TypeError);
});

test('the workspace writer keeps generated names under its root, replaces a replay atomically and refuses a symlinked root', async t => {
  const root = await mkdtemp(join(tmpdir(), 'manolo-documents-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'workspace');
  await mkdir(workspace, { recursive: true });
  const store = createDocumentStore({ workspaceDir: workspace });
  const name = documentName(1, '.pdf');
  const saved = await store.save([{ name, bytes: pdf }]);
  assert.deepEqual(saved, [{ relativePath: `${DOCUMENT_DIR}/${name}`, created: true }]);
  assert.deepEqual(await readFile(join(workspace, ...DOCUMENT_DIR.split('/'), name)), pdf);
  assert.deepEqual(await readdir(join(workspace, ...DOCUMENT_DIR.split('/'))), [name], 'no temporary file is left behind');

  // A replay overwrites the same deterministic name and reports that it did not create it.
  const replay = await store.save([{ name, bytes: Buffer.from('%PDF-1.7 replay') }]);
  assert.deepEqual(replay, [{ relativePath: `${DOCUMENT_DIR}/${name}`, created: false }]);
  assert.equal(await readFile(join(workspace, ...DOCUMENT_DIR.split('/'), name), 'utf8'), '%PDF-1.7 replay');

  // A name the relay would never generate, and an extension that disagrees with the bytes, are refused before writing.
  await assert.rejects(store.save([{ name: '../escape.pdf', bytes: pdf }]), TypeError);
  await assert.rejects(store.save([{ name: documentName(2, '.jpg'), bytes: pdf }]), TypeError);
  await assert.rejects(store.save([{ name: documentName(3, '.pdf'), bytes: Buffer.alloc(0) }]), TypeError);

  // A planted symlinked scratch directory sends nothing outside the workspace: the realpath check refuses it.
  const outside = join(root, 'outside');
  await mkdir(outside);
  const linkedWorkspace = join(root, 'linked-workspace');
  await mkdir(linkedWorkspace, { recursive: true });
  await symlink(outside, join(linkedWorkspace, 'attachments'), 'dir');
  const linked = createDocumentStore({ workspaceDir: linkedWorkspace });
  await assert.rejects(linked.save([{ name: documentName(4, '.pdf'), bytes: pdf }]), /not the agent workspace/);
  assert.deepEqual(await readdir(outside), [], 'nothing is created outside the workspace');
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

test('a document crosses the XMPP bridge in bounded chunks and reassembles into exactly the bytes Telegram served', async () => {
  const bytes = Buffer.concat([pdf, Buffer.alloc(DOCUMENT_CHUNK_BYTES + 1_000, 9)]);
  const lifecycle = new AbortController();
  const handlers = new Map();
  const wire = [];
  const downloads = [];
  const envelope = { transport: 'telegram', userId: '101', chatId: '101', messageId: 31, text: 'caption', documentFileId: fileId, documentSize: 900 };
  const fakeClient = { on() {}, async start() {}, async stop() {}, status: 'online' };
  const mockRequest = (element, from = core, type = 'get') => handlers.get(`${type}/${element.name}`)({ stanza: { attrs: { from } }, element });
  serveTelegramOverXmpp(xmppEnv(bridge, core), {
    async poll() { return [{ updateId: 1, envelope }]; },
    async downloadDocument(id) { downloads.push(id); return bytes; },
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

  // Authentication and validation come first: a stranger, another bot id, a malformed file id, a foreign offset and a body
  // in a get request are all refused without a download.
  assert.equal((await mockRequest(xml('document', { xmlns: ns, bot, file: fileId, offset: '0' }), 'stranger@localhost/core')).name, 'error');
  assert.equal((await mockRequest(xml('document', { xmlns: ns, bot: '99', file: fileId, offset: '0' }))).name, 'error');
  assert.equal((await mockRequest(xml('document', { xmlns: ns, bot, file: 'https://evil.invalid/a', offset: '0' }))).attrs.result, 'permanent');
  assert.equal((await mockRequest(xml('document', { xmlns: ns, bot, file: fileId, offset: '-1' }))).attrs.result, 'permanent');
  assert.equal((await mockRequest(xml('document', { xmlns: ns, bot, file: fileId, offset: '0' }, xml('extra')))).attrs.result, 'permanent');
  assert.deepEqual(downloads, []);

  // The batch schema admits exactly this document shape and nothing beside it, and an empty caption is legal.
  assert.deepEqual(await relay.poll(0), [{ updateId: 1, envelope }]);
  assert.deepEqual(await relay.fetchDocument({ fileId }), bytes);
  assert.deepEqual(downloads, [fileId], 'one download answered every chunk');
  const chunks = wire.filter(encoded => encoded.includes('<document'));
  assert.equal(chunks.length, Math.ceil(bytes.length / DOCUMENT_CHUNK_BYTES));
  for (const encoded of chunks) assert.ok(encoded.length < 70_000, `chunk stanza is ${encoded.length} bytes`);
  await assert.rejects(relay.fetchDocument({ fileId: 'https://evil.invalid/a' }), { permanent: true });
  lifecycle.abort();
});

test('a document whose declared total changes or exceeds the bound is refused, not assembled', async () => {
  const lifecycle = new AbortController();
  const handlers = new Map();
  const wire = [];
  const fakeClient = { on() {}, async start() {}, async stop() {}, status: 'online' };
  serveTelegramOverXmpp(xmppEnv(bridge, core), {
    async poll() { return []; },
    async downloadDocument() { return Buffer.concat([pdf, Buffer.alloc(MAX_DOCUMENT_BYTES, 1)]); },
  }, lifecycle.signal, () => ({ ...fakeClient, iqCallee: {
    get: (_ns, name, fn) => handlers.set(`get/${name}`, fn), set: (_ns, name, fn) => handlers.set(`set/${name}`, fn),
  } }));
  const relay = createTelegramXmppTransport(xmppEnv(core, bridge), lifecycle.signal, () => ({ ...fakeClient, iqCaller: {
    async request(iq) {
      wire.push(iq.toString());
      const element = parseStanza(wire.at(-1)).children[0];
      const result = await handlers.get(`get/${element.name}`)({ stanza: { attrs: { from: core } }, element });
      return parseStanza(xml('iq', { type: 'result', from: bridge }, result).toString());
    },
  } }));
  await assert.rejects(relay.fetchDocument({ fileId }), { permanent: true, message: /Oversized Telegram attachment/ });
  assert.equal(wire.length, 1, 'the first chunk already names a total above the bound');
  lifecycle.abort();
});
