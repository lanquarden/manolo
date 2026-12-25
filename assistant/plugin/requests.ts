import { admin, opt, arr, editor, int, method, nul, obj, oneOf, type Static, str, union } from "@earendil-works/pi-roam/v1";
import { ProposalInput } from "./proposal.ts";
import { assistant } from "./plugin.ts";

export const labels = assistant.messages(
	{
		en: {
			app: "Manolo",
			coordinate: "Manolo orchestration",
			report: "Task reports",
			title: "Manolo feedback",
			ask: "Ask for feedback",
			respond: "Respond to feedback",
		},
	},
	"feedback-labels",
);

// Shared with the v2 receipt producer; unknown outcomes stay visible for intervention.
export const prepared = (count: number) => `Prepared ${count} for review on Today. Only Approve & Build starts a task.`;
export const alreadyResolved = "Request already resolved. Check existing handoffs or ask Manolo for a new request.";
const maxBatch = 12;
const resolved = new Set([alreadyResolved, ...Array.from({ length: maxBatch }, (_, i) => prepared(i + 1)), ...Array.from({ length: maxBatch }, (_, i) => `Prepared ${i+1} for review on Today. Only Run now starts a task.`)]);
export function needsFollowUp(result?: string) {
	return !!result && !resolved.has(result);
}
const link = obj({
	requestId: str({ min: 1, max: 100 }),
	// Aligned by choice index; an empty batch needs clarification.
	batches: arr(arr(ProposalInput, { max: maxBatch }), { min: 2, max: 5 }),
});
const fields = {
	handoff: opt(link),
	question: str({ min: 1, max: 400 }),
	choices: arr(str({ min: 1, max: 64 }), { min: 2, max: 5 }),
};
const id = str({ min: 1, max: 64 });
export const Ask = obj(fields);
export const Ticket = obj({ id });
export const Response = obj({ status: oneOf("pending", "answered", "dismissed"), choice: str(), source: opt(oneOf("owner-custom")) });
export const Card = obj({ id, ...fields });
export type Card = Static<typeof Card>;

export const Feedback = assistant.thing("feedback", {
	version: 2,
	override: true,
	placeAtLeast: admin,
	make: { for: "people", atLeast: admin },
	// Only an invalidation counter is watched. Reading even the pending question requires a signed-in owner call.
	state: { generation: int() },
	methods: {
		ask: method(Ask, Ticket),
		readDecision: method(Ticket, Response),
		receipt: method(undefined, union([obj({ question: str(), choice: str(), result: opt(str()) }), nul()])),
		pending: method(undefined, union([Card, nul()])),
		respond: method(obj({ id, index: int({ min: -1, max: 4 }), custom: opt(str({ min: 1, max: 400 })) }), nul()),
	},
	ticks: {
		askFeedback: { for: "agents", atLeast: editor, label: labels.message("ask"), gives: ["ask", "readDecision"] },
		respondFeedback: {
			for: "people",
			atLeast: admin,
			label: labels.message("respond"),
			gives: ["generation", "pending", "receipt", "respond"],
		},
	},
});
