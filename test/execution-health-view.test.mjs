import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { Harness, createRegistry, defineExtension, defineTool } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { key } from '../src/relay-config.mjs';
import { HUNG_TOOL_MS } from '../src/execution-health.mjs';
import { executionHealthView, MAX_HEALTH_CANDIDATES } from '../src/execution-health-view.mjs';
import { Sessions, turnService } from '../src/worker.mjs';

// #104's health half of the Task detail read. The synthetic entries have Pi's retained shape; the last test drives a real
// Harness and reads the same page the Task detail reads. The projection is asserted as the workspace sees it: bounded,
// scoped to one conversation, and free of arguments, result text and paths.

const CONVERSATION = 7;
const T0 = Date.parse('2026-02-01T09:00:00Z');

const user = id => ({
  id, conversationId: CONVERSATION, kind: 'pi.user', model: [{ role: 'user', content: 'fixture input secret', timestamp: T0 }],
});
const call = (id, callId, arguments_, name = 'probe', at = T0 + 1_000) => ({
  id, conversationId: CONVERSATION, kind: 'pi.assistant',
  model: [{
    role: 'assistant', timestamp: at, durationMs: 1_000, stopReason: 'toolUse',
    content: [{ type: 'toolCall', id: callId, name, arguments: arguments_ }],
  }],
});
const result = (id, callId, { isError = false, text = 'fixture success', conversationId = CONVERSATION, name = 'probe' } = {}) => ({
  id, conversationId, kind: 'pi.tool-result', data: { diagnostics: [] },
  model: [{
    role: 'toolResult', toolCallId: callId, toolName: name, timestamp: T0 + 3_000 + id, durationMs: 100,
    isError, content: [{ type: 'text', text }],
  }],
});

// One turn that issues `targets.length` identical failing pairs before a final answer. Ids are the only ordering the
// detector uses, so they are assigned in commit order.
function failures(targets) {
  const entries = [user(1)];
  let id = 2;
  for (const target of targets) {
    entries.push(call(id++, `call-${id}`, { target }));
    entries.push(result(id++, `call-${id - 1}`, { isError: true, text: 'fixture failure' }));
  }
  entries.push({
    id, conversationId: CONVERSATION, kind: 'pi.assistant',
    model: [{ role: 'assistant', timestamp: T0 + 20_000, durationMs: 500, stopReason: 'stop', content: [{ type: 'text', text: 'done' }] }],
  });
  return entries;
}

const view = (entries, options = {}) => executionHealthView({ conversationId: CONVERSATION, entries, ...options });

test('a repeated failing operation is one bounded candidate with its streak and retained entry range', () => {
  const health = view(failures(['alpha', 'alpha', 'alpha']), { asOf: T0 + 30_000 });
  assert.equal(health.status, 'attention');
  assert.equal(health.history.complete, true);
  assert.deepEqual(health.history.issues, []);
  assert.equal(health.operations, 3);
  assert.equal(health.repetition.totalCandidates, 1);
  assert.deepEqual(health.repetition.candidates, [{
    tool: 'probe', outcome: 'failed', streak: 3, threshold: 3,
    firstEntryId: 3, crossingEntryId: 7, history: 'complete',
  }]);
  assert.equal(health.lastEntryId, 8);
  assert.equal(health.lastEvidenceAt, T0 + 20_500, 'the last progress instant is Pi’s own measured evidence');
  assert.equal(health.observedAt, T0 + 30_000);
  // The evidence is projected as identifiers and counts: no argument, result text, path or conversation ID crosses.
  const serialized = JSON.stringify(health);
  for (const raw of ['alpha', 'fixture failure', 'fixture input secret', 'conversation:']) {
    assert.equal(serialized.includes(raw), false, `${raw} must not appear in the health projection`);
  }
});

test('the detail page bounds the evidence: a truncated read is incomplete, never a clean execution', () => {
  const health = view(failures(['alpha', 'alpha', 'alpha']), { truncated: true, asOf: T0 + 30_000 });
  assert.equal(health.status, 'incomplete');
  assert.equal(health.history.complete, false);
  assert.deepEqual(health.history.issues, ['page-truncated', 'declared-partial']);
  assert.equal(health.history.truncated, true);
  assert.equal(health.repetition.candidates[0].history, 'incomplete',
    'the observed streak is still reported, with the read that could not support it as final');
});

test('an entry from another conversation is refused as evidence, not silently merged', () => {
  const entries = failures(['alpha', 'alpha', 'alpha']);
  // The foreign entry is the newest and the only unresolved call. If it were merged into this execution it would lend its
  // own tool name, its wait and a hung finding to an execution that never ran it.
  entries.push({
    ...call(entries.at(-1).id + 1, 'foreign-call', { target: 'foreign' }, 'FOREIGN-PROBE', T0 + 21_000),
    conversationId: CONVERSATION + 1,
  });
  const health = view(entries, { asOf: T0 + 21_000 + 1_000 + HUNG_TOOL_MS });
  assert.equal(health.status, 'incomplete');
  assert.equal(health.history.foreignEntries, true);
  assert.ok(health.history.issues.includes('foreign-execution'));
  assert.deepEqual(health.timing.pending, [], 'the foreign pending call is not this execution’s pending call');
  assert.equal(health.timing.findings.some(finding => finding.kind === 'hung-tool'), false,
    'the foreign wait is not this execution’s hung finding');
  assert.equal(JSON.stringify(health).includes('FOREIGN-PROBE'), false);
  assert.equal(health.entries, entries.length - 1, 'the foreign entry is not counted as this execution’s evidence');
  assert.equal(health.lastEntryId, entries.at(-2).id);
});

test('a tool name crosses through the worker’s redactor, not around it', () => {
  const redact = text => String(text).replaceAll('secretToken', '[redacted]');
  const pending = view([user(1), call(2, 'hidden-call', { target: 'x' }, 'secretToken')], {
    asOf: T0 + 1_000 + 1_000 + HUNG_TOOL_MS, redact,
  });
  assert.equal(pending.timing.pending[0].tool, '[redacted]');
  assert.equal(JSON.stringify(pending).includes('secretToken'), false,
    'a name the transcript row redacts must not survive in the panel drawn beside it');

  const repeated = [user(1)];
  let id = 2;
  for (let attempt = 0; attempt < 3; attempt++) {
    repeated.push(call(id++, `call-${id}`, { target: 'x' }, 'secretToken'));
    repeated.push(result(id++, `call-${id - 1}`, { isError: true, text: 'secretToken failure', name: 'secretToken' }));
  }
  const candidate = view(repeated, { redact });
  assert.deepEqual(candidate.repetition.candidates.map(one => one.tool), ['[redacted]']);
  assert.equal(JSON.stringify(candidate).includes('secretToken'), false);

  // A redactor that removes the whole name leaves a readable placeholder instead of an empty row, and a redactor that is
  // not a function is refused rather than silently skipped.
  assert.equal(view([user(1), call(2, 'hidden-call', { target: 'x' }, 'secretToken')], {
    asOf: T0 + 2_000 + HUNG_TOOL_MS, redact: () => '',
  }).timing.pending[0].tool, 'tool');
  assert.throws(() => view([user(1)], { redact: 'not a function' }), TypeError);
});

test('a page that did not retain the turn’s start leaves the turn state unknown, not closed', () => {
  // The detail page holds the newest entries. A long turn truncated at that bound can begin with a hung call and hold no
  // `pi.user` at all - the exact read that used to say a turn was closed while its tool was still waiting.
  const truncatedPage = [call(50, 'still-running', { target: 'slow' }, 'bash', T0 + 100_000)];
  const health = view(truncatedPage, { truncated: true, asOf: T0 + 100_000 + 1_000 + HUNG_TOOL_MS });
  assert.equal(health.timing.pending[0].status, 'hung');
  assert.equal(health.timing.turn.open, null, 'a missing boundary is unknown, not a closed turn');
  assert.equal(health.timing.turn.elapsedMs, null);
  assert.equal(health.timing.turn.lastEvidenceAt, null);

  // A turn whose own boundary *is* on the page still answers, truncated read or not.
  assert.equal(view(failures(['alpha', 'alpha', 'alpha']), { truncated: true, asOf: T0 + 30_000 }).timing.turn.open, false);
  assert.equal(view([user(1), call(2, 'c1', { target: 'x' })], { asOf: T0 + 5_000 }).timing.turn.open, true);
});

test('a pending call is unknown without an observation time and hung only against an explicit one', () => {
  const entries = [user(1), call(2, 'slow-call', { target: 'slow' })];
  const unknown = view(entries);
  assert.equal(unknown.timing.pendingTotal, 1);
  assert.equal(unknown.timing.pending[0].status, 'unknown');
  assert.equal(unknown.timing.pending[0].waitingMs, null);
  assert.equal(unknown.observedAt, null);

  const hung = view(entries, { asOf: T0 + 1_000 + 1_000 + HUNG_TOOL_MS });
  assert.equal(hung.timing.pending[0].status, 'hung');
  assert.ok(hung.timing.pending[0].waitingMs >= HUNG_TOOL_MS);
  assert.equal(hung.timing.findings[0].kind, 'hung-tool');
  assert.equal(hung.status, 'attention');
});

test('an empty page is unavailable and a malformed record is incomplete, not healthy', () => {
  const empty = view([]);
  assert.equal(empty.status, 'unavailable');
  assert.equal(empty.entries, 0);
  assert.equal(empty.history.complete, true, 'an empty page is unavailable, not incomplete');
  const malformed = [{ id: 1, conversationId: CONVERSATION, kind: 'pi.assistant', model: 'not an array' }];
  const health = view(malformed);
  assert.equal(health.status, 'incomplete');
  assert.ok(health.history.issues.includes('unreadable'));
});

test('candidate and finding lists are capped, and the total travels beside the bounded list', () => {
  const entries = [user(1)];
  let id = 2;
  for (let pair = 0; pair < MAX_HEALTH_CANDIDATES + 1; pair++) {
    for (let repetition = 0; repetition < 3; repetition++) {
      entries.push(call(id++, `call-${id}`, { target: `target-${pair}` }));
      entries.push(result(id++, `call-${id - 1}`, { isError: true, text: 'fixture failure' }));
    }
  }
  const health = view(entries, { asOf: T0 + 60_000 });
  assert.equal(health.repetition.totalCandidates, MAX_HEALTH_CANDIDATES + 1);
  assert.equal(health.repetition.candidates.length, MAX_HEALTH_CANDIDATES);
  assert.equal(health.repetition.candidates.at(-1).crossingEntryId, entries.at(-1).id,
    'the newest candidate is the one kept beside the total');
});

// A real pod: Pi Durable on a file, the real turn admission and one probe whose identical arguments produce an identical
// retained result. The health projection reads the same descending page the Task detail reads, so the last test is about
// the real entries and the real page rather than a fixture shaped by hand.
async function createPod(t) {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-execution-health-view-'));
  const path = join(dir, 'pi.sqlite');
  const registry = createRegistry();
  registry.install(defineExtension({
    name: 'execution-health-view-fixture',
    tools: [defineTool({
      name: 'probe', callers: ['model'], replay: 'safe', description: 'Fixture probe for the health-view test.',
      parameters: {
        type: 'object',
        properties: { target: { type: 'string' }, outcome: { type: 'string', enum: ['ok', 'failed'] } },
        required: ['target', 'outcome'], additionalProperties: false,
      },
      async execute(args) {
        return {
          output: [{ type: 'text', text: args.outcome === 'failed' ? 'fixture failure' : 'fixture success' }],
          isError: args.outcome === 'failed',
        };
      },
    })],
  }));
  const plan = { responses: [], final: 'fixture done' };
  const faux = fauxProvider({ provider: 'manolo-fixture', models: [{ id: 'fixture', name: 'fixture', reasoning: false, input: ['text'] }] });
  const provider = { ...faux.provider };
  for (const method of ['stream', 'streamSimple']) {
    provider[method] = (...args) => {
      faux.appendResponses([() => {
        const next = plan.responses.shift();
        return next
          ? fauxAssistantMessage(fauxToolCall('probe', next), { stopReason: 'toolUse' })
          : fauxAssistantMessage(plan.final);
      }]);
      return faux.provider[method](...args);
    };
  }
  const models = createModels();
  models.setProvider(provider);
  const model = { provider: provider.id, modelId: 'fixture' };
  let harness;
  let turns;
  harness = await Harness.open(await openNodeSqliteStorage(path), {
    registry, models, settings: () => ({ extensions: registry.snapshot().installed() }),
  }, context);
  harness.resume();
  turns = turnService(harness, model, undefined, 'Execution health view instructions.', value => value, undefined,
    defineExtension({ name: 'manolo-work-sessions' }), defineExtension({ name: 'manolo-task-orchestrator' }), () => '');
  t.after(async () => {
    await harness.close(context).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });

  const steps = [
    { target: 'alpha', outcome: 'failed' },
    { target: 'alpha', outcome: 'failed' },
    { target: 'alpha', outcome: 'failed' },
  ];
  plan.responses.push(...steps);
  await turns.put('turn-1', { sessionId: key('web-session', 'owner-1', 'agent'), text: 'fixture input secret' });
  const session = await harness.snapshot(Sessions, key('web-session', 'owner-1', 'agent'), context);
  assert.ok(session?.conversationId);
  const conversation = await harness.conversation(session.conversationId, context);
  await conversation.waitForIdle(context);
  const page = await conversation.entries({ order: 'descending' }, 200, undefined, context);
  return { conversationId: session.conversationId, page };
}

test('real retained entries through the detail page project one candidate and carry no raw content', { timeout: 120_000 }, async t => {
  const pod = await createPod(t);
  const health = executionHealthView({
    conversationId: pod.conversationId, entries: pod.page.items,
    truncated: Boolean(pod.page.next), asOf: Date.now(),
  });
  assert.equal(health.status, 'attention');
  assert.equal(health.history.complete, true);
  assert.equal(health.repetition.totalCandidates, 1);
  assert.deepEqual(health.repetition.candidates.map(({ tool, outcome, streak, threshold }) =>
    ({ tool, outcome, streak, threshold })), [{ tool: 'probe', outcome: 'failed', streak: 3, threshold: 3 }]);
  assert.ok(Number.isSafeInteger(health.lastEvidenceAt) && health.lastEvidenceAt > 0);
  assert.ok(Number.isSafeInteger(health.lastEntryId));
  const serialized = JSON.stringify(health);
  for (const raw of ['alpha', 'fixture failure', 'fixture input secret', 'pi.sqlite', '/tmp/']) {
    assert.equal(serialized.includes(raw), false, `${raw} must not appear in the health projection`);
  }
});

test('Slice B: execution health view projects redacted hold state and permittedActions only when held', () => {
  const held = view(failures(['alpha', 'alpha', 'alpha']), {
    asOf: T0 + 30_000,
    redact: value => value.replaceAll('secret', '[redacted]'),
    hold: {
      code: 'repeated_refusal_hold',
      reason: 'Refused with secret token inside reason.',
      at: '2026-02-01T09:01:00.000Z',
      failureClass: 'provider_refusal',
      attempts: 3,
    },
    permittedActions: ['release_hold', 'cancel'],
  });
  assert.equal(held.status, 'attention');
  assert.deepEqual(held.hold, {
    code: 'repeated_refusal_hold',
    reason: 'Refused with [redacted] token inside reason.',
    at: '2026-02-01T09:01:00.000Z',
    failureClass: 'provider_refusal',
    attempts: 3,
  });
  assert.deepEqual(held.permittedActions, ['release_hold', 'cancel']);
  assert.equal(JSON.stringify(held).includes('secret'), false);

  // Even without tool candidates, an active hold marks status as attention.
  const quietHeld = view([user(1)], {
    asOf: T0 + 30_000,
    hold: {
      code: 'unexpected_stop_hold',
      reason: 'Stopped twice.',
      at: '2026-02-01T09:02:00.000Z',
      failureClass: 'unexpected_stop',
      attempts: 2,
    },
    permittedActions: ['release_hold', 'cancel', 'invented_action'],
  });
  assert.equal(quietHeld.status, 'attention');
  assert.deepEqual(quietHeld.permittedActions, ['release_hold', 'cancel']);

  // Incomplete hold missing timestamp or invalid hold code is dropped, and non-held never emits permittedActions.
  const missingAt = view([user(1)], {
    asOf: T0 + 30_000,
    hold: { code: 'unexpected_stop_hold', reason: 'Stopped twice.', failureClass: 'unexpected_stop', attempts: 2 },
    permittedActions: ['release_hold', 'cancel'],
  });
  assert.equal(missingAt.hold, undefined);
  assert.equal(missingAt.permittedActions, undefined);

  const healthy = view([user(1)], { asOf: T0 + 30_000, permittedActions: ['release_hold'] });
  assert.equal(healthy.hold, undefined);
  assert.equal(healthy.permittedActions, undefined);
});
