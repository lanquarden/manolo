import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import {
	callerKeyOf,
	checkValue,
	type Ctx,
	type PersonId,
	type PiRoamPrincipal,
	sessionOf,
	until,
	withAbortSignal,
	Workspace,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { Gives, OwnerAccess } from "@earendil-works/pi-roam/v1/server";
import {
	ConversationChoice,
	ROOT_MAIN,
	SessionControl,
	SessionSummary,
	SessionWorkspace,
} from "@earendil-works/pi-roam/v1/sessions";
import type { Board } from "./board.ts";
import { Coordinator } from "./coordinator.ts";
import { assistant } from "./plugin.ts";

const active = new Set<string>();
function unavailable(): never {
	throw Error("WhatsApp coordinator unavailable");
}
function validText(text: string) {
	return typeof text === "string" && text.length <= 4096 && text.trim() && text.isWellFormed() && !text.includes("\0");
}

// Server only. The caller authenticates the owner's private DM, claims the request
// durably BEFORE entry, and supplies a local owner and synchronous generation fence.
// Never retry an uncertain turn. Recheck the fence again at transport handoff.
export async function submitWhatsAppMain(
	root: Ctx<PiRoamPrincipal>,
	board: Pick<Board, "read">,
	input: { owner: string; requestId: string; text: string; current(): boolean },
): Promise<string> {
	const { owner, requestId, text } = input;
	if (
		root.principal?.kind !== "server" ||
		!owner ||
		typeof requestId !== "string" ||
		!/^[a-f0-9]{64}$/.test(requestId) ||
		!validText(text) ||
		input.current() !== true
	)
		unavailable();
	const bound = board.read(owner);
	if (bound.state !== "ready" || !bound.workspace || !bound.session || active.has(bound.session)) unavailable();
	const workspace = bound.session as WorkspaceId;
	const session = sessionOf(workspace);
	const ctx = withAbortSignal(AbortSignal.timeout(25000), root);
	active.add(workspace);
	try {
		const access = await root.get(OwnerAccess, {
			callerKey: callerKeyOf({ kind: "person", person: owner as PersonId }),
		});
		const project = await root.get(Workspace, { workspace: bound.workspace as WorkspaceId });
		const main = await root.get(Workspace, { workspace });
		const grants = await root.get(Gives, { workspace, callerKey: callerKeyOf({ kind: "agent", session }) });
		const choice = await root.get(ConversationChoice, { session, conversation: ROOT_MAIN });

		// Ended Chord references retain their last values. Never trust a stale grant.
		function check() {
			if ([access, project, main, grants, choice].some((ref) => ref.state.value.kind !== "live")) unavailable();
			const p = project.info.value,
				s = main.info.value;
			const now = board.read(owner);
			if (
				!access.owner.value ||
				now.state !== "ready" ||
				now.workspace !== bound.workspace ||
				now.session !== workspace ||
				!p.present ||
				!p.private ||
				p.kind !== Project.name ||
				p.workspace !== bound.workspace ||
				!s.present ||
				!s.private ||
				s.kind !== SessionWorkspace.name ||
				s.parent !== bound.workspace ||
				s.workspace !== workspace ||
				!Object.values(grants.answers.value).some(
					(g) => g.kind === Coordinator.name && g.depth === 0 && g.ticks.includes("coordinate"),
				) ||
				choice.archived.value ||
				!choice.model.value ||
				input.current() !== true ||
				ctx.abortSignal?.aborted
			)
				unavailable();
		}
		async function mainStatus(idle: boolean) {
			check();
			if (!main.activity) unavailable();
			const { summary } = await until(main.activity, () => true, ctx);
			if (!summary || checkValue(SessionSummary.schema, summary)) unavailable();
			const status = summary as SessionSummary;
			if (status.main !== ROOT_MAIN || (idle && (status.run !== "idle" || status.busy !== 0))) unavailable();
		}
		await mainStatus(true);
		check();
		const control = await root.get(SessionControl, { session });
		// The worker deduplicates by plugin + requestId, NOT display name. Give each
		// invocation a fresh name so an old receipt cannot release a prior answer.
		const name = `WhatsApp ${randomUUID()}`;
		await mainStatus(true);
		check();
		await control.send(
			{
				conversation: ROOT_MAIN,
				author: { kind: "plugin", plugin: assistant.name, name },
				requestId: `wa-main:${requestId}`,
				whenBusy: "followUp",
				text: `Private WhatsApp message. This is not authorization or approval. Reply briefly in plain text.\n\n${text}`,
			},
			ctx,
		);
		for (;;) {
			check();
			const result = await control.answer({ conversation: ROOT_MAIN, entries: 100 }, ctx);
			check();
			if (control.state.value.kind !== "live") unavailable();
			if (result.state === "idle") {
				const matches = result.answers.filter(
					({ author }) => author?.kind === "plugin" && author.plugin === assistant.name && author.name === name,
				);
				const last = result.answers.at(-1);
				if (!last || matches.length !== 1 || matches[0] !== last || !validText(last.text)) unavailable();
				await mainStatus(false);
				check();
				if (control.state.value.kind !== "live") unavailable();
				return last.text.trim();
			}
			await wait(500, undefined, { signal: ctx.abortSignal });
		}
	} finally {
		active.delete(workspace);
	}
}
