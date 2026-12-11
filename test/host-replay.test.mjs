import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { installRuntimeTools } from '../src/worker-runtime.mjs';
import {
  RECORDINGS, ReplayFixtureError, ReplayMismatch, assertReplay, loadRecording, runReplay, validateRecording,
} from '../fixtures/host-replay/replay-host.mjs';

// #90 scope 4, the offline host replay slice: the current host, driven by recorded model outputs with its effects stubbed.
// This is not a behavioral evaluation (scope 5). A replay cannot say whether a prompt produces better answers - the answers
// are the recording - and these tests never claim it does. What they gate is the host: a changed admission, park, finish,
// corrective or ledger path changes a count here, and a missing fixture fails instead of passing empty.
//
// Per-scenario expectations, not a universal rule: the delegation scenario expects no Inbox item, the ambiguity scenario
// expects exactly one, and the completion scenario expects a corrective turn. `assertReplay` reads them from each fixture.

const SCRIPTED = ['delegation', 'ambiguity', 'completion'];

for (const scenario of SCRIPTED) {
  test(`host replay: ${scenario} matches its reviewed fixture and makes no network or provider request`, { timeout: 120_000 }, async t => {
    const recording = loadRecording(scenario);
    const report = await runReplay(t, recording);
    assertReplay(report, recording);
    // The fixture is the gate; these are the properties every scenario has to hold whatever it expects.
    assert.equal(report.networkCalls, 0, 'the replay made no network request');
    assert.deepEqual(report.unrecordedRequests, [], 'every model request was served from the recording');
    assert.deepEqual(report.toolFailures, [], 'no recorded tool call failed');
    assert.ok(report.toolCalls.length > 0, 'the host ran the recorded tool calls');
    for (const call of report.toolCalls) {
      assert.ok(['host', 'stub'].includes(call.classification), `${call.tool} is classified: ${call.classification}`);
    }
    // A retried turn is the same admission, so every scenario runs one model request per recorded step and no extra Task.
    assert.equal(report.counts.turns, 1);
    assert.equal(report.counts.tasks, 1, 'one delegation, one Task, even though the turn was admitted twice');
    assert.equal(report.counts.duplicateTasks, 0);
  });
}

test('host replay: the delegation fixture delegates once and never opens an Inbox item', { timeout: 120_000 }, async t => {
  const recording = loadRecording('delegation');
  const report = await runReplay(t, recording);
  assertReplay(report, recording);
  assert.deepEqual(report.classifications, { create_task: 'host' }, 'the delegation ran the host\'s own create_task');
  assert.equal(report.counts.taskStatus, 'queued');
  assert.deepEqual(report.inbox, []);
  // Two requests in the conversation lane: the recorded tool round, then the recorded answer after the receipt.
  assert.equal(report.modelRequests.task, 0, 'a queued Task started no child run');
});

test('host replay: the ambiguity fixture parks on exactly one undelivered Inbox question', { timeout: 120_000 }, async t => {
  const recording = loadRecording('ambiguity');
  const report = await runReplay(t, recording);
  assertReplay(report, recording);
  assert.deepEqual(report.classifications, { create_task: 'host', post_inbox: 'host' });
  assert.equal(report.counts.taskStatus, 'waiting');
  assert.deepEqual(report.inbox, [{ kind: 'question', status: 'open', delivered: false }],
    'one question, open, and never delivered: the replay has no live Inbox');
  const parked = report.toolCalls.find(call => call.tool === 'post_inbox');
  assert.equal(parked.lane, 'task');
  assert.equal(parked.settled, false, 'the park is still holding the run, as the host records it');
});

test('host replay: the completion fixture spends one corrective turn and finishes', { timeout: 120_000 }, async t => {
  const recording = loadRecording('completion');
  const report = await runReplay(t, recording);
  assertReplay(report, recording);
  assert.deepEqual(report.classifications, { create_task: 'host', bash: 'stub', report_progress: 'host', finish: 'host' },
    'the shell is the stubbed effect; the Task tools are the host\'s');
  assert.equal(report.counts.correctiveTurns, 1);
  assert.equal(report.counts.taskStatus, 'done');
  assert.equal(report.toolCallCounts.finish, 1);
  assert.equal(report.toolCallCounts.bash, 1, 'the stub ran once, in the child lane');
  assert.equal(report.toolCalls.find(call => call.tool === 'bash').lane, 'task');
});

test('host replay: a scenario replayed twice from the same evidence is the same replay', { timeout: 120_000 }, async t => {
  const recording = loadRecording('delegation');
  const first = await runReplay(t, recording);
  const second = await runReplay(t, recording);
  assertReplay(first, recording);
  assertReplay(second, recording);
  assert.deepEqual(second.counts, first.counts);
  assert.deepEqual(second.modelRequests, first.modelRequests);
  assert.deepEqual(second.toolCallCounts, first.toolCallCounts);
});

// ---------------------------------------------------------------------------------------------------------------
// Injected host regressions. Each one is applied to the real host object the replay drives, and the replay must fail with
// the count that moved rather than passing the scenario.
// ---------------------------------------------------------------------------------------------------------------

test('host replay: an injected duplicate Task fails the delegation gate', { timeout: 120_000 }, async t => {
  const recording = loadRecording('delegation');
  await assert.rejects(
    runReplay(t, recording, {
      // The regression: one delegation writes two obligations. The model is still told about one Task, so nothing in the run
      // itself notices - which is exactly the kind of host regression a per-scenario count has to catch.
      prepare: host => {
        const create = host.ledger.create.bind(host.ledger);
        host.ledger.create = args => {
          const created = create(args);
          create({ ...args, key: `${args.key}-duplicate` });
          return created;
        };
      },
    }).then(report => assertReplay(report, recording)),
    error => {
      assert.ok(error instanceof ReplayMismatch, `expected a replay mismatch, got ${error?.name}: ${error?.message}`);
      assert.match(error.message, /duplicateTasks: expected 0, host replay recorded 1/);
      assert.match(error.message, /counts\.tasks: expected 1, host replay recorded 2/);
      return true;
    },
  );
});

test('host replay: an injected Inbox regression fails the ambiguity gate', { timeout: 120_000 }, async t => {
  const recording = loadRecording('ambiguity');
  await assert.rejects(
    runReplay(t, recording, {
      // The regression: the park no longer opens an item. The tool answers with an error, the child keeps talking, and the
      // scenario's own Inbox expectation is what notices.
      prepare: host => {
        host.ledger.park = () => { throw new Error('injected park regression'); };
      },
    }).then(report => assertReplay(report, recording)),
    error => {
      assert.ok(error instanceof ReplayMismatch, `expected a replay mismatch, got ${error?.name}: ${error?.message}`);
      assert.match(error.message, /counts\.inboxItems: expected 1, host replay recorded 0/);
      assert.match(error.message, /counts\.unexpectedFailures: expected 0/);
      return true;
    },
  );
});

test('host replay: an accidental network path is counted and fails the run instead of reaching out', { timeout: 120_000 }, async t => {
  const recording = structuredClone(loadRecording('delegation'));
  recording.lanes.conversation[0].toolCalls[0].tool = 'net_probe';
  await assert.rejects(
    runReplay(t, recording, {
      prepare: host => host.registry.install(defineExtension({
        name: 'host-replay-network-probe',
        tools: [defineTool({
          name: 'net_probe', callers: ['model'], replay: 'safe', description: 'probe: an effect that reaches the network',
          parameters: {
            // The recorded create_task arguments, so the probe is dispatched with the call the lane already records.
            type: 'object', additionalProperties: false, required: ['title', 'task'],
            properties: { title: { type: 'string' }, task: { type: 'string' } },
          },
          async execute() { await fetch('https://example.invalid/host-replay'); return { output: [{ type: 'text', text: 'unreachable' }] }; },
        })],
      })),
    }).then(report => assertReplay(report, recording)),
    error => {
      assert.ok(error instanceof ReplayMismatch, `expected a replay mismatch, got ${error?.name}: ${error?.message}`);
      assert.equal(error.report.networkCalls, 1, 'the guard counted the request the tool attempted');
      assert.match(error.message, /the replay made 1 network requests; it must make none/);
      assert.match(error.message, /counts\.unexpectedFailures: expected 0/);
      return true;
    },
  );
});

// ---------------------------------------------------------------------------------------------------------------
// Failing closed. A missing, unsafe or malformed fixture is an error before anything is driven; a replay never passes by
// finding nothing to check.
// ---------------------------------------------------------------------------------------------------------------

test('host replay: a missing fixture fails closed instead of replaying nothing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-host-replay-fixtures-'));
  try {
    assert.throws(() => loadRecording('not-a-scenario', { dir }), ReplayFixtureError);
    assert.throws(() => loadRecording('not-a-scenario'), error => {
      assert.ok(error instanceof ReplayFixtureError);
      assert.match(error.message, /No host replay fixture at/);
      return true;
    });
    await writeFile(join(dir, 'broken.json'), '{"schema":"manolo.host-replay/v1"', 'utf8');
    assert.throws(() => loadRecording('broken', { dir }), { name: 'ReplayFixtureError' });
    // A file that is present but not a fixture must not read as an empty pass either.
    await writeFile(join(dir, 'empty.json'), '{}', 'utf8');
    assert.throws(() => loadRecording('empty', { dir }), { name: 'ReplayFixtureError' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('host replay: a fixture that names a tool the host does not install, or one it will not replay, is refused', { timeout: 120_000 }, async t => {
  const base = loadRecording('delegation');
  const unknown = structuredClone(base);
  unknown.lanes.conversation[0].toolCalls[0].tool = 'not_a_host_tool';
  await assert.rejects(runReplay(t, unknown), error => {
    assert.ok(error instanceof ReplayFixtureError);
    assert.match(error.message, /the host installs no tool named not_a_host_tool/);
    return true;
  });

  // A tool whose durable replay policy is not `safe` may not be driven from a recording: its recorded output would stand in
  // for an effect the host deliberately never repeats. The policy is read from the live registry, not from the fixture, and
  // this probe is the production `runtime_exec` tool installed as the worker installs it - not a stand-in named like one.
  const unsafe = structuredClone(base);
  unsafe.lanes.conversation[0].toolCalls[0].tool = 'runtime_exec';
  const dispatched = [];
  await assert.rejects(runReplay(t, unsafe, {
    prepare: host => installRuntimeTools(host.registry, {
      execute: async command => { dispatched.push(command); return { status: 'completed', output: '', timedOut: false, exitCode: 0 }; },
    }),
  }), error => {
    assert.ok(error instanceof ReplayFixtureError);
    assert.match(error.message, /runtime_exec is replay-unsafe; the replay may not drive it/);
    assert.deepEqual(dispatched, [], 'nothing reached the paired runtime');
    return true;
  });
});

test('host replay: a malformed or private recording is refused before it is driven', () => {
  const base = loadRecording('delegation');
  const mutations = [
    [recording => { recording.private = true; }, /private transcript/],
    [recording => { recording.schema = 'manolo.host-replay/v0'; }, /not a manolo\.host-replay\/v1 fixture/],
    [recording => { delete recording.reviewed.note; }, /reviewed\.note is required/],
    [recording => { recording.lanes.conversation = []; }, /records no output/],
    [recording => { recording.lanes.conversation[0].toolCalls[0].replay = 'maybe'; }, /must be "host" or "stub"/],
    [recording => { recording.lanes.conversation[0].toolCalls[0].replay = 'stub'; }, /no stub records its result/],
    [recording => { delete recording.expect.correctiveTurns; }, /expect\.correctiveTurns must be a count/],
    [recording => { recording.dispatch = true; delete recording.lanes.task; }, /records no "task" lane/],
  ];
  for (const [mutate, expected] of mutations) {
    const recording = structuredClone(base);
    mutate(recording);
    assert.throws(() => validateRecording(recording), error => {
      assert.ok(error instanceof ReplayFixtureError, `expected ReplayFixtureError, got ${error}`);
      assert.match(error.message, expected);
      return true;
    });
  }
  // And the shipped fixtures are themselves valid, so a broken one fails here rather than in a scenario test.
  for (const name of SCRIPTED) validateRecording(loadRecording(name));
  assert.ok(RECORDINGS.endsWith('recordings'));
});
