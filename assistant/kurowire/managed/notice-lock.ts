import { launching } from './runs/marks.ts';
import { contribute } from '@earendil-works/pi-roam/v1';
import { conversationKey, inputAuthor } from '@earendil-works/pi-roam/v1/harness';
import { chord, defineExtension, hook, LiveDoc, ToolTask } from '@earendil-works/pi-roam/v1/worker';
import { SessionHarness, type OpenHarness } from '@earendil-works/pi-roam/v1/worker/harness';
import { proactiveAuthor } from './lead-notices.ts';
import { GridBridge, isStatusEntry, statusAuthor, trackTaskTool } from './coordination.ts';
import { kurowirePlugin } from './plugin.ts';
import type { PluginHost } from './root.ts';

// Runs before tool intent, including code mode and nested calls. The queue
// commits a notice only as the sole initial input. Subsequent steers must not
// unseal the turn. Use persisted authorship, never model-visible prompt text.
export function noticeLock(host: PluginHost) {
  let harness: { readonly value: OpenHarness | undefined };
  contribute(host, kurowirePlugin.id('continuation-route'), self => { harness = self.registry(SessionHarness); });
  return defineExtension({
    name: kurowirePlugin.id('notice-lock'),
    hooks: [hook(ToolTask, {
      beforeTool: async (call, api, context) => {
        const run = (await api.snapshot(LiveDoc, api.conversationId, context))?.run;
        if (run?.first === undefined) return;
        if (context.abortSignal && call.name === 'bash' && run.inputs.length === 1)
          launching(context.abortSignal, api.conversationId, run.inputs[0]!);
        const entry = await api.entry(run.first, context);
        const author = inputAuthor(entry);
        if (
          author?.kind === 'plugin' &&
          author.plugin === kurowirePlugin.name &&
          (author.name === statusAuthor || author.name === proactiveAuthor)
        ) {
          if (isStatusEntry(entry, author)) {
            if (call.name === trackTaskTool && !call.parent && run.inputs.length === 1) return;
            return { block: 'Cross-grid task update: only exact-ticket track_task is available.' };
          }
          return { block: 'Status-only wakeup: no tools. End this turn.' };
        }
        // A stock async carrier has no durable parent submission on its return.
        // Gate the resolved tool, including calls inside Code Mode, before intent.
        const asyncSubagent = (
          (call.name === 'pi__subagents__tools__spawn' && call.arguments.once !== true) ||
          call.name === 'pi__subagents__tools__send'
        ) && call.arguments.wait !== true;
        if (!asyncSubagent) return;
        const main = conversationKey(api.conversationId);
        const open = harness?.value;
        if (!open || open.closing) return { block: 'Cannot verify async subagent routing. Use assign_task on the linked grid.' };
        const delegatedRoot = await open.durable.commit(async (tx) => {
          for (const id of run.inputs) {
            const input = await tx.submission(id);
            if (input?.conversationId === api.conversationId && input.requestId?.startsWith('manolo:grid:')) return true;
          }
          return false;
        }, context);
        if (delegatedRoot || await chord(async (ctx) => {
          const bridge = await ctx.get(GridBridge, {});
          return bridge.linkedTurn({ main, submission: String(run.inputs[0] ?? '') }, ctx);
        }, context)) return { block: 'Async stock subagent returns are not linked to this delegation. Use assign_task, a same-turn registered background job, or wait for the subagent inside this tool call.' };
      },
    })],
  });
}
