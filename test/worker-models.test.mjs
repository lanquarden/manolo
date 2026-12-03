import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { isContextOverflow, isRetryableAssistantError } from '@earendil-works/pi-ai';
import { createWorkerModels, resolveProfiles } from '../src/worker-runtime.mjs';

async function loopbackProxy(t, { openai, gemini, model = 'vendor/main', replies } = {}) {
  const discovery = [];
  const completions = [];
  const server = createServer(async (req, res) => {
    if (req.method === 'GET') {
      discovery.push([req.url, req.headers.authorization]);
      const body = req.url === '/v1/models' ? openai : req.url === '/v1beta/models' ? gemini : undefined;
      if (body === undefined) {
        res.writeHead(404).end();
      } else {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
      }
      return;
    }
    assert.equal(req.url, '/v1/chat/completions');
    const request = await new Response(req).json();
    completions.push(request);
    const event = (delta, finish_reason) => `data: ${JSON.stringify({ id: 'chunk', choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    // A case that proves how a provider failure is classified decides the whole response body; everything else gets one
    // ordinary answer.
    res.end(replies?.[completions.length - 1] ?? event({ role: 'assistant', content: 'ok' }, null) + event({}, 'stop') + 'data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return {
    discovery, completions,
    env: {
      MANOLO_PROVIDER: 'model-proxy', MANOLO_MODEL: model, MANOLO_MODEL_PROXY_KEY: 'test-proxy-key',
      MANOLO_MODEL_PROXY_URL: `http://127.0.0.1:${server.address().port}/v1`,
    },
  };
}

const live = { mode: 'live' };
const modelLimits = model => [model?.contextWindow, model?.maxTokens];

test('proxy metadata supplies limits only for exact models authorized by /v1/models', async t => {
  const { env, discovery } = await loopbackProxy(t, {
    openai: { data: [
      { id: 'vendor/main' }, { id: 'review', context_length: 32_000, max_completion_tokens: 9_000 },
      { id: 'unknown' }, { id: 'partial', context_length: 64_000 },
    ] },
    gemini: { models: [
      { name: 'models/vendor/main', inputTokenLimit: 1_000_000, outputTokenLimit: 384_000 },
      { name: 'models/review', inputTokenLimit: 48_000, outputTokenLimit: 4_000 },
      { name: 'models/unknown', inputTokenLimit: '32000', outputTokenLimit: -1 },
      { name: 'models/not-served', inputTokenLimit: 64_000, outputTokenLimit: 2_000 },
    ] },
  });
  env.MANOLO_MODEL_PROXY_LIMITS = JSON.stringify({
    'not-served': { contextWindow: 64_000, maxTokens: 2_000 },
    partial: { contextWindow: 128_000, maxTokens: 12_000 },
  });
  const runtime = await createWorkerModels(live, env);
  const get = id => runtime.models.getModel('model-proxy', id);
  assert.deepEqual(modelLimits(get('vendor/main')), [1_000_000, 384_000]);
  assert.deepEqual(modelLimits(get('review')), [32_000, 4_000]);
  assert.deepEqual(modelLimits(get('partial')), [64_000, 12_000], 'operator config cannot raise a discovered limit');
  assert.equal(get('unknown'), undefined);
  assert.equal(get('not-served'), undefined);
  assert.deepEqual(runtime.compactionModelOverrides, {
    'model-proxy/review': { keepRecentTokens: 8000, reserveTokens: 8000, backgroundTokens: 8000 },
    'model-proxy/partial': { keepRecentTokens: 16_000, reserveTokens: 16_000, backgroundTokens: 16_000 },
  }, 'only small catalog models override Pi Durable defaults');
  assert.deepEqual(discovery, [['/v1/models', 'Bearer test-proxy-key'], ['/v1beta/models', 'Bearer test-proxy-key']]);
  const profiles = new Map(['review', 'unknown', 'not-served'].map(id => [id, { id, model: id }]));
  assert.deepEqual([...resolveProfiles({ ...runtime, profiles }).keys()], ['review']);
  await assert.rejects(createWorkerModels(live, { ...env, MANOLO_MODEL: 'not-served' }), /does not serve/);
});

test('an ID-only proxy requires limits; an unavailable catalog permits only the explicitly configured default', async t => {
  const { env } = await loopbackProxy(t, { openai: { data: [{ id: 'vendor/main' }, { id: 'review' }] } });
  const unavailable = await loopbackProxy(t);
  const configured = JSON.stringify({
    'vendor/main': { contextWindow: 80_000, maxTokens: 12_000 }, review: { contextWindow: 65_000, maxTokens: 7_000 },
  });
  for (const base of [env, unavailable.env]) {
    await assert.rejects(createWorkerModels(live, base), { code: 'MANOLO_MODEL_PROXY_LIMITS' });
    const { models } = await createWorkerModels(live, { ...base, MANOLO_MODEL_PROXY_LIMITS: configured });
    assert.deepEqual(modelLimits(models.getModel('model-proxy', 'vendor/main')), [80_000, 12_000]);
    assert.equal(models.getModel('model-proxy', 'review')?.maxTokens, base === env ? 7_000 : undefined);
  }
  assert.deepEqual(unavailable.discovery, [['/v1/models', 'Bearer test-proxy-key'], ['/v1/models', 'Bearer test-proxy-key']]);
  for (const limits of ['garbage', '[]', '{"vendor/main":{"contextWindow":2000,"maxTokens":2000}}',
    '{"vendor/main":{"contextWindow":"80000","maxTokens":12}}', '{"bad id":{"contextWindow":80000,"maxTokens":12000}}']) {
    await assert.rejects(createWorkerModels(live, { ...env, MANOLO_MODEL_PROXY_LIMITS: limits }), {
      code: 'MANOLO_MODEL_PROXY_LIMITS', message: /MANOLO_MODEL_PROXY_LIMITS/,
    });
  }
});

test('both Pi transports request no more than the effective model, caller, and remaining context budgets', async t => {
  const { env, completions, discovery } = await loopbackProxy(t, {
    openai: { data: [{ id: 'vendor/main', context_length: 36_000, max_context_length: 32_000, max_completion_tokens: 12_000 }] },
  });
  const { models } = await createWorkerModels(live, env);
  const model = models.getModel('model-proxy', 'vendor/main');
  assert.deepEqual(discovery.map(([path]) => path), ['/v1/models']);
  const context = text => ({ messages: [{ role: 'user', content: [{ type: 'text', text }], timestamp: 1 }] });
  for (const method of ['completeSimple', 'complete']) {
    for (const [text, opts, expected] of [
      ['short', undefined, 12_000],
      ['short', { maxTokens: 999_000 }, 12_000],
      ['short', { maxTokens: 2000 }, 2000],
      ['x'.repeat(87_500), { maxTokens: 999_000 }, 2904],
    ]) {
      const reply = await models[method](model, context(text), opts);
      assert.equal(reply.stopReason, 'stop', reply.errorMessage);
      assert.equal(completions.at(-1).max_completion_tokens, expected, method);
    }
    const requests = completions.length;
    const tooLong = await models[method](model, context('x'.repeat(32_000 * 3.5)));
    assert.equal(tooLong.stopReason, 'error');
    assert.ok(isContextOverflow(tooLong), tooLong.errorMessage);
    assert.equal(completions.length, requests, 'a locally over-budget context never reaches the proxy');
  }
});

test('proxied models are offered images unless an operator names the route as text-only', async t => {
  const { env } = await loopbackProxy(t, {
    openai: { data: [{ id: 'vendor/main', context_length: 32_000, max_completion_tokens: 4_000 },
      { id: 'vendor/vision', context_length: 32_000, max_completion_tokens: 4_000 },
      { id: 'vendor/text-only', context_length: 32_000, max_completion_tokens: 4_000 }] },
  });
  const vision = ['text', 'image'];
  const { models } = await createWorkerModels(live, env);
  assert.deepEqual(models.getModel('model-proxy', 'vendor/vision')?.input, vision);
  assert.deepEqual(models.getModel('model-proxy', 'vendor/text-only')?.input, vision);
  const declared = await createWorkerModels(live, { ...env, MANOLO_MODEL_PROXY_TEXT_ONLY: 'vendor/text-only' });
  assert.deepEqual(declared.models.getModel('model-proxy', 'vendor/text-only')?.input, ['text']);
  assert.deepEqual(declared.models.getModel('model-proxy', 'vendor/vision')?.input, vision);
  // The default model is the one a plain turn uses, so it is named the same way as any other route.
  const onlyDefault = await createWorkerModels(live, { ...env, MANOLO_MODEL: 'vendor/text-only', MANOLO_MODEL_PROXY_TEXT_ONLY: 'vendor/text-only' });
  assert.deepEqual(onlyDefault.models.getModel('model-proxy', 'vendor/text-only')?.input, ['text']);
  // Surrounding spaces and an empty entry are tolerated, exactly as the other comma-separated environment lists are; an ID
  // that could never name a served route is a startup failure rather than a silent no-op.
  for (const bad of ['bad id', 'ünïcode', '=route']) {
    await assert.rejects(createWorkerModels(live, { ...env, MANOLO_MODEL_PROXY_TEXT_ONLY: bad }), {
      code: 'MANOLO_MODEL_PROXY_LIMITS', message: /MANOLO_MODEL_PROXY_TEXT_ONLY/,
    });
  }
});

test('the proxy’s own words for a dropped upstream stream become a retryable generation failure', async t => {
  // The exact failure that ended a durable Task: the proxy relayed its upstream's wording for a stream that closed before
  // any chunk carried `finish_reason`. pi-ai's classifier does not know that sentence, so without the model boundary's
  // classification the generation fails on the first attempt; Pi's own durable retry then only sees a failure it accepts.
  const interrupted = 'data: ' + JSON.stringify({
    id: 'chunk', choices: [{ index: 0, delta: { role: 'assistant', content: 'partial answer' }, finish_reason: null }],
  }) + '\n\n' + 'data: ' + JSON.stringify({
    error: { message: 'upstream stream closed before any chunk carried finish_reason' },
  }) + '\n\n';
  const exhausted = 'data: ' + JSON.stringify({
    error: { message: '429: {"error":{"code":"insufficient_quota","message":"You exceeded your current quota"}}' },
  }) + '\n\n';
  const { env } = await loopbackProxy(t, {
    openai: { data: [{ id: 'vendor/main', context_length: 32_000, max_completion_tokens: 4_000 }] },
    replies: [interrupted, exhausted],
  });
  const { models } = await createWorkerModels(live, env);
  const requested = models.getModel('model-proxy', 'vendor/main');
  const context = text => ({ messages: [{ role: 'user', content: [{ type: 'text', text }], timestamp: 1 }] });

  const retried = await models.completeSimple(requested, context('first'));
  assert.equal(retried.stopReason, 'error');
  // The provider's own sentence survives, under the phrase Pi's retry decision understands.
  assert.equal(retried.errorMessage, 'stream ended before a terminal response event: upstream stream closed before any chunk carried finish_reason');
  assert.equal(isRetryableAssistantError(retried), true, 'Pi Durable retries this generation');

  // A confirmed exhausted quota is not, whatever it is wrapped in: no attempt is spent waiting for an allowance that resets
  // on its own schedule.
  const quota = await models.completeSimple(requested, context('second'));
  assert.equal(quota.stopReason, 'error');
  assert.match(quota.errorMessage, /insufficient_quota/);
  assert.equal(isRetryableAssistantError(quota), false);
});
