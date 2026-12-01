import { AssistantEntry, ToolResultEntry } from '@earendil-works/pi-durable';
import { toolTranscript } from './tool-transcript.mjs';
import { LIVE_TOOL_STATUSES, liveOutput } from './live-tool-output.mjs';
import { MAX_TOOL_DIAGNOSTICS, MAX_TURN_TOOLS } from './view-limits.mjs';

// Project only the current tool round. Read timing from the same transaction as the live slots so the start belongs to
// the call that produced the output; do not use the enclosing turn's start time as a substitute.
export async function toolActivity(tx, live, redact) {
  const slots = (live.tools ?? []).slice(0, MAX_TURN_TOOLS);
  if (!slots.length) return undefined;
  const records = await Promise.all(slots.map(slot => slot.taskId === undefined ? undefined : tx.task(slot.taskId)));
  const input = records.find(record => record?.input?.kind === 'model')?.input;
  const assistant = input ? await tx.entry(AssistantEntry, input.assistant) : undefined;
  const byCall = new Map();
  if (assistant) {
    const results = await Promise.all(slots.map(slot => slot.entry === undefined ? undefined : tx.entry(ToolResultEntry, slot.entry)));
    toolTranscript([assistant, ...results.filter(Boolean)], redact, {
      onCall(_entry, tool, callId) { byCall.set(callId, tool); },
      // The pending web turn does not yet have durable image references.
      imageFor: () => undefined,
    });
  }
  const tools = slots.map((slot, position) => {
    const committed = byCall.get(slot.callId);
    if (slot.status === 'done' && committed && committed.status !== 'pending') {
      return { ...committed, ...liveOutput(committed) };
    }
    const status = LIVE_TOOL_STATUSES.has(slot.status) ? slot.status : 'pending';
    const tool = { name: redact(slot.name).slice(0, 64), status, ...liveOutput(slot, redact) };
    const start = records[position]?.startedAt;
    if (status === 'running' && Number.isSafeInteger(start) && start > 0) tool.startedAt = start;
    if (committed?.args) tool.args = committed.args;
    const diagnostics = Array.isArray(slot.diagnostics) ? slot.diagnostics.slice(0, MAX_TOOL_DIAGNOSTICS).flatMap(each => {
      const message = typeof each?.message === 'string' ? redact(each.message).slice(0, 500) : '';
      if (!message) return [];
      const severity = ['info', 'warn', 'error'].includes(each.severity) ? each.severity : 'info';
      return [{ severity, code: redact(String(each.code ?? '')).slice(0, 64), message }];
    }) : [];
    if (diagnostics.length) tool.diagnostics = diagnostics;
    return tool;
  });
  return {
    tools,
    ...(Number.isSafeInteger(live.run?.turns) && { turns: live.run.turns }),
    ...(Number.isSafeInteger(live.generation?.attempt) && { attempt: live.generation.attempt }),
  };
}
