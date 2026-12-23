import { agentTool, type FacetSelf, forbidden, withTicks } from "@earendil-works/pi-roam/v1";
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
						"Record a progress, blocked or completed report in the task ledger. Choose a new short requestId for each distinct report (e.g. result-1), and use that same ID only for the identical report. Summary is one line, detail is plain text. No secrets. Use Feedback for user questions. This does not close the task, send messages, wake agents or authorize actions.",
					parameters: TaskReportInput,
					structuredOutputSchema: ReportReceipt,
					execute: async (args, _api, ctx) => {
						const access = withTicks(held.ref, "reportTask");
						if (!access || held.ref.state.value.kind !== "live") throw forbidden("Task reporting unavailable");
						return answered(await access.report(args, ctx));
					},
				}),
			],
		};
	});
}
