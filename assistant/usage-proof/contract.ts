import { lit, method, obj, plugin, Server, str, union } from "@earendil-works/pi-roam/v1";

const failure = union([lit("directory_limit"), lit("scan_budget"), lit("busy"), lit("deadline"), lit("other")]);
export type UsageFailure = "directory_limit" | "scan_budget" | "busy" | "deadline" | "other";
export type UsageDocument = { json: string; html: string } | { failure: UsageFailure };

export const reports = plugin("manolo.usage");
/** Aggregate-only seven-day owner projection; no rows or legacy snapshot RPC is served. */
export const Report = reports.remote("export", {
	version: 2,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	methods: { report: method(undefined, union([obj({ json: str(), html: str() }), obj({ failure })])) },
});
