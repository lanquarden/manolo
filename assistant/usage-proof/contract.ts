import { method, obj, plugin, Server } from "@earendil-works/pi-roam/v1";
import { UsageSnapshot } from "./usage-schema.ts";
export type { UsageSnapshot } from "./usage-schema.ts";

export const reports = plugin("manolo.usage");
export const Dashboard = reports.remote("report", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	methods: { usage: method(undefined, UsageSnapshot) },
});
