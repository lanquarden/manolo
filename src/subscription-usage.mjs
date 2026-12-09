const PREFIX = 'cliproxy_quota_';
const METRICS = ['remaining_ratio', 'reset_timestamp_seconds', 'last_success_timestamp_seconds',
  'reset_credits', 'reset_credit_expires_timestamp_seconds'];
const PROVIDERS = new Set(['agy', 'codex', 'opencode-go', 'zai']);
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;
const WINDOW = /^[a-z0-9][a-z0-9_-]{0,79}$/;
const MAX_BYTES = 192 * 1024;
const MAX_SERIES = 512;
const MAX_ACCOUNTS = 3;
const MAX_WINDOWS = 8;
const QUERY = `{__name__=~"${PREFIX}(${METRICS.join('|')})",namespace="manolo",plugin_id="cpa-prometheus",provider=~"agy|codex|opencode-go|zai"}`;

function timestamp(seconds) {
  return Number.isFinite(seconds) && seconds > 0 && seconds <= 8.64e12 ? new Date(seconds * 1000).toISOString() : undefined;
}

function project(rows, providers, now) {
  const accounts = new Map([...providers].map(provider => [provider, new Map()]));
  for (const row of rows) {
    const labels = row?.metric;
    const provider = labels?.provider;
    const byId = accounts.get(provider);
    const id = labels?.auth_index;
    const metric = typeof labels?.__name__ === 'string' && labels.__name__.startsWith(PREFIX)
      ? labels.__name__.slice(PREFIX.length) : undefined;
    const sample = row?.value?.[1];
    if (!byId || labels.namespace !== 'manolo' || labels.plugin_id !== 'cpa-prometheus' ||
        typeof id !== 'string' || !/^[0-9a-f]{16}$/.test(id) || !METRICS.includes(metric) ||
        typeof sample !== 'string' || sample.length > 32 || !/^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(sample)) continue;
    const value = Number(sample);
    if (!Number.isFinite(value)) continue;
    let account = byId.get(id);
    if (!account) byId.set(id, account = { windows: new Map(), values: new Map() });
    const isWindow = metric === 'remaining_ratio' || metric === 'reset_timestamp_seconds';
    if (isWindow && (typeof labels.window !== 'string' || !WINDOW.test(labels.window))) continue;
    let dest = account.values;
    if (isWindow) {
      dest = account.windows.get(labels.window);
      if (!dest) account.windows.set(labels.window, dest = new Map());
    }
    // During duplicate scrapes, disagreeing series are unknown rather than whichever happened to arrive last.
    dest.set(metric, !dest.has(metric) || dest.get(metric) === value ? value : null);
  }
  return [...accounts].map(([provider, byId]) => {
    const visible = [...byId.values()].slice(0, MAX_ACCOUNTS).map(({ windows, values }) => {
      const fetched = values.get('last_success_timestamp_seconds');
      const fetchedAt = timestamp(fetched);
      // The deployed CPA exporter polls Codex every 5m. Plugin quotas expire after 5m at the separate exporter.
      const fresh = fetchedAt && now - fetched * 1000 < (provider === 'codex' ? 600_000 : 300_000) && fetched * 1000 <= now + 30_000;
      if (!fresh) return fetchedAt ? { status: 'stale', fetchedAt } : { status: 'unknown' };
      const reported = [...windows].sort(([a], [b]) => a.localeCompare(b)).slice(0, MAX_WINDOWS).flatMap(([window, values]) => {
        const remaining = values.get('remaining_ratio');
        if (!Number.isFinite(remaining) || remaining < 0 || remaining > 1) return [];
        const resetsAt = timestamp(values.get('reset_timestamp_seconds'));
        // A window whose reported reset has passed may already have new allowance. Wait for a new snapshot.
        if (resetsAt && Date.parse(resetsAt) <= now) return [];
        // Report both directions: a reader must never have to infer whether a percentage is allowance left or spent.
        const remainingPercent = Math.round(remaining * 10_000) / 100;
        return [{ window, remainingPercent, usedPercent: Math.round((100 - remainingPercent) * 100) / 100,
          ...(resetsAt && { resetsAt }) }];
      });
      const count = values.get('reset_credits');
      const expiresAt = timestamp(values.get('reset_credit_expires_timestamp_seconds'));
      return { status: reported.length ? 'reported' : 'unknown', fetchedAt,
        ...(reported.length && { windows: reported }),
        ...(windows.size > MAX_WINDOWS && { windowsTruncated: true }),
        ...(provider === 'codex' && Number.isSafeInteger(count) && count >= 0 && {
          bankedResets: { count, ...(count > 0 && expiresAt && { earliestExpiresAt: expiresAt,
            ...(Date.parse(expiresAt) <= now && { earliestExpiryPassed: true }) }) },
        }) };
    });
    return { provider, accounts: visible, ...(!visible.length && { status: 'unknown' }),
      ...(byId.size > MAX_ACCOUNTS && { accountsTruncated: true }),
      ...(provider === 'agy' && { note: 'The proxy can return cached limits without reporting their upstream age. Windows belong to separate model groups.' }) };
  });
}

async function readVector(endpoint, fetcher) {
  const response = await fetcher(endpoint, { redirect: 'error', signal: AbortSignal.timeout(2500) });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error('Prometheus unavailable');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > MAX_BYTES) throw new Error('Prometheus response too large');
    chunks.push(chunk);
  }
  const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (result?.status !== 'success' || result.warnings?.length || result.data?.resultType !== 'vector' ||
      !Array.isArray(result.data.result) || result.data.result.length > MAX_SERIES) throw new Error('Unexpected Prometheus response');
  return result.data.result;
}

export function createSubscriptionUsage({ url, mappings, model, profiles, fetcher = fetch, now = Date.now }) {
  if (url === undefined && mappings === undefined) return undefined;
  const base = URL.parse(url ?? '');
  if (model.provider !== 'model-proxy' || !base || !['http:', 'https:'].includes(base.protocol) || base.username ||
      base.password || base.href !== `${base.origin}/`) throw new Error('Set MANOLO_SUBSCRIPTION_PROMETHEUS_URL to a root HTTP(S) URL on a model-proxy worker.');
  let entries;
  try {
    const value = JSON.parse(mappings);
    if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error();
    entries = Object.entries(value);
    if (!entries.length || entries.length > 64 || entries.some(([id, provider]) => !MODEL_ID.test(id) || !PROVIDERS.has(provider))) throw new Error();
  } catch { throw new Error('Set MANOLO_SUBSCRIPTION_MODEL_MAP to a JSON object mapping exact proxy model IDs to quota providers.'); }
  const byModel = new Map(entries);
  const describe = ({ provider, modelId }) => ({ model: modelId, subscription: provider === 'model-proxy' ? byModel.get(modelId) ?? null : null });
  const workerDefault = describe(model);
  const taskProfiles = [...profiles.values()].map(profile => ({ profile: profile.id, ...describe(profile.model) }));
  const providers = new Set([workerDefault.subscription, ...taskProfiles.map(profile => profile.subscription)].filter(Boolean));
  const endpoint = new URL('/api/v1/query', base);
  endpoint.searchParams.set('query', QUERY);
  let inFlight;
  async function read() {
    const catalog = { workerDefault, taskProfiles };
    if (!providers.size) return { status: 'unmapped', ...catalog, subscriptions: [] };
    try {
      const rows = await readVector(endpoint, fetcher);
      const checked = now();
      return { status: 'ok', checkedAt: new Date(checked).toISOString(), ...catalog, subscriptions: project(rows, providers, checked) };
    } catch { return { status: 'unavailable', ...catalog, subscriptions: [] }; }
  }
  return () => (inFlight ??= read().finally(() => { inFlight = undefined; }));
}
