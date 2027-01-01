// Offline recovery contract and limitations: ../../../test/lead-window/recovery.md
import { createHash } from 'node:crypto';
import { isDeepStrictEqual, types } from 'node:util';
import type { ContextView, Message } from '@earendil-works/pi-roam/v1/worker';

// A boundary is the Durable run's first entry, never a guess from a message role.
// IDs only; the conversation remains the sole source of every message.
export type Window = {
  starts: number[];
  inputs: number[];
  assignments: number[];
  recoverySession?: string;
  recoveryConversation?: number;
  refusalCount?: number;
  refusalDigest?: string;
};
export const emptyWindow = (): Window => ({ starts: [], inputs: [], assignments: [] });

// Host-only, synchronous and local to this module instance. Not a wire token.
export type RecoveryScope = { session: string; conversationId: number; revision: string };
export type RecoveryEvidence = RecoveryScope & {
  completed: readonly number[];
  superseded: readonly number[];
  settled: readonly number[];
  refused: readonly number[];
};
declare const marker: unique symbol;
export type Recovery = { readonly [marker]: true };
const recoveries = new WeakMap<Recovery, {
  view: ContextView; first: number; previous: Window; evidence: RecoveryEvidence;
  check: () => void; phase: 'fresh' | 'spent' | 'ready';
}>();
function requireRecovery(ok: unknown): asserts ok {
  if (!ok) throw Error('Invalid or stale Lead recovery');
}
// Durable shares message objects between contributions and the ordered view.
// Compare ordinary data and its aliases, never engine-specific serialized bytes.
// Descriptor reads reject getters before they can run. Preserve explicit undefined
// (notably view.head), signed zero, and the difference between absent/present keys.
function freezeSnapshot<T>(source: T): T {
  const copies = new Map<object, object>();
  const active = new Set<object>();
  function copy(value: unknown): unknown {
    if (value === null || value === undefined || typeof value === 'string' || typeof value === 'boolean' ||
      (typeof value === 'number' && Number.isFinite(value))) return value;
    requireRecovery(typeof value === 'object' && !types.isProxy(value) && !active.has(value));
    if (copies.has(value)) return copies.get(value);
    const array = Array.isArray(value);
    requireRecovery(Object.getPrototypeOf(value) === (array ? Array.prototype : Object.prototype));
    const keys = Reflect.ownKeys(value);
    if (array) requireRecovery(keys.length === value.length + 1);
    const result = array ? [] : {};
    active.add(value);
    copies.set(value, result);
    for (const [i, key] of keys.entries()) {
      if (array && key === 'length') continue;
      requireRecovery(typeof key === 'string' && (!array || key === String(i)));
      const field = Object.getOwnPropertyDescriptor(value, key);
      requireRecovery(field?.enumerable && Object.hasOwn(field, 'value'));
      Object.defineProperty(result, key, { value: copy(field.value), enumerable: true });
    }
    active.delete(value);
    return Object.freeze(result);
  }
  return copy(source) as T;
}

// Deep equality alone cannot distinguish a detached equal message from the
// original contribution. Require a one-to-one mapping for all shared nodes.
function sameStructure(snapshot: unknown, current: unknown) {
  const forward = new Map<object, object>();
  const reverse = new Map<object, object>();
  function matches(a: unknown, b: unknown): boolean {
    if (!a || typeof a !== 'object') return Object.is(a, b);
    if (!b || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
    if (forward.has(a) || reverse.has(b)) return forward.get(a) === b && reverse.get(b) === a;
    forward.set(a, b);
    reverse.set(b, a);
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every(k => Object.hasOwn(b, k) &&
      matches((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
  }
  return matches(snapshot, current);
}

export function recoveryMarks(view: ContextView, first: number, previous: Window,
  evidence: RecoveryEvidence, current: () => RecoveryScope): Recovery {
  const snapshot = freezeSnapshot({ view, previous, evidence });
  const { session, conversationId, revision } = snapshot.evidence;
  requireRecovery(typeof session === 'string' && session.trim() && typeof revision === 'string' && revision.trim() &&
    Number.isSafeInteger(conversationId) && conversationId > 0 && typeof current === 'function' &&
    view.entries.every(e => e.conversationId === conversationId));
  const scope = { session, conversationId, revision };
  let valid = true;
  const check = () => {
    requireRecovery(valid);
    // Any observed drift permanently invalidates this attempt, even on restore.
    valid = false;
    const live = current();
    if (types.isPromise(live)) void Promise.prototype.catch.call(live, () => {});
    requireRecovery(isDeepStrictEqual(freezeSnapshot(live), scope) &&
      sameStructure(snapshot, freezeSnapshot({ view, previous, evidence })));
    valid = true;
  };
  check();
  const key = Object.freeze({}) as Recovery;
  recoveries.set(key, { view, first, previous, evidence: snapshot.evidence, check, phase: 'fresh' });
  return key;
}

// Call synchronously at the host's final dispatch fence, not just at preparation.
export function assertRecoveryCurrent(key: Recovery) {
  const record = recoveries.get(key);
  requireRecovery(record?.phase === 'ready');
  record.check();
}

// A projection may never send half a tool exchange, even on a malformed view.
function paired(messages: readonly Message[]) {
  const pending = new Map<string, string>();
  for (const m of messages) {
    if (m.role === 'assistant') {
      if (pending.size) throw Error('Unfinished tool round');
      for (const part of m.content) {
        if (part.type !== 'toolCall') continue;
        if (!part.id || pending.has(part.id)) throw Error('Ambiguous tool call');
        pending.set(part.id, part.name);
      }
    } else if (m.role === 'toolResult') {
      if (pending.get(m.toolCallId) !== m.toolName || !pending.delete(m.toolCallId))
        throw Error('Unpaired tool result');
    }
  }
  if (pending.size) throw Error('Missing tool result');
}

export function projectWindow(
  view: ContextView,
  messages: readonly Message[],
  first: number,
  previous: Window,
  marks: { inputs: number[]; recovery?: Recovery },
  model: { contextWindow: number; maxTokens: number },
) {
  // Spend before inspecting even the first live field. A failed projection
  // must neither be retried after restoration nor authorize a dispatch.
  // Never read a capability through a getter, inherited field or proxy trap.
  requireRecovery(marks !== null && typeof marks === 'object' && !types.isProxy(marks) &&
    Object.getPrototypeOf(marks) === Object.prototype);
  const field = Object.getOwnPropertyDescriptor(marks, 'recovery');
  requireRecovery(!field || (field.enumerable && Object.hasOwn(field, 'value')));
  const key = field?.value;
  const recovery = key === undefined ? undefined : recoveries.get(key);
  if (key !== undefined) {
    requireRecovery(recovery && recovery.phase === 'fresh');
    recovery.phase = 'spent';
    requireRecovery(recovery.view === view && recovery.previous === previous && recovery.first === first);
  }
  const inputs = Object.getOwnPropertyDescriptor(marks, 'inputs');
  requireRecovery(inputs?.enumerable && Object.hasOwn(inputs, 'value'));
  const checked = freezeSnapshot(marks);
  requireRecovery(Array.isArray(checked.inputs));
  if (recovery) {
    recovery.check();
    // The provider may supply an independent, equal array. Validate that too
    // before comparing it, and read other projection arguments as plain data.
    if (messages !== view.messages) freezeSnapshot(messages);
    freezeSnapshot(model);
  }
  const { contextWindow, maxTokens } = model;
  const usable = contextWindow - maxTokens;
  if (![first, contextWindow, maxTokens, usable].every((n) => Number.isSafeInteger(n) && n > 0) || usable < 10)
    throw Error('Invalid Lead budget or run');
  if (view.entries.length !== view.contributions.length || view.head || !isDeepStrictEqual(messages, view.messages) || view.entries.some((e) => e.edits?.length))
    throw Error('Unsupported Lead context');
  if (previous.recoverySession !== undefined || previous.recoveryConversation !== undefined ||
    previous.refusalCount !== undefined || previous.refusalDigest !== undefined) {
    requireRecovery(recovery && previous.recoverySession === recovery.evidence.session &&
      previous.recoveryConversation === recovery.evidence.conversationId && previous.refusalCount !== undefined &&
      previous.refusalDigest !== undefined);
  }
  let starts = [...previous.starts];
  if (starts.some((id, i) => !Number.isSafeInteger(id) || !(id > (starts[i - 1] ?? 0) && id <= first))) throw Error('Invalid Lead cursor');
  if (starts.at(-1) !== first) starts.push(first);
  const assignments = new Set(previous.assignments);
  const assignmentCalls = new Set<number>();
  const pins = new Set([...previous.inputs, ...checked.inputs]);
  const rounds = new Set<number>();
  const validInputs = new Set<number>();
  const personal = new Set<number>();
  // Re-read the pinned view as a unit. Durable moves the system baseline and orders
  // results by call ID. Map by object identity WITHIN that view, never text or zip.
  const owners = new Map<Message, number>();
  const ids = new Set<number>();
  for (const [i, group] of view.contributions.entries()) {
    const id = view.entries[i]!.id;
    if (!Number.isSafeInteger(id) || id <= (view.entries[i - 1]?.id ?? 0)) throw Error('Bad entry order');
    ids.add(id);
    // Reconcile the entire native view, not just live.run.inputs: failed
    // attempts have no cursor commit and can include delivered returns.
    if (group.some((m) => m.role === 'user')) {
      if (!group.every((m) => m.role === 'user' && (typeof m.content === 'string'
        ? m.content.trim().length > 0
        : m.content.some((p) => p.type === 'text' && p.text.trim().length > 0))))
        throw Error('Invalid pinned input');
      pins.add(id);
      validInputs.add(id);
      // A user-role message can also be a worker return. Trust only the native
      // harness author metadata, never a sender block or request ID in text.
      const entry = view.entries[i]!;
      const data = entry.data as { author?: { kind?: string; person?: string }; harness?: unknown } | undefined;
      if (entry.kind === 'pi.harness.input' && data?.harness === undefined && data?.author?.kind === 'person' &&
        typeof data.author.person === 'string' && data.author.person.trim() && group.length === 1) personal.add(id);
    }
    for (const message of group) {
      if (owners.has(message)) throw Error('Ambiguous contribution');
      owners.set(message, id);
      if (
        message.role === 'assistant' &&
        message.content.some((part) => part.type === 'toolCall' && part.name === 'assign_task')
      ) {
        assignmentCalls.add(id);
        // If a hook missed a run, the preceding known interval is a safe
        // superset. Never guess its start from a user or assistant role.
        const start = starts.findLast((n) => n <= id);
        if (start !== undefined && !recovery) rounds.add(start);
        else if (!assignments.has(id) && !recovery) throw Error('Untracked retired assignment');
      }
    }
  }
  if (!starts.every((id) => ids.has(id)) || view.messages.length !== owners.size) throw Error('Missing contribution');
  // By default keep every assignment round even after a return. A gathered result is not
  // proof that all parallel work was delivered. Never infer settlement from text.
  let run = 0;
  for (const id of ids) {
    while (run + 1 < starts.length && starts[run + 1]! <= id) run++;
    if (id >= starts[0]! && rounds.has(starts[run]!)) assignments.add(id);
  }
  for (const id of pins) if (!validInputs.has(id)) throw Error('Missing pinned input');
  for (const id of assignments) if (!ids.has(id)) throw Error('Missing assignment entry');
  const refused = new Set<number>();
  const incomplete = new Set<number>();
  const refusalHash = (ids: number[]) => createHash('sha256').update(JSON.stringify(ids)).digest('hex');
  if (recovery) {
    const { completed, superseded, settled, refused: rejected } = recovery.evidence;
    for (const list of [completed, superseded, settled, rejected]) {
      requireRecovery(Array.isArray(list) && list.length === new Set(list).size &&
        list.every(id => Number.isSafeInteger(id) && ids.has(id) && id < first));
    }
    const closed = new Set(completed);
    const boundaries = [...new Set([...completed, ...starts])].sort((a, b) => a - b);
    // Completed starts can recover boundaries missed by a prior failed hook.
    // Use them for charging and cutting too, but never resurrect retired runs.
    const floor = starts[0]!;
    starts = boundaries.filter(id => id >= floor);
    const runOf = new Map<number, number>();
    let index = 0;
    for (const id of ids) {
      while (index + 1 < boundaries.length && boundaries[index + 1]! <= id) index++;
      if (id >= boundaries[0]!) runOf.set(id, boundaries[index]!);
    }
    for (const id of starts) if (!closed.has(id)) incomplete.add(id);
    for (const id of [...superseded, ...rejected]) {
      requireRecovery(validInputs.has(id) && closed.has(runOf.get(id)!) && pins.delete(id));
    }
    // Refusals are append-only in commitment order. Losing a receipt must
    // never cause an earlier rejected turn to reappear on a later send.
    if (previous.refusalCount !== undefined || previous.refusalDigest !== undefined) {
      const count = previous.refusalCount;
      requireRecovery(count !== undefined && Number.isSafeInteger(count) && count >= 0 && count <= rejected.length &&
        previous.refusalDigest === refusalHash(rejected.slice(0, count)));
    }
    for (const id of rejected) {
      requireRecovery(personal.has(id) && closed.has(id));
      refused.add(id);
    }
    const resolved = new Set(settled);
    for (const id of resolved) requireRecovery(assignmentCalls.has(id) && closed.has(runOf.get(id)!));
    // Settlement of one assistant entry does not settle a second assignment
    // in the same interval. Never use a returned message as evidence of either.
    const open = new Set<number>();
    for (const id of assignmentCalls) {
      const start = runOf.get(id);
      requireRecovery(start !== undefined);
      if (!resolved.has(id)) open.add(start);
    }
    for (const [id, start] of runOf) {
      if (open.has(start)) assignments.add(id);
      else if (closed.has(start)) assignments.delete(id);
    }
    for (const id of refused) requireRecovery(!assignments.has(id));
    paired(view.messages);
  }
  const state: Window = { starts, inputs: [...pins], assignments: [...assignments] };
  if (recovery) {
    state.recoverySession = recovery.evidence.session;
    state.recoveryConversation = recovery.evidence.conversationId;
    state.refusalCount = refused.size;
    state.refusalDigest = refusalHash([...refused]);
  }
  let bytes = 1;
  const weights = new Map<number, number>();
  let index = 0;
  const rows = view.messages.map((message) => {
    const id = owners.get(message);
    if (!id) throw Error('Unowned contribution');
    owners.delete(message);
    if (message.role !== 'system') {
      if (id < starts[0]! && !previous.starts.length) throw Error('Enable only on a fresh Lead');
      while (index + 1 < starts.length && starts[index + 1]! <= id) index++;
      if (id < starts[index]! && index > 0) throw Error('Cross-run ordering');
    }
    const pinned =
      message.role === 'system' ||
      (message.role === 'user' && pins.has(id)) ||
      assignments.has(id);
    // A definitive rejection is never replayed, even below the watermark.
    const start = refused.has(id) ? 0 : pinned ? Infinity : id < starts[0]! ? 0 : starts[index]!;
    if (start >= starts[0]!) {
      const weight = Buffer.byteLength(JSON.stringify(message)) + 1;
      bytes += weight;
      weights.set(start, (weights.get(start) ?? 0) + weight);
    }
    return { start, message };
  });
  const high = Math.floor(usable / 2),
    low = Math.floor(usable / 10);
  const before = Math.ceil(bytes / 4);
  let cut = 0;
  if (before >= high) {
    while (cut < starts.length - 1 && !incomplete.has(starts[cut]!) && Math.ceil(bytes / 4) > low) bytes -= weights.get(starts[cut++]!) ?? 0;
  }
  state.starts = starts.slice(cut);
  const kept = rows.filter((r) => r.start >= state.starts[0]!).map((r) => r.message);
  paired(kept);
  const after = Math.ceil(bytes / 4);
  const plan = { state, before, after, high, low, overflow: after > usable, messages: kept };
  if (recovery) {
    recovery.check();
    const check = recovery.check;
    const payload = freezeSnapshot(plan);
    recovery.check = () => {
      recovery.phase = 'spent';
      check();
      requireRecovery(sameStructure(payload, freezeSnapshot(plan)));
      recovery.phase = 'ready';
    };
    recovery.phase = 'ready';
  }
  return plan;
}
