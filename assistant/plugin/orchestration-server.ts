import { join } from "node:path";
import {
	checkValue,
	callerKeyOf,
	type Ctx,
	type FacetHost,
	forbidden,
	type PersonId,
	type PiRoamPrincipal,
	type SessionId,
	withAbortSignal,
	Workspace,
	type WorkspaceId,
	withTicks,
	obj,
	str,
} from "@earendil-works/pi-roam/v1";
import {
	admitOwner,
	OwnerAccess,
	ServerRuntime,
	thingAs,
	thingServer,
	WorkspaceKindOf,
} from "@earendil-works/pi-roam/v1/server";
import { ModelProvider, SessionModels } from "@earendil-works/pi-roam/v1/providers";
import { ConversationChoice, ROOT_MAIN, SessionSummary, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import type { ConversationKey, ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { assistant } from "./plugin.ts";
import { Coordinator } from "./coordinator.ts";
import { ClipboardChat, Orchestration, type BoardView, type Command } from "./contract.ts";
import { Board } from "./board.ts";
import { takesImages } from "./clipboard.ts";
import { Planner } from "./planner.ts";
import { Ledger } from "./ledger.ts";

import { Queue } from "./queue.ts";
import { createMain, createTask, models, submitTask } from "./dispatch.ts";

type Context = Ctx<PiRoamPrincipal>;
const Identity = assistant.thingValue(Coordinator, "binding", {
	version: 1,
	schema: obj({ owner: str(), session: str() }),
	empty: { owner: "", session: "" },
});
const taskInstructions = `Work on the owner's submitted brief only. Respect the project's rules and permissions. If a preference is needed, use manolo__assistant__feedback__ask for one clear question and distinct options. Wait for the owner's next message before continuing; use manolo__assistant__feedback__read then. Preferences do not grant permission. Summarize the result, evidence, and any unfinished steps in this session. Report material progress, blockers and the result via manolo__assistant__task_reports__report({requestId,kind,summary,detail}) with kind progress, blocked or completed. For related work include optional suggestion:{goal,rationale,project,relationship} using an exact private project name or ID and blocking or optional. Use a distinct short ASCII id per report and reuse it only for the same report. The owner sees your detail; your short summary also goes to the private Manolo coordinator. Omit secrets and third-party private information. Give the outcome in summary. Use Markdown in detail with **Evidence**, **Caveats**, **Artifacts** and **Next action** where relevant. Finish with the full user-facing answer in this turn. A completed report requests review, not closure or permission. Do not start further tasks or send messages elsewhere.`;

async function place(ctx: Context, id: string) {
	const ref = withTicks(await ctx.get(Workspace, { workspace: id as WorkspaceId }), "present");
	if (!ref?.info.value.present) throw forbidden("Workspace unavailable");
	return ref.info.value;
}
export async function privateMain(ctx: Context, main: Pick<BoardView["main"], "workspace" | "session">) {
	const p = await place(ctx, main.workspace),
		s = await place(ctx, main.session);
	return (
		p.private && s.private && p.kind === Project.name && s.kind === SessionWorkspace.name && s.parent === main.workspace
	);
}
function stores(dir: string) {
	const path = join(dir, "manolo-tasks.sqlite");
	const board = new Board(path);
	try {
		const queue = new Queue(path);
		let ledger: Ledger;
		try {
			ledger = new Ledger(path);
		} catch (error) {
			queue.close();
			throw error;
		}
		return {
			board,
			ledger,
			queue,
			close() {
				ledger.close();
				queue.close();
				board.close();
			},
		};
	} catch (error) {
		board.close();
		throw error;
	}
}
async function checkImages(
	runtime: ServerRuntime,
	{
		session,
		conversation,
		model,
		task,
	}: {
		session: string;
		conversation: ConversationKey;
		model: ModelChoice;
		task?: { id: string; revision: number };
	},
	ctx: Context,
): Promise<"changed" | "ready" | "textOnly" | "unavailable"> {
	const caller = ctx.principal;
	if (caller?.kind !== "person" || !caller.signIn) throw forbidden("Sign in to Manolo");
	try {
		const db = stores(runtime.dataDir);
		const allowed = async () => {
			if (task) {
				const row = db.ledger.detail(caller.person, task.id, { before: 0, limit: 1 }).task;
				return (
					conversation === ROOT_MAIN &&
					row.session === session &&
					row.revision === task.revision &&
					row.status === "sent" &&
					row.review === "open" &&
					(await privateMain(ctx, row))
				);
			}
			const main = db.board.read(caller.person);
			return main.state === "ready" && main.session === session && (await privateMain(ctx, main));
		};
		try {
			if (!(await allowed())) return "changed";
			const id = session as SessionId;
			const deadline = withAbortSignal(AbortSignal.timeout(8000), ctx);
			const workspace = withTicks(await ctx.get(Workspace, { workspace: id }), "present");
			if (!workspace) return "changed";
			const choice = await ctx.get(ConversationChoice, { session: id, conversation });
			const current = async () => {
				const watch = await workspace.activity.watch(deadline);
				const summary = watch.value.summary as SessionSummary | null;
				await watch.stop();
				const selected = choice.model.value;
				return (
					(summary?.main ?? ROOT_MAIN) === conversation &&
					!choice.archived.value &&
					selected?.provider === model.provider &&
					selected.model === model.model
				);
			};
			if (!(await current())) return "changed";
			// Picker rows omit input modalities. Return only the effective capability, not the definition.
			const vision = await runtime.host.root(async (root) => {
				const catalog = withTicks(await root.get(SessionModels, { workspace: id, agents: "own" }), "worker");
				if (!catalog) throw forbidden("Model definition unavailable");
				return takesImages(await catalog.definition({ provider: model.provider, model: model.model }, root));
			}, deadline);
			if (!(await current()) || !(await allowed())) return "changed";
			return vision ? "ready" : "textOnly";
		} finally {
			db.close();
		}
	} catch {
		return "unavailable";
	}
}
export function registerOrchestration(host: FacetHost<PiRoamPrincipal>) {
	host.serve(
		ClipboardChat,
		(_params, _principal, _admitted, self) => {
			const runtime = self.registry(ServerRuntime);
			return {
				check: (input, ctx) => checkImages(runtime.value, input, ctx),
			};
		},
		{ admit: admitOwner },
	);
	thingServer(host, Coordinator, {
		values: [Identity],
		making: async ({ thing, by, workspace }, ctx) => {
			if (
				by.kind !== "person" ||
				!(await ctx.get(OwnerAccess, { callerKey: callerKeyOf(by) })).owner.value ||
				(await ctx.get(WorkspaceKindOf, { workspace })).kind.value !== SessionWorkspace.name
			)
				throw forbidden("Only the owner can set up Manolo");
			await Identity.start(thing, { owner: by.person, session: workspace }, ctx);
		},
		implement: ({ self, caller, workspace, thing }) => {
			const identity = Identity.at(self, thing);
			const runtime = self.registry(ServerRuntime);
			async function access<T>(ctx: Context, fn: (owner: string, db: ReturnType<typeof stores>) => T) {
				const { owner, session } = identity.value.value;
				if (
					ctx.principal?.kind !== "worker" ||
					ctx.principal.session !== session ||
					caller.kind !== "agent" ||
					caller.session !== session ||
					session !== workspace ||
					!(await ctx.get(OwnerAccess, { callerKey: callerKeyOf({ kind: "person", person: owner as PersonId }) })).owner
						.value
				)
					throw forbidden("Wrong session");
				const here = await place(ctx, session);
				if (!here.private) throw forbidden("Keep Manolo private");
				const db = stores(runtime.value.dataDir);
				try {
					db.board.forAgent(owner, session);
					if (
						here.parent !== db.board.read(owner).workspace ||
						!(await runtime.value.host.root((root) => privateMain(root, db.board.read(owner)), ctx))
					)
						throw forbidden("Manolo moved");
					return await fn(owner, db);
				} finally {
					db.close();
				}
			}
			return {
				remind: async (input, ctx) =>
					access(ctx, (owner) => {
						const planner = new Planner(join(runtime.value.dataDir, "manolo-planner.sqlite"));
						try {
							return planner.propose(owner, input);
						} finally {
							planner.close();
						}
					}),
				guide: async ({ run, text }, ctx) => access(ctx, (owner, { ledger }) => ledger.guide(owner, run, text)),
				pulse: async (ctx) =>
					access(ctx, (owner, { ledger }) => {
						const links = ledger.links(owner);
						return {
							...ledger.supervisor(owner).counts,
							dependencies: links.filter((l) => l.state !== "dismissed").length,
							ready: links.filter((l) => l.state === "ready").length,
						};
					}),
				propose: async (input, ctx) => access(ctx, (owner, { board }) => board.propose(owner, input)),
				status: async (ctx) =>
					access(ctx, async (owner, { board, queue, ledger }) => {
						const { items } = queue.read(owner);
						const { runs } = ledger.supervisor(owner);
						const pending = board.pending(owner).map(({ id, title }) => ({ id, title }));
						const recent = await Promise.all(
							runs.slice(0, 20).map(async ({ id, title, session, status, at, posture, reason, lastReport }) => {
								let activity = "unknown";
								if (session)
									try {
										const ref = withTicks(await ctx.get(Workspace, { workspace: session as WorkspaceId }), "present");
										const watch = await ref?.activity.watch(ctx);
										const summary = watch?.value.summary;
										await watch?.stop();
										if (summary && !checkValue(SessionSummary.schema, summary))
											activity = (summary as SessionSummary).run;
									} catch {
										/* Task privacy can exclude this agent; never elevate. */
									}
								return {
									id,
									title,
									session,
									status,
									at,
									activity,
									posture,
									reason,
									reportKind: lastReport?.kind ?? "",
									reportSummary: lastReport?.summary ?? "",
								};
							}),
						);
						return {
							now: Date.now(),
							links: ledger.links(owner).filter((l) => l.state !== "dismissed"),
							pending,
							scheduled: items.map(({ title, due, repeat }) => ({ title, due, repeat })),
							runs: recent,
						};
					}),
			};
		},
	});
	host.serve(
		Orchestration,
		(_params, _principal, _admitted, self) => {
			const runtime = self.registry(ServerRuntime);
			const asProvider = thingAs(self, ModelProvider);
			function owner(ctx: Context) {
				if (ctx.principal?.kind !== "person" || !ctx.principal.signIn) throw forbidden("Sign in to Manolo");
				return ctx.principal.person;
			}
			async function request(ctx: Context, command?: Command): Promise<BoardView> {
				const person = owner(ctx);
				const db = stores(runtime.value.dataDir);
				const { board, queue, ledger } = db;
				try {
					if (command?.op === "setup" && board.reserve(person))
						board.finish(person, await createMain(ctx, runtime.value.home));
					const main = board.read(person);
					if (main.state === "ready" && !(await privateMain(ctx, main).catch(() => false))) main.state = "incomplete";
					const view = () => ({
						main,
						links: ledger.links(person),
						guidance: ledger.guidance(person),
						proposals: board.pending(person),
						...queue.read(person),
					});
					if (!command || command.op === "setup") return view();
					if (command.op === "steerImages") {
						const { session, model, files } = command.images;
						for (const file of files) {
							const path = (file.subject as { path?: unknown } | null)?.path;
							// Native pi.files places each attachment in the workspace folder with an 8-hex prefix.
							const segments = typeof path === "string" ? path.split(/[\\/]/) : [];
							const name = segments.at(-1) ?? "";
							if (
								file.type !== "pi.files.file" ||
								!/^pasted-[a-f0-9-]{36}\.(png|jpg|webp)$/.test(file.label) ||
								segments.at(-2) !== session ||
								!/^[a-f0-9]{8}-/.test(name) ||
								name.slice(9) !== file.label
							)
								throw forbidden("Expected a task image");
						}
						if (
							(await checkImages(runtime.value, { session, model, conversation: ROOT_MAIN, task: command }, ctx)) !==
							"ready"
						)
							throw forbidden("Task or model changed");
						await submitTask(ctx, session, command.text, `steer:${command.requestId}`, "steer", files);
						return view();
					}
					if (command.op === "discardGuidance") {
						ledger.discard(person, command.id);
						return view();
					}
					if (command.op === "steer") {
						const task = ledger.detail(person, command.id, { before: 0, limit: 1 }).task;
						if (!task.session || task.status !== "sent" || task.review !== "open" || task.revision !== command.revision)
							throw forbidden("Task changed");
						if ((await place(ctx, task.session)).parent !== task.workspace) throw forbidden("Task moved");
						if (command.draft) {
							if (main.state !== "ready") throw forbidden("Private coordinator required");
							ledger.claimGuidance(person, command.draft, task.id, command.revision, command.text);
						}
						await submitTask(
							ctx,
							task.session,
							command.text,
							command.draft ? `guidance:${command.draft}` : `steer:${command.requestId}`,
							"steer",
						);
						return view();
					}
					if (command.op === "decline") {
						board.consume(person, command.id);
						return view();
					}
					if (command.op === "skip" || command.op === "postpone" || command.op === "cancel") {
						queue.mutate(person, command);
						return view();
					}
					const workspace =
						command.op === "run"
							? queue.read(person).items.find((row) => row.id === command.id && row.revision === command.revision)
									?.workspace
							: command.workspace;
					if (!workspace || (await place(ctx, workspace)).kind !== Project.name)
						throw forbidden("Choose an accessible Coding project");
					const linked = ledger
						.links(person)
						.some((l) =>
							command.op === "run"
								? l.state === "scheduled" && l.item === command.id
								: !!command.proposal && l.proposal === command.proposal,
						);
					if (linked && !(await place(ctx, workspace)).private)
						throw forbidden("Choose a private project for follow-up work");
					if (command.op === "schedule") {
						queue.mutate(person, command, command.proposal);
						return view();
					}
					const { model, provider } = command;
					const selected =
						provider || model
							? (await models(ctx, workspace, asProvider)).find((m) => m.model === model && m.provider === provider)
							: undefined;
					if ((model || provider) && !selected) throw forbidden("Model unavailable in this project");
					const claim = queue.claim(person, command, command.op === "now" ? command.proposal : "");
					if (!claim.fresh) return view();
					const { run, brief } = claim;
					try {
						ledger.init(person, run.id, {
							brief,
							provider,
							model,
							thinking: selected?.reasoning ? "medium" : model ? "off" : "",
						});
						ledger.recordDispatch(person, run.id);
						const created = await createTask(ctx, {
							workspace,
							title: run.title,
							instructions: taskInstructions,
							requirePrivate: linked,
							provider,
							model,
							thinking: selected?.reasoning ? "medium" : "off",
						});
						queue.bind(person, run.id, created.session);
						ledger.recordDispatch(person, run.id);
						if (!created.configured) throw Error("Incomplete task setup");
						await submitTask(ctx, created.session, brief, run.id);
						queue.mark(person, run.id, "sent");
					} catch {
						queue.mark(person, run.id, "failed");
					}
					ledger.recordDispatch(person, run.id);
					return view();
				} finally {
					db.close();
				}
			}
			return {
				read: (ctx) => request(ctx),
				act: (command, ctx) => request(ctx, command),
				models: ({ workspace }, ctx) => {
					owner(ctx);
					return models(ctx, workspace, asProvider);
				},
			};
		},
		{ admit: admitOwner },
	);
}
