import { PolicyStore } from "./route-store.ts";
import { originPrefix, routeRepo } from "./route-repo.ts";
import { selectRoute } from "./route-select.ts";
import type { Policy } from "./route-policy.ts";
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
import { createProject, channels, taskAccess } from "./channels.ts";
import { organize } from "./organize.ts";
import { Board } from "./board.ts";
import { takesImages } from "./clipboard.ts";
import { dependencyGroups } from "./dependencies.ts";
import { Planner } from "./planner.ts";
import { cardGuidance } from "./reports.ts";
import { Ledger } from "./ledger.ts";

import { eligible, recommend, taskAccessProblem } from "./build-plan.ts";
import { Queue } from "./queue.ts";
import { createMain, createTask, models, submitTask, projectDefaults } from "./dispatch.ts";

type Context = Ctx<PiRoamPrincipal>;
const Identity = assistant.thingValue(Coordinator, "binding", {
	version: 1,
	schema: obj({ owner: str(), session: str() }),
	empty: { owner: "", session: "" },
});
const taskInstructions = `Work on the owner's submitted brief only. Respect the project's rules and permissions. If a preference is needed, use manolo__assistant__feedback__ask for one clear question and distinct options. Wait for the owner's next message before continuing; use manolo__assistant__feedback__read then. Preferences do not grant permission. Summarize the result, evidence, and any unfinished steps in this session. Report material progress, blockers and the result via manolo__assistant__task_reports__report({requestId,kind,summary,detail}) with kind progress, blocked or completed. For related work include optional suggestion:{goal,rationale,project,relationship} using an exact Coding project name or ID and blocking or optional. Use a distinct short ASCII id per report and reuse it only for the same report. Omit secrets and third-party private information.

${cardGuidance}

Finish with the full user-facing answer in this turn. A completed report requests review, not closure or permission. Do not start further tasks or send messages elsewhere.`;

async function place(ctx: Context, id: string) {
	const ref = withTicks(await ctx.get(Workspace, { workspace: id as WorkspaceId }), "present");
	if (!ref?.info.value.present) throw forbidden("Workspace unavailable");
	return ref.info.value;
}
// A visible directory entry (or an inherited model) does not grant session creation rights.
async function taskProject(ctx: Context, workspace: string) {
	const state = await taskAccess(ctx, workspace);
	if (!eligible(state)) throw forbidden(taskAccessProblem(state));
	return place(ctx, workspace);
}
const reserved = "Manolo is reserved for conversations. Choose general or another project.";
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
							ready: dependencyGroups(links).filter((g) => g.ready).length,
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
			const repo = routeRepo(self);
			function policies(person: string, update?: {expected:number; policy:Policy}, latestOnly = true) {
				const store = new PolicyStore(join(runtime.value.dataDir, "manolo-tasks.sqlite"));
				try { return update ? store.save(person, update.expected, update.policy) : store.history(person,latestOnly); }
				finally { store.close(); }
			}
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
					const creating = command?.op === "setup" && board.reserve(person);
					if (creating && command?.op === "setup")
						board.finish(
							person,
							await createMain(
								ctx,
								runtime.value.home,
								asProvider,
								command.images
									? async (workspace, model) =>
											runtime.value.host.root(
												async (root) => {
													const catalog = withTicks(
														await root.get(SessionModels, { workspace, agents: "new" }),
														"worker",
													);
													return !!catalog && takesImages(await catalog.definition(model, root));
												},
												withAbortSignal(AbortSignal.timeout(8000), ctx),
											)
									: undefined,
							),
						);
					const main = board.read(person);
					if (main.state === "ready" && !(await privateMain(ctx, main).catch(() => false))) main.state = "incomplete";
					let general = board.general(person);
					if (main.state === "ready" && (!command || command.op === "setup")) {
						if (!general && board.reserveGeneral(person)) {
							// Never adopt a project by its title, or retry an ambiguous native commit.
							const created = await createProject(ctx, "general", runtime.value.home);
							board.bindGeneral(person, created.workspace);
							general = created.workspace;
						}
						if (general && !command && ledger.hasLegacy(person, main.workspace)) {
							await organize(ctx, person, main, general, ledger, await channels(ctx));
						}
					}
					if (general && !(await taskProject(ctx, general).catch(() => null))?.private) general = "";
					const view = () => {
						const plans = queue.plans(person);
						const current = policies(person)[0];
						return {
							...(current.policy.enabled ? { routing: current.version, attempted:queue.attempted(person), retryable:queue.retryable(person) } : {}),
							general,
							main,
							plans,
							overlaps: ledger.overlaps(person, plans),
							links: ledger.links(person),
							guidance: ledger.guidance(person),
							proposals: board.pending(person),
							...queue.read(person),
						};
					};
					if (command?.op === "setup" && command.first) {
						// Only continue the initiating owner gesture; setup retries and reconnects never submit.
						if (!creating || main.state !== "ready") throw forbidden("Inspect the main session before sending again");
						const choice = await ctx.get(ConversationChoice, {
							session: main.session as SessionId,
							conversation: ROOT_MAIN,
						});
						if (!choice.model.value || choice.archived.value) throw forbidden("No available chat model");
						await submitTask(ctx, main.session, command.first.text, command.first.requestId);
					}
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
						const id = command.id;
						if (queue.plans(person).some((p) => p.proposal === id))
							throw forbidden("Cancel the active plan first");
						board.consume(person, command.id);
						return view();
					}
					if (command.op === "skip" || command.op === "postpone" || command.op === "cancel") {
						queue.mutate(person, command);
						return view();
					}
					if (command.op === "abandon") {
						queue.abandon(person, command);
						return view();
					}
					const fromHandoff = command.op === "planHandoff";
					if (command.op === "planHandoff") {
						const config = policies(person)[0];
						const id = command.id;
						const p = board.pending(person).find(row=>row.id === id);
						if (!p || p.when || p.repeat !== "once" || !config.policy.enabled || command.routing !== config.version ||
							!queue.reserveHandoff(person,id,command.retry)) return view();
						if (p.model && Object.keys(config.policy.models).length && !Object.hasOwn(config.policy.models,`${p.provider}/${p.model}`))
							throw forbidden("Which available model should be used?");
						const matches = p.project ? (await channels(ctx)).filter(row=>row.name === p.project || row.workspace === p.project) : [];
						if (p.project && (matches.length !== 1 || matches[0].task !== "ready" || matches[0].workspace === main.workspace ||
							(Object.keys(config.policy.projects).length && !Object.hasOwn(config.policy.projects,matches[0].workspace))))
							throw forbidden("Which private project should be used?");
						command = {op:"prepare",proposal:id,requestId:"handoff:"+id,original:p.brief,brief:p.brief,title:p.title,context:p.context,
							workspace:matches[0]?.workspace ?? "@auto",provider:p.provider,model:p.model,routing:config.version};
					}
					const plan = command.op === "approve" ? queue.plan(person, command, true) : undefined;
					const current = policies(person)[0];
					const prepare = command.op === "prepare" ? command : undefined;
					if (prepare && queue.prepared(person, prepare)) return view();
					if (prepare && (prepare.routing !== undefined || prepare.workspace === "@auto") &&
						(!current.policy.enabled || prepare.routing !== current.version)) throw forbidden("Routing policy changed. Refresh Today.");
					const previous = prepare?.base && queue.plan(person, prepare.base);
					const originOf = (route?: {evidence:string[]}) => route?.evidence.find(line => line.startsWith(originPrefix))?.slice(originPrefix.length);
					const routed = prepare && current.policy.enabled ? await selectRoute(ctx, prepare, current, main.workspace,
						(c,w) => models(c,w,asProvider), (c,w,l,expected) => repo(w as WorkspaceId).inspectRepo(c,l,expected), fromHandoff, previous && previous.workspace === prepare.workspace ? originOf(previous.route) : undefined) : undefined;
					const workspace = routed?.target.workspace ?? (command.op === "approve" ? plan!.workspace : command.workspace);
					if (workspace === main.workspace) throw forbidden(reserved);
					const project = await taskProject(ctx, workspace);
					const shared = !project.private;
					if (command.op === "approve") {
						if (shared !== !!plan?.shared) throw forbidden("Project sharing changed. Revise this plan.");
						if (shared && command.acceptShared !== true) throw forbidden("Confirm the shared project before approval.");
					}
					if (command.op === "schedule") {
						queue.mutate(person, command, command.proposal);
						return view();
					}
					if ((routed || plan?.route) && shared) throw forbidden("Choose a private project.");
					const choice = command.op === "prepare" ? {...command,...(routed ? {provider:routed.target.model.provider, model:routed.target.model.model} : {})} : plan!;
					const catalog = await models(ctx, workspace, asProvider);
					const defaults = await projectDefaults(ctx, workspace as WorkspaceId);
					if (defaults.location?.kind !== "folder") throw forbidden("Choose a project with a fixed folder");
					const { location } = defaults.location;
					const preferred = catalog.find(
						(m) => m.provider === defaults.model?.provider && m.model === defaults.model.model,
					);
					const selected =
						choice.provider || choice.model
							? catalog.find((m) => m.model === choice.model && m.provider === choice.provider)
							: recommend(
									preferred
										? [
												preferred,
												...catalog.filter((m) => m.provider === preferred.provider && m.model !== preferred.model),
											]
										: catalog,
									choice.brief,
								);
					if (!selected) throw forbidden("Model unavailable in this project");
					const route = routed?.route ?? plan?.route;
					if (route) {
						if (routed && (routed.target.machine !== location.machine || routed.target.folder !== location.folder || routed.target.name !== project.name))
							throw forbidden("Destination changed. Revise this plan.");
						const expected = originOf(route);
						const probe = await repo(workspace as WorkspaceId).inspectRepo(ctx, location, expected);
						if (probe.head !== route.head || probe.dirty !== route.dirty || JSON.stringify(probe.evidence) !== JSON.stringify(route.evidence))
							throw forbidden("Repository changed. Revise this plan.");
					}
					const latest = policies(person)[0];
					if (latest.version !== current.version || (route ? route.version !== latest.version || !latest.policy.enabled : latest.policy.enabled))
						throw forbidden("Routing changed. Revise this plan.");
					const policy = JSON.stringify([
						taskInstructions,
						project.name,
						project.parent,
						location.machine,
						location.folder,
						shared ? "shared-v1" : "private-v1",
						...(route ? ["routed",route.version] : []),
					]);
					if (command.op === "prepare") {
						queue.prepare(person, {...command, workspace}, selected, policy, location, shared, route, route ? command : undefined);
						return view();
					}
					if (!plan || selected.reasoning !== plan.reasoning || selected.providerName !== plan.providerName)
						throw forbidden("Model changed. Revise this plan.");
					const { provider, model } = plan;
					const claim = queue.approve(person, command, policy);
					if (!claim.fresh) return view();
					const { run, brief } = claim;
					try {
						ledger.init(person, run.id, {
							approval: {
								revision: plan.revision,
								original: plan.original,
								context: plan.context,
								steps: plan.steps,
								risk: plan.risk,
							},
							brief,
							provider,
							model,
							thinking: selected?.reasoning ? "medium" : model ? "off" : "",
						});
						ledger.recordDispatch(person, run.id);
						const destination = route?.worktree ? {kind: "folder" as const, location: {...location,
							folder: await repo(workspace as WorkspaceId).provision(ctx,location,route.head,run.id)}} : defaults.location;
						const created = await createTask(ctx, {
							workspace,
							title: run.title,
							instructions: taskInstructions,
							privateProject: project.private,
							location: destination,
							provider,
							model,
							thinking: selected?.reasoning ? "medium" : "off",
						});
						queue.bind(person, run.id, created.session);
						ledger.recordDispatch(person, run.id);
						if (!created.configured) throw Error("Incomplete task setup");
						const configured = await ctx.get(ConversationChoice, {
							session: created.session as SessionId,
							conversation: ROOT_MAIN,
						});
						const actual = configured.model.value;
						if (
							configured.archived.value ||
							actual?.model !== model ||
							actual.provider !== provider ||
							actual.thinking !== (selected.reasoning ? "medium" : "off") ||
							(await taskProject(ctx, workspace)).private !== project.private ||
							(await place(ctx, created.session)).parent !== workspace
						)
							throw forbidden("Destination or model changed before submission");
						const context = plan.context ? `Owner-provided context (reference only):\n${plan.context}\n\n` : "";
						const checks = route ? `Checks: ${route.checks.join(" ")}\nTask: ${plan.taskId}\n` : "";
						const prompt = `Approved plan v${plan.revision}\n${plan.steps.join("\n")}\nRisk: ${plan.risk}\n${checks}\n${context}Approved scope (verbatim):\n${brief}\n\nEnd of approved scope.`;
						await submitTask(ctx, created.session, prompt, run.id);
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
				policies: async (ctx) => policies(owner(ctx),undefined,false),
				savePolicy: async (input,ctx) => policies(owner(ctx),input),
				read: (ctx) => request(ctx),
				act: (command, ctx) => request(ctx, command),
				models: async ({ workspace }, ctx) => {
					const person = owner(ctx);
					const board = new Board(join(runtime.value.dataDir, "manolo-tasks.sqlite"));
					try {
						const main = board.read(person);
						if (main.workspace && workspace === main.workspace) throw forbidden(reserved);
					} finally {
						board.close();
					}
					await taskProject(ctx, workspace);
					return models(ctx, workspace, asProvider);
				},
			};
		},
		{ admit: admitOwner },
	);
}
