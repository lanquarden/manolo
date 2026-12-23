import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { appView, useAction, useHeld } from "@earendil-works/pi-roam/v1/web";
import { useEffect, useEffectEvent, useState } from "react";
import { ShoppingApp, ShoppingList, type ShoppingMutation, type ShoppingResult, type ShoppingSnapshot } from "./contract.ts";
import { householdPlugin } from "./plugin.ts";
import { PLUGIN_VERSION } from "./version.ts";

const messages = householdPlugin.messages({ en: { shopping: "Shopping list" } });
const NO_READ = [] as const;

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

function ShoppingAppView() {
	const hold = useHeld(ShoppingList, {}, NO_READ);
	const held = hold.kind === "ready" ? hold.held : undefined;
	const read = useAction(held);
	const write = useAction(held);
	const [snapshot, setSnapshot] = useState<ShoppingSnapshot>();
	const [removed, setRemoved] = useState(false);
	const [offline, setOffline] = useState(false);
	const [notice, setNotice] = useState("");
	const [draft, setDraft] = useState("");

	function apply(result: ShoppingResult) {
		if (result.kind === "removed") {
			// Terminal in this pilot. An older response cannot re-open a revoked view.
			setRemoved(true);
			setSnapshot(undefined);
		} else if (result.kind === "ok") {
			const next = result.snapshot;
			setSnapshot(last => last && last.revision >= next.revision ? last : next);
		}
		setOffline(result.kind === "unavailable");
	}

	// The list is deliberately small. Read the current snapshot, not a local replay of edits.
	const poll = useEffectEvent(async () => {
		if (!held) return;
		const answer = await read.overlap(ctx => held.plain.read(ctx));
		apply(answer.kind === "done" ? answer.value : { kind: "unavailable" });
	});
	useEffect(() => {
		if (!held || removed) return;
		let closed = false;
		let timer: ReturnType<typeof setTimeout>;
		async function tick() {
			await poll();
			if (!closed) timer = setTimeout(tick, 500);
		}
		void tick();
		return () => { closed = true; clearTimeout(timer); };
	}, [held, removed]);

	async function mutate(body: ShoppingMutation) {
		if (!held || removed) return;
		const answer = await write.run(ctx => held.plain.mutate(body, ctx));
		if (answer.kind === "busy") return;
		const result = answer.kind === "done" ? answer.value : { kind: "unavailable" } as const;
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

	if (removed || hold.kind === "unavailable") return <p role="status">Access removed</p>;
	if (!held) return <p role="status">{hold.kind === "failed" ? "List unavailable" : "Connecting…"}</p>;
	const busy = offline || write.pending || !snapshot;
	return (
		<main data-plugin-version={PLUGIN_VERSION} style={{ width: "100%", maxWidth: 560, margin: "0 auto", padding: 24, overflow: "auto", boxSizing: "border-box" }}>
			<h1 style={{ fontSize: 22, fontWeight: 600, margin: "0 0 16px" }}>Shopping list {PLUGIN_VERSION}</h1>
			<form style={{ display: "flex", gap: 8, marginBottom: 16 }} onSubmit={event => {
				event.preventDefault();
				const text = draft.trim();
				if (!busy && text && snapshot) void mutate({ op: "add", id: crypto.randomUUID(), revision: snapshot.revision, text });
			}}>
				<input aria-label="Item" autoComplete="off" placeholder="Add an item" disabled={write.pending}
					style={{ flex: 1, minWidth: 0, padding: 10, fontSize: 16, border: "1px solid currentColor", borderRadius: 8 }}
					value={draft} maxLength={256} onChange={event => setDraft(event.target.value)} />
				<button style={{ padding: "0 16px", borderRadius: 8, background: "#19644f", color: "white" }}
					disabled={busy || !draft.trim()} type="submit">Add</button>
			</form>
			{offline && <p role="status">Reconnecting…</p>}
			{notice && <p role="alert">{notice}</p>}
			{snapshot?.items.map(item => (
				<label key={item.id} style={{ display: "flex", gap: 12, alignItems: "center", minHeight: 44 }}>
					<input aria-label={item.text} checked={item.done} disabled={busy || item.done} type="checkbox"
						onChange={() => void mutate({ op: "check", id: crypto.randomUUID(), revision: snapshot.revision, item: item.id })} />
					<span style={{ overflowWrap: "anywhere", textDecoration: item.done ? "line-through" : "none" }}>{item.text}</span>
				</label>
			))}
		</main>
	);
}
