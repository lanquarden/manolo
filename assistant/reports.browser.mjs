import { useLocalPlanner } from './local-planner-fixture.mjs';
// A real app and owner sign-in, entirely inside stock Roam's disposable test server.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { withTicks } from '@earendil-works/pi-roam/v1';
import { BACKGROUND_CONTEXT as context, SIGN_IN_STORAGE } from '@earendil-works/pi-roam/v1';
import { SignIns } from '@earendil-works/pi-roam/v1/server/sign-in';
import {
  callAnswer,
  owner,
  person as makePerson,
  testServer,
  thingsStore,
  TEST_MODEL_PROVIDER,
  testModelProvider,
} from '@earendil-works/pi-roam/v1/testing';

import { TaskReports } from './plugin/reports.ts';
import { Supervision } from './plugin/supervision.ts';
import { Dashboard, Orchestration } from './plugin/contract.ts';

// Installed capabilities live in plugins/manolo.assistant, whose folder path also sets their order.
const aliases = mkdtempSync(join(tmpdir(), 'manolo-assistant-'));
const installed = join(aliases, 'manolo.assistant');
cpSync(join(import.meta.dirname, 'plugin'), installed, { recursive: true });
const homePlugin = join(aliases, 'manolo.home');
cpSync(join(import.meta.dirname, '../home/plugin'), homePlugin, { recursive: true });
const project = join(aliases, 'home-project');
mkdirSync(join(project, 'state'), { recursive: true });
// Deliberately incomplete local config: Home renders a stable diagnostic without contacting a worker.
writeFileSync(join(project, 'project.json'), '{}');
process.env.MANOLO_PROJECT_DIR = project;
const server = await testServer({ plugins: [installed, homePlugin, TEST_MODEL_PROVIDER] }, context);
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
  const report = {
    requestId: 'trains', kind: 'completed', summary: 'The direct train saves 18 minutes on weekdays.',
    detail: [
      '**Evidence**', '- [Line A](https://example.org/a) direct: 42 min', '- With a transfer: 60 min', '',
      '**Caveats** · *Weekend service not checked.*', '', '**Artifacts** · `times.csv`', '', '**Next action** · Compare fares before choosing.',
    ].join('\n'),
  };
  const provider = await testModelProvider(server, {
    workspace: (await thingsStore(server.host, context)).pi,
    by: { kind: 'person', person, name }, name: 'Report fixture',
    script: [callAnswer('codemode', {
      code: `return await tools.manolo__assistant__task_reports__report(${JSON.stringify(report)})`,
    }), [
      '### Full comparison', '', 'First line of the reply.\nSecond line of the reply.', '', '1. First route', '2. Second route', '',
      '[unsafe](javascript:alert(1)) ![pixel](https://example.org/pixel) <img src=x onerror=alert(1)>',
      '', '```text', 'alpha = 42', 'beta = 60', 'long-row'.repeat(900), '```', '', 'End of comparison',
    ].join('\n')],
  }, context);
  const viewer = await server.client(await owner(server, context), context);
  const board = await viewer.get(Orchestration, {}, context);
  await useLocalPlanner(board, context);
  const { workspace } = await (await viewer.get(Dashboard, {}, context)).createProject({ name: 'Travel' }, context);
  const { plans: [{id,revision,digest}] } = await board.act({
    op: 'prepare', original: 'Compare the scripted trains', title: 'Compare transport', brief: 'Compare the scripted trains', workspace,
    provider, model: 'faux-1', requestId: 'approved-example', proposal: '',
  }, context);
  const { runs: [run] } = await board.act({op:'approve', id, revision, digest, requestId:'report-build'},context);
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
  const signedInContext = await browser.newContext({
    viewport: { width: 1280, height: 1000 }, permissions: ['clipboard-read', 'clipboard-write'],
  });
  const page = await signedInContext.newPage();
  page.setDefaultTimeout(20000);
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
  // Use ranges only to locate glyphs, never to create the selection being tested.
  const glyph = (locator, end = false) => locator.evaluate((el, end) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const nodes = [];
    for (let node; (node = walker.nextNode());) if (node.data.trim()) nodes.push(node);
    const node = end ? nodes.at(-1) : nodes[0];
    const offset = end ? node.data.trimEnd().length - 1 : node.data.search(/\S/);
    const range = document.createRange();
    range.setStart(node, offset);
    range.setEnd(node, offset + 1);
    const { left, right, top, height } = range.getBoundingClientRect();
    return { x: end ? right - 1 : left + 1, y: top + height / 2 };
  }, end);
  async function drag(from, to) {
    const start = await glyph(from);
    const end = await glyph(to, true);
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(end.x, end.y, { steps: 15 });
    await page.mouse.up();
  }
  async function copySelection(expected) {
    const check = (actual) => typeof expected === 'string' ? assert.equal(actual, expected) : assert.match(actual, expected);
    check(await page.evaluate(() => getSelection().toString()));
    await page.evaluate(() => navigator.clipboard.writeText('unchanged synthetic clipboard'));
    await page.keyboard.press('ControlOrMeta+C');
    check(await page.evaluate(() => navigator.clipboard.readText()));
  }
  try {
    const card = app.locator('article').filter({ hasText: report.summary });
    // The card should be useful before expanding the separately sourced answer.
    await card.getByText('Compare fares before choosing.', { exact: false }).waitFor();
    // Two independent plans arrive during editing, before the active report in DOM order.
    const composer=app.getByRole('textbox',{name:'Message'});
    await composer.fill('Draft in progress');
    await composer.press('ArrowLeft');
    const bounds=await composer.boundingBox();
    for (const n of [1,2]) {
      const original=`  Task: Build a test view ${n}\n`;
      const result=await board.act({op:'prepare',original,brief:original,title:`Incoming ${n}`,workspace,
        model:'',provider:'',proposal:'',requestId:`incoming-${n}`},context);
      assert.equal(result.plans[n-1].original,original);
      assert.equal(result.plans[n-1].model,'faux-thinking');
      assert.equal(result.runs.length,1);
    }
    await app.getByText('3 / 3',{exact:true}).waitFor();
    assert.ok(await card.isVisible());
    assert.ok(await composer.evaluate(el=>el===document.activeElement && el.selectionStart===16 && el.value==='Draft in progress'));
    assert.deepEqual(await composer.boundingBox(),bounds);
    await app.getByRole('button',{name:'Next card'}).click();
    await app.getByRole('button',{name:'Revise'}).click();
    await app.getByLabel('Brief to send').fill('Unsent edit');
    await app.getByRole('button',{name:'Hide all'}).click();
    await app.getByRole('button',{name:'Inspect activity'}).waitFor();
    await app.getByRole('button',{name:'↑ Incoming 1'}).click();
    assert.equal(await app.getByLabel('Brief to send').inputValue(),'Unsent edit');
    await app.getByRole('button',{name:'Close',exact:true}).click();
    await app.getByRole('button',{name:'Cancel plan'}).click();
    await app.getByRole('button',{name:'↑ Incoming 2'}).click();
    await app.getByRole('button',{name:'Cancel plan'}).click();
    await app.getByRole('button',{name:'↑ Compare transport'}).click();
    assert.equal(await composer.inputValue(),'Draft in progress');
    assert.match(await card.innerText(), /direct: 42 min/);
    assert.match(await card.innerText(), /With a transfer: 60 min/);
    assert.equal(await card.locator('code').innerText(), 'times.csv');
    assert.equal(await card.getByText('End of comparison').count(), 0);
    await card.locator('h3').scrollIntoViewIfNeeded();
    await drag(card.locator('h3'), card.getByText(report.summary, { exact: true }));
    await copySelection(/^Compare transport\s+.*direct train saves 18 minutes on weekdays\.$/s);
    assert.equal(await card.locator('details').evaluate(el => el.open), false);
    assert.equal(await app.locator('[data-task-board]').count(), 0);
    if (process.env.MANOLO_REPORT_SHOT) await card.screenshot({ path: `${process.env.MANOLO_REPORT_SHOT}-overview.png` });
    const disclosure = card.locator('summary');
    await disclosure.press('Enter');
    await card.getByText('End of comparison', { exact: true }).waitFor();
    assert.equal(await card.count(), 1);
    assert.equal(await card.locator('strong').first().innerText(), 'Evidence');
    assert.equal(await card.locator('ul li').count(), 2);
    assert.equal(await card.locator('ol li').count(), 2);
    assert.equal(await card.locator('em').innerText(), 'Weekend service not checked.');
    const reply = card.locator('details[open]');
    const heading = reply.getByRole('heading', { name: 'Full comparison' });
    const prose = reply.locator('p').filter({ hasText: 'First line of the reply.' });
    // Keep both drag endpoints visible regardless of the number of task key rows above the card.
    await heading.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
    await drag(heading, prose);
    await copySelection(/^Full comparison\s+First line of the reply\.\nSecond line of the reply\.$/);
    assert.equal(await reply.count(), 1);
    await page.evaluate(() => {
      window.cardContextMenu = new Promise(resolve => {
        document.addEventListener('contextmenu', event => queueMicrotask(() => resolve(event.defaultPrevented)), { once: true });
      });
    });
    const right = await glyph(prose);
    await page.mouse.click(right.x, right.y, { button: 'right' });
    assert.equal(await page.evaluate(() => window.cardContextMenu), false, 'native contextmenu is not canceled');
    assert.equal(await reply.count(), 1);
    const code = reply.locator('pre code');
    await code.scrollIntoViewIfNeeded();
    const [start, end] = await code.evaluate(el => [0, 'alpha = 42\nbeta = 60\n'.length].map(offset => {
      const range = document.createRange();
      range.setStart(el.firstChild, offset);
      range.setEnd(el.firstChild, offset + 1);
      const { left, top, height } = range.getBoundingClientRect();
      return { x: left + 1, y: top + height / 2 };
    }));
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(end.x, end.y, { steps: 12 });
    await page.mouse.up();
    await copySelection(/^alpha = 42\nbeta = 60\n?$/);
    assert.equal(await reply.count(), 1);
    assert.match(await code.textContent(), /long-row\s*$/);
    assert.equal((await code.textContent()).match(/long-row/g).length, 900);
    assert.equal(await card.locator('img,script,iframe,form,input,a[href^="javascript:"]').count(), 0);
    assert.equal(await card.locator('a[href="https://example.org/a"]').getAttribute('rel'), 'noopener noreferrer');
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 });
      assert.ok(await app.evaluate(el => el.scrollWidth <= el.clientWidth));
      assert.ok(await card.evaluate(el => el.scrollWidth <= el.clientWidth));
      if (process.env.MANOLO_REPORT_SHOT) await card.screenshot({ path: `${process.env.MANOLO_REPORT_SHOT}-${width}.png` });
    }
    await disclosure.press('Space');
    await reply.waitFor({ state: 'hidden' });
    await disclosure.click();
    await heading.waitFor();

    const mobile = await browser.newContext({
      viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
      permissions: ['clipboard-read', 'clipboard-write'],
      storageState: await signedInContext.storageState(),
    });
    try {
      const phone = await mobile.newPage();
      phone.setDefaultTimeout(20000);
      await phone.goto(`${origin}/?app=manolo.assistant.overview`);
      const phoneCard = phone.locator('article').filter({ hasText: report.summary });
      await phoneCard.locator('summary').tap();
      const phoneHeading = phoneCard.getByRole('heading', { name: 'Full comparison' });
      await phoneHeading.scrollIntoViewIfNeeded();
      assert.equal(await phoneHeading.evaluate(el => getComputedStyle(el).userSelect), 'text');
      assert.equal(await phoneCard.locator('summary').evaluate(el => getComputedStyle(el).userSelect), 'none');
      const scroller = phone.locator('[data-stage]');
      // Chromium desktop emulation does not expose a native mobile selection menu.
      // Check a real touch pan here; long-press handles and Copy need a physical device.
      const touch = await mobile.newCDPSession(phone);
      const before = await scroller.evaluate(el => el.scrollTop);
      const { x, y } = await glyph(phoneHeading);
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
      for (let distance = 25; distance <= 200; distance += 25) {
        await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y - distance }] });
      }
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await phone.waitForFunction(before => document.querySelector('[data-stage]').scrollTop > before, before);
      assert.equal(await phoneCard.locator('details[open]').count(), 1);
    } finally {
      await mobile.close();
    }

    const sessionLink = card.getByRole('link', { name: /Open in Coding/ });
    assert.ok((await sessionLink.getAttribute('href')).includes(run.session));
    const store = await thingsStore(server.host, context);
    await store.setPrivate({ workspace: run.session, private: false }, context);
    await card.getByText(/Response unavailable/).waitFor();
    assert.equal(await card.getByText('End of comparison').count(), 0);
    await store.setPrivate({ workspace: run.session, private: true }, context);
    await card.getByText('End of comparison').waitFor();
    const target = (await store.placesIn(run.session, context))
      .find(row => row.kind === TaskReports.name);
    await server.host.root(async ctx => {
      const ref = await ctx.get(TaskReports.contract, { workspace: run.session, thing: target.thing });
      const access = withTicks(ref, 'reportTask');
      const next = {
        requestId: 'changed', kind: 'blocked', summary: 'Missing fares prevent a cost comparison.',
        detail: 'The direct route still saves 18 min on weekdays.\n\n**Next action** · Obtain the weekday fare sheet.',
      };
      await access.report(next, ctx);
      await access.report(next, ctx);
    }, context, { principal: { kind: 'worker', session: run.session } });
    await app.getByText('Missing fares prevent a cost comparison.', { exact: true }).waitFor();
    await app.getByText(/Obtain the weekday fare sheet/).waitFor();
    assert.equal(await app.getByText(report.summary).count(), 0);
    assert.equal(await app.getByText('End of comparison').count(), 0);
    assert.equal(await app.locator('article').filter({ hasText: 'Compare transport' }).count(), 1);
    await app.getByText(/No linked response/).waitFor();
    await app.getByRole('link', { name: /Open in Coding/ }).click();
    await page.waitForURL(/pi.coding.app/);
    await page.goto(`${origin}/?app=manolo.assistant.overview`);
    await app.getByRole('button', { name: 'Tasks', exact: true }).click();
    const boardView = app.locator('[data-task-board]');
    const task = boardView.getByRole('listitem').filter({ hasText: 'Compare transport' });
    const taskTitle = task.getByText('Compare transport', { exact: true });
    const inspect = task.getByRole('button', { name: 'Inspect task: Compare transport' });
    const details = boardView.getByRole('region', { name: 'Task details' });
    await taskTitle.scrollIntoViewIfNeeded();
    await drag(taskTitle, taskTitle);
    await copySelection('Compare transport');
    assert.equal(await details.count(), 0);
    await inspect.press('Enter');
    await details.getByRole('heading', { name: 'Compare transport' }).waitFor();
    await details.getByRole('button', { name: 'Back to board' }).press('Space');
    await details.waitFor({ state: 'hidden' });
    assert.ok(await inspect.evaluate(el => el === document.activeElement));
    await inspect.click();
    await details.waitFor();

    await page.goto(`${origin}/?app=manolo.home.start`);
    const home = page.locator('[data-home-task]');
    const homeHeading = home.getByRole('heading', { name: 'Needs you' });
    await homeHeading.scrollIntoViewIfNeeded();
    await drag(homeHeading, home.locator('[data-home-message]'));
    await copySelection(/^Needs you\s+Check the operator Project configuration\.$/);
    console.log('PASS Manolo card selection, native clipboard, controls, touch, report rendering and response access');
  } finally {
    await viewer.close(context);
  }
} finally {
  await browser?.close();
  await server.close(context);
  rmSync(aliases, { recursive: true, force: true });
}
