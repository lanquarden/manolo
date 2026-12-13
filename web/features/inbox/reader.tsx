"use client";

// The Inbox as a queue and a reading pane.
//
// Desktop (48rem and wider) is two panes: a compact queue of everything waiting - one list, unanswered first and oldest first,
// with the row's kind as a chip and the rows the owner already resolved in a collapsed group at the bottom - and the selected
// item in a reading pane.
//
// Narrower than that it is two screens of the *same* component: the full-width queue, and the reader with a leading "← Queue"
// as its first focusable control. Going back restores the queue's scroll position and the row's focus, which is why this is
// state and not a route: the static export has no router, and a person who came back wants the row they left.
//
// Selecting a row issues no read: the panel reads because a commit said so (`features/workspace/events.ts`), never because the
// owner looked at something else.

import { ArrowLeft, FileText, MessageCircleQuestion } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, ReactNode } from "react";
import { Button } from "@/components/ui/button";
import {
  ageLabel, defaultQueueKey, isOpen, orderQueue, resolvedAt, resolvedCards, type InboxCard, type InboxCards,
} from "@/features/inbox/model";
import { formatTime, type TaskItemStatus } from "@/features/tasks/model";
import { fencedLabel } from "@/features/tasks/offer";

// The state a row reports once it is no longer open: the word the row itself carries - a Chat question the question store
// answered or declined, and a Task item the ledger recorded an answer, a decline or a cancellation for. It is never inferred
// from the row's absence from the open list: an absent row is an absent row.
export const CARD_STATE: Record<TaskItemStatus, string> = {
  open: "Awaiting a response",
  answered: "Answered",
  declined: "Declined",
  cancelled: "Cancelled",
  fenced: "Set aside",
};

export const kindLabel = (card: InboxCard): string =>
  card.source === "chat" ? "Chat question" : card.kind === "question" ? "Task question" : "Task report";

// When a row is dated, and *what* that date is. An open row is dated by when it was asked. A resolved row is dated by the
// response its own store recorded - and a row whose store recorded none (a Chat question's) is dated by nothing, or, when it
// has an ask time at all, by that time saying `asked`: the one thing it actually is, never a resolution time it does not have
// and never a bare age a reader would take for one.
type RowStamp = { when: string; label?: "asked" };
function rowStamp(card: InboxCard): RowStamp | undefined {
  if (isOpen(card)) return card.createdAt ? { when: card.createdAt } : undefined;
  const resolved = resolvedAt(card);
  if (resolved !== undefined) return { when: resolved };
  return card.createdAt ? { when: card.createdAt, label: "asked" } : undefined;
}

const ROW_CLASS =
  "flex w-full flex-col gap-0.5 rounded-md border border-transparent px-2 py-1.5 text-left text-sm outline-none " +
  "hover:border-border focus-visible:ring-[3px] focus-visible:ring-ring/50";
const ROW_ACTIVE_CLASS = "border-border bg-secondary";

// Match the app's breakpoint (`app/globals.css`): below it the Inbox is two screens, not two panes.
const narrowQuery = "(max-width: 47rem)";

export function InboxReader({
  cards,
  notes,
  renderItem,
  empty,
  target,
  ready = true,
}: {
  cards: InboxCards;
  // The agent notes, drawn under the queue: they are a list, not a queue item, and they never open a reader.
  notes?: ReactNode;
  // The reading pane for one row. Drawn only for the selected item, which is what keeps a body read tied to one item.
  renderItem: (card: InboxCard) => ReactNode;
  empty?: ReactNode;
  // The card a deep link named (`/?inbox=task:<taskId>`). It is opened and highlighted when it is here, and named honestly as
  // missing when it is not; the URL is only ever a key, never a card, so nothing is invented from it.
  target?: string;
  // Whether the Inbox has been read. A link is answered once a read can speak: before that, "not here" would be a guess.
  ready?: boolean;
}) {
  const [narrow, setNarrow] = useState(false);
  const queue = useRef<HTMLElement | null>(null);
  const rows = useRef(new Map<string, HTMLButtonElement | null>());
  const backButton = useRef<HTMLButtonElement | null>(null);
  // The row the owner pressed, kept apart from the row the link names. `selected` used to be seeded from the link once and
  // could never be unsaid, so a link that went away - the address back at `/`, another Task, another entry - left its row
  // selected: the reading pane went on showing a row the address bar no longer named, and on a phone it stayed open instead of
  // handing the queue back. A manual pick is the owner's own answer and outlives the link; the link's row does not.
  const [picked, setPicked] = useState<string | undefined>(undefined);
  // Narrow only: the owner has come back to the queue on purpose, so nothing is selected until they pick a row again.
  const [returned, setReturned] = useState(false);
  // The Resolved group's disclosure. It is state rather than the `<details>` element's own, because on a phone the queue is
  // unmounted while a row is read: a native disclosure would come back closed, and the row the owner returned to would be
  // hidden inside it - unfocusable, and out of reach of the focus this reader hands back.
  const [resolvedExpanded, setResolvedExpanded] = useState(false);
  const pendingReturn = useRef(false);
  const savedScroll = useRef(0);
  const savedRow = useRef<string | undefined>(undefined);
  // The link this reader arrived with, and whether the owner has answered it themselves (by picking a row or going back to the
  // queue). Both are refs and state rather than effects: the answer to a link is a *derivation* of the cards this reader was
  // handed, the read's own state and the owner's actions - never a second copy of the selection that an effect has to keep in
  // step with them.
  const linked = useRef(target !== undefined);
  const [answered, setAnswered] = useState(false);
  // What this reader shows: the owner's own press once they have made one, and until then the row the address bar names
  // *now* - so a link that is cleared stops naming anything, and the queue's own default takes over again.
  const selected = answered ? picked : target;

  useEffect(() => {
    const media = window.matchMedia(narrowQuery);
    const update = () => setNarrow(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);

  const ordered = useMemo(() => orderQueue(cards), [cards]);
  const resolved = useMemo(() => resolvedCards(cards), [cards]);
  const fallback = useMemo(() => defaultQueueKey(cards), [cards]);
  // Every row the queue can show, open or resolved. A row that left the open list (answered elsewhere) is not a selection any
  // more - the queue's own default takes over - but a row the owner already resolved is still a row they can open and read:
  // the Resolved group is collapsed by default, not sealed, and a resolved item's text is the thing a person comes back for.
  const known = useMemo(
    () => new Map([...ordered, ...resolved].map((card) => [card.key, card])),
    [ordered, resolved],
  );
  const selectedCard = selected ? known.get(selected) : undefined;
  // A link is answered from what this reader was handed: the row it names is selected (so it is the queue's current row and
  // the reading pane's), and a resolved one opens the disclosure it lives behind. A key this Inbox does not hold - once a read
  // has actually answered, so that "not here" is never a guess made while the read is still in flight - is the reading pane's
  // own sentence, and nothing is drawn from the key: not even the queue's default row, which would be a card the owner never
  // asked for standing in for the one they did. Picking a new row, or going back to the queue, is the owner answering the link
  // themselves: from then on the link says nothing more about this reader.
  const linkedKey = answered ? undefined : target;
  const missing = linkedKey !== undefined && ready && !known.has(linkedKey) ? linkedKey : undefined;
  const active = narrow
    ? (returned ? undefined : selectedCard)
    : (missing !== undefined ? undefined : (selectedCard ?? (fallback ? known.get(fallback) : undefined)));
  const activeKey = active?.key;
  const linkedResolved = linkedKey !== undefined && selectedCard !== undefined && !isOpen(selectedCard);
  const resolvedOpen = resolvedExpanded;

  // A link to a row behind the Resolved group opens that group - it has to, or the row it names is not on the screen it
  // named - but only once, and only as the disclosure's own state: the owner can close the group again, and it stays closed.
  // The earlier `resolvedExpanded || linkedResolved` made the open a *derivation* of the link, so it was re-applied whenever the
  // element remounted - a phone unmounts the queue while a row is read - and a group the owner had already closed came back,
  // with the DOM and the state drifting apart.
  const forcedResolved = useRef(false);
  useEffect(() => {
    if (forcedResolved.current || !linkedResolved) return;
    forcedResolved.current = true;
    setResolvedExpanded(true);
  }, [linkedResolved]);

  const select = useCallback((key: string | undefined) => {
    setAnswered(true);
    // The owner has answered the link themselves. From here on the link says nothing about this reader - including the one
    // thing it says about a phone, which is that the focus must not move to the reader's own first control.
    linked.current = false;
    if (key === undefined) {
      // Going back: the queue is not on screen, so what to return to is what was recorded when the row was pressed.
      pendingReturn.current = true;
      setReturned(true);
      setPicked(undefined);
      return;
    }
    savedScroll.current = queue.current?.scrollTop ?? savedScroll.current;
    savedRow.current = key;
    setReturned(false);
    setPicked(key);
  }, []);

  // Coming back to the queue restores what the owner left: the scroll position they were at and the row they pressed. The
  // selected row is the one to return to, and it is looked up rather than remembered as a node.
  useEffect(() => {
    if (activeKey !== undefined || !pendingReturn.current) return;
    pendingReturn.current = false;
    const node = queue.current;
    // The focus comes first and does not scroll: focusing a row scrolls it to the nearest edge, which would move the queue
    // away from the position the owner left. The position is restored after it, so both are exactly what they were.
    const row = savedRow.current ? rows.current.get(savedRow.current) : undefined;
    row?.focus({ preventScroll: true });
    if (node) node.scrollTop = savedScroll.current;
  }, [activeKey]);

  // Bringing a linked row into view is a scroll, not a focus: `block: "nearest"` moves the queue as little as it can. The
  // row is looked up here rather than rendered from the key, so a row the disclosure has just opened is found by the same
  // read as any other.
  useEffect(() => {
    if (linkedKey === undefined || activeKey !== linkedKey) return;
    rows.current.get(linkedKey)?.scrollIntoView({ block: "nearest" });
  }, [activeKey, linkedKey, resolvedOpen]);

  // Opening a row on a phone is a screen change: the reader's first control is where the focus belongs, and it is also the
  // way back. Desktop keeps the focus where the owner put it, on the row or in the reader. A row a *link* opened is the one
  // case that does not take the focus: arriving on a linked page must not move the owner's focus at all.
  //
  // The link's flag is therefore *consumed* here and cleared here, never by a wide viewport: the first run of this effect
  // happens while `narrow` is still its initial `false` (the media query's answer lands a commit later), so clearing it on the
  // wide path threw the link's one fact away before the narrow run could read it - and a deep link on a phone focused the
  // Back button, a control the owner never pressed. A wide viewport has nothing to do here; it is not an answer to the link.
  useEffect(() => {
    if (!narrow) return;
    if (activeKey === undefined) return;
    if (linked.current) {
      linked.current = false;
      return;
    }
    backButton.current?.focus();
  }, [activeKey, narrow]);

  const rowKeys = (event: KeyboardEvent<HTMLElement>) => {
    const buttons = [...(queue.current?.querySelectorAll<HTMLButtonElement>("[data-queue-row]") ?? [])];
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (at === -1) return;
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : step ? at + step : -1;
    if (next < 0 || next >= buttons.length) return;
    event.preventDefault();
    buttons[next].focus();
  };

  const row = (card: InboxCard) => {
    const current = card.key === activeKey;
    const Icon = card.source === "chat" || card.kind === "question" ? MessageCircleQuestion : FileText;
    // When the row is dated is `rowStamp`'s own answer; what is left here is drawing it. The relative age is what the row
    // shows and the exact time is its `title`, because a resolved list is read for "what happened, when" and a sentence like
    // "3d" cannot be checked against a clock.
    const stamp = rowStamp(card);
    const age = ageLabel(stamp?.when);
    const exact = formatTime(stamp?.when);
    return (
      <li key={card.key}>
        <button
          aria-current={current ? "true" : undefined}
          className={`${ROW_CLASS} ${current ? ROW_ACTIVE_CLASS : ""}`}
          data-card={card.key}
          data-kind={card.kind}
          data-queue-row={card.key}
          data-source={card.source}
          data-state={card.status}
          onClick={() => select(card.key)}
          ref={(element) => {
            rows.current.set(card.key, element);
          }}
          type="button"
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <Icon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1 truncate font-medium">{card.title}</span>
            {age ? (
              <time
                className="shrink-0 text-xs text-muted-foreground"
                data-when=""
                data-when-label={stamp?.label}
                dateTime={stamp?.when}
                title={stamp?.label && exact ? `${stamp.label} ${exact}` : exact || undefined}
              >
                {stamp?.label ? `${stamp.label} ${age}` : age}
              </time>
            ) : null}
          </span>
          <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
            <span className="rounded-full border border-border px-1.5" data-kind-chip="">
              {kindLabel(card)}
            </span>
            <span className="min-w-0 truncate">
              {[
                card.source === "task" ? card.taskTitle ?? "Task" : "Asked in Chat",
                isOpen(card) ? "" : card.status === "fenced" ? fencedLabel(card.supersededBy) : CARD_STATE[card.status],
              ]
                .filter(Boolean)
                .join(" · ")}
            </span>
          </span>
        </button>
      </li>
    );
  };

  return (
    <div className="flex min-h-0 flex-1 gap-3" data-inbox-reader="" data-layout={narrow ? "narrow" : "wide"}>
      {!narrow || (activeKey === undefined && missing === undefined) ? (
        <nav
          aria-label="Inbox queue"
          className={`flex min-h-0 flex-col gap-2 overflow-y-auto ${narrow ? "w-full" : "w-[340px] shrink-0 border-r border-border pr-2"}`}
          data-inbox-queue=""
          onKeyDown={rowKeys}
          ref={queue}
        >
          {ordered.length === 0 ? (
            empty === "" ? null : <p className="text-xs text-muted-foreground">{empty ?? "Nothing is waiting for a response."}</p>
          ) : (
            <ul className="flex flex-col gap-1" data-queue="">
              {ordered.map(row)}
            </ul>
          )}
          {resolved.length === 0 ? null : (
            <details
              className="rounded-md border border-border px-2 py-1.5"
              data-resolved=""
              data-resolved-count={resolved.length}
              onToggle={(event) => setResolvedExpanded(event.currentTarget.open)}
              open={resolvedOpen}
            >
              <summary className="cursor-pointer text-xs font-medium">
                {`Resolved (${resolved.length})`}
              </summary>
              {/* The rows the owner already dealt with, under the ones still waiting: each one says what it was, when it was
                  answered and how it ended, and its exact time is the row's own `title`. */}
              <ul className="mt-1 flex flex-col gap-1" data-resolved-rows="">
                {resolved.map(row)}
              </ul>
            </details>
          )}
          {notes}
        </nav>
      ) : null}
      {narrow && activeKey === undefined && missing === undefined ? null : (
        <div
          className="flex min-w-0 flex-1 flex-col gap-2 overflow-y-auto"
          data-reader-pane=""
          onKeyDown={(event) => {
            // Escape leaves the reader only when nothing inside it is being written: a composer or an editor handles Escape
            // itself and stops it there.
            if (event.key !== "Escape" || !narrow) return;
            event.preventDefault();
            select(undefined);
          }}
        >
          {narrow ? (
            <div>
              <Button data-queue-back="" onClick={() => select(undefined)} ref={backButton} size="sm" type="button" variant="ghost">
                <ArrowLeft aria-hidden="true" />
                <span>Queue</span>
              </Button>
            </div>
          ) : null}
          {active ? (
            renderItem(active)
          ) : missing !== undefined ? (
            // The one honest thing to say about a key this Inbox does not hold. Nothing is drawn from the key: no row, no
            // title, no guessed kind - a link to something that is gone is a fact, not a card.
            <p className="text-sm text-muted-foreground" data-inbox-missing="" role="status">
              That item is not available in this Inbox. It may have been resolved elsewhere, or it may not be part of this
              workspace.
            </p>
          ) : target !== undefined && !answered && !ready ? (
            // A link, and no read yet: saying "select a row" would be the panel claiming an answer it does not have.
            null
          ) : (
            <p className="text-sm text-muted-foreground">Select a row to read it.</p>
          )}
          {narrow && active ? (
            <div>
              <Button onClick={() => select(undefined)} size="sm" type="button" variant="outline">
                <ArrowLeft aria-hidden="true" />
                <span>Queue</span>
              </Button>
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}
