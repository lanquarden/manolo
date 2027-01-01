import { FauxModelProvider as Alternate } from './alternate.ts';
import { leadProvider } from './lead-guard.ts';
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
  hook,
  section,
  openAICompletionsApi,
} from '@earendil-works/pi-roam/v1/worker';
import { thingHarness, HarnessPlugins, defineTool } from '@earendil-works/pi-roam/v1/worker/harness';
import { ModelProviderCode } from '@earendil-works/pi-roam/v1/worker/providers';
import { FauxModelProvider, fauxPlugin, FAUX_PROVIDER } from './contract.ts';
// Both placeholders are replaced only in the disposable worker bundle.
const base = TRIAL_DIRECTORY;
const state = () => JSON.parse(readFileSync(base + '/switch', 'utf8'));
const record = (event) => appendFileSync(base + '/events', JSON.stringify(event) + '\n');
export default defineFacet((host, self) => {
  thingHarness(self, FauxModelProvider);
  thingHarness(self, Alternate);
  const load = async (independent = false) => {
    const streams = openAICompletionsApi();
    const send = (method) => (model, input, opts) => {
      if (model.baseUrl !== TRIAL_URL || model.api !== 'openai-completions') throw Error('offline only');
      if (independent) record({ kind: 'independent' });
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
  };
  const gated = leadProvider(
    host,
    { kind: FauxModelProvider.name, load: () => load() },
    (session) => {
      try {
        const roster = JSON.parse(readFileSync(base + '/enrollment', 'utf8'));
        return Object.hasOwn(roster, session) ? roster[session] : undefined;
      } catch { return undefined; }
    },
    state().binding,
  );
  // Negative fixture only: a second registration, not a bypass inside the guard.
  const alternate = INDEPENDENT_ROUTE
    ? { kind: Alternate.name, load: () => load(true) }
    : gated(Alternate.name);
  self.contribute(ModelProviderCode, [gated(FauxModelProvider.name), alternate]);
  contribute(host, fauxPlugin.id('observer'), (part) => {
    const session = part.registry(WorkerRuntime).value.session;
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
            beforeCompact: async ({ reason }, api, ctx) => {
              const live = await api.snapshot(LiveDoc, api.conversationId, ctx);
              record({
                kind: 'compact',
                session,
                reason,
                blocking: live.compactions.find((c) => c.taskId === api.taskId).blocking,
              });
            },
          }),
          hook(GenerationTask, {
            beforeRequest: async (_, api, ctx) => {
              const live = await api.snapshot(LiveDoc, api.conversationId, ctx);
              record({ kind: 'attempt', session, first: live.run.first });
              if (state().observerFault && session !== state().binding.session) throw Error('Injected stock hook crash');
              if (state().lookup && session === state().binding.session) {
                const result = await chord(
                  async (c) =>
                    (await c.get(SearchHistory, {})).search(
                      { query: 'PAST002', before: live.run.first, limit: 10, conversation: '1' },
                      c,
                    ),
                  ctx,
                );
                record({
                  kind: 'history',
                  found:
                    result.hits.some((h) => h.entry === state().lookup) &&
                    JSON.stringify((await api.entry(state().lookup, ctx)).model).includes('PAST002'),
                });
              }
            },
            beforeProviderRequest: async ({ payload }) =>
              state().rewrite ? { payload: { ...payload, messages: [] } } : undefined,
            onRunEnd: async (end) =>
              record({
                kind: 'end',
                session,
                reason: end.reason,
                outcome: end.kind,
                first: end.first,
                actionable: end.detail?.includes('Lead request withheld') ?? false,
              }),
          }),
        ],
      }),
    ]);
  });
});
