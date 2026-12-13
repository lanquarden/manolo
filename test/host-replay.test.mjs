import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { installRuntimeTools } from '../src/worker-runtime.mjs';
import {
  RECORDINGS, ReplayFixtureError, ReplayMismatch, assertReplay, loadRecording, openReplayHost, runReplay, validateRecording,
} from '../fixtures/host-replay/replay-host.mjs';
import { readEvaluationStore, recordHostReplayEvaluation } from '../src/eval-evidence.mjs';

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

test('host replay: reports surface composition SHA-256 digests and records host-replay without a model pin', { timeout: 120_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-host-replay-eval-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const recording = loadRecording('completion');
  const report = await runReplay(t, recording);
  assertReplay(report, recording);
  assert.match(report.compositions.conversation.promptSha256, /^[0-9a-f]{64}$/);
  assert.match(report.compositions.conversation.toolsSha256, /^[0-9a-f]{64}$/);
  assert.match(report.compositions.task.promptSha256, /^[0-9a-f]{64}$/);
  assert.match(report.compositions.task.toolsSha256, /^[0-9a-f]{64}$/);

  const storePath = join(dir, 'eval-evidence.json');
  await recordHostReplayEvaluation({ path: storePath, report, recording });
  const store = readEvaluationStore({ path: storePath });
  assert.equal(store.entries.length, 2);
  assert.ok(store.entries.every(entry => entry.type === 'host-replay' && entry.status === 'pass' && entry.model === undefined));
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

test('host replay: a network path fails the run and is counted, for fetch and for the socket APIs', { timeout: 120_000 }, async t => {
  const recording = structuredClone(loadRecording('delegation'));
  recording.lanes.conversation[0].toolCalls[0].tool = 'net_probe';
  // The expectation map has to cover the probe, so this test is about the network attempt rather than a fixture refusal.
  recording.expect.toolCalls = { create_task: 0, net_probe: 1 };
  await assert.rejects(
    runReplay(t, recording, {
      prepare: host => host.registry.install(defineExtension({
        name: 'host-replay-network-probe',
        tools: [defineTool({
          name: 'net_probe', callers: ['model'], replay: 'safe', description: 'probe: effects that reach the network',
          parameters: {
            // The recorded create_task arguments, so the probe is dispatched with the call the lane already records.
            type: 'object', additionalProperties: false, required: ['title', 'task'],
            properties: { title: { type: 'string' }, task: { type: 'string' } },
          },
          // Each attempt is swallowed here so the guard, not the tool, is what the run fails on - and so every API the
          // finding named is exercised in one replay.
          async execute() {
            const blocked = [];
            for (const attempt of [
              () => fetch('https://example.invalid/host-replay'),
              () => http.get('http://192.0.2.1:8080/'),
              () => http.request('http://192.0.2.1:8080/'),
              () => net.connect(8080, '192.0.2.1'),
              () => new net.Socket().connect(8080, '192.0.2.1'),
            ]) {
              try { await attempt(); } catch (error) { blocked.push(error.message); }
            }
            return { output: [{ type: 'text', text: JSON.stringify(blocked) }] };
          },
        })],
      })),
    }),
    error => {
      assert.ok(error instanceof ReplayFixtureError, `expected a fixture error, got ${error?.name}: ${error?.message}`);
      assert.match(error.message, /the replay made 5 network attempt/);
      for (const label of ['fetch', 'http.get', 'http.request', 'net.connect', 'net.Socket.connect']) {
        assert.match(error.message, new RegExp(label.replace('.', '\\.')), `the ${label} attempt was counted`);
      }
      return true;
    },
  );
});

test('host replay: process globals are restored after overlapping replays and after a failed one', { timeout: 120_000 }, async t => {
  // The bug this catches: a per-replay guard captures `globalThis.fetch` when it opens, so two replays that overlap restore
  // the *first replay's* patched function and the process is left unable to fetch anything.
  const originals = { fetch: globalThis.fetch, httpGet: http.get, netConnect: net.connect, socketConnect: net.Socket.prototype.connect };
  const recording = loadRecording('delegation');
  const outer = await openReplayHost(t, recording);
  const inner = await openReplayHost(t, recording);
  assert.notEqual(globalThis.fetch, originals.fetch, 'a replay runs with the guard in place');
  await inner.close();
  assert.notEqual(globalThis.fetch, originals.fetch, 'closing the inner replay leaves the outer guard in place');
  await outer.close();
  assert.equal(globalThis.fetch, originals.fetch, 'the innermost close restores the original fetch');
  assert.equal(http.get, originals.httpGet);
  assert.equal(net.connect, originals.netConnect);
  assert.equal(net.Socket.prototype.connect, originals.socketConnect);

  // A replay that fails must restore them too: the guards are released in `finally`, not only on the happy path.
  const failing = loadRecording('ambiguity');
  await assert.rejects(runReplay(t, failing, {
    prepare: host => { host.ledger.park = () => { throw new Error('injected'); }; },
  }).then(report => assertReplay(report, failing)));
  assert.equal(globalThis.fetch, originals.fetch);
  assert.equal(http.get, originals.httpGet);
});

test('host replay: an obligation written outside the scenario scope is still counted', { timeout: 120_000 }, async t => {
  const recording = loadRecording('delegation');
  await assert.rejects(
    runReplay(t, recording, {
      // The regression: the delegation also writes a row under another scope. A scope-filtered count sees one Task and passes,
      // which is exactly how a leaked obligation would stay invisible.
      prepare: host => {
        const create = host.ledger.create.bind(host.ledger);
        host.ledger.create = args => {
          const created = create(args);
          create({ ...args, scope: `${args.scope}-other`, key: `${args.key}-other` });
          return created;
        };
      },
    }).then(report => assertReplay(report, recording)),
    error => {
      assert.ok(error instanceof ReplayMismatch, `expected a replay mismatch, got ${error?.name}: ${error?.message}`);
      assert.match(error.message, /counts\.tasks: expected 1, host replay recorded 2/);
      assert.match(error.message, /duplicateTasks: expected 0, host replay recorded 1/);
      return true;
    },
  );
});

test('host replay: a recorded step the host never reached fails the run', { timeout: 120_000 }, async t => {
  const recording = structuredClone(loadRecording('delegation'));
  // One more recorded answer than the host will ever ask for. A replay that ignores it would pass while proving less than the
  // fixture claims to prove.
  recording.lanes.conversation.push({ text: 'an answer the host never asks for' });
  await assert.rejects(
    runReplay(t, recording).then(report => assertReplay(report, recording)),
    error => {
      assert.ok(error instanceof ReplayMismatch, `expected a replay mismatch, got ${error?.name}: ${error?.message}`);
      assert.match(error.message, /the recording was not fully consumed: conversation served 2 of 3/);
      return true;
    },
  );
});

test('host replay: a dropped tool result is reported, not read as a park', { timeout: 120_000 }, async t => {
  const recording = loadRecording('delegation');
  await assert.rejects(
    runReplay(t, recording, {
      // The regression: Pi's own record loses the tool result. Reading a missing result as "still suspended" would hide it;
      // only the host's durable run document may explain an unsettled call.
      prepare: host => {
        const entries = host.entries.bind(host);
        host.entries = async id => (await entries(id)).filter(entry => entry.model?.[0]?.role !== 'toolResult');
      },
    }).then(report => assertReplay(report, recording)),
    error => {
      assert.ok(error instanceof ReplayMismatch, `expected a replay mismatch, got ${error?.name}: ${error?.message}`);
      assert.match(error.message, /dispatched tool call\(s\) have no result and no durable suspension: conversation:create_task/);
      assert.match(error.message, /counts\.unexpectedFailures: expected 0/);
      return true;
    },
  );
});

test('host replay: a missing Conversation result is not excused by the Task lane\'s park', { timeout: 120_000 }, async t => {
  const recording = loadRecording('ambiguity');
  await assert.rejects(
    runReplay(t, recording, {
      // The regression: Pi's record loses the Conversation's `create_task` result while the Task lane still parks on its Inbox
      // call. One parked run elsewhere is not evidence for *this* call: only the Task lane's own Inbox park may leave a
      // dispatched call without a result, so the missing delegation receipt has to be reported as an unaccounted result.
      prepare: host => {
        const entries = host.entries.bind(host);
        host.entries = async id => (await entries(id)).filter(entry => {
          const message = entry.model?.[0];
          return !(message?.role === 'toolResult' && message.toolName === 'create_task');
        });
      },
    }).then(report => assertReplay(report, recording)),
    error => {
      assert.ok(error instanceof ReplayMismatch, `expected a replay mismatch, got ${error?.name}: ${error?.message}`);
      assert.match(error.message, /dispatched tool call\(s\) have no result and no durable suspension: conversation:create_task/);
      assert.match(error.message, /counts\.unexpectedFailures: expected 0/);
      return true;
    },
  );
});

test('host replay: a park must be a real durable suspension, and a degraded retry receipt is refused', { timeout: 120_000 }, async t => {
  const recording = loadRecording('ambiguity');
  const report = await runReplay(t, recording);
  assertReplay(report, recording);
  // Suspension is read from the run document the tool writes, not from the absence of a tool result.
  assert.equal(report.suspension.runState, 'parked');
  // The run names the tool task it yielded on, and the ledger item it waits for.
  assert.notEqual(report.suspension.yielded, null, 'the run records the tool call it yielded on');
  assert.match(String(report.suspension.yielded), /^[A-Za-z0-9_:.-]{1,128}$/);
  assert.match(report.suspension.itemId, /^[A-Za-z0-9_-]{1,64}$/);
  // Exactly one dispatched call is unsettled, and it is the park: the other calls all have results.
  const unsettled = report.toolCalls.filter(call => !call.settled);
  assert.deepEqual(unsettled.map(call => call.tool), ['post_inbox']);
  assert.deepEqual(report.unaccountedResults, []);

  // A host that answers the retried turn with a status other than the turn's own settled one has lost the receipt.
  const degraded = loadRecording('delegation');
  await assert.rejects(
    runReplay(t, degraded, {
      prepare: host => {
        const put = host.turns.put.bind(host.turns);
        host.turns.put = async (...args) => {
          const status = await put(...args);
          return { status: status.status === 'done' ? 'failed' : status.status };
        };
      },
    }),
    error => {
      assert.ok(error instanceof ReplayFixtureError, `expected a fixture error, got ${error?.name}: ${error?.message}`);
      assert.match(error.message, /different receipt/);
      return true;
    },
  );
});

test('host replay: a recording may not call a stubbed effect "host", and expectations must be falsifiable', async t => {
  // The regression the reviewer found: `bash` is served by the replay's stub extension, so a fixture that relabels it `host`
  // must be refused instead of reporting host behaviour that never ran.
  const relabelled = structuredClone(loadRecording('completion'));
  relabelled.lanes.task[0].toolCalls[0].replay = 'host';
  await assert.rejects(runReplay(t, relabelled), error => {
    assert.ok(error instanceof ReplayFixtureError, `expected a fixture error, got ${error?.name}: ${error?.message}`);
    assert.match(error.message, /bash is a replay stub, so it may not be classified "host"/);
    return true;
  });
  // The same rule from the other side: a name classified "stub" must resolve to the stub extension, not to host code.
  const mislabelled = structuredClone(loadRecording('delegation'));
  mislabelled.lanes.conversation[0].toolCalls[0].replay = 'stub';
  mislabelled.stubs = [{
    tool: 'create_task', description: 'pretends to be the orchestrator',
    parameters: { type: 'object', additionalProperties: true }, result: {},
  }];
  await assert.rejects(runReplay(t, mislabelled), error => {
    assert.ok(error instanceof ReplayFixtureError, `expected a fixture error, got ${error?.name}: ${error?.message}`);
    assert.match(error.message, /create_task is classified "stub" but the installed implementation is provided by manolo-task-orchestrator/);
    return true;
  });

  // An expectation compared against itself, or against nothing, is not a gate.
  const tampered = [
    [recording => { recording.expect.turns = 92; }, /expect\.turns is 92 but the fixture records 1 turn/],
    [recording => { recording.expect.toolCalls = {}; }, /expect\.toolCalls must state at least one expectation/],
    [recording => { recording.expect.modelRequests = {}; }, /expect\.modelRequests must state at least one expectation/],
    [recording => { delete recording.expect.toolCalls.create_task; }, /expect\.toolCalls must count every recorded tool, including create_task/],
    [recording => { delete recording.expect.modelRequests.conversation; }, /expect\.modelRequests must count the "conversation" lane/],
  ];
  for (const [mutate, expected] of tampered) {
    const recording = structuredClone(loadRecording('delegation'));
    mutate(recording);
    assert.throws(() => validateRecording(recording), error => {
      assert.ok(error instanceof ReplayFixtureError, `expected ReplayFixtureError, got ${error}`);
      assert.match(error.message, expected);
      return true;
    });
  }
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
  unknown.expect.toolCalls = { create_task: 1, not_a_host_tool: 1 };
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
  unsafe.expect.toolCalls = { create_task: 1, runtime_exec: 1 };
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
