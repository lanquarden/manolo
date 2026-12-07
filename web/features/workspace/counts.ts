// The sidebar's counts: how many Tasks are running or paused, and how many Inbox items are open.
//
// Three properties decide this module's shape:
//   - a count is an aggregate the pod already holds (`GET /api/agent-workspace/v2/counts`, or the retained
//     `/api/workspace/counts` on a relay that predates it), never the length of a list the workspace also renders: both
//     `/api/tasks` active rows and the Inbox lists are bounded, so counting them would quietly present a page as a total;
//   - "unknown" and "zero" are different states. A feature this relay does not have (404), a relay whose pod is unreachable
//     (503), or an answer that does not parse leaves the counts unknown, and the sidebar then shows no badge at all rather
//     than a zero that says "nothing is waiting for you";
//   - one read serves every badge, so the sidebar costs one request per tick whatever is open, and a hidden tab keeps no
//     loop at all.

export type WorkspaceCounts = {
  tasks: { running: number; paused: number };
  inbox: { questions: number; reports: number };
};

export type CountsSnapshot = {
  // Absent until an answer has been read once: no counts, no badges.
  counts?: WorkspaceCounts;
  // Why the last read failed. Counts that were already known stay published alongside it, because a later outage does not
  // make the last true number false - it only makes it stale.
  error: string;
};

export const INITIAL_COUNTS: CountsSnapshot = { error: "" };

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// Strict on purpose: a missing, fractional or negative number is not a count, and a guessed one would be exactly the false
// zero this feature must not show.
export function parseWorkspaceCounts(payload: unknown): WorkspaceCounts {
  if (!isObject(payload) || !isObject(payload.tasks) || !isObject(payload.inbox)) {
    throw new Error("Unexpected counts response.");
  }
  const { tasks, inbox } = payload;
  if (
    !isCount(tasks.running) ||
    !isCount(tasks.paused) ||
    !isCount(inbox.questions) ||
    !isCount(inbox.reports)
  ) {
    throw new Error("Unexpected counts response.");
  }
  return {
    tasks: { running: tasks.running, paused: tasks.paused },
    inbox: { questions: inbox.questions, reports: inbox.reports },
  };
}

export type CountsOutcome = { counts: WorkspaceCounts } | { error: string };

// Ten seconds while everything is healthy; a failed read backs off, because a relay without this feature answers 404 every
// time and there is nothing to gain from asking it as often as a healthy one.
export const COUNT_POLL_MS = 10_000;
export const COUNT_RETRY_MS = 30_000;

export type CountsReaderOptions = {
  read: (signal: AbortSignal) => Promise<CountsOutcome>;
  publish: (snapshot: CountsSnapshot) => void;
  // The reader owns the cadence but not the visibility API, so a test can drive both.
  isVisible?: () => boolean;
  // Whether the periodic read should run at all. The workspace stops it while the freshness stream is healthy (the stream
  // drives every read then) and re-arms it the moment that stream is gone; a manual refresh and the first visible read are
  // unaffected.
  isPolling?: () => boolean;
  pollMs?: number;
  retryMs?: number;
};

// One reader serves the whole sidebar: a single request at a time, coalesced, and one timer. A read that is overtaken by a
// newer one cannot publish: the in-flight request is simply followed by one more.
export function createCountsReader({
  read,
  publish,
  isVisible = () => true,
  isPolling = () => true,
  pollMs = COUNT_POLL_MS,
  retryMs = COUNT_RETRY_MS,
}: CountsReaderOptions) {
  let snapshot: CountsSnapshot = INITIAL_COUNTS;
  let inFlight: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  // One read in flight, and at most one read queued behind it. The queued one is shared: every caller that arrives while a
  // read is already on the wire wants an answer taken **after** its own request, so it waits for the read in flight and then
  // shares the single read that follows it - one read for the whole window, and every one of those callers is answered by it.
  let current: Promise<boolean> | undefined;
  let following: Promise<boolean> | undefined;

  function schedule(delay: number) {
    clearTimeout(timer);
    timer = undefined;
    if (disposed || !isVisible() || !isPolling()) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (!isVisible() || !isPolling()) return;
      void refresh();
    }, delay);
  }

  // One authoritative read of the aggregate, and nothing else: no coalescing, no timer. It answers whether it published an
  // answer, which is what a caller records as coverage. `token` is what lets it clear the slot it owns: the slot is set by the
  // caller before this body runs, and cleared here - inside the read's own settlement, before any waiting caller's
  // continuation - so a poll that lands right after a read finds an empty slot rather than a promise that has already
  // answered.
  async function readOnce(token: number): Promise<boolean> {
    const controller = new AbortController();
    inFlight = controller;
    try {
      const outcome = await read(controller.signal);
      if (inFlight === controller) inFlight = undefined;
      if (disposed || controller.signal.aborted) return false;
      if ("counts" in outcome) {
        snapshot = { counts: outcome.counts, error: "" };
      } else {
        snapshot = { counts: snapshot.counts, error: outcome.error };
      }
      publish(snapshot);
      schedule(snapshot.error ? retryMs : pollMs);
      return "counts" in outcome;
    } finally {
      if (readToken === token) current = undefined;
    }
  }

  let readToken = 0;
  function beginRead(): Promise<boolean> {
    const token = ++readToken;
    const run = readOnce(token);
    current = run;
    return run;
  }

  // The read behind every badge. It answers whether the counts this tab holds were **brought up to date**: `true` only when
  // an answer it can call its own was published. A hidden tab and a failed read answer `false`, because neither is a reason
  // for the freshness coordinator to record a vector as covered - a handshake that was told "covered" while the badge behind
  // it never landed would skip the read that fixes it.
  function refresh(): Promise<boolean> {
    if (disposed) return Promise.resolve(false);
    // A hidden tab reads nothing, whoever asked: a stream invalidation, a failed-then-retried connection and a mutation's
    // own refresh all arrive at once on a hidden page, and none of them is a reason to spend a request. Showing the tab
    // again reads once (`show`), which is the moment the number is worth having.
    if (!isVisible()) return Promise.resolve(false);
    clearTimeout(timer);
    timer = undefined;
    if (!current) return beginRead();
    // Coalesced: share the one trailing read. It is taken after the read already on the wire, so its answer is newer than the
    // caller's request - which is what makes it an answer this caller can record as coverage.
    if (!following) {
      following = current.catch(() => false).then(() => {
        following = undefined;
        if (disposed || !isVisible() || current) return false;
        return beginRead();
      });
    }
    return following;
  }

  return {
    refresh,
    // The workspace became visible (or was visible at mount): read once and re-arm the loop.
    show() {
      if (disposed) return;
      void refresh();
    },
    // The workspace is hidden: stop the loop and drop a read nobody is waiting for. The published counts stay, so the next
    // visible moment starts from what was last true instead of from an empty sidebar.
    hide() {
      clearTimeout(timer);
      timer = undefined;
      inFlight?.abort();
      inFlight = undefined;
    },
    dispose() {
      disposed = true;
      clearTimeout(timer);
      inFlight?.abort();
      inFlight = undefined;
    },
  };
}
