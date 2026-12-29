import {
	opt,
	bool,
	arr,
	int,
	method,
	nul,
	obj,
	oneOf,
	Server,
	type Static,
	str,
	union,
} from "@earendil-works/pi-roam/v1";
import { assistant } from "./plugin.ts";
import type { TaskSummary as RecordRow } from "./ledger.ts";

import { Dependency, TaskReport } from "./reports.ts";
const report = union([TaskReport, nul()]);
const Task = obj({
	taskId: opt(str()),
	id: str(),
	itemId: str(),
	title: str(),
	workspace: str(),
	session: str(),
	at: int(),
	status: oneOf("claimed", "bound", "sent", "failed"),
	revision: int(),
	review: oneOf("open", "closed"),
	activity: str(),
	busy: int(),
	answeredAt: int(),
	feedback: str(),
	lastReport: report,
	posture: oneOf("waiting", "working", "blocked", "review", "idle", "unknown", "closed"),
	reason: str(),
});
export type TaskSummary = Static<typeof Task>;
const Event = obj({
	seq: int(),
	at: int(),
	kind: oneOf("dispatch", "observed", "feedback", "report", "closed", "reopened"),
	dispatch: str(),
	activity: str(),
	busy: int(),
	answeredAt: int(),
	feedback: str(),
	report,
	note: str(),
});
const Detail = obj({
	links: arr(Dependency),
	wake: obj({ state: str(), expires: int() }),
	task: Task,
	initial: union([
		obj({
			approval: opt(obj({ revision: int(), original: str(), context: str(), steps: arr(str()), risk: str() })),
			brief: str(),
			provider: str(),
			model: str(),
			thinking: str(),
		}),
		nul(),
	]),
	events: arr(Event),
	next: int(),
});
export type TaskDetail = Static<typeof Detail>;
const Page = obj({ tasks: arr(Task), next: int() });
export type TaskPage = Static<typeof Page>;
const cursor = int({ min: 0 });
const id = str({ min: 1, max: 128 });
export const Counts = obj({ waiting: int(), blocked: int(), review: int(), followUp: int() });
const Sky = obj({
	total: int(),
	cursor: int(),
	stars: arr(
		obj({
			id: str(),
			session: str(),
			sent: bool(),
			answeredAt: int(),
			report: int(),
			serial: int(),
			state: oneOf("running", "waiting", "blocked", "idle", "unknown", "finished"),
		}),
	),
});
export const Inbox = obj({ sky: Sky, counts: Counts, cards: arr(Task) });
export type Inbox = Static<typeof Inbox>;
export const Supervision = assistant.remote("supervision", {
	version: 6,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	methods: {
		response: method(obj({ id, report: id, revision: int() }), union([str({ max: 100000 }), nul()])),
		inbox: method(undefined, Inbox),
		wake: method(obj({ id, revision: int(), op: oneOf("enable", "enableSuggestions", "cancel") }), Detail),
		pause: method(obj({ id, revision: int() }), nul()),
		list: method(obj({ before: cursor, state: oneOf("all", "open", "closed") }), Page),
		detail: method(obj({ id, before: cursor }), Detail),
		review: method(obj({ id, revision: int(), op: oneOf("close", "reopen"), note: str({ max: 500 }) }), Detail),
	},
});

// Order matters. A reported result is NOT host verification and an idle worker is not a result.
export function projectTask({ priorBlocker, ...row }: RecordRow): TaskSummary {
	const show = (posture: TaskSummary["posture"], reason: string): TaskSummary => ({ ...row, posture, reason });
	if (row.review === "closed") return show("closed", "Closed by you. The Coding session is unchanged.");
	if (row.feedback === "pending") return show("waiting", "Your answer is needed on a feedback card.");
	if (row.status === "failed") return show("blocked", "Submission uncertain. Check Coding before trying again.");
	if (row.status !== "sent") return show("unknown", "Submission not confirmed. Inspect before retrying.");
	if (row.activity === "failed" || row.activity === "stopped")
		return show("blocked", "The session failed or stopped. Inspect the last turn.");
	if (row.lastReport?.kind === "blocked") return show("blocked", "The task agent reported a blocker.");
	if (priorBlocker) return show("blocked", `Outstanding blocker: ${priorBlocker}`);
	if (row.activity === "busy" || row.busy > 0) return show("working", "Coding reports active work.");
	if (row.lastReport?.kind === "completed") return show("review", "Result reported. Review it before closing.");
	if (row.activity === "idle" && row.answeredAt >= row.at)
		return show("review", "A turn ended without a final report. Check the answer.");
	if (row.activity === "idle") return show("idle", "No active turn or confirmed result.");
	return show("unknown", "Submitted. No current activity signal.");
}
