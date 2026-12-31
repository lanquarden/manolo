import type { Event } from './auditor.ts';

// A descending fold over sanitized, whole-entry pages, never a transcript or a grant.
// Resume only a trusted checkpoint bound by the caller to the same scope and ceiling.
// next is the lowest scanned ID, not the lowest projected event. A terminal page can
// stop at any approved lower bound; more must describe unread scope, not grant lifetime.
type InventoryKind = Event['kind'];
export type InventoryPage = {
  before: number;
  next: number;
  scanned: number;
  more: boolean;
  gaps: boolean;
  events: readonly Event[];
};
type Boundary = 'compaction' | 'handoff';
const inventoryKinds: InventoryKind[] = [
  'anchor',
  'compaction',
  'handoff',
  'tool',
  'usage',
  'failure',
  'delegation',
  'return',
];
const recentLimit = 5;
const directNames = new Set([
  'read',
  'write',
  'edit',
  'bash',
  'assign_task',
  'message_agent',
  'report_status',
  'ask_person',
  'handoff',
]);
function counters(kinds: readonly InventoryKind[]) {
  const selected = (kind: InventoryKind): number | null => (kinds.includes(kind) ? 0 : null);
  return {
    first: null as number | null,
    last: null as number | null,
    anchors: selected('anchor'),
    compactions: selected('compaction'),
    handoffs: selected('handoff'),
    delegations: selected('delegation'),
    returns: selected('return'),
    failedReturns: selected('return'),
    cancelledReturns: selected('return'),
    directTools: selected('tool'),
    codemode: selected('tool'),
    usage: selected('usage'),
    tokens: selected('usage'),
    failures: selected('failure'),
  };
}
type Counts = ReturnType<typeof counters>;
type Era = Counts & { boundary: Boundary | null };
export type Inventory = {
  upper: number;
  before: number;
  scanned: number;
  more: boolean;
  gaps: boolean;
  kinds: InventoryKind[];
  totals: Counts;
  recent: Era[];
  oldest: Era | null;
  omittedEras: number;
  anchors: Partial<Record<InventoryKind, { first: number; last: number }>>;
};
function nonnegative(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}
export function startInventory(upper: number, kinds: readonly InventoryKind[]): Inventory {
  if (
    !nonnegative(upper) ||
    !Number.isSafeInteger(upper + 1) ||
    !kinds.length ||
    kinds.some((kind) => !inventoryKinds.includes(kind))
  )
    throw Error('Invalid inventory scope');
  return {
    upper,
    before: upper + 1,
    scanned: 0,
    more: upper > 0,
    gaps: false,
    kinds: [...new Set(kinds)],
    totals: counters(kinds),
    recent: [],
    oldest: null,
    omittedEras: 0,
    anchors: {},
  };
}

function validMetadata(event: Event) {
  if (!nonnegative(event.at)) return false;
  switch (event.kind) {
    case 'anchor':
      return event.anchor === 'input' || event.anchor === 'assistant' || event.anchor === 'continuation';
    case 'tool':
      return event.tool === 'codemode' || (typeof event.tool === 'string' && directNames.has(event.tool));
    case 'usage':
      return nonnegative(event.tokens);
    case 'delegation':
    case 'return':
      return (
        typeof event.task === 'string' &&
        /^[a-z0-9]{3,8}$/.test(event.task) &&
        (event.kind === 'delegation' ||
          event.state === 'done' ||
          event.state === 'failed' ||
          event.state === 'cancelled')
      );
    default:
      return true;
  }
}

function countEvent(counts: Counts, event: Event, entry: number, state: Inventory) {
  counts.last ??= entry;
  counts.first = entry;
  switch (event.kind) {
    case 'anchor':
      counts.anchors!++;
      break;
    case 'compaction':
      counts.compactions!++;
      break;
    case 'handoff':
      counts.handoffs!++;
      break;
    case 'delegation':
      counts.delegations!++;
      break;
    case 'return':
      counts.returns!++;
      if (event.state === 'failed') counts.failedReturns!++;
      if (event.state === 'cancelled') counts.cancelledReturns!++;
      break;
    case 'tool':
      if (event.tool === 'codemode') counts.codemode!++;
      else counts.directTools!++;
      break;
    case 'usage':
      counts.usage!++;
      if (counts.tokens !== null) {
        counts.tokens += event.tokens!;
        if (!Number.isSafeInteger(counts.tokens)) {
          counts.tokens = null;
          state.gaps = true;
        }
      }
      break;
    case 'failure':
      counts.failures!++;
      break;
  }
}

export function addInventoryPage(previous: Inventory, page: InventoryPage): Inventory {
  const { before, next, scanned, more, gaps, events } = page;
  if (
    !nonnegative(before) ||
    before > previous.upper + 1 ||
    !nonnegative(next) ||
    !next ||
    !nonnegative(scanned) ||
    typeof more !== 'boolean' ||
    typeof gaps !== 'boolean' ||
    !Array.isArray(events) ||
    (scanned ? scanned > before - next : more || next > before || events.length > 0) ||
    (more && next <= 1)
  )
    throw Error('Invalid inventory page');
  // Replaying a fully consumed range is harmless. Reject overlaps and jumps: we
  // cannot subtract an overlap from a raw count using sparse IDs or matched events.
  if (next >= previous.before && before > previous.before) return previous;
  if (before !== previous.before || (!previous.more && (scanned || more)))
    throw Error('Invalid inventory cursor');
  const state = structuredClone(previous);
  state.before = next;
  state.scanned += scanned;
  state.more = more;
  state.gaps ||= gaps;
  const entries = new Map<number, Map<string, Event>>();
  for (const event of events) {
    const entry = event?.entry;
    if (
      !nonnegative(entry) ||
      entry < next ||
      entry >= before ||
      !state.kinds.includes(event.kind) ||
      !validMetadata(event)
    ) {
      state.gaps = true;
      continue;
    }
    const group = entries.get(entry) ?? new Map<string, Event>();
    const key =
      event.kind === 'delegation' || event.kind === 'return' ? `${event.kind}:${event.task}` : event.kind;
    const seen = group.get(key);
    if (seen) {
      if (
        seen.at !== event.at ||
        seen.tokens !== event.tokens ||
        seen.tool !== event.tool ||
        seen.anchor !== event.anchor ||
        seen.state !== event.state
      )
        state.gaps = true;
    } else group.set(key, event);
    entries.set(entry, group);
  }
  if (entries.size > scanned) throw Error('Invalid inventory coverage');
  for (const [entry, group] of [...entries].sort(([a], [b]) => b - a)) {
    const era: Era =
      state.oldest && !state.oldest.boundary ? state.oldest : { ...counters(state.kinds), boundary: null };
    const replacing = !!state.oldest?.boundary;
    if (group.has('compaction') && group.has('handoff')) {
      state.gaps = true;
      continue;
    }
    for (const event of group.values()) {
      countEvent(state.totals, event, entry, state);
      countEvent(era, event, entry, state);
      const span = state.anchors[event.kind] ?? { first: entry, last: entry };
      span.first = entry;
      state.anchors[event.kind] = span;
      if (event.kind === 'handoff' || event.kind === 'compaction') era.boundary = event.kind;
    }
    // Keep the five newest closed eras and the oldest observed era. Replace
    // the latter only when an older event actually exists, even across pages.
    if (replacing) state.omittedEras++;
    if (era.boundary && state.recent.length < recentLimit) {
      state.recent.push(era);
      state.oldest = null;
    } else state.oldest = era;
  }
  return state;
}

// Counts are observed only. Null = unselected or overflow. A zero is not evidence
// of absence while incomplete; token totals are unknown without a usage sample.
export function inventorySummary(state: Inventory) {
  const { upper, before, scanned, more, gaps, totals, recent, oldest, omittedEras, anchors } = state;
  function observed<T extends Counts>(counts: T) {
    return { ...counts, tokens: counts.usage ? counts.tokens : null };
  }
  return {
    upper,
    before,
    scanned,
    more,
    gaps,
    complete: !more && !gaps,
    omittedEras,
    totals: observed(totals),
    eras: (oldest ? [...recent, oldest] : recent).map(observed),
    anchors: structuredClone(anchors),
  };
}
