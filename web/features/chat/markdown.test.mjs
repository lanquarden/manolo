// Focused checks for the Chat view's Markdown layer: input normalization, the rendering the owner sees for a completed
// answer, and the safety rules that make model-authored text safe to insert into the page.
//
// The engine is the pinned markdown-it the relay serves to both workspaces (`/vendor/markdown-it.min.js`, built from the
// repository's own `node_modules/markdown-it`), required here from that same install, so this test exercises the real
// build and not a stand-in. No DOM and no network: `markdown.ts` keeps its rules independent of both.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import {
  createInboxMarkdownEngine,
  createMarkdownEngine,
  LINK_SCHEME,
  MARKDOWN_VENDOR_PATH,
  MAX_MARKDOWN,
  normalizeMarkdownSource,
} from './markdown.ts';

const require = createRequire(import.meta.url);
const markdownIt = require('markdown-it');
const installed = require('markdown-it/package.json');
const root = require('../../../package.json');

const engine = createMarkdownEngine(markdownIt);
const render = source => engine.render(source);

test('the engine under test is the vendor build the relay serves', () => {
  assert.equal(installed.version, '14.1.0');
  assert.equal(root.dependencies['markdown-it'], installed.version, 'the repository pins the same version');
  assert.equal(MARKDOWN_VENDOR_PATH, '/vendor/markdown-it.min.js');
  // The relay answers this path from `node_modules/markdown-it/dist/markdown-it.min.js`; a missing or different build there
  // would leave the page on plain text, so the path the UI loads is checked against the file itself.
  const vendor = readFileSync(new URL('../../../node_modules/markdown-it/dist/markdown-it.min.js', import.meta.url), 'utf8');
  assert.ok(vendor.includes(installed.version), 'the vendor bundle is the pinned build');
});

test('a completed answer renders headings, lists, tables and fenced code', () => {
  const html = render([
    '# Title',
    '',
    '## Sub',
    '',
    '- one',
    '- two',
    '',
    '1. first',
    '2. second',
    '',
    '| a | b |',
    '| - | - |',
    '| 1 | 2 |',
    '',
    '```js',
    'const x = 1;',
    '```',
  ].join('\n'));
  assert.match(html, /<h1>Title<\/h1>/);
  assert.match(html, /<h2>Sub<\/h2>/);
  assert.match(html, /<ul>\n<li>one<\/li>\n<li>two<\/li>\n<\/ul>/);
  assert.match(html, /<ol>\n<li>first<\/li>\n<li>second<\/li>\n<\/ol>/);
  assert.match(html, /<table>/);
  assert.match(html, /<th>a<\/th>/);
  assert.match(html, /<td>1<\/td>/);
  assert.match(html, /<pre><code class="language-js">const x = 1;\n<\/code><\/pre>/);
});

test('raw HTML in a model answer is escaped, never interpreted', () => {
  const html = render('<img src=x onerror=alert(1)>\n\n<b>bold</b>\n\n<script>alert(2)</script>');
  assert.doesNotMatch(html, /<img|<b>|<script|<iframe/i);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(html, /&lt;b&gt;bold&lt;\/b&gt;/);
  assert.match(html, /&lt;script&gt;alert\(2\)&lt;\/script&gt;/);
  // No element the renderer emits carries an event handler, even when the source tried to put one there.
  assert.doesNotMatch(html, /<[^>]*\son[a-z]+\s*=/i);
  // A link title cannot smuggle an attribute either.
  assert.doesNotMatch(render('[t](https://example.com "a\\"onmouseover=\\"x")'), /<[^>]*\son[a-z]+\s*=/i);
});

test('links are limited to http, https and mailto, and open away from the page', () => {
  const html = render([
    '[web](https://example.com/a?b=c)',
    '[mail](mailto:owner@example.com)',
    '[plain](http://example.com)',
    '[script](javascript:alert(1))',
    '[data](data:text/html;base64,PHNjcmlwdD4=)',
    '[local](/api/turns)',
    '[relative](./x)',
  ].join(' '));
  assert.match(html, /<a href="https:\/\/example.com\/a\?b=c" target="_blank" rel="noopener noreferrer">web<\/a>/);
  assert.match(html, /href="mailto:owner@example.com" target="_blank" rel="noopener noreferrer"/);
  assert.match(html, /href="http:\/\/example.com"/);
  assert.doesNotMatch(html, /href="javascript:/i);
  assert.doesNotMatch(html, /href="data:/i);
  assert.doesNotMatch(html, /href="\/api\/turns"/);
  assert.doesNotMatch(html, /href="\.\/x"/);
  // A refused destination keeps its text; it does not become a link or disappear.
  assert.match(html, /\[script\]\(javascript:alert\(1\)\)/);
  assert.equal(LINK_SCHEME.test('HTTPS://EXAMPLE.COM'), true);
  assert.equal(LINK_SCHEME.test('mailto:owner@example.com'), true);
  assert.equal(LINK_SCHEME.test(' javascript:alert(1)'), false);
  assert.equal(LINK_SCHEME.test('vbscript:msgbox(1)'), false);
  assert.equal(LINK_SCHEME.test('//example.com'), false);
  assert.equal(LINK_SCHEME.test('/api/turns'), false);
});

test('a model-picked image is text, never a fetch', () => {
  const html = render('![alt text](https://model.example/pixel.png "title")');
  assert.doesNotMatch(html, /<img/i);
  assert.doesNotMatch(html, /\ssrc=/i);
  assert.match(html, /<span class="md-image">alt text <span class="md-image-url">https:\/\/model\.example\/pixel\.png<\/span><\/span>/);
  // A script-bearing image is not a picture and not markup; an HTML-bearing alt stays text.
  assert.doesNotMatch(render('![x](javascript:alert(1))'), /<img|<span class="md-image">javascript/i);
  assert.doesNotMatch(render('![<b>alt</b>](https://example.com/i.png)'), /<b>/);
  assert.match(render('![<b>alt</b>](https://example.com/i.png)'), /&lt;b&gt;alt&lt;\/b&gt;/);
});

test('a plain answer keeps its shape: hard wraps are breaks and bare URLs are links', () => {
  assert.match(render('one\ntwo'), /<p>one<br>\ntwo<\/p>/);
  const html = render('see https://example.com/docs now');
  assert.match(html, /<a href="https:\/\/example.com\/docs" target="_blank" rel="noopener noreferrer">https:\/\/example\.com\/docs<\/a>/);
  // Linkification is held to the same allowlist, so a scheme the page refuses never becomes a link.
  assert.doesNotMatch(render('javascript:alert(1)'), /<a /);
});

test('a Mermaid fence stays readable source (diagram rendering is deferred)', () => {
  const html = render('```mermaid\ngraph TD; A-->B;\n```');
  assert.match(html, /<pre><code class="language-mermaid">graph TD; A--&gt;B;\n<\/code><\/pre>/);
  assert.doesNotMatch(html, /<svg/i);
});

test('a reply is bounded before it reaches the renderer', () => {
  assert.equal(normalizeMarkdownSource(undefined), '');
  assert.equal(normalizeMarkdownSource(null), '');
  assert.equal(normalizeMarkdownSource(42), '');
  assert.equal(normalizeMarkdownSource(''), '');
  assert.equal(normalizeMarkdownSource('  text  '), '  text  ');
  const oversized = 'x'.repeat(MAX_MARKDOWN + 5000);
  assert.equal(normalizeMarkdownSource(oversized).length, MAX_MARKDOWN);
  // The renderer applies the bound too, so every path into it is bounded, and an oversized reply still renders.
  assert.match(render(oversized), /^<p>x+<\/p>\n$/);
});

// The #97 snapshot writes a gate's accepted verdicts as `[`go`, `no_go`]`, and markdown-it's inline link rule reads
// `env.references` the moment it meets a `[`. The Inbox profile parses a body before drawing it, so the prepass needs an
// env of its own: without one the parser throws on this line and the report never draws. Checked against the exact bundle
// the relay serves, not the install's default entry point.
const vendorMarkdownIt = require('../../../node_modules/markdown-it/dist/markdown-it.min.js');
// One engine for the whole test: the second render below would see the first body's definitions if the parse env were
// shared between calls rather than made per call.
const inboxEngine = createInboxMarkdownEngine(vendorMarkdownIt);
const inbox = source => inboxEngine.render(source);

test('bracketed inline code and reference links draw in the inert Inbox profile', () => {
  const bracketed = inbox('- `review-1.verdict` in [`go`, `go_with_nits`]: observed `go`, satisfied');
  assert.match(bracketed.html, /\[<code>go<\/code>, <code>go_with_nits<\/code>\]/);
  assert.doesNotMatch(bracketed.html, /<a\b|href=/);

  // A definition makes the reference a link token; this profile still draws no `<a>` and keeps no destination, so the
  // label is the whole output and the sanitisation the profile guarantees is unchanged.
  const defined = inbox('[the review][r]\n\n[r]: javascript:alert(1)');
  assert.match(defined.html, /the review/);
  assert.doesNotMatch(defined.html, /<a\b|href=|javascript:/);

  // A reference the body does not define stays literal text, and a definition from one body never resolves the next body's
  // reference: each parse gets a fresh env.
  const undefinedReference = inbox('[the review][r]');
  assert.match(undefinedReference.html, /\[the review\]\[r\]/);
  assert.doesNotMatch(undefinedReference.html, /<a\b|href=/);
});
