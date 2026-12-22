import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { appView, useAction, useHeld } from "@earendil-works/pi-roam/v1/web";
import { useEffect, useEffectEvent, useState } from "react";
import {
	Scheduling,
	type SchedulingResult,
	type SchedulingSnapshot,
	ShoppingApp,
	ShoppingList,
	type ShoppingMutation,
	type ShoppingResult,
	type ShoppingSnapshot,
} from "./contract.ts";
import { householdPlugin } from "./plugin.ts";

const messages = householdPlugin.messages({ en: { shopping: "Shopping list" } });
const NO_READ = [] as const;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

export default defineFacet((_host, self) => {
	self.contribute(Translations, messages.translations);
	appView(self, { id: ShoppingApp, title: messages.message("shopping"), component: ShoppingAppView, icon: ShoppingIcon });
});

function ShoppingIcon() {
	return (
		<svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
			<path d="M3 4h2l2.4 10.2a2 2 0 0 0 2 1.6h7.8a2 2 0 0 0 2-1.6L21 8H6" />
			<circle cx="10" cy="20" r="1" />
			<circle cx="18" cy="20" r="1" />
		</svg>
	);
}

function isValidDate(value: string) {
	const match = DATE.exec(value);
	if (!match) return false;
	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = Number(match[3]);
	const time = Date.UTC(year, month - 1, day);
	const check = new Date(time);
	return check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === day;
}

function parseWeekendDates(text: string) {
	const parts = text
		.split(",")
		.map((part) => part.trim())
		.filter((part) => part.length > 0);
	if (parts.length === 0 || parts.length > 8) return null;
	if (new Set(parts).size !== parts.length) return null;
	if (!parts.every(isValidDate)) return null;
	return parts;
}

function ShoppingAppView() {
	const hold = useHeld(ShoppingList, {}, NO_READ);
	const held = hold.kind === "ready" ? hold.held : undefined;
	const read = useAction(held);
	const write = useAction(held);

	const schedHold = useHeld(Scheduling, {}, NO_READ);
	const schedHeld = schedHold.kind === "ready" ? schedHold.held : undefined;
	const schedRead = useAction(schedHeld);
	const schedWrite = useAction(schedHeld);

	const [snapshot, setSnapshot] = useState<ShoppingSnapshot>();
	const [removed, setRemoved] = useState(false);
	const [offline, setOffline] = useState(false);
	const [notice, setNotice] = useState("");
	const [draft, setDraft] = useState("");

	const [schedule, setSchedule] = useState<SchedulingSnapshot>();
	const [schedRemoved, setSchedRemoved] = useState(false);
	const [schedOffline, setSchedOffline] = useState(false);
	const [schedNotice, setSchedNotice] = useState("");
	const [weekendDates, setWeekendDates] = useState("");

	function apply(result: ShoppingResult) {
		if (result.kind === "removed") {
			// Terminal in this pilot. An older response cannot re-open a revoked view.
			setRemoved(true);
			setSnapshot(undefined);
		} else if (result.kind === "ok") {
			const next = result.snapshot;
			setSnapshot((last) => (last && last.revision >= next.revision ? last : next));
		}
		setOffline(result.kind === "unavailable");
	}

	function applySchedule(result: SchedulingResult) {
		if (result.kind === "removed") {
			setSchedRemoved(true);
			setSchedule(undefined);
		} else if (result.kind === "ok") {
			setSchedule(result.snapshot);
		}
		setSchedOffline(result.kind === "unavailable");
	}

	function handleSchedAnswer(answer: { kind: string; value?: SchedulingResult }, onOk?: () => void) {
		if (answer.kind === "busy") return;
		const result = answer.kind === "done" && answer.value ? answer.value : ({ kind: "unavailable" } as const);
		applySchedule(result);
		if (result.kind === "ok") {
			setSchedNotice("");
			onOk?.();
		} else if (result.kind === "conflict") {
			setSchedNotice("That change conflicted. Check the latest request and try again.");
		} else if (result.kind !== "removed") {
			setSchedNotice("Update not confirmed. Check the request before trying again.");
		}
	}

	// Both views deliberately poll current state; no local replay of edits.
	const poll = useEffectEvent(async () => {
		if (held) {
			const answer = await read.overlap((ctx) => held.plain.read(ctx));
			apply(answer.kind === "done" ? answer.value : { kind: "unavailable" });
		}
		if (schedHeld) {
			const answer = await schedRead.overlap((ctx) => schedHeld.plain.read(ctx));
			applySchedule(answer.kind === "done" ? answer.value : { kind: "unavailable" });
		}
	});
	useEffect(() => {
		if ((!held && hold.kind !== "ready") || removed || schedRemoved) return;
		let closed = false;
		let timer: ReturnType<typeof setTimeout>;
		async function tick() {
			await poll();
			if (!closed) timer = setTimeout(tick, 500);
		}
		void tick();
		return () => {
			closed = true;
			clearTimeout(timer);
		};
	}, [held, hold.kind, removed, schedRemoved, schedHeld]);

	async function mutate(body: ShoppingMutation) {
		if (!held || removed) return;
		const answer = await write.run((ctx) => held.plain.mutate(body, ctx));
		if (answer.kind === "busy") return;
		const result = answer.kind === "done" ? answer.value : ({ kind: "unavailable" } as const);
		apply(result);
		if (result.kind === "ok") {
			setNotice("");
			if (body.op === "add") setDraft("");
		} else if (result.kind === "conflict") {
			setNotice("The list changed. Check the latest items and try again.");
		} else {
			setNotice("Update not confirmed. Check the list before trying again.");
		}
	}

	async function createRequest() {
		if (!schedHeld || schedRemoved) return;
		const candidates = parseWeekendDates(weekendDates);
		if (!candidates) {
			setSchedNotice("Enter 1 to 8 comma-separated dates as YYYY-MM-DD.");
			return;
		}
		const expiry = Date.now() + 10 * 60 * 1000;
		const answer = await schedWrite.run((ctx) =>
			schedHeld.plain.create(
				{
					op: "create",
					id: crypto.randomUUID(),
					type: "common-weekends",
					candidates,
					expiresAt: expiry,
					contributionExpiresAt: expiry,
				},
				ctx,
			),
		);
		handleSchedAnswer(answer, () => setWeekendDates(""));
	}

	async function respond(kind: "share" | "decline", requestId: string) {
		if (!schedHeld || schedRemoved) return;
		const args = { id: crypto.randomUUID(), request: requestId };
		const answer = await schedWrite.run((ctx) =>
			kind === "share" ? schedHeld.plain.share(args, ctx) : schedHeld.plain.decline(args, ctx),
		);
		handleSchedAnswer(answer);
	}

	async function prefer(requestId: string, date: string) {
		if (!schedHeld || schedRemoved) return;
		const answer = await schedWrite.run((ctx) =>
			schedHeld.plain.prefer({ id: crypto.randomUUID(), request: requestId, date }, ctx),
		);
		handleSchedAnswer(answer);
	}

	async function book(requestId: string, date: string) {
		if (!schedHeld || schedRemoved) return;
		const answer = await schedWrite.run((ctx) =>
			schedHeld.plain.book({ id: crypto.randomUUID(), request: requestId, date }, ctx),
		);
		handleSchedAnswer(answer);
	}

	async function reconcile(bookingId: string) {
		if (!schedHeld || schedRemoved) return;
		const answer = await schedWrite.run((ctx) =>
			schedHeld.plain.reconcile({ id: crypto.randomUUID(), booking: bookingId }, ctx),
		);
		handleSchedAnswer(answer);
	}

	if (removed || schedRemoved || hold.kind === "unavailable" || schedHold.kind === "unavailable") {
		return <p role="status">Access removed</p>;
	}
	if (!held || !schedHeld) {
		return (
			<p role="status">
				{hold.kind === "failed" || schedHold.kind === "failed" ? "Household unavailable" : "Connecting…"}
			</p>
		);
	}
	const offlineNow = offline || schedOffline;
	const busy = offline || write.pending || !snapshot;
	const schedBusy = schedOffline || schedWrite.pending || !schedule;
	const shownNotice = notice || schedNotice;
	return (
		<main style={{ width: "100%", maxWidth: 560, margin: "0 auto", padding: 24, overflow: "auto", boxSizing: "border-box" }}>
			<h1 style={{ fontSize: 22, fontWeight: 600, margin: "0 0 16px" }}>Shopping list</h1>
			<form
				style={{ display: "flex", gap: 8, marginBottom: 16 }}
				onSubmit={(event) => {
					event.preventDefault();
					const text = draft.trim();
					if (!busy && text && snapshot) {
						void mutate({ op: "add", id: crypto.randomUUID(), revision: snapshot.revision, text });
					}
				}}
			>
				<input
					aria-label="Item"
					autoComplete="off"
					placeholder="Add an item"
					disabled={write.pending}
					style={{ flex: 1, minWidth: 0, padding: 10, fontSize: 16, border: "1px solid currentColor", borderRadius: 8 }}
					value={draft}
					maxLength={256}
					onChange={(event) => setDraft(event.target.value)}
				/>
				<button
					style={{ padding: "0 16px", borderRadius: 8, background: "#19644f", color: "white" }}
					disabled={busy || !draft.trim()}
					type="submit"
				>
					Add
				</button>
			</form>
			{offlineNow && <p role="status">Reconnecting…</p>}
			{shownNotice && <p role="alert">{shownNotice}</p>}
			{snapshot?.items.map((item) => (
				<label key={item.id} style={{ display: "flex", gap: 12, alignItems: "center", minHeight: 44 }}>
					<input
						aria-label={item.text}
						checked={item.done}
						disabled={busy || item.done}
						type="checkbox"
						onChange={() =>
							void mutate({ op: "check", id: crypto.randomUUID(), revision: snapshot.revision, item: item.id })
						}
					/>
					<span style={{ overflowWrap: "anywhere", textDecoration: item.done ? "line-through" : "none" }}>{item.text}</span>
				</label>
			))}

			<h2 style={{ fontSize: 20, fontWeight: 600, margin: "28px 0 12px" }}>Find common weekends</h2>
			<div style={{ display: "flex", gap: 8, marginBottom: 16 }}>
				<input
					aria-label="Weekend dates"
					autoComplete="off"
					placeholder="2030-01-05, 2030-01-12"
					disabled={schedWrite.pending}
					style={{ flex: 1, minWidth: 0, padding: 10, fontSize: 16, border: "1px solid currentColor", borderRadius: 8 }}
					value={weekendDates}
					onChange={(event) => setWeekendDates(event.target.value)}
				/>
				<button
					style={{ padding: "0 16px", borderRadius: 8, background: "#19644f", color: "white" }}
					disabled={schedBusy || !weekendDates.trim()}
					type="button"
					onClick={() => void createRequest()}
				>
					New weekend request
				</button>
			</div>
			{schedule?.requests.length === 0 && <p>No weekend requests yet.</p>}
			{schedule?.requests.map((request) => (
				<section
					key={request.id}
					aria-label={`Request ${request.id}`}
					data-request-id={request.id}
					data-status={request.status}
					style={{ border: "1px solid currentColor", borderRadius: 8, padding: 12, marginBottom: 12 }}
				>
					<p>Status: {request.status}</p>
					{request.pending.length > 0 && <p>Pending: {request.pending.join(", ")}</p>}
					{request.status === "declined" && <p>Declined: {request.declinedBy.join(", ")}</p>}
					{request.status === "invalidated" && <p>Membership changed. This request is closed.</p>}
					{request.status === "expired" && <p>This request expired.</p>}
					{request.youResponded && request.status === "pending" && (
						<p>Availability shared. Waiting for others.</p>
					)}
					{request.canRespond && (
						<div style={{ display: "flex", gap: 8, marginBottom: 8 }}>
							<button
								type="button"
								disabled={schedBusy}
								style={{ minHeight: 40 }}
								onClick={() => void respond("share", request.id)}
							>
								Share availability
							</button>
							<button
								type="button"
								disabled={schedBusy}
								style={{ minHeight: 40 }}
								onClick={() => void respond("decline", request.id)}
							>
								Decline
							</button>
						</div>
					)}
					{request.status === "shortlist" && (
						<div>
							<p>Common dates:</p>
							{request.shortlist.length === 0 ? (
								<p>No common dates.</p>
							) : (
								<ul style={{ listStyle: "none", padding: 0, margin: 0 }}>
									{request.shortlist.map((date) => (
										<li key={date} style={{ display: "flex", gap: 8, alignItems: "center", minHeight: 44 }}>
											<span>{date}</span>
											<button
												type="button"
												aria-label={`Choose ${date}`}
												disabled={schedBusy}
												style={{ minHeight: 36 }}
												onClick={() => void prefer(request.id, date)}
											>
												Choose
											</button>
											{request.canBook && (
												<button
													type="button"
													aria-label={`Approve booking ${date}`}
													disabled={schedBusy}
													style={{ minHeight: 36 }}
													onClick={() => void book(request.id, date)}
												>
													Approve booking
												</button>
											)}
										</li>
									))}
								</ul>
							)}
							{request.preference && <p>Your choice: {request.preference}</p>}
						</div>
					)}
					{request.bookingStatus !== "none" && (
						<div data-booking-id={request.bookingId}>
							<p data-booking-status={request.bookingStatus}>
								Booking: {request.bookingDate} ({request.bookingStatus})
								{request.bookingReceiptId ? ` · receipt ${request.bookingReceiptId}` : ""}
							</p>
							{request.bookingStatus === "pending" && request.isOwner && (
								<button
									type="button"
									disabled={schedBusy}
									style={{ minHeight: 40 }}
									onClick={() => void reconcile(request.bookingId)}
								>
									Reconcile booking
								</button>
							)}
						</div>
					)}
				</section>
			))}
		</main>
	);
}
