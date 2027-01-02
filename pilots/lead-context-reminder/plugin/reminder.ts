import { conversationKey, INPUT_ENTRY, inputAuthor, saidParts } from '@earendil-works/pi-roam/v1/harness';
import {
  AssistantEntry, defineDoc, defineExtension, GenerationTask, hook, LiveDoc,
  type EntryRecord, type GenerationCheckpoint, type Harness, type Message,
} from '@earendil-works/pi-roam/v1/worker';
import { isDeepStrictEqual } from 'node:util';
import { leadReminderPlugin } from './plugin.ts';

const slot = ['Manolo', 'MD', 'HO'] as const;
type Binding = { lead: typeof slot[number]; session: string; main: string; owner: string; threshold: number };
const id = (value: unknown) => typeof value === 'string' && /^[\w.-]{1,128}$/.test(value);

// Operator-reviewed bindings for this private home. Never derive them from names, prompts or grid messages.
export function readBindings(raw: string | undefined): readonly Binding[] {
  if (!raw) return [];
  try {
    const values: unknown = JSON.parse(raw);
    if (!Array.isArray(values) || !values.length || values.length > slot.length) return [];
    const bindings: Binding[] = [];
    for (const value of values) {
      if (!value || Array.isArray(value) || typeof value !== 'object' ||
          Object.keys(value).some(key => !['lead', 'session', 'main', 'owner', 'threshold'].includes(key))) return [];
      const { lead, session, main, owner, threshold = 0.5 } = value;
      if (!slot.includes(lead) || !id(session) || !id(owner) || typeof main !== 'string' ||
          !/^[1-9][0-9]{0,15}$/.test(main) || !Number.isSafeInteger(Number(main)) ||
          !Number.isFinite(threshold) || threshold <= 0 || threshold >= 1 ||
          bindings.some(binding => binding.lead === lead || binding.session === session)) return [];
      bindings.push({ lead, session, main, owner, threshold });
    }
    return bindings;
  } catch { return []; } // Missing, invalid or ambiguous opt-in is off.
}

export const REMINDER = 'Continuity reminder (not a user request): On a suitable ordinary reply, give a brief checkpoint of the goal, current state, open decisions and next step. You may offer native handoff to the person; call it only if they explicitly ask. Skip this entirely if the turn is status-only, terse, format-constrained, or otherwise unsuitable.';
const Claim = defineDoc<{ head: number }>({
  kind: leadReminderPlugin.id('claim'), version: 1, scope: 'conversation', history: 'latest', fork: 'initial',
  initial: () => ({ head: -1 }), checkpointWhen: () => true,
});

// Metadata decides who spoke. Require a direct work request as well; this is not an intent classifier.
const workRequest = /^(?:please\s+)?(?:apply|build|continue|debug|draft|fix|implement|investigate|review|run|test|update|verify)\s+\S/i;
const constrained = /\b(status|progress|brief|briefly|terse|short|concise|compact|just|only|exactly|format|json|yaml|csv|bullets?|table|columns?|(?:one|single)[- ](?:line|word|sentence)|no (?:extras|tools|handoff))\b|\b(?:where (?:do things|does (?:it|this|the work)) stand|how (?:things|it|the work) (?:are|is) going|what(?:’s|'s| is) (?:next|happening))\b/i;
function ordinaryOwnerInput(entry: EntryRecord | undefined, owner: string): boolean {
  if (entry?.kind !== INPUT_ENTRY) return false;
  const author = inputAuthor(entry);
  const message = entry.model?.[0];
  if (author?.kind !== 'person' || author.person !== owner || message?.role !== 'user' ||
      typeof message.content === 'string') return false;
  const parts = saidParts(message.content, entry);
  if (parts.length !== 1 || parts[0]?.type !== 'text') return false;
  const text = parts[0].text.normalize('NFKC').trim();
  return text.length >= 16 && workRequest.test(text) && !constrained.test(text);
}

function occupancy(messages: readonly Message[], measured: number): number | undefined {
  const previous = messages[measured];
  if (previous?.role !== 'assistant' || !['stop', 'toolUse', 'length'].includes(previous.stopReason)) return;
  const { usage } = previous;
  if (![usage.input, usage.output, usage.cacheRead, usage.cacheWrite, usage.totalTokens]
    .every(value => Number.isSafeInteger(value) && value >= 0)) return;
  let tokens = usage.totalTokens || usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
  if (tokens <= 0) return;
  for (const message of messages.slice(measured + 1)) {
    // Approximation, not a tokenizer: include framing and any system/tool deltas without inspecting media bytes.
    if (typeof message.content !== 'string' && message.content.some(part => part.type === 'image')) return;
    tokens += Math.ceil(Buffer.byteLength(JSON.stringify(message)) / 3.5);
  }
  return Number.isSafeInteger(tokens) ? tokens : undefined;
}

export function reminder(binding: Binding, open: (key: string) => Harness | undefined) {
  return defineExtension({ name: leadReminderPlugin.id('reminder'), hooks: [hook(GenerationTask, {
    async beforeRequest({ messages }, api, context) {
      try {
        const conversationId = api.conversationId;
        const key = conversationKey(conversationId);
        if (key !== binding.main || context.abortSignal?.aborted) return;
        const harness = open(key);
        if (!harness) return;
        const task = await harness.getTask(api.taskId, context);
        if (task?.state.status !== 'running' || task.abortRequested || task.owner !== undefined ||
            task.conversationId !== conversationId || task.kind !== GenerationTask.definition.name) return;
        // beforeRequest does not carry the model or cutoff; the committed generation request checkpoint does.
        const request = task.state.checkpoint as GenerationCheckpoint;
        if (request?.phase !== 'request' || !Number.isSafeInteger(request.cutoff) || request.cutoff <= 0) return;
        const model = api.models.getModel(request.model.provider, request.model.modelId);
        if (!model || !Number.isSafeInteger(model.contextWindow) || model.contextWindow <= 0) return;
        const measured = messages.findLastIndex(message => message.role === 'assistant');
        const previous = messages[measured];
        if (previous?.role !== 'assistant' || previous.model !== model.id || previous.provider !== model.provider) return;
        const tokens = occupancy(messages, measured);
        if (tokens === undefined || tokens < model.contextWindow * binding.threshold) return;
        const conversation = await harness.conversation(conversationId, context);
        if (!conversation) return;
        const view = await conversation.context(context, { at: request.cutoff });
        // A preceding hook that rewrote the request can invalidate the usage or author evidence.
        if (!isDeepStrictEqual(messages, view.messages)) return;
        const head = view.head?.id ?? 0;
        const saved = await api.snapshot(Claim, conversationId, context);
        if (saved && saved.head >= head) return;
        // A tool round or hook-created continuation is not the person's answering input, even while their submission is placed.
        const answering = view.messages.findLast(message => message.role !== 'system');
        if (answering?.role !== 'user') return;
        const answeringEntry = view.entries.find((entry, index) => entry.kind === INPUT_ENTRY &&
          entry.model?.[0] === answering && view.contributions[index]?.includes(answering));
        if (!answeringEntry) return;
        // Don't reuse measurements from before the head. Wait for fresh usage.
        const current = view.messages[measured];
        if (!current || !view.entries.some((entry, index) => entry.id > head && AssistantEntry.is(entry) && entry.model?.includes(current) &&
          view.contributions[index]?.includes(current))) return;

        // The serialized reservation is at-most-once, including retries, reloads and restarts. A lost dispatch after a
        // committed reservation stays silent. Persist only the native head ID, not content, intent, usage or a run log.
        const claimed = await conversation.commit(async tx => {
          if (open(key) !== harness || context.abortSignal?.aborted) return false;
          const record = await tx.conversation(conversationId);
          if (!record || record.parent || record.owner || (await tx.latestHeadMarker(conversationId))?.id !== view.head?.id) return false;
          const { run } = await tx.doc(LiveDoc, conversationId);
          if (!run || run.taskId !== api.taskId || !run.inputs.length || run.inputs.length > 8) return false;
          let answeringIsPlaced = false;
          for (const id of run.inputs) {
            const input = await tx.submission(id);
            if (input?.type !== 'input' || input.status !== 'placed' || input.conversationId !== conversationId ||
                input.entry > request.cutoff || input.entry <= head ||
                !ordinaryOwnerInput(await tx.entry(input.entry), binding.owner)) return false;
            if (input.entry === answeringEntry.id) answeringIsPlaced = true;
          }
          if (!answeringIsPlaced || open(key) !== harness || context.abortSignal?.aborted) return false;
          const claim = await tx.doc(Claim, conversationId);
          if (!Number.isSafeInteger(claim.head) || claim.head >= head) return false;
          claim.head = head;
          return true;
        }, context);
        if (!claimed || open(key) !== harness || context.abortSignal?.aborted) return;
        return { messages: [...messages, { role: 'system', content: REMINDER, timestamp: api.now() }] };
      } catch { /* An uncertain hint never blocks stock generation. */ }
    },
  })] });
}
