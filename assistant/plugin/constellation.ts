export const symbols = { running: "▶", idle: "○", waiting: "Ⅱ", blocked: "!", finished: "✓", unknown: "?" } as const;
export type State = keyof typeof symbols;
export type Star = {
	id: string;
	session: string;
	state: State;
	sent: boolean;
	answeredAt: number;
	report: number;
	serial: number;
};
export type Sky = { stars: Star[]; total: number; cursor: number };
export type Flight = { id: string; kind: "dispatch" | "steer" | "reply" | "report"; start: number };
export type Seat = Star & { slot: number };
export type Scene = { sky: Sky; seats: Seat[]; flights: Flight[]; at: number };
export const letters = "ABCD";
export const visitDuration = 1100;
// Reserve one turn at the lens per task. Preserve scheduled start times across polls.
// A burst may share an inspection, but must never delay it beyond the four visible slots.
function schedule(flights: Flight[], now: number) {
	const slots = new Map<string, number>();
	let next = now;
	return flights.map((f) => {
		const start = slots.get(f.id) ?? (f.start === now ? next : f.start);
		slots.set(f.id, start);
		next = Math.max(next, start + visitDuration);
		return { ...f, start };
	});
}

// Snapshot reconciliation, not a replay log. Keep each surviving task in its own angular slot.
export function reconcile(previous: Scene | undefined, sky: Sky, now: number): Scene {
	const slots = new Map(previous?.seats.map((s) => [s.id, s.slot]));
	const taken = new Set(sky.stars.map((s) => slots.get(s.id)));
	const seats = sky.stars
		.map((s) => {
			const slot = slots.get(s.id) ?? [0, 1, 2, 3].find((i) => !taken.has(i))!;
			taken.add(slot);
			return { ...s, slot };
		})
		.sort((a, b) => a.slot - b.slot);
	// Do not truncate a local steer when a poll lands during the flight.
	const flights: Flight[] =
		previous?.flights.filter((f) => now - f.start < visitDuration && seats.some((s) => s.id === f.id)) ?? [];
	if (previous && now - previous.at < 12000 && sky.cursor >= previous.sky.cursor) {
		for (const s of seats) {
			const old = previous.seats.find((x) => x.id === s.id);
			const fresh = s.serial > previous.sky.cursor;
			if (s.sent && (fresh || (old && !old.sent))) flights.push({ id: s.id, kind: "dispatch", start: now });
			if ((old || fresh) && s.report > (old?.report ?? 0)) flights.push({ id: s.id, kind: "report", start: now });
			if (s.sent && (old || fresh) && s.answeredAt > (old?.answeredAt ?? 0))
				flights.push({ id: s.id, kind: "reply", start: now });
		}
	}
	return { sky, seats, flights: schedule(flights, now), at: now };
}

export function steer(scene: Scene, id: string, start: number): Scene {
	return {
		...scene,
		flights: schedule(
			[...scene.flights.filter((f) => start - f.start < visitDuration), { id, kind: "steer", start }],
			start,
		),
	};
}
