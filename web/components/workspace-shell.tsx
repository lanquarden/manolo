"use client";

import {
  AppWindow, Boxes, Inbox, LayoutGrid, ListTodo, Menu, MessageSquare, MessagesSquare, UserRound, X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { KeyboardEvent } from "react";
import { Chat } from "@/components/chat";
import { Button } from "@/components/ui/button";
import { WorkspaceBrandMark } from "@/components/workspace-brand-mark";
import { BrowserPanel } from "@/features/browser/browser-panel";
import { CapabilitiesPanel } from "@/features/capabilities/capabilities-panel";
import { DashboardPanel } from "@/features/dashboard/dashboard-panel";
import { InboxPanel } from "@/features/inbox/inbox-panel";
import { ConversationsPanel, type ConversationSelection } from "@/features/conversations/conversations-panel";
import type { ConversationSummary } from "@/features/conversations/model";
import { createSessionListReader, indexSessions, INITIAL_SESSION_LIST, type SessionSummary } from "@/features/sessions/session-list";
import { requestSessions } from "@/features/sessions/sessions-api";
import { TasksPanel } from "@/features/tasks/tasks-panel";
import { openRelaySignIn, workspaceRequest, WorkspaceRequestError, type WorkspaceSession } from "@/lib/workspace-api";

const views = [
  { key: "chat", label: "Chat", icon: MessageSquare },
  { key: "conversations", label: "Conversations", icon: MessagesSquare },
  { key: "tasks", label: "Tasks", icon: ListTodo },
  { key: "dashboard", label: "Dashboard", icon: LayoutGrid },
  { key: "browser", label: "Browser", icon: AppWindow },
  { key: "inbox", label: "Inbox", icon: Inbox },
  { key: "capabilities", label: "Capabilities", icon: Boxes },
] as const;
type View = (typeof views)[number]["key"];

// Match the CSS breakpoint so the rail can move into the drawer when a phone rotates.
const mobileWidth = "(max-width: 47rem)";
const isMobileWidth = () => window.matchMedia(mobileWidth).matches;
const desktopSnapshot = () => false;
function watchMobileWidth(update: () => void) {
  const media = window.matchMedia(mobileWidth);
  media.addEventListener("change", update);
  return () => media.removeEventListener("change", update);
}

const themes = { dark: "Dark", "solarized-light": "Solarized Light", "solarized-dark": "Solarized Dark" } as const;
type Theme = keyof typeof themes;
const themeKey = "manolo.theme";
const themeEvent = "manolo:theme";
let volatileTheme: Theme | undefined;
const isTheme = (value: string | null): value is Theme => value !== null && Object.hasOwn(themes, value);
const defaultTheme = (): Theme => "dark";
function themePreference(): Theme {
  try {
    const stored = localStorage.getItem(themeKey);
    if (isTheme(stored)) return stored;
  } catch { /* Preference stays available in memory when storage is disabled. */ }
  return volatileTheme ?? defaultTheme();
}
function watchTheme(update: () => void) {
  window.addEventListener("storage", update);
  window.addEventListener(themeEvent, update);
  return () => {
    window.removeEventListener("storage", update);
    window.removeEventListener(themeEvent, update);
  };
}
function setTheme(value: string) {
  if (!isTheme(value)) return;
  volatileTheme = value;
  try { localStorage.setItem(themeKey, value); } catch { /* Still apply this tab's selection. */ }
  document.documentElement.dataset.theme = value;
  window.dispatchEvent(new Event(themeEvent));
}

export function WorkspaceShell() {
  const [view, setView] = useState<View>("chat");
  const [linkedTask, setLinkedTask] = useState<string>();
  const [selectedConversation, setSelectedConversation] = useState<ConversationSelection | null>(null);
  const [sessionList, setSessionList] = useState(INITIAL_SESSION_LIST);
  const sessionListReader = useRef<ReturnType<typeof createSessionListReader> | null>(null);
  const sessionsByTurn = useMemo(() => indexSessions(sessionList.sessions), [sessionList.sessions]);
  const refreshSessionsForTurn = useCallback((pollWindowMs: number) => {
    sessionListReader.current?.refreshForTurn(pollWindowMs);
  }, []);
  // A panel keeps its draft, filter and open detail until the owner leaves the workspace, so every visited panel stays
  // mounted and hidden, exactly as the legacy DOM did.
  const [retained, setRetained] = useState<Partial<Record<View, boolean>>>({});
  const [chatRefresh, setChatRefresh] = useState(0);
  const [session, setSession] = useState<WorkspaceSession | null>(null);
  const [sessionStatus, setSessionStatus] = useState("");
  const [signingOut, setSigningOut] = useState(false);
  const tabs = useRef<Partial<Record<View, HTMLButtonElement | null>>>({});
  const menu = useRef<HTMLDialogElement>(null);
  const menuButton = useRef<HTMLButtonElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const mobile = useSyncExternalStore(watchMobileWidth, isMobileWidth, desktopSnapshot);
  const theme = useSyncExternalStore(watchTheme, themePreference, defaultTheme);
  const available = views.filter(item => item.key !== "browser" || session?.browser);

  useEffect(() => {
    const reader = createSessionListReader({ read: requestSessions, publish: setSessionList });
    sessionListReader.current = reader;
    return () => {
      sessionListReader.current = null;
      reader.dispose();
    };
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    if (!mobile) menu.current?.close();
  }, [mobile]);

  useEffect(() => {
    const controller = new AbortController();
    workspaceRequest<WorkspaceSession>("/api/session", { signal: controller.signal }).then(value => {
      if (typeof value.user !== "string" || !value.user || typeof value.agent !== "string" || !value.agent) throw new Error("Unexpected session response.");
      if (!controller.signal.aborted) setSession(value);
    }).catch(error => {
      if (controller.signal.aborted) return;
      setSessionStatus(error instanceof Error ? error.message : "Could not check the session.");
    });
    return () => controller.abort();
  }, []);

  async function signOut() {
    setSigningOut(true);
    setSessionStatus("Signing out…");
    try {
      const result = await workspaceRequest<{ ok: boolean }>("/logout", { method: "POST", body: {} });
      if (result.ok !== true) throw new Error("Unexpected sign-out response.");
      openRelaySignIn();
    } catch (error) {
      if (error instanceof WorkspaceRequestError && error.status === 401) return; // The request helper is navigating.
      setSigningOut(false);
      setSessionStatus("Could not sign out. Try again.");
    }
  }

  function selectTab(next: View) {
    // The desktop is a live stream: leaving its tab releases it, as the legacy page did, so it is never retained.
    if (next !== "browser") setRetained(current => (current[next] ? current : { ...current, [next]: true }));
    setView(next);
    // The list feeds Chat's work-session links, which are the only place a delegated session is still reached from.
    if (next === "conversations") void sessionListReader.current?.refresh();
  }

  function chooseConversation(summary: ConversationSummary) {
    setSelectedConversation(current => ({ kind: "conversation", id: summary.id, label: summary.label, version: (current?.version ?? 0) + 1 }));
  }

  // A Chat turn's related work session still opens its transcript. It is a detail view inside Conversations: work sessions
  // are not listed there, and the Sessions list they used to live in is gone.
  function openChatSession(summary: SessionSummary) {
    setSelectedConversation(current => ({ kind: "work-session", summary, version: (current?.version ?? 0) + 1 }));
    selectTab("conversations");
  }

  function openChat() {
    setChatRefresh(value => value + 1);
    selectTab("chat");
    (mobile ? menuButton.current : tabs.current.chat)?.focus();
  }

  function openTask(id: string) {
    setLinkedTask(id);
    setView("tasks");
    (mobile ? menuButton.current : tabs.current.tasks)?.focus();
  }

  function navigateTabs(event: KeyboardEvent<HTMLButtonElement>, current: View) {
    const index = available.findIndex(item => item.key === current);
    const step = event.key === "ArrowDown" || event.key === "ArrowRight" ? 1
      : event.key === "ArrowUp" || event.key === "ArrowLeft" ? -1 : 0;
    const next = event.key === "Home" ? available[0]
      : event.key === "End" ? available[available.length - 1]
        : step ? available[(index + step + available.length) % available.length] : undefined;
    if (!next) return;
    event.preventDefault();
    selectTab(next.key);
    tabs.current[next.key]?.focus();
  }

  const rail = (
    <aside className="workspace-rail" aria-label="Workspace">
      <div className="workspace-brand"><WorkspaceBrandMark /><div><strong>Manolo</strong><span>Household workspace</span></div>
        {mobile && <Button className="ml-auto size-11" variant="ghost" size="icon-lg" type="button"
          aria-label="Close workspace menu" onClick={() => menu.current?.close()}><X aria-hidden="true" /></Button>}
      </div>
      <div className="workspace-rail-label" aria-hidden="true">Workspace</div>
      <div className="workspace-tabs" role="tablist" aria-label="Workspace views">
        {available.map(({ key, label, icon: Icon }) => <button key={key} type="button" role="tab"
          id={`${key}-tab`} aria-controls={`${key}-panel`} aria-selected={view === key} tabIndex={view === key ? 0 : -1}
          ref={element => { tabs.current[key] = element; }} onClick={() => {
            selectTab(key);
            menu.current?.close();
          }}
          onKeyDown={event => navigateTabs(event, key)}>
          <Icon aria-hidden="true" className="size-[1.15rem] shrink-0" /><span>{label}</span>
        </button>)}
      </div>
      <div className="workspace-theme"><label htmlFor="workspace-theme">Theme</label>
        <select id="workspace-theme" value={theme} onChange={event => setTheme(event.target.value)}>
          {Object.entries(themes).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select>
      </div>
      <div className="workspace-account">
        <div className="workspace-identity"><UserRound aria-hidden="true" className="size-4 shrink-0 text-primary" />
          <div className="min-w-0"><span>Signed in as</span><strong>{session?.user ?? (sessionStatus ? "Unknown" : "Checking…")}</strong></div>
        </div>
        <button type="button" disabled={!session || signingOut} onClick={() => void signOut()}>Sign out</button>
        {sessionStatus && <p role="status" className="workspace-session-status">{sessionStatus}</p>}
      </div>
    </aside>
  );

  return <div className="workspace-shell">
    <header className="workspace-mobile-header">
      <Button ref={menuButton} className="size-11" variant="ghost" size="icon-lg" type="button"
        aria-label="Open workspace menu" aria-haspopup="dialog" aria-controls="workspace-menu" aria-expanded={mobile && menuOpen}
        onClick={event => {
          const drawer = menu.current;
          if (!drawer || !mobile) return;
          // Touch browsers don't always focus clicked buttons. Give the dialog a focus target to restore on close.
          event.currentTarget.focus();
          drawer.showModal();
          tabs.current[view]?.focus();
          setMenuOpen(true);
        }}><Menu aria-hidden="true" className="size-5" /></Button>
      <strong>Manolo</strong>
    </header>
    {/* A native Sheet-style dialog handles Escape, background inertness and focus under the relay's strict CSP. */}
    <dialog ref={menu} id="workspace-menu" className="workspace-menu" aria-label="Workspace menu"
      onClose={event => setMenuOpen(event.currentTarget.open)}
      onClick={event => { if (event.target === event.currentTarget) event.currentTarget.close(); }}>
      {mobile && rail}
    </dialog>
    {!mobile && rail}
    <main className="workspace-main" aria-label="Manolo workspace">
      {available.map(({ key, label }) => <section key={key} id={`${key}-panel`} role="tabpanel"
        aria-labelledby={`${key}-tab`} tabIndex={view === key ? 0 : -1} hidden={view !== key}
        className={key === "tasks" || key === "inbox" ? "workspace-panel workspace-panel-own-header" : "workspace-panel"}>
        {key === "chat" ? <Chat refreshToken={chatRefresh} onOpenTask={openTask} sessionsByTurn={sessionsByTurn}
          onOpenSession={openChatSession} onRefreshSessionsForTurn={refreshSessionsForTurn} /> : view === key || retained[key] ? <>
          {key !== "tasks" && key !== "inbox" && <header className="workspace-toolbar"><h1>{label}</h1></header>}
          <div className="workspace-view" data-view={key}>
            {key === "conversations" ? <ConversationsPanel active={view === "conversations"} selected={selectedConversation}
              onOpen={chooseConversation} onBack={() => setSelectedConversation(null)} />
              : key === "tasks" ? <TasksPanel key={linkedTask ?? "list"} visible={view === "tasks"} initialTaskId={linkedTask} />
                : key === "dashboard" ? <DashboardPanel active={view === "dashboard"} /> : key === "browser" ? <BrowserPanel />
                  : key === "inbox" ? <InboxPanel onOpenTask={openTask} onOpenChat={openChat} /> : <CapabilitiesPanel />}
          </div>
        </> : null}
      </section>)}
    </main>
  </div>;
}
