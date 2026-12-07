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
//   live        the stream is healthy **and the tab is current**: every revision it reported has been applied
//   degraded    the stream is missing, refused, failed or disconnected: bounded polling is what keeps the tab current
//
// The one thing `live` is not: "a handshake arrived". A `ready` frame says what the tab is *owed*, and a baseline read that
// was dispatched is not a read that landed, so a tab reports live only once its own applied coverage equals the vector the
// stream last reported (see `current`). A tab whose baseline failed is therefore degraded - still current within one
// fallback interval - and its baseline is retried instead of waiting for the stream's next rotation.
//
// Every failure mode is *degradation*, never "empty": a 404 (a relay that predates the route), a 429 (capacity), a 503 (an
// unreachable pod), a gateway challenge (the sign-in latch handles it) and a transport failure all land in `degraded`,
// whose only job is to read what the tab shows on a bounded cadence. Reconnect is backoff with jitter, one attempt at a
// time, and it stops for good once the session is known to be over.
//
// The wire's vocabulary is generic; this module's is not. A frame's revision map names its own topics, so a process that
// owns a projection family this build has never heard of can carry its revision beside the ones the workspace renders -
// **additive extensibility**, without a second wire version, a negotiation or a header. The browser owns its local consumers:
// `EVENT_TOPICS` is the whole set it renders, an unknown topic is validated and then ignored, and every known revision in the
// same frame is compared, owed and read exactly as before. A frame that names *only* unknown topics is still a valid frame
// whose topic list this build filters to `topics: []` - "something else moved, not you" - and it is neither a loss (the vector
// is diffed, so a known revision the sender did not flag is still caught) nor a degradation (nothing about the stream is
// unknown). A frame carrying only the four known names is the same shape and parses identically, which is why there is no
// second path through this reader.

export const WORKSPACE_EVENTS_PATH = "/api/workspace/events";

export type EventTopic = "tasks" | "inbox" | "questions" | "notes";
// This build's whole vocabulary: what the workspace renders, and therefore the only names this reader keeps. A frame may
// carry more (see the module comment); nothing here learns a topic from the wire.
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

/**
 * The wire's name for one topic: a lower-case ASCII slug of at most 24 characters, starting with a letter. It is a bounded
 * shape rather than a list of names, because a vocabulary a reader cannot bound is not a vocabulary: a name is a property
 * key and (for a future consumer) could become a route segment or a DOM id, so nothing outside this shape crosses the stream.
 */
export const EVENT_TOPIC_NAME = /^[a-z][a-z0-9-]{0,23}$/;

/**
 * The most topics one frame may carry. Four are this build's; the rest is room for a projection family added later without
 * a new wire version. A frame over the bound is not speaking this contract.
 */
export const MAX_EVENT_TOPICS = 16;

// Names that pass the shape above and are still not usable as coordinates: `constructor` and `prototype` reach an object's
// prototype chain instead of defining a key, and a name that did could make one frame's vector inherit another's numbers.
// (`__proto__` is already excluded by the shape, and every camelCase member of `Object.prototype` is excluded by its case;
// both are spelled out here so the rule does not silently depend on either fact.)
const UNSAFE_EVENT_TOPICS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

const isEventTopicName = (value: unknown): value is string =>
  typeof value === "string" && EVENT_TOPIC_NAME.test(value) && !UNSAFE_EVENT_TOPICS.has(value);

// The client's own bound: a frame is small, so a peer that sends a huge one is not speaking this contract and is dropped
// rather than accumulated. (The relay enforces the same 2 KiB on its own side; this is the reader's.)
export const MAX_EVENT_BYTES = 2048;

/**
 * The revision vector this build renders, from a frame's revision map. Every name is a coordinate of that map, known or
 * unknown, so every value is checked - a malformed number under a name this build does not render still makes the frame one
 * it cannot reason about - and only the names in `EVENT_TOPICS` survive into the vector. A known topic the map omits is zero
 * rather than absent: a reader compares numbers and never has to tell "no change" from "no such topic".
 */
function revisions(raw: Record<string, unknown>): EventRevisions | undefined {
  const vector = {} as EventRevisions;
  for (const topic of EVENT_TOPICS) vector[topic] = 0;
  for (const [name, value] of Object.entries(raw)) {
    if (!isRevision(value)) return undefined;
    if ((EVENT_TOPICS as readonly string[]).includes(name)) vector[name as EventTopic] = value;
  }
  return vector;
}

/** A frame's revision map: its names validated and bounded, its numbers read. `undefined` is a map this build does not speak. */
function revisionMap(value: unknown): { raw: Record<string, unknown>; vector: EventRevisions } | undefined {
  if (!isObject(value)) return undefined;
  const names = Object.keys(value);
  if (names.length > MAX_EVENT_TOPICS || !names.every(isEventTopicName)) return undefined;
  const vector = revisions(value);
  return vector === undefined ? undefined : { raw: value, vector };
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
  const map = revisionMap(value.revisions);
  if (!map) return undefined;
  if (value.type === "ready") {
    if (typeof value.epoch !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(value.epoch)) return undefined;
    return { type: "ready", epoch: value.epoch, revisions: map.vector };
  }
  if (value.type !== "dirty" || !Array.isArray(value.topics) || value.topics.length === 0) return undefined;
  const listed: unknown[] = value.topics;
  if (listed.length > MAX_EVENT_TOPICS) return undefined;
  const named = new Set<string>();
  for (const name of listed) {
    if (!isEventTopicName(name)) return undefined;
    // A dirty frame names topics the vector it carries knows: a name with no revision in the same frame has nothing to be
    // compared against, so it is malformed rather than empty - and a frame that names one topic twice is not a topic list.
    if (!Object.prototype.hasOwnProperty.call(map.raw, name) || named.has(name)) return undefined;
    named.add(name);
  }
  // Only the names this build renders survive. A topic with no consumer here is a change this build cannot act on: it is
  // dropped at the reader, so the coordinator never compares, owes or reads a name it cannot render. A frame whose every name
  // is unknown to this build is still a valid frame with `topics: []`, and the vector it carries is compared like any other -
  // what moved is the difference, so a known revision the sender did not flag is still delivered.
  return { type: "dirty", topics: EVENT_TOPICS.filter(topic => named.has(topic)), revisions: map.vector };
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

// The batch window. The design allows at most one authoritative batch per ~500 ms plus one trailing batch; the coordinator
// implements exactly that one number, and `docs/workspace-events.md` records the measured commit-to-render latency it
// leaves against the 1 s p95 target.
export const DIRTY_WINDOW_MS = 500;

// A batch whose read did not land is owed. It is re-dispatched on a bounded ladder - one read of the same topics, never a
// replay of the mutation - and it backs off to the degraded panel's own Inbox cadence, so a route that keeps failing costs
// no more than the fallback this tab would be on without a stream. Nothing here retries a POST: what is owed is a GET.
export const OWED_RETRY_MS = 1_000;
export const OWED_RETRY_MAX_MS = 10_000;

export type BaselineReason = "ready" | "reset" | "reconnect" | "foreground" | "online" | "degraded";

// Two watchdogs make "live" a claim this tab checked rather than one it was handed.
//
// The relay writes `ready` as soon as its worker's own ready arrives (bounded at 1.5 s). A handshake that has not arrived in
// this long is a proxy sitting on the response, not a slow worker: the attempt is ended and the tab degrades to its fallback
// instead of showing a live stream that has not said one word.
export const HANDSHAKE_TIMEOUT_MS = 8_000;
// A live stream delivers something at least every heartbeat (10 s by default) and a rotation ends it long before this. Silence
// for this long is a connection nobody is writing to - a buffering proxy, a half-open socket, a worker that stopped - so the
// attempt is ended and the fallback takes over. Forty seconds is four heartbeats, and still inside a 55 s rotation.
export const STREAM_IDLE_TIMEOUT_MS = 40_000;

export type FreshnessOptions = {
  // Opens one stream and resolves when it ends. A rejection is a failure; a resolution is a stream that closed (a rotation,
  // a drain, a proxy that ended it). Injected so a test drives both without a browser.
  connect: (signal: AbortSignal, onFrame: (frame: EventFrame | undefined) => void) => Promise<void>;
  // The authoritative reads this coordinator asks for. It never performs them itself, so a panel's own ordering guard
  // still decides which answer wins. It may answer whether the reads it dispatched were **applied**: `false` (or a
  // rejection) means this tab does not hold that state, so the next handshake reads again rather than trusting the dispatch.
  onBaseline: (reason: BaselineReason) => void | boolean | Promise<void | boolean>;
  // The reads one batch names. It answers the same question `onBaseline` does - did the read *land* - and an answer of
  // `false` is what makes the batch owed: a read that was dispatched is not a read the tab holds.
  onDirty: (topics: readonly EventTopic[]) => void | boolean | Promise<void | boolean>;
  // `plannedClose` distinguishes a rotation - the server asking to be re-authenticated - from a stream that failed. The
  // shell re-arms a read on a failure and does not on a planned close, which is what makes an unchanged rotation free.
  onStateChange?: (state: FreshnessState, detail: { plannedClose: boolean }) => void;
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
  // How long the tab waits before re-dispatching a batch whose read did not land, and the ceiling it backs off to.
  owedRetryMs?: number;
  owedRetryMaxMs?: number;
  // How long the tab waits for a handshake, and how long it tolerates silence from a stream it is holding open.
  handshakeTimeoutMs?: number;
  idleTimeoutMs?: number;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
};

const noopWatch = () => () => {};
const ZERO_VECTOR: EventRevisions = { tasks: 0, inbox: 0, questions: 0, notes: 0 };

export function createWorkspaceFreshness({
  connect, onBaseline, onDirty, onStateChange, isVisible = () => true,
  watchVisibility = noopWatch, watchOnline = noopWatch, expired = () => false, random = Math.random,
  timers = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>) },
  owedRetryMs = OWED_RETRY_MS, owedRetryMaxMs = OWED_RETRY_MAX_MS,
  // A batch at most every half second, with one trailing batch: a burst of commits is one read, and the read still lands
  // inside the one-second target after the two hops before this one. This is the design's own number ("at most one batch
  // per ~500 ms plus a trailing batch"); see `docs/workspace-events.md` for the measured latency it leaves.
  dirtyWindowMs = DIRTY_WINDOW_MS, initialBackoffMs = 1_000, maxBackoffMs = 60_000,
  handshakeTimeoutMs = HANDSHAKE_TIMEOUT_MS, idleTimeoutMs = STREAM_IDLE_TIMEOUT_MS,
}: FreshnessOptions) {
  let state: FreshnessState = "idle";
  let controller: AbortController | undefined;
  let reconnect: unknown;
  let dirtyTimer: unknown;
  let attempt = 0;
  let started = false;
  let stopped = false;
  const pending = new Set<EventTopic>();
  // Topics whose read was dispatched and did not land, each carrying the revision it was dispatched against. They are
  // re-dispatched on a bounded ladder: a batch the tab never applied is a tab showing a list, a card or a count the stream
  // already told it had moved, and the cursor has moved past that change, so nothing else would ever ask again. The number
  // is what makes the debt precise rather than a flag: an applied read at vector V settles every entry up to V and leaves a
  // newer one alone, so a read that lands late can never swallow a change that arrived after it was dispatched.
  const owed = new Map<EventTopic, number>();
  let owedTimer: unknown;
  let owedRound = 0;
  // A handshake whose own baseline read did not land. It is the same debt as an owed batch, but the read that settles it is
  // the catch-up read, so it is retried as one.
  let baselineOwed = false;
  const stateListeners = new Set<(state: FreshnessState) => void>();
  let unsubscribers: Array<() => void> = [];
  // The revision vector, and the epoch it belongs to, that the data this tab has asked for corresponds to. It is what lets
  // a rotation cost one read instead of three: the handshake that follows a rotation reports the same vector, so the tab
  // already has that state and re-reading it would be a read nobody asked for. The vector is durable and the epoch changes
  // when the process that minted it restarts, so "same epoch, same vector" means "nothing committed since that read".
  //
  // The epoch the relay reports covers **both** generations a frame is minted from: the worker's feed (which owns the Task,
  // Inbox and question revisions) and the relay's own note feed (which owns `notes`). A relay that restarts with the same
  // worker, or a second relay replica with its own note table, therefore reports a different epoch even when its numbers
  // happen to coincide - which is the only thing that keeps "same vector" from being a claim about two different stores.
  let cursor: EventRevisions | undefined;
  let cursorEpoch: string | undefined;
  // What this tab has actually applied, per topic, in the epoch it applied it in. It is **monotone**: a later read can only
  // raise a topic's covered revision, and a read that belongs to another epoch records nothing at all. That is what stops
  // a slow baseline from erasing the coverage a newer batch earned, and what stops an older success from erasing newer debt.
  let covered: EventRevisions | undefined;
  let coveredEpoch: string | undefined;
  // Whether the attempt that is open right now has produced its handshake. `live` is never published on the strength of a
  // `ready` alone (see the top of this file).
  let readySeen = false;
  // Whether the cursor is still usable. A reset that is not a planned close (a restart, an overflow, a slow reader, a frame
  // this build does not speak) discards it, so the next handshake reads rather than compares - and the read reports the reset
  // as its reason.
  let discarded = false;
  let pendingReason: BaselineReason = "ready";

  function discardCursor() {
    discarded = true;
    pendingReason = "reset";
    cursor = undefined;
    cursorEpoch = undefined;
  }

  function cursorOf(): EventRevisions | undefined {
    return cursor === undefined ? undefined : { ...cursor };
  }

  // One applied read, recorded against the epoch it was dispatched in. A read from an epoch this tab has left covers
  // nothing: the numbers are not comparable, so it may not raise (or lower) anything in the current generation.
  function recordCovered(epoch: string | undefined, vector: EventRevisions, topics: readonly EventTopic[]) {
    if (epoch === undefined || epoch !== cursorEpoch) return;
    if (covered === undefined || coveredEpoch !== epoch) {
      covered = { ...ZERO_VECTOR };
      coveredEpoch = epoch;
    }
    for (const topic of topics) covered[topic] = Math.max(covered[topic], vector[topic]);
  }

  // Whether what this tab holds **is** what the stream last reported, in the generation it reported it in. This is the whole
  // of `live`: a handshake and a covered vector. A topic the tab has not covered is a topic it is still owed.
  function current(): boolean {
    if (cursor === undefined || covered === undefined || coveredEpoch !== cursorEpoch) return false;
    const held = covered;
    const want = cursor;
    return EVENT_TOPICS.every(topic => held[topic] >= want[topic]);
  }

  function publish(next: FreshnessState, plannedClose = false) {
    if (state === next) return;
    state = next;
    for (const listener of [...stateListeners]) listener(next);
    onStateChange?.(next, { plannedClose });
  }

  // Only a tab that is still on screen, still signed in and still holding a stream may become live. Nothing else has a
  // handshake to be current against, and publishing `live` behind a hidden pane is the one state the shell never wants.
  function maybeLive() {
    if (stopped || state === "live" || !isVisible()) return;
    if (!readySeen || !current()) return;
    baselineOwed = false;
    publish("live");
  }

  function flushDirty() {
    dirtyTimer = undefined;
    if (pending.size === 0) return;
    const topics = EVENT_TOPICS.filter(topic => pending.has(topic));
    pending.clear();
    void deliver(topics);
  }

  function noteDirty(topics: readonly EventTopic[]) {
    for (const topic of topics) pending.add(topic);
    // One batch per window and one trailing batch: a change that arrives while a batch is pending is in the next one.
    if (dirtyTimer === undefined) dirtyTimer = timers.setTimeout(flushDirty, dirtyWindowMs);
  }

  // One batch, and what it cost if it did not land. The readers answer whether their read was applied; a `false` (or a
  // rejection) puts the topics back on the owed list instead of leaving the tab with a cursor it never caught up with.
  async function deliver(topics: readonly EventTopic[]) {
    // The vector the reads are dispatched against. A read that starts now reflects at least this revision of every topic it
    // names, which is what makes "applied" a statement about a vector rather than about a dispatch.
    const epoch = cursorEpoch;
    const at = cursorOf();
    let applied: unknown = true;
    try { applied = await onDirty(topics); } catch { applied = false; }
    if (stopped) return;
    if (applied === false) {
      for (const topic of topics) owed.set(topic, Math.max(owed.get(topic) ?? 0, at?.[topic] ?? 0));
      scheduleOwed();
      return;
    }
    if (at) recordCovered(epoch, at, topics);
    // A batch that landed settles exactly the debt it covers, and an entry a newer commit raised stays owed.
    settleOwed();
    // A batch can be what makes the tab current: a baseline that did not land, and then a commit that did, is a covered tab.
    maybeLive();
  }

  // Everything the applied coverage has caught up with is no longer owed. Coverage is per epoch, so an epoch change settles
  // nothing: the debt belongs to the generation it was incurred in.
  function settleOwed() {
    if (covered !== undefined && coveredEpoch === cursorEpoch) {
      for (const [topic, revision] of [...owed]) if (covered[topic] >= revision) owed.delete(topic);
    }
    if (owed.size === 0) owedRound = 0;
  }

  // Re-dispatch what is owed, once, after a backoff that grows to the fallback's own Inbox cadence. It stops with the tab
  // (hidden, stopped, session over), and an applied baseline is what clears the list - that read covers every topic.
  function scheduleOwed() {
    if (owedTimer !== undefined) return;
    if (stopped || !isVisible() || expired()) return;
    if (owed.size === 0 && !baselineOwed) return;
    const delay = Math.min(owedRetryMaxMs, owedRetryMs * 2 ** Math.min(owedRound, 8));
    owedRound += 1;
    owedTimer = timers.setTimeout(() => {
      owedTimer = undefined;
      if (stopped || !isVisible() || expired()) return;
      // A batch is already coalesced and will read in a moment: the ladder waits for it rather than paying a second read in
      // the same window. It arms itself again for when that batch has answered.
      if (dirtyTimer !== undefined) { owedRound = Math.max(0, owedRound - 1); scheduleOwed(); return; }
      // A topic read that did not land is worked first: it is the newer state, and a baseline dispatched at an older vector
      // would settle less than this does. Once nothing is owed the rung below takes over.
      if (owed.size > 0) {
        void deliver(EVENT_TOPICS.filter(topic => owed.has(topic)));
        return;
      }
      // A baseline that did not land is retried as a baseline. Without this the tab would wait for the stream's rotation -
      // up to a minute of showing state the stream already told it had moved - because nothing else asks for that read.
      if (baselineOwed) {
        if (cursor === undefined || !readySeen) { baselineOwed = false; return; }
        void readBaseline("degraded").then(applied => {
          if (stopped) return;
          if (applied) {
            baselineOwed = false;
            maybeLive();
            return;
          }
          publish("degraded");
          scheduleOwed();
        });
      }
    }, delay);
  }

  function clearOwed() {
    owed.clear();
    baselineOwed = false;
    owedRound = 0;
    timers.clearTimeout(owedTimer);
    owedTimer = undefined;
  }

  function drop() {
    controller?.abort();
    controller = undefined;
  }

  // One catch-up read. The reason travels for a test and for an operator, and the vector it read *against* is the cursor at
  // the moment it was dispatched. Coverage is recorded only when the readers say they applied it: a read that failed (an
  // ended sign-in, a 5xx, an aborted request) leaves this tab without that state, so the next handshake reads again instead
  // of believing a dispatch it never completed.
  async function readBaseline(reason: BaselineReason): Promise<boolean> {
    // The vector this read is dispatched against, and the generation it belongs to. Coverage is recorded against those, not
    // against whatever the cursor says by the time the answer lands: that is the difference between "this tab applied the
    // state it was owed" and "this tab dispatched a read at some point".
    const epoch = cursorEpoch;
    const at = cursorOf();
    let applied: unknown = true;
    try { applied = await onBaseline(reason); } catch { applied = false; }
    if (applied === false) {
      // A failed read earns nothing. It does not *lower* what an earlier read covered either - that state is still on
      // screen, and a rotation over the same vector must still cost nothing - but it settles no debt.
      return false;
    }
    if (at) recordCovered(epoch, at, EVENT_TOPICS);
    // A baseline is the authoritative read of every topic, so it settles every entry up to the vector it covered and leaves
    // anything a later commit raised alone.
    settleOwed();
    return true;
  }

  // A frame reports the whole vector, and a topic it does not name is zero rather than absent - the same rule the wire
  // parser applies. Normalising here means a coordinate this tab compared cannot depend on which parser filled it.
  function vectorOf(revisions: EventRevisions): EventRevisions {
    const vector = { ...ZERO_VECTOR };
    for (const topic of EVENT_TOPICS) if (isRevision(revisions[topic])) vector[topic] = revisions[topic];
    return vector;
  }

  function sameVector(a: EventRevisions | undefined, b: EventRevisions): boolean {
    if (a === undefined) return false;
    const want = vectorOf(b);
    return EVENT_TOPICS.every(topic => a[topic] === want[topic]);
  }

  // One committed change, as the reader sees it: the vector the frame carries and the topics the sender flagged. The
  // vector decides which topics moved, because the flags are a *hint* from the process that coalesced the commit and a
  // missing flag would fold a change into the cursor unread - lost for the life of the page. The union is what is
  // delivered, so a sender that under-names a topic costs one extra read and can never cost a missed change.
  //
  // A vector that is not an extension of the one this tab holds - a number went backwards - is a discontinuity: the
  // difference means nothing, so every topic is read and the cursor is discarded for the handshake that follows.
  function noteCommit(frameRevisions: EventRevisions, flags: readonly EventTopic[]) {
    const frame = vectorOf(frameRevisions);
    const previous = cursor;
    const regressed = previous !== undefined && EVENT_TOPICS.some(topic => frame[topic] < previous[topic]);
    const moved = previous === undefined ? [] : EVENT_TOPICS.filter(topic => frame[topic] !== previous[topic]);
    cursor = { ...frame };
    if (regressed) {
      discardCursor();
      // ...but the frame's vector is still the one to compare against: the next commit is measured from here, and the read
      // this asks for is dispatched now. Nothing else would ask again if the cursor stayed undefined.
      cursor = { ...frame };
      noteDirty(EVENT_TOPICS);
      return;
    }
    const changed = EVENT_TOPICS.filter(topic => moved.includes(topic) || flags.includes(topic));
    if (changed.length > 0) noteDirty(changed);
  }

  function scheduleReconnect(fast: boolean, delayMs?: number) {
    timers.clearTimeout(reconnect);
    reconnect = undefined;
    if (stopped || expired() || !isVisible()) return;
    // A rotation is a planned close: reattach at once, because the server only wants a fresh authentication. A failure
    // waits, backs off and jitters, so a broken route settles at the 60 s cap rather than turning into a storm.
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
    readySeen = false;
    publish("connecting");
    let rotated = false;
    let sawReady = false;
    // The stream was ended by this tab (an unparsable frame), so its own abort is not a disconnect somebody else caused.
    let endedByUs = false;
    // ...and this is the third case: the stream never proved it was alive (no handshake, or it went silent), so this tab
    // ended it and the attempt counts as a failure - it degrades and climbs the ladder, exactly like a refused connection.
    let watchdogFired = false;
    let handshake: unknown;
    let idle: unknown;
    const clearWatchdogs = () => {
      timers.clearTimeout(handshake);
      timers.clearTimeout(idle);
      handshake = undefined;
      idle = undefined;
    };
    // A stream that says nothing is not a stream this tab may rely on. Both watchdogs end the same attempt, which is what
    // stops a buffering proxy or a dead socket from being reported as `live` forever.
    const failAttempt = () => {
      if (own.signal.aborted) return;
      watchdogFired = true;
      own.abort();
    };
    const alive = () => {
      timers.clearTimeout(idle);
      idle = timers.setTimeout(failAttempt, idleTimeoutMs);
    };
    handshake = timers.setTimeout(() => {
      if (!sawReady) failAttempt();
    }, handshakeTimeoutMs);
    const established = () => wasLive || sawReady;
    try {
      await connect(own.signal, frame => {
        if (own.signal.aborted) return;
        // Every frame - the idle heartbeat included - is proof the connection is being written to.
        alive();
        if (frame === undefined) {
          // Not this contract: the cursor cannot be trusted, so it is discarded and the stream ends. The reattach waits on the
          // same ladder every other failure uses - a peer that keeps answering garbage must not become a 20 Hz reconnect loop.
          discardCursor();
          endedByUs = true;
          own.abort();
          return;
        }
        if (frame.type === "ping") return;
        if (frame.type === "reset") {
          // A rotation or a drain is a planned close: the vector is durable and the epoch is unchanged, so the tab keeps the
          // cursor it has and the next handshake decides by comparison whether anything needs reading. Any other reset is a
          // gap - a restart, an overflow, a slow reader - and that cursor is thrown away.
          rotated = frame.reason === "rotate";
          if (!rotated && frame.reason !== "drain") discardCursor();
          return;
        }
        if (frame.type === "ready") {
          if (sawReady) return;
          sawReady = true;
          readySeen = true;
          timers.clearTimeout(handshake);
          handshake = undefined;
          attempt = 0;
          // The one baseline this tab needs is the one that fills it: a handshake that reports the state this tab already
          // *applied* (the same epoch, the same vector) asks for nothing, which is what makes an unchanged rotation free.
          // The comparison is against coverage, never against a dispatch - see `coverage is a read that was applied`.
          const skipped = !discarded && covered !== undefined && coveredEpoch === frame.epoch &&
            sameVector(covered, frame.revisions);
          // A new generation makes the old numbers incomparable: what this tab covered belongs to an epoch it has left.
          if (coveredEpoch !== frame.epoch) { covered = undefined; coveredEpoch = undefined; }
          const reason = pendingReason;
          cursor = vectorOf(frame.revisions);
          cursorEpoch = frame.epoch;
          discarded = false;
          pendingReason = "ready";
          if (skipped) {
            // The handshake reports exactly the state this tab applied, so nothing can still be owed: whatever was waiting
            // on a retry is inside that vector.
            owed.clear();
            baselineOwed = false;
            owedRound = 0;
            maybeLive();
            return;
          }
          // **Not live yet.** The vector is what this tab is *owed*; a dispatch is not an answer. `live` is published when
          // the baseline lands (or when a later batch covers it), so a failed read leaves the tab degraded - current within
          // one fallback interval - rather than live-looking with nothing behind it.
          void readBaseline(reason).then(applied => {
            if (stopped || own.signal.aborted) return;
            if (applied) { maybeLive(); return; }
            // The read did not land. The tab falls back to its bounded cadence and the baseline joins the owed ladder, so
            // the read is retried now rather than at the stream's next rotation. It is one rung, not two: the ladder reads
            // the topics a failed batch owes first and only falls back to a baseline when nothing else is owed, so a commit
            // that arrives in the meantime is what gets read.
            publish("degraded");
            baselineOwed = true;
            scheduleOwed();
          });
          return;
        }
        // A `dirty` frame restates the whole vector. What it *names* is a hint; what moved is the difference, and that is
        // what is delivered (see `noteCommit`).
        noteCommit(frame.revisions, frame.topics);
      });
      // The stream ended by itself (rotation, drain, a proxy that closed it). That is not an outage, but the tab is not live
      // until it reattaches - and it reads once now, because anything that changed while the stream was closing is not
      // going to be announced.
      if (controller === own) { controller = undefined; }
      if (stopped) return;
      // An abort this tab did not ask for is a visibility change, a stop or an `online` recheck: that path already owns what
      // happens next, and re-scheduling here would give a hidden tab a timer.
      if (own.signal.aborted && !endedByUs && !watchdogFired) return;
      publish("degraded", rotated);
      // A **planned close** (a rotation) is not a gap: the vector is durable and the epoch is unchanged, so the handshake
      // that follows decides by comparison whether anything needs reading. Reading here would be the second read of the same
      // rotation, and it is the one the reviewer measured: an unchanged rotation read the counts twice and the selected
      // detail twice for nothing.
      //
      // Anything else is read once: a stream that was live and ended may have missed a commit while it was closing. An
      // attempt that never reached `live` reads nothing - the fallback's own cadence keeps that tab current, and re-reading on
      // every failed attempt would be a poll under another name. When the cursor was discarded the read belongs to the next
      // handshake (which knows the new epoch and vector), so it is not taken twice.
      if (!rotated && established() && !discarded) void readBaseline("reconnect");
      const delay = jitter(attempt);
      // Only a planned close reattaches at once. Everything else - a drain, a 200 that only carried a reset, a watchdog that
      // ended a silent stream, a peer that is not speaking this contract - climbs the ladder: with a stopped worker that is
      // five attempts in the first twenty seconds (t = 0, 1, 3, 7, 15 s), doubling to the 60 s cap, and not one read on any
      // of them.
      if (!rotated) attempt += 1;
      scheduleReconnect(rotated, rotated ? undefined : delay);
    } catch {
      if (controller === own) controller = undefined;
      if (stopped) return;
      if (own.signal.aborted && !endedByUs && !watchdogFired) return;
      publish("degraded");
      // Only a tab that was live has something to catch up on (see above).
      if (established() && !discarded) void readBaseline("degraded");
      // The first retry waits the initial interval, then it doubles: the attempt counter is the number of failures already
      // behind this one.
      const delay = jitter(attempt);
      attempt += 1;
      scheduleReconnect(false, delay);
    } finally {
      clearWatchdogs();
      // An attempt that is over is not an attempt this tab can be live on. The next one proves itself again.
      if (controller === undefined || controller === own) readySeen = false;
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
      // A batch that was already coalesced is dropped, not delivered to a tab nobody is looking at: hiding is not a moment to
      // read, and the foreground catch-up re-reads whatever mattered. Nothing is left armed behind a hidden tab.
      timers.clearTimeout(dirtyTimer);
      dirtyTimer = undefined;
      pending.clear();
      // A hidden tab owes nothing: the foreground catch-up is the read that takes whatever it missed.
      clearOwed();
      publish("idle");
      return;
    }
    if (expired()) return;
    // Becoming visible is a recheck, not a resume: one baseline read, then attach (and the handshake reads nothing more when
    // it reports the vector that read already covered).
    void readBaseline("foreground");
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
    clearOwed();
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
        void readBaseline("online");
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
// opens a stream of its own (one per visible tab), and it never polls while `healthy` is true. A listener answers whether the
// reads it dispatched were applied (`false` when they were not), which is how the coordinator knows a vector is really covered
// and a handshake may skip it - or may not.
//
// `ended` is the third fact: this tab may no longer read at all (the sign-in is over, or the relay refused the stream). A
// panel that sees it clears what it shows and stops its loops, because the scoped data belongs to a session that is gone
// and no retry brings it back.
export type WorkspaceEventFeed = {
  healthy: boolean;
  ended: boolean;
  subscribe: (listener: (topics: readonly EventTopic[]) => void | boolean | Promise<void | boolean>) => () => void;
};
