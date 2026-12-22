// Operator policy normalization and token/cost arithmetic for the Roam cost gateway.
// Amounts inside the ledger are integer micro-USD (1 USD = 1_000_000 micros); rates are
// operator-configured USD per million tokens, so tokens * rate is micro-USD.

export const TIERS = ['simple', 'normal', 'hard', 'on-demand'];
export const BASE_TIERS = ['simple', 'normal', 'hard'];
export const TIER_ALIASES = Object.freeze({
  simple: 'manolo-simple',
  normal: 'manolo-normal',
  hard: 'manolo-hard',
  'on-demand': 'manolo-on-demand',
});
const ALIAS_TO_TIER = new Map(Object.entries(TIER_ALIASES).map(([tier, alias]) => [alias, tier]));
const TIER_FIELDS = new Set([
  'provider',
  'model',
  'available',
  'maxInputTokens',
  'maxOutputTokens',
  'inputPerMillion',
  'outputPerMillion',
  'cacheReadPerMillion',
  'cacheWritePerMillion',
]);
const POLICY_FIELDS = new Set([
  'allowedProviders',
  'tiers',
  'reservationTtlMs',
  'defaultRunCeilingUsd',
  'maxRunCeilingUsd',
]);

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function positiveInteger(value, label) {
  if (!Number.isSafeInteger(value) || value <= 0) throw new TypeError(`${label} must be a positive integer`);
  return value;
}

function optionalRate(value, label) {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new TypeError(`${label} must be a non-negative finite number`);
  }
  return value;
}

function optionalUsd(value, label) {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new TypeError(`${label} must be a non-negative finite USD amount`);
  }
  return value;
}

export function normalizePolicy(input) {
  if (!isRecord(input)) throw new TypeError('policy must be an object');
  for (const key of Object.keys(input)) {
    if (!POLICY_FIELDS.has(key)) throw new TypeError(`unknown policy field: ${key}`);
  }
  if (!Array.isArray(input.allowedProviders) || input.allowedProviders.length === 0) {
    throw new TypeError('policy.allowedProviders must be a non-empty array');
  }
  const allowedProviders = [];
  for (const provider of input.allowedProviders) {
    if (typeof provider !== 'string' || !provider) throw new TypeError('invalid provider in allowedProviders');
    if (provider !== 'synthetic') {
      throw new TypeError(`unsupported provider in allowedProviders: ${provider} (this gateway only serves the synthetic provider)`);
    }
    if (!allowedProviders.includes(provider)) allowedProviders.push(provider);
  }

  if (!isRecord(input.tiers)) throw new TypeError('policy.tiers must be an object');
  const tiers = {};
  for (const [name, definition] of Object.entries(input.tiers)) {
    if (!TIERS.includes(name)) throw new TypeError(`unknown tier: ${name}`);
    if (!isRecord(definition)) throw new TypeError(`tier ${name} must be an object`);
    for (const key of Object.keys(definition)) {
      if (!TIER_FIELDS.has(key)) {
        throw new TypeError(`tier ${name} has unsupported field: ${key} (tiers route models only; tools, reasoning and permissions are independent)`);
      }
    }
    if (definition.provider !== 'synthetic' || !allowedProviders.includes(definition.provider)) {
      throw new TypeError(`tier ${name} provider must be an allowed synthetic provider`);
    }
    if (typeof definition.model !== 'string' || !definition.model.trim() || definition.model.length > 200) {
      throw new TypeError(`tier ${name} model must be a non-empty string`);
    }
    if (definition.available !== undefined && typeof definition.available !== 'boolean') {
      throw new TypeError(`tier ${name} available must be a boolean`);
    }
    const maxInputTokens = positiveInteger(definition.maxInputTokens, `tier ${name} maxInputTokens`);
    const maxOutputTokens = positiveInteger(definition.maxOutputTokens, `tier ${name} maxOutputTokens`);
    const inputRate = optionalRate(definition.inputPerMillion, `tier ${name} inputPerMillion`);
    const outputRate = optionalRate(definition.outputPerMillion, `tier ${name} outputPerMillion`);
    if ((inputRate === undefined) !== (outputRate === undefined)) {
      throw new TypeError(`tier ${name} must configure both inputPerMillion and outputPerMillion, or neither`);
    }
    const cacheReadPerMillion = optionalRate(definition.cacheReadPerMillion, `tier ${name} cacheReadPerMillion`);
    const cacheWritePerMillion = optionalRate(definition.cacheWritePerMillion, `tier ${name} cacheWritePerMillion`);
    if (inputRate === undefined && (cacheReadPerMillion !== undefined || cacheWritePerMillion !== undefined)) {
      throw new TypeError(`tier ${name} cache rates require inputPerMillion and outputPerMillion`);
    }
    tiers[name] = {
      provider: definition.provider,
      model: definition.model,
      available: definition.available ?? true,
      maxInputTokens,
      maxOutputTokens,
      priced: inputRate !== undefined,
      inputPerMillion: inputRate,
      outputPerMillion: outputRate,
      cacheReadPerMillion,
      cacheWritePerMillion,
    };
  }

  const reservationTtlMs = input.reservationTtlMs === undefined ? 60_000 : positiveInteger(input.reservationTtlMs, 'policy.reservationTtlMs');
  const defaultRunCeilingUsd = optionalUsd(input.defaultRunCeilingUsd, 'policy.defaultRunCeilingUsd');
  const maxRunCeilingUsd = optionalUsd(input.maxRunCeilingUsd, 'policy.maxRunCeilingUsd');
  if (defaultRunCeilingUsd !== undefined && maxRunCeilingUsd !== undefined && defaultRunCeilingUsd > maxRunCeilingUsd) {
    throw new TypeError('policy.defaultRunCeilingUsd must not exceed policy.maxRunCeilingUsd');
  }
  return {
    allowedProviders,
    tiers,
    reservationTtlMs,
    defaultRunCeilingUsd,
    maxRunCeilingUsd,
  };
}

export function tierForModel(model) {
  return typeof model === 'string' ? (ALIAS_TO_TIER.get(model) ?? null) : null;
}

export function modelAliasForTier(tier) {
  return TIER_ALIASES[tier] ?? null;
}

export function usdToMicros(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new TypeError('USD amount must be a non-negative finite number');
  }
  const micros = Math.floor(value * 1_000_000 + 1e-6);
  if (!Number.isSafeInteger(micros)) throw new RangeError('USD amount is too large');
  return micros;
}

export function microsToUsd(micros) {
  if (!Number.isSafeInteger(micros) || micros < 0) throw new TypeError('micros must be a non-negative safe integer');
  return Number((micros / 1_000_000).toFixed(6));
}

// Worst-case reservation: all prompt tokens at the highest input/cache rate plus the maximum
// output tokens. Guaranteed >= any settled cost for a validated usage within the same limits.
export function reservationMicros(tier, inputTokens, maxOutputTokens) {
  if (typeof tier?.inputPerMillion !== 'number' || typeof tier?.outputPerMillion !== 'number') {
    throw new TypeError('cannot reserve an unpriced tier');
  }
  const inputRate = tier.inputPerMillion;
  const highestRate = Math.max(
    inputRate,
    tier.cacheReadPerMillion ?? inputRate,
    tier.cacheWritePerMillion ?? inputRate,
  );
  const outputRate = tier.outputPerMillion;
  return Math.ceil(inputTokens * highestRate) + Math.ceil(maxOutputTokens * outputRate);
}

export function validateUsage(usage) {
  if (!isRecord(usage)) return null;
  const fields = [
    ['inputTokens', usage.inputTokens],
    ['outputTokens', usage.outputTokens],
    ['cachedInputTokens', usage.cachedInputTokens ?? 0],
    ['cacheWriteTokens', usage.cacheWriteTokens ?? 0],
  ];
  const values = {};
  for (const [name, value] of fields) {
    if (!Number.isSafeInteger(value) || value < 0) return null;
    values[name] = value;
  }
  if (values.cachedInputTokens + values.cacheWriteTokens > values.inputTokens) return null;
  return values;
}

export function settledMicros(tier, usage) {
  if (typeof tier?.inputPerMillion !== 'number' || typeof tier?.outputPerMillion !== 'number') {
    throw new TypeError('cannot price an unpriced tier');
  }
  const validated = validateUsage(usage);
  if (!validated) throw new TypeError('invalid usage');
  const inputRate = tier.inputPerMillion;
  const cachedRate = tier.cacheReadPerMillion ?? inputRate;
  const writeRate = tier.cacheWritePerMillion ?? inputRate;
  const outputRate = tier.outputPerMillion;
  const uncached = validated.inputTokens - validated.cachedInputTokens - validated.cacheWriteTokens;
  const inputCost = uncached * inputRate + validated.cachedInputTokens * cachedRate +
    validated.cacheWriteTokens * writeRate;
  // Round the combined input once. Floating-point addition can still put a split
  // just above the all-at-highest-rate product (e.g. 2, 7, 1 tokens at 0.1).
  const cost = Math.ceil(inputCost) + Math.ceil(validated.outputTokens * outputRate);
  return Math.min(cost, reservationMicros(tier, validated.inputTokens, validated.outputTokens));
}

export function publicPolicy(policy) {
  const tiers = {};
  for (const [name, tier] of Object.entries(policy.tiers)) {
    tiers[name] = {
      alias: TIER_ALIASES[name],
      provider: tier.provider,
      model: tier.model,
      available: tier.available,
      priced: tier.priced,
      maxInputTokens: tier.maxInputTokens,
      maxOutputTokens: tier.maxOutputTokens,
    };
  }
  return { allowedProviders: [...policy.allowedProviders], tiers };
}
