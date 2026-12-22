#!/usr/bin/env node
// Repeatable offline stock Infinitary baseline for R1 comparison. Runs only
// existing repository tests; no network, models, accounts or containers.
import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const testDir = join(root, 'test');
const schedulingFiles = readdirSync(testDir)
  .filter(name => /^infinitary-scheduling.*\.test\.mjs$/.test(name))
  .map(name => `test/${name}`)
  .concat('test/infinitary-preference.test.mjs')
  .sort();

export const scenarios = [
  {
    id: 'family-scheduling',
    r1Row: 'Family scheduling',
    files: schedulingFiles,
    inputs: 'Synthetic #207 masks dm-a=1101 and dm-b=0111, three-home relay/journals over mock AXI',
    coverage: 'Stock-side shortlist 2030-01-12/26, private-mask refusal, owner preference and revocation checks',
  },
  {
    id: 'simple-question',
    r1Row: 'Simple question and shopping',
    files: ['test/infinitary-provider.test.mjs'],
    inputs: 'Deterministic loopback provider: PILOT207 quick question 2+2 and scratch-project read/card witness',
    coverage: 'Provider quick answer and card tool shapes only; stock shopping list is absent',
  },
];

function readSummary(stdout) {
  const count = label => Number(stdout.match(new RegExp(`^# ${label} (\\d+)$`, 'm'))?.[1] ?? NaN);
  const duration = stdout.match(/^# duration_ms ([\d.]+)$/m);
  return {
    tests: count('tests'), pass: count('pass'), fail: count('fail'),
    cancelled: count('cancelled'), skipped: count('skipped'),
    durationMs: duration ? Number(duration[1]) : NaN,
  };
}

const args = process.argv.slice(2);
const outIndex = args.indexOf('--out');
const out = outIndex === -1 ? join(root, '.check/roam/baseline.json') : args[outIndex + 1];
const selected = new Set(args.filter((arg, index) =>
  !arg.startsWith('--') && (outIndex === -1 || index !== outIndex + 1)));
const chosen = scenarios.filter(scenario => !selected.size || selected.has(scenario.id));
const report = {
  generatedAt: new Date().toISOString(),
  node: process.version,
  kind: 'stock-infinitary-offline-r1-baseline',
  scenarios: [],
  limits: [
    'Stock app end-to-end scenarios need the pinned .deb, rootless Podman and GUI enablement; not run here.',
    'Family scheduling checks the synthetic pilot relay/journals over mock AXI, not the stock app or live Telegram.',
    'Shopping, plugin maintenance, small fix, workstation/mobile, longer engineering and stock-app recovery have no matching automated offline scenario here.',
  ],
};
let failed = false;
for (const scenario of chosen) {
  const argv = ['--test', '--test-reporter=tap', ...scenario.files];
  const result = spawnSync(process.execPath, argv, { cwd: root, encoding: 'utf8', maxBuffer: 10_000_000 });
  const counts = readSummary(result.stdout ?? '');
  const ok = result.status === 0 && counts.tests > 0 && counts.fail === 0 && counts.cancelled === 0;
  failed ||= !ok;
  report.scenarios.push({
    id: scenario.id, r1Row: scenario.r1Row, files: scenario.files,
    command: [process.execPath, ...argv].join(' '), inputs: scenario.inputs, coverage: scenario.coverage,
    outcome: { status: ok ? 'pass' : 'fail', exitCode: result.status, ...counts },
  });
  console.error(`${scenario.id}: ${ok ? 'PASS' : 'FAIL'} tests=${counts.tests} pass=${counts.pass} fail=${counts.fail}`);
}
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
console.error(`report: ${out}`);
process.exitCode = failed ? 1 : 0;
