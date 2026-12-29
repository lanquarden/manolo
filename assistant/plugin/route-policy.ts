export type Policy = {
	enabled: boolean;
	prompt: string;
	worktree: string;
	projects: Record<string, string>;
	models: Record<string, string>;
	machines: Record<string, string>;
};
export type PolicyVersion = { version: number; policy: Policy };

export const defaultPolicy: Policy = {
	enabled: false,
	prompt:
		"Respect explicit choices. Prefer the most relevant project and a suitable available model. Ask when the destination is ambiguous.",
	worktree: "Prefer an isolated worktree for concurrent code changes. Do not disturb existing edits.",
	projects: {},
	models: {},
	machines: {},
};

export const instructionLimit = 4000;
export const descriptionLimit = 512;
const text = (value: unknown, limit: number) =>
	typeof value === "string" && value.length <= limit && value.isWellFormed() && !value.includes("\0");
const record = (value: unknown) =>
	value !== null &&
	typeof value === "object" &&
	(Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

export function validatePolicy(policy: Policy) {
	if (
		!record(policy) ||
		Object.keys(policy).some((key) => !Object.hasOwn(defaultPolicy, key)) ||
		typeof policy.enabled !== "boolean" ||
		!text(policy.prompt, instructionLimit) ||
		!text(policy.worktree, instructionLimit)
	)
		throw new Error("Invalid routing policy or instructions too long.");
	for (const group of ["projects", "models", "machines"] as const) {
		const entries = policy[group];
		if (!record(entries) || Object.keys(entries).length > 100) throw new Error(`Expected up to 100 ${group}.`);
		for (const [key, value] of Object.entries(entries)) {
			if (
				!key ||
				key.trim() !== key ||
				!text(key, 513) ||
				Object.hasOwn(Object.prototype, key) ||
				key === "prototype" ||
				(group === "models" && !/^[^/]+\/.+$/u.test(key)) ||
				!text(value, descriptionLimit)
			)
				throw new Error(`Invalid key or description in ${group}.`);
		}
	}
}
