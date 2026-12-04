// The one definition of a raster image that may accompany an Inbox mockup preview, and the only code that decides it.
//
// A picture on this path is *bytes the pod captured itself*: the Task child asks its own browser for a screenshot
// (`preview_image`), the capture is validated here, stored beside the ledger, and named afterwards by a scoped asset id.
// Nothing on the path accepts a URL, a path, an upload or an SVG: there is no field for one, and this module is the gate
// every producer and every reader calls, so a later "just add a file" cannot arrive through a reader that only checks what
// it recognises.
//
// Three properties matter, and each is why the checks are in this order:
//   - **Before expensive work.** The length is checked before a byte is copied or sniffed, and the type comes from the
//     bytes, never from a caller's claim or a filename. Nothing here decodes, re-encodes or resizes an image.
//   - **Before anything is stored.** The header dimensions are parsed from the format itself (PNG IHDR, a JPEG start of
//     frame, a WebP bitstream header) and capped by side *and* pixel count, so a 60-byte PNG that claims 30000x30000 is
//     refused rather than stored as a decompression bomb for the owner's browser.
//   - **Only inert raster formats.** PNG, JPEG and WebP are the three a browser draws as pixels. SVG and HTML are
//     documents, GIF can animate, and everything else is not a picture this feature shows. A format that is not in the
//     table is refused whole: no sniffing fallback, no "let the browser decide".
export const PREVIEW_ASSET_MIMES = Object.freeze(['image/png', 'image/jpeg', 'image/webp']);
export const MAX_PREVIEW_ASSET_BYTES = 512 * 1024;
// A screenshot of a 1600x1200 viewport is 1.9M pixels and, as PNG, well under the byte cap. Both caps are enforced: the
// byte cap bounds what is stored and served, the pixel cap bounds what the browser has to decode.
export const MAX_PREVIEW_ASSET_SIDE = 2400;
export const MAX_PREVIEW_ASSET_PIXELS = 2_400_000;
// Per Task, so one report cannot fill the volume with pictures. A capture is retained until it is attached (and then for
// as long as the item is readable) and is never served to anyone the ledger does not scope to the Task.
export const MAX_PREVIEW_TASK_ASSETS = 32;
export const MAX_PREVIEW_TASK_BYTES = 6 * 1024 * 1024;
// An asset nothing attached within a day is a capture the Task decided not to use; one attached to an item is kept for as
// long as the item may be reviewed, and a Task row that is gone takes its assets with it. Expiry is enforced twice over, and
// the difference matters: a read only answers a picture that is still inside its window (a *logical* deletion - the row stops
// being servable the moment it ages out, whether or not anything has swept it), and a bounded sweep removes the bytes
// themselves. The sweep runs on every capture, once at startup, and at most once an hour from a read, so a crash between the
// two cannot leave the volume growing and an idle pod still shrinks the first time someone looks at a picture.
export const PREVIEW_ASSET_UNATTACHED_TTL_MS = 24 * 60 * 60 * 1000;
export const PREVIEW_ASSET_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const PREVIEW_ASSET_SWEEP_MS = 60 * 60 * 1000;
export const PREVIEW_ASSET_ID = /^[0-9a-f]{32}$/;

const bad = message => Object.assign(new Error(message), { statusCode: 400 });

export function validPreviewAssetId(value) {
  return typeof value === 'string' && PREVIEW_ASSET_ID.test(value);
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// The bytes say what they are. The header table below is the whole content-type policy: a GIF, an SVG document, an HTML
// file that begins with an image comment, or anything unrecognised is not a picture this feature can show.
export function sniffRaster(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 12) return undefined;
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return undefined;
}

function pngSize(bytes) {
  // IHDR is the first chunk of every PNG: length, type, width (4), height (4), all big-endian.
  if (bytes.length < 24 || bytes.subarray(12, 16).toString('latin1') !== 'IHDR') return undefined;
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

// The frame header carries the dimensions in every JPEG that has one; a file with a start-of-frame segment that cannot be
// walked is refused rather than guessed at. Only the marker structure is read, never the entropy-coded data.
const SOF = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
const STANDALONE = new Set([0xd8, 0xd9, 0x01, ...Array.from({ length: 8 }, (_, index) => 0xd0 + index)]);

function jpegSize(bytes) {
  let at = 2;
  while (at + 3 < bytes.length) {
    if (bytes[at] !== 0xff) return undefined;
    let marker = bytes[at + 1];
    while (marker === 0xff && at + 2 < bytes.length) {
      at += 1;
      marker = bytes[at + 1];
    }
    if (STANDALONE.has(marker)) {
      at += 2;
      continue;
    }
    const length = bytes.readUInt16BE(at + 2);
    if (length < 2) return undefined;
    if (SOF.has(marker)) {
      if (at + 9 > bytes.length) return undefined;
      return { height: bytes.readUInt16BE(at + 5), width: bytes.readUInt16BE(at + 7) };
    }
    at += 2 + length;
  }
  return undefined;
}

function webpSize(bytes) {
  if (bytes.length < 30) return undefined;
  const chunk = bytes.subarray(12, 16).toString('latin1');
  if (chunk === 'VP8 ') {
    // A keyframe's start code, then 14-bit width and height.
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return undefined;
    return { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff };
  }
  if (chunk === 'VP8L') {
    if (bytes[20] !== 0x2f) return undefined;
    const bits = bytes.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  if (chunk === 'VP8X') {
    return { width: bytes.readUIntLE(24, 3) + 1, height: bytes.readUIntLE(27, 3) + 1 };
  }
  return undefined;
}

// The dimensions the *bytes* declare, parsed without decoding anything. A header that cannot be read is not a picture.
export function rasterSize(bytes, mime = sniffRaster(bytes)) {
  if (!Buffer.isBuffer(bytes)) return undefined;
  let size;
  if (mime === 'image/png') size = pngSize(bytes);
  else if (mime === 'image/jpeg') size = jpegSize(bytes);
  else if (mime === 'image/webp') size = webpSize(bytes);
  if (!size) return undefined;
  const { width, height } = size;
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) return undefined;
  return { width, height };
}

// The admission gate. `claimed` is what the producer says the bytes are; it is checked against the bytes, never trusted in
// their place. The return value is the only shape this module stores: a type, two integers and the bytes themselves.
export function normalisePreviewAsset({ bytes, mime }) {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) throw bad('Preview image must be bytes.');
  if (bytes.length > MAX_PREVIEW_ASSET_BYTES) {
    throw bad(`Preview image is ${bytes.length} bytes; the limit is ${MAX_PREVIEW_ASSET_BYTES}.`);
  }
  const sniffed = sniffRaster(bytes);
  if (!sniffed || !PREVIEW_ASSET_MIMES.includes(sniffed)) {
    throw bad(`Preview image must be one of ${PREVIEW_ASSET_MIMES.join(', ')}, read from its bytes.`);
  }
  if (mime !== undefined && mime !== sniffed) throw bad('Preview image type does not match its bytes.');
  const size = rasterSize(bytes, sniffed);
  if (!size) throw bad('Preview image header cannot be read.');
  if (size.width > MAX_PREVIEW_ASSET_SIDE || size.height > MAX_PREVIEW_ASSET_SIDE) {
    throw bad(`Preview image is ${size.width}x${size.height}; a side may be at most ${MAX_PREVIEW_ASSET_SIDE} pixels.`);
  }
  if (size.width * size.height > MAX_PREVIEW_ASSET_PIXELS) {
    throw bad(`Preview image is ${size.width}x${size.height}; the limit is ${MAX_PREVIEW_ASSET_PIXELS} pixels.`);
  }
  return { mime: sniffed, width: size.width, height: size.height, bytes };
}
