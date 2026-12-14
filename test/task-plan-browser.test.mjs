import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { workspaceChromium } from '../fixtures/workspace-chromium.mjs';
import { AGENT, basic, builtDir, launchWorker, scopeOf, startRelay } from '../fixtures/workspace-freshness.mjs';
import { openTaskStore } from '../src/task-store.mjs';

const WIDE = { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false };
const T0 = 1_700_000_000_000;
const BASE_SHA = '0'.repeat(40);
const COMMIT_1 = '1'.repeat(40);
const COMMIT_2 = '2'.repeat(40);
const REPO = 'lanquarden/manolo';

function makeCatalog() {
  return {
    blueprints: {
      impl: {
        description: 'Implement a scoped slice',
        instructions: 'Implement cleanly.',
        tools: ['read', 'write', 'edit', 'bash', 'report_progress', 'post_inbox', 'finish'],
        repository: { remote: REPO, base: 'main' },
        profile: 'standard',
      },
      review: {
        description: 'Review an immutable commit handoff',
        instructions: 'Review the exact commit.',
        tools: ['read', 'bash', 'report_progress', 'post_inbox', 'finish'],
        repository: { remote: REPO, base: 'main' },
        profile: 'deep',
      },
      integrate: {
        description: 'Integrate verified slices',
        instructions: 'Integrate verified slices.',
        tools: ['read', 'bash', 'report_progress', 'post_inbox', 'finish'],
        profile: 'standard',
      },
    },
    profiles: {
      standard: { id: 'standard', description: 'Standard profile', provider: 'manolo-plan-test', model: 'plan-model', thinkingLevel: 'medium' },
      deep: { id: 'deep', description: 'Deep review profile', provider: 'manolo-plan-test', model: 'plan-review', thinkingLevel: 'high' },
    },
  };
}

function seed(dir) {
  const store = openTaskStore(new DatabaseSync(join(dir, 'harness.sqlite')));
  const scope = scopeOf('owner');
  const catalog = makeCatalog();

  const plan = store.filePlan(scope, {
    board: 'private/plan',
    idempotencyKey: 'browser-plan-1',
    tasks: [
      { key: 'impl-1', blueprint: 'impl', assignment: 'Implement slice 1' },
      { key: 'impl-2', blueprint: 'impl', assignment: 'Implement slice 2' },
      { key: 'review-1', blueprint: 'review', assignment: 'Review slice 1', needs: ['impl-1'], inputs: { reviewOf: 'impl-1.handoff' } },
      { key: 'review-2', blueprint: 'review', assignment: 'Review slice 2', needs: ['impl-2'], inputs: { reviewOf: 'impl-2.handoff' } },
      {
        key: 'integration',
        blueprint: 'integrate',
        assignment: 'Integrate verified slices',
        needs: ['review-1', 'review-2'],
        requires: {
          'review-1.verdict': ['go', 'go_with_nits'],
          'review-2.verdict': ['go', 'go_with_nits'],
        },
      },
    ],
  }, {
    catalog,
    owner: 'owner',
    agent: 'pilot:user:owner',
    originTurnId: 'turn-plan-browser',
    access: { authorized: true, principal: 'pilot:user:owner', board: 'private/plan', canPost: true, canLabel: true },
    consent: { granted: true, grantedBy: 'pilot:user:owner', board: 'private/plan' },
    identities: { agents: ['pilot:user:owner'], actors: ['pilot:user:owner'] },
    now: T0,
  });

  const finishById = (taskId, { evidence, verdict, now }) => {
    const claimed = store.claim(now);
    assert.equal(claimed.id, taskId);
    store.recordAdmission({ taskId, executionId: claimed.execution_id, submissionId: `sub-${taskId}`, now: now + 1 });
    store.acceptFinish({
      taskId,
      executionId: claimed.execution_id,
      submissionId: `sub-${taskId}`,
      summary: `Completed ${taskId}`,
      ...(evidence && { evidence }),
      ...(verdict && { verdict }),
      key: `fin-${taskId}`,
      now: now + 2,
    });
    store.settle({
      taskId,
      executionId: claimed.execution_id,
      submissionId: `sub-${taskId}`,
      outcome: 'done',
      summary: `Settled ${taskId}`,
      key: `set-${taskId}`,
      now: now + 3,
    });
  };

  finishById(plan.steps[0].taskId, { evidence: { repository: REPO, base: BASE_SHA, commit: COMMIT_1 }, now: T0 + 10 });
  finishById(plan.steps[1].taskId, { evidence: { repository: REPO, base: BASE_SHA, commit: COMMIT_2 }, now: T0 + 20 });
  finishById(plan.steps[2].taskId, { verdict: 'go', now: T0 + 30 });
  finishById(plan.steps[3].taskId, { verdict: 'no_go', now: T0 + 40 });

  const standalone = store.create({
    owner: 'owner',
    agent: AGENT,
    scope,
    originTurnId: 'turn-legacy',
    title: 'Legacy standalone task',
    input: 'Run a standalone check without a Blueprint or plan.',
    finishRequired: false,
    key: 'legacy-standalone-1',
    now: T0 + 50,
  });

  return {
    planId: plan.planId,
    integrationId: plan.steps[4].taskId,
    review1Id: plan.steps[2].taskId,
    standaloneId: standalone.id,
  };
}

test(
  '#104 Task detail renders live plan edges, bound outputs, conditions, block reasons, #98 Blueprint link, and standalone legacy distinction',
  {
    timeout: 90_000,
    skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
  },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'manolo-plan-browser-'));
    t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    const seeded = seed(dir);
    const worker = launchWorker(t, dir, {
      env: {
        MANOLO_WORK_BLUEPRINTS: JSON.stringify({
          impl: { description: 'Implement a scoped slice', instructions: 'Implement cleanly.' },
          review: { description: 'Review an immutable commit handoff', instructions: 'Review the exact commit.' },
          integrate: { description: 'Integrate verified slices', instructions: 'Integrate verified slices.' },
        }),
      },
    });
    const relay = await startRelay(t, { workerUrl: await worker.url() });
    const { command, run } = await workspaceChromium(t);
    await command('Network.setExtraHTTPHeaders', { headers: basic });
    await command('Emulation.setDeviceMetricsOverride', WIDE);

    const wait = async (js, label, attempts = 300) => {
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        if (await run(js)) return;
        await sleep(50);
      }
      assert.fail(label);
    };

    // 1. Open integration step Task detail (`/?task=<integrationId>`).
    await command('Page.navigate', { url: `${relay.base}/?task=${seeded.integrationId}` });
    await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'workspace did not load');
    await wait(`Boolean(document.querySelector('[data-plan-view="true"]'))`, 'plan view did not render');

    const integrationDom = await run(`(() => {
      const plan = document.querySelector('[data-plan-view="true"]');
      const steps = [...plan.querySelectorAll('[data-plan-step]')].map(el => ({
        key: el.dataset.planStep,
        gateState: el.dataset.gateState,
        current: el.dataset.currentStep === 'true',
        text: el.textContent ?? '',
      }));
      const r1Bound = plan.querySelector('[data-plan-step="review-1"] [data-plan-bound-handoff]');
      const gateReason = plan.querySelector('[data-plan-step="integration"] [data-gate-reason]');
      const cond2 = plan.querySelector('[data-plan-step="integration"] [data-plan-condition="review-2.verdict"]');
      const bpLink = document.querySelector('[data-blueprint-link="integrate"]');
      return {
        planId: plan.dataset.planId,
        board: plan.querySelector('[data-plan-board]')?.textContent ?? '',
        steps,
        r1Bound: r1Bound ? {
          repo: r1Bound.dataset.boundRepo,
          base: r1Bound.dataset.boundBase,
          commit: r1Bound.dataset.boundCommit,
        } : null,
        gateReasonCode: gateReason?.dataset.gateReason ?? '',
        gateReasonText: gateReason?.textContent ?? '',
        cond2Observed: cond2?.dataset.conditionObserved ?? '',
        bpHref: bpLink?.getAttribute('href') ?? '',
      };
    })()`);

    assert.equal(integrationDom.planId, seeded.planId);
    assert.match(integrationDom.board, /private\/plan/);
    assert.deepEqual(
      integrationDom.steps.map(s => s.key),
      ['impl-1', 'impl-2', 'review-1', 'review-2', 'integration'],
    );
    assert.equal(integrationDom.steps[4].current, true);
    assert.equal(integrationDom.steps[4].gateState, 'blocked_condition');
    assert.deepEqual(integrationDom.r1Bound, {
      repo: REPO,
      base: BASE_SHA,
      commit: COMMIT_1,
    });
    assert.equal(integrationDom.gateReasonCode, 'verdict_rejected');
    assert.match(integrationDom.gateReasonText, /no_go/);
    assert.equal(integrationDom.cond2Observed, 'no_go');
    assert.match(integrationDom.bpHref, /^\?section=capabilities&blueprint=integrate/);

    // 2. Click `review-1` link inside the Plan view to navigate to review-1's #104 detail.
    await run(`document.querySelector('[data-plan-step-link="review-1"]').click()`);
    await wait(
      `document.querySelector('[data-plan-current-key]')?.textContent?.includes('review-1')`,
      'clicking plan step link did not navigate to review-1 detail',
    );
    const review1Url = await run('window.location.search');
    assert.equal(review1Url, `?task=${seeded.review1Id}`);

    // 3. Click #98 Blueprint link for `review` -> opens Capabilities tab and expands `capability-row-review`.
    await run(`document.querySelector('[data-blueprint-link="review"]').click()`);
    await wait(
      `Boolean(document.querySelector('[data-testid="capability-row-review"]')?.open)`,
      'clicking Blueprint link did not open Capabilities and expand review Blueprint row',
    );
    const capState = await run(`(() => ({
      search: window.location.search,
      rowOpen: Boolean(document.querySelector('[data-testid="capability-row-review"]')?.open),
      targeted: document.querySelector('[data-testid="capability-row-review"]')?.dataset.targetedBlueprint,
      pinnedBanner: document.querySelector('[data-testid="capability-row-review"] [data-targeted-revision]')?.textContent ?? '',
    }))()`);
    assert.match(capState.search, /^\?section=capabilities&blueprint=review/);
    assert.equal(capState.rowOpen, true);
    assert.equal(capState.targeted, 'true');
    assert.match(capState.pinnedBanner, /Opened from Task pinned revision/);

    // 4. Open standalone legacy Task (no Blueprint pin, no plan metadata) -> explicitly shows legacy/unavailable state.
    await command('Page.navigate', { url: `${relay.base}/?task=${seeded.standaloneId}` });
    await wait(
      `document.querySelector('[data-task-heading]')?.textContent?.includes('Legacy standalone task')`,
      'standalone legacy task did not load',
    );
    const legacyDom = await run(`(() => ({
      hasPlanView: Boolean(document.querySelector('[data-plan-view="true"]')),
      planUnavailable: document.querySelector('[data-plan-metadata="unavailable"]')?.textContent ?? '',
      blueprintLegacy: document.querySelector('[data-blueprint-legacy="true"]')?.textContent ?? '',
    }))()`);
    assert.equal(legacyDom.hasPlanView, false);
    assert.match(legacyDom.planUnavailable, /Standalone or legacy Task/);
    assert.match(legacyDom.blueprintLegacy, /No Blueprint pinned/);
  },
);
