import type { BuildPlan, Model } from "./contract.ts";
import type { PolicyVersion } from "./route-policy.ts";

export type Probe = { head: string; dirty: boolean; evidence: string[] };
export type Target = { workspace: string; name: string; machine: string; folder: string; model: Model; probe: Probe };

// Closed vocabulary only: never send the owner's words, named entities, paths or context.
const tags =
	"fix debug implement build create add remove refactor test investigate compare research review analyze audit plan prepare report document summarize translate backend frontend browser api database server routing model permission security performance bug interface ui mobile website email calendar scheduling travel finance code deploy migration rollback git branch worktree".split(
		" ",
	);
export function summary(brief: string) {
	const words = new Set(brief.toLowerCase().match(/[a-z]+/g));
	return tags.filter((tag) => words.has(tag)).join(" ");
}
export function matchesMachine(rows: readonly {machine:string; name:string}[], hint:string, fixed:string) {
	const found = rows.filter(r => r.machine === hint || r.name.toLowerCase() === hint.toLowerCase());
	return found.length === 1 && found[0].machine === fixed;
}
export function candidates({ policy }: PolicyVersion, rows: Target[]) {
	return rows.map(({ workspace, model, machine, probe }) => ({
		project: policy.projects[workspace] || "Private project",
		model: policy.models[`${model.provider}/${model.model}`] || (model.reasoning ? "Reasoning" : "Standard"),
		machine: `${(policy.machines[machine] || "Fixed machine").slice(0, 450)}; ${probe.head ? (probe.dirty ? "dirty Git root" : "clean Git root") : "not a repository"}`,
	}));
}
export function evidencePlan(
	version: number,
	brief: string,
	probe: Probe,
	worktree: boolean,
	reason: string,
): NonNullable<BuildPlan["route"]> {
	if (worktree && !probe.head) throw Error("A Git root is required for isolation.");
	const focus = summary(brief).split(" ").filter(word => !["fix","debug","implement","build","task"].includes(word)).slice(0,4).join(" ") || "the requested behavior";
	const has = (file: string) => probe.evidence.includes(`Tracked: ${file}`);
	const research =
		/\b(research|compare|investigate|audit|review|analyse|analyze)\b/i.test(brief) &&
		!/\b(fix|implement|build|refactor)\b/i.test(brief);
	const checks = research
		? ["Cross-check each conclusion against its source and flag gaps."]
		: [
				has("package.json")
					? "Check package.json scripts and run the relevant test or check script."
					: has("Cargo.toml")
						? "Run the affected Cargo tests."
						: has("pyproject.toml")
							? "Run the project’s documented Python tests."
							: "Exercise the requested outcome and one failure case.",
				...(probe.head ? ["Review git diff --check and git status for unrelated changes."] : []),
			];
	const routing = has("assistant/plugin/tasks.tsx") && has("assistant/plugin/orchestration-server.ts") &&
		/\b(routing|planning|handoff|coordinator|today)\b/i.test(brief);
	const calendar = /\bcalendar\b/i.test(brief) && /\b(diagnostic|diagnose|investigate|audit)\b/i.test(brief);
	if (routing && has("assistant/route.browser.mjs")) checks.unshift("Run mise exec -- node scripts/orchestration.mjs routing; verify zero early submissions and one approved receipt.");
	if (calendar) checks.unshift("Compare an empty synthetic calendar with a denied read. Verify neither result writes an event.");
	const start = has("AGENTS.md")
		? "Read AGENTS.md first."
		: has("README.md")
			? "Check README.md for project constraints."
			: "Confirm the project rules.";
	return {
		version,
		...probe,
		worktree,
		reason,
		checks,
		steps: routing ? [
			`${start} Trace the immediate proposal from assistant/plugin/tasks.tsx to planHandoff in assistant/plugin/orchestration-server.ts.`,
			"Compare the eligible project and model list with the saved route. Reproduce an unavailable machine in a disposable owner session and check retry after restoration.",
			"Check revision rejection, cancellation and dispatch count across reload; report the first failing boundary and evidence.",
		] : calendar ? [
			`${start} Identify the configured calendar reader and required read scopes without displaying credentials.`,
			"Trace a synthetic date range through provider selection, timezone conversion and result filtering. Distinguish absent access from an empty result.",
			"Report the first failing check and the smallest remedy. Do not change permissions or calendar data.",
		] : [
			`${start} ${research ? "Identify primary sources for" : "Record expected versus observed results for"} ${focus}${probe.head ? ` at ${probe.head.slice(0,12)}` : ""}.`,
			research
				? "Compare source dates and conflicting findings; separate observations from assumptions."
				: `${worktree ? `In an isolated checkout of ${probe.head.slice(0, 12)}` : "In the reviewed folder"}, ${/\b(fix|debug)\b/i.test(brief) ? "reproduce the failure, add a regression case and correct the cause" : "trace the affected entry point, add a failing example, then implement the smallest change that passes it"}.`,
			"Run the listed checks and report the evidence and any skipped checks.",
		],
		risk: probe.dirty
			? "Local edits exist. An isolated checkout excludes them; do not overwrite or import them."
			: worktree
				? "Detached checkout: preserve the result before cleanup."
				: probe.head
					? "The project folder may be shared by other runs. Stop on overlapping edits."
					: "No Git rollback here. Avoid destructive edits.",
	};
}

// Match named constraints before selection, including unavailable names. Never fall back to another project.
// Narrow imperative syntax only; a repository reference is not proof of access.
export function hints(brief: string) {
	const values = new Map<string, string>();
	for (const match of brief.matchAll(/\b(project|model|machine|worktree)\s*[:=]\s*(?:"([^"\n]+)"|([^\s,;]+))/gi)) {
		const key = match[1].toLowerCase(),
			value = match[2] || match[3];
		if (values.has(key) && values.get(key) !== value) throw Error(`Which ${key} should be used?`);
		values.set(key, value);
	}
	let repository: string | undefined;
	for (const match of brief.matchAll(/\buse\s+([a-z0-9_-]+)\s+and\s+([a-z0-9_.-]+)\/([a-z0-9_-]+(?:\.[a-z0-9_-]+)*)\b/gi)) {
		const repo = `${match[2]}/${match[3]}`;
		if (repository && repository !== repo) throw Error("Which repository should be used?");
		repository = repo;
		for (const [key,value] of [["machine",match[1]], ["project",match[3]]]) {
			if (values.has(key) && values.get(key) !== value) throw Error(`Which ${key} should be used?`);
			values.set(key,value);
		}
	}
	const tree = values.get("worktree");
	if (tree && !/^(yes|no)$/i.test(tree)) throw Error("Use an isolated worktree: yes or no?");
	return {
		...(repository ? {repository} : {}),
		project: values.get("project"),
		machine: values.get("machine"),
		model: values.get("model"),
		worktree: tree
			? tree.toLowerCase() === "yes"
			: /\b(?:no|without (?:a )?)\s*worktree\b/i.test(brief)
				? false
				: /\b(?:new|isolated|separate) worktree\b/i.test(brief)
					? true
					: undefined,
	};
}
