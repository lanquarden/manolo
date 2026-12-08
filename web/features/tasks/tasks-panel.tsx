"use client";

// Tasks: the durable queue, grouped by state and blueprint, with a separately filtered and paged History and a detail view
// that can answer the Task's inbox item or cancel the Task.
//
// Active and History are read together but stored apart to preserve two properties:
//   - terminal traffic can never crowd active work out of the view, because the ledger filters and pages History itself;
//   - a background poll must never replace the History pages the owner already loaded. A poll merges the fresh first page
//     in front of the loaded rows and keeps the cursor at the end of them, so "Load more" still appends what it should.
//
// No modal confirms a cancellation and none is invented here: the button is the confirmation, and the status line says what
// the ledger did (including a worker stop that is still owed). A notice or a link into a Task is the shell's concern; this
// panel owns its list and detail only.

import { ChevronRight, RefreshCwIcon } from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { StatusCue } from "@/components/status-cue";
import { Button } from "@/components/ui/button";
import { TaskDetailView } from "@/features/tasks/task-detail";
import { TaskMeta } from "@/features/tasks/task-meta";
import { requestTaskList } from "@/features/tasks/task-list";
import {
  blueprintLabel,
  parseTaskDetail,
  sameTaskRow,
  taskGroup,
  taskSummaryMeta,
  TASK_ID,
  TASK_STATUS_LABEL,
  type TaskDetail,
  type TaskGroup,
  type TaskList,
  type TaskSummary,
  type TranscriptEntry,
} from "@/features/tasks/model";
import { reviewDraftKey } from "@/features/review/model";
import { useReviewDrafts, type ReviewAttemptToken } from "@/features/review/drafts";
import { DEGRADED_TASKS_POLL_MS, type WorkspaceEventFeed } from "@/features/workspace/events";
import { documentVisible, useDocumentVisible } from "@/features/workspace/visibility";
import { isSignInExpired, SIGN_IN_EXPIRED, workspaceRequest } from "@/lib/workspace-api";
import { failure, requestStatus } from "@/features/tasks/failure";

const TASKS_PATH = "/api/tasks";
// The list itself prefers the Next workspace's own Tasks route (`features/tasks/task-list.ts`); a Task's detail, its
// mutations and the notice stream stay on the retained routes they already use.
const RUNNING_DETAIL_POLL_MS = 1000;
const TEXT_FILTER_DEBOUNCE_MS = 250;

// The ledger's own History filters, in its order. "Finished" is every terminal Task.
const HISTORY_STATUSES = [
  { value: "history", label: "Finished" },
  { value: "done", label: "Done" },
  { value: "failed", label: "Failed" },
  { value: "cancelled", label: "Cancelled" },
] as const;
type HistoryStatus = (typeof HISTORY_STATUSES)[number]["value"];

const ACTIVE_GROUPS: readonly TaskGroup[] = ["scheduled", "queued", "running", "waiting"];

const GROUP_LABEL: Record<TaskGroup, string> = {
  scheduled: "Scheduled",
  queued: "Queued",
  running: "Running",
  waiting: "Waiting for input",
};

const SELECT_CLASS =
  "h-8 rounded-md border border-input bg-transparent px-2 text-sm text-foreground outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 dark:bg-input/30";
const INPUT_CLASS =
  "h-8 w-44 rounded-md border border-input bg-transparent px-2 text-sm text-foreground outline-none placeholder:text-muted-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 dark:bg-input/30";
const ROW_LINK_CLASS =
  "w-fit rounded-sm text-left text-sm font-medium underline-offset-4 outline-none hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/50";
// The summary line of a compact row: one line, so a long title truncates instead of wrapping the list.
const ROW_SUMMARY_CLASS =
  "flex min-w-0 cursor-pointer list-none items-center gap-1.5 rounded px-1.5 py-1 text-sm outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 [&::-webkit-details-marker]:hidden";

// An active Task keeps the shape it had - a title button that opens it, then the ledger's meta lines - and gains the status
// mark every other row shows.
const TaskRow = memo(
  function TaskRow({ task, onOpen }: { task: TaskSummary; onOpen: (id: string) => void }) {
    return (
      <li className="flex min-w-0 flex-col gap-1">
        <span className="flex min-w-0 items-center gap-1.5">
          <StatusCue status={task.status} />
          <button className={ROW_LINK_CLASS} onClick={() => onOpen(task.id)} type="button">
            {task.title}
          </button>
        </span>
        <TaskMeta task={task} />
      </li>
    );
  },
  (previous, next) => previous.onOpen === next.onOpen && sameTaskRow(previous.task, next.task)
);

// One History Task: a single summary line by default, with the ledger's meta lines and the way into the Task behind the
// native disclosure. `<details>` is the keyboard-accessible control the browser already implements, so there is no second
// toggle to keep in sync. Opening it reads nothing: the detailed transcript still needs its own click in the detail view.
const HistoryRow = memo(
  function HistoryRow({ task, onOpen }: { task: TaskSummary; onOpen: (id: string) => void }) {
    const meta = taskSummaryMeta(task);
    return (
      <li className="min-w-0">
        <details className="task-row group/row min-w-0 rounded border" data-task-id={task.id}>
          <summary className={ROW_SUMMARY_CLASS}>
            <ChevronRight
              aria-hidden="true"
              className="size-3 shrink-0 text-muted-foreground group-open/row:rotate-90"
            />
            <StatusCue status={task.status} />
            <span className="min-w-0 flex-1 truncate font-medium">{task.title}</span>
            {/* The state word survives a phone; the Blueprint and the date yield to the title there. */}
            <span className="shrink-0 text-xs text-muted-foreground">{TASK_STATUS_LABEL[task.status] ?? "Unknown"}</span>
            {meta ? (
              <span className="hidden shrink-0 text-xs text-muted-foreground sm:inline">{`· ${meta}`}</span>
            ) : null}
          </summary>
          <div className="flex min-w-0 flex-col gap-1.5 px-2 pb-2">
            <TaskMeta task={task} />
            <div>
              <Button onClick={() => onOpen(task.id)} size="xs" type="button" variant="outline">
                View task
              </Button>
            </div>
          </div>
        </details>
      </li>
    );
  },
  (previous, next) => previous.onOpen === next.onOpen && sameTaskRow(previous.task, next.task)
);

// How one read is applied. `paging` is a background poll extending pages the owner already loaded.
type ListMode = { append: boolean; paging: boolean };
type ListOutcome = { list: TaskList } | { error: unknown };

export function TasksPanel({
  initialTaskId, visible = true, events,
}: { initialTaskId?: string; visible?: boolean; events?: WorkspaceEventFeed } = {}) {
  const [active, setActive] = useState<TaskSummary[] | undefined>(undefined);
  const [history, setHistory] = useState<TaskSummary[] | undefined>(undefined);
  const [historyCursor, setHistoryCursor] = useState<string | undefined>(undefined);
  const [blueprints, setBlueprints] = useState<string[]>([]);
  const [listError, setListError] = useState("");
  const [statusFilter, setStatusFilter] = useState<HistoryStatus>("history");
  const [blueprintFilter, setBlueprintFilter] = useState("");
  const [textFilter, setTextFilter] = useState("");
  const [appliedText, setAppliedText] = useState("");
  const [loadingMore, setLoadingMore] = useState(false);

  const [selectedId, setSelectedId] = useState<string | undefined>(initialTaskId);
  const [detail, setDetail] = useState<TaskDetail | undefined>(undefined);
  const [transcript, setTranscript] = useState<TranscriptEntry[]>([]);
  const [detailStatus, setDetailStatus] = useState("");
  const [detailReadError, setDetailReadError] = useState("");
  const [canceling, setCanceling] = useState(false);

  // Request ordering: the newest read wins, so a slow page cannot overwrite a newer filter or a background poll.
  const listSeq = useRef(0);
  const detailSeq = useRef(0);
  // Whether History holds appended pages, which a background poll must extend rather than replace.
  const paged = useRef(false);
  // The cursor the next page is asked from. It is a ref so appending does not change `loadTasks`' identity and re-trigger
  // the filter effect, which would replace the pages the owner just loaded.
  const cursorRef = useRef<string | undefined>(undefined);
  const selectedIdRef = useRef<string | undefined>(undefined);
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const refreshRef = useRef<HTMLButtonElement | null>(null);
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
  const applyDetail = useCallback(
    (id: string, outcome: { payload: unknown } | { error: unknown }): TaskDetail | undefined => {
      if (selectedIdRef.current !== id) return undefined;
      if ("error" in outcome) {
        setDetailReadError(
          requestStatus(outcome.error) === 404
            ? "This task is no longer available."
            : isSignInExpired(outcome.error)
              ? failure(outcome.error)
              : `${failure(outcome.error)} Use “Refresh” to try again.`
        );
        return undefined;
      }
      try {
        const parsed = parseTaskDetail(outcome.payload);
        setDetail(parsed.task);
        setTranscript(parsed.transcript);
        setDetailReadError("");
        return parsed.task;
      } catch (error) {
        setDetailReadError(`${failure(error)} Use “Refresh” to try again.`);
        return undefined;
      }
    },
    []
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
    [applyDetail, beginReviewRead, endReviewRead, ended]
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
        if (!controller.signal.aborted) schedule(id);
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
        const unavailable = status === 404 || status === 405 || status === 501;
        // An ended sign-in leaves nothing to list: the stale rows must go, because a ledger that looks live while the
        // session is over is the shape of the bug this prompt exists to end.
        const denied = status === 401 || status === 403 || isSignInExpired(outcome.error);
        const message = unavailable
          ? "Tasks are not available on this relay."
          : denied
            ? failure(outcome.error)
            : `${failure(outcome.error)} Use “Refresh” to try again.`;
        setListError(message);
        if (unavailable || denied) {
          setActive(undefined);
          setHistory(undefined);
          paged.current = false;
          cursorRef.current = undefined;
          setHistoryCursor(undefined);
          // The detail has nothing left to read either. The pane stays open with the reason, as the legacy workspace does.
          if (selectedIdRef.current) {
            setDetail(undefined);
            setTranscript([]);
            setDetailStatus(message);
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
        setHistoryCursor(list.cursor);
        paged.current = mode.append;
      }
      setBlueprints(list.blueprints);
      // A blueprint that no longer exists would otherwise filter the ledger to nothing with no visible reason.
      setBlueprintFilter((current) =>
        current && !list.blueprints.includes(current) ? "" : current
      );
      setListError("");
      const selected = selectedIdRef.current;
      // The selected detail is part of this read. Returning its promise keeps the answer honest: `true` means the list *and*
      // the detail this pane shows are the state the batch named.
      if (!selected) return true;
      return loadDetail(selected, undefined, attempt);
    },
    [loadDetail]
  );

  const queryFor = useCallback(
    (cursor?: string) => {
      const params = new URLSearchParams({ status: statusFilter });
      if (blueprintFilter) params.set("blueprint", blueprintFilter);
      if (appliedText) params.set("text", appliedText);
      if (cursor) params.set("cursor", cursor);
      return params.toString();
    },
    [appliedText, blueprintFilter, statusFilter]
  );

  // A read started by a click or a poll. It sets no state before its first `await`, and the effect below starts its own
  // read the same way, so neither renders again synchronously. It answers whether the read was **applied**: the coordinator
  // records a vector as covered only when every reader says it landed, so a refused or aborted read is read again.
  const loadTasks = useCallback(
    async ({ append = false, background = false, attempt }: { append?: boolean; background?: boolean; attempt?: ReviewAttemptToken } = {}): Promise<boolean> => {
      // A pane the owner is not looking at issues nothing, and neither does a document nobody is looking at. This is the
      // one gate every list read passes: the filter effect, the fallback tick, a stream invalidation and the reads a
      // receipt triggers. A session that is over passes it no more.
      if (!shownRef.current || ended) return false;
      const signal = readAbort.current?.signal;
      const seq = ++listSeq.current;
      const mode: ListMode = { append, paging: !append && background && paged.current };
      const cursor = append ? cursorRef.current : undefined;
      try {
        const list = await requestTaskList(queryFor(cursor), { signal });
        if (listSeq.current !== seq || signal?.aborted || !shownRef.current) return false;
        return (await applyList({ list }, mode, attempt)) !== false;
      } catch (error) {
        if (listSeq.current !== seq || signal?.aborted || !shownRef.current) return false;
        applyList({ error }, mode);
        // A failed read is not coverage: the next handshake reads it again rather than believing a dispatch.
        return false;
      }
    },
    [applyList, ended, queryFor]
  );

  // One read on mount and one per filter change. Appends and background polls call `loadTasks` directly instead.
  useEffect(() => {
    // A document nobody is looking at dispatches nothing here either: the coordinator reads once when it is shown again,
    // with whatever filter is applied by then. Neither does a pane behind another tab (its entry read takes it) or a tab
    // whose session is over: a read dispatched behind a latched 403 is exactly the Tasks GET the review found.
    if (ended || !shownRef.current || !documentVisible()) return;
    const controller = new AbortController();
    const seq = ++listSeq.current;
    requestTaskList(queryFor(), { signal: controller.signal })
      .then((list) => {
        if (listSeq.current !== seq || controller.signal.aborted || !shownRef.current) return;
        applyList({ list }, { append: false, paging: false });
      })
      .catch((error: unknown) => {
        if (listSeq.current !== seq || controller.signal.aborted || !shownRef.current) return;
        applyList({ error }, { append: false, paging: false });
      });
    return () => controller.abort();
  }, [applyList, ended, queryFor]);

  // Server-side text filtering, debounced so typing does not issue a request per keystroke.
  useEffect(() => {
    const timer = setTimeout(() => {
      setAppliedText(textFilter.trim());
    }, TEXT_FILTER_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [textFilter]);

  // The stream is the list's cadence while it is healthy: a committed change arrives as an invalidation and this panel
  // re-reads the first page it shows. The 4 s active-work poll that used to run here is gone with it - the reason it
  // existed (a list that could not hear about a child's claim) is the reason the stream exists.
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
  }, [ended]);

  const openTask = useCallback((id: string) => {
    if (!TASK_ID.test(id)) return;
    selectedIdRef.current = id;
    setSelectedId(id);
    setDetail(undefined);
    setTranscript([]);
    setDetailStatus("");
    setDetailReadError("");
  }, []);

  useEffect(() => {
    if (selectedId) headingRef.current?.focus();
  }, [selectedId]);

  const backToList = useCallback(() => {
    selectedIdRef.current = undefined;
    setSelectedId(undefined);
    setDetail(undefined);
    setTranscript([]);
    setDetailStatus("");
    refreshRef.current?.focus();
  }, []);

  const cancelTask = useCallback(async () => {
    const id = selectedId;
    if (!id || canceling) return;
    setCanceling(true);
    setDetailStatus("Cancelling…");
    try {
      const tombstone = await workspaceRequest<{ abortPending?: boolean }>(
        `${TASKS_PATH}/${encodeURIComponent(id)}/cancel`,
        { method: "POST", body: {} }
      );
      const owed = tombstone?.abortPending === true;
      setDetailStatus(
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
      // list answers, so asking for the detail here as well was two GETs of the same Task for one receipt.
      void loadTasks();
    } catch (error) {
      setDetailStatus(`${failure(error)} Use “Refresh” to check the current state.`);
    } finally {
      setCanceling(false);
    }
  }, [canceling, loadTasks, selectedId]);

  // What this pane may *show*. A session that is over renders as nothing read yet, with the reason in the status line: the
  // rows, the pages and the selected detail belonged to a session this tab can no longer read with.
  const activeShown = ended ? undefined : active;
  const historyShown = ended ? undefined : history;
  const historyCursorShown = ended ? undefined : historyCursor;
  const detailShown = ended ? undefined : detail;
  const transcriptShown = ended ? [] : transcript;

  const groups = useMemo(() => {
    const byGroup = new Map<TaskGroup, Map<string, TaskSummary[]>>(
      ACTIVE_GROUPS.map((group) => [group, new Map<string, TaskSummary[]>()])
    );
    for (const task of activeShown ?? []) {
      const group = taskGroup(task);
      if (!group) continue;
      const byBlueprint = byGroup.get(group);
      if (!byBlueprint) continue;
      const label = blueprintLabel(task);
      const rows = byBlueprint.get(label);
      if (rows) rows.push(task);
      else byBlueprint.set(label, [task]);
    }
    return byGroup;
  }, [activeShown]);

  const groupSections = ACTIVE_GROUPS.flatMap((group) => {
    const byBlueprint = groups.get(group);
    if (!byBlueprint || byBlueprint.size === 0) return [];
    const entries = [...byBlueprint].sort(([left], [right]) => left.localeCompare(right));
    const count = entries.reduce((total, [, rows]) => total + rows.length, 0);
    return [{ group, entries, count }];
  });

  const statusText = ended
    ? SIGN_IN_EXPIRED
    : listError || (activeShown === undefined ? "Loading tasks…" : "");

  return (
    <section className="flex min-h-0 flex-1 flex-col gap-3">
      <header className="flex items-center justify-between gap-3">
        <h1 className="text-base font-semibold tracking-tight">Tasks</h1>
        <Button
          aria-label="Refresh tasks"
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
      {selectedId ? (
        <TaskDetailView
          canceling={canceling}
          headingRef={headingRef}
          onBack={backToList}
          onCancel={() => {
            void cancelTask();
          }}
          onNotice={setDetailStatus}
          onSettled={(token) => {
            // The form holds its lock until this resolves: the read that decides whether the item is still open is what
            // re-enables anything, not the end of the POST. It answers whether that read **landed**, which is what the form
            // waits on - and it is one read: `loadTasks` re-reads the selected detail through `applyList`, so asking for the
            // detail here as well would be two GETs of the same Task for one receipt. The attempt that wrote is carried into
            // that read, so the answer it gives opens that attempt and never a retry that began while it was in flight.
            return Promise.resolve(loadTasks({ attempt: token }));
          }}
          status={ended ? SIGN_IN_EXPIRED : detailStatus || detailReadError}
          task={detailShown}
          transcript={transcriptShown}
          visible={visible}
        />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto">
          <p className="text-sm text-muted-foreground">
            Work Manolo queued or is running, grouped by blueprint. A Task keeps its identity while it
            waits for your input.
          </p>
          <p className="min-h-4 text-xs text-muted-foreground" role="status">
            {statusText}
          </p>
          <div aria-label="Active tasks" className="flex flex-col gap-4" role="group">
            {activeShown !== undefined && groupSections.length === 0 ? (
              <p className="text-xs text-muted-foreground">No active tasks.</p>
            ) : (
              groupSections.map(({ group, entries, count }) => (
                <section className="flex flex-col gap-2" key={group}>
                  <h2 className="flex items-center gap-2 text-sm font-semibold">
                    <span>{GROUP_LABEL[group]}</span>
                    <span className="rounded-full bg-secondary px-2 py-0.5 text-xs font-medium text-secondary-foreground">
                      {count}
                    </span>
                  </h2>
                  {entries.map(([blueprint, rows]) => (
                    <div className="flex flex-col gap-1" key={`${group}-${blueprint}`}>
                      <h3 className="text-xs font-medium text-muted-foreground">{blueprint}</h3>
                      <ul className="flex flex-col gap-2">
                        {rows.map((task) => (
                          <TaskRow key={task.id} onOpen={openTask} task={task} />
                        ))}
                      </ul>
                    </div>
                  ))}
                </section>
              ))
            )}
          </div>
          <section className="flex flex-col gap-2">
            <h2 className="text-sm font-semibold">History</h2>
            <div className="flex flex-wrap items-end gap-3">
              <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                Status
                <select
                  className={SELECT_CLASS}
                  onChange={(event) => {
                    setStatusFilter(event.target.value as HistoryStatus);
                  }}
                  value={statusFilter}
                >
                  {HISTORY_STATUSES.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                Blueprint
                <select
                  className={SELECT_CLASS}
                  onChange={(event) => {
                    setBlueprintFilter(event.target.value);
                  }}
                  value={blueprintFilter}
                >
                  <option value="">All</option>
                  {blueprints.map((name) => (
                    <option key={name} value={name}>
                      {name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                Text
                <input
                  className={INPUT_CLASS}
                  maxLength={120}
                  onChange={(event) => {
                    setTextFilter(event.target.value);
                  }}
                  placeholder="Title or task text"
                  type="search"
                  value={textFilter}
                />
              </label>
            </div>
            <p className="text-xs text-muted-foreground">
              These filters narrow History only. A new Task&apos;s Blueprints and model profiles are
              listed in Capabilities.
            </p>
            {historyShown !== undefined && historyShown.length === 0 ? (
              <p className="text-xs text-muted-foreground">No tasks match these filters.</p>
            ) : null}
            <ul aria-label="Task history" className="flex flex-col gap-1">
              {(historyShown ?? []).map((task) => (
                <HistoryRow key={task.id} onOpen={openTask} task={task} />
              ))}
            </ul>
            {historyCursorShown ? (
              <div>
                <Button
                  disabled={loadingMore}
                  onClick={() => {
                    setLoadingMore(true);
                    void loadTasks({ append: true }).finally(() => {
                      setLoadingMore(false);
                    });
                  }}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  {loadingMore ? "Loading…" : "Load more"}
                </Button>
              </div>
            ) : null}
          </section>
        </div>
      )}
    </section>
  );
}
