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
