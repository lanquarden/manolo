// One owner per synthetic home. The browser never supplies the household identity, credential or raw calendar.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { defineFacet } from "@earendil-works/pi-roam/v1";
import { admitOwner, checkValue, Http } from "@earendil-works/pi-roam/v1/server";
import {
	Scheduling,
	type ScheduleCreate,
	type SchedulePreference,
	type ScheduleReconcile,
	type ScheduleTarget,
	type SchedulingResult,
	SchedulingSnapshot,
	ShoppingList,
	type ShoppingMutation,
	type ShoppingResult,
	ShoppingSnapshot,
} from "./contract.ts";
import { discloseAvailability, type LocalResponseBody } from "./disclosure.ts";

type LocalConfig = {
	url: string;
	token: string;
	calendar?: { events?: Array<{ date?: unknown; busy?: unknown; title?: unknown; marker?: unknown }> };
	calendarFile?: string;
	disclosure?: { mode?: "free-dates" | "decline"; maxDates?: number };
};

function loadConfig(): LocalConfig {
	const path = process.env.PI_HOUSEHOLD_MEMBER_FILE || "/pilot-member.json";
	const parsed = JSON.parse(readFileSync(path, "utf8")) as LocalConfig;
	if (!parsed || typeof parsed.url !== "string" || typeof parsed.token !== "string") {
		throw new TypeError("invalid household member config");
	}
	if (!parsed.calendar && typeof parsed.calendarFile === "string") {
		const calendarPath = resolve(dirname(path), parsed.calendarFile);
		parsed.calendar = JSON.parse(readFileSync(calendarPath, "utf8"));
	}
	return parsed;
}

export default defineFacet((host, facet) => {
	const config = loadConfig();
	const { url, token } = config;
	const calendar = config.calendar ?? { events: [] };
	const disclosure = config.disclosure ?? {};

	async function shoppingRequest(body?: ShoppingMutation): Promise<ShoppingResult> {
		try {
			const response = await fetch(`${url}/list`, {
				method: body ? "POST" : "GET",
				headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
				body: body && JSON.stringify(body),
				redirect: "error",
				signal: AbortSignal.timeout(2000),
			});
			if (response.status === 401 || response.status === 403) return { kind: "removed" };
			if (response.status === 409) return { kind: "conflict" };
			if (response.ok) {
				const snapshot = await response.json();
				if (!checkValue(ShoppingSnapshot, snapshot)) return { kind: "ok", snapshot };
			}
		} catch {
			// Poll again on a read failure. A lost write acknowledgement is not proof of failure.
		}
		return { kind: "unavailable" };
	}

	async function schedulingRequest(
		pathname: string,
		options: { method?: "GET" | "POST"; body?: unknown } = {},
	): Promise<SchedulingResult> {
		const method = options.method ?? "GET";
		try {
			const response = await fetch(`${url}${pathname}`, {
				method,
				headers: {
					authorization: `Bearer ${token}`,
					...(options.body !== undefined ? { "content-type": "application/json" } : {}),
				},
				body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
				redirect: "error",
				signal: AbortSignal.timeout(2000),
			});
			let data: unknown = null;
			try {
				data = await response.json();
			} catch {}
			if (response.status === 401) return { kind: "removed" };
			if (response.status === 403) {
				const error = (data as { error?: unknown } | null)?.error;
				return error === "forbidden" ? { kind: "conflict" } : { kind: "removed" };
			}
			if (response.status === 400 || response.status === 409 || response.status === 410) return { kind: "conflict" };
			if (response.ok && !checkValue(SchedulingSnapshot, data)) {
				return { kind: "ok", snapshot: data as SchedulingSnapshot };
			}
		} catch {
			// Poll again on a read failure; a lost booking reply remains pending for reconciliation.
		}
		return { kind: "unavailable" };
	}

	async function readSchedule(): Promise<SchedulingResult> {
		return schedulingRequest("/schedule/requests");
	}

	async function createSchedule(args: ScheduleCreate): Promise<SchedulingResult> {
		return schedulingRequest("/schedule/requests", {
			method: "POST",
			body: {
				op: "create",
				id: args.id,
				type: "common-weekends",
				candidates: args.candidates,
				expiresAt: args.expiresAt,
				contributionExpiresAt: args.contributionExpiresAt,
			},
		});
	}

	async function shareSchedule(args: ScheduleTarget): Promise<SchedulingResult> {
		const listing = await readSchedule();
		if (listing.kind !== "ok") return listing;
		const request = listing.snapshot.requests.find((entry) => entry.id === args.request);
		if (!request || !request.canRespond) return { kind: "conflict" };
		let body: LocalResponseBody;
		try {
			body = discloseAvailability({
				requestId: args.request,
				operationId: args.id,
				candidates: request.candidates,
				calendar,
				policy: disclosure,
			});
		} catch {
			return { kind: "conflict" };
		}
		return schedulingRequest(`/schedule/requests/${request.id}/respond`, { method: "POST", body });
	}

	async function declineSchedule(args: ScheduleTarget): Promise<SchedulingResult> {
		return schedulingRequest(`/schedule/requests/${args.request}/respond`, {
			method: "POST",
			body: { op: "respond", id: args.id, request: args.request, decline: true },
		});
	}

	async function preferSchedule(args: SchedulePreference): Promise<SchedulingResult> {
		return schedulingRequest(`/schedule/requests/${args.request}/prefer`, {
			method: "POST",
			body: { op: "prefer", id: args.id, request: args.request, date: args.date },
		});
	}

	async function bookSchedule(args: SchedulePreference): Promise<SchedulingResult> {
		return schedulingRequest(`/schedule/requests/${args.request}/book`, {
			method: "POST",
			body: { op: "book", id: args.id, request: args.request, date: args.date },
		});
	}

	async function reconcileSchedule(args: ScheduleReconcile): Promise<SchedulingResult> {
		return schedulingRequest(`/schedule/bookings/${args.booking}/reconcile`, {
			method: "POST",
			body: { op: "reconcile", id: args.id, booking: args.booking },
		});
	}

	// Check a real, authorized read without disclosing any household data.
	facet.contribute(Http, { routes: {
		"GET /__manolo/health/manolo.household": { public: true, handler: async () => ({
			kind: "json", value: { ok: (await shoppingRequest()).kind === "ok" },
		}) },
	} });
	host.serve(ShoppingList, () => ({ read: () => shoppingRequest(), mutate: shoppingRequest }), { admit: admitOwner });
	host.serve(
		Scheduling,
		() => ({
			read: readSchedule,
			create: createSchedule,
			share: shareSchedule,
			decline: declineSchedule,
			prefer: preferSchedule,
			book: bookSchedule,
			reconcile: reconcileSchedule,
		}),
		{ admit: admitOwner },
	);
});
