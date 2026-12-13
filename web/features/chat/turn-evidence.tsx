"use client";

// The optional inspection on one finished Conversation turn: its own execution evidence, fetched once when the owner opens
// the disclosure and never before. It is a native `<details>`, so it is reachable by keyboard and announced as a
// disclosure; the body is the Task detail's own `ExecutionEvidenceBody`, so the two surfaces cannot disagree about a
// composition, a reading or a budget.
//
// What it reads: nothing until the disclosure is opened. One open is one read of `GET /api/turns/:id?evidence=1` - the
// turn's own authorized detail, addressed by the exact ID the row holds. No timer, no poll, no prefetch, and no second
// route. Closing it aborts a read in flight and drops the result, so the pane never keeps a reading it no longer stands
// behind; reopening asks again, which is also what notices a revoked session.
//
// Hiding it is the same fact as closing it. A pane is not a page: the shell keeps a visited panel mounted behind another tab,
// and the document itself can be switched away from, so the disclosure asks about both and drops what it holds the moment
// either is hidden - before the next visible render, not in an effect that would paint it once more. Returning to it is a
// fresh open: the reading it made while nobody was looking is gone, and only a new authorized answer can replace it.
//
// What it shows: when the read answers, the same digests, attempt facts and budget the Task detail draws. When it is
// refused, one sentence and nothing else - an error, a missing turn or an ended sign-in fails closed rather than leaving a
// previous reading on screen. It grants no access of its own: the relay asserts the owner and the worker scopes the turn.

import { ChevronRight } from "lucide-react";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { request, TURNS_PATH } from "@/features/chat/api";
import {
  NO_TURN_EVIDENCE,
  parseTurnEvidence,
  turnEvidenceFailure,
  turnEvidenceLabel,
  TURN_EVIDENCE_QUERY,
  type TurnEvidenceRead,
} from "@/features/chat/evidence";
import { ExecutionEvidenceBody } from "@/features/tasks/execution-evidence";
import { useDocumentVisible } from "@/features/workspace/visibility";
import {
  signInExpired,
  streamDenied,
  subscribeSignInExpired,
  subscribeStreamDenied,
} from "@/lib/workspace-api";

const SOURCE = "Read from this turn's own authorized detail, on demand. Only the owner of this agent receives it, and a " +
  "field the record does not carry is unmeasured rather than zero.";

const REFUSAL_FOOTER = "Nothing from another turn, another conversation or an earlier read is shown in its place.";

// A static export has no server pass that could have seen a session end or stream denial.
const notEnded = () => false;

export function TurnEvidence({ turnId, visible }: { turnId: string; visible: boolean }) {
  const [read, setRead] = useState<TurnEvidenceRead>(NO_TURN_EVIDENCE);
  const pane = useRef<HTMLDetailsElement | null>(null);
  const reading = useRef<AbortController | null>(null);
  // Set in the microtask where this disclosure's own read catches a failure, so a concurrent session-end effect cannot
  // cancel or clear the refusal before React commits it.
  const refusedSelf = useRef(false);
  // The reading this component is currently willing to show. A reply that belongs to an older read is dropped even if the
  // abort did not win the race, so a fast close and reopen cannot paint the first answer.
  const generation = useRef(0);
  // The owner's tab selection survives a switch away, so a pane that asked only about its own panel still held a reading
  // behind a hidden document. The panel is told by the shell and the document by the browser, and hiding either one hides
  // this disclosure.
  const documentShown = useDocumentVisible();
  const expired = useSyncExternalStore(subscribeSignInExpired, signInExpired, notEnded);
  const denied = useSyncExternalStore(subscribeStreamDenied, streamDenied, notEnded);
  const ended = expired || denied;
  const hidden = !visible || !documentShown;
  // Dropped during this render rather than from an effect, so the hidden pane cannot paint a reading it no longer stands
  // behind for one frame - the same "adjust state when what it shows changes" rule the Task execution pane keeps. When the
  // session ended or the stream was refused, an already-loaded reading is dropped while an explicit refusal (or an in-flight
  // read whose own 401/403 refusal is settling on the next microtask) settles cleanly.
  if (hidden && read.status !== "idle") setRead(NO_TURN_EVIDENCE);
  else if (ended && read.status === "ready") setRead(NO_TURN_EVIDENCE);

  // The request this disclosure owns is let go: its answer is no longer the one this pane will show, whether it finished or
  // not. No state here - the render above already dropped the reading it belonged to.
  const discard = useCallback(() => {
    generation.current += 1;
    refusedSelf.current = false;
    reading.current?.abort();
    reading.current = null;
  }, []);

  const drop = useCallback(() => {
    discard();
    setRead(NO_TURN_EVIDENCE);
  }, [discard]);

  const load = useCallback(() => {
    if (hidden || ended || reading.current) return;
    const mine = (generation.current += 1);
    refusedSelf.current = false;
    const next = new AbortController();
    reading.current = next;
    setRead({ status: "loading" });
    void (async () => {
      try {
        const body = await request<unknown>(`${TURNS_PATH}/${encodeURIComponent(turnId)}${TURN_EVIDENCE_QUERY}`, {
          signal: next.signal,
        });
        if (generation.current !== mine || next.signal.aborted) return;
        if (signInExpired() || streamDenied()) {
          if (pane.current) pane.current.open = false;
          setRead(NO_TURN_EVIDENCE);
          return;
        }
        setRead(parseTurnEvidence(body));
      } catch (error) {
        if (generation.current !== mine || next.signal.aborted) return;
        refusedSelf.current = true;
        setRead({ status: "refused", note: turnEvidenceFailure(error) });
      } finally {
        if (reading.current === next) reading.current = null;
      }
    })();
  }, [ended, hidden, turnId]);

  // Off screen or after session end, the disclosure closes: any read it owns is aborted and its answer dropped, and the
  // native `<details>` is closed so returning offers a fresh open instead of an open pane with nothing behind it. An explicit
  // refusal rendered by this disclosure's own failing read stays open so the owner sees why it was refused.
  useEffect(() => {
    if (hidden) {
      if (pane.current) pane.current.open = false;
      discard();
      return;
    }
    if (!ended || read.status === "refused") return;
    if (read.status === "loading") {
      // Wait past the microtask turn so a failing read on this disclosure can record its refusal before unrelated in-flight
      // reads are aborted and cleared.
      const timer = setTimeout(() => {
        if (refusedSelf.current) return;
        if (pane.current) pane.current.open = false;
        drop();
      }, 0);
      return () => clearTimeout(timer);
    }
    if (pane.current) pane.current.open = false;
    discard();
  }, [discard, drop, ended, hidden, read.status]);

  // Leaving the panel, switching turns or signing out unmounts this disclosure; the read it owns must not outlive it.
  useEffect(() => () => discard(), [discard]);

  return (
    <details
      className="group/turn-evidence min-w-0 rounded-lg border bg-background"
      data-turn-evidence={turnId}
      data-turn-evidence-state={read.status}
      ref={pane}
      onToggle={(event) => {
        if (event.currentTarget.open) {
          if (hidden || ended) {
            if (read.status !== "refused") event.currentTarget.open = false;
            return;
          }
          load();
        } else {
          drop();
        }
      }}
    >
      <summary className="flex min-h-8 cursor-pointer list-none flex-wrap items-center gap-x-2 gap-y-0.5 rounded-lg px-2 py-1.5 text-xs outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 max-[47rem]:min-h-[44px] [&::-webkit-details-marker]:hidden">
        <ChevronRight
          aria-hidden="true"
          className="size-3 shrink-0 text-muted-foreground transition-transform group-open/turn-evidence:rotate-90"
        />
        <span className="font-medium">Evidence</span>
        <span aria-hidden="true" className="text-muted-foreground">·</span>
        <span className="min-w-0 truncate text-muted-foreground">
          {turnEvidenceLabel(read)}
        </span>
      </summary>
      <div className="border-t px-2 py-2 text-sm">
        {read.status === "ready" ? (
          <ExecutionEvidenceBody evidence={read.evidence} source={SOURCE} />
        ) : read.status === "refused" ? (
          <div className="flex flex-col gap-1" data-turn-evidence-refusal="true" role="status">
            <p className="break-words">{read.note}</p>
            <p className="break-words text-xs text-muted-foreground">{REFUSAL_FOOTER}</p>
          </div>
        ) : (
          <p className="text-muted-foreground">
            {read.status === "loading" ? "Reading this turn's evidence…" : "Open to read this turn's evidence."}
          </p>
        )}
      </div>
    </details>
  );
}
