// Disposable homes, in-memory loopback OCI only. Never read external settings or signing material.
// Stage A tests only update/runtime host behavior; these synthetic plugins are not the published Usage artifact.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { healthCheck, operationalMetrics, prepareStartup, startUpdates } from './controller.mjs';
import { install, readReceipt, verifyInstalled } from './install.mjs';
import { createRegistry, manifestDigest } from './oci.mjs';
import { checkPolicy, describe, hostVersion, select, sha256, signedBytes, verifyArtifact, verifyRelease } from './release.mjs';
import { request } from './request.mjs';
import { testRegistry } from './test-registry.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { classify } from '../scripts/ci-changes.mjs';

// Host compatibility is tested with harmless synthetic plugins, including a health facet
// that models the Usage plugin's controller-marker requirement. No real artifact or data
// is needed to test selection, preflight, activation, rollback and startup recovery.
function fixture(name, version, capabilities, title) {
  const manifest = Buffer.from(JSON.stringify({
    $schema: 'https://pi.dev/schemas/pi-roam-plugin.schema.json',
    name, version, title, description: 'Disposable host compatibility fixture; never published.',
  }));
  const server = Buffer.from(`import { defineFacet } from '@earendil-works/pi-roam/v1';
import { Http } from '@earendil-works/pi-roam/v1/server';
export default defineFacet((_host, facet) => {
  facet.contribute(Http, { routes: {
    'GET /__manolo/health/${name}': { public: true, handler: async () => ({
      kind: 'json', value: { ok: ${name === 'manolo.usage' ? "process.env.MANOLO_USAGE_CONTROLLER === '1'" : 'true'} },
    }) },
  } });
});
`);
  return verifyArtifact({
    name, kind: 'plugin', version, requiresRoam: hostVersion, apiVersion: 1, storageVersion: 1,
    capabilities, changes: 'Synthetic host compatibility fixture.',
    files: [
      { path: 'plugin.json', sha256: sha256(manifest), content: manifest.toString('base64') },
      { path: 'server.ts', sha256: sha256(server), content: server.toString('base64') },
    ],
  });
}

const baseline = { 'manolo.home': ['checkpoints'], 'manolo.kurowire': ['assistant', 'orchestration'] };
const enabled = { ...baseline, 'manolo.usage': ['usage-read-v1'] };
const homeFixture = fixture('manolo.home', '1.0.2', ['checkpoints'], 'Host fixture Home');
const kurowireFixture = fixture('manolo.kurowire', '0.16.4', ['assistant', 'orchestration'], 'Host fixture Kurowire');
const assistantFixture = fixture('manolo.assistant', '1.0.0', ['assistant'], 'Host fixture Assistant');
const usageFixture = fixture('manolo.usage', '0.1.4', ['usage-read'], 'Host fixture Usage');
const skill = Buffer.from('# Synthetic host fixture\n');
const updatesFixture = verifyArtifact({ name: 'manolo-updates', kind: 'skill', version: '1.1.2', requiresRoam: hostVersion,
  apiVersion: 1, storageVersion: 1, capabilities: ['update-request'], changes: 'Synthetic host compatibility fixture.',
  files: [{ path: 'SKILL.md', sha256: sha256(skill), content: skill.toString('base64') }] });
const baselineCatalog = () => [structuredClone(homeFixture), structuredClone(kurowireFixture)];
const fullCatalog = () => [...baselineCatalog(), structuredClone(assistantFixture), structuredClone(updatesFixture), structuredClone(usageFixture)];

async function isolated(t, compatible = true) {
  const home = await mkdtemp(join(tmpdir(), 'usage-install-'));
  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const { port } = socket.address();
  socket.close();
  await once(socket, 'close');
  t.after(() => rm(home, { recursive: true, force: true }));
  const origin = `http://127.0.0.1:${port}`;
  return { home, origin, ...await boot(t, home, origin, compatible) };
}

async function boot(t, home, origin, compatible = true) {
  const port = Number(new URL(origin).port);
  const cli = join(import.meta.dirname, '../node_modules/@earendil-works/pi-roam/dist/pi-roam.js');
  const env = { HOME: home, PATH: process.env.PATH, LANG: 'C.UTF-8', TMPDIR: process.env.TMPDIR, MANOLO_STATUS_V1: 'disabled' };
  if (compatible) env.MANOLO_USAGE_CONTROLLER = '1';
  const child = spawn(process.execPath, [cli, 'server', '--pi', 'default', '--port', String(port)], {
    cwd: home, env, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  const closed = once(child, 'close');
  const shutdown = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  };
  t.after(shutdown);
  const [msg] = await Promise.race([once(child, 'message', { signal: AbortSignal.timeout(30000) }), closed]);
  assert.deepEqual(msg, { kind: 'listening', port });
  return { child, shutdown };
}

const pair = () => generateKeyPairSync('ed25519', {
  publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

function envelope(manifest, pem) {
  return { manifest, signature: sign(null, signedBytes(manifest), pem).toString('base64') };
}

test('host selector is explicit, versioned and does not change baseline selection or capabilities', async t => {
  const catalog = fullCatalog();
  const usage = catalog.at(-1);
  const grants = { ...baseline, 'manolo.usage': ['usage-read'] };
  assert.throws(() => checkPolicy({ channel: 'canary', grants }), /Invalid Usage policy/);
  assert.throws(() => checkPolicy({ channel: 'canary', grants: { ...baseline, 'manolo.usage': ['usage-read-v1', 'assistant'] } }), /Invalid Usage policy/);
  assert.throws(() => checkPolicy({ channel: 'canary', grants: { ...baseline, 'manolo.usage': ['usage-read-v1'], 'manolo.assistant': ['assistant'] } }), /Invalid Usage policy/);

  const ordinary = { channel: 'stable', grants: baseline };
  assert.equal(checkPolicy(ordinary), ordinary);
  assert.deepEqual(ordinary.grants, baseline);
  const versioned = { ...baseline, 'manolo.usage': ['usage-read-v1'] };
  const policy = checkPolicy({ channel: 'canary', grants: versioned });
  assert.deepEqual(policy.grants, grants);
  assert.deepEqual(versioned['manolo.usage'], ['usage-read-v1']);
  assert.equal(Object.hasOwn(baseline, 'manolo.usage'), false);

  const manifest = { schema: 1, sequence: 1, channel: 'canary', commit: 'a'.repeat(40),
    artifacts: catalog.map(item => ({ ...describe(item), digest: manifestDigest('artifact', item) })) };
  const dev = pair();
  const signed = envelope(manifest, dev.privateKey);
  const keys = { canary: dev.publicKey };
  assert.throws(() => verifyRelease({ ...signed, manifest: { ...manifest, sequence: 2 } }, keys, 'canary'), /Untrusted/);
  const verified = verifyRelease(signed, keys, 'canary');
  assert.deepEqual(select(verified, baseline).map(item => item.name), Object.keys(baseline));
  assert.throws(() => select(verified, { ...grants, 'manolo.assistant': ['assistant'] }), /cannot accompany/);
  assert.throws(() => select(verified, { ...grants, 'manolo.usage': ['usage-read', 'assistant'] }), /exactly/);
  assert.throws(() => select(verified, { 'manolo.usage': ['usage-read'], 'manolo.assistant': ['assistant'] }), /cannot accompany/);
  assert.throws(() => select(verified, { ...baseline, 'manolo.missing': ['missing'] }), /missing/);
  assert.throws(() => select({ artifacts: [{ ...describe(usage), capabilities: ['assistant'] }] }, { 'manolo.usage': ['assistant'] }), /exactly/);
  const selected = select(verified, policy.grants).map(item => {
    const bytes = catalog.find(candidate => candidate.name === item.name);
    assert.equal(manifestDigest('artifact', bytes), item.digest);
    return verifyArtifact(bytes, item);
  });
  assert.deepEqual(selected.map(item => item.name), Object.keys(grants));

  const { home, origin } = await isolated(t);
  const receipt = { active: { digest: manifestDigest('release', signed), envelope: signed, artifacts: selected }, seen: { canary: { digest: manifestDigest('release', signed), sequence: 1 } } };
  await install({ home, artifacts: selected, receipt, health: () => healthCheck(origin, selected) });
  assert.equal(await verifyInstalled({ home, artifacts: selected }), true);
  assert.deepEqual((await readReceipt(home)).active, receipt.active);
  assert.deepEqual(verifyRelease((await readReceipt(home)).active.envelope, keys, 'canary'), manifest);
  for (const item of selected) {
    const result = await fetch(`${origin}/__manolo/health/${item.name}`, { headers: { origin }, signal: AbortSignal.timeout(6000) });
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), { ok: true });
  }
  assert.deepEqual(operationalMetrics({ active: { artifacts: selected.filter(item => item.name !== 'manolo.kurowire') } }).versions,
    Object.fromEntries(selected.filter(item => item.name !== 'manolo.kurowire').map(item => [item.name, item.version])));
  assert.equal(operationalMetrics({ active: { artifacts: [...baselineCatalog(), { name: 'manolo.unknown', version: '1.0.0' }] } }).versions, undefined);
});

test('home runtime exposes only the compatibility marker to the stock server', { timeout: 30000 }, async t => {
  const home = await mkdtemp(join(tmpdir(), 'usage-runtime-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const plugin = join(home, '.config/pi/server/default/plugins/manolo.usage');
  for (const file of usageFixture.files) {
    const target = join(plugin, file.path);
    await mkdir(join(target, '..'), { recursive: true });
    await writeFile(target, Buffer.from(file.content, 'base64'));
  }
  const freePort = async () => {
    const socket = createServer().listen(0, '127.0.0.1');
    await once(socket, 'listening');
    const port = socket.address().port;
    socket.close();
    await once(socket, 'close');
    return port;
  };
  const proxy = await freePort();
  const roamPort = await freePort();
  const child = spawn(process.execPath, [join(import.meta.dirname, '../runtime/home.mjs')], {
    cwd: home,
    env: { HOME: home, PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, LANG: 'C.UTF-8',
      MANOLO_HOME_KEY: randomBytes(32).toString('hex'), PROXY_HOST: '127.0.0.1', PROXY_PORT: String(proxy), ROAM_PORT: String(roamPort) },
    stdio: 'ignore',
  });
  const closed = once(child, 'close');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  });
  for (let i = 0; i < 150 && child.exitCode === null; i++) {
    if ((await fetch(`http://127.0.0.1:${proxy}/__roam_proxy/readyz`).catch(() => null))?.ok) break;
    await delay(100);
  }
  assert.equal(child.exitCode, null);
  const origin = `http://127.0.0.1:${roamPort}`;
  const health = await fetch(`${origin}/__manolo/health/manolo.usage`, { headers: { origin }, signal: AbortSignal.timeout(5000) });
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });
  child.kill();
  await closed;
});

async function feed(t) {
  const repository = await testRegistry(t);
  assert.match(repository, /^http:\/\/127\.0\.0\.1:/);
  const registry = createRegistry({ repository });
  const dev = pair(), ops = pair();
  async function release(sequence, artifacts = fullCatalog()) {
    for (const item of artifacts) await registry.put(`${item.name}-${item.version}`, 'artifact', item);
    const manifest = { schema: 1, sequence, commit: sequence.toString(16).padStart(40, '0'), channel: 'canary',
      artifacts: artifacts.map(item => ({ ...describe(item), digest: manifestDigest('artifact', item) })) };
    const canary = envelope(manifest, dev.privateKey);
    verifyRelease(canary, { canary: dev.publicKey }, 'canary');
    const tested = await registry.put(`canary-${sequence}`, 'release', canary);
    await registry.put('canary', 'release', canary);
    const stableEnvelope = envelope({ ...manifest, channel: 'stable', promotedFrom: tested }, ops.privateKey);
    verifyRelease(stableEnvelope, { stable: ops.publicKey }, 'stable');
    const digest = await registry.put(`stable-${sequence}`, 'release', stableEnvelope);
    assert.equal(await registry.put('stable', 'release', stableEnvelope), digest);
    return digest;
  }
  return { repository, registry, release, canary: dev.publicKey, stable: ops.publicKey };
}

async function running(t, source, start = startUpdates, compatible = true) {
  const { home, origin, child, shutdown } = await isolated(t, compatible);
  const file = join(home, 'policy.json');
  const env = { MANOLO_UPDATE_REPOSITORY: source.repository, MANOLO_UPDATE_INTERVAL: '86400',
    MANOLO_UPDATE_KEYS: home, MANOLO_UPDATE_POLICY: file };
  for (const channel of ['canary', 'stable']) await writeFile(join(home, channel + '.pem'), source[channel]);
  async function configure(grants, digest) {
    await writeFile(file + '.new', JSON.stringify({ channel: digest ? 'pinned' : 'stable', digest, grants }));
    await rename(file + '.new', file);
  }
  await configure(baseline);
  const stop = await start({ home, origin, env });
  let stopped = false;
  const halt = async () => { if (!stopped) { stopped = true; stop(); await shutdown(); } };
  t.after(halt);
  const ask = command => request(home, command);
  for (let i = 0; i < 400; i++) {
    const status = await ask('status');
    if (!status.busy && status.active) break;
    await delay(50);
  }
  const check = async (digest, grants) => {
    assert.equal(child.exitCode, null);
    const state = await readReceipt(home);
    assert.equal(state.active.digest, digest);
    assert.deepEqual(state.active.artifacts.map(item => item.name), Object.keys(grants));
    await healthCheck(origin, state.active.artifacts);
    return state;
  };
  return { home, origin, child, ask, check, configure, env, halt };
}

test('running home preflights add, survives the next ordinary release and requires a stopped removal', async t => {
  const source = await feed(t);
  const first = await source.release(1);
  const { home, origin, env, ask, configure, check, halt } = await running(t, source);
  const before = await check(first, baseline);
  const marker = join(home, 'manolo', 'retained-fixture');
  await writeFile(marker, 'synthetic');
  const root = join(home, '.config/pi/server/default/plugins/manolo.usage');
  await assert.rejects(access(root), { code: 'ENOENT' });
  assert.match((await ask('usage-check')).reason, /Pin the active digest/);
  await configure(baseline, first);
  const preview = await ask('usage-check');
  assert.equal(preview.action, 'add');
  assert.equal(preview.selector, 'usage-read-v1');
  assert.equal(preview.candidate.digest, first);
  assert.deepEqual(Object.keys(preview.candidate.versions), Object.keys(enabled));
  assert.deepEqual(await readReceipt(home), before);
  for (const invalid of [{ ...enabled, 'manolo.assistant': ['assistant'] },
    { ...enabled, 'manolo.usage': ['usage-read'] }, { ...enabled, 'manolo.usage': ['usage-read-v1', 'assistant'] }]) {
    await configure(invalid, first);
    assert.equal((await ask('apply')).ok, false);
    await check(first, baseline);
    await assert.rejects(access(root), { code: 'ENOENT' });
  }
  await configure(enabled, first);
  assert.deepEqual((await ask('check')).candidate, preview.candidate);
  assert.deepEqual((await ask('apply')).active, preview.candidate);
  await check(first, enabled);
  await access(join(root, 'server.ts'));
  await configure(enabled);
  assert.equal((await ask('apply')).unchanged, true);
  const second = await source.release(2);
  assert.notEqual(first, second);
  assert.equal((await ask('apply')).active.digest, second);
  const next = await check(second, enabled);
  assert.equal(next.seen.stable.sequence, 2);
  assert.deepEqual(next.active.envelope.manifest.artifacts, before.active.envelope.manifest.artifacts);
  await configure(enabled, second);
  const removal = await ask('usage-check');
  assert.equal(removal.action, 'remove');
  assert.deepEqual(Object.keys(removal.candidate.versions), Object.keys(baseline));
  assert.deepEqual(await readReceipt(home), next);
  assert.equal(removal.stopBeforePolicy, true);
  await halt();
  await configure(baseline, second);
  const finish = await prepareStartup({ home, origin, env, usageProtocol: 1 });
  await assert.rejects(access(root), { code: 'ENOENT' });
  const restarted = await boot(t, home, origin);
  await finish();
  const after = await readReceipt(home);
  assert.equal(after.active.digest, second);
  await restarted.shutdown();
  assert.deepEqual(after.active.artifacts, before.active.artifacts);
  assert.equal(await readFile(marker, 'utf8'), 'synthetic');
  await assert.rejects(access(root), { code: 'ENOENT' });
});

test('prior controller: unchanged selections continue; versioned grant refused; raw grant cannot activate', async t => {
  // Compare with the actual reviewed main controller before this patch, not an imitation of its selector.
  const base = '1ece4ebe512ce0ddc11721085c21d420b723ed2a';
  const git = (...args) => execFileSync('git', args, { cwd: import.meta.dirname, stdio: ['ignore', 'pipe', 'pipe'] });
  const dir = await mkdtemp(join(tmpdir(), 'usage-legacy-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'updates'));
  await symlink(join(import.meta.dirname, '../node_modules'), join(dir, 'node_modules'));
  for (const name of ['controller', 'install', 'oci', 'request', 'release']) {
    await writeFile(join(dir, 'updates', name + '.mjs'), git('show', base + ':updates/' + name + '.mjs'));
  }
  const old = await import(pathToFileURL(join(dir, 'updates/controller.mjs')));
  const oldRelease = await import(pathToFileURL(join(dir, 'updates/release.mjs')));
  const source = await feed(t);
  const initial = await source.release(1, baselineCatalog());
  const { home, ask, check, configure } = await running(t, source, old.startUpdates, false);
  await check(initial, baseline);
  const first = await source.release(2);
  assert.equal((await ask('apply')).active.digest, first);
  await check(first, baseline);
  const second = await source.release(3);
  assert.equal((await ask('apply')).active.digest, second);
  const state = await check(second, baseline);
  const manifest = state.active.envelope.manifest;
  assert.equal((await ask('usage-check')).ok, false);
  await configure(enabled);
  const incompatible = await ask('apply');
  assert.match(incompatible.reason, /Additional capability approval required/);
  await check(second, baseline);
  const olderRaw = { ...baseline, 'manolo.usage': ['usage-read'] };
  assert.deepEqual(oldRelease.select(manifest, olderRaw).map(item => item.name), Object.keys(olderRaw));
  assert.equal(oldRelease.select(manifest, { 'manolo.usage': ['usage-read', 'assistant'], 'manolo.assistant': ['assistant'] }).length, 2);
  await configure(olderRaw);
  assert.ok((await ask('check')).candidate.versions['manolo.usage']);
  const result = await ask('apply');
  assert.match(result.reason, /Apply or health check failed/);
  await check(second, baseline);
  await assert.rejects(access(join(home, '.config/pi/server/default/plugins/manolo.usage')), { code: 'ENOENT' });
  await configure(baseline);
  assert.equal((await ask('apply')).ok, true);
  await check(second, baseline);
});

test('pinned restart keeps Usage absent until normal apply and resumes only forward removal', async t => {
  const source = await feed(t);
  const digest = await source.release(1);
  const { home, origin, env, configure, check, halt } = await running(t, source);
  const before = await check(digest, baseline);
  const startup = (extra = {}) => prepareStartup({ home, origin, env, usageProtocol: 1, ...extra });
  const usage = join(home, '.config/pi/server/default/plugins/manolo.usage');
  const stateFile = join(home, 'manolo/install/state.json');
  const journal = async () => JSON.parse(await readFile(stateFile, 'utf8'));
  const absent = () => assert.rejects(access(usage), { code: 'ENOENT' });
  await halt();
  // Policy projected, no updater turn yet. Only the exact verified pin is eligible.
  await configure(enabled);
  await assert.rejects(startup(), /Startup selection changed/);
  await configure(enabled, 'sha256:' + '1'.repeat(64));
  await assert.rejects(startup(), /Startup selection changed/);
  for (const bad of [{ ...enabled, 'manolo.home': ['checkpoints', 'extra'] },
    { ...enabled, 'manolo-updates': ['update-request'] }, { ...enabled, 'manolo.usage': ['usage-read'] },
    { ...enabled, 'manolo.assistant': ['assistant'] }, { 'manolo.home': ['checkpoints'], 'manolo.usage': ['usage-read-v1'] }]) {
    await configure(bad, digest);
    await assert.rejects(startup(), /Startup selection changed|Invalid Usage policy/);
  }
  await configure(enabled, digest);
  await assert.rejects(startup({ usageProtocol: 0 }), /Startup selection changed/);
  await writeFile(join(home, 'stable.pem'), pair().publicKey);
  await assert.rejects(startup(), /Untrusted release/);
  await writeFile(join(home, 'stable.pem'), source.stable);
  await mkdir(usage);
  await assert.rejects(startup(), /file mismatch/);
  await rm(usage, { recursive: true });
  assert.deepEqual(await readReceipt(home), before);
  const finishAdd = await startup();
  await absent();
  const stock = await boot(t, home, origin);
  await finishAdd();
  await absent();
  assert.deepEqual(await readReceipt(home), before);
  // Only the running signed updater may add it.
  const stop = await startUpdates({ home, origin, env });
  try {
    for (let i = 0; i < 400 && (await request(home, 'status')).busy; i++) await delay(50);
    assert.ok((await request(home, 'status')).active.versions['manolo.usage']);
    await access(usage);
  } finally { stop(); await stock.shutdown(); }
  const full = await journal();
  assert.equal(full.pending, undefined);
  assert.equal(await startup(), undefined);
  await configure(baseline, digest);
  await assert.rejects(startup({ usageProtocol: 0 }), /compatible enabled updater/);
  await assert.rejects(startup({ env: {} }), /compatible enabled updater/);
  const reader = join(usage, 'server.ts');
  const bytes = await readFile(reader);
  await writeFile(reader, 'tampered');
  await assert.rejects(startup(), /file mismatch/);
  await writeFile(reader, bytes);
  // Normal removal writes its journal and swaps before discovery. Recreate
  // the exact state immediately before the single atomic rename, then resume.
  const staged = await startup();
  assert.equal(typeof staged, 'function');
  await absent();
  assert.deepEqual((await journal()).pending, { removeUsage: digest });
  await rename(join(home, 'manolo/install/work/removed-usage'), usage);
  const pinnedJournal = await journal();
  await writeFile(stateFile, JSON.stringify({ ...pinnedJournal, pending: { removeUsage: 'another digest' } }));
  await assert.rejects(startup(), /Invalid Usage removal journal/);
  await writeFile(stateFile, JSON.stringify(pinnedJournal));
  const finish = await startup();
  assert.equal(typeof finish, 'function');
  await absent();
  assert.deepEqual((await journal()).pending, { removeUsage: digest });
  // Process loss after the rename: a changed policy may not replay revoked files.
  await configure(enabled, digest);
  await assert.rejects(startup(), /removal incomplete/);
  await absent();
  await configure(baseline, digest);
  const retained = join(home, '.config/pi/server/default/plugins/manolo.home/server.ts');
  const original = await readFile(retained);
  await writeFile(retained, 'drift');
  await assert.rejects(startup(), /file mismatch/);
  await writeFile(retained, original);
  const again = await startup();
  await absent();
  const second = await boot(t, home, origin);
  await configure(enabled, digest);
  await assert.rejects(again(), /Policy changed during startup/);
  await absent();
  assert.deepEqual((await journal()).pending, { removeUsage: digest });
  await second.shutdown();
  await configure(baseline, digest);
  const keyChange = await startup();
  const keyStock = await boot(t, home, origin);
  await writeFile(join(home, 'canary.pem'), pair().publicKey);
  await assert.rejects(keyChange(), /Policy changed during startup/);
  await keyStock.shutdown();
  await writeFile(join(home, 'canary.pem'), source.canary);
  const commit = await startup();
  await absent();
  const third = await boot(t, home, origin);
  await commit();
  assert.equal((await journal()).pending, undefined);
  const after = await readReceipt(home);
  assert.equal(after.active.digest, digest);
  assert.deepEqual(after.active.artifacts, before.active.artifacts);
  assert.deepEqual(after.seen, before.seen);
  await absent();
  await third.shutdown();
  assert.equal(await startup(), undefined);
  await absent();
});

test('hot Usage addition rechecks policy after the actual health response, before committing', async t => {
  const source = await feed(t);
  const digest = await source.release(1);
  const { home, origin, configure, check, ask } = await running(t, source);
  const before = await check(digest, baseline);
  await configure(enabled, digest);
  const fetch = globalThis.fetch;
  let changed = false;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const response = await fetch(url, options);
    if (!changed && url === `${origin}/__manolo/health/manolo.usage`) {
      assert.equal((await response.clone().json()).ok, true);
      await configure(baseline, digest);
      changed = true;
    }
    return response;
  });
  const result = await ask('apply');
  assert.equal(changed, true);
  assert.equal(result.reason, 'Policy changed during apply');
  assert.deepEqual((await check(digest, baseline)).active, before.active);
  assert.equal(await verifyInstalled({ home, artifacts: before.active.artifacts }), true);
});

test('interrupted addition and legacy hot-removal array cannot restore Usage on regrant', async t => {
  const source = await feed(t);
  const digest = await source.release(1);
  const { home, origin, env, configure, check, halt } = await running(t, source);
  const original = await check(digest, baseline);
  const full = fullCatalog();
  const file = join(home, 'fixture-artifacts.json');
  const root = join(home, '.config/pi/server/default/plugins/manolo.usage');
  const startup = () => prepareStartup({ home, origin, env, usageProtocol: 1 });
  async function interrupt(artifacts) {
    await writeFile(file, JSON.stringify(artifacts));
    const child = spawn(process.execPath, ['--input-type=module', '-e', `
      import { install } from ${JSON.stringify(new URL('./install.mjs', import.meta.url).href)};
      import { readFile } from 'node:fs/promises';
      const artifacts = JSON.parse(await readFile('fixture-artifacts.json','utf8'));
      await install({home:process.env.HOME, artifacts, health:async () => process.exit(73)});
    `], { cwd: home, env: { HOME: home, PATH: process.env.PATH }, stdio: 'ignore' });
    assert.equal((await once(child, 'close'))[0], 73);
    assert.ok(Array.isArray(JSON.parse(await readFile(join(home, 'manolo/install/state.json'), 'utf8')).pending));
  }
  await configure(enabled, digest);
  await interrupt(full);
  await access(root);
  await halt();
  const add = await startup();
  await assert.rejects(access(root), { code: 'ENOENT' });
  const stock = await boot(t, home, origin);
  await add();
  const stop = await startUpdates({ home, origin, env });
  try {
    for (let i = 0; i < 400 && (await request(home, 'status')).busy; i++) await delay(50);
    assert.ok((await request(home, 'status')).active.versions['manolo.usage']);
    await assert.rejects(install({ home, artifacts: original.active.artifacts, health: assert.fail }), /requires stopped home/);
  } finally { stop(); await stock.shutdown(); }
  // Recreate the legacy array journal before and after the removal rename.
  const stateFile = join(home, 'manolo/install/state.json');
  const fullState = JSON.parse(await readFile(stateFile, 'utf8'));
  const pending = original.active.artifacts.map(({ kind, name }) => ({ kind, name }));
  await writeFile(stateFile, JSON.stringify({ ...fullState, pending: pending.slice(1) }));
  await assert.rejects(startup(), /Invalid legacy Usage removal/);
  await writeFile(stateFile, JSON.stringify({ ...fullState, pending }));
  await assert.rejects(startup(), /Usage removal incomplete/);
  await rename(root, join(home, 'legacy-removed-usage'));
  await assert.rejects(startup(), /Usage removal incomplete/);
  await assert.rejects(access(root), { code: 'ENOENT' });
  await configure(baseline, digest);
  const remove = await startup();
  await assert.rejects(access(root), { code: 'ENOENT' });
  const restarted = await boot(t, home, origin);
  await remove();
  assert.deepEqual((await readReceipt(home)).active, original.active);
  await restarted.shutdown();
});

test('push selectors select this host-only topic for the home image and never a capability release', async () => {
  const gatewayFiles = new Set((await readFile(new URL('../scripts/gateway-files.txt', import.meta.url), 'utf8')).split('\n').filter(Boolean));
  const hostOnly = ['runtime/home.mjs', 'updates/controller.mjs', 'updates/install.mjs', 'updates/release.mjs', 'updates/request.mjs'];
  for (const path of hostOnly) {
    assert.deepEqual(classify([path], gatewayFiles), { home: true, gateway: false, whatsapp: false, canary: false }, path);
  }
  assert.deepEqual(classify(['docs/capabilities.md', 'updates/usage-install.test.mjs', 'scripts/check-image.sh'], gatewayFiles),
    { home: false, gateway: false, whatsapp: false, canary: false });
  // Action wiring is unchanged: only a main push may publish, and its capability release needs explicit enablement.
  const workflow = await readFile(new URL('../.github/workflows/ci.yaml', import.meta.url), 'utf8');
  assert.match(workflow, /github\.ref == 'refs\/heads\/main' &&\s+vars\.MANOLO_RELEASES_ENABLED == 'true'/);
  assert.match(workflow, /github\.event_name == 'push' && needs\.check\.outputs\.canary == 'true'/);
  assert.doesNotMatch(workflow, /manolo\.usage|usage-read-v1/);
});

test('no running removal reaches health; legacy post-health rejection resumes only pinned withdrawal', async t => {
  const source = await feed(t);
  const digest = await source.release(1);
  const { home, origin, env, configure, ask, check, halt } = await running(t, source);
  await configure(enabled, digest);
  assert.equal((await ask('apply')).ok, true);
  const full = await check(digest, enabled);
  // Deliberate unsupported order: exercise the refusal, not a revocation procedure.
  await configure(baseline, digest);
  const fetch = globalThis.fetch;
  let probes = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (String(url).startsWith(origin + '/__manolo/health/')) probes++;
    return fetch(url, options);
  });
  for (const command of ['check', 'apply', 'rollback']) {
    assert.match((await ask(command)).reason, /Usage still active: stop the home/);
  }
  assert.equal(probes, 0);
  assert.deepEqual(await readReceipt(home), full);
  await halt();
  // A legacy failed apply left the previous files on disk and marked the
  // exact smaller selection rejected after the keys changed during health.
  const stateFile = join(home, 'manolo/install/state.json');
  const legacy = JSON.parse(await readFile(stateFile, 'utf8'));
  legacy.receipt.rejected = JSON.stringify([digest, Object.keys(baseline)]);
  legacy.receipt.last = { command: 'apply', ok: false, digest, reason: 'Policy changed during apply' };
  await writeFile(stateFile, JSON.stringify(legacy));
  const startup = () => prepareStartup({ home, origin, env, usageProtocol: 1 });
  await configure(enabled, digest);
  await assert.rejects(startup(), /Usage removal incomplete/);
  await configure(baseline, digest);
  await writeFile(join(home, 'stable.pem'), pair().publicKey);
  await assert.rejects(startup(), /Untrusted release/);
  await writeFile(join(home, 'stable.pem'), source.stable);
  const finish = await startup();
  await assert.rejects(access(join(home, '.config/pi/server/default/plugins/manolo.usage')), { code: 'ENOENT' });
  const restarted = await boot(t, home, origin);
  await finish();
  const after = await readReceipt(home);
  assert.equal(after.rejected, undefined);
  assert.deepEqual(after.active.artifacts, full.active.artifacts.filter(item => item.name !== 'manolo.usage'));
  assert.equal(after.active.digest, digest);
  await restarted.shutdown();
  assert.equal(await startup(), undefined);
});
