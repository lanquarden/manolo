import { DatabaseSync } from "node:sqlite";
import { defaultPolicy, validatePolicy, type Policy, type PolicyVersion } from "./route-policy.ts";

function checkOwner(owner: string) {
	if (typeof owner !== "string" || !owner.trim() || owner.includes("\0")) throw new Error("Missing policy owner.");
}

export class PolicyStore {
	private db: DatabaseSync;
	constructor(path: string) {
		this.db = new DatabaseSync(path);
		this.db.exec(`PRAGMA busy_timeout=2000;
			CREATE TABLE IF NOT EXISTS route_policies (
				owner TEXT NOT NULL, version INTEGER NOT NULL, body TEXT NOT NULL,
				PRIMARY KEY(owner, version)
			)`);
	}
	close() {
		this.db.close();
	}
	history(owner: string, latestOnly = false): PolicyVersion[] {
		checkOwner(owner);
		const rows = this.db
			.prepare("SELECT version, body FROM route_policies WHERE owner=? ORDER BY version DESC LIMIT ?")
			.all(owner, latestOnly ? 1 : -1);
		return [
			...rows.map((row) => {
				const policy: Policy = JSON.parse(String(row.body));
				validatePolicy(policy);
				return { version: Number(row.version), policy };
			}),
			{ version: 0, policy: structuredClone(defaultPolicy) },
		];
	}
	save(owner: string, expected: number, policy: Policy): PolicyVersion[] {
		checkOwner(owner);
		validatePolicy(policy);
		if (!Number.isSafeInteger(expected) || expected < 0) throw new Error("Invalid policy version.");
		// Check and append in one statement, even across separate connections.
		const result = this.db
			.prepare(
				`INSERT INTO route_policies(owner, version, body)
			SELECT ?, ?, ? WHERE (SELECT COALESCE(MAX(version), 0) FROM route_policies WHERE owner=?) = ?`,
			)
			.run(owner, expected + 1, JSON.stringify(policy), owner, expected);
		if (!result.changes) throw new Error("Routing policy changed. Reload before saving.");
		return this.history(owner);
	}
}
