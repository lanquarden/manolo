"use client";

// The one owner of Task review drafts for the workspace's lifetime.
//
// A report the owner is reviewing can be on screen in two places at once - the Inbox card and the Task detail - and the two
// used to keep their own text, so switching between them lost it. This provider is the single record, so the same item
// shows the same general note and the same numbered notes wherever it is drawn.
//
// What it is deliberately not: persistent. It lives in the page, keyed by `(taskId, itemId)` (`reviewDraftKey`), so a
// re-read of the Inbox, a closed disclosure, a tab switch or a collapsed list keep a draft, and a hard reload does not.
// Nothing is written to storage, and nothing is sent until the owner presses Submit review.
//
// Two rules the panels rely on:
//   - a draft belongs to an *open* item: `prune` is called with the keys the Inbox still lists as open, so an item closed
//     anywhere else - answered, declined, cancelled - takes its draft with it, and a new item never inherits one.
//   - the POST in flight is recorded here (`beginSending`), not in a form, so the other surface showing the same item holds
//     its controls shut for as long as the request is real. That is the guard a re-render cannot drop.
//
// The lock is an *attempt*, not a boolean, and every attempt has a token: an `epoch` (a new send after a release is a
// different attempt) and an `attemptId` that is unique for the life of the page. It also knows whether the POST it began has
// answered (`settled`). Every later step names the attempt it belongs to - `settleSending`, `endSending`, and the stamp a
// read is dispatched under - and each one is a compare-and-swap on that token: a step that names attempt A does nothing when
// attempt B now owns the item. A read may only open the item again when it was **issued after that answer** (the attempt was
// settled when the read left) **and** the attempt it names is still the one that owns the item. Without the first
// distinction a Refresh pressed during a held POST unlocked the form and the same review was posted twice; without the
// second, a *late* verification from an answered attempt released the lock of the retry that had already begun, and that
// retry and the next click both reached the ledger with the same `{ answer }`. Without the settled read, a refused POST
// whose verification never landed shut the item for the rest of the session.

import { createContext, useCallback, useContext, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { EMPTY_REVIEW, type ReviewDraft } from "@/features/review/model";

// One send of one item. `epoch` tells two attempts apart across a release, `attemptId` is the token every step of that send
// names (so a step of an older attempt can never be taken for a step of a newer one), and `settled` says the POST has
// answered - the point from which a fresh read may decide.
export type ReviewAttempt = { epoch: number; attemptId: string; settled: boolean };
// The name of one attempt: what a caller keeps between beginning a send and settling or ending it, and what a read it
// dispatches is stamped with. It is opaque - callers never read a field of it.
export type ReviewAttemptToken = Readonly<{ key: string; epoch: number; attemptId: string }>;
// What `beginSending` answers. `acquired` is false when this item already had an attempt (a POST in flight, or one whose
// verification has not landed): the caller must not post, because that would be the second write of one review.
export type ReviewAttemptClaim = Readonly<{ token: ReviewAttemptToken; acquired: boolean }>;
// Every attempt as it was when a read was dispatched. Opaque to callers: they hand it back to `endRead`.
export type ReviewReadStamp = Readonly<Record<string, ReviewAttempt>>;

export type ReviewDraftStore = {
  // The draft for an item, or the empty review. A render-time read: it re-renders when the draft changes.
  draft: (key: string) => ReviewDraft;
  // Whether a POST for this item is in flight or waiting for the read that decides. A render-time read.
  pending: (key: string) => boolean;
  // Applies a change to the current draft. The change is a function so a keystroke can never overwrite a note that was
  // added between the render it was typed in and the moment it lands.
  update: (key: string, change: (current: ReviewDraft) => ReviewDraft) => void;
  // Forgets one draft: the item's response is recorded, so its text must not be shown against the next item.
  forget: (key: string) => void;
  // Forgets every draft whose item is no longer open.
  prune: (openKeys: ReadonlySet<string>) => void;
  // The one POST for this item has begun. Atomic, and idempotent while that attempt is live: two callers cannot turn one
  // write into two attempts, and the second caller is told that it acquired nothing.
  beginSending: (key: string) => ReviewAttemptClaim;
  // That POST has answered - recorded or not - **if** `token` still names the item's attempt. From here on a read issued
  // about this item may open it again.
  settleSending: (token: ReviewAttemptToken) => void;
  // This attempt is over (the receipt landed, or the form released it) **if** `token` still names the item's attempt: a late
  // completion of an answered attempt never releases the retry that replaced it.
  endSending: (token: ReviewAttemptToken) => void;
  // What every attempt is right now, taken before a read is dispatched. `pinned` is the attempt a verification read belongs
  // to: the read then speaks for that attempt and for no newer one.
  beginRead: (pinned?: ReviewAttemptToken) => ReviewReadStamp;
  // A read has landed and was applied. It opens exactly the attempts that had settled when it was dispatched and have not
  // been replaced since, and answers which keys it opened.
  endRead: (before: ReviewReadStamp, keys: Iterable<string>) => string[];
};

type ReviewDraftState = {
  drafts: Readonly<Record<string, ReviewDraft>>;
  attempts: Readonly<Record<string, ReviewAttempt>>;
};

const NO_ATTEMPTS: Readonly<Record<string, ReviewAttempt>> = {};
const EMPTY_KEYS: string[] = [];

// The name of one attempt, unique for the life of the page. The epoch already orders attempts; this makes two attempts told
// apart by identity rather than by a number a release could reuse.
let attemptSerial = 0;
const newAttemptId = (): string => `a${(attemptSerial += 1)}`;

const ReviewDraftsContext = createContext<ReviewDraftStore | null>(null);

export function ReviewDraftProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<ReviewDraftState>({ drafts: {}, attempts: {} });
  // The attempts are also kept in a ref, because a read's stamp is taken and compared inside promise continuations: a send
  // that settles and a read that starts in the same tick (the verification read is dispatched the instant the POST answers)
  // must see each other's writes without waiting for a render.
  const attemptsRef = useRef<Readonly<Record<string, ReviewAttempt>>>(NO_ATTEMPTS);
  // A monotonically increasing epoch for the whole page, so a stamp from an attempt that already ended can never name a
  // later one that happens to reuse the same key.
  const epochRef = useRef(0);

  const applyAttempts = useCallback((next: Readonly<Record<string, ReviewAttempt>>) => {
    attemptsRef.current = next;
    setState((current) => ({ ...current, attempts: next }));
  }, []);

  // Every function below is stable for the life of the provider, because the panels call them from callbacks whose
  // identity decides whether a read runs: an inbox that re-read itself on every keystroke would be worse than no draft.
  const update = useCallback((key: string, change: (current: ReviewDraft) => ReviewDraft) => {
    setState((current) => {
      const before = current.drafts[key] ?? EMPTY_REVIEW;
      const next = change(before);
      if (next === before) return current;
      return { ...current, drafts: { ...current.drafts, [key]: next } };
    });
  }, []);

  const forget = useCallback((key: string) => {
    // A draft is forgotten when the item's response is **recorded**, and a recorded item is closed: any attempt about it is
    // moot, so this is the one place a release is keyed by the item rather than by a token.
    if (attemptsRef.current[key]) {
      const attempts = { ...attemptsRef.current };
      delete attempts[key];
      applyAttempts(attempts);
    }
    setState((current) => {
      if (!Object.hasOwn(current.drafts, key)) return current;
      const drafts = { ...current.drafts };
      delete drafts[key];
      return { ...current, drafts };
    });
  }, [applyAttempts]);

  const prune = useCallback((openKeys: ReadonlySet<string>) => {
    setState((current) => {
      const drafts = Object.fromEntries(
        Object.entries(current.drafts).filter(([key]) => openKeys.has(key))
      );
      if (Object.keys(drafts).length === Object.keys(current.drafts).length) return current;
      return { ...current, drafts };
    });
  }, []);

  const claimOf = (key: string, attempt: ReviewAttempt): ReviewAttemptClaim => ({
    token: { key, epoch: attempt.epoch, attemptId: attempt.attemptId },
    acquired: false,
  });

  const beginSending = useCallback((key: string): ReviewAttemptClaim => {
    // **The acquire is the guard, not a re-render.** A second click - from the other surface, in the same tick, through a
    // lock a read may just have opened - finds an attempt and is told so, instead of starting the same write again.
    const live = attemptsRef.current[key];
    if (live) return claimOf(key, live);
    epochRef.current += 1;
    const attempt: ReviewAttempt = { epoch: epochRef.current, attemptId: newAttemptId(), settled: false };
    applyAttempts({ ...attemptsRef.current, [key]: attempt });
    return { token: { key, epoch: attempt.epoch, attemptId: attempt.attemptId }, acquired: true };
  }, [applyAttempts]);

  // Compare-and-swap on the token: the attempt an older send names is not this send's to settle, and the attempt a *newer*
  // send names is not this one's either.
  const settleSending = useCallback((token: ReviewAttemptToken) => {
    const live = attemptsRef.current[token.key];
    if (!live || live.attemptId !== token.attemptId || live.settled) return;
    applyAttempts({ ...attemptsRef.current, [token.key]: { ...live, settled: true } });
  }, [applyAttempts]);

  const endSending = useCallback((token: ReviewAttemptToken) => {
    const live = attemptsRef.current[token.key];
    if (!live || live.attemptId !== token.attemptId) return;
    const attempts = { ...attemptsRef.current };
    delete attempts[token.key];
    applyAttempts(attempts);
  }, [applyAttempts]);

  const beginRead = useCallback((pinned?: ReviewAttemptToken): ReviewReadStamp => {
    const current = attemptsRef.current;
    if (!pinned) return current;
    const own = current[pinned.key];
    // A verification read belongs to the attempt that dispatched it. If a newer attempt now owns the item, this read says
    // nothing about it: it is stamped without that key, so its answer can open nothing there.
    if (own && own.attemptId === pinned.attemptId) return current;
    const stamp = { ...current };
    delete stamp[pinned.key];
    return stamp;
  }, []);

  const endRead = useCallback((before: ReviewReadStamp, keys: Iterable<string>): string[] => {
    const current = attemptsRef.current;
    let next: Record<string, ReviewAttempt> | undefined;
    const opened: string[] = [];
    for (const key of keys) {
      const stamped = before[key];
      const live = current[key];
      // The read has to have been issued *after* the POST answered, and it has to be asking about that same attempt: a POST
      // that began after the read was dispatched is not the read's to open, and neither is the retry that replaced an
      // attempt this read only knew as answered.
      if (!stamped || !stamped.settled || !live || live.attemptId !== stamped.attemptId) continue;
      next ??= { ...current };
      delete next[key];
      opened.push(key);
    }
    if (next) applyAttempts(next);
    return opened.length > 0 ? opened : EMPTY_KEYS;
  }, [applyAttempts]);

  const value = useMemo<ReviewDraftStore>(() => ({
    draft: (key) => state.drafts[key] ?? EMPTY_REVIEW,
    pending: (key) => state.attempts[key] !== undefined,
    update,
    forget,
    prune,
    beginSending,
    settleSending,
    endSending,
    beginRead,
    endRead,
  }), [state, update, forget, prune, beginSending, settleSending, endSending, beginRead, endRead]);

  return <ReviewDraftsContext.Provider value={value}>{children}</ReviewDraftsContext.Provider>;
}

export function useReviewDrafts(): ReviewDraftStore {
  const store = useContext(ReviewDraftsContext);
  if (!store) throw new Error("A review draft needs the workspace provider");
  return store;
}
