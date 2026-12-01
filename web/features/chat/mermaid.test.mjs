import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { stripTypeScriptTypes } from 'node:module';
import test from 'node:test';
import { workspaceChromium } from '../../../fixtures/workspace-chromium.mjs';
import {
  MERMAID_MAX_SOURCE,
  MERMAID_MAX_SVG,
  PELE_VENDOR_PATH,
  renderMermaidSource,
} from './mermaid.ts';

const fromRepo = path => new URL(`../../../${path}`, import.meta.url);
const source = 'graph TD; A-->B;';
const svg = '<svg xmlns="http://www.w3.org/2000/svg"><text>A</text></svg>';

test('Mermaid bounds and renderer failures retain the source fallback', () => {
  assert.equal(PELE_VENDOR_PATH, '/vendor/pele.js');
  const render = (text, options) => {
    assert.equal(text, source);
    assert.equal(options.links, false);
    assert.equal(options.images, false);
    assert.equal(options.limit, MERMAID_MAX_SOURCE);
    assert.equal(options.outputLimit, MERMAID_MAX_SVG);
    assert.equal(options.maxEdges, 400);
    return { svg };
  };
  assert.equal(renderMermaidSource(source, render), svg);
  let calls = 0;
  assert.equal(renderMermaidSource('a'.repeat(MERMAID_MAX_SOURCE + 1), () => {
    calls++;
    return { svg };
  }), null);
  assert.equal(calls, 0);
  assert.equal(renderMermaidSource(source, () => ({ svg: 'a'.repeat(MERMAID_MAX_SVG + 1) })), null);
  assert.equal(renderMermaidSource(source, () => ({ svg: 9 })), null);
  assert.equal(renderMermaidSource(source, () => { throw new Error('not supported'); }), null);
});

// Runs the shipped TypeScript (with types stripped) and the relay's exact vendor files in a browser with no inline CSP
// allowance. This exercises the real XML parser and CSS engine, without requiring or writing a Next export.
const chromium = process.env.CHROMIUM_BIN ?? 'chromium';
const missingChromium = spawnSync(chromium, ['--version']).error?.code === 'ENOENT';
const fixture = String.raw`
import { enhanceMermaid, loadMermaidRenderer, MAX_DIAGRAMS, sanitizeMermaidSvg } from '/mermaid.js';
import { loadMarkdownEngine } from '/markdown.js';
const md = await loadMarkdownEngine();
const add = source => {
  const node = document.body.appendChild(document.createElement('div'));
  node.innerHTML = md.render(source);
  return node;
};
const fence = body => ['\x60\x60\x60mermaid', body, '\x60\x60\x60'].join('\n');
const graph = 'graph TD;\nA-->B;\nclick A "https://example.test/no"';
const good = add(fence(graph));
await enhanceMermaid(good);
const painted = good.querySelector('svg[role="img"]');
const rect = painted?.querySelector('rect');
const dayFill = rect && getComputedStyle(rect).fill;
document.body.classList.add('night');
const nightFill = rect && getComputedStyle(rect).fill;
const evilSvg = '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" onload="noop()" id="root" style="--_s:red">' +
  '<defs><linearGradient id="a"/><linearGradient id="a"/><marker id="edge"/><foreignObject><svg><rect id="removed"/></svg></foreignObject></defs>' +
  '<a href="https://example.test/no"><text>Not a link</text></a><image href="https://example.test/no"/><use href="#root" xlink:href="#root"/>' +
  '<rect class="pele-node fixed" id="page" width="10" height="10" fill="url(#a) red" stroke="URL(\'/outside.png\')" marker-end="url(#edge)"/>' +
  '<rect stroke="u\\72l(/outside.png)" fill="var(--other,red)" marker-end="url(#removed)"/>' +
  '<rect stroke="VaR(--pele-line,url(/outside.png))" fill="url(#not-present)"/>' +
  '<rect fill="var(--_s)"/><?xml-stylesheet type="text/css" href="/outside.css"?></svg>';
const clean = sanitizeMermaidSvg(evilSvg, document);
const second = sanitizeMermaidSvg(evilSvg, document);
document.body.append(clean, second);
const ids = [...document.querySelectorAll('svg[id], svg [id]')].map(e => e.id);
const rects = [...clean.querySelectorAll('rect')];
const unsupported = add('before\n\n' + fence('unsupported <b>literal</b>') + '\n\nafter');
const unchanged = unsupported.innerHTML;
await enhanceMermaid(unsupported);
const notLoaded = add(fence(graph));
await enhanceMermaid(notLoaded, undefined, () => Promise.reject(new Error('vendor missing')));
const aborted = add(fence(graph));
const controller = new AbortController();
const pending = enhanceMermaid(aborted, controller.signal, async () => {
  controller.abort();
  return loadMermaidRenderer();
});
await pending;
const batch = add(Array.from({ length: MAX_DIAGRAMS + 2 }, () => fence(graph)).join('\n\n'));
await enhanceMermaid(batch);
const plain = add('ordinary paragraph');
let unnecessaryLoad = false;
await enhanceMermaid(plain, undefined, () => { unnecessaryLoad = true; return loadMermaidRenderer(); });
window.result = {
  good: !!painted && good.querySelector('summary')?.textContent === 'Mermaid source' && good.querySelector('pre code')?.textContent === graph + '\n',
  noRemote: !good.querySelector('svg a, svg image, svg [href], svg [style]'),
  dayFill, nightFill,
  idsUnique: ids.length === new Set(ids).size,
  filtered: !clean.matches('[onload], [style]') && !clean.querySelector('a, foreignObject, image, [href], [style]') && !clean.querySelector('use').hasAttributeNS('http://www.w3.org/1999/xlink', 'href'),
  local: rects[0].getAttribute('fill') === 'url(#' + clean.querySelector('linearGradient').id + ') red' && rects[0].getAttribute('marker-end') === 'url(#' + clean.querySelector('marker').id + ')',
  otherAttrs: rects[0].getAttribute('class') === 'pele-node' && rects.slice(0, 3).every(e => !e.hasAttribute('stroke')) && rects.slice(1, 3).every(e => !e.hasAttribute('fill') && !e.hasAttribute('marker-end')),
  styleOverrideIgnored: getComputedStyle(rects[3]).fill === 'rgb(9, 8, 7)',
  invalid: ['<svg>', '<svg/>', '<svg xmlns="http://www.w3.org/2000/svg"><image/></svg>', '<!DOCTYPE svg><svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>'].every(value => !sanitizeMermaidSvg(value, document)),
  fallback: unsupported.innerHTML === unchanged && !unsupported.querySelector('b') && unsupported.textContent.includes('<b>literal</b>'),
  asyncFallback: [notLoaded, aborted].every(node => !node.querySelector('svg') && node.querySelector('pre > code')?.textContent === graph + '\n'),
  bound: batch.querySelectorAll('svg').length === MAX_DIAGRAMS && batch.querySelectorAll(':scope > pre > code.language-mermaid').length === 2,
  unnecessaryLoad,
};
`;

test('Mermaid upgrades only safe diagrams under the workspace CSP', { skip: missingChromium ? 'Chromium unavailable' : false }, async t => {
  const vendor = await readFile(fromRepo('node_modules/pele/dist/pele.js'));
  const markdownVendor = await readFile(fromRepo('node_modules/markdown-it/dist/markdown-it.min.js'));
  const routes = new Map([
    ['/', ['text/html', '<!doctype html><link rel="stylesheet" href="/fixture.css"><body><script type="module" src="/fixture.js"></script>']],
    ['/fixture.css', ['text/css', ':root{--pele-surface:rgb(1, 2, 3)} body.night{--pele-surface:rgb(9, 8, 7)}']],
    ['/fixture.js', ['text/javascript', fixture]],
    ['/mermaid.js', ['text/javascript', stripTypeScriptTypes(await readFile(new URL('./mermaid.ts', import.meta.url), 'utf8'))]],
    ['/markdown.js', ['text/javascript', stripTypeScriptTypes(await readFile(new URL('./markdown.ts', import.meta.url), 'utf8'))]],
    [PELE_VENDOR_PATH, ['text/javascript', vendor]],
    ['/vendor/markdown-it.min.js', ['text/javascript', markdownVendor]],
  ]);
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.url);
    const [type, body] = routes.get(req.url) ?? [];
    if (!type) return res.writeHead(404).end();
    res.writeHead(200, {
      'Content-Type': type,
      'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'",
    }).end(body);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const browser = await workspaceChromium(t);
  await browser.command('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/` });
  const result = await browser.run(`new Promise(resolve => {
    const poll = setInterval(() => { if (window.result) { clearInterval(poll); resolve(window.result); } }, 20);
    setTimeout(() => { clearInterval(poll); resolve(null); }, 4000);
  })`);
  assert.deepEqual(result, {
    good: true,
    noRemote: true,
    dayFill: 'rgb(1, 2, 3)',
    nightFill: 'rgb(9, 8, 7)',
    idsUnique: true,
    filtered: true,
    local: true,
    otherAttrs: true,
    styleOverrideIgnored: true,
    invalid: true,
    fallback: true,
    asyncFallback: true,
    bound: true,
    unnecessaryLoad: false,
  });
  assert.equal(requests.filter(path => path === PELE_VENDOR_PATH).length, 1, 'load the exact pinned browser module once');
  assert.deepEqual(requests.filter(path => path.startsWith('/outside')), []);
  assert.deepEqual(browser.security, []);
});
