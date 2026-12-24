import assert from 'node:assert/strict';
import test from 'node:test';
import { responseText } from './plugin/response.ts';

const input = (kind = 'person', person = 'owner') => ({ id: 1, kind: 'pi.harness.input', data: { author: { kind, person } } });
const assistant = (id, stopReason, ...content) => ({ id, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason, content }] });
const text = text => ({ type: 'text', text });
const call = assistant(2, 'toolUse', text('internal note'), { type: 'toolCall' });
const answer = assistant(4, 'stop', { type: 'thinking', thinking: 'secret' }, text('One'), text(' two'));
const read = (...entries) => responseText(entries, { input: 1, call: 2 }, 'owner');

test('only the final text following this report step in the same owner turn', () => {
  assert.equal(read(input(), call, { kind: 'pi.tool-result', data: 'secret' }, answer,
    input(), assistant(6, 'stop', text('newest'))), 'One two');
  for (const author of ['plugin', 'agent', 'conversation', 'subagent']) assert.equal(read(input(author), call, answer), null);
  assert.equal(read(input('person', 'neighbor'), call, answer), null);
  assert.equal(read(input(), call), null);
  assert.equal(read(input(), answer), null);
  assert.equal(read(input(), { ...call, id: 3 }, answer), null);
  for (const boundary of [input(), input('plugin'), { kind: 'pi.reset' }, { kind: 'pi.compaction' },
    assistant(3, 'error'), assistant(3, 'aborted'), assistant(3, 'stop', { type: 'thinking' })]) {
    assert.equal(read(input(), call, boundary, answer), null);
  }
});

test('long text is complete or unavailable and bidi overrides are neutralized', () => {
  const long = 'a'.repeat(100000);
  assert.equal(read(input(), call, assistant(4, 'stop', text(long))), long);
  assert.equal(read(input(), call, assistant(4, 'stop', text(long + 'b'))), null);
  assert.equal(read(input(), call, assistant(4, 'stop', text('abc\u202e'))), 'abc�');
});
