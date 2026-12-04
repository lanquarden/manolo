import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MAX_PREVIEW_ALT,
  MAX_PREVIEW_BLOCKS,
  MAX_PREVIEW_BYTES,
  MAX_PREVIEW_DIAGRAMS,
  MAX_PREVIEW_FRAMES,
  MAX_PREVIEW_FRAME_BLOCKS,
  MAX_PREVIEW_MERMAID_SOURCE,
  MAX_PREVIEW_TEXT,
  PREVIEW_VERSION,
  frameCountLabel,
  imageRoleLabel,
  parsePreview,
  parsePreviewSummary,
  previewAssetPath,
  previewPath,
  stageSelector,
} from "./preview-model.ts";

// The browser's gate on a mockup preview. The pod and the relay refuse a bad preview before it gets here, so this is the
// second line: a payload that does not survive these parsers is not drawn at all, and a reference this build does not
// recognise is "no preview" rather than a guess at a later format.

const TASK = "a".repeat(32);
const ITEM = "b".repeat(32);

const payload = () => ({
  title: "Billing panel",
  caption: "One invoice, then two.",
  frames: [
    { label: "Before", blocks: [{ kind: "heading", text: "Billing" }, { kind: "button", label: "Save" }] },
    { blocks: [{ kind: "panel", title: "Saved", text: "Two invoices." }, { kind: "list", items: ["March"] }, { kind: "divider" }] },
  ],
});

test("a reference is a version, a frame count and an optional title", () => {
  assert.deepEqual(parsePreviewSummary({ version: PREVIEW_VERSION, frames: 2, title: "Billing panel" }),
    { version: PREVIEW_VERSION, frames: 2, title: "Billing panel" });
  assert.deepEqual(parsePreviewSummary({ version: PREVIEW_VERSION, frames: 1 }), { version: PREVIEW_VERSION, frames: 1 });
  // A format this build does not draw, a frame count outside the cap, or a title that is not text is no preview at all -
  // never a partial one, and never an error the panel has to word.
  assert.equal(parsePreviewSummary({ version: 2, frames: 1 }), undefined);
  assert.equal(parsePreviewSummary({ version: PREVIEW_VERSION, frames: 0 }), undefined);
  assert.equal(parsePreviewSummary({ version: PREVIEW_VERSION, frames: MAX_PREVIEW_FRAMES + 1 }), undefined);
  assert.equal(parsePreviewSummary({ version: PREVIEW_VERSION, frames: 1.5 }), undefined);
  assert.equal(parsePreviewSummary({ version: PREVIEW_VERSION, frames: 1, title: 7 }), undefined);
  assert.equal(parsePreviewSummary({ version: PREVIEW_VERSION, frames: 1, title: "   " }), undefined);
  assert.equal(parsePreviewSummary("preview"), undefined);
  assert.equal(parsePreviewSummary(undefined), undefined);
});

test("the payload is the closed block set, with frame labels defaulted and invisible characters removed", () => {
  assert.deepEqual(parsePreview(payload()), {
    title: "Billing panel",
    caption: "One invoice, then two.",
    frames: [
      { label: "Before", blocks: [{ kind: "heading", text: "Billing" }, { kind: "button", label: "Save" }] },
      { label: "Frame 2", blocks: [
        { kind: "panel", title: "Saved", text: "Two invoices." },
        { kind: "list", items: ["March"] },
        { kind: "divider" },
      ] },
    ],
  });
  assert.equal(parsePreview({ frames: [{ blocks: [{ kind: "text", text: "One\u202e two\u0007" }] }] }).frames[0].blocks[0].text,
    "One two");
  assert.equal(parsePreview({ frames: [{ blocks: [{ kind: "text", text: "Line one.\nLine two." }] }] }).frames[0].blocks[0].text,
    "Line one.\nLine two.");
});

test("a payload that breaks the contract is refused rather than drawn", () => {
  const refusals = [
    ["not an object", "preview"],
    ["a frame list that is not a list", { frames: 3 }],
    ["no frames", { frames: [] }],
    [`more than ${MAX_PREVIEW_FRAMES} frames`, { frames: Array.from({ length: MAX_PREVIEW_FRAMES + 1 }, () => ({ blocks: [{ kind: "text", text: "x" }] })) }],
    ["no blocks", { frames: [{ blocks: [] }] }],
    ["an unknown top-level field", { frames: [{ blocks: [{ kind: "text", text: "x" }] }], html: "<b>x</b>" }],
    ["an unknown frame field", { frames: [{ blocks: [{ kind: "text", text: "x" }], style: "x" }] }],
    ["an unknown block kind", { frames: [{ blocks: [{ kind: "iframe", text: "x" }] }] }],
    ["a link field", { frames: [{ blocks: [{ kind: "text", text: "x", href: "https://example.invalid" }] }] }],
    ["an image field", { frames: [{ blocks: [{ kind: "panel", text: "x", src: "/etc/passwd" }] }] }],
    ["an over-long string", { frames: [{ blocks: [{ kind: "text", text: "x".repeat(MAX_PREVIEW_TEXT + 1) }] }] }],
    ["an empty list", { frames: [{ blocks: [{ kind: "list", items: [] }] }] }],
    ["a non-text list entry", { frames: [{ blocks: [{ kind: "list", items: ["one", 2] }] }] }],
    // Every per-string and per-block cap can hold and the payload can still be too large to be one mockup: the 12 KiB UTF-8
    // budget is the pod's binding limit, and this parser refuses exactly the same values. The characters are two bytes each,
    // so the count is UTF-8 bytes and not JavaScript string length.
    ["a payload over the wire budget", {
      frames: Array.from({ length: MAX_PREVIEW_BLOCKS / MAX_PREVIEW_FRAME_BLOCKS }, () => ({
        blocks: Array.from({ length: MAX_PREVIEW_FRAME_BLOCKS }, () => ({ kind: "text", text: "é".repeat(MAX_PREVIEW_TEXT) })),
      })),
    }],
  ];
  for (const [label, value] of refusals) {
    assert.throws(() => parsePreview(value), /Unexpected preview/, label);
  }

  // The budget is measured on the parsed value, in UTF-8 bytes of the same JSON the pod measures. A payload that is inside
  // it is drawn; a payload one block over it is not.
  assert.equal(MAX_PREVIEW_BYTES, 16 * 1024);
  const blocks = (count, text) => Array.from({ length: count }, () => ({ kind: "text", text }));
  const fits = { frames: [{ label: "One", blocks: blocks(MAX_PREVIEW_FRAME_BLOCKS, "x".repeat(MAX_PREVIEW_TEXT)) }] };
  assert.ok(new TextEncoder().encode(JSON.stringify(parsePreview(fits))).length <= MAX_PREVIEW_BYTES);
  // Two frames of two-byte characters: every per-string and per-frame cap holds, and the 24-block cap holds, but the UTF-8
  // size is over the budget.
  const tooBig = { frames: [{ label: "One", blocks: blocks(MAX_PREVIEW_FRAME_BLOCKS, "é".repeat(MAX_PREVIEW_TEXT)) },
    { label: "Two", blocks: blocks(MAX_PREVIEW_FRAME_BLOCKS, "é".repeat(MAX_PREVIEW_TEXT)) }] };
  assert.ok(new TextEncoder().encode(JSON.stringify(tooBig)).length > MAX_PREVIEW_BYTES);
  assert.throws(() => parsePreview(tooBig), /Unexpected preview: out of bounds/);
});

test("the preview route is built from the two ids the server sent, and nothing else", () => {
  assert.equal(previewPath(TASK, ITEM), `/api/agent-workspace/v1/inbox/${TASK}/preview?item=${ITEM}`);
  // Anything that is not an id cannot become a path: a card cannot name another owner's item by putting one in a URL.
  for (const [taskId, itemId] of [["", ITEM], [TASK, ""], ["../billing", ITEM], [TASK, "../billing"],
    [`${TASK}/`, ITEM], [TASK.toUpperCase(), ITEM], ["a".repeat(31), ITEM]]) {
    assert.equal(previewPath(taskId, itemId), undefined, `${taskId}/${itemId}`);
  }
  assert.equal(frameCountLabel(1), "1 frame");
  assert.equal(frameCountLabel(2), "2 frames");
});

const ASSET = "c".repeat(32);
const OTHER_ASSET = "d".repeat(32);
const paired = () => ({
  title: "Checkout",
  frames: [
    { label: "Stage one", blocks: [{ kind: "text", text: "One." }],
      images: { before: { asset: ASSET, alt: "Panel before" }, after: { asset: OTHER_ASSET, alt: "Panel after", label: "After the save" } } },
    { label: "Stage two", blocks: [{ kind: "mermaid", title: "Flow", source: "flowchart LR\n  A --> B" }] },
  ],
});

test("a stage's labelled pair and a Mermaid block are parsed, and nothing else is", () => {
  const parsed = parsePreview(paired());
  assert.deepEqual(parsed.frames[0].images, {
    before: { asset: ASSET, alt: "Panel before" },
    after: { asset: OTHER_ASSET, alt: "Panel after", label: "After the save" },
  });
  assert.deepEqual(parsed.frames[1].blocks[0], { kind: "mermaid", title: "Flow", source: "flowchart LR\n  A --> B" });
  // The frame's label defaults like any other, and a frame without images has none rather than an empty pair.
  assert.equal(parsed.frames[1].images, undefined);
  assert.deepEqual(parsePreviewSummary({ version: PREVIEW_VERSION, frames: 2, images: 1 }), { version: PREVIEW_VERSION, frames: 2, images: 1 });
  // A pair count that cannot belong to the frame count, or one that is not a count, is no reference at all.
  assert.equal(parsePreviewSummary({ version: PREVIEW_VERSION, frames: 1, images: 2 }), undefined);
  assert.equal(parsePreviewSummary({ version: PREVIEW_VERSION, frames: 1, images: "1" }), undefined);

  // Half a pair, a path in place of an id, a missing alt, an over-long alt, a third diagram and an over-long source are all
  // refused, because the pod refuses them and the browser must agree.
  const refusals = [
    { frames: [{ blocks: [], images: { before: { asset: ASSET, alt: "x" } } }] },
    { frames: [{ blocks: [], images: { before: { asset: "/etc/passwd", alt: "x" }, after: { asset: ASSET, alt: "y" } } }] },
    { frames: [{ blocks: [], images: { before: { asset: ASSET }, after: { asset: OTHER_ASSET, alt: "y" } } }] },
    { frames: [{ blocks: [], images: { before: { asset: ASSET, alt: "x" }, after: { asset: OTHER_ASSET, alt: "y".repeat(MAX_PREVIEW_ALT + 1) } } }] },
    { frames: Array.from({ length: MAX_PREVIEW_DIAGRAMS + 1 }, (_, index) => ({ blocks: [{ kind: "mermaid", source: `flowchart LR\n  A${index} --> B` }] })) },
    { frames: [{ blocks: [{ kind: "mermaid", source: "x".repeat(MAX_PREVIEW_MERMAID_SOURCE + 1) }] }] },
    { frames: [{ blocks: [{ kind: "mermaid", source: "flowchart LR", svg: "<svg/>" }] }] },
  ];
  for (const value of refusals) assert.throws(() => parsePreview(value), /Unexpected preview/, JSON.stringify(value));
});

test("a picture's path is the pair the card was rendered for plus an id the payload named", () => {
  assert.equal(previewAssetPath(TASK, ITEM, ASSET), `/api/agent-workspace/v1/inbox/${TASK}/preview/${ASSET}?item=${ITEM}`);
  for (const [taskId, itemId, assetId] of [
    ["", ITEM, ASSET], [TASK, "", ASSET], [TASK, ITEM, ""], ["../x", ITEM, ASSET], [TASK, "../x", ASSET],
    [TASK, ITEM, "../x"], [TASK, ITEM, ASSET.toUpperCase()], [TASK, ITEM, "c".repeat(31)],
  ]) {
    assert.equal(previewAssetPath(taskId, itemId, assetId), undefined, `${taskId}/${itemId}/${assetId}`);
  }
  // The stage control stays the radio group while its labels are readable and becomes the labelled select beyond that.
  assert.equal(stageSelector(1), "radio");
  assert.equal(stageSelector(6), "radio");
  assert.equal(stageSelector(7), "select");
  assert.equal(stageSelector(MAX_PREVIEW_FRAMES), "select");
  // A side's label is the child's when it gave one, and the role's own name otherwise.
  assert.equal(imageRoleLabel("before", { asset: ASSET, alt: "x" }), "Before");
  assert.equal(imageRoleLabel("after", { asset: ASSET, alt: "x" }), "After");
  assert.equal(imageRoleLabel("after", { asset: ASSET, alt: "x", label: "After the save" }), "After the save");
});
