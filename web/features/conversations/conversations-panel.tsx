"use client";

// The Conversations browser: one list, newest first, of every conversation this agent took part in, and a read-only
// transcript for the one the owner selects. There is no composer here - Chat is the only place a turn is written - and no
// control that names an agent, an owner or a peer: the relay scopes the read to the signed-in owner's own agent.
import { RefreshCwIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { MarkdownText } from "@/features/chat/markdown-text";
import type { SessionSummary } from "@/features/sessions/session-list";
import { detailFailure, listFailure, requestConversation, requestConversations } from "./api";
import {
  attachmentLabel, authorLabel, formatWhen, sourceNote,
  type ConversationDetail, type ConversationMessage, type ConversationSummary,
} from "./model";
import { WorkSessionTranscript } from "./work-session";

// What the panel is showing. A work session is reached from the Chat turn that started it or from its own `?session=`
// link; it is a detail view, not a row in the list and not a second section. The selection carries the session's ID only -
// the transcript read is the authority on its title and metadata, exactly as the Task detail's read is.
export type ConversationSelection =
  | { kind: "conversation"; id: string; label: string; version: number }
  | { kind: "work-session"; id: string; version: number };

type ListState = {
  conversations: ConversationSummary[];
  nextCursor?: string;
  truncated: boolean;
  loading: boolean;
  loadingMore: boolean;
  loaded: boolean;
  error: string;
};

const INITIAL_LIST: ListState = { conversations: [], truncated: false, loading: true, loadingMore: false, loaded: false, error: "" };
const PAGE_SIZE = 20;

function ConversationList({ active, selected, onOpen }: {
  active: boolean;
  selected: ConversationSelection | null;
  onOpen: (summary: ConversationSummary) => void;
}) {
  const [list, setList] = useState<ListState>(INITIAL_LIST);
  const inFlight = useRef<AbortController | null>(null);
  const cursor = useRef<string | undefined>(undefined);
  const rowRefs = useRef(new Map<string, HTMLButtonElement>());
  const moreRef = useRef<HTMLButtonElement>(null);
  const refreshRef = useRef<HTMLButtonElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const backTarget = useRef<{ id: string } | null>(null);
  const wasOpen = useRef(false);

  const fetchPage = useCallback(async (reset: boolean, signal: AbortSignal) => {
    try {
      const page = await requestConversations({ cursor: reset ? undefined : cursor.current, limit: PAGE_SIZE, signal });
      if (signal.aborted) return;
      cursor.current = page.nextCursor;
      setList(current => {
        const merged = reset ? page.conversations : [...current.conversations, ...page.conversations];
        // A page can only repeat a row if it were replayed; the relay's own ID is the set key either way.
        const seen = new Set<string>();
        const conversations = merged.filter(item => {
          if (seen.has(item.id)) return false;
          seen.add(item.id);
          return true;
        });
        return {
          conversations, nextCursor: page.nextCursor, truncated: page.truncated,
          loading: false, loadingMore: false, loaded: true, error: "",
        };
      });
    } catch (error) {
      if (signal.aborted) return;
      // A refresh keeps what is already on screen; only a first load has nothing to show.
      setList(current => ({ ...current, loading: false, loadingMore: false, loaded: true, error: listFailure(error) }));
    }
  }, []);

  // Reading is the effect: a tab that is not visible keeps its list, and returning to it reads the newest again.
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    inFlight.current?.abort();
    inFlight.current = controller;
    void fetchPage(true, controller.signal);
    return () => controller.abort();
  }, [active, fetchPage]);

  const read = useCallback((reset: boolean) => {
    const controller = new AbortController();
    inFlight.current?.abort();
    inFlight.current = controller;
    setList(current => ({ ...current, loading: reset, loadingMore: !reset, error: "" }));
    void fetchPage(reset, controller.signal);
  }, [fetchPage]);

  // On Back, a refresh or an older page may have moved the row; the closest stable target keeps the keyboard where the
  // owner left it instead of dropping focus on the document.
  useEffect(() => {
    if (selected) {
      wasOpen.current = true;
      return;
    }
    // Only a return from a detail restores focus; the first paint leaves it where the browser put it.
    if (!wasOpen.current) return;
    wasOpen.current = false;
    const target = backTarget.current;
    backTarget.current = null;
    const row = target ? rowRefs.current.get(target.id) : undefined;
    (row ?? moreRef.current ?? refreshRef.current ?? headingRef.current)?.focus();
  }, [selected]);

  const message = list.loading && !list.loaded ? "Loading conversations…"
    : list.error ? list.error
    : list.loaded && list.conversations.length === 0
      ? "No conversations yet. Telegram and Discord messages and agent notes appear here once Manolo has taken part in them."
      : "";

  return <section aria-labelledby="conversations-list-heading" hidden={selected !== null} className="flex flex-col gap-3">
    <h2 id="conversations-list-heading" ref={headingRef} tabIndex={-1} className="sr-only">Conversation list</h2>
    <div className="flex flex-wrap items-start justify-between gap-3">
      <p className="max-w-prose text-sm text-muted-foreground">
        Every retained conversation this agent took part in, from Telegram, Discord or another agent. The Web Chat thread
        stays in Chat, and Task execution transcripts stay in Tasks.
      </p>
      <Button ref={refreshRef} type="button" variant="ghost" size="sm" aria-label="Refresh conversations"
        disabled={list.loading || list.loadingMore} onClick={() => read(true)}>
        <RefreshCwIcon aria-hidden="true" /> Refresh
      </Button>
    </div>
    <p role="status" className="text-sm text-muted-foreground empty:hidden">{message}</p>
    <ul aria-labelledby="conversations-list-heading" className="grid list-none gap-3 p-0">
      {list.conversations.map(item => <li key={item.id}
        className="grid min-w-0 justify-items-start gap-1.5 rounded-lg border border-border bg-card px-4 py-3">
        <button type="button" data-conversation-id={item.id}
          ref={element => {
            if (element) rowRefs.current.set(item.id, element);
            else rowRefs.current.delete(item.id);
          }}
          onClick={() => {
            backTarget.current = { id: item.id };
            onOpen(item);
          }}
          className="max-w-full whitespace-pre-wrap break-words text-start font-medium underline-offset-4 hover:underline">
          <span className="text-muted-foreground">{item.source}</span> · {item.label}
        </button>
        <p className="text-sm text-muted-foreground">
          {item.lastAt === null ? "Time not recorded for older history" : `Last activity ${formatWhen(item.lastAt)}`}
        </p>
      </li>)}
    </ul>
    {list.nextCursor && <div>
      <Button ref={moreRef} type="button" variant="outline" size="sm" disabled={list.loading || list.loadingMore}
        onClick={() => read(false)}>
        {list.loadingMore ? "Loading older conversations…" : "Load older conversations"}
      </Button>
    </div>}
    {list.truncated && <p className="text-sm text-muted-foreground">
      Older conversations may exist beyond this list; a bounded recent window is read at a time.
    </p>}
  </section>;
}

function MessageBody({ conversation, message }: { conversation: Pick<ConversationDetail, "kind">; message: ConversationMessage }) {
  if (message.unavailable) {
    return <p className="text-sm text-muted-foreground">
      Not retained. The text of this message is no longer stored.
    </p>;
  }
  if (message.text === "") return <p className="text-sm text-muted-foreground">An empty message.</p>;
  // The agent's own words are Markdown, exactly as in Chat and a work session. What a transport sender wrote is text, not
  // markup to interpret.
  return message.direction === "sent" || conversation.kind === "a2a"
    ? <MarkdownText source={message.text} className="text-sm" />
    : <div className="whitespace-pre-wrap break-words text-sm">{message.text}</div>;
}

function ConversationTranscript({ selection, active, onBack }: {
  selection: Extract<ConversationSelection, { kind: "conversation" }>;
  active: boolean;
  onBack: () => void;
}) {
  const [detail, setDetail] = useState<ConversationDetail | undefined>(undefined);
  const [status, setStatus] = useState("Loading conversation…");
  const [failed, setFailed] = useState(false);
  const request = useRef<AbortController | null>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);

  const run = useCallback((signal: AbortSignal) => requestConversation(selection.id, signal).then(result => {
    if (signal.aborted) return;
    setDetail(result);
    setFailed(false);
    setStatus(result.messages.length === 0 ? "No retained messages from this conversation." : "");
  }, (error: unknown) => {
    if (signal.aborted) return;
    setDetail(undefined);
    setFailed(true);
    setStatus(detailFailure(error));
  }), [selection.id]);

  // The read follows the tab, as the list beside it does: a transcript read while Conversations was elsewhere is not
  // evidence this conversation is still the owner's to read. Returning reads it again, and a refused read clears what the
  // previous one left rather than leaving a transcript on screen behind a sign-in that may have ended.
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    request.current?.abort();
    request.current = controller;
    void run(controller.signal);
    return () => controller.abort();
  }, [active, run]);

  const refresh = () => {
    const controller = new AbortController();
    request.current?.abort();
    request.current = controller;
    setStatus("Loading conversation…");
    void run(controller.signal);
  };

  // A new selection starts at its heading: the list is hidden, so focus must move with it.
  useEffect(() => {
    titleRef.current?.focus();
  }, []);

  return <>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <Button type="button" variant="outline" size="sm" onClick={onBack}>Back to conversations</Button>
      <Button type="button" variant="ghost" size="sm" onClick={refresh} disabled={status === "Loading conversation…"}>
        <RefreshCwIcon aria-hidden="true" /> Refresh
      </Button>
    </div>
    <h2 id="conversation-title" ref={titleRef} tabIndex={-1} data-conversation-title={selection.id}
      className="text-lg font-semibold break-words">
      {detail ? <><span className="text-muted-foreground">{detail.source}</span> · {detail.label}</> : selection.label}
    </h2>
    {detail && <div className="flex flex-col gap-1 text-sm text-muted-foreground">
      <p>{sourceNote(detail.kind)}</p>
      <p>{detail.lastAt === null ? "Time not recorded for older history" : `Last activity ${formatWhen(detail.lastAt)}`}</p>
      {detail.unavailable > 0 && <p>
        {detail.unavailable === 1 ? "One message is no longer retained." : `${detail.unavailable} messages are no longer retained.`}
      </p>}
      {detail.truncated && <p>Only the most recent messages of this conversation are shown.</p>}
    </div>}
    <div className="flex flex-col gap-3">
      <p role="status" className="text-sm text-muted-foreground empty:hidden">{status}</p>
      {detail && detail.messages.length > 0 && <ol aria-label="Conversation transcript" className="grid list-none gap-3 p-0">
        {detail.messages.map((item, index) => <li key={index}
          className="min-w-0 rounded-lg border border-border bg-card px-4 py-3">
          <div className="mb-1 flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sm text-muted-foreground">
            <strong className="font-semibold text-foreground">{authorLabel(detail, item)}</strong>
            {item.at !== null && <time dateTime={item.at}>{formatWhen(item.at)}</time>}
            {item.attachment && <span>{attachmentLabel(item.attachment)}</span>}
          </div>
          <MessageBody conversation={detail} message={item} />
          {item.truncated && <p className="mt-1 text-xs text-muted-foreground">Shortened to fit this view.</p>}
          {item.status === "pending" && <p className="mt-1 text-xs text-muted-foreground">No answer recorded yet.</p>}
          {item.status === "failed" && <p className="mt-1 text-xs text-muted-foreground">No answer was recorded.</p>}
        </li>)}
      </ol>}
    </div>
    {failed && <p className="text-sm text-muted-foreground">
      Nothing was reconstructed. Only messages Manolo still holds are shown.
    </p>}
  </>;
}

export function ConversationsPanel({ active, selected, sessions, onOpen, onBack }: {
  active: boolean;
  selected: ConversationSelection | null;
  /** The sessions the shell already holds, so a linked work session opens with its title before its own read answers. */
  sessions?: readonly SessionSummary[];
  onOpen: (summary: ConversationSummary) => void;
  onBack: () => void;
}) {
  // The list is not a second source: it only supplies the title the panel already has when the owner pressed the Chat link.
  const initial = selected?.kind === "work-session"
    ? sessions?.find(summary => summary.id === selected.id)
    : undefined;
  return <div className="mx-auto flex w-full max-w-5xl flex-col gap-4 pb-4">
    <ConversationList active={active} selected={selected} onOpen={onOpen} />
    {selected && <section aria-labelledby="conversation-title" className="flex min-w-0 flex-col gap-3">
      {selected.kind === "work-session"
        ? <WorkSessionTranscript key={selected.version} sessionId={selected.id} active={active}
          {...(initial && { initial })} onBack={onBack} />
        : <ConversationTranscript key={selected.version} selection={selected} active={active} onBack={onBack} />}
    </section>}
  </div>;
}
