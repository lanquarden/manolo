import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import test from 'node:test';
import {
  BOOTSTRAP, PASSWORD, PUBLIC_X, TOKEN, UNAVAILABLE, client, exportPage, imageBundle, legacySelection, nextExport,
  packagedPage, revisionOf, sha256, signedSelection, startNextRelay,
} from '../fixtures/next-workspace.mjs';
import { nextWorkspacePath } from '../src/relay-next-workspace.mjs';

// The Next-only cutover, from the outside.
//
// `/` is the workspace page and there is exactly one implementation of it. What changes between deployments is where its
// bytes come from - the signed build in the image, a signed build the worker selected, or an unsigned local export - and
// every one of those postures has to answer the same route, the same headers and the same auth boundary. When none of
// them can supply a page, the root fails closed: a blank 503, never an older renderer and never a redirect into sign-in.
//
// Everything here drives a real `src/relay.mjs` over real HTTP. Nothing imports the handler, so an internal reshuffle is
// not something these tests can pass by accident.
//
// The namespaces that survive the cutover, and the one that does not:
//
//   /                       the page, from whichever posture is configured
//   /workspace-next/<sha>/  a signed build's own static files, always revision-addressed
//   /next-workspace/_next/  an unsigned local export's static files: `next build` is configured with basePath
//                           `/next-workspace`, so an export already on disk keeps working
//   /next-workspace/        retired: the demo page alias is gone, and only the static files above remain
//   /workspace/<id>/<file>  retired with the legacy renderer: the v1 signed shell namespace is never served again

const PAGE_CSP = "default-src 'none'; script-src 'self' 'sha256-" + sha256(BOOTSTRAP) + "'; " +
  "style-src 'self'; img-src 'self'; connect-src 'self'; frame-src 'self'; frame-ancestors 'none'; " +
  "base-uri 'none'; form-action 'none'";

// A worker whose only job is to answer the selection read, and to change its answer when the test does.
const selecting = state => (req, res) => {
  if (req.url !== '/v1/workspace') {
    res.writeHead(404, { 'content-type': 'application/json' });
    return res.end('{"error":"not_found"}');
  }
  if (req.headers.authorization !== `Bearer ${TOKEN}`) {
    res.writeHead(401, { 'content-type': 'application/json' });
    return res.end('{"error":"unauthorized"}');
  }
  if (state.unavailable) {
    res.writeHead(503);
    return res.end();
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(state.wire ?? {}));
};

// The two headers that say "this document is one answer, not a cached surface", plus the two that say a browser may not
// second-guess the type or leak the referrer. They are the legacy shell's own and they survive the switch.
function assertPageHeaders(reply, label) {
  assert.equal(reply.status, 200, label);
  assert.equal(reply.headers.get('content-type'), 'text/html; charset=utf-8', label);
  assert.equal(reply.headers.get('cache-control'), 'no-store', label);
  assert.equal(reply.headers.get('x-content-type-options'), 'nosniff', label);
  assert.equal(reply.headers.get('referrer-policy'), 'no-referrer', label);
  assert.equal(reply.headers.get('content-security-policy'), PAGE_CSP, label);
  assert.doesNotMatch(reply.headers.get('content-security-policy'), /unsafe-|unsafe-hashes|\*/, label);
  // No validators: a `no-store` document that also offers an ETag invites a conditional read of bytes nobody keeps.
  assert.equal(reply.headers.get('etag'), null, label);
  assert.equal(reply.headers.get('last-modified'), null, label);
}

test('a bundled image build owns / and its namespace, and nothing legacy answers beside it', { timeout: 60_000 }, async t => {
  const image = imageBundle(revisionOf('b'), { js: 'self.fromImage=1;' });
  const { base } = await startNextRelay(t, { mode: 'bundled', bundle: image });
  const on = client(base);

  // The page. Headers are the whole contract a browser needs, so they are asserted as a set before the body is read.
  const page = await on('/');
  assertPageHeaders(page, '/');
  const html = await page.text();
  assert.match(html, /id="root"/);
  assert.equal(html, packagedPage(image.revision));
  // The page may only name its own revision namespace: a bare `/`-relative asset would resolve against whatever the relay
  // happens to serve next.
  assert.match(html, new RegExp(nextWorkspacePath(image.revision, '_next/static/chunks/app.js')));
  assert.doesNotMatch(html, /\/next-workspace\//);

  // HEAD is the same document minus the body, and an unlisted method is a 405 that names what is allowed.
  const head = await on('/', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
    const refused = await on('/', { method });
    assert.equal(refused.status, 405, method);
    assert.equal(refused.headers.get('allow'), 'GET, HEAD', method);
  }

  // The build's own static files, revision-addressed, typed and not sniffed.
  const chunk = await on(nextWorkspacePath(image.revision, '_next/static/chunks/app.js'));
  assert.equal(chunk.status, 200);
  assert.equal(chunk.headers.get('content-type'), 'text/javascript; charset=utf-8');
  assert.equal(chunk.headers.get('cache-control'), 'no-store');
  assert.equal(chunk.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(await chunk.text(), 'self.fromImage=1;');
  const css = await on(nextWorkspacePath(image.revision, '_next/static/css/app.css'));
  assert.equal(css.status, 200);
  assert.equal(css.headers.get('content-type'), 'text/css; charset=utf-8');

  // Owner auth is claimed before the page is: an anonymous navigation is sent to sign-in, an anonymous data read is a 401
  // with a JSON body, and neither is answered with the document.
  assert.equal((await on('/', { auth: null })).status, 401);
  const navigation = await on('/', { auth: null, accept: 'text/html' });
  assert.equal(navigation.status, 303);
  assert.equal(navigation.headers.get('location'), '/login');
  assert.equal((await on(nextWorkspacePath(image.revision, '_next/static/chunks/app.js'), { auth: null })).status, 401);

  // Sign-in and its own stylesheet come from the relay image and are unchanged by any of this. The stylesheet is the only
  // public asset left, because `login.html` is the only page the relay still renders itself: the shell's `theme.js` and
  // its modules went with the renderer, and they are not quietly answered by whatever surface is next in the chain.
  assert.equal((await on('/login', { auth: null })).status, 200);
  assert.equal((await on('/login', { auth: null })).headers.get('content-type'), 'text/html; charset=utf-8');
  const style = await on('/style.css', { auth: null });
  assert.equal(style.status, 200);
  assert.equal(style.headers.get('content-type'), 'text/css; charset=utf-8');
  // Retired: an owner gets the relay's 404, and a caller with no session gets the same JSON 401 as any other unknown path.
  assert.equal((await on('/theme.js')).status, 404);
  assert.equal((await on('/theme.js', { auth: null })).status, 401);

  // The legacy renderer and its signed namespace are retired, not merely unmounted: no path under `/workspace/<id>/` is a
  // capability any more, so a tab that still asks for one gets the relay's own 404.
  for (const path of [
    `/workspace/${image.id}/app.js`, `/workspace/${image.id}/index.html`,
    '/workspace/' + 'e'.repeat(64) + '/style.css', '/workspace',
    '/app.js', '/markdown.mjs', '/pending-turn.mjs', '/index.html',
  ]) {
    const reply = await on(path);
    assert.equal(reply.status, 404, path);
    assert.doesNotMatch(await reply.text(), /id="root"|legacy shell/, path);
  }

  // The demo page alias is retired. Only the static namespace it was built against is still a namespace, and only where a
  // local export exists - which this posture does not have.
  assert.equal((await on('/next-workspace/')).status, 404);
  assert.equal((await on('/next-workspace')).status, 404);
  assert.equal((await on('/next-workspace/_next/static/chunks/main-fixture.js')).status, 404);

  // The rest of the relay is untouched: the session read answers from the relay itself and the API keeps its shape.
  const session = await on('/api/session');
  assert.equal(session.status, 200);
  assert.equal((await session.json()).user, 'owner');
});

test('a signed selection owns / and rolls back to the image build without stranding an open tab', { timeout: 60_000 }, async t => {
  const image = imageBundle(revisionOf('b'), { js: 'self.fromImage=1;' });
  const selection = signedSelection(imageBundle(revisionOf('a'), { js: 'self.fromSelection=1;' }));
  // The worker starts on the signed selection, which is the interesting posture: the page at `/` is not the image's.
  const state = { wire: selection.wire };
  const { base } = await startNextRelay(t, { mode: 'signed', bundle: image, state, worker: selecting(state) });
  const on = client(base);

  const selected = await on('/');
  assertPageHeaders(selected, 'signed selection at /');
  assert.equal(await selected.text(), packagedPage(selection.bundle.revision));

  const chunk = nextWorkspacePath(selection.bundle.revision, '_next/static/chunks/app.js');
  const served = await on(chunk);
  assert.equal(served.status, 200);
  assert.equal(await served.text(), 'self.fromSelection=1;');
  // The image build's own files are still reachable under their own revision: a rollback target is not a guess.
  assert.equal((await on(nextWorkspacePath(image.revision, '_next/static/chunks/app.js'))).status, 200);

  // Rolling back to the bundled build moves `/` and leaves the already-loaded build's bytes alone, so a page that is
  // mid-load finishes instead of half-rendering.
  state.wire = { assets: image.assets };
  const rolledBack = await on('/');
  assertPageHeaders(rolledBack, 'bundled baseline at /');
  assert.equal(await rolledBack.text(), packagedPage(image.revision));
  assert.equal((await on(chunk)).status, 200, 'an open tab can finish loading the build it started');

  // A v1 wire - the legacy shell's own shape - is not a selection and is not a page. It must never reach a browser: the
  // relay answers the baseline instead, and the baseline is Next.
  state.wire = legacySelection();
  const ignored = await on('/');
  assertPageHeaders(ignored, 'legacy selection at /');
  assert.doesNotMatch(await ignored.text(), /legacy shell/);
  assert.equal(await (await on('/')).text(), packagedPage(image.revision));

  // A selection that cannot be verified is an outage at `/`, not a quiet fallback: a tampered approval is refused and the
  // owner sees the fail-closed page while the legacy route stays dead.
  const tampered = { ...selection.wire, approval: selection.wire.approval.replace(/^./, c => (c === 'A' ? 'B' : 'A')) };
  state.wire = tampered;
  const refused = await on('/');
  assert.equal(refused.status, 503);
  assert.equal(await refused.text(), UNAVAILABLE);
  assert.equal((await on('/workspace/' + 'e'.repeat(64) + '/app.js')).status, 404);
});

test('an unsigned local export owns / while its static namespace keeps the basePath it was built for', { timeout: 60_000 }, async t => {
  const dir = await nextExport(t);
  const { base, logs } = await startNextRelay(t, {
    mode: 'local', relayEnv: { MANOLO_DEMO: '1', MANOLO_NEXT_WORKSPACE_DIR: dir },
  });
  const on = client(base);
  const authorization = `Basic ${Buffer.from(`owner:${PASSWORD}`).toString('base64')}`;
  // The posture is stated at startup, so an operator can tell a demo build from an image build in the log alone.
  assert.match(logs(), /next-workspace serving/);

  const page = await on('/');
  assertPageHeaders(page, 'local export at /');
  assert.equal(await page.text(), exportPage());

  // The export was built with `basePath: '/next-workspace'`, and those references have to keep resolving - otherwise the
  // cutover would break every demo build already on disk.
  const script = await on('/next-workspace/_next/static/chunks/main-fixture.js');
  assert.equal(script.status, 200);
  assert.equal(script.headers.get('content-type'), 'text/javascript; charset=utf-8');
  assert.match(await script.text(), /dataset\.fixture/);
  assert.equal((await on('/next-workspace/_next/static/css/app.css')).status, 200);

  // Only the page alias is retired. Its namespace is the static one, and that is where the exports live.
  assert.equal((await on('/next-workspace/')).status, 404);
  assert.equal((await on('/next-workspace')).status, 404);
  assert.equal((await on('/next-workspace/notes.txt')).status, 404);
  assert.equal((await on('/next-workspace/_next/static/chunks/missing.js')).status, 404);

  // A path in the static namespace that would climb out of it is a 404 and never an export: `fetch` normalizes `..`
  // client-side, so this is asked over a raw socket instead - with the owner's credentials, because the auth boundary is
  // claimed before the route and an anonymous request would be a 401 for the wrong reason.
  for (const path of [
    '/next-workspace/_next/static/chunks/../../../../index.html',
    '/next-workspace/_next/static/../../../../src/relay.mjs',
    '/next-workspace/../src/relay.mjs',
  ]) {
    const reply = await rawGet(base, path, { authorization });
    assert.equal(reply.status, 404, path);
    assert.doesNotMatch(reply.body, /id="root"|dataset\.fixture|createServer/, path);
  }

  // HEAD and the method boundary are the same as any other posture's.
  const head = await on('/', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  assert.equal((await on('/', { method: 'POST' })).status, 405);

  // Auth, sign-in and the API are unchanged in this posture too.
  assert.equal((await on('/', { auth: null })).status, 401);
  assert.equal((await on('/', { auth: null, accept: 'text/html' })).headers.get('location'), '/login');
  assert.equal((await on('/login', { auth: null })).status, 200);
  assert.equal((await on('/api/session')).status, 200);
});

test('a relay with no build at all fails closed at / instead of serving something older', { timeout: 60_000 }, async t => {
  // No image bundle, no local export and no signing key: `src/` is a source checkout that simply has no page to give.
  const { base } = await startNextRelay(t, { mode: 'empty' });
  const on = client(base);

  const page = await on('/');
  assert.equal(page.status, 503);
  assert.equal(await page.text(), UNAVAILABLE);
  assert.equal(page.headers.get('cache-control'), 'no-store');
  assert.equal(page.headers.get('retry-after'), '5');
  // A failure page is text, not a document: whatever policy it carries may not be a page policy, so the assertion is that
  // nothing here can run a script or render the old shell - not that the header is absent.
  assert.equal(page.headers.get('content-type'), 'text/plain; charset=utf-8');
  const csp = page.headers.get('content-security-policy') ?? '';
  assert.doesNotMatch(csp, /'sha256-|unsafe-inline|unsafe-eval/);
  assert.doesNotMatch(await (await on('/')).text(), /<html|id="root"|legacy shell/);
  // HEAD fails the same way, and no method is quietly answered with a document. An unlisted method is a fact about the
  // route, not about the build, so it stays a 405 with the allowed set even while `/` cannot be served.
  assert.equal((await on('/', { method: 'HEAD' })).status, 503);
  for (const method of ['POST', 'PUT', 'DELETE']) {
    const refused = await on('/', { method });
    assert.equal(refused.status, 405, method);
    assert.equal(refused.headers.get('allow'), 'GET, HEAD', method);
  }

  // Fail-closed is not fail-everything: signing in still works, its assets still come from the relay image, and the API is
  // unharmed. An operator who fixes the missing build does not have to re-authenticate to find out.
  assert.equal((await on('/login', { auth: null })).status, 200);
  assert.equal((await on('/style.css', { auth: null })).status, 200);
  assert.equal((await on('/theme.js', { auth: null })).status, 401, 'the retired theme script is not a public asset');
  assert.equal((await on('/api/session')).status, 200);
  assert.equal((await on('/api/session', { auth: null })).status, 401);

  // The old renderer is not a fallback for a missing build, and neither is its namespace.
  for (const path of ['/app.js', '/markdown.mjs', '/pending-turn.mjs', '/workspace/' + 'e'.repeat(64) + '/app.js']) {
    const reply = await on(path);
    assert.equal(reply.status, 404, path);
  }
  assert.equal((await on('/next-workspace/')).status, 404);
  assert.equal((await on('/next-workspace/_next/static/chunks/main-fixture.js')).status, 404);
});

test('the signing key alone does not make a page: a worker that cannot supply one is a 503', { timeout: 60_000 }, async t => {
  // A relay configured to receive a signed selection, in a source checkout with no image bundle behind it. Every answer
  // the worker can give that is not a usable Next build has to leave `/` fail-closed.
  const unavailable = { unavailable: true };
  const { base } = await startNextRelay(t, {
    mode: 'empty', state: unavailable, worker: selecting(unavailable),
    relayEnv: { MANOLO_WORKSPACE_PUBLIC_KEY: PUBLIC_X },
  });
  const on = client(base);

  assert.equal((await on('/')).status, 503);
  assert.equal(await (await on('/')).text(), UNAVAILABLE);

  // A worker that answers with the legacy wire is not a page either.
  const legacy = { wire: legacySelection() };
  const second = await startNextRelay(t, {
    mode: 'empty', state: legacy, worker: selecting(legacy),
    relayEnv: { MANOLO_WORKSPACE_PUBLIC_KEY: PUBLIC_X },
  });
  const onSecond = client(second.base);
  const page = await onSecond('/');
  assert.equal(page.status, 503);
  const body = await page.text();
  assert.equal(body, UNAVAILABLE);
  assert.doesNotMatch(body, /legacy shell/);

  // And neither posture grows a legacy route while it is failing.
  assert.equal((await onSecond('/app.js')).status, 404);
  assert.equal((await onSecond('/workspace/' + 'e'.repeat(64) + '/app.js')).status, 404);
});

// `fetch` and `new URL` collapse `..` before the request leaves the client, which would test the client and not the relay.
function rawGet(base, path, headers = {}) {
  const { hostname, port } = new URL(base);
  return new Promise((resolve, reject) => {
    const request = httpRequest({ hostname, port, path, method: 'GET', headers }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    request.on('error', reject);
    request.end();
  });
}
