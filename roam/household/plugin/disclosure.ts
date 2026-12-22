// Self-contained home-local disclosure for the Household plugin.
// Private event titles/markers and dates outside the request's candidates never leave this file.
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

function isValidDate(value: unknown): value is string {
	if (typeof value !== "string") return false;
	const match = DATE.exec(value);
	if (!match) return false;
	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = Number(match[3]);
	const time = Date.UTC(year, month - 1, day);
	const check = new Date(time);
	return check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === day;
}

type LocalCalendar = { events?: Array<{ date?: unknown; busy?: unknown; title?: unknown; marker?: unknown }> };
type DisclosurePolicy = { mode?: "free-dates" | "decline"; maxDates?: number };

export type LocalResponseBody =
	| { op: "respond"; id: string; request: string; dates: string[] }
	| { op: "respond"; id: string; request: string; decline: true };

export function discloseAvailability({
	requestId,
	operationId,
	candidates,
	calendar = {},
	policy = {},
}: {
	requestId: string;
	operationId: string;
	candidates: string[];
	calendar?: LocalCalendar;
	policy?: DisclosurePolicy;
}): LocalResponseBody {
	if (typeof requestId !== "string" || !requestId) throw new TypeError("requestId is required");
	if (typeof operationId !== "string" || !operationId) throw new TypeError("operationId is required");
	if (!Array.isArray(candidates) || candidates.some((date) => !isValidDate(date))) {
		throw new TypeError("candidates must be valid dates");
	}
	const uniqueCandidates = [...new Set(candidates)];
	if (uniqueCandidates.length !== candidates.length) throw new TypeError("candidates must be unique");

	const mode = policy.mode ?? "free-dates";
	if (mode !== "free-dates" && mode !== "decline") throw new TypeError("invalid disclosure mode");
	if (mode === "decline") {
		return { op: "respond", id: operationId, request: requestId, decline: true };
	}

	const events = Array.isArray(calendar.events) ? calendar.events : [];
	const busy = new Set<string>();
	for (const event of events) {
		if (!event || typeof event !== "object") continue;
		if (event.busy === false) continue;
		if (isValidDate(event.date)) busy.add(event.date);
	}

	const free = uniqueCandidates.filter((date) => !busy.has(date));
	const requestedMax = policy.maxDates ?? uniqueCandidates.length;
	if (!Number.isSafeInteger(requestedMax) || requestedMax < 0) throw new TypeError("maxDates must be a non-negative integer");
	const maxDates = Math.min(requestedMax, uniqueCandidates.length);

	return { op: "respond", id: operationId, request: requestId, dates: free.slice(0, maxDates) };
}
