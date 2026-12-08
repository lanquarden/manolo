// The browser's half of the review anchor contract: the drawn body in, the blocks and the selected passage out.
//
// The renderer declares each commentable block's place in the body's tree (`features/chat/markdown.ts`); this module adds the
// one thing only the browser knows - the text of the element that was drawn for it - and turns the platform's own selection
// into offsets in that text. Nothing here reads geometry: a caret offset is a character index, so it survives every wrap,
// resize and reflow.
//
// A selection that starts in one block and ends in another is only a quote when the two are *sibling* blocks of one
// container (the three-bullet-list case). Anything that jumps containers - a paragraph before a list to a paragraph after it -
// is refused, and the owner's way to talk about it is the general note or a comment on one of its blocks. That is the one rule
// extended, not replaced: before this, only one block at a time could be quoted.

import type { InboxMarkdownBlock } from "@/features/chat/markdown";
// The one relative import in this file, and for the same reason `model.ts` has one: this module is loaded by `node --test`
// with the type stripping the image provides, where a path alias cannot be resolved.
import { blocksBetween, indexedBlocks, refOf, samePath, type CommentAnchor, type IndexedBlock } from "./anchors.ts";

export const BLOCK_ATTRIBUTE = "data-review-block";

// The blocks of a drawn body, with the text each element holds. A declared block with no element (a body that was replaced
// while this ran) is skipped rather than described: an anchor to something that is not there is not an anchor.
export function readBlocks(container: HTMLElement, declared: readonly InboxMarkdownBlock[]): IndexedBlock[] {
  return indexedBlocks(declared, (id) => elementOf(container, id)?.textContent ?? "").filter((block) =>
    elementOf(container, block.id) !== null
  );
}

export function elementOf(container: HTMLElement, id: string): HTMLElement | null {
  // The id is minted by the renderer (`body:3`, `body:image:0`, `body:diagram:1`), never by the report's text, so it is a
  // safe selector; `CSS.escape` is still applied so a future id shape cannot break the lookup.
  return container.querySelector<HTMLElement>(`[${BLOCK_ATTRIBUTE}="${CSS.escape(id)}"]`);
}

// The innermost commentable block a DOM node belongs to, inside this region. Climbing stops at the region: a block outside it
// is another report's, and its text can be word for word the same.
function blockNodeOf(node: Node | null, region: HTMLElement): HTMLElement | undefined {
  if (!node || !region.contains(node)) return undefined;
  let element: HTMLElement | null = node.nodeType === Node.ELEMENT_NODE ? (node as HTMLElement) : node.parentElement;
  while (element && element !== region) {
    if (element.hasAttribute(BLOCK_ATTRIBUTE)) return element;
    element = element.parentElement;
  }
  return undefined;
}

// The number of characters between the start of an element and a position inside it - the same unit the block's `textContent`
// is measured in, so an offset and the text it indexes always agree.
function offsetIn(element: HTMLElement, node: Node, offset: number): number {
  const range = document.createRange();
  range.selectNodeContents(element);
  range.setEnd(node, offset);
  return range.toString().length;
}

const isWhitespace = (value: string | undefined) => value !== undefined && /\s/.test(value);

// A measured selection: the passed characters of one block (trimmed), or of several sibling blocks from the first to the last.
export type MeasuredSelection =
  | { type: "block"; block: IndexedBlock; start: number; end: number; quote: string }
  | { type: "range"; from: IndexedBlock; to: IndexedBlock; start: number; end: number; quote: string };

// The passage the browser's selection covers, when it is one this review can quote. `undefined` covers all the refusals: a
// caret, whitespace only, a selection that does not start or end in a block of this body, and a selection across containers.
export function measureSelection(region: HTMLElement, blocks: readonly IndexedBlock[]): MeasuredSelection | undefined {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return undefined;
  const range = selection.getRangeAt(0);
  const startElement = blockNodeOf(range.startContainer, region);
  const endElement = blockNodeOf(range.endContainer, region);
  if (!startElement || !endElement) return undefined;
  const from = blocks.find((block) => block.id === startElement.getAttribute(BLOCK_ATTRIBUTE));
  if (!from) return undefined;
  const start = offsetIn(startElement, range.startContainer, range.startOffset);
  if (startElement === endElement) {
    const end = offsetIn(startElement, range.endContainer, range.endOffset);
    return trimmedBlock(from, start, end);
  }
  const to = blocks.find((block) => block.id === endElement.getAttribute(BLOCK_ATTRIBUTE));
  if (!to) return undefined;
  // Siblings only: both ends inside the same container of the body's tree.
  if (!samePath(from.path.slice(0, -1), to.path.slice(0, -1))) return undefined;
  const end = offsetIn(endElement, range.endContainer, range.endOffset);
  const first = trimStart(from.text, Math.max(0, Math.min(start, from.text.length)));
  const last = trimEnd(to.text, 0, Math.max(0, Math.min(end, to.text.length)));
  if (first === undefined || last === undefined) return undefined;
  const quote = selectionQuote(blocks, from, to, first, last);
  if (!quote) return undefined;
  return { type: "range", from, to, start: first, end: last, quote };
}

// The words a selection from one block to another covers: the tail of the first block, every block the selection passes
// through in reading order, and the head of the last. What is between the ends is part of what the owner dragged over
// whatever its kind and wherever it sits in the tree - a list between two paragraphs contributes the items it was dragged
// across, which is exactly the text the browser's own selection reports. Dropping the descendants of a container made the
// quote a passage the report does not contain. `blocksBetween` is shared with the resolver, so the quote a comment is
// made with and the passage it is later checked against are the same rule.
export function selectionQuote(
  blocks: readonly IndexedBlock[],
  from: IndexedBlock,
  to: IndexedBlock,
  start: number,
  end: number,
): string | undefined {
  const parent = from.path.slice(0, -1);
  if (from.id === to.id || !samePath(parent, to.path.slice(0, -1))) return undefined;
  const quote = [
    from.text.slice(start).trimEnd(),
    ...blocksBetween(blocks, from, to).map((block) => block.text.trim()),
    to.text.slice(0, end).trimStart(),
  ]
    .filter((part) => part.length > 0)
    .join(" ");
  return quote.length > 0 ? quote : undefined;
}

function trimStart(text: string, start: number): number | undefined {
  let from = start;
  while (from < text.length && isWhitespace(text[from])) from += 1;
  return from < text.length ? from : undefined;
}

function trimEnd(text: string, start: number, end: number): number | undefined {
  let to = end;
  while (to > start && isWhitespace(text[to - 1])) to -= 1;
  return to > start ? to : undefined;
}

function trimmedBlock(block: IndexedBlock, start: number, end: number): MeasuredSelection | undefined {
  if (!Number.isInteger(start) || !Number.isInteger(end)) return undefined;
  if (start < 0 || end > block.text.length || start >= end) return undefined;
  const from = trimStart(block.text, start);
  const to = trimEnd(block.text, start, end);
  if (from === undefined || to === undefined || from >= to) return undefined;
  return { type: "block", block, start: from, end: to, quote: block.text.slice(from, to) };
}

// The anchor a measured selection becomes.
export function anchorOfSelection(selection: MeasuredSelection): CommentAnchor {
  if (selection.type === "block") {
    return { type: "block", block: refOf(selection.block), start: selection.start, end: selection.end, quote: selection.quote };
  }
  return {
    type: "range",
    from: refOf(selection.from),
    to: refOf(selection.to),
    start: selection.start,
    end: selection.end,
    quote: selection.quote,
  };
}

// The anchor a press on a block's own `+` creates when nothing is selected: the whole block, or the whole picture/diagram
// with the label the owner can see.
export function wholeBlockAnchor(block: IndexedBlock, label: string): CommentAnchor {
  if (block.kind === "picture" || block.kind === "diagram") {
    return { type: "target", block: refOf(block), label: label || block.kind };
  }
  const from = trimStart(block.text, 0) ?? 0;
  const to = trimEnd(block.text, from, block.text.length) ?? block.text.length;
  return { type: "block", block: refOf(block), start: from, end: to, quote: block.text.slice(from, to) };
}
