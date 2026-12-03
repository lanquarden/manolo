import { AssistantEntry, ToolResultEntry } from '@earendil-works/pi-durable';
import { classifyGenerationFailure } from './model-retry.mjs';
import { PAYLOAD_TOOLS, REFUSED_PAYLOAD_DETAIL, toolTranscript } from './tool-transcript.mjs';
import { LIVE_TOOL_STATUSES, liveOutput } from './live-tool-output.mjs';
import { MAX_TOOL_DIAGNOSTICS, MAX_TURN_TOOLS } from './view-limits.mjs';

// The generation retry Pi persisted for this conversation (`pi.live.generation.retry`), projected so a Task or a turn can
// say why the model request is being repeated instead of looking stuck. The text is the provider's own, redacted and
// bounded here; `at` is the deadline Pi will try again at, and `kind` is what that failure was classified as, so an
// exhausted quota or a permanent failure is never presented as a transient retry.
export function generationRetry(live, redact) {
  const retry = live?.generation?.retry;
  if (!retry) return undefined;
  const text = typeof retry.error === 'string' ? retry.error : '';
  const error = text.trim() ? redact(text).slice(0, 500) : undefined;
  return {
    ...(Number.isSafeInteger(live.generation.attempt) && { attempt: live.generation.attempt }),
    ...(Number.isSafeInteger(retry.at) && retry.at > 0 && { at: retry.at }),
    ...(error && { error, kind: classifyGenerationFailure(text).kind }),
  };
}

const payloadTools = new Set(PAYLOAD_TOOLS);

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
    // A payload-carrying tool that failed is projected without its result or diagnostics, exactly as `toolTranscript`
    // projects its committed row: a running slot's diagnostics are where the harness's quoted `invalid_arguments` text
    // lands before the result entry exists. The row keeps its name and its error state.
    const refused = status === 'error' && payloadTools.has(slot.name);
    const tool = refused
      ? { name: redact(slot.name).slice(0, 64), status, output: REFUSED_PAYLOAD_DETAIL }
      : { name: redact(slot.name).slice(0, 64), status, ...liveOutput(slot, redact) };
    const start = records[position]?.startedAt;
    if (status === 'running' && Number.isSafeInteger(start) && start > 0) tool.startedAt = start;
    if (committed?.args) tool.args = committed.args;
    const diagnostics = refused ? [] : Array.isArray(slot.diagnostics) ? slot.diagnostics.slice(0, MAX_TOOL_DIAGNOSTICS).flatMap(each => {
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
