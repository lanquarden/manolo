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
 *
 * The transport shapes the rest:
 *
 *  - one upstream per owner+agent, fanned out to at most four authenticated browser subscribers, so five tabs cost the
 *    worker one subscription and one socket;
 *  - the last subscriber leaving aborts the upstream, so a disconnected browser frees the worker;
 *  - the stream rotates on a fixed lifetime: a cookie that was revoked while the request was open cannot be re-checked by an
 *    intermediary, so the tab re-authenticates by reconnecting, and this process re-checks the session on every heartbeat;
 *  - a drain or shutdown closes streams instead of waiting for them to idle.
 */
import { OWNER_HEADER } from './authority.mjs';
import {
  MAX_STREAMS_PER_RELAY, MAX_STREAMS_PER_SCOPE, NOTES_TOPIC, STREAM_DIRTY_WINDOW_MS, STREAM_HEARTBEAT_MS,
  STREAM_REFUSED_RETRY_AFTER, STREAM_REFUSED_STATUS, STREAM_ROTATE_MS, WORKER_EVENTS_PATH, isEventTopic, revisionVector,
} from './workspace-events-contract.mjs';
import { createStreamHub, readEventStream } from './workspace-events-stream.mjs';

const scopeKey = owner => `${owner.name}\u0000${owner.agent}`;

export function createRelayEvents({
  agents, sessions, noteRevisions, noteFeed, heartbeatMs = STREAM_HEARTBEAT_MS, rotateMs = STREAM_ROTATE_MS,
  dirtyWindowMs = STREAM_DIRTY_WINDOW_MS, fetchFn = fetch, timers, log = () => {},
}) {
  const hub = createStreamHub({
    maxPerScope: MAX_STREAMS_PER_SCOPE, maxTotal: MAX_STREAMS_PER_RELAY,
    heartbeatMs, rotateMs, dirtyWindowMs, ...(timers && { timers }),
  });
  // One upstream per owner+agent. `vector` is the worker's last reported revision vector, so a relay frame always carries a
  // whole vector even when the worker only named the topics that moved.
  const upstreams = new Map();

  const notesOf = agent => revisionVector({ [NOTES_TOPIC]: noteRevisions.read(agent)[NOTES_TOPIC] })[NOTES_TOPIC];

  function cursorFor(agent, vectorOf) {
    return () => revisionVector({ ...vectorOf(), [NOTES_TOPIC]: notesOf(agent) });
  }

  function release(key) {
    const upstream = upstreams.get(key);
    if (!upstream) return;
    upstream.subscribers -= 1;
    if (upstream.subscribers > 0) return;
    upstreams.delete(key);
    // Free the worker socket as soon as nobody is watching: the browser is gone, so the upstream has no reader left.
    try { upstream.controller.abort(); } catch { /* Already ended. */ }
  }

  // Every stream of one agent hears its notes revision move, whatever owner is watching: the note audience is the agent.
  const detachNotes = noteFeed.subscribe(({ scope: agent, topics }) => {
    if (!topics.includes(NOTES_TOPIC)) return;
    for (const [key, upstream] of upstreams) if (upstream.agent === agent) hub.publish(key, [NOTES_TOPIC]);
  });

  async function runUpstream(key, owner, upstream) {
    const entry = agents.get(owner.agent);
    if (!entry) throw new Error('unknown agent');
    // Every subscriber waiting on the handshake is released together: the worker's ready is one fact for the whole scope.
    const settleReady = () => {
      upstream.readySeen = true;
      for (const resolve of upstream.waiters.splice(0)) resolve();
    };
    const response = await fetchFn(`${entry.url}${WORKER_EVENTS_PATH}`, {
      method: 'GET',
      redirect: 'error',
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
    for await (const frame of readEventStream(response.body)) {
      if (upstream.controller.signal.aborted) return;
      // `undefined` is a frame that is not this contract's schema. It is not forwarded and not guessed at: the reader's
      // cursor may be wrong, so it takes a fresh baseline.
      if (frame === undefined) { upstream.error = 'unparsable frame'; settleReady(); hub.closeFor(key, 'invalid'); return; }
      if (frame.type === 'ping') continue;
      if (frame.type === 'ready') {
        upstream.vector = { ...frame.revisions };
        upstream.epoch = frame.epoch;
        settleReady();
        continue;
      }
      if (frame.type === 'reset') {
        settleReady();
        hub.closeFor(key, frame.reason === 'rotate' ? 'rotate' : frame.reason === 'drain' ? 'drain' : 'restart');
        return;
      }
      // `dirty`: the worker's own coalesced frame. The relay does not trust its vector as a whole, but it does trust a
      // schema-validated frame to say which topics moved; every subscriber re-reads them on its own schedule.
      if (!frame.topics.every(isEventTopic)) { upstream.error = 'unknown topic'; hub.closeFor(key, 'invalid'); return; }
      upstream.vector = { ...frame.revisions };
      hub.publish(key, frame.topics);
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

  function ensureUpstream(key, owner) {
    const existing = upstreams.get(key);
    if (existing) {
      existing.subscribers += 1;
      return existing;
    }
    const upstream = {
      agent: owner.agent, subscribers: 1, vector: {}, epoch: noteFeed.epoch, controller: new AbortController(),
      readySeen: false, waiters: [],
    };
    upstreams.set(key, upstream);
    // The upstream runs for as long as somebody is attached; a failure ends the attached streams, whose clients reconnect
    // with their own bounded backoff. It never throws into a request handler.
    runUpstream(key, owner, upstream).catch(error => {
      if (upstream.controller.signal.aborted) return;
      upstream.error = error?.message ?? 'upstream failed';
      for (const resolve of upstream.waiters.splice(0)) resolve();
      hub.closeFor(key, 'upstream');
    }).finally(() => {
      if (upstreams.get(key) === upstream) upstreams.delete(key);
    });
    return upstream;
  }

  // The worker's first `ready` is what makes a relay handshake carry a real vector. A subscriber waits for it, but never
  // longer than this: a worker that answers nothing is a degraded stream (reset, then the browser's own backoff), not a
  // handshake that hangs.
  const UPSTREAM_READY_MS = 1_500;
  function readyOrDeadline(upstream) {
    if (upstream.readySeen) return Promise.resolve();
    return new Promise(resolve => {
      const waiter = () => { clearTimeout(timer); resolve(); };
      const timer = setTimeout(waiter, UPSTREAM_READY_MS);
      timer.unref?.();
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
        epoch: () => upstream.epoch ?? noteFeed.epoch,
        // The handshake waits for the worker's own ready (bounded), so the first frame carries the committed vector.
        initial: () => readyOrDeadline(upstream),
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
