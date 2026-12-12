"use client";

// A delegated work session's own transcript, kept reachable from the Chat turn that started it and from its own
// `/?session=<id>` link. This is not a Conversations section: work sessions are not listed in the browser, and
// `/api/sessions` and its data are unchanged. The shell owns the link; this detail reads the same authorized route a press
// always did, and Back returns to the list behind it.
import { RefreshCwIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Button } from "@/components/ui/button";
import { MarkdownText } from "@/features/chat/markdown-text";
import { requestSession, type SessionDetail } from "@/features/sessions/sessions-api";
import type { SessionSummary } from "@/features/sessions/session-list";
import { useDocumentVisible } from "@/features/workspace/visibility";
import {
  SIGN_IN_EXPIRED,
  signInExpired,
  streamDenied,
  subscribeSignInExpired,
  subscribeStreamDenied,
} from "@/lib/workspace-api";

const STATUS_LABELS = new Map([
  ["queued", "Queued"], ["running", "Running"], ["waiting", "Waiting"], ["done", "Done"], ["failed", "Failed"],
]);

// A static export has no server pass that could have seen a session end or stream denial.
const notEnded = () => false;

function metadata(summary: SessionSummary) {
  return <div className="flex min-w-0 flex-wrap gap-x-4 gap-y-1 text-sm text-muted-foreground">
    <span>Status: {STATUS_LABELS.get(summary.status) ?? "Unknown"}</span>
    <span className="break-words">Target: {summary.target}</span>
    {summary.blueprint ? <span className="break-words">Blueprint: {summary.blueprint}</span> : null}
  </div>;
}

export function WorkSessionTranscript({ sessionId, initial, active, onBack }: {
  sessionId: string;
  /** The summary the shell already holds, when the Chat list had it; the read is still the authority on all of it. */
  initial?: SessionSummary;
  /** Whether the Conversations tab is on screen: a return to it re-reads, because access can end while it was elsewhere. */
  active: boolean;
  onBack: () => void;
}) {
  // Until the read answers, the heading names the surface rather than claiming a title from an address that carries only an
  // ID. A press from Chat usually has the summary already, so the title does not flash a placeholder.
  const [detail, setDetail] = useState<SessionDetail>(initial
    ? { title: initial.title, summary: initial, rows: [], status: "Loading transcript…" }
    : { title: "Work session", summary: null, rows: [], status: "Loading transcript…" });
  const request = useRef<AbortController | null>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  // The summary the shell already holds, kept current without making a re-read depend on the list object staying identical.
  // Only a read may supply a transcript, so this is all the pane can show while one is in flight.
  const known = useRef(initial);
  useEffect(() => { known.current = initial; }, [initial]);

  const documentVisible = useDocumentVisible();
  const expired = useSyncExternalStore(subscribeSignInExpired, signInExpired, notEnded);
  const denied = useSyncExternalStore(subscribeStreamDenied, streamDenied, notEnded);
  const ended = expired || denied;
  const shown = active && documentVisible && !ended;

  const baselineTitle = ended ? "Work session" : (initial?.title ?? "Work session");
  const baselineSummary = ended ? null : (initial ?? null);
  const baselineStatus = ended
    ? (expired ? SIGN_IN_EXPIRED : "Sign in as an owner and try again.")
    : "Loading transcript…";
  // Dropped during render rather than only in an effect: a hidden pane (another tab or a hidden browser document) or an
  // ended session must never keep transcript rows or detail-supplied metadata in the DOM, and returning to it must never
  // paint stale rows for even a single commit frame.
  if (
    !shown &&
    (detail.rows.length > 0 ||
      detail.summary !== baselineSummary ||
      detail.title !== baselineTitle ||
      detail.status !== baselineStatus)
  ) {
    setDetail({
      title: baselineTitle,
      summary: baselineSummary,
      rows: [],
      status: baselineStatus,
    });
  }

  // A Chat link or a direct link opens this view directly; the heading is where the keyboard starts, as the Session detail
  // did.
  useEffect(() => { titleRef.current?.focus(); }, []);
  const load = useCallback((revalidate = false) => {
    if (signInExpired() || streamDenied()) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    // Returning to the tab or document asks whether this owner may still read the session, and an answer that has not arrived
    // is not an answer. Nothing the earlier read returned stays on screen while that question is open: a transcript still
    // drawn would claim an authorization the owner may no longer have, and the new read may refuse exactly that. The heading
    // and summary are the shell's own list entry, not the detail read's answer, so they stay.
    if (revalidate) setDetail({
      title: known.current?.title ?? "Work session",
      summary: known.current ?? null,
      rows: [],
      status: "Loading transcript…",
    });
    void requestSession(sessionId, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      if (signInExpired() || streamDenied()) return;
      // A failed read leaves the same neutral heading: its own "Session" would replace the surface's name with a word this
      // pane does not use, and the status line already carries the answer.
      setDetail(result.summary === null ? { ...result, title: "Work session" } : result);
    });
  }, [sessionId]);

  // The read follows both the tab and the browser document, and stops when the session ends. A transcript read before the
  // owner left or hid the document is not evidence the session is still this conversation's to read, so returning re-reads
  // the session it shows. The answer replaces what the earlier read left: a refused or gone session draws no rows, because a
  // transcript left on screen would claim an authorization the owner may no longer have.
  useEffect(() => {
    if (!shown) return;
    load(true);
    return () => request.current?.abort();
  }, [load, shown]);

  return <>
    <p className="text-sm text-muted-foreground">
      A delegated work session, opened from Chat or its own link. These are not part of Conversations and are not listed here.
    </p>
    <h2 id="conversation-title" ref={titleRef} tabIndex={-1} data-work-session-id={sessionId}
      className="text-lg font-semibold break-words">{detail.title}</h2>
    {detail.summary ? metadata(detail.summary) : null}
    <div className="flex flex-wrap items-center justify-between gap-3">
      <p role="status" className="text-sm text-muted-foreground empty:hidden">{detail.status}</p>
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="ghost" size="sm" disabled={ended} onClick={() => load(true)}>
          <RefreshCwIcon aria-hidden="true" /> Refresh
        </Button>
        <Button type="button" variant="outline" size="sm" onClick={onBack}>Back to conversations</Button>
      </div>
    </div>
    <ol aria-label="Work session transcript" className="grid list-none gap-3 p-0">
      {detail.rows.map((row, index) => <li key={index} className="min-w-0 rounded-lg border border-border bg-card px-4 py-3">
        <strong className="mb-1 block text-sm font-semibold text-muted-foreground">{row.role}</strong>
        {row.role === "assistant" ? <MarkdownText source={row.text} className="text-sm" />
          : <div className="whitespace-pre-wrap break-words text-sm">{row.text}</div>}
      </li>)}
    </ol>
  </>;
}
