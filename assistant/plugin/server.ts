import { projectDefaults } from "./dispatch.ts";
import type { WorkspaceId } from "@earendil-works/pi-roam/v1";
import { usage } from "./usage-server.ts";
import { registerBackground } from "./background.ts";
import { join } from "node:path";
import { type Ctx, defineFacet, forbidden, type PiRoamPrincipal } from "@earendil-works/pi-roam/v1";
import { admitOwner, Http, ServerRuntime, serveSelections } from "@earendil-works/pi-roam/v1/server";
import { ChannelRows, channelRows, channels, markChannels, createChannel, createProject } from "./channels.ts";
import { type Action, Dashboard } from "./contract.ts";
import { Planner } from "./planner.ts";
import { registerRequests } from "./requests-server.ts";
import { registerOrchestration } from "./orchestration-server.ts";

import { registerSupervision, withLedger } from "./supervision-server.ts";
function owner(ctx: Ctx<PiRoamPrincipal>) {
	if (ctx.principal?.kind !== "person" || !ctx.principal.signIn) throw forbidden("Sign in to Manolo");
	return ctx.principal.person;
}

export default defineFacet((host, facet) => {
	// The install's update probe exercises the planner's codec on a private in-memory database.
	facet.contribute(Http, { routes: {
		"GET /__manolo/health/manolo.assistant": { public: true, handler: async () => {
			const db = new Planner(":memory:");
			try {
				const plan = db.read("probe");
				return { kind: "json", value: { ok: plan.drafts.length === 0 && plan.items.length === 0 && plan.history.length === 0 } };
			} finally {
				db.close();
			}
		} },
	} });
	registerSupervision(host);
	registerBackground(host);
	registerRequests(host, ({ dataDir, owner, session, generation, pending }) =>
		withLedger(dataDir, (ledger) => ledger.feedback(owner, session, { generation, pending })),
	);
	registerOrchestration(host);
	serveSelections(host, [ChannelRows]);
	host.serve(
		Dashboard,
		(_params, _principal, _admitted, self) => {
			const runtime = self.registry(ServerRuntime);
			function plan(ctx: Ctx<PiRoamPrincipal>, action?: Action) {
				const person = owner(ctx);
				const db = new Planner(join(runtime.value.dataDir, "manolo-planner.sqlite"));
				try {
					return action ? db.mutate(person, action) : db.read(person);
				} finally {
					db.close();
				}
			}
			return {
				usage: async (ctx) => {
					const person = owner(ctx);
					return usage(runtime.value.dataDir, person, await channelRows(ctx));
				},
				projects: async (ctx) => {
					const person = owner(ctx);
					const groups = await channels(ctx);
					await Promise.all(groups.filter(p => p.task === "ready").map(async p => {
						const defaults = await projectDefaults(ctx,p.workspace as WorkspaceId).catch(() => undefined);
						if (defaults?.location?.kind === "folder") p.machine = defaults.location.location.machine;
					}));
					const rows = groups.flatMap((p) => p.sessions);
					// Directory reads must survive an unavailable local history store.
					if (rows.length)
						try {
							withLedger(runtime.value.dataDir, (ledger) => {
								markChannels(groups, (session) => !!ledger.find(person, session));
								for (let i = 0; i < rows.length; i += 2000) ledger.sync(person, rows.slice(i, i + 2000));
							});
						} catch {
							/* Supervision reads surface storage failures separately. */
						}
					return groups;
				},
				createProject: ({ name }, ctx) => {
					owner(ctx);
					return createProject(ctx, name, runtime.value.home);
				},
				createChannel: (input, ctx) => {
					owner(ctx);
					return createChannel(ctx, input);
				},
				read: async (ctx) => plan(ctx),
				mutate: async (action, ctx) => {
					owner(ctx);
					if (
						action.op === "create" &&
						action.sourceSession &&
						!(await channels(ctx)).some((project) => project.sessions.some((s) => s.session === action.sourceSession))
					)
						throw forbidden("Unknown session");
					return plan(ctx, action);
				},
			};
		},
		{ admit: admitOwner },
	);
});
