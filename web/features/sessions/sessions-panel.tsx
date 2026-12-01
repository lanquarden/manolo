"use client";

import { RefreshCwIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { MarkdownText } from "@/features/chat/markdown-text";
import { WorkspaceRequestError, workspaceRequest } from "@/lib/workspace-api";

// Root-relative on purpose: the page's basePath moves the UI, never the relay's API. The relay answers
// `/api/sessions` and `/api/sessions/<id>` from the owner assertion it derived at sign-in (`src/relay.mjs`), so an owner
// can only ever read their own agent's work sessions.
const SESSIONS_PATH = "/api/sessions";
// A work-session ID is one URL path segment, exactly the shape the relay accepts before it encodes it into the worker path.
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;
// The states that still represent work in progress. "Include ended sessions" is the only switch, as in the legacy
// explorer, and `done`/`failed` are the ended states.
const ACTIVE_STATES = new Set(["queued", "running", "waiting"]);
const STATUS_LABELS: Record<string, string> = {
  queued: "Queued",
  running: "Running",
  waiting: "Waiting",
  done: "Done",
  failed: "Failed",
};
// Read errors this panel treats as "this relay will not answer Sessions at all", as opposed to one failed read.
const UNAVAILABLE_STATUSES = [404, 405, 501];

type SessionSummary = {
  id: string;
  status: string;
  title: string;
  target: string;
  blueprint?: string;
};

type TranscriptRow = { role: string; text: string };

// `title` is what the heading renders, which is not always the summary's title: a read that fails resets the heading to
// "Session" and drops the metadata, as the legacy `clearSessionDetail` does. The session's ID lives outside this object
// (`detailId`) because it survives a clear, so Refresh still reads the session the owner opened.
type SessionDetail = {
  title: string;
  summary: SessionSummary | null;
  rows: TranscriptRow[];
  status: string;
};

type ListOutcome = { sessions: SessionSummary[] } | { failure: unknown };
type DetailOutcome = { summary: SessionSummary; rows: TranscriptRow[] } | { failure: unknown };

function statusOf(error: unknown): number | undefined {
  return error instanceof WorkspaceRequestError ? error.status : undefined;
}

function failure(error: unknown): string {
  if (error instanceof DOMException && error.name === "TimeoutError") return "The request timed out.";
  const status = statusOf(error);
  if (status !== undefined) return `Request failed (${status}).`;
  return "Could not complete the request.";
}

// The legacy explorer's three readings of a failed session read, kept separate because they mean different things: the
// session is gone, this owner may not see it, or the read itself failed and retrying may work.
function detailFailure(error: unknown): string {
  const status = statusOf(error);
  if (status === 404) return "This session is no longer available.";
  if (status === 401 || status === 403) return "Sign in as an owner and try again.";
  return `${failure(error)} Use “Refresh sessions” to try again.`;
}

function listFailure(error: unknown): { message: string; blocked: boolean } {
  const status = statusOf(error);
  const unavailable = status !== undefined && UNAVAILABLE_STATUSES.includes(status);
  const denied = status === 401 || status === 403;
  return {
    message: unavailable ? "Sessions are not available on this relay."
      : denied ? "Sign in as an owner and try again."
      : `${failure(error)} Use “Refresh sessions” to try again.`,
    blocked: unavailable || denied,
  };
}

// The relay already bounds a row to an ID, a status, a short title, `target: "pod"` and an optional
// `blueprint: { id, revision }`. This keeps the two display fallbacks the legacy explorer applies and refuses a row it
// could not turn into a link, which is the same thing the legacy `sessionSummary` throws on.
function toSummary(value: unknown): SessionSummary {
  const row = value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
  if (!row || typeof row.id !== "string" || !SESSION_ID.test(row.id)) {
    throw new Error("Unexpected session response.");
  }
  const blueprint = row.blueprint && typeof row.blueprint === "object"
    ? (row.blueprint as { id?: unknown }).id : undefined;
  return {
    id: row.id,
    status: typeof row.status === "string" ? row.status : "",
    title: typeof row.title === "string" && row.title.trim() ? row.title : "Untitled session",
    target: typeof row.target === "string" && row.target.trim() ? row.target : "Not assigned",
    ...(typeof blueprint === "string" && { blueprint }),
  };
}

function toTranscript(value: unknown): TranscriptRow[] {
  if (!Array.isArray(value)) throw new Error("Unexpected session response.");
  return value.map((entry) => {
    const row = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : undefined;
    if (!row || typeof row.role !== "string" || typeof row.text !== "string") {
      throw new Error("Unexpected session response.");
    }
    return { role: row.role, text: row.text };
  });
}

// Both reads are module-level and touch no React state: they resolve to an outcome, and the component applies that
// outcome. A mount effect can therefore start a read without setting state synchronously in its own body.
async function requestSessions(signal: AbortSignal): Promise<ListOutcome> {
  try {
    const payload = await workspaceRequest<{ sessions?: unknown }>(SESSIONS_PATH, { signal });
    if (!Array.isArray(payload?.sessions)) throw new Error("Unexpected sessions response.");
    return { sessions: payload.sessions.map(toSummary) };
  } catch (error) {
    return { failure: error };
  }
}

async function requestSession(id: string, signal: AbortSignal): Promise<DetailOutcome> {
  try {
    const payload = await workspaceRequest<{ session?: unknown }>(
      `${SESSIONS_PATH}/${encodeURIComponent(id)}`,
      { signal }
    );
    const summary = toSummary(payload?.session);
    if (summary.id !== id) throw new Error("Unexpected session ID");
    return { summary, rows: toTranscript((payload.session as { transcript?: unknown }).transcript) };
  } catch (error) {
    return { failure: error };
  }
}

function metadata(summary: SessionSummary) {
  return <div className="flex min-w-0 flex-wrap gap-x-4 gap-y-1 text-sm text-muted-foreground">
    <span>Status: {STATUS_LABELS[summary.status] ?? "Unknown"}</span>
    <span className="break-words">Target: {summary.target}</span>
    {summary.blueprint ? <span className="break-words">Blueprint: {summary.blueprint}</span> : null}
  </div>;
}

export function SessionsPanel() {
  // `undefined` is "nothing read yet", which is what makes the first load show its own status line.
  const [sessions, setSessions] = useState<SessionSummary[]>();
  const [listError, setListError] = useState("");
  // A read is in flight from the first render until the mount read settles, so Refresh starts disabled.
  const [listLoading, setListLoading] = useState(true);
  const [forcedList, setForcedList] = useState(false);
  const [includeEnded, setIncludeEnded] = useState(false);
  const [detailId, setDetailId] = useState<string | null>(null);
  const [detail, setDetail] = useState<SessionDetail | null>(null);
  const listRequest = useRef<AbortController | null>(null);
  const detailRequest = useRef<AbortController | null>(null);
  // The session a read may still write. Every read takes the next number, and Back, a blocked list read or a newer read
  // makes an older response stale, so a transcript that arrives late can never reopen a session the owner left.
  const detailToken = useRef(0);
  const rowRefs = useRef(new Map<string, HTMLButtonElement>());
  // Which row had focus, tracked before a refresh replaces the list: React removes a vanished row and focus with it, and
  // the legacy list moves focus to the filter checkbox in that case instead of dropping it on `<body>`.
  const focusedRow = useRef<string | undefined>(undefined);
  // The row Back should return to, once the list is on screen again.
  const backTarget = useRef<string | null>(null);
  const includeEndedRef = useRef<HTMLInputElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);

  const applyListOutcome = useCallback((outcome: ListOutcome, signal: AbortSignal) => {
    if (signal.aborted) return;
    setListLoading(false);
    setForcedList(false);
    if ("sessions" in outcome) {
      setSessions(outcome.sessions);
      setListError("");
      return;
    }
    const { message, blocked } = listFailure(outcome.failure);
    setListError(message);
    if (!blocked) return;
    // A relay that will not answer Sessions at all has nothing behind the detail either, so an open session is cleared
    // to the same message rather than left showing a transcript that can no longer be refreshed.
    setSessions(undefined);
    detailToken.current += 1;
    detailRequest.current?.abort();
    setDetail((current) => (current === null ? current : { title: "Session", summary: null, rows: [], status: message }));
  }, []);

  const applyDetailOutcome = useCallback((outcome: DetailOutcome, token: number, signal: AbortSignal) => {
    // The signal stops the network work; the token decides whether the answer may still be written.
    if (signal.aborted || token !== detailToken.current) return;
    if ("summary" in outcome) {
      // A transcript read that failed leaves the session open: Back still returns to the list, and Refresh retries it.
      setDetail({
        title: outcome.summary.title,
        summary: outcome.summary,
        rows: outcome.rows,
        status: outcome.rows.length ? "" : "No transcript yet.",
      });
      return;
    }
    setDetail({ title: "Session", summary: null, rows: [], status: detailFailure(outcome.failure) });
  }, []);

  // The list read on mount. Back and a blocked read abort it; a newer read supersedes it by aborting the older one.
  useEffect(() => {
    const controller = new AbortController();
    listRequest.current = controller;
    void requestSessions(controller.signal).then((outcome) => applyListOutcome(outcome, controller.signal));
    return () => {
      controller.abort();
      detailRequest.current?.abort();
    };
  }, [applyListOutcome]);

  // Opening a session reads it once; Back (or another session) aborts this read and bumps the token.
  useEffect(() => {
    if (detailId === null) return;
    const controller = new AbortController();
    detailRequest.current = controller;
    const token = detailToken.current + 1;
    detailToken.current = token;
    void requestSession(detailId, controller.signal)
      .then((outcome) => applyDetailOutcome(outcome, token, controller.signal));
    return () => controller.abort();
  }, [detailId, applyDetailOutcome]);

  // Opening a session puts focus on its heading, as the legacy explorer does before the transcript arrives.
  useEffect(() => {
    if (detailId !== null) titleRef.current?.focus();
  }, [detailId]);

  // Back returns focus to the row the owner came from, or to the filter when that row is no longer in the list.
  useEffect(() => {
    if (detail !== null || backTarget.current === null) return;
    const id = backTarget.current;
    backTarget.current = null;
    (rowRefs.current.get(id) ?? includeEndedRef.current)?.focus();
  }, [detail]);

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
  const emptyMessage = includeEnded ? "No sessions yet." : "No active sessions.";
  // The same precedence the legacy renderer computes: a forced read announces itself even over a stale error, an error
  // outranks the empty list, and an empty list says which filter produced it.
  const message = forcedList ? "Loading sessions…"
    : listError ? listError
    : !sessions ? "Loading sessions…"
    : visible.length ? "" : emptyMessage;

  function refresh() {
    listRequest.current?.abort();
    const listController = new AbortController();
    listRequest.current = listController;
    setListLoading(true);
    setForcedList(true);
    void requestSessions(listController.signal)
      .then((outcome) => applyListOutcome(outcome, listController.signal));
    if (detailId === null) return;
    // The legacy Refresh re-reads the open transcript as well as the list, and says so while it does.
    setDetail((current) => (current === null ? current : { ...current, status: "Loading transcript…" }));
    detailRequest.current?.abort();
    const detailController = new AbortController();
    detailRequest.current = detailController;
    const token = detailToken.current + 1;
    detailToken.current = token;
    void requestSession(detailId, detailController.signal)
      .then((outcome) => applyDetailOutcome(outcome, token, detailController.signal));
  }

  function openSession(summary: SessionSummary) {
    setDetailId(summary.id);
    setDetail({ title: summary.title, summary, rows: [], status: "Loading transcript…" });
  }

  function backToSessions() {
    backTarget.current = detailId;
    detailToken.current += 1;
    detailRequest.current?.abort();
    setDetailId(null);
    setDetail(null);
  }

  const refreshButton = <Button type="button" variant="ghost" size="sm" aria-label="Refresh sessions"
    disabled={listLoading} onClick={refresh}>
    <RefreshCwIcon aria-hidden="true" /> Refresh
  </Button>;

  // The shell's view supplies the padding and the scrollbar; this keeps the legacy ~63rem measure and one column.
  return <div className="mx-auto flex w-full max-w-5xl flex-col gap-4 pb-4">
    {/* The list stays mounted behind an open session, as the legacy two-section view does: Back restores it without a
        re-read, and it keeps the filter the owner set. */}
    <section aria-labelledby="sessions-list-heading" hidden={detail !== null} className="flex flex-col gap-3">
      <h2 id="sessions-list-heading" className="sr-only" tabIndex={-1}>Session list</h2>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <p className="max-w-prose text-sm text-muted-foreground">
          See work Manolo has started and read its transcript.
        </p>
        {refreshButton}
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
            onClick={() => openSession(session)}
            className="max-w-full whitespace-pre-wrap break-words text-start font-medium underline-offset-4 hover:underline">
            {session.title}
          </button>
          {metadata(session)}
        </li>)}
      </ul>
    </section>
    {detail === null ? null : <section aria-labelledby="session-title" className="flex flex-col gap-3">
      <Button type="button" variant="outline" size="sm" className="self-start" onClick={backToSessions}>
        Back to sessions
      </Button>
      <h2 id="session-title" ref={titleRef} tabIndex={-1} className="text-lg font-semibold">{detail.title}</h2>
      {detail.summary ? metadata(detail.summary) : null}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p role="status" className="text-sm text-muted-foreground empty:hidden">{detail.status}</p>
        {refreshButton}
      </div>
      <ol aria-label="Session transcript" className="grid list-none gap-3 p-0">
        {detail.rows.map((row, index) => <li key={index}
          className="min-w-0 rounded-lg border border-border bg-card px-4 py-3">
          <strong className="mb-1 block text-sm font-semibold text-muted-foreground">{row.role}</strong>
          {row.role === "assistant" ? <MarkdownText source={row.text} className="text-sm" />
            : <div className="whitespace-pre-wrap break-words text-sm">{row.text}</div>}
        </li>)}
      </ol>
    </section>}
  </div>;
}
