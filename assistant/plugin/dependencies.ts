import type { Dependency } from "./reports.ts";

// Suggestions are evidence, not authoritative edges. Build the effective graph in receipt order
// from the current bindings on every read, including after claim, closure, reopen or restart.
export function circularLinks(rows: Iterable<{ source: string; target: string; key: number }>) {
	const graph = new Map<string, Set<string>>();
	const conflicts = new Set<number>();
	for (const { source, target, key } of rows) {
		const pending = [target], seen = new Set<string>();
		while (pending.length) {
			const node = pending.pop()!;
			if (node === source) {
				conflicts.add(key);
				break;
			}
			if (seen.has(node)) continue;
			seen.add(node);
			for (const next of graph.get(node) ?? []) pending.push(next);
		}
		if (conflicts.has(key)) continue;
		if (!graph.has(source)) graph.set(source, new Set());
		graph.get(source)!.add(target);
	}
	return conflicts;
}

export function dependencyGroups(links: Dependency[]) {
	const groups = new Map<string, Dependency[]>();
	for (const link of links) {
		if (link.state === "dismissed" || link.state === "pending") continue;
		if (!groups.has(link.source)) groups.set(link.source, []);
		groups.get(link.source)!.push(link);
	}
	return Array.from(groups, ([source, rows]) => ({
		source, rows,
		ready: rows.some((l) => l.state === "ready"),
		cycle: rows.some((l) => l.state === "cycle"),
	}));
}
