// Disabled, synthetic-only scoped media fixture for #303. This is not a
// production adapter, store or activation switch. It keeps media bytes in
// memory for one disposable test, uses server-derived references rather than
// bearer URLs, and rechecks authorization on every operation.
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { inflateSync } from 'node:zlib';

export const REFS_VERSION = 'manolo.initiative.v1';
export const REF_FIELDS = Object.freeze([
  'home', 'binding', 'generation', 'audience', 'thread', 'event', 'initiative',
]);
export const MEDIA_PURPOSES = Object.freeze(['conversation-input', 'reply-artifact']);
export const MEDIA_ADAPTERS = Object.freeze(['roam', 'whatsapp', 'discord', 'telegram']);
export const REPLY_PHASES = Object.freeze(['reply', 'fallback']);
export const MAX_MEDIA_BYTES = 3 * 1024 * 1024;
export const MAX_CAPTION_LENGTH = 2048;
export const DEFAULT_MEDIA_TTL_MS = 5 * 60 * 1000;
export const MAX_MEDIA_TTL_MS = 30 * 60 * 1000;
export const MAX_RECORD_COUNT = 128;
export const MAX_DECODED_PIXEL_BYTES = 32 * 1024 * 1024;
export const UNSUPPORTED_MEDIA_TEXT =
  'I cannot process that attachment type or format here. Please send PNG/JPEG image or Ogg Opus audio, or describe it in text.';
export const FAILED_MEDIA_TEXT =
  'I could not process that attachment. Please send a smaller supported file or describe it in text.';

const den = () => Error('Media request rejected');
const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const key = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,80}$/.test(value);
const DELIVERY_BINDING = Symbol('deliveryBinding');
const MARK_BOUND_ARTIFACT = Symbol('markBoundArtifact');

function requireRefs(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== REF_FIELDS.length ||
      !REF_FIELDS.every(field => Object.hasOwn(value, field))) throw den();
  if (!REF_FIELDS.every(field => hex(value[field]))) throw den();
  return value;
}

// One shared server-side derivation for media and presence references. The
// output is opaque, frozen and never a capability by itself; callers compare
// it against the server's current authorization context.
export function deriveRefs(secret, scope) {
  if (!Buffer.isBuffer(secret) || secret.length !== 32) throw Error('Invalid reference key');
  if (!scope || typeof scope !== 'object' || Array.isArray(scope) ||
      Object.keys(scope).length !== REF_FIELDS.length ||
      !REF_FIELDS.every(field => Object.hasOwn(scope, field))) throw Error('Invalid reference scope');
  if (!key(scope.home) || !key(scope.binding) || !key(scope.audience) ||
      !key(scope.thread) || !key(scope.event) || !key(scope.initiative) ||
      !Number.isSafeInteger(scope.generation) || scope.generation < 0) throw Error('Invalid reference scope');
  const tag = (field, ...parts) => createHmac('sha256', secret)
    .update(JSON.stringify([REFS_VERSION, field, ...parts])).digest('hex');
  const refs = {
    home: tag('home', scope.home),
    binding: tag('binding', scope.home, scope.binding),
    generation: tag('generation', scope.home, String(scope.generation)),
    audience: tag('audience', scope.home, scope.audience),
    thread: tag('thread', scope.home, scope.thread),
    event: tag('event', scope.home, scope.event),
    initiative: tag('initiative', scope.home, scope.initiative),
  };
  return Object.freeze(refs);
}

export function isRefs(value) {
  try { requireRefs(value); return true; } catch { return false; }
}

export function sameRefs(left, right) {
  try {
    requireRefs(left);
    requireRefs(right);
    return REF_FIELDS.every(field => left[field] === right[field]);
  } catch { return false; }
}

function cloneRefs(refs) {
  requireRefs(refs);
  return Object.freeze(Object.fromEntries(REF_FIELDS.map(field => [field, refs[field]])));
}

function normalizeMime(value) {
  if (typeof value !== 'string') throw den();
  const mime = value.split(';')[0].trim().toLowerCase();
  if (!mime || mime.includes(' ')) throw den();
  return mime;
}

function base64DecodedSize(value, maxBytes) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || typeof value !== 'string' ||
      !value.length || value.length % 4 !== 0 ||
      value.length > Math.ceil(maxBytes / 3) * 4) throw den();
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  const decodedLength = (value.length / 4) * 3 - padding;
  if (!Number.isSafeInteger(decodedLength) || decodedLength < 1 || decodedLength > maxBytes) throw den();
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value)) throw den();
  return decodedLength;
}

// Check length before any allocation, decode or copy of caller-supplied bytes.
function bytesFrom(value, maxBytes) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw den();
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    if (value.byteLength < 1 || value.byteLength > maxBytes) throw den();
    return Buffer.from(value);
  }
  if (typeof value === 'string') {
    base64DecodedSize(value, maxBytes);
    const bytes = Buffer.from(value, 'base64');
    if (bytes.toString('base64') !== value) throw den();
    return bytes;
  }
  throw den();
}

const pngCrcTable = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function pngCrc32(bytes) {
  let c = 0xffffffff;
  for (const byte of bytes) c = pngCrcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// Ogg's CRC is non-reflected, polynomial 0x04c11db7, init 0, no final xor.
const oggCrcTable = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let r = (i << 24) >>> 0;
    for (let j = 0; j < 8; j++) {
      r = ((r & 0x80000000) ? ((r << 1) ^ 0x04c11db7) : (r << 1)) >>> 0;
    }
    table[i] = r;
  }
  return table;
})();

function oggCrc32(bytes) {
  let crc = 0;
  for (const byte of bytes) {
    crc = (((crc << 8) & 0xffffffff) ^ oggCrcTable[((crc >>> 24) & 0xff) ^ byte]) >>> 0;
  }
  return crc >>> 0;
}

// Safe bounded structural validation only. Signatures or `isolated: true` are
// not parser isolation; production codec workloads still need a separate
// restricted deployment and must not parse arbitrary hostile inputs here.
function validatePng(bytes, maxBytes) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (bytes.length < 8 + 25 + 12 || !bytes.subarray(0, 8).equals(signature)) throw den();
  let offset = 8;
  let sawHeader = false;
  let sawData = false;
  let sawEnd = false;
  let width;
  let height;
  let channels;
  const dataChunks = [];
  let dataLength = 0;
  while (offset < bytes.length) {
    if (sawEnd || offset + 12 > bytes.length) throw den();
    const length = bytes.readUInt32BE(offset);
    if (length > maxBytes || offset + 12 + length > bytes.length) throw den();
    const typeBuffer = bytes.subarray(offset + 4, offset + 8);
    if (!/^[A-Za-z]{4}$/.test(typeBuffer.toString('ascii'))) throw den();
    const type = typeBuffer.toString('ascii');
    if (/^[A-Z]/.test(type[0]) && !['IHDR', 'IDAT', 'IEND', 'PLTE'].includes(type)) throw den();
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (pngCrc32(bytes.subarray(offset + 4, dataEnd)) !== bytes.readUInt32BE(dataEnd)) throw den();
    if (!sawHeader) {
      if (type !== 'IHDR' || length !== 13) throw den();
      width = bytes.readUInt32BE(dataStart);
      height = bytes.readUInt32BE(dataStart + 4);
      const bitDepth = bytes[dataStart + 8];
      const colorType = bytes[dataStart + 9];
      const compression = bytes[dataStart + 10];
      const filter = bytes[dataStart + 11];
      const interlace = bytes[dataStart + 12];
      if (width < 1 || height < 1 || width > 8192 || height > 8192 ||
          bitDepth !== 8 || compression !== 0 || filter !== 0 || interlace !== 0) throw den();
      channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[colorType];
      if (!channels) throw den();
      sawHeader = true;
    } else if (type === 'IHDR') {
      throw den();
    } else if (type === 'IDAT') {
      sawData = true;
      dataLength += length;
      if (dataLength > maxBytes) throw den();
      dataChunks.push(bytes.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      if (length !== 0) throw den();
      sawEnd = true;
    }
    offset = dataEnd + 4;
  }
  if (!sawHeader || !sawData || !sawEnd || offset !== bytes.length) throw den();
  const stride = 1 + width * channels;
  const expected = height * stride;
  if (!Number.isSafeInteger(expected) || expected < 1 || expected > MAX_DECODED_PIXEL_BYTES) throw den();
  let raw;
  try { raw = inflateSync(Buffer.concat(dataChunks), { maxOutputLength: expected }); }
  catch { throw den(); }
  if (raw.length !== expected) throw den();
  for (let y = 0; y < height; y++) if (raw[y * stride] > 4) throw den();
}

function validateJpeg(bytes) {
  if (bytes.length < 16 || bytes[0] !== 0xff || bytes[1] !== 0xd8 ||
      bytes[bytes.length - 2] !== 0xff || bytes[bytes.length - 1] !== 0xd9) throw den();
  let offset = 2;
  let sawFrame = false;
  let sawScan = false;
  while (offset < bytes.length - 2) {
    if (bytes[offset] !== 0xff) throw den();
    while (offset < bytes.length && bytes[offset] === 0xff) offset++;
    if (offset >= bytes.length) throw den();
    const marker = bytes[offset++];
    if (marker === 0x00 || marker === 0xd8) throw den();
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > bytes.length) throw den();
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > bytes.length) throw den();
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (length < 8) throw den();
      sawFrame = true;
    }
    if (marker === 0xda) {
      if (offset + length >= bytes.length - 2) throw den();
      sawScan = true;
      offset = bytes.length - 2;
      break;
    }
    offset += length;
  }
  if (!sawFrame || !sawScan || bytes[bytes.length - 2] !== 0xff || bytes[bytes.length - 1] !== 0xd9) throw den();
}

function validateOggOpus(bytes) {
  if (bytes.length < 27 + 19) throw den();
  let offset = 0;
  let serial = null;
  let sequence = 0;
  let pages = 0;
  let sawHead = false;
  let sawTags = false;
  let sawData = false;
  let sawEnd = false;
  while (offset < bytes.length) {
    if (sawEnd || pages >= 1024 || offset + 27 > bytes.length) throw den();
    if (bytes.toString('ascii', offset, offset + 4) !== 'OggS' || bytes[offset + 4] !== 0) throw den();
    const headerType = bytes[offset + 5];
    if (headerType & ~0x07) throw den();
    const pageSerial = bytes.readUInt32LE(offset + 14);
    const pageSequence = bytes.readUInt32LE(offset + 18);
    const checksum = bytes.readUInt32LE(offset + 22);
    const segments = bytes[offset + 26];
    if (offset + 27 + segments > bytes.length) throw den();
    let payloadLength = 0;
    for (let i = 0; i < segments; i++) payloadLength += bytes[offset + 27 + i];
    const pageLength = 27 + segments + payloadLength;
    if (offset + pageLength > bytes.length) throw den();
    const page = bytes.subarray(offset, offset + pageLength);
    const copy = Buffer.from(page);
    copy.writeUInt32LE(0, 22);
    if (oggCrc32(copy) !== checksum) throw den();
    if (sequence !== pageSequence) throw den();
    if (serial === null) {
      if (!(headerType & 0x02)) throw den();
    } else if (pageSerial !== serial) {
      throw den();
    }
    serial = pageSerial;
    const payload = bytes.subarray(offset + 27 + segments, offset + pageLength);
    if (pages === 0) {
      if (payload.length !== 19 || payload.toString('ascii', 0, 8) !== 'OpusHead' ||
          payload[8] !== 1 || payload[9] < 1 || payload[9] > 2 ||
          payload.readUInt32LE(12) === 0 || payload[18] !== 0) throw den();
      sawHead = true;
    } else if (!sawTags) {
      if (payload.length < 16 || payload.toString('ascii', 0, 8) !== 'OpusTags') throw den();
      const vendorLength = payload.readUInt32LE(8);
      if (12 + vendorLength + 4 > payload.length) throw den();
      const commentCount = payload.readUInt32LE(12 + vendorLength);
      if (!Number.isSafeInteger(commentCount) || commentCount > 256) throw den();
      let cursor = 16 + vendorLength;
      for (let i = 0; i < commentCount; i++) {
        if (cursor + 4 > payload.length) throw den();
        const length = payload.readUInt32LE(cursor);
        cursor += 4;
        if (cursor + length > payload.length) throw den();
        cursor += length;
      }
      if (cursor !== payload.length) throw den();
      sawTags = true;
    } else {
      if (!payload.length) throw den();
      sawData = true;
    }
    if (headerType & 0x04) {
      if (offset + pageLength !== bytes.length) throw den();
      sawEnd = true;
    }
    offset += pageLength;
    sequence++;
    pages++;
  }
  if (!sawHead || !sawTags || !sawData || !sawEnd) throw den();
}

function validateMediaBuffer(kind, mime, bytes, maxBytes = MAX_MEDIA_BYTES) {
  if (!['screenshot', 'image', 'voice-note', 'audio'].includes(kind)) throw den();
  const normalized = normalizeMime(mime);
  if (kind === 'screenshot' || kind === 'image') {
    if (normalized === 'image/png') validatePng(bytes, maxBytes);
    else if (normalized === 'image/jpeg') validateJpeg(bytes);
    else throw den();
    return;
  }
  if (normalized !== 'audio/ogg') throw den();
  validateOggOpus(bytes);
}

export function validateMediaBytes(kind, mime, value, maxBytes = MAX_MEDIA_BYTES) {
  const bytes = bytesFrom(value, maxBytes);
  validateMediaBuffer(kind, mime, bytes, maxBytes);
  return true;
}

function classify({ type, mime, ptt = false }) {
  const normalized = normalizeMime(mime);
  if (type === 'image') {
    if (!['image/png', 'image/jpeg'].includes(normalized)) throw den();
    return { kind: 'screenshot', mime: normalized };
  }
  if (type === 'audio') {
    if (normalized !== 'audio/ogg') throw den();
    return { kind: ptt === true ? 'voice-note' : 'audio', mime: normalized };
  }
  throw den();
}

export function classifyAttachment(input) {
  return Object.freeze(classify(input ?? {}));
}

function validateProvenance(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== 2 || !MEDIA_ADAPTERS.includes(value.adapter) ||
      value.source !== 'synthetic') throw den();
  return value.adapter;
}

function exactKeys(value, required, optional = []) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw den();
  const keys = Object.keys(value);
  if (!required.every(name => Object.hasOwn(value, name)) ||
      !keys.every(name => required.includes(name) || optional.includes(name))) throw den();
  return value;
}

function metadata(record) {
  return Object.freeze({
    id: record.id,
    refs: record.refs,
    purpose: record.purpose,
    provenance: record.provenance,
    kind: record.kind,
    mime: record.mime,
    caption: record.caption,
    digest: record.digest,
    size: record.size,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
  });
}

export function createMediaFixture(options = {}) {
  const {
    enabled = false,
    synthetic = false,
    isolated = false,
    consent,
    authorize,
    now = Date.now,
    maxBytes = MAX_MEDIA_BYTES,
    defaultTtlMs = DEFAULT_MEDIA_TTL_MS,
    maxTtlMs = MAX_MEDIA_TTL_MS,
    maxRecords = MAX_RECORD_COUNT,
  } = options ?? {};
  if (enabled !== true || synthetic !== true || isolated !== true ||
      typeof consent !== 'function' || typeof authorize !== 'function' ||
      typeof now !== 'function' ||
      !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_MEDIA_BYTES ||
      !Number.isSafeInteger(defaultTtlMs) || defaultTtlMs < 1 || defaultTtlMs > maxTtlMs ||
      !Number.isSafeInteger(maxTtlMs) || maxTtlMs < 1 || maxTtlMs > MAX_MEDIA_TTL_MS ||
      !Number.isSafeInteger(maxRecords) || maxRecords < 1 || maxRecords > MAX_RECORD_COUNT) {
    throw Error('Initiative media fixture unavailable');
  }

  const records = new Map();
  const revoked = new Set();
  const deliveries = new Map();
  const boundArtifacts = new Set();
  let closed = false;

  function authorizeNow(action, refs, extra = {}) {
    if (closed || !isRefs(refs)) return false;
    let authorized, permitted;
    try {
      const context = Object.freeze({
        action,
        refs: cloneRefs(refs),
        ...extra,
      });
      authorized = authorize(context);
      permitted = consent(context);
    } catch { return false; }
    return authorized === true && permitted === true;
  }

  function assertAuthorized(action, refs, extra = {}) {
    if (!authorizeNow(action, refs, extra)) throw den();
    return true;
  }

  function wipe(entry) {
    if (!entry) return;
    if (entry.bytes) entry.bytes.fill(0);
    entry.bytes = null;
    entry.disposed = true;
  }

  function removeEntry(id) {
    const entry = records.get(id);
    if (entry) wipe(entry);
    records.delete(id);
    deliveries.delete(id);
    revoked.delete(id);
    boundArtifacts.delete(id);
  }

  function purgeExpired() {
    const at = now();
    if (!Number.isSafeInteger(at) || at < 0) throw den();
    let removed = 0;
    for (const [id, entry] of records) {
      if (entry.disposed || revoked.has(id) || at >= entry.record.expiresAt) {
        removeEntry(id);
        removed++;
      }
    }
    return removed;
  }

  function live(id, refs) {
    if (closed || typeof id !== 'string' || !id || !isRefs(refs)) throw den();
    const entry = records.get(id);
    const at = now();
    if (!Number.isSafeInteger(at) || at < 0 || !entry || entry.disposed ||
        revoked.has(id) || at >= entry.record.expiresAt || !sameRefs(refs, entry.record.refs)) {
      if (entry && !entry.disposed && at >= entry.record.expiresAt) wipe(entry);
      throw den();
    }
    return entry;
  }

  function ingest(input) {
    if (closed) throw den();
    exactKeys(input, ['refs', 'purpose', 'provenance', 'kind', 'mime', 'bytes'],
      ['caption', 'ttlMs']);
    const { refs, purpose, provenance, kind, bytes, caption = '', ttlMs = defaultTtlMs } = input;
    requireRefs(refs);
    if (!MEDIA_PURPOSES.includes(purpose) || !['screenshot', 'image', 'voice-note', 'audio'].includes(kind) ||
        typeof caption !== 'string' || !caption.isWellFormed() || caption.includes('\0') ||
        caption.length > MAX_CAPTION_LENGTH || !Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > maxTtlMs) throw den();
    const adapter = validateProvenance(provenance);
    const mime = normalizeMime(input.mime);
    const data = bytesFrom(bytes, maxBytes);
    validateMediaBuffer(kind, mime, data, maxBytes);
    const at = now();
    if (!Number.isSafeInteger(at) || at < 0) throw den();
    assertAuthorized('ingest', refs, { purpose, kind, mime, provenance: { adapter, source: 'synthetic' } });
    purgeExpired();
    if (records.size >= maxRecords) throw den();
    const digest = createHash('sha256').update(data).digest('hex');
    const record = Object.freeze({
      id: randomUUID(),
      refs: cloneRefs(refs),
      purpose,
      provenance: Object.freeze({ adapter, source: 'synthetic', receivedAt: at }),
      kind,
      mime,
      caption,
      digest,
      size: data.length,
      createdAt: at,
      expiresAt: at + ttlMs,
    });
    // Keep the only copy of bytes behind the server lookup. No URL or path exists.
    records.set(record.id, { record, bytes: Buffer.from(data), disposed: false });
    return metadata(record);
  }

  function read(input) {
    exactKeys(input, ['refs', 'id']);
    const { refs, id } = input;
    purgeExpired();
    const entry = live(id, refs);
    const meta = metadata(entry.record);
    assertAuthorized('read', refs, {
      id: meta.id, purpose: meta.purpose, kind: meta.kind, mime: meta.mime,
      digest: meta.digest, expiresAt: meta.expiresAt,
    });
    return Object.freeze({ ...meta, bytes: Buffer.from(entry.bytes) });
  }

  async function send(input) {
    exactKeys(input, ['refs', 'id', 'send']);
    const { refs, id, send: adapterSend } = input;
    if (typeof adapterSend !== 'function') throw den();
    if (boundArtifacts.has(id) && input[DELIVERY_BINDING] !== true) throw den();
    purgeExpired();
    const entry = live(id, refs);
    const meta = metadata(entry.record);
    if (meta.purpose !== 'reply-artifact') throw den();
    if (deliveries.has(id)) throw den();
    assertAuthorized('send', refs, {
      id: meta.id, purpose: meta.purpose, kind: meta.kind, mime: meta.mime,
      digest: meta.digest, expiresAt: meta.expiresAt,
    });
    if (deliveries.has(id)) throw den();
    deliveries.set(id, 'sending');
    const payload = Object.freeze({
      kind: meta.kind,
      mime: meta.mime,
      caption: meta.caption,
      digest: meta.digest,
      bytes: Buffer.from(entry.bytes),
    });
    // No await occurs between the claim above and invoking the adapter.
    try {
      const result = await adapterSend(payload);
      if (result === false) {
        deliveries.set(id, 'uncertain');
        throw den();
      }
      deliveries.set(id, 'delivered');
      return result;
    } catch (error) {
      deliveries.set(id, 'uncertain');
      if (error?.message === 'Media request rejected') throw error;
      throw den();
    }
  }

  function taskLink(input) {
    exactKeys(input, ['refs', 'id']);
    const { refs, id } = input;
    purgeExpired();
    const entry = live(id, refs);
    const meta = metadata(entry.record);
    assertAuthorized('read', refs, {
      id: meta.id, purpose: meta.purpose, kind: meta.kind, mime: meta.mime,
      digest: meta.digest, expiresAt: meta.expiresAt,
    });
    // Metadata only: no bytes, data URL, provider URL, receipt or agent traffic.
    return Object.freeze({
      refs: meta.refs,
      mediaId: meta.id,
      purpose: meta.purpose,
      kind: meta.kind,
      mime: meta.mime,
      digest: meta.digest,
      size: meta.size,
      expiresAt: meta.expiresAt,
    });
  }

  function revoke(input) {
    if (closed) throw den();
    exactKeys(input, ['refs', 'id']);
    const { refs, id } = input;
    if (typeof id !== 'string' || !id || !isRefs(refs)) throw den();
    const entry = records.get(id);
    if (!entry || !sameRefs(refs, entry.record.refs)) throw den();
    wipe(entry);
    revoked.add(id);
    deliveries.set(id, 'uncertain');
    return true;
  }

  function purge() {
    if (closed) throw den();
    return purgeExpired();
  }

  function close() {
    closed = true;
    for (const id of [...records.keys()]) removeEntry(id);
    deliveries.clear();
    revoked.clear();
    boundArtifacts.clear();
    return true;
  }

  function stats() {
    let retainedBytes = 0;
    let liveRecords = 0;
    for (const entry of records.values()) {
      if (!entry.disposed && entry.bytes) {
        retainedBytes += entry.bytes.length;
        liveRecords++;
      }
    }
    return Object.freeze({
      records: records.size,
      liveRecords,
      retainedBytes,
      revoked: revoked.size,
      deliveries: deliveries.size,
    });
  }

  return Object.freeze({
    ingest, read, send, taskLink, revoke, purge, close, stats, assertAuthorized,
    authorized: (action, refs, extra) => authorizeNow(action, refs, extra),
    [MARK_BOUND_ARTIFACT](id) {
      if (typeof id !== 'string' || !records.has(id)) throw den();
      boundArtifacts.add(id);
      return true;
    },
    now: () => now(),
    defaultTtlMs,
    maxBytes,
    maxTtlMs,
    maxRecords,
  });
}

// Structured provider mention checks. Captions, message text, display names
// and arbitrary booleans never establish a group mention.
export function hasRealMention({ platform, targetId, message } = {}) {
  try {
    if (typeof targetId !== 'string' || !targetId) return false;
    if (platform === 'whatsapp') {
      const contexts = [
        message,
        message?.contextInfo,
        message?.mentionedJid,
        ...['imageMessage', 'audioMessage', 'videoMessage', 'documentMessage', 'extendedTextMessage']
          .map(name => message?.[name]?.contextInfo ?? message?.message?.[name]?.contextInfo),
      ];
      return contexts.some(context =>
        Array.isArray(context?.mentionedJid) && context.mentionedJid.includes(targetId));
    }
    if (platform === 'discord') {
      const listed = Array.isArray(message?.mentions) &&
        message.mentions.some(entry => (typeof entry === 'string' ? entry : entry?.id) === targetId);
      const escaped = targetId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return listed && typeof message?.content === 'string' &&
        new RegExp(`<@!?${escaped}>`).test(message.content);
    }
    if (platform === 'telegram') {
      const checks = [
        [message?.text, message?.entities],
        [message?.caption, message?.caption_entities],
      ];
      return checks.some(([text, entities]) => typeof text === 'string' && Array.isArray(entities) &&
        entities.some(entity => {
          if (entity?.type === 'text_mention') return String(entity.user?.id ?? '') === targetId;
          if (entity?.type === 'mention' && Number.isSafeInteger(entity.offset) &&
              Number.isSafeInteger(entity.length) && entity.offset >= 0 && entity.length > 0 &&
              entity.offset + entity.length <= text.length) {
            return text.slice(entity.offset, entity.offset + entity.length) === `@${targetId}`;
          }
          return false;
        }));
    }
    if (platform === 'roam') {
      return Array.isArray(message?.mentions) &&
        message.mentions.some(entry => (typeof entry === 'string' ? entry : entry?.id) === targetId);
    }
    return false;
  } catch { return false; }
}

export function requireGroupMention(input) {
  if (!hasRealMention(input)) throw den();
  return true;
}

export function accessibleText(text, fallback = FAILED_MEDIA_TEXT) {
  if (typeof text !== 'string' || !text.trim()) return fallback;
  const trimmed = text.trim();
  return trimmed.length <= 4096 ? trimmed : trimmed.slice(0, 4096);
}

const replies = new WeakMap();

function markBoundArtifact(media, id) {
  const mark = media?.[MARK_BOUND_ARTIFACT];
  if (typeof mark === 'function') mark.call(media, id);
}

function makeReply({
  media, refs, platform, ticket, phase, body, replyTtlMs,
  inputId, inputExpiresAt, voiceAllowed, artifactId,
}) {
  if (!REPLY_PHASES.includes(phase) || !body || typeof body !== 'object' ||
      typeof media?.now !== 'function' || !Number.isSafeInteger(media?.defaultTtlMs) ||
      !Number.isSafeInteger(media?.maxTtlMs)) throw den();
  if (replyTtlMs !== undefined &&
      (!Number.isSafeInteger(replyTtlMs) || replyTtlMs < 1 || replyTtlMs > media.maxTtlMs)) throw den();
  if (inputId !== undefined && typeof inputId !== 'string') throw den();
  if (artifactId !== undefined && typeof artifactId !== 'string') throw den();
  if (inputExpiresAt !== undefined && !Number.isSafeInteger(inputExpiresAt)) throw den();
  const at = media.now();
  if (!Number.isSafeInteger(at) || at < 0) throw den();
  const record = body.record;
  const ttl = replyTtlMs ?? media.defaultTtlMs;
  if (!Number.isSafeInteger(ttl) || ttl < 1 || ttl > media.maxTtlMs) throw den();
  let expiresAt = record ? record.expiresAt : at + ttl;
  if (inputExpiresAt !== undefined) expiresAt = Math.min(expiresAt, inputExpiresAt);
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= at) throw den();
  const reply = {
    kind: body.kind,
    text: accessibleText(body.text),
    ...(record ? { record } : {}),
  };
  Object.defineProperty(reply, 'phase', { value: phase, enumerable: false });
  Object.freeze(reply);
  replies.set(reply, Object.freeze({
    media,
    refs: cloneRefs(refs),
    platform,
    ticket,
    phase,
    expiresAt,
    inputId,
    artifactId,
    requiresVoice: record?.kind === 'voice-note',
    voiceAllowed: typeof voiceAllowed === 'function' ? voiceAllowed : null,
    state: { value: 'ready' },
  }));
  return reply;
}

function liveCodecContext(media, refs, id) {
  return {
    permitted: () => {
      try { media.read({ refs, id }); return true; } catch { return false; }
    },
  };
}

function voicePermitted(voicePolicy, refs, kind, platform) {
  try {
    return typeof voicePolicy === 'function'
      ? voicePolicy(Object.freeze({
          refs: cloneRefs(refs), kind, platform, purpose: 'reply-artifact',
        })) === true
      : voicePolicy === true;
  } catch { return false; }
}

// One disposable bidirectional media turn:
// group mention -> existing ledger claim -> authorized trusted fetch -> server
// media binding -> live read before/after every async boundary -> injected
// codec path -> scripted final answer -> policy-checked reply artifact or
// accessible text fallback. No bytes are put in task links and no external
// URL/provider is contacted by this function.
export async function runMediaTurn({
  media,
  refs,
  platform,
  provenance,
  isGroup = false,
  targetId,
  groupMessage,
  claim,
  fetchAttachment,
  codec,
  speech,
  fetchImpl,
  model,
  allowVoice = false,
  inputTtlMs,
  replyTtlMs,
}) {
  if (!media || typeof media.assertAuthorized !== 'function' || typeof media.ingest !== 'function' ||
      typeof media.authorized !== 'function' || typeof media.read !== 'function' ||
      typeof media.now !== 'function' || !isRefs(refs) || !MEDIA_ADAPTERS.includes(platform) ||
      typeof claim !== 'function' || typeof fetchAttachment !== 'function' ||
      typeof model !== 'function' || !codec || typeof codec.modelInput !== 'function') throw den();

  // Snapshot trusted inputs and provenance before any authorization callback or
  // async operation. Nothing below reads or retains mutable caller aliases.
  const snapshotRefs = cloneRefs(refs);
  const snapshotPlatform = platform;
  const adapter = validateProvenance(provenance);
  if (adapter !== snapshotPlatform) throw den();
  const snapshotProvenance = Object.freeze({ adapter, source: 'synthetic' });
  const maxTtl = Number.isSafeInteger(media.maxTtlMs) ? media.maxTtlMs : MAX_MEDIA_TTL_MS;
  if (inputTtlMs !== undefined &&
      (!Number.isSafeInteger(inputTtlMs) || inputTtlMs < 1 || inputTtlMs > maxTtl)) throw den();
  if (replyTtlMs !== undefined &&
      (!Number.isSafeInteger(replyTtlMs) || replyTtlMs < 1 || replyTtlMs > maxTtl)) throw den();
  const inputTtl = inputTtlMs;
  const replyTtl = replyTtlMs;
  const voicePolicy = allowVoice;
  const eventId = groupMessage?.id;

  if (isGroup) requireGroupMention({ platform: snapshotPlatform, targetId, message: groupMessage });
  media.assertAuthorized('fetch', snapshotRefs, { platform: snapshotPlatform });
  let ticket;
  try {
    ticket = await claim({ refs: cloneRefs(snapshotRefs), platform: snapshotPlatform, id: eventId });
  } catch { throw den(); }
  if (ticket === null || ticket === undefined || ticket === false) return Object.freeze({ status: 'duplicate' });
  media.assertAuthorized('fetch', snapshotRefs, { platform: snapshotPlatform });

  let raw;
  try { raw = await fetchAttachment(); } catch { throw den(); }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) ||
      !Object.keys(raw).every(name => ['type', 'mime', 'caption', 'bytes', 'ptt'].includes(name))) throw den();
  media.assertAuthorized('fetch', snapshotRefs, { platform: snapshotPlatform });

  media.assertAuthorized('ingest', snapshotRefs, {
    platform: snapshotPlatform, purpose: 'conversation-input', provenance: snapshotProvenance,
  });

  const baseReply = { media, refs: snapshotRefs, platform: snapshotPlatform, ticket, replyTtlMs: replyTtl };
  const maxBytes = Number.isSafeInteger(media.maxBytes) ? media.maxBytes : MAX_MEDIA_BYTES;
  let classified;
  let bytes;
  try {
    classified = classify({ type: raw.type, mime: raw.mime, ptt: raw.ptt });
    bytes = bytesFrom(raw.bytes, maxBytes);
    validateMediaBuffer(classified.kind, classified.mime, bytes, maxBytes);
  } catch {
    return Object.freeze({
      status: 'fallback', ticket,
      reply: makeReply({
        ...baseReply, phase: 'fallback',
        body: { kind: 'text', text: UNSUPPORTED_MEDIA_TEXT },
      }),
    });
  }
  const caption = raw.caption ?? '';
  let input;
  try {
    input = media.ingest({
      refs: snapshotRefs, purpose: 'conversation-input', provenance: snapshotProvenance,
      kind: classified.kind, mime: classified.mime, bytes,
      caption, ...(inputTtl === undefined ? {} : { ttlMs: inputTtl }),
    });
  } catch { throw den(); }
  const inputBinding = { inputId: input.id, inputExpiresAt: input.expiresAt };

  // Only the live server-authorized copy is ever handed to a codec.
  let liveInput = media.read({ refs: snapshotRefs, id: input.id });
  const requireLiveRead = () => media.read({ refs: snapshotRefs, id: input.id });
  const attachment = {
    type: classified.kind === 'audio' || classified.kind === 'voice-note' ? 'audio' : 'image',
    mime: classified.mime,
    caption,
    bytes: liveInput.bytes.toString('base64'),
  };
  const codecContext = {
    ...(speech === undefined ? {} : { speech }),
    ...(fetchImpl === undefined ? {} : { fetchImpl }),
    ...liveCodecContext(media, snapshotRefs, input.id),
  };

  let content;
  try {
    content = await codec.modelInput(attachment, codecContext);
  } catch (error) {
    requireLiveRead();
    media.assertAuthorized('reply', snapshotRefs, { platform: snapshotPlatform });
    const unsupported = error?.code === 'SIZE';
    return Object.freeze({
      status: 'fallback', ticket, input,
      reply: makeReply({
        ...baseReply, ...inputBinding, phase: 'fallback',
        body: { kind: 'text', text: unsupported ? FAILED_MEDIA_TEXT : UNSUPPORTED_MEDIA_TEXT },
      }),
    });
  }
  // Asynchronous conversion may have outlived consent, revocation or TTL.
  requireLiveRead();
  media.assertAuthorized('reply', snapshotRefs, { platform: snapshotPlatform });

  let result;
  try {
    result = await model(content, Object.freeze({
      kind: classified.kind, mime: classified.mime, caption,
    }));
  } catch { throw den(); }
  requireLiveRead();
  media.assertAuthorized('reply', snapshotRefs, { platform: snapshotPlatform });
  const text = typeof result === 'string' ? result : result?.text;
  if (typeof text !== 'string' || !text.trim()) throw den();

  // Single outbound media policy shared by model artifacts, synthesis and
  // delivery. Voice permission is evaluated again after synthesis and before
  // sending a voice artifact.
  const evaluateVoice = () =>
    voicePermitted(voicePolicy, snapshotRefs, classified.kind, snapshotPlatform);
  const outboundAllowed = kind => {
    if (kind === 'voice-note') return classified.kind === 'voice-note' && evaluateVoice();
    return kind === 'screenshot' || kind === 'image';
  };
  let fellBack = false;

  if (result && typeof result === 'object' && result.artifact !== undefined) {
    const artifact = result.artifact;
    if (!artifact || typeof artifact !== 'object' || Array.isArray(artifact) ||
        !Object.keys(artifact).every(name => ['kind', 'mime', 'bytes', 'caption'].includes(name))) throw den();
    if (!outboundAllowed(artifact.kind)) {
      fellBack = true;
    } else {
      try {
        const replyRecord = media.ingest({
          refs: snapshotRefs, purpose: 'reply-artifact', provenance: snapshotProvenance,
          kind: artifact.kind, mime: artifact.mime, bytes: artifact.bytes,
          caption: artifact.caption ?? '',
          ...(replyTtl === undefined ? {} : { ttlMs: replyTtl }),
        });
        markBoundArtifact(media, replyRecord.id);
        requireLiveRead();
        media.assertAuthorized('reply', snapshotRefs, { platform: snapshotPlatform });
        return Object.freeze({
          status: 'done', ticket, input,
          reply: makeReply({
            ...baseReply, ...inputBinding, phase: 'reply',
            artifactId: replyRecord.id,
            voiceAllowed: evaluateVoice,
            body: { kind: 'artifact', record: replyRecord, text },
          }),
        });
      } catch {
        requireLiveRead();
        media.assertAuthorized('reply', snapshotRefs, { platform: snapshotPlatform });
        fellBack = true;
      }
    }
  }

  if (classified.kind === 'voice-note' && typeof codec.synthesize === 'function') {
    if (!evaluateVoice()) {
      fellBack = true;
    } else {
      let synthesized = null;
      try {
        synthesized = await codec.synthesize(text, {
          ...codecContext,
          ...liveCodecContext(media, snapshotRefs, input.id),
        });
      } catch {
        requireLiveRead();
        media.assertAuthorized('reply', snapshotRefs, { platform: snapshotPlatform });
        synthesized = null;
      }
      if (synthesized === null) {
        fellBack = true;
      } else {
        requireLiveRead();
        media.assertAuthorized('reply', snapshotRefs, { platform: snapshotPlatform });
        let voiceBytesOk = false;
        try {
          if (!synthesized || typeof synthesized.voice !== 'string') throw den();
          base64DecodedSize(synthesized.voice, maxBytes);
          voiceBytesOk = true;
        } catch { voiceBytesOk = false; }
        if (voiceBytesOk && evaluateVoice()) {
          try {
            if (typeof codec.voiceBody === 'function') codec.voiceBody(synthesized);
            const replyRecord = media.ingest({
              refs: snapshotRefs, purpose: 'reply-artifact', provenance: snapshotProvenance,
              kind: 'voice-note', mime: 'audio/ogg', bytes: synthesized.voice, caption: '',
              ...(replyTtl === undefined ? {} : { ttlMs: replyTtl }),
            });
            markBoundArtifact(media, replyRecord.id);
            requireLiveRead();
            media.assertAuthorized('reply', snapshotRefs, { platform: snapshotPlatform });
            return Object.freeze({
              status: 'done', ticket, input,
              reply: makeReply({
                ...baseReply, ...inputBinding, phase: 'reply',
                artifactId: replyRecord.id,
                voiceAllowed: evaluateVoice,
                body: { kind: 'artifact', record: replyRecord, text },
              }),
            });
          } catch {
            requireLiveRead();
            media.assertAuthorized('reply', snapshotRefs, { platform: snapshotPlatform });
            fellBack = true;
          }
        } else {
          fellBack = true;
        }
      }
    }
  }

  return Object.freeze({
    status: 'done', ticket, input,
    reply: makeReply({
      ...baseReply, ...inputBinding, phase: fellBack ? 'fallback' : 'reply',
      voiceAllowed: evaluateVoice,
      body: { kind: 'text', text },
    }),
  });
}

// Deliver only a server-minted reply bound to the exact origin refs, platform
// and phase after rechecking live reply/send authorization, originating input
// liveness, voice policy and one-shot delivery claim immediately before the
// adapter. Applies to input-derived and event-only fallback replies. Uncertain
// or failed adapter outcomes are quarantined, never retried.
export async function deliverReply({ media, refs, reply, send, platform, phase }) {
  if (!media || typeof media.assertAuthorized !== 'function' || typeof media.now !== 'function' ||
      !isRefs(refs) || (platform !== undefined && typeof platform !== 'string') ||
      typeof send !== 'function' || !reply || typeof reply !== 'object') throw den();
  const meta = replies.get(reply);
  if (!meta || meta.media !== media ||
      (platform !== undefined && meta.platform !== platform) || !sameRefs(refs, meta.refs)) throw den();
  if (phase !== undefined && phase !== meta.phase) throw den();
  const boundRefs = meta.refs;
  const boundPlatform = meta.platform;
  const at = media.now();
  if (!Number.isSafeInteger(at) || at < 0 || at >= meta.expiresAt) throw den();
  if (meta.state.value !== 'ready') throw den();

  const verifyGeneral = () => {
    if (meta.inputId !== undefined) media.read({ refs: boundRefs, id: meta.inputId });
    media.assertAuthorized('reply', boundRefs, { platform: boundPlatform });
    media.assertAuthorized('send', boundRefs, { platform: boundPlatform, phase: meta.phase });
  };
  const currentVoiceAllowed = () => !meta.requiresVoice ||
    (typeof meta.voiceAllowed === 'function' && meta.voiceAllowed() === true);
  const sendAccessibleText = () => {
    verifyGeneral();
    return send(Object.freeze({ kind: 'text', text: accessibleText(reply.text) }));
  };

  verifyGeneral();
  const voiceAllowedAtStart = currentVoiceAllowed();
  if (meta.requiresVoice && !voiceAllowedAtStart) {
    // Voice consent withdrawn: accessible text is allowed only if general reply
    // authorization and the live input are still valid.
    verifyGeneral();
  }
  if (reply.kind === 'artifact') {
    if (!reply.record || typeof reply.record.id !== 'string' ||
        meta.artifactId !== reply.record.id) throw den();
  } else if (reply.kind !== 'text') {
    throw den();
  }
  if (meta.state.value !== 'ready') throw den();
  meta.state.value = 'sending';
  try {
    let result;
    if (reply.kind === 'artifact' &&
        (!meta.requiresVoice || voiceAllowedAtStart)) {
      result = await media.send({
        refs: boundRefs,
        id: reply.record.id,
        [DELIVERY_BINDING]: true,
        send: payload => {
          // Revalidate live input, send authorization and voice consent immediately
          // before invoking the adapter.
          verifyGeneral();
          if (meta.requiresVoice && !currentVoiceAllowed()) {
            return sendAccessibleText();
          }
          return send(Object.freeze({
            kind: payload.kind,
            mime: payload.mime,
            caption: payload.caption,
            digest: payload.digest,
            bytes: Buffer.from(payload.bytes),
          }));
        },
      });
    } else if (reply.kind === 'artifact') {
      // Voice artifact failing policy falls back to bound accessible text.
      result = await sendAccessibleText();
    } else {
      result = await sendAccessibleText();
    }
    if (result === false) throw den();
    meta.state.value = 'delivered';
    return result;
  } catch {
    meta.state.value = 'uncertain';
    throw den();
  }
}
