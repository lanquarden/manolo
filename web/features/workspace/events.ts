// The workspace's one freshness loop: one authenticated stream of invalidations, and the bounded fallback when that stream
// is not there.
//
// What this module is *not*: a cache, a replica or a second source of truth. A frame says "these topics moved"; the
// coordinator then tells the panels to take the authoritative JSON read they already know how to take. Nothing here renders
// a Task, a count or a note, and nothing here parses a Task, a title or a body - the frame schema carries no content at all.
//
// The three states a reader can be in:
//
//   idle        no stream: the tab is hidden, the session is over, or this has not started yet
//   connecting  a stream is open and its `ready` has not arrived
//   live        the stream is healthy: no routine list, count or Inbox GET is scheduled
//   degraded    the stream is missing, refused, failed or disconnected: bounded polling is what keeps the tab current
//
// Every failure mode is *degradation*, never "empty": a 404 (a relay that predates the route), a 429 (capacity), a 503 (an
// unreachable pod), a gateway challenge (the sign-in latch handles it) and a transport failure all land in `degraded`,
// whose only job is to read what the tab shows on a bounded cadence. Reconnect is backoff with jitter, one attempt at a
// time, and it stops for good once the session is known to be over.

export const WORKSPACE_EVENTS_PATH = "/api/workspace/events";

export type EventTopic = "tasks" | "inbox" | "questions" | "notes";
export const EVENT_TOPICS: readonly EventTopic[] = ["tasks", "inbox", "questions", "notes"];

export type EventRevisions = Record<EventTopic, number>;

export type EventFrame =
  | { type: "ready"; epoch: string; revisions: EventRevisions }
  | { type: "dirty"; topics: EventTopic[]; revisions: EventRevisions }
  | { type: "reset"; reason: string }
  | { type: "ping" };

const REVISIONS_LIMIT = 2 ** 53 - 1;
const isRevision = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= REVISIONS_LIMIT;
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isTopic = (value: unknown): value is EventTopic =>
  typeof value === "string" && (EVENT_TOPICS as readonly string[]).includes(value);

// The client's own bound: a frame is small, so a peer that sends a huge one is not speaking this contract and is dropped
// rather than accumulated. (The relay enforces the same 2 KiB on its own side; this is the reader's.)
export const MAX_EVENT_BYTES = 2048;

function revisions(raw: Record<string, unknown>): EventRevisions | undefined {
  const vector = {} as EventRevisions;
  for (const topic of EVENT_TOPICS) {
    const value = raw[topic];
    // A missing topic is zero: a reader compares numbers, and never has to tell "no change" from "no such topic".
    if (value === undefined) { vector[topic] = 0; continue; }
    if (!isRevision(value)) return undefined;
    vector[topic] = value;
  }
  return vector;
}

/** One `data:` payload, validated. `undefined` is a frame this build does not speak, which the caller treats as a reset. */
export function parseEventFrame(data: string): EventFrame | undefined {
  if (data.length === 0 || data.length > MAX_EVENT_BYTES) return undefined;
  let value: unknown;
  try { value = JSON.parse(data); } catch { return undefined; }
  if (!isObject(value) || value.v !== 1) return undefined;
  if (value.type === "ping") return { type: "ping" };
  if (value.type === "reset") {
    return { type: "reset", reason: typeof value.reason === "string" ? value.reason.slice(0, 32) : "invalid" };
  }
  if (!isObject(value.revisions)) return undefined;
  const vector = revisions(value.revisions);
  if (!vector) return undefined;
  if (value.type === "ready") {
    if (typeof value.epoch !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(value.epoch)) return undefined;
    return { type: "ready", epoch: value.epoch, revisions: vector };
  }
  if (value.type !== "dirty" || !Array.isArray(value.topics) || value.topics.length === 0) return undefined;
  const listed: unknown[] = value.topics;
  if (!listed.every(isTopic)) return undefined;
  return { type: "dirty", topics: EVENT_TOPICS.filter(topic => listed.includes(topic)), revisions: vector };
}

/**
 * Read one Server-Sent Events body. The reader is deliberately small: a `data:` payload per event, a blank line between
 * events, and no other field interpreted. A frame that does not validate is reported as `undefined` so the caller can take
 * a fresh baseline instead of guessing at a partial one.
 */
export async function readEventStream(
  body: ReadableStream<Uint8Array> | null,
  onFrame: (frame: EventFrame | undefined) => void,
  signal?: AbortSignal
): Promise<void> {
  if (!body) return;
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      if (signal?.aborted) return;
      const { done, value } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      if (buffer.length > MAX_EVENT_BYTES * 8) {
        buffer = "";
        onFrame(undefined);
        continue;
      }
      let at: number;
      while ((at = buffer.indexOf("\n\n")) !== -1) {
        const block = buffer.slice(0, at);
        buffer = buffer.slice(at + 2);
        const data = block
          .split("\n")
          .filter(line => line.startsWith("data:"))
          .map(line => line.slice(5).trimStart())
          .join("\n");
        if (data === "") continue;
        onFrame(parseEventFrame(data));
      }
    }
  } catch (error) {
    // An abort is the caller's own disconnect. Anything else is a transport failure, and the caller degrades on it.
    if ((error as { name?: string })?.name === "AbortError" || signal?.aborted) return;
    throw error;
  } finally {
    try { reader.releaseLock(); } catch { /* The stream is already gone. */ }
  }
}

export type FreshnessState = "idle" | "connecting" | "live" | "degraded";

export type BaselineReason = "ready" | "reset" | "reconnect" | "foreground" | "online" | "degraded";

export type FreshnessOptions = {
  // Opens one stream and resolves when it ends. A rejection is a failure; a resolution is a stream that closed (a rotation,
  // a drain, a proxy that ended it). Injected so a test drives both without a browser.
  connect: (signal: AbortSignal, onFrame: (frame: EventFrame | undefined) => void) => Promise<void>;
  // The authoritative reads this coordinator asks for. It never performs them itself, so a panel's own ordering guard
  // still decides which answer wins.
  onBaseline: (reason: BaselineReason) => void;
  onDirty: (topics: readonly EventTopic[]) => void;
  onStateChange?: (state: FreshnessState) => void;
  isVisible?: () => boolean;
  // Visibility and connectivity are the browser's, but a test passes its own.
  watchVisibility?: (listener: () => void) => () => void;
  watchOnline?: (listener: () => void) => () => void;
  expired?: () => boolean;
  random?: () => number;
  // The coordinator's own timers, injectable so a test owns every millisecond of a backoff and a batch window.
  timers?: { setTimeout: (fn: () => void, ms: number) => unknown; clearTimeout: (handle: unknown) => void };
  // A batch of dirty topics is delivered at most once per window, with one trailing batch: a burst of commits is one read.
  dirtyWindowMs?: number;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
};

const noopWatch = () => () => {};

export function createWorkspaceFreshness({
  connect, onBaseline, onDirty, onStateChange, isVisible = () => true,
  watchVisibility = noopWatch, watchOnline = noopWatch, expired = () => false, random = Math.random,
  timers = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>) },
  // A batch at most every quarter second, with one trailing batch: a burst of commits is one read, and the read still
  // lands inside the one-second target after the two hops before this one.
  dirtyWindowMs = 250, initialBackoffMs = 1_000, maxBackoffMs = 60_000,
}: FreshnessOptions) {
  let state: FreshnessState = "idle";
  let controller: AbortController | undefined;
  let reconnect: unknown;
  let dirtyTimer: unknown;
  let attempt = 0;
  let started = false;
  let stopped = false;
  const pending = new Set<EventTopic>();
  const stateListeners = new Set<(state: FreshnessState) => void>();
  let unsubscribers: Array<() => void> = [];

  function publish(next: FreshnessState) {
    if (state === next) return;
    state = next;
    for (const listener of [...stateListeners]) listener(next);
    onStateChange?.(next);
  }

  function flushDirty() {
    dirtyTimer = undefined;
    if (pending.size === 0) return;
    const topics = EVENT_TOPICS.filter(topic => pending.has(topic));
    pending.clear();
    onDirty(topics);
  }

  function noteDirty(topics: readonly EventTopic[]) {
    for (const topic of topics) pending.add(topic);
    // One batch per window and one trailing batch: a change that arrives while a batch is pending is in the next one.
    if (dirtyTimer === undefined) dirtyTimer = timers.setTimeout(flushDirty, dirtyWindowMs);
  }

  function drop() {
    controller?.abort();
    controller = undefined;
  }

  function scheduleReconnect(fast: boolean, delayMs?: number) {
    timers.clearTimeout(reconnect);
    reconnect = undefined;
    if (stopped || expired() || !isVisible()) return;
    // A rotation is a planned close: reattach at once, because the server only wants a fresh authentication. A failure
    // waits, backs off and jitters, so a broken route costs a handful of requests a minute rather than a storm.
    const delay = fast ? 50 : delayMs ?? jitter(attempt);
    reconnect = timers.setTimeout(() => {
      reconnect = undefined;
      if (isVisible() && !expired()) void open();
    }, delay);
  }

  function jitter(round: number) {
    const base = Math.min(maxBackoffMs, initialBackoffMs * 2 ** Math.min(round, 8));
    // ±20%, so several tabs of one owner do not reconnect in lockstep.
    return Math.round(base * (0.8 + random() * 0.4));
  }

  async function open() {
    if (stopped || controller !== undefined) return;
    if (!isVisible() || expired()) return;
    const own = new AbortController();
    // A catch-up read is for a tab that was live in this attempt (or just before it): it may have missed changes while the
    // stream was closing. A tab that has never been live has nothing to catch up on.
    const wasLive = state === "live";
    controller = own;
    publish("connecting");
    let rotated = false;
    let sawReady = false;
    try {
      await connect(own.signal, frame => {
        if (own.signal.aborted) return;
        if (frame === undefined) { rotated = true; drop(); return; }
        if (frame.type === "ping") return;
        if (frame.type === "reset") {
          // The cursor is not usable: discard it, read a fresh baseline, and let the connection end.
          rotated = frame.reason === "rotate";
          onBaseline("reset");
          return;
        }
        if (frame.type === "ready") {
          if (!sawReady) {
            sawReady = true;
            attempt = 0;
            publish("live");
            onBaseline("ready");
          }
          return;
        }
        noteDirty(frame.topics);
      });
      // The stream ended by itself (rotation, drain, a proxy that closed it). That is not an outage, but the tab is not live
      // until it reattaches - and it reads once now, because anything that changed while the stream was closing is not
      // going to be announced.
      if (controller === own) { controller = undefined; }
      if (own.signal.aborted || stopped) return;
      publish("degraded");
      // A stream that was live and ended is the one case a reconnect catch-up is for: anything that changed while it was
      // closing is not going to be announced. An attempt that never reached `live` reads nothing here - the fallback's own
      // cadence is what keeps that tab current, and re-reading on every failed attempt would be a poll under another name.
      if (wasLive || sawReady) onBaseline("reconnect");
      scheduleReconnect(rotated);
    } catch {
      if (controller === own) controller = undefined;
      if (own.signal.aborted || stopped) return;
      publish("degraded");
      // Only a tab that was live has something to catch up on (see above).
      if (wasLive || sawReady) onBaseline("degraded");
      // The first retry waits the initial interval, then it doubles: the attempt counter is the number of failures already
      // behind this one.
      const delay = jitter(attempt);
      attempt += 1;
      scheduleReconnect(false, delay);
    }
  }

  function onVisibility() {
    if (stopped) return;
    if (!isVisible()) {
      // A hidden tab keeps no stream and no loop. Its state stays where it was, so showing it again starts from what was last
      // true and rechecks it.
      drop();
      timers.clearTimeout(reconnect);
      reconnect = undefined;
      publish("idle");
      return;
    }
    if (expired()) return;
    // Becoming visible is a recheck, not a resume: one baseline read, then attach.
    onBaseline("foreground");
    void open();
  }

  function stopAll() {
    stopped = true;
    started = false;
    drop();
    timers.clearTimeout(reconnect);
    timers.clearTimeout(dirtyTimer);
    reconnect = undefined;
    dirtyTimer = undefined;
    pending.clear();
    for (const unsubscribe of unsubscribers) unsubscribe();
    unsubscribers = [];
    publish("idle");
  }

  return {
    start() {
      if (started || stopped) return;
      started = true;
      unsubscribers = [watchVisibility(onVisibility), watchOnline(() => {
        if (!isVisible() || expired()) return;
        onBaseline("online");
        drop();
        timers.clearTimeout(reconnect);
        reconnect = undefined;
        void open();
      })];
      if (isVisible() && !expired()) void open();
    },
    stop: stopAll,
    /** The session is over: stop for good rather than retrying behind a sign-in that ended. */
    expire: stopAll,
    state(): FreshnessState {
      return state;
    },
    /** Whether the tab may rely on events alone. Anything else uses the bounded fallback. */
    healthy(): boolean {
      return state === "live";
    },
    subscribeState(listener: (state: FreshnessState) => void): () => void {
      stateListeners.add(listener);
      return () => {
        stateListeners.delete(listener);
      };
    },
  };
}

export type WorkspaceFreshness = ReturnType<typeof createWorkspaceFreshness>;

// The bounded fallback's own numbers, from the design: 5 s for Tasks, 10 s for Inbox and counts while the tab is visible,
// and no routine read at all while it is not. A degraded tab is a tab that is still current within one interval, never one
// that has given up.
export const DEGRADED_TASKS_POLL_MS = 5_000;
export const DEGRADED_INBOX_POLL_MS = 10_000;
export const DEGRADED_COUNTS_POLL_MS = 10_000;
// The selected running Task's live tool output is not part of this slice: it stays the 1 s read the Tasks panel owns.
export const RUNNING_DETAIL_POLL_MS = 1_000;

// What a panel receives from the shell: the one coordinator's state, and a subscription to its invalidations. A panel never
// opens a stream of its own (one per visible tab), and it never polls while `healthy` is true.
export type WorkspaceEventFeed = {
  healthy: boolean;
  subscribe: (listener: (topics: readonly EventTopic[]) => void) => () => void;
};
