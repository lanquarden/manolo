// A Telegram photo or image document, in the one place its bounds live. The bridge reads it, the XMPP wire carries it in
// chunks, and the relay hands it to the worker as a prompt image - so the file id, the byte bound and the content-type
// rules are shared by all three instead of restated three ways and drifting apart.
//
// The byte bound is not Telegram's: it is the turn store's. A prompt image is admitted as base64 (`MAX_TOOL_IMAGE_BASE64`,
// 4.5M characters), so the raw bytes must stay under that divided by four-thirds. Telegram itself re-encodes a `photo` to
// at most 1280px and seldom above a few hundred kilobytes; a `document` is whatever the sender uploaded, which is the case
// this bound exists to refuse.
import { TOOL_IMAGE_TYPE } from './view-limits.mjs';

export const MAX_IMAGE_BYTES = 3_300_000;
// Raw bytes per IQ. Base64 is four-thirds of that and has no XML-escaped characters, so one chunk is a ~64 KB stanza -
// well inside the size a stock Prosody listener accepts, and small enough that a relay-side abort loses little work.
export const IMAGE_CHUNK_BYTES = 48 * 1024;
const IMAGE_CACHE_MS = 120_000;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/u;
const FILE_ID = /^[A-Za-z0-9_-]{1,256}$/u;

// The text a turn gets when the image arrived without one. A turn whose text is empty is refused by the worker, and an
// empty instruction would tell the model nothing about the attachment beside it, so a captionless image names itself the
// way a transcript names a voice note.
export const NO_CAPTION = '[Telegram image — respond to the attached image; the sender wrote no caption.]';

export const validImageFileId = id => typeof id === 'string' && FILE_ID.test(id);
export const validImageMime = type => typeof type === 'string' && TOOL_IMAGE_TYPE.test(type);
export const imageError = (message, permanent = false) => Object.assign(new Error(message), { permanent });
export const validImageTotal = total => Number.isSafeInteger(total) && total > 0 && total <= MAX_IMAGE_BYTES;
export const validImageChunk = text => typeof text === 'string' && text.length > 0 && BASE64.test(text);
export const encodeChunk = bytes => bytes.toString('base64');
export const decodeChunk = text => Buffer.from(text, 'base64');

// The largest size Telegram offers for a photo, by pixel area: the sizes are a ladder of the same picture, and the biggest
// rung is the one worth sending to a model. A rung without a usable file id is skipped rather than aborting the message.
export function largestPhoto(sizes) {
  if (!Array.isArray(sizes)) return undefined;
  let best;
  for (const size of sizes) {
    if (!validImageFileId(size?.file_id)) continue;
    const area = Number(size.width) * Number(size.height);
    if (!best || area > best.area) best = { area, fileId: size.file_id, size: size.file_size };
  }
  return best;
}

// The bytes say what they are, not the envelope: a `document` carries whatever content type its uploader claimed, and a
// photo carries none at all. A body that is none of the four types this deployment can show a model is refused here rather
// than stored as an attachment nothing can read.
export function sniffImage(bytes) {
  const head = bytes?.subarray(0, 12) ?? Buffer.alloc(0);
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'image/jpeg';
  if (head.length >= 8 && head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (head.length >= 6 && (head.subarray(0, 6).toString('latin1') === 'GIF87a' || head.subarray(0, 6).toString('latin1') === 'GIF89a')) return 'image/gif';
  if (head.length >= 12 && head.subarray(0, 4).toString('latin1') === 'RIFF' && head.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return undefined;
}

// A fetch answered chunk by chunk from one download. Entries expire, and a failed download is dropped immediately so a
// retry asks the source again instead of replaying the failure. The name says media because both the image wire and the
// document wire use it: each keeps its own cache, so one attachment type cannot evict the other.
export function createMediaCache(fetchMedia, { ttl = IMAGE_CACHE_MS, limit = 2, now = Date.now } = {}) {
  const entries = new Map();
  return fileId => {
    const at = now();
    for (const [id, entry] of entries) if (at - entry.at > ttl) entries.delete(id);
    const cached = entries.get(fileId);
    if (cached) return cached.media;
    const media = fetchMedia(fileId);
    const entry = { at, media };
    entries.set(fileId, entry);
    if (entries.size > limit) entries.delete(entries.keys().next().value);
    media.catch(() => { if (entries.get(fileId) === entry) entries.delete(fileId); });
    return media;
  };
}

// Kept for the image wire's existing name; the implementation is shared with documents.
export const createImageCache = createMediaCache;
