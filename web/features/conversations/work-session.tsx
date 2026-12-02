"use client";

// A delegated work session's own transcript, kept reachable from the Chat turn that started it. This is not a
// Conversations section: work sessions are not listed in the browser, and `/api/sessions` and its data are unchanged. The
// Chat link opens this detail, and Back returns to the list the owner came from.
import { RefreshCwIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { MarkdownText } from "@/features/chat/markdown-text";
import { requestSession, type SessionDetail } from "@/features/sessions/sessions-api";
import type { SessionSummary } from "@/features/sessions/session-list";

const STATUS_LABELS = new Map([
  ["queued", "Queued"], ["running", "Running"], ["waiting", "Waiting"], ["done", "Done"], ["failed", "Failed"],
]);

function metadata(summary: SessionSummary) {
  return <div className="flex min-w-0 flex-wrap gap-x-4 gap-y-1 text-sm text-muted-foreground">
    <span>Status: {STATUS_LABELS.get(summary.status) ?? "Unknown"}</span>
    <span className="break-words">Target: {summary.target}</span>
    {summary.blueprint ? <span className="break-words">Blueprint: {summary.blueprint}</span> : null}
  </div>;
}

export function WorkSessionTranscript({ summary, onBack }: {
  summary: SessionSummary;
  onBack: () => void;
}) {
  const [detail, setDetail] = useState<SessionDetail>({ title: summary.title, summary, rows: [], status: "Loading transcript…" });
  const request = useRef<AbortController | null>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);

  // A Chat link opens this view directly; the heading is where the keyboard starts, as the Session detail did.
  useEffect(() => { titleRef.current?.focus(); }, []);
  const load = useCallback(() => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    void requestSession(summary.id, controller.signal).then(result => {
      if (!controller.signal.aborted) setDetail(result);
    });
  }, [summary.id]);

  useEffect(() => {
    load();
    return () => request.current?.abort();
  }, [load]);

  return <>
    <p className="text-sm text-muted-foreground">
      A delegated work session, opened from Chat. These are not part of Conversations and are not listed here.
    </p>
    <h2 id="conversation-title" ref={titleRef} tabIndex={-1} data-work-session-id={summary.id}
      className="text-lg font-semibold break-words">{detail.title}</h2>
    {detail.summary ? metadata(detail.summary) : null}
    <div className="flex flex-wrap items-center justify-between gap-3">
      <p role="status" className="text-sm text-muted-foreground empty:hidden">{detail.status}</p>
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="ghost" size="sm" onClick={() => {
          setDetail(current => ({ ...current, status: "Loading transcript…" }));
          load();
        }}>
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
