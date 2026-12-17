"use client";

import { LockKeyhole, RefreshCw, Send } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { WorkspaceBrandMark } from "@/components/workspace-brand-mark";
import { failureMessage, renewSignIn, requestStatus, signInExpired, workspaceRequest, type WorkspaceSession } from "@/lib/workspace-api";
import styles from "./infinitary-chat.module.css";

const MAX_MESSAGE = 4000;
const TURN_ID = /^[A-Za-z0-9_-]{1,128}$/;
const READ_INTERVAL = 2000;

type Receipt = { status: "pending" | "failed" } | { status: "done"; text: string };
type HistoryRow = { id: string; input?: string; receipt: Receipt };
type Tracked = { id: string; phase: "pending" | "unknown" | "conflict" | "missing"; input?: string };

function receipt(value: unknown): Receipt {
  const row = value as { status?: unknown; text?: unknown } | null;
  if (row?.status === "pending" || row?.status === "failed") return { status: row.status };
  if (row?.status === "done" && typeof row.text === "string") return { status: "done", text: row.text };
  throw new Error("Unexpected receipt.");
}

function history(value: unknown): HistoryRow[] {
  const rows = (value as { turns?: unknown } | null)?.turns;
  if (!Array.isArray(rows)) throw new Error("Unexpected receipt history.");
  return rows.map(row => {
    if (typeof row?.id !== "string" || !TURN_ID.test(row.id) || typeof row.text !== "string") {
      throw new Error("Unexpected history row.");
    }
    return { id: row.id, input: row.text, receipt: receipt({ status: row.status, text: row.reply }) };
  });
}

function messageError(text: string): string {
  if (!text.trim()) return "Write a message first.";
  if (text.length > MAX_MESSAGE) return `Use at most ${MAX_MESSAGE.toLocaleString("en-US")} characters.`;
  if (/^[\p{Cf}\s]*\//u.test(text)) return "Slash commands are not supported. Write an ordinary message instead.";
  if (/\[manolo:/iu.test(text) || text.startsWith("[Continuity ") ||
      text.startsWith("[Telegram voice note — automatically transcribed; respond to the transcript, not as if the user sent typed text.]\n\n")) {
    return "Remove the reserved Manolo text marker.";
  }
  if (!text.isWellFormed() || [...text].some(char => {
    const code = char.charCodeAt(0);
    // Match the worker's control exclusions without removing tabs, newlines or carriage returns.
    return code < 32 && code !== 9 && code !== 10 && code !== 13 || code >= 127 && code <= 159 ||
      code >= 0x202a && code <= 0x202e || code >= 0x2066 && code <= 0x2069;
  })) return "Remove invalid Unicode or unsupported control characters.";
  return "";
}

function newTurnId(): string {
  // getRandomValues is also available on private HTTP origins where randomUUID may not be.
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join("");
}

const connected = () => navigator.onLine;
const initiallyConnected = () => true;
function watchConnection(notify: () => void) {
  window.addEventListener("online", notify);
  window.addEventListener("offline", notify);
  return () => {
    window.removeEventListener("online", notify);
    window.removeEventListener("offline", notify);
  };
}

export function InfinitaryChat({ session }: { session: WorkspaceSession }) {
  const [rows, setRows] = useState<HistoryRow[] | null>(null);
  const [draft, setDraft] = useState("");
  const [tracked, setTracked] = useState<Tracked>();
  const [busy, setBusy] = useState<"read" | "send" | null>(null);
  const [signingOut, setSigningOut] = useState(false);
  const [notice, setNotice] = useState("");
  const [invalid, setInvalid] = useState("");
  const online = useSyncExternalStore(watchConnection, connected, initiallyConnected);
  const operation = useRef<AbortController | null>(null);
  const logout = useRef<AbortController | null>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const transcript = useRef<HTMLElement>(null);
  const atTail = useRef(true);
  useEffect(() => {
    const area = transcript.current;
    if (area && atTail.current) area.scrollTop = area.scrollHeight;
  }, [rows]);
  // Only an opaque ID, scoped to this owner and agent, survives reload. Never store text or replay this turn.
  const recoveryKey = `manolo.infinitary.receipt:${JSON.stringify([session.user, session.agent])}`;
  const pending = rows?.find(row => row.receipt.status === "pending");
  const target: Tracked | undefined = tracked ?? (pending && { id: pending.id, phase: "pending" });
  const polling = target?.phase === "pending";

  function clearRecovery(id: string) {
    try {
      if (sessionStorage.getItem(recoveryKey) === id) sessionStorage.removeItem(recoveryKey);
    } catch { /* A remaining ID can only cause a read on the next load. */ }
  }

  function remember(id: string) {
    try {
      sessionStorage.setItem(recoveryKey, id);
      return true;
    } catch { return false; }
  }

  async function run(kind: "read" | "send", work: (signal: AbortSignal) => Promise<void>) {
    if (operation.current || logout.current || signInExpired()) return;
    const controller = new AbortController();
    operation.current = controller;
    setBusy(kind);
    try { await work(controller.signal); }
    finally {
      if (operation.current === controller) {
        operation.current = null;
        setBusy(null);
      }
    }
  }

  function accept(turn: Tracked, result: Receipt) {
    setRows(current => {
      const existing = current?.some(row => row.id === turn.id);
      if (current && existing) return current.map(row => row.id === turn.id ? { ...row, receipt: result } : row);
      // The response can outrun the history snapshot, or the row can have aged out. Retain the
      // authoritative receipt by ID even when this tab cannot reconstruct the original question.
      return [...(current ?? []), { id: turn.id, input: turn.input, receipt: result }].slice(-30);
    });
    if (turn.input !== undefined) setDraft(current => current === turn.input ? "" : current);
    if (result.status === "pending") {
      setTracked({ ...turn, phase: "pending" });
      setNotice("");
    } else {
      clearRecovery(turn.id);
      setTracked(undefined);
      setNotice(result.status === "done" ? "Reply received." : "No reply was confirmed. This receipt is closed, but stock work may still finish.");
    }
  }

  async function readReceipt(turn: Tracked, signal: AbortSignal) {
    try {
      const result = receipt(await workspaceRequest(`/api/turns/${turn.id}`, { privateChat: session, signal }));
      if (!signal.aborted && !signInExpired()) accept(turn, result);
    } catch (error) {
      if (signal.aborted || signInExpired()) return;
      if (requestStatus(error) === 404) {
        remember(turn.id);
        setTracked({ ...turn, phase: "missing" });
        setNotice("No receipt found. Check the native conversation before clearing this draft. Work might still finish.");
      } else {
        if (requestStatus(error) === 403) {
          remember(turn.id);
          setTracked({ ...turn, phase: "unknown" });
          setRows(null);
        }
        setNotice(`Could not check the original receipt. ${failureMessage(error)}`);
      }
    }
  }

  function refresh(initial = false) {
    return run("read", async signal => {
      let recovery = tracked;
      if (!recovery) {
        try {
          const id = sessionStorage.getItem(recoveryKey);
          if (id && TURN_ID.test(id)) recovery = { id, phase: "unknown" };
        } catch { /* Reads work without storage; a new send must first save its recovery ID. */ }
      }
      if (recovery) setTracked(recovery);
      setNotice("");
      try {
        const snapshot = history(await workspaceRequest("/api/turns", { privateChat: session, signal }));
        if (signal.aborted || signInExpired()) return;
        setRows(snapshot);
        if (recovery) {
          const { id } = recovery;
          const known = snapshot.find(row => row.id === id);
          if (known) accept(recovery, known.receipt);
          else await readReceipt(recovery, signal);
        } else if (!initial) setNotice("History refreshed.");
      } catch (error) {
        if (signal.aborted || signInExpired()) return;
        if (requestStatus(error) === 403) setRows(null);
        setNotice(`Could not read chat history. ${failureMessage(error)}`);
      }
    });
  }

  const load = useEffectEvent(() => { void refresh(true); });
  useEffect(() => {
    // A discarded mount never starts a read, and a late answer cannot mutate the next view.
    let mounted = true;
    void Promise.resolve().then(() => { if (mounted) load(); });
    return () => {
      mounted = false;
      operation.current?.abort();
      operation.current = null;
      logout.current?.abort();
      logout.current = null;
    };
  }, []);

  const poll = useEffectEvent(() => {
    if (target?.phase === "pending" && document.visibilityState === "visible") {
      void run("read", signal => readReceipt(target, signal));
    }
  });
  useEffect(() => {
    if (!polling || !online || signingOut) return;
    const timer = window.setInterval(() => poll(), READ_INTERVAL);
    return () => window.clearInterval(timer);
  }, [polling, online, signingOut]);

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (target || rows === null || !online) return;
    const error = messageError(draft);
    if (error) {
      setInvalid(error);
      composer.current?.focus();
      return;
    }
    await run("send", async signal => {
      const id = newTurnId();
      if (!remember(id)) {
        setNotice("Message not sent: this tab could not save a receipt ID for recovery after a reload.");
        return;
      }
      const turn: Tracked = { id, phase: "unknown", input: draft };
      setTracked(turn);
      setNotice("");
      try {
        const result = receipt(await workspaceRequest("/api/turns", { privateChat: session, method: "POST", body: { id, text: draft }, signal }));
        if (!signal.aborted && !signInExpired()) accept(turn, result);
      } catch (error) {
        if (signal.aborted || signInExpired()) return;
        const status = requestStatus(error);
        if (status === 429) {
          clearRecovery(id);
          setTracked(undefined);
          setNotice("The agent is busy with another message. Your draft was not sent. Wait for that turn to finish before sending.");
        } else if (status === 409) {
          setTracked({ id, phase: "conflict" });
          setNotice("This receipt ID is already in use. Your draft was not sent. Check the original receipt before continuing.");
        } else if (status !== undefined && [400, 403, 413, 415, 422].includes(status)) {
          clearRecovery(id);
          setTracked(undefined);
          if (status === 403) setRows(null);
          setNotice(`Message refused. Your draft was kept. ${failureMessage(error)}`);
        } else {
          // A lost acknowledgement isn't a refusal. Ask once about this ID, never submit it again.
          await readReceipt(turn, signal);
        }
      }
    });
  }

  async function signOut() {
    if (logout.current || signInExpired()) return;
    const controller = new AbortController();
    logout.current = controller;
    operation.current?.abort();
    operation.current = null;
    setBusy(null);
    setSigningOut(true);
    try {
      const result = await workspaceRequest<{ ok: boolean }>("/logout", { privateChat: session, method: "POST", body: {}, signal: controller.signal });
      if (result?.ok !== true) throw new Error("Unexpected sign-out response.");
      if (!controller.signal.aborted) renewSignIn();
    } catch {
      if (controller.signal.aborted || signInExpired()) return;
      logout.current = null;
      setSigningOut(false);
      setNotice("Could not confirm sign-out. Try signing out again or reload to check your session.");
    }
  }

  const locked = !online || !!target || rows === null || busy === "send" || signingOut;
  return <main className={styles.chat} aria-labelledby="private-chat-title">
    <header className={styles.header}>
      <div className={styles.identity}>
        <WorkspaceBrandMark />
        <div>
          <p className={styles.eyebrow}>Manolo <span aria-hidden="true">/</span> Infinitary</p>
          <h1 id="private-chat-title">Private chat</h1>
        </div>
      </div>
      {session.via === "cookie" && <Button variant="outline" type="button" disabled={signingOut || !online}
        onClick={() => void signOut()}>{signingOut ? "Signing out…" : "Sign out"}</Button>}
    </header>
    <div className={styles.context}>
      <p><LockKeyhole aria-hidden="true" /> <strong>{session.agent}</strong> <span>· Signed in as {session.user}</span></p>
      <Button variant="ghost" type="button" disabled={!!busy || !online || signingOut} onClick={() => void refresh()}>
        <RefreshCw aria-hidden="true" /> Refresh
      </Button>
    </div>
    <section className={styles.history} aria-label="Message history" ref={transcript} tabIndex={0} onScroll={event => {
      const area = event.currentTarget;
      atTail.current = area.scrollHeight - area.clientHeight - area.scrollTop < 24;
    }}>
      {rows === null ? <p className={styles.empty}>{busy === "read" ? "Reading chat history…" : "Chat history is unavailable."}</p>
        : rows.length === 0 ? <p className={styles.empty}>No messages yet. Write to {session.agent} to get started.</p>
          : <ol className={styles.turns}>{rows.map(row => <li key={row.id} className={styles.turn}>
            <div className={styles.question}><p className={styles.byline}>You</p>{row.input === undefined ? <p className={styles.cue}>Recovered receipt: {row.id}</p>
              : <p className={styles.text}>{row.input}</p>}</div>
            <div className={styles.answer}><p className={styles.byline}>{session.agent}</p>
              {row.receipt.status === "done" ? <p className={styles.text}>{row.receipt.text}</p>
                : <p className={styles.cue}>{row.receipt.status === "pending" ? "Waiting for a reply…" : "No reply confirmed."}</p>}
            </div>
          </li>)}</ol>}
    </section>
    <form className={styles.composer} onSubmit={send}>
      <label htmlFor="infinitary-message">Message</label>
      <textarea id="infinitary-message" ref={composer} value={draft} rows={3} readOnly={locked}
        aria-invalid={!!invalid} aria-describedby={invalid ? "infinitary-message-error" : "infinitary-message-hint"}
        onChange={event => { setDraft(event.target.value); setInvalid(""); }} />
      {invalid && <p id="infinitary-message-error" className={styles.error} role="alert">{invalid}</p>}
      <div className={styles.actions}>
        <p id="infinitary-message-hint">Plain text · Up to 4,000 characters</p>
        <Button type="submit" disabled={locked || !!busy || !draft.trim()}><Send aria-hidden="true" /> Send</Button>
      </div>
      <div className={styles.status}>
        <p role="status">{!online ? "You are offline. No message will be sent automatically when you reconnect. " : ""}
          {busy === "send" ? "Sending…" : notice || (polling ? "Waiting for a reply…" : target ? "Message outcome is unknown. Check the original receipt." : "")}</p>
        {target && busy !== "send" && <div className={styles.receipt}>
          <span>Receipt ID: <code>{target.id}</code></span>
          <Button type="button" variant="outline" disabled={!!busy || !online || signingOut}
            onClick={() => void run("read", signal => readReceipt(target, signal))}>Check status</Button>
          {target.phase === "missing" && <Button type="button" variant="outline" disabled={!!busy || signingOut}
            onClick={() => {
              clearRecovery(target.id);
              setTracked(undefined);
              setDraft("");
              setNotice("Draft cleared. Nothing was resent or cancelled.");
            }}>Clear draft</Button>}
        </div>}
      </div>
    </form>
  </main>;
}
