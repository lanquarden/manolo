// The relay half of the Next-only workspace.
//
// The unit tests drive `createRelayWorkspace` with a fake response, so the route keys, the per-owner cache and the
// fail-closed branches are all exercised without a browser. The integration tests spawn the real relay against a stub
// worker to prove the wire reaches `/` only after owner auth, that an image build and a signed hot override share the same
// route, and that nothing the legacy renderer published is still answering beside them.
//
// The three namespaces, and the one that is gone:
//
//   /                       the page, from the image bundle or from the owner's signed selection
//   /workspace-next/<sha>/  that build's own static files, always revision-addressed and per-owner
//   /next-workspace/_next/  a local `next build` export's static files (its basePath), when one is configured
//   /next-workspace/        retired: the demo page alias, no longer a route
//   /workspace/<id>/<file>  retired with the legacy renderer: never served, by any posture
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { RELAY_ENV } from '../fixtures/admission.mjs';
import { UNAVAILABLE } from '../fixtures/next-workspace.mjs';
import { workspaceChromium } from '../fixtures/workspace-chromium.mjs';
import { createNextWorkspacePage, nextWorkspacePrefix } from '../src/relay-next-workspace.mjs';
import { createRelayWorkspace } from '../src/relay-workspace.mjs';
import { approveNextWorkspace, nextWorkspaceBundle, verifyNextWorkspace } from '../src/workspace-release.mjs';

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const PUBLIC_X = publicKey.export({ format: 'jwk' }).x;
const OWNER = { agent: 'primary', name: 'owner' };
const OTHER = { agent: 'primary', name: 'other' };
const BOOTSTRAP = 'self.__next_f=self.__next_f||[];self.__next_f.push([1,"fixture"])';
const sha256 = text => createHash('sha256').update(text, 'utf8').digest('base64');
const revision = character => character.repeat(40);
const REV = revision('a');

const pageHtml = (revision, { inline = BOOTSTRAP, chunk = 'chunks/app.js', css = 'css/app.css', body = '' } = {}) => {
  const prefix = nextWorkspacePrefix(revision);
  return '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Signed Next workspace</title>' +
    `<link rel="stylesheet" href="${prefix}/_next/static/${css}">` +
    '</head><body><div id="root"></div>' +
    `<script>${inline}</script>` +
    `<script src="${prefix}/_next/static/${chunk}" defer></script>` +
    body + '</body></html>';
};

// A complete, signed v2 artifact: the wire is what a worker returns, and `id` is what the cache and a manifest name.
function bundle(revision = REV, { html = pageHtml(revision), js = 'self.fixture=1;', css = 'body{color:#eee}', files = {} } = {}) {
  const { id, ...wire } = nextWorkspaceBundle(revision, {
    'index.html': Buffer.from(html),
    '_next/static/chunks/app.js': Buffer.from(js),
    '_next/static/css/app.css': Buffer.from(css),
    ...files,
  });
  return { id, revision, wire: { ...wire, approval: approveNextWorkspace(id, privateKey) } };
}

// The bundle the image ships (`workspace/bundled-next.json`), in the shape `loadBundledNextWorkspace` produces: a verified
// page plus the id and revision it was verified as. This is the baseline a deployment always has, and the target a
// rollback returns to.
const image = bundle(revision('e'), { js: 'self.fromImage=1;' });
const imageBuild = () => {
  const verified = verifyNextWorkspace(image.wire, publicKey);
  return { ...createNextWorkspacePage(verified), id: verified.id, revision: verified.revision };
};

const assetPath = (revision, name) => `${nextWorkspacePrefix(revision)}/${name}`;

function capture() {
  const reply = {
    status: undefined, headers: {}, body: undefined,
    writeHead(status, headers = {}) { reply.status = status; Object.assign(reply.headers, headers); },
    end(body) { reply.body = body; },
  };
  return reply;
}

async function request(workspace, path, { owner = OWNER, method = 'GET' } = {}) {
  const res = capture();
  const matched = await workspace.serve(res, path, owner, method);
  return { ...res, matched, text: () => String(res.body ?? '') };
}

test('next-v2 verifies only a signed bundle and refuses altered bytes', () => {
  const { id, wire } = bundle();
  const verified = verifyNextWorkspace(wire, publicKey);
  assert.equal(verified.id, id);
  assert.equal(verified.revision, REV);
  assert.deepEqual(Object.keys(verified.files).sort(), ['_next/static/chunks/app.js', '_next/static/css/app.css', 'index.html']);

  // Integrity-only verification is a separate, explicit mode: it needs the expected id and never stands in for a
  // signature on live traffic.
  assert.equal(verifyNextWorkspace(wire, undefined, id).id, id);
  assert.throws(() => verifyNextWorkspace(wire), /needs a public key or an expected bundle id/);
  assert.throws(() => verifyNextWorkspace(wire, undefined, 'f'.repeat(64)), /does not match the expected id/);
  assert.throws(() => verifyNextWorkspace({ ...wire, approval: undefined }, publicKey), /not approved/);
  assert.throws(() => verifyNextWorkspace({ ...wire, approval: 'A'.repeat(86) }, publicKey), /not approved/);

  const altered = { ...wire, assets: { ...wire.assets } };
  altered.assets['_next/static/chunks/app.js'] = Buffer.from('self.fixture=2;').toString('base64');
  assert.throws(() => verifyNextWorkspace(altered, publicKey), /not approved/);
  assert.throws(() => verifyNextWorkspace({ ...wire, format: 'next-v1' }, publicKey), /Unsupported Next workspace bundle format/);
  assert.throws(() => verifyNextWorkspace({ ...wire, revision: 'nope' }, publicKey), /full commit SHA/);
  assert.throws(() => verifyNextWorkspace({ ...wire, assets: { ...wire.assets, 'index.html': 1 } }, publicKey), /Invalid Next workspace asset/);
  // The wire is a closed shape: extra keys are not ignored.
  assert.throws(() => verifyNextWorkspace({ ...wire, extra: true }, publicKey), /Invalid Next workspace bundle shape/);
  // The legacy wire has no format at all, so it cannot be read as this one - which is the whole reason the relay must have
  // no path that treats a formatless body as a page.
  const { format, ...formatless } = wire;
  assert.throws(() => verifyNextWorkspace(formatless, publicKey), /Invalid Next workspace bundle shape/);
});

test('the packaged page maps manifest names to one revision namespace and pins its inline scripts by hash', () => {
  const { wire, id } = bundle();
  const verified = verifyNextWorkspace(wire, publicKey);
  const page = createNextWorkspacePage(verified);
  assert.equal(page.page.toString('utf8'), pageHtml(REV));
  assert.equal(page.assets.size, 2);
  assert.deepEqual([...page.assets.keys()].sort(), [
    assetPath(REV, '_next/static/chunks/app.js'),
    assetPath(REV, '_next/static/css/app.css'),
  ]);
  assert.equal(page.assets.get(assetPath(REV, '_next/static/chunks/app.js')).type, 'text/javascript; charset=utf-8');
  assert.equal(page.assets.get(assetPath(REV, '_next/static/chunks/app.js')).body.toString(), 'self.fixture=1;');
  assert.equal(verified.id, id);
  // The page CSP is the legacy shell's directives plus the exact hash of this page's bootstrap. It is the same policy the
  // Next page has to live under now that it owns `/`, so it is asserted verbatim rather than by shape.
  assert.equal(page.csp, "default-src 'none'; script-src 'self' 'sha256-" + sha256(BOOTSTRAP) + "'; " +
    "style-src 'self'; img-src 'self'; connect-src 'self'; frame-src 'self'; frame-ancestors 'none'; " +
    "base-uri 'none'; form-action 'none'");
  assert.doesNotMatch(page.csp, /unsafe-|\*|sha256-'sha256/);
  // Once verified, nothing rewrites a chunk path: the URL the browser requests is the one the page names.
  assert.match(page.page.toString('utf8'), new RegExp(`src="${assetPath(REV, '_next/static/chunks/app.js')}"`));
});

test('data attributes do not change whether inline script text needs a CSP hash', () => {
  const html = pageHtml(REV).replace('<script>', '<script data-src="placeholder" data-type="application/json">');
  const { wire } = bundle(REV, { html });
  assert.match(createNextWorkspacePage(verifyNextWorkspace(wire, publicKey)).csp,
    /'sha256-/);
  assert.ok(createNextWorkspacePage(verifyNextWorkspace(wire, publicKey)).csp.includes(`'sha256-${sha256(BOOTSTRAP)}'`));
});

test('a successful asset read refreshes the owner cache before eviction', async () => {
  const { wire } = bundle();
  const workspace = createRelayWorkspace(PUBLIC_X, async () => wire);
  const owners = Array.from({ length: 9 }, (_, index) => ({ agent: 'primary', name: `owner-${index}` }));
  const chunk = assetPath(REV, '_next/static/chunks/app.js');
  for (const owner of owners.slice(0, 8)) {
    assert.equal((await request(workspace, '/', { owner })).status, 200);
  }
  assert.equal((await request(workspace, chunk, { owner: owners[0] })).status, 200);
  assert.equal((await request(workspace, '/', { owner: owners[8] })).status, 200);
  assert.equal((await request(workspace, chunk, { owner: owners[0] })).status, 200);
  assert.equal((await request(workspace, chunk, { owner: owners[1] })).status, 404);
});

test('a packaged page that leaks the demo namespace, a bare _next, or an unknown asset is refused', () => {
  const page = (html, files = {}) => () => createNextWorkspacePage(
    verifyNextWorkspace(bundle(REV, { html, files }).wire, publicKey));
  // The demo export's basePath must not survive into a signed artifact.
  assert.throws(page(pageHtml(REV).replace(nextWorkspacePrefix(REV), '/next-workspace')), /demo namespace \/next-workspace\//);
  // A bare /_next/ would resolve against whatever UI is deployed at the origin root - which is now the page itself.
  assert.throws(page(pageHtml(REV).replace(nextWorkspacePrefix(REV), '')), /bare \/_next\//);
  // Another revision's namespace is outside this bundle.
  assert.throws(page(pageHtml(revision('b'))), /outside \/workspace-next\/a{40}\//);
  // A reference to a file the bundle does not carry is a blank page, not a broken link.
  assert.throws(page(pageHtml(REV, { chunk: 'chunks/gone.js' })), /does not contain/);
  // Relative addresses are refused outright; a signed page has no basePath to resolve them against.
  assert.throws(page(pageHtml(REV).replace(`${nextWorkspacePrefix(REV)}/_next/static/css/app.css`, './app.css')), /relatively/);
  // No script at all would render an empty shell.
  assert.throws(page('<!doctype html><html><body><p>nothing</p></body></html>'), /render nothing/);
  // Inline handlers cannot be hashed, so they are refused rather than served inert.
  assert.throws(page(pageHtml(REV, { body: '<button onclick="go()">Go</button>' })), /inline handler or a javascript: URL/);
  // A file type the relay cannot serve is not silently dropped.
  assert.throws(() => createNextWorkspacePage({
    revision: REV,
    files: { 'index.html': Buffer.from(pageHtml(REV)), '_next/static/chunks/app.js.map': Buffer.from('{}') },
  }), /not a typed page or asset/);
  // CRLF and bare CR in the inline script hash as the HTML tokenizer sees them.
  const crlf = createNextWorkspacePage(verifyNextWorkspace(bundle(REV, {
    html: pageHtml(REV, { inline: `${BOOTSTRAP}\r\n;self.changed=1\r` }),
  }).wire, publicKey));
  const lf = createNextWorkspacePage(verifyNextWorkspace(bundle(REV, {
    html: pageHtml(REV, { inline: `${BOOTSTRAP}\n;self.changed=1\n` }),
  }).wire, publicKey));
  assert.equal(crlf.csp, lf.csp);
  assert.throws(() => createNextWorkspacePage({ revision: 'nope', files: {} }), /full 40-character commit SHA/);
});

test('the signed build serves / and its versioned chunks, and retires the demo page alias', async () => {
  const { wire } = bundle();
  const workspace = createRelayWorkspace(PUBLIC_X, async () => wire);
  assert.equal(workspace.nextPath('/'), true);
  assert.equal(workspace.nextPath('/workspace-next/' + REV + '/_next/static/chunks/app.js'), true);
  assert.equal(workspace.nextPath('/api/session'), false);
  // The demo page alias is retired. Its path is still claimed by this surface - so it can answer 404 itself rather than
  // resolve against an API route - but nothing serves a page there.
  assert.equal((await request(workspace, '/next-workspace/')).status, 404);

  const page = await request(workspace, '/');
  assert.equal(page.status, 200);
  assert.equal(page.headers['content-type'], 'text/html; charset=utf-8');
  assert.equal(page.headers['cache-control'], 'no-store');
  assert.equal(page.headers['x-content-type-options'], 'nosniff');
  assert.equal(page.headers['referrer-policy'], 'no-referrer');
  assert.match(page.headers['content-security-policy'], /'sha256-/);
  assert.doesNotMatch(page.headers['content-security-policy'], /unsafe-inline|unsafe-eval/);
  assert.equal(page.body.toString('utf8'), pageHtml(REV));

  const script = await request(workspace, assetPath(REV, '_next/static/chunks/app.js'));
  assert.equal(script.status, 200);
  assert.equal(script.headers['content-type'], 'text/javascript; charset=utf-8');
  assert.equal(script.headers['cache-control'], 'no-store');
  assert.equal(script.headers['x-content-type-options'], 'nosniff');
  assert.equal(script.text(), 'self.fixture=1;');
  const style = await request(workspace, assetPath(REV, '_next/static/css/app.css'));
  assert.equal(style.status, 200);
  assert.equal(style.headers['content-type'], 'text/css; charset=utf-8');

  // A signed page addresses its chunks by revision; the demo basePath route is not a second way in, and neither is the
  // retired legacy namespace.
  for (const path of [
    '/next-workspace/', '/next-workspace', '/next-workspace/_next/static/chunks/app.js',
    `/workspace-next/${revision('b')}/_next/static/chunks/app.js`,
    `/workspace/${'e'.repeat(64)}/app.js`,
    `/workspace-next/${REV}/_next/static/../index.html`,
    `/workspace-next/${REV}/_next/static/chunks/../../../../src/relay.mjs`,
    `/workspace-next/${REV}/_next/static/%2e%2e/index.html`,
    `/workspace-next/${REV}/_next/static/chunks/app.js/`,
    '/workspace-next/notarevision/_next/static/chunks/app.js',
  ]) {
    const reply = await request(workspace, path);
    assert.equal(reply.status, 404, path);
    assert.equal(reply.text(), 'Not found', path);
  }
  // The shell's own bare asset names are not claimed by this surface at all, so they fall to the relay's 404 rather than to
  // a handler that might guess an extension.
  for (const path of ['/app.js', '/markdown.mjs', '/pending-turn.mjs', '/index.html']) {
    assert.equal((await request(workspace, path)).matched, false, path);
  }
  // Methods the page never needs are refused on the signed surface, for every reserved namespace.
  assert.equal((await request(workspace, '/', { method: 'POST' })).status, 405);
  assert.equal((await request(workspace, '/', { method: 'POST' })).headers.allow, 'GET, HEAD');
  assert.equal((await request(workspace, assetPath(REV, '_next/static/chunks/app.js'), { method: 'PUT' })).status, 405);
  assert.equal((await request(workspace, '/', { method: 'HEAD' })).body, undefined);
  assert.equal((await request(workspace, assetPath(REV, '_next/static/chunks/app.js'), { method: 'HEAD' })).body, undefined);

  // `/login` and the API are not this handler's: they are matched by the relay before it, and a `false` here is what keeps
  // a signed build from shadowing them.
  assert.equal((await request(workspace, '/login')).matched, false);
  assert.equal((await request(workspace, '/api/session')).matched, false);
});

test('a legacy selection is not a page, and an image build is the baseline instead', async () => {
  const legacy = {
    assets: {
      'index.html': Buffer.from('<!doctype html><html><body>legacy shell</body></html>').toString('base64'),
      'style.css': Buffer.from('body{}').toString('base64'),
      'theme.js': Buffer.from('theme').toString('base64'),
      'app.js': Buffer.from('app()').toString('base64'),
      'markdown.mjs': Buffer.from('export{}').toString('base64'),
      'pending-turn.mjs': Buffer.from('export{}').toString('base64'),
    },
  };
  let selection = legacy;
  const workspace = createRelayWorkspace(PUBLIC_X, async () => selection);
  // No image bundle and nothing signed: there is no page, and the v1 wire does not become one.
  const root = await request(workspace, '/');
  assert.equal(root.status, 503);
  assert.equal(root.text(), UNAVAILABLE);
  for (const path of [`/workspace/${'e'.repeat(64)}/app.js`, `/workspace/${'e'.repeat(64)}/style.css`]) {
    assert.equal((await request(workspace, path)).status, 404, path);
  }
  // The bare names of the retired shell are not claimed here, so the relay's own 404 answers them.
  for (const path of ['/app.js', '/markdown.mjs', '/pending-turn.mjs']) {
    assert.equal((await request(workspace, path)).matched, false, path);
  }
  // The unversioned sign-in assets still come from the relay image, not from a worker.
  const loginStyle = capture();
  workspace.loginAsset(loginStyle, '/style.css');
  assert.equal(loginStyle.status, 200);

  // With the image build present, the legacy selection is simply not a selection: the owner sees the image's page, never
  // the retired renderer.
  const bundled = createRelayWorkspace(PUBLIC_X, async () => selection, imageBuild());
  const baseline = await request(bundled, '/');
  assert.equal(baseline.status, 200);
  assert.equal(baseline.body.toString('utf8'), pageHtml(image.revision));
  assert.doesNotMatch(baseline.text(), /legacy shell/);
  assert.equal((await request(bundled, `/workspace/${'e'.repeat(64)}/app.js`)).status, 404);
});

test('old tabs finish their build after a switch or rollback, within a bounded per-owner cache', async () => {
  const first = bundle(revision('a'), { js: 'self.build="a";' });
  const second = bundle(revision('b'), { js: 'self.build="b";' });
  let selection = first.wire;
  const workspace = createRelayWorkspace(PUBLIC_X, async () => selection, imageBuild());

  assert.equal((await request(workspace, '/')).status, 200);
  assert.equal((await request(workspace, assetPath(revision('a'), '_next/static/chunks/app.js'))).text(), 'self.build="a";');

  selection = second.wire;
  assert.equal((await request(workspace, '/')).status, 200);
  assert.equal((await request(workspace, assetPath(revision('b'), '_next/static/chunks/app.js'))).text(), 'self.build="b";');
  // The first tab was still loading: its chunk remains reachable after the switch.
  assert.equal((await request(workspace, assetPath(revision('a'), '_next/static/chunks/app.js'))).text(), 'self.build="a";');

  // Roll back: new visits get the image build, an already-open page keeps its chunks.
  selection = { assets: {} };
  const rolledBack = await request(workspace, '/');
  assert.equal(rolledBack.status, 200);
  assert.equal(rolledBack.body.toString('utf8'), pageHtml(image.revision));
  assert.equal((await request(workspace, assetPath(revision('a'), '_next/static/chunks/app.js'))).status, 200);
  assert.equal((await request(workspace, assetPath(revision('b'), '_next/static/chunks/app.js'))).status, 200);

  // The cache is bounded: a fourth distinct build evicts the oldest, never the active one.
  const workspace2 = createRelayWorkspace(PUBLIC_X, async () => selection, imageBuild());
  for (const [index, character] of ['a', 'b', 'c', 'd'].entries()) {
    const current = bundle(revision(character), { js: `self.build=${index};` });
    selection = current.wire;
    assert.equal((await request(workspace2, '/')).status, 200);
    assert.equal((await request(workspace2, assetPath(revision(character), '_next/static/chunks/app.js'))).text(), `self.build=${index};`);
  }
  assert.equal((await request(workspace2, assetPath(revision('a'), '_next/static/chunks/app.js'))).status, 404);
  assert.equal((await request(workspace2, assetPath(revision('b'), '_next/static/chunks/app.js'))).status, 200);
  assert.equal((await request(workspace2, assetPath(revision('c'), '_next/static/chunks/app.js'))).status, 200);
  assert.equal((await request(workspace2, assetPath(revision('d'), '_next/static/chunks/app.js'))).status, 200);
});

test('a signed build belongs to the owner that loaded it', async () => {
  const signed = bundle();
  const workspace = createRelayWorkspace(PUBLIC_X, async () => signed.wire, imageBuild());
  assert.equal((await request(workspace, '/', { owner: OWNER })).status, 200);
  const path = assetPath(REV, '_next/static/chunks/app.js');
  assert.equal((await request(workspace, path, { owner: OWNER })).status, 200);
  // Another owner has no cache entry for this revision, so the path they guessed is not a capability.
  assert.equal((await request(workspace, path, { owner: OTHER })).status, 404);
  // Their own page load creates their own entry; the first owner's is unaffected.
  assert.equal((await request(workspace, '/', { owner: OTHER })).status, 200);
  assert.equal((await request(workspace, path, { owner: OTHER })).status, 200);
  assert.equal((await request(workspace, path, { owner: OWNER })).status, 200);
  // The image build's assets are shared, not per owner: they come from the image, not from a cache an owner filled.
  assert.equal((await request(workspace, assetPath(image.revision, '_next/static/chunks/app.js'),
    { owner: OTHER })).status, 200);
});

test('one revision never silently replaces different bytes for the same owner', async () => {
  const first = bundle(REV, { js: 'self.build="first";' });
  const second = bundle(REV, { js: 'self.build="second";' });
  let selection = first.wire;
  const workspace = createRelayWorkspace(PUBLIC_X, async () => selection, imageBuild());
  const path = assetPath(REV, '_next/static/chunks/app.js');

  assert.equal((await request(workspace, '/')).status, 200);
  assert.equal((await request(workspace, path)).text(), 'self.build="first";');

  selection = second.wire;
  const refused = await request(workspace, '/');
  assert.equal(refused.status, 503);
  assert.equal(refused.text(), UNAVAILABLE);
  assert.equal(refused.headers['retry-after'], '5');
  // The cached bytes are untouched: an old tab keeps the module graph it already verified.
  assert.equal((await request(workspace, path)).text(), 'self.build="first";');
});

test('a signed selection that cannot be verified fails closed at / and opens no other path', async () => {
  const signed = bundle();
  const tampered = { ...signed.wire, assets: { ...signed.wire.assets } };
  tampered.assets['_next/static/chunks/app.js'] = Buffer.from('self.fixture=2;').toString('base64');
  const selections = [
    { ...signed.wire, approval: undefined },
    { ...signed.wire, approval: 'A'.repeat(86) },
    tampered,
    { format: 'next-v2', revision: REV, assets: {} },
  ];
  for (const selection of selections) {
    const workspace = createRelayWorkspace(PUBLIC_X, async () => selection);
    const page = await request(workspace, '/');
    assert.equal(page.status, 503, JSON.stringify(selection.format));
    assert.equal(page.text(), UNAVAILABLE);
    // Nothing the refused selection named is reachable, and no dead namespace is revived to compensate.
    assert.equal((await request(workspace, assetPath(REV, '_next/static/chunks/app.js'))).status, 404);
    assert.equal((await request(workspace, '/next-workspace/')).status, 404);
    assert.equal((await request(workspace, `/workspace/${'e'.repeat(64)}/app.js`)).status, 404);
  }
  // An unreachable worker is the same closed answer, never a cached build.
  const workspace = createRelayWorkspace(PUBLIC_X, async () => { throw new Error('worker down'); });
  assert.equal((await request(workspace, '/')).status, 503);
  // And with the image build behind it, the same outage is the image's page - never a 404 and never the old renderer.
  const withImage = createRelayWorkspace(PUBLIC_X, async () => { throw new Error('worker down'); }, imageBuild());
  const page = await request(withImage, '/');
  assert.equal(page.status, 200);
  assert.equal(page.body.toString('utf8'), pageHtml(image.revision));
});

test('without a key or an image build / is still claimed, and answers that there is no page', async () => {
  const workspace = createRelayWorkspace(undefined, async () => ({ assets: {} }));
  // The root belongs to this surface unconditionally: a relay that has no page must say so at `/`, not fall through to an
  // older route that happens to be registered after it.
  assert.equal(workspace.nextPath('/'), true);
  const root = await request(workspace, '/');
  assert.equal(root.matched, true);
  assert.equal(root.status, 503);
  assert.equal(root.text(), UNAVAILABLE);
  // With no build there is no build namespace either.
  assert.equal((await request(workspace, '/workspace-next/' + REV + '/_next/static/chunks/app.js')).status, 404);
  assert.equal((await request(workspace, '/next-workspace/')).status, 404);
  // Sign-in assets are the relay image's and do not depend on any of this.
  const loginStyle = capture();
  workspace.loginAsset(loginStyle, '/style.css');
  assert.equal(loginStyle.status, 200);
});

// --- The real relay -------------------------------------------------------------------------------------------

const relayPath = fileURLToPath(new URL('../src/relay.mjs', import.meta.url));
const PASSWORD = 'p'.repeat(32);
const TOKEN = 't'.repeat(32);

async function startRelay(t, state, bundled) {
  const dataDir = await mkdtemp(join(tmpdir(), 'manolo-signed-next-relay-'));
  let entry = relayPath;
  if (bundled) {
    // Mirror the image layout: the immutable bundle sits outside the worker backend fingerprint.
    const root = fileURLToPath(new URL('../', import.meta.url));
    await cp(join(root, 'src'), join(dataDir, 'src'), { recursive: true });
    await symlink(join(root, 'node_modules'), join(dataDir, 'node_modules'), 'dir');
    await mkdir(join(dataDir, 'workspace'));
    await writeFile(join(dataDir, 'workspace/bundled-next.json'), JSON.stringify(bundled));
    entry = join(dataDir, 'src/relay.mjs');
  }
  const agent = createServer((req, res) => {
    if (req.url === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ status: 'ok', component: 'worker', protocol: 2 }));
    }
    if (req.url === '/v1/workspace') {
      if (state.unavailable) {
        res.writeHead(503);
        return res.end();
      }
      if (req.headers.authorization !== `Bearer ${TOKEN}`) {
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end('{"error":"unauthorized"}');
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(state.wire));
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{"error":"not_found"}');
  }).listen(0, '127.0.0.1');
  await once(agent, 'listening');
  t.after(() => { agent.closeAllConnections(); agent.close(); });
  const config = join(dataDir, 'relay.json');
  await writeFile(config, JSON.stringify({
    agents: { primary: { url: `http://127.0.0.1:${agent.address().port}`, tokenEnv: 'PRIMARY_TOKEN' } },
    owners: { owner: { agent: 'primary', passwordEnv: 'OWNER_PASSWORD' } }, routes: [], inbox: [],
  }));
  const child = spawn(process.execPath, [entry], {
    cwd: fileURLToPath(new URL('../', import.meta.url)), stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH, ...RELAY_ENV, MANOLO_RELAY_CONFIG: config, MANOLO_DATA_DIR: dataDir,
      MANOLO_WORKSPACE_PUBLIC_KEY: PUBLIC_X, MANOLO_COOKIE_SECURE: '0',
      PRIMARY_TOKEN: TOKEN, OWNER_PASSWORD: PASSWORD, HOST: '127.0.0.1', PORT: '0', MANOLO_INTERNAL_PORT: '0',
    },
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const closed = once(child, 'close');
      child.kill('SIGKILL');
      await closed;
    }
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  let logs = '';
  child.stdout.on('data', chunk => { logs += chunk; });
  child.stderr.on('data', chunk => { logs += chunk; });
  for (let attempt = 0; attempt < 200; attempt++) {
    assert.equal(child.exitCode, null, logs);
    const port = /web listening on .*:(\d+)/.exec(logs)?.[1];
    if (port) return { base: `http://127.0.0.1:${port}` };
    await sleep(25);
  }
  assert.fail(`Relay did not listen: ${logs}`);
}

test('the real relay gates the signed page at / behind owner auth and has no legacy route left', { timeout: 30_000 }, async t => {
  const signed = bundle();
  const state = { wire: signed.wire };
  const { base } = await startRelay(t, state);
  const authorization = `Basic ${Buffer.from(`owner:${PASSWORD}`).toString('base64')}`;
  const get = (path, { auth = authorization, accept, method = 'GET' } = {}) => fetch(new URL(path, base), {
    method, redirect: 'manual', headers: { ...(auth && { authorization: auth }), ...(accept && { accept }) },
  });

  // Auth happens before the handler: anonymous navigation is redirected to sign-in, anonymous data is a 401, and neither
  // path leaks the document.
  assert.equal((await get('/', { auth: null })).status, 401);
  const login = await get('/', { auth: null, accept: 'text/html' });
  assert.equal(login.status, 303);
  assert.equal(login.headers.get('location'), '/login');
  assert.equal((await get(assetPath(REV, '_next/static/chunks/app.js'), { auth: null })).status, 401);

  const page = await get('/');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /'sha256-/);
  const html = await page.text();
  assert.match(html, /id="root"/);
  const asset = new RegExp(`src="(${assetPath(REV, '_next/static/chunks/app.js')})"`).exec(html)?.[1];
  assert.ok(asset, 'the page names its own revision path');
  assert.equal((await get(asset)).status, 200);
  assert.equal(await (await get(asset)).text(), 'self.fixture=1;');
  assert.equal((await get('/next-workspace/_next/static/chunks/app.js')).status, 404);
  assert.equal((await get('/workspace-next/' + revision('b') + '/_next/static/chunks/app.js')).status, 404);

  // The dead namespaces stay dead on the real relay too, and none of them is answered by another surface.
  for (const path of [
    '/next-workspace/', '/next-workspace', '/app.js', '/markdown.mjs', '/pending-turn.mjs',
    `/workspace/${'e'.repeat(64)}/app.js`, `/workspace/${'e'.repeat(64)}/style.css`,
  ]) {
    const reply = await get(path);
    assert.equal(reply.status, 404, path);
    assert.doesNotMatch(await reply.text(), /id="root"|legacy shell/, path);
  }

  // The rest of the relay is untouched: sign-in, its assets and the session API.
  assert.equal((await get('/login', { auth: null })).status, 200);
  assert.equal((await get('/style.css', { auth: null })).status, 200);
  assert.equal((await get('/api/session')).status, 200);

  // A worker that starts answering with the legacy wire does not move `/` to anything older: with no image bundle behind
  // it, a relay whose only answer is a v1 wire has no page at all and says so.
  state.wire = {
    assets: { 'index.html': Buffer.from('<html><body>legacy shell</body></html>').toString('base64') },
  };
  const still = await get('/');
  assert.equal(still.status, 503);
  assert.equal(await still.text(), UNAVAILABLE);
  assert.equal(await (await get(asset)).status, 200, 'an already-open page can finish loading its release');
  assert.equal((await get('/api/session')).status, 200);
});

test('the image Next workspace owns / directly, with signed hot overrides and rollback', { timeout: 30_000 }, async t => {
  const imageRevision = image.revision;
  const signed = bundle();
  const { approval, ...imageWire } = image.wire;
  const { id: imageId } = image;
  const state = { wire: { assets: {} } };
  const { base } = await startRelay(t, state, { ...imageWire, id: imageId });
  const authorization = `Basic ${Buffer.from(`owner:${PASSWORD}`).toString('base64')}`;
  const get = (path, method = 'GET', authenticated = true) => fetch(new URL(path, base), {
    method, redirect: 'manual', headers: authenticated ? { authorization } : { accept: 'text/html' },
  });
  const chunk = rev => assetPath(rev, '_next/static/chunks/app.js');
  const root = async expected => {
    const reply = await get('/');
    assert.equal(reply.status, 200);
    assert.equal(reply.headers.get('location'), null);
    assert.match(reply.headers.get('content-security-policy'), /'sha256-/);
    assert.equal(await reply.text(), pageHtml(expected));
  };

  const anonymous = await get('/', 'GET', false);
  assert.equal(anonymous.status, 303);
  assert.equal(anonymous.headers.get('location'), '/login');
  assert.notEqual((await get(chunk(imageRevision), 'GET', false)).status, 200);
  await root(imageRevision);
  const head = await get('/', 'HEAD');
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  assert.equal(await (await get(chunk(imageRevision))).text(), 'self.fromImage=1;');
  // The demo page alias is retired even for the image build; its chunks are already at their revision path.
  assert.equal((await get('/next-workspace/')).status, 404);
  assert.equal((await get('/api/session')).status, 200);

  state.wire = signed.wire;
  await root(REV);
  assert.equal(await (await get(chunk(REV))).text(), 'self.fixture=1;');
  state.wire = { ...signed.wire, approval };
  assert.equal((await get('/')).status, 503, 'a mismatched signature cannot select an override');
  state.wire = bundle(imageRevision).wire;
  assert.equal((await get('/')).status, 503, 'a signed override cannot replace bytes at the image revision URL');
  assert.equal(await (await get(chunk(imageRevision))).text(), 'self.fromImage=1;');

  state.wire = { assets: {} };
  await root(imageRevision);
  assert.equal((await get(chunk(REV))).status, 200, 'a tab can finish loading the previous signed build');
  state.unavailable = true;
  await root(imageRevision);
});

const bundledExport = process.env.MANOLO_TEST_BUNDLED_NEXT;
test('Chromium hydrates the bundled Next export on / with no active preview', {
  timeout: 30_000,
  skip: !bundledExport && 'set MANOLO_TEST_BUNDLED_NEXT to the packaged image bundle',
}, async t => {
  const bundled = JSON.parse(await readFile(bundledExport, 'utf8'));
  const { base } = await startRelay(t, { wire: { assets: {} } }, bundled);
  const authorization = `Basic ${Buffer.from(`owner:${PASSWORD}`).toString('base64')}`;
  const { command, run, security } = await workspaceChromium(t);
  await command('Network.setExtraHTTPHeaders', { headers: { authorization } });
  await command('Page.navigate', { url: `${base}/` });
  let ready;
  for (let attempt = 0; attempt < 120 && !ready; attempt++) {
    ready = await run(`document.querySelector('[data-testid="next-workspace-ready"]')?.innerText`);
    if (!ready) await sleep(100);
  }
  assert.match(ready ?? '', /Signed in as owner.*agent primary/);
  assert.equal(await run('location.pathname'), '/');
  assert.deepEqual(security, [], 'the built workspace must hydrate under the relay CSP');
});
