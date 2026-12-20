import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { STEPS, exitCode, runChecks, skippedAlthoughInstalled, summarize } from '../scripts/check.mjs';
import { passedWithoutSkips, suites } from '../scripts/check-workspace.mjs';

// The check command's own behaviour: independent steps, an explicit skip for a missing prerequisite, a summary that names
// every step, and one exit signal. The step list is injected here so these cases do not run the real suite; the last case
// pins the shipped list itself, which is what CI runs.
const repoRoot = join(import.meta.dirname, '..');

const step = (name, run, extra = {}) => ({ name, summary: name, command: [process.execPath, '--version'], run, ...extra });
const pass = async () => ({ code: 0 });
const fail = message => async () => ({ code: 1, output: `first line\n${message}\n` });
const quietLog = () => {};

test('two independent failures in one run are both reported, and the step after them still runs', async () => {
  const order = [];
  const results = await runChecks([
    step('one', async () => { order.push('one'); return { code: 1, output: 'docs/README.md:3: missing-file: gone.md does not exist' }; }),
    step('two', async () => { order.push('two'); return { code: 0 }; }),
    step('three', () => { order.push('three'); return fail('AssertionError: expected 1 to equal 2')(); }),
  ], { log: quietLog });
  assert.deepEqual(order, ['one', 'two', 'three'], 'a failure never cancels a later step');
  assert.deepEqual(results.map(result => result.outcome), ['failed', 'ok', 'failed']);

  const report = summarize(results);
  assert.match(report, /FAILED\s+one/);
  assert.match(report, /ok\s+two/);
  assert.match(report, /FAILED\s+three/);
  assert.match(report, /2 step\(s\) failed/);
  // Each failure keeps the tail of its own output, so the summary says what broke and not just who broke.
  assert.match(report, /missing-file: gone\.md does not exist/);
  assert.match(report, /AssertionError: expected 1 to equal 2/);
});

test('a missing prerequisite is reported as skipped with the command that provides it, and is not a failure by itself', async () => {
  const ran = [];
  const results = await runChecks([
    step('lint', async () => { ran.push('lint'); return { code: 0 }; }, { prerequisite: { path: 'web/node_modules-does-not-exist', command: 'npm --prefix web ci' } }),
    step('docs', async () => { ran.push('docs'); return { code: 0 }; }),
  ], { log: quietLog });
  assert.deepEqual(ran, ['docs'], 'the skipped step does not run');
  assert.equal(results[0].outcome, 'skipped');
  assert.match(results[0].reason, /needs web\/node_modules-does-not-exist; run `npm --prefix web ci` first/);
  const report = summarize(results);
  assert.match(report, /SKIPPED\s+lint/);
  assert.match(report, /1 step\(s\) skipped for a missing prerequisite; this run did not verify them/);
});

test('strict mode turns the same skip into a failure, which is how CI refuses a green run that verified nothing', async () => {
  const results = await runChecks([
    step('lint', pass, { prerequisite: { path: 'web/node_modules-does-not-exist', command: 'npm --prefix web ci' } }),
  ], { strict: true, log: quietLog });
  assert.equal(results[0].outcome, 'skipped');
  const report = summarize(results, true);
  assert.match(report, /--strict counts as a failure/);
});

test('an unknown step name is refused instead of silently running everything', async () => {
  await assert.rejects(() => runChecks([step('docs', pass)], { only: ['docs', 'web-lint2'], log: quietLog }), /Unknown step\(s\): web-lint2\. Known steps: docs\./);
});

test('an empty --only is refused instead of reporting a clean run with no checks', async () => {
  await assert.rejects(() => runChecks([step('docs', pass)], { only: [], log: quietLog }), /--only needs at least one step name/);
  await assert.rejects(() => runChecks([], { log: quietLog }), /No checks were selected/);
  for (const args of [['--only', ''], ['--only='], ['--only', ' , ']]) {
    const result = spawnSync(process.execPath, [join(repoRoot, 'scripts/check.mjs'), ...args], { encoding: 'utf8' });
    assert.equal(result.status, 1, `${args.join(' ')} must not pass`);
    assert.match(result.stderr, /--only needs at least one step name/);
  }
});

test('a required check skipped for a missing prerequisite is not a success in strict mode', async () => {
  const results = await runChecks([
    step('web', pass, { prerequisite: { path: 'web/node_modules-does-not-exist', command: 'npm --prefix web ci' } }),
  ], { strict: true, log: quietLog });
  assert.equal(results[0].outcome, 'skipped');
  assert.equal(exitCode(results, true), 1, 'CI runs --strict, so a prerequisite that did not run cannot pass');
  assert.equal(exitCode(results, false), 0, 'the local run names the gap instead of pretending it passed');
});

test('--only keeps the requested steps in their declared order', async () => {
  const results = await runChecks([step('a', pass), step('b', pass), step('c', pass)], { only: ['c', 'a'], log: quietLog });
  assert.deepEqual(results.map(result => result.step.name), ['a', 'c']);
});

test('the shipped step list is the list CI runs: docs, the suite with its guards, the prompt budget, then the web workspace', () => {
  assert.deepEqual(STEPS.map(entry => entry.name), ['docs', 'tests', 'budget', 'web-lint', 'web-typecheck', 'web-export']);
  const budget = STEPS.find(entry => entry.name === 'budget');
  assert.deepEqual(budget.command, [process.execPath, 'scripts/check-prompt-budget.mjs']);
  const tests = STEPS.find(entry => entry.name === 'tests');
  // The flags the CI job has always used, now the same ones `npm run check` uses.
  for (const flag of ['--test-timeout=120000', '--test-force-exit', '--test-reporter=tap']) assert.ok(tests.command.includes(flag), flag);
  assert.equal(typeof tests.run, 'function', 'the suite step keeps the browser guards');
  for (const name of ['web-lint', 'web-typecheck', 'web-export']) {
    const web = STEPS.find(entry => entry.name === name);
    assert.equal(web.command[0], 'npm');
    assert.deepEqual(web.command.slice(1, 3), ['--prefix', 'web']);
    assert.equal(web.prerequisite?.path, 'web/node_modules');
  }
});

test('the command exits nonzero on a real failure and lists the steps', () => {
  const listed = spawnSync(process.execPath, [join(repoRoot, 'scripts/check.mjs'), '--list'], { encoding: 'utf8' });
  assert.equal(listed.status, 0);
  for (const name of ['docs', 'tests', 'budget', 'web-lint', 'web-typecheck', 'web-export']) assert.match(listed.stdout, new RegExp(`^${name}`, 'm'));

  const unknown = spawnSync(process.execPath, [join(repoRoot, 'scripts/check.mjs'), '--only', 'nope'], { encoding: 'utf8' });
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /Unknown step\(s\): nope/);

  // The docs step on its own, through the CLI: exit 0 on this checkout, which is the same call `npm run check` makes.
  const docs = spawnSync(process.execPath, [join(repoRoot, 'scripts/check.mjs'), '--only', 'docs'], { encoding: 'utf8' });
  assert.equal(docs.status, 0, docs.stdout + docs.stderr);
  assert.match(docs.stdout, /docs ok:/);
  assert.match(docs.stdout, /all steps passed\./);
});

test('the suite streams each line once and retains the same TAP for the skip guard', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-check-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { runChecks, STEPS } from './scripts/check.mjs';
    const suite = STEPS.find(step => step.name === 'tests');
    await runChecks([{ ...suite, command: [process.execPath, '-e', 'console.log("TAP version 13")'] }]);
  `], { cwd: repoRoot, env: { ...process.env, RUNNER_TEMP: dir, CHROMIUM_BIN: process.execPath }, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(await readFile(join(dir, 'tests.tap'), 'utf8'), 'TAP version 13\n');
  assert.deepEqual(result.stdout.match(/^TAP version 13$/gm), ['TAP version 13']);
});

test('the browser-skip guard fails only the skip that means nothing was rendered', () => {
  const tap = 'ok 1 - a workspace case # SKIP chromium unavailable\nok 2 - another\n';
  assert.equal(skippedAlthoughInstalled(tap, true), true, 'a skip with Chrome installed is a failure');
  assert.equal(skippedAlthoughInstalled(tap, false), false, 'a skip with no Chrome is the documented gap');
  assert.equal(skippedAlthoughInstalled('ok 1 - a workspace case # SKIP opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export', true), false, 'an opt-in skip is not a browser failure');
});

test('each opt-in export test belongs to exactly one browser suite', async () => {
  const tests = join(repoRoot, 'test');
  const expected = [];
  for (const file of await readdir(tests)) {
    if (!file.endsWith('.test.mjs') || file === 'check-command.test.mjs') continue;
    const source = await readFile(join(tests, file), 'utf8');
    if (source.includes('opt-in: set MANOLO_NEXT_WORKSPACE_DIR')) expected.push(file);
  }
  const scheduled = Object.values(suites).flat().flatMap(group => group.files.map(name => name + '.test.mjs'));
  assert.deepEqual(scheduled.sort(), expected.sort());
});

test('the built workspace cannot pass on a missing, empty or partially skipped test report', () => {
  const summary = '# pass 1\n# skipped 0\n# todo 0\n';
  assert.ok(passedWithoutSkips(summary));
  for (const report of ['', summary.replace('pass 1', 'pass 0'), summary.replace('skipped 0', 'skipped 1'),
    summary.replace('todo 0', 'todo 1')]) assert.equal(passedWithoutSkips(report), false);
});

test('CI runs this command, so the local list and the workflow cannot drift apart', async () => {
  const workflow = await readFile(join(repoRoot, '.github/workflows/ci.yaml'), 'utf8');
  assert.match(workflow, /- name: Run the check list\n\s+if: matrix\.suite == 'strict'\n\s+run: npm run check -- --strict/, 'the strict matrix job runs the check list');
  // The suite command, its TAP reporter and its guards live in the step list now; a workflow that re-inlined them would be
  // a second list. The browser-evidence steps below it are separate opt-in cases and keep their own invocations.
  assert.equal(/--test-reporter=tap/.test(workflow), false, 'the suite command is not duplicated in the workflow');
  assert.equal(/--test-force-exit/.test(workflow), false, 'the suite flags are not duplicated in the workflow');
  assert.equal(/npm --prefix web run (lint|typecheck)/.test(workflow), false, 'the web checks are not duplicated in the workflow');
  // Signed-format compatibility remains covered by the PR matrix and local packaging tests; publication is retired.
  assert.ok(workflow.includes(`suite: [strict, ${Object.keys(suites).join(', ')}]`));
  assert.match(workflow, /node scripts\/check-workspace\.mjs/);
});

test('CI keeps the PR matrix and unsigned preview without manual publishing', async () => {
  const workflow = await readFile(join(repoRoot, '.github/workflows/ci.yaml'), 'utf8');
  const triggers = workflow.match(/^"on":\n((?:  +[^\n]*\n)+)/m)?.[1];
  assert.ok(triggers, 'workflow event block exists');
  assert.deepEqual([...triggers.matchAll(/^  (\w+):/gm)].map(([, event]) => event), ['pull_request']);

  const job = name => {
    const body = workflow.match(new RegExp(`^  ${name}:\\n((?: {4}[^\\n]*\\n|\\n)*)`, 'm'))?.[1];
    assert.ok(body, `job ${name} exists`);
    return body;
  };
  assert.match(job('test'), /suite: \[strict, workspace, freshness, evidence\]/);
  assert.match(job('test'), /^    if: github\.event_name == 'pull_request'$/m);
  assert.match(job('workspace-preview'), /^    if: github\.event_name == 'pull_request'$/m);
  assert.match(job('workspace-preview'), /^    needs: test$/m);
  assert.match(job('workspace-preview'), /Build the unsigned Next workspace artifact/);
  assert.match(job('workspace-preview'), /node tools\/workspace-artifact\.mjs build "\$GITHUB_SHA" --next web\/out/);
  assert.match(job('workspace-preview'), /uses: actions\/upload-artifact@/);
  assert.match(job('workspace-preview'), /name: workspace-next-preview-\$\{\{ github\.sha \}\}/);
  assert.doesNotMatch(workflow, /workflow_dispatch|MANOLO_WORKSPACE_SIGNING_KEY|packages: write|docker push/);
  assert.match(workflow, /Pack the packaged export into a next-v2 artifact/);
});
