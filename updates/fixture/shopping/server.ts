// One owner per synthetic home. The browser never supplies the household identity or sees the credential.
import { readFileSync } from "node:fs";
import { defineFacet } from "@earendil-works/pi-roam/v1";
import { admitOwner, checkValue } from "@earendil-works/pi-roam/v1/server";
import { ShoppingList, type ShoppingMutation, type ShoppingResult, ShoppingSnapshot } from "./contract.ts";

export default defineFacet((host) => {
	const memberFile = process.env.MANOLO_MEMBER_FILE ?? "/pilot-member.json";
	const { url, token } = JSON.parse(readFileSync(memberFile, "utf8"));
	async function request(body?: ShoppingMutation): Promise<ShoppingResult> {
		try {
			const response = await fetch(`${url}/list`, {
				method: body ? "POST" : "GET",
				headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
				body: body && JSON.stringify(body),
				redirect: "error",
				signal: AbortSignal.timeout(2000),
			});
			if (response.status === 401 || response.status === 403) return { kind: "removed" };
			if (response.status === 409) return { kind: "conflict" };
			if (response.ok) {
				const snapshot = await response.json();
				if (!checkValue(ShoppingSnapshot, snapshot)) return { kind: "ok", snapshot };
			}
		} catch {
			// Poll again on a read failure. A lost write acknowledgement is not proof of failure.
		}
		return { kind: "unavailable" };
	}
	host.serve(ShoppingList, () => ({ read: () => request(), mutate: request }), { admit: admitOwner });
});
