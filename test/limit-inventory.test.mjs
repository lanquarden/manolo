import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { RELAY_ENV } from '../fixtures/admission.mjs';
import { createTaskPod } from '../fixtures/task-pod-harness.mjs';
import { OWNER_WORKSPACE_LIMITS } from '../src/owner-workspace-contract.mjs';
import { MAX_TASK_INPUT, MAX_TASK_NOTE, MAX_TASK_SUMMARY, MAX_TASK_TITLE } from '../src/view-limits.mjs';
import { LEGACY_BASELINE } from '../scripts/limit-inventory.data.mjs';
import {
  CLASSES, REPO_ROOT, SCOPE, buildLimitInventory, emitBaseline, renderReport,
} from '../scripts/limit-inventory.mjs';

// Issue #91's inventory: a census keyed by file and symbol, not a fixed count, that fails the default `node --test` when a
// named limit arrives unclassified, a legacy initializer is edited under an accepted key, or a classification goes stale.
// Detection is structural (Acorn) and deliberately narrow, so the fixtures below prove what is found and what is not.
//
// The classification file holds no numeric values. "Do these layers agree?" is therefore not answered here by comparing
// two constants: the behavioural tests at the end exercise the real Task tools and ledger through a real pod, the real
// relay's projection over HTTP, and the owner-workspace contract's own numbers.
const FIXTURE_ROOT = join(REPO_ROOT, 'scripts', 'limit-inventory.fixtures');
const SCRIPT = join(REPO_ROOT, 'scripts', 'limit-inventory.mjs');
const EMPTY_DATA = { CLASSIFIED: {}, LEGACY_BASELINE: {}, INCLUDE: [], EXCLUDE: {}, INVESTIGATIONS: [] };
const PASSWORD = 'p'.repeat(32);
const basic = { authorization: `Basic ${Buffer.from(`owner:${PASSWORD}`).toString('base64')}` };
const TASK_ID = 'a'.repeat(32);
const ISO = '2026-01-01T08:00:00.000Z';

const report = await buildLimitInventory();
const byKey = new Map(report.limits.map(entry => [entry.key, entry]));

const fixture = (project, data = EMPTY_DATA) => buildLimitInventory({ root: join(FIXTURE_ROOT, project), data });
const validRecord = (overrides = {}) => ({
  class: CLASSES.PHYSICAL_RESOURCE,
  owner: 'fixture owner',
  rationale: 'The fixture bound exists to exercise the check.',
  wayOut: 'Use less of the thing, or change the fixture deliberately.',
  ...overrides,
});
const classifyAll = result => Object.fromEntries(result.limits.map(entry => [entry.key, validRecord()]));
const failureCodes = result => result.failures.map(failure => failure.code);
const failureKeys = result => result.failures.map(failure => failure.key);
const statusOf = (result, key) => result.limits.find(entry => entry.key === key)?.status;

test('the repository inventory is classified, fingerprinted and read from the source', () => {
  assert.deepEqual(report.failures, [], renderReport(report));
  assert.equal(report.ok, true);
  assert.deepEqual(report.warnings, [], 'a stale baseline or exclusion should be pruned, not left behind');
  assert.ok(report.summary.files >= 80, `only ${report.summary.files} source files were scanned`);
  assert.equal(report.summary.total, report.limits.length);
  assert.equal(report.summary.classified + report.summary.legacy + report.summary.unclassified, report.summary.total);

  for (const entry of report.limits) {
    assert.equal(entry.key, `${entry.file}::${entry.symbol}`);
    assert.match(entry.file, /^src\/.+\.mjs$/, `${entry.key} is not under src/`);
    assert.ok(['declaration', 'member'].includes(entry.kind), `${entry.key} has kind ${entry.kind}`);
    assert.ok(['module', 'block', 'function'].includes(entry.scope), `${entry.key} has scope ${entry.scope}`);
    assert.ok(entry.expression.trim().length > 0, `${entry.key} carries no expression`);
    if (entry.status === 'classified') {
      assert.ok(Object.values(CLASSES).includes(entry.classification.class), `${entry.key} has an unknown class`);
      for (const field of ['owner', 'rationale', 'wayOut']) assert.ok(entry.classification[field].trim().length > 0, `${entry.key} has no ${field}`);
    }
    // An untouched legacy bound's fingerprint is the expression the source still reads; that equality is what makes the
    // check green, and it is re-read from the source rather than stored in the report.
    if (entry.status === 'legacy') assert.equal(LEGACY_BASELINE[entry.file][entry.symbol], entry.expression, `${entry.key} fingerprint drifted`);
  }

  // Imports are not entries; a bound is declared once and its readers import it. Aliases are reported, not classified.
  assert.ok(report.aliases.length > 0, 'the repository should have at least one alias to the same bound');
  for (const alias of report.aliases) {
    assert.ok(alias.aliasOf.includes('::'), `${alias.key} has no resolvable target`);
    assert.equal(byKey.has(alias.key), false, `${alias.key} is an alias and must not be inventoried as a bound`);
  }

  // The explicit lists are load-bearing: two wake bounds whose names the pattern cannot see, and one pattern match that is a
  // format version rather than a bound.
  for (const key of ['src/task-tools.mjs::WAKE_OUTCOME', 'src/task-tools.mjs::WAKE_PROVENANCE']) {
    const entry = byKey.get(key);
    assert.ok(entry, `${key} is missing from the inventory`);
    assert.equal(entry.explicit, true);
    assert.equal(entry.scope, 'function');
    assert.equal(entry.status, 'classified');
  }
  assert.equal(byKey.has('src/owner-workspace-contract.mjs::OWNER_WORKSPACE_LIMITS.bodyVersion'), false);
});

test('the Task-tool slice is classified with a class, an owner, a rationale and a way out', () => {
  // Every bound task-tools declares is in the slice, including the function-scope wake and backoff bounds, so a new MAX_*
  // there cannot arrive unclassified behind the six named guards.
  const taskTools = report.limits.filter(entry => entry.file === 'src/task-tools.mjs' && entry.kind === 'declaration');
  const mandatory = ['MAX_CONTINUATIONS', 'MAX_NOTE', 'MAX_RESULT', 'MAX_START_BACKOFF_MS', 'MAX_TASK', 'MAX_TITLE', 'MAX_TRANSCRIPT', 'WAKE_OUTCOME', 'WAKE_PROVENANCE'];
  for (const symbol of mandatory) assert.ok(taskTools.some(entry => entry.symbol === symbol), `task-tools ${symbol} is missing`);
  for (const entry of taskTools) assert.equal(entry.status, 'classified', `${entry.key} is not classified`);

  // #91's correction: the continuation bound is a recovery admission bound, not a conversation turn budget, and it does not
  // grant a fresh allowance when a blocked execution is answered.
  const continuations = byKey.get('src/task-tools.mjs::MAX_CONTINUATIONS');
  assert.equal(continuations.classification.kind, 'recovery-admission');
  assert.match(continuations.classification.not, /turn limit/i);
  assert.match(continuations.classification.rationale, /same execution|one execution/i);
  assert.match(continuations.classification.wayOut, /workspace_lost|new Task|finish/i);

  // The note bound is a note line, not an Inbox title: the title bound is MAX_TITLE and the behavioural test below proves it.
  assert.match(byKey.get('src/task-tools.mjs::MAX_NOTE').classification.rationale, /does not bound an Inbox item title/i);

  // The fan-out cap is capacity, refuses with the code the tool translates, and names the legal moves.
  const children = byKey.get('src/task-store.mjs::MAX_ACTIVE_CHILDREN');
  assert.equal(children.classification.kind, 'concurrency-admission');
  assert.match(children.classification.wayOut, /fan_out_cap/);
  assert.match(children.classification.wayOut, /wait_for_children/);
  assert.match(children.classification.not, /consent/i);
});

// The Task tools declare their own note and result bounds; the ledger, the transport and the UI read `src/view-limits.mjs`.
// #91 asks whether the two agree, and the inventory is where each initializer is visible as written. Agreement is checked
// by comparing that literal with the imported projection value, or - if the tool ever reads the projection's own binding -
// by the alias target. There is no evaluator here on purpose: an initializer that is not a plain literal is a disagreement,
// not something to guess the value of.
const TASK_TOOL_BOUNDS = [
  { key: 'src/task-tools.mjs::MAX_NOTE', contractKey: 'src/view-limits.mjs::MAX_TASK_NOTE', contract: MAX_TASK_NOTE, field: 'note' },
  { key: 'src/task-tools.mjs::MAX_RESULT', contractKey: 'src/view-limits.mjs::MAX_TASK_SUMMARY', contract: MAX_TASK_SUMMARY, field: 'summary' },
];

const taskBoundDisagreements = ({ limits, aliases }) => {
  const entries = new Map(limits.map(entry => [entry.key, entry]));
  const aliasTargets = new Map(aliases.map(alias => [alias.key, alias.aliasOf]));
  return TASK_TOOL_BOUNDS.flatMap(({ key, contractKey, contract, field }) => {
    if (aliasTargets.get(key) === contractKey) return [];
    const entry = entries.get(key);
    if (!entry) return [`${key} is neither a literal bound nor an alias of ${contractKey}`];
    if (entry.expression === String(contract)) return [];
    return [`${key} reads ${entry.expression} but the ${field} projection reads ${contract}`];
  });
};

test('the touched Task-tool bounds are the literals the projections contract', () => {
  assert.deepEqual(taskBoundDisagreements(report), [], renderReport(report));

  // The assertion is not vacuous: a different literal, a removed bound, and a re-pointed alias are each reported.
  const changed = report.limits.map(entry => entry.key === 'src/task-tools.mjs::MAX_NOTE'
    ? { ...entry, expression: String(MAX_TASK_NOTE + 1) } : entry);
  assert.deepEqual(taskBoundDisagreements({ ...report, limits: changed }), [
    `src/task-tools.mjs::MAX_NOTE reads ${MAX_TASK_NOTE + 1} but the note projection reads ${MAX_TASK_NOTE}`,
  ]);
  const removed = report.limits.filter(entry => entry.key !== 'src/task-tools.mjs::MAX_RESULT');
  assert.deepEqual(taskBoundDisagreements({ ...report, limits: removed }), [
    'src/task-tools.mjs::MAX_RESULT is neither a literal bound nor an alias of src/view-limits.mjs::MAX_TASK_SUMMARY',
  ]);
  const alias = { ...report, limits: removed, aliases: [{ key: 'src/task-tools.mjs::MAX_RESULT', aliasOf: 'src/task-tools.mjs::MAX_TRANSCRIPT' }] };
  assert.deepEqual(taskBoundDisagreements(alias), [
    'src/task-tools.mjs::MAX_RESULT is neither a literal bound nor an alias of src/view-limits.mjs::MAX_TASK_SUMMARY',
  ]);
  const reading = { ...report, limits: removed, aliases: [{ key: 'src/task-tools.mjs::MAX_RESULT', aliasOf: 'src/view-limits.mjs::MAX_TASK_SUMMARY' }] };
  assert.deepEqual(taskBoundDisagreements(reading), []);
});

test('detection is structural: nested scopes and tables are found, text is not', async () => {
  const found = await fixture('project');
  assert.deepEqual(found.limits.map(entry => entry.key).sort(), [
    'src/base.mjs::MAX_STEER_TEXT',
    'src/bounds.mjs::MAX_BASE',
    'src/bounds.mjs::MAX_INTEGER',
    'src/bounds.mjs::MAX_LIMITS.other',
    'src/bounds.mjs::MAX_LIMITS.queue',
    'src/bounds.mjs::MAX_NO_SEMI',
    'src/bounds.mjs::MAX_QUEUE.adopt',
    'src/bounds.mjs::MAX_QUEUE.depth',
    'src/bounds.mjs::MAX_ROWS',
    'src/bounds.mjs::MAX_ROWS_QUEUE',
    'src/bounds.mjs::MAX_WINDOW',
  ]);
  assert.ok(!found.limits.some(entry => entry.file === 'src/mentions.mjs'), 'a name in text was inventoried');

  const entry = key => found.limits.find(candidate => candidate.key === key);
  assert.equal(entry('src/bounds.mjs::MAX_INTEGER').expression, 'MAX_BASE * 2');
  assert.equal(entry('src/bounds.mjs::MAX_WINDOW').expression, '2 ** 3');
  assert.equal(entry('src/bounds.mjs::MAX_NO_SEMI').scope, 'module');
  assert.equal(entry('src/bounds.mjs::MAX_ROWS_QUEUE').scope, 'function');
  assert.equal(entry('src/bounds.mjs::MAX_LIMITS.other').expression, 'MAX_BASE');
  assert.equal(entry('src/bounds.mjs::MAX_QUEUE.depth').expression, '3');
  assert.equal(entry('src/bounds.mjs::MAX_QUEUE.adopt').expression, 'MAX_LIMITS.other');

  // Only an initializer that resolves to another *inventoried* limit is an alias. `MAX_ROWS = rows` is a new bound because
  // `rows` is not one, and it must be classified like any other; its alias `MAX_ALIAS` is not counted.
  assert.deepEqual(found.aliases.map(alias => [alias.key, alias.aliasOf]).sort(), [
    ['src/bounds.mjs::MAX_ALIAS', 'src/bounds.mjs::MAX_BASE'],
    ['src/bounds.mjs::MAX_IMPORTED', 'src/base.mjs::MAX_STEER_TEXT'],
  ]);
  assert.equal(statusOf(found, 'src/bounds.mjs::MAX_ROWS'), 'unclassified');
  assert.equal(statusOf(found, 'src/bounds.mjs::MAX_ALIAS'), undefined);
});

// A throwaway `src/` project on disk, so a detection regression is a source file rather than a mocked AST. It covers the
// two defects found in review: a limits table called `LIMITS` whose members were skipped because their keys were written as
// computed literals, and a function-scope `MAX_BYTES = MAX_SIZE` exempted as an alias of the module `MAX_SIZE` even though
// the parameter of the same name is what the initializer actually reads.
const projectFromFiles = async (t, files) => {
  const root = await mkdtemp(join(tmpdir(), 'manolo-limit-fixture-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  await mkdir(join(root, 'src'), { recursive: true });
  for (const [name, source] of Object.entries(files)) await writeFile(join(root, 'src', name), source);
  return buildLimitInventory({ root, data: EMPTY_DATA });
};

test('a limits table is read member by member, including computed literal keys', async t => {
  const found = await projectFromFiles(t, {
    'limits.mjs': [
      "const LIMITS = {['bytes']: 10, [3]: 4, [`templated`]: 5, plain: 1};",
      'const MAX_NESTED = Object.freeze({ queue: LIMITS.plain });',
      'void LIMITS; void MAX_NESTED;',
    ].join('\n'),
  });

  // The binding is the document that declares its members, so `LIMITS` itself is not an entry; every member is, and a member
  // keyed by a literal is named rather than dropped.
  assert.deepEqual(found.limits.map(entry => [entry.key, entry.expression]), [
    ['src/limits.mjs::LIMITS.3', '4'],
    ['src/limits.mjs::LIMITS.bytes', '10'],
    ['src/limits.mjs::LIMITS.plain', '1'],
    ['src/limits.mjs::LIMITS.templated', '5'],
    ['src/limits.mjs::MAX_NESTED.queue', 'LIMITS.plain'],
  ]);
  assert.ok(found.limits.every(entry => entry.kind === 'member'));
  assert.ok(found.limits.every(entry => entry.status === 'unclassified'), 'a member is classified like any other bound');
});

test('an unsupported table key is reported, not silently omitted, and can be excluded deliberately', async t => {
  const found = await projectFromFiles(t, {
    'table.mjs': ['const MAX_BY_NAME = Object.freeze({ ok: 1, [profileId]: 2, ...extra });', 'void MAX_BY_NAME;'].join('\n'),
  });

  // A key this census cannot name is a diagnostic carrying the key as written, so a budget cannot hide behind a computed
  // key or a spread; the member that does have a static name is still inventoried.
  assert.deepEqual(found.failures.filter(failure => failure.code === 'dynamic-table-key').map(failure => failure.key), [
    'src/table.mjs::MAX_BY_NAME[profileId]',
    'src/table.mjs::MAX_BY_NAME[...extra]',
  ]);
  assert.deepEqual(found.limits.map(entry => entry.key), ['src/table.mjs::MAX_BY_NAME.ok']);

  // Writing the exclusion down is the deliberate way past one, and it is not reported as stale afterwards.
  const excluded = await buildLimitInventory({
    root: found.root,
    data: {
      ...EMPTY_DATA,
      EXCLUDE: {
        'src/table.mjs::MAX_BY_NAME[profileId]': 'the table is keyed by a profile id, not by a budget name',
        'src/table.mjs::MAX_BY_NAME[...extra]': 'the spread copies an already declared table',
      },
    },
  });
  assert.deepEqual(excluded.failures.map(failure => failure.code), ['unclassified']);
  assert.deepEqual(excluded.warnings, []);
});

test('only a module-scope initializer of a module limit is an alias, so shadowing is never exempt', async t => {
  const found = await projectFromFiles(t, {
    'bounds.mjs': [
      'const MAX_SIZE = 3;',
      'export function readsParameter(MAX_SIZE) {',
      '  const MAX_BYTES = MAX_SIZE;',
      '  return MAX_BYTES;',
      '}',
      'export function readsModule() {',
      '  const MAX_LOCAL = MAX_SIZE;',
      '  return MAX_LOCAL;',
      '}',
      'export const MAX_ALIAS = MAX_SIZE;',
    ].join('\n'),
  });

  // The module binding is still exempt: one bound, one declaration.
  assert.deepEqual(found.aliases.map(alias => [alias.key, alias.aliasOf]), [
    ['src/bounds.mjs::MAX_ALIAS', 'src/bounds.mjs::MAX_SIZE'],
  ]);

  // A function-scope declaration is a binding of its own whether or not a module name matches, because a parameter or an
  // outer binding may be what its initializer reads. It is inventoried and must be classified like any other bound.
  const local = found.limits.find(entry => entry.key === 'src/bounds.mjs::MAX_BYTES');
  assert.equal(local?.scope, 'function');
  assert.equal(local?.expression, 'MAX_SIZE');
  assert.equal(local?.status, 'unclassified');
  assert.ok(found.limits.some(entry => entry.key === 'src/bounds.mjs::MAX_LOCAL'));
});

test('a declaration inside a block is never an alias, even at the top level of a module', async t => {
  // The reported defect: the alias exemption keyed on "not inside a function", so a top-level block's `let MAX_SIZE = 19`
  // did not stop `const MAX_BYTES = MAX_SIZE` from being exempted as an alias of the module `MAX_SIZE = 5`. A block is a
  // scope, and a destructuring pattern binds a name too, so neither initializer names the module binding.
  const found = await projectFromFiles(t, {
    'scopes.mjs': [
      'const MAX_SIZE = 5;',
      'export const MAX_ALIAS = MAX_SIZE;',
      '{',
      '  let MAX_SIZE = 19;',
      '  const MAX_BLOCK_LET = MAX_SIZE;',
      '  void MAX_BLOCK_LET;',
      '}',
      '{',
      '  const { MAX_SIZE } = holder;',
      '  const MAX_BLOCK_PATTERN = MAX_SIZE;',
      '  void MAX_BLOCK_PATTERN;',
      '}',
      '{',
      '  const MAX_BLOCK_BASE = 3;',
      '  const MAX_BLOCK_CONST = MAX_BLOCK_BASE;',
      '  void MAX_BLOCK_CONST;',
      '}',
    ].join('\n'),
  });

  // Only the direct module declaration is exempt. Every block-scope declaration is a bound of its own, inventoried with
  // the expression it actually reads, so it must be classified rather than disappearing behind a same-named module limit.
  assert.deepEqual(found.aliases.map(alias => [alias.key, alias.aliasOf]), [
    ['src/scopes.mjs::MAX_ALIAS', 'src/scopes.mjs::MAX_SIZE'],
  ]);
  const entries = new Map(found.limits.map(entry => [entry.key, entry]));
  assert.equal(entries.get('src/scopes.mjs::MAX_SIZE').scope, 'module');
  for (const symbol of ['MAX_BLOCK_LET', 'MAX_BLOCK_PATTERN', 'MAX_BLOCK_CONST', 'MAX_BLOCK_BASE']) {
    const entry = entries.get(`src/scopes.mjs::${symbol}`);
    assert.ok(entry, `${symbol} was not inventoried`);
    assert.equal(entry.scope, 'block', `${symbol} is not reported as block scope`);
    assert.equal(entry.status, 'unclassified', `${symbol} must be classified like any other bound`);
  }
  assert.equal(entries.get('src/scopes.mjs::MAX_BLOCK_LET').expression, 'MAX_SIZE');
  assert.equal(entries.get('src/scopes.mjs::MAX_BLOCK_PATTERN').expression, 'MAX_SIZE');
  assert.equal(entries.get('src/scopes.mjs::MAX_BLOCK_CONST').expression, 'MAX_BLOCK_BASE');

  // The report says where a bound lives, so a block-scope entry is visible as one rather than read as a module constant.
  assert.match(renderReport(found), /MAX_BLOCK_LET\s+MAX_SIZE\s+\(unclassified\) \[block\]/);
});

test('a legacy initializer fingerprint catches an edit under an accepted key', async () => {
  const untouched = await fixture('project');
  const baseline = JSON.parse(emitBaseline(untouched));
  const accepted = await fixture('project', { ...EMPTY_DATA, LEGACY_BASELINE: baseline });
  assert.deepEqual(accepted.failures, []);
  assert.equal(accepted.ok, true);
  assert.equal(statusOf(accepted, 'src/bounds.mjs::MAX_INTEGER'), 'legacy');

  // The same key, accepted at `MAX_BASE * 2`, now reads something else: untouched legacy is no longer untouched.
  const edited = { ...baseline, 'src/bounds.mjs': { ...baseline['src/bounds.mjs'], 'MAX_INTEGER': 'MAX_BASE * 9' } };
  const changed = await fixture('project', { ...EMPTY_DATA, LEGACY_BASELINE: edited });
  assert.equal(changed.ok, false);
  assert.deepEqual(failureCodes(changed), ['legacy-changed']);
  assert.deepEqual(failureKeys(changed), ['src/bounds.mjs::MAX_INTEGER']);
  assert.match(changed.failures[0].message, /MAX_BASE \* 2/);
  assert.match(changed.failures[0].message, /MAX_BASE \* 9/);

  // Classifying the bound is the way out, and it removes the key from the baseline rather than leaving both: a key that is
  // both classified and baselined is contradictory.
  const both = await fixture('project', { ...EMPTY_DATA, LEGACY_BASELINE: edited, CLASSIFIED: { 'src/bounds.mjs::MAX_INTEGER': validRecord() } });
  assert.equal(both.ok, false);
  assert.deepEqual(failureCodes(both), ['duplicate-baseline']);
  const retired = { ...edited, 'src/bounds.mjs': { ...edited['src/bounds.mjs'] } };
  delete retired['src/bounds.mjs'].MAX_INTEGER;
  const classified = await fixture('project', { ...EMPTY_DATA, LEGACY_BASELINE: retired, CLASSIFIED: { 'src/bounds.mjs::MAX_INTEGER': validRecord() } });
  assert.equal(classified.ok, true);
  assert.equal(statusOf(classified, 'src/bounds.mjs::MAX_INTEGER'), 'classified');
});

test('a declaration that becomes an alias is a stale classification, and one name twice is ambiguous', async () => {
  const declared = await fixture('project');
  assert.equal(statusOf(declared, 'src/bounds.mjs::MAX_INTEGER'), 'unclassified');
  const classified = classifyAll(declared);
  const green = await fixture('project', { ...EMPTY_DATA, CLASSIFIED: classified });
  assert.deepEqual(green.failures, []);

  // The same file+symbol is an alias in the moved fixture, so the classification no longer describes a declared bound.
  const moved = await fixture('moved', { ...EMPTY_DATA, CLASSIFIED: classified });
  assert.ok(failureCodes(moved).includes('stale-classification'));
  assert.ok(failureKeys(moved).includes('src/bounds.mjs::MAX_INTEGER'));

  const duplicates = await fixture('duplicate');
  assert.ok(failureCodes(duplicates).includes('ambiguous-key'));
  assert.ok(failureKeys(duplicates).includes('src/twice.mjs::MAX_TWICE'));
});

test('a new unclassified limit fails, and the explicit lists are checked in both directions', async () => {
  const empty = await fixture('project');
  assert.equal(empty.ok, false);
  const unclassified = empty.failures.filter(failure => failure.code === 'unclassified');
  assert.ok(unclassified.some(failure => failure.key === 'src/bounds.mjs::MAX_INTEGER'));
  assert.ok(unclassified.some(failure => failure.key === 'src/bounds.mjs::MAX_LIMITS.queue'));

  // An include names a bound the name pattern cannot see; a missing include is data drift.
  const included = await fixture('project', { ...EMPTY_DATA, INCLUDE: [{ key: 'src/bounds.mjs::MAX_ROWS', reason: 'a fixture bound with no magnitude word in its name' }] });
  assert.equal(included.limits.find(entry => entry.key === 'src/bounds.mjs::MAX_ROWS').explicit, true);
  const missing = await fixture('project', { ...EMPTY_DATA, CLASSIFIED: classifyAll(empty), INCLUDE: [{ key: 'src/bounds.mjs::MAX_GONE', reason: 'named but absent' }] });
  assert.deepEqual(failureCodes(missing), ['missing-include']);

  // An exclusion removes a pattern match from the inventory; a stale exclusion and an exclusion that is also classified
  // are reported, and the exclusion cannot silently absorb a real bound.
  const excluded = await fixture('project', { ...EMPTY_DATA, EXCLUDE: { 'src/bounds.mjs::MAX_WINDOW': 'a fixture value that is not a budget' } });
  assert.equal(excluded.limits.some(entry => entry.key === 'src/bounds.mjs::MAX_WINDOW'), false);
  const staleExclusion = await fixture('project', { ...EMPTY_DATA, CLASSIFIED: classifyAll(empty), EXCLUDE: { 'src/bounds.mjs::MAX_NOT_HERE': 'gone' } });
  assert.equal(staleExclusion.ok, true);
  assert.deepEqual(staleExclusion.warnings.map(warning => warning.code), ['stale-exclusion']);
  const conflicting = await fixture('project', { ...EMPTY_DATA, EXCLUDE: { 'src/bounds.mjs::MAX_WINDOW': 'not a budget' }, CLASSIFIED: { 'src/bounds.mjs::MAX_WINDOW': validRecord() } });
  assert.ok(failureCodes(conflicting).includes('excluded-and-classified'));
});

test('the CLI prints the documented scope, the inventory and the same verdict', () => {
  const scope = JSON.parse(execFileSync(process.execPath, [SCRIPT, '--scope'], { encoding: 'utf8' }));
  assert.deepEqual(scope.files, SCOPE.files);
  assert.ok(scope.names.includes('MAX_*'));
  assert.match(scope.scopes, /\bblock\b/);
  assert.match(scope.parser, /acorn/i);
  assert.ok(scope.excludedFiles.some(pattern => pattern.startsWith('web/')));

  const output = execFileSync(process.execPath, [SCRIPT], { encoding: 'utf8' });
  assert.match(output, /^Named limit inventory/m);
  assert.match(output, /Detection scope:/);
  assert.match(output, /^OK: every named limit is classified/m);

  assert.equal(execFileSync(process.execPath, [SCRIPT, '--emit-baseline'], { encoding: 'utf8' }).trim(), '{}');
  assert.equal(emitBaseline(report).trim(), '{}');
});

// --- Behavioural evidence ------------------------------------------------------------------------------------------
// The numbers in the classification file describe real caps; these tests exercise them where they are enforced.

test('the Task tools clip a progress note and refuse an Inbox title above the title bound', async t => {
  const pod = await createTaskPod(t);
  const taskId = pod.createTask({ title: 'Limits under test' });
  const claimed = pod.claim();
  await pod.dispatch(claimed);
  const api = {
    taskId, conversationId: pod.document(taskId).conversationId, now: () => pod.clock.now,
    commit: pod.harness.commit, readSignal: async () => undefined,
  };

  // A progress note is a note line: over-long text is clipped at the published note bound, and the clipped text is what the
  // real ledger stored, not just what the tool returned.
  const reportProgress = pod.tasks.worker.tools.find(tool => tool.name === 'report_progress');
  const reported = await reportProgress.execute({ note: 'N'.repeat(MAX_TASK_NOTE + 200) }, api, {});
  assert.equal(reported.isError, false, JSON.stringify(reported));
  const stored = pod.store.get(pod.scope, taskId).progress.at(-1).note;
  assert.equal(stored.length, MAX_TASK_NOTE);
  assert.equal(stored.endsWith('\u2026'), true);

  // An Inbox title is a title line, not a note: a title far below the note bound is still refused at the title bound, and the
  // refusal names it. This is the distinction the old rationales got wrong.
  const postInbox = pod.tasks.worker.tools.find(tool => tool.name === 'post_inbox');
  const refused = await postInbox.execute(
    { kind: 'report', title: 'T'.repeat(MAX_TASK_TITLE + 1), body: '## Report\n\nA short body.' }, api, {},
  );
  assert.equal(refused.isError, true, JSON.stringify(refused));
  assert.match(JSON.stringify(refused), new RegExp(`title must be ${MAX_TASK_TITLE} characters or fewer`));
  assert.equal(pod.store.openItems(pod.scope).length, 0, 'a refused title opened no item');
});

test('the relay projects Task rows and details at the published display bounds', async t => {
  // A synthetic worker answers the relay's own proxy shapes; every string is deliberately longer than the bound under test.
  const row = {
    id: TASK_ID, title: 'T'.repeat(400), status: 'running', createdAt: ISO,
    blocked: 'B'.repeat(4000), progress: 'P'.repeat(4000), outcome: 'O'.repeat(4000), failure: 'F'.repeat(4000),
  };
  const detail = {
    task: {
      ...row, input: 'I'.repeat(9000), items: [], activeItem: undefined,
      progress: [{ note: 'Q'.repeat(4000), at: ISO }],
    },
    transcript: [],
  };
  const worker = createServer((req, res) => {
    const path = new URL(req.url, 'http://127.0.0.1').pathname;
    let payload;
    if (path === '/v1/tasks') payload = { active: [row], history: [], blueprints: [] };
    else if (path === `/v1/tasks/${TASK_ID}`) payload = detail;
    else if (path === '/v1/tasks/events') payload = { events: [] };
    else if (path === '/v1/sessions') payload = { sessions: [] };
    else if (path === '/v1/conversations') payload = { turns: [] };
    res.writeHead(payload ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload ?? { error: 'not_found' }));
  }).listen(0, '127.0.0.1');
  await once(worker, 'listening');
  t.after(() => { worker.closeAllConnections(); worker.close(); });

  const dir = await mkdtemp(join(tmpdir(), 'manolo-limit-relay-'));
  const config = join(dir, 'relay.json');
  await writeFile(config, JSON.stringify({
    agents: { primary: { url: `http://127.0.0.1:${worker.address().port}`, tokenEnv: 'PRIMARY_TOKEN' } },
    owners: { owner: { agent: 'primary', passwordEnv: 'OWNER_PASSWORD' } }, routes: [], inbox: [],
  }));
  const relay = spawn(process.execPath, [join(REPO_ROOT, 'src/relay.mjs')], {
    cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH, ...RELAY_ENV, MANOLO_RELAY_CONFIG: config, MANOLO_DATA_DIR: dir,
      MANOLO_COOKIE_SECURE: '0', MANOLO_WORK_SESSION_AGENT: 'primary',
      PRIMARY_TOKEN: 't'.repeat(32), OWNER_PASSWORD: PASSWORD, PORT: '0', MANOLO_INTERNAL_PORT: '0',
    },
  });
  let logs = '';
  relay.stdout.on('data', chunk => { logs += chunk; });
  relay.stderr.on('data', chunk => { logs += chunk; });
  t.after(async () => {
    relay.kill('SIGKILL');
    await once(relay, 'close').catch(() => {});
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  let base;
  for (let attempt = 0; attempt < 400; attempt += 1) {
    assert.equal(relay.exitCode, null, logs);
    const port = /web listening on .*:(\d+)/.exec(logs)?.[1];
    if (port) { base = `http://127.0.0.1:${port}`; break; }
    await sleep(25);
  }
  assert.ok(base, `relay did not listen: ${logs}`);

  const list = await (await fetch(`${base}/api/tasks`, { headers: basic })).json();
  const listed = list.active[0];
  assert.equal(listed.title.length, MAX_TASK_TITLE, 'a row title is title-bound');
  assert.equal(listed.blocked.length, MAX_TASK_NOTE, 'a block reason is note-bound');
  assert.equal(listed.progress.length, MAX_TASK_NOTE, 'a list progress line is note-bound');
  assert.equal(listed.outcome.length, MAX_TASK_SUMMARY, 'an outcome is summary-bound');
  assert.equal(listed.failure.length, MAX_TASK_SUMMARY, 'a failure is summary-bound');

  const body = await (await fetch(`${base}/api/tasks/${TASK_ID}`, { headers: basic })).json();
  assert.equal(body.task.input.length, MAX_TASK_INPUT, 'a detail input is input-bound');
  assert.equal(body.task.progress[0].note.length, MAX_TASK_NOTE, 'a detail progress note is note-bound');
});

test('the owner workspace contract serves the same view limits it declares', () => {
  // The delegated read declares its own caps; this is a real module evaluation, so a renamed or re-valued import fails here.
  assert.equal(OWNER_WORKSPACE_LIMITS.title, MAX_TASK_TITLE);
  assert.equal(OWNER_WORKSPACE_LIMITS.input, MAX_TASK_INPUT);
  assert.equal(OWNER_WORKSPACE_LIMITS.note, MAX_TASK_NOTE);
  assert.equal(OWNER_WORKSPACE_LIMITS.summary, MAX_TASK_SUMMARY);
});
