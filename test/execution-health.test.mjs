import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFile, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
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
  REPEAT_FAILURE_THRESHOLD, REPEAT_SUCCESS_THRESHOLD, detectRepetitions, executionHealthReport,
} from '../src/execution-health.mjs';
import { Sessions, turnService } from '../src/worker.mjs';
import { readRetainedExecutions, run as runDiagnostic, READ_BUSY_TIMEOUT_MS } from '../scripts/execution-health.mjs';

// #96, the repetition slice. Every gate here reads *real retained Pi entries* written by a real Harness on a real SQLite
// store: the same `pi.assistant` tool calls and `pi.tool-result` outcomes a worker commits. The tool is a fixture probe and
// the model is scripted, but the entries, their order, their IDs and their error flags are Pi's. No second ledger is
// written: the reader opens the store read-only and the detector is a pure function.
const agent = 'agent';
const sessionOf = owner => key('web-session', owner, agent);

const failure = target => ({ target, outcome: 'failed' });
const success = target => ({ target, outcome: 'ok' });

async function fileHash(path) {
  return createHash('sha256').update(await readFile(path)).digest('hex');
}

// A real pod: Pi Durable on a file, the real turn admission, and one probe tool whose result is identical for identical
// arguments. The scripted model spends one response per probe round and then answers, so every probe call becomes a real
// assistant entry, a real tool-result entry, and nothing else.
async function createPod(t) {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-execution-health-'));
  const path = join(dir, 'pi.sqlite');
  const registry = createRegistry();
  registry.install(defineExtension({
    name: 'execution-health-fixture',
    tools: [defineTool({
      name: 'probe', callers: ['model'], replay: 'safe', description: 'Fixture probe for the execution-health diagnostic.',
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

  const open = async () => {
    harness = await Harness.open(await openNodeSqliteStorage(path), {
      registry, models, settings: () => ({ extensions: registry.snapshot().installed() }),
    }, context);
    harness.resume();
    turns = turnService(harness, model, undefined, 'Execution health fixture instructions.', value => value, undefined,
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

  return {
    dir, path, plan, open, close,
    get harness() { return harness; },
    // One owner turn on one session. `steps` is exactly the probe calls this turn issues; the rest of the plan is the final
    // answer. A second call with the same owner and a new turn ID continues the same Pi conversation.
    async run({ owner = 'owner-1', turnId, steps }) {
      plan.responses.push(...steps);
      assert.equal(plan.responses.length, steps.length);
      await turns.put(turnId, { sessionId: sessionOf(owner), text: `fixture ${turnId}` });
      const session = await harness.snapshot(Sessions, sessionOf(owner), context);
      assert.ok(session?.conversationId, 'the admitted turn created a conversation');
      await (await harness.conversation(session.conversationId, context)).waitForIdle(context);
      assert.deepEqual(plan.responses, [], 'every scripted probe call was issued');
      return session.conversationId;
    },
  };
}

async function readReport(path) {
  return executionHealthReport(readRetainedExecutions(path));
}

test('real retained failures: two do not cross, the third emits one candidate, and twenty attempts stay one',
  { timeout: 120_000 }, async t => {
    const pod = await createPod(t);
    const conversationId = await pod.run({ turnId: 'turn-1', steps: [failure('alpha'), failure('alpha')] });
    let report = await readReport(pod.path);
    assert.equal(report.summary.executions, 1);
    assert.equal(report.summary.operations, 2);
    assert.deepEqual(report.candidates, [], 'two identical failures are below the failure threshold');

    await pod.run({ turnId: 'turn-2', steps: [failure('alpha')] });
    report = await readReport(pod.path);
    assert.equal(report.summary.operations, 3);
    assert.equal(report.candidates.length, 1, 'one candidate at the threshold, not one per operation');
    const [candidate] = report.candidates;
    assert.equal(candidate.kind, 'repetition-candidate');
    assert.equal(candidate.executionId, `conversation:${conversationId}`);
    assert.equal(candidate.operation.tool, 'probe');
    assert.match(candidate.operation.arguments, /^[0-9a-f]{64}$/);
    assert.equal(candidate.outcome.status, 'failed');
    assert.match(candidate.outcome.result, /^[0-9a-f]{64}$/);
    assert.deepEqual(candidate.streak, { threshold: REPEAT_FAILURE_THRESHOLD, length: REPEAT_FAILURE_THRESHOLD });
    assert.equal(candidate.history, 'complete');
    assert.equal(report.readOnly, true);
    assert.equal(report.wake, false);

    // Twenty identical attempts are still one candidate for one streak, with the same durable identity as the third attempt
    // produced. The threshold is where the crossing is reported, not a cap or a repeat rate.
    await pod.run({ turnId: 'turn-3', steps: Array.from({ length: 17 }, () => failure('alpha')) });
    report = await readReport(pod.path);
    assert.equal(report.summary.operations, 20);
    assert.equal(report.candidates.length, 1);
    assert.equal(report.candidates[0].id, candidate.id);

    // The report carries fingerprints only: neither the probe's arguments nor its result text travel with it.
    const serialized = JSON.stringify(report);
    for (const raw of ['alpha', 'fixture failure', 'fixture success', pod.dir]) {
      assert.equal(serialized.includes(raw), false, `${raw} must not appear in the report`);
    }

    // The CLI is the same read-only pass. Its text output is also fingerprint-only, and a second read changes neither the
    // store's bytes nor the files SQLite itself created for the first read.
    const storeHash = await fileHash(pod.path);
    const first = runDiagnostic(['--db', pod.path]);
    assert.equal(first.code, 0);
    assert.equal(await fileHash(pod.path), storeHash, 'the diagnostic did not write the store');
    for (const raw of ['alpha', 'fixture failure', 'fixture success']) {
      assert.equal(first.output.includes(raw), false, `${raw} must not appear in the text report`);
    }
    const before = { hash: await fileHash(pod.path), files: (await readdir(pod.dir)).sort() };
    const json = runDiagnostic(['--db', pod.path, '--json']);
    assert.equal(json.code, 0);
    const parsed = JSON.parse(json.output);
    assert.equal(parsed.candidates[0].id, candidate.id, 'the CLI reports the same durable candidate');
    assert.deepEqual(parsed.source, { readOnly: true });
    assert.equal(json.output.includes(pod.dir), false, 'the report does not echo the store path');
    assert.equal(first.output.includes(pod.dir), false, 'the text report does not echo the store path');
    assert.throws(() => runDiagnostic(['--db', pod.path, '--conversation', '999']), /no retained entries/,
      'a conversation filter that matches nothing is a source error, not a clean report');
    assert.deepEqual({ hash: await fileHash(pod.path), files: (await readdir(pod.dir)).sort() }, before,
      'a second read-only pass rewrites neither the store nor its directory');
  });

test('real retained successes: nine do not cross and the tenth emits one candidate at the success threshold',
  { timeout: 120_000 }, async t => {
    const pod = await createPod(t);
    await pod.run({ turnId: 'turn-success-9', steps: Array.from({ length: 9 }, () => success('read')) });
    let report = await readReport(pod.path);
    assert.equal(report.summary.operations, 9);
    assert.deepEqual(report.candidates, [], 'nine identical successes are below the success threshold');

    await pod.run({ turnId: 'turn-success-10', steps: [success('read')] });
    report = await readReport(pod.path);
    assert.equal(report.summary.operations, 10);
    assert.equal(report.candidates.length, 1);
    assert.equal(report.candidates[0].outcome.status, 'ok');
    assert.deepEqual(report.candidates[0].streak, { threshold: REPEAT_SUCCESS_THRESHOLD, length: REPEAT_SUCCESS_THRESHOLD });
  });

test('interleaving: a different operation resets the streak and two executions never merge their repetitions',
  { timeout: 120_000 }, async t => {
    const pod = await createPod(t);
    const first = await pod.run({ turnId: 'turn-interleaved', steps: [failure('alpha'), failure('beta'), failure('alpha'), failure('alpha')] });
    let report = await readReport(pod.path);
    assert.equal(report.summary.operations, 4);
    assert.deepEqual(report.candidates, [], 'alpha/beta/alpha/alpha never produces three consecutive identical operations');

    // The same execution continues with one more alpha: the final three operations are now a real streak.
    await pod.run({ turnId: 'turn-interleaved-2', steps: [failure('alpha')] });
    report = await readReport(pod.path);
    assert.equal(report.candidates.length, 1);
    assert.equal(report.candidates[0].executionId, `conversation:${first}`);

    // A second execution repeats the same pair twice. Seven identical failures now exist across the store, but a streak is
    // per execution, so the second one has no candidate of its own and does not extend the first execution's streak.
    const second = await pod.run({ owner: 'owner-2', turnId: 'turn-second', steps: [failure('alpha'), failure('alpha')] });
    report = await readReport(pod.path);
    assert.equal(report.summary.executions, 2);
    assert.equal(report.summary.candidates, 1);
    const other = report.executions.find(execution => execution.executionId === `conversation:${second}`);
    assert.equal(other.operations, 2);
    assert.deepEqual(other.candidates, []);
  });

test('restart and replay: the crossing keeps one durable ID, and a later streak is a second candidate',
  { timeout: 120_000 }, async t => {
    const pod = await createPod(t);
    await pod.run({ turnId: 'turn-restart-1', steps: [failure('alpha'), failure('alpha'), failure('alpha')] });
    const firstReport = await readReport(pod.path);
    assert.equal(firstReport.candidates.length, 1);
    const [first] = firstReport.candidates;

    // Replaying the same retained evidence is the same report, including the candidate ID.
    const replay = await readReport(pod.path);
    assert.deepEqual(replay.candidates, firstReport.candidates);

    // A real restart: close Pi, reopen the same SQLite store, continue the same conversation. One more identical failure
    // extends the existing streak; it must not mint a second candidate for the same crossing.
    await pod.close();
    await pod.open();
    await pod.run({ turnId: 'turn-restart-2', steps: [failure('alpha')] });
    let report = await readReport(pod.path);
    assert.equal(report.summary.operations, 4);
    assert.equal(report.candidates.length, 1);
    assert.equal(report.candidates[0].id, first.id);
    assert.equal(report.candidates[0].history, 'complete');

    // A different outcome resets the streak; three further identical failures are a new crossing with a new durable ID.
    await pod.run({ turnId: 'turn-restart-3', steps: [success('beta'), failure('alpha'), failure('alpha'), failure('alpha')] });
    report = await readReport(pod.path);
    assert.equal(report.candidates.length, 2);
    assert.equal(report.candidates[0].id, first.id, 'the first crossing is unchanged');
    assert.notEqual(report.candidates[1].id, first.id, 'a later streak is not deduplicated into the first');
    assert.deepEqual(report.candidates.map(candidate => candidate.streak.length), [3, 3]);
  });

test('incomplete history is labelled instead of being read as a clean or final streak', { timeout: 120_000 }, async t => {
  const pod = await createPod(t);
  const conversationId = await pod.run({
    turnId: 'turn-incomplete',
    steps: Array.from({ length: 5 }, () => failure('alpha')),
  });
  const complete = await readReport(pod.path);
  assert.equal(complete.candidates.length, 1);
  assert.equal(complete.candidates[0].history, 'complete');
  assert.equal(complete.executions[0].history.complete, true);

  // The store is closed, so a copy is a snapshot. Remove one retained result: the call stays and later rounds remain, so
  // the reader can see that its outcome was lost rather than that the call never happened.
  await pod.close();
  const partial = join(pod.dir, 'partial.sqlite');
  await copyFile(pod.path, partial);
  const db = new DatabaseSync(partial);
  const result = db.prepare(
    "SELECT id FROM entries WHERE conversation_id = ? AND json_extract(record, '$.kind') = 'pi.tool-result' ORDER BY id ASC LIMIT 1",
  ).get(conversationId);
  assert.ok(result?.id, 'the conversation retained a tool result');
  db.prepare('DELETE FROM entries WHERE id = ?').run(result.id);
  db.close();

  const report = await readReport(partial);
  const execution = report.executions[0];
  assert.equal(execution.history.complete, false);
  assert.match(execution.history.reason, /no retained result while a later round exists/);
  assert.equal(execution.operations, 4, 'the four remaining results are still read');
  assert.equal(report.candidates.length, 1);
  assert.equal(report.candidates[0].history, 'incomplete');
  assert.match(report.candidates[0].historyReason, /no retained result while a later round exists/);

  // A forked Pi conversation inherits its parent's entries. Manolo does not fork today, but the reader must not present the
  // child's own rows as the whole execution, so a fork is labelled incomplete instead of read as a clean history.
  const forked = join(pod.dir, 'forked.sqlite');
  await copyFile(pod.path, forked);
  const forkDb = new DatabaseSync(forked);
  const conversation = forkDb.prepare('SELECT record FROM conversations WHERE id = ?').get(conversationId);
  const record = JSON.parse(conversation.record);
  record.parent = { conversationId: 1, at: 0 };
  forkDb.prepare('UPDATE conversations SET record = ? WHERE id = ?').run(JSON.stringify(record), conversationId);
  forkDb.close();
  const forkedReport = await readReport(forked);
  assert.equal(forkedReport.executions[0].history.complete, false);
  assert.match(forkedReport.executions[0].history.reason, /Pi fork/);
  assert.equal(forkedReport.candidates.length, 1);
  assert.equal(forkedReport.candidates[0].history, 'incomplete');
});

test('the detector guards a partial or internally inconsistent history even when a caller does not', () => {
  // These records are shaped exactly like Pi's `pi.assistant` and `pi.tool-result` entries, but a real store cannot produce a
  // duplicate entry ID, an orphan result or a caller-declared partial read. They are unit fixtures for the pure detector's
  // own guards, which the real-evidence tests above cannot exercise without corrupting a store.
  const call = (id, callId, target) => ({
    id, kind: 'pi.assistant',
    model: [{ role: 'assistant', content: [{ type: 'toolCall', id: callId, name: 'probe', arguments: { target } }] }],
  });
  const result = (id, callId, text, isError) => ({
    id, kind: 'pi.tool-result', data: { diagnostics: [] },
    model: [{ role: 'toolResult', toolCallId: callId, content: [{ type: 'text', text }], isError }],
  });
  const history = [
    call(1, 'c1', 'alpha'), result(2, 'c1', 'fixture failure', true),
    call(3, 'c2', 'alpha'), result(4, 'c2', 'fixture failure', true),
    call(5, 'c3', 'alpha'), result(6, 'c3', 'fixture failure', true),
  ];

  const complete = detectRepetitions({ id: 'conversation:1', entries: history });
  assert.equal(complete.candidates.length, 1);
  assert.equal(complete.history.complete, true);

  const declaredPartial = detectRepetitions({ id: 'conversation:1', entries: history, complete: false, reason: 'copy cut short' });
  assert.equal(declaredPartial.candidates[0].history, 'incomplete');
  assert.match(declaredPartial.candidates[0].historyReason, /copy cut short/);

  const orphan = detectRepetitions({ id: 'conversation:1', entries: [...history, result(7, 'missing', 'orphan', false)] });
  assert.equal(orphan.operations, 3, 'an orphan result is not an operation');
  assert.equal(orphan.history.complete, false);
  assert.match(orphan.history.reason, /no retained tool call/);
  assert.equal(orphan.candidates[0].history, 'incomplete');

  const duplicate = detectRepetitions({ id: 'conversation:1', entries: [...history, call(1, 'c9', 'beta')] });
  assert.equal(duplicate.operations, 3, 'a duplicate entry ID is not a second operation');
  assert.equal(duplicate.history.complete, false);
  assert.match(duplicate.history.reason, /could not be read/);
});

test('malformed assistant or result content is unreadable, never an empty outcome or a complete streak', () => {
  const call = (id, callId, target = 'alpha') => ({
    id, kind: 'pi.assistant',
    model: [{ role: 'assistant', content: [{ type: 'toolCall', id: callId, name: 'probe', arguments: { target } }] }],
  });
  const result = (id, callId, content, { isError = true, data = { diagnostics: [] } } = {}) => ({
    id, kind: 'pi.tool-result', data,
    model: [{ role: 'toolResult', toolCallId: callId, content, isError }],
  });
  const text = value => [{ type: 'text', text: value }];
  const pair = (callId, textValue, callEntryId, resultEntryId) => [
    call(callEntryId, callId), result(resultEntryId, callId, text(textValue)),
  ];

  // An assistant message whose content is not a block array is not evidence of "no operation". It is unreadable, so the
  // three failures that remain are reported as an incomplete history, never as a complete streak.
  const gap = [
    ...pair('c1', 'fixture failure', 1, 2),
    ...pair('c2', 'fixture failure', 3, 4),
    { id: 5, kind: 'pi.assistant', model: [{ role: 'assistant', content: 'probe {target:"other"}' }] },
    ...pair('c3', 'fixture failure', 6, 7),
  ];
  const gapped = detectRepetitions({ id: 'x', entries: gap });
  assert.equal(gapped.operations, 3);
  assert.equal(gapped.candidates.length, 1);
  assert.equal(gapped.history.complete, false);
  assert.equal(gapped.candidates[0].history, 'incomplete');
  assert.match(gapped.history.reason, /could not be read/);

  // Three materially different errors whose content is not a block array must not collapse to the same empty outcome. They
  // contribute no operation at all, and the history says so.
  const malformedResults = [
    call(1, 'c1'), result(2, 'c1', 'ENOENT /srv/a/0'),
    call(3, 'c2'), result(4, 'c2', 'ETIMEDOUT 1'),
    call(5, 'c3'), result(6, 'c3', 'EACCES /srv/a/2'),
  ];
  const collapsed = detectRepetitions({ id: 'x', entries: malformedResults });
  assert.equal(collapsed.operations, 0, 'malformed result content is not an outcome');
  assert.deepEqual(collapsed.candidates, []);
  assert.equal(collapsed.history.complete, false);
  assert.match(collapsed.history.reason, /could not be read/);
  const malformedReport = JSON.stringify(collapsed);
  for (const raw of ['ENOENT', '/srv/a/2', 'ETIMEDOUT']) {
    assert.equal(malformedReport.includes(raw), false, `${raw} must not reach the report`);
  }

  // A malformed tool-call identity and malformed diagnostics are the same kind of gap: no operation, an incomplete history.
  const unparseableCall = detectRepetitions({
    id: 'x',
    entries: [
      { id: 1, kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'probe', argumentsError: 'quoted raw call' }] }] },
      result(2, 'c1', text('fixture failure')),
      ...pair('c2', 'fixture failure', 3, 4),
      ...pair('c3', 'fixture failure', 5, 6),
    ],
  });
  assert.equal(unparseableCall.operations, 2);
  assert.equal(unparseableCall.history.complete, false);
  assert.equal(unparseableCall.candidates.length, 0, 'two valid failures are below the threshold');

  const badDiagnostics = detectRepetitions({
    id: 'x',
    entries: [
      ...pair('c1', 'fixture failure', 1, 2),
      ...pair('c2', 'fixture failure', 3, 4),
      call(5, 'c3'), result(6, 'c3', text('fixture failure'), { data: { diagnostics: 'not an array' } }),
    ],
  });
  assert.equal(badDiagnostics.operations, 2);
  assert.equal(badDiagnostics.history.complete, false);
  assert.equal(badDiagnostics.candidates.length, 0);
});

test('a result that names a different tool than its call is unreadable and never completes a streak', () => {
  const call = (id, callId, target = 'alpha') => ({
    id, kind: 'pi.assistant',
    model: [{ role: 'assistant', content: [{ type: 'toolCall', id: callId, name: 'read', arguments: { target } }] }],
  });
  // `toolName` is what Pi records beside `toolCallId`. Omitting it models a legacy result that predates the field.
  const result = (id, callId, toolName) => ({
    id, kind: 'pi.tool-result', data: { diagnostics: [] },
    model: [{
      role: 'toolResult', toolCallId: callId, ...(toolName === undefined ? {} : { toolName }),
      isError: true, content: [{ type: 'text', text: 'fixture failure' }],
    }],
  });
  const streak = toolNameOf => detectRepetitions({
    id: 'conversation:1',
    entries: [
      call(1, 'c1'), result(2, 'c1', toolNameOf(0)),
      call(3, 'c2'), result(4, 'c2', toolNameOf(1)),
      call(5, 'c3'), result(6, 'c3', toolNameOf(2)),
    ],
  });

  // Three `read` failures whose middle result names `write`. Pairing it would read a `write` outcome as a `read` one and
  // mint a false three-failure streak out of evidence that contradicts itself.
  const contradictory = streak(index => (index === 1 ? 'write' : 'read'));
  assert.equal(contradictory.operations, 2, 'the contradicted call contributes no operation');
  assert.deepEqual(contradictory.candidates, [], 'no candidate is minted from a mismatched pairing');
  assert.equal(contradictory.history.complete, false);
  assert.match(contradictory.history.reason, /could not be read/);
  assert.doesNotMatch(contradictory.history.reason, /no retained result/, 'the result was read, it just does not pair');

  // The same three outcomes with agreeing names still cross, and legacy results without `toolName` still pair: the guard
  // rejects a contradiction, not the absence of a claim.
  const agreeing = streak(() => 'read');
  assert.equal(agreeing.operations, 3);
  assert.equal(agreeing.candidates.length, 1);
  assert.equal(agreeing.history.complete, true);
  const legacy = streak(() => undefined);
  assert.equal(legacy.operations, 3);
  assert.equal(legacy.candidates.length, 1);
  assert.equal(legacy.history.complete, true);

  // A `toolName` that is not a name is the same contradiction as the wrong name.
  for (const malformed of ['', 7, null]) {
    const one = detectRepetitions({ id: 'x', entries: [call(1, 'c1'), result(2, 'c1', malformed)] });
    assert.equal(one.operations, 0, `${String(malformed)} is not a tool name`);
    assert.equal(one.history.complete, false);
  }
});

test('duplicate execution IDs are rejected instead of duplicating candidate identities', () => {
  const entries = [
    { id: 1, kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'probe', arguments: { target: 'alpha' } }] }] },
    { id: 2, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'c1', isError: true, content: [{ type: 'text', text: 'fixture failure' }] }] },
    { id: 3, kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'toolCall', id: 'c2', name: 'probe', arguments: { target: 'alpha' } }] }] },
    { id: 4, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'c2', isError: true, content: [{ type: 'text', text: 'fixture failure' }] }] },
    { id: 5, kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'toolCall', id: 'c3', name: 'probe', arguments: { target: 'alpha' } }] }] },
    { id: 6, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'c3', isError: true, content: [{ type: 'text', text: 'fixture failure' }] }] },
  ];
  assert.throws(() => executionHealthReport([{ id: 'dup', entries }, { id: 'dup', entries }]), /unique/);
});

// A small Pi-shaped SQLite store for the reader regressions. The two conversations reproduce /tmp/ehprobe/store.sqlite and
// store3.sqlite: an unrelated conversation holds a malformed entry or conversation record that a targeted read must never
// parse, quote or fail on.
function writeEvidenceStore(path, { good = true, corruptConversation = true, corruptEntry = true, resultNames = [] } = {}) {
  const db = new DatabaseSync(path);
  db.exec('CREATE TABLE conversations (id INTEGER PRIMARY KEY, record TEXT); CREATE TABLE entries (id INTEGER PRIMARY KEY, conversation_id INTEGER, record TEXT)');
  const addConversation = db.prepare('INSERT INTO conversations (id, record) VALUES (?, ?)');
  const addEntry = db.prepare('INSERT INTO entries (id, conversation_id, record) VALUES (?, ?, ?)');
  addConversation.run(1, JSON.stringify({ id: 1 }));
  if (good) {
    for (let index = 0; index < 3; index += 1) {
      addEntry.run(10 + index * 2, 1, JSON.stringify({
        id: 10 + index * 2, conversationId: 1, kind: 'pi.assistant',
        model: [{ role: 'assistant', content: [{ type: 'toolCall', id: `c${index}`, name: 'probe', arguments: { target: 'alpha' } }] }],
      }));
      addEntry.run(11 + index * 2, 1, JSON.stringify({
        id: 11 + index * 2, conversationId: 1, kind: 'pi.tool-result', data: { diagnostics: [] },
        model: [{
          role: 'toolResult', toolCallId: `c${index}`, ...(resultNames[index] === undefined ? {} : { toolName: resultNames[index] }),
          isError: true, content: [{ type: 'text', text: 'fixture failure' }],
        }],
      }));
    }
  }
  addConversation.run(2, corruptConversation
    ? 'CORRUPT-UNRELATED-CONVERSATION-/srv/private/path'
    : JSON.stringify({ id: 2 }));
  addEntry.run(100, 2, corruptEntry
    ? 'NOT-JSON-INBOX-SECRET-/srv/private/path'
    : JSON.stringify({ id: 100, conversationId: 2, kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'text', text: 'unrelated' }] }] }));
  db.close();
}

test('a targeted read filters both tables in SQL before validation and never quotes a malformed record', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-execution-health-reader-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'store.sqlite');
  writeEvidenceStore(path);

  const executions = readRetainedExecutions(path, { conversations: [1] });
  assert.equal(executions.length, 1);
  assert.equal(executions[0].id, 'conversation:1');
  const report = executionHealthReport(executions);
  assert.equal(report.candidates.length, 1);

  assert.throws(() => readRetainedExecutions(path), error => {
    assert.equal(error.code, 'format');
    for (const raw of ['INBOX-SECRET', 'NOT-JSON', '/srv/private/path', dir]) {
      assert.equal(error.message.includes(raw), false, `${raw} must not appear in a source error`);
    }
    return true;
  });

  // The entry parse path gets the same guarantee: a malformed entry in an unrelated conversation is filtered out of a
  // targeted read, and an unfiltered read reports the row without quoting it.
  const entryOnly = join(dir, 'entry-only.sqlite');
  writeEvidenceStore(entryOnly, { corruptConversation: false });
  assert.equal(readRetainedExecutions(entryOnly, { conversations: [1] })[0].entries.length, 6);
  assert.throws(() => readRetainedExecutions(entryOnly), error => {
    assert.equal(error.code, 'format');
    for (const raw of ['INBOX-SECRET', 'NOT-JSON', '/srv/private/path', dir]) {
      assert.equal(error.message.includes(raw), false, `${raw} must not appear in a source error`);
    }
    return true;
  });

  const cli = runDiagnostic(['--db', path, '--conversation', '1', '--json']);
  assert.equal(cli.code, 0);
  assert.equal(JSON.parse(cli.output).candidates.length, 1);
  for (const raw of ['INBOX-SECRET', 'NOT-JSON', '/srv/private/path', dir]) {
    assert.equal(cli.output.includes(raw), false, `${raw} must not appear in the report`);
  }
});

test('a stored result that names a different tool than its call does not complete a streak', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-execution-health-names-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'store.sqlite');
  // Three identical `probe` calls whose middle result names `write`: a store written by Pi cannot produce this, so it is
  // the shape a corrupted or forged record takes. Reading it must not report a complete three-failure repetition.
  writeEvidenceStore(path, { resultNames: ['probe', 'write', 'probe'] });

  const report = executionHealthReport(readRetainedExecutions(path, { conversations: [1] }));
  assert.equal(report.summary.operations, 2);
  assert.deepEqual(report.candidates, []);
  assert.equal(report.executions[0].history.complete, false);
  assert.match(report.executions[0].history.reason, /could not be read/);

  const cli = runDiagnostic(['--db', path, '--conversation', '1', '--json']);
  assert.equal(cli.code, 0);
  assert.deepEqual(JSON.parse(cli.output).candidates, []);
});

test('the reader distinguishes a locked store from the wrong schema without echoing a path', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-execution-health-lock-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const empty = join(dir, 'empty.sqlite');
  new DatabaseSync(empty).close();
  assert.throws(() => readRetainedExecutions(empty), error => {
    assert.equal(error.code, 'schema');
    assert.equal(error.message.includes(dir), false);
    return true;
  });

  const lockedPath = join(dir, 'locked.sqlite');
  writeEvidenceStore(lockedPath, { good: false });
  const writer = new DatabaseSync(lockedPath);
  writer.exec('BEGIN EXCLUSIVE');
  t.after(() => {
    try { writer.exec('ROLLBACK'); } catch { /* already released */ }
    try { writer.close(); } catch { /* already closed */ }
  });
  const started = Date.now();
  assert.throws(() => readRetainedExecutions(lockedPath), error => {
    assert.equal(error.code, 'locked');
    assert.equal(error.message.includes(dir), false);
    assert.equal(error.message.includes('database is locked'), false, 'the raw SQLite message is not quoted');
    return true;
  });
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= READ_BUSY_TIMEOUT_MS - 100, `the reader waited for its bounded busy timeout (${elapsed}ms)`);
  assert.ok(elapsed < READ_BUSY_TIMEOUT_MS + 5_000, `the busy wait is bounded (${elapsed}ms)`);
});
