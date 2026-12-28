import type { Model, Project } from "./contract.ts";

export type TaskReason = "ok" | "empty" | "reserved" | "ambiguous" | "missing" | Project["task"];

// Same words on the server and the card, so a refused destination always explains how to recover.
export const taskAccessGuidance: Record<Project["task"], string> = {
	ready: "",
	shared: "This project is shared, not private. Choose a private Coding project where you can create sessions.",
	"no-access": "You cannot create sessions in this project. Choose another private Coding project.",
	unavailable: "Project unavailable. Choose a private Coding project where you can create sessions.",
};
export function taskAccessProblem(state: Project["task"], name = "") {
	if (state === "shared") return `${name || "This project"} is shared, not private. Choose a private Coding project where you can create sessions.`;
	if (state === "no-access") return `You cannot create sessions in ${name || "this project"}. Choose another private Coding project.`;
	if (state === "unavailable") return `${name || "This project"} is unavailable. Choose a private Coding project where you can create sessions.`;
	return "";
}
export const taskAccessLabel: Record<Project["task"], string> = {
	ready: "",
	shared: "shared — cannot start tasks",
	"no-access": "no session access",
	unavailable: "unavailable",
};
export function targetReasonText(reason: TaskReason, project?: string) {
	if (reason === "ok" || reason === "empty") return "";
	if (reason === "reserved")
		return `${project || "This project"} is reserved for conversations. Choose a private Coding project where you can create sessions.`;
	if (reason === "ambiguous") return "The project hint matches more than one project. Choose the intended private Coding project.";
	if (reason === "missing") return "The project hint does not match an available project. Choose a private Coding project where you can create sessions.";
	return taskAccessProblem(reason, project);
}

// Match across the entire visible directory, including name/ID collisions. Never redirect a hint to General.
export function taskTargetState(projects: Project[], hint: string, general: string, mainWorkspace = "") {
	const matches = projects.filter((p) =>
		hint ? p.workspace === hint || p.name === hint : !!general && p.workspace === general,
	);
	if (!matches.length) return { workspace: "", reason: (hint ? "missing" : "empty") as TaskReason };
	if (matches.length > 1) return { workspace: "", reason: "ambiguous" as TaskReason };
	const project = matches[0];
	const access = project.task ?? "ready";
	// Keep the coordinator in collision checks, but never offer it as a task destination.
	if (project.workspace === mainWorkspace) return { workspace: "", reason: "reserved" as TaskReason, project };
	if (access !== "ready") return { workspace: "", reason: access as TaskReason, project };
	return { workspace: project.workspace, reason: "ok" as TaskReason, project };
}
export function taskTarget(projects: Project[], hint: string, general: string, mainWorkspace = "") {
	return taskTargetState(projects, hint, general, mainWorkspace).workspace;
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
