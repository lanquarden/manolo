import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

type Task = { title: string; workspace: string; brief: string };
type Schedule = Task & { due: number; repeat: "once" | "daily" | "weekly" };
type Target = { id: string; revision: number };
export type QueueItem = Schedule & Target & { state: "scheduled" | "due" };
export type Run = {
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
	| ({ op: "schedule"; requestId: string } & Schedule)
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
				`SELECT body FROM queue_receipts WHERE owner=? AND runId IS NOT NULL
			ORDER BY seq DESC LIMIT 100`,
			)
			.all(owner)
			.map(({ body }): Run => JSON.parse(String(body)));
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
				const hash = fingerprint(action.op, data, due, action.repeat);
				if (!this.receipt(owner, action.requestId, hash)) {
					const count = this.db.prepare("SELECT count(*) AS n FROM queue_items WHERE owner=?").get(owner);
					if (Number(count?.n) >= 100) throw Error("Limit of 100 active schedules reached.");
					const item: Stored = { ...data, id: randomUUID(), due, anchor: due, repeat: action.repeat, revision: 1 };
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

	/** Only a fresh claim supplies a brief. Never infer permission to resume from a stored run. */
	claim(owner: string, input: ClaimInput, proposal = ""): Claim {
		return this.atomic(owner, true, (now) => {
			if (input.op !== "now" && input.op !== "run") throw Error("Invalid dispatch action.");
			const hash =
				input.op === "now" ? fingerprint(input.op, task(input)) : fingerprint(input.op, text(input.id), input.revision);
			const previous = this.receipt(owner, input.requestId, hash);
			if (previous) return { run: JSON.parse(String(previous.body)), brief: "", fresh: false };

			const item = input.op === "run" ? this.current(owner, input) : null;
			if (item) this.consume(owner, item, now);
			const { title, workspace, brief } = input.op === "now" ? input : item!;
			const run: Run = {
				id: randomUUID(),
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
		});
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
