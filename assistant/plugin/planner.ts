import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

type Reminder = {
	title: string;
	detail: string;
	choices: string[];
	sourceSession: string;
	due: number;
	repeat: "once" | "daily" | "weekly";
};
type Target = { id: string; revision: number };
export type PlannerAction =
	| ({ op: "create"; draft?: string } & Reminder)
	| { op: "declineDraft"; id: string }
	| ({ op: "answer"; choice: string } & Target)
	| ({ op: "snooze"; until: number } & Target)
	| ({ op: "dismiss" } & Target);
export type PlannerItem = Reminder & Target & { state: "scheduled" | "due" };
export type PlannerEvent = {
	id: string;
	title: string;
	at: number;
	action: "created" | "answered" | "snoozed" | "dismissed";
	choice: string;
};
export type Plan = { drafts: (Reminder & { id: string })[]; items: PlannerItem[]; history: PlannerEvent[] };

// Keep the regular deadline separate so snoozing never shifts a series.
type Stored = Reminder & Target & { anchor: number };
const lastTime = 253402300799999;

function timestamp(value: number) {
	if (!Number.isSafeInteger(value) || value < 0 || value > lastTime) throw Error("Invalid planner time.");
	return value;
}

function field(value: string, name: string, max: number, required = false) {
	if (
		typeof value !== "string" ||
		value.length > max ||
		value.includes("\0") ||
		!value.isWellFormed() ||
		(required && !value.trim())
	)
		throw Error(`Invalid ${name}.`);
	return value.trim();
}

function create(input: Reminder): Stored {
	if (!["once", "daily", "weekly"].includes(input.repeat)) throw Error("Invalid repeat interval.");
	if (!Array.isArray(input.choices) || input.choices.length > 6) throw Error("Provide up to six choices.");
	const choices = input.choices.length ? Array.from(input.choices, (c) => field(c, "choice", 80, true)) : ["Done"];
	if (new Set(choices).size !== choices.length) throw Error("Choices must be distinct.");
	return {
		id: randomUUID(),
		revision: 1,
		title: field(input.title, "title", 160, true),
		detail: field(input.detail, "detail", 2000),
		sourceSession: field(input.sourceSession, "source session", 128),
		choices,
		due: timestamp(input.due),
		anchor: input.due,
		repeat: input.repeat,
	};
}

export class Planner {
	private db: DatabaseSync;
	private now: () => number;

	constructor(path: string, now: () => number = Date.now) {
		this.now = now;
		this.db = new DatabaseSync(path);
		try {
			this.db.exec(`
				PRAGMA busy_timeout=2000;
				PRAGMA synchronous=FULL;
				CREATE TABLE IF NOT EXISTS reminder_drafts(owner TEXT NOT NULL,id TEXT PRIMARY KEY,body TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS planner_items (
					owner TEXT NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(owner, id)
				);
				CREATE TABLE IF NOT EXISTS planner_events (
					seq INTEGER PRIMARY KEY, owner TEXT NOT NULL, body TEXT NOT NULL
				);
				CREATE INDEX IF NOT EXISTS planner_history ON planner_events(owner, seq);
			`);
		} catch (error) {
			this.db.close();
			throw error;
		}
	}

	close() {
		this.db.close();
	}

	propose(owner: string, draft: Omit<Reminder, "sourceSession">) {
		const { anchor, revision, id, ...body } = create({ ...draft, sourceSession: "", due: draft.due || this.now() });
		if (
			!this.db
				.prepare(
					"INSERT INTO reminder_drafts SELECT ?,?,? WHERE (SELECT COUNT(*) FROM reminder_drafts WHERE owner=?)<12",
				)
				.run(owner, id, JSON.stringify(body), owner).changes
		)
			throw Error("Review pending reminders first");
		return { id };
	}
	read(owner: string): Plan {
		return this.snapshot(owner);
	}

	mutate(owner: string, action: PlannerAction): Plan {
		if (!action) throw Error("Missing planner action.");
		return this.snapshot(owner, action);
	}

	private snapshot(owner: string, action?: PlannerAction): Plan {
		if (owner !== field(owner, "owner", 256, true)) throw Error("Invalid owner.");
		// Acquire the write lock before checking revisions, even across separate connections.
		this.db.exec(action ? "BEGIN IMMEDIATE" : "BEGIN");
		try {
			const now = timestamp(this.now());
			if (action) this.apply(owner, action, now);
			const items = this.db
				.prepare("SELECT body FROM planner_items WHERE owner=?")
				.all(owner)
				.map(({ body }): PlannerItem => {
					const { anchor, ...item }: Stored = JSON.parse(String(body));
					return { ...item, state: item.due <= now ? "due" : "scheduled" };
				})
				.sort((a, b) => a.due - b.due || a.id.localeCompare(b.id));
			const history = this.db
				.prepare("SELECT body FROM planner_events WHERE owner=? ORDER BY seq DESC LIMIT 50")
				.all(owner)
				.map(({ body }): PlannerEvent => JSON.parse(String(body)));
			const drafts = this.db
				.prepare("SELECT id,body FROM reminder_drafts WHERE owner=? ORDER BY rowid")
				.all(owner)
				.map((row) => ({ ...JSON.parse(String(row.body)), id: String(row.id) }));
			this.db.exec("COMMIT");
			return { items, history, drafts };
		} catch (error) {
			if (this.db.isTransaction) this.db.exec("ROLLBACK");
			throw error;
		}
	}

	private apply(owner: string, action: PlannerAction, now: number) {
		const draft = action.op === "declineDraft" ? action.id : action.op === "create" ? action.draft : undefined;
		if (
			draft !== undefined &&
			!this.db.prepare("DELETE FROM reminder_drafts WHERE owner=? AND id=?").run(owner, draft).changes
		)
			throw Error("Reminder proposal no longer pending");
		if (action.op === "declineDraft") return;
		let item: Stored;
		let event: PlannerEvent["action"];
		let choice = "";
		let remove = false;
		if (action.op === "create") {
			const count = this.db.prepare("SELECT count(*) AS n FROM planner_items WHERE owner=?").get(owner);
			if (Number(count?.n) >= 100) throw Error("Limit of 100 active reminders reached.");
			item = create(action);
			event = "created";
		} else {
			const id = field(action.id, "reminder ID", 36, true);
			const row = this.db.prepare("SELECT body FROM planner_items WHERE owner=? AND id=?").get(owner, id);
			if (!row) throw Error("Reminder changed or unavailable. Refresh and try again.");
			item = JSON.parse(String(row.body));
			if (item.revision !== action.revision) throw Error("Reminder changed or unavailable. Refresh and try again.");
			item.revision++;
			switch (action.op) {
				case "snooze":
					if (timestamp(action.until) <= Math.max(now, item.due)) throw Error("Choose a later time.");
					item.due = action.until;
					event = "snoozed";
					break;
				case "answer": {
					if (now < item.due) throw Error("Reminder not yet due.");
					if (!item.choices.includes(action.choice)) throw Error("Select an offered choice.");
					choice = action.choice;
					event = "answered";
					const period = item.repeat === "weekly" ? 604800000 : 86400000;
					const next = item.anchor + (Math.floor((now - item.anchor) / period) + 1) * period;
					remove = item.repeat === "once" || next > lastTime;
					if (!remove) item.anchor = item.due = next;
					break;
				}
				case "dismiss":
					event = "dismissed";
					remove = true;
					break;
				default:
					throw Error("Unknown planner action.");
			}
		}
		if (remove) {
			this.db.prepare("DELETE FROM planner_items WHERE owner=? AND id=?").run(owner, item.id);
		} else {
			this.db
				.prepare(
					`INSERT INTO planner_items(owner,id,body) VALUES(?,?,?)
				ON CONFLICT(owner,id) DO UPDATE SET body=excluded.body`,
				)
				.run(owner, item.id, JSON.stringify(item));
		}
		const record: PlannerEvent = { id: item.id, title: item.title, at: now, action: event, choice };
		this.db.prepare("INSERT INTO planner_events(owner,body) VALUES(?,?)").run(owner, JSON.stringify(record));
		this.db
			.prepare(
				`DELETE FROM planner_events WHERE owner=? AND seq < (
			SELECT seq FROM planner_events WHERE owner=? ORDER BY seq DESC LIMIT 1 OFFSET 49
		)`,
			)
			.run(owner, owner);
	}
}
