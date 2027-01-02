import { finish } from './check-fences.mjs';
import { checkQuestionAccess, installQuestionBarrier } from './check-question-access.mjs';
import { tmpdir } from 'node:os';
import { assertArtifact, cleanup, checkBroker } from '../broker/check.mjs';
import { checkDecisions } from './check-decisions.mjs';
import { checkCoordination } from './check-coordination.mjs';
import { build } from '../../updates/scripts/publish.mjs';
import { healthCheck } from '../../updates/controller.mjs';
import { assemble } from './build.mjs';
import { summarize } from './summary.ts';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { chromium } from 'playwright-core';
import {
  BACKGROUND_CONTEXT as ctx,
  Workspace,
  withTicks,
  SIGN_IN_STORAGE,
  until,
  withAbortSignal,
} from '@earendil-works/pi-roam/v1';
import { setRowFacts, Things } from '@earendil-works/pi-roam/v1/server';
import { AgentConversation, ROOT_MAIN, SessionWorkspace } from '@earendil-works/pi-roam/v1/sessions';
import { SignIns } from '@earendil-works/pi-roam/v1/server/sign-in';
import {
  owner,
  person as makePerson,
  testServer,
  thingsStore,
  TEST_MODEL_PROVIDER,
  testModelProvider,
  callAnswer,
} from '@earendil-works/pi-roam/v1/testing';
const data = {
  agents: [{ id: 'a' }, { id: 'b' }],
  questions: [{ session: 'a', closed: false }],
  tasks: [{ to: 'a', state: 'open' }],
  runs: [{ session: 'b', state: 'running' }],
  sectors: [{ report: { state: 'blocked', over: true } }, { report: { state: 'review' } }],
};
const summary = summarize([data, { ...data, sectors: [] }], new Map());
assert.deepEqual(
  [summary.agents, summary.running, summary.waiting, summary.review, summary.blocked],
  [2, 1, 1, 1, 0],
);
const failed = summarize([data, data], new Map([['a', 'failed'], ['b', 'failed']]));
assert.deepEqual([failed.failed, failed.running, failed.waiting], [2, 0, 0]);
console.log('PASS aggregate state');
await mkdir(join(import.meta.dirname, '../../.check'), { recursive: true });
process.umask(0o077);
const temp = await mkdtemp(join(import.meta.dirname, '../../.check/pair-'));
// Keep Roam's Unix socket under the platform path limit on long worktrees.
const originalTmp = process.env.TMPDIR;
const sockets = await mkdtemp(join(tmpdir(),'kw-'));
process.env.TMPDIR = sockets;
let server, browser, client, primaryFailed = false;
try {
  const output = join(temp, 'plugins');
  const managed = process.argv.includes('--managed');
  process.env.MANOLO_AUDITOR_V1=managed && process.argv.includes('--audit')?'enabled':'disabled';
  const trial = managed && process.argv.includes('--broker');
  const barrier = managed && process.argv.includes('--question-barrier');
  // Never read installation policy or credentials from the environment in a test.
  process.env.MANOLO_STATUS_V1=trial?'enabled':'disabled';
  process.env.MANOLO_STATUS_DIR=join(sockets,'site');
  process.env.MANOLO_DISCORD_DIR=join(sockets,'no-discord');
  process.env.MANOLO_DM_DIR=join(sockets,'no-dm');
  const pair = await assemble(output);
  await assert.rejects(assemble(output), { code: 'EEXIST' });
  const plugins = [pair.grid, pair.app];
  let component;
  if (managed) {
    component = (await build()).find(item => item.name === 'manolo.kurowire');
    const dir = join(temp, component.name);
    for (const {path,content} of component.files) {
      await mkdir(dirname(join(dir,path)), {recursive:true});
      await writeFile(join(dir,path), Buffer.from(content,'base64'), {flag:'wx'});
    }
    await assertArtifact(component,dir);
    if(process.argv.includes('--investigation-fault')) await (await import('./check-audit.mjs')).investigationFaults(dir);
    if (process.argv.includes('--audit-fault')) await (await import('./check-audit.mjs')).failReceipt(dir);
    if(process.argv.includes('--audit-barrier'))await (await import('./check-audit.mjs')).installAuditBarrier(dir,temp);
    if (barrier) await installQuestionBarrier(dir, temp);
    plugins.splice(0, 2, dir);
  }
  const { GridKind } = await import(join(plugins[0], 'contract.ts'));
  server = await testServer({ plugins: [...plugins, TEST_MODEL_PROVIDER] }, ctx);
  if (managed) await healthCheck(`http://127.0.0.1:${server.port}`, [component]);
  const by = trial ? await makePerson(server,{name:'Trial owner'},ctx) : await owner(server, ctx);
  if (trial) await (await thingsStore(server.host,ctx)).setOwner({person:by.person,owner:true},ctx);
  const { person, name } = by;
  const { pi } = await thingsStore(server.host, ctx);
  const { token } = await server.host.root(
    async (c) =>
      (await c.get(SignIns, {})).issue(
        { person, name, provider: 'test', subject: person, label: 'test', kind: 'browser' },
        c,
      ),
    ctx,
  );
  client = await server.client(by, ctx);
  const root = withTicks(await client.get(Workspace, { workspace: pi }, ctx), 'make');
  const { workspace } = await root.makeWorkspace(
    { kind: 'pi.coding.project', name: 'Private demo', input: { folder: temp, private: true } },
    ctx,
  );
  const shared = await root.makeWorkspace(
    { kind: 'pi.coding.project', name: 'Shared demo', input: { folder: temp, private: false } },
    ctx,
  );
  const other = withTicks(await client.get(Workspace, { workspace: shared.workspace }, ctx), 'make');
  await other.makeThing({ kind: GridKind.name, name: 'Shared team', input: {} }, ctx);
  const project = withTicks(await client.get(Workspace, { workspace }, ctx), 'make');
  const { thing } = await project.makeThing({ kind: GridKind.name, name: 'Home team', input: {} }, ctx);
  const second = await project.makeThing({ kind: GridKind.name, name: 'Personal team', input: {} }, ctx);
  const personal = withTicks(
    await client.get(GridKind.contract, { workspace, thing: second.thing }, ctx),
    'edit',
  );
  const provider = await testModelProvider(
    server,
    { workspace, by, name: 'Personal', script: trial ? [callAnswer('codemode',{code:'return await tools.manolo__kurowire__grid__request_status({});'}),'Requested'] : ['Idle'] },
    ctx,
  );
  const assistant = await personal.addAgent({ name: 'Assistant', model: { provider, model: 'faux-1', thinking: 'off' } }, ctx);
  const grid = withTicks(await client.get(GridKind.contract, { workspace, thing }, ctx), 'edit');
  async function agent(name, script) {
    const provider = await testModelProvider(server, { workspace, by, name, script }, ctx);
    return grid.addAgent({ name, model: { provider, model: 'faux-1', thinking: 'off' } }, ctx);
  }
  const task = { to: 'Analyst', title: 'Count', details: 'Count the letters in cat.' };
  const lead = await agent('Lead', [callAnswer('assign_task', { tasks: [task] }), 'Delegated', 'Received']);
  const analyst = await agent('Analyst', [
    callAnswer('ask_person', {
      about: 'Counting',
      questions: [
        { question: 'Include punctuation?', choices: ['Include', 'Exclude'], suggested: ['Exclude'] },
      ],
    }),
    'Waiting.',
    'Three letters.',
  ]);
  await grid.link({ a: lead.id, b: analyst.id }, ctx);
  await assert.rejects(grid.addAgent({ name: 'analyst' }, ctx), /already/);
  assert.equal(grid.agents.value.length, 2);
  console.log('PASS Kurowire duplicate refusal');
  browser = await chromium.launch({
    executablePath: execFileSync('which', [process.env.CHROMIUM_BIN ?? 'chrome-headless-shell'], {
      encoding: 'utf8',
    }).trim(),
  });
  const page = await (await browser.newContext()).newPage();
  page.setDefaultTimeout(25000);
  const origin = `http://127.0.0.1:${server.port}`;
  await page.goto(`${origin}/_pi-roam/signed-in`);
  await page.evaluate(([key, value]) => localStorage.setItem(key, value), [SIGN_IN_STORAGE, token]);
  await page.goto(`${origin}/?app=${component?.name ?? 'manolo.assistant'}.overview`);
  const app = page.locator('[data-manolo]');
  await app.getByText(/3 agents/).waitFor();
  assert.equal(await app.locator('canvas').count(), 1);
  await app.getByText(/Open grid · Personal team/).waitFor();
  assert.equal(await app.getByText(/Shared team/).count(), 0);
  await app.getByLabel(/^Send to/).selectOption({ label: 'Home team · Lead' });
  await grid.setSettings({ frozen: true }, ctx);
  await app.getByText('Frozen', {exact:true}).waitFor();
  assert.ok(await app.getByRole('button', { name: 'Send', exact: true }).isDisabled());
  await grid.setSettings({ frozen: false }, ctx);
  await app.getByLabel('Message').fill('Have Analyst count the letters in cat.');
  await app.getByRole('button', { name: 'Send', exact: true }).click();
  await app.getByText('Sent', { exact: true }).waitFor();
  if (!managed) await app.getByRole('button', { name: 'Answer · Counting' }).click();
  else await app.locator('[data-decision]').getByText('Counting', {exact:true}).first().waitFor();
  await app.locator('[data-kurowire-choice="Exclude"] input').check();
  await app.locator('[data-kurowire-send]').click();
  console.log('PASS inline Kurowire question');
  await until(
    grid.tasks,
    (rows) => rows.some((t) => t.state !== 'open'),
    withAbortSignal(AbortSignal.timeout(20000), ctx),
  );
  assert.equal(grid.tasks.value[0].state, 'done');
  assert.match((await grid.readTask({ id: grid.tasks.value[0].id }, ctx)).result, /Three letters/);
  await page.reload();
  await app.getByRole('button', { name: 'Open grid · Home team ↗' }).waitFor();
  await app.getByText(/3 agents/).waitFor();
  assert.equal(grid.tasks.value.length, 1);
  assert.equal(await app.locator('canvas').count(), 1);
  console.log('PASS Today → delegation → result → reload, one Orbit and one task');
  // Publish only synthetic row facts on a fresh, unused session. No model or
  // transcript is needed for an owner to see (or lose) the notice.
  if (!managed || (!trial && !process.argv.includes('--decisions'))) {
    const probe = await agent('Failure probe', ['Unexpected prompt']);
    const notice = app.locator('[data-session-failure]');
    const facts = (run, reason) => server.host.root(async c =>
      setRowFacts(await c.get(Things, {}), SessionWorkspace, {
        row: probe.id, touchedAt: Date.now(), attention: run === 'failed' ? 'failed' : 'none',
        summary: { run, reason, main: ROOT_MAIN, busy: 0, answeredAt: 0 },
      }, c), ctx);
    await facts('failed', 'model_error');
    await notice.getByText(/Failure probe: Model request failed/).waitFor();
    await facts('failed', '503 PRIVATE_SYNTHETIC_DETAIL');
    await notice.getByText(/Failure probe: Session failed/).waitFor();
    assert.doesNotMatch(await notice.innerText(), /503|PRIVATE_SYNTHETIC_DETAIL/);
    assert.equal(await notice.getByRole('button').count(), 1);
    await facts('busy', 'model_error');
    await notice.waitFor({state:'detached'});
    await facts('failed', 'model_error');
    await notice.waitFor();
    await facts('stopped', 'aborted');
    await notice.waitFor({state:'detached'});
    await facts('failed', 'model_error');
    // Inspect opens the worker, whose native idle report replaces injected
    // row facts. Verify revocation and restoration before opening it.
    await notice.getByText(/Failure probe: Model request failed/).waitFor();
    const store = await thingsStore(server.host, ctx);
    await store.setPrivate({ workspace, private: false }, ctx);
    await notice.waitFor({state:'detached'});
    await store.setPrivate({ workspace, private: true }, ctx);
    await notice.getByText(/Failure probe: Model request failed/).waitFor();
    const today = page.url();
    await notice.getByRole('button', {name: /Inspect session/}).click();
    await page.waitForURL(url => url.href !== today);
    await page.goto(today);
    await app.getByText(/4 agents/).waitFor();
    const feed = withTicks(
      await client.get(AgentConversation, { session: probe.id, conversation: ROOT_MAIN }, ctx), 'read',
    );
    const prompts = async () => (await feed.entries({ order: 'descending', limit: 30 }, ctx)).items
      .filter(e => e.model?.some(message => message.role === 'user')).length;
    assert.equal(await prompts(), 0);
    await grid.remove({ ids: [probe.id], archive: false }, ctx);
    await page.reload();
    await app.getByText(/3 agents/).waitFor();
    assert.equal(await notice.count(), 0);
    console.log('PASS sanitized terminal notice, inspection without prompts, recovery, stopped and lost visibility');
  }
  if (managed && !process.argv.includes('--audit')) assert.equal(await app.getByText('Session investigations',{exact:true}).count(),0);
  if (managed && !process.argv.includes('--audit')) assert.equal(await app.getByText('Lead metadata audits',{exact:true}).count(),0);
  if (managed) await checkBroker({page,dir:plugins[0],server,client,by,app,ctx,lead,agent:assistant,thing:second.thing,workspace,grid:personal,temp,trial});
  if (managed && process.argv.includes('--audit')) await (await import('./check-audit.mjs')).checkAudit({
    fault: process.argv.includes('--audit-fault'), barrier:process.argv.includes('--audit-barrier')?temp:null,
    dir:plugins[0], server, client, by, ctx, app, page, lead, analyst, thing, grid, auditor:assistant.id, source:second.thing, workspace,
  });
  else if (managed && (barrier || process.argv.includes('--question-access'))) await checkQuestionAccess({
    dir: plugins[0], workspace, server, client, by, app, page, ctx, analyst, thing, grid, root, temp, barrier,
  });
  else if (managed && process.argv.includes('--decisions')) await checkDecisions({
    dir: plugins[0], server, client, by, page, ctx, grid, thing, workspace, root, temp, shared,
  });
  else if (managed && !trial) await checkCoordination({dir:plugins[0],server,client,by,app,page,ctx,lead,analyst,thing,grid,root,temp,shared});
} catch (error) {
  primaryFailed = true;
  throw error;
} finally {
  await finish(primaryFailed, {
    broker: cleanup,
    browser: () => browser?.close(),
    client: () => client?.close(ctx),
    server: () => server?.close(ctx),
    sockets: async () => {
      try { await rm(sockets, {recursive:true,force:true}); }
      finally {
        if (originalTmp === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = originalTmp;
      }
    },
    temp: () => rm(temp, {recursive:true,force:true}),
  });
}

if (process.argv.length === 3 && process.argv[2] === '--managed') {
  console.log('managedGrid stage: completion');
  await import('./check-completion.mjs');
}
