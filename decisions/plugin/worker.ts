import { readFile } from 'node:fs/promises';
import { type Context, defineFacet, ThingsList, type WorkspaceId } from '@earendil-works/pi-roam/v1';
import { CompatibleKind, ModelProvider } from '@earendil-works/pi-roam/v1/providers';
import { chord } from '@earendil-works/pi-roam/v1/worker';
import { answered, defineTool, type InterfaceHeld, thingHarness } from '@earendil-works/pi-roam/v1/worker/harness';
import { Answers, answers, Input, request } from './decisions.ts';

const namespace = { name: 'manolo__decisions', description: 'Ask Jev classification questions about JSON via the home model proxy.' };
type Held = InterfaceHeld<typeof ModelProvider>;

// A compatible provider made by the owner (even with the same name) is not the chart's provider.
async function allowed(held: readonly Held[], workspace: WorkspaceId, context: Context) {
  return chord(async ctx => {
    const view = await ctx.get(ThingsList, { workspace, kind: CompatibleKind.name, from: '' });
    const list = await view.list.watch(ctx);
    try {
      return list.value.rows.some(row => row.name === 'manolo-model-proxy' && row.kept?.layer === 'admin' &&
        row.kept.keeper === 'pi.providers' && row.kept.file === 'models.json' && !row.hidden && row.ticks.includes('use') &&
        held.some(h => h.thing === row.thing && h.ref.state.value.kind === 'live' && h.ref.granted.has('use')));
    } finally { await list.stop(); }
  }, context);
}

export default defineFacet((_host, self) => {
  thingHarness(self, ModelProvider, (things, { here }) => {
    const held = things.filter(h => h.kind === CompatibleKind.name && h.granted.has('use'));
    if (!held.length) return {};
    const classify = defineTool({
      namespace, name: `${namespace.name}__classify`, replay: 'unsafe',
      description: 'Classify a JSON state object with opencode-go/jev-1.16. Questions by id: {type, instructions, criteria}. ' +
        'choice: map 2+ labels to meanings; score: list 2+ levels lowest first; bool: {true, false} meanings. ' +
        'Returns answers by id (choice and probabilities, expected zero-based score, or probability of true). Never send credentials.',
      parameters: Input, structuredOutputSchema: Answers,
      execute: async (args, _api, context) => {
        const body = request(args);
        if (!await allowed(held, here.info.value.workspace, context)) throw Error('Home model proxy unavailable');
        try {
          const timeout = AbortSignal.timeout(30000);
          const signal = context.abortSignal ? AbortSignal.any([timeout, context.abortSignal]) : timeout;
          const key = (await readFile('/etc/manolo-model/api-key', { encoding: 'utf8', signal })).trim();
          if (!key || /\s/.test(key)) throw Error();
          const result = await fetch('http://model-proxy.ai.svc.cluster.local:8317/v1/decisions', {
            method: 'POST', redirect: 'error', signal, body,
            headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
          });
          if (!result.ok) { await result.body?.cancel(); throw Error(); }
          return answered(answers(args, await result.json()));
        } catch { throw Error('Jev classification failed'); }
      },
    });
    return { ownNamespace: namespace.name, tools: [classify] };
  });
});
