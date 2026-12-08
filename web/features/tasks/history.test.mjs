import assert from "node:assert/strict";
import { test } from "node:test";
import {
  deliveryCue,
  filterActiveTasks,
  parseTask,
  parseTaskDetail,
  parseTaskItem,
  sameTaskRow,
  taskActivityLine,
  taskFactLines,
  taskQuickActivity,
  taskState,
} from "./model.ts";

const TASK = "a".repeat(32);
const row = (overrides = {}) => {
  const parsed = parseTask({ id: TASK, title: "Old report", status: "done", scheduled: false, ...overrides });
  assert.ok(parsed);
  return parsed;
};

// The badge tells the ledger's state, and only evidence changes its words. A scheduled Task is still queued; a blocked
// Task is still running; a waiting Task says "Waiting for input" only when an open owner item proves it.
test("the state badge uses the six ledger states and only owner evidence for waiting", () => {
  assert.deepEqual(taskState(row({ status: "queued" })), { label: "Queued", status: "queued", blocked: false });
  assert.deepEqual(taskState(row({ status: "queued", scheduled: true })), { label: "Scheduled", status: "queued", blocked: false });
  assert.deepEqual(taskState(row({ status: "running" })), { label: "Running", status: "running", blocked: false });
  assert.deepEqual(taskState(row({ status: "running", blocked: "The worktree is missing." })),
    { label: "Running", status: "running", blocked: true });
  assert.deepEqual(taskState(row({ status: "waiting" })), { label: "Waiting", status: "waiting", blocked: false });
  assert.deepEqual(
    taskState(row({
      status: "waiting",
      inboxItem: { id: "b".repeat(32), kind: "question", title: "Which day?", status: "open" },
    })),
    { label: "Waiting for input", status: "waiting", blocked: false }
  );
  // A closed item is not an owner wait any more.
  assert.equal(taskState(row({
    status: "waiting",
    inboxItem: { id: "b".repeat(32), kind: "question", title: "Which day?", status: "answered" },
  })).label, "Waiting");
  for (const [status, label] of [["done", "Done"], ["failed", "Failed"], ["cancelled", "Cancelled"]]) {
    assert.equal(taskState(row({ status })).label, label);
  }
});

// Quick view's precedence: terminal outcome/failure/stop evidence, then a blocker, then an open owner item, then a known
// schedule, then the latest progress, then a state-specific absence. Each case is one row's fields, never a guess.
test("Quick view's one activity follows the documented precedence", () => {
  assert.equal(taskQuickActivity(row({
    status: "done", outcome: "Sent the summary.", blocked: "ignored", progress: "ignored",
  })).source, "outcome");
  assert.equal(taskQuickActivity(row({ status: "failed", failure: "The model request failed." })).source, "failure");
  assert.equal(taskQuickActivity(row({ status: "cancelled" })).text, "Cancelled before dispatch");
  assert.equal(taskQuickActivity(row({ status: "cancelled", abortPending: true })).text, "Worker stop not confirmed yet");
  assert.match(
    taskQuickActivity(row({ status: "cancelled", stopConfirmedAt: "2026-01-02T09:30:00.000Z" })).text,
    /^Worker stopped /
  );
  assert.equal(taskQuickActivity(row({
    status: "running", blocked: "The worktree is missing.", progress: "Working.",
  })).source, "blocker");
  assert.equal(taskQuickActivity(row({
    status: "waiting",
    inboxItem: { id: "b".repeat(32), kind: "report", title: "Review the draft", status: "open" },
    progress: "Waiting.",
  })).label, "Owner report");
  assert.equal(taskQuickActivity(row({
    status: "queued", scheduled: true, notBefore: "2026-02-01T00:00:00.000Z",
  })).source, "schedule");
  assert.deepEqual(
    taskQuickActivity(row({ status: "running", progress: "Read one page" })),
    { source: "progress", label: "Latest progress", text: "Read one page" }
  );
  // The absence is state-specific and never an invented reason.
  assert.equal(taskQuickActivity(row({ status: "queued" })).text, "Waiting for a worker");
  assert.equal(taskQuickActivity(row({ status: "running" })).text, "No progress reported yet");
  assert.equal(taskQuickActivity(row({ status: "waiting" })).text, "Waiting reason not available.");
  assert.equal(taskQuickActivity(row({ status: "done" })).text, "No outcome text recorded");
  assert.equal(taskActivityLine(row({ status: "running", progress: "Read one page" })), "Latest progress: Read one page");
  assert.equal(taskActivityLine(row({ status: "queued" })), "Waiting for a worker");
});

// The Active fallback narrows the ledger's unfiltered first 100 rows: exact status, exact Blueprint, trimmed title
// substring. Running includes blocked; Queued excludes scheduled; text never claims to match task input.
test("Active filters narrow the loaded rows by state, Blueprint and title", () => {
  const tasks = [
    row({ id: "1".repeat(32), title: "Scheduled cleanup", status: "queued", scheduled: true, blueprint: { id: "ops" } }),
    row({ id: "2".repeat(32), title: "Plain queue", status: "queued", blueprint: { id: "ops" } }),
    row({ id: "3".repeat(32), title: "Blocked runner", status: "running", blocked: "Missing worktree", blueprint: { id: "dev" } }),
    row({ id: "4".repeat(32), title: "Waiting on you", status: "waiting", blueprint: { id: "dev" } }),
    row({ id: "5".repeat(32), title: "Finished, not active", status: "done", blueprint: { id: "dev" } }),
  ];
  const ids = (filters) => filterActiveTasks(tasks, filters).map((task) => task.id[0]);
  assert.deepEqual(ids({ status: "all", blueprint: "", text: "" }), ["1", "2", "3", "4"]);
  assert.deepEqual(ids({ status: "queued", blueprint: "", text: "" }), ["2"]);
  assert.deepEqual(ids({ status: "scheduled", blueprint: "", text: "" }), ["1"]);
  assert.deepEqual(ids({ status: "running", blueprint: "", text: "" }), ["3"]);
  assert.deepEqual(ids({ status: "waiting", blueprint: "", text: "" }), ["4"]);
  assert.deepEqual(ids({ status: "all", blueprint: "dev", text: "" }), ["3", "4"]);
  assert.deepEqual(ids({ status: "all", blueprint: "", text: "  RUNNER " }), ["3"]);
  assert.deepEqual(ids({ status: "all", blueprint: "", text: "not a title" }), []);
});

// The facts a Quick view expands: no status line (the badge owns it), no activity or outcome (the summary owns those), and
// nothing invented for a field the ledger left out. Child counts need API change A1, so none are claimed.
test("expanded facts show what the row carries and no guessed hierarchy", () => {
  const task = row({
    blueprint: { id: "review" },
    profile: { id: "fast", model: "fixture/test", thinkingLevel: "high" },
    createdAt: "2026-01-01T08:00:00.000Z",
    updatedAt: "2026-01-02T09:30:00.000Z",
    progress: "Read one page",
    outcome: "Sent the summary.",
  });
  const lines = taskFactLines(task);
  assert.ok(lines.includes("Blueprint: review"));
  assert.ok(lines.includes("Profile: fast · fixture/test · high"));
  assert.ok(lines.some((line) => line.startsWith("Created ")));
  assert.ok(lines.some((line) => line.startsWith("Last changed ")));
  assert.equal(lines.some((line) => line.startsWith("Status:")), false);
  assert.equal(lines.some((line) => line.includes("Read one page")), false);
  assert.equal(lines.some((line) => line.includes("Sent the summary.")), false);
  assert.equal(lines.some((line) => /child/i.test(line)), false);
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

const OPEN_ID = "c".repeat(32);
const detail = (task) => parseTaskDetail({ task, transcript: [] }).task;

// A detail carries the ledger's own pick of the item the Task is on: `activeItem` is the newest **open** item, and only when
// nothing is open the newest item. The row's `inboxItem` is merely the newest item, so it may name one the owner has already
// closed - or, on a stale row, one that is open while the ledger's pick is not. The badge and the activity line read the
// authoritative field where it exists, and the row's summary only where it does not.
test("a detail's badge and activity read the authoritative item, not the row's newest summary", () => {
  const answered = {
    id: "b".repeat(32), kind: "question", title: "Which day?", status: "answered",
    createdAt: "2026-01-01T09:00:00.000Z", respondedAt: "2026-01-01T10:00:00.000Z",
  };
  const open = {
    id: OPEN_ID, kind: "report", title: "Review the draft", status: "open",
    createdAt: "2026-01-01T11:00:00.000Z",
  };
  // The newest item is answered, an older one is still open: `activeItem` names the open one, and that is what the Task is on.
  const waiting = detail({
    id: TASK, title: "Prepare the preview", status: "waiting", scheduled: false, input: "",
    items: [answered, open], activeItem: open, progress: [{ note: "Drafted it", at: "2026-01-01T09:30:00.000Z" }],
  });
  assert.equal(taskState(waiting).label, "Waiting for input");
  assert.deepEqual(taskQuickActivity(waiting), { source: "owner", label: "Owner report", text: "Review the draft" });

  // The other direction matters too: a stale row summary that still says "open" is overruled by an answered `activeItem`, so
  // the detail never claims an owner item the ledger has closed.
  const settled = detail({
    id: TASK, title: "Prepare the preview", status: "running", scheduled: false, input: "",
    inboxItem: { id: OPEN_ID, kind: "question", title: "Which day?", status: "open" },
    items: [answered], activeItem: answered, progress: [{ note: "Read one page", at: "2026-01-01T09:30:00.000Z" }],
  });
  assert.equal(taskState(settled).label, "Running");
  assert.deepEqual(taskQuickActivity(settled), { source: "progress", label: "Latest progress", text: "Read one page" });

  // A list row has no `activeItem`, so its newest-item summary is still the one owner fact it carries.
  assert.equal(taskState(row({
    status: "waiting",
    inboxItem: { id: "b".repeat(32), kind: "question", title: "Which day?", status: "open" },
  })).label, "Waiting for input");
});

// A delivered answer is what the running Task resumed on, so it is newer news than the progress note it came back to. Only
// the ledger's own `deliveredAt` stamp proves it: an answer that was merely claimed ranks where it did before.
test("a recorded delivery leads the activity line ahead of the progress it resumed into", () => {
  const answered = {
    id: "b".repeat(32), kind: "question", title: "Which day?", status: "answered",
    createdAt: "2026-01-01T09:00:00.000Z", respondedAt: "2026-01-01T10:00:00.000Z",
  };
  const delivered = detail({
    id: TASK, title: "Prepare the preview", status: "running", scheduled: false, input: "",
    items: [{ ...answered, deliveredAt: "2026-01-01T10:05:00.000Z" }], progress: [{ note: "Read one page", at: "2026-01-01T11:00:00.000Z" }],
  });
  assert.deepEqual(taskQuickActivity(delivered),
    { source: "delivery", label: "Resumed", text: "The answer was delivered to the running Task." });
  assert.equal(taskActivityLine(delivered), "Resumed: The answer was delivered to the running Task.");

  // A claim is not a delivery: without the stamp the progress note still leads.
  const claimed = detail({
    id: TASK, title: "Prepare the preview", status: "running", scheduled: false, input: "",
    items: [answered], progress: [{ note: "Read one page", at: "2026-01-01T11:00:00.000Z" }],
  });
  assert.deepEqual(taskQuickActivity(claimed), { source: "progress", label: "Latest progress", text: "Read one page" });

  // A newer open item is the state that matters, and a block is what the owner has to read: both still win.
  assert.equal(taskQuickActivity(detail({
    id: TASK, title: "Prepare the preview", status: "running", scheduled: false, input: "",
    items: [{ ...answered, deliveredAt: "2026-01-01T10:05:00.000Z" }],
    activeItem: { id: OPEN_ID, kind: "report", title: "Review the draft", status: "open" },
  })).source, "owner");
  assert.equal(taskQuickActivity(detail({
    id: TASK, title: "Prepare the preview", status: "running", scheduled: false, input: "",
    blocked: "The task worktree is missing.",
    items: [{ ...answered, deliveredAt: "2026-01-01T10:05:00.000Z" }],
  })).source, "blocker");
  // A Task that is not running has nothing to resume: its own state is the answer.
  assert.equal(taskQuickActivity(detail({
    id: TASK, title: "Prepare the preview", status: "queued", scheduled: false, input: "",
    items: [{ ...answered, deliveredAt: "2026-01-01T10:05:00.000Z" }],
  })).text, "Waiting for a worker");
});

// The answer the Task is at is its newest one. An older answer's delivery is history: it must not be reported as the
// current resume while the newest answer is still waiting for the admission's own `deliveredAt` stamp. The precedence is
// the approved one - blocker > owner item > delivery > schedule > progress - and an older delivery is not this resume.
test("an older delivered answer never masks the unconfirmed current resume", () => {
  const older = {
    id: "b".repeat(32), kind: "question", title: "Which day?", status: "answered",
    createdAt: "2026-01-01T09:00:00.000Z", respondedAt: "2026-01-01T10:00:00.000Z",
    deliveredAt: "2026-01-01T10:05:00.000Z",
  };
  const current = {
    id: "d".repeat(32), kind: "question", title: "Which hour?", status: "answered",
    createdAt: "2026-01-01T12:00:00.000Z", respondedAt: "2026-01-01T12:30:00.000Z",
  };
  const task = (items, activeItem) => detail({
    id: TASK, title: "Prepare the preview", status: "running", scheduled: false, input: "",
    // Newest first, as the projection orders them: the current answer has no delivery stamp, the older one does.
    items, activeItem, progress: [{ note: "Read one page", at: "2026-01-01T13:00:00.000Z" }],
  });
  const resuming = task([current, older], current);
  assert.equal(taskQuickActivity(resuming).source, "progress",
    "an older delivery must not stand in for the current resume");
  assert.equal(deliveryCue(resuming), "Resuming — delivery not confirmed.",
    "the unconfirmed current resume is what the cue has to name");

  // Once the current answer carries the stamp, the delivery is the news again - the older item does not decide it either way.
  const delivered = task([{ ...current, deliveredAt: "2026-01-01T12:35:00.000Z" }, older],
    { ...current, deliveredAt: "2026-01-01T12:35:00.000Z" });
  assert.deepEqual(taskQuickActivity(delivered),
    { source: "delivery", label: "Resumed", text: "The answer was delivered to the running Task." });
  assert.equal(deliveryCue(delivered), "Resumed: the answer was delivered to the running Task.");
});
