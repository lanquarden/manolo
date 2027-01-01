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
  const { binding, signature } = JSON.parse(readFileSync(base + '/binding', 'utf8'));
  if (!binding || binding.endpoint !== endpoint || binding.model !== 'faux-1' ||
      !verify(null, Buffer.from(JSON.stringify(binding)), publicKey, Buffer.from(signature, 'base64')))
    throw Error('Missing or invalid fixture enrollment');
  // The unselected path in the candidate is stock. Never offer this adapter there.
  let selected = false;
  contribute(host, fauxPlugin.id('observer'), (part) => {
    selected = part.registry(WorkerRuntime).value.session === binding.session;
    if (!selected) return;
    part.contribute(HarnessPlugins, [defineExtension({
      name: fauxPlugin.id('settled'),
      hooks: [hook(GenerationTask, {
        onRunEnd: async (end) => appendFileSync(base + '/ends', end.reason + '\n'),
      })],
    })]);
  });
  self.contribute(ModelProviderCode, [leadProvider(host, {
    kind: FauxModelProvider.name,
    load: async () => {
      const api = openAICompletionsApi();
      const send = (method) => (model, input, options) => {
        if (!selected || model.baseUrl !== endpoint || model.id !== binding.model || model.api !== 'openai-completions')
          throw Error('Not the fixture route');
        return api[method](model, input, options);
      };
      return {
        id: FAUX_PROVIDER, name: 'Signed loopback', chatApis: ['openai-completions'], getModels: () => [],
        auth: { apiKey: { name: 'test', resolve: async () => undefined } },
        stream: send('stream'), streamSimple: send('streamSimple'),
      };
    },
  }, binding)]);
});
