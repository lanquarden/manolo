// The one scroll rule for an unfolding pane: show the newest content, and move nothing else.
//
// A region that carries the marker is scrolled to its end when the disclosure around it opens (or when its own content
// grows). The helper never calls `focus()`, so the keyboard stays on the control the owner used, and a region that is not
// rendered - inside a closed `<details>`, in a hidden panel, or skipped by `content-visibility` - is skipped rather than
// scrolled where nobody can see it. A position the reader moved to is theirs: nothing here writes over it.

export const SCROLL_END = "data-scroll-end";

// Every question `checkVisibility` can answer, so "not rendered" means what a reader would say: `display: none`, a hidden
// ancestor, `visibility: hidden`, and an element its own `content-visibility: auto` is skipping. The default call answers
// only the first two - it leaves `visibility` and `content-visibility` alone - which is why the options are spelled out.
// The `visibilityProperty`/`opacityProperty` names are the current ones and `checkVisibilityCSS`/`checkOpacity` the earlier
// spellings of the same two: a browser honours whichever pair it knows and ignores the other.
const VISIBLE = {
  checkOpacity: true,
  checkVisibilityCSS: true,
  visibilityProperty: true,
  opacityProperty: true,
  contentVisibilityAuto: true,
};

// Whether `node` is content the owner can see. Chrome lays a closed `<details>`'s content out (so `clientHeight` and
// `scrollHeight` still answer) and hides it with `content-visibility`, which is why an ancestor walk is part of the rule
// and not only a size check: a closed disclosure's content must never be scrolled by a rule that runs while it is shut.
export function isRendered(node: HTMLElement): boolean {
  if (node.clientHeight === 0 || node.getClientRects().length === 0) return false;
  if (typeof node.checkVisibility === "function" && !node.checkVisibility(VISIBLE)) return false;
  for (let details = node.closest("details"); details; details = parentDetails(details)) {
    if (details.open) continue;
    const summary = details.querySelector(":scope > summary");
    if (!summary || !summary.contains(node)) return false;
  }
  return true;
}

// The next `<details>` above this one. The walk is written as a loop because a detail can sit inside another detail's
// summary, where `closest` on the parent would find the same element again.
const parentDetails = (details: HTMLDetailsElement): HTMLDetailsElement | null =>
  details.parentElement?.closest("details") ?? null;

// The positions a reader moved to, per pane, and what this rule last wrote to each. `scroll` does not bubble, but it does
// capture, so one document listener sees every marked pane's movement - including a pane this rule has never written to. That
// is what makes "do not overwrite the reader" decidable rather than a guess: an unfold may put a pane at its end, but not a
// pane the reader is holding. Their position stays theirs until they scroll back to the end themselves, at which point
// following the newest content is what they asked for again.
const readerMoved = new WeakSet<HTMLElement>();
const ruleWrote = new WeakMap<HTMLElement, number>();
const atEnd = (node: HTMLElement) => node.scrollTop + node.clientHeight >= node.scrollHeight - 2;

if (typeof document !== "undefined") {
  document.addEventListener("scroll", (event) => {
    const node = event.target;
    if (!(node instanceof HTMLElement) || !node.hasAttribute(SCROLL_END)) return;
    const written = ruleWrote.get(node);
    // Our own write, arriving as the scroll event browsers fire for it: not the reader's.
    if (written !== undefined && Math.abs(node.scrollTop - written) <= 1) {
      ruleWrote.delete(node);
      return;
    }
    if (atEnd(node)) readerMoved.delete(node);
    else readerMoved.add(node);
  }, true);
}

// The disclosure a marked pane belongs to: the nearest `<details>` whose *content* it is, stopping at `root`. A pane inside a
// summary belongs to whatever holds that summary, not to the disclosure it labels - a line's thinking trace sits in the
// line's summary, so unfolding the Execution pane around it must still reach the trace's end, while a row's output pane
// (the row's content) is the row's own and is not the line's to move.
function owner(node: HTMLElement, root: HTMLElement): HTMLElement | null {
  for (let details = node.parentElement?.closest("details"); details; details = parentDetails(details)) {
    if (details === root) return root;
    const summary = details.querySelector(":scope > summary");
    if (summary && summary.contains(node)) continue;
    return details;
  }
  return null;
}

// Scroll every marked pane `root` owns to its end, and report the positions this call wrote. "Owns" is the scoping rule: a
// pane inside a nested disclosure belongs to that disclosure, so a line unfolding must not re-scroll a row's output that the
// owner opened, read and left somewhere. The report is what lets a second pass repeat only a write nobody has moved since.
export function scrollEnd(root: ParentNode | null | undefined): Map<HTMLElement, number> {
  const written = new Map<HTMLElement, number>();
  if (!root) return written;
  // The browser hands this a `<details>`; a caller may hand a plain container (a test), and then every marked pane in it
  // belongs to it.
  const scope = (root as Node).nodeType === 1 ? (root as HTMLElement) : null;
  for (const node of root.querySelectorAll<HTMLElement>(`[${SCROLL_END}]`)) {
    if (scope && owner(node, scope) !== scope) continue;
    // A pane the reader is holding is not put back at its end: the disclosure opening is not permission to override them.
    if (readerMoved.has(node)) continue;
    if (!isRendered(node)) continue;
    node.scrollTop = node.scrollHeight;
    ruleWrote.set(node, node.scrollTop);
    written.set(node, node.scrollTop);
  }
  return written;
}

// Unfolding a disclosure lays its content out in the same frame, and a browser may report the old box until the next one.
// Scroll now and once more after layout, so the newest content is at the end whichever instant the browser settles on - but
// only for the panes this rule left where it put them. A reader who scrolled in between chose that position, and the second
// pass must not take it back by writing the end over it.
export function scrollEndSoon(root: HTMLElement): void {
  const written = scrollEnd(root);
  if (typeof requestAnimationFrame !== "function" || written.size === 0) return;
  requestAnimationFrame(() => {
    for (const [node, top] of written) {
      if (Math.abs(node.scrollTop - top) > 1) continue;
      if (readerMoved.has(node)) continue;
      if (!isRendered(node)) continue;
      node.scrollTop = node.scrollHeight;
      ruleWrote.set(node, node.scrollTop);
    }
  });
}
