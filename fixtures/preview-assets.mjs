import { randomBytes } from 'node:crypto';
import { deflateSync } from 'node:zlib';

// Seed an older retained or unattached raster to test expiry, budget, or scope. New images go through park().
export function seedRaster(store, taskId, now, { attachedItemId = null } = {}) {
  const id = randomBytes(16).toString('hex');
  const data = pngBytes();
  store.db.prepare(`INSERT INTO task_preview_assets(id,task_id,mime,width,height,bytes,data,attached_item_id,created_at)
    VALUES(?,?,'image/png',2,2,?,?,?,?)`).run(id, taskId, data.length, data, attachedItemId, new Date(now).toISOString());
  return id;
}

// Benign synthetic rasters for the preview-image tests: a real, decodable PNG of a few flat pixels (so a browser can draw
// it and the test can check what it drew), and *header-only* JPEG and WebP byte strings for the format gate. Nothing here
// is production data, and the header-only forms are deliberately not images a browser would decode: they exist to prove
// that dimensions are read from the bytes and capped, not to be served.

const CRC_TABLE = Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value >>> 0;
});

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, crc]);
}

// An 8-bit RGB PNG of one flat colour: a real image, small enough to be a test fixture and easy to assert on.
export function pngBytes(width = 2, height = 2, [red, green, blue] = [32, 96, 160]) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const scanline = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: width }, () => [red, green, blue]).flat())]);
  const raw = Buffer.concat(Array.from({ length: height }, () => scanline));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// The start of a baseline JPEG: SOI, then an SOF0 frame header carrying the dimensions. Enough for a header parser, and
// deliberately not a complete file.
export function jpegHeaderBytes(width, height) {
  const frame = Buffer.alloc(19);
  frame[0] = 0xff;
  frame[1] = 0xc0;
  frame.writeUInt16BE(17, 2);
  frame[4] = 8;
  frame.writeUInt16BE(height, 5);
  frame.writeUInt16BE(width, 7);
  frame[9] = 3;
  return Buffer.concat([Buffer.from([0xff, 0xd8]), frame, Buffer.from([0xff, 0xd9])]);
}

// The start of a lossy WebP: RIFF/WEBP, a VP8 keyframe header with its start code, then the 14-bit dimensions.
export function webpHeaderBytes(width, height) {
  const bytes = Buffer.alloc(30);
  bytes.write('RIFF', 0, 'latin1');
  bytes.writeUInt32LE(22, 4);
  bytes.write('WEBP', 8, 'latin1');
  bytes.write('VP8 ', 12, 'latin1');
  bytes.writeUInt32LE(10, 16);
  bytes[23] = 0x9d;
  bytes[24] = 0x01;
  bytes[25] = 0x2a;
  bytes.writeUInt16LE(width, 26);
  bytes.writeUInt16LE(height, 28);
  return bytes;
}

// An SVG document and an HTML page, in the shapes a producer might hand over by mistake: both must be refused by the byte
// sniff before anything else looks at them.
export const SVG_DOCUMENT = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>', 'utf8');
export const HTML_DOCUMENT = Buffer.from('<!doctype html><html><body><img src="x" onerror="alert(1)"></body></html>', 'utf8');
