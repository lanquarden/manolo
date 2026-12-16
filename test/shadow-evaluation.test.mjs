import assert from 'node:assert/strict';
import test from 'node:test';
import { promptFingerprint } from '../src/prompt-evidence.mjs';
import { observe } from '../pilots/shadow/observer.mjs';
import { evaluate, replay } from '../pilots/shadow/evaluate.mjs';

const request = { caller: 'reader', input: 'private-marker', secret: 'unserved-marker' };
const ack = { status: 'queued' };

test('only acknowledged, authorized, unpinned cases reach a fixture', async () => {
  let calls = 0;
  const observer = { model: () => { calls++; return 'document'; } };
  for (const patch of [{ caller: 'other' }, { blueprint: 'document' }, { blueprintRevision: 'rev' },
    { profile: 'standard' }, { model: 'pinned' }]) {
    assert.equal(await observe(ack, { ...request, ...patch }, observer), undefined);
  }
  assert.equal(await observe(undefined, request, observer), undefined);
  assert.equal((await replay(request)).evidence, undefined);
  assert.equal(calls, 0);
});

test('served composition, not private input, identifies the exact closed choice', async () => {
  let served;
  const model = messages => { served = messages; return 'document'; };
  const row = await observe(ack, request, { model });
  assert.equal(row.servedFingerprint, promptFingerprint(served).id);
  assert.equal(served[1].content, request.input);
  assert.doesNotMatch(JSON.stringify(served), /unserved-marker/);
  const question = JSON.parse(served[0].content);
  assert.deepEqual(question.options, ['document']);
  assert.equal(question.version, row.version);
  assert.equal(question.abstain, 'abstain');
  assert.equal(row.outcome, 'answered');
  assert.equal(row.value, 'document');
  assert.equal((await observe(ack, { ...request, input: 'different' }, { model })).servedFingerprint, row.servedFingerprint);
  assert.notEqual((await observe(ack, { ...request, caller: 'author' }, { model })).servedFingerprint, row.servedFingerprint);
  assert.doesNotMatch(JSON.stringify(row), /marker/);
});

test('untrusted replies and thrown details never escape or change the claim', async () => {
  const { claim } = await replay(request);
  assert.equal(claim.blueprint_id, null);
  for (const [model, reason] of [
    [undefined, 'no-model'], [() => 'implement', 'out-of-set'], [() => 'private-marker', 'out-of-set'],
    [() => ({ value: 'document' }), 'schema'], [() => 'document\n', 'schema'],
    [async () => { throw new Error(request.input); }, 'provider'],
  ]) {
    const result = await replay(request, { model });
    assert.deepEqual(result.claim, claim);
    assert.deepEqual([result.evidence.outcome, result.evidence.reason, result.evidence.value], ['failed', reason, 'abstain']);
    assert.doesNotMatch(JSON.stringify(result.evidence), /marker/);
  }
});

test('pre-cancel skips dispatch; timeout and in-flight cancellation abort even an uncooperative fixture', async () => {
  let called = false;
  const pre = await observe(ack, request, { signal: AbortSignal.abort(), model: () => { called = true; } });
  assert.equal(pre.reason, 'cancelled');
  const immediate = new AbortController();
  const pending = observe(ack, request, { signal: immediate.signal, model: () => { called = true; } });
  immediate.abort();
  assert.equal((await pending).reason, 'cancelled');
  assert.equal(called, false);
  for (const reason of ['timeout', 'cancelled']) {
    const caller = new AbortController();
    let received;
    const row = await observe(ack, request, {
      signal: caller.signal, timeoutMs: 20,
      model: (_, signal) => {
        received = signal;
        if (reason === 'cancelled') caller.abort('private-marker');
        return new Promise(() => {});
      },
    });
    assert.equal(received.aborted, true);
    assert.deepEqual([row.outcome, row.reason, row.value], ['failed', reason, 'abstain']);
    assert.doesNotMatch(JSON.stringify(row), /marker/);
  }
});

test('paired ledger claims match for every case; offline scoring includes every failure', async () => {
  const { decision, liveQuality, byCaller, evidence } = await evaluate();
  assert.equal(decision, 'no-go');
  assert.equal(liveQuality, 'unmeasured');
  assert.equal(evidence.length, 11);
  for (const [caller, expected] of Object.entries({
    author: [5, 1, 2, 1, 2, 1, 2, { timeout: 1, provider: 1 }],
    reader: [6, 2, 3, 1, 1, 1, 4, { 'out-of-set': 1, cancelled: 1, schema: 1, 'no-model': 1 }],
  })) {
    const s = byCaller[caller];
    assert.deepEqual([s.total, s.defaultCorrect, s.suggestionOrDefaultCorrect, s.answeredCorrect,
      s.answered, s.abstained, s.failed, s.failures], expected);
    const rows = evidence.filter(row => row.caller === caller);
    assert.equal(s.totalLatencyMs, rows.reduce((sum, row) => sum + row.latencyMs, 0));
    assert.equal(s.maxLatencyMs, Math.max(...rows.map(row => row.latencyMs)));
    assert.equal(s.additionalUsd, 0);
    assert.ok(rows.every(row => row.source === 'fixture' && row.additionalUsd === 0));
  }
});
