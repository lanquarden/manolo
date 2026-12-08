import assert from "node:assert/strict";
import { test } from "node:test";
import {
  compactCount,
  parseTaskDetail,
  parseTaskExecution,
  taskMetrics,
  taskTimeline,
  TIMELINE_INITIAL_ROWS,
} from "./model.ts";

const TASK = "a".repeat(32);
const ITEM = "b".repeat(32);

const detail = (overrides = {}) => parseTaskDetail({
  task: {
    id: TASK,
    title: "Prepare the preview",
    status: "running",
    scheduled: false,
    createdAt: "2026-01-01T08:00:00.000Z",
    items: [{
      id: ITEM, kind: "question", title: "Which day?", status: "answered",
      createdAt: "2026-01-01T09:00:00.000Z", respondedAt: "2026-01-01T10:00:00.000Z",
      deliveredAt: "2026-01-01T10:05:00.000Z",
    }],
    progress: [
      { note: "Working on it", at: "2026-01-01T09:30:00.000Z" },
      { note: "Started", at: "2026-01-01T08:30:00.000Z" },
    ],
    ...overrides,
  },
}).task;

// Recorded activity only: the creation time, progress notes and item stages the projection stamps, newest first. Nothing is
// inferred from `updatedAt` or from an event stream.
test("the timeline is recorded activity, newest first, with stages named apart", () => {
  const entries = taskTimeline(detail());
  assert.deepEqual(entries.map((entry) => entry.label), [
    "Answer delivered",
    "Question answered",
    "Progress",
    "Question opened",
    "Progress",
    "Task created",
  ]);
  assert.deepEqual(entries.map((entry) => entry.text).filter(Boolean), [
    "Which day?", "Which day?", "Working on it", "Which day?", "Started",
  ]);
  assert.equal(entries[0].source, "delivery");
  assert.equal(entries[1].source, "response");
  // `updatedAt` is the row's update, not an event: it never becomes a timeline row.
  assert.equal(taskTimeline(detail({ updatedAt: "2026-01-02T00:00:00.000Z" })).length, entries.length);
});

test("an invalid timestamp is skipped, and equal times use projection order then the fixed source order", () => {
  const at = "2026-01-01T09:00:00.000Z";
  const entries = taskTimeline(detail({
    items: [
      { id: ITEM, kind: "report", title: "Later", status: "open", createdAt: at },
      { id: "c".repeat(32), kind: "question", title: "Earlier index", status: "open", createdAt: at },
      { id: "d".repeat(32), kind: "question", title: "Bad time", status: "open", createdAt: "not-a-date" },
    ],
    progress: [{ note: "Same time", at }],
  }));
  // Equal times use the fixed source order (item before progress before created), then the projection's own index.
  assert.deepEqual(entries.map((entry) => entry.text ?? entry.label), [
    "Later", "Earlier index", "Same time", "Task created",
  ]);
  assert.equal(entries.some((entry) => entry.text === "Bad time"), false);
  assert.equal(TIMELINE_INITIAL_ROWS, 12);
});

// The approved compact notation. Input includes cache reads and writes once, output is output, and context is occupancy -
// never completion. A recorded zero is valid; no value is invented when a counter is missing.
test("compact metrics sum input including cache and never invent a value", () => {
  const usage = { input: 18_600, output: 1_800, cacheRead: 5_200, cacheWrite: 800 };
  assert.deepEqual(taskMetrics(usage, { tokens: 195_000, window: 500_000 }), [
    { text: "↑24.6k", label: "Total input 24600 tokens" },
    { text: "↓1.8k", label: "Total output 1800 tokens" },
    {
      text: "39%/500k",
      label: "Estimated context: 39% of 500000 tokens",
      title: "Estimated context: 39% of 500000 tokens",
    },
  ]);
  // More than a full window stays a real occupancy, with no clamp and no progress bar.
  assert.equal(taskMetrics(undefined, { tokens: 600_000, window: 500_000 })[0].text, "120%/500k");
  // Tokens without a window are still occupancy; a recorded zero is distinct from unavailable.
  assert.deepEqual(taskMetrics(undefined, { tokens: 0 }), [
    { text: "Context ≈0", label: "Estimated context: 0 tokens" },
  ]);
  assert.equal(taskMetrics(undefined, { tokens: 12_000 })[0].text, "Context ≈12k");
  assert.equal(taskMetrics(undefined, { tokens: 0, window: 0 })[0].text, "Context ≈0");
  assert.equal(taskMetrics(undefined, { tokens: -1 }), undefined);
  assert.equal(taskMetrics({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, undefined)?.[0].text, "↑0");
  assert.equal(taskMetrics({ input: 1, output: 2, cacheRead: 3 }, undefined), undefined);
  assert.equal(compactCount(999), "999");
  assert.equal(compactCount(1_000), "1k");
  assert.equal(compactCount(24_600), "24.6k");
  assert.equal(compactCount(500_000), "500k");
  assert.equal(compactCount(1_500_000), "1.5M");
});

// A failed tool is a tool result, never a failed Task: the execution projection keeps the tool error, and the Task row's
// failure field is a separate, terminal fact.
test("a failed tool stays a tool error", () => {
  const execution = parseTaskExecution({
    entries: [{ role: "assistant", text: "", tools: [{ name: "read", status: "error", output: "ENOENT" }] }],
  });
  assert.equal(execution.entries[0].tools[0].status, "error");
  const task = detail({ status: "done", outcome: "Done.", failure: undefined });
  assert.equal(task.status, "done");
  assert.equal(task.failure, undefined);
});

// A cancelled Task closes its open item with `status: cancelled` and `respondedAt` stamped by the ledger (task-store's
// cancel path), so the stage's word has to come from the item's own status. Calling that "answered" would report an answer
// the owner never gave.
test("a closed item's stage is named by its own status, never assumed to be an answer", () => {
  const closures = (status) => detail({
    items: [{
      id: ITEM, kind: "question", title: "Which day?", status,
      createdAt: "2026-01-01T09:00:00.000Z", respondedAt: "2026-01-01T10:00:00.000Z",
    }],
  });
  const stage = (status) => taskTimeline(closures(status)).find((entry) => entry.source === "response");
  assert.equal(stage("answered").label, "Question answered");
  assert.equal(stage("declined").label, "Question declined");
  assert.equal(stage("cancelled").label, "Question cancelled");
  // `fenced` is the Inbox's "set aside", not an answer either.
  assert.equal(stage("fenced").label, "Question set aside");
  assert.deepEqual(taskTimeline(closures("cancelled")).filter((entry) => entry.source === "response" || entry.source === "item")
    .map((entry) => entry.label), ["Question cancelled", "Question opened"]);
});
