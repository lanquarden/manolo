// The opt-in cases run against a built demo export. Keep the two real-time suites on their own
// runners: their idle windows and response-time assertions must not compete with other browsers.
import { join } from 'node:path';
import { runCommand } from './check.mjs';

const root = join(import.meta.dirname, '..');
export const suites = {
  workspace: [
    { timeout: 120000, files: ['next-workspace'] },
    { timeout: 180000, files: [
      'tasks-hierarchy-browser', 'activity-surfaces', 'task-refusal-browser', 'task-capacity-waiting-browser',
      'task-execution-health-browser', 'task-execution-evidence-browser', 'turn-evidence-browser',
      'execution-detail-unified-browser', 'shared-board-browser', 'shadow-evidence', 'task-plan-browser', 'plan-evidence-browser', 'plan-offer-browser',
      'inbox-body-relay', 'inbox-polish-browser', 'inbox-typed-decisions-browser', 'capabilities-inventory-browser',
    ] },
  ],
  freshness: [{ timeout: 300000, files: ['workspace-freshness-browser'] }],
  evidence: [{ timeout: 300000, files: ['workspace-freshness-evidence'] }],
};

// A skip in the default suite is expected. In this invocation it means CI never exercised the export.
export function passedWithoutSkips(tap) {
  return /^# pass [1-9]\d*$/m.test(tap) && /^# skipped 0$/m.test(tap) && /^# todo 0$/m.test(tap);
}

if (import.meta.main) {
  const suite = process.argv[2];
  if (!Object.hasOwn(suites, suite)) throw new Error(`Expected one of: ${Object.keys(suites).join(', ')}`);
  for (const { timeout, files } of suites[suite]) {
    const result = await runCommand({
      command: [process.execPath, '--test', '--test-reporter=tap', '--test-concurrency=1',
        `--test-timeout=${timeout}`, ...files.map(name => `test/${name}.test.mjs`)],
      env: { MANOLO_NEXT_WORKSPACE_DIR: join(root, 'web/out') }, capture: true,
    });
    if (result.code !== 0) process.exitCode = 1;
    else if (!passedWithoutSkips(result.tap)) {
      console.error(`Missing or skipped browser coverage in ${suite}`);
      process.exitCode = 1;
    }
  }
}
