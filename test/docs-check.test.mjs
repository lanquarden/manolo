import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { checkDocs, slugify, tableAfter, wordCount } from '../scripts/check-docs.mjs';

// The documentation contract, checked against fixture trees so each rule is proven by the failure it produces rather than
// by the repository currently happening to satisfy it. One case below also checks the real tree, because a checker that
// only ever ran on fixtures would say nothing about this checkout.
const repoRoot = join(import.meta.dirname, '..');

// A tree that passes: an index, a nested guide it reaches, a shipped table whose row maps a test to the implementation it
// imports, an agent guide inside budget, and the three pages outside `docs/` the index must still link.
async function tree(t, files) {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-docs-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), content);
  }
  return dir;
}

const guide = (words = 20) => `# AGENTS.md\n\n${'guidance '.repeat(words)}\n[docs](docs/README.md) and [glossary](GLOSSARY.md).\n`;

const clean = (overrides = {}) => ({
  'README.md': '# Project\n',
  'GLOSSARY.md': '# Glossary\n\n**Task**: one durable assignment.\n',
  'AGENTS.md': guide(),
  'src/store.mjs': 'export function store() {}\n',
  'test/store.test.mjs': "import { store } from '../src/store.mjs';\n",
  'test/tool-contract.test.mjs': "import test from 'node:test';\nimport { store } from '../src/store.mjs';\n\ntest('the tool contract is exercised', () => { store(); });\n",
  'docs/README.md': '# Docs\n\n[index](../README.md) [guide](../AGENTS.md) [glossary](../GLOSSARY.md)\n\n- [Store](store.md)\n- [Tasks](tasks/README.md)\n',
  'docs/store.md': '# Store\n\nSee [the ledger](store.md#store).\n',
  'docs/tasks/README.md': '# Tasks\n\nSee [Task tools](tools.md).\n\n## What ships\n\nOne path.\n\n| Piece | Implementation | Test |\n| --- | --- | --- |\n| The store | [`src/store.mjs`](../../src/store.mjs) | [`test/store.test.mjs`](../../test/store.test.mjs) |\n',
  'docs/tasks/tools.md': '# Task tools\n\n| Tool | Status | Contract |\n| --- | --- | --- |\n| `create_task` | **Shipped** | Queue one Task. |\n\n## Shipped tool coverage\n\n| Tool | Behavior test | Named test |\n| --- | --- | --- |\n| `create_task` | [`test/tool-contract.test.mjs`](../../test/tool-contract.test.mjs) | `the tool contract is exercised` |\n',
  ...overrides,
});

const codes = problems => problems.map(problem => problem.code);
const find = (problems, code) => problems.find(problem => problem.code === code);
const message = (problems, code) => find(problems, code)?.message ?? `no ${code} in ${JSON.stringify(codes(problems))}`;

test('a clean tree passes every rule', async t => {
  const root = await tree(t, clean());
  const { problems, report } = await checkDocs(root);
  assert.deepEqual(problems, []);
  assert.equal(report.pages, 4, 'the index, the nested guide, its tools page and the page it links');
  assert.equal(report.rows, 1);
  assert.equal(report.tools, 1, 'the shipped tool maps to its named test');
});

test('the real repository is clean', async () => {
  const { problems } = await checkDocs(repoRoot);
  assert.deepEqual(problems, [], problems.map(problem => `${problem.file}:${problem.line} ${problem.code} ${problem.message}`).join('\n'));
});

test('every shipped tool in this repository names a behavior test', async () => {
  const { problems, report } = await checkDocs(repoRoot);
  assert.deepEqual(problems, []);
  assert.equal(report.tools, 11, 'propose_plan, create_task, wait_for_children, steer_task, list_tasks, get_task, cancel_task, subscription_usage, report_progress, post_inbox and finish');
});

test('a link to a page that does not exist fails with the file, the line and the missing target', async t => {
  const root = await tree(t, clean({ 'docs/README.md': '# Docs\n\n- [Gone](gone.md)\n- [Guide](../AGENTS.md) [Glossary](../GLOSSARY.md) [Project](../README.md)\n- [Tasks](tasks/README.md)\n' }));
  const { problems } = await checkDocs(root);
  const missing = find(problems, 'missing-file');
  assert.ok(missing, message(problems, 'missing-file'));
  assert.equal(missing.file, 'docs/README.md');
  assert.equal(missing.line, 3);
  assert.match(missing.message, /gone\.md does not exist \(docs\/gone\.md\)/);
});

test('a documented page that nothing links to fails as unlisted, in either a root or a nested folder', async t => {
  const root = await tree(t, clean({ 'docs/orphan.md': '# Orphan\n', 'docs/tasks/extra.md': '# Extra\n' }));
  const { problems } = await checkDocs(root);
  assert.deepEqual(problems.filter(problem => problem.code === 'unlisted-doc').map(problem => problem.file).sort(), ['docs/orphan.md', 'docs/tasks/extra.md']);
  assert.match(problems[0].message, /not reachable from the index/);
});

test('guide links are checked but cannot replace an index entry', async t => {
  const root = await tree(t, clean({
    'AGENTS.md': guide() + '[missing](src/gone.mjs) [stale](docs/store.md#gone) [solo](docs/solo.md)\n',
    'docs/solo.md': '# Not indexed\n',
  }));
  const { problems } = await checkDocs(root);
  assert.deepEqual(problems.map(({ file, code }) => [file, code]), [
    ['AGENTS.md', 'missing-file'], ['AGENTS.md', 'missing-heading'], ['docs/solo.md', 'unlisted-doc'],
  ]);
});

test('a required page outside the roots must be linked from the index', async t => {
  const root = await tree(t, clean({ 'docs/README.md': '# Docs\n\n- [Store](store.md)\n- [Tasks](tasks/README.md)\n' }));
  const { problems } = await checkDocs(root);
  assert.deepEqual(problems.map(problem => `${problem.file}: ${problem.code}`).sort(), [
    'AGENTS.md: unlisted-doc',
    'GLOSSARY.md: unlisted-doc',
    'README.md: unlisted-doc',
  ]);
});

test('a heading that does not exist fails, on the same page and on another one', async t => {
  const root = await tree(t, clean({
    'docs/README.md': '# Docs\n\n- [Store](store.md#no-such-heading)\n- [Tasks](tasks/README.md)\n- [Self](#absent) [Guide](../AGENTS.md) [Glossary](../GLOSSARY.md) [Project](../README.md)\n',
  }));
  const { problems } = await checkDocs(root);
  assert.deepEqual(problems.map(problem => `${problem.file}:${problem.line}:${problem.code}`), [
    'docs/README.md:3:missing-heading',
    'docs/README.md:5:missing-heading',
  ]);
  assert.match(problems[0].message, /#no-such-heading is not a heading in docs\/store\.md/);
});

test('a source line anchor past the end of the file is stale', async t => {
  const root = await tree(t, clean({
    'docs/README.md': '# Docs\n\n- [Store](store.md)\n- [Tasks](tasks/README.md)\n- [line](../src/store.mjs#L900)\n- [range](../src/store.mjs#L2-L900)\n- [ok](../src/store.mjs#L1)\n- [Guide](../AGENTS.md) [Glossary](../GLOSSARY.md) [Project](../README.md)\n',
  }));
  const { problems } = await checkDocs(root);
  assert.deepEqual(problems.map(problem => problem.code), ['stale-line-anchor', 'stale-line-anchor']);
  assert.match(problems[0].message, /src\/store\.mjs has 2 lines, so #L900 names no line/);
});

test('a shipped row whose test file is gone fails as a stale reference and as a missing link', async t => {
  const root = await tree(t, clean({
    'docs/tasks/README.md': '# Tasks\n\nSee [Task tools](tools.md).\n\n## What ships\n\n| Piece | Implementation | Test |\n| --- | --- | --- |\n| The store | [`src/store.mjs`](../../src/store.mjs) | [`test/renamed.test.mjs`](../../test/renamed.test.mjs) |\n',
  }));
  const { problems } = await checkDocs(root);
  assert.deepEqual(codes(problems), ['missing-file', 'stale-test-reference']);
  assert.match(message(problems, 'stale-test-reference'), /row "The store" links test\/renamed\.test\.mjs, which does not exist/);
});

test('a shipped row whose test never reaches the implementation fails as an unmapped claim', async t => {
  const root = await tree(t, clean({
    'test/store.test.mjs': "import { store } from '../src/store.mjs';\n",
    'test/other.test.mjs': "import assert from 'node:assert/strict';\nassert.ok(true);\n",
    'docs/tasks/README.md': '# Tasks\n\nSee [Task tools](tools.md).\n\n## What ships\n\n| Piece | Implementation | Test |\n| --- | --- | --- |\n| The store | [`src/store.mjs`](../../src/store.mjs) | [`test/other.test.mjs`](../../test/other.test.mjs) |\n',
  }));
  const { problems } = await checkDocs(root);
  assert.deepEqual(codes(problems), ['unmapped-test']);
  assert.match(problems[0].message, /none of its tests import src\/store\.mjs/);
});

test('a shipped row with no test, or no implementation, fails instead of passing on the surrounding prose', async t => {
  const root = await tree(t, clean({
    'docs/tasks/README.md': '# Tasks\n\nSee [Task tools](tools.md).\n\n## What ships\n\nOne durable path, covered by the suite.\n\n| Piece | Implementation | Test |\n| --- | --- | --- |\n| The store | [`src/store.mjs`](../../src/store.mjs) | — |\n| The suite | — | [`test/store.test.mjs`](../../test/store.test.mjs) |\n',
  }));
  const { problems } = await checkDocs(root);
  assert.deepEqual(codes(problems), ['no-test-evidence', 'no-implementation']);
  assert.match(message(problems, 'no-test-evidence'), /row "The store" names no test; link the test that asserts it/);
});

test('a test that reaches the implementation through a fixture counts, and so does a browser test naming the file', async t => {
  const root = await tree(t, clean({
    'fixtures/harness.mjs': "import { store } from '../src/store.mjs';\nexport const harness = store;\n",
    'test/store.test.mjs': "import { harness } from '../fixtures/harness.mjs';\n",
    'test/tasks-panel.test.mjs': "// Drives web/features/tasks/tasks-panel.tsx in the browser.\n",
    'web/features/tasks/tasks-panel.tsx': 'export const Panel = () => null;\n',
    'docs/tasks/README.md': '# Tasks\n\nSee [Task tools](tools.md).\n\n## What ships\n\n| Piece | Implementation | Test |\n| --- | --- | --- |\n| The store | [`src/store.mjs`](../../src/store.mjs) | [`test/store.test.mjs`](../../test/store.test.mjs) |\n| The view | [`web/features/tasks/tasks-panel.tsx`](../../web/features/tasks/tasks-panel.tsx) | [`test/tasks-panel.test.mjs`](../../test/tasks-panel.test.mjs) |\n',
  }));
  const { problems } = await checkDocs(root);
  assert.deepEqual(problems, []);
});

test('a shipped tool without a coverage row fails, and a row for a tool the contract does not ship is refused', async t => {
  const root = await tree(t, clean({
    'docs/tasks/tools.md': '# Task tools\n\n| Tool | Status | Contract |\n| --- | --- | --- |\n| `create_task` | **Shipped** | Queue one. |\n| `cancel_task` | **Shipped** | Cancel one. |\n\n## Shipped tool coverage\n\n| Tool | Behavior test | Named test |\n| --- | --- | --- |\n| `create_task` | [`test/tool-contract.test.mjs`](../../test/tool-contract.test.mjs) | `the tool contract is exercised` |\n| `rename_task` | [`test/tool-contract.test.mjs`](../../test/tool-contract.test.mjs) | `the tool contract is exercised` |\n',
  }));
  const { problems } = await checkDocs(root);
  assert.deepEqual(codes(problems), ['unknown-tool', 'unmapped-tool']);
  assert.match(message(problems, 'unknown-tool'), /names rename_task, which the tool contract does not mark Shipped/);
  assert.match(message(problems, 'unmapped-tool'), /cancel_task is Shipped but has no row/);
});

test('skipped, todo and commented tests are not shipped behavior evidence', async t => {
  for (const declaration of [
    "test('the tool contract is exercised', { skip: true }, () => {});",
    "test('the tool contract is exercised', { todo: 'pending' }, () => {});",
    "/*\ntest('the tool contract is exercised', () => {});\n*/",
    "test('the tool contract is exercised');",
  ]) {
    const root = await tree(t, clean({ 'test/tool-contract.test.mjs': declaration }));
    assert.ok(find((await checkDocs(root)).problems, 'missing-test'), declaration);
  }
});

test('a coverage row with a missing file, a renamed test, or only a filename is not evidence of behavior', async t => {
  const root = await tree(t, clean({
    'docs/tasks/tools.md': '# Task tools\n\n| Tool | Status | Contract |\n| --- | --- | --- |\n| `create_task` | **Shipped** | Queue one. |\n| `cancel_task` | **Shipped** | Cancel one. |\n| `steer_task` | **Shipped** | Steer one. |\n| `finish` | **Shipped** | Finish one. |\n\n## Shipped tool coverage\n\n| Tool | Behavior test | Named test |\n| --- | --- | --- |\n| `create_task` | [`test/tool-contract.test.mjs`](../../test/tool-contract.test.mjs) | `the tool contract is exercised` |\n| `cancel_task` | [`test/tool-contract.test.mjs`](../../test/tool-contract.test.mjs) | `a test that was renamed away` |\n| `steer_task` | [`test/tool-contract.test.mjs`](../../test/tool-contract.test.mjs) | `test/tool-contract.test.mjs` |\n| `finish` | [`test/gone.test.mjs`](../../test/gone.test.mjs) | `a test in a file that moved` |\n',
  }));
  const { problems } = await checkDocs(root);
  assert.deepEqual(codes(problems), ['missing-file', 'missing-test', 'filename-only-evidence', 'stale-test-reference']);
  assert.match(message(problems, 'missing-test'), /names no test titled "a test that was renamed away"/);
  assert.match(message(problems, 'filename-only-evidence'), /names a filename, not a test title/);
  assert.match(message(problems, 'stale-test-reference'), /links test\/gone\.test\.mjs, which does not exist/);
});

test('a shipped tool contract without a coverage table fails instead of passing on the contract row alone', async t => {
  const root = await tree(t, clean({
    'docs/tasks/tools.md': '# Task tools\n\n| Tool | Status | Contract |\n| --- | --- | --- |\n| `create_task` | **Shipped** | Queue one. |\n',
  }));
  const { problems } = await checkDocs(root);
  assert.deepEqual(codes(problems), ['missing-table', 'unmapped-tool']);
  assert.match(message(problems, 'missing-table'), /no table under the "Shipped tool coverage" heading/);
});

test('an agent guide over its word budget fails with the count and where to move the detail', async t => {
  const root = await tree(t, clean({ 'AGENTS.md': guide(1300) }));
  const { problems } = await checkDocs(root);
  assert.deepEqual(codes(problems), ['over-budget']);
  assert.match(problems[0].message, /over the 1200-word budget/);
});

test('an agent guide that stops pointing at the index or the glossary fails', async t => {
  const root = await tree(t, clean({ 'AGENTS.md': '# AGENTS.md\n\nRun `npm run check`.\n' }));
  const { problems } = await checkDocs(root);
  assert.deepEqual(problems.map(problem => problem.message).sort(), ['the agent guide must link GLOSSARY.md', 'the agent guide must link docs/README.md']);
});

test('Markdown outside the roots owes no index entry, and a fenced example is not a link', async t => {
  const root = await tree(t, clean({
    'examples/blueprints/README.md': '# Blueprint bundle\n',
    'fixtures/notes.md': '# Fixture\n',
    'docs/store.md': '# Store\n\n```md\n[a broken example](nowhere.md)\n```\n\nInline `[also not](a link)`.\n',
  }));
  const { problems } = await checkDocs(root);
  assert.deepEqual(problems, []);
});

test('the CLI exits 2 and prints one diagnostic per problem, and 0 when clean', async t => {
  const root = await tree(t, clean({ 'docs/orphan.md': '# Orphan\n' }));
  const broken = spawnSync(process.execPath, [join(repoRoot, 'scripts/check-docs.mjs'), '--root', root], { encoding: 'utf8' });
  assert.equal(broken.status, 2);
  assert.match(broken.stderr, /^docs\/orphan\.md:1: unlisted-doc:/m);
  assert.match(broken.stderr, /docs check: 1 problem\(s\) in 1 file\(s\)\./);

  const fixed = await tree(t, clean());
  const ok = spawnSync(process.execPath, [join(repoRoot, 'scripts/check-docs.mjs'), '--root', fixed], { encoding: 'utf8' });
  assert.equal(ok.status, 0);
  assert.match(ok.stdout, /^docs ok: 4 pages reachable from docs\/README\.md/);
});

test('the helpers behave as the rules describe', async () => {
  assert.equal(slugify('Merging a Task’s own pull request'), 'merging-a-tasks-own-pull-request');
  assert.equal(slugify('  Two  spaces  '), 'two--spaces');
  assert.equal(wordCount('# Title\n\n```sh\nmany words in a fence\n```\n\nthree real words\n'), 5);
  const rows = tableAfter('# T\n\n## What ships\n\nprose first.\n\n| A | B |\n| --- | --- |\n| one | two |\n\n| C | D |\n| --- | --- |\n| three | four |\n', 'what-ships');
  assert.deepEqual(rows.map(row => row.cells), [['one', 'two']], 'only the first table after the heading belongs to it');
});

test('the guide this repository ships is readable at its own budget', async () => {
  const guide = await readFile(join(repoRoot, 'AGENTS.md'), 'utf8');
  assert.ok(wordCount(guide) <= 1200, `${wordCount(guide)} words`);
});
