// The Activity feed's model: private Task activity merged from the lists one Tasks read answers, ordered by the ledger's
// last recorded update, and narrowed by filters over exactly the loaded rows.
//
// The assertions that matter here are the honest ones: a Task is never relabelled as an execution or a run, a row with no
// recorded time is not presented as the newest one, and a filter never reads as a ledger query it is not.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ACTIVITY_STATUSES,
  activityFilterApplied,
  filterTaskActivity,
  taskActivityFeed,
  taskActivityUpdatedLabel,
  taskUpdatedAt,
} from "./activity-feed.ts";
import { parseTask } from "./model.ts";

const id = (character) => character.repeat(32);
const task = (overrides) => {
  const parsed = parseTask({
    id: id("a"),
    title: "A task",
    status: "done",
    scheduled: false,
    ...overrides,
  });
  assert.ok(parsed, `the fixture row parsed: ${JSON.stringify(overrides)}`);
  return parsed;
};

test("the feed merges active and history, one row per Task, newest recorded update first", () => {
  const older = task({ id: id("1"), status: "running", title: "Older active", updatedAt: "2026-01-01T09:00:00.000Z" });
  const newest = task({ id: id("2"), status: "done", title: "Newest finished", updatedAt: "2026-01-03T09:00:00.000Z" });
  const middle = task({ id: id("3"), status: "failed", title: "Middle finished", updatedAt: "2026-01-02T09:00:00.000Z" });
  // A row the projection carries twice (an appended page overlapping a poll) is still one row.
  const feed = taskActivityFeed({ active: [older], history: [middle, newest, middle] });
  assert.deepEqual(feed.map((row) => row.title), ["Newest finished", "Middle finished", "Older active"]);
  assert.deepEqual(feed.map((row) => row.id), [id("2"), id("3"), id("1")]);
  // Ordering is the feed's, and the rows themselves are untouched: nothing is added to say "execution", "run" or "branch".
  assert.deepEqual(Object.keys(feed[0]).sort(), Object.keys(newest).sort());
  assert.equal(feed[0].status, "done");
});

test("a row without an update sorts by its creation time, and a row with neither sorts last", () => {
  const legacy = task({ id: id("1"), title: "No time at all", updatedAt: undefined, createdAt: undefined });
  const created = task({ id: id("2"), title: "Created only", updatedAt: undefined, createdAt: "2026-01-02T09:00:00.000Z" });
  const updated = task({ id: id("3"), title: "Updated later", updatedAt: "2026-01-03T09:00:00.000Z", createdAt: "2026-01-01T09:00:00.000Z" });
  const feed = taskActivityFeed({ active: [legacy], history: [created, updated] });
  assert.deepEqual(feed.map((row) => row.title), ["Updated later", "Created only", "No time at all"]);
  // A time the row does carry but this build cannot parse is no time, never the epoch presented as "oldest known".
  assert.equal(taskUpdatedAt({ updatedAt: "not a date", createdAt: "2026-01-02T09:00:00.000Z" }),
    Date.parse("2026-01-02T09:00:00.000Z"));
  assert.equal(taskUpdatedAt({ updatedAt: "not a date" }), undefined);
});

test("equal times keep a deterministic order, so a refresh cannot reshuffle them", () => {
  const at = "2026-01-01T09:00:00.000Z";
  const left = task({ id: id("1"), title: "One", updatedAt: at });
  const right = task({ id: id("2"), title: "Two", updatedAt: at });
  assert.deepEqual(taskActivityFeed({ active: [left, right], history: [] }).map((row) => row.title), ["One", "Two"]);
  assert.deepEqual(taskActivityFeed({ active: [], history: [right, left] }).map((row) => row.title), ["One", "Two"]);
});

test("filters compare the ledger's exact state and only the fields a loaded row carries", () => {
  const scheduled = task({ id: id("1"), status: "queued", scheduled: true, title: "Scheduled move",
    blueprint: { id: "moving" }, updatedAt: "2026-01-04T09:00:00.000Z" });
  const running = task({ id: id("2"), status: "running", title: "Lease summary", progress: "Read three pages",
    blueprint: { id: "review" }, updatedAt: "2026-01-03T09:00:00.000Z" });
  const failed = task({ id: id("3"), status: "failed", title: "Nightly build", failure: "The model request failed.",
    updatedAt: "2026-01-02T09:00:00.000Z" });
  const rows = taskActivityFeed({ active: [running, scheduled], history: [failed] });
  const filters = (overrides = {}) => ({ status: "all", blueprint: "", text: "", ...overrides });

  // A scheduled Task is queued, and a queued filter keeps it; "running" is not a claim about a queued Task.
  assert.deepEqual(filterTaskActivity(rows, filters({ status: "queued" })).map((row) => row.title), ["Scheduled move"]);
  assert.deepEqual(filterTaskActivity(rows, filters({ status: "running" })).map((row) => row.title), ["Lease summary"]);
  assert.deepEqual(filterTaskActivity(rows, filters({ status: "failed" })).map((row) => row.title), ["Nightly build"]);
  assert.deepEqual(filterTaskActivity(rows, filters({ blueprint: "review" })).map((row) => row.title), ["Lease summary"]);
  // The search reads only what the row itself carries: title, progress, outcome, failure, blocker and the Blueprint id.
  assert.deepEqual(filterTaskActivity(rows, filters({ text: "LEASE" })).map((row) => row.title), ["Lease summary"]);
  assert.deepEqual(filterTaskActivity(rows, filters({ text: "model request" })).map((row) => row.title), ["Nightly build"]);
  assert.deepEqual(filterTaskActivity(rows, filters({ text: "moving" })).map((row) => row.title), ["Scheduled move"]);
  assert.deepEqual(filterTaskActivity(rows, filters({ text: "  " })).length, 3);
  assert.deepEqual(filterTaskActivity(rows, filters({ text: "nothing here" })), []);
  // The filters combine.
  assert.deepEqual(filterTaskActivity(rows, filters({ status: "running", blueprint: "review", text: "lease" })).length, 1);
  assert.deepEqual(filterTaskActivity(rows, filters({ status: "done" })), []);
});

test("the bar reports itself, and its options are the ledger's six states", () => {
  assert.deepEqual(ACTIVITY_STATUSES.map((option) => option.value), ["all", "queued", "running", "waiting", "done", "failed", "cancelled"]);
  for (const option of ACTIVITY_STATUSES) {
    assert.equal(/execution|run\b|branch/i.test(option.label), false, `a filter is not an execution: ${option.label}`);
  }
  assert.equal(activityFilterApplied({ status: "all", blueprint: "", text: "" }), false);
  // Whitespace is not a filter: the placeholder-style empty text matches everything and is not reported as narrowing.
  assert.equal(activityFilterApplied({ status: "all", blueprint: "", text: "   " }), false);
  assert.equal(activityFilterApplied({ status: "waiting", blueprint: "", text: "" }), true);
  assert.equal(activityFilterApplied({ status: "all", blueprint: "review", text: "" }), true);
  assert.equal(activityFilterApplied({ status: "all", blueprint: "", text: "lease" }), true);
});

test("a feed row states its own last change, or says the time is not recorded", () => {
  const updated = task({ updatedAt: "2026-01-03T09:00:00.000Z", createdAt: "2026-01-01T09:00:00.000Z" });
  assert.match(taskActivityUpdatedLabel(updated), /^Last changed /);
  // Sorted by its creation time, so the row says that rather than claiming an update the ledger never recorded.
  const createdOnly = task({ updatedAt: undefined, createdAt: "2026-01-02T09:00:00.000Z" });
  assert.match(taskActivityUpdatedLabel(createdOnly), /^Created .* · no update recorded$/);
  // Nothing to state: not an empty line, and not the epoch.
  assert.equal(taskActivityUpdatedLabel(task({ updatedAt: undefined, createdAt: undefined })), "Update time not recorded");
  assert.equal(taskActivityUpdatedLabel(task({ updatedAt: "not a date", createdAt: undefined })), "Update time not recorded");
});
