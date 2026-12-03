// The one definition of what an Inbox mockup preview may contain, and the only code that turns a stored row into one.
//
// A Task child can attach a small, static visual layout to the report or question it posts (`post_inbox`). It is *data*,
// never markup: the child sends labelled frames of a closed set of blocks, and the workspace draws them with its own
// components. There is deliberately no HTML, no CSS, no URL-carrying field (no `href`, `src`, `action` or `style`), no
// script and no file path anywhere in the shape below - an unknown field is refused rather than ignored, so a later
// "just add a link" cannot slip through a validator that only checks what it recognises.
//
// Three places use this module, and they all agree because they all call it:
//   - `src/task-tools.mjs` refuses an item whose preview breaks a rule, before the ledger writes anything;
//   - `src/task-store.mjs` validates again at its own write and drops an unreadable stored value on read, so a corrupted
//     or older row renders as "no preview" rather than as something the browser has to defend against;
//   - `src/relay.mjs` validates the pod's answer before forwarding it, so the browser is never handed a preview the relay
//     has not checked itself.
//
// Two things a preview can carry are deliberately not markup and not bytes in this module: a **Mermaid diagram** is bounded
// source text the workspace renders with its own sanitizer, and a **labelled before/after pair** is two scoped asset ids
// (`src/preview-image.mjs`) that the owner's browser fetches one stage at a time from a route of its own. The payload
// names pictures; it never carries one.
//
// The caps are small on purpose. A mockup is a sketch of a screen or a state, not a document: four frames, twelve blocks a
// frame, short strings, and a wire budget under 12 KiB. Anything larger belongs in the plain prompt text or in a file the
// owner opens themselves.
import { validPreviewAssetId } from './preview-image.mjs';

export const PREVIEW_VERSION = 1;
// Sixteen stages, each with a labelled before/after pair, are the largest comparison this contract carries: a review that
// needs more belongs in several reports. The wire budget grew with the pairs (their labels and alt text are strings like
// any other) and is still checked on the exact bytes that are stored, forwarded and parsed.
export const MAX_PREVIEW_BYTES = 16 * 1024;
export const MAX_PREVIEW_FRAMES = 16;
export const MAX_PREVIEW_FRAME_BLOCKS = 12;
export const MAX_PREVIEW_BLOCKS = 24;
export const MAX_PREVIEW_TITLE = 120;
export const MAX_PREVIEW_CAPTION = 500;
export const MAX_PREVIEW_LABEL = 40;
export const MAX_PREVIEW_TEXT = 400;
export const MAX_PREVIEW_ITEM = 200;
export const MAX_PREVIEW_ITEMS = 6;
// A labelled before/after pair per stage: two references per frame (one asset each), and never more references than a
// report's own asset budget. A stale id in the payload is refused at attach and reads as "no image" afterwards.
export const MAX_PREVIEW_FRAME_IMAGES = 2;
export const MAX_PREVIEW_IMAGES = 32;
export const MAX_PREVIEW_ALT = 200;
export const PREVIEW_IMAGE_ROLES = Object.freeze(['before', 'after']);
// Mermaid is a *block*: its source is ordinary bounded text, and the workspace draws it with the same bounded renderer
// Chat already uses. A diagram is never markup here - the source is the whole input, and the sanitizer is the browser's.
export const MAX_PREVIEW_MERMAID_SOURCE = 1500;
export const MAX_PREVIEW_DIAGRAMS = 2;

// The closed block set. `keys` is the whole allowed field list of a block: `kind` plus the listed fields and nothing else.
export const PREVIEW_BLOCKS = Object.freeze({
  // A screen or section title drawn as a heading.
  heading: { keys: ['kind', 'text'], required: ['kind', 'text'] },
  // A paragraph.
  text: { keys: ['kind', 'text'], required: ['kind', 'text'] },
  // A bordered card, optionally with its own title.
  panel: { keys: ['kind', 'title', 'text'], required: ['kind', 'text'] },
  // A short bullet list.
  list: { keys: ['kind', 'items'], required: ['kind', 'items'] },
  // A static control-shaped label. It is drawn as text: there is no button element and nothing to activate.
  button: { keys: ['kind', 'label'], required: ['kind', 'label'] },
  // A horizontal rule between sections.
  divider: { keys: ['kind'], required: ['kind'] },
  // A Mermaid diagram, carried as its own source text and drawn by the workspace's bounded renderer (never as SVG from the
  // caller). The source stays on screen as the text alternative under the drawing.
  mermaid: { keys: ['kind', 'title', 'source'], required: ['kind', 'source'] },
});

// The same invisible-character policy the ledger applies to every other owner-visible string: well-formed text, with
// C0 controls and Bidi overrides removed. Newlines and tabs survive, because a mockup's paragraph may have them.
const unsafe = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]|\p{Bidi_Control}/gu;

const bad = message => Object.assign(new Error(message), { statusCode: 400 });
const isObject = value => typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value, max, where) => {
  if (typeof value !== 'string') throw bad(`${where} must be text.`);
  const cleaned = value.toWellFormed().replace(unsafe, '');
  if (cleaned.trim().length === 0) throw bad(`${where} must not be empty.`);
  if (cleaned.length > max) throw bad(`${where} must be ${max} characters or fewer (it is ${cleaned.length}).`);
  return cleaned;
};

// Unknown fields are refused, not dropped: the allowlist above is the contract, and a silent drop would let a caller
// believe a link or a style they sent is being honoured. The refusal names the *allowlist* and never the offending key: a
// key is caller-chosen text, and this message travels back through the tool result into the transcript an owner reads, so
// echoing it would be one more way for a payload to reach a routine projection.
function onlyFields(value, allowed, where) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw bad(`${where} has an unknown field; allowed fields are ${allowed.join(', ')}.`);
    }
  }
}

function block(raw, where) {
  if (!isObject(raw)) throw bad(`${where} must be an object.`);
  const kind = raw.kind;
  const spec = typeof kind === 'string' && Object.hasOwn(PREVIEW_BLOCKS, kind) ? PREVIEW_BLOCKS[kind] : undefined;
  if (!spec) {
    throw bad(`${where}.kind must be one of ${Object.keys(PREVIEW_BLOCKS).join(', ')}.`);
  }
  onlyFields(raw, spec.keys, where);
  for (const key of spec.required) {
    if (!Object.hasOwn(raw, key)) throw bad(`${where} needs a “${key}”.`);
  }
  switch (kind) {
    case 'heading':
      return { kind, text: text(raw.text, MAX_PREVIEW_TITLE, `${where}.text`) };
    case 'text':
      return { kind, text: text(raw.text, MAX_PREVIEW_TEXT, `${where}.text`) };
    case 'panel':
      return {
        kind,
        ...(raw.title !== undefined && { title: text(raw.title, MAX_PREVIEW_TITLE, `${where}.title`) }),
        text: text(raw.text, MAX_PREVIEW_TEXT, `${where}.text`),
      };
    case 'list': {
      if (!Array.isArray(raw.items) || raw.items.length === 0) throw bad(`${where}.items must be a non-empty array.`);
      if (raw.items.length > MAX_PREVIEW_ITEMS) throw bad(`${where}.items must have ${MAX_PREVIEW_ITEMS} entries or fewer.`);
      return { kind, items: raw.items.map((item, index) => text(item, MAX_PREVIEW_ITEM, `${where}.items[${index}]`)) };
    }
    case 'button':
      return { kind, label: text(raw.label, MAX_PREVIEW_LABEL, `${where}.label`) };
    case 'mermaid':
      return {
        kind,
        ...(raw.title !== undefined && { title: text(raw.title, MAX_PREVIEW_TITLE, `${where}.title`) }),
        source: text(raw.source, MAX_PREVIEW_MERMAID_SOURCE, `${where}.source`),
      };
    default:
      return { kind: 'divider' };
  }
}

// One side of a stage's labelled pair. The id is a reference the ledger minted from a capture of the Task's own browser;
// there is no field for a path, a URL or bytes, so nothing here can name something this pod did not capture itself. The
// alt text is required: a picture without one is a picture a reader who cannot see it has to guess at.
function imageRef(raw, where) {
  if (!isObject(raw)) throw bad(`${where} must be an object.`);
  onlyFields(raw, ['asset', 'label', 'alt'], where);
  if (!validPreviewAssetId(raw.asset)) throw bad(`${where}.asset must be a preview image id.`);
  if (!Object.hasOwn(raw, 'alt')) throw bad(`${where} needs an “alt”.`);
  return {
    asset: raw.asset,
    ...(raw.label !== undefined && { label: text(raw.label, MAX_PREVIEW_LABEL, `${where}.label`) }),
    alt: text(raw.alt, MAX_PREVIEW_ALT, `${where}.alt`),
  };
}

// A frame's images are a pair: a before and an after of the same stage, or none at all. A one-sided frame would render a
// comparison whose other side a reader cannot tell is missing, so it is refused rather than drawn as half a picture.
function frameImages(raw, index) {
  const where = `Preview frame ${index + 1}.images`;
  if (!isObject(raw)) throw bad(`${where} must be an object.`);
  onlyFields(raw, PREVIEW_IMAGE_ROLES, where);
  const images = {};
  for (const role of PREVIEW_IMAGE_ROLES) {
    if (!Object.hasOwn(raw, role)) throw bad(`${where} needs a “${role}” image; a pair is both sides or none.`);
    images[role] = imageRef(raw[role], `${where}.${role}`);
  }
  return images;
}

function frame(raw, index) {
  const where = `Preview frame ${index + 1}`;
  if (!isObject(raw)) throw bad(`${where} must be an object.`);
  onlyFields(raw, ['label', 'blocks', 'images'], where);
  const label = raw.label === undefined ? `Frame ${index + 1}` : text(raw.label, MAX_PREVIEW_LABEL, `${where}.label`);
  if (!Array.isArray(raw.blocks)) throw bad(`${where}.blocks must be an array.`);
  if (raw.blocks.length > MAX_PREVIEW_FRAME_BLOCKS) {
    throw bad(`${where} has ${raw.blocks.length} blocks; the limit is ${MAX_PREVIEW_FRAME_BLOCKS}.`);
  }
  return {
    label,
    blocks: raw.blocks.map((entry, at) => block(entry, `${where} block ${at + 1}`)),
    ...(raw.images !== undefined && { images: frameImages(raw.images, index) }),
  };
}

// `normaliseInboxPreview` is the admission gate and the read gate at once. It returns the exact value that may be stored
// and forwarded - the same object shape, with every string cleaned and every unknown field already refused - or throws a
// 400-shaped error naming the rule that was broken.
export function normaliseInboxPreview(raw) {
  if (!isObject(raw)) throw bad('preview must be an object with frames.');
  onlyFields(raw, ['title', 'caption', 'frames'], 'preview');
  if (!Array.isArray(raw.frames) || raw.frames.length === 0) throw bad('preview.frames must be a non-empty array.');
  if (raw.frames.length > MAX_PREVIEW_FRAMES) {
    throw bad(`preview.frames must have ${MAX_PREVIEW_FRAMES} frames or fewer (it has ${raw.frames.length}).`);
  }
  const frames = raw.frames.map(frame);
  const blocks = frames.reduce((total, each) => total + each.blocks.length, 0);
  if (blocks === 0) throw bad('preview needs at least one block.');
  if (blocks > MAX_PREVIEW_BLOCKS) throw bad(`preview has ${blocks} blocks; the limit is ${MAX_PREVIEW_BLOCKS}.`);
  const diagrams = frames.reduce((total, each) => total + each.blocks.filter(entry => entry.kind === 'mermaid').length, 0);
  if (diagrams > MAX_PREVIEW_DIAGRAMS) throw bad(`preview has ${diagrams} diagrams; the limit is ${MAX_PREVIEW_DIAGRAMS}.`);
  const images = frames.reduce((total, each) => total + (each.images ? PREVIEW_IMAGE_ROLES.length : 0), 0);
  if (images > MAX_PREVIEW_IMAGES) throw bad(`preview has ${images} images; the limit is ${MAX_PREVIEW_IMAGES}.`);
  const preview = {
    ...(raw.title !== undefined && { title: text(raw.title, MAX_PREVIEW_TITLE, 'preview.title') }),
    // The text alternative the workspace shows under the preview. It is optional: the frames' own text is always rendered
    // as text, so a reader can follow the layout without it, and the workspace adds its own static description either way.
    ...(raw.caption !== undefined && { caption: text(raw.caption, MAX_PREVIEW_CAPTION, 'preview.caption') }),
    frames,
  };
  const bytes = Buffer.byteLength(JSON.stringify(preview), 'utf8');
  if (bytes > MAX_PREVIEW_BYTES) throw bad(`preview is ${bytes} bytes; the limit is ${MAX_PREVIEW_BYTES}.`);
  return preview;
}

// What a list or a Task detail carries instead of the payload: enough for the workspace to offer "Preview" and to say how
// many frames it holds, and nothing a routine Inbox read has to carry in full. `images` counts the pairs, so a card can say
// its picture carries screenshots without naming one: an asset id is a reference the payload owns, not a card's metadata.
export function inboxPreviewSummary(preview) {
  if (!preview) return undefined;
  const images = preview.frames.reduce((total, frame) => total + (frame.images ? 1 : 0), 0);
  return {
    version: PREVIEW_VERSION,
    frames: preview.frames.length,
    ...(images > 0 && { images }),
    ...(preview.title && { title: preview.title }),
  };
}

// Every asset id a payload references, in frame order and including repeats. The attach gate uses it to prove each one
// belongs to the Task that is parking, and the read route uses it to prove the id an owner asked for is one *this item's*
// payload actually names - never merely an id that exists somewhere in the ledger.
export function previewImageRefs(preview) {
  const ids = [];
  for (const frame of preview?.frames ?? []) {
    for (const role of PREVIEW_IMAGE_ROLES) {
      const ref = frame.images?.[role];
      if (ref && validPreviewAssetId(ref.asset)) ids.push(ref.asset);
    }
  }
  return ids;
}

// Every string in a preview is owner-visible text, so the worker's secret redaction is applied to it before the value is
// stored - exactly as it is applied to a prompt. Redaction changes the text, so the redacted value goes through the same
// gate again: a preview whose redacted form no longer fits the block set or the UTF-8 budget is refused rather than stored
// half-checked, and the title a routine read carries as its metadata is the redacted one.
// An asset id is not owner-visible text: it is a 32-character reference the ledger minted, and redacting it would turn a
// valid reference into an unreadable one. Every other string is redacted, including a label and an alt text.
export function redactInboxPreview(preview, redact) {
  const map = (value, key) => {
    if (key === 'asset') return value;
    if (typeof value === 'string') return redact(value);
    if (Array.isArray(value)) return value.map(entry => map(entry));
    if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([name, entry]) => [name, map(entry, name)]));
    return value;
  };
  return normaliseInboxPreview(map(preview));
}

// A stored row is only a preview if it still passes the gate. A value written by an older build, a truncated write or a
// hand-edited database row is not an error to report on every read: it is simply no preview, and the item's plain prompt
// is the whole item again. The stored bytes are bounded before `JSON.parse`, so a corrupted or hostile row cannot make a
// routine read parse an arbitrarily large string: anything longer than the wire budget cannot be a value this gate wrote.
export function storedInboxPreview(value) {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  if (Buffer.byteLength(value, 'utf8') > MAX_PREVIEW_BYTES) return undefined;
  let parsed;
  try { parsed = JSON.parse(value); } catch { return undefined; }
  try { return normaliseInboxPreview(parsed); } catch { return undefined; }
}
