// Loopback OpenAI Chat Completions-compatible gateway for the Roam trial.
// It routes tier aliases through operator policy, reserves run budget atomically in SQLite,
// meters a synthetic provider, and never contacts a real upstream.

import http from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { CostStore, hashToken } from './store.mjs';
import {
  TIERS,
  microsToUsd,
  normalizePolicy,
  settledMicros,
  tierForModel,
  usdToMicros,
  validateUsage,
} from './policy.mjs';
import { countInputTokens, createSyntheticProvider } from './synthetic.mjs';

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const DEFAULT_GRANT_TTL_MS = 5 * 60 * 1000;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

class GatewayError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'GatewayError';
    this.status = status;
    this.code = code;
  }
}

function abortError() {
  return Object.assign(new Error('request aborted'), { name: 'AbortError', code: 'aborted' });
}

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function requireText(value, label, max = 1024) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) {
    throw new GatewayError(400, 'invalid_request', `${label} must be a non-empty string up to ${max} characters`);
  }
  return value;
}

function sendJson(res, status, body, headers = {}) {
  if (res.headersSent || res.destroyed) return;
  const data = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': data.length,
    'x-content-type-options': 'nosniff',
    ...headers,
  });
  res.end(data);
}

function errorType(status, code) {
  if (status === 401 || status === 403) return 'authentication_error';
  if (status === 402) return 'insufficient_quota';
  if (status === 429) return 'rate_limit_error';
  if (status >= 500) return 'server_error';
  return 'invalid_request_error';
}

function sendError(res, status, code, message, headers = {}) {
  sendJson(
    res,
    status,
    { error: { message, type: errorType(status, code), code } },
    headers,
  );
}

async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  let tooLarge = false;
  try {
    for await (const chunk of req) {
      size += chunk.length;
      if (tooLarge || size > MAX_BODY_BYTES) tooLarge = true;
      else chunks.push(chunk);
    }
  } catch {
    throw new GatewayError(400, 'invalid_request', 'Could not read request body');
  }
  if (tooLarge) throw new GatewayError(413, 'payload_too_large', 'Request body is too large');
  const text = Buffer.concat(chunks).toString('utf8');
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new GatewayError(400, 'invalid_request', 'Request body must be valid JSON');
  }
  if (!isRecord(value)) throw new GatewayError(400, 'invalid_request', 'Request body must be a JSON object');
  return value;
}

function bearerToken(req) {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : null;
}

function safeEqual(left, right) {
  const a = Buffer.from(hashToken(left), 'hex');
  const b = Buffer.from(hashToken(right), 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

function openAiUsage(usage) {
  return {
    prompt_tokens: usage.inputTokens,
    completion_tokens: usage.outputTokens,
    total_tokens: usage.inputTokens + usage.outputTokens,
    prompt_tokens_details: {
      cached_tokens: usage.cachedInputTokens,
      cache_write_tokens: usage.cacheWriteTokens,
    },
  };
}

function taskCeilingMicros(policy, ceilingUsd, { root = true } = {}) {
  let value = ceilingUsd;
  if (value === undefined) {
    if (!root) return undefined;
    value = policy.defaultRunCeilingUsd;
  }
  if (value === undefined) {
    throw new GatewayError(400, 'invalid_request', 'ceilingUsd or policy.defaultRunCeilingUsd is required for a root task');
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new GatewayError(400, 'invalid_request', 'ceilingUsd must be a non-negative finite number');
  }
  if (policy.maxRunCeilingUsd !== undefined && value > policy.maxRunCeilingUsd) {
    throw new GatewayError(400, 'ceiling_exceeds_policy', 'ceilingUsd exceeds the operator policy maximum');
  }
  return usdToMicros(value);
}

function mapThrownError(error) {
  if (error instanceof GatewayError) return error;
  if (error && typeof error.status === 'number' && typeof error.code === 'string') {
    return new GatewayError(error.status, error.code, error.message);
  }
  return new GatewayError(500, 'internal_error', 'Internal gateway error');
}

export async function startGateway(options = {}) {
  if (!isRecord(options)) throw new TypeError('options must be an object');
  if (typeof options.dbFile !== 'string' || !options.dbFile) throw new TypeError('options.dbFile is required');
  const policy = normalizePolicy(options.policy);
  const synthetic = createSyntheticProvider(options.synthetic ?? {});
  const host = options.host ?? '127.0.0.1';
  if (!LOOPBACK_HOSTS.has(host)) throw new TypeError('options.host must be a loopback host');
  const port = options.port ?? 0;
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw new TypeError('options.port must be an integer from 0 to 65535');
  const adminToken = options.adminToken;
  if (adminToken !== undefined && (typeof adminToken !== 'string' || !adminToken.trim() || adminToken.length > 1024)) {
    throw new TypeError('options.adminToken must be a non-empty string when provided');
  }

  const store = new CostStore(options.dbFile);
  let provider;
  try {
    if (options.tasks !== undefined) {
      if (!Array.isArray(options.tasks)) throw new TypeError('options.tasks must be an array');
      for (const task of options.tasks) {
        if (!isRecord(task)) throw new TypeError('options.tasks entries must be objects');
        const ceilingMicros = taskCeilingMicros(policy, task.ceilingUsd, { root: !task.parentTask });
        store.ensureTask({
          task: task.task,
          parentTask: task.parentTask ?? null,
          person: task.person,
          project: task.project,
          ceilingMicros,
        });
      }
    }
    if (options.credentials !== undefined) {
      if (!Array.isArray(options.credentials)) throw new TypeError('options.credentials must be an array');
      for (const credential of options.credentials) {
        if (!isRecord(credential)) throw new TypeError('options.credentials entries must be objects');
        store.ensureCredential({
          token: credential.token,
          person: credential.person,
          project: credential.project,
          task: credential.task,
          allowedTiers: credential.allowedTiers,
        });
      }
    }
    provider = synthetic;
  } catch (error) {
    store.close();
    throw error;
  }

  const activeControllers = new Set();
  const activeWork = new Set();
  let closed = false;

  function settleFromResult(admission, result) {
    let usage = null;
    let usageStatus = 'missing';
    let unpriced = true;
    let costMicros = admission.reservedMicros;
    let errorCode = null;
    if (result?.usage) {
      const validated = validateUsage(result.usage);
      if (
        validated &&
        validated.outputTokens <= admission.maxOutputTokens &&
        validated.inputTokens <= admission.tierConfig.maxInputTokens
      ) {
        usage = validated;
        usageStatus = 'reported';
        unpriced = false;
        costMicros = settledMicros(admission.tierConfig, validated);
        if (costMicros > admission.reservedMicros) errorCode = 'over_reservation';
      } else {
        usageStatus = 'invalid';
        errorCode = 'invalid_usage';
      }
    }
    store.settleCompleted({
      requestId: admission.requestId,
      usage,
      usageStatus,
      unpriced,
      costMicros,
      errorCode,
    });
    return usage;
  }

  function admittedStreamHandler(req, res, rawBody, stream, admission) {
    return (async () => {
      const providerBody = { ...rawBody, model: admission.providerModel };
      if (!stream) {
        let result;
        try {
          result = await provider.complete({
            model: admission.providerModel,
            body: providerBody,
            maxOutputTokens: admission.maxOutputTokens,
          });
        } catch {
          store.settleConservative({ requestId: admission.requestId, status: 'failed', errorCode: 'provider_error' });
          sendError(res, 502, 'provider_error', 'Synthetic provider failed', { 'x-manolo-request-id': admission.requestId });
          return;
        }
        const usage = settleFromResult(admission, result);
        if (res.destroyed) return;
        sendJson(
          res,
          200,
          {
            id: `chatcmpl-${admission.requestId}`,
            object: 'chat.completion',
            created: Math.floor(Date.now() / 1000),
            model: admission.requestedModel,
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: result.text },
                finish_reason: 'stop',
              },
            ],
            ...(usage ? { usage: openAiUsage(usage) } : {}),
          },
          { 'x-manolo-request-id': admission.requestId },
        );
        return;
      }

      const id = `chatcmpl-${admission.requestId}`;
      const created = Math.floor(Date.now() / 1000);
      const model = admission.requestedModel;
      const controller = new AbortController();
      activeControllers.add(controller);
      let responseEnded = false;
      let firstDelta = true;
      const onClose = () => {
        if (!responseEnded) controller.abort();
      };
      res.on('close', onClose);
      req.on('aborted', onClose);
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
        'x-manolo-request-id': admission.requestId,
      });
      res.flushHeaders?.();
      const writeData = (chunk) => {
        if (controller.signal.aborted || res.destroyed || res.writableEnded) throw abortError();
        res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      };
      try {
        const result = await provider.stream({
          model: admission.providerModel,
          body: providerBody,
          maxOutputTokens: admission.maxOutputTokens,
          signal: controller.signal,
          onDelta: async (delta) => {
            writeData({
              id,
              object: 'chat.completion.chunk',
              created,
              model,
              choices: [
                {
                  index: 0,
                  delta: firstDelta ? { role: 'assistant', content: delta } : { content: delta },
                  finish_reason: null,
                },
              ],
            });
            firstDelta = false;
          },
        });
        const usage = settleFromResult(admission, result);
        if (res.destroyed || controller.signal.aborted) return;
        writeData({
          id,
          object: 'chat.completion.chunk',
          created,
          model,
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        });
        if (usage) {
          writeData({
            id,
            object: 'chat.completion.chunk',
            created,
            model,
            choices: [],
            usage: openAiUsage(usage),
          });
        }
        responseEnded = true;
        res.write('data: [DONE]\n\n');
        res.end();
      } catch (error) {
        const aborted = controller.signal.aborted || res.destroyed || error?.name === 'AbortError';
        store.settleConservative({
          requestId: admission.requestId,
          status: aborted ? 'interrupted' : 'failed',
          errorCode: aborted ? 'client_aborted' : 'provider_stream_error',
        });
        responseEnded = true;
        if (!res.destroyed && !res.writableEnded) res.end();
      } finally {
        activeControllers.delete(controller);
        res.off('close', onClose);
        req.off('aborted', onClose);
      }
    })();
  }

  async function handleChatCompletions(req, res) {
    const token = bearerToken(req);
    if (!token) {
      sendError(res, 401, 'invalid_credential', 'Missing gateway credential');
      return;
    }
    const body = await readJsonBody(req);
    if (!Array.isArray(body.messages) || body.messages.length === 0) {
      sendError(res, 400, 'invalid_request', 'messages must be a non-empty array');
      return;
    }
    if (typeof body.model !== 'string' || !body.model) {
      sendError(res, 400, 'invalid_request', 'model must be a non-empty string');
      return;
    }
    if (body.stream !== undefined && typeof body.stream !== 'boolean') {
      sendError(res, 400, 'invalid_request', 'stream must be a boolean when provided');
      return;
    }
    const stream = body.stream === true;
    const maxTokensValues = [body.max_tokens, body.max_completion_tokens].filter((value) => value !== undefined);
    if (maxTokensValues.length === 2 && maxTokensValues[0] !== maxTokensValues[1]) {
      sendError(res, 400, 'invalid_request', 'max_tokens and max_completion_tokens disagree');
      return;
    }
    const requestedMaxTokens = maxTokensValues[0];
    if (requestedMaxTokens !== undefined && (!Number.isSafeInteger(requestedMaxTokens) || requestedMaxTokens <= 0)) {
      sendError(res, 400, 'invalid_request', 'max_tokens must be a positive integer when provided');
      return;
    }

    const inputTokens = countInputTokens(body);
    const tierName = tierForModel(body.model);
    const tierConfig = tierName ? policy.tiers[tierName] : null;
    const providerAvailable = !tierConfig
      ? true
      : Boolean(
          tierConfig.available &&
            policy.allowedProviders.includes(tierConfig.provider) &&
            provider.available(tierConfig.model),
        );
    const admission = store.admit({
      tokenHash: hashToken(token),
      requestedModel: body.model,
      inputTokens,
      requestedMaxTokens: requestedMaxTokens ?? null,
      policy,
      providerAvailable,
      stream,
    });
    if (!admission.admitted) {
      sendError(res, admission.httpStatus, admission.errorCode, admission.message, {
        'x-manolo-request-id': admission.requestId,
      });
      return;
    }
    await admittedStreamHandler(req, res, body, stream, admission);
  }

  async function handleAdmin(req, res, url) {
    if (!adminToken) {
      sendError(res, 403, 'admin_disabled', 'Admin API is disabled; configure adminToken to enable it');
      return;
    }
    const supplied = req.headers['x-admin-token'];
    if (typeof supplied !== 'string' || !safeEqual(supplied, adminToken)) {
      sendError(res, 401, 'invalid_admin_token', 'Invalid admin token');
      return;
    }
    const path = url.pathname;

    if (req.method === 'GET' && path === '/admin/v1/report') {
      sendJson(res, 200, store.report(policy));
      return;
    }

    if (req.method === 'POST' && path === '/admin/v1/tasks') {
      const body = await readJsonBody(req);
      const task = requireText(body.task, 'task', 200);
      const person = requireText(body.person, 'person', 200);
      const project = requireText(body.project, 'project', 200);
      const parentTask = body.parentTask === undefined || body.parentTask === null ? null : requireText(body.parentTask, 'parentTask', 200);
      const ceilingMicros = taskCeilingMicros(policy, body.ceilingUsd, { root: parentTask === null });
      const row = store.ensureTask({ task, parentTask, person, project, ceilingMicros });
      sendJson(res, 200, {
        task: row.task,
        parentTask: row.parentTask,
        rootTask: row.rootTask,
        person: row.person,
        project: row.project,
        ceilingUsd: microsToUsd(row.ceilingMicros),
      });
      return;
    }

    if (req.method === 'POST' && path === '/admin/v1/credentials') {
      const body = await readJsonBody(req);
      const person = requireText(body.person, 'person', 200);
      const project = requireText(body.project, 'project', 200);
      const task = requireText(body.task, 'task', 200);
      const suppliedToken = body.token === undefined ? undefined : requireText(body.token, 'token', 1024);
      const token = suppliedToken ?? `gw_${randomBytes(24).toString('base64url')}`;
      const result = store.ensureCredential({
        token,
        person,
        project,
        task,
        allowedTiers: body.allowedTiers,
      });
      sendJson(res, result.created ? 201 : 200, {
        credentialId: result.credential.credentialId,
        ...(result.created || suppliedToken ? { token } : {}),
        person: result.credential.person,
        project: result.credential.project,
        task: result.credential.task,
        rootTask: result.credential.rootTask,
        allowedTiers: result.credential.allowedTiers,
      });
      return;
    }

    const revokeMatch = /^\/admin\/v1\/credentials\/([^/]+)\/revoke$/.exec(path);
    if (req.method === 'POST' && revokeMatch) {
      const credentialId = decodeURIComponent(revokeMatch[1]);
      const row = store.revokeCredential(credentialId);
      if (!row) throw new GatewayError(404, 'not_found', 'Credential not found');
      sendJson(res, 200, { credentialId: row.credentialId, active: false, revokedAt: row.revokedAt ? new Date(row.revokedAt).toISOString() : null });
      return;
    }

    if (req.method === 'POST' && path === '/admin/v1/on-demand-grants') {
      const body = await readJsonBody(req);
      const person = requireText(body.person, 'person', 200);
      const project = requireText(body.project, 'project', 200);
      const task = requireText(body.task, 'task', 200);
      const evidence = requireText(body.evidence, 'evidence', 500);
      const ttlMs = body.ttlMs === undefined ? DEFAULT_GRANT_TTL_MS : body.ttlMs;
      if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
        throw new GatewayError(400, 'invalid_request', 'ttlMs must be a positive integer');
      }
      const grant = store.createOnDemandGrant({ person, project, task, evidence, ttlMs });
      sendJson(res, 201, {
        grantId: grant.grantId,
        person: grant.person,
        project: grant.project,
        task: grant.task,
        rootTask: grant.rootTask,
        expiresAt: new Date(grant.expiresAt).toISOString(),
      });
      return;
    }

    sendError(res, 404, 'not_found', 'Unknown admin route');
  }

  async function handleRequest(req, res) {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/healthz') {
        sendJson(res, 200, { ok: true });
        return;
      }
      if (url.pathname.startsWith('/admin/v1/')) {
        await handleAdmin(req, res, url);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/v1/models') {
        const token = bearerToken(req);
        if (!token) {
          sendError(res, 401, 'invalid_credential', 'Missing gateway credential');
          return;
        }
        const credential = store.findCredentialByToken(token);
        if (!credential || !credential.active) {
          sendError(res, 401, 'invalid_credential', 'Invalid or revoked gateway credential');
          return;
        }
        const data = [];
        for (const tierName of TIERS) {
          if (!credential.allowedTiers.includes(tierName)) continue;
          const tier = policy.tiers[tierName];
          if (!tier || !tier.available || !policy.allowedProviders.includes(tier.provider) || !provider.available(tier.model)) continue;
          data.push({
            id: { simple: 'manolo-simple', normal: 'manolo-normal', hard: 'manolo-hard', 'on-demand': 'manolo-on-demand' }[tierName],
            object: 'model',
            created: 0,
            owned_by: 'manolo',
          });
        }
        sendJson(res, 200, { object: 'list', data });
        return;
      }
      if (url.pathname === '/v1/chat/completions') {
        if (req.method !== 'POST') {
          sendError(res, 405, 'method_not_allowed', 'Use POST for chat completions');
          return;
        }
        await handleChatCompletions(req, res);
        return;
      }
      sendError(res, 404, 'not_found', 'Unknown route');
    } catch (error) {
      const mapped = mapThrownError(error);
      if (!res.headersSent) sendError(res, mapped.status, mapped.code, mapped.message);
      else if (!res.writableEnded) res.end();
    }
  }

  const server = http.createServer((req, res) => {
    const work = handleRequest(req, res)
      .catch((error) => {
        const mapped = mapThrownError(error);
        try {
          if (!res.headersSent && !res.destroyed) sendError(res, mapped.status, mapped.code, mapped.message);
          else if (!res.writableEnded && !res.destroyed) res.end();
        } catch {
          // The socket is already gone; the durable request state was settled above.
        }
      })
      .finally(() => {
        activeWork.delete(work);
      });
    activeWork.add(work);
  });
  await new Promise((resolve, reject) => {
    const onError = (error) => reject(error);
    server.once('error', onError);
    server.listen(port, host, () => {
      server.off('error', onError);
      resolve();
    });
  });
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  const hostPart = host.includes(':') ? `[${host}]` : host;
  const origin = `http://${hostPart}:${actualPort}`;
  const url = `${origin}/v1`;

  const report = () => store.report(policy);

  async function close() {
    if (closed) return;
    closed = true;
    for (const controller of activeControllers) controller.abort();
    await new Promise((resolve) => {
      try {
        server.close(() => resolve());
      } catch {
        resolve();
      }
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
    });
    await Promise.allSettled([...activeWork]);
    store.close();
  }

  return { url, origin, report, getReport: report, close };
}
