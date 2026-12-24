import {
	type Ctx,
	type PiRoamPrincipal,
	Workspace,
	type WorkspaceId,
	sessionOf,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { INPUT_ENTRY, inputAuthor } from "@earendil-works/pi-roam/v1/harness";
import { AgentConversation, ROOT_MAIN, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import type { EntryRecord } from "@earendil-works/pi-roam/v1/web";
import type { Turn } from "./reports.ts";

// A contiguous window starting at the authenticated person's input. Never skip
// a boundary, failed step, or earlier answer in search of a better match.
export function responseText(entries: readonly EntryRecord[], turn: Turn, owner: string) {
	const first = entries[0];
	if (first?.id !== turn.input || first.kind !== INPUT_ENTRY) return null;
	const author = inputAuthor(first);
	if (author?.kind !== "person" || author.person !== owner) return null;
	let called = false;
	for (const entry of entries.slice(1)) {
		if (entry.kind === "pi.tool-result" || entry.kind === "pi.system") continue;
		if (entry.kind !== "pi.assistant") return null;
		const message = entry.model?.[0];
		if (message?.role !== "assistant") return null;
		if (message.stopReason === "toolUse") {
			if (entry.id === turn.call && message.content.some((p) => p.type === "toolCall")) called = true;
			continue;
		}
		if (!called || message.stopReason !== "stop" || message.content.some((p) => p.type === "toolCall")) return null;
		const text = message.content.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("");
		return text.trim() && text.length <= 100000 && text.isWellFormed()
			? text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\p{Bidi_Control}]/gu, "�")
			: null;
	}
	return null;
}

export async function readResponse(
	ctx: Ctx<PiRoamPrincipal>,
	bound: { owner: string; project: string; session: string; turn: Turn },
) {
	const workspace = bound.session as WorkspaceId;
	const place = await ctx.get(Workspace, { workspace });
	function permitted() {
		const info = withTicks(place, "present")?.info.value;
		return info?.present && info.private && info.kind === SessionWorkspace.name && info.parent === bound.project;
	}
	if (!permitted()) return null;
	const ref = await ctx.get(AgentConversation, { session: sessionOf(workspace), conversation: ROOT_MAIN });
	const feed = withTicks(ref, "read");
	if (!feed) return null;
	const page = await feed.entries(
		{ minEntry: bound.turn.input as EntryRecord["id"], order: "ascending", limit: 100 },
		ctx,
	);
	return permitted() && withTicks(ref, "read")
		? responseText(page.items as EntryRecord[], bound.turn, bound.owner)
		: null;
}
