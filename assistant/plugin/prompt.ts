// Only explicit requests get a local preview. Leave ambiguous language to the coordinator.
export type ReminderDraft = {
	title: string;
	detail: string;
	due: number;
	repeat: "once" | "daily" | "weekly";
	choices: string[];
};
export function routePrompt(raw: string, now = Date.now()) {
	const text = raw.trim();
	const task =
		/^(?:task\s*:|(?:please )?(?:create|start|new|add) (?:a )?(?:new )?task(?: to\b|:)?\s+|(?:please )?(?:research|investigate|compare|plan|prepare|build|fix|implement|refactor|debug)\s+)/i.exec(
			text,
		);
	if (task && (!text.endsWith("?") || /^task\s*:/i.test(text))) {
		const brief = text
			.replace(/^(?:task\s*:|(?:please )?(?:create|start|new|add) (?:a )?(?:new )?task(?: to\b|:)?)\s*/i, "")
			.trim();
		if (brief && (/^task\s*:/i.test(text) || !/\b(tomorrow|every|later|at \d)\b/i.test(brief)))
			return { kind: "task" as const, title: Array.from(brief.replace(/\s+/g," ")).slice(0, 50).join(""), brief };
	}
	const question = /^(?:decision|question)\s*:\s*([^|]+)\|(.+)$/i.exec(text);
	if (question) {
		const choices = question[2].split("|").map((v) => v.trim());
		if (
			choices.length >= 2 &&
			choices.length <= 6 &&
			choices.every((v) => v && v.length <= 80) &&
			new Set(choices).size === choices.length &&
			question[1].trim().length > 0 &&
			question[1].trim().length <= 160
		)
			return {
				kind: "reminder" as const,
				draft: { title: question[1].trim(), choices, due: now, detail: "", repeat: "once" as const },
			};
	}
	const match = /^(?:please )?(?:remind me|reminder:?)\s+(.+)$/i.exec(text);
	if (match) {
		let title = match[1],
			due = now;
		const timing =
			/^(?:(in (\d{1,4}) (minutes?|hours?|days?)|(?:(today|tomorrow) )?at (\d{1,2})(?::([0-5]\d))?\s*(am|pm)?)\s+(?:to )?(.+)|(?:to )?(.+?)\s+(in \d{1,4} (?:minutes?|hours?|days?)|(?:(?:today|tomorrow) )?at \d{1,2}(?::[0-5]\d)?\s*(?:am|pm)?))$/i.exec(
				title,
			);
		if (timing?.[10]) return routePrompt("Remind me " + timing[10].trim() + " to " + timing[9], now);
		if (timing) {
			title = timing[8];
			if (timing[2]) {
				due += Number(timing[2]) * (/^minute/i.test(timing[3]) ? 60000 : /^hour/i.test(timing[3]) ? 3600000 : 86400000);
			} else {
				const day = new Date(now),
					period = timing[7]?.toLowerCase();
				let hour = Number(timing[5]);
				if (hour > 23 || (period && (hour < 1 || hour > 12))) return { kind: "chat" as const };
				if (period) hour = (hour % 12) + (period === "pm" ? 12 : 0);
				if (timing[4]?.toLowerCase() === "tomorrow") day.setDate(day.getDate() + 1);
				day.setHours(hour, Number(timing[6] ?? 0), 0, 0);
				if (day.getHours() !== hour || day.getTime() <= now) return { kind: "chat" as const };
				due = day.getTime();
			}
		} else if (!/^reminder:|^remind me now /i.test(text)) return { kind: "chat" as const };
		title = title.replace(/^now (to )?/i, "").trim();
		if (title && title.length <= 160 && !/\b(every|weekly|daily|tomorrow|tonight|next|yesterday|at \d)\b/i.test(title))
			return { kind: "reminder" as const, draft: { title, due, choices: [], detail: "", repeat: "once" as const } };
	}
	return { kind: "chat" as const };
}
