import { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import type { DirectProposal, Proposal, ProposalInput } from "./coordinator.ts";

type Binding = { workspace: string; session: string; configured: boolean };
// One permanent mailbox per person. Never identify it by a mutable project/session title.
export class Board {
	private db: DatabaseSync;
	constructor(path: string) {
		this.db = new DatabaseSync(path);
		this.db.exec(`PRAGMA busy_timeout=2000;
   CREATE TABLE IF NOT EXISTS mailbox(owner TEXT PRIMARY KEY, workspace TEXT NOT NULL DEFAULT '', session TEXT NOT NULL DEFAULT '', configured INTEGER NOT NULL DEFAULT 0);
   CREATE TABLE IF NOT EXISTS task_projects(owner TEXT PRIMARY KEY, workspace TEXT NOT NULL DEFAULT '');
   CREATE TABLE IF NOT EXISTS feedback_reviews(owner TEXT, session TEXT, request TEXT, card TEXT, ids TEXT NOT NULL,
     PRIMARY KEY(owner, session, request));
   CREATE TABLE IF NOT EXISTS direct_reviews(owner TEXT NOT NULL, proposal_key TEXT NOT NULL, digest TEXT NOT NULL, id TEXT NOT NULL,
     PRIMARY KEY(owner, proposal_key));
   CREATE TABLE IF NOT EXISTS proposals(id TEXT PRIMARY KEY,owner TEXT NOT NULL,body TEXT NOT NULL);`);
	}
	close() {
		this.db.close();
	}
	read(owner: string) {
		const row = this.db.prepare("SELECT * FROM mailbox WHERE owner=?").get(owner);
		return {
			state: !row ? ("new" as const) : row.configured ? ("ready" as const) : ("incomplete" as const),
			workspace: String(row?.workspace ?? ""),
			session: String(row?.session ?? ""),
		};
	}
	general(owner: string) {
		return String(this.db.prepare("SELECT workspace FROM task_projects WHERE owner=?").get(owner)?.workspace ?? "");
	}
	reserveGeneral(owner: string) {
		return this.db.prepare("INSERT OR IGNORE INTO task_projects(owner) VALUES(?)").run(owner).changes === 1;
	}
	bindGeneral(owner: string, workspace: string) {
		if (
			!workspace ||
			workspace === this.read(owner).workspace ||
			!this.db.prepare("UPDATE task_projects SET workspace=? WHERE owner=? AND workspace=''").run(workspace, owner)
				.changes
		)
			throw Error("Invalid general project binding");
	}
	reserve(owner: string) {
		return this.db.prepare("INSERT OR IGNORE INTO mailbox(owner) VALUES(?)").run(owner).changes === 1;
	}
	finish(owner: string, result: Binding) {
		if (
			!this.db
				.prepare("UPDATE mailbox SET workspace=?,session=?,configured=? WHERE owner=? AND session='' AND configured=0")
				.run(result.workspace, result.session, Number(result.configured), owner).changes
		)
			throw Error("Mailbox already bound");
	}
	forAgent(owner: string, session: string) {
		const main = this.read(owner);
		if (!session || main.session !== session || main.state !== "ready")
			throw Error("Not the configured Manolo session");
	}
	pending(owner: string): Proposal[] {
		return this.db
			.prepare("SELECT id,body FROM proposals WHERE owner=? ORDER BY rowid")
			.all(owner)
			.map((row) => ({ ...JSON.parse(String(row.body)), id: String(row.id) }));
	}
	static validate(input: ProposalInput) {
		if (
			!input.title.trim() ||
			!input.brief.trim() ||
			/[\p{Cc}\p{Bidi_Control}]/u.test(input.title + input.project + input.provider + input.model) ||
			/[\p{Bidi_Control}\0]/u.test(input.brief)
		)
			throw Error("Invalid brief");
	}
	// Mailboxes are permanent per owner. Keep only a fingerprint and the original card ID after consumption.
	propose(owner: string, { proposalId, context, title, brief, project, provider, model, when, repeat }: DirectProposal) {
		if (typeof proposalId !== "string" || !/^[a-zA-Z0-9._:-]{1,100}$/.test(proposalId))
			throw Error("Invalid proposal ID");
		if (context && (when || repeat !== "once" || !context.trim() || /[\p{Bidi_Control}\0]/u.test(context)))
			throw Error("Invalid immediate handoff context");
		const draft = { title, brief, project, provider, model, when, repeat, ...(context ? {context} : {}) };
		const digest = createHash("sha256").update(JSON.stringify(draft)).digest("hex");
		this.db.exec("BEGIN IMMEDIATE");
		try {
			const prior = this.db.prepare("SELECT digest,id FROM direct_reviews WHERE owner=? AND proposal_key=?")
				.get(owner, proposalId);
			if (prior && prior.digest !== digest) throw Error("Proposal ID already used for a different handoff");
			const id = prior ? String(prior.id) : this.insert(owner, draft);
			if (!prior) this.db.prepare("INSERT INTO direct_reviews VALUES(?,?,?,?)").run(owner, proposalId, digest, id);
			this.db.exec("COMMIT");
			return { id };
		} catch (error) {
			this.db.exec("ROLLBACK");
			throw error;
		}
	}
	private insert(owner: string, input: ProposalInput) {
		Board.validate(input);
		const id = randomUUID();
		const result = this.db
			.prepare("INSERT INTO proposals SELECT ?,?,? WHERE (SELECT COUNT(*) FROM proposals WHERE owner=?)<12")
			.run(id, owner, JSON.stringify(input), owner);
		if (!result.changes) throw Error("Review pending handoffs first");
		return id;
	}
	// Keep the receipt even when the owner consumes every proposal. Never replay a declined handoff.
	prepare(owner: string, session: string, request: string, card: string, drafts: ProposalInput[]) {
		this.forAgent(owner, session);
		this.db.exec("BEGIN IMMEDIATE");
		try {
			const prior = this.db
				.prepare("SELECT card,ids FROM feedback_reviews WHERE owner=? AND session=? AND request=?")
				.get(owner, session, request);
			if (prior && prior.card !== card) {
				this.db.exec("ROLLBACK");
				return null;
			}
			const ids: string[] = prior
				? JSON.parse(String(prior.ids))
				: drafts.map((draft) => this.insert(owner, draft));
			if (!prior)
				this.db
					.prepare("INSERT INTO feedback_reviews VALUES(?,?,?,?,?)")
					.run(owner, session, request, card, JSON.stringify(ids));
			this.db.exec("COMMIT");
			return ids;
		} catch (error) {
			this.db.exec("ROLLBACK");
			throw error;
		}
	}
	consume(owner: string, id: string) {
		if (!this.db.prepare("DELETE FROM proposals WHERE owner=? AND id=?").run(owner, id).changes)
			throw Error("Handoff no longer pending");
	}
}
