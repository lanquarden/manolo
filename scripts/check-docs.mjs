// Checks that `docs/README.md` is the one index of this repository, in both directions, and that the runnable claims in
// it are still runnable: every link and heading resolves, every documentation page is reachable from the index, the agent
// guide stays inside its word budget, and every row of the shipped table names a test that really exercises it.
//
// The index is the authority. `AGENTS.md` tells an agent to read this checker rather than a second list, so the rules and
// the exclusions live here once:
//
//   - A *documentation page* is every `*.md` under `docs/` and `pilots/`. Each must be reachable from the index, directly
//     or through another page the index reaches, so a nested page is listed by its own folder's guide rather than by the
//     top-level index. `README.md`, `AGENTS.md` and `GLOSSARY.md` sit outside those roots and must still be linked.
//   - Excluded from the page requirement: `.agents/`, `assets/`, `examples/`, `fixtures/`, `web/`, `deploy/`, `tools/`.
//     Their Markdown is fixture data, agent Blueprint input, screenshots or code-adjacent notes, so no index entry is owed;
//     a link into them is still checked like any other.
//   - Checked link forms are inline links and images. Fenced code blocks, inline code spans, HTML, autolinks and
//     reference-style definitions are not links here. External `http(s)`/`mailto:` targets are recorded but not fetched:
//     this check is offline by design.
//   - A fragment is a heading slug on a Markdown page, or a `#L12` / `#L12-L20` line anchor on a source file. A source
//     anchor is checked against the file's length, which is what goes stale when the code is edited.
//   - The shipped table (`docs/tasks/README.md` → "What ships") maps one piece to an implementation and to the test that
//     asserts it. A row needs at least one `test/**.test.mjs` link, and one of its tests must import - directly or through
//     a `fixtures/` module - at least one of the row's implementation files. A browser test cannot import a compiled
//     component, so naming the implementation file inside the test source counts as that weaker mapping.
//   - The tool contract (`docs/tasks/tools.md`) marks each tool **Shipped** or **Proposed**. Every shipped tool also needs
//     exactly one row in "Shipped tool coverage" that links a test file and names a test declared in that file. A tool
//     without a row, a row for a tool the contract does not ship, a missing file, a missing or renamed test, and a cell
//     that is only a filename are all failures: importing a module is not evidence that a named behavior ran.
//
// Usage: `node scripts/check-docs.mjs [--root <dir>]`. Exits 2 with one diagnostic per problem, 0 when clean.
import { readdir, readFile, stat } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';

export const RULES = {
  index: 'docs/README.md',
  // Every page under these roots must be reachable from the index.
  roots: ['docs', 'pilots'],
  // Pages outside the roots that the index still has to link.
  requiredLinks: ['README.md', 'AGENTS.md', 'GLOSSARY.md'],
  // Markdown that owes no index entry, with the reason: fixture or Blueprint data, screenshots, or code-adjacent notes.
  excluded: ['.agents', '.github', 'assets', 'deploy', 'examples', 'fixtures', 'node_modules', 'tools', 'web'],
  budget: { file: 'AGENTS.md', words: 1200 },
  coverage: { file: 'docs/tasks/README.md', heading: 'What ships' },
  toolCoverage: { file: 'docs/tasks/tools.md', heading: 'Shipped tool coverage' },
};

const SKIP_DIRS = new Set(['.git', ...RULES.excluded]);
const FENCE = /^\s*(```|~~~)/;
const HEADING = /^(#{1,6})\s+(.*)$/;
const INLINE_LINK = /!?\[[^\]]*\]\(([^()\s]*(?:\([^()]*\)[^()\s]*)*)(?:\s+"[^"]*")?\)/g;
const IMPORT = /(?:from\s+|import\s*\(\s*|import\s+)['"]([^'"]+)['"]/g;
const TEST_PATH = /^test\/.*\.test\.mjs$/;
const TEST_CALL = /(?:^|\n)[ \t]*test\(\s*/g; // `test.skip(` and `test.todo(` are not declarations of a test that runs.

// GitHub's heading slug: lowercase, punctuation dropped, spaces to hyphens, repeats suffixed `-1`, `-2`. Only the forms
// this repository writes are handled - a heading with an explicit `{#id}` is not used and would need its own rule.
export function slugify(heading) {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N} _-]/gu, '')
    .replace(/ /g, '-');
}

async function walkMarkdown(root, relative) {
  const directory = join(root, relative);
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return [];
  }
  const pages = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const path = relative === '' ? entry.name : `${relative}/${entry.name}`;
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
      pages.push(...await walkMarkdown(root, path));
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      pages.push(path);
    }
  }
  return pages;
}

const lines = text => text.split('\n');

// Links outside fenced code, with the line they are written on. A code span is removed first so `[x](y)` quoted as an
// example is not treated as a link.
export function linksIn(text) {
  const found = [];
  let fenced = false;
  lines(text).forEach((line, index) => {
    if (FENCE.test(line)) {
      fenced = !fenced;
      return;
    }
    if (fenced) return;
    const prose = line.replace(/`[^`]*`/g, match => ' '.repeat(match.length));
    INLINE_LINK.lastIndex = 0;
    let match;
    while ((match = INLINE_LINK.exec(prose)) !== null) found.push({ target: match[1], line: index + 1 });
  });
  return found;
}

export function headingsIn(text) {
  const anchors = new Map();
  let fenced = false;
  for (const line of lines(text)) {
    if (FENCE.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    const heading = HEADING.exec(line);
    if (!heading) continue;
    const base = slugify(heading[2]);
    if (base === '') continue;
    const seen = anchors.get(base) ?? 0;
    anchors.set(base, seen + 1);
    // GitHub suffixes the second occurrence, then the third, and so on.
    if (seen > 0) anchors.set(`${base}-${seen}`, 1);
  }
  return anchors;
}

// A JavaScript string literal at `start`, decoded far enough for a test title: quotes, the simple escapes, `\uXXXX` and
// `\xXX`. Node's test names are single- or double-quoted in this repository; a template literal is accepted the same way.
function readString(source, start) {
  const quote = source[start];
  if (quote !== "'" && quote !== '"' && quote !== '`') return null;
  const simple = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', 0: '\0' };
  let value = '';
  for (let index = start + 1; index < source.length; index += 1) {
    const char = source[index];
    if (char === quote) return { value, end: index + 1 };
    if (char !== '\\') {
      value += char;
      continue;
    }
    const escape = source[index + 1];
    index += 1;
    if (escape === undefined) return null;
    if (escape === '\n') continue;
    if (escape === '\r') {
      if (source[index + 1] === '\n') index += 1;
      continue;
    }
    if (escape === 'u') {
      const hex = source.slice(index + 1, index + 5);
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
      value += String.fromCharCode(parseInt(hex, 16));
      index += 4;
      continue;
    }
    if (escape === 'x') {
      const hex = source.slice(index + 1, index + 3);
      if (!/^[0-9a-fA-F]{2}$/.test(hex)) return null;
      value += String.fromCharCode(parseInt(hex, 16));
      index += 2;
      continue;
    }
    value += simple[escape] ?? escape;
  }
  return null;
}

// The titles of the top-level tests a file declares. Comparing the decoded literal keeps an escaped apostrophe in a title
// from becoming a different test than the one the docs name.
export function testTitles(source) {
  const titles = new Set();
  TEST_CALL.lastIndex = 0;
  let match;
  while ((match = TEST_CALL.exec(source)) !== null) {
    const read = readString(source, match.index + match[0].length);
    if (read !== null) titles.add(read.value);
  }
  return titles;
}

// The tool names in one table cell. A contract row may ship two related tools (`list_tasks` / `get_task`), so both are
// separate claims even when one row describes them together.
export function toolNames(cell) {
  return cell
    .replace(/\[[^\]]*\]\([^)]*\)/g, ' ')
    .split(/[\/,]/)
    .map(part => part.replace(/[`*]/g, '').trim())
    .filter(part => /^[a-z][a-z0-9_]*$/.test(part));
}

// Every tool the contract marks Shipped, read from the status column rather than from a second list in this file.
export function shippedTools(text) {
  const shipped = new Set();
  for (const line of lines(text)) {
    if (!/^\s*\|/.test(line)) continue;
    const cells = line.split('|').slice(1, -1).map(cell => cell.trim());
    if (cells.length < 2 || !/^Shipped\b/i.test(cells[1].replace(/\*/g, ''))) continue;
    for (const name of toolNames(cells[0])) shipped.add(name);
  }
  return shipped;
}

export function wordCount(text) {
  // Prose budget: a fenced block is a command the reader copies, not guidance to weigh.
  const prose = [];
  let fenced = false;
  for (const line of lines(text)) {
    if (FENCE.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (!fenced) prose.push(line);
  }
  return (prose.join('\n').match(/\S+/g) ?? []).length;
}

export function importsIn(text) {
  const specifiers = new Set();
  IMPORT.lastIndex = 0;
  let match;
  while ((match = IMPORT.exec(text)) !== null) specifiers.add(match[1]);
  return [...specifiers];
}

function splitTarget(target) {
  const [path, fragment] = target.split('#');
  return { path: decodeURI(path ?? ''), fragment: fragment === undefined ? undefined : decodeURI(fragment) };
}

// Resolve a link against the page that holds it. Returns a repository-relative posix path, or a problem when the link
// leaves the repository.
function resolveLink(from, path) {
  if (path === '') return from;
  const resolved = path.startsWith('/') ? posix.normalize(path.slice(1)) : posix.normalize(posix.join(posix.dirname(from), path));
  if (resolved.startsWith('../') || resolved === '..') return null;
  return resolved;
}

const exists = async (root, path) => {
  try {
    const info = await stat(join(root, path));
    return info.isFile() || info.isDirectory();
  } catch {
    return false;
  }
};

async function fileLines(root, path) {
  const text = await readFile(join(root, path), 'utf8');
  return lines(text).length;
}

// A browser test cannot import a compiled component, so naming the file it drives counts as evidence: the whole basename,
// or a distinctive stem (`tasks-panel`) that no prose word could collide with. A short stem such as `chat` is not
// evidence on its own.
function namesFile(source, file) {
  const base = posix.basename(file);
  const stem = base.replace(/\.[^.]+$/, '');
  if (source.includes(base)) return true;
  return stem.includes('-') && stem.length >= 8 && source.includes(stem);
}

// The import graph a test reaches: its own imports, plus one hop through `fixtures/`, which is how a pod test imports the
// real module it drives without naming it. Anything else is one level deep on purpose: the mapping is a claim about a
// test file, not about the whole module graph.
async function modulesOf(root, path, depth = 1) {
  const modules = new Set([path]);
  const source = await readFile(join(root, path), 'utf8');
  for (const specifier of importsIn(source)) {
    if (!specifier.startsWith('.')) continue;
    const resolved = posix.normalize(posix.join(posix.dirname(path), specifier));
    if (resolved.startsWith('..')) continue;
    if (!modules.has(resolved)) modules.add(resolved);
    if (depth > 0 && resolved.startsWith('fixtures/') && await exists(root, resolved)) {
      for (const nested of await modulesOf(root, resolved, depth - 1)) modules.add(nested);
    }
  }
  return modules;
}

// The one table that belongs to a heading: rows until the first line that is not part of it. The header row is dropped,
// and every later table in the same section belongs to a different piece of prose, so it is not part of this one.
export function tableAfter(text, headingSlug) {
  const source = lines(text);
  let fenced = false;
  for (let index = 0; index < source.length; index += 1) {
    const line = source[index];
    if (FENCE.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    const found = HEADING.exec(line);
    if (!found || slugify(found[2]) !== headingSlug) continue;
    // Prose may sit between the heading and its table; the first table row starts it, and a heading before one ends the
    // search.
    let cursor = index + 1;
    while (cursor < source.length && !/^\s*\|/.test(source[cursor])) {
      if (HEADING.test(source[cursor])) return [];
      if (FENCE.test(source[cursor])) return [];
      cursor += 1;
    }
    if (cursor >= source.length) return [];
    const rows = [];
    let header = true;
    for (; cursor < source.length && /^\s*\|/.test(source[cursor]); cursor += 1) {
      const row = source[cursor];
      if (/^\s*\|[\s:|-]+\|\s*$/.test(row)) continue;
      if (header) {
        header = false;
        continue;
      }
      rows.push({ cells: row.split('|').slice(1, -1).map(cell => cell.trim()), line: cursor + 1 });
    }
    return rows;
  }
  return [];
}

/**
 * Check one docs tree. `root` is the repository root; everything is resolved against it so a fixture tree is checked by
 * the same code the repository is.
 */
export async function checkDocs(root) {
  const problems = [];
  const report = { pages: 0, links: 0, external: 0, rows: 0, tools: 0, words: 0 };
  const problem = (code, file, line, message) => problems.push({ code, file, line, message });

  const indexSource = await readFile(join(root, RULES.index), 'utf8');
  const cache = new Map([[RULES.index, indexSource]]);
  const source = async path => {
    if (!cache.has(path)) cache.set(path, await readFile(join(root, path), 'utf8'));
    return cache.get(path);
  };

  // Both directions, in one walk: reachability from the index gives the "listed" side, and every link met is resolved.
  const reachable = new Set();
  const linked = new Set();
  const queue = [RULES.index];
  // Validate the guide's own links without counting it as a second index.
  if (await exists(root, RULES.budget.file)) queue.push(RULES.budget.file);
  const docs = (await Promise.all(RULES.roots.map(dir => walkMarkdown(root, dir)))).flat();
  const pageSet = new Set(docs);

  while (queue.length > 0) {
    const page = queue.shift();
    if (reachable.has(page)) continue;
    reachable.add(page);
    const isGuide = page === RULES.budget.file;
    if (!isGuide) report.pages += 1;
    const text = await source(page);
    for (const link of linksIn(text)) {
      if (link.target === '' || link.target.startsWith('#')) {
        // Same-page fragment: resolved below against this page's own headings.
        report.links += 1;
        const { fragment } = splitTarget(link.target);
        if (fragment !== undefined && fragment !== '' && !headingsIn(text).has(fragment)) {
          problem('missing-heading', page, link.line, `#${fragment} is not a heading in this page`);
        }
        continue;
      }
      if (/^[a-z][a-z0-9+.-]*:/i.test(link.target)) {
        report.external += 1;
        continue;
      }
      report.links += 1;
      const { path, fragment } = splitTarget(link.target);
      const resolved = resolveLink(page, path);
      if (resolved === null) {
        problem('outside-repository', page, link.line, `${link.target} resolves outside the repository`);
        continue;
      }
      if (!await exists(root, resolved)) {
        problem('missing-file', page, link.line, `${link.target} does not exist (${resolved})`);
        continue;
      }
      if (page === RULES.index) linked.add(resolved);
      // A page reached from the index pulls its own nested pages in: `docs/tasks/README.md` is where `docs/tasks/*.md` are
      // listed, so the top-level index does not have to repeat them.
      if (!isGuide && pageSet.has(resolved) && !reachable.has(resolved)) queue.push(resolved);
      if (fragment === undefined || fragment === '') continue;
      if (resolved.endsWith('.md')) {
        if (!headingsIn(await source(resolved)).has(fragment)) {
          problem('missing-heading', page, link.line, `#${fragment} is not a heading in ${resolved}`);
        }
        continue;
      }
      const anchor = /^L(\d+)(?:-L(\d+))?$/.exec(fragment);
      if (!anchor) {
        problem('unknown-anchor', page, link.line, `#${fragment} is neither a heading nor an L<line> anchor`);
        continue;
      }
      const total = await fileLines(root, resolved);
      const [first, last] = [Number(anchor[1]), Number(anchor[2] ?? anchor[1])];
      if (first < 1 || last < first || last > total) {
        problem('stale-line-anchor', page, link.line, `${resolved} has ${total} lines, so #${fragment} names no line`);
      }
    }
  }

  for (const page of docs) {
    if (!reachable.has(page)) {
      problem('unlisted-doc', page, 1, 'is not reachable from the index; add it to the page that owns it');
    }
  }
  for (const required of RULES.requiredLinks) {
    if (!linked.has(required)) problem('unlisted-doc', required, 1, `the index must link ${required}`);
  }

  // The agent guide is loaded on every turn, so it has a budget; and it must keep pointing at the two places it defers to.
  const guide = await source(RULES.budget.file).catch(() => null);
  if (guide === null) {
    problem('missing-file', RULES.budget.file, 1, 'the agent guide does not exist');
  } else {
    report.words = wordCount(guide);
    if (report.words > RULES.budget.words) {
      problem('over-budget', RULES.budget.file, 1, `${report.words} words, over the ${RULES.budget.words}-word budget; move detail into the page it belongs to`);
    }
    for (const pointer of [RULES.index, 'GLOSSARY.md']) {
      if (!linksIn(guide).some(link => resolveLink(RULES.budget.file, splitTarget(link.target).path) === pointer)) {
        problem('missing-pointer', RULES.budget.file, 1, `the agent guide must link ${pointer}`);
      }
    }
  }

  // The shipped table: every row names an implementation and a test that exercises it. A row that only links `src/` is a
  // claim without evidence, which is what this rule exists to refuse.
  const coverageText = await source(RULES.coverage.file);
  const rows = tableAfter(coverageText, slugify(RULES.coverage.heading));
  if (rows.length === 0) {
    problem('missing-table', RULES.coverage.file, 1, `no table under the "${RULES.coverage.heading}" heading`);
  }
  for (const row of rows) {
    report.rows += 1;
    const label = (row.cells[0] ?? '').replace(/\s+/g, ' ').slice(0, 60);
    const targets = [];
    for (const link of linksIn(row.cells.join(' | '))) {
      const { path } = splitTarget(link.target);
      if (path === '' || /^[a-z][a-z0-9+.-]*:/i.test(path)) continue;
      const resolved = resolveLink(RULES.coverage.file, path);
      if (resolved !== null) targets.push(resolved);
    }
    const tests = targets.filter(target => TEST_PATH.test(target));
    const implementations = targets.filter(target => !TEST_PATH.test(target) && !target.endsWith('.md') && !/\.(png|jpg|jpeg|svg)$/.test(target));
    if (implementations.length === 0) {
      problem('no-implementation', RULES.coverage.file, row.line, `row "${label}" names no implementation file`);
      continue;
    }
    if (tests.length === 0) {
      problem('no-test-evidence', RULES.coverage.file, row.line, `row "${label}" names no test; link the test that asserts it`);
      continue;
    }
    let mapped = false;
    let stale = false;
    for (const test of tests) {
      if (!await exists(root, test)) {
        stale = true;
        problem('stale-test-reference', RULES.coverage.file, row.line, `row "${label}" links ${test}, which does not exist`);
        continue;
      }
      const modules = await modulesOf(root, test);
      const testSource = await source(test);
      if (implementations.some(file => modules.has(file) || namesFile(testSource, file))) mapped = true;
    }
    if (!mapped && !stale) {
      problem('unmapped-test', RULES.coverage.file, row.line, `row "${label}": none of its tests import ${implementations.join(', ') || 'its implementation'}`);
    }
  }

  // The tool contract: every shipped tool names the test that asserts its behavior. A row for a tool the contract no longer
  // ships, a test file that moved, a test title that was renamed, and a cell that is only a filename all fail here. The
  // named test is the evidence; an import or a mention of the file is not.
  const toolFile = RULES.toolCoverage.file;
  const toolText = await source(toolFile).catch(() => null);
  if (toolText !== null) {
    const shipped = shippedTools(toolText);
    const mappings = tableAfter(toolText, slugify(RULES.toolCoverage.heading));
    if (mappings.length === 0 && shipped.size > 0) {
      problem('missing-table', toolFile, 1, `no table under the "${RULES.toolCoverage.heading}" heading, so no shipped tool names its test`);
    }
    const mapped = new Set();
    for (const row of mappings) {
      const label = (row.cells[0] ?? '').replace(/\s+/g, ' ').slice(0, 60);
      const names = toolNames(row.cells[0] ?? '');
      if (names.length !== 1) {
        problem('invalid-tool-mapping', toolFile, row.line, `row "${label}" must name exactly one tool, not ${names.length}`);
        continue;
      }
      const [tool] = names;
      if (!shipped.has(tool)) {
        problem('unknown-tool', toolFile, row.line, `row "${label}" names ${tool}, which the tool contract does not mark Shipped`);
        continue;
      }
      if (mapped.has(tool)) {
        problem('duplicate-tool-mapping', toolFile, row.line, `row "${label}" maps ${tool} a second time`);
        continue;
      }
      mapped.add(tool);
      const tests = [];
      for (const link of linksIn(row.cells[1] ?? '')) {
        const { path } = splitTarget(link.target);
        if (path === '' || /^[a-z][a-z0-9+.-]*:/i.test(path)) continue;
        const resolved = resolveLink(toolFile, path);
        if (resolved !== null) tests.push(resolved);
      }
      const test = tests.find(target => TEST_PATH.test(target));
      if (!test) {
        problem('no-test-evidence', toolFile, row.line, `row "${label}" links no test/**.test.mjs file`);
        continue;
      }
      if (!await exists(root, test)) {
        problem('stale-test-reference', toolFile, row.line, `row "${label}" links ${test}, which does not exist`);
        continue;
      }
      const title = (row.cells[2] ?? '').replace(/`/g, '').trim();
      if (!title) {
        problem('missing-test-name', toolFile, row.line, `row "${label}" names no test; put the test's title in the third column`);
        continue;
      }
      if (/[\\/]|\.test\.mjs/.test(title)) {
        problem('filename-only-evidence', toolFile, row.line, `row "${label}" names a filename, not a test title`);
        continue;
      }
      if (!testTitles(await source(test)).has(title)) {
        problem('missing-test', toolFile, row.line, `row "${label}" names no test titled "${title}" in ${test}`);
      }
    }
    for (const tool of shipped) {
      if (!mapped.has(tool)) {
        problem('unmapped-tool', toolFile, 1, `${tool} is Shipped but has no row in "${RULES.toolCoverage.heading}" naming a behavior test`);
      }
    }
    report.tools = mapped.size;
  }

  return { problems, report };
}

function parseArgs(argv) {
  const options = { root: join(import.meta.dirname, '..') };
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--root') options.root = argv[++index];
    else throw new Error(`Unknown argument ${argv[index]}. Usage: node scripts/check-docs.mjs [--root <dir>]`);
  }
  return options;
}

async function main(argv) {
  const { root } = parseArgs(argv);
  const { problems, report } = await checkDocs(root);
  if (problems.length === 0) {
    process.stdout.write(`docs ok: ${report.pages} pages reachable from ${RULES.index}, ${report.links} links checked (${report.external} external), ${report.rows} shipped rows mapped to tests, ${report.tools} shipped tools mapped to named tests, ${RULES.budget.file} ${report.words}/${RULES.budget.words} words.\n`);
    return 0;
  }
  for (const entry of problems) {
    process.stderr.write(`${entry.file}:${entry.line}: ${entry.code}: ${entry.message}\n`);
  }
  process.stderr.write(`docs check: ${problems.length} problem(s) in ${new Set(problems.map(entry => entry.file)).size} file(s).\n`);
  return 2;
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
