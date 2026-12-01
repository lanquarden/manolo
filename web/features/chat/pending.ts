// The turn ID this browser submitted but has not had confirmed, kept across a reload exactly as the legacy workspace keeps
// it: one `{id, text}` record per owner and agent in `localStorage`, under the same key, so both UIs of one conversation
// find the same record. The Next screen never re-POSTs a turn, so this record only lets a reloaded page offer a read-only
// status check and put the owner's text back in the composer.
//
// A browser that refuses storage (private mode, a quota, a policy) degrades to in-memory behaviour: every function takes
// the outcome it can get and none of them throws.

export const PENDING_TURN_STORAGE = "manolo.pending-turn.v1";

// The relay's own identifier grammar, which is also what a turn ID, a client ID and a header value all use.
const NAME = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_TEXT = 4000;
const MAX_STORED = 16 * 1024;

export type PendingTurn = { id: string; text: string };

const storage = (): Storage | undefined => {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    return undefined;
  }
};

const usable = (store: Storage | undefined): store is Storage =>
  Boolean(store) &&
  typeof store?.getItem === "function" &&
  typeof store?.setItem === "function" &&
  typeof store?.removeItem === "function";

const scoped = (owner: string, agent: string) => NAME.test(owner) && NAME.test(agent);

// Owner and agent both name the record, because one browser can be signed into more than one conversation.
export function pendingTurnKey(owner: string, agent: string): string | undefined {
  return scoped(owner, agent) ? `${PENDING_TURN_STORAGE}.${owner}.${agent}` : undefined;
}

const valid = (value: unknown): value is PendingTurn => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const { id, text } = value as { id?: unknown; text?: unknown };
  return (
    typeof id === "string" &&
    NAME.test(id) &&
    typeof text === "string" &&
    text.length > 0 &&
    text.length <= MAX_TEXT &&
    text.trim().length > 0
  );
};

// The turn this browser still owes an answer for, or nothing. A stored value that does not name a usable turn is dropped
// rather than returned: it can only come from an older shape or a corrupted key, and it must not be mistaken for a send.
export function readPendingTurn(owner: string, agent: string): PendingTurn | undefined {
  const key = pendingTurnKey(owner, agent);
  const store = storage();
  if (!key || !usable(store)) return undefined;
  let raw: string | null;
  try {
    raw = store.getItem(key);
  } catch {
    return undefined;
  }
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_STORED) {
    clearPendingTurn(owner, agent);
    return undefined;
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    value = undefined;
  }
  if (!valid(value)) {
    clearPendingTurn(owner, agent);
    return undefined;
  }
  return { id: value.id, text: value.text };
}

// Written before the request goes out: the window this closes is the request being lost.
export function writePendingTurn(owner: string, agent: string, turn: PendingTurn): boolean {
  const key = pendingTurnKey(owner, agent);
  const store = storage();
  if (!key || !usable(store) || !valid(turn)) return false;
  try {
    store.setItem(key, JSON.stringify({ id: turn.id, text: turn.text }));
    return true;
  } catch {
    // A full or disabled store is not a failed submission: the turn still goes out, it just is not remembered.
    return false;
  }
}

// Forget the record once the relay has answered about the turn. `id` scopes the removal: another tab submitting a newer
// turn must not have its record cleared by this one finishing an older turn.
export function clearPendingTurn(owner: string, agent: string, id?: string): boolean {
  const key = pendingTurnKey(owner, agent);
  const store = storage();
  if (!key || !usable(store)) return false;
  try {
    if (id !== undefined) {
      const raw = store.getItem(key);
      if (typeof raw === "string" && raw.length > 0 && raw.length <= MAX_STORED) {
        let stored: unknown;
        try {
          stored = JSON.parse(raw);
        } catch {
          stored = undefined;
        }
        if (valid(stored) && stored.id !== id) return false;
      }
    }
    store.removeItem(key);
    return true;
  } catch {
    return false;
  }
}
