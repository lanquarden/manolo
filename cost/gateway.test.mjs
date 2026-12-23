import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startGateway } from './gateway.mjs';
import { countInputTokens } from './synthetic.mjs';
import { reservationMicros, settledMicros, usdToMicros } from './policy.mjs';

const ADMIN_TOKEN = 'test-admin-token';

function defaultPolicy() {
  return {
    allowedProviders: ['synthetic'],
    reservationTtlMs: 5000,
    tiers: {
      simple: {
        provider: 'synthetic',
        model: 'synthetic-simple-v1',
        maxInputTokens: 4096,
        maxOutputTokens: 32,
        inputPerMillion: 10,
        outputPerMillion: 20,
        cacheReadPerMillion: 5,
        cacheWritePerMillion: 15,
      },
      normal: {
        provider: 'synthetic',
        model: 'synthetic-normal-v1',
        maxInputTokens: 4096,
        maxOutputTokens: 32,
        inputPerMillion: 100,
        outputPerMillion: 200,
      },
      hard: {
        provider: 'synthetic',
        model: 'synthetic-hard-v1',
        maxInputTokens: 4096,
        maxOutputTokens: 32,
        inputPerMillion: 500,
        outputPerMillion: 1000,
      },
      'on-demand': {
        provider: 'synthetic',
        model: 'synthetic-ondemand-v1',
        maxInputTokens: 4096,
        maxOutputTokens: 32,
        inputPerMillion: 2000,
        outputPerMillion: 4000,
      },
    },
  };
}

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'roam-cost-test-'));
  const dbFile = join(dir, 'cost.sqlite');
  const gateways = [];
  t.after(async () => {
    for (const gateway of gateways.reverse()) {
      try {
        await gateway.close();
      } catch {
        // already closed
      }
    }
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir,
    dbFile,
    async start(options = {}) {
      const gateway = await startGateway({ dbFile, adminToken: ADMIN_TOKEN, ...options });
      gateways.push(gateway);
      return gateway;
    },
  };
}

async function adminPost(gateway, path, body, token = ADMIN_TOKEN) {
  return fetch(`${gateway.origin}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-admin-token': token },
    body: JSON.stringify(body),
  });
}

async function adminJson(gateway, path, body, token = ADMIN_TOKEN) {
  const response = await adminPost(gateway, path, body, token);
  const text = await response.text();
  assert.ok(response.ok, `admin ${path} failed (${response.status}): ${text}`);
  return JSON.parse(text);
}

async function createTask(gateway, { task, person = 'alice', project = 'project-1', ceilingUsd = 1, parentTask } = {}) {
  const body = { task, person, project, ceilingUsd };
  if (parentTask) body.parentTask = parentTask;
  return adminJson(gateway, '/admin/v1/tasks', body);
}

async function createCredential(gateway, { person = 'alice', project = 'project-1', task, allowedTiers } = {}) {
  const body = { person, project, task };
  if (allowedTiers) body.allowedTiers = allowedTiers;
  return adminJson(gateway, '/admin/v1/credentials', body);
}

async function chat(gateway, token, body, { headers = {}, signal } = {}) {
  return fetch(`${gateway.url}/chat/completions`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      ...headers,
    },
    body: JSON.stringify(body),
    signal,
  });
}

function approx(actual, expected, label) {
  assert.ok(Math.abs(actual - expected) < 1e-9, `${label}: expected ${expected}, got ${actual}`);
}

test('mixed input prices round once and floating-point splits stay within the input bound', () => {
  const tier = { inputPerMillion: 0.1, outputPerMillion: 1 };
  const usage = { inputTokens: 10, cachedInputTokens: 7, cacheWriteTokens: 1, outputTokens: 1 };
  assert.equal(settledMicros(tier, usage), 2);
  // 0.2 uncached + 1.4 read + 0.3 write rounds to 2, plus 1 output.
  assert.equal(settledMicros({ ...tier, cacheReadPerMillion: 0.2, cacheWritePerMillion: 0.3 }, usage), 3);
});

test('fractional cache rates cannot push settlement past the reserved ceiling', async (t) => {
  const policy = defaultPolicy();
  Object.assign(policy.tiers.simple, {
    inputPerMillion: 0.1, cacheReadPerMillion: 0.1, cacheWritePerMillion: 0.1,
    outputPerMillion: 1, maxOutputTokens: 1,
  });
  const gateway = await setup(t).start({ policy, synthetic: { cacheReadTokens: 1, cacheWriteTokens: 1 } });
  const task = 'fractional';
  await createTask(gateway, { task, ceilingUsd: 0.000002 });
  const { token } = await createCredential(gateway, { task });
  const body = { model: 'manolo-simple', messages: [{ role: 'user', content: 'one two' }] };
  assert.equal((await chat(gateway, token, body)).status, 200);
  const [call] = gateway.report().calls;
  assert.deepEqual([call.inputTokens, call.cachedInputTokens, call.cacheWriteTokens], [3, 1, 1]);
  assert.equal(call.reservedUsd, 0.000002);
  assert.equal(call.costUsd, call.reservedUsd);
  assert.equal(call.errorCode, null);
  assert.equal((await chat(gateway, token, body)).status, 402);
});

test('routes tiers, attributes from credential only, records cache/child cost and keeps content out', async (t) => {
  const { dbFile, start } = setup(t);
  const gateway = await start({
    policy: defaultPolicy(),
    synthetic: { cacheReadTokens: 3, cacheWriteTokens: 2 },
  });
  await createTask(gateway, { task: 'run-1', ceilingUsd: 1 });
  await createTask(gateway, { task: 'run-1-child', ceilingUsd: 1, parentTask: 'run-1' });
  const rootCredential = await createCredential(gateway, { task: 'run-1', allowedTiers: ['simple', 'normal', 'hard'] });
  const childCredential = await createCredential(gateway, { task: 'run-1-child', allowedTiers: ['simple', 'normal', 'hard'] });

  const rootBody = {
    model: 'manolo-simple',
    messages: [{ role: 'user', content: 'TOP_SECRET_MARKER hello there' }],
    reasoning_effort: 'high',
    tools: [{ type: 'function', function: { name: 'sample_tool' } }],
    user: 'bob',
    metadata: { person: 'bob', task: 'other-task' },
  };
  const rootResponse = await chat(gateway, rootCredential.token, rootBody, {
    headers: {
      'x-manolo-person': 'bob',
      'x-manolo-task': 'other-task',
      'x-manolo-project': 'other-project',
    },
  });
  assert.equal(rootResponse.status, 200);
  const rootRequestId = rootResponse.headers.get('x-manolo-request-id');
  assert.match(rootRequestId, /^req_/);
  const rootJson = await rootResponse.json();
  assert.equal(rootJson.model, 'manolo-simple');
  assert.match(rootJson.choices[0].message.content, /synthetic-simple-v1/);
  assert.match(rootJson.choices[0].message.content, /reasoning high tools 1/);
  assert.equal(rootJson.usage.prompt_tokens_details.cached_tokens, 3);
  assert.equal(rootJson.usage.prompt_tokens_details.cache_write_tokens, 2);

  const childBody = {
    model: 'manolo-normal',
    stream: true,
    messages: [{ role: 'user', content: 'CHILD_SECRET_MARKER stream please' }],
  };
  const childResponse = await chat(gateway, childCredential.token, childBody);
  assert.equal(childResponse.status, 200);
  assert.match(childResponse.headers.get('content-type'), /text\/event-stream/);
  const sse = await childResponse.text();
  assert.match(sse, /data: \[DONE\]/);
  const chunks = sse
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => line.slice(6))
    .filter((data) => data !== '[DONE]')
    .map((data) => JSON.parse(data));
  assert.ok(chunks.some((chunk) => chunk.choices?.[0]?.delta?.content));
  const usageChunk = chunks.find((chunk) => chunk.usage);
  assert.ok(usageChunk, 'stream includes a final usage chunk');
  assert.ok(usageChunk.usage.prompt_tokens > 0);
  assert.equal(chunks[0].model, 'manolo-normal');

  const report = gateway.report();
  assert.equal(report.totals.requests, 2);
  assert.equal(report.totals.completed, 2);
  assert.equal(report.totals.unpricedCalls, 0);
  assert.equal(
    report.totals.cachedInputTokens,
    report.calls.reduce((sum, call) => sum + (call.cachedInputTokens ?? 0), 0),
  );
  assert.equal(
    report.totals.cacheWriteTokens,
    report.calls.reduce((sum, call) => sum + (call.cacheWriteTokens ?? 0), 0),
  );
  assert.ok(report.totals.cachedInputTokens >= 3);
  assert.ok(report.totals.cacheWriteTokens >= 2);
  assert.equal(report.byPerson.alice.completed, 2);
  assert.equal(report.byPerson.bob, undefined);
  assert.equal(report.byProject['project-1'].completed, 2);
  assert.equal(report.byProject['other-project'], undefined);

  const rootCall = report.calls.find((call) => call.requestId === rootRequestId);
  assert.equal(rootCall.person, 'alice');
  assert.equal(rootCall.project, 'project-1');
  assert.equal(rootCall.task, 'run-1');
  assert.equal(rootCall.rootTask, 'run-1');
  assert.equal(rootCall.tier, 'simple');
  assert.equal(rootCall.providerModel, 'synthetic-simple-v1');
  assert.match(rootCall.routingReason, /operator_policy:simple->synthetic\/synthetic-simple-v1/);
  assert.equal(rootCall.cachedInputTokens, 3);
  assert.equal(rootCall.cacheWriteTokens, 2);
  assert.ok(rootCall.costUsd > 0);
  assert.ok(rootCall.reservedUsd >= rootCall.costUsd);
  const childCall = report.calls.find((call) => call.task === 'run-1-child');
  assert.equal(childCall.rootTask, 'run-1');
  assert.equal(childCall.status, 'completed');
  assert.equal(childCall.stream, true);

  const rootTask = report.byTask['run-1'];
  assert.equal(rootTask.direct.completed, 1);
  assert.equal(rootTask.includingChildren.completed, 2);
  const totalCost = rootCall.costUsd + childCall.costUsd;
  approx(rootTask.includingChildren.spentUsd, totalCost, 'root includingChildren spend');
  approx(rootTask.remainingUsd, 1 - totalCost, 'root remaining after children');
  assert.equal(report.byTask['run-1-child'].direct.completed, 1);
  assert.equal(report.byTask['run-1-child'].includingChildren.completed, 1);

  const reportText = JSON.stringify(report);
  assert.equal(reportText.includes('TOP_SECRET_MARKER'), false);
  assert.equal(reportText.includes('CHILD_SECRET_MARKER'), false);
  assert.equal(reportText.includes('"messages"'), false);
  assert.equal(reportText.includes('"content"'), false);
});

test('on demand requires an explicit unused admin grant; automatic retry cannot select it', async (t) => {
  const { start } = setup(t);
  const gateway = await start({ policy: defaultPolicy() });
  await createTask(gateway, { task: 'run-od', ceilingUsd: 1 });
  const credential = await createCredential(gateway, { task: 'run-od', allowedTiers: ['simple', 'normal', 'hard', 'on-demand'] });
  const body = { model: 'manolo-on-demand', messages: [{ role: 'user', content: 'expensive step' }] };

  const spoofed = await chat(gateway, credential.token, { ...body, user: 'human' }, {
    headers: { 'x-manolo-human-request': 'true', 'x-manolo-on-demand': 'yes' },
  });
  assert.equal(spoofed.status, 403);
  assert.equal((await spoofed.json()).error.code, 'on_demand_requires_human_request');

  const wrongAdmin = await adminPost(gateway, '/admin/v1/on-demand-grants', {
    person: 'alice',
    project: 'project-1',
    task: 'run-od',
    evidence: 'ui:approve-1',
  }, 'wrong-admin-token');
  assert.equal(wrongAdmin.status, 401);

  const grant = await adminJson(gateway, '/admin/v1/on-demand-grants', {
    person: 'alice',
    project: 'project-1',
    task: 'run-od',
    evidence: 'ui:approve-1',
  });
  assert.match(grant.grantId, /^grant_/);

  const allowed = await chat(gateway, credential.token, body);
  assert.equal(allowed.status, 200);
  assert.match((await allowed.json()).choices[0].message.content, /synthetic-ondemand-v1/);

  const automaticRetry = await chat(gateway, credential.token, body);
  assert.equal(automaticRetry.status, 403);
  assert.equal((await automaticRetry.json()).error.code, 'on_demand_requires_human_request');

  const report = gateway.report();
  assert.equal(report.totals.completed, 1);
  assert.equal(report.totals.refused, 2);
  const completed = report.calls.find((call) => call.status === 'completed');
  assert.equal(completed.tier, 'on-demand');
  assert.equal(completed.grantId, grant.grantId);
  assert.match(completed.routingReason, new RegExp(`human_grant=${grant.grantId}`));
  assert.ok(completed.costUsd > 0);
  const refused = report.calls.filter((call) => call.status === 'refused');
  assert.ok(refused.every((call) => call.errorCode === 'on_demand_requires_human_request' && call.costUsd === 0));
});

test('simultaneous starts sharing one durable ledger cannot reserve the same remaining ceiling', async (t) => {
  const { dbFile, start } = setup(t);
  const policy = defaultPolicy();
  const body = { model: 'manolo-simple', messages: [{ role: 'user', content: 'race for budget' }] };
  const reservation = reservationMicros(policy.tiers.simple, countInputTokens(body), policy.tiers.simple.maxOutputTokens);
  assert.ok(reservation > 1);
  const ceilingMicros = reservation + 1;
  const ceilingUsd = Number((ceilingMicros / 1_000_000).toFixed(6));

  const gatewayA = await start({ policy });
  await createTask(gatewayA, { task: 'run-race', ceilingUsd });
  const credential = await createCredential(gatewayA, { task: 'run-race', allowedTiers: ['simple'] });
  const gatewayB = await start({ policy });

  const responses = await Promise.all([
    chat(gatewayA, credential.token, body),
    chat(gatewayB, credential.token, body),
  ]);
  const statuses = responses.map((response) => response.status).sort((a, b) => a - b);
  assert.deepEqual(statuses, [200, 402]);
  const refused = responses.find((response) => response.status === 402);
  assert.equal((await refused.json()).error.code, 'budget_exhausted');

  const third = await chat(gatewayA, credential.token, body);
  assert.equal(third.status, 402);
  assert.equal((await third.json()).error.code, 'budget_exhausted');

  const report = gatewayA.report();
  assert.equal(report.totals.completed, 1);
  assert.equal(report.totals.refused, 2);
  assert.equal(report.totals.reservedUsd, 0);
  const completed = report.calls.find((call) => call.status === 'completed');
  assert.ok(completed.costUsd > 0);
  const taskReport = report.byTask['run-race'];
  assert.ok(taskReport.remainingUsd >= 0);
  assert.ok(taskReport.remainingUsd < completed.reservedUsd);
  approx(taskReport.committedUsd, completed.costUsd, 'committed after refused requests');
});

test('unavailable and unpriced models are refused without fallback or spend', async (t) => {
  const { start } = setup(t);
  const policy = defaultPolicy();
  policy.tiers.hard.available = false;
  delete policy.tiers['on-demand'].inputPerMillion;
  delete policy.tiers['on-demand'].outputPerMillion;
  const gateway = await start({ policy });
  await createTask(gateway, { task: 'run-policy', ceilingUsd: 1 });
  const credential = await createCredential(gateway, {
    task: 'run-policy',
    allowedTiers: ['simple', 'normal', 'hard', 'on-demand'],
  });

  const unavailable = await chat(gateway, credential.token, {
    model: 'manolo-hard',
    messages: [{ role: 'user', content: 'try hard' }],
  });
  assert.equal(unavailable.status, 503);
  assert.equal((await unavailable.json()).error.code, 'model_unavailable');

  const normal = await chat(gateway, credential.token, {
    model: 'manolo-normal',
    messages: [{ role: 'user', content: 'normal works' }],
  });
  assert.equal(normal.status, 200);
  assert.match((await normal.json()).choices[0].message.content, /synthetic-normal-v1/);

  const unpriced = await chat(gateway, credential.token, {
    model: 'manolo-on-demand',
    messages: [{ role: 'user', content: 'unpriced step' }],
  });
  assert.equal(unpriced.status, 402);
  assert.equal((await unpriced.json()).error.code, 'unpriced_model');

  const unknown = await chat(gateway, credential.token, {
    model: 'gpt-or-anything-else',
    messages: [{ role: 'user', content: 'unknown model' }],
  });
  assert.equal(unknown.status, 400);
  assert.equal((await unknown.json()).error.code, 'model_unknown');

  const report = gateway.report();
  assert.equal(report.totals.completed, 1);
  assert.equal(report.totals.refused, 3);
  assert.equal(report.totals.unpricedCalls, 1);
  const completed = report.calls.find((call) => call.status === 'completed');
  assert.equal(completed.tier, 'normal');
  assert.equal(completed.providerModel, 'synthetic-normal-v1');
  const unpricedCall = report.calls.find((call) => call.errorCode === 'unpriced_model');
  assert.equal(unpricedCall.unpriced, true);
  assert.equal(unpricedCall.costUsd, 0);
  const unavailableCall = report.calls.find((call) => call.errorCode === 'model_unavailable');
  assert.equal(unavailableCall.tier, 'hard');
  assert.equal(unavailableCall.costUsd, 0);
  assert.equal(unavailableCall.reservedUsd, 0);
  approx(report.byTask['run-policy'].direct.spentUsd, completed.costUsd, 'spend excludes refusals');
});

test('missing usage and interrupted streaming are charged conservatively and flagged unpriced', async (t) => {
  const { start } = setup(t);
  const policy = defaultPolicy();
  const gateway = await start({
    policy,
    synthetic: { omitUsageModels: ['synthetic-normal-v1'], chunkDelayMs: 35 },
  });
  await createTask(gateway, { task: 'run-meter', ceilingUsd: 1 });
  const credential = await createCredential(gateway, {
    task: 'run-meter',
    allowedTiers: ['simple', 'normal'],
  });

  const missingResponse = await chat(gateway, credential.token, {
    model: 'manolo-normal',
    messages: [{ role: 'user', content: 'MISSING_USAGE_MARKER no usage returned' }],
  });
  assert.equal(missingResponse.status, 200);
  const missingRequestId = missingResponse.headers.get('x-manolo-request-id');
  const missingJson = await missingResponse.json();
  assert.equal('usage' in missingJson, false);
  assert.match(missingJson.choices[0].message.content, /synthetic-normal-v1/);

  let afterMissing = gateway.report();
  const missingCall = afterMissing.calls.find((call) => call.requestId === missingRequestId);
  assert.equal(missingCall.status, 'completed');
  assert.equal(missingCall.usageStatus, 'missing');
  assert.equal(missingCall.unpriced, true);
  assert.equal(missingCall.inputTokens, null);
  assert.equal(missingCall.outputTokens, null);
  assert.ok(missingCall.costUsd > 0);
  approx(missingCall.costUsd, missingCall.reservedUsd, 'missing usage charges full reservation');

  const controller = new AbortController();
  const streamResponse = await chat(
    gateway,
    credential.token,
    {
      model: 'manolo-simple',
      stream: true,
      messages: [{ role: 'user', content: 'INTERRUPT_MARKER long enough to abort' }],
    },
    { signal: controller.signal },
  );
  assert.equal(streamResponse.status, 200);
  const interruptedRequestId = streamResponse.headers.get('x-manolo-request-id');
  const reader = streamResponse.body.getReader();
  const firstChunk = await reader.read();
  assert.ok(firstChunk.value && firstChunk.value.length > 0);
  controller.abort();
  try {
    await reader.cancel();
  } catch {
    // stream already aborted
  }

  let interruptedCall;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    const report = gateway.report();
    interruptedCall = report.calls.find((call) => call.requestId === interruptedRequestId);
    if (interruptedCall?.status === 'interrupted') break;
  }
  assert.ok(interruptedCall, 'interrupted call was recorded');
  assert.equal(interruptedCall.status, 'interrupted');
  assert.equal(interruptedCall.usageStatus, 'missing');
  assert.equal(interruptedCall.unpriced, true);
  assert.equal(interruptedCall.errorCode, 'client_aborted');
  assert.ok(interruptedCall.costUsd > 0);
  approx(interruptedCall.costUsd, interruptedCall.reservedUsd, 'interrupted call charges full reservation');

  const finalReport = gateway.report();
  assert.equal(finalReport.totals.completed, 1);
  assert.equal(finalReport.totals.interrupted, 1);
  assert.equal(finalReport.totals.unpricedCalls, 2);
  assert.equal(finalReport.totals.usageMissing, 2);
  approx(finalReport.totals.spentUsd, missingCall.costUsd + interruptedCall.costUsd, 'total spend includes both');
  assert.equal(JSON.stringify(finalReport).includes('MISSING_USAGE_MARKER'), false);
  assert.equal(JSON.stringify(finalReport).includes('INTERRUPT_MARKER'), false);
});

test('ledger and remaining ceiling survive a gateway restart', async (t) => {
  const { dbFile, start } = setup(t);
  const policy = defaultPolicy();
  const body = { model: 'manolo-simple', messages: [{ role: 'user', content: 'persist this spend' }] };
  const reservation = reservationMicros(policy.tiers.simple, countInputTokens(body), policy.tiers.simple.maxOutputTokens);
  const ceilingUsd = Number(((reservation + 1) / 1_000_000).toFixed(6));

  const token = 'persisted-provider-token';
  const first = await start({
    policy,
    tasks: [{ task: 'run-persist', person: 'alice', project: 'project-1', ceilingUsd }],
    credentials: [{ token, person: 'alice', project: 'project-1', task: 'run-persist', allowedTiers: ['simple'] }],
  });
  const response = await chat(first, token, body);
  assert.equal(response.status, 200);
  const requestId = response.headers.get('x-manolo-request-id');
  const before = first.report();
  const beforeCall = before.calls.find((call) => call.requestId === requestId);
  assert.ok(beforeCall.costUsd > 0);
  const beforeRemaining = before.byTask['run-persist'].remainingUsd;
  await first.close();

  const second = await start({ policy });
  const after = second.report();
  const afterCall = after.calls.find((call) => call.requestId === requestId);
  assert.ok(afterCall, 'call persisted across restart');
  assert.equal(afterCall.costUsd, beforeCall.costUsd);
  assert.equal(afterCall.reservedUsd, beforeCall.reservedUsd);
  assert.equal(after.totals.completed, 1);
  approx(after.byTask['run-persist'].remainingUsd, beforeRemaining, 'remaining ceiling after restart');
  assert.ok(after.byTask['run-persist'].remainingUsd < beforeCall.reservedUsd);

  // The persisted credential authenticates, but the persisted ceiling refuses more paid work.
  const blocked = await chat(second, token, body);
  assert.equal(blocked.status, 402);
  assert.equal((await blocked.json()).error.code, 'budget_exhausted');
  const finalReport = second.report();
  assert.equal(finalReport.totals.completed, 1);
  assert.equal(finalReport.totals.refused, 1);
  // Verify the rate helper agrees with the recorded cost (no content in the report).
  const expectedMicros = settledMicros(policy.tiers.simple, {
    inputTokens: beforeCall.inputTokens,
    outputTokens: beforeCall.outputTokens,
    cachedInputTokens: beforeCall.cachedInputTokens,
    cacheWriteTokens: beforeCall.cacheWriteTokens,
  });
  assert.equal(usdToMicros(beforeCall.costUsd), expectedMicros);
});
