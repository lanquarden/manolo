import { pluginFile } from "@earendil-works/chord/plugins";
import { lstat } from "node:fs/promises";
import { queryUsage } from "./usage-query.ts";
import { defineFacet, forbidden } from "@earendil-works/pi-roam/v1";
import { admitOwner, Http, ServerRuntime, serveSelections } from "@earendil-works/pi-roam/v1/server";
import { Dashboard } from "./contract.ts";
import { rows } from "./usage-directory.ts";
import { authorizedUsage } from "./usage-access.ts";

export default defineFacet((host, facet) => {
	// Older controllers can stage a raw grant. Do not serve the report there.
	// This compatibility marker grants nothing; admission is still owner-only.
	const compatible = process.env.MANOLO_USAGE_CONTROLLER === "1";
	// Public updater probe. No home paths, caller input, worker or directory reads.
	facet.contribute(Http, { routes: {
		"GET /__manolo/health/manolo.usage": { public: true, handler: async () => {
			const empty = queryUsage({ rows: [], missing: 0, sessions: 0, skipped: 0, unmetered: 0 },
				{ start: "2000-01-01", end: "2000-01-01", groupBy: "session" });
			const reader = await lstat(pluginFile("usage-scan.ts")).catch(() => undefined);
			return { kind: "json", value: { ok: compatible && empty.totals.tokens === 0 && reader?.isFile() === true } };
		} },
	} });
	if (!compatible) {
		host.serve(Dashboard, () => ({ usage: async () => { throw forbidden("Usage unavailable"); } }), { admit: admitOwner });
		return;
	}
	serveSelections(host, [rows]);
	host.serve(Dashboard, (_params, principal, _admitted, self) => {
		const runtime = self.registry(ServerRuntime);
		return { usage: (ctx) => authorizedUsage(ctx, principal, runtime.value.dataDir) };
	}, { admit: admitOwner });
});
