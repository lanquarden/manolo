import { admin, arr, editor, int, method, nul, obj, oneOf, type Static, str, union } from "@earendil-works/pi-roam/v1";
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

const fields = {
	question: str({ min: 1, max: 400 }),
	choices: arr(str({ min: 1, max: 64 }), { min: 2, max: 5 }),
};
const id = str({ min: 1, max: 64 });
export const Ask = obj(fields);
export const Ticket = obj({ id });
export const Response = obj({ status: oneOf("pending", "answered", "dismissed"), choice: str() });
export const Card = obj({ id, ...fields });
export type Card = Static<typeof Card>;

export const Feedback = assistant.thing("feedback", {
	version: 1,
	override: true,
	placeAtLeast: admin,
	make: { for: "people", atLeast: admin },
	// Only an invalidation counter is watched. Reading even the pending question requires a signed-in owner call.
	state: { generation: int() },
	methods: {
		ask: method(Ask, Ticket),
		readDecision: method(Ticket, Response),
		receipt: method(undefined, union([obj({ question: str(), choice: str() }), nul()])),
		pending: method(undefined, union([Card, nul()])),
		respond: method(obj({ id, index: int({ min: -1, max: 4 }) }), nul()),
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
