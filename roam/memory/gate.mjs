// I1 memory subgate: prove the explicit save/recall adapter against a disposable, loopback, real pinned Memini.
//
// The gate starts Memini with a fresh temporary database, config and random admin key. It never reads live
// MEMINI_* credentials, never contacts a non-loopback address, and removes its temporary directory on exit.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import {
  createMemoryAdapter, validateEnrollment, validateEnrollmentSet, verifyEnrollment,
  MemoryConfigError, MemoryDisabledError, MemoryPolicyError, MemoryRequestError,
} from './adapter.mjs';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function parseBin(argv) {
  let bin;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--memini-bin') {
      bin = argv[i + 1];
      i += 1;
    } else if (argv[i].startsWith('--memini-bin=')) bin = argv[i].slice('--memini-bin='.length);
    else throw new Error(`unknown argument: ${argv[i]}`);
  }
  bin ??= process.env.MEMINI_BIN;
  if (!bin) throw new Error('pass --memini-bin <path> or set MEMINI_BIN to the pinned Memini binary');
  return bin;
}

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function startMemini(bin, strict) {
  const dir = await mkdtemp(join(tmpdir(), 'roam-memory-gate-'));
  await chmod(dir, 0o700);
  const adminKey = randomBytes(24).toString('hex');
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  // Deliberately minimal environment: no inherited MEMINI_* variables, live credentials, embedding or LLM endpoint.
  const env = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: dir,
    TMPDIR: dir,
    XDG_CONFIG_HOME: join(dir, 'config'),
    XDG_DATA_HOME: join(dir, 'data'),
    XDG_CACHE_HOME: join(dir, 'cache'),
    MEMINI_HTTP_ADDR: `127.0.0.1:${port}`,
    MEMINI_SQLITE_PATH: join(dir, 'memini.db'),
    MEMINI_API_KEY: adminKey,
    MEMINI_KEY_NAMESPACES_STRICT: strict ? 'true' : 'false',
    MEMINI_DEFAULT_NAMESPACE: 'synthetic/default',
    MEMINI_UI_ENABLED: 'false',
    MEMINI_LOG_LEVEL: 'error',
  };
  const child = spawn(bin, [], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  let exited = false;
  child.on('exit', () => { exited = true; });
  const append = chunk => { log = (log + chunk.toString('utf8')).slice(-16000); };
  child.stdout.on('data', append);
  child.stderr.on('data', append);

  const stop = async () => {
    if (!exited) {
      child.kill('SIGTERM');
      await Promise.race([once(child, 'exit').catch(() => {}), delay(3000)]);
      if (!exited) {
        child.kill('SIGKILL');
        await Promise.race([once(child, 'exit').catch(() => {}), delay(1000)]);
      }
    }
    await rm(dir, { recursive: true, force: true });
  };

  for (let attempt = 0; attempt < 150; attempt += 1) {
    if (exited) throw new Error(`Memini exited before becoming healthy:\n${log}`);
    try {
      const response = await fetch(`${baseUrl}/healthz`);
      await response.text();
      if (response.ok) return { baseUrl, adminKey, dir, stop, log: () => log };
    } catch {
      // Not listening yet.
    }
    await delay(100);
  }
  await stop();
  throw new Error(`Memini did not become healthy on ${baseUrl}:\n${log}`);
}

function makeCall(baseUrl) {
  return async function call(method, path, { token, namespace, home, body } = {}) {
    const headers = { accept: 'application/json' };
    if (token !== undefined) headers.authorization = `Bearer ${token}`;
    if (namespace !== undefined) headers['x-memini-namespace'] = namespace;
    if (home !== undefined) headers['x-memini-home'] = home;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const response = await fetch(`${baseUrl}${path}`, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual',
    });
    const text = await response.text();
    let data;
    try { data = text ? JSON.parse(text) : undefined; } catch { data = undefined; }
    return { status: response.status, data, text };
  };
}

const expectStatus = (response, status, label) => {
  assert.equal(response.status, status, `${label}: expected HTTP ${status}, got ${response.status}: ${response.text.slice(0, 200)}`);
  return response.data;
};

async function run(bin) {
  const passed = [];
  const check = async (name, fn) => {
    await fn();
    passed.push(name);
    console.log(`PASS ${name}`);
  };

  const server = await startMemini(bin, true);
  const call = makeCall(server.baseUrl);
  try {
    const { baseUrl, adminKey } = server;
    const aliceSecret = expectStatus(await call('POST', '/v1/keys', {
      token: adminKey,
      body: { name: 'home-a', home: 'home/a', default_namespace: 'home/a', namespaces: ['home/a'] },
    }), 201, 'create home-a key').secret;
    const bobSecret = expectStatus(await call('POST', '/v1/keys', {
      token: adminKey,
      body: { name: 'home-b', home: 'home/b', default_namespace: 'home/b', namespaces: ['home/b'] },
    }), 201, 'create home-b key').secret;
    assert.ok(aliceSecret && bobSecret && aliceSecret !== bobSecret);

    const aliceConfig = {
      enabled: true, baseUrl, apiKey: aliceSecret, home: 'home/a', defaultNamespace: 'home/a',
      namespaces: ['home/a'], strictInheritance: true,
    };
    const bobConfig = {
      enabled: true, baseUrl, apiKey: bobSecret, home: 'home/b', defaultNamespace: 'home/b',
      namespaces: ['home/b'], strictInheritance: true,
    };

    await check('safe enrollment rejects unsafe local configuration and overlapping homes', async () => {
      let calls = 0;
      const disabled = createMemoryAdapter({}, { fetchImpl: async () => { calls += 1; throw new Error('must not fetch'); } });
      assert.equal(disabled.enabled, false);
      await assert.rejects(disabled.save('home/a', 'marker'), MemoryDisabledError);
      await assert.rejects(disabled.recall('home/a', 'marker'), MemoryDisabledError);
      const invalid = [
        { ...aliceConfig, namespaces: [] },
        { ...aliceConfig, namespaces: ['home/a/*'] },
        { ...aliceConfig, admin: true },
        { ...aliceConfig, readOnly: true },
        { ...aliceConfig, home: 'home/b' },
        { ...aliceConfig, defaultNamespace: 'home/b' },
        { ...aliceConfig, strictInheritance: false },
        { ...aliceConfig, baseUrl: 'http://192.0.2.1:18080' },
        { ...aliceConfig, baseUrl: 'http://user:pass@127.0.0.1:18080' },
      ];
      for (const input of invalid) assert.throws(() => validateEnrollment(input), MemoryConfigError);
      const alice = validateEnrollment(aliceConfig);
      const bob = validateEnrollment(bobConfig);
      assert.equal(validateEnrollmentSet([alice, bob]).length, 2);
      assert.throws(() => validateEnrollmentSet([
        alice, { ...bob, home: 'home/a/work', defaultNamespace: 'home/a/work', namespaces: ['home/a/work'] },
      ]), MemoryConfigError);
      assert.equal(calls, 0);
    });

    await check('server refuses unsafe key provisioning', async () => {
      const unsafe = [
        { name: 'bad-admin', home: 'home/a', default_namespace: 'home/a', namespaces: ['home/a'], admin: true },
        { name: 'bad-default', home: 'home/a', default_namespace: 'home/b', namespaces: ['home/a'] },
        { name: 'bad-wildcard', home: 'home/a', default_namespace: 'home/a', namespaces: ['home/a/*'] },
      ];
      for (const body of unsafe) {
        const response = await call('POST', '/v1/keys', { token: adminKey, body });
        assert.ok(response.status >= 400 && response.status < 500, `expected 4xx for ${body.name}, got ${response.status}`);
      }
    });

    await check('remote enrollment verifies a non-admin scoped key and rejects unsafe keys', async () => {
      const identity = await verifyEnrollment(aliceConfig);
      assert.equal(identity.admin, false);
      assert.equal(identity.home, 'home/a');
      assert.deepEqual(identity.namespaces, ['home/a']);
      const bobIdentity = await verifyEnrollment(bobConfig);
      assert.equal(bobIdentity.home, 'home/b');
      await assert.rejects(verifyEnrollment({ ...aliceConfig, apiKey: adminKey }), MemoryConfigError);
      const unrestricted = expectStatus(await call('POST', '/v1/keys', {
        token: adminKey, body: { name: 'unrestricted', home: 'home/a', default_namespace: 'home/a' },
      }), 201, 'create unrestricted key');
      await assert.rejects(
        verifyEnrollment({ ...aliceConfig, apiKey: unrestricted.secret }), MemoryConfigError,
      );
    });

    const aliceEnrollment = validateEnrollment(aliceConfig);
    const bobEnrollment = validateEnrollment(bobConfig);
    const deviceA = createMemoryAdapter(aliceEnrollment);
    const deviceB = createMemoryAdapter(aliceEnrollment);
    const bobAdapter = createMemoryAdapter(bobEnrollment);

    let aliceSaved;
    let alicePersonal;
    let bobSaved;
    await check('cross-device same-home save and recall (project and personal)', async () => {
      aliceSaved = await deviceA.save('home/a', 'SYNTHETIC_ALICE_MARKER_alpha_12345', { tier: 'semantic' });
      assert.equal(aliceSaved.namespace, 'home/a');
      alicePersonal = await deviceA.save('home/a', 'SYNTHETIC_ALICE_PERSONAL_beta_67890', {
        tier: 'semantic', visibility: 'personal',
      });
      assert.equal(alicePersonal.namespace, 'home/a');
      const recalled = await deviceB.recall('home/a', 'SYNTHETIC_ALICE_MARKER_alpha_12345', { limit: 10 });
      assert.ok(recalled.results.some(item => item.id === aliceSaved.id && item.namespace === 'home/a'));
      const personal = await deviceB.recall('home/a', 'SYNTHETIC_ALICE_PERSONAL_beta_67890', { limit: 10 });
      assert.ok(personal.results.some(item => item.id === alicePersonal.id && item.namespace === 'home/a'));
      bobSaved = await bobAdapter.save('home/b', 'SYNTHETIC_BOB_MARKER_bob_33333', { tier: 'semantic' });
      assert.equal(bobSaved.namespace, 'home/b');
    });

    await check('strict inheritance blocks parent and linked namespaces', async () => {
      expectStatus(await call('POST', '/v1/memories', {
        token: adminKey, namespace: 'home',
        body: { content: 'SYNTHETIC_PARENT_MARKER_par_11111', tier: 'semantic' },
      }), 201, 'save parent marker');
      expectStatus(await call('POST', '/v1/memories', {
        token: adminKey, namespace: 'shared/lib',
        body: { content: 'SYNTHETIC_LINK_MARKER_lnk_22222', tier: 'semantic' },
      }), 201, 'save link target marker');
      expectStatus(await call('POST', '/v1/links', {
        token: adminKey, namespace: 'home/a', body: { dst: 'shared/lib' },
      }), 200, 'link home/a to shared/lib');

      const adminReadset = expectStatus(await call('GET', '/v1/namespaces/readset', {
        token: adminKey, namespace: 'home/a',
      }), 200, 'admin readset');
      const adminOrigins = new Set(adminReadset.entries.map(entry => entry.origin));
      assert.ok(adminOrigins.has('ancestor') && adminOrigins.has('link'), 'admin read set should include parent and link');

      const aliceReadset = expectStatus(await call('GET', '/v1/namespaces/readset', {
        token: aliceSecret, namespace: 'home/a',
      }), 200, 'alice readset');
      assert.deepEqual(aliceReadset.entries.map(entry => entry.namespace), ['home/a']);

      const recall = await deviceA.recall('home/a', 'SYNTHETIC', { limit: 50 });
      assert.equal(recall.results.some(item => /PARENT_MARKER|LINK_MARKER/.test(item.content)), false);
      for (const item of recall.results) assert.equal(item.namespace, 'home/a');

      for (const namespace of ['home', 'shared/lib']) {
        const read = await call('POST', '/v1/search', {
          token: aliceSecret, namespace, body: { query: 'SYNTHETIC' },
        });
        assert.equal(read.status, 403, `restricted key must not read ${namespace}`);
        const write = await call('POST', '/v1/memories', {
          token: aliceSecret, namespace, body: { content: `SYNTHETIC_DENIED_${namespace}`, tier: 'semantic' },
        });
        assert.equal(write.status, 403, `restricted key must not write ${namespace}`);
      }
      const explicitParent = await call('POST', '/v1/search', {
        token: aliceSecret, namespace: 'home/a', body: { query: 'SYNTHETIC', namespaces: ['home'] },
      });
      assert.equal(explicitParent.status, 403);
    });

    await check('disjoint homes deny cross-home read, recall, write and id lookup', async () => {
      const bobRecall = await bobAdapter.recall('home/b', 'SYNTHETIC_ALICE_MARKER', { limit: 20 });
      assert.equal(bobRecall.results.some(item => /ALICE/.test(item.content)), false);
      const rawRecall = expectStatus(await call('POST', '/v1/search', {
        token: bobSecret, namespace: 'home/b', body: { query: 'SYNTHETIC', limit: 50 },
      }), 200, 'bob recall');
      assert.equal(rawRecall.results.some(item => /ALICE|PARENT_MARKER|LINK_MARKER/.test(item.memory.content)), false);
      for (const item of rawRecall.results) assert.equal(item.memory.namespace, 'home/b');

      const readAlice = await call('GET', `/v1/memories/${aliceSaved.id}`, { token: bobSecret, namespace: 'home/b' });
      assert.ok([403, 404].includes(readAlice.status), `bob reading alice id should be denied, got ${readAlice.status}`);
      const readBob = await call('GET', `/v1/memories/${bobSaved.id}`, { token: aliceSecret, namespace: 'home/a' });
      assert.ok([403, 404].includes(readBob.status), `alice reading bob id should be denied, got ${readBob.status}`);

      const list = expectStatus(await call('GET', '/v1/memories?limit=50', {
        token: bobSecret, namespace: 'home/b',
      }), 200, 'bob list');
      assert.equal(list.memories.some(memory => /ALICE|PARENT_MARKER|LINK_MARKER/.test(memory.content)), false);

      assert.equal((await call('POST', '/v1/search', {
        token: bobSecret, namespace: 'home/a', body: { query: 'SYNTHETIC' },
      })).status, 403);
      assert.equal((await call('POST', '/v1/search', {
        token: bobSecret, namespace: 'home/b', body: { query: 'SYNTHETIC', namespaces: ['home/a'] },
      })).status, 403);
      assert.equal((await call('POST', '/v1/memories', {
        token: bobSecret, namespace: 'home/a',
        body: { content: 'SYNTHETIC_CROSS_WRITE_44444', tier: 'semantic' },
      })).status, 403);
      await assert.rejects(bobAdapter.save('home/a', 'SYNTHETIC_CROSS_WRITE_44444'), MemoryPolicyError);
      await assert.rejects(bobAdapter.recall('home/a', 'SYNTHETIC'), MemoryPolicyError);

      const aliceAll = expectStatus(await call('POST', '/v1/search', {
        token: aliceSecret, namespace: 'home/a', body: { query: 'SYNTHETIC', limit: 50 },
      }), 200, 'alice recall all');
      assert.equal(aliceAll.results.some(item => /BOB_MARKER|CROSS_WRITE|PARENT_MARKER|LINK_MARKER/.test(item.memory.content)), false);
      for (const item of aliceAll.results) assert.equal(item.memory.namespace, 'home/a');
    });

    await check('raw briefings include own facts but exclude peer, parent and linked markers', async () => {
      const path = '/v1/namespaces/briefing';
      for (const [token, namespace, own, peer] of [
        [aliceSecret, 'home/a', [aliceSaved, alicePersonal], 'home/b'],
        [bobSecret, 'home/b', [bobSaved], 'home/a'],
      ]) {
        const response = await call('GET', path, { token, namespace });
        const briefing = expectStatus(response, 200, `${namespace} briefing`);
        assert.equal(briefing.namespace, namespace);
        for (const marker of own) assert.ok(JSON.stringify(briefing.facts).includes(marker.content));
        assert.doesNotMatch(response.text, /PARENT_MARKER|LINK_MARKER/);
        assert.doesNotMatch(response.text, peer === 'home/b' ? /SYNTHETIC_BOB/ : /SYNTHETIC_ALICE/);
        expectStatus(await call('GET', path, { token, namespace: peer }), 403, 'peer briefing');
      }
    });

    await check('revocation denies the old key and preserves the home data', async () => {
      expectStatus(await call('DELETE', '/v1/keys/home-a', { token: adminKey }), 204, 'revoke home-a key');
      assert.equal((await call('POST', '/v1/search', {
        token: aliceSecret, namespace: 'home/a', body: { query: 'SYNTHETIC' },
      })).status, 401);
      assert.equal((await call('POST', '/v1/memories', {
        token: aliceSecret, namespace: 'home/a',
        body: { content: 'SYNTHETIC_REVOKED_WRITE_55555', tier: 'semantic' },
      })).status, 401);
      await assert.rejects(deviceA.recall('home/a', 'SYNTHETIC'), error => (
        error instanceof MemoryRequestError && error.status === 401
      ));
      await assert.rejects(deviceB.save('home/a', 'SYNTHETIC_REVOKED_WRITE_55555'), error => (
        error instanceof MemoryRequestError && error.status === 401
      ));
      await assert.rejects(deviceA.verify(), error => error instanceof MemoryRequestError && error.status === 401);

      const bobStill = await bobAdapter.recall('home/b', 'SYNTHETIC_BOB_MARKER_bob_33333', { limit: 5 });
      assert.ok(bobStill.results.some(item => item.id === bobSaved.id));

      const freshSecret = expectStatus(await call('POST', '/v1/keys', {
        token: adminKey,
        body: { name: 'home-a-fresh', home: 'home/a', default_namespace: 'home/a', namespaces: ['home/a'] },
      }), 201, 'create fresh home-a key').secret;
      const fresh = createMemoryAdapter({ ...aliceConfig, apiKey: freshSecret });
      await fresh.verify();
      const freshRecall = await fresh.recall('home/a', 'SYNTHETIC_ALICE_MARKER_alpha_12345', { limit: 10 });
      assert.ok(freshRecall.results.some(item => item.id === aliceSaved.id));
      const freshSearch = expectStatus(await call('POST', '/v1/search', {
        token: freshSecret, namespace: 'home/a', body: { query: 'SYNTHETIC_REVOKED_WRITE', limit: 10 },
      }), 200, 'fresh recall revoked write');
      assert.equal(freshSearch.results.some(item => /REVOKED_WRITE/.test(item.memory.content)), false);
    });

    console.log(`PASS I1 memory subgate (${passed.length} checks, pinned Memini loopback, disposable data)`);
  } finally {
    await server.stop();
  }
}

const bin = parseBin(process.argv.slice(2));
try {
  await access(bin, constants.X_OK);
} catch {
  console.error(`FAIL memini binary is not executable: ${bin}`);
  process.exit(1);
}
try {
  await run(bin);
} catch (error) {
  console.error(`FAIL I1 memory subgate: ${error.message}`);
  process.exitCode = 1;
}
