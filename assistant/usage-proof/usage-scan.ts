import type { DatabaseSync } from "node:sqlite";
import { openUsageStore } from "./usage-db.ts";
import { join } from "node:path";
import { lstat } from "node:fs/promises";
import { lstatSync } from "node:fs";
import { parentPort, workerData } from "node:worker_threads";
import type { ScanInput, UsageReportScan } from "./usage-server.ts";
import { usageAttribution } from "./usage-attribution.ts";

const DAY = 86_400_000;
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const count = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const FINAL = new Set(["stop", "length", "toolUse"]);
class Overflow extends Error {}
class MissingStore extends Error {}
class UnreadableStore extends Error {}

function overBudget(error: unknown) {
	return error instanceof Overflow || (error as { errcode?: number })?.errcode === 18;
}

function failureClass(error: unknown): "missing" | "incompatible" | "unreadable" {
	if (error instanceof MissingStore) return "missing";
	if (error instanceof UnreadableStore) return "unreadable";
	const err = error as { errcode?: unknown; code?: unknown; message?: unknown; errstr?: unknown };
	const primary = typeof err.errcode === "number" ? err.errcode & 0xff : undefined;
	// SQLite NOTADB/CORRUPT and missing/unsupported table or malformed JSON are incompatible stores.
	if (primary === 26 || primary === 11) return "incompatible";
	if (primary === 1) {
		const text = `${typeof err.message === "string" ? err.message : ""} ${typeof err.errstr === "string" ? err.errstr : ""}`;
		if (/no such table|no such column|malformed|not a database|unsupported/i.test(text)) return "incompatible";
	}
	if (err.code === "ENOENT") return "missing";
	return "unreadable";
}

// Only selected accounting fields leave SQLite. No content, tool arguments or
// transcript rows are selected or returned.
const sentence = (path: string, type: string, alias: string) =>
	`CASE WHEN json_type(record,'$.model[0].${path}')='${type}' THEN json_extract(record,'$.model[0].${path}') END AS ${alias}`;
const numeric = (path: string, alias: string) =>
	`CASE WHEN json_type(record,'$.model[0].${path}') IN ('integer','real') THEN json_extract(record,'$.model[0].${path}') END AS ${alias}`;
const fields = [
	`id AS entry`,
	sentence("timestamp", "integer", "timestamp"),
	sentence("provider", "text", "provider"),
	sentence("model", "text", "model"),
	sentence("responseModel", "text", "responseModel"),
	sentence("responseId", "text", "responseId"),
	sentence("stopReason", "text", "stopReason"),
	numeric("durationMs", "durationMs"),
	sentence("usage.input", "integer", "input"),
	sentence("usage.output", "integer", "output"),
	sentence("usage.cacheRead", "integer", "cacheRead"),
	sentence("usage.cacheWrite", "integer", "cacheWrite"),
	sentence("usage.totalTokens", "integer", "totalTokens"),
	sentence("usage.reasoning", "integer", "reasoning"),
	numeric("usage.cost.total", "total"),
	`CASE WHEN json_type(record,'$.model[0].usage.cost.totalFromProvider')='true' THEN 1 ELSE 0 END AS totalFromProvider`,
];
const sql = `SELECT ${fields.join(",")}
	FROM "pi.harness.durable:entries" WHERE json_type(record,'$.kind')='text'
	AND json_extract(record,'$.kind')='pi.assistant' ORDER BY id DESC`;

function general(dir: string, owner: string) {
	const path = join(dir, "manolo-tasks.sqlite");
	try {
		const file = lstatSync(path);
		if (!file.isFile() || file.isSymbolicLink()) return undefined;
		const db = openUsageStore(path);
		try {
			const workspace = db.prepare("SELECT workspace FROM mailbox WHERE owner=?").get(owner)?.workspace;
			return typeof workspace === "string" ? workspace : undefined;
		} finally {
			db.close();
		}
	} catch {
		return undefined;
	}
}

type RawRecord = {
	sessionKey: string;
	entry: unknown;
	timestamp: unknown;
	stopReason?: unknown;
	provider?: unknown;
	model?: unknown;
	responseModel?: unknown;
	responseId?: unknown;
	input?: unknown;
	output?: unknown;
	cacheRead?: unknown;
	cacheWrite?: unknown;
	totalTokens?: unknown;
	reasoning?: unknown;
	durationMs?: unknown;
	total?: unknown;
	totalFromProvider?: boolean;
	project?: string;
	agent?: string;
};

function rawRecord(session: string, r: Record<string, unknown>, agent?: string, project?: string): RawRecord {
	const value = (key: string) => (r[key] === undefined ? undefined : r[key]);
	return {
		sessionKey: session,
		entry: value("entry"),
		timestamp: value("timestamp") ?? null,
		stopReason: value("stopReason"),
		provider: value("provider"),
		model: value("model"),
		responseModel: value("responseModel"),
		responseId: value("responseId"),
		input: value("input"),
		output: value("output"),
		cacheRead: value("cacheRead"),
		cacheWrite: value("cacheWrite"),
		totalTokens: value("totalTokens"),
		reasoning: value("reasoning"),
		durationMs: value("durationMs"),
		total: value("total"),
		totalFromProvider: r.totalFromProvider === 1,
		...(project === undefined ? {} : { project }),
		...(agent === undefined ? {} : { agent }),
	};
}

function scan(
	path: string,
	session: string,
	workspace: string,
	project: string,
	from: number,
	now: number,
	attribution: ReturnType<typeof usageAttribution>,
	budget: { entries: number; bytes: number },
	raw: RawRecord[],
) {
	const db = openUsageStore(path);
	try {
		db.exec("BEGIN");
		// Include old and non-assistant rows in the raw history budget.
		const size = db.prepare(`SELECT count(*) AS n, coalesce(sum(bytes),0) AS bytes FROM (
			SELECT octet_length(record) AS bytes FROM "pi.harness.durable:entries" LIMIT ?
		)`).get(budget.entries + 1);
		budget.entries -= Number(size?.n);
		budget.bytes -= Number(size?.bytes);
		if (!(budget.entries >= 0 && budget.bytes >= 0)) throw new Overflow();
		for (const r of db.prepare(sql).iterate() as Iterable<Record<string, unknown>>) {
			if (!count(r.timestamp) || !r.timestamp || r.timestamp > now) {
				raw.push(rawRecord(session, r));
				continue;
			}
			if (r.timestamp < from) continue;
			const stopReason = typeof r.stopReason === "string" ? r.stopReason : undefined;
			if (!FINAL.has(stopReason ?? "")) {
				raw.push(rawRecord(session, r));
				continue;
			}
			let agent: string | undefined;
			if (typeof r.entry === "number" && Number.isSafeInteger(r.entry)) {
				try {
					const found = attribution(db, session, workspace, r.entry);
					if (found && typeof found === "object" && typeof found.agent === "string") agent = found.agent;
				} catch {
					// Attribution gaps never remove independent model usage.
				}
			}
			raw.push(rawRecord(session, r, agent, project));
		}
	} finally {
		db.close();
	}
}

const port = parentPort!;

async function authorize(session?: string) {
	await new Promise<void>((resolve) => {
		port.once("message", () => resolve());
		port.postMessage({ kind: "check", session });
	});
}

async function snapshot({ dir, owner, projects, sessions, now, scope }: ScanInput): Promise<UsageReportScan> {
	const records: RawRecord[] = [];
	let read = 0;
	let missing = 0;
	let incompatible = 0;
	let unreadable = 0;
	const budget = { entries: 100_000, bytes: 128 * 1024 * 1024 };
	await authorize();
	let attribution: ReturnType<typeof usageAttribution> = () => ({});
	try {
		attribution = usageAttribution(dir, scope);
	} catch {}
	const mailbox = general(dir, owner);
	const workers = join(dir, "workers");
	let workersState: "missing" | "unreadable" | "directory" = "missing";
	try {
		const stat = await lstat(workers);
		workersState = stat.isDirectory() && !stat.isSymbolicLink() ? "directory" : "unreadable";
	} catch (error) {
		if ((error as { code?: unknown })?.code !== "ENOENT") workersState = "unreadable";
	}
	for (const [session, parent] of sessions) {
		const sessionRecords: RawRecord[] = [];
		try {
			if (workersState === "missing") throw new MissingStore();
			if (workersState === "unreadable" || !/^[a-zA-Z0-9_-]+$/.test(session)) throw new UnreadableStore();
			const folder = join(workers, session);
			const path = join(folder, "store.sqlite");
			let folderStat;
			try {
				folderStat = await lstat(folder);
			} catch (error) {
				if ((error as { code?: unknown })?.code === "ENOENT") throw new MissingStore();
				throw error;
			}
			if (!folderStat.isDirectory() || folderStat.isSymbolicLink()) throw new UnreadableStore();
			let storeStat;
			try {
				storeStat = await lstat(path);
			} catch (error) {
				if ((error as { code?: unknown })?.code === "ENOENT") throw new MissingStore();
				throw error;
			}
			if (!storeStat.isFile() || storeStat.isSymbolicLink()) throw new UnreadableStore();
			const workspace = projects.has(parent) ? parent : "";
			const project = !workspace ? "Unattributed" : workspace === mailbox ? "Manolo" : (projects.get(parent) ?? "Unknown");
			await authorize(session);
			await authorize(session);
			scan(
				path,
				session,
				workspace,
				project,
				Date.parse(dayOf(now)) - 89 * DAY,
				now,
				attribution,
				budget,
				sessionRecords,
			);
			records.push(...sessionRecords);
			read++;
		} catch (error) {
			// Authorization and whole-snapshot limits refuse the entire report, never a partial coverage result.
			if (overBudget(error)) throw error;
			const kind = failureClass(error);
			if (kind === "missing") missing++;
			else if (kind === "incompatible") incompatible++;
			else unreadable++;
		}
	}
	return {
		records,
		coverage: {
			visibleSessions: sessions.size,
			readSessions: read,
			missingSessions: missing,
			incompatibleSessions: incompatible,
			unreadableSessions: unreadable,
		},
		now,
	};
}

void snapshot(workerData).then(
	(result) => port.postMessage({ kind: "result", result }),
	(error) => port.postMessage({ kind: overBudget(error) ? "budget" : "failed" }),
);
