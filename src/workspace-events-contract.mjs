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
 *  - a topic is coarse and fixed. It names a projection family, never a row: `tasks` (list, history, counts, detail),
 *    `inbox` (the Task Inbox item list), `questions` (Chat questions) and `notes` (the relay's own note log). Because no
 *    ID crosses the wire, a frame cannot leak one and the browser cannot name a row.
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

// The topic vocabulary, in the order a dirty frame lists it. `notes` is the relay's: its note log commits in the relay's
// own SQLite, on its own connection, and the relay merges that revision into the `ready`/`dirty` frames it re-emits.
export const TASKS_TOPIC = 'tasks';
export const INBOX_TOPIC = 'inbox';
export const QUESTIONS_TOPIC = 'questions';
export const NOTES_TOPIC = 'notes';
export const WORKER_TOPICS = Object.freeze([TASKS_TOPIC, INBOX_TOPIC, QUESTIONS_TOPIC]);
export const ALL_TOPICS = Object.freeze([TASKS_TOPIC, INBOX_TOPIC, QUESTIONS_TOPIC, NOTES_TOPIC]);
const TOPIC_SET = new Set(ALL_TOPICS);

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
// How many events a subscriber may be behind before its next frame is a `reset`. It never grows past the topic count.
export const MAX_PENDING_TOPICS = ALL_TOPICS.length;

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isRevision = value => Number.isSafeInteger(value) && value >= 0 && value <= MAX_REVISION;

/**
 * A revision vector for one scope: every topic the feed knows, defaulted to zero, in the vocabulary's order. A missing
 * topic is zero rather than absent, so a reader compares numbers and never has to tell "no change yet" from "no such
 * topic".
 */
export function revisionVector(values = {}) {
  const vector = {};
  for (const topic of ALL_TOPICS) {
    const value = values[topic];
    vector[topic] = isRevision(value) ? value : 0;
  }
  return vector;
}

/** The topics of `vector` that differ from `previous`; a reader only needs to re-read these. */
export function changedTopics(vector, previous) {
  return ALL_TOPICS.filter(topic => revisionVector(vector)[topic] !== revisionVector(previous)[topic]);
}

export function isEventTopic(value) {
  return typeof value === 'string' && TOPIC_SET.has(value);
}

/**
 * One frame. `ready` and `dirty` carry the current vector as a whole (a reader that missed a dirty frame still converges
 * on the numbers), and every other frame is a two-field object. The order of the keys is fixed here so a test can compare
 * the exact bytes.
 */
export function readyFrame({ epoch, revisions }) {
  if (typeof epoch !== 'string' || !EPOCH.test(epoch)) throw new TypeError('An epoch is required for a ready frame');
  return { v: WORKSPACE_EVENTS_VERSION, type: 'ready', epoch, revisions: revisionVector(revisions) };
}

export function dirtyFrame({ topics, revisions }) {
  const listed = ALL_TOPICS.filter(topic => Array.isArray(topics) && topics.includes(topic));
  if (listed.length === 0) throw new TypeError('A dirty frame names at least one topic');
  return { v: WORKSPACE_EVENTS_VERSION, type: 'dirty', topics: listed, revisions: revisionVector(revisions) };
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
 * worker sends, so an unknown version, an unknown type, an unknown topic, a fractional revision or an oversized body is
 * refused here and becomes a `reset` at the far end - never a forwarded payload.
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
  const revisions = {};
  for (const topic of ALL_TOPICS) {
    const value = frame.revisions[topic];
    if (value !== undefined && !isRevision(value)) return undefined;
    revisions[topic] = isRevision(value) ? value : 0;
  }
  if (frame.type === 'ready') {
    if (typeof frame.epoch !== 'string' || !EPOCH.test(frame.epoch)) return undefined;
    return { v: WORKSPACE_EVENTS_VERSION, type: 'ready', epoch: frame.epoch, revisions };
  }
  if (!Array.isArray(frame.topics) || frame.topics.length === 0 || frame.topics.length > MAX_PENDING_TOPICS) return undefined;
  const topics = ALL_TOPICS.filter(topic => frame.topics.includes(topic));
  if (topics.length !== frame.topics.length) return undefined;
  return { v: WORKSPACE_EVENTS_VERSION, type: 'dirty', topics, revisions };
}

/**
 * The status a refused subscription answers. A cap is *capacity*, not an outage and not a sign-in problem: the browser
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
