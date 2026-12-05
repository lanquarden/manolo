// A Task report's review, held as a value: the general note the form already had, plus numbered notes on quoted text.
//
// What the owner writes here is still one plain answer: `POST /api/tasks/{taskId}/inbox/{itemId}/respond` carries
// `{ answer }` and nothing else, so `composeReview` is the whole contract between this model and that route. There is no
// Markdown, no per-note request and no second turn: the notes are numbered lines in the same text a person would have
// typed, and a quote is the covered characters plus the place they came from in words.
//
// A quote is an offset into one identifiable block (`start`/`end`, both in UTF-16 units of that block's text). It is
// deliberately positional and block-scoped: the item identity is the draft's own key (`reviewDraftKey`), so the same
// block id means the same place in the same item and never in the next one. Text that is not one block - a selection
// across two paragraphs, a diagram, a picture, an unknown id - has no quote, and the owner's way to say something about
// it stays the ordinary general note.

// The relay refuses a Task answer longer than 4000 UTF-16 units, and the worker input ceiling is the same.
export const REVIEW_INPUT_LIMIT = 4000;

// The most of one passage a note carries into the answer. A rich body block can be several times the whole budget, and a
// quote the owner cannot edit would otherwise make the review unsendable on its own; so the quote is bounded when the note
// is added and the composed line says it is an excerpt. What is bounded is the *Task's words*, never the owner's note: the
// note's own text is carried whole and the form refuses an over-long answer rather than cutting it.
export const MAX_QUOTE = 500;

export type ReviewQuote = {
  // `report` for the item's own text, `body:<n>` for a block of its rich body, `body:image:<n>` / `body:diagram:<n>` for a
  // whole picture or diagram, and `preview:<frame>:<block>` / `preview:<frame>:<block>:<item>` for a preview block.
  blockId: string;
  start: number;
  end: number;
  // The covered text, trimmed, exactly as `start`/`end` name it - or, when `excerpt` is set, the bounded part of it that the
  // composed answer carries.
  quote: string;
  // Whether `quote` is a leading excerpt of the passage rather than all of it. Nothing is cut silently: the composed line
  // says so.
  excerpt?: true;
};

export type ReviewNote = { id: string; text: string; quote?: ReviewQuote };
export type ReviewDraft = { general: string; notes: readonly ReviewNote[] };
export type ComposedReview = {
  // The exact text of `{ answer }`. Nothing here ever shortens it.
  text: string;
  length: number;
  // How many UTF-16 units over `REVIEW_INPUT_LIMIT` the text is, so the form can refuse to send rather than cut it.
  overBy: number;
  // Whether there is anything to send at all. An anchored note with no sentence of its own still counts.
  content: boolean;
  // How many numbered notes the text carries.
  notes: number;
};

export const EMPTY_REVIEW: ReviewDraft = { general: "", notes: [] };

// The draft belongs to one item of one Task, whichever surface shows it.
export function reviewDraftKey(taskId: string, itemId: string): string {
  return `${taskId}:${itemId}`;
}

// The words a composed answer uses for a block. An id this build does not mint is still described, so a quote is never
// anonymous in the text the Task reads.
export function blockLocation(blockId: string): string {
  if (blockId === "report") return "the report text";
  const parts = blockId.split(":");
  if (parts[0] === "body") {
    const at = (index: number) => {
      const value = Number(parts[index]);
      return Number.isInteger(value) && value >= 0 ? value : undefined;
    };
    // A rich body block is a position in the body this build drew, in the order it drew them.
    if (parts.length === 2 && at(1) !== undefined) return `the report text, block ${at(1)! + 1}`;
    // A whole picture or diagram is a labelled target: the note's quote is its alt text or title.
    if (parts.length === 3 && (parts[1] === "image" || parts[1] === "diagram") && at(2) !== undefined) {
      return `the report ${parts[1]} ${at(2)! + 1}`;
    }
    return "a quoted passage";
  }
  if (parts[0] !== "preview") return "a quoted passage";
  const frame = Number(parts[1]);
  const block = Number(parts[2]);
  if (!Number.isInteger(frame) || !Number.isInteger(block) || frame < 0 || block < 0) return "a quoted passage";
  if (parts.length === 4) {
    const item = Number(parts[3]);
    if (Number.isInteger(item) && item >= 0) {
      return `preview frame ${frame + 1}, list ${block + 1} item ${item + 1}`;
    }
  }
  if (parts.length !== 3) return "a quoted passage";
  return `preview frame ${frame + 1}, paragraph ${block + 1}`;
}

// What a selection of one block's text is worth. Whitespace on either end is not the quote; a caret, an empty trim or an
// offset outside the block the selection was measured in is not a quote at all.
export function measureSelection(
  text: string,
  start: number,
  end: number
): { start: number; end: number; quote: string } | undefined {
  if (!Number.isInteger(start) || !Number.isInteger(end)) return undefined;
  if (start < 0 || end > text.length || start >= end) return undefined;
  let from = start;
  let to = end;
  while (from < to && /\s/.test(text[from])) from += 1;
  while (to > from && /\s/.test(text[to - 1])) to -= 1;
  if (from === to) return undefined;
  return { start: from, end: to, quote: text.slice(from, to) };
}

// A new note's id, unique inside this draft. Removed ids are not reused, so a field that is still writing to the id it was
// given can never land on another note.
function nextNoteId(notes: readonly ReviewNote[]): string {
  let highest = 0;
  for (const note of notes) {
    const value = Number(note.id);
    if (Number.isInteger(value) && value > highest) highest = value;
  }
  return String(highest + 1);
}

// The bounded form of one quote: at most `MAX_QUOTE` UTF-16 units, marked as an excerpt when anything was left out. The
// ellipsis is part of the quote the answer carries, so what the Task reads is exactly what the owner saw.
export function boundQuote(quote: { blockId: string; start: number; end: number; quote: string }): ReviewQuote {
  if (quote.quote.length <= MAX_QUOTE) return quote;
  const cut = quote.quote.slice(0, MAX_QUOTE - 1).trimEnd();
  return { ...quote, quote: `${cut}\u2026`, excerpt: true };
}

// A quote becomes a numbered note. The passage is bounded here rather than at send time, so the note the owner sees is the
// note that will be sent.
export function addQuoteNote(draft: ReviewDraft, quote: ReviewQuote): ReviewDraft {
  const note: ReviewNote = { id: nextNoteId(draft.notes), text: "", quote: boundQuote(quote) };
  return { ...draft, notes: [...draft.notes, note] };
}

// A note about a whole picture or diagram: the target is its own label (the picture's alt text, or the diagram's title), and
// the place it belongs to is the id the renderer minted for it. There is no text range to measure - the owner selected
// nothing - and the label is what the composed answer quotes, identified by `blockLocation`.
export function addTargetNote(draft: ReviewDraft, blockId: string, label: string): ReviewDraft {
  const text = label.trim();
  if (!text) return draft;
  return addQuoteNote(draft, { blockId, start: 0, end: text.length, quote: text });
}

export function setNoteText(draft: ReviewDraft, id: string, text: string): ReviewDraft {
  return { ...draft, notes: draft.notes.map((note) => (note.id === id ? { ...note, text } : note)) };
}

export function removeNote(draft: ReviewDraft, id: string): ReviewDraft {
  return { ...draft, notes: draft.notes.filter((note) => note.id !== id) };
}

export function setGeneralNote(draft: ReviewDraft, text: string): ReviewDraft {
  return { ...draft, general: text };
}

// The one text the existing route carries: the general note, then the numbered notes with their quotes and places. A note
// with no sentence of its own is a line of its own rather than a dropped note, because quoting a passage is a review.
export function composeReview(draft: ReviewDraft): ComposedReview {
  const general = draft.general.trim();
  const notes = draft.notes
    .map((note) => ({ text: note.text.trim(), quote: note.quote }))
    .filter((note) => note.text.length > 0 || note.quote !== undefined)
    .map((note, index) => {
      if (!note.quote) return `${index + 1}. ${note.text}`;
      const place = `${blockLocation(note.quote.blockId)}${note.quote.excerpt ? "; an excerpt" : ""}`;
      const line = `${index + 1}. \u201c${note.quote.quote}\u201d (${place})`;
      return note.text.length > 0 ? `${line}\n   ${note.text}` : line;
    });
  const parts: string[] = [];
  if (general) parts.push(general);
  if (notes.length > 0) parts.push(["Notes on this report:", ...notes].join("\n"));
  const text = parts.join("\n\n");
  return {
    text,
    length: text.length,
    overBy: Math.max(0, text.length - REVIEW_INPUT_LIMIT),
    content: text.length > 0,
    notes: notes.length,
  };
}
