// The household plugin contract: shared shopping list (pilot-compatible) and private scheduling.
import { arr, bool, int, lit, method, obj, Server, type Static, str, union } from "@earendil-works/pi-roam/v1";
import { householdPlugin } from "./plugin.ts";

/** The household app (shopping list + scheduling). */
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

/** One scheduling request as this home's authenticated service view returns it. */
export const ScheduleRequestView = obj({
	id: str(),
	type: str(),
	creator: str(),
	recipients: arr(str()),
	candidates: arr(str()),
	status: str(),
	pending: arr(str()),
	declinedBy: arr(str()),
	shortlist: arr(str()),
	preference: str(),
	canRespond: bool(),
	canBook: bool(),
	isOwner: bool(),
	youResponded: bool(),
	expiresAt: int({ min: 0 }),
	contributionExpiresAt: int({ min: 0 }),
	bookingId: str(),
	bookingDate: str(),
	bookingStatus: str(),
	bookingReceiptId: str(),
	bookingReconciledAt: int({ min: 0 }),
});
export type ScheduleRequestView = Static<typeof ScheduleRequestView>;

export const SchedulingSnapshot = obj({ requests: arr(ScheduleRequestView) });
export type SchedulingSnapshot = Static<typeof SchedulingSnapshot>;

export const SchedulingResult = union([
	obj({ kind: lit("ok"), snapshot: SchedulingSnapshot }),
	obj({ kind: lit("removed") }),
	obj({ kind: lit("conflict") }),
	obj({ kind: lit("unavailable") }),
]);
export type SchedulingResult = Static<typeof SchedulingResult>;

export const ScheduleCreate = obj({
	op: lit("create"),
	id: str(),
	type: lit("common-weekends"),
	candidates: arr(str()),
	expiresAt: int({ min: 0 }),
	contributionExpiresAt: int({ min: 0 }),
});
export type ScheduleCreate = Static<typeof ScheduleCreate>;

export const ScheduleTarget = obj({ id: str(), request: str() });
export type ScheduleTarget = Static<typeof ScheduleTarget>;

export const SchedulePreference = obj({ id: str(), request: str(), date: str() });
export type SchedulePreference = Static<typeof SchedulePreference>;

export const ScheduleReconcile = obj({ id: str(), booking: str() });
export type ScheduleReconcile = Static<typeof ScheduleReconcile>;

/** The owners' scheduling facet. Home-local disclosure is applied in server.ts, never in the browser. */
export const Scheduling = householdPlugin.remote("scheduling", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	methods: {
		read: method(undefined, SchedulingResult),
		create: method(ScheduleCreate, SchedulingResult),
		share: method(ScheduleTarget, SchedulingResult),
		decline: method(ScheduleTarget, SchedulingResult),
		prefer: method(SchedulePreference, SchedulingResult),
		book: method(SchedulePreference, SchedulingResult),
		reconcile: method(ScheduleReconcile, SchedulingResult),
	},
});
