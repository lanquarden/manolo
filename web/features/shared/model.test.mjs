import assert from "node:assert/strict";
import test from "node:test";
import { sharedBoards, sharedLink, sharedPath, sharedResponse, sharedTarget } from "./model.ts";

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

test("malformed or mixed addresses cannot fall through to a read", () => {
  for (const key of invalidKeys) {
    assert.equal(sharedTarget(`${list}&sharedTask=${encodeURIComponent(key)}`, boards), null);
    assert.equal(sharedTarget(`${list}&after=${encodeURIComponent(key)}`, boards), null);
  }
  for (const extra of ["sharedTask", "sharedTask=2&%73haredTask=2", "board=team", "section=tasks", "task=2", "inbox=x",
    "session=x", "planOffer=x", "revision=x", "blueprint=", "blueprint=../a", "sharedTask=2&blueprint=impl", "sharedTask=2&after=2"]) {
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
