// The browser's half of the Inbox mockup preview contract: what a card carries about a preview, and what a preview may
// contain when it is opened.
//
// The pod refuses a preview that breaks a rule (`src/inbox-preview.mjs`) and the relay checks the pod's answer again, so
// these parsers are the *second* line: a payload that does not survive them is not drawn at all. That matters because this
// is the one place in the workspace where a Task child's chosen layout becomes DOM. The rule the two sides share is that
// a preview is data with a closed set of blocks. Nothing here ever produces markup: `mockup-preview.tsx` renders each block
// with its own elements and each string as a text node, so there is no HTML to sanitise and no URL to follow.
//
// The caps mirror `src/inbox-preview.mjs`. They are repeated rather than imported because `web/` is a separate package with
// its own pin file and no import path into `src/`; a test asserts the two lists agree.

export const PREVIEW_VERSION = 1;
export const MAX_PREVIEW_BYTES = 12 * 1024;
export const MAX_PREVIEW_FRAMES = 4;
export const MAX_PREVIEW_FRAME_BLOCKS = 12;
export const MAX_PREVIEW_BLOCKS = 24;
export const MAX_PREVIEW_TITLE = 120;
export const MAX_PREVIEW_CAPTION = 500;
export const MAX_PREVIEW_LABEL = 40;
export const MAX_PREVIEW_TEXT = 400;
export const MAX_PREVIEW_ITEM = 200;
export const MAX_PREVIEW_ITEMS = 6;

export type PreviewBlock =
  | { kind: "heading"; text: string }
  | { kind: "text"; text: string }
  | { kind: "panel"; title?: string; text: string }
  | { kind: "list"; items: string[] }
  | { kind: "button"; label: string }
  | { kind: "divider" };

export type PreviewFrame = { label: string; blocks: PreviewBlock[] };

export type Preview = { title?: string; caption?: string; frames: PreviewFrame[] };

// What a list or a detail row carries instead of the payload: enough to offer "Preview · 2 frames".
export type PreviewSummary = { version: number; frames: number; title?: string };

const BLOCK_FIELDS: Record<string, string[]> = {
  heading: ["kind", "text"],
  text: ["kind", "text"],
  panel: ["kind", "title", "text"],
  list: ["kind", "items"],
  button: ["kind", "label"],
  divider: ["kind"],
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const clean = (value: string) => value.toWellFormed().replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]|\p{Bidi_Control}/gu, "");

// Every string is a text node in the end, but a control character or a Bidi override in a *label* would still reorder what
// the reader sees around it, so the same cleanup the ledger applies is applied here too.
function text(value: unknown, max: number, where: string): string {
  if (typeof value !== "string") throw new Error(`Unexpected preview: ${where} is not text`);
  const cleaned = clean(value);
  if (cleaned.trim().length === 0 || cleaned.length > max) throw new Error(`Unexpected preview: ${where} is out of bounds`);
  return cleaned;
}

function onlyFields(value: Record<string, unknown>, allowed: readonly string[], where: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new Error(`Unexpected preview: ${where} has an unknown field`);
  }
}

function parseBlock(raw: unknown, where: string): PreviewBlock {
  if (!isObject(raw)) throw new Error(`Unexpected preview: ${where} is not an object`);
  const kind = typeof raw.kind === "string" ? raw.kind : undefined;
  const allowed = kind === undefined ? undefined : BLOCK_FIELDS[kind];
  if (!allowed) throw new Error(`Unexpected preview: ${where} has an unknown kind`);
  onlyFields(raw, allowed, where);
  switch (kind) {
    case "heading":
      return { kind: "heading", text: text(raw.text, MAX_PREVIEW_TITLE, `${where}.text`) };
    case "text":
      return { kind: "text", text: text(raw.text, MAX_PREVIEW_TEXT, `${where}.text`) };
    case "panel":
      return {
        kind: "panel",
        ...(raw.title !== undefined && { title: text(raw.title, MAX_PREVIEW_TITLE, `${where}.title`) }),
        text: text(raw.text, MAX_PREVIEW_TEXT, `${where}.text`),
      };
    case "list": {
      if (!Array.isArray(raw.items) || raw.items.length === 0 || raw.items.length > MAX_PREVIEW_ITEMS) {
        throw new Error(`Unexpected preview: ${where}.items is out of bounds`);
      }
      return {
        kind: "list",
        items: raw.items.map((item, index) => text(item, MAX_PREVIEW_ITEM, `${where}.items[${index}]`)),
      };
    }
    case "button":
      return { kind: "button", label: text(raw.label, MAX_PREVIEW_LABEL, `${where}.label`) };
    default:
      return { kind: "divider" };
  }
}

// A preview payload, or a thrown error the panel words as "this preview could not be shown". Unknown fields, unknown block
// kinds and over-long strings are refused rather than dropped: a silent drop is how a caller comes to believe a link or a
// style they sent would have been honoured.
export function parsePreview(raw: unknown): Preview {  if (!isObject(raw)) throw new Error("Unexpected preview: not an object");
  onlyFields(raw, ["title", "caption", "frames"], "preview");
  if (!Array.isArray(raw.frames) || raw.frames.length === 0 || raw.frames.length > MAX_PREVIEW_FRAMES) {
    throw new Error("Unexpected preview: frames is out of bounds");
  }
  const frames = raw.frames.map((frame, index): PreviewFrame => {
    const where = `frame ${index + 1}`;
    if (!isObject(frame)) throw new Error(`Unexpected preview: ${where} is not an object`);
    onlyFields(frame, ["label", "blocks"], where);
    const label = frame.label === undefined ? `Frame ${index + 1}` : text(frame.label, MAX_PREVIEW_LABEL, `${where}.label`);
    if (!Array.isArray(frame.blocks) || frame.blocks.length > MAX_PREVIEW_FRAME_BLOCKS) {
      throw new Error(`Unexpected preview: ${where}.blocks is out of bounds`);
    }
    return { label, blocks: frame.blocks.map((block, at) => parseBlock(block, `${where} block ${at + 1}`)) };
  });
  const blocks = frames.reduce((total, frame) => total + frame.blocks.length, 0);
  if (blocks === 0 || blocks > MAX_PREVIEW_BLOCKS) throw new Error("Unexpected preview: blocks is out of bounds");
  const preview: Preview = {
    ...(raw.title !== undefined && { title: text(raw.title, MAX_PREVIEW_TITLE, "preview.title") }),
    ...(raw.caption !== undefined && { caption: text(raw.caption, MAX_PREVIEW_CAPTION, "preview.caption") }),
    frames,
  };
  // The wire budget the pod checks, checked again here on the parsed value: the per-string caps alone still allow a payload
  // several times this size, and the browser must refuse exactly what the pod refuses. The count is UTF-8 bytes of the same
  // JSON the pod measures, so a frame of two-byte characters cannot slip through the browser's half of the contract.
  if (new TextEncoder().encode(JSON.stringify(preview)).length > MAX_PREVIEW_BYTES) {
    throw new Error("Unexpected preview: out of bounds");
  }
  return preview;
}

// The reference a card carries. An unknown version is "no preview" rather than a guess: a later format this build does not
// know how to draw must not be drawn by this one.
export function parsePreviewSummary(raw: unknown): PreviewSummary | undefined {
  if (!isObject(raw) || raw.version !== PREVIEW_VERSION) return undefined;
  const { frames, title } = raw;
  if (typeof frames !== "number" || !Number.isSafeInteger(frames) || frames < 1 || frames > MAX_PREVIEW_FRAMES) return undefined;
  if (title !== undefined && (typeof title !== "string" || clean(title).trim().length === 0 || title.length > MAX_PREVIEW_TITLE)) {
    return undefined;
  }
  return { version: PREVIEW_VERSION, frames, ...(title !== undefined && { title: clean(title) }) };
}

// The owner-scoped read. Both halves are ids the server sent, and the route resolves the pair against the owner's own
// Tasks, so a card cannot name another owner's item by putting one in a path here.
export function previewPath(taskId: string, itemId: string): string | undefined {
  if (!/^[0-9a-f]{32}$/.test(taskId) || !/^[0-9a-f]{32}$/.test(itemId)) return undefined;
  return `/api/tasks/${taskId}/inbox/${itemId}/preview`;
}

export function frameCountLabel(frames: number): string {
  return frames === 1 ? "1 frame" : `${frames} frames`;
}
