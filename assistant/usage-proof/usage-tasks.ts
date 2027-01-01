// Server-only Today assignment attribution for Usage. This is advisory
// metadata for one owner-visible task session, not proof of a deliverable,
// approval, delivery or realized outcome.
import { lstatSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { openUsageStore } from "./usage-db.ts";
import type { Row } from "./usage.ts";

type Assignment = Partial<Pick<Row, "assignment" | "assignmentSource">>;

const ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const TASK_ID = /^MAN-[0-9]{1,18}$/;
const PROPOSAL = /^proposal:[a-zA-Z0-9][a-zA-Z0-9._:-]{0,99}$/;
// Queue claims and plan IDs both use node:crypto randomUUID().
const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function plain(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value) &&
		Object.getPrototypeOf(value) === Object.prototype;
}

function id(value: unknown): string | undefined {
	return typeof value === "string" && ID.test(value) ? value : undefined;
}

function runOf(body: unknown): Record<string, unknown> | undefined {
	if (typeof body !== "string" || body.length > 65_536) return;
	let parsed: unknown;
	try {
		parsed = JSON.parse(body);
	} catch {
		return;
	}
	return plain(parsed) ? parsed : undefined;
}

export function usageTasks(
	dir: string,
	owner: string,
): (session: string, workspace: string) => Assignment {
	if (typeof dir !== "string" || !dir || typeof owner !== "string" || !owner.trim() ||
		owner.length > 256 || /[\u0000-\u001f\u007f-\u009f]/u.test(owner))
		return () => ({});
	const path = join(dir, "manolo-tasks.sqlite");
	return (session: string, workspace: string) => {
		const wantedSession = id(session), wantedWorkspace = id(workspace);
		if (!wantedSession || !wantedWorkspace) return {};
		// Never follow a link to another database or read an incompatible store.
		let stat;
		try {
			stat = lstatSync(path);
		} catch {
			return {};
		}
		if (!stat.isFile() || stat.isSymbolicLink()) return {};
		let db: DatabaseSync | undefined;
		try {
			db = openUsageStore(path);
			db.exec("BEGIN");
			const rows = db.prepare(
				`SELECT q.runId AS runId, q.session AS session, q.body AS body, m.destination AS moved, m.done AS movedDone
				 FROM queue_receipts q
				 LEFT JOIN task_moves m ON m.owner=q.owner AND m.runId=q.runId AND m.session=q.session
				 WHERE q.owner=? AND q.session=? AND q.runId IS NOT NULL LIMIT 2`,
			).all(owner, wantedSession);
			if (rows.length !== 1) return {};
			const row = rows[0]!;
			const run = runOf(row.body);
			if (!run) return {};
			// Only sent confirms submission. A bound session may never receive a prompt,
			// and supervision can record dispatch even after a failed submission.
			const runId = row.runId;
			if (typeof runId !== "string" || !RUN_ID.test(runId) || run.id !== runId ||
				run.session !== wantedSession || run.status !== "sent")
				return {};
			const original = id(run.workspace);
			if (!original) return {};
			const moved = row.movedDone === 1 ? id(row.moved) : undefined;
			if (row.movedDone === 1 && !moved) return {};
			const effective = moved ?? original;
			if (effective !== wantedWorkspace) return {};
			const taskId = typeof run.taskId === "string" && TASK_ID.test(run.taskId) ? run.taskId : undefined;
			let itemId = "";
			if (run.itemId !== undefined && run.itemId !== "") {
				if (typeof run.itemId !== "string") return {};
				const parsedItem = id(run.itemId);
				if (!parsedItem) return {};
				itemId = parsedItem;
			}
			let assignmentSource: string | undefined;
			try {
				const plans = db.prepare(
					"SELECT source FROM build_plans WHERE owner=? AND id=? AND state='approved' LIMIT 2",
				).all(owner, runId);
				if (itemId) {
					assignmentSource = plans.length === 0
						? "Today schedule"
						: plans.length === 1 && plans[0].source === `item:${itemId}`
							? "Today schedule"
							: undefined;
				} else if (plans.length === 1) {
					const source = plans[0].source;
					if (source === null || source === "") assignmentSource = "Today request";
					else if (typeof source === "string" && PROPOSAL.test(source)) assignmentSource = "Today proposal";
				}
			} catch {
				// Missing/incompatible plan history cannot distinguish a direct
				// request or proposal; only the receipt's own schedule item remains exact.
				assignmentSource = itemId ? "Today schedule" : undefined;
			}
			const metadata: Assignment = {
				assignment: `Today:task:${taskId ?? runId}`,
				...(assignmentSource ? { assignmentSource } : {}),
			};
			return Object.freeze(metadata);
		} catch {
			return {};
		} finally {
			try {
				db?.close();
			} catch {}
		}
	};
}
