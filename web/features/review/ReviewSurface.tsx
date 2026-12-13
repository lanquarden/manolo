// The report review surface: the one place a report is read, commented on and decided, used by the Inbox reader and the Task
// detail alike.
//
// What is drawn inside the inert body's own element is exactly what the Markdown profile produced. Nothing here is put into
// it: every control this file draws is a sibling - the `+` per block sits in an overlay rail beside the body, positioned from
// the blocks' measured rectangles, and the composer is a card in that same overlay. The body therefore stays what the
// sanitiser made it: no handlers, no focusable nodes, no link, no image.
//
// A comment is created from the rail, and what it covers is the browser's own selection when the owner made one in that
// block (or across sibling blocks), and the whole block otherwise. That is what makes the rail work from the keyboard: Tab
// reaches it, Arrow keys move between blocks, Enter opens the composer - no text selection is needed to comment on a
// paragraph, only to comment on part of one.
//
// The draft lifecycle never posts anything. `idle -> composing -> draft <-> editing`, `delete` back to idle, and one
// "Submit review" at the end moves the whole review to the ledger. The composer's Save adds a draft; nothing leaves this
// page until the decision bar's submit, which is the existing `TaskItemForm` - the same route, the same receipt, the same
// 4000-unit refusal, the same shared in-flight lock as before.
//
// The panel beside the body is the review itself: one numbered card per comment, each with the place it resolved to, the
// passage it quotes, the owner's sentence, and its state (a passage that moved or was edited says so; one whose anchor is
// gone is an amber card that is still sent, as a note saying the passage is no longer in the report).

"use client";

import { Plus } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { FocusEvent, KeyboardEvent, PointerEvent, ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import type { InboxMarkdownBlock } from "@/features/chat/markdown";
import type { InboxBodyTarget } from "@/features/inbox/inbox-body";
import {
  anchorBlock,
  anchorQuote,
  blockLabel,
  refOf,
  resolveAnchor,
  samePath,
  type CommentAnchor,
  type IndexedBlock,
  type ResolvedAnchor,
} from "@/features/review/anchors";
import {
  addComment,
  composeReview,
  commentsOnBlock,
  removeComment,
  resolveComments,
  setCommentAnchor,
  setCommentText,
  upgradeDraft,
  type CommentLine,
  type ReviewDraft,
} from "@/features/review/model";
import { anchorOfSelection, measureSelection, readBlocks, wholeBlockAnchor, type MeasuredSelection } from "@/features/review/blocks";
import type { ReviewAttemptClaim, ReviewAttemptToken } from "@/features/review/drafts";
import { TaskItemForm } from "@/features/tasks/task-item-form";
import type { TaskItemChoice, TaskItemKind } from "@/features/tasks/model";

// Declining is the owner's explicit "nothing to send". A comment is text the same route would discard, so the Decline
// control names it instead of taking the comments down with the decline.
export const REVIEW_DECLINE_BLOCKED =
  "This report has comments. Submit them as the review, or remove them, before declining.";

export type ReviewDecision = {
  taskId: string;
  item: { id: string; kind: TaskItemKind; title: string; choices?: TaskItemChoice[]; offerRevision?: string };
  onResponded: (declined: boolean) => void;
  // The item's one send, in three token-named steps (see `features/review/drafts.tsx`): the acquire is atomic, and the
  // settle and the release act on the attempt they name and on no other.
  onAttemptStart: () => ReviewAttemptClaim | undefined;
  onAttemptSettled?: (token: ReviewAttemptToken) => void;
  onAttemptEnd?: (token: ReviewAttemptToken) => void;
  // The verification read, made for the attempt that wrote: a read that answered for an attempt cannot open the retry that
  // replaced it.
  verify: (token?: ReviewAttemptToken) => Promise<unknown> | void;
};

export type ReviewSurfaceProps = {
  // The `(taskId, itemId)` this review belongs to. A different item is a different review: a selection made about the
  // previous one is dropped rather than offered against this one.
  identity: string;
  variant: "pane" | "detail";
  draft: ReviewDraft;
  onDraft: (change: (current: ReviewDraft) => ReviewDraft) => void;
  onNotice: (message: string) => void;
  disabled: boolean;
  // The blocks the renderer declared for this body, and a token that changes whenever the body itself is redrawn.
  blocks: readonly InboxMarkdownBlock[];
  bodyToken: string;
  // Whether the body is still on its way: the read has not landed, or the engine that draws it has not arrived. A review
  // drawn over a body that is still loading has no blocks to resolve its comments against, and a comment resolved against an
  // empty report is not a lost anchor - it is a report nobody has read yet.
  loading?: boolean;
  // The whole pictures and diagrams of that body, each with the label the Task wrote for it: a comment on one of them quotes
  // that label, which is the thing the owner can actually see.
  targets?: readonly InboxBodyTarget[];
  // The item's heading and state, drawn above the body.
  meta?: ReactNode;
  // The body itself, already rendered (or its own statement that there is none).
  body?: ReactNode;
  // The decision for an open report. Absent when the item is closed: then `response` is what was sent.
  decision?: ReviewDecision;
  response?: string;
};

type Geometry = { id: string; top: number; height: number };

export function ReviewSurface({
  identity,
  variant,
  draft,
  onDraft,
  onNotice,
  disabled,
  blocks: declared,
  bodyToken,
  loading = false,
  targets = [],
  meta,
  body,
  decision,
  response,
}: ReviewSurfaceProps) {
  // A closed item is *read*, not reviewed. Its decision bar is absent by design (`decision` is only passed for an open one),
  // so a comment written here would be text with no way to send it: the rail's `+` controls, the composer and the controls that
  // change a recorded comment are drawn only while there is a decision to send. The body, the numbered comments and the
  // response stay on screen - reading back what was said is what a resolved row is for.
  const readOnly = decision === undefined;
  const region = useRef<HTMLDivElement | null>(null);
  const surface = useRef<HTMLDivElement | null>(null);
  const bodyBox = useRef<HTMLDivElement | null>(null);
  const railRef = useRef<HTMLDivElement | null>(null);
  const fieldId = useId();
  const [index, setIndex] = useState<IndexedBlock[]>([]);
  const [geometry, setGeometry] = useState<Geometry[]>([]);
  // How far the stacked rail reaches past the body's own box, in pixels. A phone's 44 px control for every block of a long
  // report adds up to more than the text does, and an overlay does not size the box that holds it: the surface reserves this
  // much room below the body, so the pane can scroll to the last control instead of ending - unreachable - under the sticky
  // decision bar.
  const [reserve, setReserve] = useState(0);
  const [composing, setComposing] = useState<{ blockId: string; anchor: CommentAnchor; fromSelection: boolean } | null>(null);
  const [draftText, setDraftText] = useState("");
  const [editing, setEditing] = useState<string | null>(null);
  const [editText, setEditText] = useState("");
  // The control that had the focus when the owner opened an editor, by selector, so closing it puts the focus back there
  // instead of on the document body. A control that replaced a pressed button must hand the focus back to it.
  const restoreFocus = useRef<string | null>(null);
  // The last selection this surface can quote. A control's own press collapses the selection before its handler runs, and a
  // collapsed selection keeps what was picked a moment ago rather than retiring it.
  const picked = useRef<MeasuredSelection | undefined>(undefined);
  // Where the pointer and the keyboard are, as the block they are in. One `+` per commentable block turns a report into a
  // column of buttons, so a quiet marker is drawn only for the block the owner is on - plus the block that already holds a
  // comment, and every block on a device that cannot hover at all: a narrow screen, or a touch screen wider than it. The
  // control is hidden, never removed: it stays in the tab order and stays pressable, so a keyboard and a touch screen reach
  // exactly what they reached before.
  const [pointerBlock, setPointerBlock] = useState<string | null>(null);
  const [focusBlock, setFocusBlock] = useState<string | null>(null);
  // Nothing on either of these can hover to reveal a marker with, so there the marker is not quiet at all: a narrow screen (a
  // phone, where the control is also a 44 px touch target) and a device whose *primary pointer is coarse and cannot hover* (a
  // touch tablet, which the width alone does not cover). The stylesheet repeats that second answer as its own floor. The query
  // asks for the coarse pointer on purpose: `(hover: none)` on its own is also what a pointerless environment reports - a
  // headless run, a page before any mouse moved - and a desktop is not a touch screen.
  const compact = useSyncExternalStore(watchCompact, compactSnapshot, compactServer);
  const noHover = useSyncExternalStore(watchNoHover, noHoverSnapshot, noHoverServer);

  // 1. The blocks of the body as it is drawn now: the renderer's own tree, plus the text the browser holds for each block.
  //    Re-read whenever the body is redrawn, so a picture that painted or a body that arrived is measured as it is.
  useEffect(() => {
    const node = bodyBox.current;
    if (!node) {
      setIndex([]);
      return;
    }
    setIndex(readBlocks(node, declared));
  }, [bodyToken, declared]);

  // 2. Where each block sits, for the rail. Measured from the blocks' rectangles relative to the body's own box, so the
  //    overlay follows wrap, resize and a picture painting itself, and never uses a line number.
  //
  //    Two blocks can share a vertical band - a picture is drawn *inside* the paragraph that holds it, so their rectangles
  //    start at the same place - and on a phone, where every control is a 44 px touch target, an overlapping pair means the
  //    later control sits on top of the earlier one and the earlier one cannot be pressed at all. Controls that would overlap
  //    are therefore stacked one under the next. A control a line below its block is reachable; a control under another one is
  //    not there at all.
  const measure = useCallback(() => {
    const box = bodyBox.current;
    if (!box) return;
    const base = box.getBoundingClientRect();
    const size = railButtonSize(railRef.current);
    const next: Geometry[] = [];
    for (const block of index) {
      const element = box.querySelector(`[data-review-block="${block.id}"]`);
      if (!element) continue;
      const rect = element.getBoundingClientRect();
      const raw = rect.top - base.top;
      const previous = next[next.length - 1];
      // `index` is in the report's own reading order, so the only block a control can collide with is the one before it.
      next.push({ id: block.id, top: previous ? Math.max(raw, previous.top + size) : raw, height: rect.height });
    }
    setGeometry(next);
    const last = next[next.length - 1];
    setReserve(last ? Math.max(0, Math.ceil(last.top + size - base.height)) : 0);
  }, [index]);

  useEffect(() => {
    measure();
    const box = bodyBox.current;
    if (!box || typeof ResizeObserver === "undefined") return undefined;
    // A drawn body changes size while it is being read: a picture paints, a diagram is inserted, the pane is resized.
    const observer = new ResizeObserver(() => measure());
    observer.observe(box);
    for (const element of box.querySelectorAll("[data-review-block]")) observer.observe(element);
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [measure, bodyToken]);

  // 3. The selection, kept through the press that collapses it.
  useEffect(() => {
    const onSelectionChange = () => {
      const selection = window.getSelection();
      if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return;
      const box = bodyBox.current;
      picked.current = box ? measureSelection(box, index) : undefined;
    };
    document.addEventListener("selectionchange", onSelectionChange);
    return () => document.removeEventListener("selectionchange", onSelectionChange);
  }, [index]);

  // 4. A draft written before anchors v2 is adopted as soon as this body has blocks to read it against: its notes name a
  //    render position (`body:<n>`), `upgradeDraft` turns each into a block reference, and the upgraded draft is written back
  //    to the one record every surface shares. It runs on every draw - a current draft comes back as the same object and
  //    nothing is written - so an old draft is placed where its passage is rather than dropped or read against the wrong
  //    block. This is the production caller of `upgradeLegacyAnchor`.
  useEffect(() => {
    if (readOnly || index.length === 0) return;
    const upgraded = upgradeDraft(draft, index);
    if (upgraded !== draft) onDraft(() => upgraded);
  }, [draft, index, onDraft, readOnly]);

  // 5. A control that replaced another one hands the focus back when it closes, so Escape in an editor and the end of an
  //    edit leave the keyboard where it was rather than on the document body. The lookup is scoped to *this* surface: the
  //    Inbox and the Task detail both draw the same review, and a page-wide query found the other pane's (hidden) control and
  //    put the focus there.
  useEffect(() => {
    const selector = restoreFocus.current;
    if (!selector) return;
    restoreFocus.current = null;
    surface.current?.querySelector<HTMLElement>(selector)?.focus();
  }, [editing, composing, draft.comments]);

  // Until the body has arrived and its blocks have been measured, a comment's place is *unknown*, not lost: the cards say so
  // with no chip and the place the anchor itself names, and the decision waits. A loading body has no declared blocks at all,
  // so the body's own state is the other half of this: a review reopened while its read is in flight used to resolve every
  // comment to "no longer in the report" and let Submit send that.
  const pending = loading || (index.length === 0 && declared.length > 0);
  // The draft as this build can draw it. A draft written before anchors v2 holds `notes`, not `comments`; it is normalized
  // before anything reads it, because the migration below runs in an effect - *after* the render that would have iterated
  // the old shape and crashed the whole surface. The effect still writes the migrated draft back to the shared record.
  const review = useMemo(() => upgradeDraft(draft, index), [draft, index]);
  const comments = useMemo(() => resolveComments(review, index), [review, index]);
  const composed = useMemo(() => composeReview(review, (comment) => {
    const found = comments.find((entry) => entry.comment.id === comment.id);
    return found?.line ?? { place: "", quote: "", attached: false, note: "" };
  }), [comments, review]);

  // The block an event belongs to, whether it happened in the body or on that block's own rail control. The rail is a
  // sibling of the body, so both carry the block's identity: `data-review-block` on the body's element, `data-comment-add` on
  // the control that comments on it.
  const blockAt = (target: EventTarget | null): string | null => {
    const element = target instanceof Element ? target.closest<HTMLElement>("[data-review-block], [data-comment-add]") : null;
    return element?.dataset.commentAdd ?? element?.dataset.reviewBlock ?? null;
  };

  const captionOf = (block: IndexedBlock): string =>
    targets.find((target) => target.blockId === block.id)?.label ?? block.text.trim();

  // The anchor a press on one block's `+` creates: the owner's selection when it belongs to that block or starts/ends in it,
  // and the whole block when there is none. A selection that spans containers is never used - the rail will not turn it into
  // a place it does not have.
  const anchorFor = (block: IndexedBlock): { anchor: CommentAnchor; fromSelection: boolean } => {
    // The live selection is the truth at the press; `picked` is what `selectionchange` recorded and is what a press that
    // collapses the selection leaves behind. A selection can arrive before its event does (and a redrawn body re-subscribes
    // the listener), so a recorded pick must not outrank the words still selected on screen. A live selection this surface
    // cannot quote - a caret, or one that spans containers - is no selection at all: the press means the whole block.
    const live = window.getSelection();
    const box = bodyBox.current;
    const selection = live && live.rangeCount > 0 && !live.isCollapsed
      ? (box ? measureSelection(box, index) : undefined)
      : picked.current;
    if (selection) {
      const both = selection.type === "block" ? [selection.block.id] : [selection.from.id, selection.to.id];
      if (both.includes(block.id)) {
        const narrowed = selection.type === "range" || selection.quote.trim() !== block.text.trim();
        return { anchor: anchorOfSelection(selection), fromSelection: narrowed };
      }
    }
    return { anchor: wholeBlockAnchor(block, captionOf(block)), fromSelection: false };
  };

  // Every change to the draft goes through this: the model's functions iterate `comments`, and the store can still hold a
  // draft written before anchors v2 (`notes`) for a page that was open across the upgrade. Normalizing here means no control
  // can reach a shape the model cannot read.
  const changeDraft = (change: (current: ReviewDraft) => ReviewDraft) =>
    onDraft((current) => change(upgradeDraft(current, index)));

  const open = (block: IndexedBlock) => {
    const { anchor, fromSelection } = anchorFor(block);
    setComposing({ blockId: block.id, anchor, fromSelection });
    setDraftText("");
    setEditing(null);
  };

  const closeComposer = (focusBack = true) => {
    const blockId = composing?.blockId;
    setComposing(null);
    setDraftText("");
    picked.current = undefined;
    window.getSelection()?.removeAllRanges();
    if (focusBack && blockId) {
      railRef.current?.querySelector<HTMLButtonElement>(`[data-comment-add="${blockId}"]`)?.focus();
    }
  };

  const saveDraft = () => {
    if (!composing) return;
    const text = draftText.trim();
    if (!text && !composing.fromSelection) {
      onNotice("Write what you want changed, or select the passage you mean and comment on that.");
      return;
    }
    // The comment is the place plus the owner's sentence: the text typed here is what the comment says, so it is written
    // into the entry the same change creates.
    changeDraft((current) => {
      const created = addComment(current, composing.anchor);
      return setCommentText(created.draft, created.id, text);
    });
    onNotice(
      composing.anchor.type === "target"
        ? `Added a comment on the ${composing.anchor.block.kind}.`
        : `Added a comment. Nothing is sent until you submit the review.`
    );
    closeComposer();
  };

  // The rail's own keyboard model: Tab reaches it, Arrow keys walk the blocks, Home and End jump, Enter and Space press the
  // button the browser already knows how to press.
  const railKeys = (event: KeyboardEvent<HTMLDivElement>) => {
    const buttons = [...(railRef.current?.querySelectorAll<HTMLButtonElement>("[data-comment-add]") ?? [])];
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (at === -1) return;
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : step ? at + step : -1;
    if (next < 0 || next >= buttons.length) return;
    event.preventDefault();
    buttons[next].focus();
  };

  // Whether one block's marker is drawn. On a wide screen it is the block the pointer is on, the block the keyboard is on,
  // the block that already holds a comment - the marker is what says the block was commented on - and the block being composed
  // on, so the composer never loses its own control. Anywhere nothing can hover - narrower than the app's own breakpoint, or a
  // device whose primary pointer is coarse and cannot hover - every marker is drawn, because a touch screen has no hover to
  // reveal one with. The stylesheet only draws the consequence: a marker that is not shown is *quiet*, not absent, so it keeps its place in the tab
  // order - Tab lands on one and the focus reveal paints it - and a quiet marker is not a hit target, so a click in the gutter
  // can never press something the owner cannot see.
  const markerShown = (id: string, count: number): boolean =>
    compact || noHover || count > 0 || composing?.blockId === id || pointerBlock === id || focusBlock === id;

  const rail = readOnly ? null : geometry.map((entry) => {
    const block = index.find((candidate) => candidate.id === entry.id);
    if (!block) return null;
    const count = commentsOnBlock(comments, block.id);
    const label = `${blockLabel(block, index, block.text.trim())}`;
    return (
      <button
        aria-label={count === 0 ? `Comment on ${label}` : `Comment on ${label}, ${count} comment${count === 1 ? "" : "s"}`}
        className="comment-rail-button"
        data-comment-add={block.id}
        data-commented={count > 0 ? "true" : undefined}
        data-marker={markerShown(block.id, count) ? "shown" : "quiet"}
        key={block.id}
        onClick={() => open(block)}
        style={{ top: entry.top }}
        type="button"
      >
        {count > 0 ? <span data-comment-count={count}>{count}</span> : <Plus aria-hidden="true" className="size-3.5" />}
      </button>
    );
  });

  // The pointer and the keyboard are tracked on the whole surface, not one block each: the marker lives in the gutter beside
  // its block, so the pointer crosses out of the block's own text on the way to it. Entering any block names that block, and
  // only entering a *block* does: the gutter and the rail are part of the surface and leave the last block's marker up, which
  // is what makes the marker pressable at all. Leaving the surface is what quiets it - for a mouse. A touch or a pen has no
  // leave to give: the pointer is gone the moment the finger lifts, so its last block stays revealed until the owner touches
  // another one, and a tap on a paragraph is the whole gesture that shows its marker.
  const pointer = {
    onPointerOver: (event: PointerEvent<HTMLDivElement>) => {
      const id = blockAt(event.target);
      if (id !== null) setPointerBlock(id);
    },
    onPointerLeave: (event: PointerEvent<HTMLDivElement>) => {
      if (event.pointerType === "mouse") setPointerBlock(null);
    },
    onFocus: (event: FocusEvent<HTMLDivElement>) => {
      const element = event.target;
      if (!(element instanceof HTMLElement)) return;
      const own = element.closest("[data-comment-add]") !== null;
      setFocusBlock(own || element.matches(":focus-visible") ? blockAt(element) : null);
    },
    // A focus that moves inside the surface stays this surface's: the next element's own focus handler names its block.
    onBlur: (event: FocusEvent<HTMLDivElement>) => {
      if (!region.current?.contains(event.relatedTarget as Node | null)) setFocusBlock(null);
    },
  };

  const composerTop = composing ? (geometry.find((entry) => entry.id === composing.blockId) ?? { top: 0, height: 0 }) : undefined;

  return (
    // One item is one surface: a different item remounts this component (its callers key it by the item), so no selection,
    // composer or editor of the previous review can survive the switch.
    <div className="flex flex-col gap-2" data-review-identity={identity} data-review-surface={variant} ref={surface}>
      {meta}
      <div className="comment-surface" data-review-region="" ref={region} {...pointer}>
        <div className="comment-surface-body" ref={bodyBox}>
          {body}
        </div>
        {/* The room the stacked rail needs beyond the body, so the pane grows with its controls (see `reserve`). */}
        {!readOnly && reserve > 0 ? (
          <div aria-hidden="true" className="comment-rail-reserve" data-rail-reserve={reserve} style={{ height: reserve }} />
        ) : null}
        {/* The rail: one control per commentable block, positioned from that block's own rectangle. Outside the body's HTML,
            so the body keeps nothing that can be focused, followed or run. */}
        {readOnly ? null : (
          <div aria-label="Comment on a block of the report" className="comment-rail" data-comment-rail={geometry.length} onKeyDown={railKeys} ref={railRef} role="toolbar">
            {rail}
          </div>
        )}
        {!readOnly && composing && composerTop ? (
          <div className="comment-composer" data-composer={composing.blockId} style={{ top: composerTop.top + composerTop.height }}>
            <p className="flex flex-wrap items-baseline gap-x-1 text-xs">
              <span className="font-medium">{composing.anchor.type === "target" ? "On" : "Quoting"}</span>
              <span className="min-w-0 break-words">{`\u201c${anchorQuote(composing.anchor)}\u201d`}</span>
              <span className="text-muted-foreground">{`(${resolveAnchor(composing.anchor, index).label})`}</span>
            </p>
            <label className="sr-only" htmlFor={`${fieldId}-composer`}>
              Your comment
            </label>
            <Textarea
              autoFocus
              className="max-h-40 min-h-16 resize-none overflow-y-auto"
              data-composer-text=""
              id={`${fieldId}-composer`}
              onChange={(event) => setDraftText(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.stopPropagation();
                  closeComposer();
                }
                if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                  event.preventDefault();
                  saveDraft();
                }
              }}
              rows={2}
              value={draftText}
            />
            <div className="flex flex-wrap items-center gap-2">
              <Button data-composer-save="" disabled={draftText.trim().length === 0 && !composing.fromSelection} onClick={saveDraft} size="sm" type="button">
                Save comment
              </Button>
              <Button data-composer-cancel="" onClick={() => closeComposer()} size="sm" type="button" variant="ghost">
                Cancel
              </Button>
            </div>
          </div>
        ) : null}
      </div>
      <section aria-label="Review comments" className="flex flex-col gap-1.5" data-review-panel="">
        <div className="flex flex-wrap items-center gap-2">
          <h4 className="text-xs font-semibold" data-review-count={comments.length}>
            {comments.length === 0 ? "No comments yet" : `${comments.length} comment${comments.length === 1 ? "" : "s"}`}
          </h4>
          {readOnly ? null : (
            <p className="text-xs text-muted-foreground">
              Select a passage and press its <span aria-hidden="true">+</span>, or press <span aria-hidden="true">+</span> beside
              a block to comment on all of it.
            </p>
          )}
        </div>
        {review.comments.length === 0 ? null : (
          <ol className="flex flex-col gap-2" data-comments={review.comments.length}>
            {comments.map((entry, position) => (
              <li
                className={
                  !pending && entry.resolved.state === "detached"
                    ? "flex flex-col gap-1 rounded-md border border-amber-600/60 bg-amber-500/10 px-2 py-1.5"
                    : "flex flex-col gap-1 rounded-md border border-border px-2 py-1.5"
                }
                data-comment={entry.comment.id}
                data-comment-state={pending ? "pending" : entry.resolved.state}
                key={entry.comment.id}
              >
                <p className="flex flex-wrap items-baseline gap-x-1 text-xs" data-comment-place="">
                  <span className="font-medium">{`${position + 1}.`}</span>
                  {entry.resolved.quote ? (
                    <span className="break-words">{`\u201c${entry.resolved.quote}\u201d`}</span>
                  ) : null}
                  {pending || entry.resolved.label ? (
                    <span className="text-muted-foreground">
                      {`(${pending ? resolveAnchor(entry.comment.anchor, []).label : entry.resolved.label})`}
                    </span>
                  ) : null}
                  {!pending && entry.resolved.note ? (
                    <span className="rounded-full border border-current px-1.5 text-[0.7rem]" data-comment-note="">
                      {entry.resolved.note}
                    </span>
                  ) : null}
                </p>
                {editing === entry.comment.id ? (
                  <>
                    <label className="sr-only" htmlFor={`${fieldId}-edit-${entry.comment.id}`}>
                      {`Comment ${position + 1}`}
                    </label>
                    <Textarea
                      autoFocus
                      className="max-h-40 min-h-16 resize-none overflow-y-auto"
                      data-comment-edit-text={entry.comment.id}
                      id={`${fieldId}-edit-${entry.comment.id}`}
                      onChange={(event) => setEditText(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Escape") {
                          event.stopPropagation();
                          // A canceled edit is not a lost focus: the control it replaced takes it back.
                          restoreFocus.current = editControl(entry.comment.id);
                          setEditing(null);
                        }
                      }}
                      rows={2}
                      value={editText}
                    />
                    {readOnly ? null : (
                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          data-comment-save={entry.comment.id}
                          onClick={() => {
                            changeDraft((current) => setCommentText(current, entry.comment.id, editText));
                            restoreFocus.current = editControl(entry.comment.id);
                            setEditing(null);
                          }}
                          size="sm"
                          type="button"
                        >
                          Save changes
                        </Button>
                        <Button
                          onClick={() => {
                            restoreFocus.current = editControl(entry.comment.id);
                            setEditing(null);
                          }}
                          size="sm"
                          type="button"
                          variant="ghost"
                        >
                          Cancel
                        </Button>
                        <Button
                          data-comment-delete={entry.comment.id}
                          onClick={() => {
                            changeDraft((current) => removeComment(current, entry.comment.id));
                            setEditing(null);
                          }}
                          size="sm"
                          type="button"
                          variant="ghost"
                        >
                          Delete
                        </Button>
                      </div>
                    )}
                  </>
                ) : (
                  <>
                    <p className="whitespace-pre-wrap break-words text-sm" data-comment-text={entry.comment.id}>
                      {entry.comment.text.trim() || <span className="text-muted-foreground">No note yet</span>}
                    </p>
                    {readOnly ? null : (
                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          data-comment-edit={entry.comment.id}
                          onClick={() => {
                            setEditing(entry.comment.id);
                            setEditText(entry.comment.text);
                            setComposing(null);
                          }}
                          size="sm"
                          type="button"
                          variant="ghost"
                        >
                          Edit
                        </Button>
                        {entry.resolved.state === "detached" && reattachTarget(entry.comment.anchor, index) ? (
                          <Button
                            data-comment-reattach={entry.comment.id}
                            onClick={() => {
                              const target = reattachTarget(entry.comment.anchor, index);
                              if (!target) return;
                              changeDraft((current) => setCommentAnchor(current, entry.comment.id, reattached(entry.comment.anchor, target)));
                              onNotice(`Re-attached the comment to ${blockLabel(target, index, target.text.trim())}.`);
                            }}
                            size="sm"
                            type="button"
                            variant="ghost"
                          >
                            Re-attach
                          </Button>
                        ) : null}
                        <Button
                          data-comment-delete={entry.comment.id}
                          onClick={() => changeDraft((current) => removeComment(current, entry.comment.id))}
                          size="sm"
                          type="button"
                          variant="ghost"
                        >
                          Delete
                        </Button>
                      </div>
                    )}
                  </>
                )}
              </li>
            ))}
          </ol>
        )}
      </section>
      {decision ? (
        <div className="sticky bottom-0 z-10 flex flex-col gap-2 border-t border-border bg-card px-1 py-2" data-decision-bar="">
          {!decision.item.choices ? (
            <p className="text-xs text-muted-foreground">
              {composed.comments === 0
                ? "Nothing to send yet: comment on a passage, or write a general note."
                : `${composed.comments} comment${composed.comments === 1 ? "" : "s"} in this review.`}
            </p>
          ) : composed.comments > 0 ? (
            <p className="text-xs text-muted-foreground">
              {`${composed.comments} comment${composed.comments === 1 ? "" : "s"} attached to this decision.`}
            </p>
          ) : null}
          <TaskItemForm
            answerText={composed.text}
            declineBlocked={composed.comments > 0 ? REVIEW_DECLINE_BLOCKED : undefined}
            // Nothing is sent while the report's blocks are still being measured - a comment's place in the answer would be
            // "no longer in the report", which is a false thing to send - but the note field stays usable, so a half-typed
            // sentence is never disabled out from under the owner.
            disabled={disabled}
            item={decision.item}
            onAttemptEnd={decision.onAttemptEnd}
            onAttemptSettled={decision.onAttemptSettled}
            onAttemptStart={decision.onAttemptStart}
            onNotice={onNotice}
            onResponded={decision.onResponded}
            onValueChange={(text) => onDraft((current) => (current.general === text ? current : { ...current, general: text }))}
            submitBlocked={pending}
            taskId={decision.taskId}
            value={draft.general}
            verify={decision.verify}
          />
        </div>
      ) : null}
      {!decision && typeof response === "string" ? (
        <div className="flex flex-col gap-1 rounded-md border border-border px-2 py-1.5" data-review-sent="">
          <p className="flex items-center gap-2 text-xs text-muted-foreground">
            <span className="rounded-full border border-border px-1.5" data-sent-chip="">
              Sent
            </span>
            This review is recorded.
          </p>
          <p className="whitespace-pre-wrap break-words text-sm">{response}</p>
        </div>
      ) : null}
    </div>
  );
}

// The width the app itself calls narrow (`app/globals.css`): the same 47rem the Inbox's reader uses, where the rail's control
// is a 44 px touch target and there is no hover to reveal anything with. There every marker is drawn, because a phone's only
// way to find one is to see it.
const compactQuery = "(max-width: 47rem)";
const compactSnapshot = () => window.matchMedia(compactQuery).matches;
// No server render can know the width, and the prerendered page is not the one the owner gets: the client's own answer
// replaces this on the first commit.
const compactServer = () => false;
function watchCompact(update: () => void) {
  const media = window.matchMedia(compactQuery);
  media.addEventListener("change", update);
  return () => media.removeEventListener("change", update);
}
// A device that cannot hover is the other half of the same fact, and the width does not cover it: a touch tablet is wider than
// 47rem and still has no pointer to reveal a marker with. There every marker is drawn too - the same rule as a phone, for the
// same reason - and the stylesheet's own `@media (hover: none) and (pointer: coarse)` block is the floor under this answer. The
// coarse pointer is the load-bearing half of the query: `(hover: none)` alone is also what a browser with no pointer device at
// all reports, and a desktop is not a touch screen.
const noHoverQuery = "(hover: none) and (pointer: coarse)";
const noHoverSnapshot = () => window.matchMedia(noHoverQuery).matches;
// Unknown before the client's first commit: a device that might hover is treated as one until it says otherwise, which is the
// conservative answer - a marker revealed only by a pointer that does exist is the design, and a touch screen's next paint
// adds the rule above.
const noHoverServer = () => false;
function watchNoHover(update: () => void) {
  const media = window.matchMedia(noHoverQuery);
  media.addEventListener("change", update);
  return () => media.removeEventListener("change", update);
}

// The block a lost comment can be re-attached to, if the report still has a block at that place with that kind: the owner
// gets the place back, and the comment keeps its own words. Nothing is re-pointed silently - this is a control.
function reattachTarget(anchor: CommentAnchor, blocks: readonly IndexedBlock[]): IndexedBlock | undefined {
  const ref = anchorBlock(anchor);
  if (!ref) return undefined;
  return blocks.find((block) => block.kind === ref.kind && samePath(block.path, ref.path) && block.textHash !== ref.textHash);
}

function reattached(anchor: CommentAnchor, block: IndexedBlock): CommentAnchor {
  if (anchor.type === "target") return { type: "target", block: refOf(block), label: anchor.label };
  const quote = anchor.type === "general" ? "" : anchor.quote;
  return { type: "block", block: refOf(block), start: 0, end: quote.length, quote };
}

// The size of one rail control, read from the stylesheet's own custom property so the layout and the buttons cannot disagree:
// a phone's touch target is 44 px (`app/globals.css`), and stacking controls on the desktop's smaller ones would waste space.
// The property is declared in `rem` and in `px`, so both spellings are resolved here.
function railButtonSize(rail: HTMLElement | null): number {
  const value = rail ? getComputedStyle(rail).getPropertyValue("--comment-rail-button").trim() : "";
  const amount = Number.parseFloat(value);
  if (!Number.isFinite(amount) || amount <= 0) return 28;
  if (!value.endsWith("rem")) return amount;
  const root = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
  return amount * (Number.isFinite(root) && root > 0 ? root : 16);
}

// The selector of one comment's own control, so the focus can be handed back to it.
const editControl = (id: string) => `[data-comment-edit="${CSS.escape(id)}"]`;

// A comment card's place, for the surfaces that only need the words.
export function resolvedPlace(anchor: CommentAnchor, blocks: readonly IndexedBlock[]): string {
  return resolveAnchor(anchor, blocks).label;
}

export type { CommentLine, ResolvedAnchor };
