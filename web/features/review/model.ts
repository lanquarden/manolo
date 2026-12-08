// A Task report's review, held as a value: the general note the form always had, plus the comments on places in the report.
//
// What the owner writes here is still one plain answer: `POST /api/tasks/{taskId}/inbox/{itemId}/respond` carries
// `{ answer }` and nothing else, so `composeReview` is the whole contract between this model and that route. There is no
// Markdown, no per-comment request and no second turn: every comment becomes one numbered line in the same text a person
// would have typed, and its place is words a person can find ("¶ 2", "items 1–3 of the “What changed” list").
//
// A comment is `{ id, anchor, text }`. The anchor is a place in the report (`features/review/anchors.ts`); how it resolves
// in the report as drawn now is derived at render time and never stored, so a re-render cannot invent a place that was not
// there. A comment has no `status` field for the same reason: draft, moved, edited and lost are all facts about the current
// draw, and the one real state change - submitted - is the ledger's response, not this model's.
//
// One draft belongs to one `(taskId, itemId)` (`reviewDraftKey`), whichever surface shows it: the Inbox reader and the Task
// detail draw the same record, so the same comments are in both and neither can lose the other's work.
//
// **A draft can be older than this model.** Before anchors v2 a draft held `notes`, each quoting a render position
// (`{ blockId: 'body:<n>', start, end, quote }`). `upgradeDraft` reads that shape and returns this one, upgrading every such
// note with `upgradeLegacyAnchor` against the blocks the report draws now; it returns the draft it was given, unchanged and
// the same object, when there is nothing older to read. The review surface calls it on every draw, so an old draft is placed
// where its passage is instead of being dropped or read as a comment on the wrong block.

import {
  boundQuote,
  resolveAnchor,
  STATE_NOTE,
  textHash,
  upgradeLegacyAnchor,
  type CommentAnchor,
  type IndexedBlock,
  type LegacyQuote,
  type ResolvedAnchor,
} from "./anchors.ts";

// The relay refuses a Task answer longer than 4000 UTF-16 units, and the worker input ceiling is the same.
export const REVIEW_INPUT_LIMIT = 4000;

export type ReviewComment = { id: string; anchor: CommentAnchor; text: string };
export type ReviewDraft = { general: string; comments: readonly ReviewComment[] };

export type ComposedReview = {
  // The exact text of `{ answer }`. Nothing here ever shortens it.
  text: string;
  length: number;
  // How many UTF-16 units over `REVIEW_INPUT_LIMIT` the text is, so the form can refuse to send rather than cut it.
  overBy: number;
  // Whether there is anything to send at all. A comment quoting a passage with no sentence of its own still counts.
  content: boolean;
  // How many numbered lines the text carries.
  comments: number;
};

export const EMPTY_REVIEW: ReviewDraft = { general: "", comments: [] };

// The draft belongs to one item of one Task, whichever surface shows it.
export function reviewDraftKey(taskId: string, itemId: string): string {
  return `${taskId}:${itemId}`;
}

// A new comment's id, unique inside this draft. Removed ids are not reused, so a field still writing to the id it was given
// can never land on another comment.
function nextCommentId(comments: readonly ReviewComment[]): string {
  let highest = 0;
  for (const comment of comments) {
    const value = Number(comment.id);
    if (Number.isInteger(value) && value > highest) highest = value;
  }
  return String(highest + 1);
}

export function findComment(draft: ReviewDraft, id: string): ReviewComment | undefined {
  return draft.comments.find((comment) => comment.id === id);
}

// A comment about a place. The quote is bounded here rather than at send time, so the card the owner reads is the line the
// Task will read. What is bounded is the *quote*; a range also keeps a hash of the whole passage it was selected on, because
// a prefix cannot be the check for the passage, and without it an edit past the prefix would still read as exact.
function boundedAnchor(anchor: CommentAnchor): CommentAnchor {
  if (anchor.type === "block") return { ...anchor, ...boundQuote({ quote: anchor.quote }) };
  if (anchor.type === "range") {
    return { ...anchor, ...boundQuote({ quote: anchor.quote }), spanHash: textHash(anchor.quote) };
  }
  return anchor;
}

// A comment about a place. The anchor is bounded before it is stored, so the card the owner reads is the line the Task will
// read and the range keeps the whole-span hash it will later be checked against.
export function addComment(draft: ReviewDraft, anchor: CommentAnchor): { draft: ReviewDraft; id: string } {
  const id = nextCommentId(draft.comments);
  const bounded = boundedAnchor(anchor);
  return { draft: { ...draft, comments: [...draft.comments, { id, anchor: bounded, text: "" }] }, id };
}

export function setCommentText(draft: ReviewDraft, id: string, text: string): ReviewDraft {
  return { ...draft, comments: draft.comments.map((comment) => (comment.id === id ? { ...comment, text } : comment)) };
}

// Re-pointing a comment at a place it now resolves to ("Re-attach" on a card whose passage moved): the anchor is replaced,
// the owner's words are not touched.
export function setCommentAnchor(draft: ReviewDraft, id: string, anchor: CommentAnchor): ReviewDraft {
  return { ...draft, comments: draft.comments.map((comment) => (comment.id === id ? { ...comment, anchor } : comment)) };
}

export function removeComment(draft: ReviewDraft, id: string): ReviewDraft {
  return { ...draft, comments: draft.comments.filter((comment) => comment.id !== id) };
}

export function setGeneralNote(draft: ReviewDraft, text: string): ReviewDraft {
  return draft.general === text ? draft : { ...draft, general: text };
}

// One line of the answer: its place, the passage it quotes, and the owner's sentence under it.
export type CommentLine = { place: string; quote: string; excerpt?: true; attached: boolean; note: string };

// The one text the existing route carries: the general note, then the numbered comments with their places and quotes. A
// comment with no sentence of its own is a line of its own rather than a dropped comment, because quoting a passage *is* a
// review. A comment whose place is gone keeps its words and says so, so it is still sent - and is never silently re-pointed.
export function composeReview(
  draft: ReviewDraft,
  describe: (comment: ReviewComment) => CommentLine
): ComposedReview {
  const general = draft.general.trim();
  const lines = draft.comments
    .map((comment) => ({ comment, line: describe(comment) }))
    .filter(({ comment, line }) => comment.text.trim().length > 0 || line.quote.length > 0)
    .map(({ comment, line }, index) => {
      const quote = line.quote.trim();
      const note = comment.text.trim();
      if (!quote) return `${index + 1}. ${note}`;
      // The place the answer names is the place *as the report holds it now*, so the warning that goes with a moved or edited
      // passage goes with it: a line that said "(¶ 1)" for a paragraph whose passage moved left the Task reading a place the
      // owner never saw, with nothing in the answer to say so. A detached line says the passage is gone, which is the same
      // warning taken as far as it goes.
      const where = line.attached
        ? line.note
          ? `${line.place}; ${line.note.toLowerCase()}`
          : line.place
        : "this passage is no longer in the report";
      const head = `${index + 1}. \u201c${quote}\u201d${line.excerpt ? " (an excerpt)" : ""} (${where})`;
      return note.length > 0 ? `${head}\n   ${note}` : head;
    });
  const parts: string[] = [];
  if (general) parts.push(general);
  if (lines.length > 0) parts.push(["Notes on this report:", ...lines].join("\n"));
  const text = parts.join("\n\n");
  return {
    text,
    length: text.length,
    overBy: Math.max(0, text.length - REVIEW_INPUT_LIMIT),
    content: text.length > 0,
    comments: lines.length,
  };
}

// Every comment's place in the report as it is drawn now, in one pass: the cards, the composed answer and the rail badges all
// read this, so they cannot disagree about where a comment is.
export function resolveComments(
  draft: ReviewDraft,
  blocks: readonly IndexedBlock[]
): { comment: ReviewComment; resolved: ResolvedAnchor; line: CommentLine }[] {
  return draft.comments.map((comment) => {
    const resolved = resolveAnchor(comment.anchor, blocks);
    return {
      comment,
      resolved,
      line: {
        place: resolved.label,
        quote: resolved.quote,
        ...(resolved.excerpt && { excerpt: true as const }),
        attached: resolved.attached,
        note: resolved.note || STATE_NOTE[resolved.state],
      },
    };
  });
}

// How many comments sit on one block, for the rail's numbered badge. A range counts towards both of its ends.
export function commentsOnBlock(resolved: readonly { resolved: ResolvedAnchor }[], blockId: string): number {
  return resolved.filter((entry) => entry.resolved.blocks.some((block) => block.id === blockId)).length;
}

// A note as a draft written before anchors v2 held it: the place was a render position, not a block reference.
export type LegacyNote = { id: string; text: string; quote?: LegacyQuote };
export type LegacyReviewDraft = { general: string; notes: readonly LegacyNote[] };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isLegacyQuote = (value: unknown): value is LegacyQuote =>
  isObject(value) &&
  typeof value.blockId === "string" &&
  typeof value.start === "number" &&
  typeof value.end === "number" &&
  typeof value.quote === "string";

// This model's draft, read from whatever a caller holds: the current shape comes back as the very same object (so a surface
// that adopts its draft on every draw writes nothing), and a pre-v2 draft is upgraded note by note. A note whose place this
// build cannot find keeps its words as an old draft's general note said - a general comment, which is a place the answer can
// still name honestly.
export function upgradeDraft(value: unknown, blocks: readonly IndexedBlock[]): ReviewDraft {
  if (!isObject(value)) return EMPTY_REVIEW;
  if (Array.isArray(value.comments) && !Array.isArray(value.notes)) return value as unknown as ReviewDraft;
  if (!Array.isArray(value.notes)) return EMPTY_REVIEW;
  const comments: ReviewComment[] = [];
  for (const note of value.notes) {
    if (!isObject(note)) continue;
    const id = typeof note.id === "string" ? note.id : String(comments.length + 1);
    const text = typeof note.text === "string" ? note.text : "";
    const anchor: CommentAnchor = isLegacyQuote(note.quote)
      ? upgradeLegacyAnchor(note.quote, blocks)
      : { type: "general" };
    comments.push({ id, anchor, text });
  }
  return { general: typeof value.general === "string" ? value.general : "", comments };
}
