// The Tasks hierarchy, from the wire to the display tree.
//
// The projection carries one verified edge per row (`parentTaskId`), the parent's title, the pinned orchestrator flag and
// the direct child totals. Everything about the *shape* is derived here, from that edge and the loaded page alone - so
// these cases pin the three placements apart (a match, an ancestor kept for context, and a row whose parent is outside
// the view), the order the page keeps, and the malformed edges a page can still carry.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  activeFilterApplied,
  filterActiveTasks,
  inboxCardKey,
  inboxItemLink,
  parseTask,
  sameTaskRow,
  taskChildrenLine,
  taskFactLines,
  taskTree,
} from "./model.ts";

const id = (hex) => hex.repeat(32);
const PARENT = id("a");
const CHILD_ONE = id("b");
const CHILD_TWO = id("c");
const GRANDCHILD = id("d");
const STRANGER = id("e");

const row = (overrides) => {
  const parsed = parseTask({ id: PARENT, title: "A task", status: "running", scheduled: false, ...overrides });
  assert.ok(parsed, `row ${JSON.stringify(overrides)} should parse`);
  return parsed;
};

// Every row the tree places, in depth-first order, so a case can assert the whole shape at once.
const flatten = (nodes, depth = 0) =>
  nodes.flatMap((node) => [{ ...node, depth }, ...flatten(node.children, depth + 1)]);

const shape = (nodes) =>
  flatten(nodes).map((node) =>
    `${"  ".repeat(node.depth)}${node.task.title}${node.context ? " [ancestor]" : ""}` +
    `${node.absentParentId ? ` (parent ${node.absentParentId} missing)` : ""}`
  );

// The projection fields, parsed: an id names a parent only when it is a well-formed Task id, child totals are only read as
// whole non-negative numbers, and a total smaller than its own active part is not a total this row can claim.
test("a row parses its lineage, and never invents a parent or an impossible count", () => {
  const parsed = row({
    parentTaskId: PARENT, parentTaskTitle: "Prepare the release preview",
    isOrchestrator: true, childCount: 6, activeChildCount: 4,
  });
  assert.equal(parsed.parentTaskId, PARENT);
  assert.equal(parsed.parentTaskTitle, "Prepare the release preview");
  assert.equal(parsed.isOrchestrator, true);
  assert.equal(parsed.childCount, 6);
  assert.equal(parsed.activeChildCount, 4);

  // A malformed parent id is not a parent, and its title does not travel alone.
  const badParent = row({ id: CHILD_ONE, parentTaskId: "not-a-task", parentTaskTitle: "Ghost" });
  assert.equal(badParent.parentTaskId, undefined);
  assert.equal(badParent.parentTaskTitle, undefined);
  // A verified id without a title is kept as the edge it is.
  assert.equal(row({ id: CHILD_ONE, parentTaskId: PARENT }).parentTaskId, PARENT);
  assert.equal(row({ id: CHILD_ONE, parentTaskId: PARENT }).parentTaskTitle, undefined);
  // Counts are whole, non-negative, and the active part is bounded by the total it belongs to.
  assert.equal(row({ childCount: -1 }).childCount, undefined);
  assert.equal(row({ childCount: 1.5 }).childCount, undefined);
  assert.equal(row({ childCount: 2, activeChildCount: 3 }).activeChildCount, undefined);
  assert.equal(row({ activeChildCount: 2 }).activeChildCount, undefined);
  assert.equal(row({ id: CHILD_ONE, isOrchestrator: "yes" }).isOrchestrator, undefined);
});

// A parent with loaded children: the children hang under it, in the page's order, and nothing else is added.
test("a parent with children renders them under it in page order", () => {
  const parent = row({ id: PARENT, title: "Prepare the release preview", isOrchestrator: true, childCount: 2, activeChildCount: 2 });
  const first = row({ id: CHILD_ONE, title: "Capture reference screens", status: "running", parentTaskId: PARENT, parentTaskTitle: "Prepare the release preview" });
  const second = row({ id: CHILD_TWO, title: "Draft release notes", status: "queued", parentTaskId: PARENT, parentTaskTitle: "Prepare the release preview" });
  const loaded = [parent, first, second];

  const tree = taskTree(loaded, loaded);
  assert.deepEqual(shape(tree), [
    "Prepare the release preview",
    "  Capture reference screens",
    "  Draft release notes",
  ]);
  // Nothing is invented and nothing is counted twice: every row of the page appears exactly once.
  const placed = flatten(tree).map((node) => node.task.id);
  assert.equal(placed.length, loaded.length);
  assert.deepEqual([...placed].sort(), loaded.map((task) => task.id).sort());
});

// A filter that keeps a child but not its parent: the parent stays on screen as context, and only as context. This is the
// path the design refuses to break - a matching child never keeps a real parent row out of view.
test("a child whose parent is on the page but filtered out keeps the parent as ancestor context", () => {
  const parent = row({ id: PARENT, title: "Prepare the release preview", isOrchestrator: true, childCount: 2, activeChildCount: 2 });
  const matching = row({ id: CHILD_ONE, title: "Capture reference screens", parentTaskId: PARENT, parentTaskTitle: "Prepare the release preview" });
  const other = row({ id: CHILD_TWO, title: "Draft release notes", parentTaskId: PARENT, parentTaskTitle: "Prepare the release preview" });

  const tree = taskTree([matching], [parent, matching, other]);
  assert.deepEqual(shape(tree), ["Prepare the release preview [ancestor]", "  Capture reference screens"]);
  // The sibling the filter dropped is not injected under the context row, and the matched child was not re-parented.
  assert.equal(tree[0].children.length, 1);
  assert.equal(tree[0].children[0].task.id, CHILD_ONE);
  assert.equal(tree[0].absentParentId, undefined);
  assert.equal(tree[0].context, true);
});

// A parent outside the page altogether: the child stays a root and says so, with the verified id and the title the row
// carried. No parent row is invented, no title is guessed, and the child is never attached to some other row.
test("an orphan child whose parent is outside the page is marked, never re-parented", () => {
  const orphan = row({ id: CHILD_ONE, title: "Package the preview", parentTaskId: STRANGER, parentTaskTitle: "A parent not on this page" });
  const unrelated = row({ id: CHILD_TWO, title: "An unrelated root" });

  const tree = taskTree([orphan, unrelated], [orphan, unrelated]);
  assert.deepEqual(shape(tree), [
    "Package the preview (parent " + STRANGER + " missing)",
    "An unrelated root",
  ]);
  assert.equal(tree.length, 2, "no placeholder row stands in for the absent parent");
  assert.equal(tree[0].absentParentId, STRANGER);
  assert.equal(tree[0].absentParentTitle, "A parent not on this page");
  assert.equal(tree[0].children.length, 0);

  // A verified id with no title the row carried is still a marker, and still not a title.
  const unlabelled = row({ id: CHILD_ONE, parentTaskId: STRANGER });
  const [only] = taskTree([unlabelled], [unlabelled]);
  assert.equal(only.absentParentId, STRANGER);
  assert.equal(only.absentParentTitle, undefined);
});

// Placing rows in a tree changes what is drawn, never what is counted: the rows a match keeps are exactly the rows placed
// (plus the ancestors the page already carried), and the existing filter totals are untouched by the derivation.
test("the tree is count-neutral: no match is dropped or duplicated, and filter totals stay the same", () => {
  const parent = row({ id: PARENT, title: "Parent", isOrchestrator: true, childCount: 3, activeChildCount: 1 });
  const activeChild = row({ id: CHILD_ONE, title: "Active child", parentTaskId: PARENT });
  const finishedChild = row({ id: CHILD_TWO, title: "Finished child", status: "done", parentTaskId: PARENT });
  const grandchild = row({ id: GRANDCHILD, title: "Grandchild", parentTaskId: CHILD_ONE });
  const loaded = [parent, activeChild, finishedChild, grandchild];

  const all = filterActiveTasks(loaded, { status: "all", blueprint: "", text: "" });
  // Active keeps non-terminal rows, so the finished sibling is not a match and is not injected as one.
  assert.deepEqual(all.map((task) => task.id), [PARENT, CHILD_ONE, GRANDCHILD]);
  const tree = taskTree(all, loaded);
  const placed = flatten(tree).map((node) => node.task.id);
  assert.equal(placed.length, all.length);
  assert.deepEqual([...new Set(placed)].length, placed.length, "no row is placed twice");
  assert.deepEqual([...placed].sort(), all.map((task) => task.id).sort());
  assert.equal(placed.includes(CHILD_TWO), false, "a filtered-out sibling is never injected");
  // The filter totals the panel already draws are computed from the same rows and are unchanged by nesting.
  assert.equal(filterActiveTasks(loaded, { status: "running", blueprint: "", text: "" }).length, 3);
  assert.equal(filterActiveTasks(loaded, { status: "waiting", blueprint: "", text: "" }).length, 0);
  // A narrower filter keeps one child; the parent it hangs under comes from the page, never from thin air.
  const narrowed = filterActiveTasks(loaded, { status: "all", blueprint: "", text: "grandchild" });
  const narrowedTree = flatten(taskTree(narrowed, loaded));
  assert.equal(narrowedTree.length, 3, "the grandchild, its parent and its grandparent");
  assert.equal(narrowedTree.every((node) => loaded.some((task) => task.id === node.task.id)), true);
});

// Arbitrary depth is supported, and the levels keep the order the page delivered.
test("nested branches keep page order at every level", () => {
  const root = row({ id: PARENT, title: "Root", isOrchestrator: true, childCount: 1, activeChildCount: 1 });
  const middle = row({ id: CHILD_ONE, title: "Middle", isOrchestrator: true, childCount: 1, activeChildCount: 1, parentTaskId: PARENT });
  const leaf = row({ id: GRANDCHILD, title: "Leaf", parentTaskId: CHILD_ONE });
  const sibling = row({ id: CHILD_TWO, title: "Sibling" });

  const loaded = [sibling, root, leaf, middle];
  const tree = taskTree(loaded, loaded);
  // Roots: the sibling came first on the page, so it is drawn first. Each level follows the same rule.
  assert.deepEqual(shape(tree), ["Sibling", "Root", "  Middle", "    Leaf"]);
});

// Malformed lineage is a data fault, not a reason to hide a row: a cycle stops at the last placeable edge and both rows
// stay on screen exactly once.
test("a self-link or a cycle keeps every row and refuses the edge", () => {
  const selfLinked = row({ id: CHILD_ONE, title: "Self", parentTaskId: CHILD_ONE });
  const [selfTree] = [taskTree([selfLinked], [selfLinked])];
  assert.deepEqual(shape(selfTree), ["Self"]);

  const first = row({ id: CHILD_ONE, title: "First", parentTaskId: CHILD_TWO });
  const second = row({ id: CHILD_TWO, title: "Second", parentTaskId: CHILD_ONE });
  const cycle = taskTree([first, second], [first, second]);
  const placed = flatten(cycle).map((node) => node.task.title);
  assert.deepEqual(placed.sort(), ["First", "Second"]);
  assert.equal(placed.length, 2);
});

// The bound is on the tree that is built, not on one walk up it. A ring of ten rows used to leave every row with a parent
// and therefore no root, so the whole cycle vanished; now the ring is broken at one edge and every row is drawn once.
test("a cycle of ten rows is broken, and every row is still drawn exactly once", () => {
  const ids = Array.from({ length: 10 }, (_, index) => String(index).padStart(2, "0").repeat(16));
  const ring = ids.map((taskId, index) =>
    row({ id: taskId, title: `Ring ${index}`, parentTaskId: ids[(index + 1) % ids.length] }));
  const tree = taskTree(ring, ring);
  const placed = flatten(tree);
  assert.deepEqual(placed.map((node) => node.task.id).sort(), [...ids].sort(), "a row of the ring was lost");
  assert.equal(placed.length, ids.length, "a row of the ring was drawn twice");
  assert.equal(Math.max(...placed.map((node) => node.depth)) <= 8, true, "the ring rendered deeper than the bound");
});

// A chain longer than the bound used to render at its own length: the limit bounded one walk, not the tree. A hundred rows
// are now a sequence of bounded branches - nothing dropped, nothing duplicated, and no level deeper than the bound.
test("a chain of a hundred rows loses no row and renders no deeper than the bound", () => {
  const ids = Array.from({ length: 100 }, (_, index) => String(index % 100).padStart(2, "0").repeat(16));
  const chain = ids.map((taskId, index) =>
    row({ id: taskId, title: `Link ${index}`, parentTaskId: index === 0 ? undefined : ids[index - 1] }));
  const tree = taskTree(chain, chain);
  const placed = flatten(tree);
  assert.deepEqual(placed.map((node) => node.task.id).sort(), [...ids].sort(), "a row of the chain was lost");
  assert.equal(placed.length, ids.length, "a row of the chain was drawn twice");
  const deepest = Math.max(...placed.map((node) => node.depth));
  assert.equal(deepest <= 8, true, `the chain rendered ${deepest} levels deep`);
  // The rest of the chain continues under the row that was placed as the head of its own branch: the last link is placed.
  assert.equal(placed.some((node) => node.task.id === ids[99]), true);
});

// The filter bar's own question: whether anything is narrowing the loaded page. It decides when the path to a match is
// temporarily open, and clearing it is what restores the owner's disclosure choices.
test("a filter is applied only when it actually narrows the page", () => {
  assert.equal(activeFilterApplied({ status: "all", blueprint: "", text: "" }), false);
  assert.equal(activeFilterApplied({ status: "all", blueprint: "", text: "   " }), false);
  assert.equal(activeFilterApplied({ status: "running", blueprint: "", text: "" }), true);
  assert.equal(activeFilterApplied({ status: "all", blueprint: "review", text: "" }), true);
  assert.equal(activeFilterApplied({ status: "all", blueprint: "", text: "lease" }), true);
});

// The Quick view's child line is the ledger's totals, in words, and nothing at all for a row without them. A total with no
// activity figure says so: it is unknown, not zero, and "finished" would be a claim the row never measured. A measured zero
// is "none active" rather than "finished": the tally does not say how the rest settled, and a done, a failed and a
// cancelled child are not three that finished.
test("the child line states the ledger's totals and never claims an unknown one", () => {
  assert.equal(taskChildrenLine({}), undefined);
  assert.equal(taskChildrenLine({ childCount: 0 }), "No children yet");
  assert.equal(taskChildrenLine({ childCount: 5, activeChildCount: 0 }), "Children: 5, none active");
  assert.equal(taskChildrenLine({ childCount: 6, activeChildCount: 3 }), "Children: 3 active of 6");
  assert.equal(taskChildrenLine({ childCount: 1 }), "Children: 1 (active count unknown)");
  // The three settled buckets the tally collapses: no child is active, so the line claims no child finished either.
  assert.equal(taskChildrenLine({ childCount: 3, activeChildCount: 0 }), "Children: 3, none active");
});

// The Quick view names the pinned kind only when the ledger says it is one, so an ordinary Task's facts are unchanged.
test("the orchestrator kind is a fact only when the ledger pins it", () => {
  const lines = (task) => taskFactLines(task);
  assert.equal(lines(row({ isOrchestrator: true, childCount: 0 })).includes("Kind: Orchestrator"), true);
  assert.equal(lines(row({ isOrchestrator: true, childCount: 0 })).includes("No children yet"), true);
  assert.equal(lines(row({})).some((line) => line.startsWith("Kind:")), false);
});

// The link a report card carries, literally: the `inbox` query parameter naming the **item's** card key - the id the Inbox
// mints its cards from - and never the Task's id, which names no card at all.
test("the report card links to the exact Inbox card, by the item's own id", () => {
  const first = id("7");
  const second = id("8");
  const link = inboxItemLink(first);
  assert.equal(link, `?inbox=task%3A${first}`);
  // The Inbox parses the link with `URLSearchParams` and accepts `task:<ledger id>` only; what this emits has to be exactly
  // that key once decoded, and the query string has to carry it as a value rather than as part of the parameter name.
  const parsed = new URLSearchParams(link.slice(1));
  assert.equal(parsed.get("inbox"), `task:${first}`);
  assert.match(parsed.get("inbox"), /^task:[0-9a-f]{32}$/);
  assert.equal(inboxCardKey(first), `task:${first}`);

  // Two reports of one Task are two cards with two keys, so a card's link can never open the other one.
  assert.notEqual(inboxItemLink(first), inboxItemLink(second));
  assert.equal(new URLSearchParams(inboxItemLink(second).slice(1)).get("inbox"), `task:${second}`);

  // A value that is not a ledger id names no card, is not a link, and is not escaped into one.
  assert.equal(inboxCardKey("not-an-item"), undefined);
  assert.equal(inboxCardKey(`task:${first}`), undefined);
  assert.equal(inboxItemLink("../../../etc"), undefined);
});

// A poll rebuilds every row: only a row whose displayed fields are unchanged may skip rendering, and the lineage fields
// are displayed now.
test("a changed lineage field is a changed row", () => {
  const base = row({ id: CHILD_ONE, parentTaskId: PARENT });
  assert.equal(sameTaskRow(base, row({ id: CHILD_ONE, parentTaskId: PARENT })), true);
  assert.equal(sameTaskRow(base, row({ id: CHILD_ONE, parentTaskId: CHILD_TWO })), false);
  assert.equal(sameTaskRow(row({ childCount: 1 }), row({ childCount: 2 })), false);
  assert.equal(sameTaskRow(row({ childCount: 2, activeChildCount: 1 }), row({ childCount: 2, activeChildCount: 2 })), false);
  assert.equal(sameTaskRow(row({ isOrchestrator: true }), row({})), false);
});
