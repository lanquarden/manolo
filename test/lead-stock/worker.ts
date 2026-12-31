// Bundled only in a temporary copy of the test model plugin.
import { appendFileSync, readFileSync } from 'node:fs';
import { defineFacet, contribute } from '@earendil-works/pi-roam/v1';
import { SearchHistory } from '@earendil-works/pi-roam/v1/search';
import {
  chord,
  WorkerRuntime,
  GenerationTask,
  CompactionTask,
  LiveDoc,
  defineExtension,
  defineDoc,
  hook,
  section,
  openAICompletionsApi,
} from '@earendil-works/pi-roam/v1/worker';
import {
  thingHarness,
  HarnessPlugins,
  SessionHarness,
  SessionSettings,
  defineTool,
} from '@earendil-works/pi-roam/v1/worker/harness';
import { ModelProviderCode } from '@earendil-works/pi-roam/v1/worker/providers';
import { FauxModelProvider, fauxPlugin, FAUX_PROVIDER } from './contract.ts';
// Both placeholders are replaced only in the disposable worker bundle.
const base = TRIAL_DIRECTORY;
const state = () => JSON.parse(readFileSync(base + '/switch', 'utf8'));
const record = (event) => appendFileSync(base + '/events', JSON.stringify(event) + '\n');
const cursor = defineDoc({
  kind: 'trial.cursor',
  scope: 'conversation',
  version: 1,
  history: 'latest',
  fork: 'initial',
  initial: () => ({ start: 0, runs: [] }),
  checkpointWhen: () => true,
});
export default defineFacet((host, self) => {
  thingHarness(self, FauxModelProvider);
  self.contribute(ModelProviderCode, [
    {
      kind: FauxModelProvider.name,
      load: async () => {
        const streams = openAICompletionsApi();
        const send = (method) => (model, input, opts) => {
          if (model.baseUrl !== TRIAL_URL || model.api !== 'openai-completions') throw Error('offline only');
          return streams[method](model, input, opts);
        };
        return {
          id: FAUX_PROVIDER,
          name: 'Offline',
          auth: { apiKey: { name: 'test', resolve: async () => undefined } },
          chatApis: ['openai-completions'],
          getModels: () => [],
          stream: send('stream'),
          streamSimple: send('streamSimple'),
        };
      },
    },
  ]);
  contribute(host, fauxPlugin.id('observer'), (part) => {
    const session = part.registry(WorkerRuntime).value.session;
    const harness = part.registry(SessionHarness),
      settings = part.registry(SessionSettings);
    const enabled = (api) =>
      state().enabled === session &&
      String(api.conversationId) === '1' &&
      settings.value?.main === '1' &&
      !settings.value.ended;
    const conversation = async (api, ctx) => harness.value.durable.conversation(api.conversationId, ctx);
    part.contribute(HarnessPlugins, [
      defineExtension({
        name: fauxPlugin.id('experiment'),
        sections: [
          section('experiment', () => 'FIXED_INSTRUCTION'),
          section('changed', () => (state().patch ? 'UPDATED_INSTRUCTION' : undefined)),
        ],
        tools: [
          defineTool({
            name: 'fixture_text',
            direct: true,
            outputLimits: { maxBytes: 600000 },
            description: 'Synthetic fixture',
            parameters: { type: 'object', properties: {} },
            execute: async () => ({
              output: [{ type: 'text', text: 'RESULT_BEGIN' + ' stone'.repeat(state().tool ?? 1) + 'RESULT_END' }],
              details: {},
            }),
          }),
        ],
        hooks: [
          hook(CompactionTask, {
            beforeCompact: async ({ reason, firstKept, entries }, api, ctx) => {
              const live = await api.snapshot(LiveDoc, api.conversationId, ctx);
              const status = live.compactions.find((c) => c.taskId === api.taskId);
              const view = await (await conversation(api, ctx)).context(ctx);
              record({
                kind: 'compact',
                task: api.taskId,
                reason,
                firstKept,
                source: entries.flatMap((e) => JSON.stringify(e.model ?? []).match(/RUN[0-9]{3}/g) ?? []),
                blocking: status.blocking,
                tail: view.entries.at(-1).id,
              });
            },
          }),
          hook(GenerationTask, {
            beforeRequest: async ({ messages }, api, ctx) => {
              try {
                const live = await api.snapshot(LiveDoc, api.conversationId, ctx);
                const root = await conversation(api, ctx);
                const view = await root.context(ctx);
                if (state().lookup) {
                  const entry = state().lookup;
                  const result = await chord(
                    async (c) =>
                      (await c.get(SearchHistory, {})).search(
                        { query: 'RUN001', before: live.run.first, limit: 10, conversation: '1' },
                        c,
                      ),
                    ctx,
                  );
                  const found = result.hits.some((hit) => hit.entry === entry);
                  const original = await api.entry(entry, ctx);
                  record({
                    kind: 'search',
                    found,
                    read: JSON.stringify(original?.model ?? []).includes('RUN001'),
                  });
                }
                const ref = (await api.agent(ctx)).model;
                const model = api.models.getModel(ref.provider, ref.modelId);
                const event = {
                  kind: 'attempt',
                  enabled: enabled(api),
                  first: live.run.first,
                  attempt: live.generation.attempt,
                  tail: view.entries.at(-1).id,
                  head: view.head?.id,
                  window: model.contextWindow,
                  reserve: model.maxTokens,
                };
                if (!event.enabled) {
                  record(event);
                  return;
                }
                // Only handle the serial, unedited fixture. A native summary can cover a
                // dropped prefix; this deliberately observable fallback is not a veto.
                const doc = (await api.snapshot(cursor, api.conversationId, ctx)) ?? { start: 0, runs: [] };
                event.prior = doc.start;
                if (view.head) {
                  record({ ...event, fallback: 'native' });
                  return;
                }
                if (state().fault) {
                  record({ ...event, fallback: 'exception' });
                  throw Error('synthetic fault');
                }
                if (
                  !Number.isSafeInteger(event.first) ||
                  view.entries.some((e) => e.edits) ||
                  JSON.stringify(view.messages) !== JSON.stringify(messages)
                )
                  throw Error('unsupported view');
                // A system baseline can move to the front, and tool results are ordered by call.
                // Do not infer request positions by zipping entries with messages. Keep every
                // system contribution in place and match the rest by unique fixture content.
                const ids = new Map();
                for (const [i, group] of view.contributions.entries())
                  for (const message of group) {
                    if (message.role === 'system') continue;
                    const key = JSON.stringify(message);
                    if (ids.has(key)) throw Error('ambiguous contribution');
                    ids.set(key, view.entries[i].id);
                  }
                const tagged = messages.map((message) => {
                  if (message.role === 'system') return { message, id: Infinity };
                  const id = ids.get(JSON.stringify(message));
                  if (!id || (id < event.first && !doc.runs.some((run) => id >= run.first && id <= run.last)))
                    throw Error('unowned contribution');
                  return { message, id };
                });
                const suffix = (start) => tagged.filter((row) => row.id >= start).map((row) => row.message);
                // Independent of provider accounting. Includes the original system/tool
                // declarations and message metadata; not the final OpenAI serialization.
                const size = (start) => Math.ceil(Buffer.byteLength(JSON.stringify(suffix(start))) / 4);
                const usable = model.contextWindow - model.maxTokens,
                  high = Math.floor(usable * 0.5),
                  low = Math.floor(usable * 0.1);
                let start = doc.start;
                const before = size(start);
                if (before >= high) {
                  for (const next of [...doc.runs.map((r) => r.first), event.first]) {
                    if (next <= start) continue;
                    start = next;
                    if (size(start) <= low) break;
                  }
                }
                // Separate commit, NOT atomic with request admission or dispatch.
                if (start > doc.start)
                  await root.commit(async (tx) => {
                    const writable = await tx.doc(cursor, api.conversationId);
                    if (writable.start !== doc.start || !enabled(api)) throw Error('stale cutoff');
                    writable.start = start;
                  }, ctx);
                record({ ...event, start, before, after: size(start), high, low });
                return { messages: suffix(start) };
              } catch (e) {
                if (!state().fault) record({ kind: 'error' });
                throw e;
              }
            },
            afterResponse: async (m) => record({ kind: 'usage', stop: m.stopReason, total: m.usage.totalTokens }),
            afterRun: async ({ first, last }, api, ctx) => {
              if (!enabled(api)) return;
              const root = await conversation(api, ctx);
              await root.commit(async (tx) => {
                (await tx.doc(cursor, api.conversationId)).runs.push({ first, last });
              }, ctx);
            },
            onRunEnd: async (end) =>
              record({ kind: 'end', outcome: end.kind, reason: end.reason, first: end.first, last: end.last }),
          }),
        ],
      }),
    ]);
  });
});
