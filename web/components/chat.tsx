"use client";

import { RefreshCwIcon, ArrowUpIcon, XIcon } from "lucide-react";
import { WorkspaceBrandMark } from "@/components/workspace-brand-mark";
import type { ClipboardEvent, FormEvent, KeyboardEvent } from "react";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  Conversation,
  ConversationContent,
  ConversationEmptyState,
  ConversationScrollButton,
} from "@/components/ai-elements/conversation";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import {
  newTurnId,
  POLL_INTERVAL_MS,
  POLL_WINDOW_MS,
  request,
  SESSION_PATH,
  SETTINGS_PATH,
  sleep,
  TURNS_PATH,
  type ChatSettings,
  type HistoryTurn,
  type Session,
  type TurnReply,
} from "@/features/chat/api";
import {
  attachmentRefusal,
  type PromptImage,
  imageTypeLabel,
  MAX_PROMPT_IMAGE_CHARS,
  readImage,
} from "@/features/chat/attachments";
import { isSendShortcut } from "@/features/chat/keyboard";
import { ModelControls } from "@/features/chat/model-controls";
import {
  acceptNotices,
  NO_NOTICES,
  readTaskNotices,
  TASK_EVENTS_PATH,
  timelineRows,
} from "@/features/chat/notices";
import { clearPendingTurn, readPendingTurn, writePendingTurn } from "@/features/chat/pending";
import { ChatSessionLinks } from "@/features/chat/session-links";
import { TaskNoticeRow } from "@/features/chat/task-notice";
import {
  addTurn,
  applyPatch,
  applyReply,
  mergeHistory,
  pendingTurn,
  removeTurn,
  replyPatch,
  type Turn,
} from "@/features/chat/turn";
import { TurnView } from "@/features/chat/turn-view";
import type { SessionSummary } from "@/features/sessions/session-list";
import type { WorkspaceEventFeed } from "@/features/workspace/events";
import { useDocumentVisible } from "@/features/workspace/visibility";
import {
  failureMessage,
  isSignInExpired,
  requestStatus,
  requestVerdict,
  SIGN_IN_EXPIRED,
  signInExpired,
  subscribeSignInExpired,
} from "@/lib/workspace-api";

// What this screen says when it cannot vouch for a turn. Neither sentence claims a send failed: this screen never repeats
// the one request that submits, so an unconfirmed POST stays uncertain until a read answers for its ID.
const UNCONFIRMED =
  "Manolo did not confirm this message, so it may or may not have been received. This screen does not resend it.";
const UNREADABLE = "Manolo accepted this message, but this screen could not read its reply.";
const NOT_FOUND_IN_HISTORY = "The last submission was not found in history. Review before retrying.";
const HISTORY_LOADING = "Loading chat history…";

const PENDING_HINT = "A reply is pending. Use “Check status” before sending another message.";
// A turn the sign-in interrupted is kept, not resent: the record is the admission key, so a later read can still answer
// for it, and this screen has no way to know whether the relay received it.
const EXPIRED_UNCONFIRMED =
  "The sign-in expired before Manolo confirmed this message. It is kept for a status check and never sent again by this screen.";

type Scope = { owner: string; agent: string };

// The static export has no server render to hydrate: no page has seen a sign-in challenge before it runs.
const notExpired = () => false;

export function Chat({
  authenticatedSession,
  events,
  refreshToken = 0,
  visible = true,
  onOpenTask,
  sessionsByTurn,
  onOpenSession,
  onRefreshSessionsForTurn,
}: {
  authenticatedSession?: Session;
  events?: WorkspaceEventFeed;
  refreshToken?: number;
  // Whether this panel is the one the owner is looking at. The shell keeps a visited panel mounted behind another tab and
  // hides it, so a panel that assumed it was on screen kept a reading nobody could see; the default is the same one the Tasks
  // and Inbox panels use, and a chat rendered on its own is on screen.
  visible?: boolean;
  sessionsByTurn?: ReadonlyMap<string, readonly SessionSummary[]>;
  onOpenSession?: (summary: SessionSummary) => void;
  onRefreshSessionsForTurn?: (pollWindowMs: number) => void;
  // How a Task notice opens the Task it is about. The shell owns the Tasks panel, so the shell supplies this; a notice
  // with no handler still shows what happened and when, without a control that could not act.
  onOpenTask?: (taskId: string) => void;
} = {}) {
  const [session, setSession] = useState<Session | null>(null);
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [notices, setNotices] = useState(NO_NOTICES);
  const [sessionRefresh, setSessionRefresh] = useState(0);
  const appliedSessionRefresh = useRef(0);
  const [draft, setDraft] = useState("");
  const [attachments, setAttachments] = useState<PromptImage[]>([]);
  const [status, setStatus] = useState("");
  const [busy, setBusyState] = useState(false);
  const [settings, setSettings] = useState<ChatSettings | null>(null);
  const [profileChoice, setProfileChoice] = useState("");
  const [settingsFeedback, setSettingsFeedback] = useState("");
  const [savingProfile, setSavingProfile] = useState(false);

  // A ref per asynchronous guard. A user action that is already running must not be started again by a stale render's
  // handler, and the submit path reads the same flag the buttons are disabled by.
  const busyRef = useRef(false);
  const historyRef = useRef(false);
  const savingRef = useRef(false);
  const settingsRef = useRef<ChatSettings | null>(null);
  const heldRef = useRef<PromptImage[]>([]);
  const noticeTicket = useRef(0);

  const setBusy = useCallback((value: boolean) => {
    busyRef.current = value;
    setBusyState(value);
  }, []);

  const setHeld = useCallback((next: PromptImage[]) => {
    heldRef.current = next;
    setAttachments(next);
  }, []);

  const loadSettings = useCallback(async (feedback = "", signal?: AbortSignal) => {
    try {
      const value = await request<ChatSettings>(SETTINGS_PATH, { signal });
      settingsRef.current = value;
      setSettings(value);
      setProfileChoice(value.profile ?? "");
      setSettingsFeedback(feedback);
    } catch {
      if (signal?.aborted) return;
      // The bar stays hidden until it has loaded once, so a first failure is only a missing control; a later one is
      // reported where the owner can see it.
      if (settingsRef.current) setSettingsFeedback(feedback || "Model settings and usage could not be refreshed.");
    }
  }, []);

  const chooseProfile = useCallback(
    async (profile: string | null) => {
      if (savingRef.current || busyRef.current) return;
      savingRef.current = true;
      setSavingProfile(true);
      setProfileChoice(profile ?? "");
      try {
        await request<{ profile: string | null }>(SETTINGS_PATH, { method: "PUT", body: { profile } });
        await loadSettings("Saved for the next turn.");
      } catch (error) {
        // The relay refused the profile, so the select goes back to what the conversation actually has.
        setProfileChoice(settingsRef.current?.profile ?? "");
        await loadSettings(
          requestStatus(error) === 409 ? "That model profile is no longer available." : failureMessage(error)
        );
      } finally {
        savingRef.current = false;
        setSavingProfile(false);
      }
    },
    [loadSettings]
  );

  // The durable Task notices this conversation shows, read exactly where the legacy workspace reads them: at startup and
  // on every history refresh. Each read takes the next ticket and only a newer ticket may replace what is shown, so a
  // slower, older answer can never overwrite a newer one. A read that fails vouches for nothing, which is what the legacy
  // view shows - it does not keep stale notices, and it never invents one.
  const refreshNotices = useCallback(async (signal?: AbortSignal) => {
    noticeTicket.current += 1;
    const ticket = noticeTicket.current;
    const rows = await readTaskNotices(() => request<unknown>(TASK_EVENTS_PATH, { signal }));
    if (signal?.aborted) return;
    setNotices((current) => acceptNotices(current, { ticket, notices: rows }));
  }, []);

  // The history this browser can see, merged into whatever the transcript already holds. A reload is where the pending
  // record matters: its ID is the admission key, so a turn the relay may hold is offered back for a read-only check
  // instead of being forgotten. Nothing here re-POSTs anything.
  const loadHistory = useCallback(
    async (scope: Scope | undefined, options: { quiet?: boolean; signal?: AbortSignal } = {}) => {
      if (historyRef.current) return false;
      historyRef.current = true;
      const quiet = options.quiet === true;
      if (!quiet) {
        setBusy(true);
        setStatus(HISTORY_LOADING);
      }
      try {
        const history = await request<{ turns: HistoryTurn[] }>(TURNS_PATH, { signal: options.signal });
        if (options.signal?.aborted) return false;
        const rows = Array.isArray(history.turns) ? history.turns : [];
        const owed = scope ? readPendingTurn(scope.owner, scope.agent) : undefined;
        // A record whose turn is in history has done its job: the turn is confirmed, and history carries it now.
        if (owed && scope && rows.some((row) => row.id === owed.id)) {
          clearPendingTurn(scope.owner, scope.agent, owed.id);
        }
        const missing = owed && !rows.some((row) => row.id === owed.id) ? owed : undefined;
        setTurns((current) => {
          const merged = mergeHistory(current, rows);
          if (!missing || merged.some((turn) => turn.id === missing.id)) return merged;
          return addTurn(merged, { id: missing.id, text: missing.text, status: "pending", note: UNCONFIRMED });
        });
        if (missing) {
          setDraft((current) => current || missing.text);
          setStatus(`${NOT_FOUND_IN_HISTORY} ${PENDING_HINT}`);
        } else {
          // A quiet load must not clear a message another action wrote while it was reading.
          setStatus((current) => (quiet && current !== "" && current !== HISTORY_LOADING ? current : ""));
        }
        // The profile, context and conversation total move with the turns, so a history refresh reads them too - except on
        // the first load, which already asked for them alongside this request.
        if (!quiet) void loadSettings();
        // Notices are read beside history, as the legacy `refreshHistory` reads them: the two arrive together, so a turn
        // and the Task event that fell between turns are never shown one without the other.
        void refreshNotices();
        setSessionRefresh(value => value + 1);
        return true;
      } catch (error) {
        if (options.signal?.aborted) return false;
        // An ended sign-in cannot be retried from here; the shell's prompt owns that next step.
        setStatus(isSignInExpired(error) ? SIGN_IN_EXPIRED : `${failureMessage(error)} Use “Refresh history” to try again.`);
        return false;
      } finally {
        historyRef.current = false;
        if (!quiet) setBusy(false);
      }
    },
    [loadSettings, refreshNotices, setBusy]
  );

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      let value: Session;
      try {
        value = authenticatedSession ?? await request<Session>(SESSION_PATH, { signal: controller.signal });
        if (typeof value.user !== "string" || !value.user.trim()) throw new Error("Unexpected session response");
      } catch (error) {
        if (controller.signal.aborted) return;
        setSessionError(failureMessage(error));
        setStatus(isSignInExpired(error) ? SIGN_IN_EXPIRED : "Not signed in.");
        return;
      }
      if (controller.signal.aborted) return;
      setSession(value);
      setStatus("Ready.");
      void loadSettings("", controller.signal);
      // Startup reads the notices on their own path as well, as the legacy view does, so a history that could not be read
      // still leaves the notices this conversation has recorded.
      void refreshNotices(controller.signal);
      await loadHistory({ owner: value.user, agent: value.agent }, { quiet: true, signal: controller.signal });
    })();
    return () => controller.abort();
  }, [authenticatedSession, loadHistory, loadSettings, refreshNotices]);

  useEffect(() => {
    if (!refreshToken || !session) return;
    void Promise.resolve().then(() => loadHistory({ owner: session.user, agent: session.agent }, { quiet: true }));
  }, [loadHistory, refreshToken, session]);

  const pending = pendingTurn(turns);
  const hasConfirmedPending = turns.some(turn => turn.status === "pending" && turn.relayConfirmed);
  // Only relay-confirmed work opens the Sessions polling window. Restored local drafts still get a one-off read.
  // Live turn polls do not reset the independent Sessions clock or extend the window.
  useEffect(() => {
    if (sessionRefresh === appliedSessionRefresh.current) return;
    appliedSessionRefresh.current = sessionRefresh;
    onRefreshSessionsForTurn?.(hasConfirmedPending ? POLL_WINDOW_MS : 0);
  }, [hasConfirmedPending, onRefreshSessionsForTurn, sessionRefresh]);

  // The shell and this panel read the same one-way transition: once the sign-in is known to be over the composer stops
  // offering to send, and this panel says the same sentence the shell's prompt does instead of its own guess.
  const expired = useSyncExternalStore(subscribeSignInExpired, signInExpired, notExpired);
  const documentShown = useDocumentVisible();
  const noticesDirtyRef = useRef(false);
  useEffect(() => {
    if (!events) return;
    return events.subscribe((topics) => {
      if (!topics.includes("tasks") || !session || events.ended) return true;
      if (!visible || !documentShown) {
        noticesDirtyRef.current = true;
        return true;
      }
      noticesDirtyRef.current = false;
      void refreshNotices();
      return true;
    });
  }, [documentShown, events, refreshNotices, session, visible]);
  useEffect(() => {
    if (!noticesDirtyRef.current || !session || !visible || !documentShown || events?.ended) return;
    const controller = new AbortController();
    noticesDirtyRef.current = false;
    void refreshNotices(controller.signal).then(() => {
      if (controller.signal.aborted) noticesDirtyRef.current = true;
    });
    return () => controller.abort();
  }, [documentShown, events, refreshNotices, session, visible]);
  const idleStatus = expired ? SIGN_IN_EXPIRED : pending ? PENDING_HINT : "Ready.";
  const shownStatus = status || idleStatus;
  // Turns and notices are one chronology: a notice belongs where it fell between the turns, not above the composer.
  const timeline = timelineRows(turns, notices.notices);

  const attach = useCallback(
    async (files: File[]) => {
      const refusals: string[] = [];
      const next = [...heldRef.current];
      for (const file of files) {
        const refusal = attachmentRefusal(file, next);
        if (refusal) {
          refusals.push(refusal);
          continue;
        }
        try {
          const data = await readImage(file);
          if (data.length > MAX_PROMPT_IMAGE_CHARS) {
            refusals.push("That image is too large. Attach an image under about 3 MB.");
            continue;
          }
          next.push({ mimeType: file.type, data, name: file.name, bytes: file.size });
        } catch {
          refusals.push("That image could not be read. Try pasting it again.");
        }
      }
      setHeld(next);
      // The refusal is spoken through the same role=status line every other composer message uses.
      if (refusals.length > 0) setStatus(refusals.join(" "));
    },
    [setHeld]
  );

  const paste = useCallback(
    (event: ClipboardEvent<HTMLTextAreaElement>) => {
      // Every pasted file is considered, so a type this composer does not take is refused out loud rather than ignored.
      const files = [...(event.clipboardData?.items ?? [])]
        .filter((item) => item.kind === "file")
        .map((item) => item.getAsFile())
        .filter((file): file is File => file !== null);
      if (files.length === 0) return;
      // The pasted image is this composer's, not the textarea's: pasted text still inserts as before.
      event.preventDefault();
      void attach(files);
    },
    [attach]
  );

  // The relay submits a turn to the worker once, keyed by the browser's own ID. Nothing here re-POSTs: a failed submit is
  // reported as uncertain, and every later attempt is a GET of the ID the relay already has.
  const submit = useCallback(
    async (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const text = draft.trim();
      if (!session || busyRef.current || savingRef.current || pending || text.length === 0) return;

      const turnId = newTurnId();
      const held = heldRef.current;
      const images = held
        .filter((image) => typeof image.data === "string")
        .map(({ mimeType, data }) => ({ mimeType, data }));
      setDraft("");
      setHeld([]);
      setBusy(true);
      setStatus("Waiting for Manolo…");
      setTurns((current) =>
        addTurn(current, {
          id: turnId,
          text,
          status: "pending",
          activity: "queued",
          ...(held.length > 0 && { images: held }),
        })
      );
      // Written before the request, because the window this closes is the request being lost: a reload between here and
      // the reply has to find the ID that was sent.
      writePendingTurn(session.user, session.agent, { id: turnId, text });

      try {
        let result: TurnReply;
        try {
          result = await request<TurnReply>(TURNS_PATH, {
            method: "POST",
            body: { id: turnId, text, ...(images.length > 0 && { images }) },
          });
        } catch (error) {
          // The relay answered about this turn itself, so there is a verdict: either it refused the turn, or the session
          // ended before it did. A refusal means the turn does not exist; an ended sign-in is not that answer - the
          // request may have been stopped by the gateway in front of the relay - so the record stays and nothing is sent
          // again on its own.
          const verdict = requestVerdict(error);
          if (verdict === "refused") {
            // The relay refused this turn outright: it does not exist, so the record goes and the owner's text comes back.
            clearPendingTurn(session.user, session.agent, turnId);
            setTurns((current) => removeTurn(current, turnId));
            setDraft((current) => current || text);
            setStatus(failureMessage(error));
            return;
          }
          if (verdict === "expired") {
            setTurns((current) => applyPatch(current, turnId, { note: EXPIRED_UNCONFIRMED }));
            setStatus(SIGN_IN_EXPIRED);
            return;
          }
          // A transport failure, a timeout or a 5xx says nothing about whether the worker admitted the turn, so the reply
          // must not claim it failed and this screen must not submit it again.
          setTurns((current) => applyPatch(current, turnId, { note: UNCONFIRMED }));
          setStatus(`Could not confirm the send. ${failureMessage(error)}`);
          return;
        }

        // The relay has answered for this turn, so it exists under this ID and only the reply can still be missing.
        clearPendingTurn(session.user, session.agent, turnId);
        setTurns((current) => {
          const turn = current.find((each) => each.id === turnId);
          return turn
            ? applyPatch(current, turnId, replyPatch(turn, result))
            : applyReply(current, turnId, result);
        });
        setSessionRefresh(value => value + 1);
        if (result.status !== "pending") {
          setStatus("");
          void loadSettings();
          return;
        }

        const deadline = Date.now() + POLL_WINDOW_MS;
        while (Date.now() < deadline) {
          await sleep(POLL_INTERVAL_MS);
          try {
            result = await request<TurnReply>(`${TURNS_PATH}/${encodeURIComponent(turnId)}`);
          } catch (error) {
            // The turn is acknowledged; only this read failed. Keep the ID and the last known state, and let the owner
            // resume with a status check instead of reading this as an unsent message.
            setTurns((current) => applyPatch(current, turnId, { note: UNREADABLE }));
            setStatus(isSignInExpired(error) ? SIGN_IN_EXPIRED : `Could not read the reply. ${failureMessage(error)}`);
            return;
          }
          setTurns((current) => applyReply(current, turnId, result));
          if (result.status !== "pending") {
            setSessionRefresh(value => value + 1);
            setStatus("");
            void loadSettings();
            return;
          }
        }

        setStatus("Manolo is still working. Check status to look again.");
      } finally {
        setBusy(false);
      }
    },
    [draft, loadSettings, pending, session, setBusy, setHeld]
  );

  // A GET-only resume for a turn that already exists: one read per press, never a second POST. A pending answer keeps the
  // button so the owner can look again; a settled one leaves the transcript as the record.
  const checkStatus = useCallback(
    async (turnId: string) => {
      if (busyRef.current) return;
      setBusy(true);
      setStatus("Checking the turn…");
      try {
        const result = await request<TurnReply>(`${TURNS_PATH}/${encodeURIComponent(turnId)}`);
        // Any answer confirms the relay holds this turn, so an earlier uncertainty note is retired.
        setTurns((current) => applyReply(current, turnId, result, true));
        setSessionRefresh(value => value + 1);
        setStatus(result.status === "pending" ? "Manolo is still working. Check status to look again." : "");
        if (result.status !== "pending") void loadSettings();
      } catch (error) {
        // A 404 here is the relay saying it holds no such turn: that is information, and it must not leave a dead pending
        // row holding the composer shut forever.
        if (requestStatus(error) === 404) {
          setTurns((current) =>
            applyPatch(current, turnId, {
              status: "failed",
              relayConfirmed: undefined,
              activity: undefined,
              live: undefined,
              note: "Manolo has no record of that turn.",
            })
          );
          setSessionRefresh(value => value + 1);
        }
        setStatus(
          requestStatus(error) === 404 ? "Manolo has no record of that turn."
            : isSignInExpired(error) ? SIGN_IN_EXPIRED
              : `Could not check the turn. ${failureMessage(error)}`
        );
      } finally {
        setBusy(false);
      }
    },
    [loadSettings, setBusy]
  );

  const handleKeyDown = useCallback((event: KeyboardEvent<HTMLTextAreaElement>) => {
    const native = event.nativeEvent;
    // Ctrl/Command+Enter sends, as the legacy composer does; a plain Enter is the owner's own newline. An Enter that
    // commits an IME candidate is never a send, including Safari's keyCode 229 form of it.
    if (
      !isSendShortcut({
        key: event.key,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
        shiftKey: event.shiftKey,
        isComposing: native.isComposing,
        keyCode: native.keyCode,
      })
    ) {
      return;
    }
    event.preventDefault();
    event.currentTarget.form?.requestSubmit();
  }, []);

  // An expired sign-in disables the one control that would send; the textarea keeps the owner's unsent text so it can be
  // copied before the reload that signing in needs.
  const sendDisabled =
    !session || expired || busy || savingProfile || draft.trim().length === 0 || pending !== undefined;

  return (
    <>
      <header className="workspace-toolbar">
        <h1>Chat with Manolo</h1><span className="workspace-badge">Browser</span>
        <Button className="ml-auto text-muted-foreground" aria-label="Refresh history"
          disabled={!session || busy}
          onClick={() => {
            if (session) void loadHistory({ owner: session.user, agent: session.agent });
          }}
          size="sm"
          type="button"
          variant="ghost"
        >
          <RefreshCwIcon />
          <span className="hidden sm:inline">Refresh history</span>
        </Button>
      </header>
      <div className="workspace-chat">
        {session && <p data-testid="next-workspace-ready" className="sr-only">Signed in as {session.user} · agent {session.agent}</p>}
        {sessionError && <p className="text-sm text-destructive" role="alert">{sessionError}</p>}
        <Conversation aria-label="Chat messages" className="min-h-0">
        <ConversationContent className={timeline.length ? "gap-4 px-0 py-2 sm:gap-5 sm:px-4" : "justify-center"}
          scrollClassName="chat-scroll">
          {timeline.length === 0 ? (
            <ConversationEmptyState className="p-2">
              <WorkspaceBrandMark hero />
              <h2 className="text-[clamp(1.4rem,4vw,1.9rem)] font-semibold tracking-tight">What’s on your mind?</h2>
              <p className="max-w-[29ch] text-muted-foreground">
                {!session ? "Sign in to start a conversation." : status === HISTORY_LOADING ? "Loading chat history…"
                  : "Ask a question, work through an idea, or leave something here to pick up later."}
              </p>
            </ConversationEmptyState>
          ) : (
            timeline.map((row) =>
              row.kind === "turn" ? (
                <div key={row.key} data-turn-id={row.turn.id} className="flex min-w-0 flex-col gap-2">
                  <TurnView busy={busy} onCheck={checkStatus} turn={row.turn} visible={visible} />
                  <ChatSessionLinks related={sessionsByTurn?.get(row.turn.id)} onOpen={onOpenSession} />
                </div>
              ) : (
                <TaskNoticeRow key={row.key} notice={row.notice} onOpenTask={onOpenTask} />
              )
            )
          )}
        </ConversationContent>
        <ConversationScrollButton />
      </Conversation>

      <form className="flex flex-col gap-0 rounded-xl border bg-card p-1.5 focus-within:border-ring" onSubmit={submit}>
        {attachments.length > 0 ? (
          <ul aria-label="Images attached to this message" className="flex flex-wrap gap-2">
            {attachments.map((image, position) => (
              <li
                className="flex items-center gap-2 rounded border bg-card px-2 py-1 text-xs"
                key={`${image.name ?? image.mimeType}-${position}`}
              >
                <span className="text-muted-foreground">{imageTypeLabel(image.mimeType)}</span>
                <span className="max-w-40 truncate">{image.name ?? `${imageTypeLabel(image.mimeType)} image`}</span>
                <Button
                  aria-label={`Remove ${image.name ?? "attached image"} ${position + 1}`}
                  onClick={() => setHeld(heldRef.current.filter((_, index) => index !== position))}
                  size="icon-xs"
                  type="button"
                  variant="ghost"
                >
                  <XIcon />
                </Button>
              </li>
            ))}
          </ul>
        ) : null}
        {/*
         * The vendored textarea carries `field-sizing-content`, which grows it to its content with no ceiling: a long
         * message used to push the Send button off a phone-sized screen. The cap and the scroll are composer-only classes,
         * so the vendored file stays as the registry wrote it, and `overflow-y-auto` keeps the whole message reachable.
         */}
        <Textarea
          aria-label="Message Manolo"
          className="max-h-40 min-h-11 resize-none overflow-y-auto border-0 bg-transparent text-[16px] shadow-none focus-visible:ring-0 sm:min-h-15 dark:bg-transparent"
          disabled={!session}
          maxLength={4000}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={handleKeyDown}
          onPaste={paste}
          placeholder={session ? "Message Manolo…" : "Sign in to message Manolo."}
          rows={2}
          value={draft}
        />
        <div className="flex items-center justify-between gap-3 px-1.5">
          <p className="text-xs text-muted-foreground" role="status">
            {shownStatus}
          </p>
          <div className="flex items-center gap-2">
            <span className="hidden text-xs text-muted-foreground sm:inline">Ctrl / ⌘ + Enter</span>
            <Button disabled={sendDisabled} size="sm" type="submit">
              Send <ArrowUpIcon />
            </Button>
          </div>
        </div>
      </form>

      <ModelControls
        choice={profileChoice}
        disabled={busy || savingProfile}
        feedback={settingsFeedback}
        onChange={(profile) => void chooseProfile(profile)}
        settings={settings}
      />
      </div>
    </>
  );
}
