// The browser's half of the review anchor contract, minus the browser: the words a selection covers. A selection that runs
// from one sibling block to another passes *through* the blocks between them, whatever their kind, and the quote is what the
// owner dragged over - not the two ends joined across the text that was in the middle.
//
// `measureSelection` itself needs a DOM (a range, a caret offset); what it hands to the anchor is this one string, and that is
// the part that can be proved here.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pathOrder } from './anchors.ts';
import { selectionQuote } from './blocks.ts';

const block = (id, { path, kind = 'paragraph', text }) => ({ id, path, kind, occurrence: 0, text, textHash: '' });

// Three siblings under the body root: a paragraph, a code block and the paragraph after it. This is the shape a report has
// when a fence sits between two sentences of prose.
const FIRST = block('body:0', { path: [0], text: 'Before the command.' });
const CODE = block('body:1', { path: [1], kind: 'code', text: 'npm run build' });
const LAST = block('body:2', { path: [2], text: 'After the command.' });
const BLOCKS = [FIRST, CODE, LAST];

test('a selection across siblings carries the text between them, whatever kind it is', () => {
  const quote = selectionQuote(BLOCKS, FIRST, LAST, 7, 5);
  assert.equal(quote, 'the command. npm run build After');
  // Nothing between: the two ends simply join.
  assert.equal(selectionQuote([FIRST, LAST], FIRST, LAST, 7, 5), 'the command. After');
});

test('a selection that does not run between two siblings of one container is not a range', () => {
  // The same block twice is a caret's accident, not a range.
  assert.equal(selectionQuote(BLOCKS, FIRST, FIRST, 0, 4), undefined);
  // A block from another container: a paragraph inside a list item is not a sibling of a root paragraph.
  const nested = block('body:9', { path: [3, 0], text: 'Inside the list.' });
  assert.equal(selectionQuote([nested, LAST], nested, LAST, 0, 4), undefined);
  // Whitespace only is not a passage.
  const blank = block('body:3', { path: [3], text: '   ' });
  assert.equal(selectionQuote([FIRST, blank], FIRST, blank, 7, 3), 'the command.');
});

test('reading order is the report’s own tree, not the order the list happens to be in', () => {
  assert.equal(pathOrder([0], [1]), -1);
  assert.equal(pathOrder([1, 2], [1, 10]), -8);
  assert.equal(pathOrder([1, 0], [1]), 1);
  assert.equal(pathOrder([2], [2]), 0);
  // The between-blocks filter is by path, so a list handed over out of order still quotes in reading order.
  const shuffled = [LAST, CODE, FIRST];
  assert.equal(selectionQuote(shuffled, FIRST, LAST, 7, 5), 'the command. npm run build After');
});
