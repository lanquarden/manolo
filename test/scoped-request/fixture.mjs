// A single private, synthetic pair. No adapter, work submission or content source.
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual as same, types } from 'node:util';

const start = 1_800_000_000_000;
const duration = 15 * 60_000;
const expires = start + duration;
const pair = Object.freeze({ agent: 'fixture-auditor', source: 'grid-a', operator: 'fixture-target',
  target: 'grid-b', conversation: '1' });
const scope = Object.freeze({ ...pair, range: 'whole', kinds: Object.freeze(['failure']), extended: false });
const binding = Object.freeze({ ...pair, owner: 'fixture-owner', signIn: 'fixture-sign-in', role: 'owner',
  auditorRole: 'Auditor', privateAuditor: true, privateTarget: true, exclusive: true, editable: true });
export const limit = 16;

// Walk only the bounded, trusted shape. Never read a caller property or run
// a proxy trap; arrays must have exactly the expected indices and length.
function matches(input, expected) {
  if (typeof expected !== 'object') return input === expected;
  if (!input || typeof input !== 'object' || types.isProxy(input) ||
      Array.isArray(input) !== Array.isArray(expected) ||
      Object.getPrototypeOf(input) !== Object.getPrototypeOf(expected)) return false;
  const keys = Reflect.ownKeys(expected);
  return Reflect.ownKeys(input).length === keys.length && keys.every(key => {
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    return descriptor && Object.hasOwn(descriptor, 'value') &&
      descriptor.enumerable === (key !== 'length') && matches(descriptor.value, expected[key]);
  });
}

// One invented completed, acknowledged, single-batch case. Shapes from
// managed/auditor.ts: AuditReceipt and InvestigationPage. Neither is authority.
function completed(gaps, failure, issued) {
  const record = {
    grant: randomUUID(), issued, revoked: false, attempts: 1, authorized: [issued + 1],
    scope: { ...pair, kinds: ['failure'], upper: 12, start: 0, end: issued, expires: issued + duration },
    investigation: { range: 'whole', lower: 0, extended: false, batches: 1,
      scanned: 3, gaps, completed: issued + 2 },
  };
  const page = { upper: 12, more: false, scanned: 3, gaps, summary: '{}',
    events: failure ? [{ kind: 'failure', at: issued - 10, entry: 11 }] : [] };
  return { owner: binding.owner, record, page };
}

export function createFixture(options = {}) {
  const cases = [{}, { gaps: true }, { gaps: false }, { failure: true }, { failure: false },
    { gaps: true, failure: true }, { gaps: false, failure: true },
    { gaps: true, failure: false }, { gaps: false, failure: false }];
  const selected = cases.find(sample => matches(options, sample));
  if (!selected) throw Error('Invalid synthetic case');
  const { gaps = false, failure = true } = selected;
  const owner = Object.freeze({}); // identity by reference; separate from all request fields
  // One fixture is one authorization generation. Latch transitions at the
  // point of mutation, including changes restored between two reads.
  const live = new Proxy({ ...binding }, {
    set(target, key, value) {
      if (!Object.hasOwn(binding, key) || value !== binding[key]) revoke(owner);
      return Reflect.set(target, key, value);
    },
    deleteProperty(target, key) { revoke(owner); return Reflect.deleteProperty(target, key); },
    defineProperty(target, key, desc) { revoke(owner); return Reflect.defineProperty(target, key, desc); },
    setPrototypeOf() { revoke(owner); return false; },
  });
  let now = start;
  let revoked = false;
  let standing = false;
  let pending;
  let rejectWrite = false;
  let beforeRelease;
  const rows = [];
  const links = new Map();
  const reports = new Map();
  const trusted = new Map();
  const stored = new Map();
  const valid = id => trusted.has(id) && same(stored.get(id), trusted.get(id));
  const current = who => !revoked && who === owner && now < expires && same(live, binding) &&
    rows.every(row => !row.request || valid(row.request));

  // Model an append followed by a last synchronous check. Count authorizations,
  // not delivery. Full or unavailable history must not silently drop an access.
  function release(who, action, id, result) {
    if (!current(who) || rejectWrite || rows.length >= limit) return null;
    rows.push({ action, at: now, ...(id ? { request: id } : {}) });
    const barrier = beforeRelease;
    beforeRelease = undefined;
    barrier?.();
    if (!current(who)) return null;
    return result;
  }

  function request(who, plan, mode = 'once') {
    if (!current(who) || pending || rows.length >= limit || !matches(plan, scope)) return null;
    if (mode !== 'once' && !(mode === 'standing' && standing)) return null;
    // The explicit one-shot request includes approval. Standing never creates a request.
    const ticket = Object.freeze({ id: randomUUID(), mode });
    if (!current(who)) return null;
    pending = ticket;
    return ticket;
  }

  function use(who, ticket) {
    if (!pending || who !== owner || ticket !== pending) return null;
    pending = undefined; // burn even on uncertainty; never retry the same owner request
    if (!current(who) || (ticket.mode === 'standing' && !standing)) return null;
    const { id } = ticket;
    const expected = completed(gaps, failure, now);
    now = expected.record.investigation.completed + 1;
    trusted.set(id, expected);
    stored.set(id, structuredClone(expected));
    const { page } = stored.get(id);
    const evidence = Object.freeze(page.events.map(() => randomUUID()));
    const report = Object.freeze({ reportId: randomUUID(), status: page.gaps ? 'incomplete' : 'observed', scanned: page.scanned,
      failures: evidence.length, gaps: page.gaps, evidence,
      nextAction: page.gaps ? 'review-coverage' : evidence.length ? 'review-evidence' : 'no-action' });
    const released = release(who, 'report', id, report);
    if (released) {
      reports.set(id, report);
      evidence.forEach((key, index) => links.set(key, { id, index }));
    } else if (!rows.some(row => row.request === id)) {
      trusted.delete(id);
      stored.delete(id);
    }
    return released;
  }

  function verify(who, copy) {
    if (!current(who)) return null;
    for (const [id, report] of reports) {
      if (matches(copy, report)) return release(who, 'verify', id, report);
    }
    return null;
  }

  function evidence(who, key) {
    if (!current(who)) return null;
    const link = links.get(key);
    if (!link || !valid(link.id)) return null;
    const { kind, at } = stored.get(link.id).page.events[link.index];
    return release(who, 'evidence', link.id, { kind, at });
  }

  function history(who) {
    if (!current(who)) return null;
    return release(who, 'history', undefined, structuredClone(rows));
  }

  function revoke(who) {
    if (who !== owner) return false;
    revoked = true;
    pending = undefined;
    standing = false;
    return true;
  }

  // Keep the synthetic host controls separate from the read interface. No caller
  // supplies a receipt or a page. Faults change copies, not the expected binding.
  const harness = {
    live, expire() { now = expires; }, failWrites() { rejectWrite = true; },
    beforeRelease(fn) { beforeRelease = fn; },
    sample() { return completed(gaps, failure, now); },
    corrupt(id, change) {
      const copy = structuredClone(stored.get(id));
      change(copy);
      stored.set(id, structuredClone(copy));
    },
  };
  return { owner, scope, request, use, verify, evidence, history, revoke, harness,
    approveStanding(who, plan) {
      if (who !== owner || !matches(plan, scope) || !current(who)) return false;
      standing = true;
      return true;
    } };
}
