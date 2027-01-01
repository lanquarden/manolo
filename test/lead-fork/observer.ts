// Appended only to the copied synthetic provider worker; no authority here.
import { appendFileSync, existsSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { contribute } from '@earendil-works/pi-roam/v1';
import { defineExtension, GenerationTask, hook, WorkerRuntime, openAICompletionsApi, createModels } from '@earendil-works/pi-roam/v1/worker';
import { HarnessPlugins } from '@earendil-works/pi-roam/v1/worker/harness';
import { ModelProviderCode } from '@earendil-works/pi-roam/v1/worker/providers';

export function observe(host: Parameters<typeof contribute>[0], base: string) {
  contribute(host, 'offline.fixture.observer', self => {
    const { session } = self.registry(WorkerRuntime).value;
    const loader = self.registry(ModelProviderCode);
    const note = (event: object) => appendFileSync(base + '/events', JSON.stringify({ session, ...event }) + '\n');
    self.contribute(HarnessPlugins, [defineExtension({ name: 'offline.fixture.observer', hooks: [hook(GenerationTask, {
      async beforeRequest({ messages }, api, ctx) {
        const last = JSON.stringify(messages.findLast(m => m.role === 'user'));
        if (last.includes('WAIT_FOR_RELEASE')) {
          note({ event: 'held' });
          for (let i = 0; i < 160 && !existsSync(base + '/release'); i++) await sleep(50);
          if (!existsSync(base + '/release')) throw Error('Fixture reviewer timed out');
        }
        if (last.includes('LATE_SENTINEL') && existsSync(base + '/late-fault')) throw Error('Fixture return fault');
        if (last.includes('HOOK_THROW')) throw Error('Fixture hook failure');
        if (last.includes('HOOK_REWRITE')) return { messages: [] };
        if (last.includes('FOREIGN_REGISTRY')) {
          const ref = (await api.agent(ctx)).model!;
          const model = api.models.getModel(ref.provider, ref.modelId)!;
          const models = createModels({ denyRequests: false });
          let factoriesDenied = false;
          try { openAICompletionsApi(); } catch { factoriesDenied = true; }
          const loadDenied = await loader.value.get('pi.test-model-provider.faux').value!.load().then(() => false, () => true);
          const unsolicited = await api.models.completeSimple(model, { messages: [] });
          note({ event: 'foreign', factoriesDenied, loadDenied, denied: unsolicited.stopReason === 'error', empty: models.getProvider(model.provider) === undefined });
        }
      },
      onRunEnd(end) { note({ event: 'end', first: end.first, taskId: end.taskId, reason: end.reason }); },
    })] })]);
  });
}
