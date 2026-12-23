import { admin, editor, int, method, obj, oneOf, type Static, str } from "@earendil-works/pi-roam/v1";
import { assistant } from "./plugin.ts";
import { labels } from "./requests.ts";

const reportFields = {
	kind: oneOf("progress", "blocked", "completed"),
	summary: str({ min: 1, max: 2000 }),
	detail: str({ max: 4000 }),
};
// A stable caller-selected key within one task session, not a global ID.
export const ReportId = str({ min: 1, max: 128, pattern: "^[a-zA-Z0-9_-]+$" });
export const TaskReportInput = obj({ requestId: ReportId, ...reportFields });
export type TaskReportInput = Static<typeof TaskReportInput>;

export const TaskReport = obj({ id: ReportId, at: int({ min: 0 }), ...reportFields });
export type TaskReport = Static<typeof TaskReport>;
export const ReportReceipt = obj({ id: ReportId });

export const TaskReports = assistant.thing("task-reports", {
	version: 1,
	override: true,
	placeAtLeast: admin,
	make: { for: "people", atLeast: admin },
	methods: { report: method(TaskReportInput, ReportReceipt) },
	ticks: {
		reportTask: { for: "agents", atLeast: editor, label: labels.message("report"), gives: ["report"] },
	},
});
