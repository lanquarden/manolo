"use client";

// The review of one Task report: its text, its mockup (passed as children), and the numbered notes on quoted passages.
//
// What can be quoted is exactly what this workspace drew as text: the report's own paragraph, and the text blocks of the
// preview the Task sent. Each of those is one element carrying an inert `data-review-block` id - added by this file for the
// report and by `mockup-preview.tsx` for the preview's blocks - and a quote is an offset range inside one of them. Nothing
// is read from the preview's payload and nothing is made interactive: the figure stays a picture of a layout, and every
// control this file draws is a sibling of it, outside the figure and outside the frame.
//
// The measurement is deliberately narrow. A selection that starts in one block and ends in another, or in a block this
// build did not mark, is not a quote: the owner's ordinary general note is the way to talk about anything else (a diagram,
// a picture, two paragraphs at once). Offsets are taken from the block's own text, so no unrelated text on the page can
// leak into a quote, and the covered characters are re-read from the block when the button is pressed - a selection made
// before a re-read draws different text is refused rather than trusted.
//
// The controls are ordinary buttons, so they are usable from the keyboard: Tab reaches them, and "Quote the report text"
// quotes the whole report without any selection at all. The report's own paragraph is focusable so the text can be reached
// and read from the keyboard, but a *selection* still needs the platform's own text selection - in Chromium, caret browsing -
// so nothing here claims a keyboard selection works where the browser does not offer one. The preview is not focusable: it
// stays a picture nothing can operate.

import { useEffect, useId, useRef } from "react";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import type { InboxBodyTarget } from "@/features/inbox/inbox-body";
import {
  addQuoteNote,
  addTargetNote,
  blockLocation,
  boundQuote,
  measureSelection,
  removeNote,
  REVIEW_INPUT_LIMIT,
  setNoteText,
  type ReviewDraft,
  type ReviewQuote,
} from "@/features/inbox/review";

const BLOCK_ATTRIBUTE = "data-review-block";
const REPORT_BLOCK = "report";
const NOTES_HELP = "Select text in the report, its formatted text or its preview, then quote it to add a numbered note.";
// Declining is the owner's explicit "nothing to send". A numbered note is text the same route would discard, so the
// Decline control names it instead of taking the notes down with the decline.
export const REVIEW_DECLINE_BLOCKED =
  "This report has numbered notes. Send them as the review, or remove them, before declining.";

function blockOf(node: Node | null, region: HTMLElement): HTMLElement | undefined {
  // The node has to be this review's before anything is read from it. A block id names a place inside one item, so a
  // selection in another report (whose text can be word for word the same) would otherwise be found first and quoted here.
  if (!node || !region.contains(node)) return undefined;
  let element = node.nodeType === 1 ? (node as HTMLElement) : node.parentElement;
  // Climbing stops at the region: a block at or above it is not a block of this item.
  while (element && element !== region) {
    if (element.hasAttribute(BLOCK_ATTRIBUTE)) return element;
    element = element.parentElement;
  }
  return undefined;
}

// The quote the browser's own selection currently covers, when it is one block of this item.
function readQuote(region: HTMLElement | null): ReviewQuote | undefined {
  if (!region) return undefined;
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return undefined;
  const range = selection.getRangeAt(0);
  const block = blockOf(range.startContainer, region);
  // One block only: a selection whose two ends are not inside the same block is not a quote of either of them.
  if (!block || !block.contains(range.endContainer)) return undefined;
  const blockId = block.getAttribute(BLOCK_ATTRIBUTE);
  const text = block.textContent ?? "";
  if (!blockId) return undefined;
  const prefix = range.cloneRange();
  prefix.selectNodeContents(block);
  prefix.setEnd(range.startContainer, range.startOffset);
  const start = prefix.toString().length;
  prefix.setEnd(range.endContainer, range.endOffset);
  const end = prefix.toString().length;
  const measured = measureSelection(text, start, end);
  return measured ? { blockId, ...measured } : undefined;
}

export type ReportReviewProps = {
  draft: ReviewDraft;
  // The item this review belongs to. A different item is a different review, so a selection made about the previous one is
  // dropped rather than offered against this one.
  identity: string;
  // The report's own text. It is drawn here because its block id belongs here; nothing about it is editable.
  prompt: string;
  // The item's mockup and its optional rich body, drawn inside the same region so a selection in them can be quoted.
  children?: ReactNode;
  // The whole pictures and diagrams of that body, each with the label the Task wrote and the id the renderer minted. They are
  // offered as one control each, outside the body: the body itself is never made clickable.
  targets?: readonly InboxBodyTarget[];
  disabled?: boolean;
  onDraft: (change: (current: ReviewDraft) => ReviewDraft) => void;
  onNotice: (message: string) => void;
};

export function ReportReview({ draft, identity, prompt, children, targets = [], disabled = false, onDraft, onNotice }: ReportReviewProps) {
  const region = useRef<HTMLDivElement | null>(null);
  const fieldId = useId();
  const reportBlock = useRef<HTMLParagraphElement | null>(null);
  // Keep the last quotable selection through a collapse so pressing a control can still use it. A non-collapsed
  // selection replaces it (with undefined when unquotable), and moving to another item clears it.
  const picked = useRef<ReviewQuote | undefined>(undefined);

  useEffect(() => {
    const onSelectionChange = () => {
      const selection = window.getSelection();
      // A collapsed selection is what a control's own press leaves behind, so it keeps the quote made a moment ago. Every
      // other selection replaces it - including one this review cannot quote, which must retire the previous quote rather
      // than leave it armed behind an unsupported selection.
      if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return;
      picked.current = readQuote(region.current);
    };
    document.addEventListener("selectionchange", onSelectionChange);
    return () => document.removeEventListener("selectionchange", onSelectionChange);
  }, []);

  // Another item in the same position is another review: nothing about the previous item's selection may survive the switch.
  useEffect(() => {
    picked.current = undefined;
  }, [identity]);

  const quote = (selection: ReviewQuote | undefined, source: string) => {
    if (!selection) {
      onNotice(`${NOTES_HELP} Only one block at a time can be quoted.`);
      return;
    }
    // The block's text now, not the text the selection was measured against: a re-read may have redrawn the same place
    // with different words, and quoting characters that are no longer on screen would be a lie about what the Task sent.
    const block = region.current?.querySelector(`[${BLOCK_ATTRIBUTE}="${selection.blockId}"]`);
    const current = block?.textContent?.slice(selection.start, selection.end);
    if (!block || current !== selection.quote) {
      onNotice(`That ${source} text changed on screen. Select it again to quote it.`);
      return;
    }
    // A rich body block can be longer than the whole answer budget. The note carries a bounded excerpt of it and says so,
    // rather than making the review unsendable on its own or cutting the passage silently.
    const bounded = boundQuote(selection);
    onDraft((draftNow) => addQuoteNote(draftNow, selection));
    picked.current = undefined;
    window.getSelection()?.removeAllRanges();
    onNotice(
      bounded.excerpt
        ? `Quoted the first ${bounded.quote.length - 1} characters of the passage as an excerpt. Add what you want changed, or remove the note.`
        : `Quoted “${selection.quote}”. Add what you want changed, or remove the note.`
    );
  };

  // A whole picture or diagram is one control of its own: a target the body only labels, never a thing inside it to press.
  const noteTarget = (target: InboxBodyTarget) => {
    const bounded = boundQuote({ blockId: target.blockId, start: 0, end: target.label.length, quote: target.label });
    onDraft((draftNow) => addTargetNote(draftNow, target.blockId, target.label));
    onNotice(
      bounded.excerpt
        ? `Added an excerpt of the ${target.kind} as a numbered note.`
        : `Added a note about the ${target.kind} “${target.label}”.`
    );
  };

  const quoteSelection = () => {
    const selection = window.getSelection();
    const live = readQuote(region.current);
    if (live) {
      quote(live, "selected");
      return;
    }
    // A control's own press collapses the selection before this handler runs, and the quote made a moment ago is the quote
    // the owner means. A selection that is still there and is not one block of this report is not that: it is refused,
    // never replaced by the previous quote, whatever the asynchronous `selectionchange` has had time to record.
    const collapsed = !selection || selection.rangeCount === 0 || selection.isCollapsed;
    if (collapsed) quote(picked.current, "selected");
    else quote(undefined, "selected");
  };

  const quoteReport = () => {
    const block = reportBlock.current;
    const text = block?.textContent ?? "";
    const measured = measureSelection(text, 0, text.length);
    quote(measured ? { blockId: REPORT_BLOCK, ...measured } : undefined, "report");
  };

  return (
    <div className="flex flex-col gap-2" data-review-region="" ref={region}>
      <p
        className="whitespace-pre-wrap break-words rounded-sm text-sm outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
        data-review-block={REPORT_BLOCK}
        ref={reportBlock}
        tabIndex={0}
      >
        {prompt}
      </p>
      {children}
      <div className="flex flex-col gap-1.5">
        <div className="flex flex-wrap items-center gap-2">
          <Button disabled={disabled} onClick={quoteSelection} size="sm" type="button" variant="outline">
            Quote selection
          </Button>
          <Button disabled={disabled} onClick={quoteReport} size="sm" type="button" variant="outline">
            Quote the report text
          </Button>
        </div>
        {targets.length === 0 ? null : (
          <div className="flex flex-wrap items-center gap-2" data-review-targets={targets.length}>
            {targets.map((target) => (
              <Button
                disabled={disabled}
                key={target.blockId}
                onClick={() => noteTarget(target)}
                size="sm"
                type="button"
                variant="outline"
              >
                {`Note the ${target.kind}: ${target.label.length > 60 ? `${target.label.slice(0, 59)}…` : target.label}`}
              </Button>
            ))}
          </div>
        )}
        <p className="text-xs text-muted-foreground">{NOTES_HELP}</p>
        {draft.notes.length === 0 ? null : (
          <ol className="flex flex-col gap-2" data-review-notes={draft.notes.length}>
            {draft.notes.map((note, index) => (
              <li
                className="flex flex-col gap-1 rounded-md border border-border px-2 py-1.5"
                data-review-note={note.id}
                key={note.id}
              >
                <p className="flex flex-wrap items-baseline gap-x-1 text-xs">
                  <span className="font-medium">{`${index + 1}.`}</span>
                  {note.quote ? (
                    <>
                      <span className="break-words">{`“${note.quote.quote}”`}</span>
                      <span className="text-muted-foreground">{`(${blockLocation(note.quote.blockId)})`}</span>
                    </>
                  ) : (
                    <span className="text-muted-foreground">No quote</span>
                  )}
                </p>
                <label className="sr-only" htmlFor={`${fieldId}-${note.id}`}>
                  {`Note ${index + 1}`}
                </label>
                <Textarea
                  aria-describedby={`${fieldId}-help`}
                  className="max-h-40 min-h-16 resize-none overflow-y-auto"
                  data-review-note-text={note.id}
                  disabled={disabled}
                  id={`${fieldId}-${note.id}`}
                  maxLength={REVIEW_INPUT_LIMIT}
                  onChange={(event) => {
                    const text = event.target.value;
                    onDraft((draftNow) => setNoteText(draftNow, note.id, text));
                  }}
                  rows={2}
                  value={note.text}
                />
                <div>
                  <Button
                    disabled={disabled}
                    onClick={() => onDraft((draftNow) => removeNote(draftNow, note.id))}
                    size="sm"
                    type="button"
                    variant="ghost"
                  >
                    {`Remove note ${index + 1}`}
                  </Button>
                </div>
              </li>
            ))}
          </ol>
        )}
        <p className="sr-only" id={`${fieldId}-help`}>
          {`Notes are numbered in the order they are sent, after the review note. The whole review is at most ${REVIEW_INPUT_LIMIT} characters.`}
        </p>
      </div>
    </div>
  );
}
