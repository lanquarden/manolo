// Installed only by signed.mjs, after substituting its private fixture constants.
import { verify } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import { contribute, defineFacet } from '@earendil-works/pi-roam/v1';
import { WorkerRuntime, GenerationTask, hook, defineExtension, openAICompletionsApi } from '@earendil-works/pi-roam/v1/worker';
import { HarnessPlugins, thingHarness } from '@earendil-works/pi-roam/v1/worker/harness';
import { ModelProviderCode } from '@earendil-works/pi-roam/v1/worker/providers';
import { FauxModelProvider, fauxPlugin, FAUX_PROVIDER } from './contract.ts';
import { leadProvider } from './lead-guard.ts';

const { base, endpoint, publicKey } = SIGNED_FIXTURE;
export default defineFacet((host, self) => {
  thingHarness(self, FauxModelProvider);
  function read(kind: string) {
    const { record, signature } = JSON.parse(readFileSync(base + '/' + kind, 'utf8'));
    if (!verify(null, Buffer.from(JSON.stringify({ kind, record })), publicKey, Buffer.from(signature, 'base64')))
      throw Error('Invalid signed fixture record');
    return record;
  }
  const inventory = (session: string) => {
    try {
      const roster = read('enrollment');
      return Object.hasOwn(roster, session) ? roster[session] : undefined;
    } catch { return undefined; }
  };
  const binding = read('settings').binding;
  // No stock exception in this dedicated provider. Observe even refused runs.
  let selected = false;
  contribute(host, fauxPlugin.id('observer'), (part) => {
    selected = !!inventory(part.registry(WorkerRuntime).value.session);
    part.contribute(HarnessPlugins, [defineExtension({
      name: fauxPlugin.id('settled'),
      hooks: [hook(GenerationTask, {
        onRunEnd: async (end) => appendFileSync(base + '/ends', end.reason + '\n'),
      })],
    })]);
  });
  const gated = leadProvider(host, {
    kind: FauxModelProvider.name,
    load: async () => {
      const api = openAICompletionsApi();
      const send = (method) => (model, input, options) => {
        if (!selected || model.baseUrl !== endpoint || model.id !== 'faux-1' || model.api !== 'openai-completions')
          throw Error('Not the fixture route');
        return api[method](model, input, options);
      };
      return {
        id: FAUX_PROVIDER, name: 'Signed loopback', chatApis: ['openai-completions'], getModels: () => [],
        auth: { apiKey: { name: 'test', resolve: async () => undefined } },
        stream: send('stream'), streamSimple: send('streamSimple'),
      };
    },
  }, inventory, binding);
  self.contribute(ModelProviderCode, [gated(FauxModelProvider.name)]);
});
