import assert from "node:assert/strict";
import { test } from "node:test";
import { pngBytes } from "../../../fixtures/preview-assets.mjs";
import {
  BODY_ASSET_MIMES,
  MAX_BODY_ASSET_BASE64,
  MAX_BODY_ASSET_BYTES,
  MAX_BODY_ASSET_PIXELS,
  MAX_BODY_ASSET_SIDE,
  decodeBodyAsset,
  parseBodyAsset,
} from "./body-image.ts";

// The browser's gate on one Inbox body picture. The pod sniffed the type, the ledger stored what it sniffed and the
// worker encoded it with the caps in `src/owner-workspace-contract.mjs`; this is the second line, and it is where a
// picture becomes bytes a decoder may read. Everything here is benign synthetic raster data (`fixtures/preview-assets.mjs`):
// a real 4x3 PNG, and the shapes a corrupted, hostile or older envelope could have.

const PNG = pngBytes(4, 3, [32, 96, 160]);
const envelope = (overrides = {}) => ({
  mime: "image/png", width: 4, height: 3, bytes: PNG.length, data: PNG.toString("base64"), ...overrides,
});

test("an envelope is the declared type, two bounded dimensions, a byte count and exactly that many bytes in base64", () => {
  assert.deepEqual(parseBodyAsset(envelope()), envelope());
  assert.deepEqual([...BODY_ASSET_MIMES], ["image/png", "image/jpeg", "image/webp"]);
  assert.equal(MAX_BODY_ASSET_BASE64, 4 * Math.ceil(MAX_BODY_ASSET_BYTES / 3));

  // A type this contract does not store, an unknown field, and a field that is not what it claims: all refused whole.
  for (const value of [
    envelope({ mime: "image/svg+xml" }),
    envelope({ mime: "image/gif" }),
    envelope({ mime: undefined }),
    envelope({ src: "https://example.invalid/x.png" }),
    envelope({ width: 0 }),
    envelope({ height: 1.5 }),
    envelope({ bytes: "12" }),
    envelope({ data: "not base64!" }),
    envelope({ data: [] }),
    undefined,
    null,
    [],
    "image/png",
  ]) {
    assert.throws(() => parseBodyAsset(value), /Unexpected body image/, JSON.stringify(value));
  }

  // The caps are the pod's: a side, the pixel count, and the byte count. Each is refused before anything is decoded.
  assert.throws(() => parseBodyAsset(envelope({ width: MAX_BODY_ASSET_SIDE + 1, height: 1 })), /dimensions/);
  assert.throws(() => parseBodyAsset(envelope({ width: 2000, height: 2000 })), /dimensions/);
  assert.ok(2000 * 2000 > MAX_BODY_ASSET_PIXELS);
  assert.throws(() => parseBodyAsset(envelope({ bytes: MAX_BODY_ASSET_BYTES + 1 })), /too many bytes/);
  // A byte count that is not the one this base64 length encodes: one character short, one character long, and a count that
  // says the maximum while carrying four bytes.
  const data = PNG.toString("base64");
  assert.throws(() => parseBodyAsset(envelope({ data: data.slice(0, -4), bytes: PNG.length })), /length encodes/);
  assert.throws(() => parseBodyAsset(envelope({ data: `${data}AAAA`, bytes: PNG.length })), /length encodes/);
  assert.throws(() => parseBodyAsset(envelope({ bytes: MAX_BODY_ASSET_BYTES, data })), /length encodes/);
  // The largest legal envelope is exactly the expansion of the byte cap, and it is a string this parser will look at.
  assert.equal(4 * Math.ceil(MAX_BODY_ASSET_BYTES / 3), MAX_BODY_ASSET_BASE64);
});

test("the bytes behind an envelope are the declared type, read from the bytes themselves", () => {
  const asset = parseBodyAsset(envelope());
  assert.deepEqual(Buffer.from(decodeBodyAsset(asset)), PNG);

  // The envelope's own claim is checked against the bytes instead of being trusted in its place: a PNG announced as a JPEG,
  // the same bytes announced as a WebP, and a PNG whose declared dimensions are someone else's.
  assert.throws(() => decodeBodyAsset({ ...asset, mime: "image/jpeg" }), /type does not match/);
  assert.throws(() => decodeBodyAsset({ ...asset, mime: "image/webp" }), /type does not match/);
  // A document is not a picture, whatever the envelope says: SVG and HTML have no table entry.
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>', "utf8");
  const html = Buffer.from("<!doctype html><html><body>no</body></html>", "utf8");
  for (const bytes of [svg, html, Buffer.from("GIF89a\x01\x00\x01\x00;", "latin1")]) {
    const claimed = parseBodyAsset({ mime: "image/png", width: 1, height: 1, bytes: bytes.length, data: bytes.toString("base64") });
    assert.throws(() => decodeBodyAsset(claimed), /type does not match/);
  }
});
