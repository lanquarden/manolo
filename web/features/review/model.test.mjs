// The review model without a browser: what a comment is, what one draft holds, and the one plain text the existing answer
// route carries. Nothing here knows about a Task or a request.
//
// The composed text is asserted exactly, because it *is* the contract: `POST …/respond` carries `{ answer }` and nothing
// else, so the numbered lines below are what the Task reads.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { refOf, textHash } from './anchors.ts';
import {
  addComment,
  commentsOnBlock,
  composeReview,
  EMPTY_REVIEW,
  findComment,
  removeComment,
  resolveComments,
  reviewDraftKey,
  REVIEW_INPUT_LIMIT,
  setCommentAnchor,
  setCommentText,
  setGeneralNote,
  upgradeDraft,
} from './model.ts';

// A block as the surface holds it. \`drawn\` is the number the pre-v2 render gave the same block; here the ids count one per
// block, which is a report with no tight list in it.
const block = (id, { path = [0], kind = 'paragraph', text = '', occurrence = 0, drawn = Number(id.slice('body:'.length)) } = {}) => ({
  id, path, kind, occurrence, text, textHash: textHash(text), drawn,
});

const PARAGRAPH = block('body:0', { path: [0], text: 'Ship the after frame.' });
const ITEM_ONE = block('body:1', { path: [1, 0], kind: 'item', text: 'one' });
const ITEM_TWO = block('body:2', { path: [1, 1], kind: 'item', text: 'two' });
const BLOCKS = [PARAGRAPH, ITEM_ONE, ITEM_TWO];

const onBlock = (target, quote) => {
  const at = target.text.indexOf(quote);
  assert.notEqual(at, -1, `"${quote}" is not in "${target.text}"`);
  return { type: 'block', block: refOf(target), start: at, end: at + quote.length, quote };
};

// What a composed line says about one comment. The surface resolves anchors against the blocks it drew; this is the same
// decision, taken over the block list above.
const describeWith = (blocks) => (comment) => {
  const found = resolveComments({ general: '', comments: [comment] }, blocks)[0];
  return found.line;
};

const compose = (draft, blocks = BLOCKS) => composeReview(draft, describeWith(blocks));

test('a draft belongs to one item of one Task, whichever surface shows it', () => {
  assert.equal(reviewDraftKey('a'.repeat(32), 'b'.repeat(32)), `${'a'.repeat(32)}:${'b'.repeat(32)}`);
  assert.deepEqual(EMPTY_REVIEW, { general: '', comments: [] });
});

test('a comment is created, edited, removed and re-anchored without touching the other comments', () => {
  const first = addComment(EMPTY_REVIEW, onBlock(PARAGRAPH, 'after'));
  assert.equal(first.id, '1');
  assert.equal(first.draft.comments.length, 1);
  assert.equal(first.draft.comments[0].text, '', 'a new comment is a place with nothing said about it yet');
  const second = addComment(first.draft, onBlock(ITEM_TWO, 'two'));
  assert.equal(second.id, '2');
  const written = setCommentText(second.draft, '1', 'Say which frame.');
  assert.equal(findComment(written, '1').text, 'Say which frame.');
  assert.equal(findComment(written, '2').text, '');
  // A removed id is not reused, so a field still writing to it cannot land on another comment.
  const removed = removeComment(written, '1');
  assert.deepEqual(removed.comments.map((comment) => comment.id), ['2']);
  assert.equal(addComment(removed, onBlock(ITEM_ONE, 'one')).id, '3');
  // Re-attaching replaces the place and keeps the words.
  const reattached = setCommentAnchor(written, '1', onBlock(ITEM_ONE, 'one'));
  assert.equal(findComment(reattached, '1').text, 'Say which frame.');
  assert.deepEqual(findComment(reattached, '1').anchor.block.path, [1, 0]);
  // The general note is its own field and is not a comment.
  assert.equal(setGeneralNote(written, 'Overall: fine.').comments.length, 2);
  assert.equal(setGeneralNote(written, 'Overall: fine.').general, 'Overall: fine.');
});

test('nothing to send composes to nothing, and a general note alone is a whole review', () => {
  const empty = compose(EMPTY_REVIEW);
  assert.deepEqual(empty, { text: '', length: 0, overBy: 0, content: false, comments: 0 });
  const general = compose(setGeneralNote(EMPTY_REVIEW, 'Ship it.'));
  assert.equal(general.text, 'Ship it.');
  assert.equal(general.content, true);
  assert.equal(general.comments, 0);
});

test('one comment is a numbered line with its place, its quote and the owner’s sentence under it', () => {
  let draft = addComment(EMPTY_REVIEW, onBlock(PARAGRAPH, 'after frame')).draft;
  draft = setCommentText(draft, '1', 'Say which frame.');
  const composed = compose(draft);
  assert.equal(composed.text, 'Notes on this report:\n1. \u201cafter frame\u201d (\u00b6 1)\n   Say which frame.');
  assert.equal(composed.comments, 1);
  assert.equal(composed.content, true);
  assert.equal(composed.overBy, 0);
  // A comment that quotes a passage and says nothing is still a review: quoting is the review.
  const silent = compose(addComment(EMPTY_REVIEW, onBlock(PARAGRAPH, 'Ship')).draft);
  assert.equal(silent.text, 'Notes on this report:\n1. \u201cShip\u201d (\u00b6 1)');
  assert.equal(silent.content, true);
});

test('several comments are numbered in draft order, under one heading, after the general note', () => {
  let draft = setGeneralNote(EMPTY_REVIEW, 'Overall: close.');
  draft = addComment(draft, onBlock(PARAGRAPH, 'after')).draft;
  draft = setCommentText(draft, '1', 'Which frame?');
  draft = addComment(draft, onBlock(ITEM_TWO, 'two')).draft;
  draft = setCommentText(draft, '2', 'Merge with the first.');
  draft = addComment(draft, { type: 'range', from: refOf(ITEM_ONE), to: refOf(ITEM_TWO), start: 0, end: 3, quote: 'one two' }).draft;
  const composed = compose(draft);
  assert.equal(composed.comments, 3);
  assert.equal(composed.text, [
    'Overall: close.',
    '',
    'Notes on this report:',
    '1. \u201cafter\u201d (\u00b6 1)',
    '   Which frame?',
    '2. \u201ctwo\u201d (item 2 of the list)',
    '   Merge with the first.',
    '3. \u201cone two\u201d (items 1\u20132 of the list)',
  ].join('\n'));
});

test('a comment whose place is gone is still sent, and says the passage is no longer there', () => {
  const draft = setCommentText(addComment(EMPTY_REVIEW, onBlock(PARAGRAPH, 'after')).draft, '1', 'This sentence is wrong.');
  const withoutParagraph = [ITEM_ONE, ITEM_TWO];
  const composed = compose(draft, withoutParagraph);
  assert.equal(composed.text, [
    'Notes on this report:',
    '1. \u201cafter\u201d (this passage is no longer in the report)',
    '   This sentence is wrong.',
  ].join('\n'));
  // The card is amber and still counts as something to send.
  assert.equal(resolveComments(draft, withoutParagraph)[0].resolved.state, 'detached');
  assert.equal(composed.content, true);
});

test('a quote is bounded when the comment is made, and the line says it is an excerpt', () => {
  const long = 'x'.repeat(900);
  const draft = addComment(EMPTY_REVIEW, { type: 'block', block: refOf(PARAGRAPH), start: 0, end: 900, quote: long }).draft;
  assert.equal(draft.comments[0].anchor.quote.length, 500);
  assert.equal(draft.comments[0].anchor.excerpt, true);
  const composed = composeReview(draft, () => ({ place: '\u00b6 1', quote: long.slice(0, 499) + '\u2026', excerpt: true, attached: true, note: '' }));
  assert.match(composed.text, /\(an excerpt\)/);
  assert.match(composed.text, /\u00b6 1/);
});

test('an over-long review is refused whole rather than cut, and the overage is counted', () => {
  const draft = setGeneralNote(EMPTY_REVIEW, 'y'.repeat(REVIEW_INPUT_LIMIT + 25));
  const composed = compose(draft);
  assert.equal(composed.length, REVIEW_INPUT_LIMIT + 25);
  assert.equal(composed.overBy, 25);
  assert.equal(composed.text.length, REVIEW_INPUT_LIMIT + 25, 'the text is never shortened');
});

test('the rail counts the comments that sit on one block, ranges included', () => {
  let draft = addComment(EMPTY_REVIEW, onBlock(PARAGRAPH, 'after')).draft;
  draft = addComment(draft, { type: 'range', from: refOf(ITEM_ONE), to: refOf(ITEM_TWO), start: 0, end: 3, quote: 'one two' }).draft;
  const resolved = resolveComments(draft, BLOCKS);
  assert.equal(commentsOnBlock(resolved, 'body:0'), 1);
  assert.equal(commentsOnBlock(resolved, 'body:1'), 1);
  assert.equal(commentsOnBlock(resolved, 'body:2'), 1);
  assert.equal(commentsOnBlock(resolved, 'body:9'), 0);
});

test('a draft written before anchors v2 is upgraded against the blocks the report draws now', () => {
  // The old note quoted a render position: `body:<n>` plus offsets into that block's text. It is not this model's shape, and
  // reading it as one would show an empty review; `upgradeDraft` is what the surface calls on every draw, so the note is
  // placed where its passage is.
  const legacy = {
    general: 'A general remark.',
    notes: [
      { id: '1', text: 'Name the frame.', quote: { blockId: 'body:0', start: 9, end: 14, quote: 'after' } },
      { id: '2', text: 'This one lost its place.', quote: { blockId: 'body:99', start: 0, end: 3, quote: 'gone' } },
      { id: '3', text: 'No passage at all.' },
    ],
  };
  const upgraded = upgradeDraft(legacy, BLOCKS);
  assert.equal(upgraded.general, 'A general remark.');
  assert.deepEqual(upgraded.comments.map((comment) => [comment.id, comment.text]), [
    ['1', 'Name the frame.'],
    ['2', 'This one lost its place.'],
    ['3', 'No passage at all.'],
  ]);
  assert.equal(upgraded.comments[0].anchor.type, 'block');
  assert.deepEqual(upgraded.comments[0].anchor.block.path, [0]);
  assert.equal(upgraded.comments[0].anchor.quote, 'after');
  // A place this build cannot find keeps the words as a general note, which is a place the answer can still name honestly.
  assert.deepEqual(upgraded.comments[1].anchor, { type: 'general' });
  assert.deepEqual(upgraded.comments[2].anchor, { type: 'general' });
  // A draft that is already this model's comes back as the same object: a surface that adopts its draft on every draw writes
  // nothing at all.
  const current = addComment(EMPTY_REVIEW, onBlock(PARAGRAPH, 'after')).draft;
  assert.equal(upgradeDraft(current, BLOCKS), current);
  assert.equal(upgradeDraft(undefined, BLOCKS), EMPTY_REVIEW);
});
