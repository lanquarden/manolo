import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { execFileSync, spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';

if (process.argv[2] !== 'isolated') {
  const temp = await mkdtemp('/tmp/ar.');
  try {
    const child = spawnSync(process.execPath, ['--unhandled-rejections=strict', '--import',
      '@earendil-works/pi-roam/v1/testing/register', import.meta.filename, 'isolated'], {
      env: { HOME: temp, TMPDIR: temp, XDG_RUNTIME_DIR: temp, PATH: process.env.PATH,
        CHROMIUM_BIN: process.env.CHROMIUM_BIN || 'chrome-headless-shell' }, timeout: 120000, stdio: 'inherit',
    });
    if (child.error) throw child.error;
    assert.equal(child.status, 0);
  } finally { await rm(temp, { recursive: true, force: true }); }
} else await run();

async function run() {
  const temp = process.env.HOME;
  assert.ok(temp === process.env.TMPDIR && temp?.startsWith('/tmp/ar.'));
  process.umask(0o077);
  process.env.MANOLO_STATUS_V1 = 'disabled';
  for (const key of ['MANOLO_STATUS_DIR', 'MANOLO_DM_DIR', 'MANOLO_DISCORD_DIR']) {
    process.env[key] = join(temp, key);
    await mkdir(process.env[key]);
  }
  const { kurowireArtifact } = await import('../../updates/scripts/kurowire.mjs');
  const { install } = await import('./install.mjs');
  const { openLedger } = await import('./ledger.mjs');
  const { freshWorker } = await import('./native.mjs');
  const { randomUUID } = await import('node:crypto');
  const { chromium } = await import('playwright-core');
  const { callerKeyOf, BACKGROUND_CONTEXT: ctx, SIGN_IN_STORAGE } = await import('@earendil-works/pi-roam/v1');
  const { OwnerAccess } = await import('@earendil-works/pi-roam/v1/server');
  const { SignIns } = await import('@earendil-works/pi-roam/v1/server/sign-in');
  const { owner, person, testServer, TEST_MODEL_PROVIDER } = await import('@earendil-works/pi-roam/v1/testing');
  const artifact = await kurowireArtifact(resolve(import.meta.dirname, '../..'));
  const dir = join(temp, artifact.name);
  await symlink(resolve(import.meta.dirname, "../../node_modules"),join(temp,"node_modules"),"dir");
  for (const { path, content } of artifact.files) {
    const file = join(dir,path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, Buffer.from(content,'base64'), { flag: 'wx' });
  }
  const seam = await install(dir);
  const { Reports } = await import(join(dir,'fixture-report.ts'));
  const home = randomUUID(), path = join(temp,'private.sqlite');
  let server, browser, ledger;
  const seen = [], jobs = [];
  const gate = Promise.withResolvers();
  async function signIn(by) {
    return server.host.root(async r => (await r.get(SignIns,{})).issue({person:by.person,name:by.name,
      provider:'test',subject:by.person,label:'Offline reports',kind:'browser'},r),ctx);
  }
  function bind() {
    const current = server, index = ledger;
    seam.bind(server.dataDir, { home, ledger, launch(actor, reservation) {
      const job = (async () => {
        const report = await freshWorker(current, actor, reservation.report, { tag:'FIXTURE_TOPIC', seen });
        await gate.promise;
        await current.host.root(async r => {
          const authority = await r.get(OwnerAccess,{callerKey:callerKeyOf({kind:'person',person:actor.person})});
          const page = await (await r.get(SignIns,{})).rows.ofPersonByLastUse.page({person:actor.person},32,r);
          assert.ok(!page.next && page.items.some(s=>s.signIn===actor.signIn));
          assert.ok(authority.state.value.kind==='live' && authority.owner.value);
          index.acknowledge(actor,reservation.ref,report);
        },ctx);
      })();
      // Always observed; the test joins jobs explicitly before server restart or teardown.
      void job.catch(()=>{});
      jobs.push(job);
    }});
  }
  const base = () => `http://127.0.0.1:${server.port}`;
  async function pageFor(token) {
    const client = await browser.newContext();
    // Conventional test sign-in with no external provider. Refuse all browser egress.
    await client.route('**/*', route => route.request().url().startsWith(base()+'/') ? route.continue() : route.abort());
    const page = await client.newPage();
    page.setDefaultTimeout(15000);
    await page.goto(base()+'/_pi-roam/signed-in');
    await page.evaluate(([k,v])=>localStorage.setItem(k,v),[SIGN_IN_STORAGE,token]);
    await page.goto(base()+'/?app=manolo.kurowire.overview');
    return { client, page, view: page.locator('[data-audit-reports]') };
  }
  try {
    browser = await chromium.launch({executablePath:execFileSync('which',[process.env.CHROMIUM_BIN],{encoding:'utf8'}).trim(),args:['--disable-background-networking']});
    server = await testServer({plugins:[dir,TEST_MODEL_PROVIDER],dataDir:join(temp,'d')},ctx);
    ledger = openLedger(path,home,{create:true});
    bind();
    const by = await owner(server,ctx), signed = await signIn(by);
    const guest = await person(server,{name:'Fixture guest'},ctx), guestSignIn = await signIn(guest);
    const guestClient = await server.client({...guest,signIn:guestSignIn.signIn},ctx);
    await assert.rejects(async ()=>(await guestClient.get(Reports,{},ctx)).list({},ctx));
    await guestClient.close(ctx);
    const page = await pageFor(signed.token);
    await page.view.getByRole('button',{name:'Request Failures report'}).click();
    await page.view.getByText('Pending — not delivered; no automatic retry',{exact:false}).waitFor();
    assert.equal(await page.view.getByRole('button',{name:'Retrieve Failures report'}).count(),0);
    assert.equal(jobs.length,1);
    gate.resolve(); await jobs[0];
    await page.view.getByRole('button',{name:'Refresh reports'}).click();
    await page.view.getByText('Worker acknowledged — report not retrieved',{exact:false}).waitFor();
    assert.equal(await page.view.locator('[data-audit-report-detail]').count(),0);
    await page.client.close();
    seam.unbind(server.dataDir); ledger.close(); ledger=undefined;
    server=await server.restart(ctx);
    ledger=openLedger(path,home); bind();
    const reopened=await pageFor(signed.token);
    await reopened.view.getByRole('button',{name:'Retrieve Failures report'}).click();
    await reopened.view.getByText('Observed · 8 scanned · 1 failures').waitFor();
    await reopened.view.getByRole('button',{name:'Review evidence 1'}).click();
    await reopened.view.getByText('Synthetic worker failure',{exact:true}).waitFor();
    assert.equal(jobs.length,1); assert.equal(seen.length,1);
    const another=await pageFor((await signIn(by)).token);
    await another.page.locator('[data-audit-reports][data-status="ready"]').waitFor();
    assert.equal(await another.view.getByRole('button',{name:'Retrieve Failures report'}).count(),0);
    await another.client.close();
    await reopened.view.getByRole('button',{name:'Revoke Failures report'}).click();
    await reopened.view.getByText('Revoked',{exact:false}).waitFor();
    assert.equal(await reopened.view.locator('[data-audit-report-detail]').count(),0);
    await reopened.client.close();
    // A separate report must remain valid while its sign-in ends. Otherwise
    // report revocation alone could make this authorization regression pass.
    const live = await signIn(by);
    const active = await pageFor(live.token);
    await active.view.getByRole('button',{name:'Request Failures report'}).click();
    await active.view.getByText('Pending — not delivered; no automatic retry',{exact:false}).waitFor();
    assert.equal(jobs.length,2);
    await jobs[1];
    await active.view.getByRole('button',{name:'Refresh reports'}).click();
    await active.view.getByRole('button',{name:'Retrieve Failures report'}).click();
    await active.view.getByRole('button',{name:'Review evidence 1'}).click();
    const detail = active.view.locator('[data-audit-report-detail]');
    await detail.getByText('Synthetic worker failure',{exact:true}).waitFor();
    const actor = { home, person: by.person, signIn: live.signIn };
    const [{ref, state}] = ledger.list(actor);
    assert.equal(state,'retrieved');
    const [key] = ledger.retrieve(actor,ref).evidence;
    const ended = await server.host.root(async (root) => {
      const signIns = await root.get(SignIns, {});
      assert.equal(await signIns.revoke({ person: by.person, signIn: live.signIn }, root), true);
      return signIns.verify(live.token, root);
    }, ctx);
    assert.equal(ended, null);
    // No refresh or page teardown before checking the live view clears.
    await detail.waitFor({state:'hidden'});
    assert.equal(ledger.list(actor)[0].state,'retrieved');
    assert.equal(ledger.evidence(actor,ref,key).kind,'failure');
    await active.client.close();

    const replacement = await signIn(by);
    const next = await pageFor(replacement.token);
    await next.page.locator('[data-audit-reports][data-status="ready"]').waitFor();
    assert.equal(await next.view.getByRole('button',{name:'Retrieve Failures report'}).count(),0);
    await next.client.close();
    // Bypass UI discovery over an actual bearer-authenticated loopback link:
    // even possession of both exact references must not authorize retrieval.
    const {createHost,webSocketLink} = await import('@earendil-works/chord');
    const {WebSocket} = await import('ws');
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}/chord`, {
      headers: {authorization: `Bearer ${replacement.token}`},
    });
    const rpc = createHost({onError: () => {}});
    try {
      rpc.connect(webSocketLink(socket),{principal:{kind:'server'}},ctx);
      await rpc.load([],ctx);
      const reports = await rpc.get(Reports,{},ctx);
      assert.deepEqual(await reports.list({},ctx),[]);
      await assert.rejects(reports.retrieve({ref},ctx),/Report unavailable/);
      await assert.rejects(reports.evidence({ref,key},ctx),/Report unavailable/);
    } finally { await rpc.close(ctx); socket.close(); }
    assert.equal(jobs.length,2);
    console.log('PASS independent report revoke, live sign-in revoke clears displayed detail, replacement denies report and evidence');
  } finally {
    gate.resolve(); await Promise.allSettled(jobs);
    if(server) seam.unbind(server.dataDir);
    ledger?.close();
    try { await browser?.close(); } finally { try { await server?.close(ctx); } finally { seam.close(); } }
  }
}
