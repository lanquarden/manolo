import { AssistantEntry, CompactionEntry, ToolResultEntry, UserEntry } from '@earendil-works/pi-durable';
import { stepUsage } from './model-usage.mjs';
import { retainedRefusal } from './refusals.mjs';
import {
  MAX_TURN_TOOLS, MAX_TOOL_DIAGNOSTICS, MAX_TOOL_IMAGES, MAX_TOOL_IMAGE_BASE64, MAX_TURN_IMAGE_BASE64, TOOL_IMAGE_TYPE,
} from './view-limits.mjs';

const MAX_TOOL_ARGS = 2000;
const MAX_TOOL_OUTPUT = 6000;
const MAX_TOOL_DIFF = 6000;

// Some tool arguments are payloads rather than prose. The Inbox item's Markdown body is the one that exists today: a Task
// child sends it once, the ledger stores it, and it is read back only through the owner- and Task-scoped body route. Every
// other projection of that call - the live tool activity of a running Task, a settled turn's tool list, a Task's execution
// history - is a routine read an owner opens without asking for the prose, so it must not carry the text. The payload is
// projected out *before* serialization, by argument name, so not even a truncated or JSON-escaped copy can smuggle a line of
// Markdown or a workspace path into one of those reads; the call stays visible, with a note saying where it lives.
export const PAYLOAD_ARGUMENTS = Object.freeze(['body']);
export const OMITTED_PAYLOAD_ARGUMENT = '[stored with the Inbox item; open it there]';
// The tools that accept a payload argument. A call of one of them counts as payload-bearing even when its arguments cannot
// be read at all - a provider that could not parse them leaves no object for PAYLOAD_ARGUMENTS to find - because that is
// exactly the call whose rejection the harness quotes in full.
export const PAYLOAD_TOOLS = Object.freeze(['post_inbox']);
// What a refused payload call projects instead of its own text and diagnostics. Fixed, bounded, and derived from nothing the
// caller wrote: a rejection is exactly where the raw call is most likely to be repeated, and an owner's routine read must
// not be the place it is repeated.
export const REFUSED_PAYLOAD_DETAIL = '[refused; its result and diagnostics are not repeated here]';
const payloadArguments = new Set(PAYLOAD_ARGUMENTS);
const payloadTools = new Set(PAYLOAD_TOOLS);
const isObject = value => typeof value === 'object' && value !== null && !Array.isArray(value);

// Whether a call can carry a payload. By argument, so another tool that happens to take a `body` is covered and every tool
// that does not is untouched. A post_inbox refusal always fails closed: invalid arguments may carry prose under a
// removed or invented key, and the harness may repeat those arguments in its diagnostics.
export function carriesPayload(name, arguments_, argumentsError) {
  if (isObject(arguments_)) {
    return payloadTools.has(name) || Object.keys(arguments_).some(key => payloadArguments.has(key));
  }
  return argumentsError !== undefined || payloadTools.has(name);
}

// The argument text one projection carries. A payload-bearing key is replaced by one fixed note, not emptied and not
// summarised: a summary would still be text the child chose, and the item already carries the reference a reader needs.
function argumentText(name, arguments_, redact) {
  const raw = arguments_ ?? {};
  const inbox = payloadTools.has(name);
  const projected = isObject(raw)
    ? Object.fromEntries(Object.entries(raw)
      .filter(([key]) => !inbox || key === 'kind' || key === 'title' || payloadArguments.has(key))
      .map(([key, value]) => [key, payloadArguments.has(key) ? OMITTED_PAYLOAD_ARGUMENT : value]))
    : inbox ? {} : raw;
  return clip(redact(JSON.stringify(projected)), MAX_TOOL_ARGS);
}

export function validToolImage(block) {
  return block?.type === 'image' && TOOL_IMAGE_TYPE.test(block.mimeType) && typeof block.data === 'string' &&
    block.data.length <= MAX_TOOL_IMAGE_BASE64 && /^[A-Za-z0-9+/]+={0,2}$/.test(block.data);
}

export function clip(text, limit) {
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

// The refusal a refused call retained, if it retained one, and only from the evidence that binds it to *that* call. Two
// identities must agree before anything is read - the call's own name and the name Pi stored on its result, which is written
// from the call - and then `src/refusals.mjs` decides: a whole contract, recorded as this tool's own `error` diagnostic on
// the code its raising path uses, carrying a rule this tool actually writes. A diagnostic another tool recorded, a forged
// message on an unoffered call, a malformed or unbindable record: none of them is a refusal, so the row keeps the generic
// error it already had instead of publishing somebody else's facts.
function callRefusal(callName, message, diagnostics, redact) {
  if (typeof callName !== 'string' || message.toolName !== callName) return undefined;
  for (const diagnostic of diagnostics) {
    if (diagnostic?.severity !== 'error' || typeof diagnostic.code !== 'string') continue;
    if (typeof diagnostic.message !== 'string' || !diagnostic.message.startsWith('{')) continue;
    const facts = retainedRefusal(diagnostic.message, { tool: callName, code: diagnostic.code, redact });
    if (facts) return facts;
  }
  return undefined;
}

// Tool calls and results for one turn, as the browser transcript shows them. Entries are immutable, so this is a read,
// never a replay. Every string is redacted with the worker's secrets before it leaves the process.
//
// `refusals` asks for the one thing only the retained Task detail shows: a refused call's own `src/refusals.mjs` contract,
// read back from the error the harness recorded for it. The live tool row and the Chat transcript keep the shape they had,
// because neither is a settled record an owner reopens later.
export function toolTranscript(entries, redact, { onCall, imageFor, maxTools = MAX_TURN_TOOLS, refusals = false } = {}) {
  const tools = [];
  const byCall = new Map();
  const callNames = new Map();
  const payloadCalls = new Set();
  let imageBudget = MAX_TURN_IMAGE_BASE64;
  for (const entry of entries) {
    const message = entry.model?.[0];
    if (AssistantEntry.is(entry)) {
      for (const block of message?.content ?? []) {
        if (block.type !== 'toolCall' || tools.length >= maxTools) continue;
        const tool = { name: clip(redact(block.name), 64), status: 'pending', args: argumentText(block.name, block.arguments, redact) };
        tools.push(tool);
        onCall?.(entry, tool, block.id);
        byCall.set(block.id, tool);
        callNames.set(block.id, block.name);
        if (carriesPayload(block.name, block.arguments, block.argumentsError)) payloadCalls.add(block.id);
      }
      continue;
    }
    if (!ToolResultEntry.is(entry) || message?.role !== 'toolResult') continue;
    const tool = byCall.get(message.toolCallId);
    if (!tool) continue;
    tool.status = message.isError ? 'error' : 'ok';
    // The timing of a call is not something the caller wrote, so a refused row keeps it.
    if (Number.isFinite(message.durationMs)) tool.durationMs = Math.round(message.durationMs);
    const text = message.content.filter(block => block.type === 'text').map(block => block.text).join('\n');
    // A refused payload call keeps its row and its error state, and carries nothing else. The harness persists an
    // `invalid_arguments` diagnostic that quotes the whole call, and a record written before that was closed still holds
    // it, so this is decided here, on every read, for both: neither the result text nor its diagnostics, diff or images are
    // projected. The rule the call broke is still in the Task's own tool result, where the model reads it - and a refused
    // body is exactly where a refusal contract must not be read back either.
    if (message.isError && payloadCalls.has(message.toolCallId)) {
      tool.output = REFUSED_PAYLOAD_DETAIL;
      continue;
    }
    // A retained refusal is projected as the facts it persisted, never as the text that carried them. Pi writes the contract
    // into the result's rendered message and into its own `invalid_arguments`/`tool_error` diagnostic, so a row that kept both
    // would repeat the model's JSON twice and call it an owner's evidence. The projection is validated, redacted and bounded
    // by `src/refusals.mjs`, read from the diagnostic (this worker's own decision, never a tool's printed output); a row that
    // is not exactly one of our contracts keeps today's text and diagnostics.
    const structured = Array.isArray(entry.data?.diagnostics) ? entry.data.diagnostics : [];
    const refusal = refusals && message.isError ? callRefusal(callNames.get(message.toolCallId), message, structured, redact) : undefined;
    if (refusal) {
      tool.refusal = refusal;
      continue;
    }
    if (text) tool.output = clip(redact(text), MAX_TOOL_OUTPUT);
    const details = message.details;
    const diff = typeof details?.patch === 'string' ? details.patch : typeof details?.diff === 'string' ? details.diff : undefined;
    if (diff) tool.diff = clip(redact(diff), MAX_TOOL_DIFF);
    const diagnostics = structured.slice(0, MAX_TOOL_DIAGNOSTICS).flatMap(each => {
      const message = typeof each?.message === 'string' ? clip(redact(each.message), 500) : '';
      if (!message) return [];
      const severity = ['info', 'warn', 'error'].includes(each.severity) ? each.severity : 'info';
      return [{ severity, code: clip(redact(String(each.code ?? '')), 64), message }];
    });
    if (diagnostics.length) tool.diagnostics = diagnostics;
    for (const [index, block] of message.content.entries()) {
      if (block.type !== 'image' || !validToolImage(block) || block.data.length > imageBudget) continue;
      const image = imageFor ? imageFor(entry, index, block) : { mimeType: block.mimeType, data: block.data };
      if (!image) continue;
      imageBudget -= block.data.length;
      (tool.images ??= []).push(image);
      if (tool.images.length >= MAX_TOOL_IMAGES) break;
    }
  }
  return tools;
}

// Project raw Pi history, not the context view: compaction changes what the model sees, not what an owner can review.
export function conversationTranscript(page, redact) {
  const entries = [...page.items].reverse();
  const tools = new Map();
  const maxTools = 100;
  toolTranscript(entries, redact, {
    maxTools,
    // This is the Task detail's own read - the retained transcript of one execution, behind the worker's owner and Task
    // scope checks - so it is the one projection that publishes a refused call's retained facts.
    refusals: true,
    onCall(entry, tool) {
      if (!tools.has(entry.id)) tools.set(entry.id, []);
      tools.get(entry.id).push(tool);
    },
    imageFor(entry, index, block) {
      return { mimeType: block.mimeType, entryId: entry.id, index };
    },
  });
  const rows = entries.flatMap(entry => {
    if (CompactionEntry.is(entry)) return [{ entryId: entry.id, role: 'event', text: 'Model context compacted.' }];
    const role = UserEntry.is(entry) ? 'user' : AssistantEntry.is(entry) ? 'assistant' : undefined;
    if (!role) return [];
    const message = entry.model?.[0];
    if (message?.role !== role) return [];
    const raw = typeof message.content === 'string' ? message.content
      : message.content.filter(block => block.type === 'text').map(block => block.text).join(role === 'user' ? '\n' : '');
    const text = clip(redact(raw || (message.stopReason === 'error' ? message.errorMessage ?? 'Model request failed.' : '')), 16000);
    const calls = tools.get(entry.id);
    const step = stepUsage(message, redact);
    return text || calls?.length || step ? [{ entryId: entry.id, role, text, ...(calls?.length && { tools: calls }), ...(step && { step }) }] : [];
  });
  // Leave headroom under the relay's wire cap even for strings that expand in UTF-8 or when JSON-escaped.
  let bytes = 0;
  let start = rows.length;
  while (start > 0 && start > rows.length - 100) {
    bytes += Buffer.byteLength(JSON.stringify(rows[start - 1])) + 1;
    if (bytes > 768 * 1024) break;
    start--;
  }
  const omittedTools = entries.reduce((count, entry) => count + (AssistantEntry.is(entry)
    ? (entry.model?.[0]?.content ?? []).filter(block => block.type === 'toolCall').length : 0), 0) > maxTools;
  return { entries: rows.slice(start), truncated: Boolean(page.next || start > 0 || omittedTools) };
}
