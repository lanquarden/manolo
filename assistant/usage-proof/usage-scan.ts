import type { DatabaseSync } from "node:sqlite";
import { openUsageStore } from "./usage-db.ts";
import { join } from "node:path";
import { lstat } from "node:fs/promises";
import { lstatSync } from "node:fs";
import { parentPort, workerData } from "node:worker_threads";
import type { ScanInput } from "./usage-server.ts";
import type { UsageSnapshot } from "./usage-schema.ts";
import { usageAttribution } from "./usage-attribution.ts";
import { attemptEvidence } from "./usage-attempts.ts";
import { usageTasks } from "./usage-tasks.ts";
import { add, DAY, dayOf, empty, type Row } from "./usage.ts";

const MAX_TEXT = 160;
const BAD_CHARS = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
const ID = /^[A-Za-z0-9@][A-Za-z0-9._:@/+~-]{0,159}$/;
const CREDENTIAL = /^(?:(?:sk|rk|pk|gsk|ghp|gho|ghu|ghs|ghr|github_pat|glpat|AKIA|ASIA|AIza|ya29|xox[baprs])[-_A-Za-z0-9]|(?:bearer|basic)\s|-----BEGIN)/i;
const JWT = /eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/;
const EMAIL = /[^\s@]+@[^\s@]+/;
const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const URL_SCHEME = /^(?:https?|ftp|file|data|javascript|vbscript|ssh|git|mailto):/i;
const INLINE_KEY = /(?:^|[^A-Za-z0-9])(?:sk|rk|pk|gsk|gh[pousr]|github_pat|glpat|xox[baprs]|hf|npm)[-_][A-Za-z0-9_-]{6,}/i;
const INLINE_TOKEN = /(?:AKIA|ASIA|AIza|ya29\.)[A-Za-z0-9_-]{6,}|-----BEGIN/i;
const INLINE_AUTH = /(?:^|[^A-Za-z0-9])(?:bearer|basic|api[_-]?key|access[_-]?token|password|secret|token)[\s:=/+_-]+\S/i;

type Attribution = ReturnType<typeof usageAttribution>;
type SessionTasks = ReturnType<typeof usageTasks>;

/** Reject URLs, controls, bidi overrides and credential-like text before a value can leave SQLite. */
function unsafeText(value: string) {
	if (BAD_CHARS.test(value) || value.length > MAX_TEXT) return true;
	const text = value.trim();
	if (!text || text.includes("://") || URL_SCHEME.test(text) || CREDENTIAL.test(text) || JWT.test(text)) return true;
	return EMAIL.test(text) || INLINE_KEY.test(text) || INLINE_TOKEN.test(text) || INLINE_AUTH.test(text);
}

/** A provider or model identifier, not prose or a URL. */
function safeId(value: unknown): string | undefined {
	if (typeof value !== "string" || unsafeText(value)) return undefined;
	const text = value.trim();
	if (!ID.test(text) || text.includes("..") || text.includes("//") || text.endsWith("/"))
		return undefined;
	return text;
}

/** A bounded scalar label from a local attribution store; still never prose with controls, bidi, URLs or keys. */
function safeLabel(value: unknown): string | undefined {
	if (typeof value !== "string" || unsafeText(value)) return undefined;
	return value.trim();
}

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
	sentence("thinkingLevel", "text", "thinkingLevel"),
	sentence("providerThinkingLevel", "text", "providerThinkingLevel"),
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
const compactionSql = `SELECT count(*) AS n FROM "pi.harness.durable:entries"
	WHERE json_type(record,'$.kind')='text' AND json_extract(record,'$.kind')='pi.compaction'
	AND json_type(record,'$.model[0].timestamp')='integer'
	AND json_extract(record,'$.model[0].timestamp')>0
	AND json_extract(record,'$.model[0].timestamp')<=?
	AND json_extract(record,'$.model[0].timestamp')>=?`;

function general(dir: string, owner: string) {
	const path = join(dir, "manolo-tasks.sqlite");
	try {
		// A symlink could redirect the mailbox read outside the authorized home.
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
const count = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const seconds = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;
const label = (n: unknown) => safeId(n) ?? "Unknown";
const attributionKeys = [
	"initiative",
	"grid",
	"sector",
	"agent",
	"assignment",
	"assignmentSource",
	"task",
	"trigger",
	"activity",
	"deliverable",
	"outcome",
] as const;
const rowKeys = ["provider", "requested", "served", "effort", "requestedEffort"] as const;

function mergeAttribution(target: Record<string, string | undefined>, source: Partial<Row> | undefined) {
	if (!source || typeof source !== "object") return;
	for (const key of attributionKeys) {
		const value = safeLabel(source[key]);
		if (value === undefined) continue;
		if (target[key] === undefined) target[key] = value;
		else if (target[key] !== value) delete target[key];
	}
}

function scan(
	path: string,
	session: string,
	workspace: string,
	project: string,
	from: number,
	now: number,
	attribution: Attribution,
	taskFields: Partial<Row>,
	remaining: number,
	budget: { entries: number; bytes: number },
) {
	const db = openUsageStore(path);
	const rows = new Map<string, Row>();
	const seen = new Set<string>();
	let attempts: ReturnType<typeof attemptEvidence>;
	let skipped = 0,
		unmetered = 0,
		errors = 0,
		aborted = 0,
		deferred = 0,
		compactions = 0,
		duplicates = 0;
	try {
		db.exec("BEGIN");
		// Include old and non-assistant entries: even the 90-day query parses those.
		const size = db.prepare(`SELECT count(*) AS n, coalesce(sum(bytes),0) AS bytes FROM (
			SELECT octet_length(record) AS bytes FROM "pi.harness.durable:entries" LIMIT ?
		)`).get(budget.entries + 1);
		budget.entries -= Number(size?.n);
		budget.bytes -= Number(size?.bytes);
		if (!(budget.entries >= 0 && budget.bytes >= 0)) throw new Overflow();
		for (const r of db.prepare(sql).iterate()) {
			if (!count(r.timestamp) || !r.timestamp || r.timestamp > now) {
				skipped++;
				continue;
			}
			if (r.timestamp < from) continue;
			const stopReason = typeof r.stopReason === "string" ? r.stopReason : undefined;
			if (stopReason !== "stop" && stopReason !== "length" && stopReason !== "toolUse") {
				if (stopReason === "error") errors++;
				else if (stopReason === "aborted") aborted++;
				else if (stopReason === "deferred") deferred++;
				skipped++;
				continue;
			}
			const provider = safeId(r.provider);
			const requested = safeId(r.model);
			const served = safeId(r.responseModel);
			const effort = safeId(r.providerThinkingLevel);
			const requestedEffort = typeof r.thinkingLevel === "string" && THINKING_LEVELS.has(r.thinkingLevel)
				? r.thinkingLevel : undefined;
			const day = dayOf(r.timestamp);
			// A router may serve a different model than the configured alias.
			const model = `${label(provider)} / ${served ?? label(requested)}`;

			// Keep exact replay identity private: redaction must neither merge providers nor hide duplicates.
			if (typeof r.responseId === "string" && r.responseId.trim()) {
				const id = JSON.stringify([r.provider, r.responseId]);
				if (seen.has(id)) {
					duplicates++;
					skipped++;
					continue;
				}
				seen.add(id);
			}

			const dims: Record<string, string | undefined> = {
				provider,
				requested,
				served,
				effort,
				requestedEffort,
			};
			if (typeof r.entry === "number" && Number.isSafeInteger(r.entry)) {
				try {
					mergeAttribution(dims, attribution(db, session, workspace, r.entry));
				} catch {
					// Attribution gaps never remove independent model usage.
				}
			}
			mergeAttribution(dims, taskFields);
			const composite = JSON.stringify([
				day, session, workspace, project, model,
				...rowKeys.map((name) => dims[name] ?? null),
				...attributionKeys.map((name) => dims[name] ?? null),
			]);
			const row = rows.get(composite) ?? { session, workspace, project, day, model, ...empty() };
			if (!rows.has(composite)) {
				if (rows.size >= remaining) throw new Overflow();
				for (const name of [...rowKeys, ...attributionKeys]) {
					if (dims[name] !== undefined) (row as Record<string, unknown>)[name] = dims[name];
				}
				rows.set(composite, row);
			}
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
			c.requests++;
			c.reported = Number(!!served);
			if (!c.tokens) unmetered++;
			add(row, c);
			// Reasoning is a subset of output; reports that exceed accepted output are not trusted.
			if (count(r.reasoning) && r.reasoning <= c.output) {
				row.reasoning = (row.reasoning ?? 0) + r.reasoning;
				row.reasoningReports = (row.reasoningReports ?? 0) + 1;
			}
			if (seconds(r.durationMs)) {
				row.elapsedMs = (row.elapsedMs ?? 0) + r.durationMs;
				row.elapsedReports = (row.elapsedReports ?? 0) + 1;
			}
		}
		attempts = attemptEvidence(db, from, now);
		compactions = Number(db.prepare(compactionSql).get(now, from)?.n ?? 0);
	} finally {
		db.close();
	}
	return { rows, attempts, skipped, unmetered, errors, aborted, deferred, compactions, duplicates };
}

const port = parentPort!;
const MAX_ROWS = 5_000;
class Overflow extends Error {}

async function authorize(session?: string) {
	await new Promise<void>((resolve) => {
		port.once("message", () => resolve());
		port.postMessage({ kind: "check", session });
	});
}

async function snapshot({ dir, owner, projects, sessions, now, scope }: ScanInput) {
	const result: UsageSnapshot = {
		errors: 0,
		aborted: 0,
		deferred: 0,
		compactions: 0,
		duplicates: 0,
		sessions: 0,
		missing: 0,
		skipped: 0,
		unmetered: 0,
		rows: [],
	};
	const budget = { entries: 100_000, bytes: 128 * 1024 * 1024 };
	await authorize();
	let attribution: Attribution = () => ({});
	try {
		attribution = usageAttribution(dir, scope);
	} catch {}
	let tasks: SessionTasks | undefined;
	try {
		tasks = usageTasks(dir, owner);
	} catch {}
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
			const project = !workspace ? "Unattributed" : workspace === mailbox ? "Manolo" : safeLabel(projects.get(parent)) ?? "Unknown";
			await authorize(session);
			let taskFields: Partial<Row> = {};
			if (tasks && scope?.sessions.has(session)) {
				try {
					taskFields = tasks(session, workspace) ?? {};
				} catch {}
			}
			// Optional task joins can take time after the first session check.
			// Recheck the live hold immediately before opening the worker store.
			await authorize(session);
			const data = scan(
				path, session, workspace, project, Date.parse(dayOf(now)) - 89 * DAY, now,
				attribution, taskFields, MAX_ROWS - result.rows.length, budget,
			);
			for (const row of data.rows.values()) result.rows.push(row);
			if (data.attempts) {
				const coverage = result.attemptCoverage ??= { sessions: 0, attempts: 0, generations: 0, repeatedAttempts: 0, unlinkedAttempts: 0 };
				coverage.sessions++;
				for (const key of ["attempts", "generations", "repeatedAttempts", "unlinkedAttempts"] as const)
					coverage[key] += data.attempts[key];
			}
			result.skipped += data.skipped;
			result.unmetered += data.unmetered;
			result.errors = (result.errors ?? 0) + data.errors;
			result.aborted = (result.aborted ?? 0) + data.aborted;
			result.deferred = (result.deferred ?? 0) + data.deferred;
			result.compactions = (result.compactions ?? 0) + data.compactions;
			result.duplicates = (result.duplicates ?? 0) + data.duplicates;
		} catch (error) {
			if (error instanceof Overflow || (error as { errcode?: number })?.errcode === 18) throw error;
			result.missing++;
		}
	}
	return result;
}

void snapshot(workerData).then(
	(result) => port.postMessage({ kind: "result", result }),
	() => port.postMessage({ kind: "failed" }),
);
