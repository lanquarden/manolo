/**
 * The one stream implementation both processes share: a Server-Sent-Events response, a bounded fan-out registry and the
 * parser for what comes back from the other end of a fetch.
 *
 * What it is deliberately not: a message bus. A frame says "these topics moved"; the reader answers that by taking the
 * authoritative JSON read it already takes. There is no replay, no cursor per frame, no per-change payload and no
 * acknowledgement. That is what keeps a tab that was hidden for an hour, a gateway that buffered for a while and a
 * process that restarted all in one state: read a baseline and carry on.
 *
 * The limits are the design's, in `workspace-events-contract.mjs`:
 *
 *  - one pending coalesced vector per subscriber, at most one dirty frame per window (a burst of commits is one frame,
 *    and the window is the design's four dirty frames a second **on the wire**);
 *  - a heartbeat well inside any plausible intermediary idle window;
 *  - a rotation that ends the stream, so a long-lived tab re-authenticates instead of trusting a cookie nobody can
 *    re-check on an open request;
 *  - a slow reader is retired with `reset` rather than buffered - its recovery is a reconnect and a fresh baseline, which
 *    is cheaper than any backlog;
 *  - bounded streams per scope and per process.
 */
import {
  MAX_FRAME_BYTES, STREAM_DIRTY_WINDOW_MS, STREAM_HEARTBEAT_MS, STREAM_MAX_PENDING_BYTES, STREAM_ROTATE_MS,
  dirtyFrame, frameText, isEventTopic, parseEventFrame, pingFrame, readyFrame, resetFrame,
} from './workspace-events-contract.mjs';

const defaultTimers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: handle => clearTimeout(handle),
  now: () => Date.now(),
};

/** The caps. A refusal from here is the caller's to turn into a 429 the browser degrades from. */
export function createStreamRegistry({ maxPerScope, maxTotal }) {
  const counts = new Map();
  let total = 0;
  return {
    admit(scope) {
      const held = counts.get(scope) ?? 0;
      if (held >= maxPerScope) return { ok: false, reason: 'scope' };
      if (total >= maxTotal) return { ok: false, reason: 'total' };
      counts.set(scope, held + 1);
      total += 1;
      return { ok: true };
    },
    release(scope) {
      const held = counts.get(scope) ?? 0;
      if (held <= 1) counts.delete(scope); else counts.set(scope, held - 1);
      if (total > 0) total -= 1;
    },
    sizeOf(scope) {
      return counts.get(scope) ?? 0;
    },
    size() {
      return total;
    },
    get maxPerScope() { return maxPerScope; },
    get maxTotal() { return maxTotal; },
  };
}

/**
 * One process's open streams. `cursor(scope)` is read at every dirty flush, so what a frame carries is the committed vector
 * at the moment it was written - never a value cached from before a commit.
 *
 * The budget is **four dirty frames a second on the wire, per scope**, and it is shared by every stream attached to that
 * scope rather than granted to each of them. One committed change is one flush of that scope's pending topics, and a flush
 * writes to every stream attached to it; so the window is widened by the number of subscribers: one tab flushes every
 * 250 ms (four frames a second on the wire), two tabs every 500 ms (two flushes, four frames), four tabs every second (one
 * flush, four frames). A per-subscriber window would have been four frames a second *each* - sixteen on the wire for four
 * tabs - and would have multiplied both the rate the relay emits and the reads it provokes by the number of tabs the owner
 * happens to have open.
 *
 * The trade-off is deliberate and is the design's own budget read literally: more tabs on one scope means each tab hears
 * about a commit later (up to one widened window), because the same four frames a second now have to be shared. One tab is
 * the case the 1 s commit-to-render target is measured against; `docs/workspace-events.md` records both numbers.
 */
export function createStreamHub({
  maxPerScope, maxTotal, heartbeatMs = STREAM_HEARTBEAT_MS, rotateMs = STREAM_ROTATE_MS,
  dirtyWindowMs = STREAM_DIRTY_WINDOW_MS, maxPendingBytes = STREAM_MAX_PENDING_BYTES, timers = defaultTimers,
}) {
  const registry = createStreamRegistry({ maxPerScope, maxTotal });
  const streams = new Set();
  // One pending topic set and one window timer per scope: the unit the rate limit is about.
  const scopes = new Map();

  function scopeState(scope) {
    const existing = scopes.get(scope);
    if (existing) return existing;
    const created = { pending: new Set(), flush: undefined };
    scopes.set(scope, created);
    return created;
  }

  // How many streams one scope has to share its four frames a second with right now.
  function subscribersOf(scope) {
    let held = 0;
    for (const stream of streams) if (stream.scope === scope && !stream.closed) held += 1;
    return held;
  }

  // The window one flush of this scope is worth: the design's 250 ms times the number of frames that flush writes, so the
  // frames that reach the wire in a second stay at four however many tabs are attached.
  function windowFor(scope) {
    return dirtyWindowMs * Math.max(1, subscribersOf(scope));
  }

  // One armed flush per scope, for the window the scope's current fan-out is worth. Re-arming is what keeps a tab that
  // attaches mid-window from being handed a frame budget that was sized for fewer readers.
  function armScope(scope) {
    const state = scopeState(scope);
    timers.clearTimeout(state.flush);
    state.flush = timers.setTimeout(() => flushScope(scope), windowFor(scope));
  }

  function disarmScope(scope) {
    const state = scopes.get(scope);
    if (!state) return;
    timers.clearTimeout(state.flush);
    scopes.delete(scope);
  }

  function write(stream, frame, { final = false } = {}) {
    if (stream.closed) return;
    // A payload the contract does not allow is the far end's mistake. This writer never sends it, and a body that grew past
    // the bound is turned into a reset rather than forwarded.
    const text = frameText(frame);
    if (!final && text.length > MAX_FRAME_BYTES) return end(stream, 'invalid');
    // A reader that has stopped draining is not given more, not even a reset: the frame that retires it is written by
    // `end` with `final`, which skips this check. Without that flag `write` -> `end` -> `write` would recurse until the stack
    // ran out, which is the one failure mode a slow consumer must never be able to cause in this process.
    if (!final && (stream.res.writableLength ?? 0) > maxPendingBytes) return end(stream, 'slow');
    try {
      stream.res.write(text);
    } catch {
      return detach(stream);
    }
  }

  function detach(stream) {
    if (stream.closed) return;
    stream.closed = true;
    timers.clearTimeout(stream.heartbeat);
    timers.clearTimeout(stream.rotate);
    streams.delete(stream);
    registry.release(stream.scope);
    // A scope nobody is attached to holds no window open: the next tab to attach starts from its own `ready`.
    if (![...streams].some(other => other.scope === stream.scope)) disarmScope(stream.scope);
    try { stream.res.end(); } catch { /* The socket is already gone. */ }
    try { stream.onClose?.(); } catch { /* A caller's cleanup is not the stream's. */ }
  }

  function end(stream, reason) {
    if (stream.closed) return;
    // The one frame a reader that is not keeping up still receives: it tells it to reconnect and read a fresh baseline.
    write(stream, resetFrame(reason), { final: true });
    detach(stream);
  }

  // One flush of one scope: the topics every stream of it is told about, each written against that stream's own cursor (a
  // stream that attached mid-window carries its handshake vector, so it is told once and reads once).
  //
  // The filter is per **stream**, not per scope. A topic with no number in this stream's vector is not an invalidation it
  // can compare, so a frame naming it would be a frame the reader cannot act on; the topics written are the pending ones
  // its own cursor carries (and, when the endpoint declared a set, the ones that set allows). A stream whose every pending
  // topic was filtered out is not written at all, because a `dirty` frame that names nothing is not a frame this contract
  // has. That is what keeps a reader that has not seen a topic yet - a store configured with a narrower set, or a vector
  // built before the topic had a row - from being handed a name it cannot check.
  function flushScope(scope) {
    const state = scopes.get(scope);
    if (!state) return;
    state.flush = undefined;
    const topics = [...state.pending];
    state.pending.clear();
    if (topics.length === 0) { scopes.delete(scope); return; }
    for (const stream of streams) {
      if (stream.scope !== scope || stream.closed) continue;
      // Before the handshake there is nothing to invalidate: `ready` carries the whole vector, so a flush that happens while
      // this stream is still waiting for its cursor is already represented in the vector it is about to be given.
      if (!stream.ready) continue;
      try {
        const revisions = stream.cursor();
        const carried = revisions !== null && typeof revisions === 'object' ? revisions : {};
        const listed = topics.filter(topic => (stream.topics === undefined || stream.topics.has(topic))
          && Object.hasOwn(carried, topic));
        if (listed.length === 0) continue;
        write(stream, dirtyFrame({ topics: listed, revisions: carried }));
      } catch {
        // A cursor that is not a revision map is the caller's bug, and it ends this one stream as `invalid` rather than
        // throwing out of a timer and taking the process with it.
        end(stream, 'invalid');
      }
    }
    // A scope whose every stream was retired by the write above keeps nothing armed.
    if ([...streams].some(other => other.scope === scope)) return;
    disarmScope(scope);
  }

  function attach({ req, res, scope, cursor, epoch, alive, initial, topics, onClose }) {
    const admitted = registry.admit(scope);
    if (!admitted.ok) return admitted;
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      // Belt and braces for an intermediary that would otherwise buffer a stream: this response is never cached, never
      // sniffed, and asks a proxy not to sit on it.
      'x-accel-buffering': 'no',
      connection: 'keep-alive',
    });
    res.flushHeaders?.();
    const stream = {
      res, scope, cursor, alive, closed: false, onClose,
      // The optional set of names this endpoint carries (`attach({ topics })`), and whether the handshake has been written.
      // Both are per stream: a scope's flush is shared, what one reader can be told is not.
      topics: topics === undefined ? undefined : new Set(topics), ready: false,
      heartbeat: undefined, rotate: undefined,
    };
    streams.add(stream);
    // A scope that already has a frame armed is worth more now: the window is re-sized for the readers it has, so the four
    // frames a second this scope may write stay four between the old tabs and this one.
    if (scopes.get(scope)?.flush !== undefined) armScope(scope);
    // A relay that has not yet heard its worker's own `ready` waits for it (or for a short deadline) before writing the
    // handshake, so the first frame a browser sees carries the committed vector rather than a placeholder. A worker
    // stream passes no `initial` and writes at once.
    const begin = () => {
      if (stream.closed) return;
      try {
        write(stream, readyFrame({ epoch: typeof epoch === 'function' ? epoch() : epoch, revisions: cursor() }));
      } catch {
        // A cursor or an epoch this contract cannot carry is not a stream this hub can write: it ends as `invalid` rather
        // than with a half-written handshake, and never with an exception out of whoever called `attach`.
        return end(stream, 'invalid');
      }
      if (stream.closed) return;
      stream.ready = true;
      stream.heartbeat = timers.setTimeout(function beat() {
        if (stream.closed) return;
        // A credential that ended while this request was open is not honoured a moment longer than the next heartbeat: the
        // tab re-authenticates by reconnecting, which is the only way an open request can be re-checked.
        if (stream.alive && !stream.alive()) return end(stream, 'revoked');
        write(stream, pingFrame());
        stream.heartbeat = timers.setTimeout(beat, heartbeatMs);
      }, heartbeatMs);
      stream.rotate = timers.setTimeout(() => end(stream, 'rotate'), rotateMs);
    };
    if (initial === undefined) begin();
    // A caller whose handshake cannot be built (the relay has no upstream vector to report) resolves `false`, and the
    // stream is not given a `ready` at all: its readers end it with a `reset` instead, which is what makes a silent
    // upstream a degraded tab rather than a live-looking one.
    else Promise.resolve().then(initial).then(beginWhen => { if (beginWhen !== false) begin(); }, begin);
    const close = () => detach(stream);
    req?.once?.('close', close);
    res.once?.('close', close);
    return { ok: true, stream };
  }

  return {
    registry,
    attach,
    /** Publish committed topics for one scope: one coalesced flush, written to every stream attached to that scope. */
    publish(scope, topics) {
      // Only topic names: a store's typo is not an invalidation, and it must never become a frame that a peer refuses.
      const listed = [...new Set(topics)].filter(isEventTopic);
      if (listed.length === 0) return 0;
      const state = scopeState(scope);
      for (const topic of listed) state.pending.add(topic);
      if (state.flush === undefined) armScope(scope);
      let written = 0;
      for (const stream of streams) {
        if (stream.scope !== scope || stream.closed) continue;
        written += 1;
      }
      return written;
    },
    /**
     * End every stream of one scope with `reset`, because the upstream that fed them is gone, moved epoch or sent
     * something this contract does not allow. The client's first read on reconnect is a fresh baseline.
     */
    closeFor(scope, reason = 'upstream') {
      for (const stream of [...streams]) if (stream.scope === scope) end(stream, reason);
      disarmScope(scope);
    },
    /** A drain or a shutdown closes streams instead of waiting for them to idle. */
    closeAll(reason = 'drain') {
      for (const stream of [...streams]) end(stream, reason);
      for (const scope of [...scopes.keys()]) disarmScope(scope);
    },
    size() {
      return streams.size;
    },
    scopes() {
      return [...new Set([...streams].map(stream => stream.scope))];
    },
  };
}

/**
 * Read Server-Sent Events off a fetch response body. Yields one parsed frame per event, and `undefined` for an event that
 * is not this contract's schema - the caller decides whether that is a reset (the relay does) or a reconnect (a test).
 */
export async function* readEventStream(body) {
  if (!body) return;
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of body) {
    buffer += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
    // A frame this build writes is small; a peer that never sends a blank line is cut off rather than accumulated.
    if (buffer.length > MAX_FRAME_BYTES * 4) {
      buffer = '';
      yield undefined;
      continue;
    }
    let at;
    while ((at = buffer.indexOf('\n\n')) !== -1) {
      const block = buffer.slice(0, at);
      buffer = buffer.slice(at + 2);
      const data = block.split('\n')
        .filter(line => line.startsWith('data:'))
        .map(line => line.slice(5).trimStart())
        .join('\n');
      if (data === '') continue;
      yield parseEventFrame(data);
    }
  }
}
