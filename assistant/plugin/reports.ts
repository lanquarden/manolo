import { admin, opt, editor, int, method, obj, oneOf, type Static, str } from "@earendil-works/pi-roam/v1";
import { assistant } from "./plugin.ts";
import { labels } from "./requests.ts";

export const Suggestion = obj({
	goal: str({ min: 1, max: 100 }),
	rationale: str({ min: 1, max: 2000 }),
	project: str({ min: 1, max: 100 }),
	relationship: oneOf("blocking", "optional"),
});
export type Suggestion = Static<typeof Suggestion>;
export const Dependency = obj({
	source: str(),
	sourceTitle: str(),
	sourceSession: str(),
	target: str(),
	targetTitle: str(),
	targetSession: str(),
	proposal: str(),
	item: str(),
	workspace: str(),
	suggestion: Suggestion,
	state: oneOf("pending", "scheduled", "linked", "dismissed", "ready"),
});
export type Dependency = Static<typeof Dependency>;
export const Guidance = obj({ id: str(), run: str(), revision: int(), title: str(), text: str() });
// Only the worker supplies this metadata, never the model's tool arguments.
export const Turn = obj({ input: int({ min: 1 }), call: int({ min: 1 }) });
export type Turn = Static<typeof Turn>;
const reportFields = {
	suggestion: opt(Suggestion),
	kind: oneOf("progress", "blocked", "completed"),
	summary: str({ min: 1, max: 2000 }),
	detail: str({ max: 4000 }),
};
// A stable caller-selected key within one task session, not a global ID.
export const ReportId = str({ min: 1, max: 128, pattern: "^[a-zA-Z0-9_-]+$" });
export const TaskReportInput = obj({ requestId: ReportId, ...reportFields });
export type TaskReportInput = Static<typeof TaskReportInput>;

export const TaskReport = obj({ id: ReportId, turn: opt(Turn), at: int({ min: 0 }), ...reportFields });
export type TaskReport = Static<typeof TaskReport>;
export const ReportReceipt = obj({ id: ReportId });

export const TaskReports = assistant.thing("task-reports", {
	version: 3,
	override: true,
	placeAtLeast: admin,
	make: { for: "people", atLeast: admin },
	methods: { report: method(obj({ requestId: ReportId, ...reportFields, turn: opt(Turn) }), ReportReceipt) },
	ticks: {
		reportTask: { for: "agents", atLeast: editor, label: labels.message("report"), gives: ["report"] },
	},
});
