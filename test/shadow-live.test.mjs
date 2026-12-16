import assert from 'node:assert/strict';
import test from 'node:test';
import { promptFingerprint } from '../src/prompt-evidence.mjs';
import { labels } from '../pilots/shadow/labels.mjs';
import { main, trials } from '../pilots/shadow/live.mjs';
import { renderEvidence } from '../pilots/shadow/evidence.mjs';

const catalog = { provider: 'opencode-go', id: 'deepseek-v4.1-flash',
  cost: { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0 } };

test('live evaluation requires both keys and accepts no custom input or routing override', async () => {
  for (const [args, env] of [[['--live'], {}], [[], { MANOLO_SHADOW_EVAL: '1' }],
    [['--live', '--prompt', 'other'], { MANOLO_SHADOW_EVAL: '1' }]]) {
    await assert.rejects(main({ args, env }), /not enabled/);
  }
});

test('one tool-free call per grant and label, strict usage projection and no suggestion consumption', async () => {
  const calls = [];
  const report = await trials({
    getModel: () => catalog,
    streamSimple(model, transcript, options) {
      calls.push({ model, transcript, options });
      const reply = { model: catalog.id, provider: catalog.provider, stopReason: 'stop',
        content: [{ type: 'thinking', thinking: 'PRIVATE' }, { type: 'text', text: 'document' }],
        usage: { input: 20, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 25, extra: 'PRIVATE' } };
      if (calls.length === 1) throw new Error('PRIVATE');
      if (calls.length === 2) reply.stopReason = 'length';
      if (calls.length === 3) reply.content.push({ type: 'toolCall', name: 'PRIVATE' });
      if (calls.length === 4) reply.content[1].text = 'implement';
      if (calls.length === 5) reply.model = 'wrong';
      if (calls.length === 6) reply.usage = {};
      if (calls.length === 7) reply.content[1].text = 'abstain';
      return { result: async () => reply };
    },
  });
  assert.equal(calls.length, 24);
  assert.equal(new Set(calls.map(c => c.options.sessionId)).size, 24);
  for (const [i, { model, transcript, options }] of calls.entries()) {
    assert.equal(model, catalog);
    assert.ok(options.sessionId);
    assert.equal(options.maxTokens, 512);
    assert.equal(options.maxRetries, 0);
    assert.equal(options.reasoning, 'high');
    assert.equal(options.timeoutMs, 30000);
    assert.ok(options.signal instanceof AbortSignal);
    assert.deepEqual(Object.keys(transcript), ['messages']);
    const { messages } = transcript;
    assert.deepEqual(messages.map(m => m.role), ['system', 'user']);
    assert.equal(messages[1].content, labels[Math.floor(i / 2)].input);
    const question = JSON.parse(messages[0].content);
    assert.deepEqual(question.options, i % 2 ? ['document'] : ['implement', 'document']);
    assert.equal(question.label, undefined);
    assert.equal(report.evidence[i].servedFingerprint, promptFingerprint(messages).id);
  }
  assert.equal(report.decision, 'no-go');
  assert.deepEqual(report.evidence.slice(0, 7).map(r => r.reason),
    ['provider', 'incomplete', 'schema', 'out-of-set', 'provider', 'choice', 'explicit']);
  assert.equal(report.evidence[5].additionalUsd, null);
  assert.equal(report.byCaller.reader.additionalUsd, null);
  assert.equal(report.byCaller.author.additionalUsd, null);
  assert.equal(report.evidence[7].additionalUsd, 0.000006);
  assert.doesNotMatch(JSON.stringify(report) + renderEvidence(report), /PRIVATE|--dry-run/);
});

test('pre-cancelled evaluation keeps all default decisions and never assumes a zero bill', async () => {
  let calls = 0;
  const report = await trials({ getModel: () => catalog, streamSimple() { calls++; } }, AbortSignal.abort());
  assert.equal(calls, 0);
  for (const stats of Object.values(report.byCaller)) {
    assert.equal(stats.failures.cancelled, 12);
    assert.equal(stats.additionalUsd, null);
    assert.equal(stats.suggestionOrDefaultCorrect, stats.defaultCorrect);
  }
});
