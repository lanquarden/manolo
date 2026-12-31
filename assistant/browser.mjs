import { useLocalPlanner } from './local-planner-fixture.mjs';
// A real app and owner sign-in, entirely inside stock Roam's disposable test server.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { withTicks, Workspace } from '@earendil-works/pi-roam/v1';
import { AgentConversation, ROOT_MAIN } from '@earendil-works/pi-roam/v1/sessions';
import { InstructionsKind } from '@earendil-works/pi-roam/v1/prompt';
import { ask } from './feedback-fixture.mjs';
import { BACKGROUND_CONTEXT as context, SIGN_IN_STORAGE } from '@earendil-works/pi-roam/v1';
import { SignIns } from '@earendil-works/pi-roam/v1/server/sign-in';
import {
  owner,
  person as makePerson,
  testServer,
  thingsStore,
  TEST_MODEL_PROVIDER,
  testModelProvider,
} from '@earendil-works/pi-roam/v1/testing';

import { Feedback } from './plugin/requests.ts';
import { TaskReports } from './plugin/reports.ts';
import { Supervision } from './plugin/supervision.ts';
import { Dashboard, Orchestration } from './plugin/contract.ts';

// Installed capabilities live in plugins/manolo.assistant, whose folder path also sets their order.
const aliases = mkdtempSync(join(tmpdir(), 'manolo-assistant-'));
const installed = join(aliases, 'manolo.assistant');
cpSync(join(import.meta.dirname, 'plugin'), installed, { recursive: true });
const server = await testServer({ plugins: [installed, TEST_MODEL_PROVIDER] }, context);
let browser;
try {
  const guest = await makePerson(server, { name: 'Guest' }, context);
  const client = await server.client(guest, context);
  try {
    await assert.rejects(client.get(Dashboard, {}, context));
    await assert.rejects(client.get(Orchestration, {}, context));
    await assert.rejects(client.get(Supervision, {}, context));
  } finally {
    await client.close(context);
  }
  const { person, name } = await owner(server, context);
  const settings = await server.client(await owner(server, context), context);
  try {
    await useLocalPlanner(await settings.get(Orchestration, {}, context), context);
  } finally { await settings.close(context); }
  await testModelProvider(
    server,
    {
      workspace: (await thingsStore(server.host, context)).pi,
      by: { kind: 'person', person, name },
      script: ['A local test answer.', 'Task result.'],
    },
    context,
  );
  const { token } = await server.host.root(
    async (ctx) =>
      (await ctx.get(SignIns, {})).issue(
        {
          person,
          name,
          provider: 'test',
          subject: person,
          label: 'test',
          kind: 'browser',
        },
        ctx,
      ),
    context,
  );
  browser = await chromium.launch({ executablePath: execFileSync('which', [process.env.CHROMIUM_BIN ?? 'chrome-headless-shell'], { encoding: 'utf8' }).trim() });
  const signedInContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await signedInContext.newPage();
  let drop, interrupted = false, submissions = 0;
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, (socket) => {
    const upstream = socket.connectToServer();
    socket.onMessage((frame) => {
      if (frame.includes('approve') && frame.includes('digest')) {
        if (drop) {
          interrupted = true;
          drop = false;
          socket.close();
          upstream.close();
          return;
        }
        submissions++;
      }
      upstream.send(frame);
    });
  });
  page.setDefaultTimeout(25000);
  const origin = `http://127.0.0.1:${server.port}`;
  await page.goto(`${origin}/_pi-roam/signed-in`);
  await page.evaluate(([key, value]) => localStorage.setItem(key, value), [SIGN_IN_STORAGE, token]);
  await page.goto(`${origin}/`);
  const tile = page.locator('[data-app-tile="manolo.assistant.home-tile"]');
  await tile.waitFor();
  assert.match(await tile.innerText(), /Manolo/);
  await tile.click();
  await page.waitForURL(/app=manolo\.assistant\.overview/);
  await page.goto(`${origin}/?app=manolo.assistant.overview`);
  const app = page.locator('[data-manolo]');
  const click = (name) => app.getByRole('button', { name, exact: true }).click();
  const fill = (name, value) => app.locator(`[name="${name}"]`).fill(value);
  try {
    const chat = app.locator('[data-manolo-chat]');
    const textbox = chat.getByRole('textbox', { name: 'Message' });
    const prompt = async (text) => {
      await textbox.fill(text);
      await textbox.press('Enter');
    };
    await textbox.waitFor();
    assert.equal(await app.getByRole('textbox').count(), 1);
    assert.equal(await app.getByRole('button', { name: /New reminder|New task|Message Manolo/ }).count(), 0);
    if (process.env.MANOLO_EMPTY) await page.screenshot({ path: process.env.MANOLO_EMPTY });
    await prompt('Remind me tomorrow at 9 to call Sam');
    await app.getByText('call Sam', { exact: true }).first().waitFor();
    await click('Cancel');
    await prompt('Decision: Choose a destination | Lisbon | Ghent');
    await app.getByText('Edit details', { exact: true }).click();
    await fill('title', 'Choose a destination');
    await click('Save reminder');
    await app.getByRole('button', {name:'Ghent'}).waitFor();
    const portrait=app.getByRole('button', { name: 'Inspect activity' }).locator('canvas');
    assert.equal(await portrait.isVisible(),false);
    await click('− Minimize');
    await portrait.waitFor();
    await click('↑ Choose a destination');
    if (process.env.MANOLO_SHOT) await page.screenshot({ path: process.env.MANOLO_SHOT });
    await page.reload();
    await click('Ghent');
    await app.getByText('All caught up').waitFor();
    await click('Schedule');
    await app.getByText('Choose a destination · answered: Ghent').waitFor();
    assert.ok(await app.evaluate((el) => el.scrollWidth <= el.clientWidth));
    await click('Conversations');
    await click('New project');
    await fill('name', 'Telegram');
    await click('Save');
    assert.equal(await chat.count(), 0);
    const directory = await server.client(await owner(server, context), context);
    try {
      const pi = (await thingsStore(server.host, context)).pi;
      const root = withTicks(await directory.get(Workspace, { workspace: pi }, context), 'make');
      await root.makeWorkspace({ kind: 'pi.coding.project', name: 'manolo', input: { folder: aliases, private: false } }, context);
      const projects = await (await directory.get(Dashboard, {}, context)).projects(context);
      const workspace = projects.find((p) => p.name === 'Telegram').workspace;
      const place = withTicks(await directory.get(Workspace, { workspace }, context), 'make');
      await place.makeThing(
        { kind: InstructionsKind.name, name: 'Project defaults', input: { text: 'Inherited policy' } },
        context,
      );
    } finally {
      await directory.close(context);
    }
    await click('New conversation');
    await fill('name', 'Weekend');
    await fill('instructions', 'Ask before responding.');
    await click('Save');
    await app.getByText('Session created with instructions.').waitFor();
    const link = app.getByRole('link', { name: /Telegram · DM · Weekend/ });
    await link.waitFor();
    const session = (await link.getAttribute('href'))
      .match(/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/g)
      ?.at(-1);
    assert.ok(session);
    await click('Instructions');
    await app.getByText('Inherited policy', { exact: true }).waitFor();
    const local = app.getByLabel(/This conversation · Conversation instructions/);
    assert.equal(await local.inputValue(), 'Ask before responding.');
    await local.fill('Ask every time.');
    await click('Save instructions');
    await app.getByText('Saved', { exact: true }).waitFor();
    await page.reload();
    await click('Conversations');
    await click('Instructions');
    await app.getByText('Inherited policy', { exact: true }).waitFor();
    assert.equal(await local.inputValue(), 'Ask every time.');
    const read = await ask(server, session);
    await click('Today');
    await click('Reply: Detailed');
    const history = app.getByText('Session feedback history', { exact: true });
    await history.waitFor();
    await app.getByText(/Preference received/).waitFor({ state: 'attached' });
    assert.equal(await app.getByText(/Preference received/).isVisible(), false);
    await history.click();
    await app.getByText(/Preference received/).waitFor();
    await app.getByText('All caught up').waitFor();
    assert.deepEqual(await read(), { status: 'answered', choice: 'Detailed' });
    await click('Conversations');
    assert.deepEqual(Object.keys(await server.workers(context)), []);
    await page.setViewportSize({ width: 1280, height: 900 });
    await click('Today');
    await prompt('Synthetic request');
    await chat.getByText('A local test answer.', { exact: true }).waitFor();
    await click('Hide chat');
    const main = await chat.getByRole('link').getAttribute('href');
    // An unlinked coordinator preference is neither a proposal nor a dispatch, even after reload.
    const reviewer = await server.client(await owner(server, context), context);
    try {
      const board = await reviewer.get(Orchestration, {}, context);
      const workspace = (await board.read(context)).main.session;
      const things = await (await thingsStore(server.host, context)).placesIn(workspace, context);
      const asCoordinator = (kind, tick, fn) =>
        server.host.root(
          async (ctx) => {
            const { thing } = things.find((row) => row.kind === kind.name);
            const ref = await ctx.get(kind.contract, { workspace, thing });
            return fn(withTicks(ref, tick), ctx);
          },
          context,
          { principal: { kind: 'worker', session: workspace } },
        );
      await asCoordinator(Feedback, 'askFeedback', (access, ctx) =>
        access.ask({ question: 'Which model?', choices: ['Faux', 'Default'] }, ctx),
      );
      await click('Reply: Faux');
      await history.click();
      await app.getByText('Preference received: Faux').waitFor();
      assert.equal(await app.getByText(/Preference received/).count(), 2);
      await page.reload();
      await history.click();
      await click('Continue with Manolo');
      assert.deepEqual((await board.read(context)).proposals, []);
      assert.deepEqual((await board.read(context)).runs, []);
      await click('Tasks');
      const draft = { title: 'Review only', brief: 'Check the itinerary', project: 'manolo', provider: '', model: '', when: 0, repeat: 'once' };
      await asCoordinator(Feedback, 'askFeedback', (access, ctx) => access.ask({
        question: 'Which draft?', choices: ['Itinerary', 'Not sure'],
        handoff: { requestId: 'itinerary', batches: [[draft, { ...draft, brief: 'Another itinerary' }], []] },
      }, ctx));
      await click('Today');
      await app.getByText('Which draft?', { exact: true }).waitFor();
      await app.getByText('Other — write my own answer').click();
      await app.getByLabel('Your preference').fill('Itinerary');
      await click('Send preference');
      await history.click();
      await app.getByText(/Prepared 2 for review/).waitFor();
      assert.equal(await app.getByText('Preference received: Faux').count(), 0);
      await click('Tasks');
      await click('Review handoffs on Today');
      const [first, second] = (await board.read(context)).proposals;
      assert.notEqual(first.id, second.id);
      const handoff = (id) => app.locator(`[data-manolo-handoff="${id}"]`);
      await handoff(first.id).getByText('Review task').click();
      await handoff(first.id).getByText(/Shared project\./).waitFor();
      const projectPicker = handoff(first.id).getByLabel('Coding project');
      await handoff(first.id).locator('button:enabled').filter({ hasText: 'Prepare plan' }).waitFor();
      if (!(await projectPicker.isVisible())) await handoff(first.id).getByText('Edit task', { exact: true }).click();
      await handoff(first.id).getByLabel('Coding project').selectOption((await board.read(context)).general);
      await handoff(first.id).locator('button:enabled').filter({ hasText: 'Prepare plan' }).waitFor();
      assert.equal(await handoff(first.id).count(), 1);
      assert.equal(await app.getByRole('heading', { name: draft.title }).count(), 1);
      assert.deepEqual((await board.read(context)).runs, []);
      await click('Close');
      await handoff(first.id).getByText('Decline').click();
      await handoff(first.id).waitFor({ state: 'detached' });
      await handoff(second.id).getByText('Decline').click();
      await handoff(second.id).waitFor({ state: 'detached' });
    } finally {
      await reviewer.close(context);
    }
    await textbox.fill('Keep draft');
    await click('Schedule');
    assert.equal(await chat.count(), 0);
    await click('Ask Manolo on Today');
    assert.equal(await textbox.inputValue(), 'Keep draft');
    assert.equal(await chat.getByRole('link').getAttribute('href'), main);
    await prompt('Task: Review the schedule');
    await click('Revise');
    await app.getByLabel('Brief to send').fill('Read the test itinerary');
    await app.locator('select[name=start]').selectOption('later');
    await app.getByLabel('First review').fill('2025-01-02T13:00');
    await click('Schedule task');
    await click('Schedule');
    await click('Review run');
    await app.getByText('Prepare plan', { exact: true }).waitFor();
    await click('Close');
    await click('Postpone 1 hour');
    await app.getByText('Review run', { exact: true }).waitFor({ state: 'hidden' });
    await click('Cancel schedule');
    await click('Today');
    await click('Show chat');
    await click('Hide chat');
    await page.reload();

    await click('Show chat');
    await chat.getByText('A local test answer.', { exact: true }).waitFor();
    assert.equal(await chat.getByText('Synthetic request', { exact: true }).count(), 1);
    assert.equal(await chat.getByRole('link').getAttribute('href'), main);
    await click('Conversations');
    await click('Tasks');
    assert.equal(await chat.count(), 0);
    await click('Ask Manolo on Today');
    const observer = await server.client(await owner(server, context), context);
    try {
      const board = await observer.get(Orchestration, {}, context);
      const coordinator = (await board.read(context)).main.session;
      async function post(session, kind, tick, fn) {
        const things = await (await thingsStore(server.host, context)).placesIn(session, context);
        const { thing } = things.find((row) => row.kind === kind.name);
        return server.host.root(async (ctx) => {
          const ref = await ctx.get(kind.contract, { workspace: session, thing });
          return fn(withTicks(ref, tick), ctx);
        }, context, { principal: { kind: 'worker', session } });
      }
      const draft = { title: 'Compare transport', brief: 'Compare the scripted trains', project: '', provider: '', model: '', when: 0, repeat: 'once' };
      await post(coordinator, Feedback, 'askFeedback', (access, ctx) => access.ask({
        question: 'Which route?', choices: ['Train', 'Not sure'],
        handoff: { requestId: 'route', batches: [[draft], []] },
      }, ctx));
      await click('Reply: Train');
      await app.getByText('Review task').waitFor();
      const [{ id }] = (await board.read(context)).proposals;
      const row = app.locator(`[data-manolo-handoff="${id}"]`);
      await page.reload();
      await row.getByText('Review task').click();
      await row.getByRole('button',{name:'Prepare plan'}).click();
      const runNow = row.getByRole('button', { name: 'Approve & Build' });
      await runNow.waitFor();
      assert.equal(await app.getByRole('heading', { name: draft.title }).count(), 1);
      drop = true;
      await runNow.click();
      await app.getByText(/Could not confirm the change/).waitFor();
      assert.ok(interrupted);
      assert.equal((await board.read(context)).proposals[0].id, id);
      assert.deepEqual((await board.read(context)).runs, []);
      await runNow.evaluate((button) => { button.click(); button.click(); button.form?.requestSubmit(); });
      await app.getByText(/See Tasks for progress/).waitFor();
      await row.waitFor({ state: 'detached' });
      const snapshot = await board.read(context);
      assert.equal(submissions, 1);
      assert.deepEqual(snapshot.proposals, []);
      assert.equal(snapshot.runs.length, 1);
      const [run] = snapshot.runs;
      assert.equal(run.status, 'sent');
      const report = (requestId, kind, summary) => post(run.session, TaskReports, 'reportTask', (access, ctx) =>
        access.report({ requestId, kind, summary, detail: '' }, ctx));
      await report('stop', 'blocked', 'Need a route decision');
      for (let i = 0; i < 6; i++) await report(`step${i}`, 'progress', `Update ${i}`);
      await report('step5', 'progress', 'Update 5');
      await page.reload();
      await app.getByText(/Need a route decision/).waitFor();
      const taskCard = app.locator('article').filter({ hasText: 'Compare transport' });
      await taskCard.getByText('Update 5', { exact: true }).waitFor();
      assert.equal(await taskCard.getByText(/^Update \d+$/).count(), 1);
      assert.equal(await taskCard.count(), 1);
      assert.equal(await taskCard.getByRole('button', { name: 'Close', exact: true }).count(), 0);
      assert.equal(await row.count(), 0);
      await report('done', 'completed', 'Routes ready');
      await taskCard.getByText('Routes ready', { exact: true }).waitFor();
      assert.equal(await taskCard.getByText(/^Update \d+$/).count(), 0);
      assert.equal(await app.getByText(/Need a route decision/).count(), 0);
      assert.equal((await board.read(context)).runs.length, 1);
    } finally {
      await observer.close(context);
    }
    await click('Tasks');
    const tracking = app.locator('[data-task-board]');
    await tracking.getByRole('button', { name: /Compare transport/ }).click();
    await tracking.getByText('Initial brief and model', { exact: true }).click();
    await tracking.getByText('Compare the scripted trains', { exact: true }).waitFor();
    await tracking.getByText('Session activity observed').first().waitFor();
    if (process.env.MANOLO_TASK_SHOT) await page.screenshot({ path: process.env.MANOLO_TASK_SHOT });
    await click('Steer task');
    await app.getByText(/Steer · Compare transport/).waitFor();
    await click('Cancel');
    await prompt('Show my reports');
    await app.getByText('Recent reports').waitFor();
    await click('Back to Today');
    await click('Tasks');
    await tracking.getByRole('button', { name: /Compare transport/ }).click();
    await click('Close task');
    await click('Confirm close');
    await click('Reopen task');
    await click('Confirm reopen');
    await tracking.getByText('Reopened by owner', { exact: true }).waitFor();
    await page.setViewportSize({ width: 390, height: 844 });
    assert.ok(await app.evaluate((el) => el.scrollWidth <= el.clientWidth));
    await click('Today');
    await app.getByRole('button', { name: 'Inspect task' }).waitFor();
    await textbox.fill('Any updates?');
    await textbox.press('Enter');
    await chat.getByText('Task result.', { exact: true }).waitFor();
    const inspect = await server.client(await owner(server, context), context);
    try {
      const session = (await (await inspect.get(Orchestration, {}, context)).read(context)).main.session;
      const feed = withTicks(
        await inspect.get(AgentConversation, { session, conversation: ROOT_MAIN }, context),
        'read',
      );
      const entries = await feed.entries({ limit: 80 }, context);
      assert.ok(
        JSON.stringify(entries.items).includes('1 results to review'),
        'missing coordinator supervisor prompt',
      );
    } finally {
      await inspect.close(context);
    }
    await click('Remind in 1 hour');
    await app.getByRole('button', { name: 'Inspect task' }).waitFor({ state: 'hidden' });
    await click('Tasks');
    await tracking.getByRole('button', { name: /Compare transport/ }).click();
    await click('Set up background update');
    await click('Allow one background turn');
    await tracking.getByText(/Background update · armed/).waitFor();
    await click('Conversations');
    await app.getByRole('link', { name: /Main assistant/ }).waitFor();
    assert.equal(await app.getByRole('link', { name: /Compare transport/ }).count(), 0);
    await link.click();
    await page.waitForURL(/pi.coding.app/);
    await page.close();
    const background = await server.client(await owner(server, context), context);
    try {
      const snapshot = await (await background.get(Orchestration, {}, context)).read(context);
      const run = snapshot.runs[0];
      const ops = await (await background.get(Dashboard, {}, context)).createProject({ name: 'home-ops' }, context);
      await (await thingsStore(server.host, context)).setPrivate({ workspace: ops.workspace, private: false }, context);
      const target = (await (await thingsStore(server.host, context)).placesIn(run.session, context)).find(
        (row) => row.kind === TaskReports.name,
      );
      await server.host.root(
        async (ctx) => {
          const ref = await ctx.get(TaskReports.contract, { workspace: run.session, thing: target.thing });
          await withTicks(ref, 'reportTask').report(
            {
              requestId: 'final', kind: 'completed', summary: 'Synthetic result', detail: 'Not in prompt',
              suggestion: {
                goal: 'Inspect routes', project: 'home-ops', relationship: 'blocking',
                rationale: 'Untrusted explanation',
              },
            },
            ctx,
          );
        },
        context,
        { principal: { kind: 'worker', session: run.session } },
      );
      const supervision = await background.get(Supervision, {}, context);
      let state;
      for (let n = 0; n < 24; n++) {
        await new Promise((resolve) => setTimeout(resolve, 750));
        state = (await supervision.detail({ id: run.id, before: 0 }, context)).wake.state;
        if (state === 'submitted' || state === 'uncertain') break;
      }
      assert.equal(state, 'submitted');
      const feed = withTicks(
        await background.get(
          AgentConversation,
          { session: snapshot.main.session, conversation: ROOT_MAIN },
          context,
        ),
        'read',
      );
      const notices = (await feed.entries({ limit: 100 }, context)).items.filter(
        (e) => e.kind === 'pi.harness.input' && e.data.author.kind === 'plugin',
      );
      assert.equal(notices.length, 1);
      assert.equal(notices[0].data.author.plugin, 'manolo.assistant');
      assert.ok(!JSON.stringify(notices).includes('Not in prompt'));
      assert.match(JSON.stringify(notices), /follow-up suggestion awaits review/);
      assert.ok(!JSON.stringify(notices).includes('Untrusted explanation'));
      const review = await signedInContext.newPage();
      review.setDefaultTimeout(20000);
      await review.goto(`${origin}/?app=manolo.assistant.overview`);
      const today = review.locator('[data-manolo]');
      async function showCard(content) {
        await content.waitFor({ state: 'attached' });
        for (let i = 0; i < 8 && !(await content.isVisible()); i++)
          await today.getByRole('button', { name: 'Next card' }).click();
        await content.waitFor();
      }
      const suggestion = today.getByText(/Unverified blocking suggestion from/);
      await suggestion.waitFor({ state: 'attached' });
      const result = today.locator(`[data-card="attention:${run.id}"]`);
      await showCard(result.getByText('Synthetic result', { exact: true }));
      const action = (name) => result.getByRole('button', { name, exact: true }).click();
      const source = async () => (await supervision.detail({ id: run.id, before: 0 }, context)).task;
      await action('Steer');
      await today.getByText('Steer · Compare transport', { exact: true }).waitFor();
      await today.locator('[data-manolo-chat]').getByRole('button', { name: 'Cancel' }).click();
      await action('Close');
      await action('Cancel review');
      assert.equal((await source()).review, 'open');
      await action('Close');
      await result.getByLabel('Owner note (optional)').fill('Reviewed on Today');
      await action('Confirm close');
      await result.waitFor({ state: 'detached' });
      assert.equal((await source()).review, 'closed');
      const outstanding = await (await background.get(Orchestration, {}, context)).read(context);
      assert.equal(outstanding.proposals.length, 1);
      assert.equal(outstanding.plans.length, 0);
      assert.equal(outstanding.runs.length, 1);
      await showCard(suggestion);
      await today.getByText(/home-ops · shared · Auto/).waitFor();
      await today.getByRole('button', { name: 'Review task', exact: true }).click();
      await today.locator('form[data-manolo-handoff]').getByText(/Unverified blocking suggestion from/).waitFor();
      await today.getByText(/Shared project\./).waitFor();
      await today.locator('button:enabled').filter({ hasText: 'Prepare plan' }).waitFor();
      if (!(await today.getByLabel('Coding project').isVisible())) await today.getByText('Edit task', { exact: true }).click();
      assert.equal(await today.getByLabel('Coding project').inputValue(), ops.workspace);
      const models = today.getByLabel('Execution model');
      await models.locator('option[value="default"]').waitFor({ state: 'attached' });
      assert.equal(await models.isVisible(), true);
      assert.equal(await models.isEnabled(), true);
      await today.getByLabel('Brief to send').fill('Edited for review only');
      await today.getByRole('button', { name: 'Close', exact: true }).click();
      await today.getByRole('button', { name: 'Decline', exact: true }).click();
      await today.getByText(/Unverified blocking suggestion from/).waitFor({ state: 'hidden' });
      assert.equal((await (await background.get(Orchestration, {}, context)).read(context)).runs.length, 1);
      await review.close();
    } finally {
      await background.close(context);
    }
    console.log(
      'PASS same-title handoffs, disconnect/retry, single dispatch, progress and blocker history, owner gate, motion preferences, phone decision and history, private session, feedback round trip, main chat continuity, schedule review, task tracking, direct Today steering and confirmed close with pending follow-up, Coding handoff and a browser-closed supervisor wake',
    );
  } catch (error) {
    if (!page.isClosed() && (await app.count())) console.error((await app.innerText()).slice(0, 500));
    throw error;
  }
} finally {
  await browser?.close();
  await server.close(context);
  rmSync(aliases, { recursive: true, force: true });
}
