// Owner-bound operator contract: release cards and exact-artifact update/rollback actions.
import { arr, bool, int, lit, method, nul, obj, Server, type Static, str, union } from "@earendil-works/pi-roam/v1";
import { updatesPlugin } from "./plugin.ts";

/** The operator dashboard app. */
export const UpdatesApp = updatesPlugin.app("dashboard");

export const RollbackTarget = union([
	obj({ releaseId: str(), version: str(), artifactDigest: str() }),
	nul(),
]);
export type RollbackTarget = Static<typeof RollbackTarget>;

export const ReleaseCard = obj({
	id: str(),
	version: str(),
	title: str(),
	summary: str(),
	artifactDigest: str(),
	apiVersion: int({ min: 0 }),
	storageVersion: int({ min: 0 }),
	requiresRoam: str(),
	capabilities: arr(str()),
	diff: str(),
	tests: arr(str()),
	requiredRestart: bool(),
	compatible: bool(),
	compatibility: str(),
	validationKind: union([lit("unvalidated"), lit("passed"), lit("failed")]),
	validationLines: arr(str()),
	rollbackVersion: union([str(), nul()]),
});
export type ReleaseCard = Static<typeof ReleaseCard>;

export const PendingApproval = obj({
	approvalId: str(),
	releaseId: str(),
	artifactDigest: str(),
	targetHome: str(),
});
export type PendingApproval = Static<typeof PendingApproval>;

export const Receipt = obj({
	id: str(),
	action: str(),
	releaseId: union([str(), nul()]),
	requestedVersion: str(),
	runningVersion: union([str(), nul()]),
	targetHome: str(),
	ok: bool(),
	message: str(),
	at: str(),
});
export type Receipt = Static<typeof Receipt>;

export const UpdatesSnapshot = obj({
	home: str(),
	role: str(),
	runningVersion: union([str(), nul()]),
	runningReleaseId: union([str(), nul()]),
	lastGoodVersion: union([str(), nul()]),
	rollback: RollbackTarget,
	rollbackVersion: union([str(), nul()]),
	releases: arr(ReleaseCard),
	pendingApproval: union([PendingApproval, nul()]),
	receipts: arr(Receipt),
});
export type UpdatesSnapshot = Static<typeof UpdatesSnapshot>;

export const ActionResult = union([
	obj({ kind: lit("ok"), message: str(), snapshot: UpdatesSnapshot }),
	obj({ kind: lit("refused"), message: str(), snapshot: UpdatesSnapshot }),
	obj({ kind: lit("unavailable"), message: str() }),
]);
export type ActionResult = Static<typeof ActionResult>;

/** The owner-only server facet the dashboard calls; it proxies to the restricted updater service. */
export const Updates = updatesPlugin.remote("updates", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	methods: {
		status: method(undefined, UpdatesSnapshot),
		validate: method(obj({ releaseId: str() }), ActionResult),
		approve: method(obj({ releaseId: str(), artifactDigest: str(), targetHome: str() }), ActionResult),
		apply: method(obj({ approvalId: str() }), ActionResult),
		rollback: method(obj({ releaseId: str(), artifactDigest: str(), targetHome: str() }), ActionResult),
	},
});
