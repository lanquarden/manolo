// Bridges in the isolated trial driver, not extra capabilities on the personal server.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { startHousehold } from '/household/service.mjs';
import { CostStore, hashToken } from '/cost/store.mjs';
import { normalizePolicy, settledMicros, validateUsage } from '/cost/policy.mjs';

// The scripted provider knows the synthetic token counts before producing a response.
// A real provider needs the gateway's reserve → stream → settle path instead.
const policy = normalizePolicy({ allowedProviders: ['synthetic'], tiers: {
  normal: { provider: 'synthetic', model: 'scripted', maxInputTokens: 4096, maxOutputTokens: 256,
    inputPerMillion: 1, outputPerMillion: 2 },
} });
const ledger = new CostStore('/tmp/trial-cost.sqlite');
const token = randomUUID();
const homeUrl = url => new URL('/?app=manolo.home.start', url).href;
let service;

export async function prepare({ config, dir }) {
  const member = randomUUID();
  service = await startHousehold({ file: '/tmp/house.sqlite', members: { alice: member } });
  writeFileSync(`${dir}/member.json`, JSON.stringify({ url: service.url, token: member }), { mode: 0o600 });
  cpSync('/home-plugin', `${config}/plugins/manolo-home`, { recursive: true });
  cpSync('/household/plugin', `${config}/plugins/household`, { recursive: true });
}

export async function close() {
  ledger.close();
  await service.close();
}

export function meter({ model, usage }) {
  assert.equal(model, policy.tiers.normal.model);
  const counts = validateUsage({ inputTokens: usage.prompt_tokens, outputTokens: usage.completion_tokens });
  const admission = ledger.admit({ tokenHash: hashToken(token), requestedModel: 'manolo-normal',
    inputTokens: counts.inputTokens, requestedMaxTokens: counts.outputTokens, policy, stream: true });
  assert.ok(admission.admitted, admission.message);
  ledger.settleCompleted({ requestId: admission.requestId, usage: counts, usageStatus: 'reported',
    unpriced: false, costMicros: settledMicros(admission.tierConfig, counts) });
}

export async function open({ page, workspace, session, url, device }) {
  if (device === 'desktop') {
    const binding = { person: 'alice', project: workspace, task: session };
    ledger.ensureTask({ ...binding, ceilingMicros: 10_000 });
    ledger.ensureCredential({ ...binding, token, allowedTiers: ['normal'] });
  }
  await page.goto(homeUrl(url));
  await page.locator('[data-home-link="household"]').click();
  if (device === 'desktop') {
    await page.getByLabel('Item', { exact: true }).fill('Bread');
    await page.getByRole('button', { name: 'Add', exact: true }).click();
  }
  await page.getByRole('checkbox', { name: 'Bread' }).waitFor();
  await page.goto(homeUrl(url));
  await page.locator('[data-home-link="coding"][href*="/w/"]').click();
  await page.waitForURL(u => u.pathname.endsWith(`/${session}`));
  console.log(`PASS ${device} Home → shopping → same stock Coding session`);
}

export async function finish({ page, url, dir, base, commit, worktree, validate, restart }) {
  const before = ledger.report(policy).totals;
  assert.ok(before.completed > 0);
  console.log('SYNTHETIC_USAGE', JSON.stringify(before));
  await page.goto(homeUrl(url));
  await page.getByRole('button', { name: 'Keep working' }).click();
  const pending = p => p.locator('[data-task-id]:not([data-task-id=""])').first();
  await pending(page).waitFor();
  const taskId = await pending(page).getAttribute('data-task-id');
  assert.match(taskId, /^[0-9a-f-]{36}$/);
  const phone = await restart();
  await phone.goto(homeUrl(url));
  await pending(phone).waitFor();
  assert.equal(await pending(phone).getAttribute('data-task-id'), taskId);
  await phone.getByRole('button', { name: /Approve/i }).click();
  await phone.getByText(/Checkpoint recorded/).waitFor();
  console.log('PASS one verified checkpoint → Home restart → same pending decision → phone approval');

  // Input comes from the lab operator and Git, never model output or a client-supplied path.
  const target = { taskId, worktree, base, commit, validate, access: { granted: 'yes' },
    review: { requiredPaths: ['double.sh', 'test.sh'] } };
  writeFileSync('/tmp/target.json', JSON.stringify(target));
  execFileSync(process.execPath, ['/review/pipeline.mjs', '--target', '/tmp/target.json', '--output', '/tmp/review'], { stdio: 'inherit' });
  const evidence = JSON.parse(readFileSync('/tmp/review/evidence.json', 'utf8'));
  assert.equal(evidence.commit, commit);
  assert.equal(evidence.base, base);
  assert.equal(evidence.verdict, 'go');
  assert.ok(readFileSync('/tmp/review/draft.md', 'utf8').includes(commit));
  renameSync('/tmp/review/evidence.json', `${dir}/evidence/${taskId}.json`);
  await phone.getByText(/draft\.md/).first().waitFor();
  assert.equal(await phone.locator('[data-evidence-next-action]').innerText(), evidence.nextAllowedAction.replaceAll('_', ' '));
  assert.equal(ledger.report(policy).totals.requests, before.requests);
  console.log('PASS validation → independent exact review → local draft in Home; zero additional inference');
  return phone;
}
