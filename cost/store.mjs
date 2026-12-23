// Durable SQLite ledger for reservations, authorization and metering.
// Stores no prompt or response content. Money is stored as integer micro-USD.

import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import {
  BASE_TIERS,
  TIERS,
  microsToUsd,
  modelAliasForTier,
  reservationMicros,
  tierForModel,
} from './policy.mjs';

const REQUEST_COLUMNS = `
  request_id AS requestId, credential_id AS credentialId, person, project, task,
  root_task AS rootTask, tier, requested_model AS requestedModel, provider,
  provider_model AS providerModel, routing_reason AS routingReason, status,
  reserved_micros AS reservedMicros, cost_micros AS costMicros,
  input_tokens AS inputTokens, output_tokens AS outputTokens,
  cached_input_tokens AS cachedInputTokens, cache_write_tokens AS cacheWriteTokens,
  usage_status AS usageStatus, unpriced, error_code AS errorCode,
  created_at AS createdAt, settled_at AS settledAt, latency_ms AS latencyMs,
  stream, grant_id AS grantId
`;

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function requireText(value, label, max = 1024) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) {
    throw Object.assign(new TypeError(`${label} must be a non-empty string up to ${max} characters`), { code: 'invalid_input' });
  }
  return value;
}

function conflict(message, code = 'conflict') {
  return Object.assign(new Error(message), { status: 409, code });
}

function notFound(message, code = 'not_found') {
  return Object.assign(new Error(message), { status: 404, code });
}

function normalizeAllowedTiers(value) {
  if (value === undefined) return [...BASE_TIERS];
  if (!Array.isArray(value) || value.length === 0) {
    throw Object.assign(new TypeError('allowedTiers must be a non-empty array of tiers'), { code: 'invalid_input' });
  }
  const wanted = new Set();
  for (const tier of value) {
    if (!TIERS.includes(tier)) throw Object.assign(new TypeError(`unknown tier: ${tier}`), { code: 'invalid_input' });
    wanted.add(tier);
  }
  return TIERS.filter((tier) => wanted.has(tier));
}

function mapTask(row) {
  if (!row) return null;
  return {
    task: row.task,
    parentTask: row.parentTask ?? null,
    rootTask: row.rootTask,
    person: row.person,
    project: row.project,
    ceilingMicros: row.ceilingMicros,
    createdAt: row.createdAt,
  };
}

function mapCredential(row) {
  if (!row) return null;
  return {
    credentialId: row.credentialId,
    tokenHash: row.tokenHash,
    person: row.person,
    project: row.project,
    task: row.task,
    rootTask: row.rootTask,
    allowedTiers: JSON.parse(row.allowedTiers),
    active: Boolean(row.active),
    createdAt: row.createdAt,
    revokedAt: row.revokedAt ?? null,
  };
}

function mapRequest(row) {
  if (!row) return null;
  return { ...row, unpriced: Boolean(row.unpriced), stream: Boolean(row.stream) };
}

function emptySummary() {
  return {
    requests: 0,
    active: 0,
    completed: 0,
    interrupted: 0,
    failed: 0,
    refused: 0,
    released: 0,
    unpricedCalls: 0,
    usageMissing: 0,
    spentMicros: 0,
    reservedMicros: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
  };
}

function addToSummary(summary, row) {
  summary.requests += 1;
  if (row.status === 'completed' || row.status === 'interrupted' || row.status === 'failed' || row.status === 'refused' || row.status === 'released') {
    summary[row.status] += 1;
  }
  if (row.status === 'reserved' || row.status === 'in_flight') summary.active += 1;
  if (row.unpriced) summary.unpricedCalls += 1;
  if (row.usageStatus === 'missing') summary.usageMissing += 1;
  if (row.status === 'completed' || row.status === 'interrupted' || row.status === 'failed') {
    summary.spentMicros += row.costMicros ?? 0;
  } else if (row.status === 'reserved' || row.status === 'in_flight') {
    summary.reservedMicros += row.reservedMicros ?? 0;
  }
  summary.inputTokens += row.inputTokens ?? 0;
  summary.outputTokens += row.outputTokens ?? 0;
  summary.cachedInputTokens += row.cachedInputTokens ?? 0;
  summary.cacheWriteTokens += row.cacheWriteTokens ?? 0;
}

function summarize(rows) {
  const summary = emptySummary();
  for (const row of rows) addToSummary(summary, row);
  return summary;
}

function finalizeSummary(summary) {
  const committedMicros = summary.spentMicros + summary.reservedMicros;
  return {
    requests: summary.requests,
    active: summary.active,
    completed: summary.completed,
    interrupted: summary.interrupted,
    failed: summary.failed,
    refused: summary.refused,
    released: summary.released,
    unpricedCalls: summary.unpricedCalls,
    usageMissing: summary.usageMissing,
    spentUsd: microsToUsd(summary.spentMicros),
    reservedUsd: microsToUsd(summary.reservedMicros),
    committedUsd: microsToUsd(committedMicros),
    inputTokens: summary.inputTokens,
    outputTokens: summary.outputTokens,
    cachedInputTokens: summary.cachedInputTokens,
    cacheWriteTokens: summary.cacheWriteTokens,
  };
}

export function hashToken(token) {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export class CostStore {
  constructor(file) {
    if (typeof file !== 'string' || !file) throw new TypeError('dbFile is required');
    this.file = file;
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA busy_timeout = 5000');
    this.db.exec('PRAGMA foreign_keys = ON');
    if (file !== ':memory:') this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS tasks (
        task TEXT PRIMARY KEY,
        parent_task TEXT,
        root_task TEXT NOT NULL,
        person TEXT NOT NULL,
        project TEXT NOT NULL,
        ceiling_micros INTEGER NOT NULL CHECK (ceiling_micros >= 0),
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS credentials (
        id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        person TEXT NOT NULL,
        project TEXT NOT NULL,
        task TEXT NOT NULL,
        root_task TEXT NOT NULL,
        allowed_tiers TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        revoked_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS on_demand_grants (
        id TEXT PRIMARY KEY,
        person TEXT NOT NULL,
        project TEXT NOT NULL,
        task TEXT NOT NULL,
        root_task TEXT NOT NULL,
        evidence TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        consumed_at INTEGER,
        consumed_request_id TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS requests (
        request_id TEXT PRIMARY KEY,
        credential_id TEXT,
        person TEXT,
        project TEXT,
        task TEXT,
        root_task TEXT,
        tier TEXT,
        requested_model TEXT,
        provider TEXT,
        provider_model TEXT,
        routing_reason TEXT NOT NULL,
        status TEXT NOT NULL,
        reserved_micros INTEGER NOT NULL DEFAULT 0,
        cost_micros INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER,
        output_tokens INTEGER,
        cached_input_tokens INTEGER,
        cache_write_tokens INTEGER,
        usage_status TEXT NOT NULL DEFAULT 'none',
        unpriced INTEGER NOT NULL DEFAULT 0,
        error_code TEXT,
        created_at INTEGER NOT NULL,
        dispatched_at INTEGER,
        settled_at INTEGER,
        expires_at INTEGER,
        latency_ms INTEGER,
        stream INTEGER NOT NULL DEFAULT 0,
        grant_id TEXT
      );
      CREATE INDEX IF NOT EXISTS requests_root_task_status ON requests(root_task, status);
      CREATE INDEX IF NOT EXISTS requests_person_idx ON requests(person);
      CREATE INDEX IF NOT EXISTS requests_project_idx ON requests(project);
      CREATE INDEX IF NOT EXISTS requests_task_idx ON requests(task);
      CREATE INDEX IF NOT EXISTS grants_lookup ON on_demand_grants(person, project, task, root_task, consumed_at);
    `);
  }

  close() {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }

  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure; the original error is more useful.
      }
      throw error;
    }
  }

  recoverExpired(now = Date.now()) {
    const stale = this.db
      .prepare("SELECT request_id AS requestId, reserved_micros AS reservedMicros, created_at AS createdAt FROM requests WHERE status IN ('reserved','in_flight') AND expires_at IS NOT NULL AND expires_at <= ?")
      .all(now);
    for (const row of stale) {
      this.db
        .prepare("UPDATE requests SET status = 'interrupted', cost_micros = reserved_micros, usage_status = 'missing', unpriced = 1, error_code = 'reservation_expired', settled_at = ?, latency_ms = ? WHERE request_id = ? AND status IN ('reserved','in_flight')")
        .run(now, now - row.createdAt, row.requestId);
    }
  }

  ensureTask({ task, parentTask = null, person, project, ceilingMicros }) {
    requireText(task, 'task', 200);
    requireText(person, 'person', 200);
    requireText(project, 'project', 200);
    if (parentTask !== null && parentTask !== undefined) requireText(parentTask, 'parentTask', 200);
    return this.transaction(() => {
      const existing = this.db.prepare('SELECT task, parent_task AS parentTask, root_task AS rootTask, person, project, ceiling_micros AS ceilingMicros, created_at AS createdAt FROM tasks WHERE task = ?').get(task);
      if (existing) {
        const parent = parentTask ?? null;
        const ceilingMismatch = ceilingMicros !== undefined && ceilingMicros !== null && ceilingMicros !== existing.ceilingMicros;
        if (existing.person !== person || existing.project !== project || existing.rootTask !== (existing.parentTask ? existing.rootTask : existing.task) || existing.parentTask !== parent || ceilingMismatch) {
          throw conflict('task already exists with different attribution, parent or ceiling', 'task_conflict');
        }
        return mapTask(existing);
      }
      const now = Date.now();
      if (parentTask === null || parentTask === undefined) {
        if (!Number.isSafeInteger(ceilingMicros) || ceilingMicros < 0) {
          throw Object.assign(new TypeError('ceilingUsd or policy.defaultRunCeilingUsd is required for a root task'), { code: 'invalid_input' });
        }
        this.db
          .prepare('INSERT INTO tasks (task, parent_task, root_task, person, project, ceiling_micros, created_at) VALUES (?, NULL, ?, ?, ?, ?, ?)')
          .run(task, task, person, project, ceilingMicros, now);
      } else {
        const parent = this.db.prepare('SELECT task, parent_task AS parentTask, root_task AS rootTask, person, project, ceiling_micros AS ceilingMicros, created_at AS createdAt FROM tasks WHERE task = ?').get(parentTask);
        if (!parent) throw notFound(`parent task not found: ${parentTask}`, 'parent_not_found');
        if (parent.person !== person || parent.project !== project) {
          throw conflict('child task must match parent person and project', 'task_conflict');
        }
        if (ceilingMicros !== undefined && ceilingMicros !== null && ceilingMicros !== parent.ceilingMicros) {
          throw conflict('child task inherits the root ceiling and cannot set a different one', 'task_conflict');
        }
        this.db
          .prepare('INSERT INTO tasks (task, parent_task, root_task, person, project, ceiling_micros, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(task, parentTask, parent.rootTask, person, project, parent.ceilingMicros, now);
      }
      return mapTask(this.db.prepare('SELECT task, parent_task AS parentTask, root_task AS rootTask, person, project, ceiling_micros AS ceilingMicros, created_at AS createdAt FROM tasks WHERE task = ?').get(task));
    });
  }

  ensureCredential({ token, person, project, task, allowedTiers }) {
    requireText(token, 'token', 1024);
    requireText(person, 'person', 200);
    requireText(project, 'project', 200);
    requireText(task, 'task', 200);
    const tiers = normalizeAllowedTiers(allowedTiers);
    const tokenHash = hashToken(token);
    return this.transaction(() => {
      const existing = this.db.prepare('SELECT id AS credentialId, token_hash AS tokenHash, person, project, task, root_task AS rootTask, allowed_tiers AS allowedTiers, active, created_at AS createdAt, revoked_at AS revokedAt FROM credentials WHERE token_hash = ?').get(tokenHash);
      if (existing) {
        const mapped = mapCredential(existing);
        if (!mapped.active) throw conflict('credential token is already revoked', 'credential_conflict');
        if (mapped.person !== person || mapped.project !== project || mapped.task !== task || JSON.stringify(mapped.allowedTiers) !== JSON.stringify(tiers)) {
          throw conflict('credential token already exists with a different binding', 'credential_conflict');
        }
        return { created: false, credential: mapped };
      }
      const taskRow = this.db.prepare('SELECT task, root_task AS rootTask, person, project FROM tasks WHERE task = ?').get(task);
      if (!taskRow) throw notFound(`task not found: ${task}`, 'task_not_found');
      if (taskRow.person !== person || taskRow.project !== project) {
        throw conflict('credential person/project must match the bound task', 'credential_conflict');
      }
      const credentialId = `cred_${randomUUID()}`;
      const now = Date.now();
      this.db
        .prepare('INSERT INTO credentials (id, token_hash, person, project, task, root_task, allowed_tiers, active, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)')
        .run(credentialId, tokenHash, person, project, task, taskRow.rootTask, JSON.stringify(tiers), now);
      return {
        created: true,
        credential: {
          credentialId,
          tokenHash,
          person,
          project,
          task,
          rootTask: taskRow.rootTask,
          allowedTiers: tiers,
          active: true,
          createdAt: now,
          revokedAt: null,
        },
      };
    });
  }

  findCredentialByToken(token) {
    const row = this.db.prepare('SELECT id AS credentialId, token_hash AS tokenHash, person, project, task, root_task AS rootTask, allowed_tiers AS allowedTiers, active, created_at AS createdAt, revoked_at AS revokedAt FROM credentials WHERE token_hash = ?').get(hashToken(token));
    return mapCredential(row);
  }

  revokeCredential(credentialId) {
    requireText(credentialId, 'credentialId', 200);
    return this.transaction(() => {
      const row = this.db.prepare('SELECT id AS credentialId, token_hash AS tokenHash, person, project, task, root_task AS rootTask, allowed_tiers AS allowedTiers, active, created_at AS createdAt, revoked_at AS revokedAt FROM credentials WHERE id = ?').get(credentialId);
      if (!row) return null;
      if (row.active) {
        this.db.prepare('UPDATE credentials SET active = 0, revoked_at = ? WHERE id = ?').run(Date.now(), credentialId);
      }
      return mapCredential(this.db.prepare('SELECT id AS credentialId, token_hash AS tokenHash, person, project, task, root_task AS rootTask, allowed_tiers AS allowedTiers, active, created_at AS createdAt, revoked_at AS revokedAt FROM credentials WHERE id = ?').get(credentialId));
    });
  }

  createOnDemandGrant({ person, project, task, evidence, ttlMs }) {
    requireText(person, 'person', 200);
    requireText(project, 'project', 200);
    requireText(task, 'task', 200);
    requireText(evidence, 'evidence', 500);
    if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) throw Object.assign(new TypeError('ttlMs must be a positive integer'), { code: 'invalid_input' });
    return this.transaction(() => {
      const taskRow = this.db.prepare('SELECT task, root_task AS rootTask, person, project FROM tasks WHERE task = ?').get(task);
      if (!taskRow) throw notFound(`task not found: ${task}`, 'task_not_found');
      if (taskRow.person !== person || taskRow.project !== project) {
        throw conflict('grant person/project must match the bound task', 'grant_conflict');
      }
      const now = Date.now();
      const grantId = `grant_${randomUUID()}`;
      const expiresAt = now + ttlMs;
      this.db
        .prepare('INSERT INTO on_demand_grants (id, person, project, task, root_task, evidence, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(grantId, person, project, task, taskRow.rootTask, evidence, expiresAt, now);
      return { grantId, person, project, task, rootTask: taskRow.rootTask, expiresAt };
    });
  }

  remainingMicros(rootTask) {
    return this.transaction(() => {
      const root = this.db.prepare('SELECT ceiling_micros AS ceilingMicros FROM tasks WHERE task = ?').get(rootTask);
      if (!root) return null;
      const used = this.db
        .prepare("SELECT COALESCE(SUM(CASE WHEN status IN ('reserved','in_flight') THEN reserved_micros WHEN status IN ('completed','interrupted','failed') THEN cost_micros ELSE 0 END), 0) AS used FROM requests WHERE root_task = ?")
        .get(rootTask).used;
      return root.ceilingMicros - used;
    });
  }

  admit({ tokenHash, requestedModel, inputTokens, requestedMaxTokens, policy, providerAvailable = true, stream = false }) {
    return this.transaction(() => {
      const now = Date.now();
      this.recoverExpired(now);
      const requestId = `req_${randomUUID()}`;
      const credentialRow = this.db.prepare('SELECT id AS credentialId, token_hash AS tokenHash, person, project, task, root_task AS rootTask, allowed_tiers AS allowedTiers, active, created_at AS createdAt, revoked_at AS revokedAt FROM credentials WHERE token_hash = ?').get(tokenHash);
      const credential = mapCredential(credentialRow);
      if (!credential || !credential.active) {
        return { admitted: false, requestId, httpStatus: 401, errorCode: 'invalid_credential', message: 'Invalid or revoked gateway credential' };
      }
      const tierName = tierForModel(requestedModel);
      const base = {
        credentialId: credential.credentialId,
        person: credential.person,
        project: credential.project,
        task: credential.task,
        rootTask: credential.rootTask,
        requestedModel: typeof requestedModel === 'string' ? requestedModel : null,
        stream,
      };
      const refuse = ({ tier = null, provider = null, providerModel = null, routingReason, errorCode, unpriced = 0, httpStatus = 400, message }) => {
        this.db
          .prepare(
            `INSERT INTO requests (request_id, credential_id, person, project, task, root_task, tier, requested_model, provider, provider_model, routing_reason, status, reserved_micros, cost_micros, usage_status, unpriced, error_code, created_at, settled_at, latency_ms, stream)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'refused', 0, 0, 'none', ?, ?, ?, ?, 0, ?)`,
          )
          .run(
            requestId,
            base.credentialId,
            base.person,
            base.project,
            base.task,
            base.rootTask,
            tier,
            base.requestedModel,
            provider,
            providerModel,
            routingReason,
            unpriced,
            errorCode,
            now,
            now,
            stream ? 1 : 0,
          );
        return { admitted: false, requestId, httpStatus, errorCode, message };
      };

      if (!tierName) {
        return refuse({
          routingReason: 'unknown_model_alias',
          errorCode: 'model_unknown',
          httpStatus: 400,
          message: 'Unknown model alias; use an exposed operator tier alias',
        });
      }
      const tier = policy.tiers[tierName];
      const providerModel = tier?.model ?? null;
      const provider = tier?.provider ?? null;
      if (!credential.allowedTiers.includes(tierName)) {
        return refuse({
          tier: tierName,
          provider,
          providerModel,
          routingReason: 'credential_tier_not_allowed',
          errorCode: 'tier_not_allowed',
          httpStatus: 403,
          message: 'This credential is not allowed to use that tier',
        });
      }
      if (!tier) {
        return refuse({
          tier: tierName,
          routingReason: 'operator_policy_tier_missing',
          errorCode: 'model_unavailable',
          httpStatus: 503,
          message: 'No operator policy is configured for that tier',
        });
      }
      if (!policy.allowedProviders.includes(tier.provider) || !tier.available || !providerAvailable) {
        return refuse({
          tier: tierName,
          provider,
          providerModel,
          routingReason: tier.available ? 'model_provider_unavailable' : 'operator_policy_disabled',
          errorCode: 'model_unavailable',
          httpStatus: 503,
          message: 'That tier model is unavailable; no fallback or upgrade is performed',
        });
      }
      if (!tier.priced) {
        return refuse({
          tier: tierName,
          provider,
          providerModel,
          routingReason: 'operator_policy_unpriced',
          errorCode: 'unpriced_model',
          unpriced: 1,
          httpStatus: 402,
          message: 'That tier has no operator pricing; paid work is blocked',
        });
      }
      if (!Number.isSafeInteger(inputTokens) || inputTokens < 0) {
        return refuse({
          tier: tierName,
          provider,
          providerModel,
          routingReason: 'invalid_token_estimate',
          errorCode: 'invalid_request',
          httpStatus: 400,
          message: 'Could not estimate request input tokens',
        });
      }
      if (inputTokens > tier.maxInputTokens) {
        return refuse({
          tier: tierName,
          provider,
          providerModel,
          routingReason: 'operator_policy_context_limit',
          errorCode: 'context_exceeded',
          httpStatus: 400,
          message: 'Request exceeds the tier input token limit',
        });
      }
      const effectiveMaxTokens = requestedMaxTokens === undefined || requestedMaxTokens === null ? tier.maxOutputTokens : requestedMaxTokens;
      if (!Number.isSafeInteger(effectiveMaxTokens) || effectiveMaxTokens <= 0) {
        return refuse({
          tier: tierName,
          provider,
          providerModel,
          routingReason: 'invalid_max_tokens',
          errorCode: 'invalid_request',
          httpStatus: 400,
          message: 'max_tokens must be a positive integer',
        });
      }
      if (effectiveMaxTokens > tier.maxOutputTokens) {
        return refuse({
          tier: tierName,
          provider,
          providerModel,
          routingReason: 'operator_policy_output_limit',
          errorCode: 'max_tokens_exceeded',
          httpStatus: 400,
          message: 'Requested max_tokens exceeds the tier output limit',
        });
      }

      let grantId = null;
      if (tierName === 'on-demand') {
        const grant = this.db
          .prepare('SELECT id FROM on_demand_grants WHERE person = ? AND project = ? AND task = ? AND root_task = ? AND consumed_at IS NULL AND expires_at > ? ORDER BY created_at ASC LIMIT 1')
          .get(credential.person, credential.project, credential.task, credential.rootTask, now);
        if (!grant) {
          return refuse({
            tier: tierName,
            provider,
            providerModel,
            routingReason: 'no_explicit_human_grant',
            errorCode: 'on_demand_requires_human_request',
            httpStatus: 403,
            message: 'On demand requires an explicit, unused human-request grant',
          });
        }
        grantId = grant.id;
      }

      const reservedMicros = reservationMicros(tier, inputTokens, effectiveMaxTokens);
      const root = this.db.prepare('SELECT ceiling_micros AS ceilingMicros FROM tasks WHERE task = ?').get(credential.rootTask);
      if (!root) {
        return refuse({
          tier: tierName,
          provider,
          providerModel,
          routingReason: 'root_task_missing',
          errorCode: 'task_not_found',
          httpStatus: 500,
          message: 'The credential root task is missing',
        });
      }
      const used = this.db
        .prepare("SELECT COALESCE(SUM(CASE WHEN status IN ('reserved','in_flight') THEN reserved_micros WHEN status IN ('completed','interrupted','failed') THEN cost_micros ELSE 0 END), 0) AS used FROM requests WHERE root_task = ?")
        .get(credential.rootTask).used;
      if (used + reservedMicros > root.ceilingMicros) {
        return refuse({
          tier: tierName,
          provider,
          providerModel,
          routingReason: 'run_ceiling_would_be_exceeded',
          errorCode: 'budget_exhausted',
          httpStatus: 402,
          message: 'Reservation would exceed the run ceiling; no paid work is dispatched',
        });
      }

      const routingReason = `operator_policy:${tierName}->${tier.provider}/${tier.model}${grantId ? `;human_grant=${grantId}` : ''}`;
      if (grantId) {
        this.db.prepare('UPDATE on_demand_grants SET consumed_at = ?, consumed_request_id = ? WHERE id = ? AND consumed_at IS NULL').run(now, requestId, grantId);
      }
      const expiresAt = now + policy.reservationTtlMs;
      this.db
        .prepare(
          `INSERT INTO requests (request_id, credential_id, person, project, task, root_task, tier, requested_model, provider, provider_model, routing_reason, status, reserved_micros, cost_micros, usage_status, unpriced, created_at, dispatched_at, expires_at, stream, grant_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'in_flight', ?, 0, 'none', 0, ?, ?, ?, ?, ?)`,
        )
        .run(
          requestId,
          base.credentialId,
          base.person,
          base.project,
          base.task,
          base.rootTask,
          tierName,
          base.requestedModel,
          tier.provider,
          tier.model,
          routingReason,
          reservedMicros,
          now,
          now,
          expiresAt,
          stream ? 1 : 0,
          grantId,
        );
      return {
        admitted: true,
        requestId,
        credentialId: base.credentialId,
        person: base.person,
        project: base.project,
        task: base.task,
        rootTask: base.rootTask,
        tier: tierName,
        tierConfig: tier,
        requestedModel: base.requestedModel,
        provider: tier.provider,
        providerModel: tier.model,
        maxOutputTokens: effectiveMaxTokens,
        reservedMicros,
        grantId,
        routingReason,
        createdAt: now,
        expiresAt,
      };
    });
  }

  activeRequest(requestId) {
    return mapRequest(this.db.prepare(`SELECT ${REQUEST_COLUMNS} FROM requests WHERE request_id = ?`).get(requestId));
  }

  settleCompleted({ requestId, usage, usageStatus, unpriced, costMicros, errorCode = null }) {
    return this.transaction(() => {
      const row = this.db.prepare('SELECT request_id AS requestId, status, reserved_micros AS reservedMicros, created_at AS createdAt FROM requests WHERE request_id = ?').get(requestId);
      if (!row) return null;
      if (row.status !== 'reserved' && row.status !== 'in_flight') return this.activeRequest(requestId);
      const now = Date.now();
      let finalCost = costMicros;
      let finalError = errorCode;
      if (finalCost > row.reservedMicros) {
        finalError = finalError ?? 'over_reservation';
      }
      if (errorCode === null && finalCost > row.reservedMicros) finalError = 'over_reservation';
      this.db
        .prepare(
          `UPDATE requests SET status = 'completed', cost_micros = ?, input_tokens = ?, output_tokens = ?, cached_input_tokens = ?, cache_write_tokens = ?, usage_status = ?, unpriced = ?, error_code = ?, settled_at = ?, latency_ms = ? WHERE request_id = ? AND status IN ('reserved','in_flight')`,
        )
        .run(
          finalCost,
          usage?.inputTokens ?? null,
          usage?.outputTokens ?? null,
          usage?.cachedInputTokens ?? null,
          usage?.cacheWriteTokens ?? null,
          usageStatus,
          unpriced ? 1 : 0,
          finalError,
          now,
          now - row.createdAt,
          requestId,
        );
      return this.activeRequest(requestId);
    });
  }

  settleConservative({ requestId, status = 'interrupted', errorCode }) {
    if (status !== 'interrupted' && status !== 'failed') throw new TypeError('invalid conservative settlement status');
    return this.transaction(() => {
      const row = this.db.prepare('SELECT request_id AS requestId, status, reserved_micros AS reservedMicros, created_at AS createdAt FROM requests WHERE request_id = ?').get(requestId);
      if (!row) return null;
      if (row.status !== 'reserved' && row.status !== 'in_flight') return this.activeRequest(requestId);
      const now = Date.now();
      this.db
        .prepare(
          `UPDATE requests SET status = ?, cost_micros = reserved_micros, usage_status = 'missing', unpriced = 1, error_code = ?, settled_at = ?, latency_ms = ? WHERE request_id = ? AND status IN ('reserved','in_flight')`,
        )
        .run(status, errorCode ?? status, now, now - row.createdAt, requestId);
      return this.activeRequest(requestId);
    });
  }

  releaseReservation({ requestId, errorCode }) {
    return this.transaction(() => {
      const row = this.db.prepare('SELECT request_id AS requestId, status, created_at AS createdAt FROM requests WHERE request_id = ?').get(requestId);
      if (!row) return null;
      if (row.status !== 'reserved' && row.status !== 'in_flight') return this.activeRequest(requestId);
      const now = Date.now();
      this.db
        .prepare("UPDATE requests SET status = 'released', cost_micros = 0, usage_status = 'none', unpriced = 0, error_code = ?, settled_at = ?, latency_ms = ? WHERE request_id = ? AND status IN ('reserved','in_flight')")
        .run(errorCode ?? 'released', now, now - row.createdAt, requestId);
      return this.activeRequest(requestId);
    });
  }

  report(policy) {
    this.transaction(() => this.recoverExpired(Date.now()));
    const requestRows = this.db.prepare(`SELECT ${REQUEST_COLUMNS} FROM requests ORDER BY created_at ASC, request_id ASC`).all().map(mapRequest);
    const taskRows = this.db.prepare('SELECT task, parent_task AS parentTask, root_task AS rootTask, person, project, ceiling_micros AS ceilingMicros, created_at AS createdAt FROM tasks ORDER BY created_at ASC, task ASC').all();
    const tasksById = new Map(taskRows.map((row) => [row.task, row]));
    const childrenByParent = new Map();
    for (const row of taskRows) {
      if (!row.parentTask) continue;
      if (!childrenByParent.has(row.parentTask)) childrenByParent.set(row.parentTask, []);
      childrenByParent.get(row.parentTask).push(row.task);
    }
    const subsetTasks = (rootTask) => {
      const result = new Set();
      const stack = [rootTask];
      while (stack.length > 0) {
        const current = stack.pop();
        if (result.has(current)) continue;
        result.add(current);
        for (const child of childrenByParent.get(current) ?? []) stack.push(child);
      }
      return result;
    };

    const totals = finalizeSummary(summarize(requestRows));
    const groupBy = (key) => {
      const groups = new Map();
      for (const row of requestRows) {
        const value = row[key] ?? '(none)';
        if (!groups.has(value)) groups.set(value, []);
        groups.get(value).push(row);
      }
      const output = {};
      for (const [keyName, rows] of [...groups.entries()].sort(([a], [b]) => a.localeCompare(b))) {
        output[keyName] = finalizeSummary(summarize(rows));
      }
      return output;
    };

    const byTask = {};
    const taskIds = new Set([...taskRows.map((row) => row.task), ...requestRows.map((row) => row.task).filter(Boolean)]);
    for (const taskId of [...taskIds].sort()) {
      const taskInfo = tasksById.get(taskId);
      const descendants = subsetTasks(taskId);
      const directRows = requestRows.filter((row) => row.task === taskId);
      const subtreeRows = requestRows.filter((row) => descendants.has(row.task));
      const rootTask = taskInfo?.rootTask ?? taskId;
      const rootInfo = tasksById.get(rootTask);
      const rootRows = requestRows.filter((row) => row.rootTask === rootTask);
      const rootSummary = summarize(rootRows);
      const entry = {
        task: taskId,
        parentTask: taskInfo?.parentTask ?? null,
        rootTask,
        person: taskInfo?.person ?? directRows[0]?.person ?? null,
        project: taskInfo?.project ?? directRows[0]?.project ?? null,
        direct: finalizeSummary(summarize(directRows)),
        includingChildren: finalizeSummary(summarize(subtreeRows)),
      };
      if (rootInfo) {
        entry.rootCeilingUsd = microsToUsd(rootInfo.ceilingMicros);
        if (taskId === rootTask) {
          entry.ceilingUsd = microsToUsd(rootInfo.ceilingMicros);
          entry.committedUsd = microsToUsd(rootSummary.spentMicros + rootSummary.reservedMicros);
          entry.remainingUsd = microsToUsd(Math.max(0, rootInfo.ceilingMicros - (rootSummary.spentMicros + rootSummary.reservedMicros)));
        }
      }
      byTask[taskId] = entry;
    }

    const calls = requestRows.map((row) => ({
      requestId: row.requestId,
      credentialId: row.credentialId,
      person: row.person,
      project: row.project,
      task: row.task,
      rootTask: row.rootTask,
      tier: row.tier,
      requestedModel: row.requestedModel,
      provider: row.provider,
      providerModel: row.providerModel,
      routingReason: row.routingReason,
      status: row.status,
      inputTokens: row.inputTokens,
      outputTokens: row.outputTokens,
      cachedInputTokens: row.cachedInputTokens,
      cacheWriteTokens: row.cacheWriteTokens,
      usageStatus: row.usageStatus,
      unpriced: Boolean(row.unpriced),
      reservedUsd: microsToUsd(row.reservedMicros),
      costUsd: microsToUsd(row.costMicros),
      errorCode: row.errorCode,
      createdAt: new Date(row.createdAt).toISOString(),
      settledAt: row.settledAt === null ? null : new Date(row.settledAt).toISOString(),
      latencyMs: row.latencyMs,
      stream: Boolean(row.stream),
      grantId: row.grantId,
    }));

    return {
      generatedAt: new Date().toISOString(),
      policy: {
        allowedProviders: [...policy.allowedProviders],
        tiers: Object.fromEntries(
          Object.entries(policy.tiers).map(([name, tier]) => [
            name,
            {
              alias: modelAliasForTier(name),
              provider: tier.provider,
              model: tier.model,
              available: tier.available,
              priced: tier.priced,
              maxInputTokens: tier.maxInputTokens,
              maxOutputTokens: tier.maxOutputTokens,
            },
          ]),
        ),
      },
      totals,
      byPerson: groupBy('person'),
      byProject: groupBy('project'),
      byTask,
      calls,
    };
  }
}
