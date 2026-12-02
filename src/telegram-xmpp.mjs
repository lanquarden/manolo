import { randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { client, xml } from '@xmpp/client';
import { boundedSpeechText, MAX_SPEECH_TEXT, speechError, validTranscript, validVoiceFileId } from './speech.mjs';
import {
  createMediaCache, decodeChunk, encodeChunk, IMAGE_CHUNK_BYTES, imageError,
  sniffImage, validImageChunk, validImageFileId, validImageMime, validImageTotal,
} from './telegram-image.mjs';
import {
  DOCUMENT_CHUNK_BYTES, DOCUMENT_TRANSFER_TIMEOUT_MS, documentError, validDocumentChunk, validDocumentFileId,
  validDocumentTotal,
} from './telegram-document.mjs';

const NS = 'urn:manolo:telegram-bridge:0';
const STANZA = 'urn:ietf:params:xml:ns:xmpp-stanzas';
const TIMEOUT = 40_000;
const TYPING_TIMEOUT = 3000;
const BATCH = 4; // Bound the escaped IQ size on standard Prosody listeners.
const MAX_RESPONSE = 150_000;
const ACCOUNT = /^([a-z0-9_.-]+)@([a-z0-9.-]+)\/([a-z0-9_-]+)$/;
const CHAT = /^[1-9][0-9]{0,15}$/;
const validChat = id => typeof id === 'string' && CHAT.test(id) && Number.isSafeInteger(Number(id));
const validOffset = id => Number.isSafeInteger(id) && id >= 0;
const validMessage = id => Number.isSafeInteger(id) && id > 0;
const parseMessage = raw => validMessage(Number(raw)) && String(Number(raw)) === raw ? Number(raw) : undefined;
const json = value => JSON.stringify(value).replace(/\ufffe|\uffff/gu, char => `\\u${char.charCodeAt(0).toString(16)}`);

function load(env) {
  const local = ACCOUNT.exec(env.MANOLO_XMPP_JID ?? '');
  const peer = env.MANOLO_XMPP_PEER;
  const remote = ACCOUNT.exec(peer ?? '');
  const service = URL.parse(env.MANOLO_XMPP_SERVICE ?? '');
  const password = env.MANOLO_XMPP_PASSWORD;
  if (!local || !remote || local[0].split('/')[0] === peer.split('/')[0] || local[2] !== remote[2] ||
    !password || !service || service.protocol !== 'xmpps:' || !service.hostname || service.username || service.password ||
    !['', '/'].includes(service.pathname) || service.search || service.hash) {
    throw new Error('Configure TLS XMPP service, distinct same-domain account JIDs with resources, and password');
  }
  return { peer, options: { service: service.href, domain: local[2], username: local[1], resource: local[3], password } };
}

function connect(env, lifecycle, onClient, clientFactory) {
  const { peer, options } = load(env);
  const xmpp = clientFactory(options);
  xmpp.on('error', () => { if (!lifecycle.aborted) console.error('Telegram XMPP connection or stanza failed'); });
  onClient?.(xmpp, peer);
  lifecycle.addEventListener('abort', () => void xmpp.stop().catch(() => {}), { once: true });
  if (!lifecycle.aborted) void xmpp.start().catch(() => {});
  return { xmpp, peer };
}

function validateBatch(batch, offset) {
  if (!Array.isArray(batch) || batch.length > BATCH) throw new Error('Invalid Telegram XMPP batch');
  let next = offset;
  for (const { updateId, envelope } of batch) {
    if (!validOffset(updateId) || updateId < next || updateId >= Number.MAX_SAFE_INTEGER) throw new Error('Invalid Telegram XMPP update');
    next = updateId + 1;
    if (envelope === null) continue;
    const { transport, userId, chatId, text, voiceFileId, messageId } = envelope;
    const isText = Object.keys(envelope).length === 4 && typeof text === 'string' && text.length > 0 && text.length <= 4000;
    const isVoice = Object.keys(envelope).length === 5 && validVoiceFileId(voiceFileId) && validMessage(messageId);
    // An image is the one envelope that says nothing about its own bytes: a file id, the sender's claimed type and the
    // caption (or the source line an uncaptioned photo gets). `imageSize` is Telegram's own report and is only a hint - the
    // bytes are bounded again when they arrive, on both sides of the bridge.
    const imageKeys = ['transport', 'userId', 'chatId', 'messageId', 'text', 'imageFileId', 'imageMime'];
    const isImage = Object.keys(envelope).every(field => imageKeys.includes(field) || field === 'imageSize') &&
      imageKeys.every(field => Object.hasOwn(envelope, field)) &&
      validImageFileId(envelope.imageFileId) && validImageMime(envelope.imageMime) &&
      typeof text === 'string' && text.length > 0 && text.length <= 4000 && validMessage(messageId) &&
      (envelope.imageSize === undefined || (Number.isSafeInteger(envelope.imageSize) && envelope.imageSize > 0));
    // A document or fallback media file: only a file id and Telegram's size hint cross the bridge before the bytes do. An
    // empty caption is legal - the relay adds the reference line after the worker has written the file - and no sender
    // supplied file name or MIME type is part of this envelope at all.
    const documentKeys = ['transport', 'userId', 'chatId', 'messageId', 'text', 'documentFileId'];
    const isDocument = Object.keys(envelope).every(field => documentKeys.includes(field) || field === 'documentSize') &&
      documentKeys.every(field => Object.hasOwn(envelope, field)) &&
      validDocumentFileId(envelope.documentFileId) && validMessage(messageId) &&
      typeof text === 'string' && text.length <= 4000 && text.toWellFormed() === text &&
      (envelope.documentSize === undefined ||
        (Number.isSafeInteger(envelope.documentSize) && envelope.documentSize > 0));
    if (transport !== 'telegram' || !validChat(userId) || chatId !== userId ||
        !(isText || isVoice || isImage || isDocument)) {
      throw new Error('Invalid Telegram XMPP envelope');
    }
  }
  return batch;
}

function botId(env) {
  const bot = env.MANOLO_TELEGRAM_BOT_ID;
  if (typeof bot !== 'string' || !/^[1-9][0-9]*$/.test(bot)) throw new Error('Configure the Telegram bot ID for XMPP');
  return bot;
}

export function createTelegramXmppTransport(env, lifecycle, clientFactory = client) {
  const bot = botId(env);
  const { xmpp, peer } = connect(env, lifecycle, undefined, clientFactory);
  async function call(name, type, attrs, content, signal, timeout = TIMEOUT) {
    signal?.throwIfAborted();
    if (lifecycle.aborted || xmpp.status !== 'online') throw new Error('Telegram XMPP bridge is not online');
    const result = await xmpp.iqCaller.request(xml('iq', { to: peer, type, id: randomUUID() }, xml(name, { xmlns: NS, bot, ...attrs }, content)), timeout);
    signal?.throwIfAborted();
    if (result.attrs.from !== peer) throw new Error('Unexpected Telegram XMPP reply sender');
    const payload = result.getChild(name, NS);
    if (!payload) throw new Error('Missing Telegram XMPP response');
    if (payload.attrs.result === 'permanent') throw speechError('Telegram bridge rejected the request', true);
    if (payload.attrs.result !== 'ok') throw new Error('Telegram bridge request failed');
    return payload;
  }
  return {
    async poll(offset, signal) {
      const payload = await call('poll', 'get', { offset: String(offset) }, undefined, signal);
      const data = payload.getText();
      if (data.length > MAX_RESPONSE) throw new Error('Telegram XMPP batch too large');
      return validateBatch(JSON.parse(data), offset);
    },
    async send({ chatId, text, messageId }, signal) {
      await call('send', 'set', { chat: chatId, ...(messageId !== undefined && { message: String(messageId) }) }, json(text), signal);
    },
    async typing({ chatId }, signal) {
      if (!validChat(chatId)) throw new TypeError('Invalid Telegram chat ID');
      // The IQ library starts its reply timer after writing the stanza. Also
      // bound the caller's wait if the write stalls or the turn is cancelled.
      const deadline = AbortSignal.timeout(TYPING_TIMEOUT);
      const pendingSignal = AbortSignal.any(signal == null ? [lifecycle, deadline] : [signal, lifecycle, deadline]);
      pendingSignal.throwIfAborted();
      const { promise: aborted, reject } = Promise.withResolvers();
      const listener = addAbortListener(pendingSignal, () => reject(pendingSignal.reason));
      try {
        const response = await Promise.race([
          call('typing', 'set', { chat: chatId }, undefined, pendingSignal, TYPING_TIMEOUT), aborted,
        ]);
        if (response.children.length) throw new Error('Invalid Telegram XMPP typing response');
      } finally {
        listener[Symbol.dispose]();
      }
    },
    async transcribeVoice(fileId, signal) {
      if (!validVoiceFileId(fileId)) throw speechError('Invalid Telegram voice file ID', true);
      const response = await call('transcribe', 'set', { file: fileId }, undefined, signal);
      const payload = response.getText();
      if (payload.length > 24_002) throw new Error('Oversized transcription');
      const text = JSON.parse(payload);
      if (!validTranscript(text)) throw new Error('Invalid Telegram transcript');
      return text;
    },
    // The image's bytes cross the bridge in bounded chunks, because they cannot be summarised the way a transcript can and
    // the bridge is the only side that holds the bot token. The bridge names the total and the content type on every reply,
    // so a chunk stream that changes size or type mid-flight is refused rather than reassembled into something new.
    async fetchImage({ fileId }, signal) {
      if (!validImageFileId(fileId)) throw imageError('Invalid Telegram image file ID', true);
      const parts = [];
      let offset = 0;
      let mime;
      let total;
      for (;;) {
        const payload = await call('image', 'get', { file: fileId, offset: String(offset) }, undefined, signal);
        const chunk = payload.getText();
        const declared = payload.attrs;
        if (!validImageChunk(chunk)) throw new Error('Invalid Telegram image chunk');
        if (!validImageMime(declared.mime) || (mime !== undefined && declared.mime !== mime)) {
          throw imageError('Unexpected Telegram image type', true);
        }
        if (!validImageTotal(Number(declared.total))) throw imageError('Oversized Telegram image', true);
        mime = declared.mime;
        total = Number(declared.total);
        const bytes = decodeChunk(chunk);
        if (bytes.length === 0 || offset + bytes.length > total) throw new Error('Invalid Telegram image chunk');
        parts.push(bytes);
        offset += bytes.length;
        if (offset === total) break;
      }
      const image = Buffer.concat(parts, total);
      if (sniffImage(image) !== mime) throw imageError('Unexpected Telegram image content', true);
      return { mimeType: mime, data: image.toString('base64') };
    },
    // A document or fallback media file crosses in bounded chunks like an image, but it has no content type to re-check:
    // what the bytes are is the worker's naming decision, and this side only insists the reassembled length is the one every
    // chunk declared and that it stayed inside the bound. One overall deadline keeps a slow trickle from holding a job.
    async fetchDocument({ fileId }, signal) {
      if (!validDocumentFileId(fileId)) throw documentError('Invalid Telegram attachment file ID', true);
      const deadline = AbortSignal.timeout(DOCUMENT_TRANSFER_TIMEOUT_MS);
      const bounded = signal ? AbortSignal.any([signal, deadline]) : deadline;
      const parts = [];
      let offset = 0;
      let total;
      for (;;) {
        const payload = await call('document', 'get', { file: fileId, offset: String(offset) }, undefined, bounded);
        const chunk = payload.getText();
        if (!validDocumentChunk(chunk)) throw new Error('Invalid Telegram attachment chunk');
        const declared = Number(payload.attrs.total);
        if (!validDocumentTotal(declared)) throw documentError('Oversized Telegram attachment', true);
        if (total !== undefined && declared !== total) throw new Error('Telegram attachment changed mid-transfer');
        total = declared;
        const bytes = Buffer.from(chunk, 'base64');
        if (bytes.length === 0 || offset + bytes.length > total) throw new Error('Invalid Telegram attachment chunk');
        parts.push(bytes);
        offset += bytes.length;
        if (offset === total) break;
      }
      const document = Buffer.concat(parts, total);
      if (document.length !== total || !validDocumentTotal(document.length)) {
        throw documentError('Oversized Telegram attachment', true);
      }
      return document;
    },
    async sendVoice({ chatId, messageId, text }, signal) {
      if (!validChat(chatId) || !validMessage(messageId) || typeof text !== 'string' || !text.trim()) {
        throw speechError('Invalid Telegram voice reply', true);
      }
      await call('send-voice', 'set', { chat: chatId, message: String(messageId) }, json(boundedSpeechText(text)), signal);
    },
  };
}

export function serveTelegramOverXmpp(env, telegram, lifecycle, clientFactory = client) {
  const bot = botId(env);
  const err = () => xml('error', { type: 'auth' }, xml('forbidden', { xmlns: STANZA }));
  let polling = false;
  // One download per file, answered chunk by chunk from memory: the relay asks for as many chunks as the body divides into,
  // and Telegram should be asked once. The cache is inside the connection handler so a reconnect drops it.
  const imageFor = createMediaCache(fileId => telegram.downloadImage(fileId, lifecycle));
  // One download per document, answered chunk by chunk: the relay asks for as many chunks as the body divides into and
  // Telegram should be asked once. Its own cache means an image transfer cannot evict a document mid-flight.
  const documentFor = createMediaCache(fileId => telegram.downloadDocument(fileId, lifecycle));
  return connect(env, lifecycle, (xmpp, peer) => {
    function handler(name, operation) {
      return async ({ stanza, element }) => {
        if (stanza.attrs.from !== peer || element.attrs.bot !== bot) return err();
        const response = (result, payload) => xml(name, { xmlns: NS, result }, payload);
        try {
          const data = await operation(element);
          return response('ok', data);
        } catch (error) {
          return response(error?.permanent && name !== 'poll' ? 'permanent' : 'retry');
        }
      };
    }
    xmpp.iqCallee.get(NS, 'poll', handler('poll', async element => {
      const offset = Number(element.attrs.offset);
      if (polling || !validOffset(offset) || String(offset) !== element.attrs.offset) throw new Error('Invalid poll');
      polling = true;
      try {
        return json(validateBatch(await telegram.poll(offset, lifecycle), offset));
      } finally {
        polling = false;
      }
    }));
    xmpp.iqCallee.set(NS, 'send', handler('send', async element => {
      const chatId = element.attrs.chat;
      const messageId = parseMessage(element.attrs.message);
      const payload = element.getText();
      if (payload.length > 100_000) throw new Error('Oversized delivery');
      const text = JSON.parse(payload);
      if (!validChat(chatId) || (element.attrs.message !== undefined && !messageId) ||
          typeof text !== 'string' || !text.length || text.length > 16000) throw new Error('Invalid delivery');
      await telegram.send({ chatId, text, messageId }, lifecycle);
    }));
    // The image's bytes are the one thing that must cross this wire: a transcript summarises audio, but nothing on this
    // side can summarise a picture into text a model could read. So the relay reads it in chunks, each bounded by
    // `IMAGE_CHUNK_BYTES` and answered from one cached download. The reply names the sniffed content type and the exact total
    // on every chunk, so the relay can refuse a stream that would reassemble into something else.
    xmpp.iqCallee.get(NS, 'image', async ({ stanza, element }) => {
      if (stanza.attrs.from !== peer || element.attrs.bot !== bot) return err();
      const reply = (result, attrs, text) => xml('image', { xmlns: NS, result, ...attrs }, text);
      const fileId = element.attrs.file;
      const offset = Number(element.attrs.offset);
      try {
        if (!validImageFileId(fileId) || !validOffset(offset) || String(offset) !== element.attrs.offset ||
            element.children.length) throw imageError('Invalid image request', true);
        const image = await imageFor(fileId);
        const chunk = image.bytes.subarray(offset, offset + IMAGE_CHUNK_BYTES);
        if (chunk.length === 0) throw imageError('Invalid image offset', true);
        return reply('ok', { mime: image.mimeType, total: String(image.bytes.length) }, encodeChunk(chunk));
      } catch (error) {
        return reply(error?.permanent === true ? 'permanent' : 'retry');
      }
    });
    // A document is bytes the relay will write into an agent workspace, so it crosses the same way: one cached download,
    // bounded chunks, and the exact total on every reply. No type is declared - the worker names the file from the bytes.
    xmpp.iqCallee.get(NS, 'document', async ({ stanza, element }) => {
      if (stanza.attrs.from !== peer || element.attrs.bot !== bot) return err();
      const reply = (result, attrs, text) => xml('document', { xmlns: NS, result, ...attrs }, text);
      const fileId = element.attrs.file;
      const offset = Number(element.attrs.offset);
      try {
        if (!validDocumentFileId(fileId) || !validOffset(offset) || String(offset) !== element.attrs.offset ||
            element.children.length) throw documentError('Invalid attachment request', true);
        const document = await documentFor(fileId);
        const chunk = document.subarray(offset, offset + DOCUMENT_CHUNK_BYTES);
        if (chunk.length === 0) throw documentError('Invalid attachment offset', true);
        return reply('ok', { total: String(document.length) }, encodeChunk(chunk));
      } catch (error) {
        return reply(error?.permanent === true ? 'permanent' : 'retry');
      }
    });
    xmpp.iqCallee.set(NS, 'typing', handler('typing', async element => {
      const chatId = element.attrs.chat;
      if (!validChat(chatId) || element.children.length) throw speechError('Invalid typing request', true);
      await telegram.typing({ chatId }, lifecycle);
    }));
    // The exact authenticated relay account is the authorization authority. It
    // requests STT only after routing an update, and voice sends from its outbox.
    // Keep the Ogg bytes entirely on this side of XMPP.
    xmpp.iqCallee.set(NS, 'transcribe', handler('transcribe', async element => {
      const fileId = element.attrs.file;
      if (!validVoiceFileId(fileId) || element.children.length) throw speechError('Invalid transcription request', true);
      const text = await telegram.transcribeVoice(fileId, lifecycle);
      if (!validTranscript(text)) throw speechError('Invalid transcription', true);
      return json(text);
    }));
    xmpp.iqCallee.set(NS, 'send-voice', handler('send-voice', async element => {
      const { chat: chatId, message } = element.attrs;
      const messageId = parseMessage(message);
      const payload = element.getText();
      if (!validChat(chatId) || !messageId || payload.length > 6 * MAX_SPEECH_TEXT + 2) {
        throw speechError('Invalid voice delivery', true);
      }
      let text;
      try { text = JSON.parse(payload); } catch { throw speechError('Invalid voice delivery', true); }
      if (typeof text !== 'string' || text.length > MAX_SPEECH_TEXT || !text.trim()) throw speechError('Invalid voice delivery', true);
      await telegram.sendVoice({ chatId, messageId, text }, lifecycle);
    }));
  }, clientFactory);
}

export { BATCH as TELEGRAM_XMPP_BATCH };
