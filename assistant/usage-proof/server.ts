import { pluginFile } from "@earendil-works/chord/plugins";
import { lstat } from "node:fs/promises";
import { defineFacet, forbidden } from "@earendil-works/pi-roam/v1";
import { admitOwner, Http, ServerRuntime, serveSelections } from "@earendil-works/pi-roam/v1/server";
import { Report } from "./contract.ts";
import { rows } from "./usage-directory.ts";
import { authorizedUsageReportDocument } from "./usage-access.ts";

export default defineFacet((host, facet) => {
	// Older controllers can stage a raw grant. Do not serve the report there.
	// This compatibility marker grants nothing; admission is still owner-only.
	const compatible = process.env.MANOLO_USAGE_CONTROLLER === "1";
	// Public updater probe. No home paths, caller input, worker or directory reads.
	facet.contribute(Http, { routes: {
		"GET /__manolo/health/manolo.usage": { public: true, handler: async () => {
			const reader = await lstat(pluginFile("usage-scan.ts")).catch(() => undefined);
			const report = await lstat(pluginFile("usage-report.ts")).catch(() => undefined);
			return { kind: "json", value: { ok: compatible && reader?.isFile() === true && report?.isFile() === true } };
		} },
	} });
	if (!compatible) {
		host.serve(Report, () => ({ report: async () => { throw forbidden("Usage unavailable"); } }), { admit: admitOwner });
		return;
	}
	serveSelections(host, [rows]);
	host.serve(Report, (_params, principal, _admitted, self) => {
		const runtime = self.registry(ServerRuntime);
		return { report: (ctx) => authorizedUsageReportDocument(ctx, principal, runtime.value.dataDir) };
	}, { admit: admitOwner });
});
