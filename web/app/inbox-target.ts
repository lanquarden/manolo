// The workspace's one link into the Inbox: `/?inbox=<cardKey>`, where the value is the key the Inbox already mints for a row
// (`cardKey` in `features/inbox/model.ts`):
//
//   `/?inbox=task:<itemId>`  one Task's Inbox item (32 hex, the ledger's own item ID, which is the card key)
//   `/?inbox=chat:<id>`      one Chat question (the question store's ID)
//
// The URL carries a **key**, never a card: this module decides only whether the value is one of those two shapes, and the
// Inbox decides whether it holds a row with that key - a linked row that is gone is reported as not available rather than
// reconstructed from the address bar.
//
// Parsed here, in the app shell, because the tab the owner is on is shell state: a panel that read `location` would be a
// second owner of the same navigation.

export const INBOX_PARAM = "inbox";

// The two shapes a card key can have. Strict on purpose: a Task item's ID is a ledger ID, and a Chat question's is the
// question store's own (a hex digest today, but never something that is not a plain ID).
const CARD_KEY = /^(?:task:[0-9a-f]{32}|chat:[A-Za-z0-9._-]{1,128})$/;

// The key a location names, or `undefined` when it names nothing this build can open. A malformed value is not a link -
// opening the Inbox for it would claim the address bar said something it did not.
export function inboxKey(search: string): string | undefined {
  const value = new URLSearchParams(search).get(INBOX_PARAM);
  return value !== null && CARD_KEY.test(value) ? value : undefined;
}

// Whether a sender's request names a card key: the same shape a location has to name to be a link at all.
export function isInboxKey(value: unknown): value is string {
  return typeof value === "string" && CARD_KEY.test(value);
}

// The one thing a location cannot say: "this is the same link again". A repeat press pushes a location that is bit-identical
// to the one the shell has already answered, so the navigation carries no change - and the entry cannot carry it either: this
// app router reloads the page for a history entry it did not write itself (`__NA`), so a mark on a pushed state would turn a
// repeat press into a full page load. A sender says it in the document instead:
//
//   dispatchEvent(new CustomEvent(INBOX_LINK_EVENT, { detail: { key } }));
//
// The shell answers it by opening the Inbox on that key, whether or not the address already names it. A history event that
// merely keeps an old `?inbox=` in the address bar is not this (see `isInboxKey`).
export const INBOX_LINK_EVENT = "manolo:inbox-link";

// The key a sender asked for, or `undefined` when the request names nothing this build can open.
export function inboxLinkRequest(detail: unknown): string | undefined {
  const key = typeof detail === "object" && detail !== null ? (detail as { key?: unknown }).key : undefined;
  return isInboxKey(key) ? key : undefined;
}
