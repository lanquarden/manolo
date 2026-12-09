// The one scroll rule's own checks: what counts as rendered, which pane a disclosure owns, and which positions this rule may
// write.
//
// These are the rules a reader feels. A pane that is `visibility: hidden`, or that `content-visibility: auto` is skipping, is
// not on screen; scrolling it is a write nobody can see, and on a long page it is work done for every unfold
// (`checkVisibility` answers neither question by default). A pane inside a nested disclosure belongs to that disclosure, so a
// line unfolding does not re-scroll the output of a row the owner opened and left somewhere - and the second layout pass
// exists to finish one scroll, not to overrule a reader who moved in between.
//
// The elements are fakes, because what matters is the decision: which question was asked, which pane was written, and whether
// a second write happened at all.

import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { isRendered, scrollEnd, scrollEndSoon } from "./scroll.ts";

// A scrollable pane: it has layout and it can be seen. `parentElement` is wired by `inside()`.
function pane({ top = 0, height = 10, scroll = 100, visible = true, rectangles = 1 } = {}) {
  const node = {
    clientHeight: height,
    scrollHeight: scroll,
    scrollTop: top,
    visibilityAsked: [],
    parentElement: null,
    getClientRects: () => Array.from({ length: rectangles }, () => ({})),
    checkVisibility(options) {
      node.visibilityAsked.push(options);
      return visible;
    },
    closest: () => null,
  };
  return node;
}

// The scroll position answers with the last value written, so a second pass can be told apart from the first one.
function measure(node, top) {
  return Object.defineProperty(node, "scrollTop", {
    configurable: true,
    get: () => top.value,
    set: (value) => { top.value = value; },
  });
}

// A pane sitting in `element`'s content: walking up from it finds that element first, as `closest` would.
const inside = (node, element) => Object.assign(node, { parentElement: { closest: () => element }, closest: () => element });

// A disclosure the walk can recognise: `open` for whether it is unfolded, `holds` for whether a pane is in its summary (which
// stays visible when it is shut) rather than in its content, and `nodes` for what `querySelectorAll` answers.
const disclosure = ({ open = true, holds = () => false, nodes = () => [], above = null } = {}) => {
  const element = {
    nodeType: 1,
    open,
    querySelectorAll: () => nodes(),
    querySelector: (selector) => (selector === ":scope > summary" ? { contains: (node) => holds(node) } : null),
    parentElement: above === null ? null : { closest: () => above },
  };
  return element;
};

let frames;
beforeEach(() => {
  frames = [];
  Object.defineProperty(globalThis, "requestAnimationFrame", {
    configurable: true,
    writable: true,
    value: (callback) => { frames.push(callback); return frames.length; },
  });
});
afterEach(() => { Object.defineProperty(globalThis, "requestAnimationFrame", { configurable: true, writable: true, value: undefined }); });

test("visibility is asked in full: a hidden pane or one content-visibility is skipping is not rendered", () => {
  const seen = pane();
  assert.equal(isRendered(seen), true);
  assert.equal(seen.visibilityAsked.length, 1);
  // The default call answers only `display: none` and a hidden ancestor. These are the two it leaves out.
  assert.equal(seen.visibilityAsked[0].visibilityProperty, true, "visibility: hidden must be part of the answer");
  assert.equal(seen.visibilityAsked[0].contentVisibilityAuto, true, "a skipped content-visibility pane must be part of it");

  assert.equal(isRendered(pane({ visible: false })), false);
  // No layout box, or one Chrome has not laid out, is the same answer.
  assert.equal(isRendered(pane({ height: 0 })), false);
  assert.equal(isRendered(pane({ rectangles: 0 })), false);
});

test("content inside a closed disclosure is not rendered, and a summary is still its own control", () => {
  const shut = pane();
  inside(shut, disclosure({ open: false }));
  assert.equal(isRendered(shut), false);
  // The summary itself is visible when the disclosure is shut: it is what the owner clicks.
  const summary = pane();
  inside(summary, disclosure({ open: false, holds: () => true }));
  assert.equal(isRendered(summary), true);
  const open = pane();
  inside(open, disclosure({ open: true }));
  assert.equal(isRendered(open), true);
});

test("a disclosure scrolls the panes it owns, not the panes of a row inside it", () => {
  // The trace sits in the line's summary, so it is the line's - and through the line, the Execution pane's. The output sits
  // in the row's content, which is the row's own.
  const trace = pane();
  const output = pane();
  const line = disclosure({ holds: (node) => node === trace, nodes: () => [trace, output] });
  const row = disclosure({ above: line, nodes: () => [output] });
  const execution = disclosure({ nodes: () => [trace, output] });
  Object.assign(line, { parentElement: { closest: () => execution } });
  inside(trace, line);
  inside(output, row);

  // Unfolding Execution reaches the trace and leaves the row's output where the owner left it.
  const executionTop = { value: 0 };
  measure(output, executionTop);
  assert.deepEqual([...scrollEnd(execution).keys()], [trace]);
  assert.equal(executionTop.value, 0);

  // Unfolding the line reaches its own trace and still not the row's output.
  const lineTop = { value: 0 };
  measure(output, lineTop);
  assert.deepEqual([...scrollEnd(line).keys()], [trace]);
  assert.equal(lineTop.value, 0);

  // Unfolding the row reaches the row's own output: the rule is about which disclosure unfolded, not about nested rows never
  // scrolling at all.
  const rowTop = { value: 0 };
  measure(output, rowTop);
  assert.deepEqual([...scrollEnd(row).keys()], [output]);
  assert.equal(rowTop.value, 100);
});

test("the second layout pass finishes one scroll and never takes back a position the reader moved", () => {
  const top = { value: 0 };
  const node = measure(pane(), top);
  const root = disclosure({ nodes: () => [node] });
  inside(node, root);
  scrollEndSoon(root);
  // The first pass put the pane at its end, and one frame is queued to finish the job.
  assert.equal(top.value, 100);
  assert.equal(frames.length, 1);

  // The reader scrolled between the two passes. That position is theirs, so the second pass must leave it alone - this is the
  // override the rule used to make, silently, one frame after the unfold.
  top.value = 0;
  frames.forEach((callback) => callback());
  assert.equal(node.scrollTop, 0);

  // With nothing moved in between, the second pass does the work it exists for: a pane whose layout grew after the first
  // write still ends at its newest content.
  const settled = { value: 0 };
  const growing = measure(pane({ scroll: 40 }), settled);
  const growingRoot = disclosure({ nodes: () => [growing] });
  inside(growing, growingRoot);
  scrollEndSoon(growingRoot);
  assert.equal(settled.value, 40);
  growing.scrollHeight = 400;
  frames.at(-1)();
  assert.equal(settled.value, 400, "the second pass must reach the end when the layout grew under it");
});

test("nothing rendered is written, and an empty root writes nothing", () => {
  const hidden = measure(pane({ visible: false }), { value: 0 });
  const hiddenRoot = disclosure({ nodes: () => [hidden] });
  inside(hidden, hiddenRoot);
  assert.equal(scrollEnd(hiddenRoot).size, 0);
  assert.equal(hidden.scrollTop, 0);
  assert.equal(scrollEnd(null).size, 0);
  const node = pane();
  const root = disclosure({ nodes: () => [node] });
  inside(node, root);
  assert.deepEqual([...scrollEnd(root).values()], [100]);
});
