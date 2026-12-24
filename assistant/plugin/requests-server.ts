import { randomUUID } from "node:crypto";
import {
	callerKeyOf,
	type Ctx,
	type FacetHost,
	forbidden,
	int,
	invalid,
	nul,
	obj,
	type PiRoamPrincipal,
	sessionOf,
	type Static,
	str,
	union,
} from "@earendil-works/pi-roam/v1";
import { OwnerAccess, ServerRuntime, thingServer, WorkspaceKindOf } from "@earendil-works/pi-roam/v1/server";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { assistant } from "./plugin.ts";
import { Card, Feedback, Response } from "./requests.ts";

const Schema = obj({
	owner: str(),
	session: str(),
	generation: int(),
	card: union([Card, nul()]),
	decision: Response,
});
const empty: Static<typeof Schema> = {
	owner: "",
	session: "",
	generation: 0,
	card: null,
	decision: { status: "pending", choice: "" },
};
const Inbox = assistant.thingValue(Feedback, "feedback-inbox", { version: 1, schema: Schema, empty });

function signedIn(ctx: Ctx<PiRoamPrincipal>, owner: string) {
	return ctx.principal?.kind === "person" && !!ctx.principal.signIn && ctx.principal.person === owner;
}

export function registerRequests(
	host: FacetHost<PiRoamPrincipal>,
	changed?: (event: { dataDir: string; owner: string; session: string; generation: number; pending: boolean }) => void,
) {
	thingServer(host, Feedback, {
		values: [Inbox],
		making: async ({ thing, workspace, by }, ctx) => {
			if (
				by.kind !== "person" ||
				!(await ctx.get(OwnerAccess, { callerKey: callerKeyOf(by) })).owner.value ||
				(await ctx.get(WorkspaceKindOf, { workspace })).kind.value !== SessionWorkspace.name
			)
				throw forbidden("Only an owner can add feedback in a session");
			await Inbox.start(thing, { ...empty, owner: by.person, session: sessionOf(workspace) }, ctx);
		},
		implement: ({ caller, workspace, thing, self }) => {
			const inbox = Inbox.at(self, thing);
			const runtime = self.registry(ServerRuntime);
			function mirror() {
				if (typeof changed !== "function") return;
				const box = inbox.value.value;
				if (!box.generation) return;
				// The native inbox is authoritative; never retry a committed answer if its projection is unavailable.
				try {
					changed({
						dataDir: runtime.value.dataDir,
						owner: box.owner,
						session: box.session,
						generation: box.generation,
						pending: !!box.card && box.decision.status === "pending",
					});
				} catch {
					/* Resync when the owner next opens the inbox. */
				}
			}
			const owner = self.get(OwnerAccess, { callerKey: callerKeyOf(caller) }).owner;
			const local = (box: typeof empty) => box.session === sessionOf(workspace);
			const mine = (box: typeof empty) => local(box) && caller.kind === "person" && box.owner === caller.person;
			function checkOwner(box: typeof empty, ctx: Ctx<PiRoamPrincipal>) {
				if (!mine(box) || !signedIn(ctx, box.owner) || !owner.value)
					throw forbidden("Feedback requires the original owner");
			}
			function checkAgent(box: typeof empty) {
				if (!local(box) || caller.kind !== "agent" || box.session !== caller.session) throw forbidden("Wrong session");
			}
			return {
				generation: () => self.derive([inbox.value, owner], ([box, ok]) => (ok && mine(box) ? box.generation : 0)),
				ask: async ({ question, choices }, ctx) => {
					const clean = (s: string) => !!s.trim() && s.trim() === s && !/[\p{Cc}\p{Bidi_Control}]/u.test(s);
					if (
						![question, ...choices].every(clean) ||
						new Set(choices.map((c) => c.normalize().toLowerCase())).size !== choices.length
					)
						throw invalid("args", "Use one-line text and distinct choices");
					const id = randomUUID();
					await inbox.update((box) => {
						checkAgent(box);
						if (box.card && box.decision.status === "pending") throw forbidden("Feedback already pending");
						box.card = { id, question, choices };
						box.decision = { status: "pending", choice: "" };
						box.generation = Math.max(box.generation + 1, Date.now());
						return box;
					}, ctx);
					mirror();
					return { id };
				},
				readDecision: async ({ id }) => {
					const box = inbox.value.value;
					checkAgent(box);
					if (box.card?.id !== id) throw forbidden("Unknown feedback request");
					return box.decision;
				},
				receipt: async (ctx) => {
					const box = inbox.value.value;
					checkOwner(box, ctx);
					return box.card && box.decision.status === "answered"
						? { question: box.card.question, choice: box.decision.choice }
						: null;
				},
				pending: async (ctx) => {
					const box = inbox.value.value;
					checkOwner(box, ctx);
					mirror();
					return box.decision.status === "pending" ? box.card : null;
				},
				respond: async ({ id, index }, ctx) => {
					await inbox.update((box) => {
						checkOwner(box, ctx);
						if (box.card?.id !== id || box.decision.status !== "pending" || index >= box.card.choices.length)
							throw forbidden("Invalid or outdated response");
						box.decision =
							index === -1
								? { status: "dismissed", choice: "" }
								: { status: "answered", choice: box.card.choices[index]! };
						box.generation = Math.max(box.generation + 1, Date.now());
						return box;
					}, ctx);
					mirror();
					return null;
				},
			};
		},
	});
}
