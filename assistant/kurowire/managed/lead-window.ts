import { isDeepStrictEqual } from 'node:util';
import type { ContextView, Message } from '@earendil-works/pi-roam/v1/worker';

// A boundary is the Durable run's first entry, never a guess from a message role.
// IDs only; the conversation remains the sole source of every message.
export type Window = {
  starts: number[];
  original: number;
  owner: number;
  inputs: number[];
  assignments: number[];
};
export const emptyWindow = (): Window => ({ starts: [], original: 0, owner: 0, inputs: [], assignments: [] });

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
  marks: { owners: number[]; inputs: number[] },
  model: { contextWindow: number; maxTokens: number },
) {
  const { contextWindow, maxTokens } = model;
  const usable = contextWindow - maxTokens;
  if (![first, contextWindow, maxTokens, usable].every((n) => Number.isSafeInteger(n) && n > 0) || usable < 10)
    throw Error('Invalid Lead budget or run');
  if (view.head || !isDeepStrictEqual(messages, view.messages) || view.entries.some((e) => e.edits?.length))
    throw Error('Unsupported Lead context');
  const starts = [...previous.starts];
  if (starts.some((id, i) => !(id > (starts[i - 1] ?? 0) && id <= first))) throw Error('Invalid Lead cursor');
  if (starts.at(-1) !== first) starts.push(first);
  const assignments = new Set(previous.assignments);
  const state = {
    starts,
    original: previous.original || marks.owners[0] || 0,
    owner: marks.owners.at(-1) ?? previous.owner,
    inputs: [...new Set([...previous.inputs, ...marks.inputs])],
    assignments: previous.assignments,
  };
  let assigning = false;
  // Re-read the pinned view as a unit. Durable moves the system baseline and orders
  // results by call ID. Map by object identity WITHIN that view, never text or zip.
  const owners = new Map<Message, number>();
  const ids = new Set<number>();
  for (const [i, group] of view.contributions.entries()) {
    const id = view.entries[i]!.id;
    ids.add(id);
    for (const message of group) {
      if (owners.has(message)) throw Error('Ambiguous contribution');
      owners.set(message, id);
      if (
        id >= first &&
        message.role === 'assistant' &&
        message.content.some((part) => part.type === 'toolCall' && part.name === 'assign_task')
      )
        assigning = true;
    }
  }
  if (!starts.every((id) => ids.has(id)) || view.messages.length !== owners.size) throw Error('Missing contribution');
  // Keep every assignment round even after a return. A gathered result is not
  // proof that all parallel work was delivered. Never infer settlement from text.
  if (assigning) for (const id of ids) if (id >= first) assignments.add(id);
  state.assignments = [...assignments];
  const pins = new Set([state.original, state.owner, ...state.inputs]);
  for (const id of [...pins, ...assignments]) if (id && !ids.has(id)) throw Error('Missing pinned input');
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
    const start = pinned ? Infinity : id < starts[0]! ? 0 : starts[index]!;
    if (start >= starts[0]!) {
      const weight = Buffer.byteLength(JSON.stringify(message)) + 1;
      bytes += weight;
      weights.set(start, (weights.get(start) ?? 0) + weight);
    }
    return { start, message };
  });
  const high = Math.floor(usable * 0.5),
    low = Math.floor(usable * 0.1);
  const before = Math.ceil(bytes / 4);
  let cut = 0;
  if (before >= high) {
    while (cut < starts.length - 1 && Math.ceil(bytes / 4) > low) bytes -= weights.get(starts[cut++]!) ?? 0;
  }
  state.starts = starts.slice(cut);
  const kept = rows.filter((r) => r.start >= state.starts[0]!).map((r) => r.message);
  paired(kept);
  const after = Math.ceil(bytes / 4);
  return { state, before, after, high, low, overflow: after > usable, messages: kept };
}
