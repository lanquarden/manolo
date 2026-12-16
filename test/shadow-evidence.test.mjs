import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { workspaceChromium } from '../fixtures/workspace-chromium.mjs';
import { AGENT, PASSWORD, PRIMARY_TOKEN, basic, builtDir, launchWorker, scopeOf, startRelay } from '../fixtures/workspace-freshness.mjs';
import { composition } from '../pilots/shadow/observer.mjs';
import { labels } from '../pilots/shadow/labels.mjs';
import { renderEvidence, writeEvidence } from '../pilots/shadow/evidence.mjs';
import { MAX_INBOX_BODY_BYTES } from '../src/inbox-body.mjs';
import { openTaskStore } from '../src/task-store.mjs';

// Synthetic stand-in for the live runner's typed result. No provider or pre-existing snapshot.
const hidden = 'PRIVATE-[input](https://example.invalid)';
const row = {
  scenario: 1, caller: 'author', options: ['implement', 'document'], label: 'implement',
  contract: 'suggest-blueprint', version: 1, servedFingerprint: composition('author', '').fingerprint.id,
  source: 'opencode-go', model: 'deepseek-v4.1-flash', timeoutMs: 30000,
  outcome: 'answered', value: 'implement', reason: 'choice', latencyMs: 12.5,
  usage: { input: 20, output: 3, cacheRead: 4, cacheWrite: 0, totalTokens: 27, private: hidden },
  additionalUsd: 0.000004812, input: hidden, reply: hidden, error: hidden,
};
const reader = {
  ...row, scenario: 2, caller: 'reader', options: ['document'], label: null, servedFingerprint: composition('reader', '').fingerprint.id,
  outcome: 'abstained', value: 'abstain', reason: 'explicit', usage: null, additionalUsd: null,
};
const report = {
  kind: 'live-synthetic', decision: 'no-go', byCaller: { author: { total: 999, text: hidden } },
  evidence: labels.flatMap(({ author, reader: expected }, i) => [
    { ...row, scenario: 2 * i + 1, label: author },
    { ...reader, scenario: 2 * i + 2, label: expected, ...(i === 1 && { outcome: 'failed', reason: 'incomplete' }) },
  ]),
};

async function temporary(t) {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-shadow-evidence-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

test('shadow snapshot uses only typed observations and counts default fallback separately by caller', () => {
  const body = renderEvidence(report);
  assert.doesNotMatch(body, /PRIVATE|999|example.invalid/);
  for (const fact of ['no-go', 'Synthetic inputs', 'live DeepSeek', row.source, row.model, 'not an invoice',
    'author: 12 answered', 'reader: 0 answered, 11 abstained, 1 failed', 'default correct 8/12',
    'suggestion or default correct 4/12', 'Scenario 2', 'Options: document', 'Label: default',
    reader.servedFingerprint, 'abstained', 'explicit', 'failed', 'incomplete', '12.5 ms',
    '27 total', 'Catalog USD: 0.000004812', 'Tokens: unknown', 'Catalog USD: unknown']) {
    assert.ok(body.includes(fact), fact);
  }
  assert.ok(Buffer.byteLength(body) <= MAX_INBOX_BODY_BYTES);
  assert.equal(body.match(/## Scenario /g).length, 24);
});

test('invalid claims fail closed before creating a snapshot, without quoting rejected data', async t => {
  const path = join(await temporary(t), 'invalid.md');
  for (const patch of [
    { scenario: 25 }, { scenario: '1' }, { caller: hidden }, { label: hidden }, { source: hidden },
    { model: hidden }, { timeoutMs: 1 }, { contract: hidden }, { version: 2 }, { options: [hidden] },
    { servedFingerprint: [row.servedFingerprint] }, { servedFingerprint: row.servedFingerprint + '\n' },
    { reason: hidden }, { value: hidden }, { outcome: hidden }, { outcome: 'failed' },
    { ...reader, label: 'implement' }, { ...reader, outcome: 'answered', reason: 'choice', value: 'implement' },
    { latencyMs: -1 }, { usage: { ...row.usage, input: hidden } }, { usage: { ...row.usage, output: 1.5 } },
    { label: 'document' }, { usage: null, additionalUsd: 0 }, { additionalUsd: 0.001 },
    { usage: { ...row.usage, totalTokens: 26 } }, { servedFingerprint: 'ab'.repeat(32) },
    { additionalUsd: Infinity }, { additionalUsd: hidden },
  ]) {
    await assert.rejects(writeEvidence(path, { ...report, evidence: [{ ...row, ...patch }, ...report.evidence.slice(1)] }), /^(TypeError: )?Invalid shadow evidence$/);
  }
  for (const patch of [{ decision: 'go' }, { kind: 'offline-scripted' }, { evidence: [] },
    { evidence: report.evidence.slice(1) }, { evidence: [row, row, ...report.evidence.slice(2)] }, { evidence: Array(25).fill(row) }]) {
    assert.throws(() => renderEvidence({ ...report, ...patch }), /Invalid shadow evidence/);
  }
  await assert.rejects(stat(path), { code: 'ENOENT' });
});

test('snapshot creation is exclusive, private and read-only', async t => {
  const path = join(await temporary(t), 'snapshot.md');
  await writeEvidence(path, report);
  assert.equal((await stat(path)).mode & 0o777, 0o400);
  await symlink(path, `${path}.link`);
  for (const target of [path, `${path}.link`]) {
    await assert.rejects(writeEvidence(target, report), { code: 'EEXIST' });
  }
  assert.equal(await readFile(path, 'utf8'), renderEvidence(report));
});

test('only the owner can inspect the resolved shadow report in the built Inbox', {
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export', timeout: 120_000,
}, async t => {
  const dir = await temporary(t);
  const path = join(dir, 'snapshot.md');
  // Never import a raw Markdown file. Rebuild only the narrow, closed evidence fields.
  const source = process.env.MANOLO_SHADOW_REPORT_FILE;
  const runReport = source ? JSON.parse(await readFile(source, 'utf8')) : report;
  await writeEvidence(path, runReport);
  const markdown = await readFile(path, 'utf8');
  const scope = scopeOf('owner');
  const store = openTaskStore(new DatabaseSync(join(dir, 'harness.sqlite')));
  const task = store.create({ owner: 'owner', agent: AGENT, scope, originTurnId: 'fixture', input: 'Inspect snapshot',
    title: 'Shadow pilot', finishRequired: false, key: 'shadow', now: 1 });
  const claim = store.claim(2);
  const admission = { taskId: task.id, executionId: claim.execution_id, submissionId: 'fixture' };
  store.recordAdmission({ ...admission, now: 3 });
  const { itemId } = store.park({ ...admission, kind: 'report', title: 'Shadow snapshot', body: markdown,
    key: 'report', author: AGENT, now: 4 });
  store.respond(scope, itemId, 'Read only', 5);
  store.db.close();

  const token = 's'.repeat(32);
  const password = 'o'.repeat(32);
  const other = { authorization: `Basic ${Buffer.from(`other:${password}`).toString('base64')}` };
  const worker = launchWorker(t, dir, { owners: ['owner'] });
  const stranger = launchWorker(t, await temporary(t), { agent: 'secondary', token, owners: ['other'] });
  const { base } = await startRelay(t, {
    agents: { primary: await worker.url(), secondary: await stranger.url() },
    owners: { owner: { agent: 'primary', passwordEnv: 'OWNER_PASSWORD' }, other: { agent: 'secondary', passwordEnv: 'OTHER_PASSWORD' } },
    tokens: { primary: PRIMARY_TOKEN, secondary: token }, passwords: { OWNER_PASSWORD: PASSWORD, OTHER_PASSWORD: password },
  });
  const bodyPath = `${base}/api/agent-workspace/v2/inbox/${task.id}/body?item=${itemId}`;
  const response = await fetch(bodyPath, { headers: basic });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).body.markdown, markdown);
  assert.equal((await fetch(bodyPath, { headers: other })).status, 404);

  const { command, run } = await workspaceChromium(t);
  async function visit(headers, selector) {
    await command('Network.setExtraHTTPHeaders', { headers });
    await command('Page.navigate', { url: `${base}/?inbox=task:${itemId}` });
    for (let i = 0; i < 400; i++) {
      if (await run(`Boolean(document.querySelector('#inbox-panel ${selector}'))`)) return;
      await sleep(50);
    }
    assert.fail(`Missing ${selector}`);
  }
  await visit(basic, '[data-reader-item][data-kind="report"] [data-inbox-body]');
  const body = await run(`document.querySelector('#inbox-panel [data-inbox-body]').textContent`);
  for (const fact of ['no-go', ...runReport.evidence.map(r => r.servedFingerprint),
    ...(source ? ['Scenario 24', 'Catalog USD:'] : ['incomplete', 'Catalog USD: unknown'])]) {
    assert.ok(body.includes(fact), fact);
  }
  assert.doesNotMatch(body, /PRIVATE/);
  assert.match(await run(`document.querySelector('#inbox-panel [data-offer-state]').textContent`), /Answered/);
  assert.equal(await run(`document.querySelectorAll('#inbox-panel :is(form, textarea, [data-choice-group="true"], [data-decision-bar="true"])').length`), 0);
  await visit(other, '[data-inbox-missing]');
  assert.equal(await run(`document.querySelectorAll('#inbox-panel [data-reader-item]').length`), 0);
  assert.ok(!(await run(`document.querySelector('#inbox-panel').textContent`)).includes(runReport.evidence[0].servedFingerprint));
});
