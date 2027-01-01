import { INPUT_ENTRY } from '@earendil-works/pi-roam/v1/harness';
import type { Scope, Event } from './auditor.ts';

// Native entries have no envelope time. Never substitute a neighbouring entry,
// a task time or the read time for a missing message timestamp.
export function inWindow(scope: Scope, at: number): at is Event['at'] {
  return Number.isSafeInteger(at) && at >= scope.start && at < scope.end;
}
const known = new Set([
  'read',
  'write',
  'edit',
  'bash',
  'codemode',
  'assign_task',
  'message_agent',
  'report_status',
  'ask_person',
  'handoff',
]);
export function project(scope: Scope, items: unknown[], coverage = { gaps: false }) {
  const events: Event[] = [];
  for (const row of items) {
    const { id, conversationId, kind, model } = row as {
      id: number;
      conversationId: number;
      kind: string;
      model?: {
        role: string;
        timestamp: number;
        usage?: { totalTokens: number };
        stopReason?: string;
        toolName?: string;
        isError?: boolean;
      }[];
    };
    if (
      !Number.isSafeInteger(id) ||
      id < 1 ||
      String(conversationId) !== scope.conversation ||
      model?.length !== 1 ||
      !Number.isSafeInteger(model[0]?.timestamp)
    ) {
      coverage.gaps = true;
      continue;
    }
    const m = model[0]!;
    const at = m.timestamp;
    if (!inWindow(scope, at)) continue;
    const emit = (event: Event['kind'], fields: Pick<Event, 'tool' | 'tokens' | 'anchor'> = {}) => {
      if (scope.kinds.includes(event)) events.push({ entry: id, kind: event, at, ...fields });
    };
    if (m.role === 'user') {
      if (kind === 'pi.compaction') emit('compaction');
      if (kind === 'pi.reset') emit('handoff');
      if (kind === INPUT_ENTRY) emit('anchor', { anchor: 'input' });
      if (kind === 'pi.user') emit('anchor', { anchor: 'continuation' });
    }
    if (m.role === 'assistant' && kind === 'pi.assistant') {
      emit('anchor', { anchor: 'assistant' });
      const tokens = m.usage?.totalTokens;
      if (tokens !== undefined && Number.isSafeInteger(tokens) && tokens >= 0) emit('usage', { tokens });
      if (m.stopReason === 'error' || m.stopReason === 'aborted') emit('failure');
    }
    if (m.role === 'toolResult' && kind === 'pi.tool-result') {
      if (m.toolName && known.has(m.toolName)) emit('tool', { tool: m.toolName });
      if (m.isError === true) emit('failure');
    }
  }
  return events;
}

// Cap historical work at four native pages per call, six calls per grant.
// A negative result is never a statement about earlier or untimed history.
export async function scan(
  scope: Scope,
  page: number,
  before: number | undefined,
  read: (before: number | undefined) => Promise<{ items: unknown[]; more: boolean }>,
) {
  const coverage = { gaps: false };
  const events: Event[] = [];
  let pending = false;
  for (let n = 0; n < (scope.historical ? 4 : 1); n++) {
    const result = await read(before);
    const ids = result.items.map((row) => (row as { id: number }).id);
    if (ids.some((id) => !Number.isSafeInteger(id) || id < 1 || (before !== undefined && id >= before)))
      throw Error('Invalid audit cursor');
    events.push(...project(scope, result.items, coverage));
    pending = result.more;
    if (!pending) break;
    before = Math.min(...ids);
    if (!Number.isSafeInteger(before) || before <= 1) {
      coverage.gaps = true;
      break;
    }
    if (events.length) break;
  }
  const more = pending && page < 6 && before !== undefined && Number.isSafeInteger(before) && before > 1;
  return { events, before, more, truncated: pending && !more, gaps: coverage.gaps };
}
