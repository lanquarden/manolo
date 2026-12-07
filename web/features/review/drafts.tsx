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
//   - the POST in flight is recorded here (`setPending`), not in a form, so the other surface showing the same item holds
//     its controls shut for as long as the request is real. That is the guard a re-render cannot drop.

import { createContext, useCallback, useContext, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { EMPTY_REVIEW, type ReviewDraft } from "@/features/review/model";

export type ReviewDraftStore = {
  // The draft for an item, or the empty review. A render-time read: it re-renders when the draft changes.
  draft: (key: string) => ReviewDraft;
  pending: (key: string) => boolean;
  // Applies a change to the current draft. The change is a function so a keystroke can never overwrite a note that was
  // added between the render it was typed in and the moment it lands.
  update: (key: string, change: (current: ReviewDraft) => ReviewDraft) => void;
  // Forgets one draft: the item's response is recorded, so its text must not be shown against the next item.
  forget: (key: string) => void;
  // Forgets every draft whose item is no longer open.
  prune: (openKeys: ReadonlySet<string>) => void;
  setPending: (key: string, pending: boolean) => void;
};

type ReviewDraftState = {
  drafts: Readonly<Record<string, ReviewDraft>>;
  pending: Readonly<Record<string, boolean>>;
};

const ReviewDraftsContext = createContext<ReviewDraftStore | null>(null);

export function ReviewDraftProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<ReviewDraftState>({ drafts: {}, pending: {} });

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
    setState((current) => {
      if (!Object.hasOwn(current.drafts, key)) return current;
      const drafts = { ...current.drafts };
      delete drafts[key];
      return { ...current, drafts };
    });
  }, []);

  const prune = useCallback((openKeys: ReadonlySet<string>) => {
    setState((current) => {
      const drafts = Object.fromEntries(
        Object.entries(current.drafts).filter(([key]) => openKeys.has(key))
      );
      if (Object.keys(drafts).length === Object.keys(current.drafts).length) return current;
      return { ...current, drafts };
    });
  }, []);

  const setPending = useCallback((key: string, pending: boolean) => {
    setState((current) => {
      if (current.pending[key] === pending) return current;
      const next = { ...current.pending };
      if (pending) next[key] = true;
      else delete next[key];
      return { ...current, pending: next };
    });
  }, []);

  const value = useMemo<ReviewDraftStore>(() => ({
    draft: (key) => state.drafts[key] ?? EMPTY_REVIEW,
    pending: (key) => state.pending[key] === true,
    update,
    forget,
    prune,
    setPending,
  }), [state, update, forget, prune, setPending]);

  return <ReviewDraftsContext.Provider value={value}>{children}</ReviewDraftsContext.Provider>;
}

export function useReviewDrafts(): ReviewDraftStore {
  const store = useContext(ReviewDraftsContext);
  if (!store) throw new Error("A review draft needs the workspace provider");
  return store;
}
