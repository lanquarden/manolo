// Run only with an independently installed archive of the reviewed baseline.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { healthCheck } from '../updates/controller.mjs';
import { verifyInstalled } from '../updates/install.mjs';
import { createRegistry } from '../updates/oci.mjs';
import { sha256 } from '../updates/release.mjs';
import { request } from '../updates/request.mjs';
import { testRegistry } from '../updates/test-registry.mjs';
import * as current from '../updates/scripts/publish.mjs';
import * as prior from '../.check/base/updates/scripts/publish.mjs';

async function port() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return String(port);
}

for (const name of ['manolo.kurowire', 'manolo.assistant']) {
  test(`retained ${name}: disabled, incompatible channel, same-channel forward upgrade`, async t => {
    const home = await mkdtemp(join(tmpdir(), 'runtime-upgrade-'));
    t.after(() => rm(home, { recursive: true, force: true }));
    let requests = 0;
    const repository = await testRegistry(t, () => { requests++; });
    const registry = createRegistry({ repository });
    const { privateKey: key, publicKey } = generateKeyPairSync('ed25519', {
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    for (const channel of ['canary', 'stable']) await writeFile(join(home, channel + '.pem'), publicKey);
    const policy = join(home, 'policy.json');
    const old = await prior.build(), next = await current.build();
    const selected = items => items.filter(item => [name, 'manolo.home', 'manolo-updates'].includes(item.name));
    const grants = Object.fromEntries(selected(old).map(item => [item.name, item.capabilities]));
    await writeFile(policy, JSON.stringify({ channel: 'canary', grants }));
    assert.ok(old.every(item => item.requiresRoam === '1.11.0'));
    assert.ok(next.every(item => item.requiresRoam === '1.12.0'));
    const first = await prior.canary({ registry, key, artifacts: old, sequence: 1, commit: 'a'.repeat(40) });
    const env = { HOME: home, PATH: process.env.PATH, MANOLO_HOME_KEY: randomBytes(32).toString('hex'),
      PROXY_HOST: '127.0.0.1', ROAM_PORT: await port(), PROXY_PORT: await port() };
    const origin = `http://127.0.0.1:${env.ROAM_PORT}`;
    let proc;
    async function stop() {
      if (proc?.exitCode === null && proc.signalCode === null) { proc.kill(); await once(proc, 'close'); }
    }
    t.after(stop);
    async function boot(base, enabled, refuse = false) {
      await stop();
      const count = requests;
      proc = spawn(process.execPath, [resolve(base, 'runtime/home.mjs')], { cwd: home, stdio: 'ignore',
        env: enabled ? { ...env, MANOLO_UPDATE_KEYS: home, MANOLO_UPDATE_POLICY: policy,
          MANOLO_UPDATE_REPOSITORY: repository } : env });
      if (refuse) {
        const [code] = await once(proc, 'close', { signal: AbortSignal.timeout(15000) });
        assert.equal(code, 1);
        if (!enabled) assert.equal(requests, count);
        await assert.rejects(request(home, 'status'));
        return;
      }
      for (let i = 0; i < 500 && proc.exitCode === null; i++) {
        await delay(100);
        if (enabled) {
          const status = await request(home, 'status').catch(() => null);
          if (status && !status.busy && status.last) return status;
        } else if (await fetch(`http://127.0.0.1:${env.PROXY_PORT}/__roam_proxy/readyz`).then(r => r.ok, () => false)) return;
      }
      assert.fail('home not ready');
    }
    const initial = await boot('.check/base', true);
    assert.equal(initial.active?.digest, first, initial.last.reason);
    const receipt = () => readFile(join(home, 'manolo/install/state.json'), 'utf8');
    const before = await receipt();
    assert.deepEqual(Object.keys(initial.active.versions).sort(), Object.keys(grants).sort());
    // Incompatible local files may never reach stock discovery, even without keys.
    await boot('.', false, true);
    await boot('.', true, true); // the registry still offers only the old host
    assert.equal((await receipt()) === before, true);
    const candidate = { registry, key, artifacts: next, sequence: 2, commit: 'b'.repeat(40) };
    await assert.rejects(current.canary(candidate), /Incompatible Roam, API or storage version/);
    assert.equal((await registry.get('canary', 'release')).digest, first);
    await assert.rejects(current.canary({ ...candidate, transitionFrom: 'sha256:' + '0'.repeat(64) }), /Transition head mismatch/);
    assert.equal((await registry.get('canary', 'release')).digest, first);
    const unhealthy = structuredClone(next);
    const plugin = unhealthy.find(item => item.name === 'manolo.home');
    plugin.version = '90.0.0';
    for (const file of plugin.files) {
      let text = Buffer.from(file.content, 'base64').toString();
      if (file.path === 'plugin.json') text = JSON.stringify({ ...JSON.parse(text), version: plugin.version });
      if (file.path === 'server.ts') text = text.replace('ok: view.status', 'ok: false && view.status');
      file.content = Buffer.from(text).toString('base64');
      file.sha256 = sha256(text);
    }
    await current.canary({ ...candidate, artifacts: unhealthy, transitionFrom: first });
    await writeFile(policy, JSON.stringify({ channel: 'canary', grants: { 'manolo.home': grants['manolo.home'] } }));
    await boot('.', true, true);
    await writeFile(policy, JSON.stringify({ channel: 'canary', grants }));
    const path = join(home, '.config/pi/server/default/plugins/manolo.home/server.ts');
    const bytes = await readFile(path);
    await writeFile(path, 'throw Error("untrusted");');
    await boot('.', true, true);
    assert.equal((await receipt()) === before, true);
    await writeFile(path, bytes);
    const wrong = generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' } });
    await writeFile(join(home, 'canary.pem'), wrong.publicKey);
    await boot('.', true, true);
    assert.equal((await receipt()) === before, true);
    await writeFile(join(home, 'canary.pem'), publicKey);
    await boot('.', true, true); // signed but fails the loaded plugin health check
    const pending = JSON.parse(await receipt());
    assert.ok(pending.pending);
    assert.equal(pending.receipt.active.digest, first);
    assert.deepEqual(pending.good, JSON.parse(before).good);
    const second = await current.canary({ ...candidate, sequence: 3 });
    const upgraded = await boot('.', true);
    assert.equal(upgraded.active?.digest, second, upgraded.last.reason);
    assert.deepEqual(Object.keys(upgraded.active.versions).sort(), Object.keys(grants).sort());
    await healthCheck(origin, selected(next));
    assert.equal((await boot('.', true)).active.digest, second);
    assert.equal(await verifyInstalled({ home, artifacts: selected(next) }), true);
    await stop();
    const after = await receipt();
    await boot('.', false);
    await assert.rejects(request(home, 'status'));
    await healthCheck(origin, selected(next));
    await stop();
    await writeFile(path, 'throw Error("untrusted");');
    await boot('.', false, true);
    await boot('.', true, true);
    assert.equal((await receipt()) === after, true);
  });
}
