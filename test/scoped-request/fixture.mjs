// A single private, synthetic pair. No adapter, work submission or content source.
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';

const start = 1_800_000_000_000;
const duration = 15 * 60_000;
const expires = start + duration;
const pair = Object.freeze({ agent: 'fixture-auditor', source: 'grid-a', operator: 'fixture-target',
  target: 'grid-b', conversation: '1' });
const scope = Object.freeze({ ...pair, range: 'whole', kinds: Object.freeze(['failure']), extended: false });
const binding = Object.freeze({ ...pair, owner: 'fixture-owner', signIn: 'fixture-sign-in', role: 'owner',
  auditorRole: 'Auditor', privateAuditor: true, privateTarget: true, exclusive: true, editable: true });
export const limit = 16;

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

export function createFixture({ gaps = false, failure = true } = {}) {
  if (typeof gaps !== 'boolean' || typeof failure !== 'boolean') throw Error('Invalid synthetic case');
  const owner = Object.freeze({}); // identity by reference; separate from all request fields
  const live = { ...binding };
  let now = start;
  let revoked = false;
  let standing = false;
  let pending;
  let rejectWrite = false;
  let beforeRelease;
  const rows = [];
  const links = new Map();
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
    if (!current(who) || pending || rows.length >= limit || !same(plan, scope)) return null;
    if (mode !== 'once' && !(mode === 'standing' && standing)) return null;
    // The explicit one-shot request includes approval. Standing never creates a request.
    const ticket = Object.freeze({ id: randomUUID(), mode });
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
    const evidence = page.events.map(() => randomUUID());
    const report = { status: page.gaps ? 'incomplete' : 'observed', scanned: page.scanned,
      failures: evidence.length, gaps: page.gaps, evidence,
      nextAction: page.gaps ? 'review-coverage' : evidence.length ? 'review-evidence' : 'no-action' };
    const released = release(who, 'report', id, report);
    if (released) evidence.forEach((key, index) => links.set(key, { id, index }));
    else if (!rows.some(row => row.request === id)) {
      trusted.delete(id);
      stored.delete(id);
    }
    return released;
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
  return { owner, scope, request, use, evidence, history, revoke, harness,
    approveStanding(who, plan) {
      if (!current(who) || !same(plan, scope)) return false;
      standing = true;
      return true;
    } };
}
