import { join } from "node:path";
import { Board } from "./board.ts";
import { Coordinator } from "./coordinator.ts";
import { privateMain } from "./orchestration-server.ts";
import { randomUUID } from "node:crypto";
import {
	callerKeyOf,
	checkValue,
	opt,
	ManagedThingsList,
	ThingsList,
	withTicks,
	idOf,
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
import { Things, OwnerAccess, ServerRuntime, thingServer, WorkspaceKindOf } from "@earendil-works/pi-roam/v1/server";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { assistant } from "./plugin.ts";
import { Card, Feedback, Response } from "./requests.ts";

const Schema = obj({
	owner: str(),
	session: str(),
	generation: int(),
	card: union([Card, nul()]),
	decision: Response,
	result: opt(str()),
});
const empty: Static<typeof Schema> = {
	owner: "",
	session: "",
	generation: 0,
	card: null,
	decision: { status: "pending", choice: "" },
};
const Inbox = assistant.thingValue(Feedback, "feedback-inbox", {
	version: 2,
	schema: Schema,
	empty,
	migrate(old, from) {
		// v2 adds optional fields only. Never infer a handoff for a legacy card.
		if (from !== 1 || checkValue(Schema, old)) throw Error("Unsupported feedback inbox");
		return old as Static<typeof Schema>;
	},
});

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
			const things = self.get(Things, {});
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
			async function coordinator(box: typeof empty, ctx: Ctx<PiRoamPrincipal>, asking: boolean) {
				const board = new Board(join(runtime.value.dataDir, "manolo-tasks.sqlite"));
				try {
					board.forAgent(box.owner, box.session);
					if (!asking && !(await privateMain(ctx, board.read(box.owner)))) throw forbidden("Keep Manolo private");
					const list = asking
						? await ctx.get(ThingsList, { workspace, kind: Coordinator.name, from: "here" })
						: await ctx.get(ManagedThingsList, { workspace, kind: Coordinator.name, from: "here" });
					const watch = await list.list.watch(ctx);
					const row = watch.value.rows.find((r) => !r.hidden);
					await watch.stop();
					const thing = row && idOf(Coordinator, row);
					if (!thing) throw forbidden("Coordinator required");
					if (asking) {
						if (ctx.principal?.kind !== "worker" || ctx.principal.session !== box.session) throw forbidden("Wrong worker");
						const ref = await ctx.get(Coordinator.contract, { workspace, thing });
						const grant = withTicks(ref, "coordinate");
						if (!grant) throw forbidden("Coordinator grant required");
						await grant.pulse(ctx); // Same identity, private session and parent checks as propose.
					} else {
						const grant = await things.answerOf({
							workspace, thing, callerKey: callerKeyOf({ kind: "agent", session: sessionOf(workspace) }),
						}, ctx);
						if (grant?.kind !== Coordinator.name || grant.depth !== 0 || !grant.ticks.includes("coordinate"))
							throw forbidden("Coordinator grant required");
					}
				} finally {
					board.close();
				}
			}
			// An answered linked card without a result is a durable outbox entry.
			// Either respond or the next authenticated receipt read can finish it.
			async function resume(box: typeof empty, ctx: Ctx<PiRoamPrincipal>) {
				const card = box.card;
				const link = card?.handoff;
				if (!card || !link || box.result || box.decision.status !== "answered") return box.result;
				const batch = link.batches[card.choices.indexOf(box.decision.choice)];
				let result = "Which listed option does this mean? Clarify the task and model with Manolo; no handoff prepared.";
				try {
					if (batch?.length) {
						await coordinator(box, ctx, false);
						checkOwner(inbox.value.value, ctx);
						const board = new Board(join(runtime.value.dataDir, "manolo-tasks.sqlite"));
						try {
							const ids = board.prepare(box.owner, box.session, link.requestId, card.id, batch);
							result = ids
								? `Prepared ${ids.length} for review on Today. Only Run now starts a task.`
								: "Request already resolved. Check existing handoffs or ask Manolo for a new request.";
						} finally {
							board.close();
						}
					}
					await inbox.update((current) => {
						checkOwner(current, ctx);
						if (current.card?.id === card.id && !current.result) {
							current.result = result;
							current.generation++;
						}
						return current;
					}, ctx);
					return result;
				} catch {
					return "Couldn’t confirm preparation. Check existing handoffs, privacy and board capacity, then reload to retry.";
				}
			}
			return {
				generation: () => self.derive([inbox.value, owner], ([box, ok]) => (ok && mine(box) ? box.generation : 0)),
				ask: async ({ question, choices, handoff }, ctx) => {
					if (handoff) {
						const box = inbox.value.value;
						checkAgent(box);
						if (!/^[a-zA-Z0-9._:-]+$/.test(handoff.requestId) || handoff.batches.length !== choices.length)
							throw invalid("args", "Provide a request key and one task batch per answer");
						for (const batch of handoff.batches) {
							const seen = new Set<string>();
							for (const draft of batch) {
								Board.validate(draft);
								const key = JSON.stringify(draft, Object.keys(draft).sort());
								if (seen.has(key) || !!draft.provider.trim() !== !!draft.model.trim())
									throw invalid("args", "Provide distinct tasks and complete provider/model pairs");
								seen.add(key);
							}
						}
						await coordinator(box, ctx, true);
					}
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
						if (box.card?.handoff && box.decision.status === "answered" && !box.result)
							throw forbidden("Handoff preparation pending");
						delete box.result;
						box.card = { id, question, choices, ...(handoff && { handoff }) };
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
					if (!box.card || box.decision.status !== "answered") return null;
					const result = await resume(box, ctx);
					return { question: box.card.question, choice: box.decision.choice, ...(result && { result }) };
				},
				pending: async (ctx) => {
					const box = inbox.value.value;
					checkOwner(box, ctx);
					mirror();
					return box.decision.status === "pending" ? box.card : null;
				},
				respond: async ({ id, index, custom }, ctx) => {
					if (custom !== undefined && (index !== -1 || !custom.trim() || !custom.isWellFormed() || /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u.test(custom)))
						throw invalid("args", "Use one line of plain text");
					await inbox.update((box) => {
						checkOwner(box, ctx);
						if (box.card?.id !== id || box.decision.status !== "pending" || index >= box.card.choices.length)
							throw forbidden("Invalid or outdated response");
						box.decision = custom !== undefined
							? { status: "answered", choice: custom.trim(), source: "owner-custom" }
							: index === -1
								? { status: "dismissed", choice: "" }
								: { status: "answered", choice: box.card.choices[index]! };
						box.generation = Math.max(box.generation + 1, Date.now());
						return box;
					}, ctx);
					mirror();
					const saved = inbox.value.value;
					if (saved.card?.id === id) await resume(saved, ctx);
					return null;
				},
			};
		},
	});
}
