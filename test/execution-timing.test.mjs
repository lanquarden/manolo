import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { Harness, createRegistry, defineExtension, defineTool } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { key } from '../src/relay-config.mjs';
import {
  HUNG_TOOL_MS, SLOW_INFERENCE_MS, WHOLE_TURN_BACKSTOP_MS, detectRepetitions, detectTiming, executionTimingReport,
} from '../src/execution-health.mjs';
import { Sessions, turnService } from '../src/worker.mjs';
import { readRetainedExecutions, run as runDiagnostic } from '../scripts/execution-health.mjs';

// #96, the timing slice. The synthetic entries below have the exact shape Pi retains (`pi.user`, `pi.assistant`,
// `pi.tool-result`, with a message `timestamp` and, where Pi measures one, `durationMs`); their values are controlled so
// each threshold boundary is exercised exactly. They are fixtures for the projection, not evidence that Pi wrote them:
// one test at the end drives a real Harness on a real SQLite store and reads the real durations Pi measured.
const T0 = Date.parse('2026-01-02T03:00:00Z');

const user = (id, timestamp) => ({ id, kind: 'pi.user', model: [{ role: 'user', content: 'go', timestamp }] });
const assistant = (id, { timestamp, durationMs, calls = [], stopReason = 'toolUse' }) => ({
  id,
  kind: 'pi.assistant',
  model: [{
    role: 'assistant', timestamp, durationMs, stopReason,
    content: calls.map(call => ({ type: 'toolCall', id: call.id, name: 'probe', arguments: { target: call.target } })),
  }],
});
const result = (id, callId, { timestamp, durationMs, text = 'fixture result' }) => ({
  id,
  kind: 'pi.tool-result',
  data: { diagnostics: [] },
  model: [{
    role: 'toolResult', toolCallId: callId, toolName: 'probe', timestamp, durationMs, isError: false,
    content: [{ type: 'text', text }],
  }],
});

// A complete turn: one inference issues two calls that run in parallel, then the final answer. Inference is 5 s + 8 s;
// the tools run 600 s each but overlap almost completely. That is the distinction the report exists to make: 20 minutes of
// tool runtime is not 20 minutes of inference, and the overlap is legitimate rather than a stall.
function overlappingEntries() {
  return [
    user(1, T0),
    assistant(10, { timestamp: T0 + 1_000, durationMs: 5_000, calls: [{ id: 'a', target: 'alpha' }, { id: 'b', target: 'beta' }] }),
    result(12, 'a', { timestamp: T0 + 606_000, durationMs: 600_000 }),
    result(14, 'b', { timestamp: T0 + 607_000, durationMs: 600_000 }),
    assistant(20, { timestamp: T0 + 607_500, durationMs: 8_000, stopReason: 'stop' }),
  ];
}

const reportOf = (entries, options) => executionTimingReport([{ id: 'conversation:1', entries }], options);

test('legitimate overlapping tools are reported as overlap, not as slow inference', () => {
  const report = reportOf(overlappingEntries(), { asOf: T0 + 620_000 });
  const [execution] = report.executions;

  // Inference is only the measured model requests. The 20 minutes the tools took did not make either request longer.
  assert.equal(execution.inference.requests, 2);
  assert.equal(execution.inference.totalMs, 13_000);
  assert.equal(execution.inference.longestMs, 8_000);
  assert.equal(execution.inference.slow, false);
  assert.equal(execution.inference.longest.entryId, 20);

  // Two 600 s tools, overlapping by 599 s: the sum is 1,200 s, the wall time is 601 s.
  assert.deepEqual({
    completed: execution.tools.completed,
    known: execution.tools.known,
    unknown: execution.tools.unknown,
    totalMs: execution.tools.totalMs,
    wallMs: execution.tools.wallMs,
    overlapMs: execution.tools.overlapMs,
    overlappingCalls: execution.tools.overlappingCalls,
  }, { completed: 2, known: 2, unknown: 0, totalMs: 1_200_000, wallMs: 601_000, overlapMs: 599_000, overlappingCalls: 1 });
  assert.equal(execution.tools.longest.durationMs, 600_000);
  assert.equal(execution.tools.overlapping, true);

  // The turn is closed at its last committed evidence; an idle conversation does not grow a turn clock after it ended.
  assert.equal(execution.turn.last.open, false);
  assert.equal(execution.turn.last.observedElapsedMs, 615_500);
  assert.equal(execution.turn.last.openElapsedMs, null);
  assert.equal(execution.turn.last.backstop, false);
  assert.deepEqual(execution.findings, []);
  assert.equal(report.readOnly, true);
  assert.equal(report.wake, false);
  assert.equal(report.cancellation, false);
  assert.equal(report.leaseInput, false);
});

test('uninterrupted inference is bounded on its own, at the exact threshold', () => {
  const request = durationMs => reportOf([
    user(1, T0),
    assistant(2, { timestamp: T0 + 1_000, durationMs, stopReason: 'stop' }),
  ]);
  const below = request(SLOW_INFERENCE_MS - 1).executions[0];
  assert.equal(below.inference.slow, false);
  assert.deepEqual(below.findings, []);

  const at = request(SLOW_INFERENCE_MS).executions[0];
  assert.equal(at.inference.slow, true);
  assert.equal(at.inference.slowRequests, 1);
  assert.deepEqual(at.findings.map(finding => finding.kind), ['slow-inference']);
  assert.deepEqual(at.findings[0].evidence, {
    requests: 1, longestMs: SLOW_INFERENCE_MS, firstEntryId: 2, entryId: 2,
  });

  // A long wall time made of many short inferences never trips it, and neither does a long completed tool.
  const manyShort = reportOf([
    user(1, T0),
    assistant(2, { timestamp: T0 + 1_000, durationMs: 30_000, calls: [{ id: 'a', target: 'alpha' }] }),
    result(3, 'a', { timestamp: T0 + 1_831_000, durationMs: 1_800_000 }),
    assistant(4, { timestamp: T0 + 1_832_000, durationMs: 30_000, stopReason: 'stop' }),
  ]).executions[0];
  assert.equal(manyShort.inference.longestMs, 30_000);
  assert.equal(manyShort.inference.slow, false);
  assert.deepEqual(manyShort.findings, [], 'a legitimate 30-minute tool crosses no timing bound');
});

test('a hung tool needs an explicit observation time and a trustworthy start; neither is invented', () => {
  const entries = [
    user(1, T0),
    assistant(2, { timestamp: T0 + 1_000, durationMs: 5_000, calls: [{ id: 'a', target: 'alpha' }] }),
  ];
  const callStart = T0 + 6_000;

  // No observation time: the pending call is reported, its wait is unknown, and no hung finding is minted.
  const noObservation = detectTiming({ id: 'conversation:1', entries });
  assert.deepEqual(noObservation.pending, [{
    tool: 'probe', callId: 'a', callEntryId: 2, startedAt: callStart, waitingMs: null, status: 'unknown',
    reason: 'no observation time was supplied, so a pending call has no measured wait',
  }]);
  assert.deepEqual(noObservation.findings, []);

  const at = asOf => detectTiming({ id: 'conversation:1', entries, asOf });
  assert.equal(at(callStart + HUNG_TOOL_MS - 1).pending[0].status, 'observed');
  assert.deepEqual(at(callStart + HUNG_TOOL_MS - 1).findings, []);
  assert.equal(at(callStart + HUNG_TOOL_MS).pending[0].status, 'hung');
  assert.deepEqual(at(callStart + HUNG_TOOL_MS).findings.map(finding => finding.kind), ['hung-tool']);
  assert.equal(at(callStart + HUNG_TOOL_MS).turn.last.openElapsedMs, callStart + HUNG_TOOL_MS - T0,
    'the finding is on the pending call, and the open turn is measured to the same explicit instant');

  // An observation before the call start cannot measure a wait, and it cannot rewind the turn clock either.
  const early = at(T0);
  assert.equal(early.pending[0].status, 'unknown');
  assert.match(early.pending[0].reason, /precedes the call start/);
  assert.equal(early.turn.last.openElapsedMs, null);
  assert.match(early.turn.last.reason, /precedes the last committed evidence/);
  assert.deepEqual(early.findings, []);

  // A legacy response with no measured duration gives no start. The call is still pending, but its wait is unknown rather
  // than measured from the response's timestamp alone.
  const legacy = detectTiming({
    id: 'conversation:1',
    entries: [user(1, T0), assistant(2, {
      timestamp: T0 + 1_000, durationMs: undefined, calls: [{ id: 'a', target: 'alpha' }],
    })],
    asOf: T0 + 90 * 60_000,
  });
  assert.equal(legacy.pending[0].status, 'unknown');
  assert.equal(legacy.pending[0].startedAt, null);
  assert.match(legacy.pending[0].reason, /no measured duration/);
  assert.deepEqual(legacy.findings, []);
});

test('a legitimate long execution crosses no tool or turn bound; the whole-turn backstop is separate', () => {
  // One 30-minute command is the worker's own bash ceiling, so it is legitimate and not a hang.
  const longTool = reportOf([
    user(1, T0),
    assistant(2, { timestamp: T0 + 1_000, durationMs: 1_000, calls: [{ id: 'a', target: 'alpha' }] }),
    result(3, 'a', { timestamp: T0 + 1_804_000, durationMs: 1_800_000 }),
    assistant(4, { timestamp: T0 + 1_805_000, durationMs: 2_000, stopReason: 'stop' }),
  ]).executions[0];
  assert.equal(longTool.tools.completed, 1);
  assert.equal(longTool.tools.longest.durationMs, 1_800_000);
  assert.deepEqual(longTool.findings, []);

  // Four such commands in one turn stay under every per-operation bound but cross the loose whole-turn backstop, which is
  // what an outer bound is for: the report names the turn, not the individual calls.
  const entries = [user(1, T0)];
  let at = T0 + 1_000;
  let id = 2;
  for (let index = 0; index < 4; index += 1) {
    const callId = `c${index}`;
    entries.push(assistant(id, { timestamp: at, durationMs: 1_000, calls: [{ id: callId, target: `t${index}` }] }));
    at += 1_801_000;
    entries.push(result(id + 1, callId, { timestamp: at, durationMs: 1_800_000 }));
    at += 1_000;
    id += 2;
  }
  entries.push(assistant(id, { timestamp: at, durationMs: 1_000, stopReason: 'stop' }));
  const backstop = reportOf(entries).executions[0];
  assert.equal(backstop.tools.known, 4);
  assert.equal(backstop.tools.longest.durationMs, 1_800_000);
  assert.equal(backstop.turn.last.open, false);
  assert.ok(backstop.turn.last.elapsedMs >= WHOLE_TURN_BACKSTOP_MS, `turn elapsed ${backstop.turn.last.elapsedMs}`);
  assert.equal(backstop.turn.last.backstop, true);
  assert.deepEqual(backstop.findings.map(finding => finding.kind), ['whole-turn-backstop']);
  assert.equal(backstop.findings[0].evidence.open, false);
});

test('a renewed lease is not a clock: lease records and lease fields neither reset nor advance timing', () => {
  const base = overlappingEntries();
  const once = executionTimingReport([{ id: 'conversation:1', entries: base }]);
  const replay = executionTimingReport([{ id: 'conversation:1', entries: base }]);
  assert.deepEqual(replay, once, 'replaying the same retained evidence is the same report');

  // A lease renewal committed in the middle of the long tool run. It is a kind the timing projection does not read, and an
  // execution record may carry a lease field the projection does not accept as a clock. Neither changes a measured value.
  const withLease = executionTimingReport([{
    id: 'conversation:1',
    lease: { renewedAt: T0 + 300_000, expiresAt: T0 + 900_000, renewals: 7 },
    entries: [
      user(1, T0),
      assistant(10, { timestamp: T0 + 1_000, durationMs: 5_000, calls: [{ id: 'a', target: 'alpha' }, { id: 'b', target: 'beta' }] }),
      { id: 11, kind: 'pi.lease', data: { renewedAt: T0 + 300_000, expiresAt: T0 + 900_000, renewals: 7 } },
      result(12, 'a', { timestamp: T0 + 606_000, durationMs: 600_000 }),
      result(14, 'b', { timestamp: T0 + 607_000, durationMs: 600_000 }),
      assistant(20, { timestamp: T0 + 607_500, durationMs: 8_000, stopReason: 'stop' }),
    ],
  }]);
  const [plain] = once.executions;
  const [leased] = withLease.executions;
  assert.equal(leased.entries, plain.entries + 1, 'the lease record was retained');
  assert.deepEqual(leased.inference, plain.inference, 'inference timing is unchanged by a lease renewal');
  assert.deepEqual(leased.tools, plain.tools, 'tool timing is unchanged by a lease renewal');
  assert.deepEqual(leased.turn, plain.turn, 'the turn clock starts at the user message, not at a lease');
  assert.deepEqual(leased.findings, plain.findings);

  // Moving the observation instant forward measures a longer pending wait; it does not reset or re-date the inference or
  // turn clocks, and a lease would be just as inert.
  const pending = [
    user(1, T0),
    assistant(2, { timestamp: T0 + 1_000, durationMs: 5_000, calls: [{ id: 'a', target: 'alpha' }] }),
  ];
  const first = detectTiming({ id: 'conversation:1', entries: pending, asOf: T0 + 60_000 });
  const second = detectTiming({ id: 'conversation:1', entries: pending, asOf: T0 + 120_000 });
  assert.deepEqual(second.inference, first.inference);
  assert.equal(second.turn.last.startedAt, first.turn.last.startedAt);
  assert.equal(second.turn.last.observedElapsedMs, first.turn.last.observedElapsedMs);
  assert.equal(second.pending[0].waitingMs - first.pending[0].waitingMs, 60_000);
  assert.equal(second.pending[0].status, 'observed');
});

test('the timing projection guards its observation input and marks an incomplete history', () => {
  const entries = overlappingEntries();
  for (const bad of [-1, 1.5, '2026-01-02T03:00:00Z', Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => detectTiming({ id: 'conversation:1', entries, asOf: bad }), /non-negative integer/);
  }
  assert.throws(() => executionTimingReport([{ id: 'duplicate', entries }, { id: 'duplicate', entries }]), /unique/);
  assert.throws(() => executionTimingReport([{ id: '', entries }]), /stable id/);

  const incomplete = executionTimingReport([{ id: 'conversation:1', entries, complete: false, reason: 'copy cut short' }]);
  assert.equal(incomplete.executions[0].history.complete, false);
  assert.equal(incomplete.summary.incompleteExecutions, 1);

  // A result removed while later rounds remain is already an incomplete repetition history; timing carries the same
  // label on the execution and every finding, rather than presenting a partial sequence as the whole turn.
  const missing = entries.filter(entry => entry.id !== 12);
  const partial = reportOf(missing);
  assert.equal(partial.executions[0].history.complete, false);
  assert.match(partial.executions[0].history.reason, /no retained result while a later round exists/);

  const slowPartial = executionTimingReport([{
    id: 'conversation:1', complete: false, reason: 'copy cut short',
    entries: [user(1, T0), assistant(2, { timestamp: T0 + 1_000, durationMs: SLOW_INFERENCE_MS, stopReason: 'stop' })],
  }]);
  assert.equal(slowPartial.findings[0].history, 'incomplete');
});

test('a malformed measurement stays unknown and no text from the call or result reaches the report', () => {
  // A string timestamp, a negative duration and a fractional duration are not Pi measurements. Each is reported as unknown,
  // never clamped or rounded into a plausible clock, and the call's own start becomes unknown with it.
  const entries = [
    user(1, T0),
    assistant(2, { timestamp: T0 + 1_000, durationMs: 5_000, calls: [{ id: 'a', target: 'alpha' }] }),
    { id: 3, kind: 'pi.assistant', model: [{ role: 'assistant', timestamp: String(T0 + 2_000), durationMs: -1, stopReason: 'stop', content: [{ type: 'text', text: 'fixture result' }] }] },
    result(4, 'a', { timestamp: T0 + 6_100, durationMs: 1.5, text: 'fixture result' }),
  ];
  const execution = detectTiming({ id: 'conversation:1', entries });
  assert.equal(execution.entries, 4);
  assert.equal(execution.inference.unknown, 1, 'the malformed request has no measured duration');
  assert.equal(execution.inference.requests, 2);
  assert.equal(execution.inference.longestMs, 5_000);
  assert.equal(execution.tools.completed, 1);
  assert.equal(execution.tools.known, 0, 'a fractional runtime is not rounded into a measurement');
  assert.equal(execution.tools.unknown, 1);
  assert.equal(execution.tools.wallMs, 0);

  const serialized = JSON.stringify(reportOf(entries));
  for (const raw of ['alpha', 'fixture result', 'conversation:1']) {
    assert.equal(serialized.includes(raw), raw === 'conversation:1', `${raw} must not appear in the timing readings or findings`);
  }
});

test('a sibling result does not end the round; the remaining call is pending and can be hung', () => {
  const callAt = T0 + 6_000;
  const entries = [
    user(1, T0),
    assistant(2, {
      timestamp: T0 + 1_000, durationMs: 5_000,
      calls: [{ id: 'slow', target: 'alpha' }, { id: 'fast', target: 'beta' }],
    }),
    // Only the fast sibling finished. Its result entry is newer than the assistant entry, but it is not a later round.
    result(3, 'fast', { timestamp: T0 + 6_100, durationMs: 100 }),
  ];
  const asOf = callAt + 4_000_000;
  const timing = detectTiming({ id: 'conversation:1', entries, asOf });
  assert.equal(timing.history.complete, true, 'a sibling result is not proof that the round ended');
  assert.equal(timing.tools.completed, 1);
  assert.equal(timing.tools.known, 1);
  assert.equal(timing.pending.length, 1);
  assert.equal(timing.pending[0].callId, 'slow');
  assert.equal(timing.pending[0].callEntryId, 2);
  assert.equal(timing.pending[0].status, 'hung');
  assert.equal(timing.pending[0].waitingMs, asOf - callAt);
  assert.deepEqual(timing.findings.map(finding => finding.kind), ['hung-tool']);

  const repetition = detectRepetitions({ id: 'conversation:1', entries });
  assert.equal(repetition.operations, 1);
  assert.equal(repetition.pendingCalls, 1);
  assert.equal(repetition.history.complete, true, 'the repetition history also keeps the unresolved sibling pending');
});

test('a real later round makes the unresolved call missing, not pending', () => {
  const base = [
    user(1, T0),
    assistant(2, {
      timestamp: T0 + 1_000, durationMs: 5_000,
      calls: [{ id: 'slow', target: 'alpha' }, { id: 'fast', target: 'beta' }],
    }),
    result(3, 'fast', { timestamp: T0 + 6_100, durationMs: 100 }),
  ];
  const laterRounds = {
    'a later assistant response': assistant(4, { timestamp: T0 + 6_200, durationMs: 1_000, stopReason: 'stop' }),
    'a later user turn': user(4, T0 + 6_200),
    'a later context reset': { id: 4, kind: 'pi.reset', head: 'self' },
  };
  for (const [label, boundary] of Object.entries(laterRounds)) {
    const entries = [...base, boundary];
    const timing = detectTiming({ id: 'conversation:1', entries, asOf: T0 + 4_000_000 });
    assert.equal(timing.history.complete, false, label);
    assert.match(timing.history.reason, /no retained result while a later round exists/, label);
    assert.deepEqual(timing.pending, [], `${label} proves the round ended`);
    assert.deepEqual(timing.findings, [], `${label} cannot report a hung tool after the round ended`);

    const repetition = detectRepetitions({ id: 'conversation:1', entries });
    assert.equal(repetition.pendingCalls, 0, label);
    assert.equal(repetition.history.complete, false, label);
    assert.match(repetition.history.reason, /no retained result while a later round exists/, label);
  }
});

test('impossible tool intervals are not used to claim an overlap', () => {
  const entries = [
    user(1, T0),
    assistant(2, {
      timestamp: T0 + 1_000, durationMs: 5_000,
      calls: [{ id: 'a', target: 'alpha' }, { id: 'b', target: 'beta' }],
    }),
    // 'a' would span 5,000..10,000 and overlap 'b' at 9,500, but it starts before the response that issued it ended at
    // 6,000. That is impossible evidence, so it is excluded instead of producing a confident overlap.
    result(3, 'a', { timestamp: T0 + 10_000, durationMs: 5_000 }),
    result(4, 'b', { timestamp: T0 + 10_500, durationMs: 1_000 }),
  ];
  const tools = detectTiming({ id: 'conversation:1', entries }).tools;
  assert.equal(tools.completed, 2);
  assert.equal(tools.known, 1);
  assert.equal(tools.unknown, 0);
  assert.equal(tools.contradictions, 1);
  assert.deepEqual(tools.contradictionEvidence, { firstEntryId: 3, kind: 'runtime-exceeds-elapsed' });
  assert.equal(tools.overlapping, false);
  assert.equal(tools.overlapMs, 0);
  assert.equal(tools.wallMs, 1_000);
  assert.equal(tools.longest.entryId, 4);

  // A result created before the response that issued the call ended is the other impossible order.
  const before = detectTiming({
    id: 'conversation:1',
    entries: [
      user(1, T0),
      assistant(2, { timestamp: T0 + 1_000, durationMs: 5_000, calls: [{ id: 'a', target: 'alpha' }] }),
      result(3, 'a', { timestamp: T0 + 5_000, durationMs: 100 }),
    ],
  }).tools;
  assert.equal(before.contradictions, 1);
  assert.deepEqual(before.contradictionEvidence, { firstEntryId: 3, kind: 'result-precedes-call' });
  assert.equal(before.known, 0);
  assert.equal(before.wallMs, 0);
  assert.equal(before.overlapping, false);
});

// A real pod: Pi Durable on a file, the real turn admission, a probe that sleeps, and a scripted model that asks for two
// probes in one response and then answers. The sleep is real, so Pi's own monotonic `durationMs` and the overlap it
// produces are measured, not supplied by the fixture.
async function realPod(t) {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-execution-timing-'));
  const path = join(dir, 'pi.sqlite');
  const registry = createRegistry();
  registry.install(defineExtension({
    name: 'execution-timing-fixture',
    tools: [defineTool({
      name: 'probe', callers: ['model'], replay: 'safe', description: 'Timed fixture probe.',
      parameters: {
        type: 'object', properties: { target: { type: 'string' } }, required: ['target'], additionalProperties: false,
      },
      async execute(args) {
        await new Promise(resolve => setTimeout(resolve, 300));
        return { output: [{ type: 'text', text: `probe ${args.target}` }], isError: false };
      },
    })],
  }));
  const plan = { responses: [[{ target: 'alpha' }, { target: 'beta' }]], final: 'fixture done' };
  const faux = fauxProvider({ provider: 'manolo-fixture', models: [{ id: 'fixture', name: 'fixture', reasoning: false, input: ['text'] }] });
  const provider = { ...faux.provider };
  for (const method of ['stream', 'streamSimple']) {
    provider[method] = (...args) => {
      faux.appendResponses([() => {
        const next = plan.responses.shift();
        return next
          ? fauxAssistantMessage(next.map(call => fauxToolCall('probe', call)), { stopReason: 'toolUse' })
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
  const open = async () => {
    harness = await Harness.open(await openNodeSqliteStorage(path), {
      registry, models, settings: () => ({ extensions: registry.snapshot().installed() }),
    }, context);
    harness.resume();
    turns = turnService(harness, model, undefined, 'Execution timing fixture instructions.', value => value, undefined,
      defineExtension({ name: 'manolo-work-sessions' }), defineExtension({ name: 'manolo-task-orchestrator' }), () => '');
  };
  const close = async () => {
    if (!harness) return;
    const closing = harness;
    harness = undefined;
    await closing.close(context).catch(() => {});
  };
  await open();
  t.after(async () => {
    await close();
    await rm(dir, { recursive: true, force: true });
  });

  const run = async () => {
    await turns.put('turn-timing', { sessionId: key('web-session', 'owner-1', 'agent'), text: 'timing fixture' });
    const session = await harness.snapshot(Sessions, key('web-session', 'owner-1', 'agent'), context);
    assert.ok(session?.conversationId, 'the admitted turn created a conversation');
    await (await harness.conversation(session.conversationId, context)).waitForIdle(context);
    assert.deepEqual(plan.responses, [], 'the scripted response was consumed');
    return session.conversationId;
  };

  return { dir, path, open, close, run };
}

test('real retained signals: Pi measured duration and overlap, then the same report after a restart', { timeout: 120_000 }, async t => {
  const pod = await realPod(t);
  const conversationId = await pod.run();
  const executions = readRetainedExecutions(pod.path);
  const report = executionTimingReport(executions);
  const [execution] = report.executions;
  assert.equal(execution.executionId, `conversation:${conversationId}`);

  // Two assistant responses and two completed tool calls, all measured by Pi. The probe sleeps 300 ms and both ran in
  // parallel, so the measured total is about twice the wall time and the overlap is real.
  assert.equal(execution.inference.requests, 2);
  assert.equal(execution.inference.unknown, 0);
  assert.ok(execution.tools.totalMs >= 500, `measured tool runtime ${execution.tools.totalMs}`);
  assert.ok(execution.tools.overlapMs > 200, `measured overlap ${execution.tools.overlapMs}`);
  assert.equal(execution.tools.overlapping, true);
  assert.equal(execution.inference.slow, false);
  assert.equal(execution.turn.last.open, false);
  assert.ok(execution.turn.last.observedElapsedMs >= execution.tools.wallMs);
  assert.deepEqual(execution.findings, []);

  // A restart reads the same retained evidence into the same report. No clock in the report depends on when it was read.
  await pod.close();
  await pod.open();
  assert.deepEqual(executionTimingReport(readRetainedExecutions(pod.path)), report);

  // The CLI reports the same measured values and echoes neither the store path nor the probe output.
  const json = runDiagnostic(['--db', pod.path, '--timing', '--json']);
  assert.equal(json.code, 0);
  const parsed = JSON.parse(json.output);
  assert.equal(parsed.schema, 'manolo.execution-timing/v1');
  assert.equal(parsed.source.readOnly, true);
  assert.equal(parsed.executions[0].tools.totalMs, execution.tools.totalMs);
  assert.equal(json.output.includes(pod.dir), false);
  assert.equal(json.output.includes('probe alpha'), false);

  const text = runDiagnostic(['--db', pod.path, '--timing']);
  assert.equal(text.code, 0);
  assert.match(text.output, /timing diagnostic/);
  assert.match(text.output, /inference: 2 request/);
  assert.equal(text.output.includes(pod.dir), false);

  assert.throws(() => runDiagnostic(['--db', pod.path, '--as-of', '2026-01-02T03:00:00Z']), /applies only to --timing/);
  assert.throws(() => runDiagnostic(['--db', pod.path, '--timing', '--as-of', 'yesterday']), /UTC ISO 8601/);
});
