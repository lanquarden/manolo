// The offer author is not the responder. A fenced offer is not an answer.

import type { TaskItemChoice } from "@/features/tasks/model";

// An item id is the ledger's own 32-hex shape; anything else is not a replacement this build can name.
const REPLACEMENT_ITEM = /^[0-9a-f]{32}$/;
const WITHDRAWN = "withdrawn";

export type OfferProvenance = { choices?: readonly TaskItemChoice[]; offerAuthor?: string };

// Who offered this item, when the item is a typed offer and the pod sent its author. Absent for a plain question, for a pod
// that predates the field, and for a report whose offer carried no choices.
export function offerAuthorLabel(offer: OfferProvenance): string | undefined {
  if (!Array.isArray(offer.choices) || offer.choices.length === 0) return undefined;
  const author = offer.offerAuthor?.trim();
  return author ? `Offered by ${author}` : undefined;
}

// The one word a fenced row says. Only the ledger's own marker decides it; an unknown value is not read as either.
export function fencedLabel(supersededBy?: string): string {
  if (supersededBy === WITHDRAWN) return "Withdrawn";
  if (supersededBy !== undefined && REPLACEMENT_ITEM.test(supersededBy)) return "Replaced by a newer offer";
  return "Set aside";
}

export function offerAudienceLabel(audience?: readonly string[]): string | undefined {
  if (!Array.isArray(audience) || audience.length === 0) return undefined;
  return `Audience: ${audience.join(", ")}`;
}
