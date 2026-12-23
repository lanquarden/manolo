import {
	callerKeyOf,
	type Ctx,
	type FacetHost,
	forbidden,
	invalid,
	obj,
	PersonId,
	type PiRoamPrincipal,
	SessionId,
	sessionOf,
	Workspace,
	type WorkspaceId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { OwnerAccess, ServerRuntime, thingServer } from "@earendil-works/pi-roam/v1/server";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { assistant } from "./plugin.ts";
import { type TaskReport, TaskReports } from "./reports.ts";

const Binding = assistant.thingValue(TaskReports, "task-report-binding", {
	version: 1,
	schema: obj({ owner: PersonId, session: SessionId }),
	empty: { owner: "" as PersonId, session: "" as SessionId },
});
type Context = Ctx<PiRoamPrincipal>;
export type ReportEvent = { dataDir: string; owner: PersonId; session: SessionId; report: TaskReport };
export type ReportSink = (event: ReportEvent, ctx: Context) => Promise<void> | void;

async function checkPrivate(workspace: WorkspaceId, ctx: Context) {
	const ref = withTicks(await ctx.get(Workspace, { workspace }), "present");
	const info = ref?.info.value;
	if (!info?.present || !info.private || info.kind !== SessionWorkspace.name)
		throw forbidden("Task reports require a private session");
}

// A capability on one session, not a server-wide endpoint. The supplied sink must
// independently check the durable run binding and atomically append/deduplicate.
export function registerReports(host: FacetHost<PiRoamPrincipal>, onReport: ReportSink) {
	thingServer(host, TaskReports, {
		values: [Binding],
		making: async ({ thing, workspace, by }, ctx) => {
			if (by.kind !== "person" || !(await ctx.get(OwnerAccess, { callerKey: callerKeyOf(by) })).owner.value)
				throw forbidden("Only an owner can set up task reports");
			await checkPrivate(workspace, ctx);
			await Binding.start(thing, { owner: by.person, session: sessionOf(workspace) }, ctx);
		},
		implement: ({ caller, workspace, thing, self }) => {
			const binding = Binding.at(self, thing);
			const runtime = self.registry(ServerRuntime);
			return {
				report: async ({ requestId, kind, summary, detail }, ctx) => {
					const { owner, session } = binding.value.value;
					if (
						!owner ||
						!session ||
						session !== sessionOf(workspace) ||
						caller.kind !== "agent" ||
						caller.session !== session ||
						ctx.principal?.kind !== "worker" ||
						ctx.principal.session !== session
					)
						throw forbidden("Wrong session");
					const key = callerKeyOf({ kind: "person", person: owner });
					if (!(await ctx.get(OwnerAccess, { callerKey: key })).owner.value)
						throw forbidden("Task report owner unavailable");
					await checkPrivate(workspace, ctx);
					// Validate controls in raw text, before trimming. Keep plain text only;
					// never make a decision about state from prose or interpret it as HTML.
					if (
						!summary.trim() ||
						!summary.isWellFormed() ||
						!detail.isWellFormed() ||
						/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u.test(summary) ||
						/[\p{Cc}\p{Bidi_Control}]/u.test(detail.replace(/[\n\r\t]/g, ""))
					)
						throw invalid("args", "Use a single-line task summary and plain-text details");
					const report = { id: requestId, kind, summary: summary.trim(), detail: detail.trim(), at: Date.now() };
					await onReport({ dataDir: runtime.value.dataDir, owner, session, report }, ctx);
					return { id: requestId };
				},
			};
		},
	});
}
