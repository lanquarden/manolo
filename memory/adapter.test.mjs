import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createMemoryAdapter, validateEnrollment, validateEnrollmentSet, verifyEnrollment,
  MemoryConfigError, MemoryDisabledError, MemoryPolicyError, MemoryRequestError,
} from './adapter.mjs';

const secret = 'synthetic-secret-0123456789abcdef';
const valid = {
  enabled: true,
  baseUrl: 'http://127.0.0.1:18080',
  apiKey: secret,
  home: 'home/a',
  defaultNamespace: 'home/a',
  namespaces: ['home/a'],
  strictInheritance: true,
};
const bob = {
  ...valid,
  apiKey: 'synthetic-bob-secret-0123456789abcdef',
  home: 'home/b',
  defaultNamespace: 'home/b',
  namespaces: ['home/b'],
};

const selfResponse = (overrides = {}) => new Response(JSON.stringify({
  identity: {
    authenticated: true, admin: false, read_only: false, key_name: 'home-a', home: 'home/a',
    default_namespace: 'home/a', namespaces: ['home/a'], ...overrides,
  },
}), { status: 200, headers: { 'content-type': 'application/json' } });

test('disabled by default and makes no request', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls += 1; return selfResponse(); };
  for (const input of [{}, { enabled: false }]) {
    const adapter = createMemoryAdapter(input, { fetchImpl });
    assert.equal(adapter.enabled, false);
    await assert.rejects(adapter.save('home/a', 'marker'), MemoryDisabledError);
    await assert.rejects(adapter.recall('home/a', 'marker'), MemoryDisabledError);
    await assert.rejects(adapter.verify(), MemoryDisabledError);
  }
  const configured = createMemoryAdapter({ ...valid, enabled: false }, { fetchImpl });
  assert.equal(configured.enabled, false);
  await assert.rejects(configured.save('home/a', 'marker'), MemoryDisabledError);
  assert.equal(calls, 0);
});

test('enrollment rejects unsafe local configuration', () => {
  const bad = [
    [{ ...valid, namespaces: [] }, /non-empty allowlist/],
    [{ ...valid, namespaces: undefined }, /non-empty allowlist/],
    [{ ...valid, namespaces: ['home/a/*'] }, /"\*" is not allowed/],
    [{ ...valid, namespaces: ['*'] }, /"\*" is not allowed/],
    [{ ...valid, admin: true }, /admin key/],
    [{ ...valid, readOnly: true }, /read-only key/],
    [{ ...valid, home: 'home/b' }, /home must be inside/],
    [{ ...valid, defaultNamespace: 'home/b' }, /defaultNamespace must be inside/],
    [{ ...valid, strictInheritance: false }, /strictInheritance must be true/],
    [{ ...valid, strictInheritance: undefined }, /strictInheritance must be true/],
    [{ ...valid, baseUrl: 'http://192.168.1.5:18080' }, /plaintext HTTP/],
    [{ ...valid, baseUrl: 'http://user:pass@127.0.0.1:18080' }, /without credentials/],
    [{ ...valid, baseUrl: 'http://127.0.0.1:18080/v1' }, /without credentials/],
    [{ ...valid, baseUrl: 'http://127.0.0.1:18080/?x=1' }, /without credentials/],
    [{ ...valid, apiKey: 'has whitespace' }, /printable ASCII/],
    [{ ...valid, home: 'home//a' }, /valid namespace/],
    [{ ...valid, surprise: true }, /unknown enrollment field/],
    [{ ...valid, enabled: false, namespaces: [] }, /non-empty allowlist/],
  ];
  for (const [input, pattern] of bad) {
    assert.throws(() => validateEnrollment(input), error => {
      assert.ok(error instanceof MemoryConfigError);
      assert.match(error.message, pattern);
      assert.equal(error.message.includes(secret), false);
      return true;
    });
  }
  assert.equal(validateEnrollment(valid).baseUrl, 'http://127.0.0.1:18080');
  assert.equal(validateEnrollment({ ...valid, baseUrl: 'https://memini.example' }).enabled, true);
});

test('enrollment set requires disjoint non-empty roots', () => {
  assert.equal(validateEnrollmentSet([valid, bob]).length, 2);
  const overlapping = [
    { ...bob, namespaces: ['home'], home: 'home/b', defaultNamespace: 'home/b' },
    { ...bob, namespaces: ['home/a/work'], home: 'home/a/work', defaultNamespace: 'home/a/work' },
    { ...bob, namespaces: ['home/a'], home: 'home/a', defaultNamespace: 'home/a' },
    { ...valid, home: 'home/b', defaultNamespace: 'home/b', namespaces: ['home/a'] },
  ];
  for (const other of overlapping) {
    assert.throws(() => validateEnrollmentSet([valid, other]), MemoryConfigError);
  }
});

test('remote identity check refuses admin, read-only, unrestricted or mismatched keys', async () => {
  const check = overrides => verifyEnrollment(valid, { fetchImpl: async () => selfResponse(overrides) });
  await assert.doesNotReject(check({}));
  await assert.rejects(check({ admin: true }), /non-admin/);
  await assert.rejects(check({ read_only: true }), /writable/);
  await assert.rejects(check({ namespaces: undefined }), /allowlist/);
  await assert.rejects(check({ namespaces: ['home'] }), /allowlist/);
  await assert.rejects(check({ home: 'home/b' }), /home does not match/);
  await assert.rejects(check({ default_namespace: 'home/b' }), /default_namespace/);
  await assert.rejects(
    verifyEnrollment(valid, { fetchImpl: async () => new Response('{}', { status: 401 }) }),
    error => error instanceof MemoryRequestError && error.status === 401,
  );
  await assert.rejects(
    verifyEnrollment({ ...valid, apiKey: 'synthetic-admin-secret' }, {
      fetchImpl: async () => selfResponse({ admin: true, namespaces: ['home/a'] }),
    }),
    MemoryConfigError,
  );
});

test('adapter refuses out-of-allowlist calls and filters returned namespaces', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (url.endsWith('/v1/search')) {
      return new Response(JSON.stringify({
        degraded: 'keyword_only',
        results: [
          { score: 1, memory: { id: 'a1', namespace: 'home/a', content: 'allowed', tier: 'semantic' } },
          { score: 1, memory: { id: 'b1', namespace: 'home/b', content: 'other-home', tier: 'semantic' } },
          { score: 1, from: 'home', memory: { id: 'p1', namespace: 'home', content: 'parent', tier: 'semantic' } },
        ],
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ id: 'a2', namespace: 'home/a', tier: 'semantic', content: 'saved' }), { status: 201 });
  };
  const adapter = createMemoryAdapter(valid, { fetchImpl });
  await assert.rejects(adapter.save('home/b', 'x'), MemoryPolicyError);
  await assert.rejects(adapter.recall('home/b', 'x'), MemoryPolicyError);
  await assert.rejects(adapter.save('home/a', 'x', { tier: 'bogus' }), MemoryPolicyError);
  await assert.rejects(adapter.save('home/a', 'x', { visibility: 'home' }), MemoryPolicyError);
  await assert.rejects(adapter.save('home/a', 'x', { extra: true }), MemoryPolicyError);
  await assert.rejects(adapter.recall('home/a', 'x', { scope: 'everywhere' }), MemoryPolicyError);
  await assert.rejects(adapter.recall('home/a', 'x', { limit: 0 }), MemoryPolicyError);
  assert.equal(calls.length, 0);

  const recalled = await adapter.recall('home/a', 'marker');
  assert.deepEqual(recalled.results.map(item => item.id), ['a1']);
  const saved = await adapter.save('home/a', 'marker');
  assert.equal(saved.id, 'a2');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].init.headers['x-memini-home'], 'home/a');
  assert.equal(calls[0].init.headers.authorization, `Bearer ${secret}`);
  assert.equal(calls[0].init.redirect, 'manual');
});
