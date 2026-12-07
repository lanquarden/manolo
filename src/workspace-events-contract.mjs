/**
 * The workspace freshness feed's contract: the scoped revision topics, the wire path of the one stream, the frame schema
 * and the caps around it. It is deliberately a *contract* module - no state, no database, no HTTP - because three
 * processes have to agree on it:
 *
 *  - the worker, which owns the Task ledger, the Task Inbox and the Chat question store, and commits a topic revision in
 *    the same transaction as every visible change;
 *  - the relay, which owns its own Inbox notes, carries the browser-facing endpoint and must validate every frame it
 *    re-emits without knowing what a Task or a note is;
 *  - the browser, which reads the frames and then re-reads the authoritative JSON reads it already has.
 *
 * Vocabulary, kept away from `src/task-wait.mjs`'s `pendingEvent`: that name is the ledger's *parent Task event FIFO* -
 * the `task_events` rows that wake an Orchestrator - and it has nothing to do with this feed. Here a change is a
 * **revision** of a **topic** in an owner's **scope**, and what travels is an **invalidation**: a small frame saying
 * "re-read this topic", never a payload, never an ID.
 *
 * Rules for this file:
 *
 *  - a topic is coarse and is checked by **shape, not by a list of names**. It names a projection family, never a row:
 *    `tasks` (list, history, counts, detail), `inbox` (the Task Inbox item list), `questions` (Chat questions) and `notes`
 *    (the relay's own note log) are the ones this deployment ships, and a process that owns a projection may add its own
 *    name (`builds`, `work-sessions`) because the topic belongs to whoever commits the revision. Use a short lower-case
 *    label from the owning process's registry, never a row identifier or a value from the request.
 *  - there is **one envelope on the wire**. The ready vector declares the worker's supported topics (zero if unseen for
 *    this owner). A dirty frame names only topics its vector carries. No narrower vocabulary is negotiated, so a worker
 *    can add a topic without changing the relay.
 *  - a frame carries revisions and flags only. No Task title, note body, prompt, transcript, tool output, owner, agent or
 *    credential is in it, and the relay refuses anything outside this schema rather than forwarding it.
 *  - the feed is not an audit log. The revision of a topic is a counter an owner's browser compares; nothing replays an
 *    intermediate change, and a gap is always answered by "read a fresh baseline".
 */

import { createHash } from 'node:crypto';

export const WORKSPACE_EVENTS_VERSION = 1;
// The browser-facing stream. It is deliberately *outside* `/api/agent-workspace/v2`: that prefix forwards bounded JSON
// GETs (1 MiB, 8 s) and cannot stream. This is the same-origin, owner-authenticated route the relay answers itself.
export const WORKSPACE_EVENTS_PATH = '/api/workspace/events';
// The worker's own endpoint. It is not browser-facing: the relay is the only caller, with its own agent credential and the
// owner it asserted. A browser cannot name a scope or a worker URL on either hop.
export const WORKER_EVENTS_PATH = '/v1/workspace/events';

// The topic names this deployment's stores already write. They are *constants*, not a vocabulary: a process may configure
// any set of valid topics (`src/workspace-revisions.mjs`), and a name this build has never heard of travels as well as
// these do. `notes` is the relay's - its note log commits in the relay's own SQLite, on its own connection, and the relay
// merges that revision into the `ready`/`dirty` frames it re-emits - so it is not in a worker's set.
export const TASKS_TOPIC = 'tasks';
export const INBOX_TOPIC = 'inbox';
export const QUESTIONS_TOPIC = 'questions';
export const NOTES_TOPIC = 'notes';
// The default topic set of a store or feed that was not configured with one. It is exactly what this deployment ships, in
// the order those projections have always been listed; a caller with its own set passes it instead.
export const ALL_TOPICS = Object.freeze([TASKS_TOPIC, INBOX_TOPIC, QUESTIONS_TOPIC, NOTES_TOPIC]);

// A topic is coarse and **shape-checked, not name-checked**: it names a projection family (`tasks`, `builds`,
// `work-sessions`), never a row, and it is a short lowercase slug so that nothing a frame carries can be content.
// `MAX_EVENT_TOPICS` is the most topics one frame may carry and `MAX_WORKER_EVENT_TOPICS` is the most a worker may own,
// which leaves exactly one slot for the relay's own `notes` - so a merged relay vector is always inside the frame bound.
export const MAX_EVENT_TOPICS = 16;
export const MAX_WORKER_EVENT_TOPICS = MAX_EVENT_TOPICS - 1;
const TOPIC_NAME = /^[a-z][a-z0-9-]{0,23}$/;
// A name is a property key on a vector, and a vector is merged into one object per frame. These pass the shape and would
// still reach an object's prototype chain instead of defining a key, so they are not topics: one frame's numbers must never
// be reachable through another frame's vector.
const RESERVED_TOPIC_NAMES = new Set(['__proto__', 'constructor', 'prototype']);

// The frame types. `ready` is the one frame that carries a cursor; `dirty` says which topics moved; `reset` means the
// cursor is not usable (restart, rotation, overflow, scope change) and the reader must take a fresh baseline; `ping` is
// the idle heartbeat, which carries nothing.
export const FRAME_TYPES = Object.freeze(['ready', 'dirty', 'reset', 'ping']);
const FRAME_SET = new Set(FRAME_TYPES);
export const RESET_REASONS = Object.freeze(['rotate', 'restart', 'epoch', 'overflow', 'upstream', 'revoked', 'drain', 'slow', 'invalid']);
const REASON_SET = new Set(RESET_REASONS);

// An epoch is opaque and short: it changes when the process that minted it starts again, which is what makes an old
// cursor a `reset` rather than a silent gap. It is never a clock and never compared across processes.
const EPOCH = /^[A-Za-z0-9_-]{8,64}$/;
const MAX_REVISION = Number.MAX_SAFE_INTEGER;

// The wire bound of one frame. Every frame this build writes is far below it (four topics, five numbers, one reason); the
// bound is what lets the relay refuse a body instead of forwarding a worker's mistake.
export const MAX_FRAME_BYTES = 2048;

// A hard bound on how long one browser stream lives. It is shorter than any gateway idle window this deployment assumes
// and it is what makes a revoked cookie observable: the tab re-authenticates by reconnecting.
export const STREAM_ROTATE_MS = 55_000;
// The idle heartbeat: about six a minute, so an intermediary sees traffic well inside its own idle deadline and a dead
// connection is noticed in seconds rather than at the next rotation.
export const STREAM_HEARTBEAT_MS = 10_000;
// One pending coalesced vector per subscriber, emitted at most this often **per subscriber**. This is the design's **four
// dirty frames a second per scope**, enforced by the window itself rather than hoped for, and the enforcement is a *wire*
// budget: the stream hub multiplies this window by the number of subscribers of the scope, because a flush writes one frame
// to every one of them. One tab therefore sees four dirty frames a second, two tabs two each, four tabs one each - four
// frames a second between them, never four each. See `createStreamHub` in `workspace-events-stream.mjs` for why.
//
// It is the **browser-facing** emitter's window (the relay's), because that is where the rate the design bounds is actually
// emitted. The worker's internal hop is deliberately *not* a second window of the same size: two 250 ms coalescers plus the
// browser's own 500 ms batch is a whole second of budget before a single byte of the read leaves, which is exactly how a
// 250 + 250 + 500 chain misses the design's one-second target. The worker coalesces per tick and the relay is the one that
// turns a burst into at most four frames a second.
export const STREAM_DIRTY_WINDOW_MS = 250;
// The most dirty frames one **scope** may write to the wire in a second, however many streams it is writing them to.
// Asserted against the window above in the stream test at one, two and four tabs, so the two numbers cannot drift apart.
export const STREAM_DIRTY_FRAMES_PER_SECOND = 1000 / STREAM_DIRTY_WINDOW_MS;
// The worker's own coalescing, on the hop from the store to the relay. A commit already publishes once per transaction, so
// this only folds the publishes of one tick into one frame; the relay's window above is the rate limit that reaches a tab.
export const WORKER_DIRTY_WINDOW_MS = 0;
// A reader that has not drained this much is not keeping up with an invalidation feed, and is retired rather than
// buffered: the migration path is a fresh baseline, which is exactly what a reconnect does.
export const STREAM_MAX_PENDING_BYTES = 64 * 1024;
// Bounded fan-out, as the design proposes. Four visible tabs per owner+agent, thirty-two per relay.
export const MAX_STREAMS_PER_SCOPE = 4;
export const MAX_STREAMS_PER_RELAY = 32;
// The worker's own cap is defence in depth: the relay opens one shared upstream per owner+agent, so the worker should see
// one subscription per active scope and never one per tab.
export const MAX_WORKER_STREAMS = 32;
export const MAX_WORKER_STREAMS_PER_SCOPE = 4;
// How many topics one `dirty` frame may name. Bounded by the map it carries, which is bounded by the vocabulary.
export const MAX_PENDING_TOPICS = MAX_EVENT_TOPICS;

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isRevision = value => Number.isSafeInteger(value) && value >= 0 && value <= MAX_REVISION;

/** A topic name is a short lowercase slug, checked by **shape and never by a list of names**. */
export function isEventTopic(value) {
  return typeof value === 'string' && TOPIC_NAME.test(value) && !RESERVED_TOPIC_NAMES.has(value);
}

/**
 * A revision map as a frame carries it: valid topic names only, non-negative safe counters only, at most
 * `MAX_EVENT_TOPICS` of them, in one canonical order.
 *
 * Strict, because this is the writer's side: an invalid name (an ID, a capital, a prototype slot, a length past the bound)
 * or a counter that is not a revision is a caller's bug, and throwing here is what stops it before it reaches a frame. The
 * order is the sorted one, so the same vector is the same bytes whichever hop built it and a test can compare frames.
 * Nothing is filled in: a topic the caller's cursor does not carry is absent, and a reader treats a missing topic as zero.
 */
export function eventRevisions(values) {
  if (!isObject(values)) throw new TypeError('A revision map is required');
  const names = Object.keys(values);
  if (names.length > MAX_EVENT_TOPICS) throw new TypeError(`A revision map carries at most ${MAX_EVENT_TOPICS} topics`);
  for (const name of names) {
    if (!isEventTopic(name)) throw new TypeError(`Not a revision topic: ${JSON.stringify(name)}`);
    if (!isRevision(values[name])) throw new TypeError(`Not a revision counter for ${JSON.stringify(name)}`);
  }
  const vector = {};
  // `names` is validated against the topic grammar and the reserved-name list above, so every entry is a plain own
  // property and none of them can reach a prototype slot.
  for (const name of names.sort()) vector[name] = values[name];
  return vector;
}

// The canonical order of a topic list: lexicographic, so no vocabulary is privileged and the same set of names always
// serialises the same way. It is one function because a frame's `topics` and its `revisions` keys must agree.
function orderedTopics(names) {
  return [...new Set(names)].filter(isEventTopic).sort();
}

/**
 * One frame. `ready` and `dirty` carry the current vector as a whole (a reader that missed a dirty frame still converges
 * on the numbers), and every other frame is a two-field object. The order of the keys is fixed here so a test can compare
 * the exact bytes.
 *
 * The vector is written **as the caller's cursor gave it**: the hub adds and projects nothing, because what a scope carries
 * is the store's decision and not the stream's.
 */
export function readyFrame({ epoch, revisions }) {
  if (typeof epoch !== 'string' || !EPOCH.test(epoch)) throw new TypeError('An epoch is required for a ready frame');
  return { v: WORKSPACE_EVENTS_VERSION, type: 'ready', epoch, revisions: eventRevisions(revisions) };
}

export function dirtyFrame({ topics, revisions }) {
  const vector = eventRevisions(revisions);
  if (!Array.isArray(topics) || topics.length === 0) throw new TypeError('A dirty frame names at least one topic');
  if (topics.length > MAX_PENDING_TOPICS) throw new TypeError(`A dirty frame names at most ${MAX_PENDING_TOPICS} topics`);
  const listed = orderedTopics(topics);
  // A name that is not a topic, or the same topic twice, is not a topic list.
  if (listed.length !== topics.length) throw new TypeError('A dirty frame names each of its topics once');
  // And a topic it names must be in the vector it carries, or the frame asks a reader to compare against nothing.
  for (const topic of listed) if (!Object.hasOwn(vector, topic)) throw new TypeError(`A dirty frame names a topic it does not carry: ${topic}`);
  return { v: WORKSPACE_EVENTS_VERSION, type: 'dirty', topics: listed, revisions: vector };
}

export function resetFrame(reason) {
  return { v: WORKSPACE_EVENTS_VERSION, type: 'reset', reason: REASON_SET.has(reason) ? reason : 'invalid' };
}

export function pingFrame() {
  return { v: WORKSPACE_EVENTS_VERSION, type: 'ping' };
}

/**
 * The bytes of one Server-Sent Event. This is the only place a frame becomes text, so the relay's own emission and the
 * worker's are the same wire.
 */
export function frameText(frame) {
  return `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`;
}

/**
 * A frame read back from the wire, or `undefined`. Strict on purpose: this is what the relay applies to everything the
 * worker sends, so an unknown version, an unknown type, a malformed topic, a duplicate topic, a fractional revision or an
 * oversized body is refused here and becomes a `reset` at the far end - never a forwarded payload.
 *
 * "Malformed topic" means a name that is not a short lowercase slug, or a frame that carries more of them than
 * `MAX_EVENT_TOPICS` - never a name this build does not happen to know, because carrying a topic the far end owns is the
 * whole point. Fields this schema does not define are dropped by re-encoding, so nothing travels through this function that
 * the frame below does not name.
 */
export function parseEventFrame(value) {
  let frame;
  if (typeof value === 'string') {
    if (value.length > MAX_FRAME_BYTES) return undefined;
    try { frame = JSON.parse(value); } catch { return undefined; }
  } else {
    frame = value;
  }
  if (!isObject(frame) || frame.v !== WORKSPACE_EVENTS_VERSION || !FRAME_SET.has(frame.type)) return undefined;
  if (frame.type === 'ping') return { v: WORKSPACE_EVENTS_VERSION, type: 'ping' };
  if (frame.type === 'reset') {
    return { v: WORKSPACE_EVENTS_VERSION, type: 'reset', reason: REASON_SET.has(frame.reason) ? frame.reason : 'invalid' };
  }
  if (!isObject(frame.revisions)) return undefined;
  const entries = Object.entries(frame.revisions);
  if (entries.length > MAX_EVENT_TOPICS) return undefined;
  const revisions = {};
  for (const [topic, value] of entries) {
    // A key that is not a topic, or a value that is not a revision, is not a frame this contract can act on. A missing
    // topic stays missing (the writer said what it knows) and an extra one is refused, never dropped silently.
    if (!isEventTopic(topic) || !isRevision(value)) return undefined;
    revisions[topic] = value;
  }
  if (frame.type === 'ready') {
    if (typeof frame.epoch !== 'string' || !EPOCH.test(frame.epoch)) return undefined;
    return { v: WORKSPACE_EVENTS_VERSION, type: 'ready', epoch: frame.epoch, revisions };
  }
  if (!Array.isArray(frame.topics) || frame.topics.length === 0 || frame.topics.length > MAX_PENDING_TOPICS) return undefined;
  const topics = orderedTopics(frame.topics);
  // A topic named twice is not a topic list, and a topic named with no revision in the same frame has nothing to be compared
  // against: both are malformed frames rather than two changes or an empty one.
  if (topics.length !== frame.topics.length) return undefined;
  if (!topics.every(topic => Object.hasOwn(revisions, topic))) return undefined;
  return { v: WORKSPACE_EVENTS_VERSION, type: 'dirty', topics, revisions };
}

/**
 * Whether a response's `content-type` is this stream, checked by **media type and not by substring**.
 *
 * A worker that answers `200` with a JSON body has not opened a stream, and a reader that forwards it as one is holding a
 * browser stream open behind nothing. `text/event-streaming` is not `text/event-stream`, and a body where the type appears
 * in a parameter is not a stream either, so the base type is compared exactly (case-insensitively, as media types are) and
 * any parameters are ignored.
 */
export function isEventStreamContentType(value) {
  if (typeof value !== 'string') return false;
  const base = value.split(';')[0].trim().toLowerCase();
  return base === 'text/event-stream';
}

/** The status a refused subscription answers. A cap is *capacity*, not an outage and not a sign-in problem: the browser
 * must degrade to bounded polling without latching anything, so it is a `429` with a `retry-after`, and never a 5xx that
 * reads as "Manolo is down" or a 401 that reads as "signed out".
 */
export const STREAM_REFUSED_STATUS = 429;
export const STREAM_REFUSED_RETRY_AFTER = 5;

/** A bounded, opaque epoch for one process's feed. Two starts never mint the same one, and a test can pass its own. */
export function mintEpoch(random) {
  const bytes = random ?? (() => {
    // `crypto.randomUUID()` is available everywhere this runs, and its dashes are inside the epoch's own alphabet.
    return globalThis.crypto.randomUUID();
  });
  return bytes().replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64).padEnd(8, '0');
}

/**
 * The epoch a **relay** reports, which is a digest over both generations one of its frames is minted from.
 *
 * A relay frame carries the worker's revisions (Task ledger, Task Inbox, Chat questions) merged with this process's own note
 * revision (`relay_inbox` commits in the relay's SQLite, on its own connection). The two are different databases with
 * different lifetimes, so one opaque string has to answer for both: it changes when the worker's feed restarts **and** when
 * the relay's note feed does. Without the second half, a relay that restarted onto the same worker - or a second relay
 * replica, which has its own note table and its own feed - could report the epoch and the numbers a tab already covered while
 * the notes behind them are different notes, and the tab would skip the read that would have shown them.
 *
 * The result is 64 hex characters, inside the epoch's own bound, and it is opaque to the reader: a browser compares it, it
 * never parses it. (Two different processes minting the same digest is a sha256 collision, which is not a case any
 * comparison here has to survive.)
 */
export function relayEpoch(workerEpoch, noteEpoch) {
  return createHash('sha256').update(`${workerEpoch ?? ''}\u0000${noteEpoch ?? ''}`).digest('hex');
}
