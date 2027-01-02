import { contribute, defineFacet } from '@earendil-works/pi-roam/v1';
import { WorkerRuntime } from '@earendil-works/pi-roam/v1/worker';
import { HarnessPlugins, SessionHarness, SessionSettings } from '@earendil-works/pi-roam/v1/worker/harness';
import { readBindings, reminder } from './reminder.ts';
import { leadReminderPlugin } from './plugin.ts';

export default defineFacet(host => {
  const bindings = readBindings(process.env.MANOLO_LEAD_CONTEXT_REMINDER);
  if (!bindings.length) return;
  contribute(host, leadReminderPlugin.id('worker'), self => {
    const runtime = self.registry(WorkerRuntime).value;
    const binding = bindings.find(({ session }) => session === runtime.session);
    if (!binding) return;
    const settings = self.registry(SessionSettings);
    const harness = self.registry(SessionHarness);
    self.contribute(HarnessPlugins, [reminder(binding, conversation => {
      const current = settings.value;
      const open = harness.value;
      if (!runtime.ending && current?.known && !current.ended && current.main === conversation && open && !open.closing) {
        return open.durable;
      }
    })]);
  });
});
