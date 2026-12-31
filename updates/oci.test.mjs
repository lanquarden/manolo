import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { createRegistry } from './oci.mjs';
import { testRegistry } from './test-registry.mjs';

const credentials = { username: 'test', password: 'not-a-real-password' };
const basic = `Basic ${Buffer.from('test:not-a-real-password').toString('base64')}`;
const value = { version: '1.0', text: 'café', files: [1, 2] };
const wrong = `sha256:${'0'.repeat(64)}`;

for (const kind of ['artifact', 'release']) {
  test(`${kind}: deterministic OCI 1.1 bytes, mutable tag and immutable pull`, async t => {
    let store;
    const repository = await testRegistry(t, (_req, _res, _url, data) => { store = data; });
    const registry = createRegistry({ repository });
    const digest = await registry.put('stable', kind, value);
    const manifest = store.manifests.get('stable');
    assert.equal(digest, `sha256:${createHash('sha256').update(manifest).digest('hex')}`);
    const { config, layers, artifactType, mediaType } = JSON.parse(manifest);
    assert.equal(mediaType, 'application/vnd.oci.image.manifest.v1+json');
    assert.equal(config.mediaType, 'application/vnd.oci.empty.v1+json');
    assert.equal(store.blobs.get(config.digest).toString(), '{}');
    assert.equal(layers.length, 1);
    assert.equal(layers[0].mediaType, artifactType);
    assert.deepEqual(store.blobs.get(layers[0].digest), Buffer.from(JSON.stringify(value)));
    assert.equal(await registry.put('other', kind, value), digest);
    assert.deepEqual(await registry.get('stable', kind), { digest, value });
    await assert.rejects(registry.get('stable', kind === 'artifact' ? 'release' : 'artifact'), /kind/);
    assert.notEqual(await registry.put('stable', kind, null), digest);
    assert.deepEqual(await registry.get(digest, kind), { digest, value });
  });
}

test('GHCR starts uploads at the plural endpoint and returns a singular upload location', async t => {
  let uploads = 0;
  const repository = await testRegistry(t, (req, res, url) => {
    if (req.method === 'POST' && url.pathname === '/v2/test/capabilities/blobs/uploads/') {
      res.writeHead(202, { Location: '/v2/test/capabilities/blobs/upload/opaque' }).end();
    } else if (req.method === 'PUT' && url.pathname === '/v2/test/capabilities/blobs/upload/opaque') {
      assert.match(url.searchParams.get('digest'), /^sha256:[a-f0-9]{64}$/);
      uploads++;
      res.writeHead(201).end();
    } else if (req.method === 'PUT' && url.pathname === '/v2/test/capabilities/manifests/canary') {
      res.writeHead(201).end();
    } else return;
    return true;
  });
  await createRegistry({ repository }).put('canary', 'artifact', value);
  assert.equal(uploads, 2);
});

test('rejects substituted manifests, corrupted blobs, incorrect sizes and malformed descriptors', async t => {
  let store;
  const repository = await testRegistry(t, (_req, _res, _url, data) => { store = data; });
  const registry = createRegistry({ repository });
  const digest = await registry.put('stable', 'artifact', value);
  const bytes = store.manifests.get(digest);
  store.manifests.set(wrong, bytes);
  await assert.rejects(registry.get(wrong, 'artifact'), /manifest digest/);
  const get = () => registry.get('stable', 'artifact');
  for (const change of [m => m.layers.push(m.layers[0]), m => m.config.digest = wrong,
    m => m.layers[0].mediaType = 'text/plain', m => m.layers[0].size = 2 ** 32,
    m => m.layers[0].size++, m => m.layers[0].size--]) {
    const manifest = JSON.parse(bytes);
    change(manifest);
    store.manifests.set('stable', Buffer.from(JSON.stringify(manifest)));
    await assert.rejects(get(), /manifest|size/);
  }
  store.manifests.set('stable', bytes);
  store.blobs.get(JSON.parse(bytes).layers[0].digest)[0] ^= 1;
  await assert.rejects(get(), /layer digest/);
});

test('only a direct manifest 404 signals a missing tag, not a missing layer', async t => {
  let store;
  const repository = await testRegistry(t, (_req, _res, _url, data) => { store = data; });
  const registry = createRegistry({ repository });
  await assert.rejects(registry.get('stable', 'artifact'), { status: 404 });
  await registry.put('stable', 'artifact', value);
  store.blobs.clear();
  await assert.rejects(registry.get('stable', 'artifact'), error => error.status !== 404 && /404/.test(error.message));
});

test('caps streamed metadata and checks registry digest acknowledgements', async t => {
  const repository = await testRegistry(t, (req, res, url) => {
    if (!url.pathname.includes('/manifests/')) return;
    if (req.method === 'PUT') res.writeHead(201, { 'Docker-Content-Digest': wrong }).end();
    else res.writeHead(200).end(Buffer.alloc(65537));
    return true;
  });
  const registry = createRegistry({ repository });
  await assert.rejects(registry.put('stable', 'artifact', value), /digest/);
  await assert.rejects(registry.get('stable', 'artifact'), /size/);
});

for (const anonymous of [false, true]) {
  test(`Bearer exchange, scoped permissions and signed CDN URL (${anonymous ? 'anonymous' : 'private'})`, async t => {
    const tokens = [];
    const redirects = [];
    let payload;
    const cdn = await testRegistry(t, (req, res) => {
      redirects.push([req.url, req.headers.authorization]);
      res.end(payload);
      return true;
    });
    const repository = await testRegistry(t, (req, res, url, { blobs }) => {
      if (url.pathname === '/token') {
        tokens.push([url.searchParams.get('scope'), url.searchParams.get('service'), req.headers.authorization]);
        res.end(JSON.stringify({ access_token: 'private-token' }));
      } else if (req.headers.authorization !== 'Bearer private-token') {
        res.writeHead(401, { 'WWW-Authenticate': `Bearer realm="${url.origin}/token",service="ghcr.io",scope="repository:other:push"` }).end();
      } else if (req.method === 'GET' && url.pathname.includes('/blobs/')) {
        payload = blobs.get(url.pathname.split('/').at(-1));
        res.writeHead(307, { Location: `${new URL(cdn).origin}/file?sig=x%2By%20z&arg=a+b` }).end();
      } else return;
      return true;
    });
    const registry = createRegistry({ repository, ...credentials });
    const digest = await registry.put('stable', 'artifact', value);
    const reader = anonymous ? createRegistry({ repository }) : registry;
    assert.deepEqual(await reader.get(digest, 'artifact'), { digest, value });
    const { host } = new URL(repository);
    assert.deepEqual(tokens, [['repository:test/capabilities:pull,push', host, basic],
      ['repository:test/capabilities:pull', host, anonymous ? undefined : basic]]);
    assert.deepEqual(redirects, [['/file?sig=x%2By%20z&arg=a+b', undefined]]);
  });
}

test('refuses foreign token realms, token redirects, upload escapes and unsafe downloads without leaking secrets', async t => {
  let calls = 0;
  const foreign = await testRegistry(t, (_req, res) => { calls++; res.writeHead(500).end(); return true; });
  let mode;
  const repository = await testRegistry(t, (_req, res, url) => {
    if (mode === 'upload') res.writeHead(202, { Location: `${foreign}/blobs/uploads/id` });
    else if (mode === 'path') res.writeHead(202, { Location: '/v2/other/blobs/uploads/id' });
    else if (mode === 'download') res.writeHead(302, { Location: 'http://example.invalid/signed' });
    else if (url.pathname === '/token') res.writeHead(307, { Location: foreign });
    else res.writeHead(401, { 'WWW-Authenticate': `Bearer realm="${mode === 'realm' ? foreign : url.origin}/token"` });
    res.end(credentials.password);
    return true;
  });
  const registry = createRegistry({ repository, ...credentials });
  for (mode of ['realm', 'token', 'download', 'upload', 'path']) {
    const operation = ['upload', 'path'].includes(mode) ? registry.put('stable', 'artifact', value) : registry.get('stable', 'artifact');
    await assert.rejects(operation, error => {
      assert.match(error.message, /Unsafe|HTTP status 307/);
      assert.ok(!error.stack.includes(credentials.password) && !error.stack.includes(basic));
      return true;
    });
  }
  assert.equal(calls, 0);
});

test('rejects ambiguous repository, reference and kind before network access', async () => {
  for (const repository of ['http://ghcr.io/org/repo', 'http://localhost:5000/repo', 'http://127.0.0.1/repo',
    'ghcr.io/org/../repo', 'ghcr.io/org/repo:tag', 'ghcr.io@other.invalid/repo', 'ghcr.io/org/repo?x']) {
    assert.throws(() => createRegistry({ repository }), /repository/);
  }
  const registry = createRegistry({ repository: 'ghcr.io/lanquarden/manolo-capabilities' });
  await assert.rejects(registry.get('../other', 'release'), /reference/);
  await assert.rejects(registry.get('stable', 'other'), /kind/);
  await assert.rejects(registry.put(wrong, 'artifact', value), /tag/);
});

for (const redirected of [false, true]) {
  test(`pinned layer: transient 404 at ${redirected ? 'CDN' : 'registry'} retries only the original blob GET`, async t => {
    const calls = [], locations = [];
    let payload, attempt = 0;
    const cdn = await testRegistry(t, (req, res) => {
      locations.push([req.url, req.headers.authorization]);
      if (attempt === 1) res.writeHead(404).end();
      else res.end(payload);
      return true;
    });
    const repository = await testRegistry(t, (req, res, url, { blobs, manifests }) => {
      if (req.method !== 'GET' && !calls.length) return;
      if (url.pathname === '/token') {
        res.end(JSON.stringify({ token: 'readonly' }));
      } else if (req.headers.authorization !== 'Bearer readonly') {
        res.writeHead(401, { 'WWW-Authenticate': `Bearer realm="${url.origin}/token"` }).end();
      } else {
        calls.push([req.method, url.pathname.split('/').slice(-2).join('/')]);
        if (!url.pathname.includes('/blobs/')) return;
        // A mutable tag could change while the validated descriptor stays pinned.
        manifests.delete('canary');
        payload = blobs.get(url.pathname.split('/').at(-1));
        attempt++;
        if (redirected) res.writeHead(307, { Location: `${new URL(cdn).origin}/signed-${attempt}` }).end();
        else if (attempt === 1) res.writeHead(404).end();
        else return;
      }
      return true;
    });
    const registry = createRegistry({ repository, ...credentials });
    const digest = await registry.put('canary', 'release', value);
    assert.deepEqual(await registry.get('canary', 'release'), { digest, value });
    const path = `blobs/sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;
    assert.deepEqual(calls, [['GET', 'manifests/canary'], ['GET', path], ['GET', path]]);
    assert.deepEqual(locations, redirected ? [['/signed-1', undefined], ['/signed-2', undefined]] : []);
  });
}

test('a redirected blob 404 cannot authorize tag reuse; corruption after a miss is terminal', async t => {
  let attempts = 0, corrupt = false;
  const repository = await testRegistry(t, (req, res, url) => {
    if (req.method !== 'GET') return;
    if (url.pathname.includes('/blobs/')) {
      attempts++;
      res.writeHead(302, { Location: '/object?opaque=not-for-errors' }).end();
    } else if (url.pathname === '/object') {
      if (corrupt && attempts > 1) res.end(Buffer.alloc(Buffer.byteLength(JSON.stringify(value))));
      else res.writeHead(404).end();
    } else return;
    return true;
  });
  const registry = createRegistry({ repository });
  const digest = await registry.put('version', 'artifact', value);
  await assert.rejects(registry.get(digest, 'artifact'), error =>
    error.status === undefined && /404/.test(error.message) && !error.message.includes('opaque'));
  assert.equal(attempts, 3);
  attempts = 0;
  corrupt = true;
  await assert.rejects(registry.get(digest, 'artifact'), /layer digest mismatch/);
  assert.equal(attempts, 2);
});

test('one GET deadline covers manifest, blob and retry backoff', async t => {
  let attempts = 0;
  const deadline = new AbortController();
  const repository = await testRegistry(t, (req, res, url) => {
    if (req.method !== 'GET' || !url.pathname.includes('/blobs/')) return;
    attempts++;
    res.writeHead(404).end();
    setTimeout(() => deadline.abort(), 50);
    return true;
  });
  const registry = createRegistry({ repository });
  await registry.put('stable', 'artifact', value);
  const timeout = t.mock.method(AbortSignal, 'timeout', () => deadline.signal);
  await assert.rejects(registry.get('stable', 'artifact'), /timed out/);
  assert.equal(timeout.mock.callCount(), 1);
  assert.deepEqual(timeout.mock.calls[0].arguments, [30000]);
  assert.equal(attempts, 1);
});

test('no 404 retry for manifests, token exchange or writes', async t => {
  const calls = [];
  const repository = await testRegistry(t, (req, res, url) => {
    calls.push(`${req.method} ${url.pathname.split('/').at(-1)}`);
    if (url.pathname.endsWith('/challenge')) res.writeHead(401, { 'WWW-Authenticate': `Bearer realm="${url.origin}/token"` });
    else if (url.pathname.endsWith('/moved')) res.writeHead(307, { Location: '/missing' });
    else res.writeHead(404);
    res.end();
    return true;
  });
  const registry = createRegistry({ repository });
  await assert.rejects(registry.get('absent', 'release'), { status: 404 });
  for (const tag of ['moved', 'challenge']) {
    await assert.rejects(registry.get(tag, 'release'), error => !error.status && /404/.test(error.message));
  }
  await assert.rejects(registry.put('stable', 'release', value), /404/);
  assert.deepEqual(calls, ['GET absent', 'GET moved', 'GET missing', 'GET challenge', 'GET token', 'POST ']);
});
