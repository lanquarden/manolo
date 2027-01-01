// Offline refusal only. A changed negative control needs review, never promotion.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { emptyWindow, projectWindow } from '../../assistant/kurowire/managed/lead-window.ts';

function cumulativePins() {
  const view = { messages: [], entries: [], contributions: [] };
  const model = { contextWindow: 1100, maxTokens: 100 };
  let cursor = emptyWindow();
  for (let id = 1; id <= 14; id++) {
    const message = { role: 'user', content: id === 14 ? 'continue' : 'x'.repeat(300) };
    view.entries.push({ id });
    view.messages.push(message);
    view.contributions.push([message]);
    const plan = projectWindow(view, view.messages, id, cursor, { inputs: [id] }, model);
    assert.equal(plan.overflow, id >= 13);
    assert.equal(plan.state.inputs.length, id);
    cursor = plan.state;
  }
  return { usableEstimate: 1000, firstOverflow: 13, shortFollowUpBlocked: true };
}

const report = { schema: 1, ready: false, status: 'unverified', evidence: {} };
process.exitCode = 1;
try {
  report.evidence.cumulativePins = cumulativePins();
  const trial = spawnSync(process.execPath, [
    '--import', '@earendil-works/pi-roam/v1/testing/register', 'test/lead-window/run.mjs', '--negative',
  ], { encoding: 'utf8', timeout: 125000 });
  assert.equal(trial.status, 0);
  assert.ok(trial.stdout.split('\n').includes('NEGATIVE independent-route-leak stock-denied-after-inventory-loss'));
  report.evidence.independentRoute = { retiredAssistantOutputSent: true };
  report.evidence.inventoryLoss = { stockDenied: true, enrolledDenied: true };
  report.unsupported = ['all-route-veto', 'bounded-pin-recovery', 'stock-isolation'];
  report.status = 'blocked';
  process.exitCode = 2;
} catch {
  report.reason = 'negative-proof-incomplete';
} finally {
  console.log(JSON.stringify(report));
}
