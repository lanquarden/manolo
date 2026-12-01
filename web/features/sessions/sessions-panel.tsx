"use client";

import { RefreshCwIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { Button } from "@/components/ui/button";
import { MarkdownText } from "@/features/chat/markdown-text";
import type { SessionListSnapshot, SessionSummary } from "./session-list";
import { emptySessionDetail, requestSession, type SessionDetail } from "./sessions-api";

const ACTIVE_STATES = new Set(["queued", "running", "waiting"]);
const STATUS_LABELS = new Map([
  ["queued", "Queued"], ["running", "Running"], ["waiting", "Waiting"], ["done", "Done"], ["failed", "Failed"],
]);

export type SessionSelection = { summary: SessionSummary; version: number };

function metadata(summary: SessionSummary) {
  return <div className="flex min-w-0 flex-wrap gap-x-4 gap-y-1 text-sm text-muted-foreground">
    <span>Status: {STATUS_LABELS.get(summary.status) ?? "Unknown"}</span>
    <span className="break-words">Target: {summary.target}</span>
    {summary.blueprint ? <span className="break-words">Blueprint: {summary.blueprint}</span> : null}
  </div>;
}

function RefreshSessions({ disabled, onClick }: { disabled: boolean; onClick: () => void }) {
  return <Button type="button" variant="ghost" size="sm" aria-label="Refresh sessions" disabled={disabled} onClick={onClick}>
    <RefreshCwIcon aria-hidden="true" /> Refresh
  </Button>;
}

export function SessionsPanel({ list, selected, onOpen, onBack, onRefresh }: {
  list: SessionListSnapshot;
  selected: SessionSelection | null;
  onOpen: (summary: SessionSummary) => void;
  onBack: () => void;
  onRefresh: () => void;
}) {
  const [includeEnded, setIncludeEnded] = useState(false);
  const rowRefs = useRef(new Map<string, HTMLButtonElement>());
  const focusedRow = useRef<string | undefined>(undefined);
  const backTarget = useRef<string | null>(null);
  const includeEndedRef = useRef<HTMLInputElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const { sessions, error, forced, blocked } = list;

  // On open, focus the heading, even when arriving directly from Chat. On Back, an ended row may be filtered out;
  // focus the checkbox so it is straightforward to find it without changing the owner's filter for them.
  useEffect(() => {
    if (selected) {
      titleRef.current?.focus();
      return;
    }
    if (backTarget.current === null) return;
    const id = backTarget.current;
    backTarget.current = null;
    (rowRefs.current.get(id) ?? includeEndedRef.current)?.focus();
  }, [selected]);

  useEffect(() => {
    const id = focusedRow.current;
    if (id === undefined) return;
    const stillListed = (sessions ?? []).some((session) =>
      session.id === id && (includeEnded || ACTIVE_STATES.has(session.status)));
    if (stillListed) return;
    focusedRow.current = undefined;
    includeEndedRef.current?.focus();
  }, [sessions, includeEnded]);

  const visible = (sessions ?? []).filter((session) => includeEnded || ACTIVE_STATES.has(session.status));
  const message = forced ? "Loading sessions…"
    : error ? error
    : !sessions ? "Loading sessions…"
    : visible.length ? "" : includeEnded ? "No sessions yet." : "No active sessions.";

  return <div className="mx-auto flex w-full max-w-5xl flex-col gap-4 pb-4">
    <section aria-labelledby="sessions-list-heading" hidden={selected !== null} className="flex flex-col gap-3">
      <h2 id="sessions-list-heading" className="sr-only" tabIndex={-1}>Session list</h2>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <p className="max-w-prose text-sm text-muted-foreground">
          See work Manolo has started and read its transcript.
        </p>
        <RefreshSessions disabled={forced} onClick={onRefresh} />
      </div>
      <label className="inline-flex w-fit items-center gap-2 text-sm">
        <input ref={includeEndedRef} type="checkbox" className="size-4 accent-primary" checked={includeEnded}
          onChange={(event) => setIncludeEnded(event.target.checked)} />
        Include ended sessions
      </label>
      <p role="status" className="text-sm text-muted-foreground empty:hidden">{message}</p>
      <ul aria-labelledby="sessions-list-heading" className="grid list-none gap-3 p-0">
        {visible.map((session) => <li key={session.id}
          className="grid min-w-0 justify-items-start gap-1.5 rounded-lg border border-border bg-card px-4 py-3">
          <button type="button" data-session-id={session.id}
            ref={(element) => {
              if (element) rowRefs.current.set(session.id, element);
              else rowRefs.current.delete(session.id);
            }}
            onFocus={() => { focusedRow.current = session.id; }}
            onBlur={() => { if (focusedRow.current === session.id) focusedRow.current = undefined; }}
            onClick={() => onOpen(session)}
            className="max-w-full whitespace-pre-wrap break-words text-start font-medium underline-offset-4 hover:underline">
            {session.title}
          </button>
          {metadata(session)}
        </li>)}
      </ul>
    </section>
    {selected && <section aria-labelledby="session-title" className="flex flex-col gap-3">
      <Button type="button" variant="outline" size="sm" className="self-start" onClick={() => {
        backTarget.current = selected.summary.id;
        onBack();
      }}>
        Back to sessions
      </Button>
      {/* A new selection or revoked list access discards (and aborts) the previous transcript. */}
      <SessionTranscript key={`${selected.version}:${blocked}`} summary={selected.summary}
        titleRef={titleRef} blockedError={blocked ? error : ""} forced={forced} onRefresh={onRefresh} />
    </section>}
  </div>;
}

function SessionTranscript({ summary, titleRef, blockedError, forced, onRefresh }: {
  summary: SessionSummary;
  titleRef: RefObject<HTMLHeadingElement | null>;
  blockedError: string;
  forced: boolean;
  onRefresh: () => void;
}) {
  const [detail, setDetail] = useState<SessionDetail>({ title: summary.title, summary, rows: [], status: "Loading transcript…" });
  const request = useRef<AbortController | null>(null);
  const load = useCallback(() => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    void requestSession(summary.id, controller.signal).then(result => {
      if (!controller.signal.aborted) setDetail(result);
    });
  }, [summary.id]);

  useEffect(() => {
    if (blockedError) return;
    load();
    return () => request.current?.abort();
  }, [blockedError, load]);

  const shown = blockedError ? emptySessionDetail(blockedError) : detail;
  return <>
    <h2 id="session-title" ref={titleRef} tabIndex={-1} className="text-lg font-semibold">{shown.title}</h2>
    {shown.summary ? metadata(shown.summary) : null}
    <div className="flex flex-wrap items-center justify-between gap-3">
      <p role="status" className="text-sm text-muted-foreground empty:hidden">{shown.status}</p>
      <RefreshSessions disabled={forced} onClick={() => {
        onRefresh();
        if (blockedError) return;
        setDetail(current => ({ ...current, status: "Loading transcript…" }));
        load();
      }} />
    </div>
    <ol aria-label="Session transcript" className="grid list-none gap-3 p-0">
      {shown.rows.map((row, index) => <li key={index} className="min-w-0 rounded-lg border border-border bg-card px-4 py-3">
        <strong className="mb-1 block text-sm font-semibold text-muted-foreground">{row.role}</strong>
        {row.role === "assistant" ? <MarkdownText source={row.text} className="text-sm" />
          : <div className="whitespace-pre-wrap break-words text-sm">{row.text}</div>}
      </li>)}
    </ol>
  </>;
}
