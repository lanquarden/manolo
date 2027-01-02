import { method, obj, plugin, Server, str } from "@earendil-works/pi-roam/v1";

export const reports = plugin("manolo.usage");
/** Aggregate-only seven-day owner projection; no rows or legacy snapshot RPC is served. */
export const Report = reports.remote("export", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	methods: { report: method(undefined, obj({ json: str(), html: str() })) },
});
