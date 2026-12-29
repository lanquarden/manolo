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
	const scope = Array.from(brief.trim().replace(/\s+/g, " ")).slice(0, 180).join("");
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
		steps: [
			`${start} ${research ? "Identify primary sources for" : "Establish a baseline for"} “${scope}”.`,
			research
				? "Compare source dates and conflicting findings; separate observations from assumptions."
				: `${worktree ? `In an isolated checkout of ${probe.head.slice(0, 12)}` : "In the reviewed folder"}, ${/\b(fix|debug)\b/i.test(brief) ? "reproduce the failure, add a regression case and correct the cause" : "make only the requested change and add an example that demonstrates it"}.`,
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
export function hints(brief: string) {
	const values = new Map<string, string>();
	for (const match of brief.matchAll(/\b(project|model|machine|worktree)\s*[:=]\s*(?:"([^"\n]+)"|([^\s,;]+))/gi)) {
		const key = match[1].toLowerCase(),
			value = match[2] || match[3];
		if (values.has(key) && values.get(key) !== value) throw Error(`Which ${key} should be used?`);
		values.set(key, value);
	}
	const tree = values.get("worktree");
	if (tree && !/^(yes|no)$/i.test(tree)) throw Error("Use an isolated worktree: yes or no?");
	return {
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
