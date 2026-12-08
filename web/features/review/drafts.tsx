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
// The lock is an *attempt*, not a boolean. It has an epoch (a new send after an unlock is a different attempt) and it knows
// whether the POST it began has answered (`settled`). A read may only open the item again when it was **issued after that
// answer** and the attempt it names is still the current one (`beginRead` / `endRead`): a read that was already in flight
// when the POST left carries the server's state from before the write, and a read that lands while the POST is still in
// flight knows nothing about it. Without that distinction a Refresh pressed during a held POST unlocked the form and the
// same review was posted twice; without the settled read, a refused POST whose verification never landed shut the item for
// the rest of the session.

import { createContext, useCallback, useContext, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { EMPTY_REVIEW, type ReviewDraft } from "@/features/review/model";

// One send of one item. `epoch` tells two attempts apart across a release (a read that was issued against the first must
// never open the second), and `settled` says the POST has answered - the point from which a fresh read may decide.
export type ReviewAttempt = { epoch: number; settled: boolean };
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
  // The one POST for this item has begun. Idempotent while that attempt is live: two callers cannot turn one write into two
  // attempts.
  beginSending: (key: string) => void;
  // That POST has answered - recorded or not. From here on a read issued about this item may open it again.
  settleSending: (key: string) => void;
  // This attempt is over (the receipt landed, or the form released it): the item is answerable again.
  endSending: (key: string) => void;
  // What every attempt is right now, taken before a read is dispatched.
  beginRead: () => ReviewReadStamp;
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

  const beginSending = useCallback((key: string) => {
    if (attemptsRef.current[key]) return;
    epochRef.current += 1;
    applyAttempts({ ...attemptsRef.current, [key]: { epoch: epochRef.current, settled: false } });
  }, [applyAttempts]);

  const settleSending = useCallback((key: string) => {
    const live = attemptsRef.current[key];
    if (!live || live.settled) return;
    applyAttempts({ ...attemptsRef.current, [key]: { ...live, settled: true } });
  }, [applyAttempts]);

  const endSending = useCallback((key: string) => {
    if (!attemptsRef.current[key]) return;
    const attempts = { ...attemptsRef.current };
    delete attempts[key];
    applyAttempts(attempts);
  }, [applyAttempts]);

  const beginRead = useCallback((): ReviewReadStamp => attemptsRef.current, []);

  const endRead = useCallback((before: ReviewReadStamp, keys: Iterable<string>): string[] => {
    const current = attemptsRef.current;
    let next: Record<string, ReviewAttempt> | undefined;
    const opened: string[] = [];
    for (const key of keys) {
      const stamped = before[key];
      const live = current[key];
      // The read has to have been issued *after* the POST answered, and it has to be asking about that same attempt: a POST
      // that began after the read was dispatched is not the read's to open.
      if (!stamped || !stamped.settled || !live || live.epoch !== stamped.epoch) continue;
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
