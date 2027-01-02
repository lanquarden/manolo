// Disposable homes, in-memory loopback OCI only. Never read external settings or signing material.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { generateKeyPairSync, sign } from 'node:crypto';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { healthCheck, prepareStartup, startUpdates } from './controller.mjs';
import { install, readReceipt, verifyInstalled } from './install.mjs';
import { createRegistry, manifestDigest } from './oci.mjs';
import { checkPolicy, describe, select, signedBytes, verifyArtifact, verifyRelease } from './release.mjs';
import { request } from './request.mjs';
import { testRegistry } from './test-registry.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { usageArtifact } from '../assistant/usage-proof/artifact.mjs';
import { classify } from '../scripts/ci-changes.mjs';
import { build, canary, promote } from './scripts/publish.mjs';

async function isolated(t, compatible = true) {
  const home = await mkdtemp(join(tmpdir(), 'usage-install-'));
  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const { port } = socket.address();
  socket.close();
  await once(socket, 'close');
  t.after(() => rm(home, { recursive:true, force:true }));
  const origin = `http://127.0.0.1:${port}`;
  return {home,origin,...await boot(t,home,origin,compatible)};
}

async function boot(t,home,origin,compatible = true) {
  const port = Number(new URL(origin).port);
  const cli = join(import.meta.dirname, '../node_modules/@earendil-works/pi-roam/dist/pi-roam.js');
  const child = spawn(process.execPath, [cli, 'server', '--pi', 'default', '--port', String(port)], {
    cwd: home, env: { HOME: home, PATH: process.env.PATH, LANG: 'C.UTF-8', MANOLO_STATUS_V1: 'disabled', MANOLO_USAGE_CONTROLLER:compatible ? '1' : undefined },
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  const closed = once(child, 'close');
  const shutdown = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  };
  t.after(shutdown);
  const [msg] = await Promise.race([once(child, 'message', { signal: AbortSignal.timeout(30000) }), closed]);
  assert.deepEqual(msg, { kind:'listening', port });
  return {child,shutdown};
}

// The production CLI must never include the offline candidate implicitly.
async function trialCatalog() {
  const ordinary = await build();
  assert.ok(!ordinary.some(item => item.name === 'manolo.usage'));
  return [...ordinary, await usageArtifact()];
}

test('offline-only catalog adds optional descriptor; signed stock install probes Home, Kurowire and Usage', async t => {
  const catalog = await trialCatalog();
  const usage = catalog.at(-1);
  assert.equal(usage.name, 'manolo.usage');
  assert.deepEqual(usage.capabilities, ['usage-read']);
  const manifest = { schema:1, sequence:1, channel:'canary', commit:'a'.repeat(40),
    artifacts:catalog.map(item => ({ ...describe(item), digest:manifestDigest('artifact', item) })) };
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const keys = { canary:publicKey.export({format:'pem',type:'spki'}) };
  const envelope = { manifest, signature:sign(null, signedBytes(manifest), privateKey).toString('base64') };
  assert.throws(() => verifyRelease({ ...envelope, manifest:{...manifest,sequence:2} }, keys, 'canary'), /Untrusted/);
  const verified = verifyRelease(envelope, keys, 'canary');
  const baseline = { 'manolo.home':['checkpoints'], 'manolo.kurowire':['assistant','orchestration'] };
  assert.deepEqual(select(verified, baseline).map(a => a.name), Object.keys(baseline));
  const grants = { ...baseline, 'manolo.usage':['usage-read'] };
  assert.throws(() => select(verified, {...grants,'manolo.assistant':['assistant']}), /cannot accompany/);
  assert.throws(() => select(verified, {...grants,'manolo.usage':['usage-read','assistant']}), /exactly/);
  assert.throws(() => select({ artifacts:[{...describe(usage),capabilities:['assistant']}] },
    {'manolo.usage':['assistant']}), /exactly/);
  assert.throws(() => checkPolicy({channel:'canary', grants}), /Invalid Usage policy/);
  const policy = checkPolicy({channel:'canary', grants:{...baseline,'manolo.usage':['usage-read-v1']}});
  const artifacts = select(verified, policy.grants).map(item => {
    const bytes = catalog.find(a => a.name === item.name);
    assert.equal(manifestDigest('artifact',bytes),item.digest);
    return verifyArtifact(bytes,item);
  });
  assert.deepEqual(artifacts.map(a => a.name), Object.keys(grants));
  const { home, origin } = await isolated(t);
  const digest = manifestDigest('release', envelope);
  const receipt = { active:{ digest,envelope,artifacts }, seen:{ canary:{digest,sequence:1} } };
  await install({home, artifacts, receipt, health:() => healthCheck(origin,artifacts)});
  assert.equal(await verifyInstalled({home,artifacts}),true);
  const active = (await readReceipt(home)).active;
  assert.deepEqual(active,receipt.active);
  assert.deepEqual(verifyRelease(active.envelope,keys,'canary'),manifest);
  const res = await fetch(`${origin}/__manolo/health/manolo.usage`, {headers:{origin},signal:AbortSignal.timeout(6000)});
  assert.equal(res.status,200);
  assert.deepEqual(await res.json(),{ok:true});
  assert.equal(artifacts.find(a => a.name === 'manolo.kurowire').version, '0.16.1');
  // Verify the actual generated server schema, not just the attribution fixture.
  const db = new DatabaseSync(join(home,'.local/share/pi/pis/default/server/store.sqlite'), { readOnly:true });
  try {
    db.prepare('SELECT id, grid, delivered, task, [task$v] FROM "manolo.kurowire.store:manolo.kurowire.tasks" LIMIT 0').all();
    db.prepare('SELECT workspace, parent, kind, private, archived FROM "pi.things.store:pi.things.workspaces" LIMIT 0').all();
  } finally { db.close(); }
});

const pair = () => generateKeyPairSync('ed25519', {
  publicKeyEncoding:{type:'spki',format:'pem'}, privateKeyEncoding:{type:'pkcs8',format:'pem'},
});
const baseline = { 'manolo.home':['checkpoints'], 'manolo.kurowire':['assistant','orchestration'] };
const enabled = { ...baseline, 'manolo.usage':['usage-read-v1'] };

async function feed(t) {
  const repository = await testRegistry(t);
  assert.match(repository,/^http:\/\/127\.0\.0\.1:/);
  const registry = createRegistry({repository});
  const dev = pair(), ops = pair();
  async function release(sequence, artifacts = undefined) {
    const digest = await canary({registry, artifacts:artifacts ?? await trialCatalog(), sequence,
      commit:sequence.toString(16).padStart(40,'0'), key:dev.privateKey});
    return promote({registry,digest,canaryKey:dev.publicKey,key:ops.privateKey,sequence});
  }
  return { repository, registry, release, canary:dev.publicKey, stable:ops.publicKey };
}

async function running(t, source, start = startUpdates, compatible = true) {
  const {home,origin,child,shutdown} = await isolated(t,compatible);
  const file = join(home,'policy.json');
  const env = { MANOLO_UPDATE_REPOSITORY:source.repository, MANOLO_UPDATE_INTERVAL:'86400',
    MANOLO_UPDATE_KEYS:home, MANOLO_UPDATE_POLICY:file };
  for (const channel of ['canary','stable']) await writeFile(join(home,channel+'.pem'),source[channel]);
  async function configure(grants, digest) {
    await writeFile(file+'.new',JSON.stringify({channel:digest ? 'pinned' : 'stable',digest,grants}));
    await rename(file+'.new',file);
  }
  await configure(baseline);
  const stop = await start({home,origin,env});
  let stopped = false;
  const halt = async () => { if (!stopped) { stopped = true; stop(); await shutdown(); } };
  t.after(halt);
  const ask = command => request(home,command);
  for (let i=0;i<400;i++) {
    const status = await ask('status');
    if (!status.busy && status.active) break;
    await delay(50);
  }
  const check = async (digest, grants) => {
    assert.equal(child.exitCode,null);
    const state = await readReceipt(home);
    assert.equal(state.active.digest,digest);
    assert.deepEqual(state.active.artifacts.map(a=>a.name), Object.keys(grants));
    await healthCheck(origin,state.active.artifacts);
    return state;
  };
  return {home,origin,child,ask,check,configure,env,halt};
}

test('running home preflights add, survives the next ordinary release and requires a stopped removal', async t => {
  const source = await feed(t);
  const first = await source.release(1);
  const {home,origin,env,ask,configure,check,halt} = await running(t,source);
  const before = await check(first,baseline);
  const marker = join(home,'manolo','retained-fixture');
  await writeFile(marker,'synthetic');
  const root = join(home,'.config/pi/server/default/plugins/manolo.usage');
  await assert.rejects(access(root),{code:'ENOENT'});
  assert.match((await ask('usage-check')).reason,/Pin the active digest/);
  await configure(baseline,first);
  const preview = await ask('usage-check');
  assert.equal(preview.action,'add');
  assert.equal(preview.selector,'usage-read-v1');
  assert.equal(preview.candidate.digest,first);
  assert.deepEqual(Object.keys(preview.candidate.versions),Object.keys(enabled));
  assert.deepEqual(await readReceipt(home),before);
  for (const invalid of [{...enabled,'manolo.assistant':['assistant']},
    {...enabled,'manolo.usage':['usage-read']}, {...enabled,'manolo.usage':['usage-read-v1','assistant']}]) {
    await configure(invalid,first);
    assert.equal((await ask('apply')).ok,false);
    await check(first,baseline);
    await assert.rejects(access(root),{code:'ENOENT'});
  }
  await configure(enabled,first);
  assert.deepEqual((await ask('check')).candidate,preview.candidate);
  assert.deepEqual((await ask('apply')).active,preview.candidate);
  await check(first,enabled);
  await access(join(root,'usage-scan.ts'));
  await configure(enabled);
  assert.equal((await ask('apply')).unchanged,true);
  const second = await source.release(2);
  assert.notEqual(first,second);
  assert.equal((await ask('apply')).active.digest,second);
  const next = await check(second,enabled);
  assert.equal(next.seen.stable.sequence,2);
  assert.deepEqual(next.active.envelope.manifest.artifacts,before.active.envelope.manifest.artifacts);
  await assert.rejects(source.release(3,await build()),/Refusing to drop Usage/);
  await configure(enabled,second);
  const removal = await ask('usage-check');
  assert.equal(removal.action,'remove');
  assert.deepEqual(Object.keys(removal.candidate.versions),Object.keys(baseline));
  assert.deepEqual(await readReceipt(home),next);
  assert.equal(removal.stopBeforePolicy,true);
  await halt();
  await configure(baseline,second);
  const finish = await prepareStartup({home,origin,env,usageProtocol:1});
  await assert.rejects(access(root),{code:'ENOENT'});
  const restarted = await boot(t,home,origin);
  await finish();
  const after = await readReceipt(home);
  assert.equal(after.active.digest,second);
  await restarted.shutdown();
  assert.deepEqual(after.active.artifacts,before.active.artifacts);
  assert.equal(await readFile(marker,'utf8'),'synthetic');
  await assert.rejects(access(root),{code:'ENOENT'});
});

test('56f1ad7 controller: unchanged selections continue; versioned grant refused; legacy raw grant reaches health but cannot activate', async t => {
  // Optional comparison with the actual prior controller, not an imitation
  // of its selector. Shallow checkouts may not contain the pinned commit.
  const base = '56f1ad7780be3306c07bad510aec68fecd6f3982';
  const git = (...args) => execFileSync('git',args,{cwd:import.meta.dirname,stdio:['ignore','pipe','pipe']});
  try { git('cat-file','-e',base+'^{commit}'); }
  catch { return t.skip('requires local 56f1ad7 object'); }
  const dir = await mkdtemp(join(tmpdir(),'usage-legacy-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  await mkdir(join(dir,'updates'));
  await symlink(join(import.meta.dirname,'../node_modules'),join(dir,'node_modules'));
  for (const name of ['controller','install','oci','request','release']) {
    await writeFile(join(dir,'updates',name+'.mjs'),git('show',base+':updates/'+name+'.mjs'));
  }
  const old = await import(pathToFileURL(join(dir,'updates/controller.mjs')));
  const oldRelease = await import(pathToFileURL(join(dir,'updates/release.mjs')));
  const source = await feed(t);
  const initial = await source.release(1,await build());
  const {home,ask,check,configure} = await running(t,source,old.startUpdates,false);
  await check(initial,baseline);
  const first = await source.release(2);
  assert.equal((await ask('apply')).active.digest,first);
  await check(first,baseline);
  const second = await source.release(3);
  assert.equal((await ask('apply')).active.digest,second);
  const state = await check(second,baseline);
  const manifest = state.active.envelope.manifest;
  assert.equal((await ask('usage-check')).ok,false);
  await configure(enabled);
  const incompatible = await ask('apply');
  assert.match(incompatible.reason,/Additional capability approval required/);
  await check(second,baseline);
  const olderRaw = {...baseline,'manolo.usage':['usage-read']};
  assert.deepEqual(oldRelease.select(manifest,olderRaw).map(a=>a.name),Object.keys(olderRaw));
  assert.equal(oldRelease.select(manifest,{'manolo.usage':['usage-read','assistant'],'manolo.assistant':['assistant']}).length,2);
  await configure(olderRaw);
  assert.ok((await ask('check')).candidate.versions['manolo.usage']);
  const result = await ask('apply');
  assert.match(result.reason,/Apply or health check failed/);
  await check(second,baseline);
  await assert.rejects(access(join(home,'.config/pi/server/default/plugins/manolo.usage')),{code:'ENOENT'});
  await configure(baseline);
  assert.equal((await ask('apply')).ok,true);
  await check(second,baseline);
});

test('pinned restart keeps Usage absent until normal apply and resumes only forward removal', async t => {
  const source = await feed(t);
  const digest = await source.release(1);
  const {home,origin,env,configure,check,halt} = await running(t,source);
  const before = await check(digest,baseline);
  const startup = (extra={}) => prepareStartup({home,origin,env,usageProtocol:1,...extra});
  const usage = join(home,'.config/pi/server/default/plugins/manolo.usage');
  const stateFile = join(home,'manolo/install/state.json');
  const journal = async () => JSON.parse(await readFile(stateFile,'utf8'));
  const absent = () => assert.rejects(access(usage),{code:'ENOENT'});
  await halt();
  // Policy projected, no updater turn yet. Only the exact verified pin is eligible.
  await configure(enabled);
  await assert.rejects(startup(),/Startup selection changed/);
  await configure(enabled,'sha256:'+'1'.repeat(64));
  await assert.rejects(startup(),/Startup selection changed/);
  for (const bad of [ {...enabled,'manolo.home':['checkpoints','extra']},
    {...enabled,'manolo-updates':['update-request']}, {...enabled,'manolo.usage':['usage-read']},
    {...enabled,'manolo.assistant':['assistant']}, {'manolo.home':['checkpoints'],'manolo.usage':['usage-read-v1']} ]) {
    await configure(bad,digest);
    await assert.rejects(startup(),/Startup selection changed|Invalid Usage policy/);
  }
  await configure(enabled,digest);
  await assert.rejects(startup({usageProtocol:0}),/Startup selection changed/);
  await writeFile(join(home,'stable.pem'),pair().publicKey);
  await assert.rejects(startup(),/Untrusted release/);
  await writeFile(join(home,'stable.pem'),source.stable);
  await mkdir(usage);
  await assert.rejects(startup(),/file mismatch/);
  await rm(usage,{recursive:true});
  assert.deepEqual(await readReceipt(home),before);
  const finishAdd = await startup();
  await absent();
  const stock = await boot(t,home,origin);
  await finishAdd();
  await absent();
  assert.deepEqual(await readReceipt(home),before);
  // Only the running signed updater may add it.
  const stop = await startUpdates({home,origin,env});
  try {
    for (let i=0;i<400 && (await request(home,'status')).busy;i++) await delay(50);
    assert.ok((await request(home,'status')).active.versions['manolo.usage']);
    await access(usage);
  } finally { stop(); await stock.shutdown(); }
  const full = await journal();
  assert.equal(full.pending,undefined);
  assert.equal(await startup(),undefined);
  await configure(baseline,digest);
  await assert.rejects(startup({usageProtocol:0}),/compatible enabled updater/);
  await assert.rejects(startup({env:{}}),/compatible enabled updater/);
  const reader = join(usage,'usage-scan.ts');
  const bytes = await readFile(reader);
  await writeFile(reader,'tampered');
  await assert.rejects(startup(),/file mismatch/);
  await writeFile(reader,bytes);
  // Normal removal writes its journal and swaps before discovery. Recreate
  // the exact state immediately before the single atomic rename, then resume.
  const staged = await startup();
  assert.equal(typeof staged,'function');
  await absent();
  assert.deepEqual((await journal()).pending,{removeUsage:digest});
  await rename(join(home,'manolo/install/work/removed-usage'),usage);
  const pinnedJournal = await journal();
  await writeFile(stateFile,JSON.stringify({...pinnedJournal,pending:{removeUsage:'another digest'}}));
  await assert.rejects(startup(),/Invalid Usage removal journal/);
  await writeFile(stateFile,JSON.stringify(pinnedJournal));
  const finish = await startup();
  assert.equal(typeof finish,'function');
  await absent();
  assert.deepEqual((await journal()).pending,{removeUsage:digest});
  // Process loss after the rename: a changed policy may not replay revoked files.
  await configure(enabled,digest);
  await assert.rejects(startup(),/removal incomplete/);
  await absent();
  await configure(baseline,digest);
  const retained = join(home,'.config/pi/server/default/plugins/manolo.home/server.ts');
  const original = await readFile(retained);
  await writeFile(retained,'drift');
  await assert.rejects(startup(),/file mismatch/);
  await writeFile(retained,original);
  const again = await startup();
  await absent();
  const second = await boot(t,home,origin);
  await configure(enabled,digest);
  await assert.rejects(again(),/Policy changed during startup/);
  await absent();
  assert.deepEqual((await journal()).pending,{removeUsage:digest});
  await second.shutdown();
  await configure(baseline,digest);
  const keyChange = await startup();
  const keyStock = await boot(t,home,origin);
  await writeFile(join(home,'canary.pem'),pair().publicKey);
  await assert.rejects(keyChange(),/Policy changed during startup/);
  await keyStock.shutdown();
  await writeFile(join(home,'canary.pem'),source.canary);
  const commit = await startup();
  await absent();
  const third = await boot(t,home,origin);
  await commit();
  assert.equal((await journal()).pending,undefined);
  const after = await readReceipt(home);
  assert.equal(after.active.digest,digest);
  assert.deepEqual(after.active.artifacts,before.active.artifacts);
  assert.deepEqual(after.seen,before.seen);
  await absent();
  await third.shutdown();
  assert.equal(await startup(),undefined);
  await absent();
});

test('hot Usage addition rechecks policy after the actual health response, before committing', async t => {
  const source = await feed(t);
  const digest = await source.release(1);
  const {home,origin,configure,check,ask} = await running(t,source);
  const before = await check(digest,baseline);
  await configure(enabled,digest);
  const fetch = globalThis.fetch;
  let changed = false;
  t.mock.method(globalThis,'fetch',async (url,options) => {
    const response = await fetch(url,options);
    if (!changed && url === `${origin}/__manolo/health/manolo.usage`) {
      assert.equal((await response.clone().json()).ok,true);
      await configure(baseline,digest);
      changed = true;
    }
    return response;
  });
  const result = await ask('apply');
  assert.equal(changed,true);
  assert.equal(result.reason,'Policy changed during apply');
  assert.deepEqual((await check(digest,baseline)).active,before.active);
  assert.equal(await verifyInstalled({home,artifacts:before.active.artifacts}),true);
});

test('interrupted addition and legacy hot-removal array cannot restore Usage on regrant', async t => {
  const source = await feed(t);
  const digest = await source.release(1);
  const {home,origin,env,configure,check,halt} = await running(t,source);
  const original = await check(digest,baseline);
  const full = [...original.active.artifacts,(await trialCatalog()).at(-1)];
  const file = join(home,'fixture-artifacts.json');
  const root = join(home,'.config/pi/server/default/plugins/manolo.usage');
  const startup = () => prepareStartup({home,origin,env,usageProtocol:1});
  async function interrupt(artifacts) {
    await writeFile(file,JSON.stringify(artifacts));
    const child = spawn(process.execPath,['--input-type=module','-e',`
      import { install } from ${JSON.stringify(new URL('./install.mjs',import.meta.url).href)};
      import { readFile } from 'node:fs/promises';
      const artifacts = JSON.parse(await readFile('fixture-artifacts.json','utf8'));
      await install({home:process.env.HOME, artifacts, health:async () => process.exit(73)});
    `],{cwd:home,env:{HOME:home,PATH:process.env.PATH},stdio:'ignore'});
    assert.equal((await once(child,'close'))[0],73);
    assert.ok(Array.isArray(JSON.parse(await readFile(join(home,'manolo/install/state.json'),'utf8')).pending));
  }
  await configure(enabled,digest);
  await interrupt(full);
  await access(root);
  await halt();
  const add = await startup();
  await assert.rejects(access(root),{code:'ENOENT'});
  const stock = await boot(t,home,origin);
  await add();
  const stop = await startUpdates({home,origin,env});
  try {
    for (let i=0;i<400 && (await request(home,'status')).busy;i++) await delay(50);
    assert.ok((await request(home,'status')).active.versions['manolo.usage']);
    await assert.rejects(install({home,artifacts:original.active.artifacts,health:assert.fail}),/requires stopped home/);
  } finally { stop(); await stock.shutdown(); }
  // Recreate the legacy array journal before and after the removal rename.
  const stateFile = join(home,'manolo/install/state.json');
  const fullState = JSON.parse(await readFile(stateFile,'utf8'));
  const pending = original.active.artifacts.map(({kind,name}) => ({kind,name}));
  await writeFile(stateFile, JSON.stringify({...fullState,pending:pending.slice(1)}));
  await assert.rejects(startup(),/Invalid legacy Usage removal/);
  await writeFile(stateFile, JSON.stringify({...fullState,pending}));
  await assert.rejects(startup(),/Usage removal incomplete/);
  await rename(root,join(home,'legacy-removed-usage'));
  await assert.rejects(startup(),/Usage removal incomplete/);
  await assert.rejects(access(root),{code:'ENOENT'});
  await configure(baseline,digest);
  const remove = await startup();
  await assert.rejects(access(root),{code:'ENOENT'});
  const restarted = await boot(t,home,origin);
  await remove();
  assert.deepEqual((await readReceipt(home)).active,original.active);
  await restarted.shutdown();
});

test('canary path classifier excludes offline Usage and retains production gates',async () => {
  const workflow = await readFile(new URL('../.github/workflows/ci.yaml',import.meta.url),'utf8');
  const gatewayFiles = new Set();
  for (const [path, canary] of [
    ['assistant/usage-proof/usage-access.ts', false],
    ['assistant/usage-proof/plugin.json', false],
    ['assistant/usage-proof.md', false],
    ['assistant/kurowire/managed/notifications.ts', true],
    ['updates/scripts/publish.mjs', true],
  ]) assert.equal(classify([path], gatewayFiles).canary, canary, path);
  assert.match(workflow,/vars\.MANOLO_RELEASES_ENABLED == 'true'/);
});


test('no running removal reaches health; legacy post-health rejection resumes only pinned withdrawal', async t => {
  const source = await feed(t);
  const digest = await source.release(1);
  const {home,origin,env,configure,ask,check,halt} = await running(t,source);
  await configure(enabled,digest);
  assert.equal((await ask('apply')).ok,true);
  const full = await check(digest,enabled);
  // Deliberate unsupported order: exercise the refusal, not a revocation procedure.
  await configure(baseline,digest);
  const fetch = globalThis.fetch;
  let probes = 0;
  t.mock.method(globalThis,'fetch',async (url,options) => {
    if (String(url).startsWith(origin+'/__manolo/health/')) probes++;
    return fetch(url,options);
  });
  for (const command of ['check','apply','rollback']) {
    assert.match((await ask(command)).reason,/Usage still active: stop the home/);
  }
  assert.equal(probes,0);
  assert.deepEqual(await readReceipt(home),full);
  await halt();
  // A legacy failed apply left the previous files on disk and marked the
  // exact smaller selection rejected after the keys changed during health.
  const stateFile = join(home,'manolo/install/state.json');
  const legacy = JSON.parse(await readFile(stateFile,'utf8'));
  legacy.receipt.rejected = JSON.stringify([digest,Object.keys(baseline)]);
  legacy.receipt.last = {command:'apply',ok:false,digest,reason:'Policy changed during apply'};
  await writeFile(stateFile,JSON.stringify(legacy));
  const startup = () => prepareStartup({home,origin,env,usageProtocol:1});
  await configure(enabled,digest);
  await assert.rejects(startup(),/Usage removal incomplete/);
  await configure(baseline,digest);
  await writeFile(join(home,'stable.pem'),pair().publicKey);
  await assert.rejects(startup(),/Untrusted release/);
  await writeFile(join(home,'stable.pem'),source.stable);
  const finish = await startup();
  await assert.rejects(access(join(home,'.config/pi/server/default/plugins/manolo.usage')),{code:'ENOENT'});
  const restarted = await boot(t,home,origin);
  await finish();
  const after = await readReceipt(home);
  assert.equal(after.rejected,undefined);
  assert.deepEqual(after.active.artifacts,full.active.artifacts.filter(a => a.name !== 'manolo.usage'));
  assert.equal(after.active.digest,digest);
  await restarted.shutdown();
  assert.equal(await startup(),undefined);
});
