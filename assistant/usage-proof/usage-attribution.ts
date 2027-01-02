import { lstatSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { openUsageStore } from "./usage-db.ts";

type Scope = { grids: ReadonlyMap<string, string>; sessions: ReadonlySet<string> };
type AttributionFields = Partial<Record<"grid" | "agent" | "task" | "trigger" | "activity" | "deliverable", string>>;
type Task = { grid: string; workspace: string; from: string; to: string; delivered: boolean; single: boolean };
const MAX_TASKS = 10_000;
const MAX_SUBMISSIONS = 20_000;
const id = (v: unknown): v is string => typeof v === "string" && /^[a-zA-Z0-9_-]{1,80}$/.test(v);

// Managed 0.16.1 task schema v1. Board membership, names and sector
// assignments are mutable. A retained task (including live=false) pins a grid;
// it does not pin a sector, prove an outcome, or grant access to either party.
function taskIndex(dir: string, scope: Scope) {
	const folder = join(dir, "server");
	const path = join(folder, "store.sqlite");
	if (!lstatSync(folder).isDirectory() || !lstatSync(path).isFile()) return;
	const db = openUsageStore(path);
	try {
		db.exec("BEGIN");
		const query = db.prepare(`SELECT t.id, t.delivered, f.workspace AS sender, r.workspace AS recipient,
			json_type(t.task,'$.batch')='null' AS single
			FROM "manolo.kurowire.store:manolo.kurowire.tasks" t
			JOIN "pi.things.store:pi.things.workspaces" f ON f.workspace=json_extract(t.task,'$.from')
			JOIN "pi.things.store:pi.things.workspaces" r ON r.workspace=json_extract(t.task,'$.to')
			WHERE t.grid=? AND f.parent=? AND r.parent=f.parent AND f.workspace<>r.workspace
			AND f.kind='pi.sessions.session' AND r.kind=f.kind AND f.private=1 AND r.private=1
			AND f.archived=0 AND r.archived=0 AND t."task$v"=1
			AND json_type(t.task,'$.id')='text' AND json_type(t.task,'$.from')='text' AND json_type(t.task,'$.to')='text'
			AND t.id=json_extract(t.task,'$.id') AND json_extract(t.task,'$.state')='done'
			AND length(t.id)<=8 AND length(f.workspace)<=80 AND length(r.workspace)<=80 LIMIT ?`);
		const tasks = new Map<string, Task>();
		let budget = MAX_TASKS;
		for (const [grid, workspace] of scope.grids) {
			if (!id(grid) || !id(workspace)) continue;
			for (const row of query.iterate(grid, workspace, budget + 1)) {
				if (--budget < 0) return;
				const { id: key, sender: from, recipient: to } = row;
				if (typeof key !== "string" || !/^[a-z0-9]{3,8}$/.test(key) || !id(from) || !id(to)) continue;
				if (!scope.sessions.has(from) || !scope.sessions.has(to)) continue;
				if (tasks.has(key)) return;
				tasks.set(key, { grid, workspace, from, to, delivered: row.delivered === 1, single: row.single === 1 });
			}
		}
		return tasks;
	} finally {
		db.close();
	}
}

// Read one bounded submission slice per worker. Count *all* claims on the
// terminal answer (including continue/steer), before filtering for task keys.
// Decline spans over 2,048 record IDs to bound mixed-input checks.
// IDs are worker-global. Never infer the intervening generations from time or
// byTaskId (that is a Durable generation, not a Kurowire task).
const receipts = `WITH candidates AS MATERIALIZED (
	SELECT id, conversation_id AS c, CASE WHEN length(request_id)<=160 THEN request_id END AS request_id,
		status, "record$v" AS version,
		json_extract(record,'$.answer') AS answer, json_extract(record,'$.entry') AS input,
		json_extract(record,'$.id')=id AND json_extract(record,'$.conversationId')=conversation_id
		AND json_type(record,'$.answer')='integer' AND json_type(record,'$.entry')='integer'
		AND json_extract(record,'$.requestId')=request_id AND json_extract(record,'$.type')='input'
		AND json_extract(record,'$.status')='done' AS exact
	FROM "pi.harness.durable:submissions" LIMIT ${MAX_SUBMISSIONS + 1}
), unique_requests AS (
	SELECT request_id FROM candidates WHERE request_id GLOB 'inputs:*:kurowire:*' GROUP BY request_id HAVING count(*)=1
), unique_inputs AS (
	SELECT input FROM candidates WHERE input IS NOT NULL GROUP BY input HAVING count(*)=1
), unique_answers AS (
	SELECT answer FROM candidates WHERE answer IS NOT NULL GROUP BY answer HAVING count(*)=1
)
SELECT s.answer, s.request_id AS request, json_extract(i.record,'$.data.author.kind') AS kind,
	json_extract(i.record,'$.data.author.session') AS sender, json_extract(i.record,'$.data.author.plugin') AS plugin
FROM candidates s JOIN unique_answers u ON s.answer=u.answer JOIN unique_requests q ON q.request_id=s.request_id
JOIN unique_inputs x ON x.input=s.input
JOIN "pi.harness.durable:entries" i ON i.id=s.input AND i.conversation_id=s.c
JOIN "pi.harness.durable:entries" a ON a.id=s.answer AND a.conversation_id=s.c
WHERE (SELECT count(*) FROM candidates)<=${MAX_SUBMISSIONS}
AND s.version=1 AND i."record$v"=1 AND a."record$v"=1 AND s.exact AND s.status='done'
AND i.id>0 AND s.c>0 AND i.id<s.id AND s.id<a.id AND a.id-i.id<=2048
AND json_extract(i.record,'$.id')=i.id AND json_extract(i.record,'$.conversationId')=s.c
AND json_extract(i.record,'$.kind')='pi.harness.input' AND json_extract(i.record,'$.model[0].role')='user'
AND json_extract(a.record,'$.id')=a.id AND json_extract(a.record,'$.conversationId')=s.c
AND json_extract(a.record,'$.kind')='pi.assistant' AND json_extract(a.record,'$.model[0].role')='assistant'
AND json_extract(a.record,'$.model[0].stopReason')='stop'
AND json_array_length(i.record,'$.model')=1 AND json_array_length(a.record,'$.model')=1
AND NOT EXISTS (SELECT 1 FROM "pi.harness.durable:entries" other
	WHERE other.conversation_id=s.c AND other.id>i.id AND other.id<a.id
	AND (json_extract(other.record,'$.kind')='pi.harness.input' OR json_extract(other.record,'$.model[0].role')='user'))`;

function worker(db: DatabaseSync, session: string, workspace: string, tasks: Map<string, Task>) {
	const result = new Map<number, AttributionFields>();
	const seen = new Map<string, number>();
	for (const { answer, request, kind, sender, plugin } of db.prepare(receipts).iterate()) {
		if (typeof answer !== "number" || !Number.isSafeInteger(answer) || typeof request !== "string") continue;
		const key = request.slice(request.lastIndexOf(":") + 1);
		const task = tasks.get(key);
		if (!task || task.workspace !== workspace) continue;
		const { grid, from, to } = task;
		const assignment =
			session === to && kind === "agent" && sender === from && request === `inputs:agent:${from}:kurowire:${key}`;
		const back =
			task.single &&
			task.delivered &&
			session === from &&
			((kind === "agent" && sender === to && request === `inputs:agent:${to}:kurowire:back:${key}`) ||
				(kind === "plugin" &&
					plugin === "manolo.kurowire" &&
					request === `inputs:plugin:manolo.kurowire:kurowire:back:${key}`));
		if (!assignment && !back) continue;
		// An agent return and the plugin fallback are alternatives, not two receipts.
		const prior = seen.get(key);
		if (prior !== undefined) {
			result.delete(prior);
			continue;
		}
		seen.set(key, answer);
		result.set(answer, {
			grid: `Kurowire:grid:${grid}`,
			agent: `Kurowire:agent:${session}`,
			task: `Kurowire:task:${key}`,
			trigger: assignment ? "Kurowire assignment" : "Kurowire return",
			activity: assignment ? "Task answer" : "Return received",
			deliverable: "Task receipt",
		});
	}
	return result;
}

// One factory per authorized report. The scanner visits one worker at a time;
// retain only its scalar projection. Missing/incompatible stores leave dimensions
// absent without dropping any model usage from the caller's independent scan.
export function usageAttribution(
	dir: string,
	scope?: Scope,
): (db: DatabaseSync, session: string, workspace: string, entry: number) => AttributionFields {
	if (!scope?.grids.size || scope.grids.size > 1000 || !scope.sessions.size) return () => ({});
	let tasks: Map<string, Task> | undefined;
	try {
		tasks = taskIndex(dir, scope);
	} catch {
		return () => ({});
	}
	if (!tasks?.size) return () => ({});
	const index = tasks;
	const participants = new Set<string>();
	for (const { from, to } of index.values()) {
		participants.add(from);
		participants.add(to);
	}
	let last: { db: DatabaseSync; session: string; workspace: string; result: Map<number, AttributionFields> } | undefined;
	return (db, session, workspace, entry) => {
		if (!scope.sessions.has(session) || !participants.has(session)) return {};
		if (!last || last.db !== db || last.session !== session || last.workspace !== workspace) {
			last = { db, session, workspace, result: new Map() };
			try {
				last.result = worker(db, session, workspace, index);
			} catch {
				return {};
			}
		}
		return { ...last.result.get(entry) };
	};
}
