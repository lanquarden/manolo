import assert from "node:assert/strict";
import test from "node:test";
import {
  confirmationFor, dashboardMessage, parseSpecText, readDashboardState, statusOf,
} from "./dashboard-model.ts";

const digest = (letter) => letter.repeat(64);
const spec = { title: "Home", widgets: [{ kind: "heading", text: "Today" }, { kind: "note", text: "All quiet." }] };
const version = (revision, letter) => ({ revision, spec, digest: digest(letter) });

test("readDashboardState rebuilds the published, draft and history projection", () => {
  const state = readDashboardState({
    current: version(3, "a"),
    draft: version(4, "b"),
    history: [version(2, "c")],
  });
  assert.deepEqual(state.current, version(3, "a"));
  assert.deepEqual(state.draft, version(4, "b"));
  assert.deepEqual(state.history, [version(2, "c")]);
});

test("readDashboardState keeps empty sections empty and drops a malformed history list", () => {
  assert.deepEqual(readDashboardState({ current: null, draft: null, history: [] }), {
    current: null, draft: null, history: [],
  });
  assert.deepEqual(readDashboardState({ current: null, draft: null, history: "nope" }).history, []);
});

test("readDashboardState refuses a revision the panel cannot confirm", () => {
  const invalid = [
    { current: { ...version(1, "a"), revision: 0 }, draft: null, history: [] },
    { current: { ...version(1, "a"), digest: "A".repeat(64) }, draft: null, history: [] },
    { current: { ...version(1, "a"), digest: digest("a") + "0" }, draft: null, history: [] },
    { current: { revision: 1, digest: digest("a"), spec: { title: "x", widgets: [{ kind: "link", text: "x" }] } }, draft: null, history: [] },
    { current: { revision: 1, digest: digest("a"), spec: { title: "", widgets: [] } }, draft: null, history: [] },
    { current: { revision: 1, digest: digest("a"), spec: { title: "x" } }, draft: null, history: [] },
  ];
  for (const value of invalid) assert.throws(() => readDashboardState(value), /Unexpected dashboard response/);
  assert.throws(() => readDashboardState(null), /Unexpected dashboard response/);
});

test("parseSpecText normalises the exact document the worker accepts", () => {
  const parsed = parseSpecText(JSON.stringify({
    title: "Home",
    revision: 9,
    widgets: [{ kind: "note", text: "Line one\nLine two", extra: true }],
  }));
  assert.deepEqual(parsed, { title: "Home", widgets: [{ kind: "note", text: "Line one\nLine two" }] });
});

test("parseSpecText rejects bad JSON, bad shape and bounded values", () => {
  assert.throws(() => parseSpecText("{"), /valid JSON/);
  assert.throws(() => parseSpecText("[]"), /must be an object/);
  assert.throws(() => parseSpecText(JSON.stringify({ title: "x".repeat(121), widgets: [] })), /limited to 120/);
  assert.throws(
    () => parseSpecText(JSON.stringify({ title: "x", widgets: Array.from({ length: 21 }, () => ({ kind: "note", text: "x" })) })),
    /at most 20 widgets/,
  );
  assert.throws(() => parseSpecText(JSON.stringify({ title: "x", widgets: [{ kind: "link", text: "x" }] })), /note or a heading/);
  assert.throws(() => parseSpecText(JSON.stringify({ title: "x", widgets: [{ kind: "note", text: "" }] })), /needs text/);
  assert.throws(
    () => parseSpecText(JSON.stringify({ title: "x", widgets: [{ kind: "note", text: "x".repeat(2001) }] })),
    /limited to 2000/,
  );
});

test("confirmationFor names exactly the revision, digest and current publication", () => {
  const confirmation = confirmationFor(version(4, "b"), 3);
  assert.deepEqual(confirmation, { revision: 4, digest: digest("b"), currentRevision: 3 });
  assert.deepEqual(Object.keys(confirmation), ["revision", "digest", "currentRevision"]);
  assert.equal(confirmationFor(version(1, "a"), null).currentRevision, null);
});

test("statusOf reads the client error status and ignores anything else", () => {
  assert.equal(statusOf(Object.assign(new Error("x"), { status: 409 })), 409);
  assert.equal(statusOf(new Error("x")), undefined);
  assert.equal(statusOf({ status: "409" }), undefined);
  assert.equal(statusOf(null), undefined);
});

test("dashboardMessage distinguishes a stale preview from a draft rejection", () => {
  assert.match(dashboardMessage(409, "publish"), /changed since the preview/);
  assert.match(dashboardMessage(409, "rollback"), /changed since the preview/);
  assert.match(dashboardMessage(409, "draft"), /changed or is busy/);
  assert.match(dashboardMessage(400, "publish"), /Refresh the dashboard/);
  assert.match(dashboardMessage(400, "draft"), /Draft rejected/);
  assert.match(dashboardMessage(413, "draft"), /too large/);
  assert.match(dashboardMessage(404, "load"), /unavailable/);
  assert.match(dashboardMessage(503, "load"), /unavailable/);
  assert.equal(dashboardMessage(undefined, "load"), "Could not reach Manolo. Check the connection and try again.");
});
