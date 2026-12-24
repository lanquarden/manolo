// A real app and owner sign-in, entirely inside stock Roam's disposable test server.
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
  const report = {
    requestId: 'trains', kind: 'completed', summary: 'Take the **direct train**.',
    detail: [
      '**Evidence**', '- 42 minutes on [Line A](https://example.org/a)', '- 60 minutes with a transfer', '',
      '**Caveats** · *Weekdays only.*', '', '**Artifacts** · `times.csv`', '', '**Next action** · Check the fare.',
    ].join('\n'),
  };
  const provider = await testModelProvider(server, {
    workspace: (await thingsStore(server.host, context)).pi,
    by: { kind: 'person', person, name }, name: 'Report fixture',
    script: [callAnswer('codemode', {
      code: `return await tools.manolo__assistant__task_reports__report(${JSON.stringify(report)})`,
    }), [
      'Full comparison', '', '1. First route', '2. Second route', '',
      '[unsafe](javascript:alert(1)) ![pixel](https://example.org/pixel) <img src=x onerror=alert(1)>',
      '', '```text', 'long-row'.repeat(900), '```', '', 'End of comparison',
    ].join('\n')],
  }, context);
  const viewer = await server.client(await owner(server, context), context);
  const board = await viewer.get(Orchestration, {}, context);
  const { workspace } = await (await viewer.get(Dashboard, {}, context)).createProject({ name: 'Travel' }, context);
  const { runs: [run] } = await board.act({
    op: 'now', title: 'Compare transport', brief: 'Compare the scripted trains', workspace,
    provider, model: 'faux-1', requestId: 'approved-example', proposal: '',
  }, context);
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
  page.setDefaultTimeout(20000);
  const origin = `http://127.0.0.1:${server.port}`;
  await page.goto(`${origin}/_pi-roam/signed-in`);
  await page.evaluate(([key, value]) => localStorage.setItem(key, value), [SIGN_IN_STORAGE, token]);
  await page.goto(`${origin}/`);
  const tile = page.locator('[data-app-tile="tile"]');
  await tile.waitFor();
  assert.match(await tile.innerText(), /Manolo/);
  await tile.click();
  await page.waitForURL(/app=manolo\.assistant\.overview/);
  await page.goto(`${origin}/?app=manolo.assistant.overview`);
  const app = page.locator('[data-manolo]');
  try {
    const card = app.locator('article').filter({ hasText: 'Take the direct train' });
    await card.locator('summary').click();
    await card.getByText('End of comparison', { exact: true }).waitFor();
    assert.equal(await card.count(), 1);
    assert.equal(await card.locator('strong').first().innerText(), 'direct train');
    assert.equal(await card.locator('ul li').count(), 2);
    assert.equal(await card.locator('ol li').count(), 2);
    assert.equal(await card.locator('em').innerText(), 'Weekdays only.');
    assert.equal(await card.locator('pre code').evaluate(el => el.textContent.trim().length), 7200);
    assert.equal(await card.locator('img,script,iframe,form,input,a[href^="javascript:"]').count(), 0);
    assert.equal(await card.locator('a[href="https://example.org/a"]').getAttribute('rel'), 'noopener noreferrer');
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 });
      assert.ok(await app.evaluate(el => el.scrollWidth <= el.clientWidth));
      assert.ok(await card.evaluate(el => el.scrollWidth <= el.clientWidth));
      if (process.env.MANOLO_REPORT_SHOT) await card.screenshot({ path: `${process.env.MANOLO_REPORT_SHOT}-${width}.png` });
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
      const next = { requestId: 'changed', kind: 'blocked', summary: 'Fare unavailable', detail: 'No estimate' };
      await access.report(next, ctx);
      await access.report(next, ctx);
    }, context, { principal: { kind: 'worker', session: run.session } });
    await app.getByText('Fare unavailable', { exact: true }).waitFor();
    assert.equal(await app.getByText('End of comparison').count(), 0);
    assert.equal(await app.locator('article').filter({ hasText: 'Compare transport' }).count(), 1);
    await app.getByText(/No linked response/).waitFor();
    await app.getByRole('link', { name: /Open in Coding/ }).click();
    await page.waitForURL(/pi.coding.app/);
    console.log('PASS report Markdown, long reply, mobile and desktop, stale replacement, session navigation');
  } finally {
    await viewer.close(context);
  }
} finally {
  await browser?.close();
  await server.close(context);
  rmSync(aliases, { recursive: true, force: true });
}
