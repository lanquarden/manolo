import { randomUUID } from "node:crypto";
import { DatabaseSync, type SQLInputValue, type SQLOutputValue } from "node:sqlite";
import { projectTask } from "./supervision.ts";
import type { Run } from "./queue.ts";

export type Activity = "idle" | "busy" | "failed" | "stopped" | "unknown";
export type Feedback = "pending" | "clear" | "unknown";
export type TaskReport = {
	kind: "progress" | "blocked" | "completed";
	summary: string;
	detail: string;
	id: string;
	at: number;
};
export type ReportInput = Omit<TaskReport, "at">;
export type Initial = { brief: string; provider: string; model: string; thinking: string };
export type TaskSummary = Run & {
	revision: number;
	review: "open" | "closed";
	activity: Activity;
	busy: number;
	answeredAt: number;
	feedback: Feedback;
	lastReport: TaskReport | null;
};
export type Event = {
	seq: number;
	at: number;
	kind: "dispatch" | "observed" | "feedback" | "report" | "closed" | "reopened";
	dispatch: Run["status"] | "";
	activity: Activity | "";
	busy: number;
	answeredAt: number;
	feedback: Feedback | "";
	report: TaskReport | null;
	note: string;
};
export type Signal = { run: Activity; busy: number; answeredAt: number };
export type FeedbackSignal = { generation: number; pending: boolean };
export type Review = { op: "close" | "reopen"; revision: number; note: string };
export type Page = { before: number; limit: number };
export type TaskPage = { state: "all" | "open" | "closed" } & Page;
export type TaskList = { tasks: TaskSummary[]; next: number };
export type TaskDetail = { task: TaskSummary; initial: Initial | null; events: Event[]; next: number };

type Row = Record<string, SQLOutputValue>;
const MAX_TIME = 253402300799999;
const DISPATCH_REV = { claimed: 0, bound: 1, sent: 2, failed: 3 } as const;
const LOAD = `SELECT q.seq, q.body, s.revision, s.closed, s.activity, s.busy, s.answeredAt, s.feedback,
    s.feedbackGeneration, s.dispatched, s.initial, e.body AS lastReportEvent`;
const SOURCE = `
  FROM queue_receipts q
  LEFT JOIN supervision_tasks s ON s.owner=q.owner AND s.runId=q.runId
  LEFT JOIN supervision_events e ON e.seq=s.lastReport`;
const OWNED = ` WHERE q.owner=? AND q.runId IS NOT NULL`;
const RECORD = LOAD + SOURCE + OWNED;

function number(value: number, label: string, min = 0, max = Number.MAX_SAFE_INTEGER) {
	if (!Number.isSafeInteger(value) || value < min || value > max) throw Error(`Invalid ${label}.`);
	return value;
}
function text(value: string, limit: number, required = false) {
	if (
		typeof value !== "string" ||
		value.length > limit ||
		(required && !value.trim()) ||
		!value.isWellFormed() ||
		/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\p{Bidi_Control}]/u.test(value)
	)
		throw Error("Invalid task ledger text.");
	return value;
}
function id(value: string, limit = 128) {
	text(value, limit, true);
	if (/[\s\p{Cc}]/u.test(value)) throw Error("Invalid task ledger ID.");
	return value;
}
function validatePage({ before, limit }: Page, cap: number) {
	number(before, "page cursor");
	number(limit, "page size", 1, cap);
}
function decode<T>(value: SQLOutputValue | undefined): T {
	return JSON.parse(String(value)) as T;
}
function summary(row: Row): TaskSummary {
	const run = decode<Run>(row.body);
	return {
		...run,
		// Queue changes commit in a separate connection. Include their monotonic dispatch stage even if
		// the process disappeared before explicitly recording its newest dispatch event.
		revision: 1 + Number(row.revision ?? 0) * 4 + DISPATCH_REV[run.status],
		review: row.closed ? "closed" : "open",
		activity: (row.activity ?? "unknown") as Activity,
		busy: Number(row.busy ?? 0),
		answeredAt: Number(row.answeredAt ?? 0),
		feedback: (row.feedback ?? "unknown") as Feedback,
		lastReport: row.lastReportEvent ? decode<Event>(row.lastReportEvent).report : null,
	};
}

/** A bounded projection over the Queue's owner-bound dispatch receipts, not an execution service. */
export class Ledger {
	private db: DatabaseSync;
	constructor(path: string, privateClock: () => number = Date.now) {
		this.now = privateClock;
		this.db = new DatabaseSync(path);
		try {
			this.db.exec(`
				PRAGMA busy_timeout=2000;
				PRAGMA synchronous=FULL;
				CREATE TABLE IF NOT EXISTS supervision_tasks (
					owner TEXT NOT NULL, runId TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0,
					closed INTEGER NOT NULL DEFAULT 0, activity TEXT NOT NULL DEFAULT 'unknown',
					busy INTEGER NOT NULL DEFAULT 0, answeredAt INTEGER NOT NULL DEFAULT 0,
					feedback TEXT NOT NULL DEFAULT 'unknown', feedbackGeneration INTEGER NOT NULL DEFAULT -1,
					dispatched TEXT, initial TEXT, lastReport INTEGER,
					PRIMARY KEY(owner,runId)
				);
				CREATE TABLE IF NOT EXISTS supervision_events (
					seq INTEGER PRIMARY KEY, owner TEXT NOT NULL, runId TEXT NOT NULL,
					body TEXT NOT NULL, reportId TEXT, UNIQUE(owner,runId,reportId)
				);
				CREATE TABLE IF NOT EXISTS supervisor_wakes (
 token TEXT PRIMARY KEY, owner TEXT NOT NULL,runId TEXT NOT NULL,source TEXT NOT NULL,project TEXT NOT NULL,target TEXT NOT NULL,coordinator TEXT NOT NULL,
 expires INTEGER NOT NULL,state TEXT NOT NULL,triggerSeq INTEGER,claimed INTEGER);
 CREATE INDEX IF NOT EXISTS wake_run ON supervisor_wakes(owner,runId);
 CREATE INDEX IF NOT EXISTS wake_due ON supervisor_wakes(state,expires);
 CREATE TABLE IF NOT EXISTS supervisor_pauses (
owner TEXT NOT NULL,runId TEXT NOT NULL,revision INTEGER NOT NULL,untilMs INTEGER NOT NULL,PRIMARY KEY(owner,runId));
CREATE INDEX IF NOT EXISTS supervision_timeline ON supervision_events(owner,runId,seq DESC);
			`);
		} catch (error) {
			this.close();
			throw error;
		}
	}
	private now: () => number;
	close() {
		this.db.close();
	}
	private atomic<T>(owner: string, write: boolean, fn: () => T): T {
		id(owner, 256);
		this.db.exec(write ? "BEGIN IMMEDIATE" : "BEGIN");
		try {
			const answer = fn();
			this.db.exec("COMMIT");
			return answer;
		} catch (error) {
			if (this.db.isTransaction) this.db.exec("ROLLBACK");
			throw error;
		}
	}
	private byRun(owner: string, runId: string): Row {
		const row = this.db.prepare(`${RECORD} AND q.runId=?`).get(owner, id(runId));
		if (!row) throw Error("Task unavailable.");
		return row;
	}
	private bySession(owner: string, session: string): Row | undefined {
		return this.db.prepare(`${RECORD} AND q.session=?`).get(owner, id(session));
	}
	private update(owner: string, runId: string, set: string, ...args: SQLInputValue[]) {
		this.db.prepare("INSERT OR IGNORE INTO supervision_tasks(owner,runId) VALUES(?,?)").run(owner, runId);
		this.db
			.prepare(`UPDATE supervision_tasks SET ${set},revision=revision+1 WHERE owner=? AND runId=?`)
			.run(...args, owner, runId);
	}
	private event(
		owner: string,
		runId: string,
		kind: Event["kind"],
		fields: Partial<Omit<Event, "seq" | "kind">>,
	): number {
		const event: Omit<Event, "seq"> = {
			kind,
			at: fields.at ?? number(this.now(), "event time", 0, MAX_TIME),
			dispatch: "",
			activity: "",
			busy: 0,
			answeredAt: 0,
			feedback: "",
			report: null,
			note: "",
			...fields,
		};
		return Number(
			this.db
				.prepare("INSERT INTO supervision_events(owner,runId,body,reportId) VALUES(?,?,?,?)")
				.run(owner, runId, JSON.stringify(event), event.report?.id ?? null).lastInsertRowid,
		);
	}

	init(owner: string, runId: string, initial: Initial): void {
		const body = JSON.stringify({
			brief: text(initial.brief, 8000, true),
			provider: text(initial.provider, 200),
			model: text(initial.model, 200),
			thinking: text(initial.thinking, 32),
		});
		this.atomic(owner, true, () => {
			const row = this.byRun(owner, runId);
			if (row.initial) {
				if (row.initial !== body) throw Error("The initial task brief and model are immutable.");
				return;
			}
			if (decode<Run>(row.body).status !== "claimed") throw Error("Initial metadata requires a fresh claim.");
			this.update(owner, runId, "initial=?", body);
		});
	}
	find(owner: string, session: string): TaskSummary | null {
		return this.atomic(owner, false, () => {
			const row = this.bySession(owner, session);
			return row ? summary(row) : null;
		});
	}
	recordDispatch(owner: string, runId: string): void {
		this.atomic(owner, true, () => {
			const row = this.byRun(owner, runId);
			const { status } = decode<Run>(row.body);
			if (row.dispatched === status) return;
			this.event(owner, runId, "dispatch", { dispatch: status });
			this.update(owner, runId, "dispatched=?", status);
		});
	}
	observe(owner: string, session: string, signal: Signal): void {
		this.sync(owner, [{ ...signal, session }]);
	}
	sync(owner: string, signals: readonly (Signal & { session: string })[]): void {
		if (signals.length > 2000) throw Error("Too many observation rows.");
		this.atomic(owner, true, () => {
			for (const { session, run, answeredAt, busy } of signals) {
				if (run === "unknown" || !session) continue;
				if (!["idle", "busy", "failed", "stopped"].includes(run)) throw Error("Invalid task activity.");
				number(answeredAt, "answer timestamp", 0, MAX_TIME);
				number(busy, "busy count");
				const row = this.bySession(owner, session);
				if (!row) continue;
				const task = summary(row);
				if (
					answeredAt < task.answeredAt ||
					(task.activity === run && task.busy === busy && task.answeredAt === answeredAt)
				)
					continue;
				this.event(owner, task.id, "observed", { activity: run, busy, answeredAt });
				this.update(owner, task.id, "activity=?,busy=?,answeredAt=?", run, busy, answeredAt);
			}
		});
	}
	feedback(owner: string, session: string, { generation, pending }: FeedbackSignal): void {
		number(generation, "feedback generation");
		if (typeof pending !== "boolean") throw Error("Invalid feedback signal.");
		if (!session) return;
		this.atomic(owner, true, () => {
			const row = this.bySession(owner, session);
			if (!row || generation <= Number(row.feedbackGeneration ?? -1)) return;
			const feedback = pending ? "pending" : "clear";
			const task = summary(row);
			if (task.feedback !== feedback) {
				this.event(owner, task.id, "feedback", { feedback });
				this.update(owner, task.id, "feedback=?,feedbackGeneration=?", feedback, generation);
			} else {
				// Keep the fence even when a refresh only skipped equivalent card states.
				// A later pending generation may denote a different card, so invalidate reviews.
				this.update(owner, task.id, "feedbackGeneration=?", generation);
			}
		});
	}
	report(owner: string, session: string, input: ReportInput): TaskSummary {
		const { kind } = input;
		const summaryText = text(input.summary, 2000, true);
		const detail = text(input.detail, 4000);
		const reportId = id(input.id);
		if (!["progress", "blocked", "completed"].includes(kind) || !/^[\w-]+$/.test(reportId))
			throw Error("Invalid task report.");
		return this.atomic(owner, true, () => {
			const row = this.bySession(owner, session);
			if (!row) throw Error("Task session is not bound.");
			const task = summary(row);
			const previous = this.db
				.prepare("SELECT body FROM supervision_events WHERE owner=? AND runId=? AND reportId=?")
				.get(owner, task.id, reportId);
			if (previous) {
				const report = decode<Event>(previous.body).report!;
				if (report.kind !== kind || report.summary !== summaryText || report.detail !== detail)
					throw Error("Report ID already used for a different report.");
				return task;
			}
			if (task.review === "closed") throw Error("Task is already closed.");
			const at = number(this.now(), "report time", 0, MAX_TIME);
			const seq = this.event(owner, task.id, "report", {
				at,
				report: { kind, summary: summaryText, detail, id: reportId, at },
			});
			this.update(owner, task.id, "lastReport=?", seq);
			// The event and the one-shot trigger commit together. Never replay a previous report on opt-in.
			if (kind === "progress")
				this.db
					.prepare(
						"UPDATE supervisor_wakes SET state='armed',triggerSeq=NULL WHERE owner=? AND runId=? AND state='queued'",
					)
					.run(owner, task.id);
			else
				this.db
					.prepare(
						`UPDATE supervisor_wakes SET state='queued',triggerSeq=? WHERE owner=? AND runId=? AND state IN ('armed','queued') AND expires>?`,
					)
					.run(seq, owner, task.id, at);
			return summary(this.byRun(owner, task.id));
		});
	}
	review(owner: string, runId: string, { op, revision, note }: Review): TaskSummary {
		text(note, 500);
		number(revision, "task revision", 1);
		if (op !== "close" && op !== "reopen") throw Error("Invalid task review action.");
		return this.atomic(owner, true, () => {
			const task = summary(this.byRun(owner, runId));
			if (task.revision !== revision) throw Error("Task changed. Refresh before continuing.");
			const close = op === "close";
			if ((task.review === "closed") === close) throw Error("Task already has this review state.");
			if (close && (task.activity === "busy" || task.busy > 0 || task.feedback === "pending"))
				throw Error("Resolve pending feedback or wait for work to stop before closing.");
			if (close) this.cancelWake(owner, runId);
			this.event(owner, runId, close ? "closed" : "reopened", { note });
			this.update(owner, runId, "closed=?", Number(close));
			return summary(this.byRun(owner, runId));
		});
	}
	private cancelWake(owner: string, run: string) {
		return this.db
			.prepare(
				"UPDATE supervisor_wakes SET state='cancelled' WHERE owner=? AND runId=? AND state IN ('armed','queued')",
			)
			.run(owner, run).changes;
	}
	wakeState(owner: string, run: string) {
		const row = this.db
			.prepare("SELECT state,expires FROM supervisor_wakes WHERE owner=? AND runId=? ORDER BY rowid DESC LIMIT 1")
			.get(owner, run);
		const expires = Number(row?.expires ?? 0),
			state = String(row?.state ?? "off");
		return { state: ["armed", "queued"].includes(state) && expires <= this.now() ? "expired" : state, expires };
	}
	mainSession(owner: string) {
		return String(
			this.db.prepare("SELECT session FROM mailbox WHERE owner=? AND configured=1").get(owner)?.session ?? "",
		);
	}
	configureWake(owner: string, run: string, revision: number, coordinator: string | null) {
		this.atomic(owner, true, () => {
			const task = summary(this.byRun(owner, run));
			if (task.revision !== revision) throw Error("Refresh first");
			if (coordinator !== null) {
				id(coordinator);
				const box = this.db.prepare("SELECT * FROM mailbox WHERE owner=? AND configured=1").get(owner);
				if (
					!box?.session ||
					!box.workspace ||
					!task.session ||
					task.session === box.session ||
					task.review !== "open" ||
					task.status !== "sent"
				)
					throw Error("Set up Manolo and submit the task first");
				this.cancelWake(owner, run);
				this.db
					.prepare(
						`INSERT INTO supervisor_wakes(token,owner,runId,source,project,target,coordinator,expires,state) VALUES(?,?,?,?,?,?,?,?,'armed')`,
					)
					.run(randomUUID(), owner, run, task.session, box.workspace, box.session, coordinator, this.now() + 86400000);
			} else if (!this.cancelWake(owner, run)) throw Error("Already claimed or no longer armed");
			this.db
				.prepare(
					"INSERT INTO supervision_tasks(owner,runId,revision) VALUES(?,?,1) ON CONFLICT(owner,runId) DO UPDATE SET revision=revision+1",
				)
				.run(owner, run);
		});
	}
	// Only queued, unclaimed work survives a restart. A claim consumes the budget even on failure.
	candidates(after = 0) {
		return this.db
			.prepare(
				`SELECT triggerSeq,token,owner,runId,source,project,target,coordinator FROM supervisor_wakes WHERE state='queued' AND expires>? AND triggerSeq>? ORDER BY triggerSeq LIMIT 20`,
			)
			.all(this.now(), after) as Array<{
			triggerSeq: number;
			token: string;
			owner: string;
			runId: string;
			source: string;
			project: string;
			target: string;
			coordinator: string;
		}>;
	}
	claimWake(owner: string, token: string) {
		return this.atomic(owner, true, () => {
			const now = this.now();
			const row = this.db
				.prepare(
					`SELECT w.* FROM supervisor_wakes w JOIN mailbox m ON m.owner=w.owner AND m.session=w.target AND m.workspace=w.project AND m.configured=1 WHERE w.owner=? AND token=? AND state='queued' AND expires>?`,
				)
				.get(owner, token, now);
			if (!row) return;
			const run = String(row.runId),
				record = this.byRun(owner, run),
				task = summary(record);
			if (
				task.session !== row.source ||
				task.review !== "open" ||
				task.status !== "sent" ||
				task.feedback === "pending" ||
				task.lastReport?.kind === "progress" ||
				!task.lastReport
			)
				return;
			if (
				this.db
					.prepare("SELECT 1 FROM supervisor_pauses WHERE owner=? AND runId=? AND revision=? AND untilMs>?")
					.get(owner, run, task.revision, now)
			)
				return;
			const budget = this.db
				.prepare("SELECT count(*) AS n,max(claimed) AS last FROM supervisor_wakes WHERE owner=? AND claimed>?")
				.get(owner, now - 86400000)!;
			if (Number(budget.n) >= 3 || (budget.last !== null && Number(budget.last) > now - 900000)) return;
			this.db.prepare("UPDATE supervisor_wakes SET state='claimed',claimed=? WHERE token=?").run(now, token);
			return { run, kind: task.lastReport.kind };
		});
	}
	currentClaim(owner: string, token: string) {
		return !!this.db
			.prepare(
				`SELECT 1 FROM supervisor_wakes w
 JOIN mailbox m ON m.owner=w.owner AND m.session=w.target AND m.workspace=w.project AND m.configured=1
 JOIN supervision_tasks s ON s.owner=w.owner AND s.runId=w.runId AND s.lastReport=w.triggerSeq
 LEFT JOIN supervisor_pauses p ON p.owner=s.owner AND p.runId=s.runId
 WHERE w.owner=? AND w.token=? AND w.state='claimed' AND w.expires>? AND s.closed=0 AND s.feedback!='pending'
 AND NOT (coalesce(p.untilMs,0)>? AND p.revision=${1 + DISPATCH_REV.sent}+4*s.revision)`,
			)
			.get(owner, token, this.now(), this.now());
	}
	finishWake(token: string, sent: boolean) {
		this.db
			.prepare("UPDATE supervisor_wakes SET state=? WHERE token=? AND state='claimed'")
			.run(sent ? "submitted" : "uncertain", token);
	}
	// Reconcile from durable facts on each read. A crash between an event and a read cannot lose a notification.
	supervisor(owner: string) {
		return this.atomic(owner, false, () => {
			const now = this.now();
			const counts = { waiting: 0, blocked: 0, review: 0, followUp: 0 };
			type Entry = ReturnType<typeof projectTask> & { priority: number };
			const top: Entry[] = [],
				cards: Entry[] = [];
			const compare = (a: Entry, b: Entry) => a.priority - b.priority || b.at - a.at || a.id.localeCompare(b.id);
			const sql = `${LOAD}, p.revision AS paused,p.untilMs,
 (SELECT json_extract(body,'$.at') FROM supervision_events WHERE owner=q.owner AND runId=q.runId ORDER BY seq DESC LIMIT 1) AS changed
 ${SOURCE} LEFT JOIN supervisor_pauses p ON p.owner=q.owner AND p.runId=q.runId ${OWNED}`;
			for (const row of this.db.prepare(sql + " AND COALESCE(s.closed,0)=0").iterate(owner)) {
				const task = projectTask(summary(row));
				if (row.paused === task.revision && Number(row.untilMs) > now) continue;
				const age = now - Math.max(task.at, Number(row.changed ?? 0));
				let priority = 5;
				if (task.posture === "waiting") {
					counts.waiting++;
					priority = 0;
				} else if (task.posture === "blocked") {
					counts.blocked++;
					priority = 1;
				} else if (task.posture === "review") {
					counts.review++;
					priority = 2;
				} else if ((task.posture === "unknown" && age >= 300000) || (task.posture === "idle" && age >= 1800000)) {
					counts.followUp++;
					priority = 3;
					task.reason = "No confirmed result. Inspect the session before following up; do not resend the brief.";
				} else if (task.posture !== "working") priority = 4;
				if (priority > 0 && priority <= 3) {
					cards.push({ ...task, priority });
					cards.sort(compare);
					if (cards.length > 4) cards.pop();
				}
				top.push({ ...task, priority });
				top.sort(compare);
				if (top.length > 20) top.pop();
			}
			return {
				counts,
				runs: top.map(({ priority, ...task }) => task),
				cards: cards.map(({ priority, ...task }) => task),
			};
		});
	}
	pause(owner: string, runId: string, revision: number) {
		this.atomic(owner, true, () => {
			const task = summary(this.byRun(owner, runId));
			if (task.revision !== revision || task.review === "closed" || task.feedback === "pending")
				throw Error("Refresh task first.");
			this.db
				.prepare(
					"INSERT INTO supervisor_pauses VALUES(?,?,?,?) ON CONFLICT(owner,runId) DO UPDATE SET revision=excluded.revision,untilMs=excluded.untilMs",
				)
				.run(owner, runId, revision, this.now() + 3600000);
		});
	}
	list(owner: string, page: TaskPage): TaskList {
		validatePage(page, 50);
		if (!["all", "open", "closed"].includes(page.state)) throw Error("Invalid task filter.");
		const condition = page.state === "open" ? "COALESCE(s.closed,0)=0" : page.state === "closed" ? "s.closed=1" : "1=1";
		return this.atomic(owner, false, () => {
			const rows = this.db
				.prepare(`${RECORD} AND ${condition} ${page.before ? "AND q.seq<?" : ""} ORDER BY q.seq DESC LIMIT ?`)
				.all(owner, ...(page.before ? [page.before] : []), page.limit + 1);
			const next = rows.length > page.limit ? Number(rows[page.limit - 1].seq) : 0;
			return { tasks: rows.slice(0, page.limit).map(summary), next };
		});
	}
	detail(owner: string, runId: string, page: Page): TaskDetail {
		validatePage(page, 100);
		return this.atomic(owner, false, () => {
			const row = this.byRun(owner, runId);
			const events = this.db
				.prepare(
					`SELECT seq,body FROM supervision_events WHERE owner=? AND runId=?
					${page.before ? "AND seq<?" : ""} ORDER BY seq DESC LIMIT ?`,
				)
				.all(owner, runId, ...(page.before ? [page.before] : []), page.limit + 1);
			const next = events.length > page.limit ? Number(events[page.limit - 1].seq) : 0;
			return {
				task: summary(row),
				initial: row.initial ? decode<Initial>(row.initial) : null,
				events: events
					.slice(0, page.limit)
					.map(({ seq, body }) => ({ ...decode<Omit<Event, "seq">>(body), seq: Number(seq) })),
				next,
			};
		});
	}
}
