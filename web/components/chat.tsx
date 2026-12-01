"use client";

import { SendIcon } from "lucide-react";
import type { FormEvent, KeyboardEvent } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  Conversation,
  ConversationContent,
  ConversationEmptyState,
  ConversationScrollButton,
} from "@/components/ai-elements/conversation";
import {
  Message,
  MessageContent,
  MessageResponse,
} from "@/components/ai-elements/message";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";

// The relay's own routes. They are root-relative on purpose: `basePath` moves the page, never the API.
const SESSION_PATH = "/api/session";
const TURNS_PATH = "/api/turns";
const POLL_INTERVAL_MS = 800;
const POLL_WINDOW_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 10_000;

type Session = {
  user: string;
  agent: string;
  via?: string;
  browser?: boolean;
};

type TurnReply = {
  status?: "pending" | "done" | "failed";
  text?: string;
  activity?: "queued" | "running";
};

type TranscriptEntry = {
  id: string;
  from: "user" | "assistant";
  text: string;
  pending?: boolean;
  // An assistant entry whose turn is not settled yet. `turnId` is the ID the browser generated and the relay kept, so a
  // read-only status check can resume reading it without submitting anything again. `acknowledged` records whether the
  // POST itself answered: an unacknowledged turn may or may not have been admitted, an acknowledged one was.
  open?: { turnId: string; acknowledged: boolean };
};

// The relay accepts `[A-Za-z0-9_-]{1,128}` as a turn ID. `randomUUID` needs a secure context, and the demo origin is
// loopback, so the fallback only covers an ordinary http origin that predates the UUID API.
function newTurnId(): string {
  const random =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  return `next-${random}`;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// What an assistant bubble says for a turn: the settled reply, the worker's failure line, or the pending wording.
function replyText(result: TurnReply): string {
  if (result.status === "done") return result.text ?? "";
  if (result.status === "failed") return result.text ?? "This turn could not be completed.";
  return result.activity === "running" ? "Manolo is working…" : "Queued…";
}

async function request<T>(
  path: string,
  options: { method?: string; body?: unknown } = {}
): Promise<T> {
  const response = await fetch(path, {
    method: options.method ?? "GET",
    mode: "same-origin",
    redirect: "error",
    cache: "no-store",
    credentials: "same-origin",
    headers: options.body === undefined
      ? { Accept: "application/json" }
      : {
          Accept: "application/json",
          "Content-Type": "application/json",
          // The relay refuses a state-changing browser request without this marker.
          "X-Manolo-Request": "1",
        },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw Object.assign(new Error(`Request failed (${response.status}).`), {
      status: response.status,
    });
  }
  return (await response.json()) as T;
}

function failure(error: unknown): string {
  const status = (error as { status?: number } | null)?.status;
  if (status === 401) return "Sign in as an owner and reload this page.";
  if (status === 503) return "Manolo is unreachable right now. Try again in a moment.";
  if ((error as { name?: string } | null)?.name === "TimeoutError") return "The request timed out.";
  if (typeof status === "number") return `Request failed (${status}).`;
  return "Could not complete the request.";
}

export function Chat() {
  const [session, setSession] = useState<Session | null>(null);
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [transcript, setTranscript] = useState<TranscriptEntry[]>([]);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("Loading your session…");
  const sessionAbort = useRef<AbortController | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    sessionAbort.current = controller;
    (async () => {
      try {
        const response = await fetch(SESSION_PATH, {
          mode: "same-origin",
          redirect: "error",
          cache: "no-store",
          credentials: "same-origin",
          headers: { Accept: "application/json" },
          signal: controller.signal,
        });
        if (!response.ok) {
          throw Object.assign(new Error(`Request failed (${response.status}).`), {
            status: response.status,
          });
        }
        const value = (await response.json()) as Session;
        if (controller.signal.aborted) return;
        setSession(value);
        setStatus("Ready.");
      } catch (error) {
        if (controller.signal.aborted) return;
        setSessionError(failure(error));
        setStatus("Not signed in.");
      }
    })();
    return () => controller.abort();
  }, []);

  const updateEntry = useCallback((id: string, patch: Partial<TranscriptEntry>) => {
    setTranscript((entries) =>
      entries.map((entry) => (entry.id === id ? { ...entry, ...patch } : entry))
    );
  }, []);

  // The relay submits a turn to the worker once, keyed by the browser's own ID. Nothing here re-POSTs: a failed submit is
  // reported as uncertain, and every later attempt is a GET of the ID the relay already has.
  const submit = useCallback(
    async (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const text = draft.trim();
      if (!session || busy || text.length === 0) return;

      const turnId = newTurnId();
      const promptId = `${turnId}-prompt`;
      const replyId = `${turnId}-reply`;
      setDraft("");
      setBusy(true);
      setStatus("Waiting for Manolo…");
      setTranscript((entries) => [
        ...entries,
        { id: promptId, from: "user", text },
        { id: replyId, from: "assistant", text: "Waiting for Manolo…", pending: true },
      ]);

      try {
        let result: TurnReply;
        try {
          result = await request<TurnReply>(TURNS_PATH, { method: "POST", body: { id: turnId, text } });
        } catch (error) {
          // The POST is the only step that can submit, and this screen never repeats it. A transport failure, a timeout or
          // a 5xx here says nothing about whether the worker admitted the turn, so the reply must not claim it failed.
          updateEntry(replyId, {
            text:
              "Manolo did not confirm this message, so it may or may not have been received. " +
              "This screen does not resend it.",
            pending: false,
            open: { turnId, acknowledged: false },
          });
          setStatus(`Could not confirm the send. ${failure(error)}`);
          return;
        }

        // From here the relay has answered for this turn, so the turn exists under `turnId` and only the reply is missing.
        if (result.status !== "pending") {
          updateEntry(replyId, { text: replyText(result), pending: false, open: undefined });
          setStatus("Ready.");
          return;
        }
        updateEntry(replyId, {
          text: replyText(result),
          pending: true,
          open: { turnId, acknowledged: true },
        });

        const deadline = Date.now() + POLL_WINDOW_MS;
        while (Date.now() < deadline) {
          await sleep(POLL_INTERVAL_MS);
          try {
            result = await request<TurnReply>(`${TURNS_PATH}/${encodeURIComponent(turnId)}`);
          } catch (error) {
            // The turn is acknowledged; only this read failed. Keep the ID and the last known state, and let the owner
            // resume with a status check instead of reading this as an unsent message.
            updateEntry(replyId, {
              text: "Manolo accepted this message, but this screen could not read its reply.",
              pending: true,
              open: { turnId, acknowledged: true },
            });
            setStatus(`Could not read the reply. ${failure(error)}`);
            return;
          }
          if (result.status === "pending") {
            updateEntry(replyId, {
              text: replyText(result),
              pending: true,
              open: { turnId, acknowledged: true },
            });
            continue;
          }
          updateEntry(replyId, { text: replyText(result), pending: false, open: undefined });
          setStatus("Ready.");
          return;
        }

        // The poll window closed while the turn was still pending. This spike has no history view and does not restore
        // anything on reload, so the only thing offered is another read of the same turn.
        updateEntry(replyId, {
          text: "Manolo is still working on this message.",
          pending: true,
          open: { turnId, acknowledged: true },
        });
        setStatus("Manolo is still working. Check status to look again.");
      } finally {
        setBusy(false);
      }
    },
    [busy, draft, session, updateEntry]
  );

  // A GET-only resume for a turn that already exists: one read per press, never a second POST. A pending answer keeps the
  // button so the owner can look again; a settled one or a fresh failure leaves the transcript as the record.
  const checkStatus = useCallback(
    async (replyId: string, turnId: string, acknowledged: boolean) => {
      if (busy) return;
      setBusy(true);
      setStatus("Checking the turn…");
      try {
        const result = await request<TurnReply>(`${TURNS_PATH}/${encodeURIComponent(turnId)}`);
        if (result.status === "pending") {
          updateEntry(replyId, {
            text: replyText(result),
            pending: true,
            open: { turnId, acknowledged: true },
          });
          // A read that answers `pending` also settles the earlier uncertainty: the relay does hold this turn.
          setStatus(
            acknowledged
              ? "Manolo is still working. Check status to look again."
              : "Manolo did receive this message and is still working. Check status to look again."
          );
        } else {
          updateEntry(replyId, { text: replyText(result), pending: false, open: undefined });
          setStatus("Ready.");
        }
      } catch (error) {
        // A 404 here is the relay saying it holds no such turn, which is information rather than a transport failure.
        const status = (error as { status?: number } | null)?.status;
        setStatus(
          status === 404
            ? "Manolo has no record of that turn."
            : `Could not check the turn. ${failure(error)}`
        );
      } finally {
        setBusy(false);
      }
    },
    [busy, updateEntry]
  );

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLTextAreaElement>) => {
      // Enter sends, Shift+Enter keeps the newline.
      if (event.key !== "Enter" || event.shiftKey) return;
      // Enter inside an IME composition commits the candidate, not the message. `isComposing` is the standard signal; Safari
      // ends a composition with a keydown that reports keyCode 229 and `isComposing` already false, so both are checked.
      if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
      event.preventDefault();
      event.currentTarget.form?.requestSubmit();
    },
    []
  );

  return (
    <section className="flex min-h-0 flex-1 flex-col gap-3">
      {session ? (
        <p data-testid="next-workspace-ready" className="text-sm text-muted-foreground">
          Signed in as{" "}
          <span className="font-medium text-foreground">{session.user}</span>
          {" · agent "}
          <span className="font-medium text-foreground">{session.agent}</span>
        </p>
      ) : (
        <p className="text-sm text-muted-foreground">{sessionError ?? "Checking your session…"}</p>
      )}

      <Conversation className="rounded-lg border bg-card">
        <ConversationContent>
          {transcript.length === 0 ? (
            <ConversationEmptyState
              title="No messages yet"
              description={
                session
                  ? "Send a message to start a turn with this agent."
                  : "Sign in to start a conversation."
              }
            />
          ) : (
            transcript.map((entry) => {
              const turn = entry.open;
              return (
                <Message from={entry.from} key={entry.id}>
                  <MessageContent>
                    <MessageResponse>{entry.text}</MessageResponse>
                    {/* Only offered when nothing else is reading the turn: while a submit or poll is in flight this
                        screen is already watching it, and a button that cannot act is worse than no button. */}
                    {turn && !busy ? (
                      <Button
                        onClick={() => checkStatus(entry.id, turn.turnId, turn.acknowledged)}
                        size="sm"
                        type="button"
                        variant="outline"
                      >
                        Check status
                      </Button>
                    ) : null}
                  </MessageContent>
                </Message>
              );
            })
          )}
        </ConversationContent>
        <ConversationScrollButton />
      </Conversation>

      <form className="flex flex-col gap-2" onSubmit={submit}>
        {/*
         * The vendored textarea carries `field-sizing-content`, which grows it to its content with no ceiling: a long
         * message used to push the Send button off a phone-sized screen. The cap and the scroll are composer-only classes,
         * so the vendored file stays as the registry wrote it, and `overflow-y-auto` keeps the whole message reachable.
         */}
        <Textarea
          aria-label="Message Manolo"
          className="max-h-40 min-h-20 resize-none overflow-y-auto"
          disabled={!session || busy}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={session ? "Message Manolo…" : "Sign in to message Manolo."}
          rows={2}
          value={draft}
        />
        <div className="flex items-center justify-between gap-3">
          <p className="text-xs text-muted-foreground" role="status">
            {status}
          </p>
          <Button disabled={!session || busy || draft.trim().length === 0} size="sm" type="submit">
            <SendIcon />
            Send
          </Button>
        </div>
      </form>
    </section>
  );
}
