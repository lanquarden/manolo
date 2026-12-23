// Owner-only operator facet. It never chooses arbitrary paths or commands: every call goes to the
// restricted updater service with this home's bound token.
import { readFileSync } from "node:fs";
import { defineFacet } from "@earendil-works/pi-roam/v1";
import { admitOwner, checkValue } from "@earendil-works/pi-roam/v1/server";
import { ActionResult, Updates, UpdatesSnapshot } from "./contract.ts";

export default defineFacet((host) => {
	const configFile = process.env.MANOLO_UPDATER_FILE ?? "/pilot-updater.json";
	const { url, token } = JSON.parse(readFileSync(configFile, "utf8"));

	async function call(path: string, body: unknown, schema: Parameters<typeof checkValue>[0]) {
		try {
			const response = await fetch(`${url}${path}`, {
				method: body === undefined ? "GET" : "POST",
				headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
				body: body === undefined ? undefined : JSON.stringify(body),
				redirect: "error",
				signal: AbortSignal.timeout(90_000),
			});
			if (response.ok) {
				const data = await response.json();
				if (!checkValue(schema, data)) return data;
			}
			return { kind: "unavailable", message: `Updater answered ${response.status}` };
		} catch {
			return { kind: "unavailable", message: "Updater unavailable" };
		}
	}

	host.serve(
		Updates,
		() => ({
			status: () => call("/status", undefined, UpdatesSnapshot),
			validate: ({ releaseId }: { releaseId: string }) => call("/validate", { releaseId }, ActionResult),
			approve: (body: { releaseId: string; artifactDigest: string; targetHome: string }) =>
				call("/approve", body, ActionResult),
			apply: ({ approvalId }: { approvalId: string }) => call("/apply", { approvalId }, ActionResult),
			rollback: (body: { releaseId: string; artifactDigest: string; targetHome: string }) =>
				call("/rollback", body, ActionResult),
		}),
		{ admit: admitOwner },
	);
});
