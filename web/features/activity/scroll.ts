// The one scroll rule for an unfolding pane: show the newest content, and move nothing else.
//
// A region that carries the marker is scrolled to its end when the disclosure around it opens (or when its own content
// grows). The helper never calls `focus()`, so the keyboard stays on the control the owner used, and a region that is not
// rendered - inside a closed `<details>`, or in a hidden panel - is skipped rather than scrolled where nobody can see it.

export const SCROLL_END = "data-scroll-end";

// Whether `node` is content the owner can see. Chrome lays a closed `<details>`'s content out (so `clientHeight` and
// `scrollHeight` still answer) and hides it with `content-visibility`, which is why an ancestor walk is part of the rule
// and not only a size check: a closed disclosure's content must never be scrolled by a rule that runs while it is shut.
export function isRendered(node: HTMLElement): boolean {
  if (node.clientHeight === 0 || node.getClientRects().length === 0) return false;
  // `checkVisibility` covers `display: none`, `visibility: hidden` and `content-visibility: hidden` where the browser
  // implements it; the ancestor walk below is the same answer for the one case that matters most and is UA-style proof.
  if (typeof node.checkVisibility === "function" && !node.checkVisibility()) return false;
  for (let details = node.closest("details"); details; details = details.parentElement?.closest("details") ?? null) {
    if (details.open) continue;
    const summary = details.querySelector(":scope > summary");
    if (!summary || !summary.contains(node)) return false;
  }
  return true;
}

export function scrollEnd(root: ParentNode | null | undefined): void {
  if (!root) return;
  for (const node of root.querySelectorAll<HTMLElement>(`[${SCROLL_END}]`)) {
    if (!isRendered(node)) continue;
    node.scrollTop = node.scrollHeight;
  }
}

// Unfolding a disclosure lays its content out in the same frame, and a browser may report the old box until the next one.
// Scroll now and once more after layout, so the newest content is at the end whichever instant the browser settles on.
export function scrollEndSoon(root: HTMLElement): void {
  scrollEnd(root);
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => scrollEnd(root));
}
