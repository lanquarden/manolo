// The optional rich Markdown an Inbox item may carry, and the only code that decides what it may contain.
//
// `post_inbox` already takes a plain `prompt` - the whole item, and still the whole item - plus an optional structured
// mockup `preview` (`src/inbox-preview.mjs`). This is the third, independent shape: owner-facing prose written in Markdown,
// which the workspace renders with its own bounded renderer. It is *text and references*, never markup this pod executes,
// never bytes, and never a URL the browser follows on its own:
//
//   - the Markdown itself is bounded plain text (16 KiB of UTF-8) with the ledger's usual invisible-character policy;
//   - the only thing a body may *pull in* is a raster picture that already lives in the **producing Task's own workspace**.
//     A picture is named the way Markdown has always named one - `![Chart](./charts/latency.png)` - and the ledger reads
//     that file once, at the moment the item is parked, through `src/inbox-image-file.mjs`. There is no attach tool and no
//     asset id for a child to guess, so an image cannot name somebody else's file or another Task's capture;
//   - what is stored is therefore a *snapshot*: the Markdown text plus the ledger's own 32-hex asset id for each image it
//     named (in the order the Markdown names them). A later edit or deletion of the file cannot change what the owner reads.
//
// The image sources are taken from a real Markdown parse (`markdown-it`, the same renderer the workspace draws with, with
// raw HTML and linkify disabled), never from a regular expression: a `![…](…)` inside a fenced block, an indented block or
// inline code is an *example for a reader*, not a read of this pod's volume, and only a parser can tell the difference. The
// three places that use this module are the tool that accepts a body (`src/task-tools.mjs`), the ledger that stores it
// (`src/task-store.mjs`) and the delegated read that answers it (`src/owner-workspace.mjs`); they agree because they all
// call the functions below.
import MarkdownIt from 'markdown-it';
import { validPreviewAssetId } from './preview-image.mjs';

export const INBOX_BODY_VERSION = 1;
// The Markdown text, before any picture is named. A body is owner-facing prose beside a prompt, not a document: the prompt
// is still the item, and this is the rendering of what the owner should read.
export const MAX_INBOX_BODY_BYTES = 16 * 1024;
// One image source, in UTF-16 units: a workspace-relative path, never a URL. The path is resolved inside the Task's own
// workspace, so its length is bounded here and its shape is checked below.
export const MAX_INBOX_BODY_SOURCE = 512;
// How many distinct pictures one item may pull in. Each is a bounded raster (the preview asset gate's byte, side and pixel
// caps) read once at park, so the count is what keeps one report from filling a Task's picture budget in one call.
export const MAX_INBOX_BODY_IMAGES = 8;
// The whole serialized body - version, Markdown and the asset ids it named - as it is stored and answered. It is an
// envelope bound on the exact bytes, so a future field cannot quietly outgrow the relay's forwarded document.
export const MAX_INBOX_BODY_PAYLOAD = 64 * 1024;

// The same invisible-character policy every other owner-visible string gets: well-formed text, with C0 controls and Bidi
// overrides removed. Newlines and tabs survive, because Markdown has them. The second copy is for *testing* a stored value,
// where a match is a refusal rather than a removal (a global regex carries `lastIndex` state between calls).
const unsafe = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]|\p{Bidi_Control}/gu;
const unsafeIn = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]|\p{Bidi_Control}/u;
// A source that names a scheme (`https:`, `data:`, a Windows drive letter) is a URL or an absolute path, not a file in this
// Task's workspace: it is refused whichever side of the parser it arrived from.
const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;
// No percent-escape survives the single decode below, so a double-encoded escape is refused rather than decoded twice.
const ESCAPE = /%/;

const bad = message => Object.assign(new Error(message), { statusCode: 400 });
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// `markdown-it` exactly as the workspace configures it: raw HTML is text (so `<img src=…>` is never an image element and
// never a read), linkify is off (a bare URL is prose), and nothing here renders anything.
const parser = new MarkdownIt({ html: false, linkify: false, breaks: false });

const tokensOf = tokens => {
  const all = [];
  for (const token of tokens) {
    all.push(token);
    if (Array.isArray(token.children)) all.push(...tokensOf(token.children));
  }
  return all;
};

// One URL decode, and only one. Markdown-it hands over a normalized link (`charts/a b.png` becomes `charts/a%20b.png`), so
// the path this pod opens is the decoded form of the exact `src` the stored Markdown produces - and any escape left over
// after that decode means the source was encoded twice, which is refused rather than guessed at.
function decodeOnce(source) {
  if (!source.includes('%')) return source;
  try {
    return decodeURIComponent(source);
  } catch {
    throw bad('An image in body names a path that cannot be decoded.');
  }
}

// The one place a body image source is judged. It returns the workspace-relative path to open (leading `./` allowed and
// harmless), or throws a refusal that names the *rule* and never the caller's own text. A source is a plain relative path:
// no scheme, no absolute path, no `..`, no empty segment, no backslash, no query, no fragment, no control character.
export function bodyImagePath(source) {
  if (typeof source !== 'string' || source.length === 0) throw bad('Every image in body must name a file.');
  if (source.length > MAX_INBOX_BODY_SOURCE) throw bad(`An image source in body must be ${MAX_INBOX_BODY_SOURCE} characters or fewer.`);
  const path = decodeOnce(source);
  if (path.length === 0 || path.length > MAX_INBOX_BODY_SOURCE) throw bad('An image in body names an empty or over-long path.');
  if (unsafeIn.test(path) || path.trim() !== path) throw bad('An image in body names a path with invisible or surrounding whitespace characters.');
  if (ESCAPE.test(path)) throw bad('An image in body names a path that is encoded more than once.');
  if (path.includes('\\') || path.includes('?') || path.includes('#')) {
    throw bad('An image in body must be a plain relative path: no backslash, query or fragment.');
  }
  if (path.startsWith('/') || SCHEME.test(path)) {
    throw bad('An image in body must be a relative path inside this Task workspace, not a URL or an absolute path.');
  }
  const segments = path.split('/');
  for (const [index, segment] of segments.entries()) {
    if (segment.length === 0) throw bad('An image in body must be a relative path without empty segments.');
    if (segment === '.' && index === 0) continue;
    if (segment === '.' || segment === '..') throw bad('An image in body must stay inside this Task workspace.');
  }
  return path;
}

// Every image the Markdown *actually* contains: how many occurrences there are, and the distinct sources in first-seen order.
// The two are deliberately separate. The **occurrence** count is what the renderer pays for - eight references to one file still
// allocate eight canvases in the browser - so the cap is applied to occurrences, while the stored list is de-duplicated and each
// distinct source is read and stored once. Code is not a read: a fenced block, an indented block and inline code produce no
// image tokens at all, so an example in a report is never opened.
function markdownImages(markdown) {
  const unique = [];
  let total = 0;
  for (const token of tokensOf(parser.parse(markdown, {}))) {
    if (token.type !== 'image') continue;
    const source = token.attrGet('src');
    // The shape is checked here as well as at the file read: the *stored* items list every source, so a stored body that
    // names something this pod would never open is refused before it is written.
    bodyImagePath(source);
    total += 1;
    if (!unique.includes(source)) unique.push(source);
  }
  return { total, unique };
}

// The occurrence cap, in one sentence: the number of pictures the Markdown *asks for*, not the number of distinct files it
// happens to name.
function assertImageCount(total) {
  if (total > MAX_INBOX_BODY_IMAGES) {
    throw bad(`body names ${total} images; the limit is ${MAX_INBOX_BODY_IMAGES}.`);
  }
}

// The admission gate for a `post_inbox` body. It returns exactly the value that may be stored: cleaned Markdown, a version
// and the image sources that Markdown names. The asset ids are minted later, by the ledger, when it reads the files - a
// validated source is not yet a picture, and a rejection here therefore stores nothing at all.
export function normaliseInboxBody(markdown) {
  if (typeof markdown !== 'string') throw bad('body must be Markdown text.');
  const cleaned = markdown.toWellFormed().replace(unsafe, '');
  if (cleaned.trim().length === 0) throw bad('body must not be empty.');
  const bytes = Buffer.byteLength(cleaned, 'utf8');
  if (bytes > MAX_INBOX_BODY_BYTES) throw bad(`body is ${bytes} bytes of UTF-8; the limit is ${MAX_INBOX_BODY_BYTES}.`);
  const { total, unique: sources } = markdownImages(cleaned);
  assertImageCount(total);
  const body = { version: INBOX_BODY_VERSION, markdown: cleaned, images: sources.map(source => ({ source })) };
  if (Buffer.byteLength(JSON.stringify(body), 'utf8') > MAX_INBOX_BODY_PAYLOAD) {
    throw bad(`body is larger than the ${MAX_INBOX_BODY_PAYLOAD}-byte body payload limit once its image sources are counted.`);
  }
  return body;
}

// Every string in the Markdown is owner-visible text, so the worker's secret redaction applies to it before the ledger
// stores it - exactly as it applies to a prompt. Redaction changes the text, so the image sources are taken from the
// *redacted* Markdown: the source list a reader resolves is always the one the stored text itself names.
export function redactInboxBody(markdown, redact) {
  return normaliseInboxBody(typeof markdown === 'string' ? redact(markdown) : markdown);
}

// A stored body, as an object, is only a body if it still passes the gate - and only if the sources it lists are exactly
// the ones its own Markdown names. A row written by an older build, a truncated write or a hand-edited database row is not
// an error to report on every read: it is simply no body, and the item's prompt is the whole item again.
export function boundedInboxBody(value) {
  if (!isObject(value) || value.version !== INBOX_BODY_VERSION) return undefined;
  const { markdown, images } = value;
  if (typeof markdown !== 'string' || markdown.trim().length === 0) return undefined;
  if (markdown.toWellFormed() !== markdown || unsafeIn.test(markdown)) return undefined;
  if (Buffer.byteLength(markdown, 'utf8') > MAX_INBOX_BODY_BYTES) return undefined;
  if (!Array.isArray(images) || images.length > MAX_INBOX_BODY_IMAGES) return undefined;
  const listed = [];
  for (const each of images) {
    if (!isObject(each) || !validPreviewAssetId(each.asset) || typeof each.source !== 'string') return undefined;
    if (each.source.length > MAX_INBOX_BODY_SOURCE) return undefined;
    try { bodyImagePath(each.source); } catch { return undefined; }
    listed.push({ source: each.source, asset: each.asset });
  }
  let named;
  try {
    const images = markdownImages(markdown);
    assertImageCount(images.total);
    named = images.unique;
  } catch { return undefined; }
  if (named.length !== listed.length || named.some((source, index) => source !== listed[index].source)) return undefined;
  const body = { version: INBOX_BODY_VERSION, markdown, images: listed };
  if (Buffer.byteLength(JSON.stringify(body), 'utf8') > MAX_INBOX_BODY_PAYLOAD) return undefined;
  return body;
}

// The same gate for the value as it is stored: a JSON string, bounded before it is parsed so a corrupted or hostile row
// cannot make a routine read parse an arbitrarily large document.
export function storedInboxBody(value) {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  if (Buffer.byteLength(value, 'utf8') > MAX_INBOX_BODY_PAYLOAD) return undefined;
  let parsed;
  try { parsed = JSON.parse(value); } catch { return undefined; }
  return boundedInboxBody(parsed);
}

// The asset ids a stored body names, in Markdown order. The attach-time insert and the read route's gate use this to prove
// an id is one *this body* actually names, so a picture is answerable only through the item that stored it.
export function inboxBodyImageRefs(body) {
  return (body?.images ?? []).map(image => image.asset).filter(validPreviewAssetId);
}

// What a routine read carries instead of the body: one boolean, and only when a body is actually readable. It is a fact
// about the item, not its text - so a list, a Task detail and a transcript can say "this item has more to read" without
// carrying a character of it, and an item written before this feature simply has nothing to say.
export function inboxBodySummary(stored) {
  return storedInboxBody(stored) === undefined ? undefined : { hasBody: true };
}
