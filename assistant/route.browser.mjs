// A real app and owner sign-in for project eligibility, retargeting and model discovery.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { BACKGROUND_CONTEXT as context, Workspace, withTicks, SIGN_IN_STORAGE } from '@earendil-works/pi-roam/v1';
import { SignIns } from '@earendil-works/pi-roam/v1/server/sign-in';
import {
  owner,
  testServer,
  thingsStore,
  TEST_MODEL_PROVIDER,
  testModelProvider,
} from '@earendil-works/pi-roam/v1/testing';
import { Coordinator } from './plugin/coordinator.ts';
import { Dashboard, Orchestration } from './plugin/contract.ts';

const aliases = mkdtempSync(join(tmpdir(), 'manolo-task-form-'));
const installed = join(aliases, 'manolo.assistant');
cpSync(join(import.meta.dirname, 'plugin'), installed, { recursive: true });
// Only the classifier is replaced, in the disposable plugin copy. Real Roam grants, Git probes and dispatch.
writeFileSync(
  join(installed, 'route-decision.ts'),
  `export async function decide(ctx, workspace, input) {
  if (input.goal !== 'fix browser' || !input.candidates.length || JSON.stringify(input).includes('PRIVATE')) throw Error();
  const index = input.candidates.findIndex(c => c.machine.includes('clean Git root') && c.model === 'Standard');
  if (index < 0) throw Error();
  return {index, worktree:true, reason:'Offline classifier: browser fix'};
}`,
);
const server = await testServer({ plugins: [installed, TEST_MODEL_PROVIDER] }, context);
let browser;
try {
  const principal = await owner(server, context);
  const { person, name } = principal;
  const store = await thingsStore(server.host, context);
  await testModelProvider(
    server,
    { workspace: store.pi, by: { kind: 'person', person, name }, script: ['ok'] },
    context,
  );
  const { token } = await server.host.root(
    async (ctx) =>
      (await ctx.get(SignIns, {})).issue(
        { person, name, provider: 'test', subject: person, label: 'test', kind: 'browser' },
        ctx,
      ),
    context,
  );
  const client = await server.client(principal, context);
  const board = await client.get(Orchestration, {}, context);
  const dashboard = await client.get(Dashboard, {}, context);
  const { main } = await board.act({ op: 'setup' }, context);
  const folder = join(aliases, 'sandbox');
  mkdirSync(folder);
  const git = (...args) =>
    execFileSync('git', args, {
      cwd: folder,
      env: { PATH: '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    });
  git('init', '-q');
  writeFileSync(join(folder, 'package.json'), '{}');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'demo');
  const root = withTicks(await client.get(Workspace, { workspace: store.pi }, context), 'make');
  const { workspace: general } = await root.makeWorkspace(
    { kind: 'pi.coding.project', name: 'Browser demo', input: { folder, private: true } },
    context,
  );
  const before = (await dashboard.projects(context)).flatMap((p) => p.sessions).length;
  assert.equal((await board.read(context)).routing, 0);
  assert.equal((await board.policies(context))[0].policy.enabled, true);
  browser = await chromium.launch({
    executablePath: execFileSync('which', [process.env.CHROMIUM_BIN ?? 'chrome-headless-shell'], {
      encoding: 'utf8',
    }).trim(),
  });
  const browserContext = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await browserContext.newPage();
  page.setDefaultTimeout(20000);
  const origin = `http://127.0.0.1:${server.port}`;
  await page.goto(`${origin}/_pi-roam/signed-in`);
  await page.evaluate(([key, value]) => localStorage.setItem(key, value), [SIGN_IN_STORAGE, token]);
  await page.goto(`${origin}/?app=manolo.assistant.overview`);
  const app = page.locator('[data-manolo]');
  const button = (name) => app.getByRole('button', { name, exact: true });
  const text = app.getByRole('textbox', { name: 'Message' });
  const original = 'Task: Fix browser PRIVATE';
  await text.fill(original);
  await button('Send').click();
  await button('Approve & Build')
    .waitFor({ timeout: 10000 })
    .catch(async (e) => {
      console.error((await board.read(context)).plans.length, (await app.textContent()).slice(0, 800));
      throw e;
    });
  const snapshot = () => board.read(context);
  const [plan] = (await snapshot()).plans;
  assert.equal(plan.original, original);
  assert.equal(plan.taskId, 'MAN-1');
  assert.equal(plan.route.version, 0);
  assert.equal(plan.workspace, general);
  assert.ok(plan.route.evidence.includes('Tracked: package.json'));
  const checkout = join(aliases, `.manolo-${plan.id}`);
  assert.equal(existsSync(checkout), false);
  assert.equal(plan.route.reason, 'Offline classifier: browser fix');
  assert.equal((await dashboard.projects(context)).flatMap((p) => p.sessions).length, before);
  if (process.env.MANOLO_ROUTE_SHOT) await page.screenshot({ path: process.env.MANOLO_ROUTE_SHOT });
  await page.reload();
  await button('Steer plan').click();
  await app.getByLabel(/Steer the plan/).fill('Fix browser layout');
  await app.locator('[name=context]').fill('PRIVATE reference');
  await app.getByLabel('Execution model').selectOption('1');
  await button('Prepare plan').click();
  await button('Review updated v2').click();
  const [next] = (await snapshot()).plans;
  assert.equal(next.original, original);
  assert.equal(next.context, 'PRIVATE reference');
  assert.equal(next.taskId, plan.taskId);
  assert.equal(next.automatic, false);
  assert.notEqual(next.model,plan.model);
  const approve = ({ id, revision, digest }) =>
    board.act({ op: 'approve', id, revision, digest, requestId: 'retry' }, context);
  await assert.rejects(approve(plan));
  assert.equal((await snapshot()).runs.length, 0);
  writeFileSync(join(folder, 'unexpected'), 'drift');
  await assert.rejects(approve(next), /Repository changed/);
  assert.equal(existsSync(checkout), false);
  rmSync(join(folder, 'unexpected'));
  await button('Approve & Build').click();
  await app.getByText(/See Tasks for progress/).waitFor();
  await assert.rejects(approve(next));
  await page.reload();
  await text.waitFor();
  const { runs, plans } = await snapshot();
  assert.equal(runs.length, 1);
  assert.equal(runs[0].taskId, plan.taskId);
  assert.equal(runs[0].status, 'sent');
  assert.ok(existsSync(join(checkout, 'package.json')));
  assert.deepEqual(plans, []);
  const { thing } = (await store.placesIn(main.session, context)).find((row) => row.kind === Coordinator.name);
  const { id } = await server.host.root(
    async (ctx) => {
      const ref = await ctx.get(Coordinator.contract, { workspace: main.session, thing });
      return withTicks(ref, 'coordinate').propose(
        {
          proposalId: 'followup',
          title: 'Follow-up',
          brief: 'Fix browser',
          project: general,
          model: '',
          provider: '',
          when: 0,
          repeat: 'once',
        },
        ctx,
      );
    },
    context,
    { principal: { kind: 'worker', session: main.session } },
  );
  await app.locator(`[data-manolo-handoff="${id}"][data-card^="plan:"]`).waitFor({ state: 'attached' });
  for (let i = 0; i < 5 && !(await button('Cancel plan').isVisible()); i++) await button('Next card').click();
  const handoff = (await snapshot()).plans[0];
  assert.equal(handoff.proposal, id);
  assert.equal(handoff.taskId, 'MAN-2');
  await button('Cancel plan').click();
  await app.locator(`[data-card="proposal:${id}"]`).waitFor({ state: 'attached' });
  await page.reload();
  await app.locator(`[data-card="proposal:${id}"]`).waitFor({ state: 'attached' });
  assert.equal((await snapshot()).plans.length, 0);
  assert.equal((await snapshot()).runs.length, 1);
  await button('Schedule').click();
  await app.getByText('Routing policy · On · v0').click();
  await app.getByLabel('Enable automatic routing suggestions').uncheck();
  await button('Save as v1').click();
  await app.getByText('Routing policy · Off · v1').waitFor();
  assert.equal((await snapshot()).routing, undefined);
  await page.reload();
  await button('Schedule').click();
  await app.getByText('Routing policy · Off · v1').click();
  await app.getByLabel('Restore a version as a draft').selectOption('0');
  await button('Save as v2').click();
  await app.getByText('Routing policy · On · v2').waitFor();
  assert.equal((await snapshot()).routing, 2);
  console.log(
    'PASS automatic private route, evidence, owner override, stable ID, reload, stale approval, single submission, rollback',
  );
  await client.close(context);
} finally {
  await browser?.close();
  await server.close(context);
  rmSync(aliases, { recursive: true, force: true });
}
