// The anchor model without a browser: what a place in a report is, what a quote is measured against, and what happens to a
// comment when the report is drawn again.
//
// The block trees come from the real pinned markdown-it build, through the same Inbox profile the page draws with, so the
// paths, kinds and ids here are the ones a report really has.

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { createInboxMarkdownEngine } from '../chat/markdown.ts';
import {
  blockLabel,
  collapseWithMap,
  normaliseText,
  quoteOffsets,
  rangeLabel,
  refOf,
  resolveAnchor,
  samePath,
  textHash,
  upgradeLegacyAnchor,
} from './anchors.ts';

const require = createRequire(import.meta.url);
const markdownIt = require('../../../node_modules/markdown-it');
const engine = createInboxMarkdownEngine(markdownIt);

// A body with one of every commentable shape: a heading, a paragraph, a list of two items, a blockquote, a fenced code block,
// a picture, and a table.
const SOURCE = [
  '# Checkout review',
  '',
  'The **after** frame comes from the run.',
  '',
  '- one',
  '- two',
  '',
  '> quoted line',
  '',
  '```js',
  'const a = 1;',
  '```',
  '',
  '![Checkout panel](captures/checkout.png)',
  '',
  '| stage | note |',
  '| --- | --- |',
  '| after | ok |',
].join('\n');

// The blocks of a rendered body, with the text each element would hold. The DOM's `textContent` is what the browser measures,
// and these strings are the same text for the same body, so the resolution rules can be proved without a browser.
function blocksOf(source = SOURCE, textFor = () => '') {
  const rendered = render(source);
  return rendered.declared.map((block) => {
    const text = textFor(block.id, rendered);
    return { ...block, text, textHash: textHash(text) };
  });
}

function render(source = SOURCE) {
  const out = engine.render(source, [{ source: 'captures/checkout.png', asset: '9'.repeat(32) }]);
  return { ...out, declared: out.blocks };
}

// The text the browser holds for each block of `SOURCE`. Written out rather than scraped: these are the strings the real DOM
// reports, and a test that recomputed them from the HTML would prove nothing about the anchors.
const TEXTS = {
  'body:0': 'Checkout review',
  'body:1': 'The after frame comes from the run.',
  'body:2': 'one',
  'body:3': 'two',
  'body:4': 'quoted line',
  // The blockquote and the paragraph inside it hold the same words: two blocks, two anchors, one passage.
  'body:5': 'quoted line',
  'body:6': 'const a = 1;',
  // A picture on its own line is a paragraph that holds it.
  'body:7': 'Checkout panel',
  'body:image:0': 'Checkout panel',
  'body:8': 'stage',
  'body:9': 'note',
  'body:10': 'after',
  'body:11': 'ok',
};

const textOf = (id) => TEXTS[id] ?? '';

test('the block tree comes from the token stream: place, kind, occurrence, and the id the HTML carries', () => {
  const out = render();
  assert.deepEqual(out.declared.map((block) => [block.id, block.path, block.kind, block.occurrence]), [
    ['body:0', [0], 'heading', 0],
    ['body:1', [1], 'paragraph', 0],
    ['body:2', [2, 0], 'item', 0],
    ['body:3', [2, 1], 'item', 1],
    ['body:4', [3], 'quote', 0],
    // The quote holds its own paragraph: the same words are two anchors, and the innermost one is what a selection lands in.
    ['body:5', [3, 0], 'paragraph', 0],
    ['body:6', [4], 'code', 0],
    ['body:7', [5], 'paragraph', 1],
    ['body:image:0', [5, 0], 'picture', 0],
    ['body:8', [6, 0, 0, 0], 'cell', 0],
    ['body:9', [6, 0, 0, 1], 'cell', 1],
    ['body:10', [6, 1, 0, 0], 'cell', 0],
    ['body:11', [6, 1, 0, 1], 'cell', 1],
  ]);
  // The ids the render actually wrote are the ids the list declares, in the same order: that is what makes a legacy
  // `body:<n>` id the nth entry of this list.
  const written = [...out.html.matchAll(/data-review-block="([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(written, out.declared.map((block) => block.id));
});

test('two identical list items are told apart by their occurrence, not by their text', () => {
  const out = render(['- same', '- same', '- other'].join('\n'));
  const items = out.declared.filter((block) => block.kind === 'item');
  assert.deepEqual(items.map((block) => [block.path, block.occurrence]), [[[0, 0], 0], [[0, 1], 1], [[0, 2], 2]]);
});

test('the normal form is what makes a re-wrapped paragraph the same paragraph', () => {
  assert.equal(normaliseText('  The   after\nframe  '), 'The after frame');
  // NFC: an e with a combining accent and the precomposed letter are the same text, so they hash the same.
  assert.equal(textHash('cafe\u0301'), textHash('caf\u00e9'));
  assert.notEqual(textHash('the after frame'), textHash('the before frame'));
  // The hash is eight hex digits of a 32-bit value, and deterministic across calls.
  assert.match(textHash('anything'), /^[0-9a-f]{8}$/);
  assert.equal(textHash('anything'), textHash('anything'));
});

test('the offset map sends a collapsed match back to the raw characters it came from', () => {
  const raw = '  one\n  two   three ';
  const collapsed = collapseWithMap(raw);
  assert.equal(collapsed.text, 'one two three');
  assert.equal(collapsed.map[0], 2);
  // The collapsed space stands for the whole run of whitespace, and reports the first character of that run.
  assert.equal(collapsed.text[3], ' ');
  assert.equal(collapsed.map[3], 5);
  assert.equal(collapsed.map[4], 8);
  // A quote found under collapsing reports raw offsets, so a re-wrapped passage keeps working.
  assert.deepEqual(quoteOffsets(raw, 'one two'), { start: 2, end: 11 });
  assert.deepEqual(quoteOffsets('plain text', 'text'), { start: 6, end: 10 });
  assert.equal(quoteOffsets('plain text', 'absent'), undefined);
  assert.equal(quoteOffsets('plain text', '   '), undefined);
});

const quoteOf = (block, quote) => {
  const at = block.text.indexOf(quote);
  assert.notEqual(at, -1, `"${quote}" is not in "${block.text}"`);
  return { type: 'block', block: refOf(block), start: at, end: at + quote.length, quote };
};

test('an unchanged report resolves a comment exactly, at the range it was made on', () => {
  const blocks = blocksOf(SOURCE, textOf);
  const anchor = quoteOf(blocks[1], 'after');
  const resolved = resolveAnchor(anchor, blocks);
  assert.equal(resolved.state, 'exact');
  assert.equal(resolved.attached, true);
  assert.deepEqual(resolved.blocks.map((block) => block.id), ['body:1']);
  assert.equal(resolved.start, 4);
  assert.equal(resolved.end, 9);
  assert.equal(resolved.label, '\u00b6 1');
  assert.equal(resolved.note, '');
});

test('a passage that moved is followed by its kind and its text, not by a line number', () => {
  const before = blocksOf(SOURCE, textOf);
  const anchor = quoteOf(before[1], 'after');
  // A paragraph inserted above pushes every later block down its own tree: the path changes and the words do not.
  const after = blocksOf(['# Checkout review', '', 'An inserted paragraph.', '', 'The **after** frame comes from the run.'].join('\n'),
    (id) => (id === 'body:2' ? 'The after frame comes from the run.' : id === 'body:1' ? 'An inserted paragraph.' : 'Checkout review'));
  const resolved = resolveAnchor(anchor, after);
  assert.equal(resolved.state, 'moved');
  assert.deepEqual(resolved.blocks.map((block) => block.id), ['body:2']);
  assert.equal(resolved.note, 'Passage moved');
  assert.equal(resolved.quote, 'after');
});

test('several blocks with the same kind and text are separated by their occurrence', () => {
  const blocks = blocksOf('- same\n- same', () => 'same');
  const first = blocks[0];
  const anchor = quoteOf(first, 'same');
  const resolved = resolveAnchor(anchor, blocks);
  assert.equal(resolved.state, 'exact');
  // A reference whose own place is gone but whose words exist twice is the duplicate case: the occurrence picks the row.
  const moved = { ...anchor, block: { ...anchor.block, path: [9, 1] } };
  const duplicate = resolveAnchor(moved, blocks);
  assert.equal(duplicate.state, 'duplicate');
  assert.equal(duplicate.note, 'Passage moved');
  // The reference's own occurrence decides which of the identical rows it means.
  assert.deepEqual(duplicate.blocks.map((block) => block.path), [[0, 0]]);
  const second = resolveAnchor({ ...moved, block: { ...moved.block, occurrence: 1 } }, blocks);
  assert.deepEqual(second.blocks.map((block) => block.path), [[0, 1]]);
});

test('a passage whose block was edited is re-measured inside it, and says so', () => {
  const before = blocksOf(SOURCE, textOf);
  const anchor = quoteOf(before[1], 'after');
  const after = blocksOf(SOURCE, (id) => (id === 'body:1' ? 'The revised after frame comes from the run, twice over.' : textOf(id)));
  const resolved = resolveAnchor(anchor, after);
  assert.equal(resolved.state, 'edited');
  assert.equal(resolved.note, 'Passage edited');
  assert.equal(after[1].text.slice(resolved.start, resolved.end), 'after');
  assert.equal(resolved.label, '\u00b6 1');
});

test('a passage that is gone keeps its words and is sent as a note that says it is gone', () => {
  const before = blocksOf(SOURCE, textOf);
  const anchor = quoteOf(before[1], 'after');
  const after = blocksOf(SOURCE, (id) => (id === 'body:1' ? 'Nothing about frames here.' : textOf(id)));
  const resolved = resolveAnchor(anchor, after);
  assert.equal(resolved.state, 'detached');
  assert.equal(resolved.attached, false);
  assert.equal(resolved.note, 'Anchor lost');
  assert.equal(resolved.quote, 'after');
  // The place it used to be is still described, so the card is not anonymous.
  assert.equal(resolved.label, '\u00b6 1');
});

test('a whole picture or diagram is one target, quoted by the label the owner saw', () => {
  const blocks = blocksOf(SOURCE, textOf);
  const picture = blocks.find((block) => block.kind === 'picture');
  const anchor = { type: 'target', block: refOf(picture), label: 'Checkout panel' };
  const resolved = resolveAnchor(anchor, blocks);
  assert.equal(resolved.state, 'exact');
  assert.equal(resolved.label, 'the picture \u201cCheckout panel\u201d');
  assert.equal(resolved.quote, 'Checkout panel');
  // Removed from the report, the target is lost and still says what it was about.
  const without = blocks.filter((block) => block.kind !== 'picture');
  const lost = resolveAnchor(anchor, without);
  assert.equal(lost.state, 'detached');
  assert.equal(lost.label, 'the picture \u201cCheckout panel\u201d');
});

test('a range of sibling blocks is one place, named by the list it is in', () => {
  const source = ['## What changed', '', '- one', '- two', '- three'].join('\n');
  const blocks = blocksOf(source, (id) =>
    ({ 'body:0': 'What changed', 'body:1': 'one', 'body:2': 'two', 'body:3': 'three' })[id] ?? ''
  );
  const anchor = {
    type: 'range', from: refOf(blocks[1]), to: refOf(blocks[3]), start: 0, end: 5, quote: 'one two three',
  };
  const resolved = resolveAnchor(anchor, blocks);
  assert.equal(resolved.state, 'exact');
  assert.equal(resolved.label, 'items 1\u20133 of the \u201cWhat changed\u201d list');
  assert.deepEqual(resolved.blocks.map((block) => block.id), ['body:1', 'body:3']);
  // One end lost detaches the whole range rather than pretending the other end is the comment.
  const withoutThree = blocks.filter((block) => block.id !== 'body:3');
  assert.equal(resolveAnchor(anchor, withoutThree).state, 'detached');
  assert.equal(rangeLabel(blocks[1], blocks[3], blocks), 'items 1\u20133 of the \u201cWhat changed\u201d list');
});

test('a place is words a person can find, and never a line in a window', () => {
  const blocks = blocksOf(SOURCE, textOf);
  assert.equal(blockLabel(blocks[0], blocks), 'the \u201cCheckout review\u201d heading');
  assert.equal(blockLabel(blocks[1], blocks), '\u00b6 1');
  assert.equal(blockLabel(blocks[2], blocks), 'item 1 of the \u201cCheckout review\u201d list');
  assert.equal(blockLabel(blocks[4], blocks), 'quotation 1');
  assert.equal(blockLabel(blocks[5], blocks), '¶ 1');
  assert.equal(blockLabel(blocks[6], blocks), 'code block 1');
  assert.equal(blockLabel(blocks[9], blocks, 'stage'), 'table cell 1');
});

test('a review written before anchors v2 is upgraded by mapping its render position to that block', () => {
  const blocks = blocksOf(SOURCE, textOf);
  // `body:<n>` names the block the old render numbered n. That numbering counted a tight list item's hidden paragraph, which
  // drew no element - so the number a real block had is not its index in this list. The second list item is `body:4` here,
  // and the old `body:3` was the hidden paragraph of the first item, a number no selection could ever have been made on.
  assert.deepEqual(blocks.filter((block) => block.kind === 'item').map((block) => [block.id, block.drawn]), [['body:2', 2], ['body:3', 4]]);
  const upgraded = upgradeLegacyAnchor({ blockId: 'body:4', start: 0, end: 3, quote: 'two' }, blocks);
  assert.equal(upgraded.type, 'block');
  assert.deepEqual(upgraded.block.path, [2, 1]);
  assert.equal(upgraded.block.kind, 'item');
  assert.equal(upgraded.quote, 'two');
  const resolved = resolveAnchor(upgraded, blocks);
  assert.equal(resolved.state, 'exact');
  assert.equal(resolved.label, 'item 2 of the \u201cCheckout review\u201d list');
  // A number that named a hidden paragraph names no block at all: the note keeps its words as a general one rather than
  // being re-pointed at whichever block happens to sit at that index.
  assert.equal(upgradeLegacyAnchor({ blockId: 'body:3', start: 0, end: 3, quote: 'two' }, blocks).type, 'general');
  // A whole picture keeps being a whole picture, and a long quote is bounded on the way in, marked as an excerpt.
  const picture = upgradeLegacyAnchor({ blockId: 'body:image:0', start: 0, end: 5, quote: 'Checkout panel' }, blocks);
  assert.deepEqual(picture, { type: 'target', block: refOf(blocks.find((block) => block.id === 'body:image:0')), label: 'Checkout panel' });
  const long = upgradeLegacyAnchor({ blockId: 'body:1', start: 0, end: 40, quote: 'x'.repeat(600) }, blocks);
  assert.equal(long.type, 'block');
  assert.equal(long.excerpt, true);
  assert.equal(long.quote.length, 500);
  // An id this build cannot find becomes a general note: the one honest place left for text about a place that is not here.
  assert.deepEqual(upgradeLegacyAnchor({ blockId: 'body:99', start: 0, end: 1, quote: 'x' }, blocks), { type: 'general' });
  assert.deepEqual(upgradeLegacyAnchor({ blockId: 'a quoted passage', start: 0, end: 1, quote: 'x' }, blocks), { type: 'general' });
});

test('a general note resolves to nothing at all, and still composes', () => {
  const blocks = blocksOf(SOURCE, textOf);
  const resolved = resolveAnchor({ type: 'general' }, blocks);
  assert.equal(resolved.state, 'exact');
  assert.deepEqual(resolved.blocks, []);
  assert.equal(resolved.attached, false);
});

test('a reference is the versioned tuple, and paths compare by value', () => {
  const blocks = blocksOf(SOURCE, textOf);
  const ref = refOf(blocks[2]);
  assert.deepEqual(Object.keys(ref).sort(), ['kind', 'occurrence', 'path', 'textHash', 'v']);
  assert.equal(ref.v, 2);
  assert.ok(samePath([1, 2], [1, 2]));
  assert.equal(samePath([1, 2], [1]), false);
  assert.equal(samePath([1, 2], [2, 1]), false);
});

test('edited words that now sit in several blocks are not anchored to one of them', () => {
  const paragraphs = (texts) => blocksOf(texts.map((text, at) => `Paragraph ${at + 1}.`).join('\n\n'), (id) => {
    const at = Number(id.slice('body:'.length));
    return texts[at] ?? '';
  });
  const before = paragraphs(['The after frame comes from the run.', 'Second paragraph.']);
  const anchor = quoteOf(before[0], 'after');
  // The block the comment was made on no longer holds the words, and two other blocks hold them now: choosing one would be a
  // guess about what the owner pointed at, so the comment is detached (and says so) instead of silently re-pointed.
  const ambiguous = paragraphs(['Nothing about frames here.', 'Another after frame.', 'One more after frame.']);
  const resolved = resolveAnchor(anchor, ambiguous);
  assert.equal(resolved.state, 'detached');
  assert.equal(resolved.attached, false);
  assert.equal(resolved.quote, 'after');
  // Exactly one other block holding them is the edited case: the passage is still in the report, once.
  const single = paragraphs(['Nothing about frames here.', 'Another after frame.']);
  assert.equal(resolveAnchor(anchor, single).state, 'edited');
  // And the comment's own block holding them is where the comment is, however many others do too.
  const own = paragraphs(['The after frame comes from the run.', 'Another after frame.']);
  const kept = resolveAnchor(anchor, own);
  assert.equal(kept.state, 'exact');
  assert.deepEqual(kept.blocks.map((block) => block.id), ['body:0']);
});

test('a range is verified through its interior, not only at its two ends', () => {
  const source = ['First line.', '', 'Middle line.', '', 'Last line.'].join('\n');
  const texts = { 'body:0': 'First line.', 'body:1': 'Middle line.', 'body:2': 'Last line.' };
  const blocks = blocksOf(source, (id) => texts[id] ?? '');
  const anchor = { type: 'range', from: refOf(blocks[0]), to: refOf(blocks[2]), start: 6, end: 4, quote: 'line. Middle line. Last' };
  assert.equal(resolveAnchor(anchor, blocks).state, 'exact');
  // The two ends still say exactly what they said. The words between them were edited, so the passage the owner selected is
  // not the passage the report holds any more: a range that no longer measures to its own words is **detached**, not
  // re-measured and attached as "edited" - half a passage is not the place the comment was written about. The card keeps the
  // quote and the owner's note and says the anchor is lost.
  const edited = blocksOf(source, (id) => ({ ...texts, 'body:1': 'Middle line, revised.' }[id] ?? ''));
  const changed = resolveAnchor(anchor, edited);
  assert.equal(changed.state, 'detached');
  assert.equal(changed.attached, false);
  assert.equal(changed.note, 'Anchor lost');
  assert.equal(changed.quote, 'line. Middle line. Last');
  assert.deepEqual(changed.blocks, []);
  // One end lost detaches the whole range: half a range is not the passage either.
  const withoutLast = blocks.filter((block) => block.id !== 'body:2');
  assert.equal(resolveAnchor(anchor, withoutLast).state, 'detached');
});

test('an old comment after a tight list keeps the block it was made on', () => {
  // A tight list hides the paragraph inside each item, and the render this upgrade reads numbered those hidden paragraphs
  // too: the second item is `body:3` and the trailing paragraph is `body:5`, while this build 's own ids count blocks only.
  // Reading `body:<n>` as the nth block of the list moved every comment after the list onto its neighbour - the old
  // `body:3` was the second item, and the current `body:3` is the paragraph after the list.
  const source = ['Intro.', '', '- one', '- two', '', 'Outro.'].join('\n');
  const blocks = blocksOf(source, (id) => ({ 'body:0': 'Intro.', 'body:1': 'one', 'body:2': 'two', 'body:3': 'Outro.' })[id] ?? '');
  assert.deepEqual(blocks.map((block) => [block.id, block.drawn]), [['body:0', 0], ['body:1', 1], ['body:2', 3], ['body:3', 5]]);
  const second = upgradeLegacyAnchor({ blockId: 'body:3', start: 0, end: 3, quote: 'two' }, blocks);
  assert.equal(second.type, 'block');
  assert.equal(second.block.kind, 'item');
  assert.equal(resolveAnchor(second, blocks).label, 'item 2 of the list');
  assert.equal(resolveAnchor(second, blocks).state, 'exact');
  const outro = upgradeLegacyAnchor({ blockId: 'body:5', start: 0, end: 5, quote: 'Outro' }, blocks);
  assert.equal(outro.type, 'block');
  assert.equal(outro.block.kind, 'paragraph');
  assert.equal(outro.block.path[0], 2);
  // The numbers the hidden paragraphs took name nothing that was ever drawn, so they become general notes rather than the
  // block that happens to sit at that index.
  for (const blockId of ['body:2', 'body:4']) {
    assert.equal(upgradeLegacyAnchor({ blockId, start: 0, end: 1, quote: 'x' }, blocks).type, 'general');
  }
});

test('a diagram fence spends no legacy body number, so the paragraph after it keeps its own', () => {
  // A tight list spends a number on each hidden paragraph, and the Mermaid fence draws an image under its own
  // `body:diagram:<n>` id. Counting the fence as a numbered block shifted every old `body:<n>` after a diagram by one.
  const source = ['- one', '- two', '', '```mermaid Flow', 'flowchart LR', '  A --> B', '```', '', 'After the diagram.'].join('\n');
  const blocks = blocksOf(source, (id) =>
    ({ 'body:0': 'one', 'body:1': 'two', 'body:2': 'After the diagram.' })[id] ?? '');
  const paragraph = blocks.find((block) => block.kind === 'paragraph');
  assert.deepEqual([paragraph.id, paragraph.drawn], ['body:2', 4]);
  const upgraded = upgradeLegacyAnchor({ blockId: 'body:4', start: 0, end: 17, quote: 'After the diagram' }, blocks);
  assert.equal(upgraded.type, 'block');
  assert.deepEqual(upgraded.block.path, paragraph.path);
  assert.equal(resolveAnchor(upgraded, blocks).state, 'exact');
  // Nothing was ever numbered 5 in this body: the number stays unresolvable rather than pointing at the next block.
  assert.deepEqual(upgradeLegacyAnchor({ blockId: 'body:5', start: 0, end: 3, quote: 'two' }, blocks), { type: 'general' });
});

test('a range across a list resolves only on the words it really covers', () => {
  const source = ['Before.', '', '- one', '- two', '', 'After.'].join('\n');
  const texts = { 'body:0': 'Before.', 'body:1': 'one', 'body:2': 'two', 'body:3': 'After.' };
  const blocks = blocksOf(source, (id) => texts[id] ?? '');
  const anchor = {
    type: 'range', from: refOf(blocks[0]), to: refOf(blocks[3]), start: 0, end: 6, quote: 'Before. one two After.',
  };
  assert.equal(resolveAnchor(anchor, blocks).state, 'exact');
  // The same ends with the items' words changed is not the passage the owner selected: the interior is verified too, and a
  // range whose words no longer match detaches instead of being re-measured at its two ends.
  const edited = blocksOf(source, (id) => (id === 'body:1' ? 'uno' : texts[id] ?? ''));
  assert.equal(resolveAnchor(anchor, edited).state, 'detached');
  assert.equal(resolveAnchor(anchor, edited).attached, false);
  // The two ends on their own would still resolve; it is the passage that is gone, and that is what the card says.
  assert.equal(resolveAnchor(anchor, edited).quote, 'Before. one two After.');
});

// The three shapes a range had to stop claiming: a selection stored backwards, one that names two identical blocks, and one
// whose passage no longer matches. All three used to resolve *attached* - the first two because nothing checked the order or
// the ambiguity, the third because a near-miss was worded "Passage edited" and re-measured at the ends. A detached card keeps
// the quote and the owner's note and is still sent.
test('a reversed selection detaches instead of measuring a passage backwards', () => {
  const source = ['First line.', '', 'Last line.'].join('\n');
  const blocks = blocksOf(source, (id) => ({ 'body:0': 'First line.', 'body:1': 'Last line.' })[id] ?? '');
  // A person dragging from bottom to top leaves the two ends the other way round; the stored offsets belong to each end, so
  // reading the span in that order measures "Last line. First" - a passage nobody selected.
  const reversed = {
    type: 'range', from: refOf(blocks[1]), to: refOf(blocks[0]), start: 0, end: 6, quote: 'Last line. First',
  };
  const resolved = resolveAnchor(reversed, blocks);
  assert.equal(resolved.state, 'detached');
  assert.equal(resolved.attached, false);
  assert.equal(resolved.quote, 'Last line. First', 'the words the owner wrote are kept');
  assert.deepEqual(resolved.blocks, []);
  // The same two ends in reading order are the passage itself and stay attached: the rule is the direction, not the blocks.
  const forwards = { ...reversed, from: refOf(blocks[0]), to: refOf(blocks[1]), end: 4, quote: 'First line. Last' };
  assert.equal(resolveAnchor(forwards, blocks).state, 'exact');
});

test('a range whose end is one of several identical blocks detaches: which row was dragged over is a guess', () => {
  // Two identical items: the second end's `occurrence` picks one of them, and a range has no ordinal of its own to say which
  // row the owner's sentence is about. An attachment there is a guess about what the owner pointed at.
  const blocks = blocksOf(['- same', '- same', '- tail'].join('\n'), (id) =>
    ({ 'body:0': 'same', 'body:1': 'same', 'body:2': 'tail' })[id] ?? '');
  const ambiguous = {
    type: 'range', from: refOf(blocks[0]), to: refOf({ ...blocks[1], path: [9, 4] }), start: 0, end: 4, quote: 'same same',
  };
  const resolved = resolveAnchor(ambiguous, blocks);
  assert.equal(resolved.state, 'detached');
  assert.equal(resolved.attached, false);
  assert.equal(resolved.quote, 'same same');
  // A block comment on one of them is *not* ambiguous: the reference carries the occurrence that says which row it means.
  assert.equal(resolveAnchor({ type: 'block', block: refOf(blocks[0]), start: 0, end: 4, quote: 'same' }, blocks).state, 'exact');
});

test('an edit past an excerpt is not exact: the whole selected range is what a range is verified against', () => {
  // A selection longer than the 500-unit quote: the comment stores the first 499 characters and an ellipsis, and the hash of
  // the whole passage it was selected on. The prefix alone cannot see an edit after it, and used to report the range exact.
  const long = `${'A'.repeat(300)} ${'B'.repeat(300)}`;
  const blocks = blocksOf(['x', '', 'y'].join('\n'), (id) => ({ 'body:0': long, 'body:1': 'second.' })[id] ?? '');
  const quote = `${long} second.`;
  const bounded = { quote: `${quote.slice(0, 499).trimEnd()}\u2026`, excerpt: true, spanHash: textHash(quote) };
  const anchor = {
    type: 'range', from: refOf(blocks[0]), to: refOf(blocks[1]), start: 0, end: 7, ...bounded,
  };
  assert.equal(resolveAnchor(anchor, blocks).state, 'exact');
  // The edit is at character 400 of the first block - inside the stored excerpt; a second one is past it, at 520.

  const inside = blocksOf(['x', '', 'y'].join('\n'), (id) =>
    ({ 'body:0': `${'A'.repeat(300)} ${'B'.repeat(300)}`.replace('B', 'C'), 'body:1': 'second.' })[id] ?? '');
  assert.equal(resolveAnchor(anchor, inside).state, 'detached', 'an edit inside the excerpt is a changed passage');
  const past = blocksOf(['x', '', 'y'].join('\n'), (id) =>
    ({ 'body:0': long.slice(0, 520) + 'Z' + long.slice(521), 'body:1': 'second.' })[id] ?? '');
  const beyond = resolveAnchor(anchor, past);
  assert.equal(beyond.state, 'detached', 'an edit past the 499-character prefix read as exact');
  assert.equal(beyond.attached, false);
  assert.equal(beyond.excerpt, true, 'the card still says the quote is an excerpt');
  // An excerpted range stored by a build that did not keep the whole-span hash cannot be verified past its prefix, so it is
  // never called exact on the strength of the part it keeps.
  const unverifiable = { ...anchor, spanHash: undefined };
  assert.equal(resolveAnchor(unverifiable, blocks).state, 'detached');
  assert.equal(resolveAnchor(unverifiable, blocks).quote, anchor.quote);
});

test('a v1 draft whose saved quote no longer matches detaches instead of reporting unrelated text exact', () => {
  const source = ['Intro.', '', '- one', '- two', '', 'Outro.'].join('\n');
  const texts = { 'body:0': 'Intro.', 'body:1': 'one', 'body:2': 'two', 'body:3': 'Outro.' };
  const blocks = blocksOf(source, (id) => texts[id] ?? '');
  // `body:3` was the second list item in the old render, and `body:5` the trailing paragraph. A draft saved against `body:5`
  // whose words are not there any more names a number that now holds unrelated text: attaching it would report the owner's
  // sentence exact over "Outro.", which they never read.
  const stale = upgradeLegacyAnchor({ blockId: 'body:5', start: 0, end: 7, quote: 'Gone words' }, blocks);
  assert.equal(stale.type, 'block', 'the place it was is still described');
  assert.equal(stale.quote, 'Gone words', 'the saved quote is kept');
  const resolved = resolveAnchor(stale, blocks);
  assert.equal(resolved.state, 'detached');
  assert.equal(resolved.attached, false);
  assert.equal(resolved.note, 'Anchor lost');
  assert.equal(resolved.quote, 'Gone words');
  // A number whose words *are* there attaches at the measured offsets, not at whatever offsets the old draft stored.
  const kept = upgradeLegacyAnchor({ blockId: 'body:5', start: 40, end: 60, quote: 'Outro' }, blocks);
  assert.equal(kept.type, 'block');
  assert.equal(kept.start, 0);
  assert.equal(kept.end, 5);
  assert.equal(resolveAnchor(kept, blocks).state, 'exact');
  // A whole picture numbered to another picture keeps its label and detaches: the label is what the place is checked against.
  const pictures = blocksOf(['![Checkout panel](captures/checkout.png)'].join('\n'), (id) =>
    (id === 'body:image:0' ? 'Checkout panel' : id === 'body:0' ? 'Checkout panel' : ''));
  const movedPicture = upgradeLegacyAnchor({ blockId: 'body:image:0', start: 0, end: 14, quote: 'The flow diagram' }, pictures);
  assert.equal(resolveAnchor(movedPicture, pictures).state, 'detached');
});
