import {
	callerKeyOf,
	type Ctx,
	type FacetHost,
	forbidden,
	invalid,
	mayMake,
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
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { channels } from "./channels.ts";
import { assistant } from "./plugin.ts";
import { type TaskReport, TaskReports } from "./reports.ts";

const Binding = assistant.thingValue(TaskReports, "task-report-binding", {
	version: 1,
	schema: obj({ owner: PersonId, session: SessionId }),
	empty: { owner: "" as PersonId, session: "" as SessionId },
});
type Context = Ctx<PiRoamPrincipal>;
export type ReportEvent = {
	dataDir: string;
	owner: PersonId;
	session: SessionId;
	report: TaskReport;
	project?: { workspace: string; name: string };
	sourceProject?: string | null;
};
export type ReportSink = (event: ReportEvent, ctx: Context) => Promise<void> | void;

async function checkPrivate(workspace: WorkspaceId, ctx: Context) {
	const ref = withTicks(await ctx.get(Workspace, { workspace }), "present");
	const info = ref?.info.value;
	if (!info?.present || !info.private || info.kind !== SessionWorkspace.name)
		throw forbidden("Task reports require a private session");
	return info.parent;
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
				report: async ({ requestId, kind, summary, detail, suggestion, turn }, ctx) => {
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
					const sourceProject = await checkPrivate(workspace, ctx);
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
					const report = {
						...(suggestion ? { suggestion } : {}),
						...(turn ? { turn } : {}),
						id: requestId,
						kind,
						summary: summary.trim(),
						detail: detail.trim(),
						at: Date.now(),
					};
					if (!suggestion) await onReport({ dataDir: runtime.value.dataDir, owner, session, report }, ctx);
					else
						await runtime.value.host.root(
							async (person) => {
								// Resolve as the bound owner, not the worker or the server. Never return the directory to a task.
								const matches = (await channels(person)).filter(
									(p) => p.workspace === suggestion.project || p.name === suggestion.project,
								);
								const target = matches.length === 1 ? matches[0] : undefined;
								if (!target) throw forbidden("Unavailable suggestion project");
								const ref = withTicks(
									await person.get(Workspace, { workspace: target.workspace as WorkspaceId }),
									"present",
									"make",
								);
								const info = ref?.info.value;
								if (
									!ref ||
									!info?.present ||
									!info.private ||
									info.kind !== Project.name ||
									!mayMake(ref.makes.value, SessionWorkspace)
								)
									throw forbidden("Unavailable suggestion project");
								await onReport(
									{
										dataDir: runtime.value.dataDir,
										owner,
										session,
										report,
										sourceProject,
										project: { workspace: target.workspace, name: target.name },
									},
									person,
								);
							},
							ctx,
							{ principal: { kind: "person", person: owner, name: "" } },
						);
					return { id: requestId };
				},
			};
		},
	});
}
