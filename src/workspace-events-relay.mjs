/**
 * The relay's side of the freshness feed: the browser-facing `GET /api/workspace/events` and the one shared upstream per
 * owner+agent.
 *
 * Three things live here that the worker must not own:
 *
 *  - **the browser's identity.** The owner and the agent come from `ownerAuth` and the relay's own config, never from the
 *    request. The worker receives only the relay's agent credential and the owner this process asserted.
 *  - **the relay's own note revision.** `relay_inbox` commits in the relay's SQLite; its revision is the relay's, merged
 *    into the cursor of every frame this process writes. The relay never claims the two stores commit together - it merges
 *    "my note revision plus the worker's vector" into one `ready`, which is all a reader needs.
 *  - **the frame boundary.** Everything the worker sends is re-validated against the small schema before it is re-emitted;
 *    a body outside it becomes `reset`, never a forwarded payload.
 *  - **the wire, in both directions.** The relay always opens its upstream on the generic envelope and it always re-emits
 *    the worker's whole vector merged with its own note revision: every topic the worker declared, whatever it is called.
 *    There is no negotiation and no second vocabulary - the frames are the envelopes, and the topics inside them are the
 *    worker's. The worker's keyset is bounded and frozen at its handshake, so "any topic" is at most
 *    `MAX_WORKER_EVENT_TOPICS` names for the life of that epoch, and `notes` is reserved in transit: the relay's note store
 *    is the relay's, and a number a worker sends for it is ignored rather than merged or announced.
 *
 * The transport shapes the rest:
 *
 *  - one upstream per owner+agent, fanned out to at most four authenticated browser subscribers, so five tabs cost the
 *    worker one subscription and one socket;
 *  - the last subscriber leaving aborts the upstream, so a disconnected browser frees the worker;
 *  - the upstream itself is watched, not assumed: no `ready` inside a short deadline, or no frame inside three worker
 *    heartbeats, aborts it and resets every tab of that scope, so neither silence nor a dead socket can pass for a live
 *    upstream (and a tab never sees a `ready` the worker did not say);
 *  - the stream rotates on a fixed lifetime: a cookie that was revoked while the request was open cannot be re-checked by an
 *    intermediary, so the tab re-authenticates by reconnecting, and this process re-checks the session on every heartbeat;
 *  - a drain or shutdown closes streams instead of waiting for them to idle.
 */
import { OWNER_HEADER } from './authority.mjs';
import {
  MAX_STREAMS_PER_RELAY, MAX_STREAMS_PER_SCOPE, MAX_WORKER_EVENT_TOPICS, NOTES_TOPIC, STREAM_DIRTY_WINDOW_MS,
  STREAM_HEARTBEAT_MS, STREAM_REFUSED_RETRY_AFTER, STREAM_REFUSED_STATUS, STREAM_ROTATE_MS, WORKER_EVENTS_PATH,
  isEventStreamContentType, isEventTopic, relayEpoch,
} from './workspace-events-contract.mjs';
import { createStreamHub, readEventStream } from './workspace-events-stream.mjs';

const scopeKey = owner => `${owner.name}\u0000${owner.agent}`;

// The relay's own timers. The hub has its own injectable set; these are the two watchdogs that make "the upstream is alive"
// a fact the relay checked rather than one it assumed.
const defaultTimers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: handle => clearTimeout(handle),
};

export function createRelayEvents({
  agents, sessions, noteRevisions, noteFeed, heartbeatMs = STREAM_HEARTBEAT_MS, rotateMs = STREAM_ROTATE_MS,
  dirtyWindowMs = STREAM_DIRTY_WINDOW_MS, fetchFn = fetch, timers = defaultTimers, log = () => {},
}) {
  // The upstream's idle limit: derived from the worker's heartbeat, which is the one number that says how often a live
  // upstream must speak. A stream that has said nothing for three heartbeats is not a quiet stream, it is a stream nobody
  // is writing to.
  const upstreamIdleMs = Math.max(heartbeatMs * 3, 1_000);
  const hub = createStreamHub({
    maxPerScope: MAX_STREAMS_PER_SCOPE, maxTotal: MAX_STREAMS_PER_RELAY,
    heartbeatMs, rotateMs, dirtyWindowMs, ...(timers && { timers }),
  });
  // One upstream per owner+agent. `vector` is the worker's last reported vector - **its** topics only, never `notes` - so a
  // relay frame always carries a whole vector even when the worker only named the topics that moved. `keyset` is frozen at
  // the worker's handshake: the bounded set of topics this epoch may ever name.
  const upstreams = new Map();

  const notesOf = agent => noteRevisions.read(agent)[NOTES_TOPIC];

  // A frame's cursor is the worker's vector plus the relay's own note revision, which is always this process's and never the
  // worker's. Every attachment of one scope reads the same vector, whichever headers its request carried: the wire has one
  // vocabulary - the worker's - and the relay does not negotiate a narrower one per caller.
  function cursorFor(agent, vectorOf) {
    return () => ({ ...vectorOf(), [NOTES_TOPIC]: notesOf(agent) });
  }

  function release(key) {
    const upstream = upstreams.get(key);
    if (!upstream) return;
    upstream.subscribers -= 1;
    if (upstream.subscribers > 0) return;
    upstreams.delete(key);
    stopWatchdog(upstream);
    // Free the worker socket as soon as nobody is watching: the browser is gone, so the upstream has no reader left.
    try { upstream.controller.abort(); } catch { /* Already ended. */ }
  }

  // Every stream of one agent hears its notes revision move, whatever owner is watching: the note audience is the agent.
  const detachNotes = noteFeed.subscribe(({ scope: agent, topics }) => {
    if (!topics.includes(NOTES_TOPIC)) return;
    for (const [key, upstream] of upstreams) if (upstream.agent === agent) hub.publish(key, [NOTES_TOPIC]);
  });

  // An upstream that is not alive must not look alive. Two watchdogs cover the two ways it can stop being one: it never
  // speaks at all (no `ready`, so there is no vector to send and a zero one would be a lie), or it stops speaking after
  // its handshake (no frames, no heartbeats). Both end the same way - the fetch is aborted and every attached browser
  // stream is ended with `reset(upstream)` - so the tab degrades to its bounded fallback instead of sitting on a stream
  // behind which nothing is happening.
  function stallUpstream(key, upstream, reason) {
    upstream.error = reason;
    if (!upstream.controller.signal.aborted) {
      try { upstream.controller.abort(); } catch { /* Already ended. */ }
    }
    hub.closeFor(key, 'upstream');
  }

  // Every frame from the worker - a heartbeat included - re-arms the idle watchdog. A worker that has gone quiet is not
  // distinguishable from a socket that died, and both are handled the same way.
  function touchUpstream(key, upstream) {
    if (upstream.idle !== undefined) timers.clearTimeout(upstream.idle);
    upstream.idle = timers.setTimeout(() => {
      upstream.idle = undefined;
      if (upstream.controller.signal.aborted) return;
      stallUpstream(key, upstream, 'upstream idle');
    }, upstreamIdleMs);
    upstream.idle?.unref?.();
  }

  function stopWatchdog(upstream) {
    if (upstream.idle === undefined) return;
    timers.clearTimeout(upstream.idle);
    upstream.idle = undefined;
  }

  async function runUpstream(key, owner, upstream) {
    const entry = agents.get(owner.agent);
    if (!entry) throw new Error('unknown agent');
    // Every subscriber waiting on the handshake is released together: the worker's ready is one fact for the whole scope.
    const settleReady = () => {
      upstream.readySeen = true;
      for (const resolve of upstream.waiters.splice(0)) resolve(true);
    };
    // A stream that will not become live is ended, never left looking live: no `ready` is written for it (the waiters are
    // answered `false`), and every attached tab is reset so it reconnects or degrades.
    const refuse = (error, reason = 'invalid') => {
      upstream.error = error;
      for (const resolve of upstream.waiters.splice(0)) resolve(false);
      hub.closeFor(key, reason);
    };
    const response = await fetchFn(`${entry.url}${WORKER_EVENTS_PATH}`, {
      method: 'GET',
      redirect: 'error',
      // The upstream request is the relay's own: the owner this process authenticated, the agent credential from config, and
      // the stream's accept. There is no selector, no caller header and no second vocabulary on it - a browser cannot
      // choose what the relay asks the worker for.
      headers: {
        authorization: `Bearer ${entry.token}`,
        [OWNER_HEADER]: owner.name,
        accept: 'text/event-stream',
      },
      signal: upstream.controller.signal,
    });
    if (!response.ok || !response.body) {
      upstream.error = `worker answered ${response.status}`;
      settleReady();
      hub.closeFor(key, 'upstream');
      return;
    }
    // A `200` is not a stream. A worker that answered with a JSON body (a proxy's error page, a route that was never the
    // feed) has opened nothing, so this is a dead upstream and not an empty one - a substring test would have read
    // `text/event-streaming` as consent and then sat on a body that never yields a frame.
    if (!isEventStreamContentType(response.headers.get('content-type'))) {
      refuse('worker content-type', 'upstream');
      try { upstream.controller.abort(); } catch { /* Already ended. */ }
      return;
    }
    // A worker that answered the request and then says nothing is stalled, not quiet: the watchdog starts now, before the
    // first frame, and every frame re-arms it.
    touchUpstream(key, upstream);
    for await (const frame of readEventStream(response.body)) {
      if (upstream.controller.signal.aborted) return;
      touchUpstream(key, upstream);
      // `undefined` is a frame that is not this contract's schema. It is not forwarded and not guessed at: the reader's
      // cursor may be wrong, so it takes a fresh baseline.
      if (frame === undefined) return refuse('unparsable frame');
      if (frame.type === 'ping') continue;
      if (frame.type === 'ready') {
        // The handshake is accepted **once**, and it is what freezes this upstream's keyset. A second `ready` on the same
        // stream is a worker that cannot say what it serves (a duplicate, or a change of epoch mid-stream), and a stream
        // whose vocabulary is ambiguous is not one this relay will report as live.
        if (upstream.readySeen) return refuse('duplicate handshake');
        const accepted = acceptHandshake(upstream, frame);
        if (accepted !== undefined) return refuse(accepted);
        settleReady();
        continue;
      }
      if (frame.type === 'reset') {
        settleReady();
        hub.closeFor(key, frame.reason === 'rotate' ? 'rotate' : frame.reason === 'drain' ? 'drain' : 'restart');
        return;
      }
      // `dirty`: the worker's own coalesced frame. A worker that names a topic before it has said what it serves has no
      // keyset to be held to, so this is not a stream that proved itself: it is a failure, never a `ready`.
      if (!upstream.readySeen) return refuse('dirty before ready');
      const outside = Object.keys(frame.revisions).find(topic => topic !== NOTES_TOPIC && !upstream.keyset.includes(topic));
      if (outside !== undefined) return refuse('worker keyset changed');
      // `notes` is reserved in transit. The relay's note log commits in **its** SQLite, so a worker's number for it is not
      // merged, not announced and not compared: a topic a worker could move on its own cannot make a tab re-read notes it
      // has already applied, and a worker that spoofs the number cannot move a note cursor at all.
      const topics = new Set(frame.topics.filter(topic => topic !== NOTES_TOPIC));
      // Keep the last value for coordinates absent from the frame. Include changed coordinates even when the flag list
      // omits them, so removing a reserved flag cannot suppress a real worker invalidation.
      for (const topic of upstream.keyset) {
        const value = frame.revisions[topic];
        if (value === undefined) continue;
        if (value !== upstream.vector[topic]) topics.add(topic);
        upstream.vector[topic] = value;
      }
      if (topics.size > 0) hub.publish(key, [...topics]);
    }
    // A **clean** end of the worker's body, with no reset to explain it: the pod hung up (a drain that closed its listener, a
    // proxy that ended the response, a socket that went away between two frames). The loop above simply finished, so there is
    // nothing more to read - and a browser left attached would stay `live` with no upstream behind it until its own rotation,
    // which is exactly the silence this guard removes. Every subscriber is told to reset and reconnect, and the last one
    // leaving frees the (already dead) upstream; the reconnect opens a new one.
    if (upstream.controller.signal.aborted) return;
    upstream.error = 'upstream ended';
    settleReady();
    hub.closeFor(key, 'upstream');
  }

  // The handshake, and the only place a worker's topic vocabulary enters this process: whatever names its `ready` declares
  // become the keyset this epoch is held to. It is validated - shape, and the count bound that keeps a merged relay frame
  // inside `MAX_EVENT_TOPICS` - and `notes` is dropped before the keyset is frozen, because that name is the relay's.
  // Returns `undefined` when the handshake is accepted and a reason when it is not.
  function acceptHandshake(upstream, frame) {
    const named = Object.keys(frame.revisions).filter(topic => topic !== NOTES_TOPIC);
    if (!named.every(isEventTopic)) return 'worker topic';
    if (named.length > MAX_WORKER_EVENT_TOPICS) return 'worker keyset too large';
    upstream.keyset = named;
    upstream.vector = {};
    for (const topic of named) upstream.vector[topic] = frame.revisions[topic];
    // The worker's own generation. It is **one half** of the epoch this relay reports (see `relayEpoch`): the other half is
    // this process's note feed, whose revision is merged into the same vector.
    upstream.workerEpoch = frame.epoch;
    return undefined;
  }

  function ensureUpstream(key, owner) {
    const existing = upstreams.get(key);
    if (existing) {
      existing.subscribers += 1;
      return existing;
    }
    const upstream = {
      agent: owner.agent, subscribers: 1, vector: {}, keyset: [], workerEpoch: undefined, controller: new AbortController(),
      readySeen: false, waiters: [], idle: undefined,
    };
    upstreams.set(key, upstream);
    // The upstream runs for as long as somebody is attached; a failure ends the attached streams, whose clients reconnect
    // with their own bounded backoff. It never throws into a request handler.
    runUpstream(key, owner, upstream).catch(error => {
      if (upstream.controller.signal.aborted) return;
      upstream.error = error?.message ?? 'upstream failed';
      // A failed open is not a handshake: the waiters are answered `false`, so no `ready` is written behind a dead socket.
      for (const resolve of upstream.waiters.splice(0)) resolve(false);
      hub.closeFor(key, 'upstream');
    }).finally(() => {
      stopWatchdog(upstream);
      if (upstreams.get(key) === upstream) upstreams.delete(key);
    });
    return upstream;
  }

  // The worker's first `ready` is what makes a relay handshake carry a real vector. A subscriber waits for it, but never
  // longer than this: a worker that answers nothing has **no** vector to report, and a zero one would tell every tab
  // "nothing has ever changed" - which is precisely what switches the degraded fallback off. The deadline therefore stalls
  // the upstream and answers `false`: the stream ends with `reset(upstream)`, and the tab polls until a worker really
  // exists. `ready` means the worker itself said so.
  const UPSTREAM_READY_MS = 1_500;
  function readyOrDeadline(key, upstream) {
    if (upstream.readySeen) return Promise.resolve(true);
    if (upstream.controller.signal.aborted) return Promise.resolve(false);
    return new Promise(resolve => {
      const waiter = ready => { timers.clearTimeout(timer); resolve(ready); };
      const timer = timers.setTimeout(() => {
        const at = upstream.waiters.indexOf(waiter);
        if (at !== -1) upstream.waiters.splice(at, 1);
        if (upstream.readySeen || upstream.controller.signal.aborted) return resolve(upstream.readySeen);
        stallUpstream(key, upstream, 'upstream silent');
        resolve(false);
      }, UPSTREAM_READY_MS);
      timer?.unref?.();
      upstream.waiters.push(waiter);
    });
  }

  return {
    /**
     * Attach one browser response. `owner` is the session this process authenticated; `skew` and the scope gate are the
     * caller's, applied before this so a refusal reads as the route's own.
     */
    attach(req, res, owner) {
      const key = scopeKey(owner);
      const upstream = ensureUpstream(key, owner);
      const token = owner.token;
      const result = hub.attach({
        req, res, scope: key,
        cursor: cursorFor(owner.agent, () => upstream.vector),
        // The epoch a tab compares covers **both** generations a frame here is minted from: the worker's feed (Task, Inbox and
        // question revisions) and this relay's own note feed (`notes`). A relay that restarts onto the same worker, or a
        // second replica with its own note table, therefore reports a different epoch - and a tab that covered the old one
        // reads again instead of trusting numbers that came from a different store.
        epoch: () => relayEpoch(upstream.workerEpoch, noteFeed.epoch),
        // The handshake waits for the worker's own ready (bounded), so the first frame carries the committed vector.
        initial: () => readyOrDeadline(key, upstream),
        // A cookie session can be revoked while its request is open. It is re-checked on every heartbeat, and the stream
        // ends rather than keeping a credential alive that the relay no longer honours.
        alive: () => {
          if (token === undefined) return true;
          return sessions.resolve(token) !== undefined;
        },
        onClose: () => release(key),
      });
      if (!result.ok) {
        release(key);
        res.writeHead(STREAM_REFUSED_STATUS, {
          'content-type': 'application/json',
          'cache-control': 'no-store',
          'retry-after': String(STREAM_REFUSED_RETRY_AFTER),
        });
        res.end(JSON.stringify({ error: 'stream capacity', reason: result.reason }));
        return false;
      }
      return true;
    },
    closeAll(reason = 'drain') {
      for (const upstream of upstreams.values()) {
        stopWatchdog(upstream);
        try { upstream.controller.abort(); } catch { /* Already ended. */ }
      }
      upstreams.clear();
      hub.closeAll(reason);
    },
    dispose() {
      detachNotes();
      this.closeAll('drain');
    },
    size() {
      return hub.size();
    },
    upstreamCount() {
      return upstreams.size;
    },
    log,
  };
}
