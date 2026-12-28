import type { Model, Project } from "./contract.ts";

// Match across the entire visible directory, including name/ID collisions. Never redirect a hint to General.
export function taskTarget(projects: Project[], hint: string, general: string, mainWorkspace = "") {
	// Keep the coordinator in collision checks, but never offer it as a task destination.
	const matches = projects.filter((p) => (hint ? p.workspace === hint || p.name === hint : p.workspace === general));
	return matches.length === 1 && matches[0].workspace !== mainWorkspace ? matches[0].workspace : "";
}

// Only use capabilities returned by the caller's catalog. Never guess price or quality from a model name.
export function recommend(rows: Model[], prompt: string) {
	const complex =
		prompt.length > 300 ||
		/\b(build|fix|implement|compare|investigate|research|debug|plan|analy[sz]e|refactor)\b/i.test(prompt);
	return rows.find((row) => row.reasoning === complex) ?? rows[0];
}

// Bounded local planner: deliberately no session, tools, project files or inference before approval.
export function outline(prompt: string) {
	if (/\b(compare|research|investigate|audit|review|analyse|analyze)\b/i.test(prompt))
		return {
			steps: [
				"Identify the question and relevant sources.",
				"Compare evidence against the requested criteria.",
				"Report findings, sources and uncertainties.",
			],
			risk: "Incomplete or outdated evidence. Flag gaps rather than guessing.",
		};
	if (/\b(build|create|add|fix|implement|debug|refactor|test|update)\b/i.test(prompt))
		return {
			steps: [
				"Inspect the affected code and project rules.",
				"Make the smallest scoped change.",
				"Run relevant checks and summarize the diff.",
			],
			risk: "Changes may affect existing behavior. Report failed or skipped checks.",
		};
	return {
		steps: ["Check the goal and constraints.", "Prepare the requested result.", "Verify it and note open questions."],
		risk: "Missing context. Ask before expanding scope.",
	};
}
