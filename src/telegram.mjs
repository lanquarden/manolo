import { MAX_VOICE_BYTES, MAX_VOICE_SECONDS, readBounded, speechError, validVoiceFileId } from './speech.mjs';
import { largestPhoto, MAX_IMAGE_BYTES, NO_CAPTION, imageError, sniffImage, validImageFileId, validImageMime } from './telegram-image.mjs';
import {
  documentError, MAX_DOCUMENT_BYTES, validDocumentFileId,
} from './telegram-document.mjs';
import { roomBotUsername } from './telegram-room.mjs';

const POLL_SECONDS = 25;
const POLL_DEADLINE_MS = 35_000;
const SEND_DEADLINE_MS = 10_000;
const TYPING_DEADLINE_MS = 2000;
const MAX_INPUT_UNITS = 4000;
const MAX_SEND_UNITS = 4096;
const TRUNCATED = '\n\n[truncated]';
// A file path from `getFile` is server-supplied, but it cannot change host or escape the bot's /file route.
const MEDIA_PATH = /^(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?$/u;
const FORWARD_FIELDS = [
  'forward_origin', 'forward_date', 'forward_from', 'forward_from_chat',
  'forward_from_message_id', 'forward_signature', 'forward_sender_name',
];

class TelegramTransportError extends Error {
  constructor(message, permanent = false) {
    super(message);
    this.name = 'TelegramTransportError';
    this.permanent = permanent;
  }
}

function remoteError(code) {
  if (!Number.isInteger(code) || code < 100 || code > 599) {
    return new TelegramTransportError('Telegram rejected the request');
  }
  const permanent = code >= 400 && code < 500 && ![408, 425, 429].includes(code);
  return new TelegramTransportError(`Telegram rejected the request (${code})`, permanent);
}

function endpointPrefix(baseUrl) {
  let url;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new TypeError('Invalid Telegram base URL');
  }
  const { hostname } = url;
  const loopback = hostname === 'localhost' || hostname === '[::1]' ||
    /^127(?:\.\d{1,3}){3}$/u.test(hostname);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) ||
    url.username || url.password || url.search || url.hash) {
    throw new TypeError('Invalid Telegram base URL');
  }
  return `${url.origin}${url.pathname.replace(/\/+$/u, '')}`;
}

const positiveSafeInteger = (value) => Number.isSafeInteger(value) && value > 0;

function withoutBotMentions(text, entities, username) {
  if (!username || !Array.isArray(entities)) return undefined;
  const matches = new Set();
  const length = username.length + 1;
  for (const entity of entities) {
    const offset = entity?.offset;
    if (entity?.type === 'mention' && entity.length === length && Number.isSafeInteger(offset) &&
        offset >= 0 && offset + length <= text.length) {
      const mention = text.slice(offset, offset + length);
      if (/^@[A-Za-z0-9_]+$/.test(mention) && mention.toLowerCase() === `@${username}`) matches.add(offset);
    }
  }
  if (!matches.size) return undefined;
  for (const offset of [...matches].sort((a, b) => b - a)) {
    text = text.slice(0, offset) + text.slice(offset + length);
  }
  return text.trim();
}

export function toEnvelope(message, roomsEnabled, username) {
  const { from, chat, text, voice, message_id: messageId } = message ?? {};
  if (!positiveSafeInteger(from?.id) || from.is_bot === true ||
    message.is_automatic_forward === true || FORWARD_FIELDS.some((key) => Object.hasOwn(message, key))) {
    return null;
  }
  const replyToMessageId = positiveSafeInteger(message?.reply_to_message?.message_id)
    ? message.reply_to_message.message_id : undefined;
  if (roomsEnabled && ['group', 'supergroup'].includes(chat?.type) && Number.isSafeInteger(chat.id) && chat.id < 0) {
    // Only human-authored standalone text. Anonymous senders, bot-via messages and forum topics are unsupported.
    if (from.is_bot !== false || message.sender_chat || message.via_bot || chat.is_forum ||
        message.is_topic_message || Object.hasOwn(message, 'message_thread_id') || voice ||
        message.document || message.video || message.audio || message.animation ||
        message.video_note || message.sticker ||
        !positiveSafeInteger(messageId) || typeof text !== 'string' || !text.trim() || text.length > MAX_INPUT_UNITS) return null;
    const mentionedText = withoutBotMentions(text, message.entities, username);
    return {
      transport: 'telegram', kind: 'room', userId: String(from.id), chatId: String(chat.id), messageId, text, mentionedText,
      ...(replyToMessageId !== undefined && { replyToMessageId }),
    };
  }
  if (chat?.type !== 'private' || !positiveSafeInteger(chat.id)) return null;
  const dm = {
    transport: 'telegram', userId: String(from.id), chatId: String(chat.id),
    ...(replyToMessageId !== undefined && { replyToMessageId }),
  };
  if (typeof text === 'string' && text.length > 0 && text.length <= MAX_INPUT_UNITS) return { ...dm, text };
  if (chat.id === from.id && positiveSafeInteger(messageId) && validVoiceFileId(voice?.file_id) &&
      Number.isInteger(voice.duration) && voice.duration >= 0 && voice.duration <= MAX_VOICE_SECONDS &&
      (voice.file_size === undefined || (positiveSafeInteger(voice.file_size) && voice.file_size <= MAX_VOICE_BYTES))) {
    return { ...dm, voiceFileId: voice.file_id, messageId };
  }
  // An image is admitted exactly where a voice note is: the owner's own private chat, replying to the message that carried
  // it. The bytes are not in the update - only a file id - so this envelope says what to fetch and what the sender wrote,
  // never what the image is. `imageMime` is the sender's claim for a document and Telegram's own re-encoding for a photo;
  // the bytes decide in the end, on both sides of the bridge.
  const image = imageAttachment(message);
  if (chat.id === from.id && positiveSafeInteger(messageId) && image) {
    const caption = typeof message.caption === 'string' && message.caption.length <= MAX_INPUT_UNITS ? message.caption : undefined;
    return {
      ...dm, messageId, text: caption?.trim() ? caption : NO_CAPTION,
      imageFileId: image.fileId, imageMime: image.mimeType,
      ...(positiveSafeInteger(image.size) && { imageSize: image.size }),
    };
  }
  // Anything else that carries a file - a document, a video, an audio clip, an animation, a video note or a sticker - is
  // saved to the receiving agent's workspace instead of being shown to the model. The caption is carried as the turn's
  // text, or as an empty string when the sender wrote none: the relay composes the reference line after it has written the
  // bytes, so this envelope names what to fetch and never claims what the file is. The sender's file name and claimed MIME
  // type are deliberately not read here.
  const document = documentAttachment(message);
  if (chat.id === from.id && positiveSafeInteger(messageId) && document) {
    const caption = typeof message.caption === 'string' && message.caption.length <= MAX_INPUT_UNITS ? message.caption : '';
    return {
      ...dm, messageId, text: caption, documentFileId: document.fileId,
      ...(positiveSafeInteger(document.size) && { documentSize: document.size }),
    };
  }
  return null;
}

// The one attachment shape Telegram offers that a model can read: the biggest rung of a `photo` ladder, or a `document`
// whose claimed type is one of the four. A video, a sticker, a voice message and anything else stay unsupported, and an
// album arrives as one message per picture - which is what a Telegram client sends anyway.
function imageAttachment(message) {
  const photo = largestPhoto(message.photo);
  if (photo) return { fileId: photo.fileId, mimeType: 'image/jpeg', size: photo.size };
  const document = message.document;
  if (document && validImageFileId(document.file_id) && validImageMime(document.mime_type) && document.animated !== true) {
    return { fileId: document.file_id, mimeType: document.mime_type, size: document.file_size };
  }
  return undefined;
}

// The fallback for file-bearing media with no dedicated handler. A `document` whose claimed type is an image is already an
// image above; everything selected here is stored as bytes. Precedence only decides which media object names the file, and
// every field the sender controls is used for nothing but the file id and Telegram's own size hint.
const MEDIA_FALLBACKS = ['document', 'video', 'audio', 'animation', 'video_note', 'sticker'];
function documentAttachment(message) {
  for (const field of MEDIA_FALLBACKS) {
    const media = message[field];
    if (media && validDocumentFileId(media.file_id)) {
      return { fileId: media.file_id, size: media.file_size };
    }
  }
  return undefined;
}

function boundedText(text) {
  if (text.length <= MAX_SEND_UNITS) return text;
  // Send one truncated message rather than chunks: a caller retry after a
  // partial failure must not resend already acknowledged chunks. Telegram
  // offers no idempotency key, so an ambiguous failure can still duplicate it.
  return text.slice(0, MAX_SEND_UNITS - TRUNCATED.length).replace(/[\uD800-\uDBFF]$/u, '') + TRUNCATED;
}

function telegramChatId(chatId) {
  const id = typeof chatId === 'string' ? Number(chatId) : chatId;
  if (!Number.isSafeInteger(id) || id === 0 || (typeof chatId === 'string' && String(id) !== chatId)) {
    throw new TypeError('Invalid Telegram chat ID');
  }
  return String(id);
}

const replyParameters = messageId => {
  if (!positiveSafeInteger(messageId)) throw new TypeError('Invalid Telegram reply message ID');
  return { message_id: messageId };
};

export function createTelegramTransport({ token, baseUrl = 'https://api.telegram.org', fetchImpl = fetch, limit, speech,
  roomsEnabled = false, botUsername }) {
  if (typeof token !== 'string' || !token || /[^a-zA-Z0-9:_-]/u.test(token)) {
    throw new TypeError('Invalid Telegram token');
  }
  const username = roomsEnabled ? roomBotUsername(botUsername) : undefined;
  const base = endpointPrefix(baseUrl);
  const prefix = `${base}/bot${token}`;

  async function request(method, payload, callerSignal, timeoutMs) {
    if (callerSignal != null && !(callerSignal instanceof AbortSignal)) {
      throw new TypeError('Invalid Telegram abort signal');
    }
    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = callerSignal ? AbortSignal.any([callerSignal, deadline]) : deadline;
    const transportError = (fallback) => new TelegramTransportError(
      callerSignal?.aborted ? 'Telegram request cancelled' :
        deadline.aborted ? 'Telegram request timed out' : fallback,
    );
    let response;
    try {
      signal.throwIfAborted();
      response = await fetchImpl(`${prefix}/${method}`, {
        method: 'POST',
        headers: payload instanceof FormData ? {} : { 'content-type': 'application/json' },
        body: payload instanceof FormData ? payload : JSON.stringify(payload),
        redirect: 'error',
        signal,
      });
      signal.throwIfAborted();
    } catch {
      // Fetch errors (and abort reasons) can contain the token-bearing URL.
      throw transportError('Telegram request failed');
    }
    if (!response.ok) {
      // Do not read or retain remote error bodies.
      void response.body?.cancel().catch(() => {});
      throw remoteError(response.status);
    }
    let data;
    try {
      data = await response.json();
      signal.throwIfAborted();
    } catch {
      // JSON parser errors can quote the response body.
      throw transportError('Invalid Telegram response');
    }
    if (data?.ok === false) throw remoteError(data.error_code);
    if (data?.ok !== true) throw new TelegramTransportError('Invalid Telegram response');
    return data.result;
  }

  async function downloadVoice(fileId, callerSignal) {
    if (!validVoiceFileId(fileId)) throw speechError('Invalid Telegram voice file ID', true);
    const file = await request('getFile', { file_id: fileId }, callerSignal, 5000);
    const path = file?.file_path;
    if (typeof path !== 'string' || path.length > 512 || !MEDIA_PATH.test(path) ||
        (file.file_size !== undefined && (!positiveSafeInteger(file.file_size) || file.file_size > MAX_VOICE_BYTES))) {
      throw speechError('Invalid or oversized Telegram voice file', true);
    }
    const deadline = AbortSignal.timeout(8000);
    const signal = callerSignal ? AbortSignal.any([callerSignal, deadline]) : deadline;
    let response;
    try {
      signal.throwIfAborted();
      response = await fetchImpl(`${base}/file/bot${token}/${path}`, { redirect: 'error', signal });
      signal.throwIfAborted();
    } catch { throw new TelegramTransportError('Telegram voice download failed'); }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      // Expired file links can be refreshed by repeating getFile.
      if ([403, 404].includes(response.status)) throw new TelegramTransportError('Telegram voice file unavailable');
      throw remoteError(response.status);
    }
    return readBounded(response, MAX_VOICE_BYTES, signal);
  }

  // The same two steps for an image, with the image's own bound and a content check at the end: a document's declared type
  // is the uploader's claim, so what the bytes are is what the model is told. A larger allowance than voice's 8s because a
  // picture is fetched from Telegram's CDN once, then carried to the relay in chunks.
  async function downloadImage(fileId, callerSignal) {
    if (!validImageFileId(fileId)) throw imageError('Invalid Telegram image file ID', true);
    const file = await request('getFile', { file_id: fileId }, callerSignal, 5000);
    const path = file?.file_path;
    if (typeof path !== 'string' || path.length > 512 || !MEDIA_PATH.test(path) ||
        (file.file_size !== undefined && (!positiveSafeInteger(file.file_size) || file.file_size > MAX_IMAGE_BYTES))) {
      throw imageError('Invalid or oversized Telegram image file', true);
    }
    const deadline = AbortSignal.timeout(20_000);
    const signal = callerSignal ? AbortSignal.any([callerSignal, deadline]) : deadline;
    let response;
    try {
      signal.throwIfAborted();
      response = await fetchImpl(`${base}/file/bot${token}/${path}`, { redirect: 'error', signal });
      signal.throwIfAborted();
    } catch { throw new TelegramTransportError('Telegram image download failed'); }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      if ([403, 404].includes(response.status)) throw new TelegramTransportError('Telegram image file unavailable');
      throw remoteError(response.status);
    }
    let bytes;
    try { bytes = await readBounded(response, MAX_IMAGE_BYTES, signal); }
    catch (error) { throw error?.permanent === true ? imageError('Oversized or empty Telegram image', true) : error; }
    const mimeType = sniffImage(bytes);
    if (!mimeType) throw imageError('Unexpected Telegram image content', true);
    return { mimeType, bytes };
  }

  // A document or fallback media file, with the same two steps and its own (larger) bound. Only the bytes are checked: a
  // document's claimed type and name are not used, and the extension the worker writes comes from the bytes themselves.
  async function downloadDocument(fileId, callerSignal) {
    if (!validDocumentFileId(fileId)) throw documentError('Invalid Telegram attachment file ID', true);
    const file = await request('getFile', { file_id: fileId }, callerSignal, 5000);
    const path = file?.file_path;
    if (typeof path !== 'string' || path.length > 512 || !MEDIA_PATH.test(path) ||
        (file.file_size !== undefined && (!positiveSafeInteger(file.file_size) || file.file_size > MAX_DOCUMENT_BYTES))) {
      throw documentError('Invalid or oversized Telegram attachment', true);
    }
    // A document can be much larger than a photo, so it gets a longer deadline; the byte bound still ends the read early.
    const deadline = AbortSignal.timeout(60_000);
    const signal = callerSignal ? AbortSignal.any([callerSignal, deadline]) : deadline;
    let response;
    try {
      signal.throwIfAborted();
      response = await fetchImpl(`${base}/file/bot${token}/${path}`, { redirect: 'error', signal });
      signal.throwIfAborted();
    } catch { throw new TelegramTransportError('Telegram attachment download failed'); }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      if ([403, 404].includes(response.status)) throw new TelegramTransportError('Telegram attachment file unavailable');
      throw remoteError(response.status);
    }
    try { return await readBounded(response, MAX_DOCUMENT_BYTES, signal); }
    catch (error) { throw error?.permanent === true ? documentError('Oversized or empty Telegram attachment', true) : error; }
  }

  return {
    async poll(offset = 0, signal) {
      if (!Number.isSafeInteger(offset) || offset < 0) throw new TypeError('Invalid Telegram offset');
      const updates = await request('getUpdates', {
        offset, timeout: POLL_SECONDS, allowed_updates: ['message'], ...(limit && { limit }),
      }, signal, POLL_DEADLINE_MS);
      if (!Array.isArray(updates)) throw new TelegramTransportError('Invalid Telegram updates');
      const entries = [];
      for (const update of updates) {
        if (!positiveSafeInteger(update?.update_id)) continue;
        // Keep unsupported updates so the caller can advance its cursor.
        entries.push({ updateId: update.update_id, envelope: toEnvelope(update.message, roomsEnabled, username) });
      }
      return entries.sort((a, b) => a.updateId - b.updateId);
    },

    async send({ chatId, text, messageId }, signal) {
      if (typeof text !== 'string' || !text) throw new TypeError('Invalid Telegram text');
      const result = await request('sendMessage', { chat_id: telegramChatId(chatId), text: boundedText(text),
        ...(messageId !== undefined && { reply_parameters: replyParameters(messageId) }),
      }, signal, SEND_DEADLINE_MS);
      return positiveSafeInteger(result?.message_id) ? { messageId: result.message_id } : {};
    },

    async typing({ chatId }, signal) {
      const id = telegramChatId(chatId);
      if (!roomsEnabled && id.startsWith('-')) throw new TypeError('Expected a private Telegram chat');
      const result = await request('sendChatAction', { chat_id: id, action: 'typing' }, signal, TYPING_DEADLINE_MS);
      if (result !== true) throw new TelegramTransportError('Invalid Telegram typing response');
    },

    async transcribeVoice(fileId, signal) {
      if (!speech) throw speechError('Telegram speech is not configured', true);
      return speech.transcribe(await downloadVoice(fileId, signal), signal);
    },

    // A prompt image, in the shape the worker's turn body and the XMPP bridge both carry: a bounded base64 body and the
    // content type its own bytes named. Whether it fits a turn is not decided here - the worker's store owns that - but the
    // bridge's own byte bound is, because a file over it is never worth downloading.
    async fetchImage({ fileId }, signal) {
      const image = await downloadImage(fileId, signal);
      return { mimeType: image.mimeType, data: image.bytes.toString('base64') };
    },

    // The bridge answers the relay's chunk requests from one download, so it needs the bytes rather than an encoded body.
    downloadImage,

    // A document or fallback media file as raw bytes. The relay names the workspace file from the update id and this body's
    // signature, then hands the bytes to the worker; nothing is stored on this side.
    async fetchDocument({ fileId }, signal) {
      return downloadDocument(fileId, signal);
    },

    downloadDocument,

    async sendVoice({ chatId, messageId, text }, signal) {
      if (!speech) throw speechError('Telegram speech is not configured', true);
      const id = telegramChatId(chatId);
      if (id.startsWith('-')) throw new TypeError('Expected a private Telegram chat');
      const reply = replyParameters(messageId);
      const audio = await speech.synthesize(text, signal);
      const form = new FormData();
      form.set('chat_id', id);
      form.set('reply_parameters', JSON.stringify(reply));
      form.set('voice', new Blob([audio], { type: 'audio/ogg' }), 'reply.ogg');
      const result = await request('sendVoice', form, signal, SEND_DEADLINE_MS);
      return positiveSafeInteger(result?.message_id) ? { messageId: result.message_id } : {};
    },
  };
}
