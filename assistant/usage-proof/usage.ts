import type { UsageSnapshot } from "./usage-schema.ts";
export type Row = UsageSnapshot["rows"][number];
export const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
export const DAY = 86400000;
export const empty = () => ({
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	tokens: 0,
	requests: 0,
	reported: 0,
	estimated: 0,
	billed: 0,
	estimates: 0,
	bills: 0,
	partialCache: 0,
});
type Counts = ReturnType<typeof empty>;
export function add(target: Counts, source: Counts) {
	for (const key of Object.keys(empty()) as (keyof Counts)[]) target[key] += source[key];
	return target;
}
export function rank(rows: Row[], group: (row: Row) => string) {
	const groups = new Map<string, { first: Row; counts: Counts; rows: Row[] }>();
	for (const row of rows) {
		const id = group(row);
		const item = groups.get(id) ?? { first: row, counts: empty(), rows: [] as Row[] };
		add(item.counts, row);
		item.rows.push(row);
		groups.set(id, item);
	}
	return [...groups.values()].sort((a, b) => b.counts.tokens - a.counts.tokens);
}
export function report(snapshot: UsageSnapshot, start: string, end: string) {
	const rows = snapshot.rows.filter((row) => row.day >= start && row.day <= end);
	const days = new Map<string, number>();
	for (const row of rows) days.set(row.day, (days.get(row.day) ?? 0) + row.tokens);
	return { rows, days, totals: rows.reduce(add, empty()), projects: rank(rows, (row) => row.workspace) };
}
