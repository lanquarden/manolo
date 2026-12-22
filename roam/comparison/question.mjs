#!/usr/bin/env node
// Real R1 simple-question scenario: stock Pi AI client -> C1 synthetic gateway over loopback.
import assert from 'node:assert/strict';
import { createModels, createProvider } from '@earendil-works/pi-ai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { startGateway } from '../cost/gateway.mjs';

const token = 'r1-simple-credential';
const policy = {
  allowedProviders: ['synthetic'],
  tiers: {
    simple: {
      provider: 'synthetic',
      model: 'synthetic-simple-v1',
      maxInputTokens: 4096,
      maxOutputTokens: 32,
      inputPerMillion: 10,
      outputPerMillion: 20,
    },
  },
};

const gateway = await startGateway({
  dbFile: ':memory:',
  policy,
  tasks: [{ task: 'r1-simple', person: 'alice', project: 'r1', ceilingUsd: 1 }],
  credentials: [{ token, person: 'alice', project: 'r1', task: 'r1-simple', allowedTiers: ['simple'] }],
});

try {
  const model = {
    id: 'manolo-simple',
    name: 'Manolo Simple',
    api: 'openai-completions',
    provider: 'manolo-cost',
    baseUrl: gateway.url,
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 32,
  };
  const provider = createProvider({
    id: 'manolo-cost',
    name: 'Manolo Cost',
    baseUrl: gateway.url,
    auth: { apiKey: { name: 'Manolo Cost', resolve: async () => ({ auth: { apiKey: token } }) } },
    models: [model],
    api: openAICompletionsApi(),
  });
  const models = createModels();
  models.setProvider(provider);
  const selected = models.getModel('manolo-cost', 'manolo-simple');
  assert.ok(selected, 'stock Pi AI client resolves manolo-simple');

  const answer = await models.complete(selected, {
    messages: [{ role: 'user', content: 'What is 2 + 2?', timestamp: Date.now() }],
  });
  const text = answer.content.filter((part) => part.type === 'text').map((part) => part.text).join('');
  assert.equal(text, 'Four.');
  assert.equal(answer.stopReason, 'stop');

  const report = gateway.report();
  assert.equal(report.calls.length, 1);
  const call = report.calls[0];
  assert.equal(call.tier, 'simple');
  assert.equal(call.requestedModel, 'manolo-simple');
  assert.equal(call.status, 'completed');
  assert.equal(call.usageStatus, 'reported');
  assert.ok(report.totals.inputTokens > 0 && report.totals.outputTokens > 0);
  assert.ok(report.totals.spentUsd > 0);
  console.log('SYNTHETIC_USAGE ' + JSON.stringify(report.totals));
  console.log('PASS');
} finally {
  await gateway.close();
}
