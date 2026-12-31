import type { UsageSnapshot } from "./contract.ts";
import { add, empty, rank, type Row } from "./usage.ts";

export const dimensions = [
	"workspace", "session", "provider", "requested", "served", "effort", "requestedEffort", "initiative", "grid",
	"sector", "agent", "task", "trigger", "activity", "deliverable", "outcome",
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

export function queryUsage(snapshot: UsageSnapshot, { start, end, groupBy, filters }: Range & Selection) {
	span({ start, end });
	dimension(groupBy);
	const entries = criteria(filters);
	const rows = snapshot.rows.filter((row) => row.day >= start && row.day <= end &&
		entries.every(([key, value]) => label(row, key) === value));
	const groups = rank(rows, (row) => label(row, groupBy)).map(({ first, counts, rows }) => ({
		value: label(first, groupBy), counts, rows,
	}));
	return { rows, groups, totals: rows.reduce(add, empty()) };
}

export function compareUsage(snapshot: UsageSnapshot, options: Selection & { baseline: Range; current: Range }) {
	const { baseline: a, current: b, groupBy, filters } = options;
	if (span(a) !== span(b) || (a.start <= b.end && b.start <= a.end)) {
		throw new RangeError("Usage ranges must be equal in length and non-overlapping");
	}
	const baseline = queryUsage(snapshot, { ...a, groupBy, filters });
	const current = queryUsage(snapshot, { ...b, groupBy, filters });
	// Unknown is a bucket, not evidence of shared identity across windows.
	const remaining = new Map(current.groups.map((group) => [group.value, group]));
	const matched = [];
	const baselineOnly = [];
	for (const group of baseline.groups) {
		const { value, counts } = group;
		const other = remaining.get(value);
		if (value !== unknown && other) {
			matched.push({ value, baseline: counts, current: other.counts });
			remaining.delete(value);
		} else baselineOnly.push(group);
	}
	return { baseline, current, matched, baselineOnly, currentOnly: [...remaining.values()] };
}
