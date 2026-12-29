import { opt, int, obj, oneOf, type Static, str } from "@earendil-works/pi-roam/v1";
export const cadence = oneOf("once", "daily", "weekly");
export const proposalFields = {
	title: str({ min: 1, max: 100 }),
	brief: str({ min: 1, max: 8000 }),
	project: str({ max: 100 }),
	provider: str({ max: 200 }),
	model: str({ max: 200 }),
	when: int({ min: 0, max: 253402300799999 }),
	repeat: cadence,
};
export const ProposalInput = obj(proposalFields);
export type ProposalInput = Static<typeof ProposalInput>;
export const Proposal = obj({ ...proposalFields, context: opt(str({ max: 2000 })), id: str() });
export type Proposal = Static<typeof Proposal>;
