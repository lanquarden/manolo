import { launching } from './runs/marks.ts';
import { inputAuthor } from '@earendil-works/pi-roam/v1/harness';
import { defineExtension, hook, LiveDoc, ToolTask } from '@earendil-works/pi-roam/v1/worker';
import { kurowirePlugin } from './plugin.ts';

// Runs before tool intent, including code mode and nested calls. The queue
// commits a notice only as the sole initial input. Subsequent steers must not
// unseal the turn. Use persisted authorship, never model-visible prompt text.
const lock = hook(ToolTask, {
  beforeTool: async (call, api, context) => {
    const run = (await api.snapshot(LiveDoc, api.conversationId, context))?.run;
    if (run?.first === undefined) return;
    if (context.abortSignal && call.name === 'bash' && run.inputs.length === 1)
      launching(context.abortSignal, api.conversationId, run.inputs[0]!);
    const author = inputAuthor(await api.entry(run.first, context));
    if (
      author?.kind === 'plugin' &&
      author.plugin === kurowirePlugin.name &&
      author.name === 'Cross-grid status'
    ) {
      return { block: 'Status-only wakeup: no tools. End this turn.' };
    }
  },
});

export const noticeLock = defineExtension({ name: kurowirePlugin.id('notice-lock'), hooks: [lock] });
