import { bool, int, lit, method, obj, oneOf, Server, type Static, str, union } from "@earendil-works/pi-roam/v1";
import { homePlugin } from "./plugin.ts";

export const HomeApp = homePlugin.app("start");

const Project = obj({
	name: str(), workspace: str(), session: str(), machine: str(), folder: str(), base: str(), revision: str(),
});
const Offer = obj({ id: str(), action: str(), expiresAt: int({ min: 0 }) });
export const Evidence = obj({
	taskId: str(), commit: str(), base: str(), verdict: str(), checks: str(), draft: str(), nextAllowedAction: str(),
});
export const HomeView = obj({
	project: Project, owner: str(), taskId: str(),
	status: oneOf("unconfigured", "ready", "working", "blocked", "waiting", "finished", "cancelled"),
	message: str(), checkpoint: str(), receipt: str(), offer: Offer, evidence: Evidence,
});
export type HomeView = Static<typeof HomeView>;

export const HomeAction = union([
	obj({ op: lit("keep"), revision: str(), checkpoint: str() }),
	obj({ op: lit("answer"), taskId: str(), offer: Offer, approve: bool() }),
	obj({ op: lit("cancel"), taskId: str() }),
]);
export type HomeAction = Static<typeof HomeAction>;

export const Home = homePlugin.remote("work", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	methods: {
		read: method(undefined, HomeView),
		mutate: method(HomeAction, HomeView),
	},
});
