"use client";

// Tasks: one scope at a time (Active or History), a compact filter bar, the compact Quick-view rows, and the selected Task
// beside the list at wide widths / drilled in on a phone.
//
// What this file owns: selection, the list and detail reads, paging and the freshness machinery. It does not own row or
// detail presentation (`task-row.tsx`, `task-detail.tsx`) or the projections' parsing (`model.ts`).
//
// Freshness is unchanged from main: the workspace's event stream is the cadence while it is healthy, a hidden pane or
// document reads nothing, and only a degraded stream falls back to the bounded 5 s poll. Selecting a running Task keeps the
// existing 1 s lean detail read, and the Execution disclosure keeps its own 4 s transcript read only while it is open. No
// new polling, no per-row reader and no read on opening a Quick view.
//
// Active filtering is the documented fallback: the ledger sends the first 100 active rows unfiltered and has no active
// cursor, so Status and Blueprint narrow those loaded rows and text matches the loaded titles (the input names that
// honestly). History keeps the server's own filter and paging.
//
// The same pane is also the workspace's **Activity** view. That is one feed of this owner's private Task activity: the
// loaded active rows and the loaded History pages, one row per Task, newest last update first. It is a view of this surface
// and not a second reader - no second list read, no second detail, no second stream subscription - so moving the rail
// between Tasks and Activity reads nothing, and the direct link, the detail read and Back behave exactly as they do here.
// The feed never calls a Task an execution or a run: the ledger fences an execution per admission and the list projection
// carries it on a running summary only, so a queued, scheduled or waiting Task has none to name. Its filters narrow the
// loaded rows and say so, because the ledger offers no time filter and no newest-first query to ask.
//
// The hierarchy is drawn from what the same page verifies and from nothing else: a row's parent edge (`parentTaskId`) and
// the direct child totals the ledger measured. A parent the page carries but the filter dropped stays as ancestor context,
// a parent outside the page is a marker on the child itself, and no row is ever re-parented. Kind and wait reason need the
// design's API changes that this slice does not ship, so neither is invented here.

import { RefreshCwIcon } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { BranchActivity } from "@/features/tasks/branch-activity";
import { TaskDetailView, type TaskReadFailure } from "@/features/tasks/task-detail";
import { TaskRow } from "@/features/tasks/task-row";
import { requestTaskList } from "@/features/tasks/task-list";
import {
  ACTIVITY_STATUSES,
  activityFilterApplied,
  filterTaskActivity,
  taskActivityFeed,
  taskActivityUpdatedLabel,
  type ActivityStatus,
} from "@/features/tasks/activity-feed";
import {
  activeFilterApplied,
  filterActiveTasks,
  nextRefreshAt,
  parseTaskDetail,
  TASK_ID,
  taskTree,
  type ActiveTaskStatus,
  type TaskDetail,
  type TaskList,
  type TaskSummary,
  type TaskTreeNode,
  type TranscriptEntry,
} from "@/features/tasks/model";
import { reviewDraftKey } from "@/features/review/model";
import { useReviewDrafts, type ReviewAttemptToken } from "@/features/review/drafts";
import { DEGRADED_TASKS_POLL_MS, type WorkspaceEventFeed } from "@/features/workspace/events";
import { documentVisible, useDocumentVisible } from "@/features/workspace/visibility";
import { isSignInExpired, SIGN_IN_EXPIRED, workspaceRequest } from "@/lib/workspace-api";
import { failure, requestCode, requestStatus } from "@/features/tasks/failure";
import { cn } from "@/lib/utils";

const TASKS_PATH = "/api/tasks";
// The list itself prefers the Next workspace's own Tasks route (`features/tasks/task-list.ts`); a Task's detail, its
// mutations and the notice stream stay on the retained routes they already use.
const RUNNING_DETAIL_POLL_MS = 1000;
const TEXT_FILTER_DEBOUNCE_MS = 250;

type Scope = "active" | "history";
type HistoryStatus = "history" | "done" | "failed" | "cancelled";

// The ledger's own History filters, in its order. "Finished" is every terminal Task.
const HISTORY_STATUSES: readonly { value: HistoryStatus; label: string }[] = [
  { value: "history", label: "Finished" },
  { value: "done", label: "Done" },
  { value: "failed", label: "Failed" },
  { value: "cancelled", label: "Cancelled" },
];

// Active narrows the loaded rows. Queued excludes scheduled because Scheduled is its own option here, Running includes a
// blocked running Task, and Waiting covers both wait reasons.
const ACTIVE_STATUSES: readonly { value: ActiveTaskStatus; label: string }[] = [
  { value: "all", label: "All active" },
  { value: "queued", label: "Queued" },
  { value: "scheduled", label: "Scheduled" },
  { value: "running", label: "Running" },
  { value: "waiting", label: "Waiting" },
];

const CONTROL_CLASS =
  "h-9 min-w-0 rounded-md border border-input bg-transparent px-2 text-sm text-foreground outline-none placeholder:text-muted-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 max-[47rem]:h-[44px] dark:bg-input/30";
const SCOPE_BUTTON_CLASS =
  "min-h-9 min-w-16 border-b-2 px-2 text-sm font-medium outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 max-[47rem]:min-h-[44px]";
const LINK_BUTTON_CLASS =
  "rounded-sm text-left text-xs font-medium text-primary underline-offset-4 outline-none hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/50";

// How one read is applied. `paging` is a background poll extending pages the owner already loaded, and `query` is the
// query string that read answers: applied pages remember which query they belong to, so a poll can only extend pages that
// answer the query on screen. `generation` is the query *transition* that read answers, so pages also remember which time
// the owner asked for their query: A -> B -> A is one query string twice and two different answers.
type ListMode = { append: boolean; paging: boolean; query: string; generation: number };
type ListOutcome = { list: TaskList } | { error: unknown };

// One append, and the transition it was offered for. "Loading…" is what the pane shows while the append belonging to the
// transition *on screen* is unanswered: an append asked for before a query change is aborted by that change, and a
// completion can only ever clear the record it owns (the same compare-and-swap the review attempts use in
// `features/review/drafts.tsx`).
type AppendRequest = { query: string; generation: number; attempt: number };

// One cancellation, and the Task it belongs to. The owner can select another Task - or cancel in it - while a POST is in
// flight, so the pending state, the notice and the focus the ending brings are all bound to the attempt that started them
// and never to "the detail this pane happens to show".
type CancelAttempt = { taskId: string; attempt: number };

// The two views the one Tasks surface draws. The rail's Tasks tab is the scopes, filters and hierarchy; the Activity tab is
// the merged feed ordered by last update. Both are this component, so the list read, the selected detail, the Cancel
// bookkeeping and the freshness subscription are one of each.
export type TaskSurfaceMode = "tasks" | "activity";

export function TasksPanel({
  mode = "tasks", taskRequest, visible = true, events, onTaskShown, onOpenBlueprint,
}: {
  /** Which view of this surface the rail is on. Switching it keeps the list, the pages, the filters and the selected
   * detail: the shell moves one panel between two tabs, and only the Activity feed's presentation differs. */
  mode?: TaskSurfaceMode;
  /** The detail the shell is asking for, from the address bar: the Task a `/?task=<taskId>` link names, or `undefined` once the
   * address names none. `nav` counts requests, so the same address asked for again is a new request and each count is answered
   * once. The request is answered by this pane's own open and Back, so the filters, the loaded pages, the scroll and the focus
   * the owner left behind all survive it: the selection stays this pane's, and the shell only keeps the address in step. */
  taskRequest?: { id?: string; nav: number };
  visible?: boolean;
  events?: WorkspaceEventFeed;
  /** The detail this pane shows, or `undefined` once it is back on the list: the shell keeps the address bar's direct link in
   * step with it. The selection stays this pane's - the report is a statement, not a controlled value. */
  onTaskShown?: (taskId: string | undefined) => void;
  onOpenBlueprint?: (blueprintId: string, revision?: string) => void;
} = {}) {
  const [active, setActive] = useState<TaskSummary[] | undefined>(undefined);
  const [history, setHistory] = useState<TaskSummary[] | undefined>(undefined);
  // The History cursor, and the query it was read with. A cursor answers exactly one query: while the query on screen is
  // not its own, the control that would ask with it is not offered - so a query that changed while this pane was hidden
  // needs no effect to clear anything, and no read may reuse the old cursor. It also answers exactly one *transition* of
  // that query (`generation` below): pages loaded before the owner asked for something else belong to the query they were
  // read for, however the string comes back.
  const [historyPage, setHistoryPage] = useState<{ query: string; generation: number; cursor?: string } | undefined>(undefined);
  const [blueprints, setBlueprints] = useState<string[]>([]);
  const [listError, setListError] = useState("");
  const [listErrorKind, setListErrorKind] = useState<"" | "forbidden" | "unavailable" | "error">("");
  const [listErrorCode, setListErrorCode] = useState<string | undefined>(undefined);
  // The append in flight, if any. What the Load more control shows is derived from this record *and* the transition on
  // screen, so a query change stops offering the previous append's progress without waiting for it to answer.
  const [appendRequest, setAppendRequest] = useState<AppendRequest | undefined>(undefined);

  // The two scopes keep their own filter snapshots, so switching scope never silently changes the other one's query.
  const [scope, setScope] = useState<Scope>("active");
  const [activeStatus, setActiveStatus] = useState<ActiveTaskStatus>("all");
  const [activeBlueprint, setActiveBlueprint] = useState("");
  const [activeText, setActiveText] = useState("");
  const [appliedActiveText, setAppliedActiveText] = useState("");
  const [historyStatus, setHistoryStatus] = useState<HistoryStatus>("history");
  const [historyBlueprint, setHistoryBlueprint] = useState("");
  const [historyText, setHistoryText] = useState("");
  const [appliedHistoryText, setAppliedHistoryText] = useState("");
  // The Activity feed's filters. They are its own, and they narrow the loaded rows only: the feed's list query stays the
  // plain History page both views share, so changing one of these issues no read at all.
  const [branchScope, setBranchScope] = useState(false);
  const [activityStatus, setActivityStatus] = useState<ActivityStatus>("all");
  const [activityBlueprint, setActivityBlueprint] = useState("");
  const [activityText, setActivityText] = useState("");
  const [appliedActivityText, setAppliedActivityText] = useState("");

  // The owner's own disclosure choices, per scope, by Task id. Only an explicit collapse or expand is stored: a branch is
  // open unless the owner closed it, so a background refresh that rebuilds every row neither loses the choice nor reopens a
  // closed branch. A query change forces the path to every match open and leaves these choices untouched for the clear.
  const [expansion, setExpansion] = useState<Record<Scope, Record<string, boolean>>>({ active: {}, history: {} });
  // The Quick view's own disclosure, by scope and Task id, for the same reason: the state is the panel's, so a read that
  // re-nests a row - a filter that reveals its parent, a child that arrives - rebuilds the row's elements without closing
  // what the owner opened.
  const [quickOpen, setQuickOpen] = useState<Record<Scope, Record<string, boolean>>>({ active: {}, history: {} });
  // The feed's rows have their own disclosure record, for the same reason: a read that reruns the merge or the sort rebuilds
  // every row, and the one the owner unfolded must stay open.
  const [activityQuick, setActivityQuick] = useState<Record<string, boolean>>({});

  const [selectedId, setSelectedId] = useState<string | undefined>(taskRequest?.id);
  const [detail, setDetail] = useState<TaskDetail | undefined>(undefined);
  const [transcript, setTranscript] = useState<TranscriptEntry[]>([]);
  const [detailStatus, setDetailStatus] = useState("");
  const [detailReadError, setDetailReadError] = useState("");
  const [detailReadFailure, setDetailReadFailure] = useState<TaskReadFailure | undefined>(undefined);
  // The last shell request this pane answered. A request is answered once: the count is what tells a new one from the prop
  // being handed over again on the shell's next render.
  const answeredRequest = useRef(taskRequest?.nav ?? 0);
  // The Task whose detail the ledger no longer answers for this owner (404) or this session may no longer read (401/403). Its
  // summary and transcript are gone, so the 1 s running read that followed this detail has nothing left to watch.
  const detailGone = useRef<string | undefined>(undefined);
  // Cancellation state, per Task: the attempt in flight and the notice each Task's last attempt left. A receipt or a
  // refusal is read on the Task it was pressed on and on no other one.
  const [cancelPending, setCancelPending] = useState<CancelAttempt | undefined>(undefined);
  const [cancelNotices, setCancelNotices] = useState<Record<string, string>>({});
  const [releasePending, setReleasePending] = useState<CancelAttempt | undefined>(undefined);
  const [releaseNotices, setReleaseNotices] = useState<Record<string, string>>({});

  // Request ordering: the newest read wins, so a slow page cannot overwrite a newer filter or a background poll.
  const listSeq = useRef(0);
  const detailSeq = useRef(0);
  // Whether History holds appended pages, which a background poll must extend rather than replace.
  const paged = useRef(false);
  // The query the pages in History were read with. A poll may only extend pages that answer the query on screen; pages from
  // an older query are replaced, never merged, and their cursor is never reused.
  const pagesQuery = useRef<string | undefined>(undefined);
  // The append in flight, and its own controller: the query transition ends the append it was offered for, so the read that
  // answers a query nobody is showing is not left to settle (or to time out) behind the control it holds.
  const appendRequestRef = useRef<AppendRequest | undefined>(undefined);
  const appendSeq = useRef(0);
  const appendAbort = useRef<AbortController | null>(null);
  const cancelPendingRef = useRef<CancelAttempt | undefined>(undefined);
  const cancelSeq = useRef(0);
  const releasePendingRef = useRef<CancelAttempt | undefined>(undefined);
  const releaseSeq = useRef(0);
  // Which transition of the query on screen this pane is on. A cursor is a position in one answer to one query, so it is
  // only offered - and an append only issued - while the pages holding it were read for this transition. Without it,
  // A -> B -> A with both first pages still in flight hands back the cursor A had before B, and its append outranks the
  // fresh page. The count is state because the render decides what to offer; the ref is the same number for the reads
  // dispatched from a handler or an effect, which must not change `loadTasks`' identity.
  const [queryGeneration, setQueryGeneration] = useState(0);
  const queryGenerationRef = useRef(0);
  const pagesGeneration = useRef<number | undefined>(undefined);
  // The cursor the next page is asked from. It is a ref so appending does not change `loadTasks`' identity and re-trigger
  // the filter effect, which would replace the pages the owner just loaded.
  const cursorRef = useRef<string | undefined>(undefined);
  const selectedIdRef = useRef<string | undefined>(undefined);
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const refreshRef = useRef<HTMLButtonElement | null>(null);
  // Returning from the detail puts focus back on the row's title opener when it is still shown, and falls back to Refresh.
  const titleRefs = useRef(new Map<string, HTMLButtonElement>());
  const returnFocusId = useRef<string | undefined>(undefined);
  const returnFocusPending = useRef(false);
  // Set when a row holding focus is removed from the list, so the removal can hand focus on rather than lose it.
  const rowFocusLost = useRef(false);
  // The row whose own control last held focus inside the list. React detaches a removed row's ref once its element is out of
  // the document, so the removal is recognised by this id rather than by asking the browser where focus went.
  const focusedRow = useRef<string | undefined>(undefined);
  // That control itself, by the mark its own element carries: a row that is re-nested is rebuilt under another parent, so the
  // element the keyboard was on is gone and the same control in the row's new subtree is where the keyboard continues.
  const focusedControl = useRef<{ id: string; mark: string } | undefined>(undefined);
  const listScrollRef = useRef<HTMLDivElement | null>(null);
  const savedScroll = useRef(0);
  // Whether this pane is the one the owner is looking at **and** the document is on screen, readable from a promise
  // continuation that started while both were true. A pane is not a page: the owner's tab selection survives a switch to
  // another tab, so a panel that asked only about its own pane still ran its fallback tick behind a hidden document - the
  // hidden Tasks GET the reviews reproduced.
  const documentShown = useDocumentVisible();
  const shown = visible && documentShown;
  const shownRef = useRef(shown);
  // The owner's own tab selection, apart from the document's visibility: a stream invalidation that arrives while this pane
  // is behind another tab is *marked*, and only the pane decides that.
  const paneRef = useRef(visible);
  // The controller of the reads this pane has in flight. Hiding the pane aborts them, so a hidden Tasks panel cannot finish a
  // read and fan out the detail read behind it (the hidden GET the review found).
  const readAbort = useRef<AbortController | null>(null);
  // A retained panel behind another tab is *marked*, not read: one coordinator reads what the owner is looking at, and a
  // panel that is not shown re-reads once when it is (or when the stream is lost under it - see below).
  const markedDirty = useRef(false);
  // The session is over (`events.ended`): this panel reads nothing more and shows nothing it read before that. The flag is a
  // prop, so the reads below ask it directly and the render empties what it used to show - nothing is cleared by a state
  // write in an effect, which would be a second render for a fact this one already has.
  const ended = events?.ended === true;
  // The shell's report of the detail on screen. A ref, so a callback the shell rebuilt for its own render never changes the
  // identity of this pane's handlers (they are dependencies of its reads and of every row it renders).
  const reportShown = useRef(onTaskShown);
  useEffect(() => {
    reportShown.current = onTaskShown;
  }, [onTaskShown]);
  // The workspace's one record of review attempts: a read dispatched here may open a send only if that attempt had already
  // answered when the read left (`features/review/drafts.tsx`).
  const reviewDrafts = useReviewDrafts();
  const beginReviewRead = reviewDrafts.beginRead;
  const endReviewRead = reviewDrafts.endRead;

  useEffect(() => {
    selectedIdRef.current = selectedId;
  }, [selectedId]);

  // Hiding the pane cancels what it had in flight and marks it: a panel nobody is looking at issues no read, and its next
  // entry reads once rather than trusting a list it stopped keeping current. Nothing is left armed behind it.
  //
  // A hidden *document* cancels the same reads and leaves nothing armed, but does not mark: the coordinator's foreground
  // catch-up is the one read this tab takes on the way back, and marking as well would make that two.
  useEffect(() => {
    shownRef.current = shown;
    paneRef.current = visible;
    if (!shown) {
      readAbort.current?.abort();
      readAbort.current = null;
      if (!visible) markedDirty.current = true;
      return;
    }
    readAbort.current ??= new AbortController();
  }, [shown, visible]);

  // Applies one detail read. Like `applyList` it never calls `workspaceRequest` itself, so an effect can hand it to a
  // promise continuation. A status the owner needs to see (a cancellation receipt, a response receipt) is never cleared
  // here: this only replaces a previous read failure when the read succeeds.
  //
  // It answers whether the detail this pane shows **is** what was read. A payload this build cannot parse is a failed read,
  // not an applied one: reporting it as applied is how a tab tells the coordinator it holds a detail it never rendered, and
  // then never asks again.
  const clearPagedHistory = useCallback(() => {
    paged.current = false;
    cursorRef.current = undefined;
    pagesQuery.current = undefined;
    setHistoryPage(undefined);
  }, []);

  const applyDetail = useCallback(
    (id: string, outcome: { payload: unknown } | { error: unknown }): TaskDetail | undefined => {
      if (selectedIdRef.current !== id) return undefined;
      if ("error" in outcome) {
        const status = requestStatus(outcome.error);
        const code = requestCode(outcome.error);
        // A Task this read can no longer show at all: the ledger does not hold it for this owner (404 - it never existed, or it
        // is gone), or this session may not read it (401/403, including an ended sign-in). The detail read is the only
        // authority on that, so the summary it last showed and the transcript that belongs to it go with it: what stays is the
        // reason, on this pane. Keeping them drew a running Task's last progress beside "no longer available" and left the 1 s
        // running read asking the ledger about a Task that is gone, once a second, for as long as the pane was open.
        if (status === 404 || status === 401 || status === 403 || isSignInExpired(outcome.error)) {
          detailGone.current = id;
          setDetail(undefined);
          setTranscript([]);
        }
        if (status === 403 && code === "membership_revoked") {
          setActive(undefined);
          setHistory(undefined);
          clearPagedHistory();
          setListError(failure(outcome.error));
          setListErrorKind("forbidden");
          setListErrorCode(code);
        }
        const message = status === 404
          ? "This task is no longer available."
          : isSignInExpired(outcome.error)
            ? failure(outcome.error)
            : status === 403
              ? failure(outcome.error)
              : `${failure(outcome.error)} Use “Refresh” to try again.`;
        setDetailReadError(message);
        setDetailReadFailure(
          status === 403
            ? { kind: "forbidden", code, message }
            : status === 404
              ? { kind: "not_found", message }
              : status === 502 || status === 503
                ? { kind: "unavailable", message }
                : { kind: "error", message }
        );
        return undefined;
      }
      try {
        const parsed = parseTaskDetail(outcome.payload);
        detailGone.current = undefined;
        setDetail(parsed.task);
        setTranscript(parsed.transcript);
        setDetailReadError("");
        setDetailReadFailure(undefined);
        return parsed.task;
      } catch (error) {
        const message = `${failure(error)} Use “Refresh” to try again.`;
        setDetailReadError(message);
        setDetailReadFailure({ kind: "error", message });
        return undefined;
      }
    },
    [clearPagedHistory]
  );

  const loadDetail = useCallback(
    async (id: string, signal?: AbortSignal, attempt?: ReviewAttemptToken): Promise<boolean> => {
      // The detail belongs to the pane on screen: a hidden panel reads neither its list nor its selection, and neither does
      // a page nobody is looking at.
      if (signal?.aborted || !shownRef.current || ended) return false;
      const seq = ++detailSeq.current;
      // What the review lock for this Task's item is *now*, before the request leaves: the answer may open an attempt whose
      // POST has already answered, and may not open a POST that is still in flight (or one this read is older than).
      const before = beginReviewRead(attempt);
      try {
        const payload = await workspaceRequest<unknown>(`${TASKS_PATH}/${encodeURIComponent(id)}?live=1`, { signal });
        if (detailSeq.current !== seq || signal?.aborted || !shownRef.current) return false;
        const task = applyDetail(id, { payload });
        if (!task) return false;
        // This read is the authoritative answer for the item this detail now shows: an item it reports open has no recorded
        // response, so a send whose verification could not land is over. Without it, "Refresh" left Submit disabled for the
        // rest of the session - the Inbox's own read only ever opened the Inbox's lock.
        const active = task.activeItem;
        if (active && active.status === "open") endReviewRead(before, [reviewDraftKey(task.id, active.id)]);
        return true;
      } catch (error) {
        if (detailSeq.current !== seq || signal?.aborted || !shownRef.current) return false;
        applyDetail(id, { error });
        return false;
      }
    },
    [applyDetail, beginReviewRead, ended, endReviewRead]
  );

  // Only watch tool output on the visible, selected Task. Refresh a queued/waiting Task from the list poll until it runs.
  useEffect(() => {
    if (!selectedId || !visible) return;
    const controller = new AbortController();
    void Promise.resolve().then(() => loadDetail(selectedId, controller.signal));
    return () => controller.abort();
  }, [loadDetail, selectedId, visible]);

  const watchTools = shown && selectedId !== undefined && detail?.status === "running";
  useEffect(() => {
    if (!watchTools || !selectedId) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    function schedule(id: string) {
      timer = setTimeout(async () => {
        // The 1 s running-detail read belongs to a page on screen like every other read here: the timer is cleared when
        // the document hides, and this is the second line of the same defence for a tick that fires as it does.
        if (!shownRef.current) return;
        await loadDetail(id, controller.signal);
        // A Task the answer said is gone (404) or no longer readable (401/403) has no running state left to watch, and the
        // detail that armed this read is already cleared: no tick may put another `?live=1` on the wire for it.
        if (!controller.signal.aborted && detailGone.current !== id) schedule(id);
      }, RUNNING_DETAIL_POLL_MS);
    }
    schedule(selectedId);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [loadDetail, selectedId, watchTools]);

  // Applies one read - never calls `workspaceRequest` itself, so it is safe to hand to a promise continuation. It answers
  // whether what it applied is the whole read: when a Task is selected, that includes the detail read the list answers with,
  // because a list that landed beside a detail that did not is not a covered vector. The one reader for the selected detail
  // lives here (`applyList`), so the coordinator's batch and the panel's selection ask for exactly one detail GET.
  const applyList = useCallback(
    (outcome: ListOutcome, mode: ListMode, attempt?: ReviewAttemptToken): boolean | Promise<boolean> => {
      if ("error" in outcome) {
        const status = requestStatus(outcome.error);
        const code = requestCode(outcome.error);
        const unavailable = status === 404 || status === 405 || status === 501;
        // An ended sign-in leaves nothing to list: the stale rows must go, because a ledger that looks live while the
        // session is over is the shape of the bug this prompt exists to end.
        const denied = status === 401 || status === 403 || isSignInExpired(outcome.error);
        const workerOutage = status === 502 || status === 503;
        const message = unavailable
          ? "Tasks are not available on this relay."
          : denied
            ? failure(outcome.error)
            : `${failure(outcome.error)} Use “Refresh” to try again.`;
        setListError(message);
        setListErrorKind(status === 403 ? "forbidden" : workerOutage ? "unavailable" : "error");
        setListErrorCode(status === 403 ? code : undefined);
        if (unavailable || denied) {
          setActive(undefined);
          setHistory(undefined);
          clearPagedHistory();
          // The detail has nothing left to read either. The pane stays open with the reason, as the legacy workspace does.
          if (selectedIdRef.current) {
            detailGone.current = selectedIdRef.current;
            setDetail(undefined);
            setTranscript([]);
            setDetailStatus(message);
            if (status === 403) setDetailReadFailure({ kind: "forbidden", code, message });
          }
        }
        return false;
      }
      const list = outcome.list;
      setActive(list.active);
      setHistory((current) => {
        if (mode.paging && current) {
          const fresh = new Set(list.history.map((task) => task.id));
          return [...list.history, ...current.filter((task) => !fresh.has(task.id))];
        }
        return mode.append ? [...(current ?? []), ...list.history] : list.history;
      });
      if (!mode.paging) {
        // A merged poll keeps the cursor at the end of the loaded pages; its tail did not change.
        cursorRef.current = list.cursor;
        setHistoryPage({ query: mode.query, generation: mode.generation, cursor: list.cursor });
        paged.current = mode.append;
        pagesQuery.current = mode.query;
        pagesGeneration.current = mode.generation;
      }
      setBlueprints(list.blueprints);
      // A blueprint that no longer exists would otherwise filter the ledger to nothing with no visible reason.
      setActiveBlueprint((current) => (current && !list.blueprints.includes(current) ? "" : current));
      setHistoryBlueprint((current) => (current && !list.blueprints.includes(current) ? "" : current));
      setActivityBlueprint((current) => (current && !list.blueprints.includes(current) ? "" : current));
      setListError("");
      setListErrorKind("");
      setListErrorCode(undefined);
      const selected = selectedIdRef.current;
      // The selected detail is part of this read. Returning its promise keeps the answer honest: `true` means the list *and*
      // the detail this pane shows are the state the batch named.
      if (!selected) return true;
      return loadDetail(selected, undefined, attempt);
    },
    [clearPagedHistory, loadDetail]
  );

  // The History query is the only one the server sees, and it does not change with the visible scope: Active narrows the
  // loaded rows locally. That keeps the pages the owner loaded in History across a scope switch, and it means changing an
  // Active filter issues no read at all.
  //
  // The Activity view asks the plain History page and nothing else. Its own filters narrow the rows already loaded, so they
  // never enter this query: changing one is a render, not a read. A Tasks query that carries no filter is that same plain
  // page, so moving the rail between the two views with no filter applied re-reads nothing.
  const queryFor = useCallback(
    (cursor?: string) => {
      const filters = mode === "tasks";
      const params = new URLSearchParams({ status: filters ? historyStatus : "history" });
      if (filters && historyBlueprint) params.set("blueprint", historyBlueprint);
      if (filters && appliedHistoryText) params.set("text", appliedHistoryText);
      if (cursor) params.set("cursor", cursor);
      return params.toString();
    },
    [appliedHistoryText, historyBlueprint, historyStatus, mode]
  );
  // The query that is on screen *now*, readable from a call that a handler or a promise continuation made in an earlier
  // render: a receipt resolves the query at dispatch, so it asks the one the owner is looking at. A response is then only
  // applied while the query and transition it answers are still the ones on screen - sequence ordering alone cannot tell a
  // read of the previous query from a read of this one.
  const queryForRef = useRef(queryFor);
  useLayoutEffect(() => {
    queryForRef.current = queryFor;
  }, [queryFor]);

  // A read started by a click or a poll. It sets no state before its first `await`, and the effect below starts its own
  // read the same way, so neither renders again synchronously. It answers whether the read was **applied**: the coordinator
  // records a vector as covered only when every reader says it landed, so a refused or aborted read is read again.
  //
  // Everything about *which* answer it is asking for is resolved here, at dispatch, and never captured from the render that
  // created this callback: a receipt that lands after the owner changed the query must ask the query on screen. And a
  // response is applied only while the query and the transition it answers are still the ones on screen - the newest
  // sequence is not the same question as the right one.
  const loadTasks = useCallback(
    async ({ append = false, background = false, attempt }: { append?: boolean; background?: boolean; attempt?: ReviewAttemptToken } = {}): Promise<boolean> => {
      // A pane the owner is not looking at issues nothing, and neither does a document nobody is looking at. This is the
      // one gate every list read passes: the filter effect, the fallback tick, a stream invalidation and the reads a
      // receipt triggers. A session that is over passes it no more.
      if (!shownRef.current || ended) return false;
      const query = queryForRef.current();
      // An append extends the pages it was offered for, and asks with their cursor. A query that changed under the control
      // - or came back to what it was after an intervening one - leaves nothing to extend: the read is refused rather than
      // issued with a cursor the query on screen never carried in this transition.
      const generation = queryGenerationRef.current;
      if (append && (pagesQuery.current !== query || pagesGeneration.current !== generation)) return false;
      const seq = ++listSeq.current;
      const mode: ListMode = {
        append, query, generation,
        // A poll extends the loaded pages only while they answer the query on screen, in its current transition. A query
        // that changed while this pane was hidden leaves older pages behind: this read replaces them, never merges into them.
        paging: !append && background && paged.current && pagesQuery.current === query &&
          pagesGeneration.current === generation,
      };
      const cursor = append ? cursorRef.current : undefined;
      const target = append && cursor ? queryForRef.current(cursor) : query;
      // An append owns a record and a controller of its own: the transition it was offered for can end while its answer is
      // still on its way, and then it is aborted rather than left to hold the control.
      let request: AppendRequest | undefined;
      let appendController: AbortController | undefined;
      if (append) {
        request = { query, generation, attempt: ++appendSeq.current };
        appendAbort.current?.abort();
        appendController = new AbortController();
        appendAbort.current = appendController;
        appendRequestRef.current = request;
        setAppendRequest(request);
      }
      const pane = readAbort.current?.signal;
      const signal = appendController
        ? (pane ? AbortSignal.any([pane, appendController.signal]) : appendController.signal)
        : pane;
      // Whether the answer that arrived still answers what this pane shows.
      const superseded = () => queryForRef.current() !== mode.query || queryGenerationRef.current !== mode.generation;
      try {
        const list = await requestTaskList(target, { signal });
        if (listSeq.current !== seq || signal?.aborted || !shownRef.current || superseded()) return false;
        return (await applyList({ list }, mode, attempt)) !== false;
      } catch (error) {
        if (listSeq.current !== seq || signal?.aborted || !shownRef.current || superseded()) return false;
        applyList({ error }, mode);
        // A failed read is not coverage: the next handshake reads it again rather than believing a dispatch.
        return false;
      } finally {
        // Compare-and-swap on the record: a completion of one append clears that append's own "Loading…", never the one a
        // later transition's append put up in the meantime.
        if (request && appendRequestRef.current === request) {
          appendRequestRef.current = undefined;
          appendAbort.current = null;
          setAppendRequest(undefined);
        }
      }
    },
    [applyList, ended]
  );

  // One bump per transition of the query on screen, whether its read is issued here or on the pane's next entry. A layout
  // effect, so the render that follows already knows the previous generation's cursor is not this transition's - and before
  // the read effect below, so a read dispatched in the same commit answers the transition it is on. It reads nothing: a
  // hidden pane still stops offering a cursor for a query it is not showing.
  //
  // The transition also ends any append offered for the one before it: that read answers a query nobody is showing, so it is
  // aborted here instead of holding "Loading…" over the page that replaces it.
  const listQuery = queryFor();
  useLayoutEffect(() => {
    queryGenerationRef.current += 1;
    setQueryGeneration(queryGenerationRef.current);
    appendAbort.current?.abort();
  }, [listQuery]);

  // One read on mount and one per History query change. Appends and background polls call `loadTasks` directly instead.
  // An Active filter change is not a History query change, so it never starts a read.
  useEffect(() => {
    // A document nobody is looking at dispatches nothing here either: the coordinator reads once when it is shown again,
    // with whatever filter is applied by then. Neither does a pane behind another tab (its entry read takes it) or a tab
    // whose session is over: a read dispatched behind a latched 403 is exactly the Tasks GET the review found.
    if (ended || !shownRef.current || !documentVisible()) return;
    const controller = new AbortController();
    const seq = ++listSeq.current;
    // The query **string** on screen, not this render's callback identity: moving the rail between Tasks and Activity with
    // no filter applied asks for the same page, and asking again for it would be a read the owner never requested.
    const query = listQuery;
    // The transition this read answers, recorded at the moment it leaves: the pages it brings are this query's, as asked
    // for now, and a later transition supersedes them without a second read having to land first.
    const generation = queryGenerationRef.current;
    requestTaskList(query, { signal: controller.signal })
      .then((list) => {
        if (listSeq.current !== seq || controller.signal.aborted || !shownRef.current) return;
        applyList({ list }, { append: false, paging: false, query, generation });
      })
      .catch((error: unknown) => {
        if (listSeq.current !== seq || controller.signal.aborted || !shownRef.current) return;
        applyList({ error }, { append: false, paging: false, query, generation });
      });
    return () => controller.abort();
  }, [applyList, ended, listQuery]);

  // Server-side text filtering is debounced so typing does not issue a request per keystroke. Active's own text filter is
  // local, so it is debounced the same way to keep the list from re-filtering on every keypress.
  useEffect(() => {
    const timer = setTimeout(() => {
      setAppliedActiveText(activeText.trim());
    }, TEXT_FILTER_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [activeText]);
  useEffect(() => {
    const timer = setTimeout(() => {
      setAppliedHistoryText(historyText.trim());
    }, TEXT_FILTER_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [historyText]);
  // The feed's search is local, so the debounce is only there to keep a long list from re-filtering on every keypress.
  useEffect(() => {
    const timer = setTimeout(() => {
      setAppliedActivityText(activityText.trim());
    }, TEXT_FILTER_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [activityText]);

  // The stream is the list's cadence while it is healthy: a committed change arrives as an invalidation and this panel
  // re-reads the first page it shows.
  const live = events?.healthy === true;
  useEffect(() => {
    if (!events) return;
    return events.subscribe((topics) => {
      if (!topics.includes("tasks")) return true;
      if (ended) return true;
      if (!shownRef.current) {
        // Deferred, not applied. A pane behind another tab is marked and its entry read takes it; a document nobody is
        // looking at is not, because the coordinator's foreground catch-up is the read that takes it on return.
        if (!paneRef.current) markedDirty.current = true;
        return true;
      }
      // **One** reader for the selected detail: the list read below re-reads it in `applyList` when it answers, so asking for
      // the detail here too would be two GETs of the same Task for one batch (the duplicate the review measured).
      return loadTasks({ background: true });
    });
  }, [ended, events, loadTasks]);

  // A stream that is lost leaves this panel to a fallback that only polls the panel on screen, so a retained one would
  // otherwise sit on a list nobody was keeping current. Marking it here is what "refresh a retained panel that was never
  // explicitly marked" means in practice: it reads once on entry, and never while hidden.
  const wasLive = useRef(live);
  useEffect(() => {
    if (wasLive.current && !live) markedDirty.current = true;
    wasLive.current = live;
  }, [live]);

  // Entry/re-entry, and the foreground catch-up the shell fans out as a whole-vector invalidation: a panel that was marked
  // reads once, so it never shows a list it was already told had moved.
  useEffect(() => {
    if (!visible || !markedDirty.current) return;
    markedDirty.current = false;
    void loadTasks({ background: true });
  }, [visible, loadTasks]);

  // One poll, two duties. While the stream is healthy there is none: a visible tab relies on invalidations, and a tab that
  // has active work is no exception. Without a stream - missing, refused, disconnected - the panel falls back to the
  // design's bounded cadence, whether or not any pane currently has a row.
  useEffect(() => {
    // `shown` is the pane **and** the page: a hidden document clears this timer when it hides and re-arms it when the
    // document is shown again (the coordinator's foreground catch-up supplies the read in between).
    if (!shown || live || ended) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    function schedule() {
      timer = setTimeout(async () => {
        // The tick belongs to the pane on screen: a timer that outlived a hide (or one that fires just as the owner leaves)
        // issues nothing, and `loadTasks` refuses a hidden pane or a hidden document anyway.
        if (stopped || !shownRef.current) return;
        await loadTasks({ background: true });
        if (!stopped) schedule();
      }, DEGRADED_TASKS_POLL_MS);
    }
    schedule();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [ended, live, loadTasks, shown]);

  // A session that is over is not a pane that was hidden: the reads in flight are aborted and the sequence counters are
  // advanced, so nothing a continuation was about to write can land on the view this render empties.
  useEffect(() => {
    if (!ended) return;
    readAbort.current?.abort();
    readAbort.current = null;
    listSeq.current += 1;
    detailSeq.current += 1;
    paged.current = false;
    cursorRef.current = undefined;
    appendAbort.current?.abort();
    appendAbort.current = null;
    // Nothing to clear in state: the render already reads an ended session as nothing read yet, so no append is shown.
    appendRequestRef.current = undefined;
  }, [ended]);

  const registerTitle = useCallback((id: string, element: HTMLButtonElement | null) => {
    if (element) {
      titleRefs.current.set(id, element);
      return;
    }
    const removed = titleRefs.current.get(id);
    titleRefs.current.delete(id);
    // A row that disappears while it holds focus (a read made it terminal, or a filter removed it) would otherwise drop the
    // keyboard onto the document body with nothing to continue from.
    if (removed && focusedRow.current === id) rowFocusLost.current = true;
  }, []);

  // The one path into a detail, shared by a row press and by the shell's request from the address bar. `report` says whether
  // the shell has to hear about it: a press is news (the address must follow it), a request the shell made is already named
  // there.
  const showTask = useCallback((id: string, report: boolean) => {
    if (!TASK_ID.test(id)) return;
    // Clicking the row that is already open keeps the detail it shows. Clearing it here would blank the pane and no read
    // would follow: the selection did not change, so nothing re-reads it.
    if (selectedIdRef.current === id) return;
    savedScroll.current = listScrollRef.current?.scrollTop ?? 0;
    returnFocusId.current = id;
    selectedIdRef.current = id;
    setSelectedId(id);
    // The shell keeps the address bar's direct link true to the detail on screen; it owns no part of the selection.
    if (report) reportShown.current?.(id);
    detailGone.current = undefined;
    setDetail(undefined);
    setTranscript([]);
    setDetailStatus("");
    setDetailReadError("");
    setDetailReadFailure(undefined);
    // The detail this is about to draw is a new one: the notice another Task's attempt left is not read on it, and a notice
    // this Task was left with belongs to the reading it was made in.
    setCancelNotices((current) => {
      if (!(id in current)) return current;
      const next = { ...current };
      delete next[id];
      return next;
    });
  }, []);

  const openTask = useCallback((id: string) => showTask(id, true), [showTask]);

  useEffect(() => {
    if (selectedId) headingRef.current?.focus();
  }, [selectedId]);

  // The other half of `showTask`: the list the owner was on, with the filters, the pages and the scroll it had. `report` is the
  // same distinction - a press says the address should stop naming the Task, a Back already made from that address does not.
  const closeDetail = useCallback((report: boolean) => {
    if (report) reportShown.current?.(undefined);
    returnFocusPending.current = true;
    selectedIdRef.current = undefined;
    setSelectedId(undefined);
    detailGone.current = undefined;
    setDetail(undefined);
    setTranscript([]);
    setDetailStatus("");
    setDetailReadError("");
    setDetailReadFailure(undefined);
  }, []);

  const backToList = useCallback(() => closeDetail(true), [closeDetail]);

  // The shell's requests - the `?task=` link at load, a navigation that names another Task, and the Back that leaves the
  // detail - are answered here, by the pane that owns the selection, once per request. Opening is a row press's own path and
  // closing is the press's own Back, so the detail reads, the History filter, the loaded pages, the scroll and the focus on the
  // row that was open all behave the same; the only difference is that the address already names what the pane shows, so the
  // pane does not report it back. Nothing is re-read for a selection that did not change.
  const requestNav = taskRequest?.nav;
  const requestId = taskRequest?.id;
  useEffect(() => {
    if (requestNav === undefined || requestNav === answeredRequest.current) return;
    answeredRequest.current = requestNav;
    if (requestId === undefined) {
      if (selectedIdRef.current !== undefined) closeDetail(false);
      return;
    }
    // The one case a request leaves alone: the address names the detail this pane already shows.
    if (selectedIdRef.current !== requestId) showTask(requestId, false);
  }, [closeDetail, requestId, requestNav, showTask]);

  // Back restores the list's own scroll position and moves focus to the row that was open. If that row is no longer shown
  // (a filter removed it, or a background read made it terminal), Refresh is the nearest stable control.
  useEffect(() => {
    if (selectedId !== undefined || !returnFocusPending.current) return;
    returnFocusPending.current = false;
    if (listScrollRef.current) listScrollRef.current.scrollTop = savedScroll.current;
    const id = returnFocusId.current;
    const target = id ? titleRefs.current.get(id) : undefined;
    (target ?? refreshRef.current)?.focus();
  }, [selectedId]);

  const cancelTask = useCallback(async () => {
    // The Task that pressed it, and one press at a time for that Task: a second press while its own POST is in flight is
    // not a second attempt.
    const id = selectedIdRef.current;
    if (!id || cancelPendingRef.current?.taskId === id || releasePendingRef.current?.taskId === id) return;
    const attempt: CancelAttempt = { taskId: id, attempt: ++cancelSeq.current };
    cancelPendingRef.current = attempt;
    setCancelPending(attempt);
    // Every notice this attempt leaves is filed under the Task it belongs to: the owner can have moved to another detail
    // before the answer arrives, and a receipt is not a fact about the Task they are reading.
    const note = (message: string) => {
      setCancelNotices((current) => (current[id] === message ? current : { ...current, [id]: message }));
      setReleaseNotices((current) => {
        if (!(id in current)) return current;
        const next = { ...current };
        delete next[id];
        return next;
      });
    };
    try {
      const tombstone = await workspaceRequest<{ abortPending?: boolean }>(
        `${TASKS_PATH}/${encodeURIComponent(id)}/cancel`,
        { method: "POST", body: {} }
      );
      const owed = tombstone?.abortPending === true;
      note(
        owed
          ? "Task cancelled. The worker stop is not confirmed yet; it is retried and shown in the Task."
          : "Task cancelled."
      );
      // The tombstone is the answer; show it before the read lands so the button cannot be pressed again.
      setDetail((current) =>
        current && current.id === id
          ? { ...current, status: "cancelled", abortPending: owed || current.abortPending }
          : current
      );
      // **One** reader for the list and the selected detail: `loadTasks` re-reads the detail through `applyList` when its
      // list answers, so asking for the detail here as well was two GETs of the same Task for one receipt. It resolves the
      // query on screen when it leaves, which is the one thing a receipt may re-read.
      void loadTasks();
    } catch (error) {
      note(`${failure(error)} Use “Refresh” to check the current state.`);
    } finally {
      if (cancelPendingRef.current === attempt) {
        cancelPendingRef.current = undefined;
        setCancelPending(undefined);
      }
    }
  }, [loadTasks]);

  const releaseHoldTask = useCallback(async (id: string, holdEpoch: number) => {
    if (id !== selectedIdRef.current || releasePendingRef.current?.taskId === id || cancelPendingRef.current?.taskId === id) return;
    const attempt: CancelAttempt = { taskId: id, attempt: ++releaseSeq.current };
    releasePendingRef.current = attempt;
    setReleasePending(attempt);
    const note = (message: string) => {
      setReleaseNotices((current) => (current[id] === message ? current : { ...current, [id]: message }));
      setCancelNotices((current) => {
        if (!(id in current)) return current;
        const next = { ...current };
        delete next[id];
        return next;
      });
    };
    try {
      await workspaceRequest<unknown>(
        `${TASKS_PATH}/${encodeURIComponent(id)}/release-hold`,
        { method: "POST", body: { holdEpoch } }
      );
      note("Hold released. Task is queued for admission.");
      setDetail((current) =>
        current && current.id === id && current.hold?.epoch === holdEpoch
          ? { ...current, status: "queued", hold: undefined, permittedActions: undefined }
          : current
      );
      void loadTasks();
    } catch (error) {
      note(`${failure(error)} Use “Refresh” to check the current state.`);
    } finally {
      if (releasePendingRef.current === attempt) {
        releasePendingRef.current = undefined;
        setReleasePending(undefined);
      }
    }
  }, [loadTasks]);

  const searchFinished = useCallback(() => {
    // "Search finished tasks" carries the visible Blueprint and Search into History and resets Status to Finished.
    setHistoryStatus("history");
    setHistoryBlueprint(activeBlueprint);
    setHistoryText(activeText);
    setAppliedHistoryText(activeText.trim());
    setScope("history");
  }, [activeBlueprint, activeText]);

  // What this pane may *show*. A session that is over renders as nothing read yet, with the reason in the status line: the
  // rows, the pages and the selected detail belonged to a session this tab can no longer read with.
  const activeShown = ended ? undefined : active;
  const historyShown = ended ? undefined : history;

  // Two facts a row derives expire without a write: a waiting note's next admission time, and a schedule's own arrival. The
  // ledger compares both on every read and nothing moves when either passes, so a healthy stream never announces it. One
  // read at the earliest instant the pane holds is what keeps the line from outliving its time - and what makes a
  // scheduled row's arrival, and the note it may then be behind, appear at all. An instant that moved is a commit and
  // arrives as an invalidation, and this is not a poll: no timer is armed while no visible row names a time.
  const refreshAt = nextRefreshAt(activeShown ?? []);
  useEffect(() => {
    if (!shown || ended || refreshAt === undefined) return;
    let stopped = false;
    // A second past the instant, so the clock the worker derived it from has certainly reached it when the read leaves.
    const timer = setTimeout(() => {
      if (stopped || !shownRef.current) return;
      void loadTasks({ background: true });
    }, Math.max(0, refreshAt - Date.now()) + 1_000);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [ended, loadTasks, shown, refreshAt]);

  // The cursor on screen answers the query on screen, in the transition it was asked for. A query that changed - even while
  // this pane was hidden, and even back to what it was - has no cursor to offer until its own first page answers, and a
  // background poll may not merge into the pages of another query.
  const historyCursorShown = ended || !historyPage || historyPage.query !== listQuery ||
    historyPage.generation !== queryGeneration
    ? undefined
    : historyPage.cursor;
  const detailShown = ended ? undefined : detail;
  const transcriptShown = ended ? [] : transcript;
  // Whether *this* Task's Cancel is on its way, and what this Task's own attempt last said. Both are read from the record
  // that names the Task, never from "the detail this pane shows": the owner can move while a POST is in flight, and the
  // detail they moved to is not waiting on anything.
  const canceling = selectedId !== undefined && cancelPending?.taskId === selectedId;
  const releasingHold = selectedId !== undefined && releasePending?.taskId === selectedId;
  const cancelStatus = canceling
    ? "Cancelling…"
    : (selectedId !== undefined ? cancelNotices[selectedId] : undefined) ?? "";
  const releaseStatus = releasingHold
    ? "Releasing hold…"
    : (selectedId !== undefined ? releaseNotices[selectedId] : undefined) ?? "";
  // The append on screen: Load more is "Loading…" only while the append offered for the query and transition now shown is
  // unanswered. An append for a transition that has ended is aborted, so this can never be held by a read nobody wants.
  const appendShown = appendRequest !== undefined && !ended && appendRequest.query === listQuery &&
    appendRequest.generation === queryGeneration;

  const activeRows = useMemo(
    () => filterActiveTasks(activeShown ?? [], {
      status: activeStatus,
      blueprint: activeBlueprint,
      text: appliedActiveText,
    }),
    [activeBlueprint, activeShown, activeStatus, appliedActiveText]
  );

  // Whether a filter is narrowing what is shown. It is what keeps the path to a match temporarily open; the owner's own
  // choices stay recorded and come back when the filter is cleared.
  const activeFiltering = activeFilterApplied({
    status: activeStatus,
    blueprint: activeBlueprint,
    text: appliedActiveText,
  });
  const historyFiltering = historyStatus !== "history" || historyBlueprint !== "" || appliedHistoryText !== "";

  // The two scopes keep their own tree. Active nests the rows its filter keeps under the parents the same page verifies;
  // History is the ledger's own answer, so its rows nest only when the page happens to carry both ends of an edge.
  const activeTree = useMemo(
    () => taskTree(activeRows, activeShown ?? []),
    [activeRows, activeShown]
  );
  const historyTree = useMemo(
    () => (historyShown ? taskTree(historyShown, historyShown) : []),
    [historyShown]
  );
  const visibleIds = useMemo(() => {
    const ids = new Set<string>();
    const walk = (nodes: readonly TaskTreeNode[]) => {
      for (const node of nodes) {
        ids.add(node.task.id);
        walk(node.children);
      }
    };
    walk(scope === "active" ? activeTree : historyTree);
    return ids;
  }, [activeTree, historyTree, scope]);

  // The Activity feed: the loaded active rows and the loaded History page(s), merged into one row per Task and ordered by
  // the ledger's last update. It reads nothing of its own - the page the scopes above already drew is the feed's whole
  // input - so the feed costs no request, no transcript and no second subscription.
  const activityLoaded = useMemo(
    () => (mode === "activity" && activeShown !== undefined && historyShown !== undefined
      ? taskActivityFeed({ active: activeShown, history: historyShown })
      : []),
    [activeShown, historyShown, mode]
  );
  // The feed's filters, over exactly `activityLoaded`. Nothing behind those rows is searched: no ledger read is issued and
  // the panel states the loaded count so the scope of a filter is visible rather than assumed.
  const activityFiltering = activityFilterApplied({
    status: activityStatus,
    blueprint: activityBlueprint,
    text: appliedActivityText,
  });
  const activityRows = activityFiltering
    ? filterTaskActivity(activityLoaded, {
      status: activityStatus,
      blueprint: activityBlueprint,
      text: appliedActivityText,
    })
    : activityLoaded;

  // One disclosure per parent, and one place the choice lives: a row never owns its own open state, so a refresh cannot
  // reset it. `next` is the state the pressed control asked for.
  const toggleBranch = useCallback(
    (id: string, next: boolean) => {
      setExpansion((current) => ({
        ...current,
        [scope]: { ...current[scope], [id]: next },
      }));
    },
    [scope]
  );

  // The same, for the row's own Quick view.
  const toggleQuick = useCallback(
    (id: string, next: boolean) => {
      setQuickOpen((current) => ({
        ...current,
        [scope]: { ...current[scope], [id]: next },
      }));
    },
    [scope]
  );

  // The feed's rows have one more disclosure to remember: the Quick view of a Task in Activity is not the Quick view of
  // the same Task in a scope, because the two surfaces show the row in different places in a different order.
  const toggleActivityQuick = useCallback((id: string, next: boolean) => {
    setActivityQuick((current) => ({ ...current, [id]: next }));
  }, []);

  // The rows themselves, depth first: a parent renders its own children inside itself, so the ordinary nested `ul`/`li`
  // structure carries the hierarchy and the keyboard order stays the visual order.
  const taskRowBranch = (nodes: readonly TaskTreeNode[], depth: number): ReactNode =>
    nodes.map((node) => {
      const id = node.task.id;
      const count = node.children.length;
      const forced = node.context || (scope === "active" ? activeFiltering : historyFiltering);
      const open = count > 0 && (forced || (expansion[scope][id] ?? true));
      return (
        <TaskRow
          absentParent={node.absentParentId ? { id: node.absentParentId, title: node.absentParentTitle } : undefined}
          branch={count > 0
            ? { count, open, onToggle: toggleBranch, toggleable: !forced }
            : undefined}
          context={node.context}
          depth={depth}
          key={id}
          onOpen={openTask}
          onShowParent={openTask}
          quick={{ open: quickOpen[scope][id] === true, onToggle: toggleQuick }}
          registerTitle={registerTitle}
          selected={selectedId === id}
          task={node.task}
        >
          {taskRowBranch(node.children, depth + 1)}
        </TaskRow>
      );
    });

  // A row whose place in the tree changed is a row React rebuilds under another parent: the element the keyboard was on is
  // new, and the browser has already dropped the focus onto the body. A refresh is not the owner moving on, so the same
  // control of the same row takes the focus back - and only when the rebuild really lost it, so focus the owner put elsewhere
  // is theirs. The removal of a row altogether is the other effect's question, below.
  useEffect(() => {
    const held = focusedControl.current;
    if (!held) return;
    const current = document.activeElement;
    const lost = current === null || current === document.body || current === document.documentElement ||
      !current.isConnected;
    if (!lost) return;
    const control = listScrollRef.current
      ?.querySelector(`[data-task-id="${held.id}"]`)
      ?.querySelector(`[data-row-focus="${held.mark}"]`);
    if (control instanceof HTMLElement) control.focus({ preventScroll: true });
  });

  // The list's own Refresh is where Back goes when the row it names is gone, so it is where a vanished row leaves the
  // keyboard too - and only when the removal really left focus nowhere deliberate, so a rebuild never takes focus the owner
  // kept. It reads the rendered rows, not only the reads: a debounced Active filter drops a row without any list read, and
  // the body (or a node that has left the document) is where that removal puts the keyboard.
  useEffect(() => {
    if (!rowFocusLost.current) return;
    rowFocusLost.current = false;
    const current = document.activeElement;
    if (current === null || current === document.body || current === document.documentElement || !current.isConnected) {
      refreshRef.current?.focus();
    }
  }, [activeRows, activityRows, history]);

  // Whether the loaded result set still contains the selected row. The label waits for a list: "outside" before a page has
  // answered would be a claim about a read that has not happened. A row shown as ancestor context is shown, so it is inside
  // the current results; it is simply not a match.
  const resultsLoaded = mode === "activity"
    ? activeShown !== undefined && historyShown !== undefined
    : (scope === "active" ? activeShown : historyShown) !== undefined;
  const selectedInResults = selectedId !== undefined && (mode === "activity"
    ? activityRows.some((task) => task.id === selectedId)
    : visibleIds.has(selectedId));

  const statusText = ended
    ? SIGN_IN_EXPIRED
    : listError ||
      (mode === "activity"
        ? (resultsLoaded ? "" : "Loading task activity…")
        : ((scope === "active" ? activeShown : historyShown) === undefined ? "Loading tasks…" : ""));

  const scopeStatus = scope === "active" ? activeStatus : historyStatus;
  const scopeBlueprints = scope === "active" ? activeBlueprint : historyBlueprint;
  const scopeText = scope === "active" ? activeText : historyText;

  // Forks have their own bounded, on-demand read, not another Task query. Never keep a private snapshot
  // mounted behind a hidden tab or let it cover a Task link.
  if (branchScope) {
    if (mode !== "activity" || selectedId !== undefined || ended || listErrorKind === "forbidden") {
      setBranchScope(false);
    } else {
      return shown ? <BranchActivity onBack={() => setBranchScope(false)} /> : null;
    }
  }

  return (
    <section className="flex h-full min-h-0 flex-col gap-3">
      <header className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h1 className="text-base font-semibold tracking-tight">{mode === "activity" ? "Activity" : "Tasks"}</h1>
          <p className="text-xs text-muted-foreground">
            {mode === "activity"
              ? "Private task activity, newest update first."
              : "Follow active work and find finished tasks."}
          </p>
        </div>
        {mode === "activity" && !selectedId && !ended && listErrorKind !== "forbidden" ? (
          <Button variant="outline" size="sm" type="button" onClick={() => setBranchScope(true)}>
            Quick branches
          </Button>
        ) : null}
        <Button
          aria-label={mode === "activity" ? "Refresh task activity" : "Refresh tasks"}
          className="max-[47rem]:h-[44px]"
          onClick={() => {
            void loadTasks();
          }}
          ref={refreshRef}
          size="sm"
          type="button"
          variant="outline"
        >
          <RefreshCwIcon />
          <span>Refresh</span>
        </Button>
      </header>
      <div
        className={cn(
          "flex flex-col gap-2",
          // On a phone the detail is the whole Tasks surface: the list and its filters leave the tab order with it.
          selectedId !== undefined && "hidden min-[72rem]:flex"
        )}
      >
        {mode === "tasks" && <nav aria-label="Task scope" className="flex gap-1 border-b">
          <button
            aria-current={scope === "active" ? "page" : undefined}
            className={cn(SCOPE_BUTTON_CLASS, scope === "active"
              ? "border-primary text-foreground"
              : "border-transparent text-muted-foreground")}
            onClick={() => setScope("active")}
            type="button"
          >
            Active
          </button>
          <button
            aria-current={scope === "history" ? "page" : undefined}
            className={cn(SCOPE_BUTTON_CLASS, scope === "history"
              ? "border-primary text-foreground"
              : "border-transparent text-muted-foreground")}
            onClick={() => setScope("history")}
            type="button"
          >
            History
          </button>
        </nav>}
        {mode === "tasks" && <div aria-label="Task filters" className="grid grid-cols-2 gap-2 sm:grid-cols-4" role="group">
          <label className="flex min-w-0 flex-col gap-1 text-xs text-muted-foreground">
            Status
            <select
              className={CONTROL_CLASS}
              onChange={(event) => {
                const value = event.target.value;
                if (scope === "active") setActiveStatus(value as ActiveTaskStatus);
                else setHistoryStatus(value as HistoryStatus);
              }}
              value={scopeStatus}
            >
              {(scope === "active" ? ACTIVE_STATUSES : HISTORY_STATUSES).map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
          <label className="flex min-w-0 flex-col gap-1 text-xs text-muted-foreground">
            Blueprint
            <select
              className={CONTROL_CLASS}
              onChange={(event) => {
                if (scope === "active") setActiveBlueprint(event.target.value);
                else setHistoryBlueprint(event.target.value);
              }}
              value={scopeBlueprints}
            >
              <option value="">All blueprints</option>
              {blueprints.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          <label className="col-span-2 flex min-w-0 flex-col gap-1 text-xs text-muted-foreground">
            Search
            <input
              className={CONTROL_CLASS}
              maxLength={120}
              onChange={(event) => {
                if (scope === "active") setActiveText(event.target.value);
                else setHistoryText(event.target.value);
              }}
              placeholder={scope === "active" ? "Search loaded active titles" : "Title or task text"}
              type="search"
              value={scopeText}
            />
          </label>
        </div>}
        {mode === "activity" ? (
          <>
            <div aria-label="Task activity filters" className="grid grid-cols-2 gap-2 sm:grid-cols-4" role="group">
              <label className="flex min-w-0 flex-col gap-1 text-xs text-muted-foreground">
                Status
                <select
                  className={CONTROL_CLASS}
                  onChange={(event) => setActivityStatus(event.target.value as ActivityStatus)}
                  value={activityStatus}
                >
                  {ACTIVITY_STATUSES.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex min-w-0 flex-col gap-1 text-xs text-muted-foreground">
                Blueprint
                <select
                  className={CONTROL_CLASS}
                  onChange={(event) => setActivityBlueprint(event.target.value)}
                  value={activityBlueprint}
                >
                  <option value="">All blueprints</option>
                  {blueprints.map((name) => (
                    <option key={name} value={name}>
                      {name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="col-span-2 flex min-w-0 flex-col gap-1 text-xs text-muted-foreground">
                Search
                <input
                  className={CONTROL_CLASS}
                  maxLength={120}
                  onChange={(event) => setActivityText(event.target.value)}
                  placeholder="Search loaded task activity"
                  type="search"
                  value={activityText}
                />
              </label>
            </div>
            {/* What a filter can and cannot reach is stated rather than implied: these narrow the rows this view has
                already loaded, and no read is issued behind them. */}
            <p className="text-xs text-muted-foreground" data-activity-scope="loaded">
              {resultsLoaded
                ? (activityFiltering
                  ? `Filters narrow the ${activityLoaded.length} loaded tasks: ${activityRows.length} match.`
                  : `Filters narrow the ${activityLoaded.length} loaded tasks; nothing older is searched behind them.`)
                : "Filters narrow the tasks this view has loaded."}
            </p>
          </>
        ) : null}
      </div>
      {!ended && listErrorKind === "forbidden" && listError ? (
        <div
          className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-foreground"
          data-forbidden-code={listErrorCode}
          data-tasks-forbidden="true"
          role="alert"
        >
          {listError}
        </div>
      ) : !ended && listErrorKind === "unavailable" && listError ? (
        <div
          className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-foreground"
          data-worker-unavailable="true"
          role="alert"
        >
          {`Worker unavailable — ${listError}`}
        </div>
      ) : null}
      <p className="min-h-4 text-xs text-muted-foreground" role="status">
        {!ended && (listErrorKind === "forbidden" || listErrorKind === "unavailable") ? "" : statusText}
      </p>
      <div
        className={cn(
          "grid min-h-0 flex-1 gap-4",
          selectedId !== undefined && "min-[72rem]:grid-cols-[minmax(0,0.92fr)_minmax(0,1.08fr)]"
        )}
      >
        <div
          className={cn(
            "min-h-0 min-w-0 overflow-y-auto pe-1",
            selectedId !== undefined && "hidden min-[72rem]:block"
          )}
          data-task-list-pane="true"
          onFocusCapture={(event) => {
            // Which row the keyboard is in, so a removal can hand focus on instead of losing it with the element, and which
            // control of it, so a re-nesting can hand it back to the same place.
            const row = event.target instanceof Element ? event.target.closest("[data-task-id]") : null;
            focusedRow.current = row?.getAttribute("data-task-id") ?? undefined;
            const mark = event.target instanceof Element
              ? event.target.closest("[data-row-focus]")?.getAttribute("data-row-focus")
              : null;
            focusedControl.current = row && mark ? { id: row.getAttribute("data-task-id") ?? "", mark } : undefined;
          }}
          ref={listScrollRef}
        >
          {mode === "activity" ? (
            <div aria-label="Task activity" className="flex flex-col gap-2" role="group">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-semibold">Task activity</h2>
                <span className="text-xs text-muted-foreground">Newest update first</span>
              </div>
              {resultsLoaded && activityRows.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  {activityLoaded.length === 0
                    ? "No task activity loaded yet."
                    : "No loaded task activity matches these filters."}
                </p>
              ) : null}
              <ul className="flex flex-col gap-1.5">
                {activityRows.map((task) => (
                  <TaskRow
                    depth={0}
                    key={task.id}
                    lastChange={taskActivityUpdatedLabel(task)}
                    onOpen={openTask}
                    quick={{ open: activityQuick[task.id] === true, onToggle: toggleActivityQuick }}
                    registerTitle={registerTitle}
                    selected={selectedId === task.id}
                    task={task}
                  />
                ))}
              </ul>
              {historyCursorShown ? (
                <div>
                  <Button
                    className="max-[47rem]:h-[44px]"
                    disabled={appendShown}
                    onClick={() => {
                      void loadTasks({ append: true });
                    }}
                    size="sm"
                    type="button"
                    variant="outline"
                  >
                    {appendShown ? "Loading…" : "Load older activity"}
                  </Button>
                </div>
              ) : null}
            </div>
          ) : scope === "active" ? (
            <div aria-label="Active tasks" className="flex flex-col gap-2" role="group">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-semibold">Active tasks</h2>
                <button className={LINK_BUTTON_CLASS} onClick={searchFinished} type="button">
                  Search finished tasks
                </button>
              </div>
              {activeShown !== undefined && activeRows.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  {activeShown.length === 0 ? "No active tasks." : "No active tasks match these filters."}
                </p>
              ) : null}
              <ul className="flex flex-col gap-1.5">
                {taskRowBranch(activeTree, 0)}
              </ul>
            </div>
          ) : (
            <div aria-label="Task history" className="flex flex-col gap-2" role="group">
              <h2 className="text-sm font-semibold">History</h2>
              {historyShown !== undefined && historyShown.length === 0 ? (
                <p className="text-xs text-muted-foreground">No tasks match these filters.</p>
              ) : null}
              <ul className="flex flex-col gap-1.5">
                {taskRowBranch(historyTree, 0)}
              </ul>
              {historyCursorShown ? (
                <div>
                  <Button
                    className="max-[47rem]:h-[44px]"
                    disabled={appendShown}
                    onClick={() => {
                      void loadTasks({ append: true });
                    }}
                    size="sm"
                    type="button"
                    variant="outline"
                  >
                    {appendShown ? "Loading…" : "Load more history"}
                  </Button>
                </div>
              ) : null}
            </div>
          )}
        </div>
        {selectedId !== undefined ? (
          <div className="min-h-0 min-w-0 overflow-y-auto pe-1" data-task-detail-pane="true">
            <TaskDetailView
              backLabel={mode === "activity" ? "Back to activity" : undefined}
              canceling={canceling}
              headingRef={headingRef}
              // One detail per Task. The view keeps the records a Task's own controls leave behind - the focus a disabled
              // Cancel holds, the control a refusal hands back, the timeline's "show all" - and none of them may survive
              // into another Task's detail: a new selection mounts a new one.
              key={selectedId}
              onBack={backToList}
              onCancel={() => {
                void cancelTask();
              }}
              onNotice={setDetailStatus}
              onOpenBlueprint={onOpenBlueprint}
              onOpenTask={openTask}
              onReleaseHold={(epoch) => {
                void releaseHoldTask(selectedId, epoch);
              }}
              onSettled={(attempt) => {
                // The form holds its lock until this resolves: the read that decides whether the item is still open is what
                // re-enables anything, not the end of the POST. It answers whether that read **landed**, which is what the form
                // waits on - and it is one read: `loadTasks` re-reads the selected detail through `applyList`, so asking for the
                // detail here as well would be two GETs of the same Task for one receipt. The attempt that wrote is carried into
                // that read, so the answer it gives opens that attempt and never a retry that began while it was in flight.
                return Promise.resolve(loadTasks({ attempt }));
              }}
              outsideResults={resultsLoaded && !selectedInResults}
              readFailure={ended ? undefined : detailReadFailure}
              releasingHold={releasingHold}
              // A notice belongs to the Task that produced it: this Task's own cancellation or hold-release attempt, then
              // this detail's own read and form notices.
              status={ended ? SIGN_IN_EXPIRED : cancelStatus || releaseStatus || detailStatus || detailReadError}
              task={detailShown}
              transcript={transcriptShown}
              visible={visible}
            />
          </div>
        ) : null}
      </div>
    </section>
  );
}
