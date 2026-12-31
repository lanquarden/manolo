import type { DatabaseSync } from "node:sqlite";

// One pinned Durable store per worker. Bound the raw histories, not just the
// matching rows: a truncated prefix cannot establish first occurrence.
const limit = 50_000;
const sql = `WITH entries AS MATERIALIZED (
	SELECT id, conversation_id AS c, "record$v" AS v,
		json_extract(record,'$.id')=id AND json_type(record,'$.id')='integer'
		AND json_extract(record,'$.conversationId')=conversation_id
		AND json_type(record,'$.conversationId')='integer' AS exact,
		CASE WHEN json_type(record,'$.byTaskId')='integer' THEN json_extract(record,'$.byTaskId') END AS task,
		CASE WHEN json_extract(record,'$.kind')='pi.assistant'
			AND json_array_length(record,'$.model')=1 AND json_extract(record,'$.model[0].role')='assistant'
			AND json_extract(record,'$.model[0].stopReason') IN ('stop','length','toolUse','error','aborted','deferred')
			AND json_type(record,'$.model[0].timestamp')='integer'
			THEN json_extract(record,'$.model[0].timestamp') END AS stamp,
		CASE WHEN json_type(record,'$.model[0].responseId')='text'
			AND trim(json_extract(record,'$.model[0].responseId'))<>''
			AND json_type(record,'$.model[0].provider')='text'
			THEN json_array(json_extract(record,'$.model[0].provider'),json_extract(record,'$.model[0].responseId'))
		END AS response
	FROM "pi.harness.durable:entries" LIMIT ${limit + 1}
), tasks AS MATERIALIZED (
	SELECT id, conversation_id AS c, CASE WHEN kind GLOB '"*' THEN NULL ELSE "record$v" END AS v,
		kind='pi.generation' AND json_extract(record,'$.kind')=kind
		AND json_type(record,'$.id')='integer' AND json_extract(record,'$.id')=id
		AND json_type(record,'$.conversationId')='integer'
		AND json_extract(record,'$.conversationId')=conversation_id AS generation
	FROM "pi.harness.durable:tasks" LIMIT ${limit + 1}
), ranked AS (
	SELECT e.id, e.stamp, t.id AS generation,
		row_number() OVER (PARTITION BY coalesce(e.response,e.id) ORDER BY e.id) AS occurrence
	FROM entries e LEFT JOIN tasks t ON t.id=e.task AND t.c=e.c AND t.generation AND t.id>0 AND t.id<e.id
	WHERE e.exact AND e.c>0 AND e.id>0 AND e.stamp>0 AND e.stamp<=?
), attempts AS (
	SELECT stamp, generation, row_number() OVER (PARTITION BY generation ORDER BY id) AS ordinal
	FROM ranked WHERE occurrence=1
)
SELECT count(*) AS attempts, count(DISTINCT generation) AS generations,
	count(*) FILTER (WHERE generation IS NOT NULL AND ordinal>1) AS repeatedAttempts,
	count(*) FILTER (WHERE generation IS NULL) AS unlinkedAttempts
FROM attempts WHERE stamp>=?
HAVING (SELECT count(*)<=${limit} AND count(*)=count(DISTINCT id) AND count(*) FILTER (WHERE v IS NOT 1)=0 FROM entries)
	AND (SELECT count(*)<=${limit} AND count(*)=count(DISTINCT id) AND count(*) FILTER (WHERE v IS NOT 1)=0 FROM tasks)`;

/** Recorded assistant entries only, not network calls or proof of a retry cause.
 * First durable ID wins on provider response replay. A generation represented
 * in the inclusive window may have had its first attempt before the window. */
export function attemptEvidence(db: DatabaseSync, from: number, now: number) {
	if (!Number.isSafeInteger(from) || !Number.isSafeInteger(now) || from > now) return;
	try {
		const row = db.prepare(sql).get(now, from);
		if (!row) return;
		const { attempts, generations, repeatedAttempts, unlinkedAttempts } = row;
		if (typeof attempts === "number" && typeof generations === "number" &&
			typeof repeatedAttempts === "number" && typeof unlinkedAttempts === "number") {
			return { attempts, generations, repeatedAttempts, unlinkedAttempts };
		}
	} catch {
		// Missing, incompatible or unreadable local evidence. Never surface SQLite details.
		return;
	}
}
