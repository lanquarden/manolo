import assert from 'node:assert/strict';
import { calculateCost, createModels } from '@earendil-works/pi-ai';
import { opencodeGoProvider } from '@earendil-works/pi-ai/providers/opencode-go';
import { replay, summarize } from './evaluate.mjs';
import { labels } from './labels.mjs';
import { rates, renderEvidence } from './evidence.mjs';

const provider = 'opencode-go';
const model = 'deepseek-v4.1-flash';
const counts = ['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens'];

function metering(catalog, usage) {
  if (!counts.every(k => Number.isSafeInteger(usage?.[k]) && usage[k] >= 0) || usage.totalTokens === 0) {
    return { usage: null, additionalUsd: null };
  }
  const tokens = Object.fromEntries(counts.map(k => [k, usage[k]]));
  const estimate = calculateCost(catalog, { ...tokens, cost: {} }).total;
  return { usage: tokens, additionalUsd: Number.isFinite(estimate) && estimate > 0 ? estimate : null };
}

// One pass through a fixed, public corpus. Never accept arbitrary prompts, tools or endpoints.
export async function trials(models, signal) {
  const catalog = models.getModel(provider, model);
  assert.ok(catalog?.id === model && catalog.provider === provider);
  assert.deepEqual(catalog.cost, rates);
  const evidence = [];
  for (const { input, ...expected } of labels) {
    for (const caller of ['author', 'reader']) {
      const request = { input, caller };
      const label = expected[caller];
      const baseline = await replay(request);
      let spend = metering(catalog);
      let incomplete = false;
      const { claim, evidence: row } = await replay(request, {
        live: true, signal,
        async model(messages, signal) {
          const result = await models.streamSimple(catalog, { messages }, {
            // OpenCode Go requires a session header. Every trial is its own conversation.
            sessionId: crypto.randomUUID(), signal, reasoning: 'high', cacheRetention: 'none', maxTokens: 512, maxRetries: 0, timeoutMs: 30_000,
          }).result();
          if (result?.provider !== provider || result.model !== model) throw new Error('model mismatch');
          spend = metering(catalog, result.usage);
          if (result.stopReason === 'error' || result.stopReason === 'aborted') throw new Error('provider');
          if (result.stopReason !== 'stop') {
            incomplete = true;
            throw new Error('incomplete');
          }
          // No execution engine. Ignore private reasoning; require exactly one plain final answer.
          const visible = result.content.filter(part => part.type !== 'thinking');
          if (visible.length !== 1 || visible[0].type !== 'text') return;
          return visible[0].text;
        },
      });
      assert.deepEqual(claim, baseline.claim);
      assert.equal(claim.blueprint_id, null);
      assert.ok(row && (label === null || row.options.includes(label)));
      if (incomplete && row.reason === 'provider') row.reason = 'incomplete';
      evidence.push({ scenario: evidence.length + 1, label, ...row, source: provider, model, ...spend });
    }
  }
  return { kind: 'live-synthetic', decision: 'no-go', byCaller: summarize(evidence), evidence };
}

export async function main({ args = process.argv.slice(2), env = process.env, credentials } = {}) {
  if (env.MANOLO_SHADOW_EVAL !== '1' || args.length !== 1 || args[0] !== '--live') {
    throw new Error('Live evaluation not enabled');
  }
  const models = createModels({ credentials });
  models.setProvider(opencodeGoProvider());
  if ((await models.checkAuth(provider))?.type !== 'api_key') throw new Error('Provider unavailable');
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once('SIGINT', cancel);
  try {
    const report = await trials(models, controller.signal);
    renderEvidence(report); // Cross-check locked labels, composition and metering before export.
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    return report.evidence.some(row => row.outcome === 'failed' || row.additionalUsd === null) ? 2 : 0;
  } finally {
    process.off('SIGINT', cancel);
  }
}

if (import.meta.main) {
  try { process.exitCode = await main(); }
  catch {
    console.error('Shadow evaluation unavailable. Requires MANOLO_SHADOW_EVAL=1, --live and OpenCode Go.');
    process.exitCode = 2;
  }
}
