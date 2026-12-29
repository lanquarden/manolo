// One command for the local candidate. No cluster, checkout mutation, accounts or real model endpoints.
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const node = process.execPath;
const root = resolve(import.meta.dirname);
const out = resolve(root, '.check/roam');
const assistant = process.argv.includes('--checked-assistant') ? [] : ['assistant/*.spec.mjs'];
const cases = {
  controls: [node, '--test', 'home/work.spec.mjs', ...assistant, 'household/checks/h1.spec.mjs',
    'cost/gateway.test.mjs', 'memory/adapter.test.mjs', 'updates/harness/updater.test.mjs',
    'test/roam-household.test.mjs'],
  pilot: ['bash', 'pilots/roam/run.sh'],
  question: [node, 'cost/question.mjs'],
  family: ['bash', 'run.sh'],
  engineering: ['bash', 'engineering/run.sh'],
  review: [node, 'review/proof.mjs'],
  workstation: ['bash', 'workstation/run.sh'],
  identity: ['bash', 'identity/run.sh'],
  updates: ['bash', 'updates/harness/run.sh'],
};
const names = process.argv.slice(2).filter(name => name !== '--checked-assistant');
const selected = names.length ? names : Object.keys(cases);
if (selected.some(key => !Object.hasOwn(cases, key))) {
  console.error(`Usage: npm run roam -- [${Object.keys(cases).join(' ')}]`);
  process.exit(2);
}
mkdirSync(out, { recursive: true, mode: 0o700 });
const runs = [];
for (const name of selected) {
  const [cmd, ...args] = cases[name];
  console.log(`\n→ ${name}`);
  const start = performance.now();
  const result = spawnSync(cmd, args, { cwd: root, encoding: 'utf8', timeout: 360_000, maxBuffer: 8 * 1024 * 1024 });
  const elapsedMs = Math.round(performance.now() - start);
  const accepted = result.status === 0;
  const output = [result.stdout, result.stderr, result.error?.message].filter(Boolean).join('\n');
  const lines = output.trim().split('\n');
  const usage = lines.find(line => line.startsWith('SYNTHETIC_USAGE '));
  const noProvider = ['pilot', 'family', 'review'].includes(name);
  const run = { name, accepted, elapsedMs, exit: result.status, signal: result.signal,
    syntheticUsage: usage ? JSON.parse(usage.slice('SYNTHETIC_USAGE '.length)) : noProvider ? { requests: 0 } : null };
  runs.push(run);
  // Keep each requested attempt. Never persist full browser logs or sign-in links.
  writeFileSync(`${out}/latest.json`, JSON.stringify({ node: process.version, runs }, null, 2) + '\n');
  const evidence = lines.filter(line => /^(PASS|SYNTHETIC_USAGE|ℹ |# (pass|fail)|.+: PASS tests=)/.test(line));
  console.log((accepted ? evidence : lines.slice(-24)).join('\n'));
  console.log(`${accepted ? 'PASS' : 'FAIL'} ${name} (${elapsedMs} ms)`);
  if (!accepted) process.exitCode = 1;
}
console.log(`\n${runs.filter(r => r.accepted).length}/${runs.length} commands passed · .check/roam/latest.json`);
