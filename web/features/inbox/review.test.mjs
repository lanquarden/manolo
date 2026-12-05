import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  addQuoteNote,
  blockLocation,
  composeReview,
  EMPTY_REVIEW,
  measureSelection,
  removeNote,
  REVIEW_INPUT_LIMIT,
  reviewDraftKey,
  setGeneralNote,
  setNoteText,
} from './review.ts';

// The review model without a browser: what a selection becomes, what a numbered note is, and the one plain text the
// existing answer route carries. Nothing here knows about a Task, a preview or a request.

const quoteOf = (quote, blockId = 'report', start = 0, end = quote.length) => ({ blockId, start, end, quote });

test('a selection is measured inside one block and trimmed to the text it covers', () => {
  const text = '  Compare the two stages.  ';
  assert.deepEqual(measureSelection(text, 0, text.length), {
    start: 2, end: 25, quote: 'Compare the two stages.',
  });
  // A caret, or a selection of nothing but whitespace, is not a quote.
  assert.equal(measureSelection(text, 4, 4), undefined);
  assert.equal(measureSelection(text, 0, 2), undefined);
  // An offset outside the block is a stale range, not a quote of whatever is now there.
  assert.equal(measureSelection(text, 2, text.length + 5), undefined);
  assert.equal(measureSelection(text, -1, 8), undefined);
});

test('a block id names its place in the report in words', () => {
  assert.equal(blockLocation('report'), 'the report text');
  assert.equal(blockLocation('preview:1:2'), 'preview frame 2, paragraph 3');
  assert.equal(blockLocation('preview:0:1:2'), 'preview frame 1, list 2 item 3');
  // An id this build does not mint is still described, never left blank in the composed answer.
  assert.equal(blockLocation('something-else'), 'a quoted passage');
});

test('a quote becomes a numbered note, and the notes are edited and removed by identity', () => {
  const one = addQuoteNote(EMPTY_REVIEW, quoteOf('Compare the two stages.'));
  assert.equal(one.notes.length, 1);
  assert.equal(one.notes[0].text, '');
  assert.deepEqual(one.notes[0].quote, quoteOf('Compare the two stages.'));
  // The draft is a value: the one that was passed in is untouched.
  assert.equal(EMPTY_REVIEW.notes.length, 0);

  const two = addQuoteNote(setNoteText(one, one.notes[0].id, 'Which stage is right?'), quoteOf('March', 'preview:0:1:0'));
  assert.deepEqual(two.notes.map(note => note.id), ['1', '2']);
  assert.equal(two.notes[0].text, 'Which stage is right?');

  const edited = setNoteText(two, '2', 'The list order is wrong.');
  assert.equal(edited.notes[1].text, 'The list order is wrong.');
  assert.equal(two.notes[1].text, '', 'editing one note leaves the draft it came from alone');

  const removed = removeNote(edited, '1');
  assert.deepEqual(removed.notes.map(note => note.id), ['2']);
  // A removed id is not reused, so a late field write cannot land on another note.
  const next = addQuoteNote(removed, quoteOf('Save'));
  assert.deepEqual(next.notes.map(note => note.id), ['2', '3']);
});

test('the composed answer is the general note then the numbered notes with their quotes and places', () => {
  const empty = composeReview(EMPTY_REVIEW);
  assert.deepEqual(
    { text: empty.text, content: empty.content, notes: empty.notes, overBy: empty.overBy },
    { text: '', content: false, notes: 0, overBy: 0 }
  );

  const generalOnly = composeReview(setGeneralNote(EMPTY_REVIEW, '  Looks right overall.  '));
  assert.equal(generalOnly.text, 'Looks right overall.');
  assert.equal(generalOnly.content, true);
  assert.equal(generalOnly.notes, 0);

  // Anchored text with no sentence of its own is still a review: it is answered, never declined, and it is not dropped.
  const anchoredOnly = composeReview(addQuoteNote(EMPTY_REVIEW, quoteOf('Two invoices are listed.', 'preview:1:0')));
  assert.equal(anchoredOnly.text,
    'Notes on this report:\n1. “Two invoices are listed.” (preview frame 2, paragraph 1)');
  assert.equal(anchoredOnly.content, true);

  const drafted = addQuoteNote(addQuoteNote(
    setGeneralNote(EMPTY_REVIEW, 'Please check both stages.'),
    quoteOf('Compare the two stages.')
  ), quoteOf('March', 'preview:0:1:0'));
  const both = composeReview(drafted);
  assert.equal(both.text, [
    'Please check both stages.',
    '',
    'Notes on this report:',
    '1. “Compare the two stages.” (the report text)',
    '2. “March” (preview frame 1, list 2 item 1)',
  ].join('\n'));
  assert.equal(both.notes, 2);

  const withText = composeReview(setNoteText(drafted, '1', '  The first stage wins.  '));
  assert.match(withText.text, /1\. “Compare the two stages\.” \(the report text\)\n {3}The first stage wins\./);
  assert.equal(withText.overBy, 0);
});

test('the composed answer is never truncated: it reports exactly how far over the ceiling it is', () => {
  const general = 'x'.repeat(REVIEW_INPUT_LIMIT);
  const draft = addQuoteNote(setGeneralNote(EMPTY_REVIEW, general), quoteOf('March'));
  const composed = composeReview(draft);
  assert.ok(composed.length > REVIEW_INPUT_LIMIT);
  assert.equal(composed.length, composed.text.length, 'the length is the whole text, not a cut one');
  assert.equal(composed.overBy, composed.length - REVIEW_INPUT_LIMIT);
  assert.ok(composed.text.startsWith(general), 'the general note is not cut');
  assert.ok(composed.text.includes('“March” (the report text)'), 'and neither is the note after it');
  assert.equal(composed.content, true);

  // An empty note is not a note: it neither composes nor counts towards an answer.
  const unused = addQuoteNote(EMPTY_REVIEW, quoteOf('March'));
  assert.equal(composeReview(removeNote(unused, unused.notes[0].id)).content, false);
});

test('a draft is keyed by the item it belongs to, across the Inbox and the Task detail', () => {
  assert.equal(reviewDraftKey('a'.repeat(32), 'b'.repeat(32)), `${'a'.repeat(32)}:${'b'.repeat(32)}`);
  assert.notEqual(reviewDraftKey('a'.repeat(32), 'b'.repeat(32)), reviewDraftKey('a'.repeat(32), 'c'.repeat(32)));
});
