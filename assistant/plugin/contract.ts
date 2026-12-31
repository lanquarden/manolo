import {
	map,
	num,
	opt,
	arr,
	bool,
	int,
	lit,
	method,
	obj,
	oneOf,
	Server,
	type Static,
	str,
	union,
} from "@earendil-works/pi-roam/v1";
import { ConversationKey, ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import { MentionPart } from "@earendil-works/pi-roam/v1/mentions";
import { assistant } from "./plugin.ts";

export const Overview = assistant.app("overview");
const Project = obj({
	machine: opt(str()),
	workspace: str(),
	name: str(),
	task: oneOf("ready", "shared", "no-access", "unavailable"),
	sessions: arr(
		obj({
			session: str(),
			channel: opt(bool()),
			name: str(),
			run: oneOf("idle", "busy", "failed", "stopped", "unknown"),
			busy: int(),
			answeredAt: int(),
		}),
	),
});
export type Project = Static<typeof Project>;
const Channel = obj({
	workspace: str(),
	channel: oneOf("Telegram", "WhatsApp"),
	scope: opt(oneOf("DM", "Group")),
	name: str(),
	instructions: str(),
});
const reminder = {
	title: str(),
	detail: str(),
	choices: arr(str()),
	sourceSession: str(),
	due: int(),
	repeat: oneOf("once", "daily", "weekly"),
};
const target = { id: str(), revision: int() };
const Plan = obj({
	drafts: arr(obj({ id: str(), ...reminder })),
	items: arr(obj({ ...target, ...reminder, state: oneOf("scheduled", "due") })),
	history: arr(
		obj({
			id: str(),
			title: str(),
			at: int(),
			action: oneOf("created", "answered", "snoozed", "dismissed"),
			choice: str(),
		}),
	),
});
export type Plan = Static<typeof Plan>;
const Action = union([
	obj({ op: lit("create"), draft: opt(str()), ...reminder }),
	obj({ op: lit("declineDraft"), id: str() }),
	obj({ op: lit("answer"), ...target, choice: str() }),
	obj({ op: lit("dismiss"), ...target }),
	obj({ op: lit("snooze"), ...target, until: int() }),
]);
export type Action = Static<typeof Action>;
const UsageSnapshot = obj({
	attemptCoverage: opt(obj({ sessions: int(), attempts: int(), generations: int(), repeatedAttempts: int(), unlinkedAttempts: int() })),
	errors: opt(int()),
	aborted: opt(int()),
	deferred: opt(int()),
	compactions: opt(int()),
	duplicates: opt(int()),

	sessions: int(),
	missing: int(),
	skipped: int(),
	unmetered: int(),
	rows: arr(
		obj({
			workspace: str(),
			project: str(),
			session: str(),
			model: str(),
			day: str(),
			input: int(),
			output: int(),
			cacheRead: int(),
			cacheWrite: int(),
			tokens: int(),
			requests: int(),
			reported: int(),
			estimated: num(),
			billed: num(),
			estimates: int(),
			bills: int(),
			partialCache: int(),
			provider: opt(str()),
			requested: opt(str()),
			served: opt(str()),
			effort: opt(str()),
			requestedEffort: opt(str()),
			assignment: opt(str()),
			assignmentSource: opt(str()),
			initiative: opt(str()),
			grid: opt(str()),
			sector: opt(str()),
			agent: opt(str()),
			task: opt(str()),
			trigger: opt(str()),
			activity: opt(str()),
			deliverable: opt(str()),
			outcome: opt(str()),
			reasoning: opt(num()),
			reasoningReports: opt(num()),
			elapsedMs: opt(num()),
			elapsedReports: opt(num()),
		}),
	),
});
export type UsageSnapshot = Static<typeof UsageSnapshot>;

export const Dashboard = assistant.remote("dashboard", {
	version: 4,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	methods: {
		usage: method(undefined, UsageSnapshot),
		projects: method(undefined, arr(Project)),
		createProject: method(obj({ name: str() }), obj({ workspace: str() })),
		createChannel: method(Channel, obj({ session: str(), configured: bool() })),
		read: method(undefined, Plan),
		mutate: method(Action, Plan),
	},
});

import { Dependency, Guidance } from "./reports.ts";
import { cadence, Proposal } from "./coordinator.ts";
const task = {
	title: str({ min: 1, max: 100 }),
	brief: str({ min: 1, max: 8000 }),
	workspace: str({ min: 1, max: 128 }),
};
const timing = { due: int(), repeat: cadence };
const request = { requestId: str({ min: 1, max: 128 }) };
const pick = { provider: str(), model: str() };
const approval = { ...request, proposal: str() };
const item = obj({ ...target, ...task, ...timing, state: oneOf("scheduled", "due") });
const run = obj({
	taskId: opt(str()),
	id: str(),
	itemId: str(),
	title: str(),
	workspace: str(),
	session: str(),
	at: int(),
	status: oneOf("claimed", "bound", "sent", "failed"),
});
const review = { ...target, digest: str() };
const RouteEvidence = obj({
	version: int(), head: str(), dirty: bool(), worktree: bool(), evidence: arr(str()), reason: str(),
	steps: arr(str()), risk: str(), checks: arr(str()),
});
const Policy = obj({ enabled: bool(), prompt: str(), worktree: str(), projects: map(str()), models: map(str()), machines: map(str()) });
const History = arr(obj({version: int(), policy: Policy}));
const BuildPlan = obj({
	taskId: opt(str()),
	route: opt(RouteEvidence),
	...review,
	...task,
	...pick,
	proposal: str(),
	item: str(),
	occurrence: int(),
	machine: str(),
	folder: str(),
	shared: opt(bool()),
	context: str(),
	original: str(),
	steps: arr(str()),
	risk: str(),
	reasoning: bool(),
	automatic: bool(),
	providerName: str(),
	expires: int(),
});
export type BuildPlan = Static<typeof BuildPlan>;
const Overlap = obj({
	plan: str(), run: str(), title: str(), session: str(),
	match: oneOf("folder", "project", "unknown"),
	status: oneOf("claimed", "bound", "sent", "failed"),
	posture: str(),
});
export type Overlap = Static<typeof Overlap>;
const BoardView = obj({
	attempted: opt(arr(str())), retryable: opt(arr(str())),
	routing: opt(int()),
	overlaps: arr(Overlap),
	general: str(),
	plans: arr(BuildPlan),
	links: arr(Dependency),
	guidance: arr(Guidance),
	main: obj({ state: oneOf("new", "ready", "incomplete"), workspace: str(), session: str() }),
	proposals: arr(Proposal),
	items: arr(item),
	runs: arr(run),
});
export type BoardView = Static<typeof BoardView>;
const Model = obj({ ...pick, providerName: str(), name: str(), reasoning: bool() });
export type Model = Static<typeof Model>;
const GuidanceImages = obj({ session: str(), model: ModelChoice, files: arr(MentionPart, { min: 1, max: 4 }) });
export type GuidanceImages = Static<typeof GuidanceImages>;
const Command = union([
	obj({ op: lit("setup"), images: opt(bool()), first: opt(obj({ ...request, text: str({ min: 1, max: 8000 }) })) }),
	obj({ op: lit("steerImages"), ...target, ...request, text: str({ max: 8000 }), images: GuidanceImages }),
	obj({ op: lit("discardGuidance"), id: str() }),
	obj({ op: lit("steer"), draft: opt(str()), ...target, ...request, text: str({ min: 1, max: 8000 }) }),
	obj({ op: lit("decline"), id: str() }),
	obj({ op: lit("planHandoff"), id: str(), routing: int(), retry: opt(bool()) }),
	obj({
		op: lit("prepare"),
		routing: opt(int()),
		worktree: opt(bool()),
		...approval,
		...task,
		...pick,
		original: str({ max: 8000 }),
		context: opt(str({ max: 2000 })),
		base: opt(obj(review)),
		scheduled: opt(obj(target)),
	}),
	obj({ op: lit("approve"), ...review, ...request, acceptShared: opt(bool()) }),
	obj({ op: lit("abandon"), ...review }),
	obj({ op: lit("schedule"), ...approval, ...task, ...timing, base: opt(obj(review)) }),
	obj({ op: lit("skip"), ...target }),
	obj({ op: lit("cancel"), ...target }),
	obj({ op: lit("postpone"), ...target, until: int() }),
]);
export type Command = Static<typeof Command>;
export const Orchestration = assistant.remote("orchestration", {
	version: 9,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	methods: {
		read: method(undefined, BoardView),
		policies: method(undefined, History),
		savePolicy: method(obj({expected: int(), policy: Policy}), History),
		models: method(obj({ workspace: str() }), arr(Model)),
		act: method(Command, BoardView),
	},
});

// Metadata-only preflight; image data uses Roam's native attachment transport, never this RPC.
export const ClipboardChat = assistant.remote("clipboard-chat", {
	version: 2,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	methods: {
		check: method(
			obj({
				session: str({ min: 1, max: 128 }),
				conversation: ConversationKey,
				task: opt(obj(target)),
				model: ModelChoice,
			}),
			oneOf("ready", "textOnly", "changed", "unavailable"),
		),
	},
});
