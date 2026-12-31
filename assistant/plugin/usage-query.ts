import type { UsageSnapshot } from "./contract.ts";
import { add, empty, rank, type Row } from "./usage.ts";

export const dimensions = [
	"workspace", "session", "provider", "requested", "served", "effort", "requestedEffort", "initiative", "grid",
	"sector", "agent", "task", "assignment", "assignmentSource", "trigger", "activity", "deliverable", "outcome",
] as const;
export type Dimension = (typeof dimensions)[number];
export type Filters = Partial<Record<Dimension, string>>;
type Range = { start: string; end: string };
type Selection = { groupBy: Dimension; filters?: Filters };
const unknown = "Unknown";

function day(value: string) {
	if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
		const ms = Date.parse(`${value}T00:00:00Z`);
		if (Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value) return ms;
	}
	throw new RangeError("Expected a UTC date (YYYY-MM-DD)");
}

function span({ start, end }: Range) {
	const duration = day(end) - day(start);
	if (duration < 0) throw new RangeError("Reversed usage range");
	return duration;
}

function dimension(key: string): asserts key is Dimension {
	if (!dimensions.some((d) => d === key)) throw new TypeError("Invalid usage dimension");
}

function criteria(filters: Filters = {}) {
	if (!filters || typeof filters !== "object" || ![Object.prototype, null].includes(Object.getPrototypeOf(filters))) {
		throw new TypeError("Expected a usage filter map");
	}
	return Object.entries(filters).map(([key, value]) => {
		dimension(key);
		if (typeof value !== "string") throw new TypeError("Expected a string filter");
		return [key, value.trim() ? value : unknown] as const;
	});
}

function label(row: Row, key: Dimension) {
	const value = row[key];
	return value?.trim() ? value : unknown;
}

function evidence(rows: Row[]) {
	const sum = { reasoning: 0, reasoningReports: 0, elapsedMs: 0, elapsedReports: 0, residualTokens: 0 };
	for (const row of rows) {
		sum.reasoning += row.reasoning ?? 0;
		sum.reasoningReports += row.reasoningReports ?? 0;
		sum.elapsedMs += row.elapsedMs ?? 0;
		sum.elapsedReports += row.elapsedReports ?? 0;
		// Reasoning is already included in output; total-only records lack components.
		sum.residualTokens += row.tokens - row.input - row.output - row.cacheRead - row.cacheWrite;
	}
	return sum;
}

export function queryUsage(snapshot: UsageSnapshot, { start, end, groupBy, filters }: Range & Selection) {
	span({ start, end });
	dimension(groupBy);
	const entries = criteria(filters);
	const rows = snapshot.rows.filter((row) => row.day >= start && row.day <= end &&
		entries.every(([key, value]) => label(row, key) === value));
	const groups = rank(rows, (row) => label(row, groupBy)).map(({ first, counts, rows }) => ({
		value: label(first, groupBy), counts, rows, evidence: evidence(rows),
	}));
	return { rows, groups, totals: rows.reduce(add, empty()), evidence: evidence(rows) };
}

const providerScoped = new Set<Dimension>(["served", "requested", "effort", "requestedEffort"]);

function sameProvider(before: Row[], after: Row[]) {
	const provider = label(before[0], "provider");
	const matches = (row: Row) => label(row, "provider") === provider;
	return provider !== unknown && before.every(matches) && after.every(matches);
}

export function compareUsage(snapshot: UsageSnapshot, options: Selection & { baseline: Range; current: Range }) {
	const { baseline: a, current: b, groupBy, filters } = options;
	if (span(a) !== span(b) || (a.start <= b.end && b.start <= a.end)) {
		throw new RangeError("Usage ranges must be equal in length and non-overlapping");
	}
	const baseline = queryUsage(snapshot, { ...a, groupBy, filters });
	const current = queryUsage(snapshot, { ...b, groupBy, filters });
	// A model or effort filter also scopes the comparison, even when grouping by workspace.
	const scopedFilters = criteria(filters).filter(([key]) => providerScoped.has(key));
	const scoped = providerScoped.has(groupBy) || scopedFilters.length > 0;
	const knownFilters = scopedFilters.every(([, value]) => value !== unknown);
	// Unknown is a bucket, not evidence of shared identity across windows.
	const remaining = new Map(current.groups.map((group) => [group.value, group]));
	const matched = [];
	const baselineOnly = [];
	for (const group of baseline.groups) {
		const { value, counts } = group;
		const other = remaining.get(value);
		if (value !== unknown && other && knownFilters && (!scoped || sameProvider(group.rows, other.rows))) {
			matched.push({ value, baseline: counts, current: other.counts });
			remaining.delete(value);
		} else baselineOnly.push(group);
	}
	return { baseline, current, matched, baselineOnly, currentOnly: [...remaining.values()] };
}
