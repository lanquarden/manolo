// The live stream one generation publishes, checked where it is built rather than through a provider: both surfaces spread
// this projection, so a rule that holds here holds for a Chat turn and for a running Task's Execution pane.
//
// The defects this covers are ones a reader sees. The reasoning is watched from its newest end, so clipping it by prefix froze
// the text at the limit and never showed another delta - and the ellipsis the line draws ("earlier reasoning not shown") then
// named the wrong end of the stream. Clipping by UTF-16 unit could also cut an emoji in half, which renders as a replacement
// character in the middle of the reasoning. And a frame that carried only a stream - no tool round - used to omit the round
// and attempt, so a reader's round count restarted and a retry could not be placed.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { liveStream, projectionMeta } from '../src/live-tool-activity.mjs';
import { MAX_LIVE_STREAM, tailText } from '../src/view-limits.mjs';

const redact = text => text;
const NEWEST = 'NEWEST-DELTA';
const LONG = `${'The notes are in the working tree, so read the file first. '.repeat(400)}${NEWEST}`;

const generation = (content, extra = {}) => ({ generation: { attempt: 0, message: { role: 'assistant', content } }, ...extra });
const thinkingBlock = text => ({ type: 'thinking', thinking: text });
const textBlock = text => ({ type: 'text', text });

test('the reasoning keeps its newest end, Unicode safe and within the wire bound', () => {
  assert.ok(LONG.length > MAX_LIVE_STREAM, `the fixture is ${LONG.length} units`);
  const stream = liveStream(generation([thinkingBlock(LONG)]), redact);
  assert.ok(stream.thinking.endsWith(NEWEST), 'the projection must carry the newest reasoning');
  assert.ok(stream.thinking.length <= MAX_LIVE_STREAM, `the projection is ${stream.thinking.length} units`);
  assert.equal(stream.thinking.startsWith('…'), true);

  // An emoji at the cut is dropped whole rather than halved: half a pair is a replacement character in the text a reader
  // would see, and it is not what the provider sent.
  const emoji = `${'😀'.repeat(12_000)}${NEWEST}`;
  const cut = liveStream(generation([thinkingBlock(emoji)]), redact).thinking;
  assert.ok(cut.endsWith(NEWEST));
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(cut), false, 'a high surrogate was left without its pair');
  assert.equal(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(cut), false, 'a low surrogate was left without its pair');
});

test('the answer text keeps its start, which is where an answer is read from', () => {
  const answer = `FIRST-LINE ${'and the rest of the answer. '.repeat(1_000)}LAST-LINE`;
  const stream = liveStream(generation([textBlock(answer)]), redact);
  assert.ok(stream.text.startsWith('FIRST-LINE'));
  assert.equal(stream.text.length, MAX_LIVE_STREAM);
  assert.equal(stream.text.endsWith('LAST-LINE'), false);
});

test('a stream of nothing but whitespace is not text, not reasoning, and not a trace', () => {
  const stream = liveStream(generation([thinkingBlock('  \n\t '), textBlock('\n  ')]), redact);
  assert.equal('thinking' in stream, false);
  assert.equal('text' in stream, false);
  // A generation that has produced nothing projects nothing at all - not even its round - so a turn still queued keeps its
  // `{ status: 'pending' }` answer and the line has no trace to draw.
  assert.deepEqual(stream, {});
  // A real delta beside a blank one still projects the real one: block order is kept, so the blank block's own whitespace
  // stays where the provider put it rather than being trimmed out of the reasoning.
  const mixed = liveStream(generation([thinkingBlock(' \n '), thinkingBlock('The tests passed.')]), redact);
  assert.match(mixed.thinking, /The tests passed\.$/);
});

test('the round and attempt ride on a stream-only frame, so a round advances and a retry is placeable', () => {
  // What a Task projects when a generation streams with no tool round in it: no `tools`, but the metadata the fold counts
  // rounds with and labels a retry with. Without it the reader's "round N" restarted and the waiting line could not name the
  // attempt it was waiting on.
  const stream = liveStream(
    { run: { turns: 2 }, generation: { attempt: 1, message: { role: 'assistant', content: [thinkingBlock('Working.')] } } },
    redact,
  );
  assert.deepEqual(projectionMeta({ run: { turns: 2 }, generation: { attempt: 1 } }), { turns: 2, attempt: 1 });
  assert.deepEqual(stream, { thinking: 'Working.', turns: 2, attempt: 1 });
  // A first round is round 0, which is a number and not an absence.
  assert.deepEqual(projectionMeta({ run: { turns: 0 }, generation: {} }), { turns: 0 });
  // Nothing Pi recorded is not a zero.
  assert.deepEqual(projectionMeta(undefined), {});
});

test('redaction reaches the reasoning before it is bounded', () => {
  const seen = [];
  liveStream(generation([thinkingBlock(`${'x'.repeat(MAX_LIVE_STREAM)}sk-secret`)], ), text => {
    seen.push(text.length);
    return text.replace('sk-secret', '[redacted]');
  });
  assert.ok(seen.length > 0, 'the reasoning was never redacted');
});

test('the tail helper is the one rule, and its bound includes the marker', () => {
  assert.equal(tailText('short', 10), 'short');
  assert.equal(tailText('x'.repeat(10), 10), 'x'.repeat(10));
  const over = tailText(`ab${'x'.repeat(10)}`, 10);
  assert.equal(over.length, 10);
  assert.equal(over, `…${'x'.repeat(9)}`);
  // Exactly on a pair boundary the pair survives; one unit further and it is dropped whole rather than halved.
  assert.equal(tailText(`😀${'x'.repeat(8)}`, 10), `😀${'x'.repeat(8)}`);
  const halved = tailText(`😀${'x'.repeat(8)}y`, 10);
  assert.equal(halved.length <= 10, true);
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(halved), false);
  assert.equal(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(halved), false);
  // A non-string is left alone rather than turned into one.
  assert.equal(tailText(undefined, 10), undefined);
});
