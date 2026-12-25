import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { lstat } from "node:fs/promises";
import type { SelectionRow } from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import type { UsageSnapshot } from "./contract.ts";
import { add, DAY, dayOf, empty, type Row } from "./usage.ts";

// Pinned Roam 1.11 StoreStorage. Only scalar accounting fields leave SQLite.
const fields = [
	"timestamp",
	"provider",
	"model",
	"responseModel",
	"responseId",
	"stopReason",
	"usage.input",
	"usage.output",
	"usage.cacheRead",
	"usage.cacheWrite",
	"usage.totalTokens",
	"usage.cost.total",
	"usage.cost.totalFromProvider",
];
const sql = `SELECT ${fields.map((path) => `json_extract(record,'$.model[0].${path}') AS ${path.split(".").at(-1)}`).join(",")}
	FROM "pi.harness.durable:entries" WHERE json_extract(record,'$.kind')='pi.assistant' ORDER BY id DESC`;

function general(dir: string, owner: string) {
	try {
		const db = new DatabaseSync(join(dir, "manolo-tasks.sqlite"), { readOnly: true });
		try {
			return db.prepare("SELECT workspace FROM mailbox WHERE owner=?").get(owner)?.workspace;
		} finally {
			db.close();
		}
	} catch {
		return undefined;
	}
}
const count = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const label = (n: unknown) => (typeof n === "string" && n.length && n.length <= 160 ? n : "Unknown");

function scan(path: string, session: string, workspace: string, project: string, from: number, now: number) {
	const db = new DatabaseSync(path, { readOnly: true });
	const rows = new Map<string, Row>();
	const seen = new Set<string>();
	let skipped = 0,
		unmetered = 0;
	try {
		for (const r of db.prepare(sql).iterate()) {
			if (!count(r.timestamp) || !r.timestamp || r.timestamp > now) {
				skipped++;
				continue;
			}
			if (r.timestamp < from) continue;
			if (!["stop", "length", "toolUse"].includes(String(r.stopReason))) {
				skipped++;
				continue;
			}
			const day = dayOf(r.timestamp);
			// A router may serve a different model than the configured alias.
			const served =
				typeof r.responseModel === "string" && r.responseModel.trim() && r.responseModel.length <= 160
					? r.responseModel.trim()
					: undefined;
			const model = `${label(r.provider)} / ${served ?? label(r.model)}`;
			const key = `${day}:${model}`;
			const row = rows.get(key) ?? { session, workspace, project, day, model, ...empty() };
			const c = empty();
			const read = r.cacheRead ?? 0,
				write = r.cacheWrite ?? 0;
			if (count(r.input) && count(r.output) && count(read) && count(write)) {
				const sum = r.input + r.output + read + write;
				if (count(sum) && (!r.totalTokens || sum === r.totalTokens)) {
					Object.assign(c, {
						input: r.input,
						output: r.output,
						cacheRead: read,
						cacheWrite: write,
						tokens: sum,
						partialCache: Number(r.cacheRead == null || r.cacheWrite == null),
					});
				}
			}
			if (!c.tokens && count(r.totalTokens) && r.totalTokens) {
				c.tokens = r.totalTokens;
				c.partialCache = 1;
			}
			if (typeof r.total === "number" && Number.isFinite(r.total) && r.total >= 0) {
				if (r.totalFromProvider === 1) {
					c.billed = r.total;
					c.bills++;
				} else if (r.total > 0) {
					c.estimated = r.total;
					c.estimates++;
				}
			}
			// Durable IDs already make entries unique across forks. Prefer the latest final response on replay.
			if (r.responseId) {
				const id = JSON.stringify([r.provider, r.responseId]);
				if (seen.has(id)) {
					skipped++;
					continue;
				}
				seen.add(id);
			}
			c.requests++;
			c.reported = Number(!!served);
			if (!c.tokens) unmetered++;
			add(row, c);
			rows.set(key, row);
		}
	} finally {
		db.close();
	}
	return { rows, skipped, unmetered };
}

export async function usage(dir: string, owner: string, directory: readonly SelectionRow[], now = Date.now()) {
	const result: UsageSnapshot = { sessions: 0, missing: 0, skipped: 0, unmetered: 0, rows: [] };
	const projects = new Map(directory.filter((r) => r.kind === Project.name).map((r) => [String(r.row), r.name]));
	const sessions = new Map(
		directory.filter((r) => r.kind === SessionWorkspace.name).map((r) => [String(r.row), String(r.parent)]),
	);
	const mailbox = general(dir, owner);
	const workers = join(dir, "workers");
	const local = await lstat(workers).then(
		(s) => s.isDirectory(),
		() => false,
	);
	for (const [session, parent] of sessions) {
		result.sessions++;
		try {
			if (!local || !/^[a-zA-Z0-9_-]+$/.test(session)) throw Error();
			const folder = join(workers, session),
				path = join(folder, "store.sqlite");
			if (!(await lstat(folder)).isDirectory() || !(await lstat(path)).isFile()) throw Error();
			const workspace = projects.has(parent) ? parent : "";
			const project = !workspace ? "Unattributed" : workspace === mailbox ? "General · Manolo" : projects.get(parent)!;
			const data = scan(path, session, workspace, project, Date.parse(dayOf(now)) - 89 * DAY, now);
			for (const row of data.rows.values()) result.rows.push(row);
			result.skipped += data.skipped;
			result.unmetered += data.unmetered;
		} catch {
			result.missing++;
		}
	}
	return result;
}
