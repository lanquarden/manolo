// Disposable host only. No plugin receives this policy or its start callback.
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { createAssistantMessageEventStream, fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { LiveDoc } from '@earendil-works/pi-durable';
import type { RequestPolicy } from '@earendil-works/pi-durable';
import { assertRecoveryCurrent, emptyWindow, projectWindow, recoveryMarks, type Window } from './projection.ts';

export type Target = { session: string; provider: string; scope: 'MD' | 'Home Ops' | 'Personal Brand'; endpoint: string };
type Witness = { first: number; taskId: number; requestId: string; scope: Target['scope']; session: string; revision: number };
type Evidence = { session: string; scope: Target['scope']; completed: number[]; refused: number[]; sequence: number };
const maxCompleted = 96, maxCursorArray = 256;
type Input = Parameters<RequestPolicy['prepare']>[0];
const optionsAllowed = (options: Input['options']) => options.maxRetries === 0 &&
  !['reasoning', 'deferred', 'onPayload', 'apiKey', 'headers', 'fetch'].some(key =>
    Object.hasOwn(options, key) && options[key as keyof typeof options] !== undefined);
const ceiling = 128000, reserve = 16384, maxResponse = 64 * 1024;
export const read = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8'));
export function save(path: string, value: unknown) {
  writeFileSync(path + '.new', JSON.stringify(value), { flag: 'wx', flush: true });
  renameSync(path + '.new', path);
}
const text = (value: unknown) => typeof value === 'string';
const local = /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/target$/;

export function policy(base: string, target: Target, send = fetch): RequestPolicy {
  target = Object.freeze({ ...target });
  const { session, provider, endpoint, scope } = target;
  if (!local.test(endpoint) || !['MD', 'Home Ops', 'Personal Brand'].includes(scope)) throw Error('Invalid fixture target');
  const directory = join(base, session);
  const enrolled = () => read<{ binding: Target; revision: number }>(join(directory, 'roster.json'));
  const checked = () => {
    const row = enrolled();
    if (!isDeepStrictEqual(row.binding, target) || !Number.isSafeInteger(row.revision) || row.revision < 1)
      throw Error('Fixture roster unavailable');
    return row.revision;
  };
  return {
    async prepare(input, api, ctx) {
      try {
        const generation = checked();
        const { model, signal, conversationId, taskId, attempt, view } = input;
        if (conversationId !== 1 || api.taskId !== taskId || api.conversationId !== conversationId ||
            model.provider !== provider || model.id !== 'faux-1' || model.api !== 'faux' || model.baseUrl !== 'http://localhost:0' ||
            model.contextWindow !== ceiling || model.maxTokens !== reserve || !optionsAllowed(input.options) || input.options.signal !== signal ||
            !isDeepStrictEqual(view.messages, input.messages)) return null;
        const selected = (await api.agent(ctx)).model;
        const live = await api.snapshot(LiveDoc, conversationId, ctx);
        if (selected?.provider !== provider || selected?.modelId !== 'faux-1' || live?.run?.taskId !== taskId || !live.run.first) return null;
        const first = live.run.first;
        const evidencePath = join(directory, 'completed.json');
        const currentEvidence = () => {
          const state = read<Evidence>(evidencePath);
          if (state.session !== session || state.scope !== scope || !Array.isArray(state.completed) ||
              state.completed.length > maxCompleted || !Array.isArray(state.refused) ||
              new Set(state.refused).size !== state.refused.length || state.refused.some(id => !state.completed.includes(id)) ||
              !Number.isSafeInteger(state.sequence) || state.sequence !== state.completed.length ||
              state.completed.some((id, i) => !Number.isSafeInteger(id) || id <= (state.completed[i - 1] ?? 0) || id >= first))
            throw Error('Invalid fixture run-end evidence');
          if (state.refused.length) {
            const witness = read<Witness>(join(directory, 'no-start.json'));
            const receipt = read<Witness>(join(directory, 'settled-proof.json'));
            if (state.refused.length !== 1 || state.refused[0] !== witness.first || witness.session !== session ||
                witness.scope !== scope || witness.revision !== generation || !isDeepStrictEqual(witness, receipt))
              throw Error('Missing fixture no-start receipt');
          }
          return state;
        };
        const evidence = currentEvidence();
        const current = () => {
          if (checked() !== generation || !isDeepStrictEqual(currentEvidence(), evidence)) throw Error('Fixture authority changed');
          return { session, conversationId, revision: `${generation}:${evidence.sequence}` };
        };
        const cursor = join(directory, 'cursor.json');
        const previous = read<Window>(cursor); // Never bootstrap over missing persisted state.
        const bounded = (value: Window) => [value.starts, value.inputs, value.assignments]
          .every(ids => Array.isArray(ids) && ids.length <= maxCursorArray);
        if (!bounded(previous)) return null;
        const recovery = recoveryMarks(view, first, previous,
          { ...current(), completed: evidence.completed, refused: evidence.refused, settled: [], superseded: [] }, current);
        const plan = projectWindow(view, input.messages, first, previous, { inputs: [], recovery },
          { contextWindow: ceiling, maxTokens: reserve });
        signal.throwIfAborted();
        assertRecoveryCurrent(recovery);
        if (!bounded(plan.state) || !isDeepStrictEqual(previous, read(cursor))) return null;
        save(cursor, plan.state);
        if (plan.overflow) {
          // Optional synthetic proof witness. Only a fresh, directly attributed
          // dedicated case can be recorded, on THIS pre-start refusal branch.
          const entry = view.entries.find(e => e.id === first);
          const mark = join(directory, 'pending-proof.json');
          const proof = read<{ owner: string; inputText: string; requestId: string; session: string; scope: string; revision: number }>(mark);
          const data = entry?.data as { author?: { kind?: string; person?: string }; harness?: unknown } | undefined;
          const native = entry?.model?.[0];
          const userText = native?.role === 'user' && Array.isArray(native.content) ?
            native.content.filter(part => part.type === 'text').at(-1)?.text : false;
          if (attempt === 1 && live.run.turns === 0 && live.run.inputs.length === 1 && !previous.starts.includes(first) &&
              proof.session === session && proof.scope === scope && proof.revision === generation &&
              entry?.kind === 'pi.harness.input' && data?.author?.kind === 'person' && data.author.person === proof.owner &&
              data.harness === undefined && userText === proof.inputText) {
            renameSync(mark, join(directory, 'spent-proof.json'));
            save(join(directory, 'no-start.json'), { session, scope, revision: generation, first, taskId, requestId: proof.requestId });
          }
          return null;
        }
        const messages = plan.messages;
        const envelope = (request: Input) => JSON.stringify({ model: request.model.id, messages: request.messages,
          conversation: request.conversationId, task: request.taskId, attempt: request.attempt });
        const body = envelope({ ...input, messages });
        if (Buffer.byteLength(body) > 4 * (ceiling - reserve)) return null;
        const approved = structuredClone({ model, sessionId: input.options.sessionId });
        let authorized = false, spent = false;
        function verify(request: Input) {
          signal.throwIfAborted();
          assertRecoveryCurrent(recovery);
          current();
          if (!isDeepStrictEqual(plan.state, read(cursor)) || request.signal !== signal || request.options.signal !== signal ||
              !optionsAllowed(request.options) ||
              !isDeepStrictEqual(approved, { model: request.model, sessionId: request.options.sessionId }) || envelope(request) !== body)
            throw Error('Changed fixture payload');
        }
        return {
          messages,
          dispatch(start) {
            if (spent) throw Error('Spent fixture plan');
            spent = true;
            verify({ ...input, messages });
            authorized = true;
            try { start(); } finally { authorized = false; }
          },
          stream(request) {
            if (!authorized) throw Error('Missing fixture dispatch');
            authorized = false;
            verify(request);
            // No await, redirects, provider adapter, or mutable input reconstruction before I/O.
            const pending = send(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' },
              redirect: 'error', body, signal });
            const events = createAssistantMessageEventStream();
            void pending.then(async response => {
              if (!response.ok || response.headers.get('content-type') !== 'application/json' || !response.body)
                throw Error('Unexpected fixture response');
              let size = 0;
              const chunks: Uint8Array[] = [];
              for await (const chunk of response.body) {
                size += chunk.length;
                if (size > maxResponse) throw Error('Oversized fixture response');
                chunks.push(chunk);
              }
              const out = JSON.parse(Buffer.concat(chunks).toString('utf8'));
              if (text(out.answer)) events.end(fauxAssistantMessage(out.answer));
              else if (out.action === 'assign') events.end(fauxAssistantMessage(fauxToolCall('assign_task', { tasks: [
                { to: 'Reviewer', title: 'Review', details: 'WAIT_FOR_RELEASE' },
              ] }, { id: 'case_one' }), { stopReason: 'toolUse' }));
              else throw Error('Unknown fixture response');
            }).catch(() => events.end(fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'Fixture transport failed' })));
            return events;
          },
        };
      } catch { return null; }
    },
  };
}

export { emptyWindow };
