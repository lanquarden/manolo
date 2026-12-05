import assert from "node:assert/strict";
import { test } from "node:test";
import { parseTask, parseTaskItem, sameTaskRow, taskSummaryMeta } from "./model.ts";

const TASK = "a".repeat(32);
const row = (overrides = {}) => {
  const parsed = parseTask({ id: TASK, title: "Old report", status: "done", scheduled: false, ...overrides });
  assert.ok(parsed);
  return parsed;
};

// The metadata a collapsed History row keeps beside its state: the Blueprint and the date it last changed, and nothing the
// ledger did not send.
test("a compact History row names the Blueprint and the date it was last changed", () => {
  assert.equal(
    taskSummaryMeta(row({ blueprint: { id: "review" }, createdAt: "2026-01-01T08:00:00.000Z", updatedAt: "2026-01-02T09:30:00.000Z" })),
    "review · 2026-01-02"
  );
  // No Blueprint and no timestamps: what the row does not have is skipped, not rendered as a placeholder.
  assert.equal(taskSummaryMeta(row({ status: "failed" })), "No blueprint");
  assert.equal(taskSummaryMeta(row({ status: "cancelled", createdAt: "2026-01-03T00:00:00.000Z" })), "No blueprint · 2026-01-03");
  assert.equal(taskSummaryMeta(row({ status: "queued", scheduled: true, notBefore: "2026-02-01T00:00:00.000Z", blueprint: { id: "moving" } })), "moving");
});

// A background poll rebuilds every row object. Only an unchanged row may skip rendering, so the comparator has to notice
// every field the row displays - and must not rerender a focused, open row for a changed sibling.
test("only a row whose displayed fields are unchanged may skip rendering", () => {
  const left = row({
    blueprint: { id: "review" },
    progress: "Read one page",
    inboxItem: { id: "b".repeat(32), kind: "question", title: "Which day?", status: "open" },
  });
  const copy = row({
    blueprint: { id: "review" },
    progress: "Read one page",
    inboxItem: { id: "b".repeat(32), kind: "question", title: "Which day?", status: "open" },
  });
  assert.equal(sameTaskRow(left, copy), true);
  assert.notEqual(left, copy, "the poll hands over a new object; identity alone must not decide");

  const changes = [
    ["title", { title: "Renamed" }],
    ["status", { status: "failed" }],
    ["scheduled", { scheduled: true }],
    ["notBefore", { notBefore: "2026-03-01T00:00:00.000Z" }],
    ["createdAt", { createdAt: "2026-01-05T00:00:00.000Z" }],
    ["updatedAt", { updatedAt: "2026-01-05T00:00:00.000Z" }],
    ["blueprint", { blueprint: { id: "moving" } }],
    ["profile", { profile: { id: "fast", model: "fixture/test" } }],
    ["outcome", { outcome: "Sent the summary." }],
    ["failure", { failure: "Something failed." }],
    ["progress", { progress: "Read two pages" }],
    ["blocked", { blocked: "The worktree is missing." }],
    ["abortPending", { abortPending: true }],
    ["stopConfirmedAt", { stopConfirmedAt: "2026-01-06T00:00:00.000Z" }],
    ["inboxItem", { inboxItem: { id: "b".repeat(32), kind: "report", title: "Which day?", status: "open" } }],
  ];
  for (const [field, change] of changes) {
    assert.equal(sameTaskRow(left, { ...left, ...change }), false, `${field} must rerender its row`);
  }
  assert.equal(sameTaskRow(left, row({ title: "Another task" })), false, "a different Task is a different row");
});

// A Task detail's item is named by its title, and carries no body: the body is a read of its own, made while the item is on
// screen. An item written before titles existed has no heading this build can name, so it is not an item.
test('a Task item keeps its title and never carries a body', () => {
  const item = parseTaskItem({ id: TASK, kind: 'report', title: 'Billing panel', status: 'open' });
  assert.equal(item.title, 'Billing panel');
  assert.equal('prompt' in item, false);
  assert.equal('hasBody' in item, false);
  assert.equal('preview' in item, false);
  // A row with no title at all, or one that is only whitespace, is dropped rather than shown under invented text.
  assert.equal(parseTaskItem({ id: TASK, kind: 'report', prompt: 'Compare.', status: 'open' }), undefined);
  assert.equal(parseTaskItem({ id: TASK, kind: 'report', title: '   ', status: 'open' }), undefined);
  assert.equal(parseTaskItem({ id: TASK, kind: 'report', title: 'Later.', status: 'open', hasBody: true }).title, 'Later.');
});
