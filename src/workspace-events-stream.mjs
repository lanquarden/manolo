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
 *    and the window is the design's four frames a second);
 *  - a heartbeat well inside any plausible intermediary idle window;
 *  - a rotation that ends the stream, so a long-lived tab re-authenticates instead of trusting a cookie nobody can
 *    re-check on an open request;
 *  - a slow reader is retired with `reset` rather than buffered - its recovery is a reconnect and a fresh baseline, which
 *    is cheaper than any backlog;
 *  - bounded streams per scope and per process.
 */
import {
  MAX_FRAME_BYTES, STREAM_DIRTY_WINDOW_MS, STREAM_HEARTBEAT_MS, STREAM_MAX_PENDING_BYTES, STREAM_ROTATE_MS,
  dirtyFrame, frameText, pingFrame, parseEventFrame, readyFrame, resetFrame,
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
 * One process's open streams. `cursor(scope)` is read at `ready` and at every dirty flush, so what a frame carries is the
 * committed vector at the moment it was written - never a value cached from before a commit.
 */
export function createStreamHub({
  maxPerScope, maxTotal, heartbeatMs = STREAM_HEARTBEAT_MS, rotateMs = STREAM_ROTATE_MS,
  dirtyWindowMs = STREAM_DIRTY_WINDOW_MS, maxPendingBytes = STREAM_MAX_PENDING_BYTES, timers = defaultTimers,
}) {
  const registry = createStreamRegistry({ maxPerScope, maxTotal });
  const streams = new Set();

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
    timers.clearTimeout(stream.flush);
    streams.delete(stream);
    registry.release(stream.scope);
    try { stream.res.end(); } catch { /* The socket is already gone. */ }
    try { stream.onClose?.(); } catch { /* A caller's cleanup is not the stream's. */ }
  }

  function end(stream, reason) {
    if (stream.closed) return;
    // The one frame a reader that is not keeping up still receives: it tells it to reconnect and read a fresh baseline.
    write(stream, resetFrame(reason), { final: true });
    detach(stream);
  }

  function flush(stream) {
    stream.flush = undefined;
    if (stream.closed) return;
    const topics = [...stream.pending];
    stream.pending.clear();
    if (topics.length === 0) return;
    write(stream, dirtyFrame({ topics, revisions: stream.cursor() }));
  }

  function attach({ req, res, scope, cursor, epoch, alive, initial, onClose }) {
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
      res, scope, cursor, alive, pending: new Set(), closed: false, onClose,
      heartbeat: undefined, rotate: undefined, flush: undefined,
    };
    streams.add(stream);
    // A relay that has not yet heard its worker's own `ready` waits for it (or for a short deadline) before writing the
    // handshake, so the first frame a browser sees carries the committed vector rather than a placeholder. A worker
    // stream passes no `initial` and writes at once.
    const begin = () => {
      if (stream.closed) return;
      write(stream, readyFrame({ epoch: typeof epoch === 'function' ? epoch() : epoch, revisions: cursor() }));
      if (stream.closed) return;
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
    /** Publish committed topics for one scope to every stream attached to it. */
    publish(scope, topics) {
      const listed = [...new Set(topics)];
      if (listed.length === 0) return 0;
      let written = 0;
      for (const stream of streams) {
        if (stream.scope !== scope || stream.closed) continue;
        for (const topic of listed) stream.pending.add(topic);
        if (stream.flush === undefined) {
          stream.flush = timers.setTimeout(() => flush(stream), dirtyWindowMs);
        }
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
    },
    /** A drain or a shutdown closes streams instead of waiting for them to idle. */
    closeAll(reason = 'drain') {
      for (const stream of [...streams]) end(stream, reason);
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
