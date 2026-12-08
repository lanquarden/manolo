// Where a review comment points, and what happens to it when the report is drawn again.
//
// A comment is never anchored to a screen position: an anchor is a block's place in the report's own block tree, a range
// of characters inside that block, and a hash of the block's text. Wrap, font size, zoom, a resize and a reflow all move
// glyphs; none of them moves a block's place in its tree or changes its text, so none of them can move a comment.
//
// A block reference is `{ v: 2, path, kind, occurrence, textHash }`:
//
//   - `path` is the block's position in the body's block tree - child indices from the body root, through the containers
//     that hold it. `[3]` is the fourth top-level node; `[3, 1]` is the second item of the list that is the fourth. It is
//     derived from the token stream that drew the body (`features/chat/markdown.ts`), never from the DOM's geometry.
//   - `kind` is what the block is: a paragraph, a heading, a list item, a table cell, a code block, a picture, a diagram.
//   - `occurrence` tells two identical siblings apart: the ordinal of this block among its parent's blocks of the same kind.
//   - `textHash` is a hash of the block's *normalised* text (NFC, whitespace collapsed, ends trimmed), so a re-render that
//     only re-wrapped the same words is the same block.
//
// Offsets are UTF-16 indices into the block's own text as the browser reports it (`textContent`), the same unit a text
// selection is measured in. A quote carries the covered characters, trimmed, so the composed answer can print exactly what
// the owner pointed at.
//
// Resolution is a decision about the *current* draw of the report, made every time it is drawn:
//
//   exact      the same place holds the same text - the comment sits at its own range again.
//   moved      the place is gone but exactly one block has that kind and that text - the comment follows the passage.
//   duplicate  several blocks have that kind and text - `occurrence` picks one, and the card says the passage moved.
//   edited     the block is still at its place (or is the only one of its kind containing the quote) with different text -
//              the quote is re-measured inside it and the card says the passage was edited.
//   detached   none of the above. The comment keeps the words the owner wrote and is still sent, as a note that says the
//              passage is no longer in the report. It is never dropped and never silently re-pointed at other words.
//
// Everything here is pure: a block list goes in, a decision comes out. `features/review/blocks.ts` is the browser's half that
// turns a drawn body into that list, and `anchors.test.mjs` proves the table above without a browser.

import type { InboxMarkdownBlock, InboxMarkdownBlockKind } from "@/features/chat/markdown";

export const ANCHOR_VERSION = 2 as const;

export type BlockKind = InboxMarkdownBlockKind;

// A block of a report, named the way an anchor names it.
export type BlockRef = {
  v: typeof ANCHOR_VERSION;
  path: number[];
  kind: BlockKind;
  occurrence: number;
  textHash: string;
};

// A block as the surface holds it while the report is on screen: the reference above plus the text the hash was taken of,
// and the inert id the renderer minted on its element. `drawn` is the number the pre-v2 render gave the same block, kept
// only so an old `body:<n>` comment can be upgraded to the block it named.
export type IndexedBlock = {
  id: string;
  path: number[];
  kind: BlockKind;
  occurrence: number;
  text: string;
  textHash: string;
  drawn?: number;
};

// What a comment points at. A `block` is one block; a `range` is several sibling blocks of one container, from an offset in
// the first to an offset in the last; a `target` is a whole picture or diagram, quoted by its label; `general` is the
// owner's note about the review rather than about a passage.
//
// A `range` also carries `spanHash`: the hash of the **whole** passage the owner selected, taken before the quote was bounded
// to an excerpt. The quote alone cannot verify a long range - an excerpt is a prefix, and an edit past it read as exact -
// so the range is checked against the whole span it was made on, and a range whose whole span cannot be checked detaches.
export type CommentAnchor =
  | { type: "block"; block: BlockRef; start: number; end: number; quote: string; excerpt?: true }
  | { type: "range"; from: BlockRef; to: BlockRef; start: number; end: number; quote: string; excerpt?: true; spanHash?: string }
  | { type: "target"; block: BlockRef; label: string }
  | { type: "general" };

// The most of one passage a note carries into the answer. A body block can be several times the whole budget, and a quote
// the owner cannot edit would otherwise make the review unsendable on its own; the quote is bounded when the comment is
// created and the composed line says it is an excerpt. What is bounded is the *quote*, never the owner's own sentence: that
// is carried whole, and the form refuses an over-long answer rather than cutting it.
export const MAX_QUOTE = 500;

// The shortest a place name is allowed to be before it is worth quoting the block's own words instead.
const SHORT = 40;

const isWhitespace = (value: string) => /\s/.test(value);

// The text a hash and a quote are taken of: NFC, every run of whitespace collapsed to one space, both ends trimmed. It is
// what makes a re-wrapped paragraph the same paragraph, and it is deliberately not what offsets are measured in - offsets
// are raw positions in the block's own text, so a quote can be re-found and printed exactly.
export function normaliseText(value: string): string {
  return value.normalize("NFC").replace(/\s+/g, " ").trim();
}

// FNV-1a, 32 bits, as eight hex digits. It is not a security hash and does not need to be: it tells "the same words" from
// "different words" inside one report the owner is reading.
export function textHash(value: string): string {
  const text = normaliseText(value);
  let hash = 0x811c9dc5;
  for (let at = 0; at < text.length; at += 1) {
    hash ^= text.charCodeAt(at);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

export function samePath(left: readonly number[], right: readonly number[]): boolean {
  return left.length === right.length && left.every((value, at) => value === right[at]);
}

// Two paths in reading order: the negative/zero/positive answer `Array.prototype.sort` wants, comparing child indices from the
// body root down. A block's path is its position in the report's own tree, so this is the document order of two blocks.
export function pathOrder(left: readonly number[], right: readonly number[]): number {
  for (let at = 0; at < Math.min(left.length, right.length); at += 1) {
    if (left[at] !== right[at]) return left[at] - right[at];
  }
  return left.length - right.length;
}

export const pathKey = (path: readonly number[]): string => path.join(".");

export function refOf(block: IndexedBlock): BlockRef {
  return { v: ANCHOR_VERSION, path: [...block.path], kind: block.kind, occurrence: block.occurrence, textHash: block.textHash };
}

// The block a comment is about, when its anchor names exactly one.
export function anchorBlock(anchor: CommentAnchor): BlockRef | undefined {
  if (anchor.type === "block" || anchor.type === "target") return anchor.block;
  if (anchor.type === "range") return anchor.from;
  return undefined;
}

export function anchorQuote(anchor: CommentAnchor): string {
  if (anchor.type === "target") return anchor.label;
  if (anchor.type === "general") return "";
  return anchor.quote;
}

// The words an anchor's quote can be looked for now. An excerpt carries only its own prefix - the rest of the passage was
// replaced by the ellipsis when the comment was made - so an excerpt is checked as the prefix it is, and never as the entire
// passage it once named.
export function quotePrefix(quote: string): string {
  return quote.endsWith("\u2026") ? quote.slice(0, -1).trimEnd() : quote;
}

// The bounded form of one quote: at most `MAX_QUOTE` UTF-16 units, marked as an excerpt when anything was left out. The
// ellipsis is part of the quote the answer carries, so what the Task reads is exactly what the owner saw.
export function boundQuote<T extends { quote: string }>(quote: T): T & { excerpt?: true } {
  const text = quote.quote;
  if (text.length <= MAX_QUOTE) return quote;
  return { ...quote, quote: `${text.slice(0, MAX_QUOTE - 1).trimEnd()}\u2026`, excerpt: true };
}

// Where a quote sits in a block's text now, as raw offsets: the exact characters first, then the same words with whitespace
// collapsed (so a re-wrap is still the same passage), and never a guess - an absent quote has no offsets.
export function quoteOffsets(text: string, quote: string): { start: number; end: number } | undefined {
  const wanted = quote.trim();
  if (!wanted) return undefined;
  const exact = text.indexOf(wanted);
  if (exact !== -1) return { start: exact, end: exact + wanted.length };
  const collapsed = collapseWithMap(text);
  const wantedCollapsed = collapse(wanted);
  const at = collapsed.text.indexOf(wantedCollapsed);
  if (at === -1) return undefined;
  const start = collapsed.map[at];
  const end = collapsed.map[at + wantedCollapsed.length - 1] + 1;
  return { start, end };
}

// The text with every run of whitespace collapsed to one space and both ends trimmed, plus the raw index each remaining
// character came from. That map is what makes a collapsed match report a raw offset instead of a collapsed one.
export function collapseWithMap(raw: string): { text: string; map: number[] } {
  const characters: string[] = [];
  const map: number[] = [];
  let space = true;
  for (let at = 0; at < raw.length; at += 1) {
    const character = raw[at];
    if (isWhitespace(character)) {
      if (!space) {
        characters.push(" ");
        map.push(at);
        space = true;
      }
      continue;
    }
    characters.push(character);
    map.push(at);
    space = false;
  }
  let start = 0;
  let end = characters.length;
  while (start < end && characters[start] === " ") start += 1;
  while (end > start && characters[end - 1] === " ") end -= 1;
  return { text: characters.slice(start, end).join(""), map: map.slice(start, end) };
}

const collapse = (value: string) => collapseWithMap(value).text;

export type ResolveState = "exact" | "moved" | "duplicate" | "edited" | "detached";

// How a card words a state. `exact` says nothing: a comment where the owner left it needs no announcement.
export const STATE_NOTE: Record<ResolveState, string> = {
  exact: "",
  moved: "Passage moved",
  duplicate: "Passage moved",
  edited: "Passage edited",
  detached: "Anchor lost",
};

const RANK: Record<ResolveState, number> = { exact: 0, moved: 1, duplicate: 2, edited: 3, detached: 4 };

export type ResolvedAnchor = {
  state: ResolveState;
  // The blocks the anchor names now, in the order it names them. Empty for a general note and for a lost anchor.
  blocks: readonly IndexedBlock[];
  // The range inside the first (and, for a range anchor, the last) block: raw offsets in that block's own text.
  start: number;
  end: number;
  quote: string;
  excerpt?: true;
  // The place in words, from the block tree: "¶ 2", "item 3 of the “What changed” list". Never a line number in a window.
  label: string;
  note: string;
  // Whether the answer can say *where* the comment is. A lost anchor is still sent, with the words the owner wrote.
  attached: boolean;
};

const LOST: ResolvedAnchor = {
  state: "detached", blocks: [], start: 0, end: 0, quote: "", label: "", note: STATE_NOTE.detached, attached: false,
};

// A lost anchor, as the card and the answer read it: the words the owner pointed at, the place it used to be (so the card is
// not anonymous), and whether what they see of it is an excerpt. Nothing is named as attached.
const lost = (quote: string, label: string, excerpt?: true): ResolvedAnchor => ({
  ...LOST,
  quote,
  label,
  ...(excerpt && { excerpt: true as const }),
});

const short = (text: string): string => {
  const value = normaliseText(text);
  return value.length > SHORT ? `${value.slice(0, SHORT - 1)}\u2026` : value;
};

// The ordinal of a block among its parent's blocks of the same kind, 1-based: the number a person can count in the reading.
function ordinalOf(block: IndexedBlock, blocks: readonly IndexedBlock[]): number {
  const parent = block.path.slice(0, -1);
  const siblings = blocks.filter(
    (other) => other.kind === block.kind && samePath(other.path.slice(0, -1), parent)
  );
  return Math.max(1, siblings.findIndex((other) => other.id === block.id) + 1);
}

// The heading a block sits under, when the report has one above it: it is what makes "item 3 of the list" a place a person
// can find. Only the report's own text is used.
function headingAbove(block: IndexedBlock, blocks: readonly IndexedBlock[]): string | undefined {
  const at = blocks.findIndex((other) => other.id === block.id);
  for (let index = at - 1; index >= 0; index -= 1) {
    if (blocks[index].kind === "heading") return short(blocks[index].text);
  }
  return undefined;
}

// The place in words for one block. Pictures and diagrams are named by the label the owner saw, which is what the quote of a
// whole-picture comment already is.
export function blockLabel(block: IndexedBlock, blocks: readonly IndexedBlock[], quote = ""): string {
  const ordinal = ordinalOf(block, blocks);
  switch (block.kind) {
    case "paragraph":
      return `\u00b6 ${ordinal}`;
    case "heading":
      return `the \u201c${short(block.text)}\u201d heading`;
    case "quote":
      return `quotation ${ordinal}`;
    case "cell":
      return `table cell ${ordinal}`;
    case "code":
      return `code block ${ordinal}`;
    case "item": {
      const heading = headingAbove(block, blocks);
      return `item ${ordinal} of the ${heading ? `\u201c${heading}\u201d ` : ""}list`;
    }
    case "picture":
      return quote ? `the picture \u201c${short(quote)}\u201d` : "the picture";
    case "diagram":
      return quote ? `the diagram \u201c${short(quote)}\u201d` : "the diagram";
    default:
      return "a block of the report";
  }
}

// The place in words for several sibling blocks: the shape "Lines 1-3 of the 'What changed' list", so a range reads as one
// place and not as two.
export function rangeLabel(from: IndexedBlock, to: IndexedBlock, blocks: readonly IndexedBlock[]): string {
  const first = ordinalOf(from, blocks);
  const last = ordinalOf(to, blocks);
  if (from.kind === to.kind && last > first) {
    if (from.kind === "item") {
      const heading = headingAbove(from, blocks);
      return `items ${first}\u2013${last} of the ${heading ? `\u201c${heading}\u201d ` : ""}list`;
    }
    if (from.kind === "paragraph") return `\u00b6\u00b6 ${first}\u2013${last}`;
    if (from.kind === "code") return `code blocks ${first}\u2013${last}`;
    if (from.kind === "cell") return `table cells ${first}\u2013${last}`;
  }
  return `${blockLabel(from, blocks)} to ${blockLabel(to, blocks)}`;
}

type Located = { block: IndexedBlock; state: "exact" | "moved" | "duplicate" };

// The block a reference names in this draw, and how it got there: its own place if the text still matches, the one block
// with that kind and text if exactly one does, or the occurrence among several.
function locate(ref: BlockRef, blocks: readonly IndexedBlock[]): Located | undefined {
  const at = blocks.find((block) => block.kind === ref.kind && samePath(block.path, ref.path));
  if (at && at.textHash === ref.textHash) return { block: at, state: "exact" };
  const same = blocks.filter((block) => block.kind === ref.kind && block.textHash === ref.textHash);
  if (same.length === 1) return { block: same[0], state: "moved" };
  if (same.length > 1) {
    const picked = same[Math.min(Math.max(ref.occurrence, 0), same.length - 1)];
    return { block: picked, state: "duplicate" };
  }
  return undefined;
}

// The block that still holds these words, preferring the reference's own place and then its own kind. This is the "edited"
// fallback: the report changed around the passage, but the passage is still in it **once**. Several blocks holding the same
// words are not a match: picking one of them would be a guess about what the owner pointed at, and a silently wrong anchor
// is worse than a card that says the passage is gone.
function holds(ref: BlockRef, quote: string, blocks: readonly IndexedBlock[]): IndexedBlock | undefined {
  const wanted = normaliseText(quote);
  if (!wanted) return undefined;
  const sameKind = blocks.filter((block) => block.kind === ref.kind);
  const at = sameKind.find((block) => samePath(block.path, ref.path));
  // The reference's own place first: if the words are still there, the passage is *that* block, however many others hold them.
  if (at && normaliseText(at.text).includes(wanted)) return at;
  const matches = sameKind.filter((block) => normaliseText(block.text).includes(wanted));
  return matches.length === 1 ? matches[0] : undefined;
}

// One side of an anchor, resolved: the block, how sure the match is, and the offsets the quote now covers inside it.
//
// `wholeQuote` says the quote is the words of *this* block. A single-block anchor's quote is, so a block that no longer holds
// it is not the place. A range's quote is the words of the whole passage, so neither end holds all of it: a range's two ends
// are checked by the passage between them (`rangeSpan`), which covers both ends and the interior.
function resolveSide(
  ref: BlockRef,
  quote: string,
  start: number,
  end: number,
  blocks: readonly IndexedBlock[],
  wholeQuote = true
): { block: IndexedBlock; state: ResolveState; start: number; end: number } | undefined {
  const found = locate(ref, blocks);
  const wanted = quotePrefix(quote);
  // A place is only a place while its words are there. The reference can name the right block and still not quote it - an old
  // `body:<n>` number that now names unrelated text, a quote repaired into another build - and reporting that "exact" would
  // point the owner's sentence at a passage they never read. An empty quote names the block itself, which is a place.
  const present = !wholeQuote || wanted.trim().length === 0 || quoteOffsets(found?.block.text ?? "", wanted) !== undefined;
  if (found && present) {
    const offsets = measureIn(found.block, quote, start, end);
    return { block: found.block, state: found.state, ...offsets };
  }
  const edited = holds(ref, wanted, blocks);
  if (edited) return { block: edited, state: "edited", ...(quoteOffsets(edited.text, wanted) ?? measureIn(edited, quote, start, end)) };
  return undefined;
}

// The offsets a quote covers inside a block: the stored ones when they still name those characters, the quote's own position
// when they do not, and the stored ones bounded to the block when the quote is not in it at all (a picture's label). An
// excerpt is measured as its own prefix for the same reason it is verified as one.
function measureIn(block: IndexedBlock, quote: string, start: number, end: number): { start: number; end: number } {
  const bounded = { start: Math.max(0, Math.min(start, block.text.length)), end: Math.max(0, Math.min(end, block.text.length)) };
  if (bounded.end > bounded.start && block.text.slice(bounded.start, bounded.end) === quote) return bounded;
  return quoteOffsets(block.text, quote) ?? quoteOffsets(block.text, quotePrefix(quote)) ?? bounded;
}

const worst = (states: readonly ResolveState[]): ResolveState =>
  states.reduce<ResolveState>((left, right) => (RANK[right] > RANK[left] ? right : left), "exact");

// Whether `path` sits inside `ancestor` in the block tree: a picture inside a paragraph, an item inside a list.
function isWithin(ancestor: readonly number[], path: readonly number[]): boolean {
  return ancestor.length < path.length && ancestor.every((value, at) => value === path[at]);
}

// The blocks a range passes *through*, in reading order: everything strictly between its two ends in the body's own tree.
//
// "Between" is not "the sibling blocks of one container". A list or a blockquote between two paragraphs is a container, not a
// block, and its items are one level down: a selection dragged from the paragraph above a list to the paragraph below it
// covers those items, and the browser's own selection says so ("Before. one two After."). The quote used to skip them and
// claim the owner had selected "Before. After.".
//
// Two blocks may hold the same words - a blockquote and the paragraph inside it, a loose list's item and its paragraph - so a
// block whose ancestor is already part of the span is dropped: the ancestor's own text is its textContent, which already
// contains it.
export function blocksBetween(
  blocks: readonly IndexedBlock[],
  from: IndexedBlock,
  to: IndexedBlock,
): IndexedBlock[] {
  const ends = [from.path, to.path];
  const inside = blocks
    .filter(
      (block) =>
        block.id !== from.id &&
        block.id !== to.id &&
        pathOrder(from.path, block.path) < 0 &&
        pathOrder(block.path, to.path) < 0 &&
        !ends.some((end) => isWithin(end, block.path)),
    )
    .sort((left, right) => pathOrder(left.path, right.path));
  const kept: IndexedBlock[] = [];
  for (const block of inside) {
    if (kept.some((included) => isWithin(included.path, block.path))) continue;
    kept.push(block);
  }
  return kept;
}

// The words a range covers now: the tail of its first block, every block the range passes through in reading order, and the
// head of its last. The interior is part of the passage the owner selected, so it is what the quote is checked against - a
// range verified only at its two ends would call an edit in the middle "exact".
export function rangeSpan(
  first: { block: IndexedBlock; start: number },
  last: { block: IndexedBlock; end: number },
  blocks: readonly IndexedBlock[],
): string | undefined {
  const parent = first.block.path.slice(0, -1);
  if (!samePath(parent, last.block.path.slice(0, -1))) return undefined;
  return [
    first.block.text.slice(first.start).trimEnd(),
    ...blocksBetween(blocks, first.block, last.block).map((block) => block.text.trim()),
    last.block.text.slice(0, last.end).trimStart(),
  ]
    .filter((part) => part.length > 0)
    .join(" ");
}

// Whether the passage a range names is still the passage it was made on. A *short* quote carries the whole passage, so normal
// equality is the check. An excerpt carries only its own prefix (the rest was replaced by the ellipsis when the comment was
// made), and a prefix cannot see an edit past itself - so a range made by this build is checked against the hash of the whole
// span it was selected on. A range that carries only a prefix and no whole-span hash cannot be verified, and it is not called
// exact on the strength of the part it happens to keep: it detaches.
const spanUnchanged = (span: string, anchor: { quote: string; excerpt?: true; spanHash?: string }): boolean => {
  if (!anchor.excerpt) return normaliseText(span) === normaliseText(anchor.quote);
  return anchor.spanHash !== undefined && textHash(span) === anchor.spanHash;
};

// A range has a direction: its first end is before its second in the report's own reading order, and the two are not the same
// block. A stored range that runs backwards (a selection dragged from bottom to top and kept that way) or that names one
// place twice measures to a passage nobody selected - the "span" is the wrong way round - so it detaches rather than being
// re-pointed or reported exact.
const rangeReversed = (from: BlockRef, to: BlockRef): boolean => pathOrder(from.path, to.path) >= 0;

// What a comment's anchor names in the report as it is drawn now.
export function resolveAnchor(anchor: CommentAnchor, blocks: readonly IndexedBlock[]): ResolvedAnchor {
  if (anchor.type === "general") {
    return { state: "exact", blocks: [], start: 0, end: 0, quote: "", label: "", note: "", attached: false };
  }
  if (anchor.type === "target") {
    const found = locate(anchor.block, blocks);
    // A whole picture is a place by its label as well as by its tree position: the same node now showing another picture is
    // not the picture the comment was made on.
    const label = normaliseText(anchor.label);
    const labelHolds = found && (label.length === 0 || normaliseText(found.block.text).includes(label));
    if (!found || !labelHolds) return lost(anchor.label, blockLabel(stubOf(anchor.block), blocks, anchor.label));
    return {
      state: found.state,
      blocks: [found.block],
      start: 0,
      end: anchor.label.length,
      quote: anchor.label,
      label: blockLabel(found.block, blocks, anchor.label),
      note: STATE_NOTE[found.state],
      attached: true,
    };
  }
  const first = resolveSide(
    anchor.type === "block" ? anchor.block : anchor.from,
    anchor.quote,
    anchor.start,
    anchor.end,
    blocks,
    anchor.type === "block"
  );
  if (anchor.type === "block") {
    if (!first) return lost(anchor.quote, blockLabel(stubOf(anchor.block), blocks), anchor.excerpt);
    const state: ResolveState = first.state;
    return {
      state,
      blocks: [first.block],
      start: first.start,
      end: first.end,
      quote: anchor.quote,
      ...(anchor.excerpt && { excerpt: true as const }),
      label: blockLabel(first.block, blocks, anchor.quote),
      note: STATE_NOTE[state],
      attached: true,
    };
  }
  const last = resolveSide(anchor.to, anchor.quote, anchor.start, anchor.end, blocks, false);
  const lostRange = () => lost(anchor.quote, rangeLabel(stubOf(anchor.from), stubOf(anchor.to), blocks), anchor.excerpt);
  if (!first || !last) return lostRange();
  // A range is only a range when its two ends are in reading order and are two different places. A reversed selection, and a
  // "range" over one block, is not measurable: the card says the anchor is lost rather than inventing a passage from it.
  if (rangeReversed(anchor.from, anchor.to)) return lostRange();
  // Both ends still say what they said, but several identical blocks hold the words of one end: which of them the owner
  // dragged over is a guess, and a guess is not a place. (A single block's `duplicate` is a place picked by its own
  // occurrence; a range has no such ordinal at its ends, because a range is not a block.)
  if (first.state === "duplicate" || last.state === "duplicate") return lostRange();
  const span = rangeSpan(first, last, blocks);
  if (span === undefined) return lostRange();
  // Both ends and the words between them: an edit anywhere in the range means the passage the owner selected is not the
  // passage the report holds any more. A changed range is **not** re-measured and attached as "edited": half a passage, or a
  // passage with different words in the middle, is not the place the comment was written about, and an amber detached card
  // that keeps the quote and the note is the honest answer. The comment is still sent, as a note about a passage that is no
  // longer there.
  if (!spanUnchanged(span, anchor)) return lostRange();
  // The two ends resolved, and the words between them are the words the comment was made on: the range is where it was, or it
  // is the same passage somewhere else. Either way it is attached, and it says which.
  const state = worst([first.state, last.state]);
  return {
    state,
    blocks: [first.block, last.block],
    start: first.start,
    end: last.end,
    quote: anchor.quote,
    ...(anchor.excerpt && { excerpt: true as const }),
    label: rangeLabel(first.block, last.block, blocks),
    note: STATE_NOTE[state],
    attached: true,
  };
}

// A reference with no text behind it: what a place is called when the block it named is no longer in the report.
function stubOf(ref: BlockRef): IndexedBlock {
  return { id: "", path: ref.path, kind: ref.kind, occurrence: ref.occurrence, text: "", textHash: ref.textHash };
}

// A review draft written before anchors v2 (`features/inbox/review.ts`) quoted a render position: `body:<n>` for a block the
// renderer numbered, `body:image:<n>` / `body:diagram:<n>` for a whole picture or diagram. Those numbers are still recoverable
// (`InboxMarkdownBlock.drawn`, `IndexedBlock.drawn`): a `body:<n>` names the block the old render numbered `n`, which is not
// this list's index - a tight list's hidden paragraph spent a number there without being a block here. A quote whose block
// this build cannot find becomes a general note, which is the one honest place left for it.
export type LegacyQuote = { blockId: string; start: number; end: number; quote: string; excerpt?: true };

export function upgradeLegacyAnchor(quote: LegacyQuote, blocks: readonly IndexedBlock[]): CommentAnchor {
  const numbered = /^body:(\d+)$/.exec(quote.blockId);
  const block = numbered
    ? blocks.find((candidate) => candidate.drawn === Number(numbered[1]))
    : blocks.find((candidate) => candidate.id === quote.blockId);
  if (!block) return { type: "general" };
  if (block.kind === "picture" || block.kind === "diagram") {
    // A whole picture is quoted by its label, and the label is what the place is checked against (`resolveAnchor`): a
    // `body:image:<n>` that now belongs to another picture keeps the words and detaches.
    return { type: "target", block: refOf(block), label: quote.quote };
  }
  const bounded = boundQuote({ quote: quote.quote });
  // **The saved quote is the other half of the place.** The old draft stored a render position and the words that were at it;
  // a number that now names unrelated text is not a place for those words, and attaching it would report the comment exact
  // over a passage the owner never read. The words are measured here, and the measured offsets - not the stored ones - are
  // what the anchor carries; when the words are not in the block, the anchor keeps them and the place it *was*, and
  // resolution reports it detached (an amber card with the quote and the owner's sentence intact) instead of exact.
  const measured = quoteOffsets(block.text, quotePrefix(bounded.quote));
  return {
    type: "block",
    block: refOf(block),
    start: measured?.start ?? 0,
    end: measured?.end ?? 0,
    quote: bounded.quote,
    ...(bounded.excerpt && { excerpt: true as const }),
  };
}

// Whether an anchor can be described at all as a place, for the surfaces that list comments before a body has been read.
export function anchorSummary(anchor: CommentAnchor, blocks: readonly IndexedBlock[]): string {
  return resolveAnchor(anchor, blocks).label;
}

// The block list a review surface starts from, out of what the renderer declared: the text and the hash are the browser's,
// so a Node caller (and the tests) can build the same list from plain strings.
export function indexedBlocks(declared: readonly InboxMarkdownBlock[], textOf: (id: string) => string): IndexedBlock[] {
  return declared.map((block) => {
    const text = textOf(block.id);
    return {
      id: block.id,
      path: block.path,
      kind: block.kind,
      occurrence: block.occurrence,
      text,
      textHash: textHash(text),
      drawn: block.drawn,
    };
  });
}
