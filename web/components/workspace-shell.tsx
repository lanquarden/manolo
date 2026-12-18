"use client";

import {
  Activity, AppWindow, Boxes, FileText, Inbox, LayoutGrid, ListTodo, Menu, MessageCircleQuestion, MessageSquare,
  MessagesSquare, Pause, Play, UserRound, UsersRound, X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { KeyboardEvent } from "react";
import { Chat } from "@/components/chat";
import { InfinitaryChat } from "@/components/infinitary-chat";
import { Button } from "@/components/ui/button";
import { WorkspaceBrandMark } from "@/components/workspace-brand-mark";
import {
  ACTIVITY_SECTION, BLUEPRINT_PARAM, capabilitiesLink, capabilitiesTarget, CAPABILITIES_SECTION, INBOX_SECTION,
  REVISION_PARAM, SECTION_PARAM, sectionTarget, TASKS_SECTION,
} from "@/app/capabilities-target";
import { inboxKey, inboxLinkRequest, INBOX_LINK_EVENT } from "@/app/inbox-target";
import { executionLinks, namesExecution } from "@/app/execution-link";
import { linkSearch } from "@/app/link-param";
import { isSessionId, sessionKey, sessionLink } from "@/app/session-target";
import { isTaskId, taskKey, taskLink } from "@/app/task-target";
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
import { sharedBoards, sharedLink, sharedTarget } from "@/features/shared/model";
import { SharedPanel } from "@/features/shared/shared-panel";
import { PlanOfferDialog } from "@/features/tasks/plan-offer-dialog";
import { TasksPanel, type TaskSurfaceMode } from "@/features/tasks/tasks-panel";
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
  failureMessage,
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
  // The same panel as Tasks, on its other view: private Task activity, newest update first. Not a second list or a second
  // read - the tab moves the one Tasks surface between its scopes and its feed.
  { key: "activity", label: "Activity", icon: Activity },
  { key: "shared", label: "Shared", icon: UsersRound },
  { key: "dashboard", label: "Dashboard", icon: LayoutGrid },
  { key: "browser", label: "Browser", icon: AppWindow },
  { key: "inbox", label: "Inbox", icon: Inbox },
  { key: "capabilities", label: "Capabilities", icon: Boxes },
] as const;
type View = (typeof views)[number]["key"];

// The two badge glyphs each list uses: a Task that is running, one that is paused on a person or a block, an open question
// and an open report. The same four keys the badge model returns.
// A Shared address is never also a link to a personal record, even when Shared is disabled.
function sharedAddress(search: string) {
  return new URLSearchParams(search).getAll(SECTION_PARAM).includes("shared");
}

function privateSearch() {
  const search = window.location.search;
  return sharedAddress(search) ? "" : search;
}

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
  const [session, setSession] = useState<WorkspaceSession>();
  const [problem, setProblem] = useState("");
  const expired = useSyncExternalStore(subscribeSignInExpired, signInExpired, notExpired);
  const theme = useSyncExternalStore(watchTheme, themePreference, defaultTheme);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  // Do not mount either workspace's readers before this authenticated response selects the view.
  useEffect(() => {
    const controller = new AbortController();
    void Promise.resolve().then(async () => {
      if (controller.signal.aborted) return;
      try {
        const value = await workspaceRequest<WorkspaceSession>("/api/session", { signal: controller.signal });
        if (typeof value?.user !== "string" || !value.user || typeof value.agent !== "string" || !value.agent) {
          throw new Error("Unexpected session response.");
        }
        if (!controller.signal.aborted && !signInExpired()) {
          setSession(value);
        }
      } catch (error) {
        if (!controller.signal.aborted) setProblem(`Could not check the session. ${failureMessage(error)}`);
      }
    });
    return () => controller.abort();
  }, []);

  if (session?.workspace === "infinitary" && !expired) return <InfinitaryChat session={session} />;
  if (session && session.workspace !== "infinitary") return <PiWorkspaceShell session={session} />;
  return <main aria-label="Manolo workspace" className="mx-auto max-w-xl p-6">
    {expired ? <div className="workspace-expired" role="alert">
      <p>Your Manolo sign-in expired. Nothing will be sent automatically when you sign in again.</p>
      <Button type="button" onClick={renewSignIn}>Sign in again</Button>
    </div> : problem ? <div className="workspace-expired" role="alert">
      <p>{problem}</p><Button type="button" onClick={renewSignIn}>Reload</Button>
    </div> : <p role="status">Checking sign-in…</p>}
  </main>;
}

function PiWorkspaceShell({ session }: { session: WorkspaceSession }) {
  const [view, setView] = useState<View>("chat");
  const [planOffer, setPlanOffer] = useState<string>();
  // The card a link named (`/?inbox=task:<itemId>`). It is shell state because the tab the owner is on is: the link opens
  // the Inbox, and the panel only has to say whether it holds that row. What is tracked is exactly what the address bar
  // says, including *nothing*: a URL without a link clears the target, so going back to `/` cannot leave the tab naming a row
  // no address names. `nav` is what makes a repeat link a new request - a sender that asks for the same key again pressed
  // something, and a target string that did not change would leave the reader on whatever the owner had done since.
  const [inboxLink, setInboxLink] = useState<{ target?: string; nav: number }>({ nav: 0 });
  // The Inbox target the shell has already answered. A same-document navigation is a request only when it names a different
  // one; a repeat press of the link that names it again is a request the sender makes in the document (`INBOX_LINK_EVENT`).
  const handledLink = useRef<string | undefined>(undefined);
  // The Task detail a location names (`/?task=<taskId>`). Like the Inbox key it is shell state: the link opens the Tasks tab
  // on one authorized detail and the panel only has to read it. What is tracked is the *request* - a Task ID and a count of
  // how many times the shell has asked for it - and the panel answers each count once by opening that detail or by going back
  // to its list. It is not a controlled value: the panel keeps its selection, its filters and its focus, so a link, a Back or
  // a press from Chat moves it without rebuilding it. The panel's own row presses and its Back are reported back through
  // `taskShown`; this only decides what to ask for and keeps the address bar true to it.
  const [taskPanel, setTaskPanel] = useState<{ id?: string; nav: number }>({ nav: 0 });
  const [capabilitiesRequest, setCapabilitiesRequest] = useState<{ blueprint?: string; revision?: string; nav: number }>({ nav: 0 });
  // The Task detail the panel is actually showing (its own row presses included) and the Task the shell has already answered
  // from a location. A location that names the Task already answered is not evidence the owner asked for it now - the same
  // rule the Inbox target follows - and a location that names nothing closes only a detail something was showing.
  const shownTask = useRef<string | undefined>(undefined);
  const handledTask = useRef<string | undefined>(undefined);
  // The tab a press opened a Task from. A press is the one case where the owner's previous surface is not in the address
  // bar, so going back from the direct link it wrote has nothing else to return them to.
  const taskReturnView = useRef<View | undefined>(undefined);
  const [selectedConversation, setSelectedConversation] = useState<ConversationSelection | null>(null);
  // The work-session detail a location names (`/?session=<id>`), the other execution link beside `?task=`. The selection
  // itself is the Conversations panel's; these two refs only keep the address true to it: what the panel shows, and what the
  // shell has already answered from a location (a session the location still names is not evidence the owner asked again).
  const shownSession = useRef<string | undefined>(undefined);
  const handledSession = useRef<string | undefined>(undefined);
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
  const boards = useMemo(() => sharedBoards(session.sharedBoards), [session]);
  const available = views.filter(item => (item.key !== "browser" || session.browser) &&
    (item.key !== "shared" || boards.length > 0));
  const [sharedSearch, setSharedSearch] = useState("");
  const sharedReturn = useRef<View>("chat");

  useEffect(() => {
    if (!boards.length) return;
    const readAddress = () => {
      const search = window.location.search;
      if (sharedAddress(search)) {
        setSharedSearch(search);
        setView("shared");
      } else {
        const previous = sharedReturn.current;
        setView(current => current === "shared" ? previous : current);
      }
    };
    readAddress();
    window.addEventListener("popstate", readAddress);
    return () => window.removeEventListener("popstate", readAddress);
  }, [boards]);

  // A link into a Task detail is answered at load and on a same-document navigation - never by a panel: this is the layer that
  // owns which tab is shown. The shell focuses nothing here; the opened detail follows the pane's own rule and puts the
  // keyboard on its heading, exactly as a row press does. A location that names no Task leaves the tab alone unless the address
  // had named a detail, which is then closed: an address that no longer names a detail must not keep showing one.
  //
  // The tab an address names is one rule shared with the Inbox effect below, so an address shows the same surface however it
  // is reached: a Task it names is the detail's tab, and the Inbox card beside it is the link the owner arrived on - kept, and
  // shown by the Inbox tab - rather than a second request for the tab. Without it the tab would depend on which effect ran last
  // (the Inbox on arrival, the detail on reload), and a press could not be undone by Back. An address that names no Task is the
  // card's, and only a surface that is not in the address at all (Chat) is remembered here. This effect runs first, so an
  // address naming both is decided here before the Inbox answers its own key.
  useEffect(() => {
    const answer = (key: string | undefined) => {
      handledTask.current = key;
      const search = privateSearch();
      if (key === undefined) {
        // Back to the list, because the address no longer names a detail. A panel already showing the list is left alone:
        // there is nothing to close, and asking it again would drop the owner's filters for a fact that did not change.
        if (shownTask.current === undefined) return;
        shownTask.current = undefined;
        setTaskPanel(current => ({ nav: current.nav + 1 }));
        // The tab is what the address names now: an Inbox card beside where the detail was is the card's own tab, and a
        // surface the owner pressed from (Chat) is not in the address at all, so it is the one thing remembered here.
        const previous = taskReturnView.current;
        taskReturnView.current = undefined;
        if (inboxKey(search) !== undefined) {
          setRetained(current => (current.inbox ? current : { ...current, inbox: true }));
          setView("inbox");
          return;
        }
        // Back from the detail a press opened: the surface the owner left is theirs, once.
        if (previous !== undefined && sectionTarget(search) === undefined) setView(previous);
        return;
      }
      // The same Task the panel already shows is not a new selection: the link only brings its tab forward.
      if (shownTask.current !== key) {
        shownTask.current = key;
        setTaskPanel(current => ({ id: key, nav: current.nav + 1 }));
      }
      setRetained(current => (current.tasks ? current : { ...current, tasks: true }));
      // The surface stays: Tasks and Activity are one panel, so a Task link opened from the Activity feed returns to the
      // feed rather than moving the owner to the other tab. Anywhere else, a Task detail is the Tasks tab's.
      const section = sectionTarget(search);
      setView(current => (section === ACTIVITY_SECTION || current === "activity" ? "activity" : "tasks"));
    };
    const readAddress = () => {
      const key = taskKey(privateSearch());
      // Not about this Task: another tab, an anchor, an entry that still carries the `?task=` of a detail the shell already
      // answered. Leaving it alone is what keeps the owner where they are.
      if (key === handledTask.current) return;
      answer(key);
    };
    readAddress();
    window.addEventListener("popstate", readAddress);
    return () => window.removeEventListener("popstate", readAddress);
  }, []);

  // A link into one work session is answered here for the same reason the Task link is: the tab and the detail the owner
  // is on are shell state, and the Conversations panel only has to read the ID it is handed. A location that also names a
  // Task is that Task's surface (`sessionKey` declines the session key), so the session is answered only when the address
  // names it alone; Back out of the Task then leaves the session's own address, which this answers. A location that stops
  // naming one closes the session it was showing and nothing else - a conversation detail was never in the address.
  useEffect(() => {
    const answer = (key: string | undefined) => {
      handledSession.current = key;
      if (key === undefined) {
        if (shownSession.current === undefined) return;
        shownSession.current = undefined;
        setSelectedConversation(current => (current?.kind === "work-session" ? null : current));
        // The tab is what the address names now, and a card beside where the session was is the card's own tab - the same
        // rule a Task detail's Back follows above. Without it, Back from a session opened over an Inbox link left
        // Conversations selected with no detail, a surface the address does not name.
        if (inboxKey(privateSearch()) !== undefined) {
          setRetained(current => (current.inbox ? current : { ...current, inbox: true }));
          setView("inbox");
        }
        return;
      }
      // The session the panel already shows is not a new request: the address still names what is on screen. The tab is
      // still the address's, though - a Back to this entry after a Task press moved the owner elsewhere returns here.
      setRetained(current => (current.conversations ? current : { ...current, conversations: true }));
      setView("conversations");
      if (shownSession.current === key) return;
      shownSession.current = key;
      setSelectedConversation(current => ({ kind: "work-session", id: key, version: (current?.version ?? 0) + 1 }));
    };
    const readAddress = () => {
      const key = sessionKey(privateSearch());
      // Not about this session: a different hash, an anchor, or an entry that still carries the link of a detail the shell
      // already answered. Leaving it alone keeps the owner where they are.
      if (key === handledSession.current) return;
      answer(key);
    };
    readAddress();
    window.addEventListener("popstate", readAddress);
    return () => window.removeEventListener("popstate", readAddress);
  }, []);

  // A link into the Inbox is answered at load and when the document says the owner asked for one - a same-document navigation
  // that names a new key, or a sender's own request (`INBOX_LINK_EVENT`) - never by a panel: this is the layer that owns which
  // tab is shown. Nothing is focused here - arriving on a linked page must not take the owner's focus - and a location with no
  // link leaves the workspace alone, though it does clear the target it was showing. The card is still opened and kept beside an
  // address that names a Task: that address is the Task detail's surface (the rule above), and the card is reached by this tab.
  //
  // A navigation is answered only when it is *about* the Inbox. `popstate` fires for every same-document navigation in this
  // document, and a location that still carries an `?inbox=` from an earlier entry is not evidence that the owner asked for
  // the Inbox now: traversing a hash-only entry while reading a Task dragged the owner back to the Inbox, with the linked row
  // reopened as well. So the target the shell already handles is left alone. A repeat press - which names the target the
  // address bar already names, and so changes nothing a navigation could carry - is a request the sender makes in the
  // document instead (`INBOX_LINK_EVENT`), and it is the only thing that re-opens a target this shell has already answered.
  useEffect(() => {
    const answer = (key: string | undefined, tab: boolean) => {
      handledLink.current = key;
      setInboxLink((current) => ({
        target: key,
        // A navigation that names a key is a new request for the reader, even when it names the key it already names.
        nav: key === undefined ? current.nav : current.nav + 1,
      }));
      if (key === undefined) return;
      setRetained(current => (current.inbox ? current : { ...current, inbox: true }));
      if (tab) setView("inbox");
    };
    const readAddress = () => {
      const key = inboxKey(privateSearch());
      // Not about the Inbox: a different hash, an anchor, an entry from another Task keeping a stale `?inbox=`. Leaving it
      // alone is what keeps the owner on the tab they are on.
      if (key === handledLink.current) return;
      // An address that names an execution detail is that detail's surface (see the Task and session effects above): the
      // card is opened and kept for the Inbox tab, but the Task's or the work session's tab is the one the address names.
      // Both links outrank it, so a card beside either does not take the tab on arrival.
      answer(key, !namesExecution(window.location.search));
    };
    readAddress();
    // A sender's own request for one key: the link pressed again while the address bar already names it. It is a press, so it
    // takes the tab whatever else the address names.
    const onLink = (event: Event) => {
      const key = inboxLinkRequest((event as CustomEvent<unknown>).detail);
      if (key !== undefined) answer(key, true);
    };
    window.addEventListener("popstate", readAddress);
    window.addEventListener(INBOX_LINK_EVENT, onLink);
    return () => {
      window.removeEventListener("popstate", readAddress);
      window.removeEventListener(INBOX_LINK_EVENT, onLink);
    };
  }, []);

  useEffect(() => {
    const readAddress = () => {
      const search = privateSearch();
      const section = sectionTarget(search);
      // One original turn and one saved offer. An execution link takes precedence.
      const offers = new URLSearchParams(search).getAll("planOffer");
      const execution = namesExecution(search);
      setPlanOffer(!execution && section === TASKS_SECTION && offers.length === 1 &&
        /^[A-Za-z0-9_-]{1,128}:[A-Za-z0-9_-]{1,128}$/.test(offers[0]) ? offers[0] : undefined);
      if (execution) {
        if (section !== CAPABILITIES_SECTION) {
          setCapabilitiesRequest((current) => (current.blueprint === undefined && current.revision === undefined ? current : { nav: current.nav }));
        }
        return;
      }
      // The Inbox tab's own section: `/?section=inbox` shows the queue and names no card, which is the one link a surface
      // outside this workspace may write (see `messaging.md#inbox-decisions-over-chat`).
      if (section === INBOX_SECTION) {
        setRetained((current) => (current.inbox ? current : { ...current, inbox: true }));
        setView("inbox");
        setCapabilitiesRequest((current) => (current.blueprint === undefined && current.revision === undefined ? current : { nav: current.nav }));
        return;
      }
      if (section === ACTIVITY_SECTION || section === TASKS_SECTION) {
        setRetained((current) => (current[section] ? current : { ...current, [section]: true }));
        setView(section);
        setCapabilitiesRequest((current) => (current.blueprint === undefined && current.revision === undefined ? current : { nav: current.nav }));
        return;
      }
      const target = capabilitiesTarget(search);
      if (!target) {
        setCapabilitiesRequest((current) => (current.blueprint === undefined && current.revision === undefined ? current : { nav: current.nav }));
        return;
      }
      setRetained((current) => (current.capabilities ? current : { ...current, capabilities: true }));
      setView("capabilities");
      setCapabilitiesRequest((current) => ({ blueprint: target.blueprint, revision: target.revision, nav: current.nav + 1 }));
    };
    readAddress();
    window.addEventListener("popstate", readAddress);
    return () => window.removeEventListener("popstate", readAddress);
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
    if (!mobile) menu.current?.close();
  }, [mobile]);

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

  function stripCapabilitiesParams(search: string): string {
    const params = new URLSearchParams(search);
    let changed = false;
    for (const key of [SECTION_PARAM, BLUEPRINT_PARAM, REVISION_PARAM]) {
      if (params.has(key)) {
        params.delete(key);
        changed = true;
      }
    }
    if (!changed) return search;
    const query = params.toString();
    return query ? `?${query}` : "";
  }

  function navigateShared(href: string) {
    window.history.pushState(window.history.state, "", href);
    // Let the existing address readers retire any private detail and answer it again on Back.
    window.dispatchEvent(new PopStateEvent("popstate"));
  }

  function selectTab(next: View) {
    // Choosing a tab is the owner moving on: a Task link's previous surface is not waiting behind the next history event.
    taskReturnView.current = undefined;
    if (next === "shared") {
      if (view !== "shared") {
        sharedReturn.current = view;
        navigateShared(sharedLink(sharedTarget(sharedSearch, boards) ?? { board: boards[0] }));
      }
      return;
    }
    const section = sectionTarget(window.location.search);
    if (sharedAddress(window.location.search)) {
      window.history.replaceState(window.history.state, "", window.location.pathname);
    } else if (section !== undefined && next !== section) {
      const cleaned = stripCapabilitiesParams(window.location.search);
      if (cleaned !== window.location.search) {
        window.history.replaceState(window.history.state, "", `${window.location.pathname}${cleaned}${window.location.hash}`);
      }
    }
    // The desktop is a live stream: leaving its tab releases it, as the legacy page did, so it is never retained.
    if (next !== "browser") setRetained(current => (current[next] ? current : { ...current, [next]: true }));
    setView(next);
    // The list feeds Chat's work-session links, which are the only place a delegated session is still reached from.
    if (next === "conversations") void sessionListReader.current?.refresh();
  }

  function chooseConversation(summary: ConversationSummary) {
    // A conversation row is not the work session an address may still name: one press names one detail, so the link goes
    // with the selection it replaced.
    if (shownSession.current !== undefined) {
      shownSession.current = undefined;
      writeSessionLink(undefined, "replace");
    }
    setSelectedConversation(current => ({ kind: "conversation", id: summary.id, label: summary.label, version: (current?.version ?? 0) + 1 }));
  }

  // A Chat turn's related work session opens its transcript. It is a detail view inside Conversations - work sessions are
  // not listed there - and it leaves a direct link behind, exactly as a Task press does: a branch summary is an execution
  // the owner can copy, reload or return to.
  function openChatSession(summary: SessionSummary) {
    openSession(summary.id);
  }

  function openSession(id: string) {
    if (!isSessionId(id)) return;
    shownSession.current = id;
    writeSessionLink(id, "push");
    setSelectedConversation(current => ({ kind: "work-session", id, version: (current?.version ?? 0) + 1 }));
    selectTab("conversations");
  }

  // The panel's Back: the list behind the detail, and an address that no longer names the session it left. A conversation
  // that was never in the address is closed the same way, without touching the link beside it.
  function closeConversation() {
    const closing = selectedConversation;
    setSelectedConversation(null);
    if (closing?.kind !== "work-session") return;
    shownSession.current = undefined;
    writeSessionLink(undefined, "replace");
  }

  function openCapabilities(blueprintId: string, revision?: string) {
    const href = capabilitiesLink(blueprintId, revision);
    if (!href) return;
    shownTask.current = undefined;
    handledTask.current = undefined;
    shownSession.current = undefined;
    handledSession.current = undefined;
    taskReturnView.current = undefined;
    setTaskPanel((current) => ({ nav: current.nav + 1 }));
    window.history.pushState(window.history.state, "", `${window.location.pathname}${href}${window.location.hash}`);
    setRetained((current) => (current.capabilities ? current : { ...current, capabilities: true }));
    setView("capabilities");
    setCapabilitiesRequest((current) => ({ blueprint: blueprintId, revision, nav: current.nav + 1 }));
    (mobile ? menuButton.current : tabs.current.capabilities)?.focus();
  }

  function openChat() {
    setChatRefresh(value => value + 1);
    selectTab("chat");
    (mobile ? menuButton.current : tabs.current.chat)?.focus();
  }

  // A press that opens one Task detail - Chat's Task notice, an Inbox item, or a Tasks row - leaves a direct link behind: the
  // address names the Task on screen, so a reload, a copied URL or a return by history lands on the same authorized detail.
  // The detail itself is read by the panel, never here.
  function openTask(id: string) {
    if (!isTaskId(id)) return;
    // The Task already on screen is not a second selection: the press brings its tab forward and leaves the detail (and the
    // read behind it) alone.
    const already = shownTask.current === id;
    // The tab this press leaves: what Back returns to when the location no longer names a Task.
    taskReturnView.current = view === "tasks" ? undefined : view;
    shownTask.current = id;
    writeTaskLink(id, "push");
    if (!already) setTaskPanel(current => ({ id, nav: current.nav + 1 }));
    setRetained(current => (current.tasks ? current : { ...current, tasks: true }));
    // The same panel answers this press on either view, so the owner keeps the tab they were on: pressing a Task link from
    // the Activity feed opens the detail there, and only a press from another surface moves them to Tasks.
    const surface = view === "activity" ? "activity" : "tasks";
    setView(current => (current === "activity" ? "activity" : "tasks"));
    (mobile ? menuButton.current : tabs.current[surface])?.focus();
  }

  // Every link write lands here first: the address a write leaves is what the shell has answered, for both execution links
  // at once. A write of an open detail retires the other link's key (one address names one detail), so recording only the
  // key it minted would leave the displaced detail looking like a location already handled - and Back to that detail's own
  // entry, which still names it, would leave the owner on the tab the write moved them to. Reading both keys back from the
  // address is the one rule that keeps the two links in step, including a write that changed nothing.
  //
  // The `written` key is the one this write answered: its caller opened that detail, or closed it. The other key can only
  // survive a *close* - `taskLink(…, undefined)` retires `task` alone and `sessionLink(…, undefined)` retires `session`
  // alone - and while the closed detail was in the address that key was declined, not answered. So it is cleared here and
  // the write replays the address as a traversal: the effect that owns the key answers the detail the close exposed,
  // instead of leaving the address naming a transcript no surface would open.
  function markAnswered(search: string, written: "task" | "session") {
    const links = executionLinks(search);
    if (written === "task") {
      handledTask.current = links.task;
      handledSession.current = undefined;
    } else {
      handledSession.current = links.session;
      handledTask.current = undefined;
    }
    return links;
  }

  // The address names the Task detail on screen, or none when the panel went back to its list. Only the `task` parameter is
  // touched: an Inbox key beside it is the link the owner arrived on. `push` for a detail just opened, so the surface it was
  // opened from is one Back away; `replace` for one the panel closed itself, which is not a navigation the owner asked for.
  function writeTaskLink(id: string | undefined, mode: "push" | "replace") {
    const baseSearch = taskLink(privateSearch(), id);
    const search = id !== undefined && capabilitiesTarget(baseSearch) !== undefined
      ? stripCapabilitiesParams(baseSearch)
      : baseSearch;
    const links = markAnswered(search, "task");
    if (search === window.location.search) return;
    // The app router's own history state is carried across untouched: without its mark a traversal is a full page reload, and
    // this entry is this document's, not another one's.
    const write = mode === "push" ? window.history.pushState : window.history.replaceState;
    write.call(window.history, window.history.state, "", `${window.location.pathname}${search}${window.location.hash}`);
    // A session left beside the Task this write closed is the address's detail for the first time, so the address is read
    // again exactly as a traversal of it would be.
    if (links.session !== undefined) window.dispatchEvent(new PopStateEvent("popstate"));
  }

  // The work session's own direct link, the Task link's sibling. `push` for a detail just opened, so the surface the press
  // left is one Back away; `replace` for one the panel closed itself. Only the execution keys are touched: the Inbox key
  // beside them is the link the owner arrived on.
  function writeSessionLink(id: string | undefined, mode: "push" | "replace") {
    const search = sessionLink(privateSearch(), id);
    const links = markAnswered(search, "session");
    if (search === window.location.search) return;
    const write = mode === "push" ? window.history.pushState : window.history.replaceState;
    write.call(window.history, window.history.state, "", `${window.location.pathname}${search}${window.location.hash}`);
    // A Task left beside the session this write closed is the detail the address now names.
    if (links.task !== undefined) window.dispatchEvent(new PopStateEvent("popstate"));
  }

  // The panel's own selection - a row pressed, its Back to the list - is the detail on screen, so the address follows it: a
  // reload, a copied link and a history traversal all land on what the owner is reading. The panel keeps the selection (the
  // focus bookkeeping, the filters, the scroll); this only keeps the address honest.
  function taskShown(id: string | undefined) {
    shownTask.current = id;
    if (id === undefined) taskReturnView.current = undefined;
    writeTaskLink(id, id === undefined ? "replace" : "push");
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

  // Tasks and Activity are two views of one panel. The rail's two tabs move the same surface between its scopes and its
  // activity feed, so the list read, the selected detail, its running read, Cancel and the freshness subscription stay one
  // of each: the second tab costs no request. The panel rendered belongs to the selected tab, so a Task link, a reload and a
  // Back traversal all land on the surface the chain names.
  const taskSurface: TaskSurfaceMode = view === "activity" ? "activity" : "tasks";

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
          // Tasks and Activity control the one panel that is on screen: the pair's selected view, which is the section
          // rendered below. A tab never names a panel that does not exist.
          const controls = `${key === "tasks" || key === "activity" ? taskSurface : key}-panel`;
          return <button key={key} type="button" role="tab"
            id={`${key}-tab`} aria-controls={controls} aria-selected={view === key} tabIndex={view === key ? 0 : -1}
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
            <strong>{session.user}</strong></div>
        </div>
        <button type="button" disabled={signingOut || expired} onClick={() => void signOut()}>Sign out</button>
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
    {view === "tasks" && planOffer && !ended && (
      <PlanOfferDialog key={planOffer} target={planOffer} onClose={() => {
        const { pathname, search, hash } = window.location;
        const cleaned = linkSearch(search, ["planOffer"], "planOffer", undefined);
        window.history.replaceState(window.history.state, "", pathname + cleaned + hash);
        setPlanOffer(undefined);
        (mobile ? menuButton.current : tabs.current.tasks)?.focus();
      }} />
    )}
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
        {available.map(({ key, label }) => {
          // The Tasks section is also the Activity tab's: the pair is one panel on one of two views, so Activity has no
          // section of its own to mount. The section on screen carries the selected view's name, which is what the tab
          // that controls it points at; the other tab of the pair points here too, because this is the panel it draws.
          const paired = key === "tasks" || key === "activity";
          if (key === "activity") return null;
          const panelKey = paired ? taskSurface : key;
          const panelShown = paired ? view === "tasks" || view === "activity" : view === key;
          const panelLoaded = paired ? retained.tasks === true || retained.activity === true : retained[key] === true;
          return <section key={key} id={`${panelKey}-panel`} role="tabpanel"
            aria-labelledby={`${panelKey}-tab`} tabIndex={panelShown ? 0 : -1} hidden={!panelShown}
            className={key === "tasks" || key === "inbox" ? "workspace-panel workspace-panel-own-header" : "workspace-panel"}>
            {key === "chat" ? <Chat authenticatedSession={session} events={eventFeed} refreshToken={chatRefresh} visible={panelShown} onOpenTask={openTask} sessionsByTurn={sessionsByTurn}
              onOpenSession={openChatSession} onRefreshSessionsForTurn={refreshSessionsForTurn} /> : panelShown || panelLoaded ? <>
              {key !== "tasks" && key !== "inbox" && <header className="workspace-toolbar"><h1>{key === "shared" ? "Shared work" : label}</h1></header>}
              <div className="workspace-view" data-view={panelKey}>
                {key === "shared" ? panelShown && !ended && <SharedPanel boards={boards} search={sharedSearch} navigate={navigateShared} />
                  : key === "conversations" ? <ConversationsPanel active={view === "conversations"} selected={selectedConversation}
                  sessions={sessionList.sessions} onOpen={chooseConversation} onBack={closeConversation} />
                  : key === "tasks" ? <TasksPanel events={eventFeed} mode={taskSurface} onOpenBlueprint={openCapabilities}
                    onTaskShown={taskShown} taskRequest={taskPanel} visible={panelShown} />
                    : key === "dashboard" ? <DashboardPanel active={view === "dashboard"} /> : key === "browser" ? <BrowserPanel />
                      : key === "inbox" ? <InboxPanel events={eventFeed} visible={view === "inbox"} inboxTarget={inboxLink.target} inboxTargetNav={inboxLink.nav} onOpenTask={openTask} onOpenChat={openChat} onCountsChanged={refreshCounts} /> : <CapabilitiesPanel target={capabilitiesRequest} />}
              </div>
            </> : null}
          </section>;
        })}
      </ReviewDraftProvider>
    </main>
  </div>;
}
