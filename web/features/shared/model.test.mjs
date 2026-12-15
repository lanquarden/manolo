import assert from "node:assert/strict";
import test from "node:test";
import { capabilitiesTarget } from "../../app/capabilities-target.ts";
import { taskKey } from "../../app/task-target.ts";
import { ownerLinks, sharedBoards, sharedFilter, sharedLink, sharedPath, sharedResponse, sharedTarget } from "./model.ts";

const boards = ["team", "my-board_2"];
const board = "team";
const task = { id: "2", state: "completed", epoch: 0, blueprint: "impl", lead: null, assigned: "alice", outcome: "passed" };
const page = { board, tasks: [task], blueprints: ["impl"], next: "2" };
const detail = { board, id: task.id };
const list = "?section=shared&board=team";
const invalidKeys = ["", "0", "00", "02", "-2", "2.5", "2e1", "2/3", " 2", "9007199254740992", "10000000000000000"];

test("only a valid opt-in enables the tab; a link cannot add a Board", () => {
  assert.deepEqual(sharedBoards(boards), boards);
  for (const value of [undefined, null, [], "team", [board, board], [board, null], [board, "Bad"], ["a".repeat(64)]]) {
    assert.deepEqual(sharedBoards(value), []);
  }
  assert.equal(sharedTarget(list, []), null);
  assert.equal(sharedTarget("?section=shared&board=other", boards), null);
});

test("list, page and detail addresses round trip; detail has no filter or cursor", () => {
  for (const [target, search, suffix] of [
    [{ board }, list, ""],
    [{ board, blueprint: "impl" }, `${list}&blueprint=impl`, "?blueprint=impl"],
    [{ board, blueprint: "impl", after: "2" }, `${list}&blueprint=impl&after=2`, "?blueprint=impl&after=2"],
    [detail, `${list}&sharedTask=2`, "/2"],
    [{ board, id: "9007199254740991" }, `${list}&sharedTask=9007199254740991`, "/9007199254740991"],
  ]) {
    assert.equal(sharedLink(target), `/${search}`);
    assert.equal(sharedPath(sharedTarget(search, boards)), `/api/shared/team/tasks${suffix}`);
  }
});

test("thread addresses and replies cannot carry a link, message body or owner Task", () => {
  const address = list + "&sharedThread=2";
  const target = sharedTarget(address, boards);
  assert.equal(sharedLink(target), "/" + address);
  assert.equal(sharedPath(target), "/api/shared/team/tasks/2/thread");
  for (const extra of ["&sharedTask=2", "&sharedThread=2", "&state=ready", "&after=2"]) {
    assert.equal(sharedTarget(address + extra, boards), null);
  }
  const reply = { actor: "alice", at: 123 };
  const thread = { board, task, replies: [reply, { ...reply, actor: null }] };
  assert.deepEqual(sharedResponse(thread, target), thread);
  assert.equal(sharedResponse(thread, detail), null);
  for (const patch of [{ task: { ...task, id: "3" } }, { ownerTaskId: "a".repeat(32) },
    { replies: Array(26).fill(reply) }, { replies: [{ ...reply, actor: "user:alice" }] },
    { replies: [{ ...reply, text: "private" }] }, { replies: [{ ...reply, at: Number.MAX_SAFE_INTEGER }] }]) {
    assert.equal(sharedResponse({ ...thread, ...patch }, target), null);
  }
});

test("state is exact, composes with the requested Blueprint and cursor, and constrains every row", () => {
  for (const state of ["waiting", "ready", "claimed", "blocked", "completed", "failed", "canceled"]) {
    const target = sharedTarget(`${list}&state=${state}`, boards);
    assert.equal(sharedLink(target), `/${list}&state=${state}`);
    assert.equal(sharedPath(target), `/api/shared/team/tasks?state=${state}`);
    const matching = { ...page, tasks: [{ ...task, state, outcome: null }] };
    assert.deepEqual(sharedResponse(matching, target), matching);
    const wrong = { ...task, id: "3", state: state === "ready" ? "blocked" : "ready", outcome: null };
    assert.equal(sharedResponse({ ...matching, tasks: [...matching.tasks, wrong] }, target), null);
  }
  const target = sharedTarget(`${list}&after=1&state=completed&blueprint=impl`, boards);
  const query = "blueprint=impl&state=completed&after=1";
  assert.equal(sharedLink(target), `/${list}&${query}`);
  assert.equal(sharedPath(target), `/api/shared/team/tasks?${query}`);
  assert.deepEqual(sharedResponse(page, target), page);
  assert.equal(sharedResponse(page, { ...target, blueprint: "review" }), null);
  assert.equal(sharedResponse(page, { ...target, state: "waiting" }), null);
});

test("changing or clearing either filter preserves the other and starts at the first page", () => {
  const target = { board, blueprint: "impl", state: "ready", after: "2" };
  for (const [key, value, query] of [
    ["blueprint", "review", "blueprint=review&state=ready"],
    ["state", "blocked", "blueprint=impl&state=blocked"],
    ["blueprint", "", "state=ready"],
    ["state", "", "blueprint=impl"],
  ]) {
    const next = sharedFilter(target, key, value);
    assert.equal(sharedLink(next), `/${list}&${query}`);
    assert.equal(sharedPath(next), `/api/shared/team/tasks?${query}`);
  }
  assert.equal(sharedFilter(target, "state", "all"), null);
  assert.equal(sharedFilter(target, "blueprint", "Bad"), null);
  assert.equal(sharedFilter(detail, "state", "ready"), null);
});

test("malformed or mixed addresses cannot fall through to a read", () => {
  for (const key of invalidKeys) {
    assert.equal(sharedTarget(`${list}&sharedTask=${encodeURIComponent(key)}`, boards), null);
    assert.equal(sharedTarget(`${list}&after=${encodeURIComponent(key)}`, boards), null);
  }
  for (const extra of ["sharedTask", "sharedTask=2&%73haredTask=2", "board=team", "section=tasks", "task=2", "inbox=x",
    "session=x", "planOffer=x", "revision=x", "blueprint=", "blueprint=../a", "sharedTask=2&blueprint=impl", "sharedTask=2&after=2",
    "state=", "state=all", "state=open", "state=Ready", "state=ready+", "state=ready,claimed", "state=cancelled",
    "state=ready&%73tate=ready", "sharedTask=2&state=completed"]) {
    assert.equal(sharedTarget(`${list}&${extra}`, boards), null, extra);
  }
});

test("only exact, matching envelopes and closed cards survive a read", () => {
  assert.deepEqual(sharedResponse(page, { board }), page);
  assert.deepEqual(sharedResponse({ board, task }, detail), { board, task });
  for (const value of [null, {}, page, { board, task, url: "private" }, { board: "other", task }, { board, task: { ...task, id: "3" } }]) {
    assert.equal(sharedResponse(value, detail), null);
  }
  for (const patch of [{ board: "other" }, { tasks: [task, task] }, { next: 2 }, { title: "private" }, { blueprints: ["a.b"] },
    ...invalidKeys.map(next => ({ next }))]) {
    assert.equal(sharedResponse({ ...page, ...patch }, { board }), null);
  }
  const missing = { ...task };
  delete missing.assigned;
  assert.equal(sharedResponse({ board, task: missing }, detail), null);
  assert.equal(sharedResponse(page, { board, blueprint: "review" }), null);
  for (const patch of [{ id: 2 }, ...invalidKeys.map(id => ({ id })), { text: "private" }, { state: "running", outcome: null },
    { blueprint: 1 }, { lead: "a/b" }, { assigned: "alice@example.org" }, { epoch: -1 }, { epoch: "0" }, { epoch: 1.5 },
    { epoch: 2 ** 53 }, { outcome: "accepted" }, { state: "ready" }, { state: "failed" }]) {
    const invalid = { ...task, ...patch };
    assert.equal(sharedResponse({ ...page, tasks: [invalid] }, { board }), null);
    assert.equal(sharedResponse({ board, task: invalid }, detail), null);
  }
});

const verified = {
  agent: "worker-1", actor: "alice", blueprint: "review", catalogRevision: "0".repeat(64), revision: "a".repeat(64),
  profile: "fast", model: "model_2", outcome: "approved",
};
const pinned = { ...task, epoch: 1, outcome: null, verified };
const catalog = { ...page, blueprints: ["impl", "review"] };

function checkCard(card, valid) {
  const single = { board, task: card };
  const many = { ...catalog, tasks: [card] };
  assert.deepEqual(sharedResponse(single, detail), valid ? single : null);
  assert.deepEqual(sharedResponse(many, { board }), valid ? many : null);
}

test("hold kind is closed, available only while blocked and conveys no reason or decision link", () => {
  const blocked = { ...task, state: "blocked", outcome: null };
  for (const hold of ["execution-hold", "awaiting-decision"]) {
    checkCard({ ...blocked, hold }, true);
    checkCard({ ...blocked, hold, reason: "private" }, false);
    checkCard({ ...task, hold }, false);
  }
  for (const hold of ["private", null, {}, ["execution-hold"]]) checkCard({ ...blocked, hold }, false);
});

test("dependency counts are optional independently of verification, never IDs or links", () => {
  for (const base of [task, pinned]) {
    for (const needsCount of [0, 3, Number.MAX_SAFE_INTEGER]) checkCard({ ...base, needsCount }, true);
    for (const needsCount of [undefined, null, -1, 0.1, 2 ** 53, "2", ["2"], false]) checkCard({ ...base, needsCount }, false);
    checkCard({ ...base, needsCount: 1, needs: ["2"] }, false);
  }
});

test("a verified pin need not match the label, but must be listed; filtering still uses the label", () => {
  for (const outcome of ["approved", "changes_requested", "passed", "rejected"]) {
    checkCard({ ...pinned, verified: { ...verified, outcome } }, true);
  }
  checkCard({ ...pinned, blueprint: null }, true);
  checkCard({ ...pinned, assigned: null }, false);
  checkCard({ ...pinned, lead: "alice" }, false);
  const result = { ...catalog, tasks: [pinned] };
  assert.deepEqual(sharedResponse(result, { board, blueprint: "impl", state: "completed" }), result);
  assert.equal(sharedResponse(result, { board, blueprint: "review" }), null);
  assert.equal(sharedResponse({ ...page, tasks: [pinned] }, { board }), null);
});

test("verified data is closed and bound to the completed claim, not a second reported outcome", () => {
  for (const patch of [{ epoch: 0 }, { assigned: "other" }, { state: "claimed" }, { state: "failed" }, { outcome: "passed" },
    { verified: undefined }, { verified: null }, { verified: [] }, { verified: { ...verified, trace: "private" } }]) {
    checkCard({ ...pinned, ...patch }, false);
  }
  for (const key of Object.keys(verified)) {
    const missing = { ...verified };
    delete missing[key];
    checkCard({ ...pinned, verified: missing }, false);
    const invalid = key === "revision" || key === "catalogRevision" ? ["A".repeat(64), "a".repeat(63), "a".repeat(65), "g".repeat(64)]
      : key === "outcome" ? ["accepted", "completed"] : ["Bad", "a/b", "a".repeat(64)];
    for (const value of [null, "", [verified[key]], ...invalid]) {
      checkCard({ ...pinned, verified: { ...verified, [key]: value } }, false);
    }
  }
});

const ownerTaskId = "0123456789abcdef".repeat(2);
const ownerDetail = { board, task: pinned, ownerTaskId };

test("only owner detail links to the execution and the verified catalog pin, never the editable label", () => {
  const result = sharedResponse(ownerDetail, detail);
  assert.deepEqual(result, ownerDetail);
  const links = ownerLinks(result);
  assert.equal(links.execution, `/?task=${ownerTaskId}`);
  assert.equal(links.blueprint, `/?section=capabilities&blueprint=review&revision=${verified.catalogRevision}`);
  assert.equal(taskKey(links.execution.slice(1)), ownerTaskId);
  assert.deepEqual(capabilitiesTarget(links.blueprint.slice(1)), { blueprint: "review", revision: verified.catalogRevision });

  for (const card of [task, pinned]) {
    const contributor = sharedResponse({ board, task: card }, detail);
    assert.deepEqual(contributor, { board, task: card });
    assert.equal(ownerLinks(contributor), null);
  }
  // Board aliases are broader than Capabilities IDs. Do not fall back to the requested label.
  const alias = { ...pinned, verified: { ...verified, blueprint: "review_only" } };
  assert.equal(ownerLinks(sharedResponse({ ...ownerDetail, task: alias }, detail)).blueprint, undefined);
});

test("owner links cannot be injected into shared addresses, lists, cards or evidence", () => {
  for (const search of [list, `${list}&sharedTask=2`]) {
    assert.equal(sharedTarget(`${search}&ownerTaskId=${ownerTaskId}`, boards), null);
    assert.equal(sharedTarget(`${search}&task=${ownerTaskId}`, boards), null);
  }
  assert.equal(sharedResponse({ ...catalog, tasks: [pinned], ownerTaskId }, { board }), null);
  checkCard({ ...pinned, ownerTaskId }, false);
  checkCard({ ...pinned, verified: { ...verified, ownerTaskId } }, false);
  assert.equal(sharedResponse({ ...ownerDetail, url: "https://example.org" }, detail), null);
  for (const id of [null, undefined, 2, [ownerTaskId], "", ownerTaskId.toUpperCase(), "g".repeat(32),
    "a".repeat(31), "a".repeat(33), `/?task=${ownerTaskId}`, `${ownerTaskId}&section=shared`]) {
    assert.equal(sharedResponse({ ...ownerDetail, ownerTaskId: id }, detail), null);
  }
  for (const card of [task, { ...task, outcome: null }, { ...pinned, state: "claimed" },
    { ...pinned, verified: { ...verified, blueprint: "review&task=x" } },
    { ...pinned, verified: { ...verified, catalogRevision: verified.catalogRevision + "&task=x" } }]) {
    assert.equal(sharedResponse({ ...ownerDetail, task: card }, detail), null);
  }
});

test("uncoded states, unknown aliases and completed outcome codes are distinct", () => {
  for (const state of ["waiting", "ready", "claimed", "blocked", "completed", "failed", "canceled"]) {
    const value = { board, task: { ...task, state, blueprint: null, assigned: null, outcome: null } };
    assert.deepEqual(sharedResponse(value, detail), value);
  }
  for (const outcome of ["approved", "changes_requested", "passed", "rejected"]) {
    const value = { board, task: { ...task, outcome } };
    assert.deepEqual(sharedResponse(value, detail), value);
  }
});
