import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ci = process.argv.includes('--ci');
const node = process.execPath;
const steps = [
  ['docs', node, 'scripts/check-docs.mjs'],
  ['sign-in', node, '--test', 'gateway/*.test.mjs', 'runtime/*.test.mjs', 'test/entrypoint.test.mjs'],
  ['orbit browser', node, 'assets/brand/orbit/browser.mjs'],
  ['card selection browser', node, 'assistant/reports.browser.mjs'],
  ['task form browser', node, 'assistant/task-form.browser.mjs'],
  ['clipboard browser', node, '--test', 'assistant/clipboard.browser.mjs'],
  ['capabilities', node, '--test', 'updates/*.test.mjs', 'decisions/*.test.mjs'],
  ['helm', 'bash', 'helm/test.sh'],
  ['roam', node, 'trial.mjs', ...ci ? ['controls', 'question'] : []],
];
const failed = [];
for (const [label, command, ...args] of steps) {
  console.log(`\n→ ${label}: ${command} ${args.join(' ')}`);
  const result = spawnSync(command, args, {
    cwd: fileURLToPath(new URL('../', import.meta.url)), stdio: 'inherit',
  });
  if (result.error) console.error(result.error.message);
  if (result.status !== 0) failed.push(label);
}
console.log(failed.length ? `Failed: ${failed.join(', ')}` : `Passed: ${steps.map(([label]) => label).join(', ')}`);
if (failed.length) process.exitCode = 1;
