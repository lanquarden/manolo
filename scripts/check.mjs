// The one list of checks. `npm run check` runs it, and CI runs the same command, so a check cannot exist in one place and
// be missing from the other.
//
// The steps are independent on purpose: a failing step does not cancel the ones after it, so one run reports every
// failure it can reach instead of only the first. A step whose prerequisite is absent (the web workspace has no
// installed dependencies) is reported as SKIPPED with the command that would provide it - and `--strict`, which CI uses,
// makes a skip a failure so a missing prerequisite cannot pass as a green run.
//
// Usage:
//   node scripts/check.mjs                 all steps
//   node scripts/check.mjs --list          the steps and their commands
//   node scripts/check.mjs --only docs,tests
//   node scripts/check.mjs --strict        a skipped prerequisite fails
//
// The TAP log of the `tests` step goes to $RUNNER_TEMP/tests.tap when CI sets it, and to `.check/tests.tap` otherwise.
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
// The same flags CI has always used: a hung test fails by name after two minutes, a file whose last test already reported
// but whose event loop is still held open ends instead of going silent, and the reporter is TAP because the browser-skip
// guard reads it.
const TEST_FLAGS = ['--test-timeout=120000', '--test-force-exit', '--test-reporter=tap'];
const BROWSER_SKIP = /# SKIP.*chromium unavailable/;
const TAIL = 40;

// The browser-skip guard as a predicate, so it can be proven without a machine that has no Chrome: a TAP that reports a
// workspace test skipped for "chromium unavailable" while the binary resolves is a failure, because that is the shape of a
// green run in which nothing was rendered.
export const skippedAlthoughInstalled = (tap, available) => available && BROWSER_SKIP.test(tap);

const tapPath = () => {
  const dir = process.env.RUNNER_TEMP ? process.env.RUNNER_TEMP : join(root, '.check');
  return { dir, file: join(dir, 'tests.tap') };
};

async function resolves(command) {
  if (!command) return false;
  if (command.includes('/')) {
    try {
      await access(command, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }
  return new Promise(done => {
    const child = spawn('sh', ['-c', 'command -v "$0"', command], { stdio: 'ignore' });
    child.on('error', () => done(false));
    child.on('close', code => done(code === 0));
  });
}

// The browser the workspace tests drive. `mise` provides it through CHROMIUM_BIN; a machine without it runs the suite with
// the browser cases skipped, which this reports as a gap rather than a failure - except in strict mode, where that same
// skip would let a green run mean nothing was rendered.
async function browserGuard(strict, log) {
  const binary = process.env.CHROMIUM_BIN;
  const available = await resolves(binary);
  if (available) return { ok: true };
  const reason = binary ? `CHROMIUM_BIN does not resolve (${binary})` : 'CHROMIUM_BIN is unset';
  if (strict) return { ok: false, message: `${reason}, so every browser test would skip` };
  log(`warning: ${reason}; the workspace tests will skip their browser cases\n`);
  return { ok: true };
}

// One command, streamed as it runs, and optionally written whole to a log file - the tests step's TAP, which the guards
// re-read so the check and the human see the same bytes. The full text is kept only for a sink; the in-memory copy that a
// failure summary reads is a bounded tail, because a TAP run is 300 KB and the summary wants its last lines.
function runCommand({ command, env, sink }, log) {
  return new Promise(resolve => {
    const child = spawn(command[0], command.slice(1), { cwd: root, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let full = '';
    const kept = [];
    const onData = error => chunk => {
      const text = chunk.toString('utf8');
      if (sink !== undefined) full += text;
      kept.push(text);
      if (kept.join('').length > 16_384) kept.splice(0, Math.max(1, kept.length - 8));
      if (error) process.stderr.write(text); else process.stdout.write(text);
      log?.(text, error);
    };
    child.stdout.on('data', onData(false));
    child.stderr.on('data', onData(true));
    child.on('error', error => resolve({ code: 1, output: error.message, tap: '' }));
    child.on('close', async code => {
      // Awaited: the guards read this file immediately after this step returns, and a stale log from an earlier run would
      // be exactly the wrong answer.
      if (sink !== undefined) await writeFile(sink, full).catch(() => {});
      resolve({ code: code ?? 1, tap: full, output: kept.join('') });
    });
  });
}

// The suite, plus the two guards that make its result mean something: the binary the browser tests need, and the skip
// they emit when it is missing.
async function runTests(step, log, strict) {
  const guard = await browserGuard(strict, log);
  if (!guard.ok) return { code: 1, output: guard.message };
  const { dir, file } = tapPath();
  await mkdir(dir, { recursive: true });
  const result = await runCommand({ ...step, sink: file }, log);
  // The whole log, from the file, not the bounded tail `runCommand` keeps: both the skip guard and the failure list have to
  // see the beginning of a 300 KB run, and the lines they look for are nowhere near its end.
  const tap = await readFile(file, 'utf8').catch(() => result.tap);
  if (skippedAlthoughInstalled(tap, await resolves(process.env.CHROMIUM_BIN))) {
    return { code: 1, output: `${result.output ?? ''}\na workspace test skipped although Chrome is installed` };
  }
  if (result.code === 0) return result;
  // A failing suite is summarised by the tests that failed, not by its last lines, which are always the totals.
  const failed = tap.split('\n').filter(line => line.startsWith('not ok'));
  return { ...result, output: failed.length > 0 ? failed.join('\n') : result.output };
}

const missing = async path => {
  try {
    await access(join(root, path));
    return false;
  } catch {
    return true;
  }
};

// The steps, in the order a reader wants them: the documentation contract first, then the suite, then the workspace build.
export const STEPS = [
  {
    name: 'docs',
    summary: 'the documentation index, its links and headings, and the shipped-table evidence',
    command: [process.execPath, 'scripts/check-docs.mjs'],
  },
  {
    name: 'tests',
    summary: 'the whole node:test suite, with the browser-binary and browser-skip guards',
    command: [process.execPath, '--test', ...TEST_FLAGS],
    run: runTests,
  },
  {
    name: 'budget',
    summary: 'the offline prompt budget report: the window, reserve, promised history, instructions, tools and trim target of every composition',
    command: [process.execPath, 'scripts/check-prompt-budget.mjs'],
  },
  {
    name: 'web-lint',
    summary: 'the Next.js workspace lint',
    command: ['npm', '--prefix', 'web', 'run', 'lint'],
    prerequisite: { path: 'web/node_modules', command: 'npm --prefix web ci' },
  },
  {
    name: 'web-typecheck',
    summary: 'the Next.js workspace typecheck',
    command: ['npm', '--prefix', 'web', 'run', 'typecheck'],
    env: { NEXT_TELEMETRY_DISABLED: '1' },
    prerequisite: { path: 'web/node_modules', command: 'npm --prefix web ci' },
  },
  {
    name: 'web-export',
    summary: 'the Next.js static export, and the checker that it addresses nothing outside its namespace',
    command: ['npm', '--prefix', 'web', 'run', 'build'],
    env: { NEXT_TELEMETRY_DISABLED: '1' },
    prerequisite: { path: 'web/node_modules', command: 'npm --prefix web ci' },
  },
];

function parseArgs(argv) {
  const options = { only: undefined, list: false, strict: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--list') options.list = true;
    else if (argument === '--strict') options.strict = true;
    else if (argument === '--only') options.only = stepNames(argv[++index]);
    else if (argument.startsWith('--only=')) options.only = stepNames(argument.slice('--only='.length));
    else throw new Error(`Unknown argument ${argument}. Try --list.`);
  }
  return options;
}

// `--only` selects the steps to run; an empty selection would report "all steps passed" after running nothing, so it is
// refused here rather than becoming a green run with no evidence.
function stepNames(value) {
  const names = (value ?? '').split(',').map(name => name.trim()).filter(Boolean);
  if (names.length === 0) throw new Error('--only needs at least one step name, for example --only docs,tests.');
  return names;
}

// Whether a run is green: any failed step, or - under `--strict`, which CI uses - any step skipped for a missing
// prerequisite. A required check that did not run cannot pass by being absent.
export const exitCode = (results, strict = false) =>
  results.some(result => result.outcome === 'failed') || (strict && results.some(result => result.outcome === 'skipped')) ? 1 : 0;

/**
 * Run the steps and return one result per step. `steps` is injectable so the runner's own behaviour - independent
 * failures, skipped prerequisites, the summary - is tested without running the real suite.
 */
export async function runChecks(steps = STEPS, { only, strict = false, log = () => {} } = {}) {
  if (only !== undefined) {
    if (only.length === 0) throw new Error('--only needs at least one step name, for example --only docs,tests.');
    const unknown = only.filter(name => !steps.some(step => step.name === name));
    if (unknown.length > 0) throw new Error(`Unknown step(s): ${unknown.join(', ')}. Known steps: ${steps.map(step => step.name).join(', ')}.`);
  }
  const selected = only === undefined ? steps : steps.filter(step => only.includes(step.name));
  if (selected.length === 0) throw new Error('No checks were selected, so a green result would prove nothing.');
  const results = [];
  for (const step of selected) {
    const started = Date.now();
    if (step.prerequisite && await missing(step.prerequisite.path)) {
      const reason = `needs ${step.prerequisite.path}; run \`${step.prerequisite.command}\` first`;
      process.stdout.write(`\n== ${step.name}: SKIPPED (${reason})\n`);
      results.push({ step, outcome: 'skipped', reason });
      continue;
    }
    process.stdout.write(`\n== ${step.name}: ${step.summary}\n   $ ${step.command.join(' ')}\n\n`);
    const result = step.run ? await step.run(step, process.stdout.write.bind(process.stdout), strict) : await runCommand(step);
    const seconds = (Date.now() - started) / 1000;
    if (result.code === 0) {
      results.push({ step, outcome: 'ok', seconds });
      continue;
    }
    // The failure keeps its own tail: the whole suite's TAP is 300 KB, and the 40 lines that name the failure are what a
    // reader and a CI annotation need.
    const tail = (result.output ?? '').trimEnd().split('\n').slice(-TAIL).join('\n');
    results.push({ step, outcome: 'failed', code: result.code, seconds, tail });
  }
  return results;
}

export function summarize(results, strict = false) {
  const failures = results.filter(result => result.outcome === 'failed');
  const skipped = results.filter(result => result.outcome === 'skipped');
  const lines = ['', '— checks —'];
  for (const result of results) {
    const seconds = result.seconds === undefined ? '' : ` (${result.seconds.toFixed(1)}s)`;
    const label = result.outcome === 'ok' ? 'ok     ' : result.outcome === 'failed' ? 'FAILED ' : 'SKIPPED';
    lines.push(`${label} ${result.step.name}${seconds}${result.reason ? ` - ${result.reason}` : ''}`);
    if (result.tail) lines.push(...result.tail.split('\n').map(line => `  | ${line}`));
  }
  if (failures.length > 0) lines.push('', `${failures.length} step(s) failed${skipped.length > 0 ? `, ${skipped.length} skipped` : ''}. Independent steps still ran; fix every failure above before re-running.`);
  else if (skipped.length > 0) lines.push('', `${skipped.length} step(s) skipped for a missing prerequisite${strict ? ', which --strict counts as a failure' : '; this run did not verify them'}.`);
  else lines.push('', 'all steps passed.');
  return lines.join('\n');
}

async function main(argv) {
  const options = parseArgs(argv);
  if (options.list) {
    for (const step of STEPS) {
      process.stdout.write(`${step.name.padEnd(14)} ${step.command.join(' ')}\n${' '.repeat(15)}${step.summary}${step.prerequisite ? `\n${' '.repeat(15)}needs ${step.prerequisite.path}; run \`${step.prerequisite.command}\`` : ''}\n`);
    }
    return 0;
  }
  const results = await runChecks(STEPS, { only: options.only, strict: options.strict });
  process.stdout.write(`${summarize(results, options.strict)}\n`);
  return exitCode(results, options.strict);
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
