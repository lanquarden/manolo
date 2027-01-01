import { INPUT_ENTRY as inventoryInput } from '@earendil-works/pi-roam/v1/harness';
import type { Event } from './auditor.ts';

// Trusted projection only. Never inspect content, tool arguments, data or error text.
// This mirrors v1 project without importing its caller. Task links require separate proof.
const inventoryTools = new Set([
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
const inventoryStops = new Set(['pending', 'stop', 'length', 'toolUse', 'error', 'aborted', 'deferred']);
function inventoryRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function inventoryNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function inventory(
  items: unknown[],
  scope: {
    conversation: string;
    start: number;
    end: number;
    kinds: readonly string[];
  },
): { events: Event[]; gaps: boolean } {
  const events: Event[] = [];
  if (
    !inventoryNumber(scope.start) ||
    !inventoryNumber(scope.end) ||
    scope.start >= scope.end ||
    !Array.isArray(scope.kinds)
  )
    return { events, gaps: true };
  let gaps = false;
  for (const row of items) {
    if (
      !inventoryRecord(row) ||
      !inventoryNumber(row.id) ||
      !row.id ||
      !inventoryNumber(row.conversationId) ||
      !row.conversationId ||
      String(row.conversationId) !== scope.conversation ||
      !Array.isArray(row.model) ||
      row.model.length !== 1 ||
      !inventoryRecord(row.model[0]) ||
      !inventoryNumber(row.model[0].timestamp)
    ) {
      gaps = true;
      continue;
    }
    const entry = row.id;
    const message = row.model[0];
    const at = message.timestamp as Event['at'];
    if (at < scope.start || at >= scope.end) continue;
    const emit = (kind: Event['kind'], fields: Pick<Event, 'tool' | 'tokens' | 'anchor'> = {}) => {
      if (scope.kinds.includes(kind)) events.push({ kind, entry, at, ...fields });
    };
    if (message.role === 'user') {
      if (row.kind === 'pi.compaction') emit('compaction');
      else if (row.kind === 'pi.reset') emit('handoff');
      else if (row.kind === inventoryInput) emit('anchor', { anchor: 'input' });
      else if (row.kind === 'pi.user') emit('anchor', { anchor: 'continuation' });
      else gaps = true;
    } else if (row.kind === 'pi.assistant' && message.role === 'assistant') {
      emit('anchor', { anchor: 'assistant' });
      const tokens = inventoryRecord(message.usage) && message.usage.totalTokens;
      if (inventoryNumber(tokens)) emit('usage', { tokens });
      else if (scope.kinds.includes('usage')) gaps = true;
      if (message.stopReason === 'error' || message.stopReason === 'aborted') emit('failure');
      else if (
        scope.kinds.includes('failure') &&
        (typeof message.stopReason !== 'string' || !inventoryStops.has(message.stopReason))
      )
        gaps = true;
    } else if (row.kind === 'pi.tool-result' && message.role === 'toolResult') {
      const tool = message.toolName;
      if (typeof tool === 'string' && inventoryTools.has(tool)) emit('tool', { tool });
      else if (scope.kinds.includes('tool')) gaps = true;
      if (message.isError === true) emit('failure');
      else if (scope.kinds.includes('failure') && message.isError !== false) gaps = true;
    } else if (row.kind !== 'pi.system' || message.role !== 'system') gaps = true;
  }
  return { events, gaps };
}
