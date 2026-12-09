import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSubscriptionUsage } from '../src/subscription-usage.mjs';

const now = Date.parse('2026-12-01T10:00:00Z');
const at = seconds => (now / 1000 + seconds).toString();
const model = { provider: 'model-proxy', modelId: 'default' };
const profiles = new Map([
  ['review', { id: 'review', model: { ...model, modelId: 'review' } }],
  ['unmapped', { id: 'unmapped', model: { ...model, modelId: 'unmapped' } }],
]);
const config = { url: 'http://prometheus.example:9090', mappings: '{"default":"codex","review":"agy"}', model, profiles, now: () => now };
function row(provider, metric, value, labels = {}) {
  return { metric: { __name__: `cliproxy_quota_${metric}`, namespace: 'manolo', plugin_id: 'cpa-prometheus', provider,
    auth_index: 'baaaaaaaaaaaaaad', email: 'account@example.invalid', instance: 'private-host', ...labels }, value: [now / 1000, value] };
}
const vector = result => Response.json({ status: 'success', data: { resultType: 'vector', result } });

test('reads a fixed query and returns separate quota windows, banked resets, and exact profile mappings', async () => {
  const read = createSubscriptionUsage({ ...config, fetcher: async (url, opts) => {
    assert.equal(url.origin, config.url);
    assert.equal(url.pathname, '/api/v1/query');
    assert.match(url.searchParams.get('query'), /namespace="manolo"/);
    assert.match(url.searchParams.get('query'), /reset_credit_expires_timestamp_seconds/);
    assert.equal(opts.redirect, 'error');
    assert.equal(opts.headers, undefined);
    return vector([
      row('codex', 'last_success_timestamp_seconds', at(-240)),
      row('codex', 'remaining_ratio', '0', { window: 'five_hour' }),
      row('codex', 'reset_timestamp_seconds', at(3600), { window: 'five_hour' }),
      row('codex', 'remaining_ratio', '0.438599', { window: 'seven_day' }),
      row('codex', 'reset_credits', '2'),
      row('codex', 'reset_credit_expires_timestamp_seconds', at(1800)),
      row('agy', 'last_success_timestamp_seconds', at(-120)),
      row('agy', 'remaining_ratio', '0.98', { window: 'gemini-models-5h' }),
      row('agy', 'remaining_ratio', '0.1', { window: 'claude-and-gpt-models-5h' }),
      row('zai', 'last_success_timestamp_seconds', at(-120)),
    ]);
  } });
  const result = await read();
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.workerDefault, { model: 'default', subscription: 'codex' });
  assert.deepEqual(result.taskProfiles.map(p => p.subscription), ['agy', null]);
  const [codex, agy] = result.subscriptions;
  assert.equal(result.subscriptions.length, 2);
  assert.deepEqual(codex.accounts[0], {
    status: 'reported', fetchedAt: '2026-12-01T09:56:00.000Z',
    windows: [{ window: 'five_hour', remainingPercent: 0, usedPercent: 100, resetsAt: '2026-12-01T11:00:00.000Z' },
      { window: 'seven_day', remainingPercent: 43.86, usedPercent: 56.14 }],
    bankedResets: { count: 2, earliestExpiresAt: '2026-12-01T10:30:00.000Z' },
  });
  assert.deepEqual(agy.accounts[0].windows.map(p => p.window), ['claude-and-gpt-models-5h', 'gemini-models-5h']);
  assert.match(agy.note, /cached/);
  assert.doesNotMatch(JSON.stringify(result), /baaaaaaaaaaaaaad|account@example|private-host/);
});

test('stale, unattributed, conflicting, and past-refresh windows are not usable', async () => {
  const read = createSubscriptionUsage({ ...config, fetcher: async () => vector([
    row('codex', 'last_success_timestamp_seconds', at(-601)),
    row('codex', 'remaining_ratio', '0', { window: 'five_hour' }),
    row('codex', 'reset_credits', '2'),
    row('agy', 'last_success_timestamp_seconds', at(-60)),
    row('agy', 'remaining_ratio', '0', { window: 'weekly' }),
    row('agy', 'remaining_ratio', '0.99', { window: 'weekly' }),
    row('agy', 'remaining_ratio', '0', { window: '5h' }),
    row('agy', 'reset_timestamp_seconds', at(-1), { window: '5h' }),
    row('agy', 'remaining_ratio', '0.8', { window: 'alien', namespace: 'other' }),
    row('agy', 'remaining_ratio', '0.2', { window: '5h', auth_index: 'baaaaaaaaaaaaaac' }),
  ]) });
  const [codex, agy] = (await read()).subscriptions;
  assert.deepEqual(codex.accounts.map(a => a.status), ['stale']);
  assert.deepEqual(agy.accounts.map(a => a.status), ['unknown', 'unknown']);
  for (const account of [...codex.accounts, ...agy.accounts]) {
    assert.equal(account.windows, undefined);
    assert.equal(account.bankedResets, undefined);
  }
});

test('disabled, invalid configuration, unmapped, and source failures are distinct', async () => {
  assert.equal(createSubscriptionUsage({ model, profiles }), undefined);
  assert.throws(() => createSubscriptionUsage({ ...config, url: 'https://user:secret@example.invalid/fwd' }), /root HTTP/);
  assert.throws(() => createSubscriptionUsage({ ...config, mappings: '{"default":"paid"}' }), /MODEL_MAP/);
  const unmapped = createSubscriptionUsage({ ...config, mappings: '{"other":"codex"}', fetcher: () => assert.fail() });
  assert.equal((await unmapped()).status, 'unmapped');
  for (const response of [new Response('private failure', { status: 500 }),
    new Response('x'.repeat(193 * 1024)), Response.json({ warnings: ['partial data'], status: 'success', data: { resultType: 'vector', result: [] } })]) {
    const result = await createSubscriptionUsage({ ...config, fetcher: async () => response })();
    assert.equal(result.status, 'unavailable');
    assert.deepEqual(result.subscriptions, []);
  }
});
