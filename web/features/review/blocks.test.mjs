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

// A body whose middle is a list: the shape the browser reported ("Before. one two After.") and the composer skipped.
const BEFORE = block('body:0', { path: [0], text: 'Before.' });
const ITEM_ONE = block('body:1', { path: [1, 0], kind: 'item', text: 'one' });
const ITEM_TWO = block('body:2', { path: [1, 1], kind: 'item', text: 'two' });
const AFTER = block('body:3', { path: [2], text: 'After.' });

test('a selection across a list quotes the items it went through, not just its two ends', () => {
  const quote = selectionQuote([BEFORE, ITEM_ONE, ITEM_TWO, AFTER], BEFORE, AFTER, 0, 6);
  assert.equal(quote, 'Before. one two After.');
  // A list of one item, and a loose list whose items hold paragraphs: the item is the block the selection passes through.
  assert.equal(selectionQuote([BEFORE, ITEM_ONE, AFTER], BEFORE, AFTER, 0, 6), 'Before. one After.');
  const looseOne = block('body:1', { path: [1, 0], kind: 'item', text: 'one' });
  const looseParagraph = block('body:9', { path: [1, 0, 0], text: 'one' });
  assert.equal(selectionQuote([BEFORE, looseOne, looseParagraph, AFTER], BEFORE, AFTER, 0, 6), 'Before. one After.',
    'the item and the paragraph inside it are one passage, not two');
  // A container that is itself a block carries its paragraph's text: it is quoted once.
  const quotation = block('body:1', { path: [1], kind: 'quote', text: 'quoted line' });
  const quotedParagraph = block('body:2', { path: [1, 0], text: 'quoted line' });
  assert.equal(selectionQuote([BEFORE, quotation, quotedParagraph, AFTER], BEFORE, AFTER, 0, 6), 'Before. quoted line After.');
  // A picture inside the first paragraph is part of that paragraph's own text, never a second copy of it.
  const picture = block('body:picture', { path: [0, 0], kind: 'picture', text: 'Checkout panel' });
  assert.equal(selectionQuote([BEFORE, picture, AFTER], BEFORE, AFTER, 0, 6), 'Before. After.');
});
