import { join } from "node:path";
import {
	ManagedThingsList,
	ThingsList,
	idOf,
	type Ctx,
	type FacetHost,
	forbidden,
	type PiRoamPrincipal,
	Workspace,
	withTicks,
	type WorkspaceId,
	checkValue,
} from "@earendil-works/pi-roam/v1";
import { admitOwner, ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { readResponse } from "./response.ts";
import { SessionSummary } from "@earendil-works/pi-roam/v1/sessions";
import { Coordinator } from "./coordinator.ts";
import { Feedback } from "./requests.ts";
import { Ledger } from "./ledger.ts";
import { Queue } from "./queue.ts";
import { Board } from "./board.ts";
import { privateMain } from "./orchestration-server.ts";
import { registerReports } from "./reports-server.ts";
import { Supervision, projectTask } from "./supervision.ts";

export function withLedger<T>(dataDir: string, fn: (ledger: Ledger) => T) {
	const file = join(dataDir, "manolo-tasks.sqlite");
	const queue = new Queue(file);
	queue.close();
	const ledger = new Ledger(file);
	try {
		return fn(ledger);
	} finally {
		ledger.close();
	}
}

export function registerSupervision(host: FacetHost<PiRoamPrincipal>) {
	registerReports(host, async ({ dataDir, owner, session, report, project, sourceProject }, ctx) => {
		if (project) {
			const board = new Board(join(dataDir, "manolo-tasks.sqlite"));
			try {
				const main = board.read(owner);
				if (main.state !== "ready" || !(await privateMain(ctx, main))) throw forbidden("Private coordinator required");
			} finally {
				board.close();
			}
		}
		withLedger(dataDir, (ledger) => {
			if (project && ledger.find(owner, session)?.workspace !== sourceProject) throw forbidden("Task moved");
			ledger.report(owner, session, report, project);
		});
	});
	host.serve(
		Supervision,
		(_params, _principal, _admitted, self) => {
			const runtime = self.registry(ServerRuntime);
			function read<T>(ctx: Ctx<PiRoamPrincipal>, fn: (ledger: Ledger, owner: string) => T) {
				if (ctx.principal?.kind !== "person" || !ctx.principal.signIn) throw forbidden("Sign in to Manolo");
				const owner = ctx.principal.person;
				return withLedger(runtime.value.dataDir, (ledger) => fn(ledger, owner));
			}
			function detail(ledger: Ledger, owner: string, id: string, before: number) {
				const page = ledger.detail(owner, id, { before, limit: 40 });
				return {
					...page,
					links: ledger.links(owner, id),
					wake: ledger.wakeState(owner, id),
					task: projectTask(page.task),
				};
			}
			return {
				response: async ({ id, report, revision }, ctx) => {
					const current = () =>
						read(ctx, (ledger, owner) => {
							const task = ledger.detail(owner, id, { before: 0, limit: 1 }).task;
							return task.revision === revision && task.lastReport?.id === report && task.lastReport.turn
								? { owner, session: task.session, project: task.workspace, turn: task.lastReport.turn }
								: null;
						});
					try {
						const bound = current();
						if (!bound) return null;
						const answer = await readResponse(ctx, bound);
						return current()?.session === bound.session ? answer : null;
					} catch {
						return null;
					}
				},
				wake: async ({ id, revision, op }, ctx) => {
					let coordinator: string | null = null;
					if (op !== "cancel") {
						const workspace = read(ctx, (ledger, owner) => ledger.mainSession(owner)) as WorkspaceId;
						if (!workspace) throw forbidden("Set up Manolo first");
						const list = await ctx.get(ManagedThingsList, { workspace, kind: Coordinator.name, from: "here" });
						const watch = await list.list.watch(ctx);
						try {
							const row = watch.value.rows.find((r) => !r.hidden);
							coordinator = (row && idOf(Coordinator, row)) || null;
						} finally {
							await watch.stop();
						}
						if (!coordinator) throw forbidden("Missing coordinator");
					}
					return read(ctx, (ledger, owner) => {
						ledger.configureWake(owner, id, revision, coordinator, op === "enableSuggestions");
						return detail(ledger, owner, id, 0);
					});
				},
				inbox: async (ctx) =>
					read(ctx, (ledger, owner) => {
						const { cards, counts, sky } = ledger.supervisor(owner);
						return { cards, counts, sky };
					}),
				pause: async ({ id, revision }, ctx) =>
					read(ctx, (ledger, owner) => {
						ledger.pause(owner, id, revision);
						return null;
					}),
				list: async ({ before, state }, ctx) =>
					read(ctx, (ledger, owner) => {
						const page = ledger.list(owner, { before, state, limit: 50 });
						return { ...page, tasks: page.tasks.map(projectTask) };
					}),
				detail: async ({ id, before }, ctx) => read(ctx, (ledger, owner) => detail(ledger, owner, id, before)),
				review: async ({ id, ...action }, ctx) => {
					const { session } = read(ctx, (ledger, owner) => ledger.detail(owner, id, { before: 0, limit: 1 }).task);
					// Recheck the live row before a close. Never wake the task or touch its transcript.
					if (session && action.op === "close") {
						const workspace = session as WorkspaceId;
						const ref = withTicks(await ctx.get(Workspace, { workspace }), "present");
						const list = await ctx.get(ThingsList, { workspace, kind: Feedback.name, from: "here" });
						const boxes = await list.list.watch(ctx);
						try {
							for (const row of boxes.value.rows) {
								const thing = idOf(Feedback, row);
								if (!thing) throw forbidden("Feedback unavailable");
								const inbox = withTicks(await ctx.get(Feedback.contract, { workspace, thing }), "respondFeedback");
								if (!inbox || (await inbox.pending(ctx))) throw forbidden("Resolve pending task feedback first");
							}
						} finally {
							await boxes.stop();
						}

						const watch = await ref?.activity.watch(ctx);
						const summary = watch?.value.summary;
						await watch?.stop();
						if (summary && !checkValue(SessionSummary.schema, summary)) {
							const { run, busy, answeredAt } = summary as SessionSummary;
							read(ctx, (ledger, owner) => ledger.observe(owner, session, { run, busy, answeredAt }));
						}
					}
					return read(ctx, (ledger, owner) => {
						ledger.review(owner, id, action);
						return detail(ledger, owner, id, 0);
					});
				},
			};
		},
		{ admit: admitOwner },
	);
}
