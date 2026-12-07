"use client";

// The one question every routine read in the workspace asks before it spends a request: is this document on screen?
//
// A *pane* being selected is not the same thing as the *page* being looked at. The shell keeps a visited panel mounted
// behind another tab and the owner's tab selection survives a switch away, so a panel that gated only on "is my tab the
// shown one" still reads behind a hidden document - which is exactly the hidden 5 s Tasks poll the reviews measured. The
// coordinator (`events.ts`) already treats a hidden document as `idle`, and that state change is what re-arms the fallback;
// the fallback's ticks and every load path therefore ask this module, not their own pane.

import { useSyncExternalStore } from "react";

/** Whether the browser says this document is visible. A tab that has been switched away from is not. */
export function documentVisible(): boolean {
  // `document` is absent in a non-browser rendering pass; a read there is a render, not a request, so it is allowed.
  return typeof document === "undefined" || document.visibilityState === "visible";
}

function subscribe(listener: () => void): () => void {
  document.addEventListener("visibilitychange", listener);
  return () => document.removeEventListener("visibilitychange", listener);
}

const snapshot = () => document.visibilityState === "visible";
// A static export has no server pass that can see a visibility state, and no panel has been hidden before it runs.
const serverSnapshot = () => true;

/** The same answer as `documentVisible`, as a subscription: a panel re-arms or disarms when the document changes. */
export function useDocumentVisible(): boolean {
  return useSyncExternalStore(subscribe, snapshot, serverSnapshot);
}
