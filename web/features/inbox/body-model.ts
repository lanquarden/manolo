// The browser's half of the Inbox rich body contract: the Markdown an item may carry, and the pictures of it this build is
// allowed to ask for.
//
// A body is optional and additive: an item a pod does not describe with `hasBody` has none, and its plain `prompt` is the
// whole item, exactly as before. When an item does have one, the body is a read of its own - it is never part of the Inbox
// list or the Task detail - and this module is the *second* line behind the pod (`src/inbox-body.mjs`) and the relay: a
// payload that does not survive these parsers is not rendered, and the item's plain prompt stays the whole item.
//
// Nothing here produces markup. The Markdown is drawn by the pinned markdown-it in its inert Inbox profile
// (`features/chat/markdown.ts`), which escapes everything, emits no link destination, and draws no picture of its own. An
// image is named by two ids this module validates: the exact canonical `source` the renderer sees on the image token, and
// the 32-hex `asset` the pod minted. The only request a body can cause is one of those assets, from the delegated
// owner-scoped picture read (`previewAssetPath`) - never the local path in the Markdown, never a remote origin, and never
// anything the item's text chose outside that validated list.
//
// The caps mirror `src/inbox-body.mjs`. They are repeated rather than imported because `web/` is a separate package with its
// own pin file and no import path into `src/`.

import { PREVIEW_API_PREFIX } from "./preview-model.ts";

export const BODY_VERSION = 1;
// The Markdown itself, measured in UTF-8 bytes of the shipped string.
export const MAX_BODY_BYTES = 16 * 1024;
// The picture references: at most this many distinct sources, and this long each (UTF-16 units, as the pod counts them).
export const MAX_BODY_IMAGES = 8;
export const MAX_BODY_SOURCE = 512;
// The whole JSON document the delegated read carries.
export const MAX_BODY_PAYLOAD = 64 * 1024;

const ASSET_ID = /^[0-9a-f]{32}$/;

// One picture of a body: the image token's own canonical `src`, exactly as markdown-it reports it, and the id of the capture
// the pod stored for it.
export type BodyImage = { source: string; asset: string };

export type InboxBody = { version: 1; markdown: string; images: BodyImage[] };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const clean = (value: string) =>
  value.toWellFormed().replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]|\p{Bidi_Control}/gu, "");

function onlyFields(value: Record<string, unknown>, allowed: readonly string[], where: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new Error(`Unexpected body: ${where} has an unknown field`);
  }
}

function parseImage(raw: unknown, at: number): BodyImage {
  const where = `images[${at}]`;
  if (!isObject(raw)) throw new Error(`Unexpected body: ${where} is not an object`);
  onlyFields(raw, ["source", "asset"], where);
  if (typeof raw.source !== "string") throw new Error(`Unexpected body: ${where}.source is not text`);
  // The source is matched byte for byte against what the renderer sees, so it is well-formed and otherwise untouched: a
  // cleaned source would name a different picture than the Markdown does.
  const source = raw.source.toWellFormed();
  if (source.length === 0 || source.length > MAX_BODY_SOURCE) {
    throw new Error(`Unexpected body: ${where}.source is out of bounds`);
  }
  if (typeof raw.asset !== "string" || !ASSET_ID.test(raw.asset)) {
    throw new Error(`Unexpected body: ${where}.asset is not an image id`);
  }
  return { source, asset: raw.asset };
}

// A body payload, or a thrown error the panel words as "this item's formatted text could not be shown". Unknown fields, an
// unknown version, an over-long string and a duplicated source are refused rather than dropped: a silent drop is how a
// caller comes to believe a picture they sent would have been drawn.
export function parseInboxBody(raw: unknown): InboxBody {
  if (!isObject(raw)) throw new Error("Unexpected body: not an object");
  onlyFields(raw, ["version", "markdown", "images"], "body");
  if (raw.version !== BODY_VERSION) throw new Error("Unexpected body: unsupported version");
  if (typeof raw.markdown !== "string") throw new Error("Unexpected body: markdown is not text");
  const markdown = clean(raw.markdown);
  if (new TextEncoder().encode(markdown).length > MAX_BODY_BYTES) {
    throw new Error("Unexpected body: markdown is out of bounds");
  }
  const rawImages = raw.images === undefined ? [] : raw.images;
  if (!Array.isArray(rawImages) || rawImages.length > MAX_BODY_IMAGES) {
    throw new Error("Unexpected body: images is out of bounds");
  }
  const images = rawImages.map(parseImage);
  // One source names one picture: two ids for the same image token would leave the renderer choosing, and the choice would
  // not be the Task's.
  if (new Set(images.map((image) => image.source)).size !== images.length) {
    throw new Error("Unexpected body: an image source names more than one picture");
  }
  const body: InboxBody = { version: BODY_VERSION, markdown, images };
  // The wire budget, checked on the parsed value: the per-field caps still allow a document several times this size once
  // the sources are counted, and the browser must refuse exactly what the pod refuses.
  if (new TextEncoder().encode(JSON.stringify(body)).length > MAX_BODY_PAYLOAD) {
    throw new Error("Unexpected body: out of bounds");
  }
  return body;
}

// The pictures a renderer may look up, by the exact source markdown-it reports on the image token.
export function bodyImages(body: InboxBody): ReadonlyMap<string, string> {
  return new Map(body.images.map((image) => [image.source, image.asset]));
}

// The owner-scoped read, under the same delegated prefix as the preview: the Task id is a segment and the Inbox item is the
// one query parameter, so a card cannot name another owner's item by putting one in a path here.
export function bodyPath(taskId: string, itemId: string): string | undefined {
  if (!/^[0-9a-f]{32}$/.test(taskId) || !/^[0-9a-f]{32}$/.test(itemId)) return undefined;
  return `${PREVIEW_API_PREFIX}/inbox/${taskId}/body?item=${itemId}`;
}

// Whether an item's row tells this build it has a body at all. Additive and default-false: a pod that predates the field
// answers `undefined`, which is "the prompt is the whole item".
export const hasBody = (value: unknown): true | undefined => (value === true ? true : undefined);
