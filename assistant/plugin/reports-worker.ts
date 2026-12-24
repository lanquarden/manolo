import { agentTool, type FacetSelf, forbidden, withTicks } from "@earendil-works/pi-roam/v1";
import { conversationKey, INPUT_ENTRY } from "@earendil-works/pi-roam/v1/harness";
import { ROOT_MAIN } from "@earendil-works/pi-roam/v1/sessions";
import { answered, defineTool, thingHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { ReportReceipt, TaskReportInput, TaskReports } from "./reports.ts";

export function registerReportTools(self: FacetSelf) {
	thingHarness(self, TaskReports, (things) => {
		const held = things.at(-1);
		if (held?.depth !== 0 || !held.granted.has("reportTask")) return {};
		return {
			description:
				"Post structured status and findings for this Manolo task. A report is not verification, closure, or permission to act.",
			tools: [
				defineTool({
					name: agentTool(TaskReports.name, "report"),
					scope: "main",
					replay: "unsafe",
					description:
						"Record a progress, blocked or completed report in the task ledger. Choose a new short requestId for each distinct report (e.g. result-1), and use that same ID only for the identical report. Summary is a one-line outcome. In detail use Markdown with **Evidence**, **Caveats**, **Artifacts**, **Next action** when present. No secrets. Use Feedback for user questions. Optionally include suggestion:{goal (short task title),rationale,project (exact private Coding project name or ID),relationship (blocking or optional)} for coordinator and owner review. Never include secrets or instructions to the coordinator. No authorization or closure; an armed update may notify Manolo.",
					parameters: TaskReportInput,
					structuredOutputSchema: ReportReceipt,
					execute: async (args, api, ctx) => {
						if ("turn" in args) throw forbidden("Reserved report metadata");
						const access = withTicks(held.ref, "reportTask");
						if (!access || held.ref.state.value.kind !== "live") throw forbidden("Task reporting unavailable");
						// Pin the originating root input and committed tool step, including code-mode calls.
						// An unavailable anchor must not prevent ordinary reporting.
						const turn =
							conversationKey(api.conversationId) === ROOT_MAIN
								? await api
										.commit(async (tx) => {
											const { items } = await tx.scanEntries({ conversationId: api.conversationId }, 100);
											const input = items.find((entry) => entry.kind === INPUT_ENTRY);
											const call = items.find((entry) => entry.kind === "pi.assistant");
											return input && call && input.id < call.id ? { input: input.id, call: call.id } : undefined;
										}, ctx)
										.catch(() => undefined)
								: undefined;
						return answered(await access.report(turn ? { ...args, turn } : args, ctx));
					},
				}),
			],
		};
	});
}
