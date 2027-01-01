// Copied into the synthetic provider only. See ./independent-host.md.
import { appendFileSync, readFileSync } from 'node:fs';
import { defineFacet, contribute } from '@earendil-works/pi-roam/v1';
import { GenerationTask, WorkerRuntime, defineExtension, hook, openAICompletionsApi } from '@earendil-works/pi-roam/v1/worker';
import { HarnessPlugins, thingHarness } from '@earendil-works/pi-roam/v1/worker/harness';
import { ModelProviderCode } from '@earendil-works/pi-roam/v1/worker/providers';
import { FauxModelProvider as primary, fauxPlugin } from './contract.ts';
import { FauxModelProvider as alternate } from './second.ts';
import { leadProvider } from './lead-guard.ts';

const { base, url } = FIXTURE_CONFIG;
const config = () => JSON.parse(readFileSync(base + '/control', 'utf8'));
export default defineFacet((host, self) => {
  let session;
  const emit = event => appendFileSync(base + '/events', JSON.stringify({ session, ...event }) + '\n');
  function registration(kind, id) {
    return { kind, load: async () => {
      const api = openAICompletionsApi();
      const wrap = method => (model, input, options) => {
        if (model.baseUrl !== url + (id === 'independent' ? '/independent/v1' : '/v1') || model.api !== 'openai-completions') throw Error('offline only');
        emit({ event: 'stream', id });
        return api[method](model, input, options);
      };
      return { id, name: id, getModels: () => [], chatApis: ['openai-completions'],
        auth: { apiKey: { name: 'fixture', resolve: async () => undefined } },
        stream: wrap('stream'), streamSimple: wrap('streamSimple') };
    } };
  }
  thingHarness(self, primary);
  thingHarness(self, alternate);
  const binding = config().binding;
  const enrolled = id => JSON.parse(readFileSync(base + '/inventory', 'utf8'))[id];
  const guarded = leadProvider(host, registration(primary.name, 'faux'), enrolled, binding);
  self.contribute(ModelProviderCode, [guarded(primary.name), registration(alternate.name, 'independent')]);
  contribute(host, fauxPlugin.id('observer'), part => {
    session = part.registry(WorkerRuntime).value.session;
    part.contribute(HarnessPlugins, [defineExtension({ name: fauxPlugin.id('watch'), hooks: [
      hook(GenerationTask, {
        beforeProviderRequest: ({ payload }) => {
          if (session === binding?.session && config().fault === 'rewrite') {
            emit({ event: 'rewrite' });
            return { payload: { ...payload, messages: [] } };
          }
        },
        onRunEnd: end => emit({ event: 'end', reason: end.reason }),
      }),
    ] })]);
  });
});
