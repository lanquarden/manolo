import { operationalMetrics } from './controller.mjs';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { chromium } from 'playwright-core';
import { startHousehold } from '../household/service.mjs';
import { build, canary, promote } from './scripts/publish.mjs';
import { createRegistry } from './oci.mjs';
import { sha256, signedBytes, verifyRelease, verifyArtifact, select } from './release.mjs';
import { request } from './request.mjs';
import { kurowireArtifact } from './scripts/kurowire.mjs';
import { testRegistry } from './test-registry.mjs';

const pair = () => generateKeyPairSync('ed25519', {
  publicKeyEncoding: { format: 'pem', type: 'spki' }, privateKeyEncoding: { format: 'pem', type: 'pkcs8' },
});
async function releases(t) {
  let offline = false;
  const repository = await testRegistry(t, (_req, res) => {
    if (!offline) return false;
    res.writeHead(503).end();
    return true;
  });
  const registry = createRegistry({ repository });
  const dev = pair(), ops = pair();
  const keys = { canary: dev.publicKey, stable: ops.publicKey };
  const artifacts = await build();
  const publish = (sequence, items = artifacts) => canary({ registry, sequence, artifacts: items,
    key: dev.privateKey, commit: sequence.toString(16).padStart(40, '0') });
  const stable = (digest, sequence) => promote({ registry, digest, sequence, key: ops.privateKey, canaryKey: keys.canary });
  return { registry, repository, keys, artifacts, publish, stable, network: enabled => { offline = !enabled; } };
}

function change(items, version, unhealthy = false) {
  const next = structuredClone(items);
  const plugin = next.find(item => item.name === 'manolo.home');
  plugin.version = version;
  for (const file of plugin.files) {
    let source = Buffer.from(file.content, 'base64').toString();
    if (file.path === 'plugin.json') source = JSON.stringify({ ...JSON.parse(source), version });
    if (file.path === 'web.tsx') source = source.replace('>Home</h1>', `>Home ${version}</h1>`);
    if (unhealthy && file.path === 'server.ts') {
      const modified = source.replace('ok: view.status', 'ok: false && view.status');
      assert.notEqual(modified, source);
      source = modified;
    }
    file.content = Buffer.from(source).toString('base64');
    file.sha256 = sha256(source);
  }
  return next;
}

test('raw Kurowire 0.18 exceeds the managed file budget; only the distinct packaged candidate fits', async () => {
  const root = join(import.meta.dirname, '..');
  await assert.rejects(kurowireArtifact(root, { foldDialogs: false }), /Artifact mismatch/);
  const packaged = await kurowireArtifact(root);
  assert.equal(packaged.files.length, 507);
  assert.equal(packaged.version, '0.16.4');
  assert.equal(packaged.requiresRoam, '1.12.0');
  assert.equal(packaged.apiVersion, 1);
  assert.equal(packaged.storageVersion, 1);
});

test('valid signatures do not override exact host, API or storage requirements', async t => {
  const { registry, publish } = await releases(t);
  const { manifest } = (await registry.get(await publish(1), 'release')).value;
  const { privateKey, publicKey: canary } = pair();
  function verify(value) {
    const signature = sign(null, signedBytes(value), privateKey).toString('base64');
    return verifyRelease({ manifest: value, signature }, { canary }, 'canary');
  }
  assert.equal(verify(manifest), manifest);
  for (const change of [{ requiresRoam: '1.11.0' }, { apiVersion: 2 }, { storageVersion: 2 }]) {
    const other = structuredClone(manifest);
    Object.assign(other.artifacts.at(-1), change);
    assert.throws(() => verify(other), /Incompatible Roam, API or storage version/);
  }
});

test('only an exact signed 1.11.0 channel head can authorize a forward publication', async t => {
  const registry = createRegistry({ repository: await testRegistry(t) });
  const dev = pair(), ops = pair();
  const artifact = (await build()).find(item => item.kind === 'skill');
  const release = { registry, key: dev.privateKey, sequence: 7, commit: 'a'.repeat(40), artifacts: [artifact] };
  async function seed(channel, key, overrides = {}) {
    const prior = { ...artifact, requiresRoam: '1.11.0', version: '1.1.1', ...overrides };
    const digest = await registry.put('prior-skill', 'artifact', prior);
    const { files, ...metadata } = prior;
    const manifest = { channel, commit: 'b'.repeat(40), schema: 1, sequence: 6, artifacts: [{ ...metadata, digest }] };
    const signature = sign(null, signedBytes(manifest), key).toString('base64');
    return registry.put(channel, 'release', { manifest, signature });
  }
  await assert.rejects(canary({ ...release, transitionFrom: 'sha256:' + '0'.repeat(64) }), /Transition head mismatch/);
  for (const change of [{ requiresRoam: '1.10.0' }, { requiresRoam: '1.12.0' }, { apiVersion: 2 }, { storageVersion: 2 }]) {
    const transitionFrom = await seed('canary', dev.privateKey, change);
    await assert.rejects(canary({ ...release, transitionFrom }), /Incompatible Roam/);
    assert.equal((await registry.get('canary', 'release')).digest, transitionFrom);
  }
  const foreign = await seed('canary', ops.privateKey);
  await assert.rejects(canary({ ...release, transitionFrom: foreign }), /Untrusted release/);
  const transitionFrom = await seed('canary', dev.privateKey);
  await assert.rejects(canary({ ...release, transitionFrom, sequence: 6 }), /rewind/);
  const digest = await canary({ ...release, transitionFrom });
  const approved = verifyRelease((await registry.get(digest, 'release')).value, { canary: dev.publicKey }, 'canary');
  assert.equal(approved.transitionFrom, transitionFrom);
  const stable = await seed('stable', ops.privateKey);
  const promotion = { registry, digest, canaryKey: dev.publicKey, key: ops.privateKey, sequence: 8 };
  await assert.rejects(promote({ ...promotion, transitionFrom }), /Transition head mismatch/);
  const promoted = await promote({ ...promotion, transitionFrom: stable });
  const result = verifyRelease((await registry.get(promoted, 'release')).value, { stable: ops.publicKey }, 'stable');
  assert.equal(result.transitionFrom, stable);
  assert.equal(result.promotedFrom, digest);
  assert.deepEqual(result.artifacts, approved.artifacts);
});

test('promotion signs the exact tested combination, never the moving canary tag', async t => {
  const { registry, keys, artifacts, publish, stable } = await releases(t);
  const first = await publish(1);
  const second = await publish(2, change(artifacts, '1.2.0'));
  assert.notEqual(first, second);
  const pinned = await stable(first, 3);
  await assert.rejects(stable(second, 2), /rewind/);
  assert.equal((await registry.get('stable', 'release')).digest, pinned);
  const get = async ref => (await registry.get(ref, 'release')).value;
  const release = await get('stable');
  assert.equal(verifyRelease(release, keys, 'stable').promotedFrom, first);
  assert.deepEqual(release.manifest.artifacts, (await get(first)).manifest.artifacts);
  assert.equal((await get(second)).manifest.artifacts[1].digest, release.manifest.artifacts[1].digest);
  assert.throws(() => verifyRelease(release, keys, 'canary'), /Wrong channel/);
  assert.throws(() => verifyRelease(release, { stable: keys.canary }, 'stable'), /Untrusted/);
  await assert.rejects(stable('canary', 4), /immutable/);
  await assert.rejects(stable(pinned, 4), /Wrong channel/);
  const defaults = { 'manolo.home': ['checkpoints'], 'manolo-updates': ['update-request'] };
  assert.deepEqual(select(release.manifest, defaults).map(item => item.name), Object.keys(defaults));
  assert.throws(() => select(release.manifest, { 'manolo.decisions': ['checkpoints'] }), /approval/);
  assert.equal(select(release.manifest, { 'manolo.decisions': ['classify'] })[0].name, 'manolo.decisions');
  const grid = 'manolo.kurowire';
  assert.throws(() => select(release.manifest, { [grid]: ['assistant'] }), /approval/);
  const [member] = select(release.manifest, { [grid]: ['assistant', 'orchestration'] });
  const artifact = verifyArtifact((await registry.get(member.digest, 'artifact')).value, member);
  assert.ok(artifact.files.some(f => f.path === 'LICENSE'));
  assert.ok(artifact.files.some(f => f.path === 'today/web.tsx'));
  assert.ok(!artifact.files.some(f => f.path === 'orchestration-server.ts'));
  release.manifest.sequence++;
  assert.throws(() => verifyRelease(release, keys, 'stable'), /Untrusted/);
  await assert.rejects(publish(4, change(artifacts, '1.2.0', true)), /Bump/);
  assert.throws(() => select(release.manifest, { 'manolo.home': [] }), /approval/);
  for (const bad of [{ apiVersion: 2 }, { storageVersion: 2 }, { requiresRoam: 'other' }]) {
    assert.throws(() => verifyArtifact({ ...artifacts[0], ...bad }), /Incompatible/);
  }
});

async function port() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return String(port);
}

test('real home pulls signed OCI, reloads without restart, gates grants, pins and rolls back offline', { timeout: 150000 }, async t => {
  const { repository, registry, keys, artifacts, publish, stable, network } = await releases(t);
  const first = await publish(1);
  const approved = await stable(first, 2);
  const dir = await mkdtemp(join(tmpdir(), 'home-oci-'));
  const home = join(dir, 'home');
  const policy = join(dir, 'policy.json');
  const token = randomBytes(32).toString('hex');
  const service = await startHousehold({ file: join(dir, 'list.db'), members: { alice: token, bob: randomBytes(32).toString('hex') } });
  const member = join(home, 'manolo/household.json');
  await mkdir(join(home, 'manolo'), { recursive: true });
  await writeFile(member, JSON.stringify({ url: service.url, token }));
  for (const [channel, pem] of Object.entries(keys)) await writeFile(join(dir, `${channel}.pem`), pem);
  const grants = Object.fromEntries(artifacts.filter(item => item.name !== 'manolo.kurowire').map(item => [item.name, item.capabilities]));
  const configure = (channel, digest, scopes = grants) => writeFile(policy, JSON.stringify({ channel, digest, grants: scopes }));
  await configure('stable');
  const env = { HOME: home, PATH: process.env.PATH, MANOLO_UPDATE_REPOSITORY: repository,
    MANOLO_UPDATE_POLICY: policy, MANOLO_UPDATE_KEYS: dir, MANOLO_UPDATE_INTERVAL: '30', MANOLO_HOME_KEY: randomBytes(32).toString('hex'),
    ROAM_PORT: await port(), PROXY_PORT: await port(), PROXY_HOST: '127.0.0.1' };
  const start = () => spawn(process.execPath, ['runtime/home.mjs'], { env, stdio: ['ignore', 'ignore', 'inherit'] });
  let proc = start();
  const stop = async () => { if (proc.exitCode === null) { proc.kill(); await once(proc, 'close'); } };
  t.after(async () => { await stop(); await service.close(); await rm(dir, { recursive: true, force: true }); });
  const status = () => request(home, 'status');
  async function ready() {
    for (let i = 0; i < 400 && proc.exitCode === null; i++) {
      const data = await status().catch(() => null);
      if (data && !data.busy) return data;
      await delay(100);
    }
    assert.fail('home updater unavailable');
  }
  const initial = await ready();
  assert.equal(initial.active?.digest, approved, JSON.stringify(initial));
  const pid = proc.pid;
  const cli = async cmd => JSON.parse((await promisify(execFile)(process.execPath, ['updates/request.mjs', cmd], {
    env: { HOME: home }, timeout: 60000,
  })).stdout);
  assert.equal((await cli('status')).active.versions['manolo.household'], artifacts.find(a => a.name === 'manolo.household').version);
  // Change only the grant on the same signed digest, then restore the previous
  // choice. Never register the two orchestration systems in one running home.
  const { 'manolo.assistant': _legacy, ...other } = grants;
  await configure('stable', undefined, { ...other, 'manolo.kurowire': ['assistant', 'orchestration'] });
  const swapped = await cli('apply');
  assert.equal(swapped.active?.versions['manolo.kurowire'], '0.16.4');
  assert.equal(swapped.active.versions['manolo.assistant'], undefined);
  await configure('stable');
  const restored = await cli('apply');
  assert.ok(restored.active?.versions['manolo.assistant']);
  assert.equal(restored.active.versions['manolo.kurowire'], undefined);
  const { 'manolo-updates': _skill, ...plugins } = grants;
  await configure('stable', undefined, plugins);
  assert.equal((await cli('apply')).active.versions['manolo-updates'], undefined);
  assert.match((await request(home, 'rollback')).reason, /No permitted rollback/);
  await configure('stable');
  assert.equal((await cli('apply')).active.digest, approved);
  const installedSkill = await readFile(join(home, '.config/pi/skills/manolo-updates/SKILL.md'), 'utf8');
  assert.equal(installedSkill, await readFile(new URL('./skills/manolo-updates/SKILL.md', import.meta.url), 'utf8'));
  assert.match(installedSkill, /manolo-update check/);
  const origin = `http://127.0.0.1:${env.ROAM_PORT}`;
  const { token: session } = await (await fetch(`http://127.0.0.1:${env.PROXY_PORT}/__manolo/session`, {
    method: 'POST', headers: { 'x-manolo-key': env.MANOLO_HOME_KEY },
  })).json();
  const { stdout } = await promisify(execFile)('which', [process.env.CHROMIUM_BIN ?? 'chrome-headless-shell']);
  const browser = await chromium.launch({ executablePath: stdout.trim() });
  t.after(() => browser.close());
  const page = await browser.newPage({ storageState: { cookies: [], origins: [
    { origin, localStorage: [{ name: 'pi.sign-in', value: session }] },
  ] } });
  await page.goto(`${origin}/?app=manolo.home.start`);
  await page.locator('[data-home-setup]').waitFor();
  const newer = await publish(3, change(artifacts, '1.4.0'));
  assert.equal((await cli('check')).candidate.digest, approved, 'stable does not follow canary');
  await configure('pinned', first);
  assert.equal((await cli('check')).candidate.digest, first);
  assert.equal((await request(home, 'rollback')).ok, false);
  await configure('canary', undefined, { ...grants, 'manolo.home': ['other'] });
  assert.match((await request(home, 'apply')).reason, /approval/);
  await configure('pinned', newer);
  assert.equal((await cli('check')).candidate.digest, newer);
  assert.equal((await status()).active.digest, approved, 'check does not install');
  assert.equal((await cli('apply')).active.digest, newer);
  await page.getByRole('heading', { name: 'Home 1.4.0' }).waitFor();
  await configure('canary');
  assert.equal((await cli('apply')).unchanged, true);
  await registry.put('canary', 'release', (await registry.get(first, 'release')).value);
  assert.match((await request(home, 'apply')).reason, /Stale/);
  const good = await publish(4, change(artifacts, '1.5.0'));
  // No command or browser refresh: the real timer should update the open app.
  await page.getByRole('heading', { name: 'Home 1.5.0' }).waitFor({ timeout: 50000 });
  for (let i = 0; i < 100 && (await status()).busy; i++) await delay(100);
  assert.equal((await status()).active.digest, good);
  assert.equal(proc.pid, pid);
  await registry.put('canary', 'release', (await registry.get(newer, 'release')).value);
  assert.match((await request(home, 'apply')).reason, /Stale/);
  await publish(5, change(artifacts, '1.6.0', true));
  assert.match((await request(home, 'apply')).reason, /health/);
  assert.equal((await status()).active.digest, good);
  const health = await fetch(`http://127.0.0.1:${env.ROAM_PORT}/__manolo/health/manolo.home`);
  assert.equal((await health.json()).ok, true, 'live server was restored');
  await page.getByRole('heading', { name: 'Home 1.5.0' }).waitFor();
  network(false);
  assert.equal((await cli('rollback')).active.digest, newer);
  await page.getByRole('heading', { name: 'Home 1.4.0' }).waitFor();
  await page.close();
  assert.equal((await request(home, 'rollback')).ok, false, 'rollback cannot toggle the failed release back on');
  network(true);
  await configure('pinned', good);
  for (const command of ['check', 'apply']) assert.match((await request(home, command)).reason, /Quarantined/);
  const receipt = JSON.parse(await readFile(join(home, 'manolo/install/state.json'), 'utf8'));
  assert.equal(receipt.receipt.active.digest, newer);
  assert.equal(receipt.good[0].version, '1.4.0');
  network(false);
  await stop();
  proc = start();
  assert.equal((await ready()).active.digest, newer);
  const recovered = await fetch(`http://127.0.0.1:${env.ROAM_PORT}/__manolo/health/manolo.home`);
  assert.equal((await recovered.json()).ok, true, 'installed plugin survived offline restart');
});

test('operations exposes only known component versions and the last outcome', () => {
  const artifact = { name: 'manolo.assistant', version: '2.1.0', files: ['private'] };
  const state = { active: { artifacts: [artifact] }, last: { ok: false, reason: 'private' } };
  assert.deepEqual(operationalMetrics(state), { roam: '1.12.0', versions: { 'manolo.assistant': '2.1.0' }, lastOK: false });
  artifact.name = 'private';
  assert.deepEqual(operationalMetrics(state), { roam: '1.12.0', lastOK: false });
});

test('operations preserves Home plus optional Usage, including managed Kurowire, and rejects unknowns', () => {
  const artifacts = [
    { name: 'manolo.home', version: '1.0.1' },
    { name: 'manolo.usage', version: '0.1.2', files: ['private'] },
  ];
  const state = { active: { artifacts }, last: { ok: true, reason: 'private' } };
  const base = { roam: '1.12.0', lastOK: true };
  const versions = { 'manolo.home': '1.0.1', 'manolo.usage': '0.1.2' };
  assert.deepEqual(operationalMetrics(state), { ...base, versions });
  artifacts.push({ name: 'manolo.kurowire', version: '0.16.1' });
  assert.deepEqual(operationalMetrics(state), { ...base, versions: { ...versions, 'manolo.kurowire': '0.16.1' } });
  assert.deepEqual(operationalMetrics({ active: { artifacts: [artifacts[0], artifacts[2]] } }), {
    roam: '1.12.0', versions: { 'manolo.home': '1.0.1', 'manolo.kurowire': '0.16.1' },
  });
  artifacts.push({ name: 'manolo.usage.extra', version: '1.0.0' });
  assert.deepEqual(operationalMetrics(state), base);
  artifacts.pop();
  artifacts[1].version = '0.1.2-private';
  assert.deepEqual(operationalMetrics(state), base);
});
