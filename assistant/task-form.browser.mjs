import { useLocalPlanner } from './local-planner-fixture.mjs';
// A real app and owner sign-in for project eligibility, retargeting and model discovery.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { withTicks } from '@earendil-works/pi-roam/v1';
import { BACKGROUND_CONTEXT as context, SIGN_IN_STORAGE } from '@earendil-works/pi-roam/v1';
import { SignIns } from '@earendil-works/pi-roam/v1/server/sign-in';
import {
  owner,
  testServer,
  thingsStore,
  TEST_MODEL_PROVIDER,
  testModelProvider,
} from '@earendil-works/pi-roam/v1/testing';
import { Queue } from './plugin/queue.ts';
import { Coordinator } from './plugin/coordinator.ts';
import { Dashboard, Orchestration } from './plugin/contract.ts';

const aliases = mkdtempSync(join(tmpdir(), 'manolo-task-form-'));
const installed = join(aliases, 'manolo.assistant');
cpSync(join(import.meta.dirname, 'plugin'), installed, { recursive: true });
const server = await testServer({ plugins: [installed, TEST_MODEL_PROVIDER] }, context);
let browser;
try {
  const principal = await owner(server, context);
  const { person, name } = principal;
  const store = await thingsStore(server.host, context);
  const provider = await testModelProvider(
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
  await useLocalPlanner(board, context);
  const dashboard = await client.get(Dashboard, {}, context);
  const { main, general } = await board.act({ op: 'setup' }, context);
  const shared = (await dashboard.createProject({ name: 'manolo' }, context)).workspace;
  await store.setPrivate({ workspace: shared, private: false }, context);
  const quiet = (await dashboard.createProject({ name: 'quiet' }, context)).workspace;
  const hideProvider = (shown) =>
    store.setSwitch({ workspace: quiet, item: { kind: 'thing', thing: provider }, shown }, context);
  await hideProvider(false);
  const sessionIds = async () =>
    (await dashboard.projects(context)).flatMap(p => p.sessions.map(s => s.session)).sort();
  const coordinatorThing = async () =>
    (await store.placesIn(main.session, context)).find((row) => row.kind === Coordinator.name).thing;
  const propose = async (draft) => {
    const thing = await coordinatorThing();
    return server.host.root(
      async (ctx) => {
        const ref = await ctx.get(Coordinator.contract, { workspace: main.session, thing });
        return withTicks(ref, 'coordinate').propose(draft, ctx);
      },
      context,
      { principal: { kind: 'worker', session: main.session } },
    );
  };
  const base = { provider: '', model: '', when: 0, repeat: 'once' };
  const linked = await propose({ ...base, proposalId: 'linked', title: 'Linked follow-up', brief: 'Do the linked work', project: main.workspace });
  const sharedHint = await propose({ ...base, proposalId: 'shared', title: 'Shared destination', brief: 'Do the shared work', project: 'manolo' });
  const normal = await propose({ ...base, proposalId: 'normal', title: 'Normal follow-up', brief: 'Do the normal work', project: '' });
  const directory = await dashboard.projects(context);
  assert.equal(directory.find((p) => p.name === 'manolo').task, 'shared');
  assert.equal(directory.find((p) => p.workspace === quiet).task, 'ready');
  assert.equal(directory.find((p) => p.workspace === general).task, 'ready');
  // The same server validation the card calls enforces privacy and the reserved coordinator project.
  await assert.rejects(board.models({ workspace: main.workspace }, context), /reserved for conversations/);
  assert.ok((await board.models({ workspace: shared }, context)).some(m => m.provider === provider));
  assert.deepEqual((await board.read(context)).runs, []);

  browser = await chromium.launch({
    executablePath: execFileSync('which', [process.env.CHROMIUM_BIN ?? 'chrome-headless-shell'], { encoding: 'utf8' }).trim(),
  });
  const browserContext = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await browserContext.newPage();
  page.setDefaultTimeout(20000);
  let delayWorkspace = '', delayed = 0;
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, (socket) => {
    const upstream = socket.connectToServer();
    socket.onMessage((frame) => {
      const text = Buffer.isBuffer(frame) ? frame.toString('latin1') : String(frame);
      if (delayWorkspace && text.includes(`"workspace":"${delayWorkspace}"`)) {
        delayed++;
        setTimeout(() => upstream.send(frame), 600);
        return;
      }
      upstream.send(frame);
    });
  });
  const origin = `http://127.0.0.1:${server.port}`;
  await page.goto(`${origin}/_pi-roam/signed-in`);
  await page.evaluate(([key, value]) => localStorage.setItem(key, value), [SIGN_IN_STORAGE, token]);
  await page.goto(`${origin}/?app=manolo.assistant.overview`);
  const app = page.locator('[data-manolo]');
  const handoff = (id) => app.locator(`[data-manolo-handoff="${id}"]`);
  const optionTexts = (select) => select.locator('option').evaluateAll((els) => els.map((el) => el.textContent));
  const show = async (id) => {
    for (let i = 0; i < 8 && !(await handoff(id).isVisible()); i++)
      await app.getByRole('button', { name: 'Next card' }).click();
    await handoff(id).waitFor();
  };
  try {
    await app.getByText('Linked follow-up', { exact: true }).waitFor();
    assert.match(await handoff(linked.id).innerText(), /Manolo · reserved for conversations/);
    assert.match(await handoff(sharedHint.id).innerText(), /manolo · shared/);
    assert.match(await handoff(normal.id).innerText(), /general ·/);

    // A linked card keeps its identity while an invalid stored workspace is explained and retargeted.
    await handoff(linked.id).getByText('Review task').click();
    await handoff(linked.id).getByText(/Manolo is reserved for conversations/).waitFor();
    assert.ok(await handoff(linked.id).getByRole('button', { name: 'Prepare plan' }).isDisabled());
    await handoff(linked.id).getByLabel('Coding project').selectOption(shared);
    await handoff(linked.id).getByText(/administrators can read/).waitFor();
    const modelSelect = () => handoff(linked.id).getByLabel('Execution model');
    await handoff(linked.id).locator('select').nth(2).locator('option', { hasText: 'faux-1 · Faux' }).waitFor({ state: 'attached' });
    assert.equal(await modelSelect().isVisible(), true, 'model discovery must not collapse Edit task');
    assert.match((await optionTexts(modelSelect())).join('|'), /faux-1 · Faux/);
    assert.equal(await handoff(linked.id).getByRole('button', { name: 'Prepare plan' }).isEnabled(), true);
    assert.equal(await handoff(linked.id).count(), 1);
    assert.deepEqual((await board.read(context)).plans, []);

    // Reload keeps the pending card once and restores server state, not the unsaved retarget.
    await page.reload();
    await app.getByText('Linked follow-up', { exact: true }).waitFor();
    assert.equal(await app.getByText('Linked follow-up', { exact: true }).count(), 1);
    assert.equal(await app.locator('[data-manolo-handoff]').count(), 3);
    await handoff(linked.id).getByText('Review task').click();
    await handoff(linked.id).getByText(/Manolo is reserved for conversations/).waitFor();
    await handoff(linked.id).getByLabel('Coding project').selectOption(general);
    await handoff(linked.id).locator('select').nth(2).locator('option', { hasText: 'faux-1 · Faux' }).waitFor({ state: 'attached' });

    // A delayed empty model list for one project cannot overwrite a newer choice's models.
    delayWorkspace = quiet;
    delayed = 0;
    await handoff(linked.id).getByLabel('Coding project').selectOption(quiet);
    for (let i = 0; i < 100 && delayed === 0; i++) await page.waitForTimeout(20);
    assert.equal(delayed, 1);
    assert.equal(await modelSelect().isDisabled(), true);
    assert.deepEqual(await optionTexts(modelSelect()), ['Checking models…']);
    await handoff(linked.id).getByLabel('Coding project').selectOption(general);
    await page.waitForTimeout(1200);
    delayWorkspace = '';
    assert.equal(await handoff(linked.id).getByText(/No models are available/).count(), 0);
    assert.equal(await modelSelect().isVisible(), true, 'model discovery must not collapse Edit task');
    assert.match((await optionTexts(modelSelect())).join('|'), /faux-1 · Faux/);
    assert.equal(await handoff(linked.id).getByRole('button', { name: 'Prepare plan' }).isEnabled(), true);

    // With no offered models the card explains why and Check again recovers after the provider returns.
    await handoff(linked.id).getByLabel('Coding project').selectOption(quiet);
    await handoff(linked.id).getByText(/No models are available for this project/).waitFor();
    assert.ok(await handoff(linked.id).getByRole('button', { name: 'Prepare plan' }).isDisabled());
    assert.equal(await modelSelect().isDisabled(), true);
    assert.deepEqual(await optionTexts(modelSelect()), ['No models available']);
    await hideProvider(true);
    await handoff(linked.id).getByRole('button', { name: 'Check again' }).click();
    await handoff(linked.id).locator('option', { hasText: 'faux-1 · Faux' }).waitFor({ state: 'attached' });
    assert.equal(await handoff(linked.id).getByRole('button', { name: 'Prepare plan' }).isEnabled(), true);

    // Preserve an explicit model choice and the proposal identity; preparing creates no session or run.
    await handoff(linked.id).getByLabel('Coding project').selectOption(general);
    await handoff(linked.id).locator('select').nth(2).locator('option', { hasText: 'faux-1 · Faux' }).waitFor({ state: 'attached' });
    await handoff(linked.id).getByLabel('Execution model').selectOption({ label: 'faux-1 · Faux' });
    const before = await sessionIds();
    await handoff(linked.id).getByRole('button', { name: 'Prepare plan' }).click();
    await app.getByRole('button', { name: 'Approve & Build' }).waitFor();
    const after = await board.read(context);
    const plan = after.plans.find((p) => p.proposal === linked.id);
    assert.ok(plan);
    assert.equal(plan.workspace, general);
    assert.equal(plan.model, 'faux-1');
    assert.equal(plan.automatic, false);
    assert.deepEqual(after.runs, []);
    assert.deepEqual(await sessionIds(), before);

    // A shared project is selectable, but a review is not consent to dispatch.
    await show(sharedHint.id);
    const card = handoff(sharedHint.id);
    const project = card.getByLabel('Coding project');
    await card.getByText('Review task').click();
    await card.getByText(/administrators can read/).waitFor();
    assert.equal(await project.inputValue(), shared);
    await card.locator('button:enabled').filter({ hasText: 'Prepare plan' }).click();
    await card.getByRole('checkbox', { includeHidden: true }).waitFor({ state: 'attached' });
    await show(sharedHint.id);
    const consent = card.getByRole('checkbox', { name: /shared project/ });
    const approve = card.getByRole('button', { name: 'Approve & Build' });
    await consent.waitFor();
    assert.ok(await approve.isDisabled());
    await consent.check();
    assert.ok(await approve.isEnabled());
    await card.getByRole('button', { name: 'Revise' }).click();
    await card.locator('button:enabled').filter({ hasText: 'Prepare plan' }).click();
    await consent.waitFor();
    await card.getByRole('button', { name: /Review updated v2/ }).click();
    assert.equal(await consent.isChecked(), false);
    assert.ok(await approve.isDisabled());
    assert.deepEqual(await store.children(shared, context), []);
    assert.deepEqual((await board.read(context)).runs, []);
    await card.getByRole('button', { name: 'Cancel plan' }).click();
    await card.getByText('Decline').waitFor({ state: 'attached' });
    await show(sharedHint.id);
    await card.getByText('Decline').click();
    await card.waitFor({ state: 'detached' });

    // A normal proposal with an empty hint still defaults to General and offers Auto.
    await show(normal.id);
    await handoff(normal.id).getByText('Review task').click();
    assert.equal(await handoff(normal.id).getByLabel('Coding project').inputValue(), general);
    await handoff(normal.id).locator('select').nth(2).locator('option', { hasText: 'faux-1 · Faux' }).waitFor({ state: 'attached' });
    assert.equal(await handoff(normal.id).getByLabel('Execution model').inputValue(), 'default');
    assert.equal(await handoff(normal.id).getByRole('button', { name: 'Prepare plan' }).isEnabled(), true);
    await handoff(normal.id).getByRole('button', { name: 'Close' }).click();
    await handoff(normal.id).getByText('Decline').click();
    await handoff(normal.id).waitFor({ state: 'detached' });
    // A legacy claim has no approved machine/folder. Warn, but do not grant, block or repeat approval.
    const queue = new Queue(join(server.dataDir, 'manolo-tasks.sqlite'));
    try {
      queue.claim(person, { op:'now', requestId:'old', workspace:general, title:'Earlier work', brief:'Fixture only' });
    } finally { queue.close(); }
    await handoff(linked.id).getByText(/previous folder unknown/).waitFor();
    assert.match(await handoff(linked.id).innerText(), /Claimed · no session recorded/);
    assert.ok(await handoff(linked.id).getByRole('button', {name:'Approve & Build'}).isEnabled());
    assert.deepEqual(await sessionIds(), before);
    const linkedCard = handoff(linked.id);
    const revisedBrief = 'Check only the revised fixture inventory';
    await linkedCard.getByRole('button', { name: 'Revise' }).click();
    await linkedCard.getByLabel('Brief to send').fill(revisedBrief);
    await linkedCard.getByRole('button', { name: 'Prepare plan' }).click();
    await linkedCard.getByRole('button', { name: /Review updated v2/ }).click();
    const reviewed = await board.read(context);
    const revision = reviewed.plans.find(p => p.proposal === linked.id);
    assert.equal(revision.id, plan.id);
    assert.equal(revision.revision, 2);
    assert.equal(revision.brief, revisedBrief);
    assert.equal(revision.provider, provider);
    assert.equal(revision.model, 'faux-1');
    assert.equal(revision.automatic, false);
    assert.equal(reviewed.runs.length, 1);
    const [legacy] = reviewed.runs;
    assert.equal(legacy.title, 'Earlier work');
    assert.deepEqual(await sessionIds(), before);

    await linkedCard.getByRole('button', { name: 'Approve & Build' }).click();
    await app.getByText(/See Tasks for progress/).waitFor();
    await linkedCard.waitFor({ state: 'detached' });
    const checkDispatch = async () => {
      const snapshot = await board.read(context);
      assert.deepEqual(snapshot.proposals, []);
      assert.deepEqual(snapshot.runs.filter(r => r.id === legacy.id), [legacy]);
      const dispatched = snapshot.runs.filter(r => r.id !== legacy.id);
      assert.equal(dispatched.length, 1);
      const [run] = dispatched;
      assert.equal(run.id, revision.id);
      assert.equal(run.status, 'sent');
      assert.equal(run.workspace, general);
      const project = (await dashboard.projects(context)).find(p => p.workspace === general);
      assert.deepEqual(await sessionIds(), [...before, run.session].sort());
      assert.ok(project.sessions.some(s => s.session === run.session));
      return run.session;
    };
    const session = await checkDispatch();
    await app.getByRole('button', { name: 'Tasks', exact: true }).click();
    const tracking = app.locator('[data-task-board]');
    await tracking.getByRole('button', { name: 'Inspect task: Linked follow-up' }).click();
    const link = tracking.getByRole('link', { name: /Open task in Coding/ });
    assert.ok((await link.getAttribute('href')).includes(session));
    await link.click();
    await page.waitForURL(/pi\.coding\.app/);
    await page.getByText(revisedBrief).waitFor();
    await page.getByText('ok', { exact: true }).waitFor();
    assert.ok(page.url().includes(session));
    await page.reload();
    await page.getByText(revisedBrief).waitFor();
    await page.getByText('ok', { exact: true }).waitFor();
    assert.ok(page.url().includes(session));
    assert.equal(await checkDispatch(), session);
    console.log('PASS shared consent and revision reset, guarded task destinations, retarget and reload, stale model response, no-model recovery, explicit model, no preapproval dispatch and one revised Coding session after reload');
  } catch (error) {
    if (!page.isClosed() && (await app.count())) console.error((await app.innerText()).slice(0, 1200));
    throw error;
  }
} finally {
  await browser?.close();
  await server.close(context);
  rmSync(aliases, { recursive: true, force: true });
}
