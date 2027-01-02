import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { BACKGROUND_CONTEXT as ctx, PI_WORKSPACE, SIGN_IN_STORAGE, withTicks, Workspace } from '@earendil-works/pi-roam/v1';
import { SignIns } from '@earendil-works/pi-roam/v1/server/sign-in';
import { owner, person, testServer } from '@earendil-works/pi-roam/v1/testing';
import { describe, select } from '../updates/release.mjs';
import { build } from '../updates/scripts/publish.mjs';
import { healthCheck } from '../updates/controller.mjs';
import { usageArtifact } from './usage-proof/artifact.mjs';

test('standalone Usage has an independent, default-off read permission', async () => {
  const built = await build();
  const usage = built.filter((item) => item.name === 'manolo.usage');
  assert.equal(usage.length, 1);
  const artifact = usage[0];
  assert.equal(artifact.version, '0.1.4');
  assert.equal(artifact.files.length, 13);
  for (const removed of ['usage-query.ts', 'usage-schema.ts', 'usage-attempts.ts', 'usage-tasks.ts', 'usage.ts', 'usage-collector.ts']) {
    assert.equal(artifact.files.some((file) => file.path === removed), false, removed);
  }
  const manifest = { artifacts: built.map(describe) };
  assert.deepEqual(select(manifest, {}), []);
  for (const grant of ['checkpoints','assistant','orchestration']) {
    assert.throws(() => select(manifest, { 'manolo.usage': [grant] }), /approval required/);
  }
  assert.deepEqual(select(manifest, { 'manolo.usage': ['usage-read'] }).map((item) => item.name), ['manolo.usage']);
  const direct = await usageArtifact();
  assert.equal(direct.version, '0.1.4');
  assert.deepEqual(artifact.files.map((file) => [file.path, file.sha256]), direct.files.map((file) => [file.path, file.sha256]));
});

test('packaged Home, Kurowire and Usage: scoped owner report, guest/worker denial and sign-out clearing', {timeout: 60000}, async t => {
  const dir = mkdtempSync(join(import.meta.dirname,'.up-'));
  t.after(() => rmSync(dir, {recursive:true,force:true}));
  const ordinary = await build();
  const artifacts = ordinary.filter(a => ['manolo.home','manolo.kurowire','manolo.usage'].includes(a.name));
  assert.deepEqual(artifacts.map(a => a.name), ['manolo.home','manolo.kurowire','manolo.usage']);
  const plugins = [];
  for (const artifact of artifacts) {
    const root = join(dir,artifact.name);
    for (const file of artifact.files) {
      mkdirSync(dirname(join(root,file.path)),{recursive:true});
      writeFileSync(join(root,file.path), Buffer.from(file.content,'base64'), {flag:'wx'});
    }
    plugins.push(root);
  }
  const { Report } = await import(pathToFileURL(join(dir,'manolo.usage/contract.ts')).href);
  const previous = { MANOLO_USAGE_CONTROLLER:process.env.MANOLO_USAGE_CONTROLLER };
  process.env.MANOLO_USAGE_CONTROLLER = '1';
  previous.MANOLO_STATUS_V1 = process.env.MANOLO_STATUS_V1;
  for (const key of ['MANOLO_STATUS_DIR','MANOLO_DM_DIR','MANOLO_DISCORD_DIR','MANOLO_PROJECT_DIR']) {
    previous[key] = process.env[key];
    process.env[key] = join(dir,'absent');
  }
  process.env.MANOLO_STATUS_V1 = 'disabled';
  const server = await testServer({ plugins, dataDir:join(dir,'d') },ctx);
  t.after(async () => {
    await server.close(ctx);
    for (const key of ['MANOLO_STATUS_DIR','MANOLO_DM_DIR','MANOLO_DISCORD_DIR','MANOLO_PROJECT_DIR','MANOLO_STATUS_V1','MANOLO_USAGE_CONTROLLER']) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });
  await new Promise((resolve) => setTimeout(resolve, 150));
  await healthCheck(`http://127.0.0.1:${server.port}`,artifacts);
  const by = await owner(server,ctx);
  const client = await server.client(by,ctx);
  const pi = withTicks(await client.get(Workspace,{workspace:PI_WORKSPACE},ctx),'make');
  const folder = mkdtempSync(join(dir,'project-'));
  const { workspace } = await pi.makeWorkspace({kind:'pi.coding.project',name:'Synthetic',input:{folder,private:true}},ctx);
  const project = withTicks(await client.get(Workspace,{workspace},ctx),'make');
  const { workspace:session } = await project.makeWorkspace({kind:'pi.sessions.session',name:'Private',input:{shared:false}},ctx);
  const store = join(server.dataDir,'workers',session);
  mkdirSync(store,{recursive:true});
  const db = new DatabaseSync(join(store,'store.sqlite'));
  db.exec('CREATE TABLE "pi.harness.durable:entries" (id INTEGER PRIMARY KEY, record TEXT)');
  db.prepare('INSERT INTO "pi.harness.durable:entries" VALUES(1,?)').run(JSON.stringify({kind:'pi.assistant',model:[{
    timestamp:Date.now(), provider:'local', model:'fixture', stopReason:'stop', content:'DO NOT DISPLAY',
    usage:{ input:101, output:22 },
  }]}));
  db.close();
  const {workspace:hidden} = await project.makeWorkspace({kind:'pi.sessions.session',name:'Archived',input:{shared:false}},ctx);
  await withTicks(await client.get(Workspace,{workspace},ctx),'move').archiveWorkspace({workspace:hidden,archived:true},ctx);
  const old = join(server.dataDir,'workers',hidden);
  mkdirSync(old,{recursive:true});
  const hiddenDb = new DatabaseSync(join(old,'store.sqlite'));
  hiddenDb.exec('CREATE TABLE "pi.harness.durable:entries" (id INTEGER PRIMARY KEY, record TEXT)');
  hiddenDb.prepare('INSERT INTO "pi.harness.durable:entries" VALUES(1,?)').run(JSON.stringify({kind:'pi.assistant',model:[{
    timestamp:Date.now(), provider:'local', model:'hidden-marker', stopReason:'stop', usage:{input:900,output:99},
  }]}));
  hiddenDb.close();
  const guest = await person(server,{name:'Guest',in:[workspace],role:'admin'},ctx);
  for (const principal of [guest,{kind:'worker',session}]) {
    await assert.rejects(async () => {
      const other = await server.client(principal,ctx);
      const called = await other.get(Report,{},ctx);
      await called.report(ctx);
    }, /forbidden|owner|Usage unavailable/i);
  }
  const result = await (await client.get(Report,{},ctx)).report(ctx);
  const aggregate = JSON.parse(result.json);
  assert.equal(aggregate.totals.requests,1);
  assert.equal(aggregate.totals.tokens,123);
  assert.equal(aggregate.byProject[0].label,'Synthetic');
  assert.equal(aggregate.byAgent[0].label,'Unknown');
  for (const marker of ['DO NOT DISPLAY','hidden-marker',session,workspace]) {
    assert.equal(result.json.includes(marker),false,`JSON leaked ${marker}`);
    assert.equal(result.html.includes(marker),false,`HTML leaked ${marker}`);
  }
  const browser = await chromium.launch({executablePath:execFileSync('which',[process.env.CHROMIUM_BIN ?? 'chrome-headless-shell'],{encoding:'utf8'}).trim()});
  t.after(() => browser.close());
  const origin = `http://127.0.0.1:${server.port}`;
  const page = await browser.newPage({viewport:{width:390,height:844}});
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.routeWebSocket('**/*', socket => {
    if (new URL(socket.url()).origin === origin.replace('http:', 'ws:')) socket.connectToServer();
    else void socket.close();
  });
  page.setDefaultTimeout(12000);
  const signIn = await server.host.root(async root => (await root.get(SignIns,{})).issue({
    person:by.person, name:by.name, provider:'fixture', subject:by.person, label:'browser', kind:'browser',
  },root),ctx);
  await page.goto(`${origin}/_pi-roam/signed-in`);
  await page.evaluate(([key,token]) => localStorage.setItem(key,token),[SIGN_IN_STORAGE,signIn.token]);
  await page.goto(`${origin}/?app=manolo.usage.report`);
  const usage = page.locator('[data-usage]');
  await usage.getByRole('heading', {name:'Usage · last seven UTC days'}).waitFor();
  await usage.locator('[data-usage-report]').waitFor();
  await usage.locator('strong').filter({hasText:/^123$/}).waitFor();
  const text = await usage.innerText();
  assert.match(text,/Reporting window/);
  assert.match(text,/Coverage and gaps/);
  assert.match(text,/Recorded provider charges/);
  assert.match(text,/Catalogue estimates · not spend/);
  assert.match(text,/By model/);
  assert.match(text,/By project/);
  assert.match(text,/By agent/);
  for (const marker of ['DO NOT DISPLAY','hidden-marker',session,workspace]) assert.equal(text.includes(marker),false,`UI leaked ${marker}`);
  const refreshDb = new DatabaseSync(join(store,'store.sqlite'));
  refreshDb.prepare('INSERT INTO "pi.harness.durable:entries" VALUES(2,?)').run(JSON.stringify({kind:'pi.assistant',model:[{
    timestamp:Date.now(), provider:'local', model:'fixture', stopReason:'stop', responseId:'refresh-entry', usage:{ input:10, output:5 },
  }]}));
  refreshDb.close();
  await usage.getByRole('button',{name:'Refresh'}).click();
  await usage.locator('strong').filter({hasText:/^138$/}).waitFor();
  assert.doesNotMatch(await usage.innerText(),/DO NOT DISPLAY|hidden-marker/);
  assert.equal(await server.host.root(async root => (await root.get(SignIns,{})).revoke({person:by.person,signIn:signIn.signIn},root),ctx),true);
  await usage.waitFor({state:'detached'});
  assert.deepEqual(Object.keys(await server.workers(ctx)),[]);
});
