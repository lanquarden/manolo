// Disabled, synthetic-only bounded presence fixture for #303. It models short
// reply activity leases with a fake clock and never signals listen-only or
// denied messages. It is not wired into any gateway or production adapter.
import { REF_FIELDS, isRefs, sameRefs } from './initiative-media.mjs';

export const PRESENCE_LEASE_MS = 5000;
export const PRESENCE_REFRESH_MS = 3000;
export const PRESENCE_MAX_MS = 20000;
export const PRESENCE_KINDS = Object.freeze([
  'typing', 'recording', 'upload-photo', 'upload-document',
]);

const defaultClock = Object.freeze({
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: id => clearTimeout(id),
});

// Mapping table for supported transport indicators. Discord's trial adapter
// intentionally has no typing/presence permission, and the fixture does not
// claim a Roam external typing transport. Unsupported combinations do nothing.
const PLATFORM_INDICATORS = Object.freeze({
  whatsapp: Object.freeze({
    start: Object.freeze({
      typing: 'composing',
      recording: 'recording',
    }),
    clear: 'paused',
  }),
  telegram: Object.freeze({
    start: Object.freeze({
      typing: 'typing',
      recording: 'record_audio',
      'upload-photo': 'upload_photo',
      'upload-document': 'upload_document',
    }),
    // Telegram chat actions expire on their own; there is no explicit clear action.
    clear: null,
  }),
  discord: null,
  roam: null,
});

function invalid() {
  return Error('Initiative presence unavailable');
}

function keyOf(refs) {
  if (!isRefs(refs)) throw invalid();
  return REF_FIELDS.map(field => refs[field]).join(':');
}

function copyRefs(refs) {
  if (!isRefs(refs)) throw invalid();
  return Object.freeze(Object.fromEntries(REF_FIELDS.map(field => [field, refs[field]])));
}

export function createPresenceTransport({ platform, send }) {
  if (!Object.hasOwn(PLATFORM_INDICATORS, platform) || typeof send !== 'function') throw invalid();
  const mapping = PLATFORM_INDICATORS[platform];
  // The transport contract is deliberately synchronous and strict: only literal
  // true means the indicator was handed to the adapter. A Promise is rejected
  // as an unsafe ambiguity, with its rejection observed so it cannot escape.
  function emit(event) {
    try {
      const result = send(Object.freeze(event));
      if (result && typeof result.then === 'function') {
        Promise.resolve(result).catch(() => {});
        return false;
      }
      return result === true;
    } catch {
      return false;
    }
  }
  const clearSupported = Boolean(mapping?.clear);
  return Object.freeze({
    platform,
    clearSupported,
    canClear: () => clearSupported,
    supports(kind) {
      return PRESENCE_KINDS.includes(kind) && Boolean(mapping?.start?.[kind]);
    },
    start(refs, kind) {
      if (!PRESENCE_KINDS.includes(kind) || !mapping?.start?.[kind]) return false;
      return emit({
        platform,
        action: 'indicator',
        indicator: mapping.start[kind],
        kind,
        refs: copyRefs(refs),
      });
    },
    clear(refs, kind) {
      if (!mapping?.clear) return false;
      return emit({
        platform,
        action: 'clear',
        indicator: mapping.clear,
        ...(PRESENCE_KINDS.includes(kind) ? { kind } : {}),
        refs: copyRefs(refs),
      });
    },
  });
}

export function createPresence(options = {}) {
  const {
    enabled = false,
    synthetic = false,
    isolated = false,
    consent,
    authorize,
    transport,
    clock = defaultClock,
  } = options ?? {};
  if (enabled !== true || synthetic !== true || isolated !== true ||
      typeof consent !== 'function' || typeof authorize !== 'function' ||
      !transport || typeof transport.start !== 'function' || typeof transport.clear !== 'function' ||
      !clock || typeof clock.now !== 'function' ||
      typeof clock.setTimeout !== 'function' || typeof clock.clearTimeout !== 'function') {
    throw invalid();
  }

  const sessions = new Map();
  const revoked = new Set();
  const canClear = transport.clearSupported === true ||
    (typeof transport.canClear === 'function' && transport.canClear() === true);

  function syncTrue(value) {
    if (value && typeof value.then === 'function') {
      Promise.resolve(value).catch(() => {});
      return false;
    }
    return value === true;
  }

  function startTransport(refs, kind) {
    try { return syncTrue(transport.start(refs, kind)); }
    catch { return false; }
  }

  function clearTransport(refs, kind, reason) {
    try {
      const value = transport.clear(refs, kind, reason);
      if (value && typeof value.then === 'function') Promise.resolve(value).catch(() => {});
      return value === true;
    } catch { return false; }
  }

  function allowed(phase, refs, kind) {
    try {
      const context = Object.freeze({
        action: 'presence',
        phase,
        refs: copyRefs(refs),
        kind,
        leaseMs: PRESENCE_LEASE_MS,
        refreshMs: PRESENCE_REFRESH_MS,
        maxMs: PRESENCE_MAX_MS,
      });
      return authorize(context) === true && consent(context) === true;
    } catch { return false; }
  }

  function cancelTimer(session, name) {
    const id = session[name];
    if (id === undefined) return;
    session[name] = undefined;
    try { clock.clearTimeout(id); } catch { /* a failed clear only stops later activity */ }
  }

  function stop(session, reason) {
    if (!session.active) return false;
    session.active = false;
    cancelTimer(session, 'refreshTimer');
    cancelTimer(session, 'leaseTimer');
    cancelTimer(session, 'maxTimer');
    if (sessions.get(session.key) === session) sessions.delete(session.key);
    clearTransport(session.refs, session.kind, reason);
    return true;
  }

  function schedule(session, name, delay, callback) {
    try {
      session[name] = clock.setTimeout(() => {
        session[name] = undefined;
        if (!session.active) return;
        callback(session);
      }, delay);
      return true;
    } catch {
      stop(session, 'scheduler-failed');
      return false;
    }
  }

  function leaseExpire(session) {
    if (!session.active) return;
    const at = clock.now();
    if (!Number.isFinite(at)) return void stop(session, 'clock-invalid');
    if (at < session.leaseUntil) {
      return void schedule(session, 'leaseTimer', session.leaseUntil - at, leaseExpire);
    }
    stop(session, 'lease-expired');
  }

  function scheduleLease(session, delay) {
    cancelTimer(session, 'leaseTimer');
    if (delay > 0) schedule(session, 'leaseTimer', delay, leaseExpire);
  }

  function refresh(session) {
    if (!session.active) return;
    const at = clock.now();
    if (!Number.isFinite(at)) return void stop(session, 'clock-invalid');
    const maxAt = session.startedAt + PRESENCE_MAX_MS;
    if (at >= maxAt) return void stop(session, 'expired');
    // A delayed callback beyond the lease must stop instead of extending stale activity.
    if (at >= session.leaseUntil) return void stop(session, 'lease-expired');
    if (!allowed('refresh', session.refs, session.kind)) return void stop(session, 'revoked');
    // Without an explicit clear action, never send an indicator whose lease
    // would outlive the absolute deadline. Keep the previous lease until max.
    if (!canClear && at + PRESENCE_LEASE_MS > maxAt) return;
    if (!startTransport(session.refs, session.kind)) return void stop(session, 'refresh-failed');
    session.leaseUntil = Math.min(at + PRESENCE_LEASE_MS, maxAt);
    session.lastRefreshAt = at;
    const nextAt = at + PRESENCE_REFRESH_MS;
    if (nextAt < maxAt) schedule(session, 'refreshTimer', PRESENCE_REFRESH_MS, refresh);
    if (session.leaseUntil < maxAt) scheduleLease(session, session.leaseUntil - at);
    else cancelTimer(session, 'leaseTimer');
  }

  function start({ refs, kind = 'typing', mode = 'reply' } = {}) {
    if (!isRefs(refs) || !PRESENCE_KINDS.includes(kind)) throw invalid();
    const key = keyOf(refs);
    // Listen-only messages, denied turns and revoked scopes never signal activity.
    if (mode !== 'reply' || revoked.has(key) || sessions.has(key)) return false;
    if (!allowed('start', refs, kind)) return false;
    if (typeof transport.supports === 'function' && !transport.supports(kind)) return false;
    const startedAt = clock.now();
    if (!Number.isFinite(startedAt)) throw invalid();
    if (!startTransport(refs, kind)) {
      clearTransport(refs, kind, 'start-failed');
      return false;
    }
    const session = {
      key,
      refs: copyRefs(refs),
      kind,
      active: true,
      startedAt,
      leaseUntil: startedAt + PRESENCE_LEASE_MS,
      lastRefreshAt: startedAt,
      refreshTimer: undefined,
      leaseTimer: undefined,
      maxTimer: undefined,
    };
    sessions.set(key, session);
    const maxAt = startedAt + PRESENCE_MAX_MS;
    schedule(session, 'refreshTimer', PRESENCE_REFRESH_MS, refresh);
    if (session.active && session.leaseUntil < maxAt) scheduleLease(session, PRESENCE_LEASE_MS);
    if (session.active) schedule(session, 'maxTimer', PRESENCE_MAX_MS, s => stop(s, 'expired'));
    return session.active;
  }

  function finish(reason) {
    return refs => {
      if (!isRefs(refs)) throw invalid();
      const key = keyOf(refs);
      const session = sessions.get(key);
      if (!session || !sameRefs(session.refs, refs)) return false;
      return stop(session, reason);
    };
  }

  return Object.freeze({
    start,
    deliver: finish('delivered'),
    cancel: finish('cancelled'),
    fail: finish('failed'),
    interrupt(reason = 'interrupted') {
      let stopped = 0;
      for (const session of [...sessions.values()]) if (stop(session, reason)) stopped++;
      return stopped;
    },
    revoke(refs) {
      if (!isRefs(refs)) throw invalid();
      const key = keyOf(refs);
      revoked.add(key);
      const session = sessions.get(key);
      if (session && sameRefs(session.refs, refs)) stop(session, 'revoked');
      return true;
    },
    status(refs) {
      if (!isRefs(refs)) throw invalid();
      const session = sessions.get(keyOf(refs));
      if (!session || !session.active) return Object.freeze({ active: false });
      return Object.freeze({
        active: true,
        kind: session.kind,
        startedAt: session.startedAt,
        leaseUntil: session.leaseUntil,
        expiresAt: session.startedAt + PRESENCE_MAX_MS,
      });
    },
    activeCount: () => sessions.size,
  });
}
