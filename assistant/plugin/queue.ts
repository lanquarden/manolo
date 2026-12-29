import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

import type { BuildPlan, Command } from "./contract.ts";
import { outline } from "./build-plan.ts";
type Review = Pick<BuildPlan, "id" | "revision" | "digest">;
type Prepare = Extract<Command, { op: "prepare" }>;
type Task = { title: string; workspace: string; brief: string };
type Schedule = Task & { due: number; repeat: "once" | "daily" | "weekly" };
type Target = { id: string; revision: number };
export type QueueItem = Schedule & Target & { state: "scheduled" | "due" };
export type Run = {
	taskId?: string;
	id: string;
	itemId: string;
	title: string;
	workspace: string;
	session: string;
	at: number;
	status: "claimed" | "bound" | "sent" | "failed";
};
export type QueueView = { items: QueueItem[]; runs: Run[] };
export type QueueAction =
	| ({ op: "schedule"; requestId: string; base?: Review } & Schedule)
	| ({ op: "skip" | "cancel" } & Target)
	| ({ op: "postpone"; until: number } & Target);
export type ClaimInput = ({ op: "run"; requestId: string } & Target) | ({ op: "now"; requestId: string } & Task);
export type Claim = { run: Run; brief: string; fresh: boolean };

type Stored = Schedule & Target & { anchor: number };
const maxTime = 253402300799999;
function time(value: number) {
	if (!Number.isSafeInteger(value) || value < 0 || value > maxTime) throw Error("Invalid task time.");
	return value;
}
function text(value: string, limit = 128) {
	if (
		typeof value !== "string" ||
		!value.trim() ||
		value.length > limit ||
		value.includes("\0") ||
		!value.isWellFormed()
	)
		throw Error("Invalid task field.");
	return value;
}
function task(input: Task): Task {
	return { title: text(input.title, 160), workspace: text(input.workspace), brief: text(input.brief, 8000) };
}
// Hash an ordered tuple of validated fields, not the browser's property ordering. Keep deduplication
// receipts beyond the visible run window without retaining a second copy of the owner's prompt.
function fingerprint(...parts: unknown[]) {
	return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function routeRequest(input:Prepare) {
	return fingerprint(task(input), input.original, input.context, input.proposal, input.scheduled, input.base,
		input.routing, input.worktree, input.provider, input.model);
}

/** A durable ledger, not a worker. Every method runs to completion before the caller can submit a prompt. */
export class Queue {
	private db: DatabaseSync;
	private now: () => number;

	constructor(path: string, now: () => number = Date.now) {
		this.now = now;
		this.db = new DatabaseSync(path);
		try {
			this.db.exec(`
				PRAGMA busy_timeout=2000;
				PRAGMA synchronous=FULL;
				CREATE TABLE IF NOT EXISTS task_moves(owner TEXT, session TEXT, runId TEXT, source TEXT, destination TEXT, done INTEGER DEFAULT 0, PRIMARY KEY(owner, session));
				CREATE TABLE IF NOT EXISTS routing_attempts(owner TEXT, proposal TEXT, PRIMARY KEY(owner,proposal));
				CREATE TABLE IF NOT EXISTS routing_requests(owner TEXT, request TEXT, fingerprint TEXT NOT NULL, PRIMARY KEY(owner,request));
				CREATE TABLE IF NOT EXISTS task_numbers (owner TEXT PRIMARY KEY, last INTEGER NOT NULL);
				CREATE TABLE IF NOT EXISTS build_plans (
					owner TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL, body TEXT NOT NULL,
					state TEXT NOT NULL, source TEXT, request TEXT NOT NULL, fingerprint TEXT NOT NULL,
					PRIMARY KEY(owner,id,revision), UNIQUE(owner,request));
				CREATE UNIQUE INDEX IF NOT EXISTS one_review ON build_plans(owner,source) WHERE state='review';
				CREATE TABLE IF NOT EXISTS queue_items (
					owner TEXT NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(owner,id)
				);
				CREATE TABLE IF NOT EXISTS queue_receipts (
					seq INTEGER PRIMARY KEY, owner TEXT NOT NULL, requestId TEXT NOT NULL, fingerprint TEXT NOT NULL,
					runId TEXT, session TEXT, body TEXT,
					UNIQUE(owner,requestId), UNIQUE(owner,runId), UNIQUE(owner,session)
				);
				CREATE TABLE IF NOT EXISTS dependencies (
					owner TEXT NOT NULL, source TEXT NOT NULL, workspace TEXT NOT NULL, goalKey TEXT NOT NULL,
					suggestion TEXT NOT NULL, proposal TEXT NOT NULL, item TEXT NOT NULL, target TEXT NOT NULL,
					UNIQUE(owner,source,workspace,goalKey,proposal,item,target));
				CREATE INDEX IF NOT EXISTS queue_recent ON queue_receipts(owner,seq) WHERE runId IS NOT NULL;
			`);
		} catch (error) {
			this.close();
			throw error;
		}
	}
	close() {
		this.db.close();
	}

	private atomic<T>(owner: string, write: boolean, fn: (now: number) => T): T {
		text(owner, 256);
		this.db.exec(write ? "BEGIN IMMEDIATE" : "BEGIN");
		try {
			const answer = fn(time(this.now()));
			this.db.exec("COMMIT");
			return answer;
		} catch (error) {
			if (this.db.isTransaction) this.db.exec("ROLLBACK");
			throw error;
		}
	}

	private view(owner: string, now: number): QueueView {
		const items = this.db
			.prepare("SELECT body FROM queue_items WHERE owner=?")
			.all(owner)
			.map(({ body }): QueueItem => {
				const { anchor, ...item }: Stored = JSON.parse(String(body));
				return { ...item, state: item.due <= now ? "due" : "scheduled" };
			})
			.sort((a, b) => a.due - b.due || a.id.localeCompare(b.id));
		const runs = this.db
			.prepare(
				`SELECT q.body, m.destination FROM queue_receipts q LEFT JOIN task_moves m
			ON m.owner=q.owner AND m.runId=q.runId AND m.session=q.session AND m.done=1
			WHERE q.owner=? AND q.runId IS NOT NULL ORDER BY q.seq DESC LIMIT 100`,
			)
			.all(owner)
			.map(({ body, destination }): Run => {
				const run: Run = JSON.parse(String(body));
				return destination ? { ...run, workspace: String(destination) } : run;
			});
		return { items, runs };
	}

	read(owner: string) {
		return this.atomic(owner, false, (now) => this.view(owner, now));
	}

	private receipt(owner: string, requestId: string, hash: string) {
		const previous = this.db
			.prepare("SELECT fingerprint,body FROM queue_receipts WHERE owner=? AND requestId=?")
			.get(owner, text(requestId));
		if (previous && previous.fingerprint !== hash) throw Error("Request ID already used for a different action.");
		return previous;
	}

	private current(owner: string, target: Target) {
		const row = this.db.prepare("SELECT body FROM queue_items WHERE owner=? AND id=?").get(owner, text(target.id));
		const item: Stored | undefined = row && JSON.parse(String(row.body));
		if (!item || item.revision !== target.revision)
			throw Error("Task changed or unavailable. Refresh before continuing.");
		return item;
	}

	private save(owner: string, item: Stored) {
		item.revision++;
		this.db.prepare("UPDATE queue_items SET body=? WHERE owner=? AND id=?").run(JSON.stringify(item), owner, item.id);
	}

	private remove(owner: string, id: string) {
		this.db.prepare("DELETE FROM queue_items WHERE owner=? AND id=?").run(owner, id);
	}

	// Commit the removal of an agent suggestion and the owner's handoff together.
	private accept(owner: string, proposal: string, item: string, target: string) {
		if (!proposal) return;
		if (
			this.db
				.prepare("SELECT 1 FROM build_plans WHERE owner=? AND source=? AND state='review'")
				.get(owner, "proposal:" + proposal)
		)
			throw Error("Already in review.");
		this.db
			.prepare("UPDATE dependencies SET item=?,target=? WHERE owner=? AND proposal=? AND item='' AND target=''")
			.run(item, target, owner, proposal);
		if (!this.db.prepare("DELETE FROM proposals WHERE owner=? AND id=?").run(owner, proposal).changes)
			throw Error("Handoff no longer pending");
	}
	private consume(owner: string, item: Stored, now: number) {
		if (now < item.due) throw Error("Task is not due yet.");
		if (item.repeat === "once") return this.remove(owner, item.id);
		const step = item.repeat === "daily" ? 86400000 : 604800000;
		// Missed occurrences collapse into one decision. A postponement does not shift the regular cadence.
		item.due = item.anchor + (Math.floor((now - item.anchor) / step) + 1) * step;
		if (item.due > maxTime) return this.remove(owner, item.id);
		this.save(owner, item);
	}

	mutate(owner: string, action: QueueAction, proposal = "") {
		return this.atomic(owner, true, (now) => {
			if (action.op === "schedule") {
				if (!["once", "daily", "weekly"].includes(action.repeat)) throw Error("Invalid task recurrence.");
				const due = time(action.due);
				const data = task(action);
				const hash = action.base
					? fingerprint(action.op, data, due, action.repeat, action.base, proposal)
					: fingerprint(action.op, data, due, action.repeat);
				if (!this.receipt(owner, action.requestId, hash)) {
					const count = this.db.prepare("SELECT count(*) AS n FROM queue_items WHERE owner=?").get(owner);
					if (Number(count?.n) >= 100) throw Error("Limit of 100 active schedules reached.");
					const item: Stored = { ...data, id: randomUUID(), due, anchor: due, repeat: action.repeat, revision: 1 };
					if (action.base) {
						const plan = this.plan(owner, action.base);
						if (plan.item || plan.proposal !== proposal) throw Error("Schedule source changed.");
						this.finish(owner, action.base, "scheduled");
					}
					this.accept(owner, proposal, item.id, "");
					this.db
						.prepare("INSERT INTO queue_items(owner,id,body) VALUES(?,?,?)")
						.run(owner, item.id, JSON.stringify(item));
					this.db
						.prepare("INSERT INTO queue_receipts(owner,requestId,fingerprint) VALUES(?,?,?)")
						.run(owner, action.requestId, hash);
				}
			} else {
				const item = this.current(owner, action);
				this.db
					.prepare("UPDATE build_plans SET state='cancelled' WHERE owner=? AND source=? AND state='review'")
					.run(owner, "item:" + item.id);
				switch (action.op) {
					case "cancel":
						this.remove(owner, item.id);
						break;
					case "skip":
						this.consume(owner, item, now);
						break;
					case "postpone":
						if (time(action.until) <= Math.max(item.due, now)) throw Error("Choose a later time.");
						item.due = action.until;
						this.save(owner, item);
						break;
					default:
						throw Error("Invalid queue action.");
				}
			}
			return this.view(owner, now);
		});
	}

	plans(owner: string): BuildPlan[] {
		return this.db
			.prepare("SELECT body FROM build_plans WHERE owner=? AND state='review' ORDER BY rowid")
			.all(owner)
			.map((row) => JSON.parse(String(row.body)));
	}

	plan(owner: string, key: Review, approved = false): BuildPlan {
		const row = this.db
			.prepare("SELECT body,state FROM build_plans WHERE owner=? AND id=? AND revision=?")
			.get(owner, key.id, key.revision);
		if (!row || (row.state !== "review" && !(approved && row.state === "approved")))
			throw Error("Review changed or cancelled.");
		const plan: BuildPlan = JSON.parse(String(row.body));
		if (key.digest !== plan.digest) throw Error("Review changed.");
		return plan;
	}

	private finish(owner: string, key: Review, state: string) {
		this.plan(owner, key);
		this.db
			.prepare("UPDATE build_plans SET state=? WHERE owner=? AND id=? AND revision=? AND state='review'")
			.run(state, owner, key.id, key.revision);
	}
	abandon(owner: string, key: Review) {
		this.atomic(owner, true, () => this.finish(owner, key, "cancelled"));
	}

	// Allocate inside prepare's write transaction. The label is never an approval or lookup key.
	private nextTaskId(owner: string) {
		const row = this.db
			.prepare(`INSERT INTO task_numbers(owner,last) VALUES(?,1)
				ON CONFLICT(owner) DO UPDATE SET last=last+1 RETURNING last`)
			.get(owner)!;
		return `MAN-${row.last}`;
	}

	// Never replay an automatic handoff on poll, cancellation, crash or another open tab.
	reserveHandoff(owner:string, proposal:string, retry = false) {
		// An explicit retry is planning only. Never resurrect cancelled or consumed reviews.
		if (retry) return !!this.db.prepare(`SELECT 1 FROM routing_attempts a JOIN proposals p
			ON p.owner=a.owner AND p.id=a.proposal WHERE a.owner=? AND a.proposal=?
			AND NOT EXISTS(SELECT 1 FROM build_plans WHERE owner=? AND source=?)`)
			.get(owner,proposal,owner,"proposal:"+proposal);
		return !!this.db.prepare(`INSERT OR IGNORE INTO routing_attempts(owner, proposal)
			SELECT ?,? WHERE EXISTS(SELECT 1 FROM proposals WHERE owner=? AND id=?)
			AND NOT EXISTS(SELECT 1 FROM build_plans WHERE owner=? AND source=?)`)
			.run(owner,proposal,owner,proposal,owner,"proposal:"+proposal).changes;
	}
	retryable(owner:string) {
		return this.db.prepare(`SELECT a.proposal FROM routing_attempts a JOIN proposals p ON p.owner=a.owner AND p.id=a.proposal
			WHERE a.owner=? AND NOT EXISTS(SELECT 1 FROM build_plans WHERE owner=a.owner AND source='proposal:'||a.proposal)`)
			.all(owner).map(row=>String(row.proposal));
	}
	attempted(owner:string) {
		return this.db.prepare(`SELECT proposal FROM routing_attempts JOIN proposals ON proposals.owner=routing_attempts.owner
			AND proposals.id=proposal WHERE routing_attempts.owner=?`).all(owner).map(row=>String(row.proposal));
	}

	// Resolve a completed routing request before contacting the classifier again. Store only a hash.
	prepared(owner:string, input:Prepare) {
		const row = this.db.prepare("SELECT fingerprint FROM routing_requests WHERE owner=? AND request=?").get(owner,input.requestId);
		if (row && row.fingerprint !== routeRequest(input)) throw Error("Conflicting routing request.");
		return !!row;
	}

	prepare(
		owner: string,
		input: Prepare,
		selected: { provider: string; providerName: string; model: string; reasoning: boolean },
		policy: string,
		location: { machine: string; folder: string },
		shared = false,
		route?: BuildPlan["route"],
		origin?: Prepare,
	) {
		this.atomic(owner, true, (now) => {
			if (origin && this.prepared(owner,origin)) return;
			if (origin) this.db.prepare("INSERT INTO routing_requests VALUES(?,?,?)").run(owner,input.requestId,routeRequest(origin));
			const data = task(input);
			const hash = fingerprint(
				data,
				input.proposal,
				input.scheduled,
				input.original,
				input.context,
				input.base,
				input.provider,
				input.model,
				...(route ? [route] : []),
			);
			const prior = this.db
				.prepare("SELECT fingerprint FROM build_plans WHERE owner=? AND request=?")
				.get(owner, text(input.requestId));
			if (prior) {
				if (prior.fingerprint !== hash) throw Error("Conflicting plan request.");
				return;
			}
			const old = input.base && this.plan(owner, input.base);
			const original = text(input.original, 8000);
			const context = input.context ? text(input.context, 2000) : "";
			const item = input.scheduled && this.current(owner, input.scheduled);
			if (
				item &&
				(input.proposal ||
					item.due > now ||
					item.workspace !== data.workspace ||
					item.brief !== original ||
					item.title !== data.title)
			)
				throw Error("Schedule changed.");
			if (input.proposal) {
				const row = this.db.prepare("SELECT body FROM proposals WHERE owner=? AND id=?").get(owner, input.proposal);
				if (!row || JSON.parse(String(row.body)).brief !== original) throw Error("Proposal changed.");
			}
			if (
				old &&
				(old.original !== original ||
					old.proposal !== input.proposal ||
					old.item !== (item?.id ?? "") ||
					old.occurrence !== (item?.revision ?? 0))
			)
				throw Error("Review source changed.");
			if (
				/[\p{Cc}\p{Bidi_Control}]/u.test(data.title) ||
				/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\p{Bidi_Control}]/u.test(data.brief + original + context)
			)
				throw Error("Invalid plan text.");
			if (old) this.finish(owner, old, "superseded");
			if (this.plans(owner).length >= 24) throw Error("Review pending plans first.");
			const body = {
				...data,
				original,
				context,
				machine: text(location.machine, 200),
				folder: text(location.folder, 4096),
				...(shared ? { shared: true } : {}),
				proposal: input.proposal,
				item: item?.id ?? "",
				occurrence: item?.revision ?? 0,
				id: old?.id ?? randomUUID(),
				taskId: old?.taskId ?? this.nextTaskId(owner),
				revision: (old?.revision ?? 0) + 1,
				expires: now + 86400000,
				provider: selected.provider,
				providerName: selected.providerName,
				model: selected.model,
				reasoning: selected.reasoning,
				automatic: !input.model,
				...(route ? { route, steps: route.steps, risk: route.risk } : outline(data.brief)),
			};
			const plan = { ...body, digest: fingerprint(owner, policy, body) };
			const source = item ? "item:" + item.id : input.proposal ? "proposal:" + input.proposal : null;
			this.db
				.prepare("INSERT INTO build_plans VALUES(?,?,?,?,'review',?,?,?)")
				.run(owner, plan.id, plan.revision, JSON.stringify(plan), source, input.requestId, hash);
		});
	}

	approve(owner: string, key: Review & { requestId: string }, policy: string): Claim {
		return this.atomic(owner, true, (now) => {
			const { digest, ...body } = this.plan(owner, key, true);
			const hash = fingerprint("approve", key.id, key.revision, digest);
			const previous = this.receipt(owner, key.requestId, hash);
			if (previous) return { run: JSON.parse(String(previous.body)), brief: "", fresh: false };
			if (body.expires <= now || digest !== fingerprint(owner, policy, body))
				throw Error("Plan expired or policy changed.");
			this.finish(owner, key, "approved");
			const input: ClaimInput = body.item
				? { op: "run", id: body.item, revision: body.occurrence, requestId: key.requestId }
				: { op: "now", ...task(body), requestId: key.requestId };
			const result = this.insert(owner, input, body.proposal, now, hash, body);
			return { ...result, brief: body.brief };
		});
	}

	/** Only a fresh claim supplies a brief. Never infer permission to resume from a stored run. */
	claim(owner: string, input: ClaimInput, proposal = ""): Claim {
		return this.atomic(owner, true, (now) => {
			if (input.op !== "now" && input.op !== "run") throw Error("Invalid dispatch action.");
			const hash =
				input.op === "now" ? fingerprint(input.op, task(input)) : fingerprint(input.op, text(input.id), input.revision);
			const previous = this.receipt(owner, input.requestId, hash);
			if (previous) return { run: JSON.parse(String(previous.body)), brief: "", fresh: false };

			return this.insert(owner, input, proposal, now, hash);
		});
	}

	private insert(
		owner: string,
		input: ClaimInput,
		proposal: string,
		now: number,
		hash: string,
		plan?: Pick<BuildPlan, "id" | "taskId">,
	): Claim {
		const item = input.op === "run" ? this.current(owner, input) : null;
		if (item) this.consume(owner, item, now);
		const { title, workspace, brief } = input.op === "now" ? input : item!;
		const run: Run = {
			id: plan?.id ?? randomUUID(),
			...(plan?.taskId ? { taskId: plan.taskId } : {}),
			itemId: item?.id ?? "",
			title,
			workspace,
			session: "",
			at: now,
			status: "claimed",
		};
		this.accept(owner, proposal, "", run.id);
		if (item)
			this.db
				.prepare("UPDATE dependencies SET target=? WHERE owner=? AND item=? AND target=''")
				.run(run.id, owner, item.id);
		this.db
			.prepare("INSERT INTO queue_receipts(owner,requestId,fingerprint,runId,body) VALUES(?,?,?,?,?)")
			.run(owner, input.requestId, hash, run.id, JSON.stringify(run));
		return { run, brief, fresh: true };
	}

	private change(owner: string, id: string, update: (run: Run) => void) {
		this.atomic(owner, true, () => {
			const row = this.db.prepare("SELECT body FROM queue_receipts WHERE owner=? AND runId=?").get(owner, text(id));
			if (!row) throw Error("Unknown task run.");
			const run: Run = JSON.parse(String(row.body));
			update(run);
			this.db
				.prepare("UPDATE queue_receipts SET session=?,body=? WHERE owner=? AND runId=?")
				.run(run.session || null, JSON.stringify(run), owner, id);
		});
	}

	bind(owner: string, runId: string, session: string) {
		this.change(owner, runId, (run) => {
			if (run.status !== "claimed") throw Error("Run cannot be bound again.");
			run.session = text(session);
			run.status = "bound";
		});
	}

	mark(owner: string, runId: string, status: "sent" | "failed") {
		this.change(owner, runId, (run) => {
			if (run.status !== "bound" && !(status === "failed" && run.status === "claimed"))
				throw Error("Run cannot transition to this state.");
			if (status !== "sent" && status !== "failed") throw Error("Invalid run status.");
			run.status = status;
		});
	}
}
