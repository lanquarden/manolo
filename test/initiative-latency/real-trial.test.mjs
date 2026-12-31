// Real disposable Pi Roam testServer trial for the sanitized latency fixture.
// Scripted model + built-in local tool only; no live model, network, credentials
// or slow calls. Constructed records supply the >180s cases.
import assert from 'node:assert/strict';
import { accessSync, constants, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  AssistantEntry,
  BACKGROUND_CONTEXT as ctx,
  ToolResultEntry,
  Workspace,
  until,
  withTicks,
} from '@earendil-works/pi-roam/v1';
import { AgentConversation, ROOT_MAIN } from '@earendil-works/pi-roam/v1/sessions';
import {
  TEST_MODEL_PROVIDER,
  callAnswer,
  owner,
  testModelProvider,
  testServer,
  thingsStore,
} from '@earendil-works/pi-roam/v1/testing';
import {
  LATENCY_GAPS,
  PROVIDER_MESSAGE_BASIS,
  SLOW_THRESHOLD_MS,
  TOOL_ELAPSED_BASIS,
  createLatencyTelemetry,
} from './latency-telemetry.mjs';

function shortTrustedTemp() {
  const candidates = [tmpdir(), '/dev/shm', '/tmp', '/var/tmp'];
  const tried = new Set();
  for (const base of candidates) {
    let real;
    try {
      real = realpathSync(base);
      if (real.length > 32 || tried.has(real)) continue;
      tried.add(real);
      const stat = statSync(real);
      const othersWrite = (stat.mode & 0o002) !== 0;
      const stickyRoot = (stat.mode & 0o1000) !== 0 && stat.uid === 0;
      if (othersWrite && !stickyRoot) continue;
      accessSync(real, constants.W_OK | constants.X_OK);
      return mkdtempSync(join(real, 'lt-'));
    } catch {}
  }
  return mkdtempSync(join(tmpdir(), 'lt-'));
}

test('real disposable Roam transcript supplies genuine tool/provider durations; >180s uses constructed records', { timeout: 90000 }, async (t) => {
  const dir = shortTrustedTemp();
  const envKeys = [
    'TMPDIR', 'HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME',
    'XDG_RUNTIME_DIR', 'MANOLO_DM_DIR', 'MANOLO_DISCORD_DIR', 'MANOLO_STATUS_DIR', 'MANOLO_STATUS_V1',
  ];
  const savedEnv = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
  const savedUmask = process.umask(0o077);
  let server;
  t.after(async () => {
    try {
      await server?.close(ctx);
    } finally {
      for (const key of envKeys) {
        if (savedEnv[key] === undefined) delete process.env[key];
        else process.env[key] = savedEnv[key];
      }
      process.umask(savedUmask);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  const isolated = join(dir, 'env');
  const runtime = join(dir, 'r');
  mkdirSync(isolated, { mode: 0o700 });
  mkdirSync(runtime, { mode: 0o700 });
  process.env.TMPDIR = dir;
  process.env.HOME = isolated;
  process.env.XDG_CONFIG_HOME = join(isolated, 'config');
  process.env.XDG_DATA_HOME = join(isolated, 'data');
  process.env.XDG_STATE_HOME = join(isolated, 'state');
  process.env.XDG_CACHE_HOME = join(isolated, 'cache');
  process.env.XDG_RUNTIME_DIR = runtime;
  process.env.MANOLO_DM_DIR = join(isolated, 'no-dm');
  process.env.MANOLO_DISCORD_DIR = join(isolated, 'no-discord');
  process.env.MANOLO_STATUS_DIR = join(isolated, 'no-status');
  process.env.MANOLO_STATUS_V1 = 'disabled';

  server = await testServer({ plugins: [TEST_MODEL_PROVIDER] }, ctx);
  const by = await owner(server, ctx);
  const client = await server.client(by, ctx);
  const store = await thingsStore(server.host, ctx);
  const root = withTicks(await client.get(Workspace, { workspace: store.pi }, ctx), 'make');
  const { workspace: project } = await root.makeWorkspace(
    { kind: 'pi.coding.project', name: 'Latency trial project', input: { folder: dir, private: true } },
    ctx,
  );
  const projectRef = withTicks(await client.get(Workspace, { workspace: project }, ctx), 'make');
  const provider = await testModelProvider(
    server,
    {
      workspace: project,
      by,
      name: 'latency-secret-provider-name',
      script: [
        callAnswer('bash', { command: 'printf latency-secret-output; sleep 0.05' }),
        'latency-secret-answer',
      ],
    },
    ctx,
  );
  const { workspace: session } = await projectRef.makeWorkspace(
    {
      kind: 'pi.sessions.session',
      name: 'latency-secret-session-name',
      input: { shared: false, model: { provider, model: 'faux-1', thinking: 'off' } },
    },
    ctx,
  );
  const feed = withTicks(
    await client.get(AgentConversation, { session, conversation: ROOT_MAIN }, ctx),
    'send',
  );
  await feed.submit({
    parts: ['latency-secret-prompt'],
    whenBusy: 'followUp',
    requestId: 'latency-secret-request-id',
  }, ctx);
  await until(
    withTicks(await client.get(Workspace, { workspace: session }, ctx), 'present').activity,
    ({ summary }) => summary?.answeredAt > 0 && summary.run === 'idle' && !summary.busy,
    ctx,
  );

  const history = withTicks(
    await client.get(AgentConversation, { session, conversation: ROOT_MAIN }, ctx),
    'read',
  );
  const { items } = await history.entries({ limit: 50, order: 'ascending' }, ctx);
  const toolEntries = items.filter(entry => ToolResultEntry.is(entry));
  const assistantEntries = items.filter(entry => AssistantEntry.is(entry));
  assert.ok(toolEntries.length >= 1, 'real trial must include a tool result entry');
  assert.ok(assistantEntries.length >= 1, 'real trial must include assistant entries');
  const realToolDuration = toolEntries[0].model[0].durationMs;
  const assistantDurations = assistantEntries
    .map(entry => entry.model[0].durationMs)
    .filter(duration => typeof duration === 'number' && Number.isFinite(duration));
  const realProviderDuration = Math.max(...assistantDurations);
  assert.equal(typeof realToolDuration, 'number');
  assert.equal(Number.isFinite(realToolDuration) && realToolDuration > 0, true);
  assert.ok(assistantDurations.length >= 1);
  assert.equal(Number.isFinite(realProviderDuration) && realProviderDuration > 0, true);

  // Controlled clock sits just after real completion, inside the window.
  let clock = Date.now() + 1000;
  const telemetry = createLatencyTelemetry({ enabled: true, now: () => clock });
  const real = telemetry.observeTranscript(items);
  assert.ok(real.categories.toolElapsed.observed >= 1);
  assert.ok(real.categories.providerRequest.observed >= 1);
  assert.ok(real.categories.toolElapsed.maxMs >= realToolDuration);
  assert.ok(real.categories.providerRequest.maxMs >= realProviderDuration);
  assert.equal(real.categories.toolElapsed.basis, TOOL_ELAPSED_BASIS);
  assert.equal(real.categories.providerRequest.basis, PROVIDER_MESSAGE_BASIS);
  assert.equal(real.thresholdMs, SLOW_THRESHOLD_MS);
  // No live slow calls: real durations are ordinary and must not create >180s samples.
  assert.ok(real.samples.every(sample => sample.durationMs > SLOW_THRESHOLD_MS));

  // Constructed public-shape records exercise the threshold without sleeping.
  const slowTool = {
    kind: ToolResultEntry.kind,
    id: 'latency-secret-slow-tool-id',
    conversationId: 'latency-secret-conversation-id',
    model: [{
      role: 'toolResult',
      toolCallId: 'latency-secret-slow-call-id',
      toolName: 'latency-secret-slow-tool-name',
      content: [{ type: 'text', text: 'latency-secret-slow-tool-content' }],
      isError: false,
      timestamp: clock,
      durationMs: 180_000.25,
    }],
  };
  const slowAssistant = {
    kind: AssistantEntry.kind,
    id: 'latency-secret-slow-assistant-id',
    conversationId: 'latency-secret-conversation-id',
    model: [{
      role: 'assistant',
      content: [{ type: 'text', text: 'latency-secret-slow-assistant-content' }],
      api: 'openai-completions',
      provider: 'latency-secret-slow-provider-name',
      model: 'latency-secret-slow-model-name',
      responseId: 'latency-secret-slow-response-id',
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: 'stop',
      // Request started 1000s ago and finished at the controlled clock.
      timestamp: clock - 1_000_000,
      durationMs: 1_000_000,
    }],
  };
  const slow = telemetry.observeTranscript([slowTool, slowAssistant]);
  assert.equal(slow.categories.toolElapsed.overThreshold, 1);
  assert.equal(slow.categories.providerRequest.overThreshold, 1);
  assert.ok(slow.samples.some(sample =>
    sample.category === 'toolElapsed' && sample.durationMs === 180_000.25));
  assert.ok(slow.samples.some(sample =>
    sample.category === 'providerRequest' && sample.durationMs === 1_000_000));
  assert.equal('observeTelemetry' in telemetry, false);
  assert.deepEqual(Object.keys(telemetry).sort(), ['observeTranscript', 'report', 'reset']);
  assert.deepEqual(slow.categories.queueWait, { available: false, reason: LATENCY_GAPS.queueWait });
  assert.deepEqual(slow.categories.delivery, { available: false, reason: LATENCY_GAPS.delivery });
  assert.equal(slow.categories.queueWait.available, false);
  assert.equal(slow.categories.delivery.available, false);
  const allowedStrings = new Set([
    ...Object.keys(slow.categories),
    ...Object.values(slow.categories).flatMap(category => [
      ...(category.basis ? [category.basis] : []),
      ...(category.reason ? [category.reason] : []),
      ...(category.available ? ['available', 'basis', 'observed', 'overThreshold', 'maxMs',
        'missingDuration', 'invalidDuration', 'stale'] : []),
    ]),
    ...slow.samples.map(sample => sample.basis),
    ...slow.samples.map(sample => sample.category),
    'thresholdMs', 'windowMs', 'categories', 'samples', 'droppedEvents', 'truncatedInputs',
    'entries', 'limits', 'maxEvents', 'maxEntriesPerScan', 'reason', 'available', 'category', 'durationMs', 'basis',
  ]);
  const strings = [];
  const visit = value => {
    if (typeof value === 'string') strings.push(value);
    else if (Array.isArray(value)) value.forEach(visit);
    else if (value && typeof value === 'object') {
      for (const [key, item] of Object.entries(value)) { strings.push(key); visit(item); }
    }
  };
  visit(slow);
  for (const value of strings) assert.ok(allowedStrings.has(value), `unexpected report string: ${value}`);

  const serialized = JSON.stringify(slow);
  assert.equal(serialized.includes('latency-secret'), false, 'report must not expose payloads, names or IDs');
  assert.equal(serialized.includes(project), false, 'report must not expose workspace IDs');
  assert.equal(serialized.includes(session), false, 'report must not expose session IDs');
  assert.equal(serialized.includes(toolEntries[0].id), false, 'report must not expose entry IDs');
  assert.equal(serialized.includes('faux-1'), false, 'report must not expose model names');
});
