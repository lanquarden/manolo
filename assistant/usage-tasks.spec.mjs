import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { usageTasks } from "./usage-proof/usage-tasks.ts";

const RUN = "11111111-1111-4111-8111-111111111111";
const RUN2 = "22222222-2222-4222-8222-222222222222";
const RUN3 = "33333333-3333-4333-8333-333333333333";
const RUN4 = "44444444-4444-4444-8444-444444444444";
const RUN5 = "55555555-5555-4555-8555-555555555555";
const RUN6 = "66666666-6666-4666-8666-666666666666";
const CANARY = "PRIVATE TITLE OR PROSE CANARY";

function fixture(t) {
	const dir = mkdtempSync(join(tmpdir(), "usage-tasks-"));
	const db = new DatabaseSync(join(dir, "manolo-tasks.sqlite"));
	t.after(() => {
		db.close();
		rmSync(dir, { recursive: true, force: true });
	});
	db.exec(`
		CREATE TABLE queue_receipts (
			seq INTEGER PRIMARY KEY, owner TEXT NOT NULL, requestId TEXT NOT NULL, fingerprint TEXT NOT NULL,
			runId TEXT, session TEXT, body TEXT,
			UNIQUE(owner,requestId), UNIQUE(owner,runId), UNIQUE(owner,session));
		CREATE TABLE task_moves (
			owner TEXT, session TEXT, runId TEXT, source TEXT, destination TEXT,
			done INTEGER DEFAULT 0, PRIMARY KEY(owner, session));
		CREATE TABLE build_plans (
			owner TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL, body TEXT NOT NULL,
			state TEXT NOT NULL, source TEXT, request TEXT NOT NULL, fingerprint TEXT NOT NULL,
			PRIMARY KEY(owner,id,revision), UNIQUE(owner,request));
		CREATE TABLE supervision_tasks (
			owner TEXT NOT NULL, runId TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0,
			closed INTEGER NOT NULL DEFAULT 0, activity TEXT NOT NULL DEFAULT 'unknown',
			busy INTEGER NOT NULL DEFAULT 0, answeredAt INTEGER NOT NULL DEFAULT 0,
			feedback TEXT NOT NULL DEFAULT 'unknown', feedbackGeneration INTEGER NOT NULL DEFAULT -1,
			dispatched TEXT, initial TEXT, lastReport INTEGER, PRIMARY KEY(owner,runId));
		CREATE TABLE supervision_events (
			seq INTEGER PRIMARY KEY, owner TEXT NOT NULL, runId TEXT NOT NULL,
			body TEXT NOT NULL, reportId TEXT, UNIQUE(owner,runId,reportId));
	`);
	let seq = 0;
	function insert({
		owner = "owner-a", session = "session-a", workspace = "project-a", runId = RUN,
		taskId = "MAN-7", itemId = "", status = "sent", plans = [], moved, done = 0,
		body = undefined, requestId = undefined,
	} = {}) {
		const run = {
			...(taskId === null ? {} : { taskId }),
			id: runId, itemId, title: CANARY, workspace, session, at: 10, status,
		};
		db.prepare(
			"INSERT INTO queue_receipts(seq,owner,requestId,fingerprint,runId,session,body) VALUES(?,?,?,?,?,?,?)",
		).run(++seq, owner, requestId ?? `request-${seq}`, "0".repeat(64), runId, session,
			body === undefined ? JSON.stringify(run) : body);
		if (moved !== undefined || done !== 0)
			db.prepare("INSERT INTO task_moves(owner,session,runId,source,destination,done) VALUES(?,?,?,?,?,?)")
				.run(owner, session, runId, workspace, moved ?? "", done);
		for (const [revision, state, source] of plans) {
			db.prepare("INSERT INTO build_plans(owner,id,revision,body,state,source,request,fingerprint) VALUES(?,?,?,?,?,?,?,?)")
				.run(owner, runId, revision, JSON.stringify({ title: CANARY, original: CANARY }),
					state, source, `plan-${seq}-${revision}`, "1".repeat(64));
		}
	}
	function supervision(runId = RUN, owner = "owner-a", session = "session-a") {
		db.prepare("INSERT OR REPLACE INTO supervision_tasks(owner,runId,initial,lastReport) VALUES(?,?,?,?)")
			.run(owner, runId, JSON.stringify({ brief: CANARY }), 1);
		db.prepare("INSERT INTO supervision_events(owner,runId,body,reportId) VALUES(?,?,?,?)").run(
			owner, runId,
			JSON.stringify({ kind: "report", report: { id: "done-1", kind: "completed", summary: CANARY, detail: CANARY } }),
			"done-1",
		);
	}
	return { dir, db, insert, supervision, read: (session = "session-a", workspace = "project-a", owner = "owner-a") =>
		usageTasks(dir, owner)(session, workspace) };
}

test("exact owner-visible assignment metadata only; no prose, outcome or deliverable", (t) => {
	const f = fixture(t);
	f.insert({ plans: [[1, "approved", null]] });
	f.supervision();
	const metadata = f.read();
	assert.deepEqual(metadata, { assignment: "Today:task:MAN-7", assignmentSource: "Today request" });
	assert.deepEqual(Object.keys(metadata).sort(), ["assignment", "assignmentSource"]);
	for (const key of ["task", "trigger", "outcome", "deliverable", "activity", "agent", "grid", "sector", "initiative", "provider"])
		assert.equal(Object.hasOwn(metadata, key), false, key);
	assert.equal(JSON.stringify(metadata).includes(CANARY), false);

	// Owner, session and current project are all required; another owner or
	// session sharing an ID space cannot borrow this assignment.
	assert.deepEqual(f.read("session-a", "project-a", "owner-b"), {});
	assert.deepEqual(f.read("session-b", "project-a", "owner-a"), {});
	assert.deepEqual(f.read("session-a", "project-b", "owner-a"), {});
	for (const [session, workspace] of [["", "project-a"], ["../session", "project-a"],
		["session-a", ""], ["session-a", "https://state.invalid"]])
		assert.deepEqual(f.read(session, workspace), {});

	// Separate owners may reuse identical local session/project/run IDs; their
	// metadata is still read by owner.
	f.insert({ owner: "owner-b", session: "session-a", workspace: "project-a", runId: RUN, taskId: "MAN-9",
		plans: [[1, "approved", null]] });
	assert.deepEqual(f.read("session-a", "project-a", "owner-a"), { assignment: "Today:task:MAN-7", assignmentSource: "Today request" });
	assert.deepEqual(f.read("session-a", "project-a", "owner-b"), { assignment: "Today:task:MAN-9", assignmentSource: "Today request" });

	// Legacy receipts without taskId remain exactly grouped by their stable run ID.
	f.insert({ owner: "owner-c", session: "session-c", workspace: "project-a", runId: RUN2, taskId: null });
	assert.deepEqual(f.read("session-c", "project-a", "owner-c"), { assignment: `Today:task:${RUN2}` });
});

test("completed task moves and pending move intents are distinct", (t) => {
	const f = fixture(t);
	f.insert({ session: "moved", workspace: "project-a", moved: "project-b", done: 1,
		plans: [[1, "approved", null]] });
	assert.deepEqual(f.read("moved", "project-b"), { assignment: "Today:task:MAN-7", assignmentSource: "Today request" });
	assert.deepEqual(f.read("moved", "project-a"), {});
	f.insert({ session: "pending", runId: RUN2, workspace: "project-a", moved: "project-b", done: 0,
		plans: [[1, "approved", null]] });
	assert.deepEqual(f.read("pending", "project-a"), { assignment: "Today:task:MAN-7", assignmentSource: "Today request" });
	assert.deepEqual(f.read("pending", "project-b"), {});
	// A failed move still belongs to the original project, not the destination.
	f.insert({ session: "bad-move", runId: RUN3, workspace: "project-a", moved: "../elsewhere", done: 1 });
	assert.deepEqual(f.read("bad-move", "project-a"), {});
	assert.deepEqual(f.read("bad-move", "../elsewhere"), {});
});

test("assignment source labels come only from the exact approved plan source or a scheduled occurrence", (t) => {
	const f = fixture(t);
	f.insert({ session: "sched", runId: RUN, workspace: "p", itemId: "item-1",
		plans: [[1, "approved", "item:item-1"]] });
	assert.deepEqual(f.read("sched", "p"), { assignment: "Today:task:MAN-7", assignmentSource: "Today schedule" });
	// The run receipt's itemId is enough for a legacy schedule with no plan row.
	f.insert({ session: "legacy-sched", runId: RUN2, workspace: "p", itemId: "item-2" });
	assert.deepEqual(f.read("legacy-sched", "p"), { assignment: "Today:task:MAN-7", assignmentSource: "Today schedule" });
	f.insert({ session: "proposal", runId: RUN3, workspace: "p",
		plans: [[1, "approved", "proposal:card-42"]] });
	assert.deepEqual(f.read("proposal", "p"), { assignment: "Today:task:MAN-7", assignmentSource: "Today proposal" });
	f.insert({ session: "direct", runId: RUN4, workspace: "p", plans: [[1, "approved", null]] });
	assert.deepEqual(f.read("direct", "p"), { assignment: "Today:task:MAN-7", assignmentSource: "Today request" });
	f.insert({ session: "empty-source", runId: RUN5, workspace: "p", plans: [[1, "approved", ""]] });
	assert.deepEqual(f.read("empty-source", "p"), { assignment: "Today:task:MAN-7", assignmentSource: "Today request" });
});

test("ambiguous, mismatched, superseded or malformed plan history omits source without dropping assignment", (t) => {
	const f = fixture(t);
	f.insert({ session: "ambiguous", runId: RUN, workspace: "p", itemId: "item-1",
		plans: [[1, "approved", "item:item-1"], [2, "approved", "item:item-1"]] });
	assert.deepEqual(f.read("ambiguous", "p"), { assignment: "Today:task:MAN-7" });
	f.insert({ session: "wrong-source", runId: RUN2, workspace: "p", itemId: "item-1",
		plans: [[1, "approved", "item:item-2"]] });
	assert.deepEqual(f.read("wrong-source", "p"), { assignment: "Today:task:MAN-7" });
	f.insert({ session: "review-only", runId: RUN3, workspace: "p",
		plans: [[1, "review", "proposal:card-1"]] });
	assert.deepEqual(f.read("review-only", "p"), { assignment: "Today:task:MAN-7" });
	f.insert({ session: "prose-source", runId: RUN4, workspace: "p",
		plans: [[1, "approved", `proposal:${CANARY}`]] });
	assert.deepEqual(f.read("prose-source", "p"), { assignment: "Today:task:MAN-7" });
	f.insert({ session: "no-plan", runId: RUN5, workspace: "p" });
	assert.deepEqual(f.read("no-plan", "p"), { assignment: "Today:task:MAN-7" });
});

test("malformed or mismatched receipt, run and unsafe labels fail closed", (t) => {
	const f = fixture(t);
	for (const [session, options] of [
		["bad-json", { runId: RUN, body: "{" }],
		["array-body", { runId: RUN, body: "[]" }],
		["big-body", { runId: RUN, body: `{"id":"x","pad":"${"x".repeat(66000)}"}` }],
		["wrong-run", { runId: RUN, body: JSON.stringify({ id: RUN2, session: "wrong-run", workspace: "p",
			itemId: "", taskId: "MAN-1", status: "sent" }) }],
		["wrong-session", { runId: RUN, body: JSON.stringify({ id: RUN, session: "other", workspace: "p",
			itemId: "", taskId: "MAN-1", status: "sent" }) }],
		["claimed", { runId: RUN, session: "claimed", workspace: "p", status: "claimed" }],
		["bad-workspace", { runId: RUN, session: "bad-workspace", workspace: "p",
			body: JSON.stringify({ id: RUN, session: "bad-workspace", workspace: "https://state.invalid",
				itemId: "", taskId: "MAN-1", status: "sent" }) }],
		["bad-item", { runId: RUN, session: "bad-item", workspace: "p",
			body: JSON.stringify({ id: RUN, session: "bad-item", workspace: "p",
				itemId: 42, taskId: "MAN-1", status: "sent" }) }],
	]) f.insert({ owner: `owner-${session}`, session, workspace: "p", ...options });
	for (const session of ["bad-json", "array-body", "big-body", "wrong-run", "wrong-session", "claimed",
		"bad-workspace", "bad-item"]) assert.deepEqual(f.read(session, "p", `owner-${session}`), {}, session);

	// A malformed task label falls back to the exact stable run ID; prose never leaves the DB.
	f.insert({ session: "bad-task-label", runId: RUN3, workspace: "p",
		plans: [[1, "approved", null]],
		body: JSON.stringify({ id: RUN3, session: "bad-task-label", workspace: "p", itemId: "",
			taskId: CANARY, status: "sent" }) });
	const safe = f.read("bad-task-label", "p");
	assert.deepEqual(safe, { assignment: `Today:task:${RUN3}`, assignmentSource: "Today request" });
	assert.equal(JSON.stringify(safe).includes(CANARY), false);
});

test("binding, approved plans and supervision alone cannot establish submission", (t) => {
	const f = fixture(t);
	for (const [status, runId] of [["bound", RUN4], ["failed", RUN5], ["sent", RUN6]]) {
		f.insert({ session: status, runId, status, plans: [[1, "approved", null]] });
		f.supervision(runId);
		assert.deepEqual(f.read(status), status === "sent"
			? { assignment: "Today:task:MAN-7", assignmentSource: "Today request" } : {}, status);
	}
});

test("only canonical generated UUIDv4 run IDs qualify, including for legacy fallback", (t) => {
	const f = fixture(t);
	const invalid = ["private-title", "MAN-1", RUN.replace("-4111", "-7111"), RUN.replace("-8111", "-c111"),
		RUN.replace("1", "A"), RUN.slice(1), `${RUN}x`, `${RUN}\n`];
	for (const [i, runId] of invalid.entries()) {
		for (const taskId of ["MAN-7", null, CANARY]) {
			const owner = `owner-${i}-${String(taskId)}`;
			f.insert({ owner, runId, taskId, plans: [[1, "approved", null]] });
			assert.deepEqual(f.read("session-a", "project-a", owner), {}, runId);
		}
	}
});

test("missing, incompatible or symlinked stores refuse without writes or disclosure", (t) => {
	const f = fixture(t);
	f.insert({ plans: [[1, "approved", null]] });
	const before = readFileSync(join(f.dir, "manolo-tasks.sqlite"));
	assert.equal(f.read().task, undefined);
	assert.equal(f.read().trigger, undefined);
	assert.deepEqual(f.read(), { assignment: "Today:task:MAN-7", assignmentSource: "Today request" });
	assert.deepEqual(readFileSync(join(f.dir, "manolo-tasks.sqlite")), before);

	const empty = mkdtempSync(join(tmpdir(), "usage-tasks-empty-"));
	t.after(() => rmSync(empty, { recursive: true, force: true }));
	assert.deepEqual(usageTasks(empty, "owner-a")("session-a", "project-a"), {});

	const corrupt = mkdtempSync(join(tmpdir(), "usage-tasks-corrupt-"));
	t.after(() => rmSync(corrupt, { recursive: true, force: true }));
	writeFileSync(join(corrupt, "manolo-tasks.sqlite"), "not sqlite");
	assert.deepEqual(usageTasks(corrupt, "owner-a")("session-a", "project-a"), {});

	const linked = mkdtempSync(join(tmpdir(), "usage-tasks-link-"));
	t.after(() => rmSync(linked, { recursive: true, force: true }));
	symlinkSync(f.dir, join(linked, "target"));
	assert.deepEqual(usageTasks(linked, "owner-a")("session-a", "project-a"), {});
	mkdirSync(join(linked, "other"));
	symlinkSync(join(f.dir, "manolo-tasks.sqlite"), join(linked, "other", "manolo-tasks.sqlite"));
	assert.deepEqual(usageTasks(join(linked, "other"), "owner-a")("session-a", "project-a"), {});

	// A known queue receipt still yields task metadata when plan history is
	// absent, but source stays unknown instead of being guessed.
	f.db.exec("DROP TABLE build_plans");
	assert.deepEqual(f.read(), { assignment: "Today:task:MAN-7" });
	f.db.exec("DROP TABLE queue_receipts");
	assert.deepEqual(f.read(), {});
});

test("schedule source survives missing plan history while a mismatched plan fails closed", (t) => {
	const f = fixture(t);
	f.insert({ session: "sched", runId: RUN, workspace: "p", itemId: "item-1" });
	assert.deepEqual(f.read("sched", "p"), { assignment: "Today:task:MAN-7", assignmentSource: "Today schedule" });
	f.db.exec("DROP TABLE build_plans");
	assert.deepEqual(f.read("sched", "p"), { assignment: "Today:task:MAN-7", assignmentSource: "Today schedule" });
});

test("invalid constructor owner or directory refuses before opening", (t) => {
	const f = fixture(t);
	f.insert();
	for (const [dir, owner] of [[f.dir, ""], [f.dir, " \t"], [f.dir, "owner\n"], [f.dir, null], [null, "owner-a"]])
		assert.deepEqual(usageTasks(dir, owner)("session-a", "project-a"), {});
});
