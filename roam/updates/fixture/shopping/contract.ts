// Contract version 1: the shopping app and the owner-only server facet the page calls.
import { arr, bool, int, lit, method, obj, Server, type Static, str, union } from "@earendil-works/pi-roam/v1";
import { householdPlugin } from "./plugin.ts";

/** The shopping list app. */
export const ShoppingApp = householdPlugin.app("shopping");

/** One item as the household service returns it. */
export const ShoppingItem = obj({ id: str(), text: str(), done: bool() });
export type ShoppingItem = Static<typeof ShoppingItem>;

/** A whole list at one revision. */
export const ShoppingSnapshot = obj({ revision: int({ min: 0 }), items: arr(ShoppingItem) });
export type ShoppingSnapshot = Static<typeof ShoppingSnapshot>;

/** What the server facet answers for a read or a mutation. */
export const ShoppingResult = union([
	obj({ kind: lit("ok"), snapshot: ShoppingSnapshot }),
	obj({ kind: lit("removed") }),
	obj({ kind: lit("conflict") }),
	obj({ kind: lit("unavailable") }),
]);
export type ShoppingResult = Static<typeof ShoppingResult>;

/** A strict add or check request; unknown fields are refused. */
export const ShoppingMutation = union([
	obj({ op: lit("add"), id: str(), revision: int({ min: 0 }), text: str() }),
	obj({ op: lit("check"), id: str(), revision: int({ min: 0 }), item: str() }),
]);
export type ShoppingMutation = Static<typeof ShoppingMutation>;

/** The owners' server facet: reads and mutates through the household service, never from the browser. */
export const ShoppingList = householdPlugin.remote("shopping-list", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	methods: {
		read: method(undefined, ShoppingResult),
		mutate: method(ShoppingMutation, ShoppingResult),
	},
});
