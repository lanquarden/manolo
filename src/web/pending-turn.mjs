// The pending turn id (design §8 "Handoff windows": *worker commits admission, proxy dies before replying*).
//
// The browser generates the ID of the turn it submits, and admission is keyed by it, so that ID is the one thing a reload
// must not lose. Keeping it only in tab memory lost it: a reload in the middle of a submission started a *new* turn, and
// the turn the worker had already admitted was unreachable from the page that submitted it.
//
// This module is all of that state - one ID and its text, per owner and agent, in `localStorage` - and it holds no DOM, so
// the rules can be tested without a browser. Every function takes the storage object it should use, and none of them
// throws: a browser that refuses `localStorage` (private mode, a quota, a policy) degrades to today's in-memory behaviour
// rather than breaking the submit path.
export const PENDING_TURN_STORAGE = 'manolo.pending-turn.v1';
// The relay's own identifier grammar, which is also what a turn ID, a client ID and a header value all use.
const NAME = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_TEXT = 4000;
const MAX_STORED = 16 * 1024;

const usable = storage => Boolean(storage) && typeof storage.getItem === 'function' &&
  typeof storage.setItem === 'function' && typeof storage.removeItem === 'function';
const scope = (owner, agent) =>
  typeof owner === 'string' && NAME.test(owner) && typeof agent === 'string' && NAME.test(agent);

/**
 * The key a pending turn is filed under. Owner and agent both name it, because one browser can be signed into more than one
 * of them and a pending submission belongs to exactly one conversation.
 */
export function pendingTurnKey(owner, agent) {
  return scope(owner, agent) ? `${PENDING_TURN_STORAGE}.${owner}.${agent}` : undefined;
}

const valid = value =>
  value !== null && typeof value === 'object' && !Array.isArray(value) &&
  typeof value.id === 'string' && NAME.test(value.id) &&
  typeof value.text === 'string' && value.text.length > 0 && value.text.length <= MAX_TEXT && value.text.trim().length > 0;

/**
 * The turn this browser still owes an answer for, or nothing. A stored value that does not name a usable turn is dropped
 * rather than returned: it can only come from an older shape or a corrupted key, and a retry must not submit it.
 */
export function readPendingTurn(storage, owner, agent) {
  const key = pendingTurnKey(owner, agent);
  if (!key || !usable(storage)) return undefined;
  let raw;
  try {
    raw = storage.getItem(key);
  } catch {
    return undefined;
  }
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_STORED) {
    // Nothing usable, and nothing worth keeping: an empty or oversized value cannot name a turn, so it is dropped here
    // rather than left to look like a pending submission forever.
    clearPendingTurn(storage, owner, agent, undefined);
    return undefined;
  }
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    value = undefined;
  }
  if (!valid(value)) {
    clearPendingTurn(storage, owner, agent, undefined);
    return undefined;
  }
  return { id: value.id, text: value.text };
}

/** Remember the turn being submitted, before the request goes out. Returns whether the browser accepted the record. */
export function writePendingTurn(storage, owner, agent, turn) {
  const key = pendingTurnKey(owner, agent);
  if (!key || !usable(storage) || !valid(turn)) return false;
  try {
    storage.setItem(key, JSON.stringify({ id: turn.id, text: turn.text }));
    return true;
  } catch {
    // A full or disabled store is not a failed submission: the turn still goes out, it just is not remembered.
    return false;
  }
}

/**
 * Forget the pending turn once it is confirmed. `id` scopes the removal: another tab submitting a newer turn must not have
 * its record cleared by this one finishing an older turn.
 */
export function clearPendingTurn(storage, owner, agent, id) {
  const key = pendingTurnKey(owner, agent);
  if (!key || !usable(storage)) return false;
  try {
    if (id !== undefined) {
      const raw = storage.getItem(key);
      if (typeof raw === 'string' && raw.length > 0 && raw.length <= MAX_STORED) {
        let stored;
        try {
          stored = JSON.parse(raw);
        } catch {
          stored = undefined;
        }
        if (valid(stored) && stored.id !== id) return false;
      }
    }
    storage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

/**
 * A turn ID, from the browser's own generator. Web Crypto is only available in a secure context, so an absent one is
 * reported rather than replaced with something weaker: the ID is what admission is keyed by and what the owner reads back.
 */
export function newTurnId(crypto) {
  if (typeof crypto?.randomUUID !== 'function') return undefined;
  const id = crypto.randomUUID();
  return typeof id === 'string' && NAME.test(id) ? id : undefined;
}
