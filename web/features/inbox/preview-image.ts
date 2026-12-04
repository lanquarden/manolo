// The browser's half of the Inbox preview picture contract: how one raster arrives, and the only code that turns it back
// into bytes.
//
// A picture no longer arrives as a response body of its own. The relay the workspace is served by forwards exactly one
// kind of read under `/api/agent-workspace/v1/…` - a bounded JSON object - so a picture travels as the one envelope that
// can: a type, the two dimensions the pod read from the image header, a byte count and the bytes as base64
// (`src/owner-workspace-contract.mjs`, `previewAssetEnvelope`). This module is the second line of that contract, exactly
// as `preview-model.ts` is for the payload: a body that does not survive these parsers is not decoded, not drawn, and
// never shown.
//
// Two properties are the whole point:
//
//  - **The type is read from the bytes, never taken from the envelope's own claim.** The pod sniffed them, the ledger
//    stored what it sniffed, and this side repeats the sniff before anything is decoded: a JPEG claiming to be a PNG, an
//    SVG, an HTML document or a GIF is refused whole. Nothing here can turn bytes into markup - the only decoder behind
//    it draws pixels.
//  - **The caps are applied before the decode.** The base64 length is checked against the exact expansion of the byte
//    cap, the declared byte count has to be the one that length encodes, and the declared dimensions have to be inside
//    the side and pixel caps. So a forged or corrupted envelope is refused for its shape, not after a browser has spent
//    memory on it.
//
// The caps mirror `src/preview-image.mjs`. They are repeated rather than imported because `web/` is a separate package
// with its own pin file and no import path into `src/`; a test asserts the two lists agree.
export const PREVIEW_ASSET_MIMES = ["image/png", "image/jpeg", "image/webp"] as const;
export const MAX_PREVIEW_ASSET_BYTES = 512 * 1024;
export const MAX_PREVIEW_ASSET_SIDE = 2400;
export const MAX_PREVIEW_ASSET_PIXELS = 2_400_000;
// The exact base64 expansion of the byte cap, which is the most a *valid* envelope of that size can carry. A longer
// string cannot be a picture this contract produced, whatever its declared byte count says.
export const MAX_PREVIEW_ASSET_BASE64 = 4 * Math.ceil(MAX_PREVIEW_ASSET_BYTES / 3);

export type PreviewAssetMime = (typeof PREVIEW_ASSET_MIMES)[number];

// One picture, as the pod answered it: what it is, how big it is, and the bytes themselves in base64.
export type PreviewAsset = { mime: PreviewAssetMime; width: number; height: number; bytes: number; data: string };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

function onlyFields(value: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new Error("Unexpected preview image: unknown field");
  }
}

// The envelope, or an error the stage words as "this picture could not be loaded". Bounds first: the type has to be one
// the pod can store, the byte count a positive integer inside the byte cap, the base64 string exactly as long as that
// count encodes, and the dimensions inside the same caps the pod enforces before it stores anything.
export function parsePreviewAsset(raw: unknown): PreviewAsset {
  if (!isObject(raw)) throw new Error("Unexpected preview image: not an object");
  onlyFields(raw, ["mime", "width", "height", "bytes", "data"]);
  const { mime, width, height, bytes, data } = raw;
  if (typeof mime !== "string" || !(PREVIEW_ASSET_MIMES as readonly string[]).includes(mime)) {
    throw new Error("Unexpected preview image: unsupported type");
  }
  for (const [name, value] of [["width", width], ["height", height], ["bytes", bytes]] as const) {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
      throw new Error(`Unexpected preview image: ${name} is out of bounds`);
    }
  }
  const declared = { width: width as number, height: height as number, bytes: bytes as number };
  if (declared.bytes > MAX_PREVIEW_ASSET_BYTES) throw new Error("Unexpected preview image: too many bytes");
  if (declared.width > MAX_PREVIEW_ASSET_SIDE || declared.height > MAX_PREVIEW_ASSET_SIDE ||
      declared.width * declared.height > MAX_PREVIEW_ASSET_PIXELS) {
    throw new Error("Unexpected preview image: dimensions are out of bounds");
  }
  // The length a base64 encoding of `bytes` bytes has, exactly: three bytes are four characters and the last group is
  // padded. A string of any other length is not the encoding of the count beside it.
  if (typeof data !== "string" || data.length !== 4 * Math.ceil(declared.bytes / 3) ||
      data.length > MAX_PREVIEW_ASSET_BASE64 || !BASE64.test(data)) {
    throw new Error("Unexpected preview image: the bytes are not the ones this length encodes");
  }
  return { mime: mime as PreviewAssetMime, ...declared, data };
}

// The magic numbers, read from the bytes themselves. This is the same table the pod sniffs with, and it is deliberately a
// table and not a fallback: an unrecognised picture is not drawn, whatever the envelope called it.
function sniff(bytes: Uint8Array): PreviewAssetMime | undefined {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
      bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  const ascii = (from: number, to: number) => String.fromCharCode(...bytes.subarray(from, to));
  if (bytes.length >= 12 && ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  return undefined;
}

// The bytes behind a parsed envelope: base64 decoded, bounded by the count the parser already checked, and required to be
// exactly the type the envelope claims. The decoder behind this (`createImageBitmap` on a Blob of these bytes) draws
// pixels and nothing else, so the return value is inert even before that check - the check is what makes a wrong answer
// a failure rather than a surprise picture.
export function decodePreviewAsset(asset: PreviewAsset): Uint8Array<ArrayBuffer> {
  let binary: string;
  try {
    binary = atob(asset.data);
  } catch {
    throw new Error("Unexpected preview image: the bytes do not decode");
  }
  if (binary.length !== asset.bytes || binary.length > MAX_PREVIEW_ASSET_BYTES) {
    throw new Error("Unexpected preview image: the bytes do not match the envelope");
  }
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  if (sniff(bytes) !== asset.mime) throw new Error("Unexpected preview image: the type does not match the bytes");
  return bytes;
}
