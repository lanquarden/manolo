"use client";

import {
  AppWindow, Boxes, FileText, Inbox, LayoutGrid, ListTodo, Menu, MessageCircleQuestion, MessageSquare, MessagesSquare,
  Pause, Play, UserRound, X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { KeyboardEvent } from "react";
import { Chat } from "@/components/chat";
import { Button } from "@/components/ui/button";
import { WorkspaceBrandMark } from "@/components/workspace-brand-mark";
import { inboxKey, inboxLinkRequest, INBOX_LINK_EVENT } from "@/app/inbox-target";
import { BrowserPanel } from "@/features/browser/browser-panel";
import { CapabilitiesPanel } from "@/features/capabilities/capabilities-panel";
import { DashboardPanel } from "@/features/dashboard/dashboard-panel";
import { InboxPanel } from "@/features/inbox/inbox-panel";
// The one owner of Task review drafts: the Inbox and the Tasks detail both show the same open item, so the text typed about
// it lives above both of them rather than in either panel.
import { ReviewDraftProvider } from "@/features/review/drafts";
import { ConversationsPanel, type ConversationSelection } from "@/features/conversations/conversations-panel";
import type { ConversationSummary } from "@/features/conversations/model";
import { createSessionListReader, indexSessions, INITIAL_SESSION_LIST, type SessionSummary } from "@/features/sessions/session-list";
import { requestSessions } from "@/features/sessions/sessions-api";
import { TasksPanel } from "@/features/tasks/tasks-panel";
import { createCountsReader, INITIAL_COUNTS, type CountsSnapshot } from "@/features/workspace/counts";
import { requestWorkspaceCounts } from "@/features/workspace/counts-api";
import {
  createWorkspaceFreshness,
  EVENT_TOPICS,
  readEventStream,
  type EventTopic,
  type FreshnessState,
  type WorkspaceEventFeed,
  type WorkspaceFreshness,
} from "@/features/workspace/events";
import { sidebarBadges } from "@/features/workspace/sidebar-badges";
import {
  isSignInExpired,
  renewSignIn,
  signInExpired,
  streamDenied,
  subscribeSignInExpired,
  subscribeStreamDenied,
  workspaceEventStream,
  workspaceRequest,
  WorkspaceRequestError,
  type WorkspaceSession,
} from "@/lib/workspace-api";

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

// The two badge glyphs each list uses: a Task that is running, one that is paused on a person or a block, an open question
// and an open report. The same four keys the badge model returns.
const badgeIcons = { running: Play, paused: Pause, questions: MessageCircleQuestion, reports: FileText } as const;

// Match the CSS breakpoint so the rail can move into the drawer when a phone rotates.
const mobileWidth = "(max-width: 47rem)";
const isMobileWidth = () => window.matchMedia(mobileWidth).matches;
const desktopSnapshot = () => false;
// The static export has no server render to hydrate: no page has seen a sign-in challenge before it runs.
const notExpired = () => false;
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
  // The card a link named (`/?inbox=task:<taskId>`). It is shell state because the tab the owner is on is: the link opens
  // the Inbox, and the panel only has to say whether it holds that row. What is tracked is exactly what the address bar
  // says, including *nothing*: a URL without a link clears the target, so going back to `/` cannot leave the tab naming a row
  // no address names. `nav` is what makes a repeat link a new request - a sender that asks for the same key again pressed
  // something, and a target string that did not change would leave the reader on whatever the owner had done since.
  const [inboxLink, setInboxLink] = useState<{ target?: string; nav: number }>({ nav: 0 });
  // The Inbox target the shell has already answered. A same-document navigation is a request only when it names a different
  // one; a repeat press of the link that names it again is a request the sender makes in the document (`INBOX_LINK_EVENT`).
  const handledLink = useRef<string | undefined>(undefined);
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
  const expired = useSyncExternalStore(subscribeSignInExpired, signInExpired, notExpired);
  // The stream's own refusal, apart from the sign-in: a 403 on the stream is the relay answering and refusing this session,
  // which no retry fixes. It latches like the sign-in does, and the scoped views are cleared the same way.
  const denied = useSyncExternalStore(subscribeStreamDenied, streamDenied, notExpired);
  // "This tab may no longer read": an ended sign-in or a refused stream. Both stop the loop and both take the scoped data
  // off the screen - a ledger that looks live behind a refusal is the shape of the bug this prompt exists to end.
  const ended = expired || denied;
  const [session, setSession] = useState<WorkspaceSession | null>(null);
  const [sessionStatus, setSessionStatus] = useState("");
  const [signingOut, setSigningOut] = useState(false);
  // The sidebar's counts live here rather than in a panel: the rail is visible before any panel has been opened, so one
  // reader in the shell answers for every badge. It is the only loop that reads them - and while the freshness stream is
  // healthy it is not a loop at all, because the stream says when to read.
  const [counts, setCounts] = useState<CountsSnapshot>(INITIAL_COUNTS);
  const countsReader = useRef<ReturnType<typeof createCountsReader> | null>(null);
  // The freshness feed: one stream for this tab, one coordinator for every panel in it. A panel subscribes to the topics it
  // renders; it never opens a stream of its own and never polls while this is healthy.
  const [freshness, setFreshness] = useState<FreshnessState>("idle");
  const freshnessRef = useRef<WorkspaceFreshness | null>(null);
  const healthyRef = useRef(false);
  const eventListeners = useRef(
    new Set<(topics: readonly EventTopic[]) => void | boolean | Promise<void | boolean>>()
  );
  const subscribeEvents = useCallback(
    (listener: (topics: readonly EventTopic[]) => void | boolean | Promise<void | boolean>) => {
      eventListeners.current.add(listener);
      return () => {
        eventListeners.current.delete(listener);
      };
    },
    []
  );
  const eventFeed = useMemo<WorkspaceEventFeed>(
    () => ({ healthy: freshness === "live", ended, subscribe: subscribeEvents }),
    [ended, freshness, subscribeEvents]
  );
  const tabs = useRef<Partial<Record<View, HTMLButtonElement | null>>>({});
  const menu = useRef<HTMLDialogElement>(null);
  const menuButton = useRef<HTMLButtonElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const mobile = useSyncExternalStore(watchMobileWidth, isMobileWidth, desktopSnapshot);
  const theme = useSyncExternalStore(watchTheme, themePreference, defaultTheme);
  const available = views.filter(item => item.key !== "browser" || session?.browser);

  // A link into the Inbox is answered at load and when the document says the owner asked for one - a same-document navigation
  // that names a new key, or a sender's own request (`INBOX_LINK_EVENT`) - never by a panel: this is the layer that owns which
  // tab is shown. Nothing is focused here - arriving on a linked page must not take the owner's focus - and a location with no
  // link leaves the workspace alone, though it does clear the target it was showing.
  //
  // A navigation is answered only when it is *about* the Inbox. `popstate` fires for every same-document navigation in this
  // document, and a location that still carries an `?inbox=` from an earlier entry is not evidence that the owner asked for
  // the Inbox now: traversing a hash-only entry while reading a Task dragged the owner back to the Inbox, with the linked row
  // reopened as well. So the target the shell already handles is left alone. A repeat press - which names the target the
  // address bar already names, and so changes nothing a navigation could carry - is a request the sender makes in the
  // document instead (`INBOX_LINK_EVENT`), and it is the only thing that re-opens a target this shell has already answered.
  useEffect(() => {
    const answer = (key: string | undefined) => {
      handledLink.current = key;
      setInboxLink((current) => ({
        target: key,
        // A navigation that names a key is a new request for the reader, even when it names the key it already names.
        nav: key === undefined ? current.nav : current.nav + 1,
      }));
      if (key === undefined) return;
      setRetained(current => (current.inbox ? current : { ...current, inbox: true }));
      setView("inbox");
    };
    const readAddress = () => {
      const key = inboxKey(window.location.search);
      // Not about the Inbox: a different hash, an anchor, an entry from another Task keeping a stale `?inbox=`. Leaving it
      // alone is what keeps the owner on the tab they are on.
      if (key === handledLink.current) return;
      answer(key);
    };
    readAddress();
    // A sender's own request for one key: the link pressed again while the address bar already names it.
    const onLink = (event: Event) => {
      const key = inboxLinkRequest((event as CustomEvent<unknown>).detail);
      if (key !== undefined) answer(key);
    };
    window.addEventListener("popstate", readAddress);
    window.addEventListener(INBOX_LINK_EVENT, onLink);
    return () => {
      window.removeEventListener("popstate", readAddress);
      window.removeEventListener(INBOX_LINK_EVENT, onLink);
    };
  }, []);

  useEffect(() => {
    const reader = createSessionListReader({ read: requestSessions, publish: setSessionList });
    sessionListReader.current = reader;
    return () => {
      sessionListReader.current = null;
      reader.dispose();
    };
  }, []);

  useEffect(() => {
    const reader = createCountsReader({
      read: requestWorkspaceCounts,
      publish: setCounts,
      isVisible: () => document.visibilityState === "visible",
      // The stream replaces the tick while it is healthy: a count changes because a commit said so, not because ten
      // seconds passed. The reader still owns the read (one in flight, coalesced, visibility aware), so the fallback and
      // the push path cannot disagree.
      isPolling: () => !healthyRef.current,
    });
    countsReader.current = reader;
    // A hidden tab keeps no loop; showing it again reads once and re-arms. Focus is the same signal for a window that was
    // visible but in the background, which is why both are wired here rather than a second poller.
    const onVisibility = () => (document.visibilityState === "visible" ? reader.show() : reader.hide());
    const onFocus = () => {
      if (document.visibilityState === "visible") void reader.refresh();
    };
    onVisibility();
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("focus", onFocus);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("focus", onFocus);
      countsReader.current = null;
      reader.dispose();
    };
  }, []);

  // A panel that changes a count (an answered question, a reviewed report) asks for one read instead of describing the
  // number itself: the pod's aggregate stays the only authority.
  const refreshCounts = useCallback(() => {
    void countsReader.current?.refresh();
  }, []);

  // One stream, one coordinator, for the life of the page. It is created after the counts reader so a baseline can ask for
  // a count read, and it never performs a read itself: onBaseline and onDirty fan out to the readers and panels that do,
  // which is what keeps every panel's own ordering guard in charge of what it shows.
  useEffect(() => {
    const listeners = eventListeners.current;
    const coordinator = createWorkspaceFreshness({
      connect: async (signal, onFrame) => {
        const response = await workspaceEventStream(signal);
        // A relay that does not have this route (404), is at capacity (429), or cannot reach the pod (503) is degradation,
        // never an empty workspace and never a sign-in problem: workspaceEventStream has already latched the one failure
        // that is a sign-in.
        if (!response.ok) throw new WorkspaceRequestError(response.status);
        await readEventStream(response.body, onFrame, signal);
      },
      onBaseline: async () => {
        // The handshake, a reset, a reconnect, a foreground or an online event: read what this tab shows once, now. The
        // readers answer whether their read was applied, and only then does the coordinator count this vector as covered -
        // a read that failed must not be remembered as the state the tab holds. The **counts** are one of those readers: a
        // badge that never updated is a count the vector does not cover, so it is awaited and counted like the rest.
        const countsApplied = countsReader.current?.refresh() ?? Promise.resolve(true);
        const results = await Promise.all([
          countsApplied.then(applied => applied !== false),
          ...[...listeners].map(listener => Promise.resolve(listener(EVENT_TOPICS))),
        ]);
        return results.every(result => result !== false);
      },
      onDirty: async (topics) => {
        // The same rule for a batch: it is covered only when every read it named landed. A `notes` commit moves no badge.
        const counts = topics.some(topic => topic !== "notes") ? countsReader.current?.refresh() : undefined;
        const results = await Promise.all([
          counts === undefined ? true : counts.then(applied => applied !== false),
          ...[...listeners].map(listener => Promise.resolve(listener(topics))),
        ]);
        return results.every(result => result !== false);
      },
      onStateChange: (state, detail) => {
        const wasHealthy = healthyRef.current;
        healthyRef.current = state === "live";
        setFreshness(state);
        // Losing a healthy stream re-arms the counts loop immediately with one read, so the fallback starts from the truth
        // rather than from the last number the stream delivered. A tab that *starts* degraded does not: its mount read is
        // already that read, and re-reading on every retry would be a poll under another name. A **planned close** (a
        // rotation) is not a loss either: the vector is durable and the reattach compares it, so it reads nothing here.
        if (wasHealthy && state !== "live" && !detail.plannedClose) void countsReader.current?.refresh();
      },
      isVisible: () => document.visibilityState === "visible",
      watchVisibility: (listener) => {
        document.addEventListener("visibilitychange", listener);
        return () => document.removeEventListener("visibilitychange", listener);
      },
      watchOnline: (listener) => {
        window.addEventListener("online", listener);
        return () => window.removeEventListener("online", listener);
      },
      // The one-way latch the rest of the workspace reads: a stream never retries behind a sign-in that ended, and never
      // retries one the relay refused outright.
      expired: () => signInExpired() || streamDenied(),
    });
    freshnessRef.current = coordinator;
    coordinator.start();
    return () => {
      freshnessRef.current = null;
      healthyRef.current = false;
      coordinator.stop();
    };
  }, []);

  // Once the sign-in is known to be over - or the relay refused the stream outright - the stream stops for good instead of
  // retrying behind a challenge or a refusal. The counts loop is disposed with it, and the badges render as *unknown* while
  // `ended` holds: no number read in a session that ended is shown as if it were still true.
  useEffect(() => {
    if (!ended) return;
    freshnessRef.current?.expire();
    countsReader.current?.dispose();
  }, [ended]);
  const countsShown = ended ? INITIAL_COUNTS : counts;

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
      renewSignIn();
    } catch (error) {
      // The session was already over, either in the relay's own words (401) or at the gateway. Signing in again is the only
      // useful next step, and it is the same entry the prompt uses.
      if ((error instanceof WorkspaceRequestError && error.status === 401) || isSignInExpired(error)) {
        setSigningOut(false);
        renewSignIn();
        return;
      }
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
        {available.map(({ key, label, icon: Icon }) => {
          // The badges are decorative and the description is what a screen reader hears: the tab's own name then spells out
          // the counts and the state each one counts, and claims nothing at all while the counts are unknown.
          const { badges, description } = key === "tasks" || key === "inbox"
            ? sidebarBadges(key, countsShown.counts)
            : { badges: [], description: "" };
          return <button key={key} type="button" role="tab"
            id={`${key}-tab`} aria-controls={`${key}-panel`} aria-selected={view === key} tabIndex={view === key ? 0 : -1}
            ref={element => { tabs.current[key] = element; }} onClick={() => {
              selectTab(key);
              menu.current?.close();
            }}
            onKeyDown={event => navigateTabs(event, key)}>
            <Icon aria-hidden="true" className="size-[1.15rem] shrink-0" /><span>{label}</span>
            {badges.length > 0 && <span className="workspace-tab-badges" aria-hidden="true">
              {badges.map(badge => {
                const BadgeIcon = badgeIcons[badge.key];
                return <span className="workspace-tab-badge" data-badge={badge.key}
                  data-zero={badge.count === 0 ? "true" : undefined} key={badge.key}>
                  <BadgeIcon aria-hidden="true" className="size-3 shrink-0" /><span>{badge.count}</span>
                </span>;
              })}
            </span>}
            {description && <span className="sr-only">, {description}</span>}
          </button>;
        })}
      </div>
      <div className="workspace-theme"><label htmlFor="workspace-theme">Theme</label>
        <select id="workspace-theme" value={theme} onChange={event => setTheme(event.target.value)}>
          {Object.entries(themes).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select>
      </div>
      <div className="workspace-account">
        <div className="workspace-identity"><UserRound aria-hidden="true" className="size-4 shrink-0 text-primary" />
          {/* A name is not a session: once the sign-in is known to be over the rail says so instead of implying it holds. */}
          <div className="min-w-0"><span>{expired ? "Sign-in expired" : "Signed in as"}</span>
            <strong>{session?.user ?? (sessionStatus ? "Unknown" : "Checking…")}</strong></div>
        </div>
        <button type="button" disabled={!session || signingOut || expired} onClick={() => void signOut()}>Sign out</button>
        {sessionStatus && <p role="status" className="workspace-session-status">{sessionStatus}</p>}
      </div>
    </aside>
  );

  return <div className="workspace-shell" data-freshness={freshness}>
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
      {/* The one prompt an ended sign-in gets. It sits above the panels rather than inside one, because the cause is the
          workspace's session and not any panel's read; the only control is this origin's own sign-in entry. */}
      {expired && <div className="workspace-expired" role="alert">
        <p><strong>Your Manolo sign-in expired.</strong> Nothing on this page is being sent or refreshed until you sign in
          again; a message Manolo could not confirm is kept for a status check, never resent.</p>
        <Button type="button" onClick={() => renewSignIn()}>Sign in again</Button>
      </div>}
      {/* The same prompt for the other cause: the relay answered the stream and refused it. It is not capacity and not an
          outage, so nothing retries it and nothing keeps showing what was read before it. */}
      {denied && !expired && <div className="workspace-expired" role="alert" data-stream="denied">
        <p><strong>This session may not use the workspace feed.</strong> The workspace has stopped refreshing and cleared
          what it was showing; sign in again to start a fresh one.</p>
        <Button type="button" onClick={() => renewSignIn()}>Sign in again</Button>
      </div>}
      {/* The one owner of the review drafts of the owner's open Task items: the Inbox and the Tasks detail both show the same
          item, so the notes typed about it live above both panels rather than in either one. */}
      <ReviewDraftProvider>
        {available.map(({ key, label }) => <section key={key} id={`${key}-panel`} role="tabpanel"
          aria-labelledby={`${key}-tab`} tabIndex={view === key ? 0 : -1} hidden={view !== key}
          className={key === "tasks" || key === "inbox" ? "workspace-panel workspace-panel-own-header" : "workspace-panel"}>
          {key === "chat" ? <Chat refreshToken={chatRefresh} onOpenTask={openTask} sessionsByTurn={sessionsByTurn}
            onOpenSession={openChatSession} onRefreshSessionsForTurn={refreshSessionsForTurn} /> : view === key || retained[key] ? <>
            {key !== "tasks" && key !== "inbox" && <header className="workspace-toolbar"><h1>{label}</h1></header>}
            <div className="workspace-view" data-view={key}>
              {key === "conversations" ? <ConversationsPanel active={view === "conversations"} selected={selectedConversation}
                onOpen={chooseConversation} onBack={() => setSelectedConversation(null)} />
                : key === "tasks" ? <TasksPanel key={linkedTask ?? "list"} visible={view === "tasks"} events={eventFeed} initialTaskId={linkedTask} />
                  : key === "dashboard" ? <DashboardPanel active={view === "dashboard"} /> : key === "browser" ? <BrowserPanel />
                    : key === "inbox" ? <InboxPanel events={eventFeed} visible={view === "inbox"} inboxTarget={inboxLink.target} inboxTargetNav={inboxLink.nav} onOpenTask={openTask} onOpenChat={openChat} onCountsChanged={refreshCounts} /> : <CapabilitiesPanel />}
            </div>
          </> : null}
        </section>)}
      </ReviewDraftProvider>
    </main>
  </div>;
}
