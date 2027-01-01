import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync, sign } from 'node:crypto';
import test from 'node:test';
import { manifestDigest } from './oci.mjs';
import { describe, hostVersion, sha256, signedBytes, verifyRelease } from './release.mjs';
import { build, canary, promote } from './scripts/publish.mjs';

// Memory only. Record every write, including orphan component and numbered tags.
function fixture() {
  const pair = () => generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const dev = pair(), ops = pair();
  const artifact = { kind: 'skill', name: 'manolo-test', version: '2.0.0', requiresRoam: hostVersion,
    apiVersion: 1, storageVersion: 1, capabilities: ['test'], changes: 'Synthetic',
    files: [{ path: 'SKILL.md', content: 'eA==', sha256: sha256('x') }] };
  const rows = new Map(), writes = [];
  function seed(tag, kind, value) {
    const digest = manifestDigest(kind, value);
    const row = { digest, value };
    rows.set(tag, row).set(digest, row);
    return digest;
  }
  const registry = {
    async get(ref) {
      if (!rows.has(ref)) throw Object.assign(Error('Missing'), { status: 404 });
      return structuredClone(rows.get(ref));
    },
    async put(tag, kind, value) { writes.push(tag); return seed(tag, kind, value); },
  };
  function prior(channel, key, sequence = 1) {
    const old = { ...artifact, version: '1.0.0', requiresRoam: '1.11.0' };
    const manifest = { channel, sequence, schema: 1, commit: 'a'.repeat(40),
      artifacts: [{ ...describe(old), digest: manifestDigest('artifact', old) }] };
    return seed(channel, 'release', { manifest, signature: sign(null, signedBytes(manifest), key).toString('base64') });
  }
  const release = { registry, key: dev.privateKey, artifacts: [artifact], sequence: 3, commit: 'b'.repeat(40) };
  return { release, writes, prior, dev, ops, rows };
}

test('transition refusal precedes the first component write', async () => {
  const { release, writes, prior, dev, ops } = fixture();
  const foreign = prior('canary', ops.privateKey);
  await assert.rejects(canary({ ...release, transitionFrom: foreign }), /Untrusted/);
  const transitionFrom = prior('canary', dev.privateKey);
  await assert.rejects(canary(release), /Incompatible Roam/);
  await assert.rejects(canary({ ...release, transitionFrom: foreign }), /Transition head mismatch/);
  await assert.rejects(canary({ ...release, transitionFrom, sequence: 1 }), /rewind/);
  await assert.rejects(canary({ ...release, transitionFrom: 'canary' }), /Invalid transition digest/);
  assert.deepEqual(writes, []);
});

test('only manifest absence bootstraps a channel, never an ambiguous or failed read', async () => {
  const { release, writes, rows } = fixture();
  const get = release.registry.get;
  for (const status of [401, 403, 503, undefined]) {
    release.registry.get = async ref => {
      if (ref === 'canary') throw Object.assign(Error('Unavailable'), { status });
      return get(ref);
    };
    await assert.rejects(canary(release), /Unavailable/);
  }
  release.registry.get = get;
  for (const bad of [undefined, null, {}, { digest: 'sha256:' + '0'.repeat(64), value: {} }]) {
    rows.set('canary', bad);
    await assert.rejects(canary(release), /Invalid channel head/);
  }
  assert.deepEqual(writes, []);
  rows.delete('canary');
  const digest = await canary(release);
  assert.equal(rows.get('canary').digest, digest);
  assert.deepEqual(writes, ['manolo-test-2.0.0', 'canary-3', 'canary']);
});

test('head drift stops numbered and moving release writes, including bootstrap', async () => {
  for (const [on, transition] of [['manolo-test-2.0.0', true], ['manolo-test-2.0.0', false], ['canary-3', true]]) {
    const { release, prior, writes, dev } = fixture();
    if (transition) release.transitionFrom = prior('canary', dev.privateKey);
    const put = release.registry.put;
    release.registry.put = async (...args) => {
      const digest = await put(...args);
      if (args[0] === on) prior('canary', dev.privateKey, 2);
      return digest;
    };
    await assert.rejects(canary(release), /head changed/);
    assert.equal(writes.at(-1), on);
  }
});

test('same-host releases and retries work; Stable uses only its own predecessor and the tested digest', async () => {
  const { release, dev, ops, writes, rows, prior } = fixture();
  const transitionFrom = prior('canary', dev.privateKey);
  const stable = prior('stable', ops.privateKey);
  const digest = await canary({ ...release, transitionFrom });
  assert.equal(verifyRelease(rows.get(digest).value, { canary: dev.publicKey }, 'canary').transitionFrom, transitionFrom);
  const next = { ...release, sequence: 4 };
  const advanced = await canary(next);
  assert.notEqual(advanced, digest);
  assert.equal(rows.get('stable').digest, stable);
  writes.length = 0;
  assert.equal(await canary(next), advanced);
  const promotion = { registry: release.registry, digest, key: ops.privateKey, canaryKey: dev.publicKey, sequence: 5 };
  await assert.rejects(promote({ ...promotion, transitionFrom }), /Transition head mismatch/);
  await assert.rejects(promote({ ...promotion, digest: 'canary', transitionFrom: stable }), /immutable/);
  assert.deepEqual(writes, []);
  await promote({ ...promotion, transitionFrom: stable });
  const result = verifyRelease(rows.get('stable').value, { stable: ops.publicKey }, 'stable');
  assert.equal(result.promotedFrom, digest);
  assert.equal(result.transitionFrom, stable);
  assert.equal(rows.get('canary').digest, advanced);
});

test('ordinary same-host full catalog update reads back immutable descriptors in order', async () => {
  const { release, rows, writes, dev } = fixture();
  await canary(release);
  writes.length = 0;
  const artifacts = await build();
  const digest = await canary({ ...release, sequence: 4, artifacts });
  const result = verifyRelease(rows.get(digest).value, { canary: dev.publicKey }, 'canary');
  assert.deepEqual(result.artifacts.map(item => rows.get(item.digest).value), artifacts);
  assert.deepEqual(writes, [...artifacts.map(item => `${item.name}-${item.version}`), 'canary-4', 'canary']);
});

test('publisher CLI refuses transition input outside a manual dispatch before configuring OCI', () => {
  const result = spawnSync(process.execPath, ['updates/scripts/publish.mjs', 'canary'], {
    cwd: new URL('../', import.meta.url), encoding: 'utf8',
    env: { GITHUB_EVENT_NAME: 'push', TRANSITION_FROM: 'sha256:' + '0'.repeat(64) },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /requires workflow_dispatch/);
});
